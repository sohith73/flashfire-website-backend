import { AppSettingModel } from '../Schema_Models/AppSetting.js';
import { AnniversarySendModel } from '../Schema_Models/AnniversarySend.js';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { PageVisitModel } from '../Schema_Models/PageVisit.js';
import wati from './WatiService.js';
import { postAdminChannel } from './attendanceDiscord.js';

// The anniversary WhatsApp send: an approved UTILITY template to the leads a BDA rated hot, warm or cold in
// Aug to Nov 2026, a fixed number a day at a set time, until an end date. All three are edited by an admin in the
// CRM (AppSetting 'anniversary_blast'), so nothing needs a deploy or an env var.
//
// How a day works: every minute tickAnniversaryBlast() checks whether today is due (enabled, not past the end
// date, the clock has reached the send time, today not finished). One backend instance claims the day with a
// lock stored in the database, sends up to the daily limit, and marks the day done. If the server was down at the
// send time, the first tick after it comes back sends that day's batch, so a restart never skips a day.

export const SETTINGS_KEY = 'anniversary_blast';
const RUN_KEY = 'anniversary_blast_run';
export const TEMPLATE_NAME = 'anniversary_book_call_u';
const BOOKING_PAGE = 'https://www.flashfirejobs.com/book-a-demo';
/** The booking page link with UTM tags. The site stores utm_source, utm_medium and utm_campaign and attaches them to the booking. */
/** `content` (the lead's bookingId) rides along as utm_content, so a visit can be tied back to the lead who got the message. */
export const bookingLink = (source, medium, content) =>
  `${BOOKING_PAGE}?utm_source=${source}&utm_medium=${medium}&utm_campaign=anniversary${content ? `&utm_content=${encodeURIComponent(content)}` : ''}`;
export const BOOKING_LINK = bookingLink('whatsapp', 'utility');
export const DEFAULT_SETTINGS = Object.freeze({ enabled: true, dailyLimit: 200, sendTime: '20:30', endDate: '2026-12-21' });
export const MAX_DAILY_LIMIT = 1000;
export const MAX_ATTEMPTS = 3;
// Longer than the longest run: 1000 sends at a 1.2 s gap is about 25 minutes. A crashed run is retried after the lock lapses.
const LOCK_MS = 2 * 60 * 60 * 1000;
const GAP_MS = 1200;
const MAX_CONSECUTIVE_FAILS = 12;
const IST_MS = 5.5 * 3600 * 1000;
// Leads rated 1 Aug 2026 up to (not including) 1 Dec 2026, IST.
const RATED_FROM = new Date(Date.UTC(2026, 7, 1) - IST_MS);
const RATED_TO = new Date(Date.UTC(2026, 11, 1) - IST_MS);
const RANK = { hot: 0, warm: 1, cold: 2 };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const istDay = (d = new Date()) => new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 10);
const istClock = (d = new Date()) => new Date(new Date(d).getTime() + IST_MS).toISOString().slice(11, 16);
const digits = (p) => String(p || '').replace(/\D/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const firstName = (n) => {
  const f = String(n || '').trim().split(/\s+/)[0] || '';
  return f ? f.charAt(0).toUpperCase() + f.slice(1).toLowerCase() : 'there';
};

/** '2026-12-21' -> '21 December 2026'. This is what {{3}} says in the message. */
export function expiryText(endDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(endDate || ''));
  if (!m) return '';
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

const validDate = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};

/**
 * Check what an admin typed. Only the fields present are checked and returned.
 * Returns { ok: true, value } or { ok: false, status: 422, code, message }.
 */
export function validateSettings(input) {
  const body = input && typeof input === 'object' ? input : {};
  const value = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return { ok: false, status: 422, code: 'invalid_enabled', message: 'enabled must be true or false' };
    value.enabled = body.enabled;
  }
  if (body.dailyLimit !== undefined) {
    const n = Number(body.dailyLimit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_DAILY_LIMIT) {
      return { ok: false, status: 422, code: 'invalid_daily_limit', message: `dailyLimit must be a whole number from 1 to ${MAX_DAILY_LIMIT}` };
    }
    value.dailyLimit = n;
  }
  if (body.sendTime !== undefined) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.sendTime))) {
      return { ok: false, status: 422, code: 'invalid_send_time', message: 'sendTime must look like 19:00 (24 hour, IST)' };
    }
    value.sendTime = String(body.sendTime);
  }
  if (body.endDate !== undefined) {
    if (!validDate(body.endDate)) return { ok: false, status: 422, code: 'invalid_end_date', message: 'endDate must look like 2026-12-21' };
    value.endDate = String(body.endDate);
  }
  if (Object.keys(value).length === 0) return { ok: false, status: 422, code: 'nothing_to_save', message: 'Send at least one of enabled, dailyLimit, sendTime, endDate' };
  return { ok: true, value };
}

