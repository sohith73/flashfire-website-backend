import { currentDeductionSettings, saveDeductionSettings } from '../Utils/DeductionSettings.js';
import { postAdminChannel } from '../Utils/attendanceDiscord.js';
import jwt from 'jsonwebtoken';
import { getCrmJwtSecret, requireCrmPermission, requireCrmUser } from '../Middlewares/CrmAuth.js';
import { BdaDeductionModel } from '../Schema_Models/BdaDeduction.js';
import { BdaAttendanceModel } from '../Schema_Models/BdaAttendance.js';
import { pullDeductions } from '../Controllers/PayrollController.js';
import { getAllBdaProfiles, getTrackedBdas } from '../Utils/BdaRegistry.js';
import { isCrmAdmin } from '../Utils/isCrmAdmin.js';
import { workDayOf, workDayStartHour, workMonthOf } from '../Utils/WorkDay.js';
import { activateDeduction, convertFlagToMiss, waiveDeduction } from '../Utils/DeductionEngine.js';
import { DEDUCTION_RULES, buildTotals, getDeductionsMode, monthBoundsIST } from '../Utils/deductionPolicy.js';

// Deductions API (plan 8.3, api-contracts.md). Errors use the shared shape { success:false, error:{ code, message } }.
//
// Auth: every route accepts EITHER a CRM user token (role crm_user) OR the admin token the CRM gets from the
// /admin/analysis gate (role crm_admin). A crm_admin token is an admin by construction. A crm_user is an admin only
// when isCrmAdmin says so (reads the database: role 'admin' or isAdmin true, never the token's bdaRole).

const fail = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });
const norm = (e) => String(e ?? '').trim().toLowerCase();

// requireCrmUser / requireCrmPermission answer in the older { error: 'text' } shape. Re-shape those answers.
function runLegacy(mw, req, res, next) {
  const proxy = {
    code: 401,
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      const text = typeof body?.error === 'string' ? body.error : 'Not allowed';
      return fail(res, this.code, this.code === 403 ? 'forbidden' : 'unauthorized', text);
    },
  };
  return mw(req, proxy, next);
}

/** Accept a crm_admin token or a crm_user token. Sets req.crmAdmin or req.crmUser. */
export function requireCrmUserOrAdmin(req, res, next) {
  const header = String(req.headers?.authorization || '');
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!token) return fail(res, 401, 'unauthorized', 'Missing Authorization bearer token');
  let payload;
  try {
    payload = jwt.verify(token, getCrmJwtSecret());
  } catch {
    return fail(res, 401, 'unauthorized', 'Invalid or expired token');
  }
  if (payload?.role === 'crm_admin') {
    req.crmAdmin = payload;
    return next();
  }
  if (payload?.role === 'crm_user') return runLegacy(requireCrmUser, req, res, next); // also checks the session
  return fail(res, 403, 'forbidden', 'This token cannot use this endpoint');
}

/** True when the request is from an admin (admin token, or a user the database says is an admin). */
async function requestIsAdmin(req) {
  if (req.crmAdmin) return true;
  return isCrmAdmin(req.crmUser);
}

export async function requireAdminLive(req, res, next) {
  try {
    if (await requestIsAdmin(req)) return next();
    return fail(res, 403, 'forbidden', 'Admin access required');
  } catch (err) {
    console.error('[deductionRoutes] admin check failed:', err?.message);
    return fail(res, 503, 'admin_check_failed', 'Could not verify admin access, try again');
  }
}

/** Who to write into waivedBy / reviewedBy. The old password gate issues a token with no email. */
export function actorOf(req) {
  if (req.crmAdmin) return { email: norm(req.crmAdmin.email) || null, name: req.crmAdmin.name || 'Admin' };
  return { email: norm(req.crmUser?.email) || null, name: req.crmUser?.name || null };
}

// ---- response shaping ----------------------------------------------------------------------------------------

const iso = (d) => (d ? new Date(d).toISOString() : null);

/**
 * What the attendance row recorded for the meeting, so a BDA can see why the system did not count them present
 * (for example they joined from a phone, where the extension cannot report). Display only. null when no row exists.
 */
function shapeAttendanceNote(row) {
  if (!row) return null;
  const joined = row.firstJoinedAt || row.joinedAt || null;
  return {
    status: row.status ?? null,
    verdict: row.verdict ?? null,
    joinDevice: row.joinDevice ?? null,
    joinDeviceReason: row.joinDeviceReason ?? null,
    joinedAt: iso(joined),
    leftAt: iso(row.leftAt),
    lateByMs: Number.isFinite(row.lateByMs) ? row.lateByMs : null,
    timeSpentMs: row.durationMs ?? row.cumulativeDurationMs ?? 0,
    verified: Boolean(row.source === 'meet_api' || row.meetApiFinalizedAt),
  };
}

