import { requireAdminLive, requireCrmUserOrAdmin } from './deductionRoutes.js';
import { getStatus, saveSettings, expiryText } from '../Utils/AnniversaryBlast.js';
import { postAdminChannel } from '../Utils/attendanceDiscord.js';

// The CRM's Anniversary tab. Admin only.
//   GET /api/crm/admin/anniversary   settings (on/off, daily limit, send time, end date) and the numbers behind them
//   PUT /api/crm/admin/anniversary   change any of enabled, dailyLimit, sendTime, endDate
// Errors use the shared shape { success: false, error: { code, message } }.

const fail = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });

export function registerAnniversaryRoutes(app, deps = {}) {
  app.get('/api/crm/admin/anniversary', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      return res.status(200).json({ success: true, ...(await (deps.getStatus ?? getStatus)()) });
    } catch (err) {
      console.error('[anniversaryRoutes] status failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not load the anniversary send');
    }
  });

  app.put('/api/crm/admin/anniversary', requireCrmUserOrAdmin, requireAdminLive, async (req, res) => {
    try {
      const by = req.crmUser?.email || req.crmAdmin?.email || 'admin';
      const out = await saveSettings(req.body, by);
      if (!out.ok) return fail(res, out.status, out.code, out.message);
      const changes = Object.keys(req.body || {}).filter((k) => ['enabled', 'dailyLimit', 'sendTime', 'endDate'].includes(k) && out.before[k] !== out.settings[k]);
      if (changes.length) {
        const text = `⚙️ **Anniversary WhatsApp settings changed** by ${by}: ${out.settings.enabled ? 'ON' : 'PAUSED'}, ${out.settings.dailyLimit} a day at ${out.settings.sendTime} IST, last day ${expiryText(out.settings.endDate)}.`;
        postAdminChannel(text)?.catch?.((err) => console.warn('[anniversaryRoutes] notice failed:', err?.message));
      }
      return res.status(200).json({ success: true, ...(await (deps.getStatus ?? getStatus)()) });
    } catch (err) {
      console.error('[anniversaryRoutes] save failed:', err?.message);
      return fail(res, 500, 'internal_error', 'Could not save the anniversary settings');
    }
  });
}
