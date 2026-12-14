import sgMail from '@sendgrid/mail';
import { prepareLeadEmail } from '../Utils/EmailFooter.js';
import { unsubscribeParts } from '../Utils/Unsubscribe.js';
import dotenv from 'dotenv';
import { DesignedEmailTemplateModel } from '../Schema_Models/DesignedEmailTemplate.js';
import { EmailCampaignModel } from '../Schema_Models/EmailCampaign.js';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { renderEmailSignatureRow, renderEmailFooterRow, renderEmailSignaturePreview } from '../config/emailSignature.js';

dotenv.config();
sgMail.setApiKey(process.env.SENDGRID_API_KEY_1);

const DEFAULT_SENDER = 'elizabeth@flashfirehq.com';
const DEFAULT_SENDER_NAME = 'Elizabeth | FlashFire';
export const DEFAULT_SCHEDULING_LINK =
  process.env.CALENDLY_SCHEDULING_LINK || process.env.SCHEDULING_LINK || 'https://calendly.com/flashfirejobs';
export const DESIGNED_SENDER = DEFAULT_SENDER;
// SendGrid Unsubscribe Group. When set, sends attach asm:{groupId} so SendGrid
// renders a working unsubscribe link + manages suppression (CAN-SPAM/Gmail safe).
const UNSUB_GROUP_ID = process.env.SENDGRID_UNSUBSCRIBE_GROUP_ID
  ? Number(process.env.SENDGRID_UNSUBSCRIBE_GROUP_ID)
  : null;

/** asm block to spread into a sgMail.send() msg, or {} when no group configured. */
export function unsubscribeAsm() {
  return UNSUB_GROUP_ID ? { asm: { groupId: UNSUB_GROUP_ID } } : {};
}
export const DESIGNED_SENDER_NAME = 'Elizabeth | FlashFire';

/**
 * Strip braces accidentally wrapping a real URL, e.g. `{{https://x}}` or its
 * URL-encoded form `%7B%7Bhttps://x%7D%7D` -> `https://x`. Prevents the link
 * being treated as a relative path (which resolved to localhost).
 */
function stripBracedUrls(html) {
  return String(html)
    .replace(/(?:%7[Bb]){2}\s*(https?:[^%{}]+?)\s*(?:%7[Dd]){2}/g, '$1')
    .replace(/\{\{\s*(https?:[^{}]+?)\s*\}\}/g, '$1');
}

/** Pull {{token}} names out of content. */
function extractVariables(text = '') {
  const set = new Set();
  const re = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
  let m;
  while ((m = re.exec(text)) !== null) set.add(m[1]);
  return [...set];
}

/** Last-line server-side sanitize — strip scripts / inline handlers. */
function sanitizeHtml(html = '') {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\son\w+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son\w+\s*=\s*'[^']*'/gi, '')
    .replace(/javascript:/gi, '');
}

/** Readable text version of simple email html: links keep their address, paragraphs keep their gaps. */
export function htmlToPlainText(html = '') {
  return String(html)
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const l = label.replace(/<[^>]*>/g, '').trim();
      return !l || l === href ? href : `${l} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * A plain note: the saved body in a bare div, plus a text part. No shell, no preheader, no signature table.
 * Gmail files designed, button-heavy mail under Promotions; a short note with a visible link stays in the inbox.
 */
export function renderPlainEmail(tpl, tokens = {}) {
  const schedulingLink = tokens.schedulingLink || DEFAULT_SCHEDULING_LINK;
  const body = stripBracedUrls(autoLinkMeeting(personalize(tpl.html || '', tokens), schedulingLink));
  const subject = personalize(tpl.subject || '', tokens);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222222;">${body}</div>`;
  const from = tpl.senderEmail
    ? { email: tpl.senderEmail, name: tpl.senderName || DESIGNED_SENDER_NAME }
    : { email: DESIGNED_SENDER, name: DESIGNED_SENDER_NAME };
  return { subject, html, text: htmlToPlainText(body), from };
}