function toRow(d, nameByEmail, attendanceByBooking = new Map()) {
  const ev = d.evidence || {};
  return {
    deductionId: d.deductionId,
    bdaEmail: d.bdaEmail,
    bdaName: nameByEmail.get(d.bdaEmail) || d.bdaEmail.split('@')[0],
    bookingId: d.bookingId,
    clientName: ev.clientName ?? '',
    // Where the fine came from: the automatic engine or a person (admin mark, or an approved BDA report), and
    // whether the call was a Calendly meeting or a Lead Allocation call.
    origin: ev.manualAbsent ? 'manual' : 'auto',
    source: ev.manualAbsent?.kind === 'allocation' ? 'allocation' : 'booking',
    manualAbsent: ev.manualAbsent
      ? {
          kind: ev.manualAbsent.kind ?? null,
          reason: ev.manualAbsent.reason ?? null,
          markedBy: ev.manualAbsent.markedBy ?? null,
          markedByName: ev.manualAbsent.markedByName ?? null,
          at: iso(ev.manualAbsent.at),
          requestId: ev.manualAbsent.requestId ?? null,
        }
      : null,
    rule: d.rule,
    month: d.month,
    // The BDA's working day (a shift that crosses midnight is one day): 'YYYY-MM-DD' of the day the shift began.
    workDay: ev.scheduledStart ? workDayOf(ev.scheduledStart, nameByEmail.hours?.get(d.bdaEmail) ?? null) : null,
    attendance: shapeAttendanceNote(attendanceByBooking.get(`${d.bookingId}|${d.bdaEmail}`)),
    amountInr: d.amountInr,
    tierIndex: d.tierIndex ?? null,
    status: d.status,
    evidence: {
      scheduledStart: iso(ev.scheduledStart),
      windowClosedAt: iso(ev.windowClosedAt),
      signals: ev.signals ?? [],
      bookingStatus: ev.bookingStatus ?? null,
      callSummary: ev.callSummary ?? {},
      clientName: ev.clientName ?? '',
      healthy: ev.healthy ?? null,
      convertedFromFlag: ev.convertedFromFlag ?? null,
      coveredBy: ev.coveredBy ?? [],
      unattributedStaff: ev.unattributedStaff ?? [],
      extensionInCall: ev.extensionInCall ?? null,
      // missed_meeting: 'no_signal' (never seen in time) or 'left_early' (in time, out of the call before the minimum stay).
      absentReason: ev.absentReason ?? null,
      stayMs: Number.isFinite(ev.stayMs) ? ev.stayMs : null,
    },
    waivedBy: d.waivedBy ?? null,
    waivedByName: d.waivedByName ?? null,
    waivedAt: iso(d.waivedAt),
    waiverReason: d.waiverReason ?? null,
    voidedAt: iso(d.voidedAt),
    voidReason: d.voidReason ?? null,
    reviewedBy: d.reviewedBy ?? null,
    reviewedByName: d.reviewedByName ?? null,
    reviewedAt: iso(d.reviewedAt),
    reviewReason: d.reviewReason ?? null,
    createdAt: iso(d.createdAt),
  };
}

async function nameMap() {
  const profiles = await getAllBdaProfiles();
  const names = new Map(profiles.map((p) => [p.email, p.displayName || p.email.split('@')[0]]));
  // Each BDA's work-day boundary hour rides along, so a row can say which working day it belongs to.
  names.hours = new Map(profiles.map((p) => [p.email, workDayStartHour(p)]));
  return names;
}

function parseMonth(raw) {
  if (raw == null || raw === '') return { month: workMonthOf(Date.now()) };
  const month = String(raw);
  return monthBoundsIST(month) ? { month } : { error: true };
}

/** 5 to 500 characters, trimmed. Returns { reason } or { status, code, message }. */
export function validateReason(raw) {
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (reason.length < 5) return { status: 422, code: 'reason_required', message: 'A reason of 5 to 500 characters is required' };
  if (reason.length > 500) return { status: 422, code: 'reason_too_long', message: 'The reason can be at most 500 characters' };
  return { reason };
}