export async function getSettings() {
  const doc = await AppSettingModel.findOne({ key: SETTINGS_KEY }).lean();
  return { ...DEFAULT_SETTINGS, ...(doc?.value || {}) };
}

export async function saveSettings(input, by) {
  const checked = validateSettings(input);
  if (!checked.ok) return checked;
  const before = await getSettings();
  const next = { ...before, ...checked.value };
  await AppSettingModel.updateOne(
    { key: SETTINGS_KEY },
    { $set: { value: next, updatedBy: by || null, updatedAt: new Date() } },
    { upsert: true }
  );
  return { ok: true, settings: next, before };
}

/**
 * Everyone who could be sent to: rated hot, warm or cold in the window, not paid (on this booking or any other
 * booking with the same phone), a usable phone, one entry per phone (the hottest rating wins).
 * Order: hot, warm, cold, then newest rating first.
 */
export async function buildAudience(deps = {}) {
  const Bookings = deps.Bookings ?? CampaignBookingModel;
  const rated = await Bookings.find({
    'leadTemperature.value': { $in: ['hot', 'warm', 'cold'] },
    'leadTemperature.ratedAt': { $gte: RATED_FROM, $lt: RATED_TO },
  }).select('bookingId clientName clientPhone bookingStatus paymentPlan leadTemperature bookingCreatedAt').lean();
  const paidRows = await Bookings.find({ $or: [{ bookingStatus: 'paid' }, { 'paymentPlan.name': { $exists: true, $ne: null } }] }).select('clientPhone').lean();
  const paidPhones = new Set(paidRows.map((b) => digits(b.clientPhone)).filter(Boolean));

  let paidSkipped = 0;
  let badPhone = 0;
  const byPhone = new Map();
  for (const b of rated) {
    const phone = digits(b.clientPhone);
    if (phone.length < 8 || phone.length > 15) { badPhone += 1; continue; }
    if (b.bookingStatus === 'paid' || b.paymentPlan?.name || paidPhones.has(phone)) { paidSkipped += 1; continue; }
    const cand = { phone, bookingId: b.bookingId, name: b.clientName, temp: b.leadTemperature.value, ratedAt: new Date(b.leadTemperature.ratedAt), createdAt: b.bookingCreatedAt ? new Date(b.bookingCreatedAt) : null };
    const prev = byPhone.get(phone);
    if (!prev || RANK[cand.temp] < RANK[prev.temp]) byPhone.set(phone, cand);
  }
  const audience = [...byPhone.values()].sort((a, b) => RANK[a.temp] - RANK[b.temp] || b.ratedAt - a.ratedAt);
  return { audience, rated: rated.length, paidSkipped, badPhone };
}

async function doneSet(deps = {}) {
  const Sends = deps.Sends ?? AnniversarySendModel;
  const rows = await Sends.find({}).select('phone status attempts').lean();
  return new Set(rows.filter((r) => r.status === 'sent' || (r.attempts ?? 0) >= MAX_ATTEMPTS).map((r) => r.phone));
}

