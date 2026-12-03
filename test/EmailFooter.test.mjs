// Workflow email footer: signature on completed-meeting emails, unsubscribe link on all. No database.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.UNSUBSCRIBE_SECRET = 'test-secret-test-secret-test-secret';
process.env.PUBLIC_API_URL = 'https://api.example.test';
const { emailFooter, applyEmailFooter, bdaNameFor, isCompletedMeeting } = await import('../Utils/EmailFooter.js');

const done = { clientEmail: 'lead@x.test', bookingStatus: 'completed', calendlyHost: { name: 'Kalpataru Samal', email: 'kalpataru@flashfirehq.com' } };
const upcoming = { clientEmail: 'lead@x.test', bookingStatus: 'scheduled', calendlyHost: { name: 'Kalpataru Samal' } };

describe('email footer', () => {
  it('picks the BDA name from the host, then the original BDA, then the claimer', () => {
    assert.equal(bdaNameFor(done), 'Kalpataru Samal');
    assert.equal(bdaNameFor({ originalBda: { name: 'Sid' } }), 'Sid');
    assert.equal(bdaNameFor({ claimedBy: { name: 'Ritika' } }), 'Ritika');
    assert.equal(bdaNameFor({}), '');
  });
  it('knows a completed meeting by status or by the completing trigger', () => {
    assert.equal(isCompletedMeeting(done), true);
    assert.equal(isCompletedMeeting(upcoming, 'complete'), true);
    assert.equal(isCompletedMeeting(upcoming), false);
  });
  it('signs completed-meeting emails with the BDA name and always adds the unsubscribe link', () => {
    const f = emailFooter(done);
    assert.match(f.html, />Kalpataru Samal</);
    assert.match(f.html, /Business Development Associate/);
    assert.match(f.html, /https:\/\/api\.example\.test\/unsubscribe\?/);
    assert.match(f.text, /Kalpataru Samal\nBusiness Development Associate \| flashfirejobs\.com/);
    assert.ok(f.headers['List-Unsubscribe']);
  });
  it('adds only the unsubscribe link when the meeting is not done yet', () => {
    const f = emailFooter(upcoming);
    assert.doesNotMatch(f.html, /Business Development Associate/);
    assert.match(f.html, /Unsubscribe/);
  });
  it('escapes a hostile BDA name', () => {
    const f = emailFooter({ ...done, calendlyHost: { name: '<img src=x onerror=1>' } });
    assert.doesNotMatch(f.html, /<img/);
  });
  it('writes the footer into a designed email and turns SendGrid tracking off', () => {
    const msg = applyEmailFooter({ to: 'lead@x.test', html: '<p>Hi</p>' }, done, { designed: true });
    assert.match(msg.html, /^<p>Hi<\/p>.*Kalpataru Samal.*Unsubscribe/s);
    assert.equal(msg.trackingSettings.subscriptionTracking.enable, false);
    assert.ok(msg.headers['List-Unsubscribe-Post']);
  });
  it('puts the footer in SendGrid\'s footer slot for a dynamic template', () => {
    const msg = applyEmailFooter({ to: 'lead@x.test', templateId: 'd-123' }, done, { designed: false });
    const t = msg.trackingSettings.subscriptionTracking;
    assert.equal(t.enable, true);
    assert.match(t.html, /Kalpataru Samal/);
    assert.match(t.text, /Unsubscribe: https:/);
  });
});

describe('signature', () => {
  it('title-cases the name and shows the BDA work email', async () => {
    const { signatureFor } = await import('../Utils/EmailFooter.js');
    const s = signatureFor({ calendlyHost: { name: 'basaveni siddhartha', email: 'Siddhartha@flashfirehq.com' } });
    assert.match(s.html, />Basaveni Siddhartha</);
    assert.match(s.html, /mailto:siddhartha@flashfirehq\.com/);
    assert.match(s.text, /flashfirejobs\.com\nsiddhartha@flashfirehq\.com/);
    assert.deepEqual(signatureFor({}), { html: '', text: '' });
  });

  it('prepareLeadEmail skips an unsubscribed recipient and leaves the message untouched', async () => {
    const { prepareLeadEmail } = await import('../Utils/EmailFooter.js');
    const msg = { to: 'gone@example.com', html: '<p>hi</p>' };
    assert.equal(await prepareLeadEmail(msg, { designed: true, isUnsub: async () => true }), false);
    assert.equal(msg.html, '<p>hi</p>');
  });
  it('prepareLeadEmail adds the unsubscribe link to html mail, inside the body tag', async () => {
    const { prepareLeadEmail } = await import('../Utils/EmailFooter.js');
    const msg = { to: 'lead@example.com', html: '<html><body><p>hi</p></body></html>' };
    assert.equal(await prepareLeadEmail(msg, { designed: true, isUnsub: async () => false }), true);
    assert.match(msg.html, /Unsubscribe/);
    assert.ok(msg.html.indexOf('Unsubscribe') < msg.html.toLowerCase().lastIndexOf('</body>'));
    assert.ok(msg.headers['List-Unsubscribe']);
  });
  it('prepareLeadEmail puts the footer on the subscription slot for a dynamic template', async () => {
    const { prepareLeadEmail } = await import('../Utils/EmailFooter.js');
    const msg = { to: 'lead@example.com', templateId: 'd-abc', dynamicTemplateData: {} };
    assert.equal(await prepareLeadEmail(msg, { isUnsub: async () => false }), true);
    assert.equal(msg.trackingSettings.subscriptionTracking.enable, true);
    assert.match(msg.trackingSettings.subscriptionTracking.html, /Unsubscribe/);
  });
});
