import sgMail from '@sendgrid/mail';
import sgClient from '@sendgrid/client';
import { AppSettingModel } from '../Schema_Models/AppSetting.js';
import { ChristmasSendModel } from '../Schema_Models/ChristmasSend.js';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { EmailUnsubscribeModel } from '../Schema_Models/EmailUnsubscribe.js';
import { prepareLeadEmail } from './EmailFooter.js';
import { PageVisitModel } from '../Schema_Models/PageVisit.js';
import { sendChristmasWhatsApp, sendWhatsAppReminder, getWhatsAppStatus } from './ChristmasWhatsApp.js';
import { postAdminChannel } from './attendanceDiscord.js';
import { applyPlainOptions, unsubscribeAsm, DESIGNED_SENDER, DESIGNED_SENDER_NAME } from '../Controllers/DesignedEmailTemplateController.js';

// Christmas 2026 email campaign (brief: Flashfire_Christmas_Email_Marketing_Campaign.pdf).
//
// Who gets what:
//   Rated hot, warm or cold (a completed call a BDA rated): email 01 / 02 / 03, in one batch (scheduleRatedBatch).
//   Hot and warm who have not paid: reminder 05 on 24 Dec and 06 on 25 Dec, at the send time, checked live.
//   Everyone else (no-show, scheduled, canceled, not-scheduled...): email only, at most `dailyLimit` (500) a day, no-shows
//   first with email 04, then the rest with the cold copy 03. Starts `startDay`, runs until the list is done.
// Nobody is sent the same template twice (unique index), paid and unsubscribed addresses are skipped at send time.
// Not built: the 28 Dec no-show follow-up (07); it would need a share of the daily limit.

export const CAMPAIGN = 'christmas2026';
export const SETTINGS_KEY = 'christmas_email';
const RUN_KEY = 'christmas_email_run';
export const OFFER_END = '2026-12-25';
// segments: who the daily send covers (hot, warm, cold are never limited, no-show and other share dailyLimit).
// monthFrom / monthTo: only leads whose booking was made in that range (YYYY-MM, null = no bound).
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true, dailyLimit: 500, sendTime: '21:00', startDay: '2026-12-23', endDay: null,
  segments: ['noshow', 'other'], monthFrom: null, monthTo: null, reminders: true, whatsapp: true,
});
export const SEGMENTS = ['hot', 'warm', 'cold', 'noshow', 'other'];
export const MAX_DAILY_LIMIT = 5000;
export const MAX_ATTEMPTS = 3;
const LOCK_MS = 2 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_FAILS = 12;
const IST_MS = 5.5 * 3600 * 1000;
const SITE = 'https://www.flashfirejobs.com';
const RANK = { hot: 0, warm: 1, cold: 2, noshow: 3, other: 4 };
const TEMPS = ['hot', 'warm', 'cold'];

export const istDay = (d = new Date()) => new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 10);
const istClock = (d = new Date()) => new Date(new Date(d).getTime() + IST_MS).toISOString().slice(11, 16);
const digits = (p) => String(p || '').replace(/\D/g, '');
const normEmail = (e) => String(e || '').trim().toLowerCase();
const validEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function firstName(n) {
  const f = String(n || '').trim().split(/\s+/)[0] || '';
  if (!f || /[@\d]/.test(f)) return 'there';
  return f.charAt(0).toUpperCase() + f.slice(1).toLowerCase();
}

/** A page on the site with the campaign, segment and template tags the site stores on the visit and on the booking. */
export const tagged = (path, templateKey, medium = 'christmas') =>
  `${SITE}${path}?utm_source=email&utm_medium=${medium}&utm_campaign=${CAMPAIGN}&utm_content=${templateKey}`;