/** Everything the CRM tab shows. */
export async function getStatus(deps = {}, now = new Date()) {
  const Sends = deps.Sends ?? AnniversarySendModel;
  const settings = await getSettings();
  const built = await buildAudience(deps);
  const done = await doneSet(deps);
  const pending = built.audience.filter((c) => !done.has(c.phone));
  const today = istDay(now);
  const dayStart = new Date(new Date(`${today}T00:00:00.000Z`).getTime() - IST_MS);
  const [sentTotal, failedTotal, sentToday, recentFailures, run] = await Promise.all([
    Sends.countDocuments({ status: 'sent' }),
    Sends.countDocuments({ status: 'failed' }),
    Sends.countDocuments({ status: 'sent', sentAt: { $gte: dayStart } }),
    Sends.find({ status: 'failed' }).sort({ failedAt: -1 }).limit(5).select('phone error failedAt attempts').lean(),
    AppSettingModel.findOne({ key: RUN_KEY }).lean(),
  ]);
  const byTemp = (t) => pending.filter((c) => c.temp === t).length;
  const doneToday = run?.value?.doneDay === today;
  // The next send is today until today's batch is done, then tomorrow.
  const tomorrow = new Date(new Date(`${today}T00:00:00.000Z`).getTime() + 24 * 3600 * 1000).toISOString().slice(0, 10);
  const nextDay = doneToday ? tomorrow : today;
  const willSend = settings.enabled && pending.length > 0 && nextDay && nextDay <= settings.endDate;
  return {
    settings,
    expiryText: expiryText(settings.endDate),
    template: TEMPLATE_NAME,
    audience: { total: built.audience.length, rated: built.rated, paidSkipped: built.paidSkipped, badPhone: built.badPhone },
    pending: { total: pending.length, hot: byTemp('hot'), warm: byTemp('warm'), cold: byTemp('cold') },
    sent: { total: sentTotal, today: sentToday, failed: failedTotal },
    lastRunDay: run?.value?.doneDay ?? null,
    nextSend: willSend ? { day: nextDay, time: settings.sendTime } : null,
    recentFailures: recentFailures.map((f) => ({ phone: f.phone, error: f.error, at: f.failedAt, attempts: f.attempts })),
    insights: await getInsights(deps, built, done).catch((err) => {
      console.warn('[AnniversaryBlast] insights failed:', err?.message);
      return null;
    }),
  };
}

const MONTH_KEYS = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];
const monthKey = (d) => (d ? new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 7) : null);

/**
 * What the send has produced so far, all read from rows we already store (the send log, the site's page visits and
 * the bookings), so there is nothing extra to keep in step:
 *  - clicks: visits to the booking page tagged utm_campaign=anniversary, since the first send (earlier ones are tests)
 *  - booked: a NEW booking from a phone we messaged, made after we messaged it
 *  - paid: a phone we messaged that now has a paid booking (paid people are never in the audience, so it is new)
 *  - months: per booking month, how many calls were completed, how many were rated, and how many were sent and how many are still waiting
 */
