/**
 * Medical kit stock. Balances are worked out from movements (see models/kits.js); nothing
 * edits a quantity directly. Stock leaves a location first-expiry-first-out (FEFO).
 */
import mongoose from 'mongoose';
import { BagCount, CareService, KitItem, KitRequest, KitTemplate, StockLocation, StockMovement, User, Visit } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { AppError, badRequest, notFound } from '../utils/errors.js';

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const round3 = (n) => Math.round(n * 1000) / 1000;
const name = (u) => [u?.name?.first, u?.name?.last].filter(Boolean).join(' ');

export async function centralStore() {
  return StockLocation.findOneAndUpdate({ kind: 'CENTRAL' }, { $setOnInsert: { kind: 'CENTRAL', name: 'Central store' } }, { upsert: true, returnDocument: 'after' });
}

export async function bagOf(nurseId) {
  const existing = await StockLocation.findOne({ kind: 'BAG', nurseId });
  if (existing) return existing;
  const nurse = await User.findById(nurseId).select('name role').lean();
  if (!nurse || nurse.role !== 'NURSE') throw notFound('Nurse not found');
  try {
    return await StockLocation.create({ kind: 'BAG', nurseId, name: `Bag · ${name(nurse)}` });
  } catch (err) {
    if (err?.code === 11000) return StockLocation.findOne({ kind: 'BAG', nurseId });
    throw err;
  }
}

/**
 * Balances for locations, per item and batch:
 * [{ locationId, itemId, batch, expiresAt, qty }] (qty can be below 0 only on the no-batch
 * line of a bag, when a visit used more than the bag was known to hold).
 */
export async function balances({ locationIds, itemIds } = {}) {
  const loc = locationIds?.map(oid);
  const items = itemIds?.map(oid);
  const side = (field, sign) => [
    { $match: { [field]: loc ? { $in: loc } : { $ne: null }, ...(items ? { itemId: { $in: items } } : {}) } },
    { $group: { _id: { l: `$${field}`, i: '$itemId', b: { $ifNull: ['$batch', ''] } }, qty: { $sum: { $multiply: ['$qty', sign] } }, exp: { $min: '$expiresAt' } } },
  ];
  const [ins, outs] = await Promise.all([StockMovement.aggregate(side('toLocationId', 1)), StockMovement.aggregate(side('fromLocationId', -1))]);
  const map = new Map();
  for (const r of [...ins, ...outs]) {
    const k = `${r._id.l}|${r._id.i}|${r._id.b}`;
    const cur = map.get(k) || { locationId: r._id.l, itemId: r._id.i, batch: r._id.b || null, qty: 0, expiresAt: null };
    cur.qty = round3(cur.qty + r.qty);
    if (r.exp && (!cur.expiresAt || r.exp < cur.expiresAt)) cur.expiresAt = r.exp;
    map.set(k, cur);
  }
  return [...map.values()].filter((r) => r.qty !== 0);
}

/** Total per item at one location: Map(itemId → qty). */
export async function totals(locationId, itemIds) {
  const rows = await balances({ locationIds: [locationId], itemIds });
  const m = new Map();
  for (const r of rows) m.set(String(r.itemId), round3((m.get(String(r.itemId)) || 0) + r.qty));
  return m;
}

const fefo = (rows) => rows.filter((r) => r.qty > 0).sort((a, b) => {
  if (!a.expiresAt && !b.expiresAt) return 0;
  if (!a.expiresAt) return 1;
  if (!b.expiresAt) return -1;
  return a.expiresAt - b.expiresAt;
});

/** Pick batches to take `qty` from a location. `allowShort` puts what is missing on the no-batch line. */
async function pick(locationId, itemId, qty, { allowShort = false } = {}) {
  const rows = fefo(await balances({ locationIds: [locationId], itemIds: [itemId] }));
  const out = [];
  let left = qty;
  for (const r of rows) {
    if (left <= 0) break;
    const take = round3(Math.min(r.qty, left));
    out.push({ batch: r.batch || undefined, expiresAt: r.expiresAt || undefined, qty: take });
    left = round3(left - take);
  }
  if (left > 0) {
    if (!allowShort) {
      const have = round3(qty - left);
      throw new AppError(409, 'NOT_ENOUGH_STOCK', `Only ${have} available here.`, [{ itemId: String(itemId), available: have, wanted: qty }]);
    }
    out.push({ qty: left, short: true });
  }
  return out;
}

async function itemOrThrow(itemId) {
  const item = await KitItem.findById(itemId);
  if (!item) throw notFound('Kit item not found');
  return item;
}

