import mongoose from 'mongoose';
import { CONSULT_MODE, CONSULT_STATUS, CONSULT_TYPE, URGENCY, ADVICE_STATUS } from '../utils/constants.js';

const { Schema } = mongoose;

const consultationSchema = new Schema(
  {
    consultationNo: { type: String, unique: true, required: true },
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    mode: { type: String, enum: Object.values(CONSULT_MODE), default: CONSULT_MODE.ON_DEMAND, index: true },
    // Nurse at the bedside (on-demand requests; optional attending nurse for bookings).
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', index: true, required() { return this.mode !== CONSULT_MODE.SCHEDULED; } },
    // The non-doctor participant who joins the call (nurse on-demand; patient or nurse for bookings).
    callerId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    visitId: { type: Schema.Types.ObjectId, ref: 'Visit' },
    doctorId: { type: Schema.Types.ObjectId, ref: 'User', index: true }, // doctor currently routed / accepted
    requestedDoctorId: { type: Schema.Types.ObjectId, ref: 'User' }, // nurse's explicit choice, if any
    parentConsultationId: { type: Schema.Types.ObjectId, ref: 'Consultation' }, // follow-up chain
    reason: { type: String, required: true },
    urgency: { type: String, enum: Object.values(URGENCY), required: true },
    consultType: { type: String, enum: Object.values(CONSULT_TYPE), default: CONSULT_TYPE.VIDEO },
    /* ---- scheduled appointments ---- */
    bookingRef: { type: String, unique: true, sparse: true }, // short, shareable reference, e.g. BK-7F3K9Q
    scheduledStart: { type: Date, index: true },
    scheduledEnd: Date,
    durationMinutes: Number,
    bookedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    bookedAt: Date,
    fee: Number,
    currency: { type: String, default: 'INR' },
    payment: {
      status: { type: String, enum: ['NOT_REQUIRED', 'PENDING', 'PAID', 'WAIVED', 'REFUNDED'], default: 'NOT_REQUIRED' },
      method: { type: String, enum: ['PAY_LATER', 'CASH', 'CARD', 'UPI', 'ONLINE', 'INSURANCE', 'WAIVER'] },
      reference: String,
      paidAt: Date,
      recordedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    },
    cancellation: { by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date, reason: String },
    reschedules: [{ from: Date, to: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date, reason: String }],
    reminderSentAt: Date,
    when: { type: Date, default: Date.now, index: true }, // sort/filter key: scheduled start, or request time
    feedback: { rating: { type: Number, min: 1, max: 5 }, comment: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date },
    /* ---- in-call extras ---- */
    recordings: [
      {
        requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        consentedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        startedAt: Date,
        stoppedAt: Date,
        fileId: { type: Schema.Types.ObjectId, ref: 'FileObject' },
      },
    ],
    observationsSnapshot: {
      vitals: Schema.Types.Mixed,
      symptoms: [String],
      observations: String,
    },
    status: { type: String, enum: Object.values(CONSULT_STATUS), default: CONSULT_STATUS.REQUESTED, index: true },
    roomId: { type: String, required: true, unique: true, select: false }, // never sent to non-participants
    routing: [
      {
        doctorId: { type: Schema.Types.ObjectId, ref: 'User' },
        offeredAt: Date,
        outcome: { type: String, enum: ['PENDING', 'ACCEPTED', 'DECLINED', 'NO_ANSWER', 'CANCELLED'] },
        respondedAt: Date,
        declineReason: String,
      },
    ],
    ringExpiresAt: Date,
    requestedAt: { type: Date, default: Date.now },
    acceptedAt: Date,
    startedAt: Date, // media connected
    endedAt: Date,
    durationSeconds: Number,
    audioOnly: { type: Boolean, default: false },
    endedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    failureReason: String,
    reconnects: { type: Number, default: 0 },
    adviceId: { type: Schema.Types.ObjectId, ref: 'DoctorAdvice' },
    consent: {
      obtained: Boolean,
      method: { type: String, enum: ['VERBAL', 'WRITTEN', 'IN_APP'] },
      recordedAt: Date,
      recordedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    },
  },
  { timestamps: true },
);
// At most one open consultation per nurse+patient at a time (enforced in service + this partial index)
consultationSchema.index(
  { nurseId: 1, patientId: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ['REQUESTED', 'ACCEPTED', 'IN_CALL'] } }, name: 'one_open_consult' },
);

// A doctor cannot hold two bookings starting at the same moment (race-safe guard; overlaps are checked in the service).
consultationSchema.index(
  { doctorId: 1, scheduledStart: 1 },
  { unique: true, partialFilterExpression: { status: 'SCHEDULED' }, name: 'one_booking_per_slot' },
);

/** Every user who takes part in the call or booking. */
consultationSchema.methods.participantIds = function participantIds() {
  return [this.callerId, this.nurseId, this.doctorId].filter(Boolean).map(String);
};
/** The side that creates WebRTC offers (never the doctor). */
consultationSchema.methods.offererId = function offererId() {
  return String(this.callerId || this.nurseId);
};

export const Consultation = mongoose.model('Consultation', consultationSchema);

/** In-call chat and shared files. Kept with the consultation for the clinical record. */
const consultMessageSchema = new Schema(
  {
    consultationId: { type: Schema.Types.ObjectId, ref: 'Consultation', required: true, index: true },
    senderId: { type: Schema.Types.ObjectId, ref: 'User' },
    kind: { type: String, enum: ['TEXT', 'FILE', 'SYSTEM'], default: 'TEXT' },
    text: { type: String, maxlength: 2000 },
    fileId: { type: Schema.Types.ObjectId, ref: 'FileObject' },
  },
  { timestamps: true },
);
export const ConsultMessage = mongoose.model('ConsultMessage', consultMessageSchema);

const prescriptionItemSchema = new Schema(
  {
    medication: { type: String, required: true },
    strength: String,
    dose: String,
    route: String,
    frequency: String,
    durationDays: Number,
    instructions: String,
  },
  { _id: false },
);

const adviceContentSchema = new Schema(
  {
    clinicalAssessment: String,
    provisionalDiagnosis: String,
    advice: String,
    nursingInstructions: String,
    prescriptions: [prescriptionItemSchema],
    followUp: { required: Boolean, inHours: Number, instructions: String },
    escalation: { required: Boolean, instructions: String }, // e.g. transfer to hospital
    patientSummary: String, // plain-language text that may be shared with patient/family
  },
  { _id: false },
);

const doctorAdviceSchema = new Schema(
  {
    consultationId: { type: Schema.Types.ObjectId, ref: 'Consultation', required: true, unique: true },
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    doctorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    content: adviceContentSchema,
    status: { type: String, enum: Object.values(ADVICE_STATUS), default: ADVICE_STATUS.DRAFT },
    version: { type: Number, default: 1 },
    signedAt: Date,
    signatureHash: String, // sha256 of canonical content + doctor + time: tamper evidence
    amendments: [
      {
        version: Number,
        amendedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        amendedAt: Date,
        reason: String,
        previousContent: adviceContentSchema,
        previousSignatureHash: String,
      },
    ],
    acknowledgement: { by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date, nurseActions: String },
    patientSummaryApproved: { type: Boolean, default: false },
  },
  { timestamps: true },
);

export const DoctorAdvice = mongoose.model('DoctorAdvice', doctorAdviceSchema);
