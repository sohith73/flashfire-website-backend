import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import '../Utils/DiscordConnect.js'; // load dotenv before isolateExternalServices() clears the webhook variables
import '../Utils/attendanceDiscord.js';
import { connectTestDb, disconnectTestDb, isolateExternalServices } from './helpers/testDb.mjs';
import { AppSettingModel } from '../Schema_Models/AppSetting.js';
import { ChristmasSendModel } from '../Schema_Models/ChristmasSend.js';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { EmailUnsubscribeModel } from '../Schema_Models/EmailUnsubscribe.js';
import { buildAudience, firstName, renderEmail, scheduleRatedBatch, sendTo, tickChristmasEmail, TEMPLATE_KEYS } from '../Utils/ChristmasEmail.js';

isolateExternalServices();
for (const k of ['DISCORD_BDA_ADMIN_WEBHOOK_URL']) process.env[k] = '';
process.env.UNSUBSCRIBE_SECRET ||= 'test-only-secret';

const RUN = Math.random().toString(36).slice(2, 8);
const PFX = `xm${RUN}`;
const D = `xm-${RUN}.test.invalid`;
const IST = 5.5 * 3600 * 1000;
const at = (day, hh, mm = 0) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), hh, mm) - IST);
let n = 0;

const deps = {
  Bookings: { find: (q) => CampaignBookingModel.find({ ...q, bookingId: { $regex: `^${PFX}-` } }) },
  Unsub: { find: (q) => EmailUnsubscribeModel.find({ ...q, email: { $regex: `@${D}$` } }) },
  Sends: {
    find: (q) => ChristmasSendModel.find({ ...q, email: { $regex: `@${D}$` } }),
    countDocuments: (q) => ChristmasSendModel.countDocuments({ ...q, email: { $regex: `@${D}$` } }),
    updateOne: (...a) => ChristmasSendModel.updateOne(...a),
  },
};

function lead(over = {}) {
  n += 1;
  return {
    bookingId: `${PFX}-bk-${n}`,
    clientName: `Lead${n} Person`,
    clientEmail: `lead${n}@${D}`,
    clientPhone: `88${String(parseInt(RUN, 36) % 100000).padStart(5, '0')}${String(n).padStart(4, '0')}`,
    calendlyEventUri: `https://example.invalid/e/${PFX}-${n}`,
    utmSource: 'test',
    bookingStatus: 'completed',
    bookingCreatedAt: new Date(Date.UTC(2026, 9, 1, 0, n)),
    ...over,
  };
}
const rated = (value) => ({ leadTemperature: { value, ratedAt: new Date(Date.UTC(2026, 9, 10)), ratedByEmail: `sid@${D}` } });
const log = [];
const okSend = async (msg) => { log.push(msg); return { success: true }; };

async function cleanup() {
  await Promise.all([
    CampaignBookingModel.deleteMany({ bookingId: { $regex: `^${PFX}-` } }),
    ChristmasSendModel.deleteMany({ email: { $regex: `@${D}$` } }),
    EmailUnsubscribeModel.deleteMany({ email: { $regex: `@${D}$` } }),
    AppSettingModel.deleteMany({ key: { $in: ['christmas_email', 'christmas_email_run'] } }),
  ]);
  log.length = 0;
}
before(async () => { await connectTestDb(); await cleanup(); });
beforeEach(cleanup);
after(async () => { await cleanup(); await disconnectTestDb(); });

describe('copy', () => {
  it('every template renders with a name, tagged links, no raw placeholders and an unsubscribe-free body', () => {
    for (const key of TEMPLATE_KEYS) {
      const r = renderEmail(key, 'priya SHARMA');
      assert.match(r.text, /^Hi Priya,/);
      for (const bad of ['[First Name]', '[Payment Link]', '[Offer Link]', '[Booking Link]', '{{', 'undefined']) {
        assert.ok(!r.html.includes(bad) && !r.text.includes(bad) && !r.subject.includes(bad), `${key} has ${bad}`);
      }
      assert.match(r.text, /utm_campaign=christmas2026&utm_content=/, `${key} link is tagged`);
      assert.ok(!r.text.includes('—'), 'no em dashes');
    }
  });

  it('falls back to "there" for a missing or junk name', () => {
    assert.equal(firstName(''), 'there');
    assert.equal(firstName(null), 'there');
    assert.equal(firstName('a@b.com'), 'there');
    assert.equal(firstName('12345'), 'there');
  });

  it('hot and warm are the branded offer with one button; cold and no-show are plain', () => {
    const hot = renderEmail('hot', 'A').html;
    assert.match(hot, /20% OFF/);
    assert.equal((hot.match(/<a /g) || []).length, 1);
    assert.match(hot, /flashfirejobs\.com\/pricing\?utm_source=email&amp;utm_medium=christmas&amp;utm_campaign=christmas2026&amp;utm_content=hot/);
    assert.ok(!renderEmail('cold', 'A').html.includes('background:#1a1a1e'));
    assert.match(renderEmail('noshow', 'A').html, /book-a-demo\?utm_source=email&amp;utm_medium=rebook/);
  });

  it('drops the Christmas lines once the offer has ended', () => {
    const noUrls = (t) => t.replace(/https?:\/\/\S+/g, '');
    const live = noUrls(renderEmail('cold', 'A', { live: true }).text);
    const over = noUrls(renderEmail('cold', 'A', { live: false }).text);
    assert.match(live, /20% OFF/);
    assert.ok(!/20%|Christmas/.test(over));
    const ns = noUrls(renderEmail('noshow', 'A', { live: false }).text);
    assert.ok(!/20%|Christmas|holiday/i.test(ns));
  });
});