/** Stock arrives at the central store. */
export async function receive({ itemId, qty, batch, expiresAt, unitCostPaise, by, reason }) {
  const item = await itemOrThrow(itemId);
  if (item.trackBatches && !batch) throw badRequest('Enter the batch number for this item');
  const store = await centralStore();
  return StockMovement.create({ type: 'IN', itemId, qty, batch: batch || undefined, expiresAt, toLocationId: store._id, unitCostPaise: unitCostPaise ?? item.unitCostPaise, by, reason });
}

/** Store → bag (ISSUE) or bag → store (RETURN), FEFO. */
export async function transfer({ type, nurseId, lines, by, reason }) {
  const [store, bag] = await Promise.all([centralStore(), bagOf(nurseId)]);
  const from = type === 'ISSUE' ? store : bag;
  const to = type === 'ISSUE' ? bag : store;
  // Check everything first so a refill is all-or-nothing.
  const plan = [];
  for (const l of lines) {
    const item = await itemOrThrow(l.itemId);
    plan.push({ item, parts: await pick(from._id, l.itemId, l.qty) });
  }
  const docs = plan.flatMap(({ item, parts }) => parts.map((p) => ({ type, itemId: item._id, qty: p.qty, batch: p.batch, expiresAt: p.expiresAt, fromLocationId: from._id, toLocationId: to._id, unitCostPaise: item.unitCostPaise, by, reason })));
  return StockMovement.insertMany(docs);
}

/** Out of a location: broken, expired or lost. */
export async function damage({ locationId, itemId, qty, batch, by, reason }) {
  const item = await itemOrThrow(itemId);
  const rows = await balances({ locationIds: [locationId], itemIds: [itemId] });
  const parts = batch !== undefined
    ? (() => {
      const r = rows.find((x) => (x.batch || '') === (batch || ''));
      if (!r || r.qty < qty) throw new AppError(409, 'NOT_ENOUGH_STOCK', `Only ${r?.qty || 0} of that batch here.`);
      return [{ batch: r.batch || undefined, expiresAt: r.expiresAt || undefined, qty }];
    })()
    : await pick(locationId, itemId, qty);
  return StockMovement.insertMany(parts.map((p) => ({ type: 'DAMAGE', itemId, qty: p.qty, batch: p.batch, expiresAt: p.expiresAt, fromLocationId: locationId, unitCostPaise: item.unitCostPaise, by, reason })));
}

/* ------------------------------------------------------------------ visits */

/** The kit template for a service (first active match), with item details. */
export async function templateForService(serviceId) {
  if (!serviceId) return null;
  return KitTemplate.findOne({ serviceIds: serviceId, active: true }).populate('items.itemId', 'name unit active').lean();
}

/** What the nurse should see pre-filled: the template's items, plus what is in the bag. */
export async function visitKitSuggestion(visit) {
  const [tpl, bag] = await Promise.all([templateForService(visit.serviceId?._id || visit.serviceId), bagOf(visit.nurseId?._id || visit.nurseId)]);
  const inBag = await totals(bag._id);
  const lines = (tpl?.items || []).filter((l) => l.itemId?.active !== false && l.itemId).map((l) => ({ itemId: l.itemId._id, name: l.itemId.name, unit: l.itemId.unit, expected: l.qty, inBag: inBag.get(String(l.itemId._id)) || 0 }));
  const extraIds = [...inBag.keys()].filter((id) => !lines.some((l) => String(l.itemId) === id));
  const extras = extraIds.length ? await KitItem.find({ _id: { $in: extraIds }, active: true }).select('name unit').lean() : [];
  return {
    template: tpl ? { _id: tpl._id, name: tpl.name } : null,
    lines,
    otherBagItems: extras.map((i) => ({ itemId: i._id, name: i.name, unit: i.unit, inBag: inBag.get(String(i._id)) })),
    saved: visit.kitUsage || [],
  };
}

/** Save the kit used (while the visit runs). Returns { kitUsage, kitOveruse }. */
export async function usageLines(visit, items) {
  const tpl = await templateForService(visit.serviceId?._id || visit.serviceId);
  const expected = new Map((tpl?.items || []).filter((l) => l.itemId).map((l) => [String(l.itemId._id), l.qty]));
  const ids = items.map((i) => i.itemId);
  const found = await KitItem.find({ _id: { $in: ids } }).select('name unit').lean();
  if (found.length !== new Set(ids.map(String)).size) throw badRequest('Unknown kit item');
  const byId = new Map(found.map((i) => [String(i._id), i]));
  const { overuseAbovePercent } = await getRules('kits');
  let overuse = false;
  const lines = items.filter((i) => i.qty > 0).map((i) => {
    const exp = expected.get(String(i.itemId));
    if (exp !== undefined ? i.qty > exp * (1 + overuseAbovePercent / 100) : tpl) overuse = true; // item not on the list counts as extra
    return { itemId: i.itemId, name: byId.get(String(i.itemId)).name, unit: byId.get(String(i.itemId)).unit, qty: i.qty, expected: exp };
  });
  return { kitUsage: lines, kitOveruse: overuse };
}

