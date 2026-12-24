/**
 * Nurse field work: duty and location sharing, SOS, attendance corrections, medical kit bag,
 * and offline sync. Every route is for the signed-in nurse's own data only.
 */
import { Router } from 'express';
import { z } from 'zod';
import { AttendanceCorrection, CORRECTION_TYPES, KitItem, KitRequest, User, Visit } from '../models/index.js';
import { requireRole } from '../middleware/auth.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { audit } from '../services/auditService.js';
import { requestCorrection } from '../services/attendanceClose.js';
import { addPings, cancelSos, dutyStatus, endDuty, raiseSos, sosLocation, startDuty } from '../services/dutyService.js';
import { bagView, submitCount } from '../services/kitService.js';
import { notify } from '../services/notificationService.js';
import { applyBatch, offlineBundle } from '../services/syncService.js';
import { istDay, istDayStart } from '../services/workforceService.js';
import { addDays } from '../services/scheduleService.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { conflict, notFound } from '../utils/errors.js';
import { assessmentBody, completeBody, kitBody, startBody } from './visits.js';

const router = Router();
router.use(['/duty', '/sos', '/attendance/corrections', '/kit', '/sync'], requireRole(ROLES.NURSE));

const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(5000).optional() });
const ping = point.extend({ at: z.coerce.date(), battery: z.number().min(0).max(100).optional(), mocked: z.boolean().optional() });
const pingsBody = z.object({ pings: z.array(ping).min(1).max(500), deviceId: z.string().max(128).optional(), deviceNow: z.coerce.date().optional() });

/* ------------------------------------------------------------------ duty */

router.get('/duty', async (req, res) => res.json(await dutyStatus(req.user._id)));

router.post('/duty/start', validate({ body: z.object({ deviceId: z.string().max(128).optional() }) }), async (req, res) => {
  const d = await startDuty(req.user, { deviceId: req.body.deviceId });
  await audit(req, 'DUTY_START', 'DutySession', d._id);
  res.json(await dutyStatus(req.user._id));
});

router.post('/duty/end', async (req, res) => {
  const d = await endDuty(req.user._id);
  if (d) await audit(req, 'DUTY_END', 'DutySession', d._id);
  res.json(await dutyStatus(req.user._id));
});

router.post('/duty/pings', validate({ body: pingsBody }), async (req, res) => {
  const clockOffsetMs = req.body.deviceNow ? Date.now() - req.body.deviceNow.getTime() : 0;
  res.json(await addPings(req.user, req.body.pings, { deviceId: req.body.deviceId, clockOffsetMs }));
});

/* ------------------------------------------------------------------ SOS */

router.post('/sos', validate({ body: z.object({ geo: point.optional(), visitId: objectId.optional() }) }), async (req, res) => {
  const { sos, repeated } = await raiseSos(req.user, req.body);
  if (!repeated) await audit(req, 'SOS_RAISED', 'SosEvent', sos._id);
  res.status(repeated ? 200 : 201).json({ sos: { _id: sos._id, status: sos.status, at: sos.at }, repeated });
});

router.post('/sos/:id/location', validate({ params: idParam, body: z.object({ geo: point }) }), async (req, res) => {
  const s = await sosLocation(req.user, req.params.id, req.body.geo);
  res.json({ sos: { _id: s._id, status: s.status } });
});

router.post('/sos/:id/cancel', validate({ params: idParam }), async (req, res) => {
  const s = await cancelSos(req.user, req.params.id);
  await audit(req, 'SOS_CANCELLED', 'SosEvent', s._id);
  res.json({ sos: { _id: s._id, status: s.status } });
});

/* ------------------------------------------------------------------ corrections */

router.get('/attendance/corrections', async (req, res) => {
  const data = await AttendanceCorrection.find({ nurseId: req.user._id }).sort({ createdAt: -1 }).limit(60).lean();
  res.json({ data });
});

/** Visits of one day the nurse can pick from when asking for a correction. */
router.get('/attendance/corrections/visits', validate({ query: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }) }), async (req, res) => {
  const visits = await Visit.find({ nurseId: req.user._id, scheduledStart: { $gte: istDayStart(req.query.date), $lt: istDayStart(addDays(req.query.date, 1)) }, status: { $ne: 'CANCELLED' } })
    .select('scheduledStart scheduledEnd status checkIn.at checkOut.at patientId').populate('patientId', 'patientCode name').sort({ scheduledStart: 1 }).lean();
  res.json({ data: visits });
});

