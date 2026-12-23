import { requireAdminLive, requireCrmUserOrAdmin } from './deductionRoutes.js';
import { getStatus, saveSettings } from '../Utils/ChristmasEmail.js';
import { postAdminChannel } from '../Utils/attendanceDiscord.js';

// The Christmas email section of the CRM's Anniversary tab. Admin only.
//   GET /api/crm/admin/christmas   settings, queue, what has gone out and what it produced
//   PUT /api/crm/admin/christmas   change any of enabled, dailyLimit, sendTime, startDay, endDay, segments, monthFrom,
//                                  monthTo, reminders
// Errors use the shared shape { success: false, error: { code, message } }.

const fail = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });
const WATCHED = ['enabled', 'dailyLimit', 'sendTime', 'startDay', 'endDay', 'segments', 'monthFrom', 'monthTo', 'reminders'];

export function registerChristmasRoutes(app, deps = {}) {
  app.get('/api/crm/admin/christmas', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      return res.status(200).json({ success: true, ...(await (deps.getStatus ?? getStatus)()) });
    } catch (err) {
      console.error('[christmasRoutes] status failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not load the Christmas email send');
    }
  });

  app.put('/api/crm/admin/christmas', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      const by = req.crmUser?.email || req.crmAdmin?.email || 'admin';
      const out = await saveSettings(req.body, by);
      if (!out.ok) return fail(res, out.status, out.code, out.message);
      const changed = Object.keys(req.body || {}).filter((k) => WATCHED.includes(k) && JSON.stringify(out.before[k]) !== JSON.stringify(out.settings[k]));
      if (changed.length) {
        const s = out.settings;
        const text = `⚙️ **Christmas email settings changed** by ${by}: ${s.enabled ? 'ON' : 'PAUSED'}, ${s.dailyLimit} a day at ${s.sendTime} IST from ${s.startDay}${s.endDay ? ` to ${s.endDay}` : ''}, sending to ${s.segments.join(', ')}${s.monthFrom || s.monthTo ? `, bookings ${s.monthFrom || '...'} to ${s.monthTo || '...'}` : ''}.`;
        postAdminChannel(text)?.catch?.((err) => console.warn('[christmasRoutes] notice failed:', err?.message));
      }
      return res.status(200).json({ success: true, ...(await (deps.getStatus ?? getStatus)()) });
    } catch (err) {
      console.error('[christmasRoutes] save failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not save the Christmas email settings');
    }
  });
}
