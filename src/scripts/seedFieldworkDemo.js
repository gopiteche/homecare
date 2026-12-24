/**
 * DEVELOPMENT DEMO DATA ONLY for the field-work screens: demo kit items and a kit list (names
 * end in "(demo)", costs are made-up placeholders, not real prices), stock in the central
 * store with demo batches, stock issued to each seeded nurse's bag, and one demo phone check.
 * `--remove` takes it all out again (stock movements of demo items included).
 * Refuses to run when NODE_ENV=production.
 *
 *   npm run seed:fieldwork-demo
 *   npm run seed:fieldwork-demo -- --remove
 */
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import { BagCount, CareService, IntegrityFlag, KitItem, KitRequest, KitTemplate, StockMovement, User } from '../models/index.js';
import { receive, transfer } from '../services/kitService.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to create demo field-work data in production.');
  process.exit(1);
}

await connectDb(env.MONGODB_URI);
const demoItems = await KitItem.find({ name: /\(demo\)$/ }).select('_id').lean();
const ids = demoItems.map((i) => i._id);
await StockMovement.deleteMany({ itemId: { $in: ids } });
await BagCount.deleteMany({ 'lines.itemId': { $in: ids } });
await KitRequest.deleteMany({ 'lines.itemId': { $in: ids } });
await KitTemplate.deleteMany({ name: /\(demo\)$/ });
await KitItem.deleteMany({ _id: { $in: ids } });
await IntegrityFlag.deleteMany({ 'evidence.demo': true });
console.log('Removed earlier demo field-work data.');

if (!process.argv.includes('--remove')) {
  const admin = await User.findOne({ role: 'ADMIN' }).select('_id').lean();
  const nurses = await User.find({ role: 'NURSE', email: /@homecare\.test$/ }).select('_id').lean();
  const day = 86400_000;
  const items = await KitItem.create([
    { name: 'Sterile gauze pad (demo)', unit: 'piece', category: 'Dressing', unitCostPaise: 800, reorderLevel: 40, bagLevel: 6 },
    { name: 'Normal saline 100 ml (demo)', unit: 'bottle', category: 'Dressing', unitCostPaise: 2500, reorderLevel: 10, bagLevel: 2 },
    { name: 'Examination gloves (demo)', unit: 'pair', category: 'Protection', unitCostPaise: 600, reorderLevel: 60, bagLevel: 10, trackBatches: false },
    { name: 'Glucometer strip (demo)', unit: 'strip', category: 'Monitoring', unitCostPaise: 1200, reorderLevel: 30, bagLevel: 5 },
    { name: 'Crepe bandage (demo)', unit: 'roll', category: 'Dressing', unitCostPaise: 4500, reorderLevel: 5, bagLevel: 1 },
  ]);
  const [gauze, saline, gloves, strip, bandage] = items;
  const services = await CareService.find({ name: { $in: ['Wound dressing', 'Nursing visit (60 min)'] } }).lean();
  const wound = services.find((s) => s.name === 'Wound dressing');
  const visit = services.find((s) => s.name === 'Nursing visit (60 min)');
  if (wound) await KitTemplate.create({ name: 'Dressing kit (demo)', serviceIds: [wound._id], items: [{ itemId: gauze._id, qty: 4 }, { itemId: saline._id, qty: 1 }, { itemId: gloves._id, qty: 2 }, { itemId: bandage._id, qty: 1 }] });
  if (visit) await KitTemplate.create({ name: 'Nursing visit kit (demo)', serviceIds: [visit._id], items: [{ itemId: gloves._id, qty: 1 }, { itemId: strip._id, qty: 1 }] });

  const by = admin._id;
  await receive({ itemId: gauze._id, qty: 120, batch: 'DEMO-G1', expiresAt: new Date(Date.now() + 20 * day), by, reason: 'Demo stock' });
  await receive({ itemId: gauze._id, qty: 200, batch: 'DEMO-G2', expiresAt: new Date(Date.now() + 300 * day), by, reason: 'Demo stock' });
  await receive({ itemId: saline._id, qty: 30, batch: 'DEMO-S1', expiresAt: new Date(Date.now() + 180 * day), by, reason: 'Demo stock' });
  await receive({ itemId: gloves._id, qty: 300, by, reason: 'Demo stock' });
  await receive({ itemId: strip._id, qty: 20, batch: 'DEMO-T1', expiresAt: new Date(Date.now() + 90 * day), by, reason: 'Demo stock (below reorder level on purpose)' });
  await receive({ itemId: bandage._id, qty: 12, batch: 'DEMO-B1', expiresAt: new Date(Date.now() + 400 * day), by, reason: 'Demo stock' });
  for (const n of nurses) {
    await transfer({ type: 'ISSUE', nurseId: n._id, by, reason: 'Demo bag', lines: [
      { itemId: gauze._id, qty: 12 }, { itemId: saline._id, qty: 3 }, { itemId: gloves._id, qty: 20 }, { itemId: strip._id, qty: 4 }, { itemId: bandage._id, qty: 2 },
    ] });
  }
  if (nurses[0]) {
    await IntegrityFlag.create({ userId: nurses[0]._id, deviceId: 'demo-phone', type: 'CLOCK_CHANGED', stage: 'CHECK_IN', evidence: { minutesOff: 12, demo: true } });
  }
  console.log(`Demo kits: ${items.length} items, 2 kit lists, stock in the central store, ${nurses.length} bags filled, 1 demo phone check.`);
}
await disconnectDb();
