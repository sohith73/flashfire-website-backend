import sgMail from '@sendgrid/mail';
import sgClient from '@sendgrid/client';
import { AppSettingModel } from '../Schema_Models/AppSetting.js';
import { ChristmasSendModel } from '../Schema_Models/ChristmasSend.js';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { EmailUnsubscribeModel } from '../Schema_Models/EmailUnsubscribe.js';
import { prepareLeadEmail } from './EmailFooter.js';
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
export const DEFAULT_SETTINGS = Object.freeze({ enabled: true, dailyLimit: 500, sendTime: '09:00', startDay: '2026-12-24' });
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
    segment: 'hot', branded: true, number: '01',
    subject: 'Your Christmas offer: Get 20% OFF Flashfire',
    body: [
      { p: 'Still thinking about getting started with Flashfire?' },
      { p: "We're making that decision a little easier this Christmas." },
      { p: "For a limited time, we're offering an exclusive 20% discount on eligible Flashfire plans." },
      { p: 'Let our team take care of your job search, from finding relevant opportunities and tailoring your resume to manually submitting applications on your behalf.' },
      { p: 'You focus on preparing for interviews while we handle the applications.' },
      { cta: 'Claim 20% OFF', lead: 'Claim your 20% discount here:', path: '/pricing' },
      { p: 'Offer valid until December 25.' },
      { p: "Let's make 2027 the year you take the next step in your career." },
    ],
    sign: 'Best,',
  },
  warm: {
    segment: 'warm', branded: true, number: '02',
    subject: 'Start 2027 with a smarter job search - 20% OFF',
    body: [
      { p: 'How much time did you spend applying for jobs this year?' },
      { p: 'Imagine starting the new year without having to spend hours searching for opportunities, tailoring resumes and filling out repetitive application forms.' },
      { p: 'With Flashfire, you get:' },
      { list: ['Job opportunities filtered according to your preferences', 'AI-optimized resumes tailored to job descriptions', 'Applications manually submitted by our dedicated team', 'A personalized application tracker to monitor your progress'] },
      { p: "This Christmas, we're offering 20% OFF eligible Flashfire plans." },
      { p: 'Let us handle the applications while you focus on your career.' },
      { cta: 'Get started', lead: 'Get started:', path: '/pricing' },
      { p: 'Offer ends December 25.' },
    ],
    sign: 'Happy Holidays,',
  },
  cold: {
    segment: 'cold', branded: false, number: '03',
    subject: 'Still searching for your next job?',
    body: [
      { p: "If you're still looking for your next career opportunity, we'd love to help." },
      { p: 'At Flashfire, our dedicated team helps job seekers save time by finding relevant jobs, optimizing resumes and manually applying on their behalf.' },
      { p: 'With our Executive plan, we can handle up to 1,200 job applications for you.' },
      { p: "And as a Christmas special, we're offering 20% OFF eligible plans.", live: true },
      { p: "If you're planning to accelerate your job search in 2027, now is a great time to explore Flashfire." },
      { link: 'Learn more:', path: '/', label: 'https://www.flashfirejobs.com' },
    ],
    sign: 'Happy Holidays,',
  },
  noshow: {
    segment: 'noshow', branded: false, number: '04',
    subject: 'Missed your Flashfire consultation? Let\u2019s reschedule.',
    body: [
      { p: "We noticed you couldn't make it to your scheduled consultation with Flashfire." },
      { p: 'No worries - we understand things get busy, especially during the holiday season.', alt: 'No worries - we understand things get busy.' },
      { p: "We'd love to reconnect and discuss how our team can help you accelerate your job search." },
      { p: "We're also offering a special 20% Christmas discount on eligible plans until December 25.", live: true },
      { link: 'Book another consultation at a time that works for you:', path: '/book-a-demo' },
      { p: 'Looking forward to speaking with you!' },
    ],
    sign: 'Best,',
  },
  eve: {
    segment: 'reminder', branded: true, number: '05',
    subject: 'Your Christmas offer ends tomorrow',
    body: [
      { p: 'Just a quick reminder that our Christmas special is ending tomorrow.' },
      { p: 'You still have a chance to get 20% OFF eligible Flashfire plans and let our dedicated team handle your job applications.' },
      { p: 'Spend less time applying and more time preparing for interviews.' },
      { cta: 'Claim your Christmas discount', lead: 'Claim your Christmas discount:', path: '/pricing' },
    ],
    sign: 'Happy Holidays,',
  },
  final: {
    segment: 'reminder', branded: true, number: '06',
    subject: 'Final hours: Your 20% Flashfire discount ends tonight',
    body: [
      { p: 'Merry Christmas!' },
      { p: 'Our exclusive 20% Christmas discount ends tonight.' },
      { p: "If you've been waiting for the right time to get started with Flashfire, this is your chance to save on your job search." },
      { p: "Let's start 2027 with a smarter approach to finding your next opportunity." },
      { cta: 'Claim your offer', lead: 'Claim your offer:', path: '/pricing' },
    ],
    sign: 'Best,',
  },
};
export const TEMPLATE_KEYS = Object.keys(TEMPLATES);

