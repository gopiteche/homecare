/**
 * Phase 6: privacy requests, incident log and backup log; discharged patients get a discharge
 * date (from their last update) so the record-keeping period can be worked out.
 */
import { BackupLog, DataRequest, Patient, SecurityIncident } from '../models/index.js';

export default {
  id: '010-privacy',
  description: 'Privacy requests, incidents, backups; discharge dates',
  async up() {
    for (const model of [DataRequest, SecurityIncident, BackupLog]) await model.createIndexes();
    const old = await Patient.find({ status: { $in: ['DISCHARGED', 'DECEASED'] }, dischargedAt: null }).select('updatedAt').lean();
    for (const p of old) await Patient.updateOne({ _id: p._id }, { $set: { dischargedAt: p.updatedAt } }, { timestamps: false });
    return { collections: ['datarequests', 'securityincidents', 'backuplogs'], dischargeDatesSet: old.length };
  },
};
