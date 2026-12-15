import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';

import '../Utils/DiscordConnect.js'; // load dotenv before isolateExternalServices() clears the webhook variables
import '../Utils/attendanceDiscord.js';
import { connectTestDb, disconnectTestDb, isolateExternalServices } from './helpers/testDb.mjs';
import { getCrmJwtSecret } from '../Middlewares/CrmAuth.js';
import { AppSettingModel } from '../Schema_Models/AppSetting.js';
import { AnniversarySendModel } from '../Schema_Models/AnniversarySend.js';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { PageVisitModel } from '../Schema_Models/PageVisit.js';
import { CrmUserModel } from '../Schema_Models/CrmUser.js';
import { registerAnniversaryRoutes } from '../Routes/anniversaryRoutes.js';
import { bookingLink, buildAudience, expiryText, getInsights, getSettings, getStatus, isDue, saveSettings, sendBatch, tickAnniversaryBlast, validateSettings } from '../Utils/AnniversaryBlast.js';

isolateExternalServices();
for (const k of ['DISCORD_BDA_ADMIN_WEBHOOK_URL']) process.env[k] = '';

const RUN = Math.random().toString(36).slice(2, 8);
const PFX = `an${RUN}`;
const PHONE_PFX = `99${String(parseInt(RUN, 36) % 100000).padStart(5, '0')}`; // digits only, unique per run
const D = `an-${RUN}.test.invalid`;
const ADMIN = `admin@${D}`;
const SID = `sid@${D}`;
const IST = 5.5 * 3600 * 1000;

let server;
let base;
let n = 0;

// Other suites share this throwaway database, so every query is scoped to this run's rows.
const deps = {
  Bookings: {
    find: (q) => CampaignBookingModel.find({ ...q, bookingId: { $regex: `^${PFX}-` } }),
    aggregate: (p) => CampaignBookingModel.aggregate([{ $match: { bookingId: { $regex: `^${PFX}-` } } }, ...p]),
  },
  Visits: { find: (q) => PageVisitModel.find({ ...q, visitorId: { $regex: `^${PFX}-` } }) },
  Sends: {
    find: (q) => AnniversarySendModel.find({ ...q, phone: { $regex: `^${PHONE_PFX}` } }),
    countDocuments: (q) => AnniversarySendModel.countDocuments({ ...q, phone: { $regex: `^${PHONE_PFX}` } }),
    updateOne: (...a) => AnniversarySendModel.updateOne(...a),
  },
};

const adminToken = () => jwt.sign({ role: 'crm_user', email: ADMIN, name: 'Admin', bdaRole: 'bda', permissions: [] }, getCrmJwtSecret(), { expiresIn: '1h' });
const userToken = () => jwt.sign({ role: 'crm_user', email: SID, name: 'Sid', bdaRole: 'bda', permissions: [] }, getCrmJwtSecret(), { expiresIn: '1h' });
async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** A rated lead in Oct 2026. */
function lead(over = {}) {
  n += 1;
  return {
    bookingId: `${PFX}-bk-${n}`,
    clientName: `Lead ${n}`,
    clientEmail: `lead${n}@${D}`,
    clientPhone: `${PHONE_PFX}${String(n).padStart(4, '0')}`,
    calendlyEventUri: `https://example.invalid/e/${PFX}-${n}`,
    utmSource: 'test',
    bookingStatus: 'completed',
    leadTemperature: { value: 'warm', ratedAt: new Date(Date.UTC(2026, 9, 10, 12, n)), ratedByEmail: SID },
    ...over,
  };
}
const at = (day, hh, mm = 0) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), hh, mm) - IST); // an IST wall time
const okSend = (log) => async (args) => { log.push(args); return { success: true }; };

async function cleanup() {
  await Promise.all([
    CampaignBookingModel.deleteMany({ bookingId: { $regex: `^${PFX}-` } }),
    AnniversarySendModel.deleteMany({ phone: { $regex: `^${PHONE_PFX}` } }),
    PageVisitModel.deleteMany({ visitorId: { $regex: `^${PFX}-` } }),
    AppSettingModel.deleteMany({ key: { $in: ['anniversary_blast', 'anniversary_blast_run'] } }),
    CrmUserModel.deleteMany({ email: { $regex: `@${D.replace(/\./g, '\\.')}$` } }),
  ]);
}