// ---------------------------------------------------------------------------------------------------------------------
// Copy. `live: true` lines are about the Christmas offer and are left out once the offer has ended.
// ---------------------------------------------------------------------------------------------------------------------
const TEMPLATES = {
  hot: {
    segment: 'hot', number: '01',
    subject: 'Following up on your Flashfire consultation',
    body: [
      { p: 'I wanted to check in after your consultation with Flashfire, and see whether you have decided on a plan yet.' },
      { p: 'Until December 25, our eligible plans are 20% lower, so if you were waiting for a good moment to start, this week works.', live: true },
      { p: 'Our team handles the job search for you: finding relevant roles, tailoring your resume and submitting the applications by hand. You spend your time preparing for interviews.' },
      { link: 'The plans are here:', path: '/pricing', label: 'flashfirejobs.com/pricing' },
      { p: 'If you have any questions, just reply to this email.' },
    ],
    sign: 'Best,',
  },
  warm: {
    segment: 'warm', number: '02',
    subject: 'A quick note about your job search',
    body: [
      { p: 'How many hours did job applications take from you this year?' },
      { p: 'With Flashfire, our team does that part for you:' },
      { list: ['Roles filtered to your preferences', 'Your resume tailored to each job description', 'Applications submitted by hand by our team', 'A tracker so you can see where each one stands'] },
      { p: 'For this week only, eligible plans are 20% lower (until December 25).', live: true },
      { link: 'You can look at the plans here:', path: '/pricing', label: 'flashfirejobs.com/pricing' },
      { p: 'Reply to this email if you want help picking one.' },
    ],
    sign: 'Happy Holidays,',
  },
  cold: {
    segment: 'cold', number: '03',
    subject: 'Still searching for your next job?',
    body: [
      { p: "If you're still looking for your next role, we'd be glad to help." },
      { p: 'At Flashfire, our team finds relevant jobs, optimizes your resume and applies on your behalf. Our Executive plan covers up to 1,200 applications.' },
      { p: 'Eligible plans are also 20% lower until December 25.', live: true },
      { link: 'More about how it works:', path: '/', label: 'flashfirejobs.com' },
    ],
    sign: 'Happy Holidays,',
  },
  noshow: {
    segment: 'noshow', number: '04',
    subject: 'Missed your Flashfire consultation? Let\u2019s reschedule.',
    body: [
      { p: "We noticed you couldn't make it to your scheduled consultation with Flashfire." },
      { p: 'No worries - we understand things get busy, especially during the holiday season.', alt: 'No worries - we understand things get busy.' },
      { p: "We'd love to reconnect and talk about how our team can help with your job search." },
      { p: 'Eligible plans are also 20% lower until December 25.', live: true },
      { link: 'You can book another time that works for you here:', path: '/book-a-demo', label: 'flashfirejobs.com/book-a-demo' },
      { p: 'Looking forward to speaking with you.' },
    ],
    sign: 'Best,',
  },
  eve: {
    segment: 'reminder', number: '05',
    subject: 'Reminder about your Flashfire plan',
    body: [
      { p: 'A quick reminder that the 20% reduction on eligible Flashfire plans ends tomorrow, December 25.' },
      { p: 'If you were planning to let our team handle your applications, you can still pick a plan until then.' },
      { link: 'Plans:', path: '/pricing', label: 'flashfirejobs.com/pricing' },
      { p: 'Reply here if you have questions.' },
    ],
    sign: 'Happy Holidays,',
  },
  final: {
    segment: 'reminder', number: '06',
    subject: 'Last day for the Flashfire plan pricing',
    body: [
      { p: 'Merry Christmas.' },
      { p: 'Today is the last day eligible Flashfire plans are 20% lower.' },
      { p: "If you've been waiting for the right time to start, you can still do it today." },
      { link: 'Plans:', path: '/pricing', label: 'flashfirejobs.com/pricing' },
    ],
    sign: 'Best,',
  },
};
export const TEMPLATE_KEYS = Object.keys(TEMPLATES);

/**
 * Every email is "Hi {name}," then these lines, then the sign-off. Returns { subject, html, text }.
 * All six are written to look like a person's mail, not a promotion: no card, banner or button, one plain link, and
 * the 20% sits in a sentence instead of the subject. Gmail sorts on this look (and on sender history), so keep it so.
 */