describe('audience', () => {
  it('one entry per email, rated first (hot, warm, cold), then no-show, then the rest; skips paid, unsubscribed and bad addresses', async () => {
    const dupe = `dupe@${D}`;
    const paidPhone = '8800000001';
    await CampaignBookingModel.create([
      lead({ ...rated('cold') }),
      lead({ ...rated('hot') }),
      lead({ ...rated('warm') }),
      lead({ bookingStatus: 'no-show' }),
      lead({ bookingStatus: 'not-scheduled' }),
      lead({ clientEmail: dupe, bookingStatus: 'canceled' }),
      lead({ clientEmail: dupe, ...rated('warm') }), // same email twice: the rated one wins
      lead({ bookingStatus: 'paid' }),
      lead({ clientPhone: paidPhone, bookingStatus: 'scheduled' }),
      lead({ clientPhone: paidPhone, bookingStatus: 'paid', clientEmail: `other@${D}` }), // paid under another email, same phone
      lead({ clientEmail: 'not-an-email' }),
      lead({ clientEmail: `gone@${D}`, ...rated('hot') }),
    ]);
    await EmailUnsubscribeModel.create({ email: `gone@${D}` });
    const { audience } = await buildAudience(deps);
    assert.deepEqual(audience.map((c) => c.segment), ['hot', 'warm', 'warm', 'cold', 'noshow', 'other']);
    assert.equal(audience.filter((c) => c.email === dupe).length, 1);
    assert.equal(audience.find((c) => c.email === dupe).segment, 'warm');
    assert.ok(!audience.some((c) => c.email === `gone@${D}`));
  });
});

describe('sending', () => {
  it('a scheduled batch gives hot, warm and cold their own email with the send time and batch id, and never sends twice', async () => {
    await CampaignBookingModel.create([lead({ ...rated('hot') }), lead({ ...rated('warm') }), lead({ ...rated('cold') }), lead({ bookingStatus: 'no-show' })]);
    const sendAt = at('2026-12-23', 12, 0);
    const out = await scheduleRatedBatch({ sendAt, deps: { ...deps, batchId: 'b-1' }, send: okSend, now: at('2026-12-23', 10, 50) });
    assert.equal(out.hot.sent + out.warm.sent + out.cold.sent, 3);
    assert.deepEqual(log.map((m) => m.customArgs.template).sort(), ['cold', 'hot', 'warm']);
    for (const m of log) {
      assert.equal(m.sendAt, Math.floor(sendAt.getTime() / 1000));
      assert.equal(m.batchId, 'b-1');
      assert.ok(m.text.includes('Unsubscribe') || m.trackingSettings.subscriptionTracking?.enable, 'always a way to opt out');
      assert.equal(m.trackingSettings.openTracking.enable, false);
    }
    assert.equal(await ChristmasSendModel.countDocuments({ email: { $regex: `@${D}$` }, status: 'scheduled' }), 3);
    log.length = 0;
    await scheduleRatedBatch({ sendAt, deps: { ...deps, batchId: 'b-2' }, send: okSend });
    assert.equal(log.length, 0, 'a second run sends nobody again');
  });

  it('skips someone who unsubscribed after the audience was built', async () => {
    await CampaignBookingModel.create([lead({ ...rated('hot') })]);
    const { audience } = await buildAudience(deps);
    await EmailUnsubscribeModel.create({ email: audience[0].email });
    const out = await sendTo(audience, 'hot', { day: '2026-12-23', deps, send: okSend });
    assert.equal(out.sent, 0);
    assert.equal(out.skipped, 1);
    assert.equal(log.length, 0);
  });

  it('records a failure, retries it later, and stops after a run of failures without blaming the addresses', async () => {
    await CampaignBookingModel.create([lead({ ...rated('hot') }), lead({ ...rated('hot') })]);
    const { audience } = await buildAudience(deps);
    const fail = async () => ({ success: false, error: 'boom' });
    const first = await sendTo(audience, 'hot', { day: '2026-12-23', deps, send: fail });
    assert.equal(first.failed, 2);
    const retry = await sendTo(audience, 'hot', { day: '2026-12-24', deps, send: okSend });
    assert.equal(retry.sent, 2, 'a failed address is tried again');

    await cleanup();
    await CampaignBookingModel.create(Array.from({ length: 14 }, () => lead({ ...rated('hot') })));
    const { audience: big } = await buildAudience(deps);
    const out = await sendTo(big, 'hot', { day: '2026-12-23', deps, send: fail });
    assert.equal(out.stopped, true);
    assert.equal(out.failed, 0, 'a run of failures is a SendGrid problem, so no address is charged for it');
    assert.equal(await ChristmasSendModel.countDocuments({ email: { $regex: `@${D}$` } }), 0);
  });
});

