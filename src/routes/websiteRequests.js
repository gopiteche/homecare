/**
 * Admin: website bookings and enquiries (callbacks, contact messages).
 * Mounted at /api/v1/admin/website-requests. Permissions: bookings.view to read,
 * bookings to change status / schedule / notes, bookings.assign to assign a nurse.
 *
 * Bookings follow the 10-status workflow in services/bookingStatus.js. Assigning a nurse creates
 * (or links) the Patient record and an Assignment, so the nurse sees the patient in the mobile app.
 */
import { Router } from 'express';
import { z } from 'zod';
import { Assignment, MessageLog, Patient, User, WebsitePayment, WebsiteRequest, nextSequence } from '../models/index.js';
import { WEBSITE_REQUEST_CHANNELS, WEBSITE_REQUEST_TYPES } from '../models/WebsiteRequest.js';
import { requirePermission } from '../middleware/adminAccess.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { audit } from '../services/auditService.js';
import { notify } from '../services/notificationService.js';
import { emitToRole } from '../services/realtime.js';
import { ALL_REQUEST_STATUS, BOOKING_OPEN, REASON_REQUIRED, STATUS_LABELS, allowedNext, label, transitionError } from '../services/bookingStatus.js';
import { notifyCustomer } from '../services/websiteNotifications.js';
import { suggestNurses } from '../services/websiteCatalog.js';
import { outstanding, paymentsEnabled } from '../services/paymentService.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

const router = Router();

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const note = z.string().trim().min(1).max(2000);
/** Statuses where the customer is told about the change. */
const CUSTOMER_NOTIFY = ['CONFIRMED', 'AWAITING_CONFIRMATION', 'SERVICE_STARTED', 'COMPLETED', 'CANCELLED', 'REJECTED'];

const LIST_FIELDS =
  'reference type status contact.name contact.phone serviceName packageName units durationType location.city location.area schedule.startDate schedule.preferredTime pricing.total pricing.isCustomQuote assignedTo nurseId patientId cityId createdAt updatedAt';

router.get(
  '/',
  requirePermission('bookings.view'),
  validate({
    query: z.object({
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      status: z.enum([...ALL_REQUEST_STATUS, 'OPEN', 'ENQUIRY_OPEN']).optional(),
      type: z.enum([...WEBSITE_REQUEST_TYPES, 'ENQUIRY']).optional(),
      channel: z.enum(WEBSITE_REQUEST_CHANNELS).optional(),
      q: z.string().trim().max(100).optional(),
      cityId: objectId.optional(),
      serviceId: objectId.optional(),
      nurseId: objectId.optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
      dateField: z.enum(['created', 'start']).default('created'),
      sort: z.enum(['newest', 'oldest', 'start']).default('newest'),
    }),
  }),
  async (req, res) => {
    const { page, limit, status, type, channel, q, cityId, serviceId, nurseId, from, to, dateField, sort } = req.query;
    const f = {};
    if (type === 'ENQUIRY') f.type = { $in: ['CALLBACK', 'CONTACT'] };
    else if (type) f.type = type;
    if (channel) f.channel = channel === 'WEB_FORM' ? { $in: ['WEB_FORM', null] } : channel;
    if (status === 'OPEN') f.status = { $in: BOOKING_OPEN };
    else if (status === 'ENQUIRY_OPEN') f.status = { $in: ['NEW', 'CONTACTED'] };
    else if (status) f.status = status;
    if (cityId) f.cityId = cityId;
    if (serviceId) f.serviceId = serviceId;
    if (nurseId) f.nurseId = nurseId;
    if (from || to) {
      if (dateField === 'start') {
        f['schedule.startDate'] = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
      } else {
        // Dates are India time; convert to UTC instants
        const start = from ? new Date(`${from}T00:00:00+05:30`) : null;
        const end = to ? new Date(`${to}T23:59:59.999+05:30`) : null;
        f.createdAt = { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) };
      }
    }
    if (q) {
      const rx = new RegExp(escapeRx(q), 'i');
      f.$or = [{ reference: rx }, { 'contact.name': rx }, { 'contact.phone': rx }, { 'contact.email': rx }, { serviceName: rx }, { 'location.city': rx }, { 'location.area': rx }, { 'location.pincode': rx }];
    }
    const countMatch = { ...f };
    delete countMatch.status;
    const order = sort === 'oldest' ? { createdAt: 1 } : sort === 'start' ? { 'schedule.startDate': 1, createdAt: 1 } : { createdAt: -1 };
    const [data, total, counts] = await Promise.all([
      WebsiteRequest.find(f)
        .select(LIST_FIELDS)
        .populate('assignedTo', 'name')
        .populate('nurseId', 'name')
        .sort(order)
        .skip((page - 1) * limit)
        .limit(limit),
      WebsiteRequest.countDocuments(f),
      WebsiteRequest.aggregate([{ $match: countMatch }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    res.json({ data, page, limit, total, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])), labels: STATUS_LABELS });
  },
);

