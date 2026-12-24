import mongoose from 'mongoose';
import { ALL_REQUEST_STATUS } from '../services/bookingStatus.js';

const { Schema } = mongoose;

/**
 * A request submitted on the public website: a home-nursing booking request (9-step wizard),
 * a callback request or a contact message. Staff work these in the admin portal
 * (Website bookings). Assigning a nurse links/creates the Patient and an Assignment so the
 * nurse sees the patient in the mobile app.
 */
export const WEBSITE_REQUEST_TYPES = ['BOOKING', 'CALLBACK', 'CONTACT'];
/** How the request reached us: the full forms, the quick-booking sheet, WhatsApp booking or "call me back". */
export const WEBSITE_REQUEST_CHANNELS = ['WEB_FORM', 'QUICK_BOOK', 'WHATSAPP', 'CALL_ME'];
export const WEBSITE_REQUEST_STATUS = ALL_REQUEST_STATUS;

const lineSchema = new Schema({ ruleId: String, code: String, label: String, group: String, amount: Number, detail: String }, { _id: false });

const websiteRequestSchema = new Schema(
  {
    reference: { type: String, required: true, unique: true }, // e.g. WR-7KQ2M9XH (unguessable; used with phone to track)
    type: { type: String, enum: WEBSITE_REQUEST_TYPES, required: true, index: true },
    channel: { type: String, enum: WEBSITE_REQUEST_CHANNELS, default: 'WEB_FORM', index: true },
    status: { type: String, enum: WEBSITE_REQUEST_STATUS, required: true, index: true },
    contact: {
      name: { type: String, required: true },
      phone: { type: String, required: true, index: true }, // 10-digit Indian mobile
      alternatePhone: String,
      email: String,
      relationship: String,
      preferredContact: { type: String, enum: ['CALL', 'WHATSAPP', 'EMAIL'], default: 'CALL' },
      whatsappUpdates: { type: Boolean, default: false },
    },
    // Patient details (BOOKING only) – admins only, never in notifications
    patient: {
      name: String,
      age: Number,
      gender: String,
      condition: String,
      mobility: String,
      medicalNeeds: [String],
      hospitalDischarge: Boolean,
      doctorInstructions: String,
      languages: [String],
    },
    serviceId: { type: Schema.Types.ObjectId, ref: 'CareService', index: true },
    serviceName: String, // snapshot
    cityId: { type: Schema.Types.ObjectId, ref: 'City', index: true },
    localityId: { type: Schema.Types.ObjectId, ref: 'Locality' },
    location: { city: String, area: String, pincode: String, address: String, landmark: String },
    requirements: {
      nurseGender: String,
      qualification: String,
      minExperienceYears: Number,
      languages: [String],
      liveIn: Boolean,
      specialSkills: [String],
    },
    packageId: { type: Schema.Types.ObjectId, ref: 'PricingPackage' },
    packageName: String,
    durationType: String,
    units: Number,
    addonCodes: [String],
    promoCode: String,
    schedule: { startDate: String, endDate: String, preferredTime: String, shiftType: String, visits: Number, frequency: String },
    preferences: { notes: String },
    // Price breakdown computed by the server at submission – never changes with later pricing edits
    pricing: {
      isCustomQuote: Boolean,
      customQuoteReasons: [String],
      unitPrice: Number,
      units: Number,
      lines: [lineSchema],
      baseServicePrice: Number,
      durationPrice: Number,
      locationAdjustment: Number,
      additionalCharges: Number,
      discount: Number,
      taxableAmount: Number,
      taxes: Number,
      total: Number,
      appliedPromoCode: String,
      conditions: [String],
      computedAt: Date,
      currency: { type: String, default: 'INR' },
    },
    subject: String,
    message: String,
    sourcePage: String,
    consent: { at: Date, ip: String, terms: Boolean, privacy: Boolean, contact: Boolean },
    notes: [{ text: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: { type: Date, default: Date.now } }],
    history: [
      {
        status: String,
        from: String,
        note: String,
        reason: String,
        by: { type: Schema.Types.ObjectId, ref: 'User' },
        at: { type: Date, default: Date.now },
      },
    ],
    cancelReason: String,
    // Changes the family asked for from their account (a coordinator reviews and applies them)
    customerRequests: [
      {
        kind: { type: String, enum: ['RESCHEDULE', 'CANCEL'], required: true },
        startDate: String,
        preferredTime: String,
        note: String,
        status: { type: String, enum: ['OPEN', 'DONE', 'DECLINED'], default: 'OPEN' },
        at: { type: Date, default: Date.now },
        resolvedAt: Date,
        resolvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      },
    ],
    // Online payment requested by a coordinator (amount in rupees). Payments themselves are WebsitePayment documents.
    payment: {
      amountDue: Number,
      purpose: { type: String, enum: ['ADVANCE', 'FULL', 'BALANCE'] },
      note: String,
      requestedAt: Date,
      requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      amountPaid: { type: Number, default: 0 },
      status: { type: String, enum: ['NONE', 'DUE', 'PAID'], default: 'NONE' },
      paidAt: Date,
    },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User' }, // coordinator handling the request
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', index: true }, // assigned care professional
    assignmentId: { type: Schema.Types.ObjectId, ref: 'Assignment' },
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient' },
    anonymisedAt: Date, // contact details removed (Rules → Privacy)
  },
  { timestamps: true },
);
websiteRequestSchema.index({ createdAt: -1 });
websiteRequestSchema.index({ reference: 1, 'contact.phone': 1 });
websiteRequestSchema.index({ type: 1, status: 1, createdAt: -1 });

export const WebsiteRequest = mongoose.model('WebsiteRequest', websiteRequestSchema);
