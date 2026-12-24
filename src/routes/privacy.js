/**
 * Phase 6 privacy and backups (admin). Needs privacy.manage (off for Admins by default).
 * Removing identity and running backups are Super Admin only.
 *
 *   GET  /admin/privacy/overview
 *   GET/POST /admin/privacy/requests, PATCH /admin/privacy/requests/:id
 *   GET  /admin/privacy/patients/:id/export          access request: all data as JSON
 *   GET  /admin/privacy/retention                    records due for review
 *   POST /admin/privacy/patients/:id/anonymise       Super Admin, after the period
 *   POST /admin/privacy/enquiries/:id/anonymise      closed website enquiry
 *   GET/POST /admin/privacy/incidents, PATCH /admin/privacy/incidents/:id
 *   GET  /admin/backups, POST /admin/backups/run, POST /admin/backups/restore-test (Super Admin)
 */
import { Router } from 'express';
import { z } from 'zod';
import { adminRoleOf } from '../middleware/adminAccess.js';
import { requireRole } from '../middleware/auth.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { DataRequest, Patient, SecurityIncident } from '../models/index.js';
import { DATA_REQUEST_STATUS, DATA_REQUEST_TYPES, INCIDENT_STATUS, OPEN_REQUEST } from '../models/privacy.js';
import { audit } from '../services/auditService.js';
import { backupStatus, runBackup, runRestoreTest } from '../services/backupService.js';
import {
  anonymiseEnquiry, anonymisePatient, newIncidentRef, newRequestRef, patientExport, privacyOverview, requestDueAt, retentionDue,
} from '../services/privacyService.js';
import { ROLES } from '../utils/constants.js';
import { badRequest, forbidden, notFound } from '../utils/errors.js';

export const adminPrivacy = Router();
adminPrivacy.use(['/privacy', '/backups'], requireRole(ROLES.ADMIN));
const superOnly = (req) => { if (adminRoleOf(req.user) !== 'SUPER_ADMIN') throw forbidden('Only a Super Admin can do this'); };

adminPrivacy.get('/privacy/overview', async (_req, res) => res.json(await privacyOverview()));

/* ------------------------------------------------------------------ requests */

const requestBody = z.object({
  type: z.enum(DATA_REQUEST_TYPES),
  subject: z.enum(['PATIENT', 'STAFF', 'WEBSITE_VISITOR', 'OTHER']),
  patientId: objectId.optional(),
  userId: objectId.optional(),
  websiteRequestId: objectId.optional(),
  requester: z.object({ name: z.string().trim().min(2).max(120), relation: z.string().trim().max(60).optional(), phone: z.string().trim().max(20).optional(), email: z.string().trim().email().max(120).optional().or(z.literal('')) }),
  channel: z.enum(['PHONE', 'EMAIL', 'IN_PERSON', 'APP', 'WEBSITE', 'LETTER']).default('PHONE'),
  details: z.string().trim().max(2000).optional(),
  receivedAt: z.coerce.date().max(new Date(Date.now() + 86400_000)).optional(),
});

adminPrivacy.get('/privacy/requests', validate({ query: z.object({ status: z.enum(['OPEN', 'ALL', ...DATA_REQUEST_STATUS]).default('OPEN') }) }), async (req, res) => {
  const q = req.query.status === 'ALL' ? {} : req.query.status === 'OPEN' ? { status: { $in: OPEN_REQUEST } } : { status: req.query.status };
  const rows = await DataRequest.find(q).populate('patientId', 'patientCode').populate('userId', 'name').populate('notes.by', 'name').sort({ dueAt: 1 }).limit(300).lean();
  res.json({ requests: rows, types: DATA_REQUEST_TYPES, statuses: DATA_REQUEST_STATUS });
});

adminPrivacy.post('/privacy/requests', validate({ body: requestBody }), async (req, res) => {
  const receivedAt = req.body.receivedAt || new Date();
  const r = await DataRequest.create({ ...req.body, receivedAt, reference: await newRequestRef(), dueAt: await requestDueAt(receivedAt), createdBy: req.user._id, notes: [{ by: req.user._id, text: 'Request recorded', status: 'RECEIVED' }] });
  await audit(req, 'PRIVACY_REQUEST_CREATE', 'DataRequest', r._id, undefined, { type: r.type, subject: r.subject });
  res.status(201).json({ request: r });
});

adminPrivacy.patch('/privacy/requests/:id', validate({ params: idParam, body: z.object({ status: z.enum(DATA_REQUEST_STATUS).optional(), identityChecked: z.boolean().optional(), note: z.string().trim().max(1000).optional(), outcome: z.string().trim().max(2000).optional() }) }), async (req, res) => {
  const r = await DataRequest.findById(req.params.id);
  if (!r) throw notFound('Request not found');
  const { status, identityChecked, note, outcome } = req.body;
  if (status && ['DONE', 'REFUSED'].includes(status) && !(outcome || r.outcome)) throw badRequest('Write what was done (or why it was refused) before closing');
  if (status === 'DONE' && ['ACCESS', 'CORRECTION', 'ERASURE'].includes(r.type) && !(identityChecked ?? r.identityChecked)) throw badRequest('Confirm the person’s identity was checked first');
  if (identityChecked !== undefined) r.identityChecked = identityChecked;
  if (outcome !== undefined) r.outcome = outcome;
  if (status && status !== r.status) {
    r.status = status;
    r.closedAt = ['DONE', 'REFUSED'].includes(status) ? new Date() : undefined;
  }
  if (note || status) r.notes.push({ by: req.user._id, text: note || '', status });
  await r.save();
  await audit(req, 'PRIVACY_REQUEST_UPDATE', 'DataRequest', r._id, undefined, { status, identityChecked });
  res.json({ request: r });
});

