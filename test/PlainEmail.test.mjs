import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyPlainOptions, htmlToPlainText, renderDesignedEmail, renderPlainEmail } from '../Controllers/DesignedEmailTemplateController.js';

const tpl = {
  plain: true,
  subject: 'Following up, {{firstName}}',
  preheader: 'hidden preview text',
  html: '<p>Hi {{firstName}},</p><p>Book a call with us here: <a href="https://www.flashfirejobs.com/book-a-demo">https://www.flashfirejobs.com/book-a-demo</a></p><p>Regards,<br>Team Flashfire</p>',
};

process.env.UNSUBSCRIBE_SECRET = 'test-secret-not-real';

describe('plain email', () => {
  it('has no shell, no button styling, no hidden preheader and no images', () => {
    const r = renderPlainEmail(tpl, { firstName: 'Adit' });
    assert.equal(r.subject, 'Following up, Adit');
    assert.match(r.html, /Hi Adit,/);
    for (const bad of ['<table', 'display:none', 'background', '<img', 'border-radius', 'box-shadow']) assert.ok(!r.html.includes(bad), bad);
  });

  it('the text part keeps the link and the paragraph gaps', () => {
    const r = renderPlainEmail(tpl, { firstName: 'Adit' });
    assert.equal(r.text, 'Hi Adit,\n\nBook a call with us here: https://www.flashfirejobs.com/book-a-demo\n\nRegards,\nTeam Flashfire');
  });

  it('renderDesignedEmail honours the flag, so the automated sends are plain too', () => {
    assert.ok(!renderDesignedEmail(tpl, { firstName: 'A' }).html.includes('<table'));
    assert.ok(renderDesignedEmail({ ...tpl, plain: false }, { firstName: 'A' }).html.includes('<table'));
  });

  it('shows a label with its address when they differ', () => {
    assert.equal(htmlToPlainText('<p>See <a href="https://x.test/a">our page</a></p>'), 'See our page (https://x.test/a)');
  });

  it('adds the unsubscribe link to the text and turns click and open tracking off', () => {
    const msg = { to: 'a@x.test', trackingSettings: { subscriptionTracking: { enable: false } } };
    applyPlainOptions(msg, 'Hello');
    assert.match(msg.text, /^Hello/);
    assert.match(msg.text, /Unsubscribe: https?:\/\/.+\/unsubscribe\?e=a%40x\.test&t=/);
    assert.equal(msg.trackingSettings.clickTracking.enable, false);
    assert.equal(msg.trackingSettings.openTracking.enable, false);
    assert.equal(msg.trackingSettings.subscriptionTracking.enable, false);
  });

  it('with no signing secret it falls back to the SendGrid unsubscribe footer, never to none', () => {
    const saved = { u: process.env.UNSUBSCRIBE_SECRET, c: process.env.CRM_JWT_SECRET };
    delete process.env.UNSUBSCRIBE_SECRET;
    delete process.env.CRM_JWT_SECRET;
    try {
      const msg = applyPlainOptions({ to: 'a@x.test', trackingSettings: { subscriptionTracking: { enable: false } } }, 'Hello');
      assert.equal(msg.trackingSettings.subscriptionTracking.enable, true);
      assert.equal(msg.trackingSettings.clickTracking.enable, false);
    } finally {
      if (saved.u !== undefined) process.env.UNSUBSCRIBE_SECRET = saved.u;
      if (saved.c !== undefined) process.env.CRM_JWT_SECRET = saved.c;
    }
  });
});
