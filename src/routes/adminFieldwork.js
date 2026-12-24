/**
 * Admin side of field work: live map and SOS, phone checks (integrity flags), attendance
 * corrections and day review, and medical kits. Permissions: actionPolicy.js.
 */
import { Router } from 'express';
import { z } from 'zod';
import {
  AttendanceCorrection, AttendanceDay, BagCount, IntegrityFlag, KitItem, KitRequest, KitTemplate, MOVEMENT_TYPES, SosEvent, StockLocation, StockMovement, User, Visit,
} from '../models/index.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { requireRole } from '../middleware/auth.js';
import { ROLES } from '../utils/constants.js';
import { audit } from '../services/auditService.js';
import { closeDay, decideCorrection, markDayReviewed } from '../services/attendanceClose.js';
import { decideSos, liveMap, trail } from '../services/dutyService.js';
import { decideFlag, FLAG_TEXT } from '../services/integrityService.js';
import {
  bagOf, bagView, balances, centralStore, damage, decideCount, kitAlerts, receive, transfer,
} from '../services/kitService.js';
import { addDays } from '../services/scheduleService.js';
import { istDay, istDayStart } from '../services/workforceService.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

const router = Router();
router.use(requireRole(ROLES.ADMIN));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/* ------------------------------------------------------------------ live map, SOS */

router.get('/live-map', async (_req, res) => res.json(await liveMap()));

router.get('/nurses/:id/trail', validate({ params: idParam, query: z.object({ date: day.optional() }) }), async (req, res) => {
  const d = req.query.date || istDay(new Date());
  const points = await trail(req.params.id, istDayStart(d), istDayStart(addDays(d, 1)));
  await audit(req, 'LOCATION_TRAIL_VIEW', 'User', req.params.id, undefined, { date: d, points: points.length });
  res.json({ date: d, points });
});

