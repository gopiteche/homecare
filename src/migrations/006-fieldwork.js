/**
 * Phase 3 field work: indexes (including the TTL that deletes old location points), database
 * validation for stock movements and attendance days, the central kit store, and the two new
 * admin actions granted to Admin where the permissions were already saved (a fresh install
 * grants them by default, so existing installs get the same).
 * Safe to run again.
 */
import {
  AttendanceCorrection, AttendanceDay, BagCount, DutySession, IntegrityFlag, KitItem, KitRequest, KitTemplate, LocationPing, RuleSet, RuleVersion,
  SosEvent, StockLocation, StockMovement, SyncOp, Visit,
} from '../models/index.js';
import { centralStore } from '../services/kitService.js';
import { clearRulesCache } from '../rules/service.js';

const NUM = ['int', 'long', 'double', 'decimal'];
const VALIDATORS = {
  stockmovements: {
    bsonType: 'object',
    required: ['type', 'itemId', 'qty', 'by'],
    properties: {
      type: { enum: ['IN', 'ISSUE', 'USE', 'RETURN', 'DAMAGE', 'ADJUST'] },
      itemId: { bsonType: 'objectId' },
      qty: { bsonType: NUM, minimum: 0, exclusiveMinimum: true },
      unitCostPaise: { bsonType: ['int', 'long'], minimum: 0 },
    },
  },
  attendancedays: {
    bsonType: 'object',
    required: ['nurseId', 'date', 'status'],
    properties: {
      nurseId: { bsonType: 'objectId' },
      date: { bsonType: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
      status: { enum: ['PRESENT', 'HALF_DAY', 'LATE', 'ABSENT', 'LEAVE', 'HOLIDAY', 'WEEKLY_OFF', 'OFF'] },
    },
  },
  locationpings: {
    bsonType: 'object',
    required: ['nurseId', 'dutyId', 'at', 'lat', 'lng', 'expiresAt'],
    properties: { lat: { bsonType: NUM, minimum: -90, maximum: 90 }, lng: { bsonType: NUM, minimum: -180, maximum: 180 }, expiresAt: { bsonType: 'date' } },
  },
};
const NEW_ACTIONS = ['attendance.approve', 'kits.manage'];

export default {
  id: '006-fieldwork',
  description: 'Duty and location, SOS, phone checks, attendance days and corrections, medical kits, offline sync',
  async up(conn) {
    const existing = new Set((await conn.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const [name, schema] of Object.entries(VALIDATORS)) {
      const opts = { validator: { $jsonSchema: schema }, validationLevel: 'moderate', validationAction: 'error' };
      if (existing.has(name)) await conn.db.command({ collMod: name, ...opts });
      else {
        try {
          await conn.db.createCollection(name, opts);
        } catch (err) {
          if (err?.code !== 48) throw err;
          await conn.db.command({ collMod: name, ...opts });
        }
      }
    }
    for (const model of [IntegrityFlag, DutySession, LocationPing, SosEvent, AttendanceDay, AttendanceCorrection, SyncOp, KitItem, KitTemplate, StockLocation, StockMovement, BagCount, KitRequest, Visit]) {
      await model.createIndexes();
    }
    await centralStore();

    let granted = [];
    const perms = await RuleSet.findOne({ group: 'permissions' });
    if (perms && Array.isArray(perms.value?.ADMIN)) {
      granted = NEW_ACTIONS.filter((a) => !perms.value.ADMIN.includes(a));
      if (granted.length) {
        const value = { ...perms.value, ADMIN: [...perms.value.ADMIN, ...granted].sort() };
        const doc = await RuleSet.findOneAndUpdate({ _id: perms._id, version: perms.version }, { $set: { value }, $inc: { version: 1 } }, { returnDocument: 'after' });
        if (doc) await RuleVersion.create({ group: 'permissions', version: doc.version, value, note: `Migration 006: new actions ${granted.join(', ')}` });
        clearRulesCache();
      }
    }
    return { collections: Object.keys(VALIDATORS), grantedToAdmin: granted };
  },
};
