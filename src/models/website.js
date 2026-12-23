/**
 * Public-website (CareNest) collections: locations, pricing, testimonials, media and the
 * customer-message log. Website booking requests live in WebsiteRequest.js.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;
const slug = { type: String, required: true, lowercase: true, trim: true, match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ };
const sectionSchema = new Schema({ heading: String, body: String }, { _id: false });
const seoSchema = new Schema({ title: String, description: String }, { _id: false });

export const DURATION_TYPES = ['VISIT', 'HOURS_8', 'HOURS_10', 'HOURS_12_DAY', 'HOURS_12_NIGHT', 'HOURS_24', 'WEEKLY', 'MONTHLY'];
export const QUALIFICATIONS = ['CAREGIVER', 'ANM', 'GNM', 'BSC_NURSING', 'ICU_TRAINED_NURSE', 'PHYSIOTHERAPIST'];
export const SHIFT_TYPES = ['DAY', 'NIGHT', 'FULL_DAY'];

/* ---------------- cities ---------------- */
const citySchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { ...slug, unique: true },
    state: { type: String, default: 'Tamil Nadu' },
    isActive: { type: Boolean, default: true, index: true },
    order: { type: Number, default: 0 },
    // Unique local content for the city landing page (no duplicated SEO text)
    heroTitle: String,
    heroSubtitle: String,
    heroImageId: { type: Schema.Types.ObjectId, ref: 'MediaAsset' },
    heroImageAlt: String,
    intro: String,
    sections: [sectionSchema],
    faqs: [{ q: String, a: String, _id: false }],
    // Location-specific contact (falls back to Settings › Website)
    phone: String,
    whatsapp: String,
    email: String,
    address: String,
    seo: seoSchema,
  },
  { timestamps: true },
);
export const City = mongoose.model('City', citySchema);

/* ---------------- localities ---------------- */
const localitySchema = new Schema(
  {
    cityId: { type: Schema.Types.ObjectId, ref: 'City', required: true, index: true },
    name: { type: String, required: true, trim: true },
    slug,
    pincodes: [{ type: String, match: /^[1-9]\d{5}$/ }],
    // Only bookable once an admin confirms coverage
    isServiceable: { type: Boolean, default: false, index: true },
    // Empty = every website service offered in the city
    serviceIds: [{ type: Schema.Types.ObjectId, ref: 'CareService' }],
    note: String,
    order: { type: Number, default: 0 },
    // Approximate centre for the website's coverage map (the map shows serviceable localities only)
    geo: { lat: { type: Number, min: 6, max: 37 }, lng: { type: Number, min: 68, max: 98 } },
  },
  { timestamps: true },
);
localitySchema.index({ cityId: 1, slug: 1 }, { unique: true });
localitySchema.index({ pincodes: 1 });
export const Locality = mongoose.model('Locality', localitySchema);

/* ---------------- pricing packages ---------------- */
const packageSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { ...slug, unique: true },
    description: String,
    durationType: { type: String, enum: DURATION_TYPES, required: true, index: true },
    hoursPerUnit: Number,
    serviceIds: [{ type: Schema.Types.ObjectId, ref: 'CareService' }], // empty = all services
    cityIds: [{ type: Schema.Types.ObjectId, ref: 'City' }], // empty = all cities
    basePrice: { type: Number, min: 0, default: null }, // per unit; null = custom quote
    cityPrices: [{ cityId: { type: Schema.Types.ObjectId, ref: 'City' }, price: { type: Number, min: 0, default: null }, isAvailable: { type: Boolean, default: true }, _id: false }],
    minUnits: { type: Number, min: 1, default: 1 },
    maxUnits: { type: Number, min: 1, default: 60 },
    includes: [String],
    excludes: [String],
    additionalChargesNote: String,
    customQuoteRequired: { type: Boolean, default: false },
    isPopular: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true, index: true },
    isSample: { type: Boolean, default: false }, // development seed data – replace before launch
    order: { type: Number, default: 0 },
  },
  { timestamps: true },
);
export const PricingPackage = mongoose.model('PricingPackage', packageSchema);

/* ---------------- pricing rules ---------------- */
export const RULE_TYPES = ['LOCATION', 'QUALIFICATION', 'EXPERIENCE', 'SHIFT', 'WEEKEND', 'HOLIDAY', 'ADDON', 'TRAVEL', 'DISCOUNT', 'TAX'];
const ruleSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    code: { type: String, trim: true, uppercase: true }, // add-on code or promo code
    type: { type: String, enum: RULE_TYPES, required: true, index: true },
    calc: { type: String, enum: ['PERCENT', 'FLAT'], required: true },
    per: { type: String, enum: ['BOOKING', 'UNIT'], default: 'BOOKING' },
    value: { type: Number, required: true, min: 0 },
    cityIds: [{ type: Schema.Types.ObjectId, ref: 'City' }],
    localityIds: [{ type: Schema.Types.ObjectId, ref: 'Locality' }],
    serviceIds: [{ type: Schema.Types.ObjectId, ref: 'CareService' }],
    packageIds: [{ type: Schema.Types.ObjectId, ref: 'PricingPackage' }],
    durationTypes: [{ type: String, enum: DURATION_TYPES }],
    qualification: { type: String, enum: [...QUALIFICATIONS, null], default: null },
    minExperienceYears: { type: Number, min: 0, default: null },
    shiftType: { type: String, enum: [...SHIFT_TYPES, null], default: null },
    holidays: [String], // YYYY-MM-DD
    isOptional: { type: Boolean, default: false }, // add-on the customer chooses
    description: String,
    forcesCustomQuote: { type: Boolean, default: false },
    validFrom: Date,
    validTo: Date,
    priority: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true, index: true },
    isSample: { type: Boolean, default: false },
  },
  { timestamps: true },
);
export const PricingRule = mongoose.model('PricingRule', ruleSchema);