/**
 * Finish a plain message after prepareLeadEmail has put our unsubscribe link in the html: add the same link to the text
 * part and switch off SendGrid's link rewriting and open pixel, both of which push mail toward Promotions.
 * With no signing secret configured, SendGrid's built-in unsubscribe footer is used instead.
 */
export function applyPlainOptions(msg, text) {
  const u = unsubscribeParts(msg.to);
  msg.text = `${text}${u.text}`;
  msg.trackingSettings = { ...(msg.trackingSettings || {}), clickTracking: { enable: false, enableText: false }, openTracking: { enable: false } };
  // Our signed link needs a signing secret. Without one the footer is empty, and a mail must never go out with no way
  // to opt out, so fall back to SendGrid's own unsubscribe footer (it also manages the suppression list).
  if (!u.text) msg.trackingSettings.subscriptionTracking = { enable: true };
  return msg;
}

/** Wrap body HTML in a responsive, FlashFire-branded, email-client-safe shell. */
function wrapEmailShell({ subject, preheader, bodyHtml }) {
  const pre = preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${preheader}</div>`
    : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<meta http-equiv="X-UA-Compatible" content="IE=edge"/>
<title>${subject || ''}</title></head>
<body style="margin:0;padding:0;background:#f3f4f6;">
${pre}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:28px 12px;">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.08);border:1px solid #e5e7eb;">
  <!-- Body only — no branding -->
  <tr><td style="padding:36px 44px 8px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65;color:#1f2937;">
${bodyHtml}
  </td></tr>
${renderEmailSignatureRow()}
${renderEmailFooterRow({ unsubscribeHref: UNSUB_GROUP_ID ? '<%asm_group_unsubscribe_raw_url%>' : null })}
</table>
</td></tr>
</table>
</body></html>`;
}

/**
 * Auto-link the bare phrase "Meeting Link" (typed as plain text) to the
 * scheduling URL. Skips occurrences already inside an <a> tag.
 */
function autoLinkMeeting(html, link) {
  if (!link) return html;
  const anchor = `<a href="${link}" target="_blank" rel="noopener" style="color:#ea580c;font-weight:700;text-decoration:underline;">Meeting Link</a>`;
  // Protect existing anchors, swap bare text, restore.
  const anchors = [];
  const guarded = String(html).replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, (m) => {
    anchors.push(m);
    return `\uE000A${anchors.length - 1}\uE000`;
  });
  const linked = guarded.replace(/Meeting Link/gi, anchor);
  return linked.replace(/\uE000A(\d+)\uE000/g, (_, i) => anchors[Number(i)]);
}

/**
 * Normalise every <a> into a plain blue underlined hyperlink. Keeps href/target,
 * drops any prior inline style + trailing arrow.
 */
function buttonizeLinks(html) {
  const LINK = 'color:#2563eb;text-decoration:underline;';
  return String(html).replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs, inner) => {
    const hrefM = attrs.match(/href\s*=\s*"([^"]*)"/i) || attrs.match(/href\s*=\s*'([^']*)'/i);
    const href = hrefM ? hrefM[1] : '#';
    const label = inner.replace(/\s*(?:&rarr;|→)\s*$/i, '').trim();
    return `<a href="${href}" target="_blank" rel="noopener" style="${LINK}">${label}</a>`;
  });
}

/** Fill {{tokens}} for one recipient from their CampaignBooking (if any). */
function personalize(html, vars) {
  // Catch URL-encoded braces too (marked encodes {{ }} inside href as %7B%7B..%7D%7D).
  return String(html)
    .replace(/(?:%7[Bb]){2}\s*([a-zA-Z0-9_]+)\s*(?:%7[Dd]){2}/g, (_, key) => {
      const v = vars[key];
      return v == null ? '' : String(v);
    })
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
      const v = vars[key];
      return v == null ? '' : String(v);
    });
}

/** Build {{token}} values from a CampaignBooking doc. */
export function buildBookingTokens(booking = {}) {
  const firstName = (booking.clientName || '').split(' ')[0] || 'there';
  return {
    name: booking.clientName || 'there',
    firstName,
    email: booking.clientEmail || '',
    phone: booking.clientPhone || '',
    planName: booking.paymentPlan?.name || '',
    schedulingLink: DEFAULT_SCHEDULING_LINK,
  };
}