before(async () => {
  await connectTestDb();
  await Promise.all([CampaignBookingModel.init(), AnniversarySendModel.init(), CrmUserModel.init()]);
  const app = express();
  app.use(express.json());
  registerAnniversaryRoutes(app);
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await cleanup();
  await new Promise((resolve) => server.close(resolve));
  await disconnectTestDb();
});
beforeEach(async () => {
  await cleanup();
  await CrmUserModel.create([{ email: ADMIN, name: 'Admin', role: 'admin' }, { email: SID, name: 'Sid', role: 'bda' }]);
});

describe('settings', () => {
  it('defaults to 200 a day at 20:30 IST, ending 21 Dec 2026', async () => {
    const s = await getSettings();
    assert.deepEqual(s, { enabled: true, dailyLimit: 200, sendTime: '20:30', endDate: '2026-12-21' });
  });

  it('writes the end date as words for the message', () => {
    assert.equal(expiryText('2026-12-21'), '21 December 2026');
    assert.equal(expiryText('2026-01-05'), '5 January 2026');
    assert.equal(expiryText('nope'), '');
  });

  it('refuses nonsense and says which field', () => {
    for (const [body, code] of [
      [{ dailyLimit: 0 }, 'invalid_daily_limit'],
      [{ dailyLimit: 1001 }, 'invalid_daily_limit'],
      [{ dailyLimit: 2.5 }, 'invalid_daily_limit'],
      [{ sendTime: '7pm' }, 'invalid_send_time'],
      [{ sendTime: '24:00' }, 'invalid_send_time'],
      [{ endDate: '2026-02-30' }, 'invalid_end_date'],
      [{ enabled: 'yes' }, 'invalid_enabled'],
      [{}, 'nothing_to_save'],
    ]) {
      const out = validateSettings(body);
      assert.equal(out.ok, false, JSON.stringify(body));
      assert.equal(out.code, code, JSON.stringify(body));
    }
    assert.equal(validateSettings({ dailyLimit: 50, sendTime: '08:05', endDate: '2026-12-31', enabled: false }).ok, true);
  });

  it('isDue needs: on, the end date not passed, and the clock at or past the send time', () => {
    const s = { enabled: true, dailyLimit: 200, sendTime: '19:00', endDate: '2026-12-21' };
    assert.equal(isDue(s, at('2026-12-18', 18, 59)), false);
    assert.equal(isDue(s, at('2026-12-18', 19, 0)), true);
    assert.equal(isDue(s, at('2026-12-18', 23, 30)), true);
    assert.equal(isDue(s, at('2026-12-21', 19, 30)), true);
    assert.equal(isDue(s, at('2026-12-22', 19, 30)), false);
    assert.equal(isDue({ ...s, enabled: false }, at('2026-12-18', 20, 0)), false);
  });
});

describe('audience', () => {
  it('takes hot, warm and cold from Aug to Nov, skips paid and bad phones, one per phone, hottest first', async () => {
    const samePhone = `${PHONE_PFX}7777`;
    await CampaignBookingModel.create([
      lead({ leadTemperature: { value: 'cold', ratedAt: new Date(Date.UTC(2026, 10, 20)), ratedByEmail: SID } }), // cold, newest
      lead({ leadTemperature: { value: 'hot', ratedAt: new Date(Date.UTC(2026, 8, 5)), ratedByEmail: SID } }), // hot, oldest
      lead({ leadTemperature: { value: 'warm', ratedAt: new Date(Date.UTC(2026, 9, 5)), ratedByEmail: SID } }),
      lead({ bookingStatus: 'paid' }), // paid: skipped
      lead({ clientPhone: '123' }), // too short
      lead({ leadTemperature: { value: 'hot', ratedAt: new Date(Date.UTC(2026, 6, 31, 12)), ratedByEmail: SID } }), // July: out
      lead({ leadTemperature: { value: 'warm', ratedAt: new Date(Date.UTC(2026, 7, 15)), ratedByEmail: SID } }), // August: in
      lead({ leadTemperature: { value: 'hot', ratedAt: new Date(Date.UTC(2026, 11, 2)), ratedByEmail: SID } }), // December: out
      lead({ clientPhone: samePhone, leadTemperature: { value: 'warm', ratedAt: new Date(Date.UTC(2026, 9, 6)), ratedByEmail: SID } }),
      lead({ clientPhone: samePhone, leadTemperature: { value: 'hot', ratedAt: new Date(Date.UTC(2026, 9, 7)), ratedByEmail: SID } }), // same phone, hotter wins
    ]);
    const { audience, paidSkipped, badPhone } = await buildAudience(deps);
    assert.deepEqual(audience.map((c) => c.temp), ['hot', 'hot', 'warm', 'warm', 'cold']);
    assert.equal(audience.filter((c) => c.phone === samePhone).length, 1);
    assert.equal(audience.find((c) => c.phone === samePhone).temp, 'hot');
    assert.equal(paidSkipped, 1);
    assert.equal(badPhone, 1);
  });

  it('skips a person who paid under a different booking with the same phone', async () => {
    const phone = `${PHONE_PFX}5555`;
    await CampaignBookingModel.create([lead({ clientPhone: phone }), lead({ clientPhone: phone, bookingStatus: 'paid', leadTemperature: { value: null } })]);
    const { audience } = await buildAudience(deps);
    assert.equal(audience.length, 0);
  });
});

