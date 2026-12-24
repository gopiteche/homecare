import mongoose from 'mongoose';
import { VISIT_STATUS } from '../utils/constants.js';

const { Schema } = mongoose;

const serviceCategorySchema = new Schema(
  { name: { type: String, required: true, unique: true }, description: String, active: { type: Boolean, default: true } },
  { timestamps: true },
);
export const ServiceCategory = mongoose.model('ServiceCategory', serviceCategorySchema);

const careServiceSchema = new Schema(
  {
    categoryId: { type: Schema.Types.ObjectId, ref: 'ServiceCategory', required: true },
    name: { type: String, required: true },
    description: String,
    defaultDurationMinutes: { type: Number, default: 60 },
    price: { type: Number, required: true, min: 0 }, // in minor units? kept as decimal currency amount
    currency: { type: String, default: 'INR' },
    taxPercent: { type: Number, default: 0 },
    requiresNurseSkill: [String],
    active: { type: Boolean, default: true },
    // Public-website presentation (CareNest). Hidden from the website when website.show is false.
    website: {
      show: { type: Boolean, default: true },
      slug: { type: String, lowercase: true, trim: true, match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ },
      shortDescription: String,
      longDescription: String,
      imageId: { type: Schema.Types.ObjectId, ref: 'MediaAsset' },
      imageAlt: String,
      icon: String,
      benefits: [String],
      inclusions: [String],
      exclusions: [String],
      idealFor: [String],
      // Questions families ask about this service (shown on the service page and its city pages)
      faqs: [{ q: String, a: String, _id: false }],
      cityIds: [{ type: Schema.Types.ObjectId, ref: 'City' }], // empty = every active city
      order: { type: Number, default: 0 },
      featured: { type: Boolean, default: false },
      seoTitle: String,
      seoDescription: String,
    },
  },
  { timestamps: true },
);
careServiceSchema.index({ 'website.slug': 1 }, { unique: true, partialFilterExpression: { 'website.slug': { $type: 'string' } } });
export const CareService = mongoose.model('CareService', careServiceSchema);

