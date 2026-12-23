/**
 * Admin: holidays, shifts, nurse work profiles and document expiry, patient map pins and vital
 * limits, and the schedule (calendar, visits that need a nurse, suggestions, planner run).
 * Mounted at /admin. Access per request: middleware/actionPolicy.js.
 */
import { Router } from 'express';
import { z } from 'zod';
import { CarePlan, Holiday, LeaveRequest, Patient, Shift, User, Visit, VisitNeed } from '../models/index.js';
import { requireRole } from '../middleware/auth.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { audit } from '../services/auditService.js';
import { fillNeed, generatePlans, suggestNurses, REASON_TEXT } from '../services/scheduleService.js';
import { effectiveVitalLimits } from '../services/vitalLimits.js';
import { istDay, istDayStart } from '../services/workforceService.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

const router = Router();
router.use(requireRole(ROLES.ADMIN));

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
const geo = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
const dup = (err, msg) => {
  if (err?.code === 11000) throw conflict(msg, 'DUPLICATE');
  throw err;
};

/* ---------------------------------------------------------------- holidays */

router.get('/holidays', validate({ query: z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }) }), async (req, res) => {
  const year = req.query.year || Number(istDay(new Date()).slice(0, 4));
  res.json({ year, data: await Holiday.find({ date: { $gte: `${year}-01-01`, $lte: `${year}-12-31` } }).sort({ date: 1 }).lean() });
});

const holidayBody = z.object({ date: day, name: z.string().trim().min(2).max(120), optional: z.boolean().optional() });
router.post('/holidays', validate({ body: holidayBody }), async (req, res) => {
  const h = await Holiday.create({ ...req.body, createdBy: req.user._id }).catch((e) => dup(e, 'There is already a holiday on that date'));
  await audit(req, 'HOLIDAY_ADD', 'Holiday', h._id, { date: { to: h.date }, name: { to: h.name } });
  res.status(201).json({ holiday: h });
});
router.patch('/holidays/:id', validate({ params: idParam, body: holidayBody.partial() }), async (req, res) => {
  const h = await Holiday.findById(req.params.id);
  if (!h) throw notFound('Holiday not found');
  const before = { date: h.date, name: h.name };
  Object.assign(h, req.body);
  await h.save().catch((e) => dup(e, 'There is already a holiday on that date'));
  await audit(req, 'HOLIDAY_UPDATE', 'Holiday', h._id, { date: { from: before.date, to: h.date }, name: { from: before.name, to: h.name } });
  res.json({ holiday: h });
});
router.delete('/holidays/:id', validate({ params: idParam }), async (req, res) => {
  const h = await Holiday.findByIdAndDelete(req.params.id);
  if (!h) throw notFound('Holiday not found');
  await audit(req, 'HOLIDAY_REMOVE', 'Holiday', h._id, { date: { from: h.date }, name: { from: h.name } });
  res.json({ removed: true });
});

/* ---------------------------------------------------------------- shifts */

router.get('/shifts', async (_req, res) => {
  const shifts = await Shift.find().sort({ start: 1 }).lean();
  const counts = await User.aggregate([{ $match: { role: ROLES.NURSE, 'work.shiftId': { $ne: null } } }, { $group: { _id: '$work.shiftId', n: { $sum: 1 } } }]);
  const by = new Map(counts.map((c) => [String(c._id), c.n]));
  res.json({ data: shifts.map((s) => ({ ...s, nurses: by.get(String(s._id)) || 0 })) });
});
const shiftBody = z.object({ name: z.string().trim().min(2).max(80), start: hhmm, end: hhmm, breakMinutes: z.number().int().min(0).max(240).optional(), active: z.boolean().optional() })
  .refine((s) => s.start !== s.end, { message: 'Start and end must differ' });
router.post('/shifts', validate({ body: shiftBody }), async (req, res) => {
  const s = await Shift.create({ ...req.body, createdBy: req.user._id }).catch((e) => dup(e, 'A shift with that name exists'));
  await audit(req, 'SHIFT_ADD', 'Shift', s._id, { name: { to: s.name }, hours: { to: `${s.start}-${s.end}` } });
  res.status(201).json({ shift: s });
});
router.patch('/shifts/:id', validate({ params: idParam, body: z.object({ name: z.string().trim().min(2).max(80).optional(), start: hhmm.optional(), end: hhmm.optional(), breakMinutes: z.number().int().min(0).max(240).optional(), active: z.boolean().optional() }) }), async (req, res) => {
  const s = await Shift.findById(req.params.id);
  if (!s) throw notFound('Shift not found');
  const before = `${s.start}-${s.end}`;
  Object.assign(s, req.body);
  if (s.start === s.end) throw badRequest('Start and end must differ');
  await s.save().catch((e) => dup(e, 'A shift with that name exists'));
  await audit(req, 'SHIFT_UPDATE', 'Shift', s._id, { hours: { from: before, to: `${s.start}-${s.end}` }, active: { to: s.active } });
  res.json({ shift: s });
});