export function renderEmail(key, name, { live = true } = {}) {
  const t = TEMPLATES[key];
  if (!t) throw new Error(`unknown template ${key}`);
  const hi = `Hi ${firstName(name)},`;
  const lines = t.body.filter((l) => live || !l.live).map((l) => (!live && l.alt ? { ...l, p: l.alt } : l));
  const sign = live ? t.sign : 'Best,';
  const url = (l) => tagged(l.path, key, key === 'noshow' ? 'rebook' : 'christmas');

  const text = [hi, ...lines.map((l) => (l.p ? l.p : l.list ? l.list.map((i) => `- ${i}`).join('\n') : `${l.link} ${url(l)}`)), `${sign}\nTeam Flashfire`].join('\n\n');

  const inner = [
    `<p style="margin:0 0 14px;">${esc(hi)}</p>`,
    ...lines.map((l) => {
      if (l.p) return `<p style="margin:0 0 14px;">${esc(l.p)}</p>`;
      if (l.list) return `<ul style="margin:0 0 14px;padding-left:20px;">${l.list.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`;
      return `<p style="margin:0 0 14px;">${esc(l.link)} <a href="${esc(url(l))}">${esc(l.label)}</a></p>`;
    }),
    `<p style="margin:0;">${esc(sign)}<br/>Team Flashfire</p>`,
  ].join('');
  return { subject: t.subject, html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222222;">${inner}</div>`, text };
}

// ---------------------------------------------------------------------------------------------------------------------
// Audience
// ---------------------------------------------------------------------------------------------------------------------

/**
 * One entry per email address, in send order (hot, warm, cold, no-show, other; newest booking first). Skips bad
 * addresses, anyone who paid (on any booking with the same email or phone) and anyone who unsubscribed.
 */
export async function buildAudience(deps = {}) {
  const Bookings = deps.Bookings ?? CampaignBookingModel;
  const Unsub = deps.Unsub ?? EmailUnsubscribeModel;
  const rows = await Bookings.find({}).select('bookingId clientName clientEmail clientPhone bookingStatus paymentPlan leadTemperature bookingCreatedAt').lean();
  const unsub = new Set((await Unsub.find({}).select('email').lean()).map((r) => normEmail(r.email)));
  const paidEmails = new Set();
  const paidPhones = new Set();
  for (const b of rows) {
    if (b.bookingStatus === 'paid' || b.paymentPlan?.name) {
      if (b.clientEmail) paidEmails.add(normEmail(b.clientEmail));
      if (digits(b.clientPhone)) paidPhones.add(digits(b.clientPhone));
    }
  }
  const skipped = { badEmail: 0, paid: 0, unsubscribed: 0 };
  const best = new Map();
  for (const b of rows) {
    const email = normEmail(b.clientEmail);
    if (!validEmail(email)) { skipped.badEmail += 1; continue; }
    if (paidEmails.has(email) || paidPhones.has(digits(b.clientPhone))) { skipped.paid += 1; continue; }
    if (unsub.has(email)) { skipped.unsubscribed += 1; continue; }
    const temp = b.leadTemperature?.value;
    const segment = TEMPS.includes(temp) ? temp : b.bookingStatus === 'no-show' ? 'noshow' : 'other';
    const cand = { email, name: b.clientName, segment, bookingId: b.bookingId, at: b.bookingCreatedAt ? new Date(b.bookingCreatedAt).getTime() : 0 };
    cand.month = cand.at ? new Date(cand.at + IST_MS).toISOString().slice(0, 7) : null;
    const prev = best.get(email);
    if (!prev || RANK[segment] < RANK[prev.segment] || (RANK[segment] === RANK[prev.segment] && cand.at > prev.at)) best.set(email, cand);
  }
  const audience = [...best.values()].sort((a, b) => RANK[a.segment] - RANK[b.segment] || b.at - a.at);
  // The same person counted once per segment: skipped counts are per booking row, so they are rough.
  return { audience, skipped };
}

const FIRST_TOUCH = ['hot', 'warm', 'cold', 'noshow'];
/** Segments that share the daily limit. Rated leads (hot, warm, cold) are not limited. */
const LIMITED = ['noshow', 'other'];
async function handledSet(deps, templateKeys) {
  const Sends = deps.Sends ?? ChristmasSendModel;
  const rows = await Sends.find({ templateKey: { $in: templateKeys } }).select('email status attempts').lean();
  return new Set(rows.filter((r) => r.status !== 'failed' || (r.attempts ?? 0) >= MAX_ATTEMPTS).map((r) => r.email));
}

/** First-touch template for a segment, and whether it is a first touch to be counted in the daily limit. */
const firstTouchKey = (segment) => (segment === 'other' ? 'cold' : segment);

// ---------------------------------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------------------------------

let sgReady = false;
function ensureSendGrid() {
  if (sgReady) return;
  sgMail.setApiKey(process.env.SENDGRID_API_KEY_1);
  sgClient.setApiKey(process.env.SENDGRID_API_KEY_1);
  sgReady = true;
}

/** A SendGrid batch id, so a scheduled batch can be cancelled until it goes out. */
export async function createBatchId() {
  ensureSendGrid();
  const [res] = await sgClient.request({ url: '/v3/mail/batch', method: 'POST' });
  return res.body.batch_id;
}

/** The SendGrid message for one address, or null when they have unsubscribed. Pure apart from the unsubscribe lookup. */
export async function buildMessage(c, key, { live = true, sendAt, batchId, isUnsub } = {}) {
  const r = renderEmail(key, c.name, { live });
  const msg = {
    to: c.email,
    from: { email: DESIGNED_SENDER, name: DESIGNED_SENDER_NAME },
    subject: r.subject,
    html: r.html,
    categories: [CAMPAIGN, `${CAMPAIGN}_${key}`],
    customArgs: { campaign: CAMPAIGN, template: key },
    ...unsubscribeAsm(),
  };
  if (sendAt) { msg.sendAt = Math.floor(new Date(sendAt).getTime() / 1000); msg.batchId = batchId; }
  if (!(await prepareLeadEmail(msg, { designed: true, ...(isUnsub ? { isUnsub } : {}) }))) return null;
  return applyPlainOptions(msg, r.text);
}

const defaultSender = async (msg) => {
  ensureSendGrid();
  await sgMail.send(msg);
  return { success: true };
};

/**
 * Send `key` to each candidate not already handled for it. Stops (and reports it) after a run of failures, which
 * means SendGrid is down, not that those addresses are bad. Each success or failure is written to the send log.
 */
export async function sendTo(list, key, { limit = Infinity, day, now = new Date(), live = true, deps = {}, send = defaultSender, sendAt, batchId, gapMs = 0 } = {}) {
  const Sends = deps.Sends ?? ChristmasSendModel;
  const handled = await handledSet(deps, [key]);
  const todo = list.filter((c) => !handled.has(c.email)).slice(0, limit);
  let sent = 0;
  let failed = 0;
  let skipped = 0;
  let streak = 0;
  let stopped = false;
  const fails = [];
  for (const c of todo) {
    let res;
    try {
      const msg = await buildMessage(c, key, { live, sendAt, batchId, isUnsub: deps.isUnsub });
      if (!msg) { skipped += 1; continue; }
      res = await send(msg);
    } catch (err) {
      res = { success: false, error: err?.response?.body?.errors?.[0]?.message || err?.message || 'send threw' };
    }
    if (res?.success) {
      sent += 1;
      streak = 0;
      await Sends.updateOne({ email: c.email, templateKey: key }, { $set: { segment: c.segment, status: sendAt ? 'scheduled' : 'sent', day, bookingId: c.bookingId ?? null, batchId: batchId ?? null, sendAt: sendAt ?? null, sentAt: sendAt ? null : now, error: null }, $inc: { attempts: 1 } }, { upsert: true });
    } else {
      failed += 1;
      streak += 1;
      fails.push({ c, error: String(res?.error || 'unknown').slice(0, 300) });
      if (streak >= MAX_CONSECUTIVE_FAILS) { stopped = true; break; }
    }
    if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
  }
  const keep = stopped ? fails.slice(0, Math.max(0, fails.length - streak)) : fails;
  for (const f of keep) {
    await Sends.updateOne({ email: f.c.email, templateKey: key }, { $set: { segment: f.c.segment, status: 'failed', day, bookingId: f.c.bookingId ?? null, error: f.error }, $inc: { attempts: 1 } }, { upsert: true });
  }
  return { sent, failed: keep.length, skipped, stopped, attempted: sent + failed };
}

/**
 * Rated leads (hot, warm, cold): one batch, each with its own email (01, 02, 03), scheduled with SendGrid for `sendAt`
 * so it can be cancelled with the returned batchId until then.
 */
export async function scheduleRatedBatch({ sendAt, deps = {}, send, now = new Date() }) {
  const { audience } = await buildAudience(deps);
  const batchId = deps.batchId ?? (send ? 'test-batch' : await createBatchId());
  const day = istDay(sendAt);
  const out = {};
  for (const seg of TEMPS) {
    out[seg] = await sendTo(audience.filter((c) => c.segment === seg), seg, { day, now, deps, send, sendAt, batchId, live: day <= OFFER_END });
  }
  return { batchId, sendAt, ...out };
}

// ---------------------------------------------------------------------------------------------------------------------
// Settings, status, daily tick
// ---------------------------------------------------------------------------------------------------------------------

const validDay = (d) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || ''));
  if (!m) return false;
  const x = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return x.getUTCFullYear() === Number(m[1]) && x.getUTCMonth() === Number(m[2]) - 1 && x.getUTCDate() === Number(m[3]);
};
const validMonth = (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
const bad = (code, message) => ({ ok: false, status: 422, code, message });

/** Check an admin's update. Returns { ok: true, value } with only the fields sent, or { ok: false, status, code, message }. */
export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return bad('invalid_body', 'Send a JSON object');
  const out = {};
  if ('enabled' in input) { if (typeof input.enabled !== 'boolean') return bad('invalid_enabled', 'enabled must be true or false'); out.enabled = input.enabled; }
  if ('whatsapp' in input) { if (typeof input.whatsapp !== 'boolean') return bad('invalid_whatsapp', 'whatsapp must be true or false'); out.whatsapp = input.whatsapp; }
  if ('reminders' in input) { if (typeof input.reminders !== 'boolean') return bad('invalid_reminders', 'reminders must be true or false'); out.reminders = input.reminders; }
  if ('dailyLimit' in input) {
    const n = input.dailyLimit;
    if (!Number.isInteger(n) || n < 1 || n > MAX_DAILY_LIMIT) return bad('invalid_daily_limit', `dailyLimit must be a whole number from 1 to ${MAX_DAILY_LIMIT}`);
    out.dailyLimit = n;
  }
  if ('sendTime' in input) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(input.sendTime))) return bad('invalid_send_time', 'sendTime must look like 09:00 (24 hour clock, IST)');
    out.sendTime = input.sendTime;
  }
  for (const k of ['startDay', 'endDay']) {
    if (!(k in input)) continue;
    const v = input[k] === '' ? null : input[k];
    if (v !== null && !validDay(v)) return bad(`invalid_${k === 'startDay' ? 'start_day' : 'end_day'}`, `${k} must look like 2026-12-24`);
    if (k === 'startDay' && v === null) return bad('invalid_start_day', 'startDay is required');
    out[k] = v;
  }
  if ('segments' in input) {
    const seg = input.segments;
    if (!Array.isArray(seg) || seg.length === 0 || !seg.every((x) => SEGMENTS.includes(x))) return bad('invalid_segments', `segments must be a non-empty list of ${SEGMENTS.join(', ')}`);
    out.segments = SEGMENTS.filter((x) => seg.includes(x));
  }
  for (const k of ['monthFrom', 'monthTo']) {
    if (!(k in input)) continue;
    const v = input[k] === '' ? null : input[k];
    if (v !== null && !validMonth(v)) return bad(`invalid_${k === 'monthFrom' ? 'month_from' : 'month_to'}`, `${k} must look like 2026-08`);
    out[k] = v;
  }
  if (Object.keys(out).length === 0) return bad('nothing_to_save', 'Send at least one setting to change');
  return { ok: true, value: out };
}

