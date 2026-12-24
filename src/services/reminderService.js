/**
 * Reminders (Rules → Reminders and health alerts), each sent once:
 *  - the nurse, a set time before each visit
 *  - the patient and family, a set time before a visit (patients who allow messages)
 *  - the patient and family at medicine times, for medicines with times and "remind" ticked
 * Messages carry the time only, never a medicine name or anything clinical.
 */
import { Patient, ReminderLog, Visit } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { VISIT_STATUS } from '../utils/constants.js';
import { patientSideRecipients } from './automationService.js';
import { notify } from './notificationService.js';
import { IST_OFFSET_MS, istDay } from './workforceService.js';

const hhmm = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const istClock = (d) => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);
const minutesOf = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

export async function runReminders(now = new Date()) {
  const rules = await getRules('reminders');
  const out = { nurse: 0, family: 0, medicine: 0 };

  if (rules.nurseVisitMinutesBefore > 0) {
    const visits = await Visit.find({
      status: VISIT_STATUS.SCHEDULED, 'alerts.nurseReminderAt': null,
      scheduledStart: { $gt: now, $lte: new Date(now.getTime() + rules.nurseVisitMinutesBefore * 60_000) },
    }).select('nurseId patientId scheduledStart').populate('patientId', 'patientCode').limit(500).lean();
    for (const v of visits) {
      const claimed = await Visit.updateOne({ _id: v._id, 'alerts.nurseReminderAt': null }, { $set: { 'alerts.nurseReminderAt': now } });
      if (!claimed.modifiedCount) continue;
      notify(v.nurseId, { type: 'VISIT_REMINDER', title: 'Visit soon', body: `Visit at ${hhmm(v.scheduledStart)} (${v.patientId?.patientCode || 'patient'}). Open the app for directions.`, data: { visitId: String(v._id) } }).catch(() => {});
      out.nurse += 1;
    }
  }

  if (rules.familyVisitMinutesBefore > 0) {
    const visits = await Visit.find({
      status: VISIT_STATUS.SCHEDULED, 'alerts.familyReminderAt': null,
      scheduledStart: { $gt: now, $lte: new Date(now.getTime() + rules.familyVisitMinutesBefore * 60_000) },
    }).select('patientId scheduledStart').limit(500).lean();
    const allowed = new Set((await Patient.find({ _id: { $in: visits.map((v) => v.patientId) }, 'privacy.allowCommunications': { $ne: false } }).select('_id').lean()).map((p) => String(p._id)));
    for (const v of visits) {
      const claimed = await Visit.updateOne({ _id: v._id, 'alerts.familyReminderAt': null }, { $set: { 'alerts.familyReminderAt': now } });
      if (!claimed.modifiedCount || !allowed.has(String(v.patientId))) continue;
      const ids = await patientSideRecipients(v.patientId);
      const when = istDay(v.scheduledStart) === istDay(now) ? `today at ${hhmm(v.scheduledStart)}` : `on ${istDay(v.scheduledStart)} at ${hhmm(v.scheduledStart)}`;
      for (const id of ids) notify(id, { type: 'VISIT_REMINDER', title: 'Nurse visit reminder', body: `Your nurse visit is ${when}.`, data: { visitId: String(v._id), patientId: String(v.patientId?._id || v.patientId) } }).catch(() => {});
      out.family += ids.length ? 1 : 0;
    }
  }

  if (rules.medicineReminders) {
    // Times within the last 10 minutes (the job runs every 5), each sent once per day.
    const nowMin = minutesOf(istClock(now));
    const today = istDay(now);
    const patients = await Patient.find({ status: 'ACTIVE', 'privacy.allowCommunications': { $ne: false }, currentMedications: { $elemMatch: { remind: true, 'times.0': { $exists: true } } } })
      .select('currentMedications').lean();
    for (const p of patients) {
      const due = new Set();
      for (const m of p.currentMedications || []) {
        if (!m.remind) continue;
        for (const t of m.times || []) {
          const d = nowMin - minutesOf(t);
          if (d >= 0 && d < 10) due.add(t);
        }
      }
      for (const t of due) {
        const key = `${p._id}:${today}:${t}`;
        try {
          await ReminderLog.create({ key, kind: 'MEDICINE', patientId: p._id });
        } catch (err) {
          if (err?.code === 11000) continue;
          throw err;
        }
        const ids = await patientSideRecipients(p._id);
        const label = new Date(`2000-01-01T${t}:00+05:30`).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
        for (const id of ids) notify(id, { type: 'MEDICINE_REMINDER', title: 'Medicine time', body: `It is ${label}. Open the app to see the medicines for this time.`, data: { patientId: String(p._id), time: t } }).catch(() => {});
        await ReminderLog.updateOne({ key }, { $set: { sentTo: ids.length } });
        out.medicine += 1;
      }
    }
  }
  return out;
}