/* ---------------- testimonials ---------------- */
const testimonialSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    relation: String, // e.g. "Daughter of patient"
    cityId: { type: Schema.Types.ObjectId, ref: 'City', index: true },
    careCategory: String,
    content: { type: String, required: true, maxlength: 1200 },
    rating: { type: Number, min: 1, max: 5 },
    ratingVerified: { type: Boolean, default: false },
    photoId: { type: Schema.Types.ObjectId, ref: 'MediaAsset' },
    // Optional customer video (stored privately; streamed only while published)
    video: {
      filename: String,
      originalName: String,
      mimeType: { type: String, enum: ['video/mp4', 'video/webm'] },
      sizeBytes: Number,
      sha256: String,
      uploadedAt: Date,
    },
    videoLanguage: { type: String, enum: ['ta', 'en', 'other'], default: 'ta' },
    // What is said in the video, for captions-free viewing, screen readers and search
    transcript: { type: String, maxlength: 4000 },
    // Staff checked the video shows no reports, prescriptions, diagnoses or other patients
    videoPrivacyChecked: { type: Boolean, default: false },
    // Written permission from the customer to publish – required before approval
    consentOnFile: { type: Boolean, default: false },
    isApproved: { type: Boolean, default: false, index: true },
    order: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const Testimonial = mongoose.model('Testimonial', testimonialSchema);

/* ---------------- public media (website images) ---------------- */
const mediaSchema = new Schema(
  {
    filename: { type: String, required: true }, // stored file name (id + extension)
    originalName: String,
    mimeType: { type: String, enum: ['image/jpeg', 'image/png', 'image/webp'], required: true },
    sizeBytes: Number,
    width: Number,
    height: Number,
    sha256: { type: String, index: true },
    alt: { type: String, default: '' },
    credit: String, // photographer / licence note
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const MediaAsset = mongoose.model('MediaAsset', mediaSchema);

/* ---------------- customer message log ---------------- */
const messageLogSchema = new Schema(
  {
    websiteRequestId: { type: Schema.Types.ObjectId, ref: 'WebsiteRequest', index: true },
    channel: { type: String, enum: ['SMS', 'EMAIL', 'WHATSAPP'], required: true },
    to: String, // masked, e.g. ******2345
    template: String,
    status: { type: String, enum: ['SENT', 'SKIPPED', 'FAILED'], required: true },
    error: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
export const MessageLog = mongoose.model('MessageLog', messageLogSchema);

/* ---------------- blog articles ---------------- */
const blogSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: { ...slug, unique: true },
    excerpt: String,
    body: { type: String, required: true }, // plain text; blank lines separate paragraphs, "## " starts a heading
    coverImageId: { type: Schema.Types.ObjectId, ref: 'MediaAsset' },
    coverImageAlt: String,
    author: String,
    // Health articles should be checked by a qualified nurse or doctor before publishing (E-E-A-T)
    language: { type: String, enum: ['en', 'ta'], default: 'en' },
    reviewedBy: String, // e.g. "Dr. A. Kumar, MBBS" – a real, consenting reviewer only
    reviewedAt: Date,
    // Services this guide relates to (linked from the article for readers and search engines)
    serviceIds: [{ type: Schema.Types.ObjectId, ref: 'CareService' }],
    tags: [String],
    status: { type: String, enum: ['DRAFT', 'PUBLISHED'], default: 'DRAFT', index: true },
    publishedAt: Date,
    seo: seoSchema,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const BlogPost = mongoose.model('BlogPost', blogSchema);

/**
 * An online payment attempt for a website booking (Razorpay, or the "test" provider in development).
 * Amounts are whole rupees; the provider order is created for exactly this amount. A payment counts
 * only after the provider's signature (checkout) or webhook has been verified on the server.
 */
const paymentSchema = new Schema(
  {
    websiteRequestId: { type: Schema.Types.ObjectId, ref: 'WebsiteRequest', required: true, index: true },
    reference: { type: String, required: true }, // booking reference, for receipts and search
    amount: { type: Number, required: true, min: 1 },
    currency: { type: String, default: 'INR' },
    provider: { type: String, enum: ['razorpay', 'test'], required: true },
    orderId: { type: String, required: true, unique: true },
    paymentId: String,
    method: String, // upi | card | netbanking | wallet (from the provider, when known)
    status: { type: String, enum: ['CREATED', 'PAID', 'FAILED'], default: 'CREATED', index: true },
    receiptNo: String, // CN-2026-000123, issued when paid
    paidAt: Date,
    failureReason: String,
  },
  { timestamps: true },
);
export const WebsitePayment = mongoose.model('WebsitePayment', paymentSchema);
