/**
 * Phase 5: health alerts (vitals outside the patient's limits) and the log that makes each
 * medicine reminder go out once.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;

/**
 * One alert per visit: readings outside the patient's limits, as the nurse saved them. Admins
 * and the patient's doctor are told (the message itself has no readings). Never a diagnosis.
 */
const healthAlertSchema = new Schema(
  {
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    visitId: { type: Schema.Types.ObjectId, ref: 'Visit', required: true },
    nurseId: { type: Schema.Types.ObjectId, ref: 'User' },
    readings: [{ key: String, value: Number, min: Number, max: Number, at: Date, _id: false }],
    status: { type: String, enum: ['OPEN', 'ACKNOWLEDGED'], default: 'OPEN', index: true },
    acknowledgedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    acknowledgedAt: Date,
    note: { type: String, maxlength: 500 },
    notifiedAt: Date,
  },
  { timestamps: true },
);
healthAlertSchema.index({ visitId: 1 }, { unique: true });
export const HealthAlert = mongoose.model('HealthAlert', healthAlertSchema);

/** key = patientId:YYYY-MM-DD:HH:MM — a medicine reminder for that time was sent. */
const reminderLogSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    kind: { type: String, enum: ['MEDICINE'], required: true },
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient' },
    sentTo: Number,
  },
  { timestamps: true },
);
reminderLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 86400 });
export const ReminderLog = mongoose.model('ReminderLog', reminderLogSchema);
