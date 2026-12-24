/**
 * Privacy (DPDP Act) tools: request references and due dates, a patient's data export for an
 * access request, records due for review, removing identity once the record-keeping period is
 * over, and removing contact details from old closed website enquiries.
 *
 * Nothing clinical is deleted automatically. Removing a patient's identity is a Super Admin step,
 * allowed only after the period set in Rules → Privacy, and typed confirmation is needed.
 */
import {
  Assignment, AuditLog, CaregiverLink, CarePlan, Consultation, DataRequest, DoctorAdvice, FileObject, HealthAlert, Invoice,
  Patient, SecurityIncident, User, Visit, WebsiteRequest, nextSequence,
} from '../models/index.js';
import { OPEN_REQUEST } from '../models/privacy.js';
import { getRules } from '../rules/service.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

const DAY = 86400_000;
const YEAR = 365.25 * DAY;
const year = () => new Date(Date.now() + 330 * 60_000).getUTCFullYear();

export const newRequestRef = async () => nextSequence(`data-request-${year()}`, `DR-${year()}-`, 4);
export const newIncidentRef = async () => nextSequence(`incident-${year()}`, `IN-${year()}-`, 4);

export async function requestDueAt(receivedAt = new Date()) {
  const { requestDueDays } = await getRules('privacy');
  return new Date(new Date(receivedAt).getTime() + requestDueDays * DAY);
}

/** Everything held about one patient, for an access request (JSON). Internal notes stay out. */
export async function patientExport(patientId) {
  const patient = await Patient.findById(patientId).lean();
  if (!patient) throw notFound('Patient not found');
  const [visits, plans, advice, consultations, invoices, files, caregivers, alerts] = await Promise.all([
    Visit.find({ patientId }).select('scheduledStart scheduledEnd status serviceId assessment summary feedback checkIn.at checkOut.at').populate('serviceId', 'name').sort({ scheduledStart: 1 }).lean(),
    CarePlan.find({ patientId }).select('-__v').lean(),
    DoctorAdvice.find({ patientId, status: { $ne: 'DRAFT' } }).select('-__v').lean(),
    Consultation.find({ patientId }).select('status reason scheduledAt startedAt endedAt outcome').lean(),
    Invoice.find({ patientId }).select('invoiceNo status items subtotal tax discount total payments.amount payments.paidAt issuedAt').lean(),
    FileObject.find({ patientId, deletedAt: null }).select('category title mimeType sizeBytes createdAt').lean(),
    CaregiverLink.find({ patientId, revokedAt: null }).populate('caregiverUserId', 'name phone email').select('relation caregiverUserId permissions grantedAt').lean(),
    HealthAlert.find({ patientId }).select('createdAt readings status').lean(),
  ]);
  const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (['__v', 'createdBy', 'geoSetBy', 'setBy', 'acknowledgedBy'].includes(k) ? undefined : v)));
  return strip({
    madeAt: new Date().toISOString(),
    note: 'Personal data held about this patient by the home-care service. Files (photos, documents) are listed; copies can be given on request.',
    patient, carePlans: plans, visits, doctorAdvice: advice, consultations, invoices, files, caregivers, healthAlerts: alerts,
  });
}

/** Patients and former staff whose record-keeping period is over (nothing is removed here). */
export async function retentionDue(now = new Date()) {
  const r = await getRules('privacy');
  const out = { patientRecordYears: r.patientRecordYears, staffRecordYears: r.staffRecordYears, patients: [], staff: [] };
  if (r.patientRecordYears) {
    const before = new Date(now.getTime() - r.patientRecordYears * YEAR);
    out.patients = await Patient.find({ status: { $in: ['DISCHARGED', 'DECEASED'] }, anonymisedAt: null, $or: [{ dischargedAt: { $lte: before } }, { dischargedAt: null, updatedAt: { $lte: before } }] })
      .select('patientCode status dischargedAt updatedAt').sort({ dischargedAt: 1 }).limit(500).lean();
  }
  if (r.staffRecordYears) {
    const before = new Date(now.getTime() - r.staffRecordYears * YEAR);
    out.staff = await User.find({ role: { $in: ['NURSE', 'DOCTOR'] }, status: { $in: ['DEACTIVATED'] }, updatedAt: { $lte: before } })
      .select('name employeeId role status updatedAt').limit(500).lean();
  }
  return out;
}

/**
 * Removes a patient's identity (name, contact, address, map pin, emergency contacts, login and
 * family links). Clinical history stays under the patient code. Only after the period is over.
 */