/** At check-out: bag → visit USE movements, once per visit. */
export async function postVisitUsage(visitId, by) {
  const visit = await Visit.findOneAndUpdate({ _id: visitId, kitPostedAt: null, 'kitUsage.0': { $exists: true } }, { $set: { kitPostedAt: new Date() } }, { returnDocument: 'after' });
  if (!visit) return 0;
  const bag = await bagOf(visit.nurseId);
  const docs = [];
  for (const l of visit.kitUsage) {
    const item = await KitItem.findById(l.itemId).select('unitCostPaise').lean();
    for (const p of await pick(bag._id, l.itemId, l.qty, { allowShort: true })) {
      docs.push({ type: 'USE', itemId: l.itemId, qty: p.qty, batch: p.batch, expiresAt: p.expiresAt, fromLocationId: bag._id, visitId: visit._id, patientId: visit.patientId, unitCostPaise: item?.unitCostPaise ?? 0, by, reason: p.short ? 'Used more than the bag held' : undefined });
    }
  }
  if (docs.length) await StockMovement.insertMany(docs);
  return docs.length;
}

/* ------------------------------------------------------------------ bag views, counts, requests */

/** A nurse's bag: items with batches, expiry and low-stock marks. */
export async function bagView(nurseId) {
  const [bag, { expiryWarnDays }] = await Promise.all([bagOf(nurseId), getRules('kits')]);
  const rows = await balances({ locationIds: [bag._id] });
  const items = await KitItem.find({ _id: { $in: [...new Set(rows.map((r) => String(r.itemId)))] } }).select('name unit category bagLevel').lean();
  const byId = new Map(items.map((i) => [String(i._id), i]));
  const soon = Date.now() + expiryWarnDays * 86400_000;
  const grouped = new Map();
  for (const r of rows) {
    const k = String(r.itemId);
    const g = grouped.get(k) || { itemId: r.itemId, name: byId.get(k)?.name, unit: byId.get(k)?.unit, category: byId.get(k)?.category, bagLevel: byId.get(k)?.bagLevel || 0, qty: 0, batches: [] };
    g.qty = round3(g.qty + r.qty);
    if (r.qty > 0) g.batches.push({ batch: r.batch, expiresAt: r.expiresAt, qty: r.qty, expired: !!r.expiresAt && r.expiresAt < new Date(), expiringSoon: !!r.expiresAt && r.expiresAt <= soon });
    grouped.set(k, g);
  }
  const list = [...grouped.values()].map((g) => ({ ...g, low: g.qty < g.bagLevel, expired: g.batches.some((b) => b.expired), expiringSoon: g.batches.some((b) => b.expiringSoon && !b.expired) }))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const lastCount = await BagCount.findOne({ locationId: bag._id }).sort({ createdAt: -1 }).select('status createdAt').lean();
  return { bag: { _id: bag._id, name: bag.name }, items: list, lastCount };
}

export async function submitCount(nurseId, lines, note) {
  const bag = await bagOf(nurseId);
  if (await BagCount.exists({ locationId: bag._id, status: 'PENDING' })) throw new AppError(409, 'COUNT_PENDING', 'Your last bag count is still waiting for the office.');
  const have = await totals(bag._id);
  const ids = lines.map((l) => l.itemId);
  if ((await KitItem.countDocuments({ _id: { $in: ids } })) !== new Set(ids.map(String)).size) throw badRequest('Unknown kit item');
  // Items in the bag that the nurse did not list are counted as 0.
  const all = new Map([...have.keys()].map((id) => [id, 0]));
  for (const l of lines) all.set(String(l.itemId), l.counted);
  return BagCount.create({ locationId: bag._id, nurseId, note, lines: [...all.entries()].map(([itemId, counted]) => ({ itemId, counted, expected: have.get(itemId) || 0 })) });
}

/** Approving a count writes an ADJUST movement for every difference. */
export async function decideCount(countId, approve, { by, note }) {
  const count = await BagCount.findOneAndUpdate({ _id: countId, status: 'PENDING' }, { $set: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: by, decidedAt: new Date(), decisionNote: note } }, { returnDocument: 'after' });
  if (!count) throw new AppError(409, 'NOT_PENDING', 'This count was already decided');
  let adjusted = 0;
  if (approve) {
    for (const l of count.lines) {
      const diff = round3(l.counted - l.expected);
      if (!diff) continue;
      const item = await KitItem.findById(l.itemId).select('unitCostPaise').lean();
      const parts = diff < 0 ? await pick(count.locationId, l.itemId, -diff, { allowShort: true }) : [{ qty: diff }];
      await StockMovement.insertMany(parts.map((p) => ({
        type: 'ADJUST', itemId: l.itemId, qty: p.qty, batch: p.batch, expiresAt: p.expiresAt,
        ...(diff < 0 ? { fromLocationId: count.locationId } : { toLocationId: count.locationId }),
        unitCostPaise: item?.unitCostPaise ?? 0, countId: count._id, by, reason: `Bag count ${diff > 0 ? '+' : ''}${diff}`,
      })));
      adjusted += 1;
    }
  }
  return { count, adjusted };
}