describe('sending a batch', () => {
  it('sends the name then the booking link, in the order the template numbers them, and records each phone once', async () => {
    await CampaignBookingModel.create([lead({ clientName: 'priya SHARMA' })]);
    const sentBookingId = (await CampaignBookingModel.findOne({ bookingId: { $regex: `^${PFX}-` } }).lean()).bookingId;
    const log = [];
    const out = await sendBatch({ limit: 10, settings: { endDate: '2026-12-21' }, deps, send: okSend(log), gapMs: 0 });
    assert.equal(out.sent, 1);
    assert.equal(log[0].templateName, 'anniversary_book_call_u');
    assert.deepEqual(log[0].parameters, ['Priya', `https://www.flashfirejobs.com/book-a-demo?utm_source=whatsapp&utm_medium=utility&utm_campaign=anniversary&utm_content=${encodeURIComponent(sentBookingId)}`]);
    const again = await sendBatch({ limit: 10, settings: { endDate: '2026-12-21' }, deps, send: okSend(log), gapMs: 0 });
    assert.equal(again.attempted, 0, 'a phone that was sent to is never sent to again');
    assert.equal(log.length, 1);
  });

  it('a failed phone is retried later, and gives up after three attempts', async () => {
    await CampaignBookingModel.create([lead()]);
    const fail = async () => ({ success: false, error: 'bad number' });
    for (let i = 0; i < 3; i += 1) await sendBatch({ limit: 5, settings: { endDate: '2026-12-21' }, deps, send: fail, gapMs: 0 });
    const row = await AnniversarySendModel.findOne({ phone: { $regex: `^${PHONE_PFX}` } }).lean();
    assert.equal(row.status, 'failed');
    assert.equal(row.attempts, 3);
    const log = [];
    const out = await sendBatch({ limit: 5, settings: { endDate: '2026-12-21' }, deps, send: okSend(log), gapMs: 0 });
    assert.equal(out.attempted, 0);
  });

  it('a run of failures in a row stops the run and is not held against those phones', async () => {
    await CampaignBookingModel.create(Array.from({ length: 15 }, () => lead()));
    const out = await sendBatch({ limit: 15, settings: { endDate: '2026-12-21' }, deps, send: async () => ({ success: false, error: 'wati down' }), gapMs: 0 });
    assert.equal(out.stopped, true);
    assert.equal(out.sent, 0);
    assert.equal(await AnniversarySendModel.countDocuments({ phone: { $regex: `^${PHONE_PFX}` } }), 0, 'nothing is recorded as failed when everything failed');
  });
});

