/**
 * Phase 5: health alerts, medicine reminder log, replacement needs (one open need per visit, and
 * the new reason "nurse away" allowed by the database check on visit needs). Safe to run again.
 */
import { HealthAlert, NEED_REASONS, ReminderLog, VisitNeed } from '../models/index.js';

export default {
  id: '008-assist',
  description: 'Health alerts, medicine reminders and replacement needs',
  async up(conn) {
    const validator = {
      $jsonSchema: {
        bsonType: 'object',
        required: ['patientId', 'scheduledStart', 'scheduledEnd', 'reason', 'status'],
        properties: {
          patientId: { bsonType: 'objectId' },
          scheduledStart: { bsonType: 'date' },
          scheduledEnd: { bsonType: 'date' },
          status: { enum: ['OPEN', 'FILLED', 'CANCELLED'] },
          reason: { enum: NEED_REASONS },
          replacesVisitId: { bsonType: 'objectId' },
        },
      },
    };
    const opts = { validator, validationLevel: 'moderate', validationAction: 'error' };
    const exists = (await conn.db.listCollections({ name: 'visitneeds' }, { nameOnly: true }).toArray()).length > 0;
    if (exists) await conn.db.command({ collMod: 'visitneeds', ...opts });
    else await conn.db.createCollection('visitneeds', opts);
    for (const model of [HealthAlert, ReminderLog, VisitNeed]) await model.createIndexes();
    return { collections: ['healthalerts', 'reminderlogs', 'visitneeds'], reasons: NEED_REASONS };
  },
};