const sendAction = async (res, result) => {
  if (!result.ok) return fail(res, result.status, result.code, result.message);
  return res.status(200).json({ success: true, deduction: toRow(result.deduction, await nameMap()) });
};

// ---- routes ---------------------------------------------------------------------------------------------------

export function registerDeductionRoutes(app) {
  // The fines switch (off / shadow / live), stored in the database so no env var is needed. Admin only.
  app.get('/api/crm/admin/deductions/settings', requireCrmUserOrAdmin, requireAdminLive, (req, res) =>
    res.status(200).json({ success: true, settings: currentDeductionSettings() })
  );
  app.put('/api/crm/admin/deductions/settings', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      const by = req.crmUser?.email || req.crmAdmin?.email || 'admin';
      const before = currentDeductionSettings();
      const out = await saveDeductionSettings({ mode: req.body?.mode, liveFrom: req.body?.liveFrom, by });
      if (!out.ok) return fail(res, out.status, out.code, out.message);
      if (out.settings.mode !== before.mode) {
        const when = out.settings.liveFrom
          ? new Date(out.settings.liveFrom).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
          : null;
        const text = {
          live: `💰 **Fines are LIVE** from ${when} IST (set by ${by}). Meetings from then on are fined per policy; earlier meetings never are.`,
          shadow: `👀 **Fines in SHADOW mode** from ${when} IST (set by ${by}). Rows are created for admins only; nobody is charged.`,
          off: `⏹️ **Fines are OFF** (set by ${by}). No new deduction rows are created; existing ones stay in the ledger.`,
        }[out.settings.mode];
        postAdminChannel(text).catch((err) => console.warn('[deductionRoutes] settings notice failed:', err?.message));
      }
      return res.status(200).json({ success: true, settings: out.settings });
    } catch (err) {
      console.error('[deductionRoutes] settings save failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not save the fines setting');
    }
  });

  // BDA: own rows only. Admin: everyone, optional bdaEmail.
  app.get('/api/crm/deductions', requireCrmUserOrAdmin, async (req, res) => {
    try {
      const parsed = parseMonth(req.query.month);
      if (parsed.error) return fail(res, 422, 'invalid_month', 'month must look like 2026-10');
      const { month } = parsed;

      const admin = await requestIsAdmin(req);
      const requested = norm(req.query.bdaEmail);
      const filter = { month };
      if (admin) {
        if (requested) filter.bdaEmail = requested;
      } else {
        const own = norm(req.crmUser?.email);
        if (!own) return fail(res, 401, 'unauthorized', 'Token has no email');
        if (requested && requested !== own) return fail(res, 403, 'forbidden', 'You can only see your own deductions');
        filter.bdaEmail = own;
        filter.status = { $in: ['active', 'needs_review', 'waived', 'voided'] }; // shadow rows are admin only
      }

      const [docs, names] = await Promise.all([
        BdaDeductionModel.find(filter).sort({ 'evidence.scheduledStart': -1, createdAt: -1 }).lean(),
        nameMap(),
      ]);
      // One query for the whole page, keyed by booking and BDA (allocation calls have no attendance row).
      const rows = docs.length
        ? await BdaAttendanceModel.find({ bookingId: { $in: docs.map((d) => d.bookingId) } }).lean()
        : [];
      const attendanceByBooking = new Map(rows.map((r) => [`${r.bookingId}|${r.bdaEmail}`, r]));
      return res.status(200).json({
        success: true,
        month,
        mode: getDeductionsMode(),
        liveFrom: currentDeductionSettings().liveFrom,
        modeSource: currentDeductionSettings().source,
        rows: docs.map((d) => toRow(d, names, attendanceByBooking)),
        totals: buildTotals(docs), // active rows only, so needs_review ("Under review") never counts
      });
    } catch (err) {
      console.error('[deductionRoutes] list failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not load deductions');
    }
  });

  app.get('/api/crm/deductions/summary', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      const parsed = parseMonth(req.query.month);
      if (parsed.error) return fail(res, 422, 'invalid_month', 'month must look like 2026-10');
      const { month } = parsed;
      const [docs, names, tracked] = await Promise.all([
        BdaDeductionModel.find({ month, status: 'active' }).select('bdaEmail rule amountInr status').lean(),
        nameMap(),
        getTrackedBdas(),
      ]);
      const emails = new Set([...tracked.map((p) => p.email), ...docs.map((d) => d.bdaEmail)]);
      const perBda = [...emails]
        .map((bdaEmail) => {
          const totals = buildTotals(docs.filter((d) => d.bdaEmail === bdaEmail));
          const count = DEDUCTION_RULES.reduce((s, r) => s + totals.byRule[r].count, 0);
          return {
            bdaEmail,
            name: names.get(bdaEmail) || bdaEmail.split('@')[0],
            activeAmountInr: totals.activeAmountInr,
            count,
            byRule: totals.byRule,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      return res.status(200).json({ success: true, month, perBda });
    } catch (err) {
      console.error('[deductionRoutes] summary failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not load the deduction summary');
    }
  });

  app.post('/api/crm/deductions/:deductionId/waive', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      const checked = validateReason(req.body?.reason);
      if (!checked.reason) return fail(res, checked.status, checked.code, checked.message);
      return sendAction(res, await waiveDeduction(String(req.params.deductionId), actorOf(req), checked.reason));
    } catch (err) {
      console.error('[deductionRoutes] waive failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not waive the deduction');
    }
  });

  // Many rows, one reason. Each row is judged on its own (one already resolved does not block the rest) and the
  // answer is 200 with a result per row. Rows are processed in the order given so the month is repriced step by step.
  app.post('/api/crm/deductions/waive-batch', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      const checked = validateReason(req.body?.reason);
      if (!checked.reason) return fail(res, checked.status, checked.code, checked.message);
      const raw = Array.isArray(req.body?.deductionIds) ? req.body.deductionIds : null;
      if (!raw || raw.length === 0) return fail(res, 422, 'no_items', 'Choose at least one deduction');
      const ids = [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))];
      if (ids.length === 0) return fail(res, 422, 'no_items', 'Choose at least one deduction');
      if (ids.length > 100) return fail(res, 422, 'too_many_items', 'Choose at most 100 deductions at a time');
      const actor = actorOf(req);
      const results = [];
      for (const deductionId of ids) {
        try {
          const r = await waiveDeduction(deductionId, actor, checked.reason);
          results.push(r.ok ? { deductionId, ok: true } : { deductionId, ok: false, error: { code: r.code, message: r.message } });
        } catch (err) {
          console.error('[deductionRoutes] waive-batch item failed:', deductionId, err?.message);
          results.push({ deductionId, ok: false, error: { code: 'internal_error', message: 'Could not waive this deduction' } });
        }
      }
      const succeeded = results.filter((r) => r.ok).length;
      return res.status(200).json({ success: true, results, succeeded, failed: results.length - succeeded });
    } catch (err) {
      console.error('[deductionRoutes] waive-batch failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not waive the deductions');
    }
  });

  app.post('/api/crm/deductions/:deductionId/activate', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      const checked = validateReason(req.body?.reason);
      if (!checked.reason) return fail(res, checked.status, checked.code, checked.message);
      const action = req.body?.action ?? 'activate';
      if (action !== 'activate' && action !== 'waive') {
        return fail(res, 422, 'invalid_action', 'action must be "activate" or "waive"');
      }
      return sendAction(
        res,
        await activateDeduction(String(req.params.deductionId), actorOf(req), checked.reason, action)
      );
    } catch (err) {
      console.error('[deductionRoutes] activate failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not update the deduction');
    }
  });

  // Decision D10: an admin turns a "marked present, never joined" flag into a missed meeting.
  app.post(
    '/api/crm/admin/attendance/:bookingId/convert-to-miss',
    requireCrmUserOrAdmin,
    requireAdminLive,
    async (req, res) => {
      try {
        const checked = validateReason(req.body?.reason);
        if (!checked.reason) return fail(res, checked.status, checked.code, checked.message);
        const bdaEmail = norm(req.body?.bdaEmail);
        if (!bdaEmail) return fail(res, 422, 'bda_email_required', 'bdaEmail is required');
        return sendAction(
          res,
          await convertFlagToMiss({
            bookingId: String(req.params.bookingId),
            bdaEmail,
            reason: checked.reason,
            actor: actorOf(req),
          })
        );
      } catch (err) {
        console.error('[deductionRoutes] convert-to-miss failed:', err?.message);
        return fail(res, 500, 'internal_error', 'Could not convert the flag');
      }
    }
  );

  // Payroll "Pull deductions": dry run unless the body says apply:true. The admin token passes; a CRM user needs
  // the same `payroll` permission the other payroll routes ask for.
  const payrollAccess = (req, res, next) =>
    req.crmAdmin ? next() : runLegacy(requireCrmPermission('payroll'), req, res, next);
  app.post('/api/payroll/pull-deductions', requireCrmUserOrAdmin, payrollAccess, pullDeductions);
}
