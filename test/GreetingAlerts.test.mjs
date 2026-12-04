import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkGreetingAlerts,
  buildGreetingQuery,
  buildGreetingMessage,
  GREETING_REPEAT_MIN,
} from '../Utils/GreetingAlerts.js';

const NOW = new Date('2026-12-04T10:00:00Z');
const minsAgo = (m) => new Date(NOW.getTime() - m * 60000);

function booking(overrides = {}) {
  return {
    _id: 'b1',
    clientName: 'Asha Rao',
    clientPhone: '+447508762523',
    scheduledEventStartTime: minsAgo(75),
    calendlyHost: { email: 'siddhartha@flashfirehq.com', name: 'Siddhartha' },
    bdaGreetingAlertSentAt: null,
    ...overrides,
  };
}

// Minimal stand-in for the Mongoose model: find().select().lean(), findOneAndUpdate, updateOne.
function fakeModel(rows) {
  const state = { rows, updates: [], claims: [] };
  return {
    state,
    find() { return { select() { return { lean: async () => state.rows }; } }; },
    async findOneAndUpdate(filter, update) {
      const row = state.rows.find((r) => r._id === filter._id);
      const cur = row.bdaGreetingAlertSentAt ?? null;
      const want = filter.bdaGreetingAlertSentAt;
      const same = (cur === null && want === null) || (cur && want && +cur === +want);
      if (!same) return null;
      row.bdaGreetingAlertSentAt = update.$set.bdaGreetingAlertSentAt;
      state.claims.push(row._id);
      return { ...row };
    },
    async updateOne(filter, update) {
      const row = state.rows.find((r) => r._id === filter._id);
      const cur = row.bdaGreetingAlertSentAt ?? null;
      const want = filter.bdaGreetingAlertSentAt;
      const same = (cur === null && want === null) || (cur && want && +cur === +want);
      if (same) row.bdaGreetingAlertSentAt = update.$set.bdaGreetingAlertSentAt;
      state.updates.push(update.$set.bdaGreetingAlertSentAt);
    },
  };
}

function harness(rows, { sent = false, bridge = { ok: true, auth_state: 'connected' }, discordOk = true } = {}) {
  const model = fakeModel(rows);
  const posts = [];
  return {
    model,
    posts,
    opts: {
      now: NOW,
      webhook: 'https://discord.test/hook',
      model,
      send: async (_url, msg) => { posts.push(msg); return discordOk ? { ok: true } : { ok: false, error: 'http_500' }; },
      bridgeStatus: async () => bridge,
      sentAfter: async () => ({ sent }),
    },
  };
}

describe('buildGreetingQuery', () => {
  it('covers meetings 1h to 24h old and excludes the confirmed-sent epoch', () => {
    const q = buildGreetingQuery(NOW);
    assert.equal(+q.scheduledEventStartTime.$lte, +minsAgo(60));
    assert.equal(+q.scheduledEventStartTime.$gte, +minsAgo(24 * 60));
    const [never, repeat] = q.$or;
    assert.equal(never.bdaGreetingAlertSentAt, null);
    assert.ok(+repeat.bdaGreetingAlertSentAt.$gt > 0, 'epoch must not match');
    assert.equal(+repeat.bdaGreetingAlertSentAt.$lte, +minsAgo(GREETING_REPEAT_MIN));
  });
});

