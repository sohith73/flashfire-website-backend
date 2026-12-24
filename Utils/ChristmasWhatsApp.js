import wati from './WatiService.js';
import { buildAudience, istDay } from './AnniversaryBlast.js';
import { ChristmasWhatsAppSendModel } from '../Schema_Models/ChristmasWhatsAppSend.js';

// Christmas WhatsApp to completed (rated) hot, warm and cold leads who have not paid. Both templates are UTILITY, so
// neither mentions the discount: the 20% goes out by email. Hot and warm get the consultation follow-up, cold gets
// the plan details.
export const WA_TEMPLATES = Object.freeze({ hot: 'flashfire_plan_followup_u', warm: 'flashfire_plan_followup_u', cold: 'flashfire_plan_info_u' });
export const WA_CAMPAIGN_ID = 'christmas_whatsapp';
/** The 24 Dec reminder to hot and warm: "available to review until December 25". Also UTILITY, no discount in it. */
export const WA_REMINDER_TEMPLATE = 'flashfire_plan_deadline_u';
export const WA_REMINDER_CAMPAIGN_ID = 'christmas_whatsapp_reminder';
const MAX_ATTEMPTS = 3;
const MAX_CONSECUTIVE_FAILS = 12;
const GAP_MS = 600;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const waFirstName = (n) => {
  const f = String(n || '').trim().split(/\s+/)[0] || '';
  if (!f || /[@\d]/.test(f)) return 'there';
  return f.charAt(0).toUpperCase() + f.slice(1).toLowerCase();
};

/** The pricing page, tagged so the site stores the visit and the booking against this template. */
export const waLink = (tag) =>
  `https://www.flashfirejobs.com/pricing?utm_source=whatsapp&utm_medium=utility&utm_campaign=christmas2026&utm_content=wa_${tag}`;

async function doneSet(deps) {
  const Sends = deps.WaSends ?? ChristmasWhatsAppSendModel;
  const rows = await Sends.find({}).select('phone status attempts').lean();
  return new Set(rows.filter((r) => r.status === 'sent' || (r.attempts ?? 0) >= MAX_ATTEMPTS).map((r) => r.phone));
}

/** What the CRM tab shows: how many could be sent to, how many went, how many failed, how many are left. */
export async function getWhatsAppStatus(deps = {}) {
  const Sends = deps.WaSends ?? ChristmasWhatsAppSendModel;
  const { audience } = await buildAudience(deps);
  const done = await doneSet(deps);
  const [sent, failed] = await Promise.all([Sends.countDocuments({ status: 'sent' }), Sends.countDocuments({ status: 'failed' })]);
  return { audience: audience.length, sent, failed, waiting: audience.filter((c) => !done.has(c.phone)).length };
}

/**
 * Send one message to each person in `list` and write each result with `record`. A run of failures means WATI or a
 * template is down, not that those phones are bad, so the run stops and the trailing failures are not charged to the
 * phones. Returns { sent, failed, stopped, attempted }.
 */
async function runSend(list, { message, record, send, gapMs }) {
  const sender = send ?? ((args) => wati.sendTemplateMessage(args));
  let sent = 0;
  let streak = 0;
  let stopped = false;
  const fails = [];
  for (const c of list) {
    const msg = message(c);
    let res;
    try {
      res = await sender({ mobileNumber: c.phone, ...msg });
    } catch (err) {
      res = { success: false, error: err?.message || 'send threw' };
    }
    if (res?.success) {
      sent += 1;
      streak = 0;
      await record(c, msg.templateName, 'sent', null);
    } else {
      streak += 1;
      fails.push({ c, templateName: msg.templateName, error: String(res?.error || 'unknown').slice(0, 300) });
      if (streak >= MAX_CONSECUTIVE_FAILS) { stopped = true; break; }
    }
    if (gapMs > 0) await sleep(gapMs);
  }
  const keep = stopped ? fails.slice(0, Math.max(0, fails.length - streak)) : fails;
  for (const f of keep) await record(f.c, f.templateName, 'failed', f.error);
  return { sent, failed: keep.length, stopped, attempted: sent + keep.length };
}

/**
 * Send to everyone in the audience not yet sent to. The audience is read now, so anyone who has paid since is left
 * out.
 */
export async function sendChristmasWhatsApp({ deps = {}, send, gapMs = GAP_MS, now = new Date() } = {}) {
  const Sends = deps.WaSends ?? ChristmasWhatsAppSendModel;
  const { audience } = await buildAudience(deps);
  const done = await doneSet(deps);
  return runSend(audience.filter((c) => !done.has(c.phone)), {
    send,
    gapMs,
    message: (c) => ({ templateName: WA_TEMPLATES[c.temp], parameters: [waFirstName(c.name), waLink(c.temp)], campaignId: WA_CAMPAIGN_ID }),
    record: (c, templateName, status, error) =>
      Sends.updateOne({ phone: c.phone }, { $set: { status, ...(status === 'sent' ? { sentAt: now } : {}), templateName, temp: c.temp, bookingId: c.bookingId, error }, $inc: { attempts: 1 } }, { upsert: true }),
  });
}

/**
 * The deadline reminder: hot and warm leads who got the first message on an earlier day and still have not paid.
 * Someone whose first message only went out today is left out, so nobody gets two at once.
 */
export async function sendWhatsAppReminder({ deps = {}, send, gapMs = GAP_MS, now = new Date() } = {}) {
  const Sends = deps.WaSends ?? ChristmasWhatsAppSendModel;
  const { audience } = await buildAudience(deps);
  const today = istDay(now);
  const rows = await Sends.find({ status: 'sent' }).select('phone sentAt reminder').lean();
  const due = new Set(rows
    .filter((r) => r.sentAt && istDay(r.sentAt) < today && r.reminder?.status !== 'sent' && (r.reminder?.attempts ?? 0) < MAX_ATTEMPTS)
    .map((r) => r.phone));
  return runSend(audience.filter((c) => (c.temp === 'hot' || c.temp === 'warm') && due.has(c.phone)), {
    send,
    gapMs,
    message: (c) => ({ templateName: WA_REMINDER_TEMPLATE, parameters: [waFirstName(c.name), waLink(`deadline_${c.temp}`)], campaignId: WA_REMINDER_CAMPAIGN_ID }),
    record: (c, templateName, status, error) =>
      Sends.updateOne({ phone: c.phone }, { $set: { 'reminder.status': status, 'reminder.templateName': templateName, 'reminder.error': error, ...(status === 'sent' ? { 'reminder.sentAt': now } : {}) }, $inc: { 'reminder.attempts': 1 } }),
  });
}
