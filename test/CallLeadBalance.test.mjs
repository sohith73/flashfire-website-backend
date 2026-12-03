import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { CampaignBookingModel } from '../Schema_Models/CampaignBooking.js';
import { CrmUserModel } from '../Schema_Models/CrmUser.js';
import { assignUnassignedCallLeads, pickLeastLoaded } from '../Controllers/CallLeadsController.js';

const K = { email: 'kalpataru@flashfirehq.com', name: 'Kalpataru' };
const S = { email: 'siddhartha@flashfirehq.com', name: 'Siddhartha' };
const chain = (rows) => ({ select: () => chain(rows), sort: () => chain(rows), limit: () => chain(rows), lean: async () => rows });

describe('pickLeastLoaded', () => {
  test('picks the BDA holding fewer leads, and the first one on a tie', () => {
    assert.equal(pickLeastLoaded([K, S], new Map([[K.email, 5], [S.email, 2]])).email, S.email);
    assert.equal(pickLeastLoaded([K, S], new Map([[K.email, 2], [S.email, 5]])).email, K.email);
    assert.equal(pickLeastLoaded([K, S], new Map()).email, K.email);
  });
});

describe('assignUnassignedCallLeads', () => {
  const orig = {};
  let written;
  beforeEach(() => {
    orig.find = CampaignBookingModel.find; orig.agg = CampaignBookingModel.aggregate; orig.bw = CampaignBookingModel.bulkWrite; orig.u = CrmUserModel.find;
    written = [];
    CrmUserModel.find = () => chain([K, S]);
    CampaignBookingModel.bulkWrite = async (ops) => { written = ops; return { modifiedCount: ops.length }; };
  });
  afterEach(() => { CampaignBookingModel.find = orig.find; CampaignBookingModel.aggregate = orig.agg; CampaignBookingModel.bulkWrite = orig.bw; CrmUserModel.find = orig.u; });

  test('a single new lead goes to the BDA with the lighter workload, not always to the first', async () => {
    CampaignBookingModel.aggregate = async () => [{ _id: K.email, n: 40 }, { _id: S.email, n: 10 }];
    CampaignBookingModel.find = () => chain([{ bookingId: 'x1' }]);
    await assignUnassignedCallLeads({});
    assert.equal(written[0].updateOne.update.$set['callLeadAssignee.email'], S.email);
  });

  test('a batch fills the lighter BDA first and then alternates', async () => {
    CampaignBookingModel.aggregate = async () => [{ _id: K.email, n: 5 }, { _id: S.email, n: 3 }];
    CampaignBookingModel.find = () => chain(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ bookingId: id })));
    await assignUnassignedCallLeads({});
    const picks = written.map((o) => o.updateOne.update.$set['callLeadAssignee.email']);
    assert.equal(picks.filter((e) => e === K.email).length, 2);
    assert.equal(picks.filter((e) => e === S.email).length, 4);
  });
});