export async function anonymisePatient(patientId, { confirmCode, now = new Date() }) {
  const p = await Patient.findById(patientId);
  if (!p) throw notFound('Patient not found');
  if (p.anonymisedAt) throw conflict('This patient’s identity was already removed');
  if (confirmCode !== p.patientCode) throw badRequest('Type the patient code to confirm');
  if (!['DISCHARGED', 'DECEASED'].includes(p.status)) throw badRequest('Only discharged patients can have their identity removed');
  const { patientRecordYears } = await getRules('privacy');
  if (!patientRecordYears) throw badRequest('Set how long patient records are kept (Rules → Privacy) first');
  const since = p.dischargedAt || p.updatedAt;
  const dueAt = new Date(since.getTime() + patientRecordYears * YEAR);
  if (dueAt > now) throw badRequest(`Records must be kept until ${dueAt.toISOString().slice(0, 10)}`);

  p.name = { first: 'Former patient', last: p.patientCode };
  for (const k of ['phone', 'email', 'dateOfBirth', 'userId']) p.set(k, undefined);
  p.address = { city: p.address?.city, state: p.address?.state };
  p.emergencyContacts = [];
  p.anonymisedAt = now;
  await p.save();
  const [links, visits] = await Promise.all([
    CaregiverLink.deleteMany({ patientId }),
    Visit.updateMany({ patientId }, { $unset: { 'checkIn.geo': 1, 'checkOut.geo': 1 } }),
    Assignment.updateMany({ patientId, active: true }, { $set: { active: false } }),
  ]);
  const files = await FileObject.countDocuments({ patientId, deletedAt: null });
  return { patientCode: p.patientCode, familyLinksRemoved: links.deletedCount, visitsCleaned: visits.modifiedCount, filesToReview: files };
}

const CLOSED_ENQUIRY = ['CLOSED', 'CANCELLED', 'REJECTED', 'COMPLETED'];

/** Removes contact details from one website enquiry (kept for counts, without the person). */
export async function anonymiseEnquiry(id) {
  const r = await WebsiteRequest.findById(id);
  if (!r) throw notFound('Enquiry not found');
  if (!CLOSED_ENQUIRY.includes(r.status)) throw badRequest('Close or cancel the enquiry first');
  if (r.patientId) throw badRequest('This enquiry became a patient: use the patient’s record instead');
  await WebsiteRequest.updateOne({ _id: id }, {
    $set: { 'contact.name': 'Removed', 'contact.phone': '0000000000', anonymisedAt: new Date() },
    $unset: { 'contact.alternatePhone': 1, 'contact.email': 1, 'patient.name': 1, 'patient.doctorInstructions': 1, 'patient.condition': 1, 'location.address': 1, 'location.landmark': 1, 'preferences.notes': 1, notes: 1 },
  });
  return { reference: r.reference };
}

/** Daily job: closed website enquiries older than the rule lose their contact details. */
export async function runRetention(now = new Date()) {
  const { websiteEnquiryMonths } = await getRules('privacy');
  if (!websiteEnquiryMonths) return { enquiries: 0 };
  const before = new Date(now.getTime() - websiteEnquiryMonths * 30.44 * DAY);
  const old = await WebsiteRequest.find({ status: { $in: CLOSED_ENQUIRY }, patientId: null, updatedAt: { $lte: before }, 'contact.name': { $ne: 'Removed' } }).select('_id').limit(500).lean();
  for (const r of old) await anonymiseEnquiry(r._id);
  return { enquiries: old.length };
}

export async function privacyOverview(now = new Date()) {
  const [open, overdue, incidents, due, lastAudit] = await Promise.all([
    DataRequest.countDocuments({ status: { $in: OPEN_REQUEST } }),
    DataRequest.countDocuments({ status: { $in: OPEN_REQUEST }, dueAt: { $lt: now } }),
    SecurityIncident.countDocuments({ status: { $ne: 'CLOSED' } }),
    retentionDue(now),
    AuditLog.findOne().sort({ at: -1 }).select('at').lean(),
  ]);
  return { openRequests: open, overdueRequests: overdue, openIncidents: incidents, patientsDue: due.patients.length, staffDue: due.staff.length, lastAuditAt: lastAudit?.at };
}

/** Tells admins who handle privacy that a request came in (reference only, no details). */
export async function notifyPrivacyTeam(r) {
  const { hasAction } = await import('../middleware/actionPolicy.js');
  const { notify } = await import('./notificationService.js');
  const admins = await User.find({ role: 'ADMIN', status: 'ACTIVE' }).select('role adminRole status').lean();
  for (const a of admins) {
    if (await hasAction(a, 'privacy.manage')) notify(a._id, { type: 'PRIVACY_REQUEST', title: 'New privacy request', body: `Request ${r.reference} came in. Open Privacy & backups to answer it.`, data: { requestId: String(r._id) } }).catch(() => {});
  }
}

/** A request made by the patient or a family member in the app, or by a website visitor. */
export async function createRequest({ type, subject, patientId, websiteRequestId, requester, channel, details, createdBy }) {
  const receivedAt = new Date();
  const r = await DataRequest.create({
    type, subject, patientId, websiteRequestId, requester, channel, details, createdBy, receivedAt,
    reference: await newRequestRef(), dueAt: await requestDueAt(receivedAt),
    notes: [{ by: createdBy, text: `Request made ${channel === 'APP' ? 'in the app' : 'on the website'}`, status: 'RECEIVED' }],
  });
  await notifyPrivacyTeam(r);
  return r;
}
