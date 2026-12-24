import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import '../Utils/DiscordConnect.js'; // load dotenv before isolateExternalServices() clears the webhook variables
import '../Utils/attendanceDiscord.js';
import { connectTestDb, disconnectTestDb, isolateExternalServices } from './helpers/testDb.mjs';
import { AppSettingModel } from '../Schema_Models/AppSetting.js';
import { ChristmasSendModel } from '../Schema_Models/ChristmasSend.js';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { EmailUnsubscribeModel } from '../Schema_Models/EmailUnsubscribe.js';
import express from 'express';
import jwt from 'jsonwebtoken';
import { getCrmJwtSecret } from '../Middlewares/CrmAuth.js';
import { CrmUserModel } from '../Schema_Models/CrmUser.js';
import { ChristmasWhatsAppSendModel } from '../Schema_Models/ChristmasWhatsAppSend.js';
import { PageVisitModel } from '../Schema_Models/PageVisit.js';
import { registerChristmasRoutes } from '../Routes/christmasRoutes.js';
import { buildAudience, firstName, getSettings, getStatus, renderEmail, saveSettings, scheduleRatedBatch, sendTo, tickChristmasEmail, validateSettings, TEMPLATE_KEYS } from '../Utils/ChristmasEmail.js';

isolateExternalServices();
for (const k of ['DISCORD_BDA_ADMIN_WEBHOOK_URL']) process.env[k] = '';
process.env.UNSUBSCRIBE_SECRET ||= 'test-only-secret';

const RUN = Math.random().toString(36).slice(2, 8);
const PFX = `xm${RUN}`;
const D = `xm-${RUN}.test.invalid`;
const PHONE_PFX = `88${String(parseInt(RUN, 36) % 100000).padStart(5, '0')}`;
const IST = 5.5 * 3600 * 1000;
const at = (day, hh, mm = 0) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), hh, mm) - IST);
let n = 0;

