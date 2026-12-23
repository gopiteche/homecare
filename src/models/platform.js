import mongoose from 'mongoose';

const { Schema } = mongoose;

/**
 * Operational rules, one document per group (see rules/registry.js). `version` goes up by one
 * on every change; the full value of each version is kept in RuleVersion, so a payroll run or
 * report can say exactly which rules it used.
 */
const ruleSetSchema = new Schema(
  {
    group: { type: String, required: true, unique: true },
    value: { type: Schema.Types.Mixed, required: true },
    version: { type: Number, required: true, min: 1 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, minimize: false },
);
export const RuleSet = mongoose.model('RuleSet', ruleSetSchema);

const ruleVersionSchema = new Schema(
  {
    group: { type: String, required: true },
    version: { type: Number, required: true },
    value: { type: Schema.Types.Mixed, required: true },
    changedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    note: { type: String, maxlength: 300 },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false },
);
ruleVersionSchema.index({ group: 1, version: 1 }, { unique: true });
export const RuleVersion = mongoose.model('RuleVersion', ruleVersionSchema);

/**
 * Staff phones. A phone is registered the first time a nurse or admin signs in on it.
 * New phones are PENDING (flagged for the office) but keep working; only BLOCKED stops sign-in.
 */
export const DEVICE_STATUS = { PENDING: 'PENDING', APPROVED: 'APPROVED', BLOCKED: 'BLOCKED' };
const deviceSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    deviceId: { type: String, required: true, maxlength: 128 },
    deviceName: { type: String, maxlength: 128 },
    platform: { type: String, enum: ['ios', 'android', 'web'] },
    status: { type: String, enum: Object.values(DEVICE_STATUS), default: DEVICE_STATUS.PENDING, index: true },
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now },
    lastIp: String,
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    note: { type: String, maxlength: 300 },
  },
  { timestamps: false },
);
deviceSchema.index({ userId: 1, deviceId: 1 }, { unique: true });
export const Device = mongoose.model('Device', deviceSchema);