/* ---------------------------------------------------------------- nurses */

const workBody = z.object({
  skills: z.array(z.string().trim().min(2).max(40)).max(30).optional(),
  homeGeo: geo.nullable().optional(),
  maxVisitsPerDay: z.number().int().min(1).max(20).nullable().optional(),
  weeklyOff: z.array(z.number().int().min(0).max(6)).max(6).optional(),
  shiftId: objectId.nullable().optional(),
  joiningDate: z.coerce.date().nullable().optional(),
  exitDate: z.coerce.date().nullable().optional(),
}).strict();

router.put('/nurses/:id/work', validate({ params: idParam, body: workBody }), async (req, res) => {
  const nurse = await User.findOne({ _id: req.params.id, role: ROLES.NURSE });
  if (!nurse) throw notFound('Nurse not found');
  if (req.body.shiftId && !(await Shift.exists({ _id: req.body.shiftId }))) throw badRequest('Shift not found');
  const before = nurse.work?.toObject?.() || {};
  const next = { ...before };
  for (const [k, v] of Object.entries(req.body)) {
    if (v === null) delete next[k];
    else next[k] = k === 'skills' ? [...new Set(v.map((s) => s.toUpperCase().replace(/\s+/g, '_')))] : k === 'weeklyOff' ? [...new Set(v)].sort() : v;
  }
  if (next.joiningDate && next.exitDate && next.exitDate < next.joiningDate) throw badRequest('Exit date is before the joining date');
  nurse.work = next;
  await nurse.save();
  const changes = Object.fromEntries(Object.keys(req.body).map((k) => [k, { from: k === 'homeGeo' ? (before.homeGeo ? 'set' : null) : before[k], to: k === 'homeGeo' ? (next.homeGeo ? 'set' : null) : next[k] }]));
  await audit(req, 'NURSE_WORK_UPDATE', 'User', nurse._id, changes);
  res.json({ work: nurse.work });
});

router.patch(
  '/nurses/:id/documents/:docId',
  validate({ params: z.object({ id: objectId, docId: objectId }), body: z.object({ title: z.string().trim().max(120).optional(), expiresAt: z.coerce.date().nullable().optional() }).strict() }),
  async (req, res) => {
    const user = await User.findOne({ _id: req.params.id, role: { $in: [ROLES.NURSE, ROLES.DOCTOR] } });
    const doc = user?.professional?.documents?.id(req.params.docId);
    if (!doc) throw notFound('Document not found');
    const from = doc.expiresAt;
    if (req.body.title !== undefined) doc.title = req.body.title;
    if (req.body.expiresAt !== undefined) {
      doc.expiresAt = req.body.expiresAt || undefined;
      doc.remindersSent = []; // a new date starts the reminders again
    }
    await user.save();
    await audit(req, 'DOCUMENT_EXPIRY_SET', 'User', user._id, { [`document.${doc.kind}.expiresAt`]: { from, to: doc.expiresAt } });
    res.json({ document: doc });
  },
);

router.get('/documents/expiring', validate({ query: z.object({ days: z.coerce.number().int().min(1).max(365).default(60) }) }), async (req, res) => {
  const until = new Date(Date.now() + req.query.days * 86400_000);
  const users = await User.find({ role: { $in: [ROLES.NURSE, ROLES.DOCTOR] }, status: ACCOUNT_STATUS.ACTIVE, $or: [{ 'professional.documents.expiresAt': { $lte: until } }, { 'professional.registrationValidUntil': { $lte: until } }] })
    .select('name role employeeId professional.documents professional.registrationValidUntil').lean();
  const rows = [];
  for (const u of users) {
    const who = { _id: u._id, name: u.name, role: u.role, employeeId: u.employeeId };
    if (u.professional?.registrationValidUntil && u.professional.registrationValidUntil <= until) rows.push({ user: who, label: 'Council registration', expiresAt: u.professional.registrationValidUntil });
    for (const d of u.professional?.documents || []) if (d.expiresAt && d.expiresAt <= until) rows.push({ user: who, docId: d._id, label: d.title || d.kind, status: d.status, expiresAt: d.expiresAt });
  }
  res.json({ data: rows.sort((a, b) => new Date(a.expiresAt) - new Date(b.expiresAt)) });
});