const deps = {
  Bookings: { find: (q) => CampaignBookingModel.find({ ...q, bookingId: { $regex: `^${PFX}-` } }) },
  Unsub: { find: (q) => EmailUnsubscribeModel.find({ ...q, email: { $regex: `@${D}$` } }) },
  Visits: { find: (q) => PageVisitModel.find({ ...q, visitorId: { $regex: `^${PFX}-` } }) },
  WaSends: {
    find: (q) => ChristmasWhatsAppSendModel.find({ ...q, phone: { $regex: `^${PHONE_PFX}` } }),
    countDocuments: (q) => ChristmasWhatsAppSendModel.countDocuments({ ...q, phone: { $regex: `^${PHONE_PFX}` } }),
    updateOne: (...a) => ChristmasWhatsAppSendModel.updateOne(...a),
  },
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
    clientPhone: `${PHONE_PFX}${String(n).padStart(4, '0')}`,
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
    ChristmasWhatsAppSendModel.deleteMany({ phone: { $regex: `^${PHONE_PFX}` } }),
    ChristmasSendModel.deleteMany({ email: { $regex: `@${D}$` } }),
    EmailUnsubscribeModel.deleteMany({ email: { $regex: `@${D}$` } }),
    AppSettingModel.deleteMany({ key: { $in: ['christmas_email', 'christmas_email_run'] } }),
    PageVisitModel.deleteMany({ visitorId: { $regex: `^${PFX}-` } }),
    CrmUserModel.deleteMany({ email: { $regex: `@${D.replace(/\./g, '\\.')}$` } }),
  ]);
  log.length = 0;
}
let server;
let base;
const ADMIN = `admin@${D}`;
const SID = `sid@${D}`;
const adminToken = () => jwt.sign({ role: 'crm_user', email: ADMIN, name: 'Admin', bdaRole: 'bda', permissions: [] }, getCrmJwtSecret(), { expiresIn: '1h' });
const userToken = () => jwt.sign({ role: 'crm_user', email: SID, name: 'Sid', bdaRole: 'bda', permissions: [] }, getCrmJwtSecret(), { expiresIn: '1h' });
async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
before(async () => {
  await connectTestDb();
  await CrmUserModel.init();
  const app = express();
  app.use(express.json());
  registerChristmasRoutes(app, { getStatus: () => getStatus(deps, at('2026-12-24', 12)) });
  server = await new Promise((resolve) => { const sv = app.listen(0, '127.0.0.1', () => resolve(sv)); });
  base = `http://127.0.0.1:${server.address().port}`;
  await cleanup();
});
beforeEach(async () => { await cleanup(); await CrmUserModel.create([{ email: ADMIN, name: 'Admin', role: 'admin' }, { email: SID, name: 'Sid', role: 'bda' }]); });
after(async () => { await cleanup(); await new Promise((resolve) => server.close(resolve)); await disconnectTestDb(); });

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

  it('every email is plain, one link, no banner or button, and the 20% is not in the subject', () => {
    for (const key of TEMPLATE_KEYS) {
      const r = renderEmail(key, 'A');
      assert.equal((r.html.match(/<a /g) || []).length, 1, `${key} has one link`);
      assert.ok(!/<table|<img|background:|font-size:(1[6-9]|[2-9]\d)px/.test(r.html), `${key} has no card, image or big type`);
      assert.ok(!/%|off|discount|offer|claim|limited/i.test(r.subject), `${key} subject reads like a promo`);
    }
    assert.match(renderEmail('hot', 'A').text, /20% lower/);
    assert.match(renderEmail('hot', 'A').html, /flashfirejobs\.com\/pricing\?utm_source=email&amp;utm_medium=christmas&amp;utm_campaign=christmas2026&amp;utm_content=hot/);
    assert.match(renderEmail('noshow', 'A').html, /book-a-demo\?utm_source=email&amp;utm_medium=rebook/);
  });

  it('drops the Christmas lines once the offer has ended', () => {
    const noUrls = (t) => t.replace(/https?:\/\/\S+/g, '');
    const live = noUrls(renderEmail('cold', 'A', { live: true }).text);
    const over = noUrls(renderEmail('cold', 'A', { live: false }).text);
    assert.match(live, /20% lower/);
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
    await AppSettingModel.updateOne({ key: 'christmas_email' }, { $set: { value: { dailyLimit: 3, sendTime: '09:00', startDay: '2026-12-24', whatsapp: false } } }, { upsert: true });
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

describe('settings and who the daily send covers', () => {
  it('validates every field', () => {
    assert.equal(validateSettings({ dailyLimit: 0 }).code, 'invalid_daily_limit');
    assert.equal(validateSettings({ dailyLimit: 1.5 }).code, 'invalid_daily_limit');
    assert.equal(validateSettings({ sendTime: '25:00' }).code, 'invalid_send_time');
    assert.equal(validateSettings({ startDay: '2026-02-30' }).code, 'invalid_start_day');
    assert.equal(validateSettings({ segments: [] }).code, 'invalid_segments');
    assert.equal(validateSettings({ segments: ['vip'] }).code, 'invalid_segments');
    assert.equal(validateSettings({ monthFrom: '2026-13' }).code, 'invalid_month_from');
    assert.equal(validateSettings({ enabled: 'yes' }).code, 'invalid_enabled');
    assert.equal(validateSettings({}).code, 'nothing_to_save');
    assert.deepEqual(validateSettings({ segments: ['other', 'hot'], endDay: '' }).value, { segments: ['hot', 'other'], endDay: null });
  });

  it('refuses a range that runs backwards', async () => {
    assert.equal((await saveSettings({ monthFrom: '2026-09', monthTo: '2026-06' }, ADMIN)).code, 'invalid_months');
    assert.equal((await saveSettings({ endDay: '2026-12-01' }, ADMIN)).code, 'invalid_end_day');
  });

  const seed = async () => {
    await CampaignBookingModel.create([
      lead({ bookingStatus: 'no-show', bookingCreatedAt: new Date(Date.UTC(2026, 5, 10)) }), // June
      lead({ bookingStatus: 'no-show', bookingCreatedAt: new Date(Date.UTC(2026, 7, 10)) }), // August
      lead({ bookingStatus: 'canceled', bookingCreatedAt: new Date(Date.UTC(2026, 8, 10)) }), // September
      lead({ ...rated('hot'), bookingCreatedAt: new Date(Date.UTC(2026, 8, 11)) }),
    ]);
    await saveSettings({ sendTime: '09:00', startDay: '2026-12-24', whatsapp: false }, ADMIN);
  };
  const keys = () => log.map((m) => m.customArgs.template).sort();

  it('sends only the chosen groups', async () => {
    await seed();
    await saveSettings({ segments: ['noshow'] }, ADMIN);
    await tickChristmasEmail({ now: at('2026-12-24', 9), deps, send: okSend });
    assert.deepEqual(keys().filter((k) => k !== 'eve'), ['noshow', 'noshow']);
  });

  it('sends only bookings from the chosen months', async () => {
    await seed();
    await saveSettings({ segments: ['noshow', 'other'], monthFrom: '2026-08', monthTo: '2026-09', reminders: false }, ADMIN);
    await tickChristmasEmail({ now: at('2026-12-24', 9), deps, send: okSend });
    assert.deepEqual(keys(), ['cold', 'noshow'], 'August no-show and September canceled, not June');
  });

  it('can include rated groups, which are not limited by the daily number', async () => {
    await seed();
    await saveSettings({ segments: ['hot', 'noshow', 'other'], dailyLimit: 1, reminders: false }, ADMIN);
    await tickChristmasEmail({ now: at('2026-12-24', 9), deps, send: okSend });
    assert.deepEqual(keys(), ['hot', 'noshow'], 'hot goes regardless, the limit of 1 covers the rest');
  });

  it('respects the start day, the last day, the send time and the reminders switch', async () => {
    await seed();
    await saveSettings({ startDay: '2026-12-26', endDay: '2026-12-27', sendTime: '10:30', reminders: false }, ADMIN);
    assert.equal((await tickChristmasEmail({ now: at('2026-12-25', 12), deps, send: okSend })).ran, false, 'before the start day');
    assert.equal((await tickChristmasEmail({ now: at('2026-12-26', 10, 29), deps, send: okSend })).ran, false, 'before the time');
    assert.equal((await tickChristmasEmail({ now: at('2026-12-28', 12), deps, send: okSend })).ran, false, 'after the last day');
    assert.equal(log.length, 0);
    assert.equal((await tickChristmasEmail({ now: at('2026-12-26', 10, 30), deps, send: okSend })).ran, true);
  });
});

describe('status', () => {
  it('counts the queue, what went out, and the visits, bookings and payments it produced', async () => {
    await CampaignBookingModel.create([
      lead({ ...rated('hot'), bookingCreatedAt: new Date(Date.UTC(2026, 8, 5)) }),
      lead({ bookingStatus: 'no-show', bookingCreatedAt: new Date(Date.UTC(2026, 7, 5)) }),
      lead({ bookingStatus: 'canceled', bookingCreatedAt: new Date(Date.UTC(2026, 7, 6)) }),
    ]);
    const hot = await CampaignBookingModel.findOne({ bookingId: { $regex: `^${PFX}-` }, 'leadTemperature.value': 'hot' }).lean();
    await scheduleRatedBatch({ sendAt: at('2026-12-01', 12), deps: { ...deps, batchId: 'b' }, send: okSend });
    const visit = (over) => PageVisitModel.create({ visitorId: `${PFX}-v${Math.random()}`, sessionId: `${PFX}-s`, pageUrl: '/pricing', timestamp: at('2026-12-23', 13), utmSource: 'email', utmCampaign: 'christmas2026', utmContent: 'hot', ...over });
    await visit({});
    await visit({ utmContent: 'warm' });
    await CampaignBookingModel.create([lead({ clientEmail: hot.clientEmail, bookingCreatedAt: at('2026-12-23', 14), utmCampaign: 'christmas2026' })]);
    await CampaignBookingModel.updateOne({ bookingId: hot.bookingId }, { $set: { bookingStatus: 'paid' } });

    const st = await getStatus(deps, at('2026-12-24', 12));
    assert.equal(st.audience.segments.hot.audience, 0, 'the paid lead is out of the audience');
    assert.equal(st.sent.scheduled, 0, 'the scheduled time has passed, so it counts as sent');
    assert.equal(st.sent.total, 1);
    assert.equal(st.queue.noshow, 1);
    assert.equal(st.queue.other, 1);
    assert.equal(st.queue.total, 2);
    assert.equal(st.results.visits, 2);
    assert.equal(st.results.booked, 1);
    assert.equal(st.results.paid, 1);
    assert.equal(st.results.tagged, 1);
    assert.equal(st.results.bySegment.hot.sent, 1);
    assert.equal(st.templates.find((t) => t.key === 'hot').visits, 1);
    assert.equal(st.months.find((m) => m.key === '2026-08').waiting, 2);
    assert.deepEqual(st.nextSend, { day: '2026-12-24', time: '21:00' });
  });
});

describe('whatsapp', () => {
  const wlog = [];
  const waOk = async (a) => { wlog.push(a); return { success: true }; };
  const waDeps = (extra = {}) => ({ ...deps, waSend: waOk, waGapMs: 0, ...extra });
  const setup = async () => {
    wlog.length = 0;
    await CampaignBookingModel.create([
      lead({ ...rated('hot') }), lead({ ...rated('warm') }), lead({ ...rated('cold') }),
      lead({ ...rated('hot'), bookingStatus: 'paid' }),
      lead({ bookingStatus: 'no-show' }),
    ]);
  };

  it('sends the follow-up to hot and warm, the plan details to cold, and never twice', async () => {
    await setup();
    const out = await tickChristmasEmail({ now: at('2026-12-23', 21, 0), deps: waDeps(), send: okSend });
    assert.equal(out.results.whatsapp.sent, 3);
    const by = (t) => wlog.filter((a) => a.templateName === t).length;
    assert.equal(by('flashfire_plan_followup_u'), 2);
    assert.equal(by('flashfire_plan_info_u'), 1);
    assert.ok(wlog.every((a) => a.parameters[0].length && /utm_source=whatsapp&utm_medium=utility&utm_campaign=christmas2026&utm_content=wa_(hot|warm|cold)$/.test(a.parameters[1])));
    wlog.length = 0;
    await tickChristmasEmail({ now: at('2026-12-24', 21, 0), deps: waDeps(), send: okSend });
    assert.equal(wlog.filter((a) => a.templateName !== 'flashfire_plan_deadline_u').length, 0, 'everyone already has it');
  });

  it('is not sent before 9 PM or when switched off', async () => {
    await setup();
    assert.equal((await tickChristmasEmail({ now: at('2026-12-23', 20, 59), deps: waDeps(), send: okSend })).ran, false);
    await saveSettings({ whatsapp: false }, ADMIN);
    const out = await tickChristmasEmail({ now: at('2026-12-23', 21, 0), deps: waDeps(), send: okSend });
    assert.equal(out.results.whatsapp, undefined);
    assert.equal(wlog.length, 0);
  });

  it('retries a failed phone later, and a run of failures stops without charging the phones', async () => {
    await setup();
    let calls = 0;
    const flaky = async (a) => { calls += 1; return calls === 1 ? { success: false, error: 'boom' } : waOk(a); };
    const first = await tickChristmasEmail({ now: at('2026-12-23', 21, 0), deps: waDeps({ waSend: flaky }), send: okSend });
    assert.equal(first.results.whatsapp.sent, 2);
    assert.equal(first.results.whatsapp.failed, 1);
    await tickChristmasEmail({ now: at('2026-12-24', 21, 0), deps: waDeps(), send: okSend });
    assert.equal(wlog.filter((a) => a.templateName !== 'flashfire_plan_deadline_u').length, 3, 'two the first night, the failed one the next');
    assert.equal(await ChristmasWhatsAppSendModel.countDocuments({ phone: { $regex: `^${PHONE_PFX}` }, status: 'sent' }), 3);
  });

  const reminders = () => wlog.filter((a) => a.templateName === 'flashfire_plan_deadline_u');

  it('reminds hot and warm once on 24 Dec, not cold and not someone who paid since', async () => {
    await setup();
    await CampaignBookingModel.create(lead({ ...rated('hot') }));
    await tickChristmasEmail({ now: at('2026-12-23', 21, 0), deps: waDeps(), send: okSend });
    assert.equal(reminders().length, 0, 'not on the first night');
    const warm = await CampaignBookingModel.findOne({ bookingId: { $regex: `^${PFX}-` }, 'leadTemperature.value': 'warm' }).lean();
    await CampaignBookingModel.updateOne({ bookingId: warm.bookingId }, { $set: { bookingStatus: 'paid' } });
    wlog.length = 0;
    assert.equal((await tickChristmasEmail({ now: at('2026-12-24', 20, 59), deps: waDeps(), send: okSend })).ran, false);
    const out = await tickChristmasEmail({ now: at('2026-12-24', 21, 0), deps: waDeps(), send: okSend });
    assert.equal(out.results.whatsappReminder.sent, 2, 'the two unpaid hot leads');
    assert.equal(wlog.length, 2);
    assert.ok(reminders().every((a) => /utm_content=wa_deadline_hot$/.test(a.parameters[1])));
    // even if the day's claim is lost, the per-phone log stops a second one; and none on the 25th
    await AppSettingModel.deleteOne({ key: 'christmas_email_run' });
    await tickChristmasEmail({ now: at('2026-12-24', 21, 30), deps: waDeps(), send: okSend });
    await tickChristmasEmail({ now: at('2026-12-25', 21, 0), deps: waDeps(), send: okSend });
    assert.equal(wlog.length, 2);
    const first = await ChristmasWhatsAppSendModel.countDocuments({ phone: { $regex: `^${PHONE_PFX}` }, status: 'sent', templateName: 'flashfire_plan_followup_u' });
    assert.equal(first, 3, 'the first send is still on record');
  });

  it('does not remind someone whose first message went out the same night, or when either switch is off', async () => {
    await setup();
    await tickChristmasEmail({ now: at('2026-12-24', 21, 0), deps: waDeps(), send: okSend });
    assert.equal(wlog.length, 3);
    assert.equal(reminders().length, 0);
    for (const off of [{ whatsapp: false, reminders: true }, { whatsapp: true, reminders: false }]) {
      await ChristmasWhatsAppSendModel.updateMany({ phone: { $regex: `^${PHONE_PFX}` } }, { $set: { sentAt: at('2026-12-23', 21) } });
      await AppSettingModel.deleteOne({ key: 'christmas_email_run' });
      await saveSettings(off, ADMIN);
      await tickChristmasEmail({ now: at('2026-12-24', 21, 0), deps: waDeps(), send: okSend });
      assert.equal(reminders().length, 0);
    }
  });

  it('a failed reminder is recorded without touching the first send', async () => {
    await setup();
    await tickChristmasEmail({ now: at('2026-12-23', 21, 0), deps: waDeps(), send: okSend });
    const out = await tickChristmasEmail({ now: at('2026-12-24', 21, 0), deps: waDeps({ waSend: async () => ({ success: false, error: 'boom' }) }), send: okSend });
    assert.equal(out.results.whatsappReminder.failed, 2);
    const rows = await ChristmasWhatsAppSendModel.find({ phone: { $regex: `^${PHONE_PFX}` }, 'reminder.status': 'failed' }).lean();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.status === 'sent' && r.attempts === 1 && r.reminder.attempts === 1 && r.reminder.error === 'boom'));
  });

  it('shows up in the status', async () => {
    await setup();
    await tickChristmasEmail({ now: at('2026-12-23', 21, 0), deps: waDeps(), send: okSend });
    const st = await getStatus(deps, at('2026-12-24', 12));
    assert.deepEqual(st.whatsapp, { audience: 3, sent: 3, failed: 0, waiting: 0 });
  });
});