describe('the daily tick', () => {
  it('does nothing before the send time, then sends the daily limit once, then waits for tomorrow', async () => {
    await CampaignBookingModel.create(Array.from({ length: 5 }, () => lead()));
    await saveSettings({ dailyLimit: 3, sendTime: '19:00', endDate: '2026-12-21' }, ADMIN);
    const log = [];
    const send = okSend(log);

    assert.equal((await tickAnniversaryBlast({ now: at('2026-12-18', 18, 59), deps, send, gapMs: 0 })).reason, 'not_due');
    assert.equal(log.length, 0);

    const first = await tickAnniversaryBlast({ now: at('2026-12-18', 19, 0), deps, send, gapMs: 0 });
    assert.equal(first.ran, true);
    assert.equal(first.sent, 3);

    const second = await tickAnniversaryBlast({ now: at('2026-12-18', 19, 1), deps, send, gapMs: 0 });
    assert.equal(second.reason, 'done_today');
    assert.equal(log.length, 3);

    const nextDay = await tickAnniversaryBlast({ now: at('2026-12-19', 19, 0), deps, send, gapMs: 0 });
    assert.equal(nextDay.sent, 2, 'the rest, then the list is exhausted');
    assert.equal(log.length, 5);
  });

  it('a server that was down at 19:00 still sends that day when it comes back', async () => {
    await CampaignBookingModel.create([lead(), lead()]);
    const log = [];
    const out = await tickAnniversaryBlast({ now: at('2026-12-18', 21, 40), deps, send: okSend(log), gapMs: 0 });
    assert.equal(out.sent, 2);
  });

  it('stops after the end date and when switched off', async () => {
    await CampaignBookingModel.create([lead()]);
    const log = [];
    assert.equal((await tickAnniversaryBlast({ now: at('2026-12-22', 20, 35), deps, send: okSend(log), gapMs: 0 })).reason, 'not_due');
    await saveSettings({ enabled: false }, ADMIN);
    assert.equal((await tickAnniversaryBlast({ now: at('2026-12-18', 20, 35), deps, send: okSend(log), gapMs: 0 })).reason, 'not_due');
    assert.equal(log.length, 0);
  });

  it('honours a new time and a new daily limit the admin sets', async () => {
    await CampaignBookingModel.create(Array.from({ length: 4 }, () => lead()));
    await saveSettings({ sendTime: '10:30', dailyLimit: 2 }, ADMIN);
    const log = [];
    assert.equal((await tickAnniversaryBlast({ now: at('2026-12-18', 10, 29), deps, send: okSend(log), gapMs: 0 })).reason, 'not_due');
    const out = await tickAnniversaryBlast({ now: at('2026-12-18', 10, 30), deps, send: okSend(log), gapMs: 0 });
    assert.equal(out.sent, 2);
  });

  it('two instances ticking at once send each phone once', async () => {
    await CampaignBookingModel.create(Array.from({ length: 6 }, () => lead()));
    const log = [];
    const now = at('2026-12-18', 20, 30);
    const [a, b] = await Promise.all([
      tickAnniversaryBlast({ now, deps, send: okSend(log), gapMs: 0 }),
      tickAnniversaryBlast({ now, deps, send: okSend(log), gapMs: 0 }),
    ]);
    assert.equal(log.length, 6);
    assert.equal([a, b].filter((r) => r.ran).length, 1, 'only one instance runs the day');
  });

  it('reports the numbers the tab shows', async () => {
    await CampaignBookingModel.create([lead({ leadTemperature: { value: 'hot', ratedAt: new Date(Date.UTC(2026, 9, 1)), ratedByEmail: SID } }), lead(), lead({ leadTemperature: { value: 'cold', ratedAt: new Date(Date.UTC(2026, 9, 2)), ratedByEmail: SID } })]);
    await saveSettings({ dailyLimit: 1 }, ADMIN);
    await tickAnniversaryBlast({ now: at('2026-12-18', 20, 30), deps, send: okSend([]), gapMs: 0 });
    const st = await getStatus(deps, at('2026-12-18', 21, 0));
    assert.equal(st.audience.total, 3);
    assert.deepEqual(st.pending, { total: 2, hot: 0, warm: 1, cold: 1 });
    assert.equal(st.sent.total, 1);
    assert.equal(st.sent.today, 1);
    assert.equal(st.expiryText, '21 December 2026');
    assert.deepEqual(st.nextSend, { day: '2026-12-19', time: '20:30' });
  });
});