export async function saveSettings(input, by) {
  const checked = validateSettings(input);
  if (!checked.ok) return checked;
  const before = await getSettings();
  const next = { ...before, ...checked.value };
  if (next.endDay && next.endDay < next.startDay) return bad('invalid_end_day', 'endDay is before startDay');
  if (next.monthFrom && next.monthTo && next.monthFrom > next.monthTo) return bad('invalid_months', 'monthFrom is after monthTo');
  await AppSettingModel.updateOne({ key: SETTINGS_KEY }, { $set: { value: next, updatedBy: by || null, updatedAt: new Date() } }, { upsert: true });
  return { ok: true, settings: next, before };
}

const inMonths = (c, s) => (!s.monthFrom || (c.month && c.month >= s.monthFrom)) && (!s.monthTo || (c.month && c.month <= s.monthTo));

export async function getSettings() {
  const row = await AppSettingModel.findOne({ key: SETTINGS_KEY }).select('value').lean();
  return { ...DEFAULT_SETTINGS, ...(row?.value || {}) };
}

/** Claim one job for one day: true for exactly one caller. */
async function claim(job, day, now) {
  await AppSettingModel.updateOne({ key: RUN_KEY }, { $setOnInsert: { value: {} } }, { upsert: true }).catch(() => {});
  const doneK = `value.${job}.doneDay`;
  const lockK = `value.${job}.lockUntil`;
  const got = await AppSettingModel.findOneAndUpdate(
    { key: RUN_KEY, [doneK]: { $ne: day }, $or: [{ [lockK]: null }, { [lockK]: { $exists: false } }, { [lockK]: { $lt: now } }] },
    { $set: { [lockK]: new Date(now.getTime() + LOCK_MS), updatedAt: now } },
    { returnDocument: 'after' }
  );
  return Boolean(got);
}
const finish = (job, day, summary) => AppSettingModel.updateOne({ key: RUN_KEY }, { $set: { [`value.${job}.doneDay`]: day, [`value.${job}.lockUntil`]: null, [`value.${job}.last`]: summary } });