export async function getInsights(deps = {}, built = null, done = null) {
  const Sends = deps.Sends ?? AnniversarySendModel;
  const Bookings = deps.Bookings ?? CampaignBookingModel;
  const Visits = deps.Visits ?? PageVisitModel;
  const aud = built ?? (await buildAudience(deps));
  const doneSetNow = done ?? (await doneSet(deps));

  const sentRows = await Sends.find({ status: 'sent' }).select('phone bookingId temp sentAt').lean();
  const sentBy = new Map(sentRows.map((r) => [r.phone, r]));
  const sentTimes = sentRows.map((r) => (r.sentAt ? new Date(r.sentAt).getTime() : null)).filter(Boolean);
  const firstSent = sentTimes.length ? new Date(Math.min(...sentTimes)) : null;

  const temps = ['hot', 'warm', 'cold'];
  const byTemp = Object.fromEntries(temps.map((t) => [t, { sent: 0, clicked: 0, booked: 0, paid: 0 }]));
  for (const r of sentRows) if (byTemp[r.temp]) byTemp[r.temp].sent += 1;

  const channels = {};
  let tagged = 0;
  let booked = 0;
  let paid = 0;
  let clickedLeads = 0;
  if (firstSent) {
    const visits = await Visits.find({ utmCampaign: /^\s*anniversary\s*$/i, timestamp: { $gte: firstSent } }).select('visitorId utmSource utmMedium utmContent').lean();
    const people = {};
    const sentIds = new Map(sentRows.filter((r) => r.bookingId).map((r) => [r.bookingId, r]));
    const clicked = new Set();
    for (const v of visits) {
      const key = String(v.utmSource || 'unknown').toLowerCase();
      channels[key] ??= { visits: 0, people: 0 };
      channels[key].visits += 1;
      (people[key] ??= new Set()).add(v.visitorId || `v${channels[key].visits}`);
      if (v.utmContent && sentIds.has(v.utmContent)) clicked.add(v.utmContent);
    }
    for (const k of Object.keys(channels)) channels[k].people = people[k].size;
    clickedLeads = clicked.size;
    for (const id of clicked) { const t = byTemp[sentIds.get(id).temp]; if (t) t.clicked += 1; }

    const fresh = await Bookings.find({ bookingCreatedAt: { $gte: firstSent } }).select('bookingId clientPhone bookingCreatedAt utmCampaign').lean();
    const bookedPhones = new Set();
    for (const b of fresh) {
      if (/^\s*anniversary\s*$/i.test(String(b.utmCampaign || ''))) tagged += 1;
      const ph = digits(b.clientPhone);
      const s = sentBy.get(ph);
      if (s && b.bookingId !== s.bookingId && s.sentAt && new Date(b.bookingCreatedAt) >= new Date(s.sentAt)) bookedPhones.add(ph);
    }
    booked = bookedPhones.size;
    for (const ph of bookedPhones) { const t = byTemp[sentBy.get(ph).temp]; if (t) t.booked += 1; }

    const paidRows = await Bookings.find({ $or: [{ bookingStatus: 'paid' }, { 'paymentPlan.name': { $exists: true, $ne: null } }], updatedAt: { $gte: firstSent } }).select('clientPhone').lean();
    const paidPhones = new Set(paidRows.map((b) => digits(b.clientPhone)).filter((ph) => sentBy.has(ph)));
    paid = paidPhones.size;
    for (const ph of paidPhones) { const t = byTemp[sentBy.get(ph).temp]; if (t) t.paid += 1; }
  }

  const months = Object.fromEntries(MONTH_KEYS.map((m) => [m, { completed: 0, hot: 0, warm: 0, cold: 0, sent: 0, pending: 0 }]));
  if (typeof Bookings.aggregate === 'function') {
    const from = new Date(Date.UTC(2026, 5, 1) - IST_MS);
    const rows = await Bookings.aggregate([
      { $match: { bookingCreatedAt: { $gte: from } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$bookingCreatedAt', timezone: '+05:30' } }, completed: { $sum: { $cond: [{ $eq: ['$bookingStatus', 'completed'] }, 1, 0] } }, hot: { $sum: { $cond: [{ $eq: ['$leadTemperature.value', 'hot'] }, 1, 0] } }, warm: { $sum: { $cond: [{ $eq: ['$leadTemperature.value', 'warm'] }, 1, 0] } }, cold: { $sum: { $cond: [{ $eq: ['$leadTemperature.value', 'cold'] }, 1, 0] } } } },
    ]);
    for (const r of rows) if (months[r._id]) Object.assign(months[r._id], { completed: r.completed, hot: r.hot, warm: r.warm, cold: r.cold });
  }
  // Sent comes from the send log (a person who paid after the message has left the audience but was still sent to).
  const ids = sentRows.map((r) => r.bookingId).filter(Boolean);
  if (ids.length) {
    const made = await Bookings.find({ bookingId: { $in: ids } }).select('bookingCreatedAt').lean();
    for (const b of made) { const m = months[monthKey(b.bookingCreatedAt)]; if (m) m.sent += 1; }
  }
  for (const c of aud.audience) {
    const m = months[monthKey(c.createdAt)];
    if (m && !doneSetNow.has(c.phone)) m.pending += 1;
  }

  return {
    since: firstSent,
    clicks: { channels, clickedLeads, tagged },
    booked,
    paid,
    byTemp,
    months: MONTH_KEYS.map((key) => ({ key, ...months[key], unrated: Math.max(0, months[key].completed - months[key].hot - months[key].warm - months[key].cold) })),
  };
}

/**
 * Send up to `limit` messages to people not yet sent to. Returns { sent, failed, stopped }.
 * A burst of consecutive failures means WATI or the template is down, not that those phones are bad, so the run
 * stops and the trailing failures are not counted against those phones.
 */
export async function sendBatch({ limit, settings, deps = {}, send, gapMs = GAP_MS, now = new Date() }) {
  const Sends = deps.Sends ?? AnniversarySendModel;
  const sender = send ?? ((args) => wati.sendTemplateMessage(args));
  const { audience } = await buildAudience(deps);
  const done = await doneSet(deps);
  const batch = audience.filter((c) => !done.has(c.phone)).slice(0, limit);
  let sent = 0;
  let failed = 0;
  let streak = 0;
  let stopped = false;
  const fails = [];
  for (const c of batch) {
    let res;
    try {
      res = await sender({ mobileNumber: c.phone, templateName: TEMPLATE_NAME, parameters: [firstName(c.name), bookingLink('whatsapp', 'utility', c.bookingId)], campaignId: 'anniversary_utility' });
    } catch (err) {
      res = { success: false, error: err?.message || 'send threw' };
    }
    if (res?.success) {
      sent += 1;
      streak = 0;
      await Sends.updateOne({ phone: c.phone }, { $set: { status: 'sent', sentAt: now, bookingId: c.bookingId, temp: c.temp, error: null }, $inc: { attempts: 1 } }, { upsert: true });
    } else {
      failed += 1;
      streak += 1;
      fails.push({ c, error: String(res?.error || 'unknown').slice(0, 300) });
      if (streak >= MAX_CONSECUTIVE_FAILS) { stopped = true; break; }
    }
    if (gapMs > 0) await sleep(gapMs);
  }
  const keep = stopped ? fails.slice(0, Math.max(0, fails.length - streak)) : fails;
  for (const f of keep) {
    await Sends.updateOne({ phone: f.c.phone }, { $set: { status: 'failed', failedAt: now, bookingId: f.c.bookingId, temp: f.c.temp, error: f.error }, $inc: { attempts: 1 } }, { upsert: true });
  }
  return { sent, failed: keep.length, stopped, attempted: sent + failed };
}

/** True when today's send is due: on, not past the end date, and the clock has reached the send time. */
export function isDue(settings, now = new Date()) {
  return Boolean(settings.enabled) && istDay(now) <= settings.endDate && istClock(now) >= settings.sendTime;
}

/**
 * Called every minute by the cron scheduler. Cheap when nothing is due. When due, one instance takes the day's
 * lock, sends what is left of today's allowance, and marks the day done. Never throws.
 */
export async function tickAnniversaryBlast({ now = new Date(), deps = {}, send, gapMs = GAP_MS } = {}) {
  try {
    const settings = await getSettings();
    if (!isDue(settings, now)) return { ran: false, reason: 'not_due' };
    const today = istDay(now);
    const run = await AppSettingModel.findOne({ key: RUN_KEY }).select('value').lean();
    if (run?.value?.doneDay === today) return { ran: false, reason: 'done_today' };

    await AppSettingModel.updateOne({ key: RUN_KEY }, { $setOnInsert: { value: { doneDay: null, lockUntil: null } } }, { upsert: true }).catch(() => {});
    const claimed = await AppSettingModel.findOneAndUpdate(
      {
        key: RUN_KEY,
        'value.doneDay': { $ne: today },
        $or: [{ 'value.lockUntil': null }, { 'value.lockUntil': { $lt: now } }],
      },
      { $set: { 'value.lockUntil': new Date(now.getTime() + LOCK_MS), updatedAt: now } },
      { returnDocument: 'after' }
    );
    if (!claimed) return { ran: false, reason: 'locked' };

    const Sends = deps.Sends ?? AnniversarySendModel;
    const dayStart = new Date(new Date(`${today}T00:00:00.000Z`).getTime() - IST_MS);
    const already = await Sends.countDocuments({ status: 'sent', sentAt: { $gte: dayStart } });
    const limit = Math.max(0, settings.dailyLimit - already);
    const out = limit > 0 ? await sendBatch({ limit, settings, deps, send, gapMs, now }) : { sent: 0, failed: 0, stopped: false, attempted: 0 };

    if (out.stopped) {
      // Systemic failure: leave the day open, the lock expires and a later tick tries again.
      console.error(`[anniversary] stopped after ${MAX_CONSECUTIVE_FAILS} failures in a row, will retry`);
    } else {
      await AppSettingModel.updateOne({ key: RUN_KEY }, { $set: { 'value.doneDay': today, 'value.lockUntil': null, 'value.lastRun': { at: now, sent: out.sent, failed: out.failed } } });
    }
    console.log(`[anniversary] ${today} sent ${out.sent}, failed ${out.failed}${out.stopped ? ', stopped early' : ''}`);
    postAdminChannel(`📣 **Anniversary WhatsApp**: sent ${out.sent} today, ${out.failed} failed${out.stopped ? ' (stopped early, will retry)' : ''}.`)?.catch?.(() => {});
    return { ran: true, ...out };
  } catch (err) {
    console.error('[anniversary] tick failed:', err?.message || err);
    return { ran: false, reason: 'error', error: err?.message };
  }
}
