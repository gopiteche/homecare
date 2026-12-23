import mongoose from 'mongoose';
import { ROLE_LIST, ACCOUNT_STATUS } from '../utils/constants.js';

const { Schema } = mongoose;

const documentRefSchema = new Schema(
  {
    kind: { type: String, required: true }, // e.g. REGISTRATION_CERT, DEGREE, ID_PROOF
    fileId: { type: Schema.Types.ObjectId, ref: 'FileObject' },
    status: { type: String, enum: ['PENDING', 'VERIFIED', 'REJECTED'], default: 'PENDING' },
    verifiedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    verifiedAt: Date,
    note: String,
    title: String, // e.g. "Nursing council registration"
    expiresAt: Date, // licences and certificates: reminders 30, 15 and 7 days before
    remindersSent: [{ type: Number }], // thresholds already reminded (30, 15, 7, 0 = expired)
  },
  { _id: true, timestamps: true },
);

const professionalSchema = new Schema(
  {
    registrationNumber: String,
    registrationCouncil: String, // e.g. State Nursing Council / State Medical Council
    registrationValidUntil: Date,
    registrationRemindersSent: [{ type: Number }],
    qualifications: [{ title: String, institution: String, year: Number }],
    specializations: [String],
    yearsOfExperience: Number,
    languages: [String],
    verificationStatus: { type: String, enum: ['UNVERIFIED', 'PENDING', 'VERIFIED', 'REJECTED'], default: 'UNVERIFIED' },
    documents: [documentRefSchema],
    canPrescribe: { type: Boolean, default: false }, // doctors only, set by admin after verification
    consultationFee: Number, // doctors: fee for a booked video consultation (INR)
    bio: String, // short profile shown on the booking screen
  },
  { _id: false },
);

/** Nurse work profile, used by the planner to pick a nurse who is free. */
const workSchema = new Schema(
  {
    skills: [String], // e.g. WOUND_CARE, IV, CATHETER, ICU, ELDER_CARE
    homeGeo: { lat: Number, lng: Number }, // start point for distance; never shown to patients
    maxVisitsPerDay: { type: Number, min: 1, max: 20 }, // empty = Settings → Scheduling
    weeklyOff: { type: [Number], default: undefined }, // 0 = Sunday; empty = Settings → Leave
    shiftId: { type: Schema.Types.ObjectId, ref: 'Shift' },
    joiningDate: Date,
    exitDate: Date,
  },
  { _id: false },
);

const availabilitySchema = new Schema(
  {
    acceptingConsultations: { type: Boolean, default: false },
    weekly: [{ day: { type: Number, min: 0, max: 6 }, start: String, end: String }], // "09:00"
    timeOff: [{ from: Date, to: Date, reason: String }], // leave / conference: no bookable slots
    note: String,
    updatedAt: Date,
  },
  { _id: false },
);

const userSchema = new Schema(
  {
    role: { type: String, enum: ROLE_LIST, required: true, index: true },
    email: { type: String, lowercase: true, trim: true, unique: true, sparse: true },
    mobile: { type: String, trim: true, unique: true, sparse: true },
    passwordHash: { type: String, required: true, select: false },
    status: { type: String, enum: Object.values(ACCOUNT_STATUS), default: ACCOUNT_STATUS.ACTIVE, index: true },
    statusReason: String,
    name: { first: { type: String, required: true }, last: String },
    gender: String,
    dateOfBirth: Date,
    avatarFileId: { type: Schema.Types.ObjectId, ref: 'FileObject' },
    employeeId: String,
    professional: professionalSchema,
    availability: availabilitySchema,
    work: workSchema,
    // Public website profile (nurses). Published only when show && approved; never exposes
    // contact details, registration numbers, documents or patient information.
    publicProfile: {
      show: { type: Boolean, default: false },
      approved: { type: Boolean, default: false },
      displayName: String, // e.g. "Priya S."
      headline: String,
      bio: String,
      qualification: String, // ANM | GNM | BSC_NURSING | ICU_TRAINED_NURSE | CAREGIVER | PHYSIOTHERAPIST
      experienceYears: Number,
      languages: [String],
      skills: [String],
      cityIds: [{ type: Schema.Types.ObjectId, ref: 'City' }],
      serviceIds: [{ type: Schema.Types.ObjectId, ref: 'CareService' }],
      photoId: { type: Schema.Types.ObjectId, ref: 'MediaAsset' },
      availability: { type: String, enum: ['AVAILABLE', 'LIMITED', 'UNAVAILABLE'], default: 'AVAILABLE' },
      approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      approvedAt: Date,
    },
    // Admin sub-role; unset on an ADMIN account means Super Admin (existing admins keep full access)
    adminRole: { type: String, enum: ['SUPER_ADMIN', 'ADMIN', 'BOOKING_COORDINATOR', 'NURSE_MANAGER', 'CONTENT_MANAGER'] },
    mfaEnabled: { type: Boolean, default: false },
    // Screen language for staff apps (English or Tamil).
    preferredLanguage: { type: String, enum: ['en', 'ta'], default: 'en' },
    emailVerified: { type: Boolean, default: false },
    mobileVerified: { type: Boolean, default: false },
    failedLoginCount: { type: Number, default: 0, select: false },
    lockUntil: { type: Date, select: false },
    lastLoginAt: Date,
    passwordChangedAt: Date,
    tokenVersion: { type: Number, default: 0 }, // bump to invalidate every access token
    pushTokens: [{ token: String, platform: String, deviceId: String, updatedAt: Date }],
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

userSchema.virtual('fullName').get(function fullName() {
  return [this.name?.first, this.name?.last].filter(Boolean).join(' ');
});

userSchema.methods.toSafeJSON = function toSafeJSON() {
  const o = this.toObject({ virtuals: true });
  delete o.passwordHash;
  delete o.failedLoginCount;
  delete o.lockUntil;
  delete o.pushTokens;
  delete o.tokenVersion;
  delete o.__v;
  delete o.id;
  return o;
};

export const User = mongoose.model('User', userSchema);
