/**
 * Database-level checks (MongoDB $jsonSchema) for the platform collections, in addition to the
 * app's own validation: a write that skips the app (or a bug) still cannot store a rule set
 * without a group/version or a phone with an unknown status.
 * validationLevel "moderate": existing documents that do not match are not blocked from updates.
 */
const VALIDATORS = {
  rulesets: {
    bsonType: 'object',
    required: ['group', 'value', 'version'],
    properties: { group: { bsonType: 'string', minLength: 1 }, value: { bsonType: 'object' }, version: { bsonType: ['int', 'long', 'double'], minimum: 1 } },
  },
  ruleversions: {
    bsonType: 'object',
    required: ['group', 'version', 'value'],
    properties: { group: { bsonType: 'string', minLength: 1 }, version: { bsonType: ['int', 'long', 'double'], minimum: 1 }, value: { bsonType: 'object' } },
  },
  devices: {
    bsonType: 'object',
    required: ['userId', 'deviceId', 'status'],
    properties: { userId: { bsonType: 'objectId' }, deviceId: { bsonType: 'string', minLength: 1, maxLength: 128 }, status: { enum: ['PENDING', 'APPROVED', 'BLOCKED'] } },
  },
};

export default {
  id: '004-platform-validators',
  description: 'Add database validation rules for rules and staff phones',
  async up(conn) {
    const existing = new Set((await conn.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const [name, schema] of Object.entries(VALIDATORS)) {
      const opts = { validator: { $jsonSchema: schema }, validationLevel: 'moderate', validationAction: 'error' };
      if (existing.has(name)) await conn.db.command({ collMod: name, ...opts });
      else await conn.db.createCollection(name, opts);
    }
    return { collections: Object.keys(VALIDATORS) };
  },
};