/** Hot and warm who got the offer and still have not paid (checked now, not when the batch was planned). */
async function reminderAudience(deps) {
  const { audience } = await buildAudience(deps);
  const got = await handledSet(deps, ['hot', 'warm']);
  return audience.filter((c) => (c.segment === 'hot' || c.segment === 'warm') && got.has(c.email));
}

/**
 * Called every minute. At the send time of each day it runs what is due that day, once: the 500 a day to everyone who
 * is not rated (from startDay), and the reminders on 24 and 25 Dec. Never throws.
 */
export async function tickChristmasEmail({ now = new Date(), deps = {}, send, gapMs = 0 } = {}) {
  try {
    const s = await getSettings();
    const today = istDay(now);
    if (!s.enabled || istClock(now) < s.sendTime || today < s.startDay || (s.endDay && today > s.endDay)) return { ran: false, reason: 'not_due' };
    const results = {};
    const live = today <= OFFER_END;

    const jobs = [];
    if (s.reminders && today === '2026-12-24') jobs.push({ job: 'eve', key: 'eve' });
    if (s.reminders && today === '2026-12-25') jobs.push({ job: 'final', key: 'final' });
    for (const { job, key } of jobs) {
      if (!(await claim(job, today, now))) continue;
      const list = await reminderAudience(deps);
      const out = await sendTo(list, key, { day: today, now, deps, send, gapMs, live: true });
      if (!out.stopped) await finish(job, today, { at: now, ...out });
      results[job] = out;
      postAdminChannel(`🎄 **Christmas email ${key}**: sent ${out.sent}, failed ${out.failed}${out.stopped ? ' (stopped early, will retry)' : ''}.`)?.catch?.(() => {});
    }

    if (await claim('daily', today, now)) {
      const Sends = deps.Sends ?? ChristmasSendModel;
      const already = await Sends.countDocuments({ day: today, segment: { $in: LIMITED }, status: { $in: ['sent', 'scheduled'] } });
      let room = Math.max(0, s.dailyLimit - already);
      const { audience } = await buildAudience(deps);
      const done = await handledSet(deps, FIRST_TOUCH);
      const waiting = audience.filter((c) => s.segments.includes(c.segment) && inMonths(c, s) && !done.has(c.email));
      const out = { sent: 0, failed: 0, skipped: 0, stopped: false, attempted: 0 };
      for (const seg of SEGMENTS) {
        const group = waiting.filter((c) => c.segment === seg);
        const limited = LIMITED.includes(seg);
        if (!group.length || (limited && room <= 0)) continue;
        const r = await sendTo(group, firstTouchKey(seg), { limit: limited ? room : Infinity, day: today, now, deps, send, gapMs, live });
        for (const k of ['sent', 'failed', 'skipped', 'attempted']) out[k] += r[k];
        if (limited) room -= r.sent;
        if (r.stopped) { out.stopped = true; break; }
      }
      if (!out.stopped) await finish('daily', today, { at: now, ...out, left: Math.max(0, waiting.length - out.sent) });
      results.daily = out;
      console.log(`[christmas] ${today} daily sent ${out.sent}, failed ${out.failed}${out.stopped ? ', stopped early' : ''}`);
      postAdminChannel(`🎄 **Christmas email daily send**: sent ${out.sent} today, ${out.failed} failed, ${Math.max(0, waiting.length - out.sent)} still waiting${out.stopped ? ' (stopped early, will retry)' : ''}.`)?.catch?.(() => {});
    }
    if (s.whatsapp && (await claim('whatsapp', today, now))) {
      const out = await sendChristmasWhatsApp({ deps, send: deps.waSend, gapMs: deps.waGapMs, now });
      if (!out.stopped) await finish('whatsapp', today, { at: now, ...out });
      results.whatsapp = out;
      console.log(`[christmas] ${today} whatsapp sent ${out.sent}, failed ${out.failed}${out.stopped ? ', stopped early' : ''}`);
      postAdminChannel(`🎄 **Christmas WhatsApp**: sent ${out.sent}, failed ${out.failed}${out.stopped ? ' (stopped early, will retry)' : ''}.`)?.catch?.(() => {});
    }
    // Both switches apply: it is a WhatsApp message and a reminder. 24 Dec only, the message says "until December 25".
    if (s.whatsapp && s.reminders && today === '2026-12-24' && (await claim('whatsappReminder', today, now))) {
      const out = await sendWhatsAppReminder({ deps, send: deps.waSend, gapMs: deps.waGapMs, now });
      if (!out.stopped) await finish('whatsappReminder', today, { at: now, ...out });
      results.whatsappReminder = out;
      console.log(`[christmas] ${today} whatsapp reminder sent ${out.sent}, failed ${out.failed}${out.stopped ? ', stopped early' : ''}`);
      postAdminChannel(`🎄 **Christmas WhatsApp reminder**: sent ${out.sent}, failed ${out.failed}${out.stopped ? ' (stopped early, will retry)' : ''}.`)?.catch?.(() => {});
    }
    return { ran: Object.keys(results).length > 0, results };
  } catch (err) {
    console.error('[christmas] tick failed:', err?.message || err);
    return { ran: false, reason: 'error', error: err?.message };
  }
}

