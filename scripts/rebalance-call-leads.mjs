// One-off: even out the call leads still waiting to be called between the two call BDAs.
// Only leads nobody has called yet are moved, only inside the last --days (default 14), and each move is saved to an
// undo file. Dry run unless --apply is passed.
//   node scripts/rebalance-call-leads.mjs --days 14 --undo /tmp/undo.json          (preview)
//   node scripts/rebalance-call-leads.mjs --days 14 --undo /tmp/undo.json --apply  (write)
//   node scripts/rebalance-call-leads.mjs --restore /tmp/undo.json --apply          (put every moved lead back)
import 'dotenv/config';
import fs from 'node:fs';
import mongoose from 'mongoose';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { CrmUserModel } from '../Schema_Models/CrmUser.js';
import { buildPendingCallLeads } from '../Controllers/CallLeadsController.js';

const arg = (name, fallback = null) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : (process.argv[i + 1] ?? true); };
const apply = process.argv.includes('--apply');
const days = Math.min(Math.max(parseInt(arg('days', '14'), 10) || 14, 1), 60);

await mongoose.connect(process.env.MONGODB_URI);
try {
  const users = await CrmUserModel.find({ email: { $in: ['kalpataru@flashfirehq.com', 'siddhartha@flashfirehq.com'] } }).select('email name').lean();
  const nameOf = Object.fromEntries(users.map((u) => [String(u.email).toLowerCase(), u.name || u.email]));

  const restore = arg('restore');
  if (restore) {
    const moves = JSON.parse(fs.readFileSync(restore, 'utf8'));
    console.log(`restore: ${moves.length} lead(s)`);
    if (apply) {
      const ops = moves.map((m) => ({ updateOne: { filter: { bookingId: m.bookingId, 'callLeadAssignee.email': m.to }, update: { $set: { 'callLeadAssignee.email': m.from, 'callLeadAssignee.name': nameOf[m.from] || m.from, 'callLeadAssignee.assignedAt': new Date() } } } }));
      const r = await CampaignBookingModel.bulkWrite(ops, { ordered: false });
      console.log('restored', r.modifiedCount);
    }
  } else {
    const data = await buildPendingCallLeads({ days });
    const open = data.leads.filter((l) => !l.called && l.bdaEmail);
    const by = {};
    open.forEach((l) => { (by[l.bdaEmail] ||= []).push(l); });
    const [a, b] = ['kalpataru@flashfirehq.com', 'siddhartha@flashfirehq.com'];
    by[a] ||= []; by[b] ||= [];
    console.log(`last ${days} days, still to call: ${a} ${by[a].length}, ${b} ${by[b].length}`);
    const heavy = by[a].length >= by[b].length ? a : b;
    const light = heavy === a ? b : a;
    const move = Math.floor((by[heavy].length - by[light].length) / 2);
    const pool = by[heavy];
    const picked = [];
    for (let i = 0; i < move; i++) picked.push(pool[Math.floor((i * pool.length) / move)]);
    console.log(`moving ${picked.length} lead(s) from ${heavy} to ${light}; after: ${heavy} ${pool.length - picked.length}, ${light} ${by[light].length + picked.length}`);
    const moves = picked.map((l) => ({ bookingId: l.bookingId, from: heavy, to: light }));
    if (apply && moves.length) {
      const undo = arg('undo');
      if (!undo || undo === true) throw new Error('--undo <file> is required with --apply');
      fs.writeFileSync(undo, JSON.stringify(moves, null, 2));
      const ops = moves.map((m) => ({ updateOne: { filter: { bookingId: m.bookingId, 'callLeadAssignee.email': m.from }, update: { $set: { 'callLeadAssignee.email': m.to, 'callLeadAssignee.name': nameOf[m.to] || m.to, 'callLeadAssignee.assignedAt': new Date() } } } }));
      const r = await CampaignBookingModel.bulkWrite(ops, { ordered: false });
      console.log(`applied: ${r.modifiedCount} moved. Undo file: ${undo}`);
    } else if (!apply) console.log('dry run, nothing written. Add --apply to write.');
  }
} finally {
  await mongoose.disconnect();
}