adminPrivacy.get('/privacy/patients/:id/export', validate({ params: idParam }), async (req, res) => {
  const data = await patientExport(req.params.id);
  await audit(req, 'PRIVACY_PATIENT_EXPORT', 'Patient', req.params.id);
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${data.patient.patientCode}-data.json"`);
  res.set('Cache-Control', 'no-store');
  res.send(JSON.stringify(data, null, 2));
});

/* ----------------------------------------------------------------- retention */

adminPrivacy.get('/privacy/retention', async (_req, res) => res.json(await retentionDue()));

adminPrivacy.post('/privacy/patients/:id/anonymise', validate({ params: idParam, body: z.object({ confirmCode: z.string().trim().max(40) }) }), async (req, res) => {
  superOnly(req);
  const result = await anonymisePatient(req.params.id, { confirmCode: req.body.confirmCode });
  await audit(req, 'PRIVACY_PATIENT_ANONYMISED', 'Patient', req.params.id, undefined, { familyLinksRemoved: result.familyLinksRemoved });
  res.json(result);
});

adminPrivacy.post('/privacy/enquiries/:id/anonymise', validate({ params: idParam }), async (req, res) => {
  const result = await anonymiseEnquiry(req.params.id);
  await audit(req, 'PRIVACY_ENQUIRY_ANONYMISED', 'WebsiteRequest', req.params.id);
  res.json(result);
});

/* ----------------------------------------------------------------- incidents */

const incidentBody = z.object({
  title: z.string().trim().min(3).max(160),
  detectedAt: z.coerce.date(),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH']).default('MEDIUM'),
  description: z.string().trim().max(4000).optional(),
  dataKinds: z.array(z.enum(['CONTACT', 'IDENTITY', 'HEALTH', 'FINANCIAL', 'LOCATION', 'LOGIN', 'OTHER'])).max(7).default([]),
  peopleAffected: z.number().int().min(0).max(10_000_000).optional(),
  personalData: z.boolean().default(true),
});
const incidentPatch = incidentBody.partial().extend({
  status: z.enum(INCIDENT_STATUS).optional(),
  boardToldAt: z.coerce.date().nullable().optional(),
  boardReportAt: z.coerce.date().nullable().optional(),
  peopleToldAt: z.coerce.date().nullable().optional(),
  action: z.string().trim().max(1000).optional(),
});

adminPrivacy.get('/privacy/incidents', async (_req, res) => {
  const rows = await SecurityIncident.find().populate('actions.by', 'name').sort({ detectedAt: -1 }).limit(200).lean();
  res.json({ incidents: rows });
});

adminPrivacy.post('/privacy/incidents', validate({ body: incidentBody }), async (req, res) => {
  const i = await SecurityIncident.create({ ...req.body, reference: await newIncidentRef(), createdBy: req.user._id, actions: [{ by: req.user._id, text: 'Incident recorded', status: 'OPEN' }] });
  await audit(req, 'INCIDENT_CREATE', 'SecurityIncident', i._id, undefined, { severity: i.severity });
  res.status(201).json({ incident: i });
});

adminPrivacy.patch('/privacy/incidents/:id', validate({ params: idParam, body: incidentPatch }), async (req, res) => {
  const i = await SecurityIncident.findById(req.params.id);
  if (!i) throw notFound('Incident not found');
  const { action, status, ...rest } = req.body;
  i.set(rest);
  if (status && status !== i.status) {
    if (status === 'CLOSED' && i.personalData && !i.boardToldAt) throw badRequest('Record when the Data Protection Board was told before closing a personal-data breach');
    i.status = status;
    if (status === 'CONTAINED') i.containedAt ??= new Date();
    if (status === 'CLOSED') i.closedAt = new Date();
  }
  if (action || status) i.actions.push({ by: req.user._id, text: action || '', status });
  await i.save();
  await audit(req, 'INCIDENT_UPDATE', 'SecurityIncident', i._id, undefined, { status, fields: Object.keys(rest) });
  res.json({ incident: i });
});

/* ------------------------------------------------------------------- backups */

adminPrivacy.get('/backups', async (_req, res) => res.json(await backupStatus()));
adminPrivacy.post('/backups/run', async (req, res) => {
  superOnly(req);
  const log = await runBackup({ by: req.user._id });
  await audit(req, 'BACKUP_RUN', 'BackupLog', log._id, undefined, { status: log.status });
  res.json({ log });
});
adminPrivacy.post('/backups/restore-test', async (req, res) => {
  superOnly(req);
  const log = await runRestoreTest({ by: req.user._id });
  await audit(req, 'RESTORE_TEST_RUN', 'BackupLog', log._id, undefined, { status: log.status });
  res.json({ log });
});

// Patient lookup for the request form (code only, to keep the list small)
adminPrivacy.get('/privacy/patients', validate({ query: z.object({ q: z.string().trim().max(40).default('') }) }), async (req, res) => {
  const q = req.query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rows = await Patient.find(q ? { $or: [{ patientCode: new RegExp(q, 'i') }, { 'name.first': new RegExp(`^${q}`, 'i') }] } : {}).select('patientCode name status').limit(20).lean();
  res.json({ patients: rows });
});