router.get('/:id', requirePermission('bookings.view'), validate({ params: idParam }), async (req, res) => {
  const r = await WebsiteRequest.findById(req.params.id)
    .populate('assignedTo', 'name')
    .populate('nurseId', 'name mobile gender publicProfile.displayName')
    .populate('notes.by history.by', 'name')
    .populate('patientId', 'patientCode name');
  if (!r) throw notFound();
  const [messages, payments] = await Promise.all([
    MessageLog.find({ websiteRequestId: r._id }).sort({ createdAt: -1 }).limit(50),
    WebsitePayment.find({ websiteRequestId: r._id }).sort({ createdAt: -1 }).limit(50).select('amount provider orderId paymentId method status receiptNo paidAt failureReason createdAt'),
  ]);
  await audit(req, 'WEBSITE_REQUEST_VIEW', 'WebsiteRequest', r._id);
  res.json({ request: r, allowedNext: allowedNext(r.type, r.status), labels: STATUS_LABELS, messages, payments, paymentsEnabled: paymentsEnabled(), outstanding: outstanding(r) });
});

/** Status change, internal note, coordinator, schedule edits. */
router.patch(
  '/:id',
  requirePermission('bookings'),
  validate({
    params: idParam,
    body: z
      .object({
        status: z.enum(ALL_REQUEST_STATUS).optional(),
        reason: z.string().trim().max(500).optional(),
        note: note.optional(),
        assignedTo: objectId.nullable().optional(),
        schedule: z
          .object({
            startDate: isoDate,
            endDate: isoDate.nullable(),
            preferredTime: z.string().trim().min(1).max(40),
            shiftType: z.enum(['DAY', 'NIGHT', 'FULL_DAY']).nullable(),
          })
          .partial()
          .optional(),
        notifyCustomer: z.boolean().default(true),
      })
      .refine((b) => b.status || b.note || b.assignedTo !== undefined || b.schedule, 'Nothing to update'),
  }),
  async (req, res) => {
    const r = await WebsiteRequest.findById(req.params.id);
    if (!r) throw notFound();
    const { status, reason, note: text, assignedTo, schedule } = req.body;
    const changes = {};
    let statusChanged = false;
    if (status && status !== r.status) {
      const err = transitionError(r.type, r.status, status, { reason });
      if (err) throw conflict(err, 'INVALID_TRANSITION');
      changes.status = { from: r.status, to: status };
      r.history.push({ status, from: r.status, note: text, reason, by: req.user._id });
      r.status = status;
      if (REASON_REQUIRED.includes(status)) r.cancelReason = reason;
      // Care ended: close the nurse's assignment so the patient leaves their list
      if (['COMPLETED', 'CANCELLED'].includes(status) && r.assignmentId) {
        await Assignment.updateOne({ _id: r.assignmentId, active: true }, { active: false, endDate: new Date(), endedBy: req.user._id, reason: `Website booking ${r.reference} ${status.toLowerCase()}` });
      }
      statusChanged = true;
    } else if (text) {
      r.notes.push({ text, by: req.user._id });
    }
    if (assignedTo !== undefined) {
      if (assignedTo && !(await User.exists({ _id: assignedTo, role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }))) throw badRequest('Assign the request to an active administrator');
      changes.assignedTo = { from: r.assignedTo ? String(r.assignedTo) : null, to: assignedTo };
      r.assignedTo = assignedTo || undefined;
    }
    if (schedule) {
      if (r.type !== 'BOOKING') throw badRequest('Only bookings have a schedule');
      if (['COMPLETED', 'CANCELLED', 'REJECTED'].includes(r.status)) throw conflict('This booking is closed');
      const before = { ...(r.schedule?.toObject?.() || r.schedule || {}) };
      const next = { ...before, ...schedule };
      if (next.endDate && next.startDate && next.endDate < next.startDate) throw badRequest('Validation failed', [{ path: 'schedule.endDate', message: 'End date must be on or after the start date' }]);
      r.schedule = next;
      changes.schedule = { from: before, to: next };
      r.history.push({ status: r.status, from: r.status, note: `Schedule updated: start ${next.startDate || '—'}${next.endDate ? ` to ${next.endDate}` : ''}, ${next.preferredTime || ''}`, by: req.user._id });
    }
    await r.save();
    await audit(req, 'WEBSITE_REQUEST_UPDATE', 'WebsiteRequest', r._id, { ...changes, ...(text ? { note: { to: '[added]' } } : {}) }, reason ? { reason } : undefined);
    emitToRole(ROLES.ADMIN, 'admin:website-request', { _id: r._id, reference: r.reference, type: r.type, status: r.status });
    if (statusChanged && r.type === 'BOOKING' && req.body.notifyCustomer && CUSTOMER_NOTIFY.includes(r.status)) notifyCustomer(r, 'booking_status');
    res.json({ request: r, allowedNext: allowedNext(r.type, r.status) });
  },
);