/** Every email is "Hi {name}," then these lines, then the sign-off. Returns { subject, html, text }. */
export function renderEmail(key, name, { live = true } = {}) {
  const t = TEMPLATES[key];
  if (!t) throw new Error(`unknown template ${key}`);
  const hi = `Hi ${firstName(name)},`;
  const lines = t.body.filter((l) => live || !l.live).map((l) => (!live && l.alt ? { ...l, p: l.alt } : l));
  const sign = live ? t.sign : 'Best,';
  const url = (l) => tagged(l.path, key, key === 'noshow' ? 'rebook' : 'christmas');

  const text = [hi, ...lines.map((l) => (l.p ? l.p : l.list ? l.list.map((i) => `- ${i}`).join('\n') : `${l.lead || l.link} ${url(l)}`)), `${sign}\nTeam Flashfire`].join('\n\n');

  if (!t.branded) {
    const inner = [
      `<p style="margin:0 0 14px;">${esc(hi)}</p>`,
      ...lines.map((l) => {
        if (l.p) return `<p style="margin:0 0 14px;">${esc(l.p)}</p>`;
        if (l.list) return `<ul style="margin:0 0 14px;padding-left:20px;">${l.list.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`;
        return `<p style="margin:0 0 14px;">${esc(l.lead || l.link)} <a href="${esc(url(l))}" style="color:#1155cc;">${esc(l.label || url(l))}</a></p>`;
      }),
      `<p style="margin:0;">${esc(sign)}<br/>Team Flashfire</p>`,
    ].join('');
    return { subject: t.subject, html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222222;">${inner}</div>`, text };
  }

  const P = 'margin:0 0 14px;font-size:15px;line-height:1.6;color:#d9d9de;';
  const inner = [
    `<p style="${P}">${esc(hi)}</p>`,
    ...lines.map((l) => {
      if (l.p) return `<p style="${P}">${esc(l.p)}</p>`;
      if (l.list) return `<ul style="${P}padding-left:20px;">${l.list.map((i) => `<li style="margin:0 0 4px;">${esc(i)}</li>`).join('')}</ul>`;
      return `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:6px auto 18px;"><tr><td align="center" style="background:#f26b21;border-radius:8px;"><a href="${esc(url(l))}" style="display:inline-block;padding:14px 28px;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;">${esc(l.cta)}</a></td></tr></table>`;
    }),
    `<p style="${P}margin:0;">${esc(sign)}<br/>Team Flashfire</p>`,
  ].join('');
  const F = 'font-family:Arial,Helvetica,sans-serif;';
  const html = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 12px;"><tr><td align="center">`
    + `<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#1a1a1e;border-radius:16px;">`
    + `<tr><td align="center" style="${F}padding:28px 32px 14px;font-size:22px;font-weight:700;letter-spacing:2px;color:#ffffff;">FLASHFIRE</td></tr>`
    + `<tr><td align="center" style="${F}padding:6px 32px 0;font-size:12px;font-weight:700;letter-spacing:2px;color:#ff9a4d;border-top:1px solid #34343a;">CHRISTMAS SPECIAL</td></tr>`
    + `<tr><td align="center" style="${F}padding:4px 32px 0;font-size:54px;line-height:1.1;font-weight:800;color:#ff8a3d;">20% OFF</td></tr>`
    + `<tr><td align="center" style="${F}padding:4px 32px 18px;font-size:20px;font-weight:700;color:#ffffff;">New Year. New Career.</td></tr>`
    + `<tr><td style="${F}padding:4px 36px 28px;">${inner}</td></tr>`
    + `</table></td></tr></table>`;
  return { subject: t.subject, html, text };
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
    const prev = best.get(email);
    if (!prev || RANK[segment] < RANK[prev.segment] || (RANK[segment] === RANK[prev.segment] && cand.at > prev.at)) best.set(email, cand);
  }
  const audience = [...best.values()].sort((a, b) => RANK[a.segment] - RANK[b.segment] || b.at - a.at);
  // The same person counted once per segment: skipped counts are per booking row, so they are rough.
  return { audience, skipped };
}