/**
 * Render a DesignedEmailTemplate into a ready-to-send { subject, html, from }.
 * Reused by the workflow executor so automated Meta-lead steps send the exact
 * same email as the manual "Send" button in the builder.
 */
export function renderDesignedEmail(tpl, tokens = {}) {
  if (tpl.plain) return renderPlainEmail(tpl, tokens);
  const schedulingLink = tokens.schedulingLink || DEFAULT_SCHEDULING_LINK;
  const bodyHtml = buttonizeLinks(
    stripBracedUrls(autoLinkMeeting(personalize(tpl.html || '', tokens), schedulingLink))
  );
  const subject = personalize(tpl.subject || '', tokens);
  const preheader = personalize(tpl.preheader || '', tokens);
  const from = tpl.senderEmail
    ? { email: tpl.senderEmail, name: tpl.senderName || DESIGNED_SENDER_NAME }
    : { email: DESIGNED_SENDER, name: DESIGNED_SENDER_NAME };
  return { subject, html: wrapEmailShell({ subject, preheader, bodyHtml }), from };
}

// ── CRUD ──────────────────────────────────────────────────────────────

/**
 * The signature + footer exactly as they are appended to every designed email, so the
 * CRM builder's preview matches what clients receive. Static markup, no per-user data.
 */
export const getEmailSignaturePreview = (req, res) => {
  res.json({
    success: true,
    html: renderEmailSignaturePreview({ withUnsubscribe: !!UNSUB_GROUP_ID }),
  });
};

