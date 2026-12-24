/**
 * Phase 6: scheduled reports. A schedule runs a report for a fixed period (yesterday, last week,
 * last month) and keeps the file here, on our server. Recipients get only "your report is ready,
 * log in to download it": the report itself is never sent by email, WhatsApp or push.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;

export const REPORT_PERIODS = ['YESTERDAY', 'LAST_7_DAYS', 'LAST_WEEK', 'LAST_MONTH', 'THIS_MONTH'];
export const REPORT_FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY'];
export const REPORT_FORMATS = ['pdf', 'xlsx', 'csv'];

const reportScheduleSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    reportId: { type: String, required: true },
    filters: { nurseId: String, patientId: String, area: { type: String, maxlength: 60 }, groupBy: String }, // dates come from `period`
    period: { type: String, enum: REPORT_PERIODS, required: true },
    frequency: { type: String, enum: REPORT_FREQUENCIES, required: true },
    dayOfWeek: { type: Number, min: 0, max: 6, default: 1 }, // WEEKLY, 0 = Sunday (IST)
    dayOfMonth: { type: Number, min: 1, max: 28, default: 1 }, // MONTHLY
    hour: { type: Number, min: 0, max: 23, default: 7 }, // IST
    format: { type: String, enum: REPORT_FORMATS, default: 'pdf' },
    recipients: [{ type: Schema.Types.ObjectId, ref: 'User' }], // admins; each must still have the report's permission when it runs
    active: { type: Boolean, default: true },
    nextRunAt: { type: Date, index: true },
    lastRunAt: Date,
    lastResult: { ok: Boolean, rows: Number, error: String, fileId: { type: Schema.Types.ObjectId, ref: 'ReportFile' } },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const ReportSchedule = mongoose.model('ReportSchedule', reportScheduleSchema);

/** A generated report file. Kept 90 days, then removed automatically. */
const reportFileSchema = new Schema(
  {
    scheduleId: { type: Schema.Types.ObjectId, ref: 'ReportSchedule', index: true },
    reportId: { type: String, required: true },
    title: String,
    format: { type: String, enum: REPORT_FORMATS, required: true },
    filename: String,
    from: String,
    to: String,
    rows: Number,
    size: Number,
    data: { type: Buffer, select: false },
    allowed: [{ type: Schema.Types.ObjectId, ref: 'User' }], // who was told about it
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
reportFileSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });
export const ReportFile = mongoose.model('ReportFile', reportFileSchema);