router.post(
  '/attendance/corrections',
  validate({
    body: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      visitId: objectId.optional(),
      type: z.enum(CORRECTION_TYPES),
      checkInAt: z.coerce.date().optional(),
      checkOutAt: z.coerce.date().optional(),
      reason: z.string().trim().min(3).max(500),
    }),
  }),
  async (req, res) => {
    const c = await requestCorrection(req.user, req.body);
    await audit(req, 'CORRECTION_REQUEST', 'AttendanceCorrection', c._id, undefined, { date: c.date, type: c.type });
    res.status(201).json({ correction: c });
  },
);

router.post('/attendance/corrections/:id/cancel', validate({ params: idParam }), async (req, res) => {
  const c = await AttendanceCorrection.findOneAndUpdate({ _id: req.params.id, nurseId: req.user._id, status: 'PENDING' }, { $set: { status: 'CANCELLED' } }, { returnDocument: 'after' });
  if (!c) throw notFound('No pending correction');
  res.json({ correction: c });
});

/* ------------------------------------------------------------------ kit bag */

router.get('/kit/bag', async (req, res) => res.json(await bagView(req.user._id)));

router.get('/kit/items', async (_req, res) => {
  res.json({ data: await KitItem.find({ active: true }).select('name unit category').sort({ name: 1 }).lean() });
});

const lines = z.array(z.object({ itemId: objectId, qty: z.number().min(0.001).max(10000) })).min(1).max(60);
router.post('/kit/requests', validate({ body: z.object({ lines, note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  if (await KitRequest.exists({ nurseId: req.user._id, status: 'OPEN' })) throw conflict('You already have an open refill request', 'REQUEST_OPEN');
  const r = await KitRequest.create({ nurseId: req.user._id, lines: req.body.lines, note: req.body.note });
  const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
  const who = [req.user.name?.first, req.user.name?.last].filter(Boolean).join(' ');
  for (const a of admins) notify(a._id, { type: 'KIT_REQUEST', title: 'Kit refill asked', body: `${who} asked for ${r.lines.length} item${r.lines.length === 1 ? '' : 's'}.`, data: { requestId: String(r._id) } }).catch(() => {});
  res.status(201).json({ request: r });
});

router.get('/kit/requests', async (req, res) => {
  res.json({ data: await KitRequest.find({ nurseId: req.user._id }).populate('lines.itemId', 'name unit').sort({ createdAt: -1 }).limit(20).lean() });
});

router.post(
  '/kit/counts',
  validate({ body: z.object({ lines: z.array(z.object({ itemId: objectId, counted: z.number().min(0).max(100000) })).max(200), note: z.string().trim().max(500).optional() }) }),
  async (req, res) => {
    const c = await submitCount(req.user._id, req.body.lines, req.body.note);
    await audit(req, 'BAG_COUNT', 'BagCount', c._id, undefined, { lines: c.lines.length });
    res.status(201).json({ count: c });
  },
);

/* ------------------------------------------------------------------ offline */

router.get('/sync/bundle', async (req, res) => res.json(await offlineBundle(req.user)));

const op = z.object({
  opId: z.string().min(8).max(80),
  type: z.enum(['VISIT_START', 'ASSESSMENT', 'KIT', 'VISIT_COMPLETE', 'DUTY_START', 'DUTY_END', 'PINGS']),
  visitId: objectId.optional(),
  at: z.coerce.date(),
  payload: z.record(z.string(), z.any()).optional(),
});
const SCHEMAS = { start: startBody, assessment: assessmentBody, kit: kitBody, complete: completeBody, pings: z.object({ pings: z.array(ping).min(1).max(500) }) };

router.post('/sync', validate({ body: z.object({ deviceId: z.string().max(128).optional(), deviceNow: z.coerce.date(), ops: z.array(op).min(1).max(100) }) }), async (req, res) => {
  const out = await applyBatch(req, req.body, SCHEMAS);
  res.json({ ...out, today: istDay(new Date()) });
});

export default router;
