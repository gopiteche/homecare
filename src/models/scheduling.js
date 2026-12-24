import mongoose from 'mongoose';

const { Schema } = mongoose;

/** Company holidays, entered by the office each year (nothing is pre-filled). */
const holidaySchema = new Schema(
  {
    date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // IST day
    name: { type: String, required: true, trim: true, maxlength: 120 },
    optional: { type: Boolean, default: false }, // restricted holiday: nurses may choose to work
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
holidaySchema.index({ date: 1 }, { unique: true });
export const Holiday = mongoose.model('Holiday', holidaySchema);

/** Working hours. A shift that ends before it starts runs past midnight. */
const shiftSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    start: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
    end: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
    breakMinutes: { type: Number, min: 0, max: 240, default: 0 },
    active: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
shiftSchema.index({ name: 1 }, { unique: true });
export const Shift = mongoose.model('Shift', shiftSchema);

export const NEED_REASONS = ['NO_NURSE_ASSIGNED', 'NURSE_ON_LEAVE', 'NURSE_WEEKLY_OFF', 'OUTSIDE_SHIFT', 'NURSE_BUSY', 'NURSE_FULL', 'NURSE_INACTIVE', 'NURSE_ABSENT'];

/** A care-plan visit the planner could not give to a nurse. The office fills it (Schedule page). */
const visitNeedSchema = new Schema(
  {
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    carePlanId: { type: Schema.Types.ObjectId, ref: 'CarePlan' },
    serviceId: { type: Schema.Types.ObjectId, ref: 'CareService' },
    slotKey: String,
    slotSig: String,
    scheduledStart: { type: Date, required: true },
    scheduledEnd: { type: Date, required: true },
    skills: [String],
    preferredNurseId: { type: Schema.Types.ObjectId, ref: 'User' },
    reason: { type: String, enum: NEED_REASONS, required: true },
    status: { type: String, enum: ['OPEN', 'FILLED', 'CANCELLED'], default: 'OPEN', index: true },
    visitId: { type: Schema.Types.ObjectId, ref: 'Visit' },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    note: String,
    // Replacement: an existing visit whose nurse is on leave or away; filling it moves that visit.
    replacesVisitId: { type: Schema.Types.ObjectId, ref: 'Visit' },
    awayNurseId: { type: Schema.Types.ObjectId, ref: 'User' },
    leaveId: { type: Schema.Types.ObjectId, ref: 'LeaveRequest' },
    autoFilled: { type: Boolean, default: false },
    autoTried: Boolean, // automatic mode looked and found nobody in the care team

  },
  { timestamps: true },
);
visitNeedSchema.index({ slotKey: 1 }, { unique: true, partialFilterExpression: { slotKey: { $type: 'string' } } });
visitNeedSchema.index({ status: 1, scheduledStart: 1 });
visitNeedSchema.index({ replacesVisitId: 1 }, { unique: true, partialFilterExpression: { replacesVisitId: { $type: 'objectId' }, status: 'OPEN' } });
export const VisitNeed = mongoose.model('VisitNeed', visitNeedSchema);