describe('daily tick', () => {
  const setup = async () => {
    await CampaignBookingModel.create([
      lead({ ...rated('hot') }), lead({ ...rated('warm') }), lead({ ...rated('cold') }),
      lead({ bookingStatus: 'no-show' }), lead({ bookingStatus: 'no-show' }),
      lead({ bookingStatus: 'scheduled' }), lead({ bookingStatus: 'canceled' }), lead({ bookingStatus: 'not-scheduled' }),
    ]);
    await AppSettingModel.updateOne({ key: 'christmas_email' }, { $set: { value: { dailyLimit: 3 } } }, { upsert: true });
  };

  it('does nothing before the start day or before 9 AM IST', async () => {
    await setup();
    assert.equal((await tickChristmasEmail({ now: at('2026-12-23', 9, 30), deps, send: okSend })).ran, false);
    assert.equal((await tickChristmasEmail({ now: at('2026-12-24', 8, 59), deps, send: okSend })).ran, false);
    assert.equal(log.length, 0);
  });

  it('on 24 Dec sends the reminder to hot and warm who got the offer, and the daily limit to everyone else, no-shows first', async () => {
    await setup();
    await scheduleRatedBatch({ sendAt: at('2026-12-23', 12), deps: { ...deps, batchId: 'b' }, send: okSend });
    log.length = 0;
    const out = await tickChristmasEmail({ now: at('2026-12-24', 9, 0), deps, send: okSend });
    assert.equal(out.ran, true);
    const byTpl = (t) => log.filter((m) => m.customArgs.template === t).length;
    assert.equal(byTpl('eve'), 2, 'hot and warm only');
    assert.equal(byTpl('noshow'), 2);
    assert.equal(byTpl('cold'), 1, 'the daily limit of 3 is used up on 2 no-shows and 1 other');
    assert.equal(log.filter((m) => ['noshow', 'cold'].includes(m.customArgs.template)).length, 3);
    // the same minute again, or later that day, does nothing
    const again = await tickChristmasEmail({ now: at('2026-12-24', 9, 1), deps, send: okSend });
    assert.equal(again.ran, false);
    assert.equal(log.length, 5);
  });

  it('a reminder skips someone who paid after the offer, and the next day carries on with the rest', async () => {
    await setup();
    const hot = await CampaignBookingModel.findOne({ bookingId: { $regex: `^${PFX}-` }, 'leadTemperature.value': 'hot' }).lean();
    await scheduleRatedBatch({ sendAt: at('2026-12-23', 12), deps: { ...deps, batchId: 'b' }, send: okSend });
    await CampaignBookingModel.updateOne({ bookingId: hot.bookingId }, { $set: { bookingStatus: 'paid' } });
    log.length = 0;
    await tickChristmasEmail({ now: at('2026-12-24', 9, 0), deps, send: okSend });
    assert.equal(log.filter((m) => m.customArgs.template === 'eve').length, 1, 'only the warm lead');
    log.length = 0;
    await tickChristmasEmail({ now: at('2026-12-25', 9, 0), deps, send: okSend });
    assert.equal(log.filter((m) => m.customArgs.template === 'final').length, 1);
    assert.equal(log.filter((m) => m.customArgs.template === 'cold').length, 2, 'the remaining others, 3 a day');
  });

  it('only one of two instances runs a day', async () => {
    await setup();
    const now = at('2026-12-24', 9, 0);
    const [a, b] = await Promise.all([tickChristmasEmail({ now, deps, send: okSend }), tickChristmasEmail({ now, deps, send: okSend })]);
    assert.ok(a.ran || b.ran);
    assert.equal(log.filter((m) => m.customArgs.template === 'noshow').length, 2, 'each address is emailed once however many instances tick');
    assert.equal(log.length, 3, 'and the day sends its limit once');
  });

  it('after the offer ends the others still go out, without the discount', async () => {
    await setup();
    await tickChristmasEmail({ now: at('2026-12-26', 9, 0), deps, send: okSend });
    const sent = log.filter((m) => ['noshow', 'cold'].includes(m.customArgs.template));
    assert.ok(sent.length > 0);
    for (const m of sent) assert.ok(!/20%/.test(m.text), 'no expired offer');
  });

  it('can be paused', async () => {
    await setup();
    await AppSettingModel.updateOne({ key: 'christmas_email' }, { $set: { 'value.enabled': false } });
    assert.equal((await tickChristmasEmail({ now: at('2026-12-24', 9, 0), deps, send: okSend })).ran, false);
  });
});