/* ---------------------------------------------------------------- patients */

router.put('/patients/:id/location', validate({ params: idParam, body: geo.strict() }), async (req, res) => {
  const p = await Patient.findById(req.params.id);
  if (!p) throw notFound('Patient not found');
  const had = Number.isFinite(p.address?.geo?.lat);
  p.address = { ...(p.address?.toObject?.() || p.address || {}), geo: { lat: req.body.lat, lng: req.body.lng }, geoSetBy: req.user._id, geoSetAt: new Date() };
  await p.save();
  // Coordinates are home location: the audit records that it changed, not where.
  await audit(req, 'PATIENT_LOCATION_SET', 'Patient', p._id, { 'address.geo': { from: had ? 'set' : null, to: 'set' } });
  res.json({ geo: p.address.geo, geoSetAt: p.address.geoSetAt });
});

const range = (lo, hi) => z.object({ min: z.number().min(lo).max(hi).nullable().optional(), max: z.number().min(lo).max(hi).nullable().optional() }).strict()
  .refine((r) => r.min == null || r.max == null || r.min < r.max, { message: 'lowest must be below highest' });
const limitsBody = z.object({
  systolic: range(40, 300).optional(),
  diastolic: range(20, 200).optional(),
  pulse: range(20, 250).optional(),
  temperatureC: range(30, 45).optional(),
  spo2: z.object({ min: z.number().min(50).max(100).nullable().optional() }).strict().optional(),
  bloodGlucose: range(10, 900).optional(),
  respiratoryRate: range(4, 80).optional(),
  note: z.string().trim().max(300).optional(),
}).strict();

router.put('/patients/:id/vital-limits', validate({ params: idParam, body: limitsBody }), async (req, res) => {
  const p = await Patient.findById(req.params.id);
  if (!p) throw notFound('Patient not found');
  const before = p.vitalLimits?.toObject?.() || {};
  const next = { ...before };
  for (const [k, v] of Object.entries(req.body)) {
    if (k === 'note') { next.note = v; continue; }
    const clean = Object.fromEntries(Object.entries(v).filter(([, x]) => x != null));
    if (Object.keys(clean).length) next[k] = clean;
    else delete next[k];
  }
  next.setBy = req.user._id;
  next.setAt = new Date();
  p.vitalLimits = next;
  await p.save();
  await audit(req, 'PATIENT_VITAL_LIMITS', 'Patient', p._id, Object.fromEntries(Object.keys(req.body).map((k) => [`vitalLimits.${k}`, { from: before[k], to: next[k] }])));
  res.json(await effectiveVitalLimits(p));
});

/* ---------------------------------------------------------------- schedule */

const NEED_FIELDS = 'patientId serviceId carePlanId scheduledStart scheduledEnd reason status preferredNurseId skills';

/** Calendar for up to 31 days: nurses with work details, visits, open needs, leave and holidays. */
router.get('/schedule', validate({ query: z.object({ from: day, to: day, nurseId: objectId.optional() }) }), async (req, res) => {
  const { from, to, nurseId } = req.query;
  if (to < from) throw badRequest('"to" is before "from"');
  const spanDays = (Date.parse(to) - Date.parse(from)) / 86400_000 + 1;
  if (spanDays > 31) throw badRequest('Choose 31 days or fewer');
  const start = istDayStart(from);
  const end = istDayStart(new Date(Date.parse(to) + 86400_000).toISOString().slice(0, 10));
  const nurseFilter = { role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE, ...(nurseId && { _id: nurseId }) };
  const nurses = await User.find(nurseFilter).select('name employeeId work').sort({ 'name.first': 1 }).lean();
  const ids = nurses.map((n) => n._id);
  const [visits, needs, leaves, holidays, shifts] = await Promise.all([
    Visit.find({ nurseId: { $in: ids }, scheduledStart: { $gte: start, $lt: end }, status: { $ne: 'CANCELLED' } })
      .select('patientId nurseId serviceId scheduledStart scheduledEnd status source manualOverride carePlanId')
      .populate('patientId', 'patientCode name').populate('serviceId', 'name').sort({ scheduledStart: 1 }).lean(),
    VisitNeed.find({ status: 'OPEN', scheduledStart: { $gte: start, $lt: end } }).select(NEED_FIELDS).populate('patientId', 'patientCode name').populate('serviceId', 'name').sort({ scheduledStart: 1 }).lean(),
    LeaveRequest.find({ nurseId: { $in: ids }, status: 'APPROVED', startDate: { $lte: new Date(`${to}T23:59:59Z`) }, endDate: { $gte: new Date(`${from}T00:00:00Z`) } }).select('nurseId type startDate endDate').lean(),
    Holiday.find({ date: { $gte: from, $lte: to } }).lean(),
    Shift.find().lean(),
  ]);
  res.json({ from, to, nurses, visits, needs: needs.map((n) => ({ ...n, reasonText: REASON_TEXT[n.reason] })), leaves, holidays, shifts });
});

