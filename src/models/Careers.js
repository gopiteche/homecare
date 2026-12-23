/**
 * Careers: job vacancies shown on the website and the applications candidates send.
 * Resumes are stored encrypted on disk (see routes/files.js encryptBlob); only the storage key is kept here.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;

export const EMPLOYMENT_TYPES = ['FULL_TIME', 'PART_TIME', 'CONTRACT'];
export const JOB_CATEGORIES = ['NURSING', 'CARE', 'ADMIN', 'OTHER'];
export const APPLICATION_STATUS = ['PENDING', 'SHORTLISTED', 'INTERVIEW_SCHEDULED', 'SELECTED', 'REJECTED'];

const jobOpeningSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    category: { type: String, enum: JOB_CATEGORIES, default: 'NURSING' },
    summary: { type: String, default: '' }, // one or two lines for the card
    description: { type: String, default: '' }, // plain text; blank lines separate paragraphs
    responsibilities: [String],
    qualifications: [String],
    experience: { type: String, default: '' }, // e.g. "1–3 years in home or hospital nursing"
    location: { type: String, default: '' }, // e.g. "Chennai" or "Chennai, Coimbatore"
    employmentType: { type: String, enum: EMPLOYMENT_TYPES, default: 'FULL_TIME' },
    salary: { type: String, default: '' }, // optional, only when the business publishes it
    openings: { type: Number, min: 1, max: 999 },
    closingDate: String, // YYYY-MM-DD (India time); hidden from the site after this date
    show: { type: Boolean, default: false, index: true },
    order: { type: Number, default: 0 },
    // Development seed data only – the website labels these "Sample vacancy".
    isSample: { type: Boolean, default: false },
  },
  { timestamps: true },
);
export const JobOpening = mongoose.model('JobOpening', jobOpeningSchema);

const appNoteSchema = new Schema({ text: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String, at: { type: Date, default: Date.now } }, { _id: true });
const appHistorySchema = new Schema({ from: String, to: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, byName: String, at: { type: Date, default: Date.now } }, { _id: false });

const jobApplicationSchema = new Schema(
  {
    reference: { type: String, required: true, unique: true },
    openingId: { type: Schema.Types.ObjectId, ref: 'JobOpening', index: true },
    position: { type: String, required: true }, // snapshot of the vacancy title (or "General application")
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    phone: { type: String, required: true, index: true }, // 10 digits
    qualification: { type: String, required: true },
    experienceYears: { type: Number, min: 0, max: 60, required: true },
    currentLocation: { type: String, required: true },
    message: { type: String, default: '' },
    resume: {
      storageKey: { type: String, required: true },
      fileName: String, // sanitised original name, for the download
      mimeType: String,
      sizeBytes: Number,
      sha256: String,
    },
    status: { type: String, enum: APPLICATION_STATUS, default: 'PENDING', index: true },
    interviewAt: Date,
    interviewNote: String, // place / video link, shown to the team only
    notes: [appNoteSchema],
    history: [appHistorySchema],
    consent: { type: Boolean, required: true },
    sourcePage: String,
  },
  { timestamps: true },
);
jobApplicationSchema.index({ createdAt: -1 });
export const JobApplication = mongoose.model('JobApplication', jobApplicationSchema);
