/**
 * Vitals outside the patient's limits → a health alert for admins and (by rule) the patient's
 * doctor. Raised when the nurse saves the case sheet, live or from the offline queue. The
 * message says only that a reading needs attention; the readings are shown inside the app to
 * staff who may see the patient. This never diagnoses and never suggests treatment.
 */
import { HealthAlert, Patient, User } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { notify } from './notificationService.js';
import { effectiveVitalLimits, outsideLimits } from './vitalLimits.js';

/** Check the visit's readings (first reading and long-shift rounds). Returns the alert or null. */
export async function checkVisitVitals(visit) {
  const a = visit.assessment || {};
  const sets = [a.vitals, ...(a.vitalsLog || [])].filter(Boolean);
  if (!sets.length) return null;
  const patient = await Patient.findById(visit.patientId).select('vitalLimits assignedDoctorId').lean();
  if (!patient) return null;
  const { limits } = await effectiveVitalLimits(patient);
  const readings = [];
  for (const v of sets) {
    const plain = v.toObject ? v.toObject() : v;
    for (const r of outsideLimits(plain, limits)) readings.push({ ...r, at: plain.recordedAt || new Date() });
  }
  if (!readings.length) return null;

  const existing = await HealthAlert.findOne({ visitId: visit._id }).lean();
  // The same value saved again (draft, then final) is not new; a different value is.
  const seen = new Set((existing?.readings || []).map((r) => `${r.key}:${r.value}`));
  const fresh = [];
  for (const r of readings) {
    const k = `${r.key}:${r.value}`;
    if (!seen.has(k)) { seen.add(k); fresh.push(r); }
  }
  if (existing && !fresh.length) return existing;

  const alert = await HealthAlert.findOneAndUpdate(
    { visitId: visit._id },
    {
      $setOnInsert: { patientId: visit.patientId, nurseId: visit.nurseId },
      $push: { readings: { $each: fresh } },
      // A new reading out of range reopens an alert the office had already seen.
      $set: { status: 'OPEN', notifiedAt: new Date() },
    },
    { upsert: true, returnDocument: 'after' },
  );

  const rules = await getRules('reminders');
  const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
  const to = new Set(admins.map((u) => String(u._id)));
  if (rules.healthAlertToDoctor && patient.assignedDoctorId) to.add(String(patient.assignedDoctorId));
  for (const id of to) {
    notify(id, { type: 'HEALTH_ALERT', title: 'Health alert', body: 'A reading is outside the patient’s limits. Open the app to see it.', data: { alertId: String(alert._id), visitId: String(visit._id), patientId: String(visit.patientId?._id || visit.patientId) }, highPriority: true }).catch(() => {});
  }
  return alert;
}