/* ------------------------------------------------------------------ office alerts */

/** Low stock, expiry, overuse, counts and requests: for the Needs attention inbox and the Kits page. */
export async function kitAlerts(now = new Date()) {
  const [{ expiryWarnDays, bagCountEveryDays }, store, items] = await Promise.all([getRules('kits'), centralStore(), KitItem.find({ active: true }).select('name unit reorderLevel bagLevel').lean()]);
  const byId = new Map(items.map((i) => [String(i._id), i]));
  const bags = await StockLocation.find({ kind: 'BAG', active: true }).populate('nurseId', 'name status').lean();
  const rows = await balances({ locationIds: [store._id, ...bags.map((b) => b._id)] });
  const locName = new Map([[String(store._id), 'Central store'], ...bags.map((b) => [String(b._id), name(b.nurseId) || b.name])]);
  const sum = new Map();
  for (const r of rows) sum.set(`${r.locationId}|${r.itemId}`, round3((sum.get(`${r.locationId}|${r.itemId}`) || 0) + r.qty));

  const low = [];
  for (const it of items) {
    const q = sum.get(`${store._id}|${it._id}`) || 0;
    if (it.reorderLevel > 0 && q < it.reorderLevel) low.push({ locationId: store._id, where: 'Central store', itemId: it._id, item: it.name, qty: q, level: it.reorderLevel, central: true });
  }
  for (const b of bags) {
    if (b.nurseId?.status && b.nurseId.status !== 'ACTIVE') continue;
    for (const it of items) {
      const q = sum.get(`${b._id}|${it._id}`) || 0;
      if (it.bagLevel > 0 && q < it.bagLevel) low.push({ locationId: b._id, where: locName.get(String(b._id)), nurseId: b.nurseId?._id, itemId: it._id, item: it.name, qty: q, level: it.bagLevel });
    }
  }
  const soon = new Date(now.getTime() + expiryWarnDays * 86400_000);
  const expiring = rows.filter((r) => r.qty > 0 && r.expiresAt && r.expiresAt <= soon && byId.has(String(r.itemId)))
    .map((r) => ({ locationId: r.locationId, where: locName.get(String(r.locationId)), itemId: r.itemId, item: byId.get(String(r.itemId)).name, batch: r.batch, qty: r.qty, expiresAt: r.expiresAt, expired: r.expiresAt < now }))
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const overuse = await Visit.find({ kitOveruse: true, 'checkOut.at': { $gte: new Date(now.getTime() - 7 * 86400_000) } })
    .select('nurseId patientId checkOut.at kitUsage').populate('nurseId', 'name').populate('patientId', 'patientCode').sort({ 'checkOut.at': -1 }).limit(50).lean();
  const counts = await BagCount.find({ status: 'PENDING' }).populate('nurseId', 'name').sort({ createdAt: 1 }).lean();
  const requests = await KitRequest.find({ status: 'OPEN' }).populate('nurseId', 'name').populate('lines.itemId', 'name unit').sort({ createdAt: 1 }).lean();
  // Bags not counted for a while
  const lastCounts = await BagCount.aggregate([{ $match: { status: { $in: ['APPROVED', 'PENDING'] } } }, { $group: { _id: '$locationId', at: { $max: '$createdAt' } } }]);
  const lastBy = new Map(lastCounts.map((c) => [String(c._id), c.at]));
  const countDue = bags.filter((b) => b.nurseId?.status === 'ACTIVE' && (sum.size ? [...sum.keys()].some((k) => k.startsWith(`${b._id}|`)) : false))
    .filter((b) => { const at = lastBy.get(String(b._id)) || b.createdAt; return now - new Date(at) > bagCountEveryDays * 86400_000; })
    .map((b) => ({ locationId: b._id, nurseId: b.nurseId?._id, where: locName.get(String(b._id)), lastCountAt: lastBy.get(String(b._id)) || null }));
  return { low, expiring, overuse, counts, requests, countDue };
}

/** Services list for the template editor. */
export const serviceOptions = () => CareService.find({ active: { $ne: false } }).select('name').sort({ name: 1 }).lean();