describe('admin routes', () => {
  it('only an admin can read or change it', async () => {
    assert.equal((await call('GET', '/api/crm/admin/christmas')).status, 401);
    assert.equal((await call('GET', '/api/crm/admin/christmas', { token: userToken() })).status, 403);
    assert.equal((await call('PUT', '/api/crm/admin/christmas', { token: userToken(), body: { dailyLimit: 5 } })).status, 403);
  });

  it('an admin reads the settings and changes them', async () => {
    const got = await call('GET', '/api/crm/admin/christmas', { token: adminToken() });
    assert.equal(got.status, 200);
    assert.equal(got.body.settings.dailyLimit, 500);
    const put = await call('PUT', '/api/crm/admin/christmas', { token: adminToken(), body: { dailyLimit: 250, segments: ['warm', 'cold'], monthFrom: '2026-08' } });
    assert.equal(put.status, 200);
    assert.deepEqual(put.body.settings, { ...got.body.settings, dailyLimit: 250, segments: ['warm', 'cold'], monthFrom: '2026-08' });
    assert.equal((await getSettings()).dailyLimit, 250);
  });

  it('bad input is a 422 with the shared error shape', async () => {
    const r = await call('PUT', '/api/crm/admin/christmas', { token: adminToken(), body: { dailyLimit: 99999 } });
    assert.equal(r.status, 422);
    assert.equal(r.body.success, false);
    assert.equal(r.body.error.code, 'invalid_daily_limit');
  });
});
