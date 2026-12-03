import { unsubscribeParts, isUnsubscribed } from './Unsubscribe.js';

// Footer for CRM workflow emails: the BDA's name as a signature on emails that follow a completed meeting, and our own
// unsubscribe link on every email. Pure, so it is easy to test.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The BDA who owns the lead: the person who hosted the meeting, else the original BDA, else whoever claimed it. */
export function bdaNameFor(booking) {
  return String(booking?.calendlyHost?.name || booking?.originalBda?.name || booking?.claimedBy?.name || '').trim();
}

/** True for a booking whose meeting is done, or a workflow triggered by completing it. */
export function isCompletedMeeting(booking, triggerAction) {
  const a = String(triggerAction || '').toLowerCase();
  return booking?.bookingStatus === 'completed' || a === 'complete' || a === 'completed';
}

const SIGNATURE_TITLE = 'Business Development Associate';
const SITE = 'https://www.flashfirejobs.com';

/** "basaveni siddhartha" -> "Basaveni Siddhartha". */
const properName = (n) => String(n).trim().split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');

/** The BDA's work email, so the lead can reply to the right person. */
const bdaEmailFor = (booking) => String(booking?.calendlyHost?.email || booking?.originalBda?.email || booking?.claimedBy?.email || '').trim().toLowerCase();

/** { html, text } signature for a BDA, or empty strings when the booking names no BDA. Pure. */
export function signatureFor(booking) {
  const raw = bdaNameFor(booking);
  if (!raw) return { html: '', text: '' };
  const name = properName(raw);
  const email = bdaEmailFor(booking);
  const link = 'color:#1155cc;text-decoration:underline;';
  const html = `<div style="margin-top:28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222222;">`
    + `<div style="font-weight:bold;font-size:16px;">${esc(name)}</div>`
    + `<div>${SIGNATURE_TITLE} | <a href="${SITE}" style="${link}">flashfirejobs.com</a></div>`
    + (email ? `<div><a href="mailto:${esc(email)}" style="${link}">${esc(email)}</a></div>` : '')
    + `</div>`;
  const text = `\n\n${name}\n${SIGNATURE_TITLE} | flashfirejobs.com${email ? '\n' + email : ''}`;
  return { html, text };
}

/** { html, text, headers } to append to an email. Empty parts when there is nothing to add. */
export function emailFooter(booking, { triggerAction } = {}) {
  const email = booking?.clientEmail;
  const unsub = email ? unsubscribeParts(email) : { html: '', text: '', headers: {} };
  const sig = isCompletedMeeting(booking, triggerAction) ? signatureFor(booking) : { html: '', text: '' };
  return { html: sig.html + unsub.html, text: sig.text + unsub.text, headers: unsub.headers };
}

/**
 * Add the footer to a SendGrid message. A designed (HTML) email gets it written into its html. A SendGrid dynamic
 * template cannot be edited from here, so the footer rides on SendGrid's subscription-tracking footer slot.
 */
export function applyEmailFooter(msg, booking, { designed, triggerAction } = {}) {
  const f = emailFooter(booking, { triggerAction });
  if (!f.html && !f.text) return msg;
  if (Object.keys(f.headers).length) msg.headers = { ...(msg.headers || {}), ...f.headers };
  if (designed) {
    const html = String(msg.html || '');
    const i = html.toLowerCase().lastIndexOf('</body>');
    msg.html = i >= 0 ? html.slice(0, i) + f.html + html.slice(i) : html + f.html;
    msg.trackingSettings = { ...(msg.trackingSettings || {}), subscriptionTracking: { enable: false } };
  } else {
    msg.trackingSettings = { ...(msg.trackingSettings || {}), subscriptionTracking: { enable: true, html: f.html, text: f.text } };
  }
  return msg;
}

/**
 * One call for every email that goes to a lead. Returns false when the recipient has unsubscribed (do not send),
 * otherwise adds the unsubscribe footer to msg and returns true. msg.to must be a single address.
 */
export async function prepareLeadEmail(msg, { booking, designed = false, triggerAction, isUnsub = isUnsubscribed } = {}) {
  const to = String(msg?.to || '').trim();
  if (!to) return true;
  if (await isUnsub(to)) return false;
  applyEmailFooter(msg, { ...(booking || {}), clientEmail: to }, { designed, triggerAction });
  return true;
}