router.get('/visit-needs', validate({ query: z.object({ status: z.enum(['OPEN', 'FILLED', 'CANCELLED']).default('OPEN') }) }), async (req, res) => {
  const data = await VisitNeed.find({ status: req.query.status, ...(req.query.status === 'OPEN' && { scheduledStart: { $gte: new Date(Date.now() - 86400_000) } }) })
    .select(NEED_FIELDS).populate('patientId', 'patientCode name').populate('serviceId', 'name').populate('preferredNurseId', 'name').sort({ scheduledStart: 1 }).limit(300).lean();
  res.json({ data: data.map((n) => ({ ...n, reasonText: REASON_TEXT[n.reason] })) });
});

router.get('/visit-needs/:id/suggestions', validate({ params: idParam }), async (req, res) => {
  const need = await VisitNeed.findById(req.params.id).lean();
  if (!need) throw notFound('Visit need not found');
  res.json({ data: await suggestNurses({ patientId: need.patientId, start: need.scheduledStart, end: need.scheduledEnd, skills: need.skills }) });
});

router.post('/visit-needs/:id/fill', validate({ params: idParam, body: z.object({ nurseId: objectId, alsoAssign: z.boolean().optional(), force: z.boolean().optional() }) }), async (req, res) => {
  const { need, visit } = await fillNeed(req.params.id, req.body.nurseId, { userId: req.user._id, alsoAssign: req.body.alsoAssign, force: req.body.force });
  await audit(req, 'VISIT_NEED_FILL', 'Visit', visit._id, { nurseId: { to: visit.nurseId } }, { needId: need._id, reason: need.reason, forced: !!req.body.force });
  res.status(201).json({ need, visit });
});

router.post('/visit-needs/:id/cancel', validate({ params: idParam, body: z.object({ reason: z.string().trim().min(3).max(300) }) }), async (req, res) => {
  const need = await VisitNeed.findOneAndUpdate({ _id: req.params.id, status: 'OPEN' }, { status: 'CANCELLED', decidedBy: req.user._id, decidedAt: new Date(), note: req.body.reason }, { returnDocument: 'after' });
  if (!need) throw conflict('This visit has already been handled');
  await audit(req, 'VISIT_NEED_CANCEL', 'VisitNeed', need._id, undefined, { reason: req.body.reason });
  res.json({ need });
});

/** Ranked nurses for any time slot (used when adding or moving a visit by hand). */
router.get('/schedule/suggest', validate({ query: z.object({ patientId: objectId, start: z.coerce.date(), durationMinutes: z.coerce.number().int().min(15).max(1440).default(60), visitId: objectId.optional() }) }), async (req, res) => {
  const { patientId, start, durationMinutes, visitId } = req.query;
  res.json({ data: await suggestNurses({ patientId, start, end: new Date(start.getTime() + durationMinutes * 60_000), excludeVisitId: visitId }) });
});

/** Run the planner now (it also runs every night and after each care plan change). */
router.post('/schedule/generate', validate({ body: z.object({ patientId: objectId.optional() }) }), async (req, res) => {
  const planIds = req.body.patientId ? (await CarePlan.find({ patientId: req.body.patientId, status: 'ACTIVE' }).select('_id').lean()).map((p) => p._id) : undefined;
  const result = planIds && !planIds.length ? { created: 0, needs: 0 } : await generatePlans({ planIds });
  await audit(req, 'PLANNER_RUN', 'CarePlan', undefined, undefined, result);
  res.json(result);
});

export default router;