export const listDesignedTemplates = async (req, res) => {
  try {
    const { category } = req.query;
    const q = {};
    if (category && category !== 'all') q.category = category;
    const items = await DesignedEmailTemplateModel.find(q).sort({ updatedAt: -1 }).lean();
    return res.status(200).json({ success: true, data: items });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const getDesignedTemplate = async (req, res) => {
  try {
    const item = await DesignedEmailTemplateModel.findById(req.params.id).lean();
    if (!item) return res.status(404).json({ success: false, error: 'Not found' });
    return res.status(200).json({ success: true, data: item });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const saveDesignedTemplate = async (req, res) => {
  try {
    const { id, name, category, subject, preheader, markdown, html, senderEmail, senderName, attachedWorkflowId } = req.body;
    if (!name || !subject) {
      return res.status(400).json({ success: false, error: 'name and subject are required' });
    }
    const cleanHtml = sanitizeHtml(html || '');
    const variables = extractVariables(`${subject} ${markdown || ''} ${cleanHtml}`);
    const doc = {
      name: name.trim(),
      category: (category || 'general').trim(),
      subject: subject.trim(),
      preheader: (preheader || '').trim(),
      markdown: markdown || '',
      html: cleanHtml,
      senderEmail: senderEmail?.trim() || null,
      senderName: senderName?.trim() || null,
      variables,
      attachedWorkflowId: attachedWorkflowId || null,
      createdBy: req.crmUser?.email || null,
    };
    if (typeof req.body.plain === 'boolean') doc.plain = req.body.plain;
    let saved;
    if (id) {
      saved = await DesignedEmailTemplateModel.findByIdAndUpdate(id, { $set: doc }, { new: true });
    } else {
      saved = await DesignedEmailTemplateModel.create(doc);
    }
    return res.status(200).json({ success: true, data: saved });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const deleteDesignedTemplate = async (req, res) => {
  try {
    await DesignedEmailTemplateModel.findByIdAndDelete(req.params.id);
    return res.status(200).json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// ── Send ──────────────────────────────────────────────────────────────

/**
 * Send a designed template to a list of emails. Personalizes {{tokens}} per
 * recipient from CampaignBooking, wraps in the email shell, logs the campaign,
 * and (optionally) triggers the attached follow-up workflow.
 *
 * POST /api/crm/email-templates/designed/:id/send  { emails: [...], test?: bool }
 */
export const sendDesignedTemplate = async (req, res) => {
  try {
    const tpl = await DesignedEmailTemplateModel.findById(req.params.id).lean();
    if (!tpl) return res.status(404).json({ success: false, error: 'Template not found' });

    const emails = Array.isArray(req.body.emails)
      ? req.body.emails.map((e) => String(e).trim()).filter(Boolean)
      : [];
    if (emails.length === 0) return res.status(400).json({ success: false, error: 'emails[] required' });

    const from = tpl.senderEmail
      ? { email: tpl.senderEmail, name: tpl.senderName || DEFAULT_SENDER_NAME }
      : { email: DEFAULT_SENDER, name: DEFAULT_SENDER_NAME };

    // Pre-fetch matching bookings for token data in one query.
    const bookings = await CampaignBookingModel
      .find({ clientEmail: { $in: emails } })
      .select('clientEmail clientName clientPhone paymentPlan scheduledEventStartTime')
      .lean();
    const bookingByEmail = new Map();
    for (const b of bookings) {
      if (b.clientEmail && !bookingByEmail.has(b.clientEmail)) bookingByEmail.set(b.clientEmail, b);
    }
    const schedulingLink = DEFAULT_SCHEDULING_LINK;

    const results = { successful: [], failed: [] };
    for (const email of emails) {
      const b = bookingByEmail.get(email) || {};
      const firstName = (b.clientName || '').split(' ')[0] || 'there';
      const tokens = {
        name: b.clientName || 'there',
        firstName,
        email,
        phone: b.clientPhone || '',
        planName: b.paymentPlan?.name || '',
        schedulingLink,
      };
      const plain = tpl.plain ? renderPlainEmail(tpl, tokens) : null;
      const bodyHtml = buttonizeLinks(
        stripBracedUrls(autoLinkMeeting(personalize(tpl.html, tokens), schedulingLink))
      );
      const subject = personalize(tpl.subject, tokens);
      const fullHtml = plain ? plain.html : wrapEmailShell({ subject, preheader: personalize(tpl.preheader || '', tokens), bodyHtml });
      try {
        const msg = { to: email, from, subject, html: fullHtml, ...unsubscribeAsm() };
        if (!(await prepareLeadEmail(msg, { designed: true }))) {
          results.failed.push({ email, error: 'Recipient unsubscribed', failedAt: new Date() });
          continue;
        }
        if (plain) applyPlainOptions(msg, plain.text);
        await sgMail.send(msg);
        results.successful.push({ email, sentAt: new Date() });
      } catch (err) {
        results.failed.push({ email, error: err.message, failedAt: new Date() });
      }
    }

    let status = 'SUCCESS';
    if (results.failed.length && results.successful.length) status = 'PARTIAL';
    else if (results.failed.length && !results.successful.length) status = 'FAILED';

    await EmailCampaignModel.create({
      templateName: tpl.name,
      domainName: tpl.senderEmail || (typeof from === 'string' ? from : from?.email) || DEFAULT_SENDER,
      templateId: String(tpl._id),
      provider: 'sendgrid',
      total: emails.length,
      success: results.successful.length,
      failed: results.failed.length,
      successfulEmails: results.successful,
      failedEmails: results.failed,
      status,
    });

    // Fire-and-forget: trigger attached follow-up workflow for matched bookings.
    if (tpl.attachedWorkflowId && results.successful.length) {
      try {
        const { triggerWorkflowForBookings } = await import('../Utils/WorkflowTrigger.js').catch(() => ({}));
        if (typeof triggerWorkflowForBookings === 'function') {
          const matchedBookingEmails = results.successful.map((r) => r.email);
          triggerWorkflowForBookings(tpl.attachedWorkflowId, matchedBookingEmails).catch(() => {});
        }
      } catch { /* workflow trigger optional */ }
    }

    return res.status(200).json({
      success: true,
      message: `${results.successful.length} sent, ${results.failed.length} failed`,
      data: { sent: results.successful.length, failed: results.failed.length, failedList: results.failed },
    });
  } catch (error) {
    console.error('[DesignedEmailTemplate] send error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};