describe('checkGreetingAlerts', () => {
  beforeEach(() => {});

  it('posts the first alert when no greeting went out', async () => {
    const h = harness([booking()]);
    const out = await checkGreetingAlerts(h.opts);
    assert.equal(out.alerted, 1);
    assert.equal(h.posts.length, 1);
    assert.match(h.posts[0], /Greeting Not Sent/);
    assert.match(h.posts[0], /\+447508762523/);
    assert.equal(+h.model.state.rows[0].bdaGreetingAlertSentAt, +NOW);
  });

  it('marks the booking done and stays silent when the greeting was sent', async () => {
    const h = harness([booking()], { sent: true });
    const out = await checkGreetingAlerts(h.opts);
    assert.equal(out.confirmed, 1);
    assert.equal(h.posts.length, 0);
    assert.equal(+h.model.state.rows[0].bdaGreetingAlertSentAt, 0);
  });

  it('posts a "still not sent" reminder on a repeat run', async () => {
    const h = harness([booking({ bdaGreetingAlertSentAt: minsAgo(GREETING_REPEAT_MIN + 1) })]);
    await checkGreetingAlerts(h.opts);
    assert.equal(h.posts.length, 1);
    assert.match(h.posts[0], /Still Not Sent/);
  });

  it('closes a reminded booking once the BDA finally sends the greeting', async () => {
    const h = harness([booking({ bdaGreetingAlertSentAt: minsAgo(GREETING_REPEAT_MIN + 1) })], { sent: true });
    const out = await checkGreetingAlerts(h.opts);
    assert.equal(out.confirmed, 1);
    assert.equal(h.posts.length, 0);
    assert.equal(+h.model.state.rows[0].bdaGreetingAlertSentAt, 0);
  });

  it('puts the alert back when Discord refuses the post, so the next run retries it', async () => {
    const h = harness([booking()], { discordOk: false });
    const out = await checkGreetingAlerts(h.opts);
    assert.equal(out.alerted, 0);
    assert.equal(h.model.state.rows[0].bdaGreetingAlertSentAt, null);
  });

  it('skips a booking when the bridge errors, without alerting', async () => {
    const h = harness([booking()]);
    h.opts.sentAfter = async () => ({ sent: null, error: 'bridge_503' });
    const out = await checkGreetingAlerts(h.opts);
    assert.equal(h.posts.length, 0);
    assert.equal(out.skipped, 1);
    assert.equal(h.model.state.rows[0].bdaGreetingAlertSentAt, null);
  });

  it('does nothing without a webhook', async () => {
    const h = harness([booking()]);
    h.opts.webhook = '';
    const out = await checkGreetingAlerts(h.opts);
    assert.equal(out.alerted, 0);
    assert.equal(h.posts.length, 0);
  });

  it('warns once about a logged-out bridge and keeps checking the other BDA', async () => {
    const rows = [
      booking({ _id: 'k1', calendlyHost: { email: 'kalpataru@flashfirehq.com', name: 'Kalpataru' } }),
      booking({ _id: 's1' }),
    ];
    const h = harness(rows);
    h.opts.bridgeStatus = async (key) => (key === 'kalpataru' ? { ok: true, auth_state: 'logged_out' } : { ok: true, auth_state: 'connected' });
    const first = await checkGreetingAlerts(h.opts);
    assert.equal(first.alerted, 1, 'Siddhartha still gets his alert');
    assert.equal(h.posts.filter((m) => /Logged Out \(Kalpataru\)/.test(m)).length, 1);
    assert.equal(h.model.state.rows.find((r) => r._id === 'k1').bdaGreetingAlertSentAt, null);

    // Next run five minutes later: the warning is throttled.
    h.posts.length = 0;
    await checkGreetingAlerts({ ...h.opts, now: new Date(NOW.getTime() + 5 * 60000) });
    assert.equal(h.posts.filter((m) => /Logged Out/.test(m)).length, 0);
  });

  it('does not claim "logged out" when the bridge is merely unreachable', async () => {
    const h = harness([booking()], { bridge: { ok: false, error: 'fetch failed' } });
    h.opts.now = new Date(NOW.getTime() + 3 * 3600000); // past the logout throttle from the previous test
    const out = await checkGreetingAlerts(h.opts);
    assert.equal(h.posts.length, 0);
    assert.equal(out.skipped, 1);
  });
});

describe('buildGreetingMessage', () => {
  it('shows the elapsed time since the meeting started', () => {
    const msg = buildGreetingMessage(booking({ scheduledEventStartTime: minsAgo(135) }), NOW, false);
    assert.match(msg, /Time since meeting:\*\* 2h 15m/);
  });
});