/** Ranked nurse suggestions for a booking. */
router.get('/:id/nurse-suggestions', requirePermission('bookings.assign'), validate({ params: idParam }), async (req, res) => {
  const r = await WebsiteRequest.findById(req.params.id);
  if (!r) throw notFound();
  res.json({ data: (await suggestNurses(r, { Assignment })).slice(0, 25) });
});

/** Create the patient record from a booking (name split, address, contact as emergency contact). */
async function createPatientFrom(r, req) {
  const [first, ...rest] = (r.patient?.name || r.contact.name).trim().split(/\s+/);
  const isSelf = (r.contact.relationship || '').toLowerCase() === 'self';
  const patient = await Patient.create({
    patientCode: await nextSequence('patient', 'HC-'),
    name: { first, last: rest.join(' ') || undefined },
    gender: r.patient?.gender,
    phone: isSelf ? r.contact.phone : undefined,
    email: isSelf ? r.contact.email : undefined,
    address: { line1: r.location?.address, city: r.location?.city, state: 'Tamil Nadu', postalCode: r.location?.pincode, landmark: r.location?.landmark },
    primaryDiagnosis: r.patient?.condition,
    mobilityStatus: r.patient?.mobility,
    emergencyContacts: isSelf ? [] : [{ name: r.contact.name, relation: r.contact.relationship, phone: r.contact.phone, isPrimary: true }],
    consents: [{ type: 'COMMUNICATIONS', granted: true, method: 'IN_APP', recordedBy: req.user._id, note: `Website request ${r.reference}` }],
    createdBy: req.user._id,
  });
  await audit(req, 'PATIENT_CREATE', 'Patient', patient._id, { patientCode: { to: patient.patientCode } }, { fromWebsiteRequest: r.reference });
  return patient;
}

/** Create a Patient record from a booking (or link an existing one) without changing its status. */
router.post(
  '/:id/convert',
  requirePermission('bookings', 'bookings.assign'),
  validate({ params: idParam, body: z.object({ existingPatientId: objectId.optional() }).default({}) }),
  async (req, res) => {
    const r = await WebsiteRequest.findById(req.params.id);
    if (!r) throw notFound();
    if (r.type !== 'BOOKING') throw badRequest('Only booking requests can be linked to a patient');
    if (r.patientId) throw conflict('This request is already linked to a patient record.');
    let patient;
    if (req.body.existingPatientId) {
      patient = await Patient.findById(req.body.existingPatientId);
      if (!patient) throw notFound('Patient not found');
    } else {
      patient = await createPatientFrom(r, req);
    }
    r.patientId = patient._id;
    r.notes.push({ text: `Linked to patient ${patient.patientCode}`, by: req.user._id });
    await r.save();
    await audit(req, 'WEBSITE_REQUEST_CONVERT', 'WebsiteRequest', r._id, { patientId: { to: String(patient._id) } });
    res.status(201).json({ request: r, patient: { _id: patient._id, patientCode: patient.patientCode } });
  },
);

/**
 * Assign (or replace) the nurse for a confirmed booking. Links/creates the patient, creates the
 * Assignment, moves the booking to NURSE_ASSIGNED and tells the nurse and the customer.
 */
