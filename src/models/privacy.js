/**
 * Phase 6: privacy (Digital Personal Data Protection Act) tools and backups.
 *  - DataRequest: a person asks to see, correct or erase their data, withdraw consent, or complains.
 *  - SecurityIncident: a personal-data breach or suspected one, and who was told when.
 *  - BackupLog: each encrypted backup and each monthly restore test.
 * None of these hold medical details: requests and incidents describe what happened, not the
 * patient's health.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;

export const DATA_REQUEST_TYPES = ['ACCESS', 'CORRECTION', 'ERASURE', 'WITHDRAW_CONSENT', 'GRIEVANCE', 'NOMINATE'];
export const DATA_REQUEST_STATUS = ['RECEIVED', 'VERIFYING', 'IN_PROGRESS', 'DONE', 'REFUSED'];
export const OPEN_REQUEST = ['RECEIVED', 'VERIFYING', 'IN_PROGRESS'];

const noteSchema = new Schema({ at: { type: Date, default: Date.now }, by: { type: Schema.Types.ObjectId, ref: 'User' }, text: { type: String, maxlength: 1000 }, status: String }, { _id: false });

const dataRequestSchema = new Schema(
  {
    reference: { type: String, required: true, unique: true }, // DR-2026-0001
    type: { type: String, enum: DATA_REQUEST_TYPES, required: true },
    subject: { type: String, enum: ['PATIENT', 'STAFF', 'WEBSITE_VISITOR', 'OTHER'], required: true },
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient' },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    websiteRequestId: { type: Schema.Types.ObjectId, ref: 'WebsiteRequest' },
    requester: { name: { type: String, maxlength: 120 }, relation: { type: String, maxlength: 60 }, phone: { type: String, maxlength: 20 }, email: { type: String, maxlength: 120 } },
    channel: { type: String, enum: ['PHONE', 'EMAIL', 'IN_PERSON', 'APP', 'WEBSITE', 'LETTER'], default: 'PHONE' },
    details: { type: String, maxlength: 2000 },
    identityChecked: { type: Boolean, default: false },
    status: { type: String, enum: DATA_REQUEST_STATUS, default: 'RECEIVED', index: true },
    receivedAt: { type: Date, default: Date.now },
    dueAt: { type: Date, index: true },
    closedAt: Date,
    outcome: { type: String, maxlength: 2000 },
    notes: [noteSchema],
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const DataRequest = mongoose.model('DataRequest', dataRequestSchema);

export const INCIDENT_STATUS = ['OPEN', 'CONTAINED', 'CLOSED'];
const securityIncidentSchema = new Schema(
  {
    reference: { type: String, required: true, unique: true }, // IN-2026-0001
    title: { type: String, required: true, maxlength: 160 },
    detectedAt: { type: Date, required: true },
    severity: { type: String, enum: ['LOW', 'MEDIUM', 'HIGH'], default: 'MEDIUM' },
    description: { type: String, maxlength: 4000 }, // what happened; no patient health details
    dataKinds: [{ type: String, enum: ['CONTACT', 'IDENTITY', 'HEALTH', 'FINANCIAL', 'LOCATION', 'LOGIN', 'OTHER'] }],
    peopleAffected: { type: Number, min: 0 },
    personalData: { type: Boolean, default: true }, // false = security event with no personal data
    status: { type: String, enum: INCIDENT_STATUS, default: 'OPEN', index: true },
    boardToldAt: Date, // Data Protection Board of India
    boardReportAt: Date, // detailed report
    peopleToldAt: Date,
    containedAt: Date,
    closedAt: Date,
    actions: [noteSchema],
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const SecurityIncident = mongoose.model('SecurityIncident', securityIncidentSchema);

const backupLogSchema = new Schema(
  {
    kind: { type: String, enum: ['BACKUP', 'RESTORE_TEST'], required: true },
    status: { type: String, enum: ['RUNNING', 'OK', 'FAILED'], required: true },
    startedAt: { type: Date, default: Date.now },
    finishedAt: Date,
    file: String, // file name inside BACKUP_DIR
    size: Number,
    sha256: String,
    collections: [{ name: String, count: Number, restored: Number, _id: false }],
    error: { type: String, maxlength: 1000 },
    by: { type: Schema.Types.ObjectId, ref: 'User' }, // empty = scheduled
  },
  { timestamps: false },
);
backupLogSchema.index({ kind: 1, startedAt: -1 });
backupLogSchema.index({ kind: 1 }, { unique: true, partialFilterExpression: { status: 'RUNNING' } }); // one at a time
export const BackupLog = mongoose.model('BackupLog', backupLogSchema);
