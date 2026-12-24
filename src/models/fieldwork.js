/**
 * Phase 3 field work: duty and location sharing, SOS, phone integrity flags, closed attendance
 * days, attendance corrections and the offline sync log.
 *
 * Privacy: nurse location is staff personal data. It is recorded only while the nurse has duty
 * switched on, kept for Rules → Location sharing → keep days (TTL on `expiresAt`), and shown
 * only to admins. Nothing here holds patient medical details.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;
const geo = { lat: Number, lng: Number, accuracy: Number };

/* ------------------------------------------------------------------ integrity flags */

export const FLAG_TYPES = ['MOCK_GPS', 'ROOTED', 'EMULATOR', 'CLOCK_CHANGED', 'UNKNOWN_DEVICE', 'OUTSIDE_GEOFENCE', 'LOW_ACCURACY', 'LATE_SYNC'];
/**
 * A possible problem seen on a nurse's phone or check-in. Never blocks anything by itself:
 * the office reviews it (OK = nothing wrong, ACTION = followed up).
 * Phone-level flags (rooted, mock GPS…) are kept as one OPEN row per nurse, phone and type,
 * with a count, so a rooted phone does not fill the inbox. Visit-level flags (outside the
 * check-in distance) are one row per visit and stage.
 */
const integrityFlagSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    deviceId: { type: String, maxlength: 128 },
    visitId: { type: Schema.Types.ObjectId, ref: 'Visit' },
    stage: { type: String, enum: ['CHECK_IN', 'CHECK_OUT', 'DUTY', 'SYNC'] },
    type: { type: String, enum: FLAG_TYPES, required: true },
    // Numbers and short text only: distance, accuracy, clock difference, reason given. No patient data.
    evidence: { type: Schema.Types.Mixed, default: {} },
    count: { type: Number, default: 1 },
    firstAt: { type: Date, default: Date.now },
    lastAt: { type: Date, default: Date.now },
    status: { type: String, enum: ['OPEN', 'OK', 'ACTION'], default: 'OPEN', index: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    note: { type: String, maxlength: 500 },
  },
  { timestamps: true, minimize: false },
);
integrityFlagSchema.index({ status: 1, lastAt: -1 });
export const IntegrityFlag = mongoose.model('IntegrityFlag', integrityFlagSchema);

/* ------------------------------------------------------------------ duty and location */

/** Duty on → off. Location is shared only inside an open duty session. */
const dutySessionSchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, maxlength: 128 },
    startedAt: { type: Date, required: true },
    endedAt: Date,
    endedBy: { type: String, enum: ['NURSE', 'AUTO', 'ADMIN'] },
    lastPingAt: Date,
    last: geo, // latest position, for the live map
    battery: Number,
  },
  { timestamps: true },
);
dutySessionSchema.index({ nurseId: 1, startedAt: -1 });
// At most one open session per nurse.
dutySessionSchema.index({ nurseId: 1 }, { unique: true, partialFilterExpression: { endedAt: null } });
export const DutySession = mongoose.model('DutySession', dutySessionSchema);

const locationPingSchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    dutyId: { type: Schema.Types.ObjectId, ref: 'DutySession', required: true },
    at: { type: Date, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    accuracy: Number,
    battery: Number,
    mocked: Boolean,
    expiresAt: { type: Date, required: true }, // deleted by MongoDB after this time
  },
  { timestamps: false, versionKey: false },
);
locationPingSchema.index({ nurseId: 1, at: -1 });
locationPingSchema.index({ dutyId: 1, at: 1 });
locationPingSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const LocationPing = mongoose.model('LocationPing', locationPingSchema);

/* ------------------------------------------------------------------ SOS */

const sosEventSchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    visitId: { type: Schema.Types.ObjectId, ref: 'Visit' },
    at: { type: Date, required: true },
    geo,
    trail: [{ at: Date, lat: Number, lng: Number, accuracy: Number, _id: false }],
    status: { type: String, enum: ['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'CANCELLED'], default: 'OPEN', index: true },
    acknowledgedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    acknowledgedAt: Date,
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    resolvedAt: Date,
    note: { type: String, maxlength: 1000 },
  },
  { timestamps: true },
);
export const SosEvent = mongoose.model('SosEvent', sosEventSchema);

/* ------------------------------------------------------------------ attendance */

export const DAY_STATUSES = ['PRESENT', 'HALF_DAY', 'LATE', 'ABSENT', 'LEAVE', 'HOLIDAY', 'WEEKLY_OFF', 'OFF'];
/**
 * One nurse's IST day, written by the nightly close (Rules → Attendance → close time) and
 * written again when a correction for that day is approved. Days not closed yet are worked out
 * live from visits.
 */
const attendanceDaySchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    status: { type: String, enum: DAY_STATUSES, required: true },
    leaveType: String,
    firstIn: Date,
    lastOut: Date,
    workedMinutes: { type: Number, default: 0 }, // first check-in → last check-out
    careMinutes: { type: Number, default: 0 }, // time inside visits
    dutyMinutes: { type: Number, default: 0 }, // duty switched on
    lateMinutes: Number,
    overtimeMinutes: { type: Number, default: 0 },
    visits: { type: Number, default: 0 },
    completed: { type: Number, default: 0 },
    missed: { type: Number, default: 0 },
    autoFixes: [{ visitId: { type: Schema.Types.ObjectId, ref: 'Visit' }, kind: String, detail: String, _id: false }],
    flags: [String], // integrity flag types seen that day
    needsReview: { type: Boolean, default: false },
    reviewReasons: [String],
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
    closedAt: Date,
    rulesVersion: Number,
  },
  { timestamps: true },
);
attendanceDaySchema.index({ nurseId: 1, date: 1 }, { unique: true });
attendanceDaySchema.index({ date: 1, needsReview: 1 });
export const AttendanceDay = mongoose.model('AttendanceDay', attendanceDaySchema);

export const CORRECTION_TYPES = ['MISSED_CHECKOUT', 'MISSED_CHECKIN', 'WRONG_TIME', 'OTHER'];
const attendanceCorrectionSchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    visitId: { type: Schema.Types.ObjectId, ref: 'Visit' },
    type: { type: String, enum: CORRECTION_TYPES, required: true },
    checkInAt: Date,
    checkOutAt: Date,
    reason: { type: String, required: true, maxlength: 500 },
    status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'], default: 'PENDING', index: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    decisionNote: { type: String, maxlength: 500 },
  },
  { timestamps: true },
);
export const AttendanceCorrection = mongoose.model('AttendanceCorrection', attendanceCorrectionSchema);

/* ------------------------------------------------------------------ offline sync */

/**
 * Every change a phone sends from its offline queue carries an opId made on the phone.
 * The unique index means the same change is never applied twice, however often it is resent.
 */
const syncOpSchema = new Schema(
  {
    opId: { type: String, required: true, maxlength: 80 },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, maxlength: 128 },
    type: { type: String, required: true },
    entityId: String,
    payloadHash: String,
    status: { type: String, enum: ['APPLYING', 'APPLIED', 'REJECTED'], default: 'APPLYING' },
    result: { type: Schema.Types.Mixed },
    deviceAt: Date,
    appliedAt: Date,
  },
  { timestamps: true, minimize: false },
);
syncOpSchema.index({ userId: 1, opId: 1 }, { unique: true });
export const SyncOp = mongoose.model('SyncOp', syncOpSchema);
