import { DateTime } from 'luxon';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { DiscordConnect } from './DiscordConnect.js';
import { didCompanySendAfter, getBridgeStatus } from './WhatsAppBridge.js';

/**
 * Greeting alert: the BDA must WhatsApp the client within one hour of the meeting start.
 *
 * Runs every 5 minutes. For each completed meeting between 1h and 24h old it asks that BDA's own
 * WhatsApp bridge whether a message went out after the meeting. If not, it posts to Discord, then
 * posts again every GREETING_REPEAT_MIN until the greeting is sent or the 24h window closes.
 *
 * bdaGreetingAlertSentAt holds the time of the last alert. null means never alerted, and the epoch
 * means "greeting confirmed sent, stop checking".
 */

export const GREETING_DUE_MIN = 60;
export const GREETING_REPEAT_MIN = 120;
export const GREETING_WINDOW_MIN = 24 * 60;
export const LOGOUT_WARN_EVERY_MIN = 60;

const IST_TIMEZONE = 'Asia/Kolkata';
const MIN = 60 * 1000;
const EPOCH = new Date(0);
const BDA_EMAILS = { kalpataru: 'kalpataru@flashfirehq.com', siddhartha: 'siddhartha@flashfirehq.com' };

const LOGGED_OUT_MESSAGE = (who) =>
  `⚠️ **WhatsApp Bridge Logged Out (${who})**\nThe company WhatsApp session has expired and needs re-pairing.\n**Action:** Go to Render dashboard → whatsapp-bridge service → open Logs → scan the QR code shown on your phone.\nhttps://dashboard.render.com`;

// Last time each executive's logged-out warning went to Discord, so a dead session posts hourly, not every run.
const loggedOutWarnedAt = new Map();

export function formatIST(date) {
  return DateTime.fromJSDate(new Date(date)).setZone(IST_TIMEZONE).toFormat('dd MMM, h:mm a');
}

export function formatElapsed(minutes) {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function executiveKeyFor(booking) {
  const email = (booking.calendlyHost?.email || booking.originalBda?.email || '').toLowerCase();
  return email.includes('kalpataru') ? 'kalpataru' : 'siddhartha';
}

export function buildGreetingQuery(now) {
  return {
    bookingStatus: 'completed',
    scheduledEventStartTime: {
      $gte: new Date(now.getTime() - GREETING_WINDOW_MIN * MIN),
      $lte: new Date(now.getTime() - GREETING_DUE_MIN * MIN),
    },
    clientPhone: { $nin: [null, ''] },
    'calendlyHost.email': { $in: Object.values(BDA_EMAILS) },
    $or: [
      { bdaGreetingAlertSentAt: null },
      // Alerted before and the repeat interval has passed. The epoch (greeting confirmed) is excluded.
      { bdaGreetingAlertSentAt: { $gt: new Date(1), $lte: new Date(now.getTime() - GREETING_REPEAT_MIN * MIN) } },
    ],
  };
}

export function buildGreetingMessage(booking, now, repeat) {
  const meetingAt = booking.scheduledEventStartTime || booking.statusChangedAt;
  const elapsed = formatElapsed(Math.floor((now.getTime() - new Date(meetingAt).getTime()) / MIN));
  const bdaName = booking.calendlyHost?.name || booking.originalBda?.name || booking.claimedBy?.name || 'Unknown BDA';
  const phone = `+${String(booking.clientPhone).replace(/\D/g, '')}`;
  return [
    repeat ? '🔁 **Greeting Still Not Sent**' : '🚨 **Greeting Not Sent — 1 Hour Passed**',
    '',
    `**BDA:** ${bdaName}`,
    `**Client:** ${booking.clientName || 'Unknown'}`,
    `**Phone:** ${phone}`,
    `**Meeting started at:** ${formatIST(meetingAt)}`,
    `**Time since meeting:** ${elapsed}`,
  ].join('\n');
}

export async function checkGreetingAlerts({
  now = new Date(),
  webhook = process.env.DISCORD_LEAD_ACTION_WEBHOOK_URL,
  model = CampaignBookingModel,
  send = DiscordConnect,
  bridgeStatus = getBridgeStatus,
  sentAfter = didCompanySendAfter,
} = {}) {
  const summary = { checked: 0, alerted: 0, confirmed: 0, skipped: 0 };
  if (!webhook) return summary;

  let bookings;
  try {
    bookings = await model.find(buildGreetingQuery(now))
      .select('clientName clientPhone claimedBy statusChangedAt scheduledEventStartTime calendlyHost originalBda bdaGreetingAlertSentAt')
      .lean();
  } catch (err) {
    console.error('[GreetingAlert] DB query failed:', err.message);
    return summary;
  }

  // One bridge health check per executive per run. Only a confirmed logged-out session posts a warning;
  // a network blip just skips that executive until the next run.
  const bridgeOk = new Map();
  async function bridgeUsable(key) {
    if (bridgeOk.has(key)) return bridgeOk.get(key);
    let usable = false;
    const status = await bridgeStatus(key);
    if (status?.ok && status.auth_state === 'logged_out') {
      const last = loggedOutWarnedAt.get(key) || 0;
      if (now.getTime() - last >= LOGOUT_WARN_EVERY_MIN * MIN) {
        const res = await send(webhook, LOGGED_OUT_MESSAGE(key === 'kalpataru' ? 'Kalpataru' : 'Siddhartha'), false);
        if (res?.ok) loggedOutWarnedAt.set(key, now.getTime());
      }
    } else if (status?.ok) {
      usable = true;
    } else {
      console.warn(`[GreetingAlert] ${key} bridge unreachable: ${status?.error || 'unknown'}`);
    }
    bridgeOk.set(key, usable);
    return usable;
  }

  for (const booking of bookings) {
    try {
      const key = executiveKeyFor(booking);
      if (!(await bridgeUsable(key))) { summary.skipped++; continue; }
      summary.checked++;

      const meetingAt = booking.scheduledEventStartTime || booking.statusChangedAt;
      const { sent, error } = await sentAfter(booking.clientPhone, meetingAt, key);
      if (error) {
        console.warn(`[GreetingAlert] Bridge error for booking ${booking._id}: ${error}`);
        summary.skipped++;
        continue;
      }

      const prev = booking.bdaGreetingAlertSentAt ?? null;

      if (sent) {
        await model.updateOne({ _id: booking._id, bdaGreetingAlertSentAt: prev }, { $set: { bdaGreetingAlertSentAt: EPOCH } });
        summary.confirmed++;
        continue;
      }

      // Claim first so two servers never post the same alert, then undo the claim if Discord refuses it.
      const claimed = await model.findOneAndUpdate(
        { _id: booking._id, bdaGreetingAlertSentAt: prev },
        { $set: { bdaGreetingAlertSentAt: now } },
        { new: false }
      );
      if (!claimed) continue;

      const res = await send(webhook, buildGreetingMessage(booking, now, prev !== null), false);
      if (!res?.ok) {
        await model.updateOne({ _id: booking._id, bdaGreetingAlertSentAt: now }, { $set: { bdaGreetingAlertSentAt: prev } });
        console.error(`[GreetingAlert] Discord post failed for booking ${booking._id}: ${res?.error || 'unknown'}. Will retry next run.`);
        summary.skipped++;
        continue;
      }
      summary.alerted++;
      console.log(`[GreetingAlert] ${prev ? 'Reminder' : 'Alert'} sent for booking ${booking._id}`);
    } catch (err) {
      console.error(`[GreetingAlert] Error processing booking ${booking._id}:`, err.message);
    }
  }
  return summary;
}