const TEMPLATE_INFO = TEMPLATE_KEYS.map((key) => ({ key, number: TEMPLATES[key].number, subject: TEMPLATES[key].subject, segment: TEMPLATES[key].segment }));

/** Everything the CRM tab shows: settings, queue, what has gone out, and what it produced. */
export async function getStatus(deps = {}, now = new Date()) {
  const Sends = deps.Sends ?? ChristmasSendModel;
  const Bookings = deps.Bookings ?? CampaignBookingModel;
  const Visits = deps.Visits ?? PageVisitModel;
  const settings = await getSettings();
  const { audience, skipped } = await buildAudience(deps);
  const done = await handledSet(deps, FIRST_TOUCH);
  const today = istDay(now);

  const rows = await Sends.find({}).select('email segment templateKey status day sendAt sentAt batchId').lean();
  // A scheduled send whose time has passed has gone out.
  for (const r of rows) if (r.status === 'scheduled' && r.sendAt && new Date(r.sendAt) <= now) r.status = 'sent';
  const count = (f) => rows.filter(f).length;
  const sent = {
    total: count((r) => r.status === 'sent'),
    scheduled: count((r) => r.status === 'scheduled'),
    failed: count((r) => r.status === 'failed'),
    today: count((r) => r.status === 'sent' && r.day === today),
  };
  const sched = rows.filter((r) => r.status === 'scheduled');
  const scheduledAt = sched.length ? new Date(Math.min(...sched.map((r) => new Date(r.sendAt).getTime()))) : null;

  const segs = Object.fromEntries(SEGMENTS.map((k) => [k, { audience: 0, handled: 0, waiting: 0 }]));
  const monthMap = {};
  for (const c of audience) {
    const isDone = done.has(c.email);
    segs[c.segment].audience += 1;
    segs[c.segment][isDone ? 'handled' : 'waiting'] += 1;
    if (c.month) {
      const m = (monthMap[c.month] ??= Object.fromEntries(SEGMENTS.map((k) => [k, 0])));
      m[c.segment] += 1;
      m.handled = (m.handled ?? 0) + (isDone ? 1 : 0);
      m.waiting = (m.waiting ?? 0) + (isDone ? 0 : 1);
    }
  }
  const selected = audience.filter((c) => settings.segments.includes(c.segment) && inMonths(c, settings) && !done.has(c.email));
  const waitingNow = { total: selected.length, ...Object.fromEntries(SEGMENTS.map((k) => [k, selected.filter((c) => c.segment === k).length])) };

  // What it produced: visits tagged with the campaign, and new bookings or payments from people we emailed.
  const sentRows = rows.filter((r) => r.status === 'sent' || r.status === 'scheduled');
  const when = new Map();
  for (const r of sentRows) { const t = new Date(r.sentAt || r.sendAt).getTime(); if (!when.has(r.email) || t < when.get(r.email).t) when.set(r.email, { t, segment: r.segment }); }
  const firstSent = sentRows.length ? new Date(Math.min(...sentRows.map((r) => new Date(r.sentAt || r.sendAt).getTime()))) : null;
  const perTpl = Object.fromEntries(TEMPLATE_KEYS.map((k) => [k, { scheduled: 0, sent: 0, failed: 0, visits: 0, people: 0 }]));
  for (const r of rows) if (perTpl[r.templateKey]) perTpl[r.templateKey][r.status] += 1;
  const results = { visits: 0, people: 0, booked: 0, paid: 0, tagged: 0, bySegment: Object.fromEntries(['hot', 'warm', 'cold', 'noshow', 'other'].map((k) => [k, { sent: 0, booked: 0, paid: 0 }])) };
  for (const v of when.values()) if (results.bySegment[v.segment]) results.bySegment[v.segment].sent += 1;
  if (firstSent && firstSent <= now) {
    const visits = await Visits.find({ utmCampaign: CAMPAIGN, timestamp: { $gte: firstSent } }).select('visitorId utmContent').lean();
    const who = new Set();
    const whoBy = {};
    for (const v of visits) {
      results.visits += 1;
      who.add(v.visitorId);
      if (perTpl[v.utmContent]) { perTpl[v.utmContent].visits += 1; (whoBy[v.utmContent] ??= new Set()).add(v.visitorId); }
    }
    results.people = who.size;
    for (const k of Object.keys(whoBy)) perTpl[k].people = whoBy[k].size;
    const fresh = await Bookings.find({ bookingCreatedAt: { $gte: firstSent } }).select('clientEmail bookingCreatedAt utmCampaign').lean();
    const bookedBy = new Set();
    for (const b of fresh) {
      if (b.utmCampaign === CAMPAIGN) results.tagged += 1;
      const w = when.get(normEmail(b.clientEmail));
      if (w && new Date(b.bookingCreatedAt).getTime() >= w.t) bookedBy.add(normEmail(b.clientEmail));
    }
    results.booked = bookedBy.size;
    for (const e of bookedBy) results.bySegment[when.get(e).segment].booked += 1;
    const paidRows = await Bookings.find({ $or: [{ bookingStatus: 'paid' }, { 'paymentPlan.name': { $exists: true, $ne: null } }], updatedAt: { $gte: firstSent } }).select('clientEmail').lean();
    const paidBy = new Set(paidRows.map((b) => normEmail(b.clientEmail)).filter((e) => when.has(e)));
    results.paid = paidBy.size;
    for (const e of paidBy) results.bySegment[when.get(e).segment].paid += 1;
  }

  const run = await AppSettingModel.findOne({ key: RUN_KEY }).select('value').lean();
  const lastDay = run?.value?.daily?.doneDay ?? null;
  const next = settings.enabled && waitingNow.total > 0 && (!settings.endDay || today <= settings.endDay);
  const day = lastDay === today ? new Date(new Date(`${today}T00:00:00.000Z`).getTime() + 86400000).toISOString().slice(0, 10) : today;
  const nextDay = day < settings.startDay ? settings.startDay : day;
  return {
    settings,
    offerEnd: OFFER_END,
    templates: TEMPLATE_INFO.map((t) => ({ ...t, ...perTpl[t.key] })),
    audience: { total: audience.length, segments: segs, skipped },
    queue: waitingNow,
    months: Object.keys(monthMap).sort().map((key) => ({ key, ...monthMap[key] })),
    sent,
    whatsapp: await getWhatsAppStatus(deps),
    scheduled: scheduledAt ? { count: sent.scheduled, sendAt: scheduledAt } : null,
    results,
    lastRunDay: lastDay,
    nextSend: next && (!settings.endDay || nextDay <= settings.endDay) ? { day: nextDay, time: settings.sendTime } : null,
  };
}