const carePlanSchema = new Schema(
  {
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    title: { type: String, required: true },
    goals: [{ description: String, targetDate: Date, achieved: { type: Boolean, default: false } }],
    interventions: [{ description: String, frequency: String }],
    services: [{ serviceId: { type: Schema.Types.ObjectId, ref: 'CareService' }, frequency: String, durationMinutes: Number }],
    precautions: [String],
    // Repeating visits. The planner turns each line into visits a few weeks ahead (Settings → Scheduling).
    schedule: [
      {
        serviceId: { type: Schema.Types.ObjectId, ref: 'CareService' },
        daysOfWeek: [{ type: Number, min: 0, max: 6 }], // 0 = Sunday, India time
        time: { type: String, match: /^([01]\d|2[0-3]):[0-5]\d$/ }, // IST start, "09:30"
        durationMinutes: { type: Number, min: 15, max: 1440 },
        nurseId: { type: Schema.Types.ObjectId, ref: 'User' }, // preferred nurse; empty = primary nurse
        skills: [String],
        active: { type: Boolean, default: true },
      },
    ],
    startDate: Date,
    endDate: Date,
    status: { type: String, enum: ['DRAFT', 'ACTIVE', 'ON_HOLD', 'COMPLETED'], default: 'ACTIVE' },
    visibleToPatient: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const CarePlan = mongoose.model('CarePlan', carePlanSchema);

const vitalsSchema = new Schema(
  {
    systolic: { type: Number, min: 40, max: 300 },
    diastolic: { type: Number, min: 20, max: 200 },
    temperatureC: { type: Number, min: 30, max: 45 },
    pulse: { type: Number, min: 20, max: 250 },
    respiratoryRate: { type: Number, min: 4, max: 80 },
    spo2: { type: Number, min: 50, max: 100 },
    bloodGlucose: { type: Number, min: 10, max: 900 }, // mg/dL
    glucoseContext: { type: String, enum: ['FASTING', 'RANDOM', 'POST_PRANDIAL'] },
    painScore: { type: Number, min: 0, max: 10 },
    weightKg: Number,
    recordedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const assessmentSchema = new Schema(
  {
    isDraft: { type: Boolean, default: true },
    vitals: vitalsSchema,
    symptoms: [String],
    observations: String,
    consciousness: { type: String, enum: ['ALERT', 'VOICE', 'PAIN', 'UNRESPONSIVE'] },
    nursingNotes: String, // internal: never shown to patient/family
    activities: [{ name: String, done: Boolean, note: String, at: Date }],
    medicationAdministration: [
      {
        medication: String,
        dose: String,
        route: String,
        scheduledTime: String,
        administeredAt: Date,
        status: { type: String, enum: ['GIVEN', 'REFUSED', 'HELD', 'NOT_AVAILABLE'] },
        reason: String,
      },
    ],
    // Daily case sheet (long shifts): further vitals rounds, fluid balance and the handover note
    vitalsLog: [vitalsSchema], // readings after the first; the first stays in `vitals`
    intakeOutput: {
      oralMl: { type: Number, min: 0, max: 20000 },
      ivMl: { type: Number, min: 0, max: 20000 },
      feedMl: { type: Number, min: 0, max: 20000 }, // tube feeds
      urineMl: { type: Number, min: 0, max: 20000 },
      drainMl: { type: Number, min: 0, max: 20000 },
      stools: { type: Number, min: 0, max: 30 },
      vomitEpisodes: { type: Number, min: 0, max: 30 },
    },
    handoverNote: String, // for the next nurse on the care team; never shown to patient/family
    updatedAt: Date,
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: false },
);

/**
 * Check-in / check-out stamp. `at` is server time for live check-ins; for a check-in made
 * offline it is the phone's time corrected by the clock difference measured at sync
 * (`source: 'OFFLINE'`, `deviceAt` keeps the raw phone time).
 */
const stampSchema = new Schema(
  {
    at: Date,
    geo: { lat: Number, lng: Number, accuracy: Number },
    distanceMeters: Number,
    outsideReason: String, // the nurse's reason when outside the check-in distance
    selfieFileId: { type: Schema.Types.ObjectId, ref: 'FileObject' },
    source: { type: String, enum: ['ONLINE', 'OFFLINE', 'AUTO', 'CORRECTION'] },
    deviceAt: Date,
    deviceId: String,
    flags: [String], // integrity flag types raised at this stamp
  },
  { _id: false },
);

const visitSchema = new Schema(
  {
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    serviceId: { type: Schema.Types.ObjectId, ref: 'CareService' },
    carePlanId: { type: Schema.Types.ObjectId, ref: 'CarePlan' },
    seriesId: { type: String, index: true }, // shared by visits generated from one recurrence rule
    source: { type: String, enum: ['MANUAL', 'CARE_PLAN', 'REPLACEMENT'], default: 'MANUAL' },
    // Care-plan visits: planId:lineId:YYYY-MM-DD, so the planner never makes the same visit twice
    slotKey: String,
    slotSig: String, // the plan line as it was when this visit was made (time, length, nurse, service)
    manualOverride: { type: Boolean, default: false }, // moved by hand: the planner leaves it alone
    scheduledStart: { type: Date, required: true, index: true },
    scheduledEnd: { type: Date, required: true },
    status: { type: String, enum: Object.values(VISIT_STATUS), default: VISIT_STATUS.SCHEDULED, index: true },
    verification: { patientVerified: Boolean, method: String, verifiedAt: Date },
    checkIn: stampSchema,
    checkOut: stampSchema,
    // Medical kit used in this visit (draft while the visit runs; stock moves at check-out)
    kitUsage: [{ itemId: { type: Schema.Types.ObjectId, ref: 'KitItem' }, name: String, unit: String, qty: Number, expected: Number, _id: false }],
    kitOveruse: { type: Boolean, default: false },
    kitPostedAt: Date, // USE movements written
    assessment: assessmentSchema,
    adviceActions: [{ consultationId: { type: Schema.Types.ObjectId, ref: 'Consultation' }, action: String, at: Date }],
    summary: String, // patient-facing visit summary written at checkout
    summaryApproved: { type: Boolean, default: false },
    cancellation: { reason: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date },
    billed: { type: Boolean, default: false },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'PayrollRun' }, // counted for incentive in this locked run
    // Automatic reminders already sent for this visit (so each goes out once)
    alerts: { lateAt: Date, checkoutReminderAt: Date, nurseReminderAt: Date, familyReminderAt: Date },
    // Patient or family rating after the visit (visible to admins; the nurse sees only averages)
    feedback: {
      rating: { type: Number, min: 1, max: 5 },
      comment: { type: String, maxlength: 500 },
      at: Date,
      by: { type: Schema.Types.ObjectId, ref: 'User' },
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
visitSchema.index({ nurseId: 1, scheduledStart: 1 });
visitSchema.index({ status: 1, scheduledStart: 1 });
visitSchema.index({ slotKey: 1 }, { unique: true, partialFilterExpression: { slotKey: { $type: 'string' } } });
visitSchema.index({ carePlanId: 1, scheduledStart: 1 });

export const Visit = mongoose.model('Visit', visitSchema);
