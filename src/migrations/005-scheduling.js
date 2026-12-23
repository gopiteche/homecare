/**
 * Phase 2 scheduling: indexes and database validation for holidays, shifts and "visit needs a
 * nurse", the unique care-plan slot key on visits, and existing visits marked as made by hand.
 * Safe to run again: indexes are created if missing, the source backfill only touches visits
 * that have no source yet.
 */
import { Holiday, Shift, Visit, VisitNeed } from '../models/index.js';

const HHMM = '^([01][0-9]|2[0-3]):[0-5][0-9]$';
const VALIDATORS = {
  holidays: {
    bsonType: 'object',
    required: ['date', 'name'],
    properties: { date: { bsonType: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' }, name: { bsonType: 'string', minLength: 1, maxLength: 120 }, optional: { bsonType: 'bool' } },
  },
  shifts: {
    bsonType: 'object',
    required: ['name', 'start', 'end'],
    properties: { name: { bsonType: 'string', minLength: 1 }, start: { bsonType: 'string', pattern: HHMM }, end: { bsonType: 'string', pattern: HHMM }, breakMinutes: { bsonType: ['int', 'long', 'double'], minimum: 0, maximum: 240 } },
  },
  visitneeds: {
    bsonType: 'object',
    required: ['patientId', 'scheduledStart', 'scheduledEnd', 'reason', 'status'],
    properties: {
      patientId: { bsonType: 'objectId' },
      scheduledStart: { bsonType: 'date' },
      scheduledEnd: { bsonType: 'date' },
      status: { enum: ['OPEN', 'FILLED', 'CANCELLED'] },
      reason: { enum: ['NO_NURSE_ASSIGNED', 'NURSE_ON_LEAVE', 'NURSE_WEEKLY_OFF', 'OUTSIDE_SHIFT', 'NURSE_BUSY', 'NURSE_FULL', 'NURSE_INACTIVE'] },
    },
  },
};

export default {
  id: '005-scheduling',
  description: 'Holidays, shifts, visits that need a nurse, and care-plan slot keys on visits',
  async up(conn) {
    const existing = new Set((await conn.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const [name, schema] of Object.entries(VALIDATORS)) {
      const opts = { validator: { $jsonSchema: schema }, validationLevel: 'moderate', validationAction: 'error' };
      if (existing.has(name)) await conn.db.command({ collMod: name, ...opts });
      else {
        try {
          await conn.db.createCollection(name, opts);
        } catch (err) {
          // The app may create the collection itself (Mongoose autoCreate) while this runs.
          if (err?.code !== 48) throw err;
          await conn.db.command({ collMod: name, ...opts });
        }
      }
    }
    for (const model of [Holiday, Shift, VisitNeed, Visit]) await model.createIndexes();
    const backfill = await Visit.updateMany({ source: { $exists: false } }, { $set: { source: 'MANUAL' } });
    return { collections: Object.keys(VALIDATORS), visitsMarkedManual: backfill.modifiedCount };
  },
};