router.post(
  '/:id/assign-nurse',
  requirePermission('bookings.assign'),
  validate({ params: idParam, body: z.object({ nurseId: objectId, existingPatientId: objectId.optional(), note: z.string().trim().max(500).optional(), notifyCustomer: z.boolean().default(true) }) }),
  async (req, res) => {
    const r = await WebsiteRequest.findById(req.params.id);
    if (!r) throw notFound();
    if (r.type !== 'BOOKING') throw badRequest('Nurses are assigned to bookings only');
    if (!['CONFIRMED', 'NURSE_ASSIGNED', 'SERVICE_STARTED'].includes(r.status))
      throw conflict(`Confirm the booking before assigning a nurse (it is ${label(r.status).toLowerCase()}).`, 'INVALID_TRANSITION');
    const nurse = await User.findById(req.body.nurseId);
    if (!nurse || nurse.role !== ROLES.NURSE || nurse.status !== ACCOUNT_STATUS.ACTIVE) throw badRequest('Choose an active nurse account');
    if (r.nurseId && String(r.nurseId) === String(nurse._id)) throw conflict('This nurse is already assigned to the booking.');

    let patientId = r.patientId;
    if (!patientId) {
      if (req.body.existingPatientId) {
        const p = await Patient.findById(req.body.existingPatientId);
        if (!p) throw notFound('Patient not found');
        patientId = p._id;
      } else {
        patientId = (await createPatientFrom(r, req))._id;
      }
    }
    // Replace the previous nurse on this booking
    const previous = r.nurseId ? String(r.nurseId) : null;
    if (r.assignmentId) await Assignment.updateOne({ _id: r.assignmentId, active: true }, { active: false, endDate: new Date(), endedBy: req.user._id, reason: 'REASSIGNED' });
    let assignment = await Assignment.findOne({ patientId, nurseId: nurse._id, active: true });
    if (!assignment) assignment = await Assignment.create({ patientId, nurseId: nurse._id, isPrimary: true, assignedBy: req.user._id, reason: `Website booking ${r.reference}` });

    const from = r.status;
    r.patientId = patientId;
    r.nurseId = nurse._id;
    r.assignmentId = assignment._id;
    if (r.status === 'CONFIRMED') {
      const err = transitionError('BOOKING', 'CONFIRMED', 'NURSE_ASSIGNED', { viaAssign: true });
      if (err) throw conflict(err, 'INVALID_TRANSITION');
      r.status = 'NURSE_ASSIGNED';
    }
    const who = nurse.publicProfile?.displayName || [nurse.name?.first, nurse.name?.last].filter(Boolean).join(' ');
    r.history.push({ status: r.status, from, note: `${previous ? 'Nurse changed' : 'Nurse assigned'}: ${who}${req.body.note ? ` – ${req.body.note}` : ''}`, by: req.user._id });
    await r.save();

    const patient = await Patient.findById(patientId).select('patientCode');
    await audit(req, previous ? 'NURSE_REASSIGN' : 'NURSE_ASSIGN', 'WebsiteRequest', r._id, { nurse: { from: previous, to: String(nurse._id) }, status: { from, to: r.status } });
    notify(nurse._id, {
      type: 'PATIENT_ASSIGNED',
      title: 'New patient assigned',
      body: `Patient ${patient?.patientCode} (${r.location?.area || r.location?.city}) from ${r.schedule?.startDate || 'a date to be confirmed'}.`,
      data: { patientId: String(patientId) },
    }).catch(() => {});
    emitToRole(ROLES.ADMIN, 'admin:website-request', { _id: r._id, reference: r.reference, type: r.type, status: r.status });
    if (req.body.notifyCustomer) {
      const name = nurse.publicProfile?.displayName || [nurse.name?.first, nurse.name?.last ? `${nurse.name.last[0]}.` : ''].filter(Boolean).join(' ');
      notifyCustomer(r, 'nurse_assigned', { nurseDisplayName: name });
    }
    res.json({ request: r, assignment, allowedNext: allowedNext(r.type, r.status) });
  },
);

/**
 * Ask the family to pay online (or clear the request with amountDue 0). The amount is set by a
 * coordinator after the assessment – the website never charges the indicative estimate on its own.
 */