router.get('/sos', validate({ query: z.object({ status: z.enum(['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'CANCELLED', 'ACTIVE']).optional() }) }), async (req, res) => {
  const q = req.query.status === 'ACTIVE' || !req.query.status ? { status: { $in: ['OPEN', 'ACKNOWLEDGED'] } } : { status: req.query.status };
  const data = await SosEvent.find(q).sort({ at: -1 }).limit(100).populate('nurseId', 'name mobile').populate('acknowledgedBy resolvedBy', 'name').lean();
  res.json({ data });
});

for (const [action, status] of [['acknowledge', 'ACKNOWLEDGED'], ['resolve', 'RESOLVED']]) {
  router.post(`/sos/:id/${action}`, validate({ params: idParam, body: z.object({ note: z.string().trim().max(1000).optional() }) }), async (req, res) => {
    const s = await decideSos(req.params.id, status, { userId: req.user._id, note: req.body.note });
    await audit(req, `SOS_${status}`, 'SosEvent', s._id);
    res.json({ sos: s });
  });
}

/* ------------------------------------------------------------------ phone checks */

router.get('/integrity-flags', validate({ query: z.object({ status: z.enum(['OPEN', 'OK', 'ACTION', 'ALL']).optional(), userId: objectId.optional() }) }), async (req, res) => {
  const q = {};
  if (req.query.status !== 'ALL') q.status = req.query.status || 'OPEN';
  if (req.query.userId) q.userId = req.query.userId;
  const rows = await IntegrityFlag.find(q).sort({ lastAt: -1 }).limit(300).populate('userId', 'name employeeId').populate('decidedBy', 'name')
    .populate({ path: 'visitId', select: 'scheduledStart patientId checkIn.selfieFileId', populate: { path: 'patientId', select: 'patientCode' } }).lean();
  res.json({ data: rows.map((r) => ({ ...r, text: FLAG_TEXT[r.type] })), text: FLAG_TEXT });
});

router.post('/integrity-flags/:id', validate({ params: idParam, body: z.object({ status: z.enum(['OK', 'ACTION']), note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  const f = await decideFlag(req.params.id, req.body.status, { userId: req.user._id, note: req.body.note });
  if (!f) throw notFound('Flag not found');
  await audit(req, 'INTEGRITY_FLAG_DECIDE', 'IntegrityFlag', f._id, undefined, { status: f.status, type: f.type });
  res.json({ flag: f });
});

/* ------------------------------------------------------------------ attendance corrections and days */

router.get('/attendance/corrections', validate({ query: z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'ALL']).optional() }) }), async (req, res) => {
  const q = req.query.status === 'ALL' ? {} : { status: req.query.status || 'PENDING' };
  const data = await AttendanceCorrection.find(q).sort({ createdAt: -1 }).limit(200).populate('nurseId', 'name employeeId').populate('decidedBy', 'name')
    .populate({ path: 'visitId', select: 'scheduledStart scheduledEnd status checkIn.at checkOut.at patientId', populate: { path: 'patientId', select: 'patientCode' } }).lean();
  res.json({ data });
});

router.post('/attendance/corrections/:id', validate({ params: idParam, body: z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  const c = await decideCorrection(req.params.id, req.body.approve, { by: req.user._id, note: req.body.note });
  await audit(req, req.body.approve ? 'CORRECTION_APPROVE' : 'CORRECTION_REJECT', 'AttendanceCorrection', c._id, undefined, { date: c.date });
  res.json({ correction: c });
});

/** One nurse's day in detail: the closed record, visits with check-in details, flags, duty. */
router.get('/attendance/day', validate({ query: z.object({ nurseId: objectId, date: day }) }), async (req, res) => {
  const from = istDayStart(req.query.date);
  const to = istDayStart(addDays(req.query.date, 1));
  const [record, visits, flags, corrections] = await Promise.all([
    AttendanceDay.findOne({ nurseId: req.query.nurseId, date: req.query.date }).populate('reviewedBy', 'name').lean(),
    Visit.find({ nurseId: req.query.nurseId, scheduledStart: { $gte: from, $lt: to } }).select('scheduledStart scheduledEnd status checkIn checkOut patientId kitUsage kitOveruse')
      .populate('patientId', 'patientCode').sort({ scheduledStart: 1 }).lean(),
    IntegrityFlag.find({ userId: req.query.nurseId, lastAt: { $gte: from, $lt: to } }).lean(),
    AttendanceCorrection.find({ nurseId: req.query.nurseId, date: req.query.date }).lean(),
  ]);
  res.json({ record, visits, flags: flags.map((f) => ({ ...f, text: FLAG_TEXT[f.type] })), corrections });
});

router.get('/attendance/review', async (_req, res) => {
  const data = await AttendanceDay.find({ needsReview: true }).sort({ date: -1 }).limit(200).populate('nurseId', 'name employeeId').lean();
  res.json({ data });
});

router.post('/attendance/day/review', validate({ body: z.object({ nurseId: objectId, date: day }) }), async (req, res) => {
  const r = await markDayReviewed(req.body.nurseId, req.body.date, req.user._id);
  await audit(req, 'ATTENDANCE_DAY_REVIEWED', 'AttendanceDay', r._id, undefined, { date: r.date });
  res.json({ record: r });
});

/** Close (or re-close) a past day now, e.g. after fixing visits by hand. */
router.post('/attendance/close', validate({ body: z.object({ date: day, nurseId: objectId.optional() }) }), async (req, res) => {
  if (req.body.date > istDay(new Date())) throw badRequest('That day has not happened yet');
  const r = await closeDay(req.body.date, { nurseIds: req.body.nurseId ? [req.body.nurseId] : undefined });
  await audit(req, 'ATTENDANCE_CLOSE', 'AttendanceDay', undefined, undefined, { date: req.body.date, saved: r.saved });
  res.json(r);
});

/* ------------------------------------------------------------------ kits: items and templates */

const itemBody = z.object({
  name: z.string().trim().min(2).max(120),
  unit: z.string().trim().min(1).max(30),
  category: z.string().trim().max(60).optional(),
  billable: z.boolean().optional(),
  unitCostPaise: z.number().int().min(0).max(100_000_000).optional(),
  reorderLevel: z.number().min(0).max(100000).optional(),
  bagLevel: z.number().min(0).max(10000).optional(),
  trackBatches: z.boolean().optional(),
  active: z.boolean().optional(),
});

router.get('/kits/items', async (_req, res) => {
  const [items, store] = await Promise.all([KitItem.find().sort({ active: -1, name: 1 }).lean(), centralStore()]);
  const rows = await balances({ locationIds: [store._id] });
  const qty = new Map();
  for (const r of rows) qty.set(String(r.itemId), (qty.get(String(r.itemId)) || 0) + r.qty);
  res.json({ data: items.map((i) => ({ ...i, inStore: Math.round((qty.get(String(i._id)) || 0) * 1000) / 1000 })) });
});

router.post('/kits/items', validate({ body: itemBody }), async (req, res) => {
  if (await KitItem.exists({ name: req.body.name })) throw conflict('An item with this name exists', 'DUPLICATE');
  const item = await KitItem.create(req.body);
  await audit(req, 'KIT_ITEM_CREATE', 'KitItem', item._id, undefined, { name: item.name });
  res.status(201).json({ item });
});

router.patch('/kits/items/:id', validate({ params: idParam, body: itemBody.partial() }), async (req, res) => {
  const item = await KitItem.findByIdAndUpdate(req.params.id, { $set: req.body }, { returnDocument: 'after', runValidators: true });
  if (!item) throw notFound('Kit item not found');
  await audit(req, 'KIT_ITEM_UPDATE', 'KitItem', item._id, undefined, { fields: Object.keys(req.body) });
  res.json({ item });
});

const templateBody = z.object({
  name: z.string().trim().min(2).max(120),
  serviceIds: z.array(objectId).max(30).default([]),
  items: z.array(z.object({ itemId: objectId, qty: z.number().min(0).max(1000) })).max(60),
  active: z.boolean().optional(),
});

router.get('/kits/templates', async (_req, res) => {
  res.json({ data: await KitTemplate.find().populate('items.itemId', 'name unit').populate('serviceIds', 'name').sort({ name: 1 }).lean() });
});

async function checkTemplateItems(items) {
  const ids = [...new Set(items.map((i) => String(i.itemId)))];
  if (ids.length !== items.length) throw badRequest('Each item can be on the list once');
  if ((await KitItem.countDocuments({ _id: { $in: ids } })) !== ids.length) throw badRequest('Unknown kit item');
}

router.post('/kits/templates', validate({ body: templateBody }), async (req, res) => {
  await checkTemplateItems(req.body.items);
  if (await KitTemplate.exists({ name: req.body.name })) throw conflict('A kit list with this name exists', 'DUPLICATE');
  const t = await KitTemplate.create(req.body);
  await audit(req, 'KIT_TEMPLATE_CREATE', 'KitTemplate', t._id);
  res.status(201).json({ template: t });
});

router.patch('/kits/templates/:id', validate({ params: idParam, body: templateBody.partial() }), async (req, res) => {
  if (req.body.items) await checkTemplateItems(req.body.items);
  const t = await KitTemplate.findByIdAndUpdate(req.params.id, { $set: req.body }, { returnDocument: 'after', runValidators: true });
  if (!t) throw notFound('Kit list not found');
  await audit(req, 'KIT_TEMPLATE_UPDATE', 'KitTemplate', t._id);
  res.json({ template: t });
});

/* ------------------------------------------------------------------ kits: stock */

/** Central store with batches, every bag's totals, and the alerts. */
router.get('/kits/stock', async (_req, res) => {
  const store = await centralStore();
  const bags = await StockLocation.find({ kind: 'BAG' }).populate('nurseId', 'name status').lean();
  const [rows, items, alerts] = await Promise.all([balances({ locationIds: [store._id, ...bags.map((b) => b._id)] }), KitItem.find().select('name unit').lean(), kitAlerts()]);
  const itemName = new Map(items.map((i) => [String(i._id), i]));
  const at = (locId) => rows.filter((r) => String(r.locationId) === String(locId)).map((r) => ({ ...r, item: itemName.get(String(r.itemId))?.name, unit: itemName.get(String(r.itemId))?.unit }));
  res.json({
    store: { _id: store._id, name: store.name, lines: at(store._id).sort((a, b) => (a.item || '').localeCompare(b.item || '')) },
    bags: bags.map((b) => {
      const lines = at(b._id);
      return { _id: b._id, nurse: b.nurseId, name: b.name, items: new Set(lines.map((l) => String(l.itemId))).size, units: Math.round(lines.reduce((s, l) => s + l.qty, 0) * 1000) / 1000 };
    }),
    alerts,
  });
});

router.get('/kits/bags/:id', validate({ params: idParam }), async (req, res) => {
  res.json(await bagView(req.params.id)); // id = nurse id
});

router.post(
  '/kits/receive',
  validate({ body: z.object({ itemId: objectId, qty: z.number().min(0.001).max(1_000_000), batch: z.string().trim().max(60).optional(), expiresAt: z.coerce.date().optional(), unitCostPaise: z.number().int().min(0).max(100_000_000).optional(), reason: z.string().trim().max(300).optional() }) }),
  async (req, res) => {
    const m = await receive({ ...req.body, by: req.user._id });
    await audit(req, 'KIT_RECEIVE', 'StockMovement', m._id, undefined, { itemId: String(m.itemId), qty: m.qty });
    res.status(201).json({ movement: m });
  },
);

const transferBody = z.object({ nurseId: objectId, lines: z.array(z.object({ itemId: objectId, qty: z.number().min(0.001).max(100000) })).min(1).max(60), reason: z.string().trim().max(300).optional(), requestId: objectId.optional() });
for (const [path, type] of [['issue', 'ISSUE'], ['return', 'RETURN']]) {
  router.post(`/kits/${path}`, validate({ body: transferBody }), async (req, res) => {
    const nurse = await User.findOne({ _id: req.body.nurseId, role: 'NURSE' }).select('_id name').lean();
    if (!nurse) throw notFound('Nurse not found');
    const moves = await transfer({ type, nurseId: nurse._id, lines: req.body.lines, by: req.user._id, reason: req.body.reason });
    if (req.body.requestId && type === 'ISSUE') await KitRequest.updateOne({ _id: req.body.requestId, nurseId: nurse._id, status: 'OPEN' }, { $set: { status: 'DONE', doneBy: req.user._id, doneAt: new Date() } });
    await audit(req, type === 'ISSUE' ? 'KIT_ISSUE' : 'KIT_RETURN', 'StockLocation', (await bagOf(nurse._id))._id, undefined, { lines: req.body.lines.length });
    res.status(201).json({ movements: moves.length });
  });
}

router.post(
  '/kits/damage',
  validate({ body: z.object({ locationId: objectId, itemId: objectId, qty: z.number().min(0.001).max(100000), batch: z.string().max(60).nullable().optional(), reason: z.string().trim().min(3).max(300) }) }),
  async (req, res) => {
    if (!(await StockLocation.exists({ _id: req.body.locationId }))) throw notFound('Location not found');
    const moves = await damage({ ...req.body, batch: req.body.batch === undefined ? undefined : req.body.batch || '', by: req.user._id });
    await audit(req, 'KIT_DAMAGE', 'StockLocation', req.body.locationId, undefined, { itemId: req.body.itemId, qty: req.body.qty });
    res.status(201).json({ movements: moves.length });
  },
);

router.get(
  '/kits/movements',
  validate({ query: z.object({ locationId: objectId.optional(), itemId: objectId.optional(), type: z.enum(MOVEMENT_TYPES).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }) }),
  async (req, res) => {
    const q = {};
    if (req.query.locationId) q.$or = [{ fromLocationId: req.query.locationId }, { toLocationId: req.query.locationId }];
    if (req.query.itemId) q.itemId = req.query.itemId;
    if (req.query.type) q.type = req.query.type;
    const data = await StockMovement.find(q).sort({ at: -1 }).limit(req.query.limit).populate('itemId', 'name unit').populate('fromLocationId toLocationId', 'name kind')
      .populate('by', 'name').populate('patientId', 'patientCode').lean();
    res.json({ data });
  },
);

router.get('/kits/counts', validate({ query: z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional() }) }), async (req, res) => {
  const data = await BagCount.find({ status: req.query.status || 'PENDING' }).sort({ createdAt: -1 }).limit(100).populate('nurseId', 'name').populate('lines.itemId', 'name unit').lean();
  res.json({ data });
});

router.post('/kits/counts/:id', validate({ params: idParam, body: z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  const r = await decideCount(req.params.id, req.body.approve, { by: req.user._id, note: req.body.note });
  await audit(req, req.body.approve ? 'BAG_COUNT_APPROVE' : 'BAG_COUNT_REJECT', 'BagCount', r.count._id, undefined, { adjusted: r.adjusted });
  res.json(r);
});

router.get('/kits/requests', validate({ query: z.object({ status: z.enum(['OPEN', 'DONE', 'CANCELLED']).optional() }) }), async (req, res) => {
  const data = await KitRequest.find({ status: req.query.status || 'OPEN' }).sort({ createdAt: 1 }).limit(100).populate('nurseId', 'name').populate('lines.itemId', 'name unit').lean();
  res.json({ data });
});

router.post('/kits/requests/:id/close', validate({ params: idParam, body: z.object({ status: z.enum(['DONE', 'CANCELLED']) }) }), async (req, res) => {
  const r = await KitRequest.findOneAndUpdate({ _id: req.params.id, status: 'OPEN' }, { $set: { status: req.body.status, doneBy: req.user._id, doneAt: new Date() } }, { returnDocument: 'after' });
  if (!r) throw notFound('No open request');
  res.json({ request: r });
});

export default router;