describe('insights', () => {
  it('counts clicks, new bookings and payments from the people we messaged, and the months', async () => {
    const A = lead({ leadTemperature: { value: 'hot', ratedAt: new Date(Date.UTC(2026, 7, 20)), ratedByEmail: SID }, bookingCreatedAt: new Date(Date.UTC(2026, 7, 18)) });
    const B = lead({ bookingCreatedAt: new Date(Date.UTC(2026, 8, 2)) });
    const C = lead({ leadTemperature: { value: 'cold', ratedAt: new Date(Date.UTC(2026, 9, 3)), ratedByEmail: SID }, bookingCreatedAt: new Date(Date.UTC(2026, 8, 9)) });
    await CampaignBookingModel.create([A, B, C, lead({ bookingCreatedAt: new Date(Date.UTC(2026, 5, 10)), leadTemperature: { value: null } })]);
    const sentAt = at('2026-12-14', 20, 30);
    await sendBatch({ limit: 2, settings: { endDate: '2026-12-21' }, deps, send: okSend([]), gapMs: 0, now: sentAt }); // A (hot) and B (warm)
    const visit = (over) => PageVisitModel.create({ visitorId: `${PFX}-v${Math.random()}`, sessionId: `${PFX}-s`, pageUrl: '/book-a-demo', timestamp: new Date(sentAt.getTime() + 3600e3), utmSource: 'whatsapp', utmMedium: 'utility', utmCampaign: 'anniversary', ...over });
    await visit({ utmContent: A.bookingId });
    await visit({});
    await visit({ utmSource: 'email', timestamp: new Date(sentAt.getTime() - 3600e3) }); // before the first send: a test, not counted
    // B books again after the message, and A pays
    await CampaignBookingModel.create([lead({ clientPhone: B.clientPhone, utmCampaign: 'anniversary', bookingCreatedAt: new Date(sentAt.getTime() + 7200e3) }), lead({ clientPhone: A.clientPhone, bookingStatus: 'paid', leadTemperature: { value: null }, bookingCreatedAt: new Date(sentAt.getTime() + 9000e3) })]);
    const ins = await getInsights(deps);
    assert.equal(ins.clicks.channels.whatsapp.visits, 2);
    assert.equal(ins.clicks.channels.email, undefined);
    assert.equal(ins.clicks.clickedLeads, 1);
    assert.equal(ins.clicks.tagged, 1);
    assert.equal(ins.booked, 2, 'B booked again, and A made a new booking that is paid');
    assert.equal(ins.paid, 1);
    assert.deepEqual(ins.byTemp.hot, { sent: 1, clicked: 1, booked: 1, paid: 1 });
    assert.deepEqual(ins.byTemp.warm, { sent: 1, clicked: 0, booked: 1, paid: 0 });
    const m = Object.fromEntries(ins.months.map((x) => [x.key, x]));
    assert.equal(m['2026-06'].completed, 1);
    assert.equal(m['2026-06'].unrated, 1);
    assert.equal(m['2026-08'].hot, 1);
    assert.equal(m['2026-08'].sent, 1);
    assert.equal(m['2026-09'].pending, 1, 'C is queued and not sent yet');
  });
});

describe('admin routes', () => {
  it('only an admin can read or change it', async () => {
    assert.equal((await call('GET', '/api/crm/admin/anniversary')).status, 401);
    const asBda = await call('GET', '/api/crm/admin/anniversary', { token: userToken() });
    assert.equal(asBda.status, 403);
    assert.equal(asBda.body.success, false);
    assert.equal((await call('PUT', '/api/crm/admin/anniversary', { token: userToken(), body: { dailyLimit: 5 } })).status, 403);
  });

  it('an admin reads the settings and changes the limit, time and end date', async () => {
    const got = await call('GET', '/api/crm/admin/anniversary', { token: adminToken() });
    assert.equal(got.status, 200);
    assert.deepEqual(got.body.settings, { enabled: true, dailyLimit: 200, sendTime: '20:30', endDate: '2026-12-21' });
    assert.equal(got.body.expiryText, '21 December 2026');
    assert.equal(got.body.template, 'anniversary_book_call_u');

    const put = await call('PUT', '/api/crm/admin/anniversary', { token: adminToken(), body: { dailyLimit: 120, sendTime: '20:15', endDate: '2026-12-23' } });
    assert.equal(put.status, 200);
    assert.deepEqual(put.body.settings, { enabled: true, dailyLimit: 120, sendTime: '20:15', endDate: '2026-12-23' });
    assert.equal((await getSettings()).dailyLimit, 120);

    const paused = await call('PUT', '/api/crm/admin/anniversary', { token: adminToken(), body: { enabled: false } });
    assert.equal(paused.body.settings.enabled, false);
    assert.equal(paused.body.settings.dailyLimit, 120, 'fields not sent are left alone');
  });

  it('answers 422 with the shared error shape for bad input', async () => {
    const res = await call('PUT', '/api/crm/admin/anniversary', { token: adminToken(), body: { sendTime: 'evening' } });
    assert.equal(res.status, 422);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, 'invalid_send_time');
  });
});