router.patch(
  '/:id/payment',
  requirePermission('bookings'),
  validate({
    params: idParam,
    body: z.object({
      amountDue: z.coerce.number().int().min(0).max(10_000_000),
      purpose: z.enum(['ADVANCE', 'FULL', 'BALANCE']).default('ADVANCE'),
      note: z.string().trim().max(300).optional(),
      notifyCustomer: z.boolean().default(true),
    }),
  }),
  async (req, res) => {
    const r = await WebsiteRequest.findById(req.params.id);
    if (!r) throw notFound();
    if (r.type !== 'BOOKING') throw badRequest('Payments are requested on bookings only');
    if (['CANCELLED', 'REJECTED'].includes(r.status)) throw conflict('This booking is closed');
    const { amountDue, purpose, note: text } = req.body;
    const paid = r.payment?.amountPaid || 0;
    if (amountDue && amountDue <= paid) throw badRequest('Validation failed', [{ path: 'amountDue', message: `The family has already paid ₹${paid.toLocaleString('en-IN')}. Enter the new total due, more than that.` }]);
    const before = r.payment?.amountDue || 0;
    r.payment = {
      ...(r.payment?.toObject?.() || {}),
      amountDue: amountDue || paid,
      purpose,
      note: text,
      requestedAt: new Date(),
      requestedBy: req.user._id,
      amountPaid: paid,
      status: amountDue ? 'DUE' : paid ? 'PAID' : 'NONE',
    };
    r.history.push({ status: r.status, note: amountDue ? `Payment requested: ₹${amountDue.toLocaleString('en-IN')} total (${purpose.toLowerCase()})` : 'Payment request withdrawn', by: req.user._id });
    await r.save();
    await audit(req, 'WEBSITE_PAYMENT_REQUEST', 'WebsiteRequest', r._id, { amountDue: { from: before, to: amountDue } });
    emitToRole(ROLES.ADMIN, 'admin:website-request', { _id: r._id, reference: r.reference, type: r.type, status: r.status });
    if (amountDue && req.body.notifyCustomer) notifyCustomer(r, 'payment_requested', { amount: `₹${outstanding(r).toLocaleString('en-IN')}` });
    res.json({ request: r, outstanding: outstanding(r) });
  },
);

/** Close a change the family asked for from their account (cancel / new date). */
router.post(
  '/:id/customer-requests/:crId',
  requirePermission('bookings'),
  validate({
    params: z.object({ id: objectId, crId: objectId }),
    body: z.object({ decision: z.enum(['DONE', 'DECLINED']), note: z.string().trim().max(500).optional() }),
  }),
  async (req, res) => {
    const r = await WebsiteRequest.findById(req.params.id);
    if (!r) throw notFound();
    const cr = r.customerRequests.id(req.params.crId);
    if (!cr) throw notFound('Request not found');
    if (cr.status !== 'OPEN') throw conflict('This has already been handled.');
    cr.status = req.body.decision;
    cr.resolvedAt = new Date();
    cr.resolvedBy = req.user._id;
    const what = cr.kind === 'CANCEL' ? 'cancellation request' : `date change to ${cr.startDate}`;
    // The coordinator applies the actual change (status or schedule) with the normal controls.
    r.history.push({ status: r.status, note: `Your ${what} was ${req.body.decision === 'DONE' ? 'handled' : 'not possible'}${req.body.note ? ` – ${req.body.note}` : ''}`, by: req.user._id });
    await r.save();
    await audit(req, 'WEBSITE_CUSTOMER_REQUEST', 'WebsiteRequest', r._id, { [cr.kind]: { from: 'OPEN', to: cr.status } });
    emitToRole(ROLES.ADMIN, 'admin:website-request', { _id: r._id, reference: r.reference, type: r.type, status: r.status });
    res.json({ request: r });
  },
);

/** Customer message log for a request (masked recipients). */
router.get('/:id/messages', requirePermission('bookings.view'), validate({ params: idParam }), async (req, res) => {
  res.json({ data: await MessageLog.find({ websiteRequestId: req.params.id }).sort({ createdAt: -1 }).limit(100) });
});

/** Re-send the latest status message to the customer. */
router.post('/:id/notify', requirePermission('bookings'), validate({ params: idParam }), async (req, res) => {
  const r = await WebsiteRequest.findById(req.params.id);
  if (!r) throw notFound();
  await notifyCustomer(r, r.type === 'BOOKING' ? 'booking_status' : 'enquiry_received');
  await audit(req, 'WEBSITE_REQUEST_NOTIFY', 'WebsiteRequest', r._id);
  res.json({ data: await MessageLog.find({ websiteRequestId: r._id }).sort({ createdAt: -1 }).limit(100) });
});

export default router;