const FIRST_TOUCH = ['hot', 'warm', 'cold', 'noshow'];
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
    if (!s.enabled || istClock(now) < s.sendTime || today < s.startDay) return { ran: false, reason: 'not_due' };
    const results = {};
    const live = today <= OFFER_END;

    const jobs = [];
    if (today === '2026-12-24') jobs.push({ job: 'eve', key: 'eve' });
    if (today === '2026-12-25') jobs.push({ job: 'final', key: 'final' });
    for (const { job, key } of jobs) {
      if (!(await claim(job, today, now))) continue;
      const list = await reminderAudience(deps);
      const out = await sendTo(list, key, { day: today, now, deps, send, gapMs, live: true });
      if (!out.stopped) await finish(job, today, { at: now, ...out });
      results[job] = out;
      postAdminChannel(`🎄 **Christmas email ${key}**: sent ${out.sent}, failed ${out.failed}${out.stopped ? ' (stopped early, will retry)' : ''}.`)?.catch?.(() => {});
    }

    if (await claim('others', today, now)) {
      const Sends = deps.Sends ?? ChristmasSendModel;
      const already = await Sends.countDocuments({ day: today, segment: { $in: ['noshow', 'other'] }, status: { $in: ['sent', 'scheduled'] } });
      let room = Math.max(0, s.dailyLimit - already);
      const { audience } = await buildAudience(deps);
      const done = await handledSet(deps, FIRST_TOUCH);
      const waiting = audience.filter((c) => (c.segment === 'noshow' || c.segment === 'other') && !done.has(c.email));
      const out = { sent: 0, failed: 0, skipped: 0, stopped: false, attempted: 0 };
      for (const group of [waiting.filter((c) => c.segment === 'noshow'), waiting.filter((c) => c.segment === 'other')]) {
        if (room <= 0 || out.stopped) break;
        const key = firstTouchKey(group[0]?.segment ?? 'other');
        const r = await sendTo(group, key, { limit: room, day: today, now, deps, send, gapMs, live });
        for (const k of ['sent', 'failed', 'skipped', 'attempted']) out[k] += r[k];
        out.stopped = r.stopped;
        room -= r.sent;
      }
      if (!out.stopped) await finish('others', today, { at: now, ...out, left: Math.max(0, waiting.length - out.sent) });
      results.others = out;
      console.log(`[christmas] ${today} others sent ${out.sent}, failed ${out.failed}${out.stopped ? ', stopped early' : ''}`);
      postAdminChannel(`🎄 **Christmas email (everyone else)**: sent ${out.sent} today, ${out.failed} failed, ${Math.max(0, waiting.length - out.sent)} still waiting${out.stopped ? ' (stopped early, will retry)' : ''}.`)?.catch?.(() => {});
    }
    return { ran: Object.keys(results).length > 0, results };
  } catch (err) {
    console.error('[christmas] tick failed:', err?.message || err);
    return { ran: false, reason: 'error', error: err?.message };
  }
}
