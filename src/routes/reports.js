/**
 * Phase 6 reports (admin). Each report also checks its own permission (payroll.view for money,
 * audit.view for the audit trail…), on top of reports.view / reports.export in the policy table.
 *
 *   GET  /admin/reports/catalog                     reports this admin may run
 *   GET  /admin/reports/run/:id?filters             on-screen preview (first 500 rows)
 *   GET  /admin/reports/run/:id/export?format=      pdf | xlsx | csv, every row
 *   GET/POST/PATCH/DELETE /admin/reports/schedules  scheduled reports
 *   POST /admin/reports/schedules/:id/run           run one now
 *   GET  /admin/reports/files, /files/:id/download  files made by schedules (kept 90 days)
 */
import { Router } from 'express';
import { z } from 'zod';
import { hasAction } from '../middleware/actionPolicy.js';
import { requireRole } from '../middleware/auth.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { ReportFile, ReportSchedule, User } from '../models/index.js';
import { REPORT_FORMATS, REPORT_FREQUENCIES, REPORT_PERIODS } from '../models/reports.js';
import { audit } from '../services/auditService.js';
import { reportById } from '../services/reports/catalog.js';
import { PREVIEW_ROWS, catalogFor, nextRunAt, renderReport, runReport, runSchedule } from '../services/reports/reportService.js';
import { ROLES } from '../utils/constants.js';
import { badRequest, forbidden, notFound } from '../utils/errors.js';

export const adminReports = Router();
adminReports.use('/reports', requireRole(ROLES.ADMIN));

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const filters = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  from: day.optional(),
  to: day.optional(),
  nurseId: objectId.optional(),
  patientId: objectId.optional(),
  area: z.string().trim().max(60).optional(),
  groupBy: z.enum(['nurse', 'area', 'service', 'item', 'patient']).optional(),
});
const reportParam = z.object({ id: z.string().regex(/^[a-z0-9-]{2,40}$/) });

adminReports.get('/reports/catalog', async (req, res) => {
  res.json({ reports: await catalogFor(req.user), periods: REPORT_PERIODS, frequencies: REPORT_FREQUENCIES, formats: REPORT_FORMATS });
});

adminReports.get('/reports/run/:id', validate({ params: reportParam, query: filters }), async (req, res) => {
  const { def, f, result } = await runReport(req.user, req.params.id, req.query);
  if (def.patientData || def.personalData || def.id === 'audit-trail') await audit(req, 'REPORT_VIEW', 'Report', def.id, undefined, { from: f.from, to: f.to, month: f.month });
  res.json({
    id: def.id, title: def.title, filters: { from: f.from, to: f.to, month: f.month }, columns: result.columns.map(([key, label, type]) => ({ key, label, type })),
    rows: result.rows.slice(0, PREVIEW_ROWS), total: result.rows.length, truncated: result.rows.length > PREVIEW_ROWS,
    summary: (result.summary || []).map(([label, value]) => ({ label, value })), notes: result.notes || [],
  });
});

adminReports.get('/reports/run/:id/export', validate({ params: reportParam, query: filters.extend({ format: z.enum(REPORT_FORMATS) }) }), async (req, res) => {
  const { def, f, result } = await runReport(req.user, req.params.id, req.query);
  const file = await renderReport(def, f, result, req.query.format);
  await audit(req, 'REPORT_EXPORT', 'Report', def.id, undefined, { format: req.query.format, rows: result.rows.length, from: f.from, to: f.to, month: f.month });
  res.set('Content-Type', file.type);
  res.set('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.set('Cache-Control', 'no-store');
  res.send(file.body);
});

/* ---------------------------------------------------------------- schedules */

const scheduleBody = z.object({
  name: z.string().trim().min(2).max(80),
  reportId: z.string().regex(/^[a-z0-9-]{2,40}$/),
  filters: filters.pick({ nurseId: true, patientId: true, area: true, groupBy: true }).default({}),
  period: z.enum(REPORT_PERIODS),
  frequency: z.enum(REPORT_FREQUENCIES),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  dayOfMonth: z.number().int().min(1).max(28).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  format: z.enum(REPORT_FORMATS).default('pdf'),
  recipients: z.array(objectId).min(1).max(20),
  active: z.boolean().optional(),
});

async function checkSchedule(req, body) {
  const def = reportById(body.reportId);
  if (!def) throw badRequest('No such report');
  if (!(await hasAction(req.user, def.action))) throw forbidden('You do not have permission for this report');
  if (def.filters.includes('month') && !['LAST_MONTH', 'THIS_MONTH'].includes(body.period)) throw badRequest('This is a monthly report: choose last month or this month');
  const admins = await User.find({ _id: { $in: body.recipients }, role: ROLES.ADMIN, status: 'ACTIVE' }).select('role adminRole status name').lean();
  if (admins.length !== new Set(body.recipients).size) throw badRequest('Recipients must be active administrators');
  const without = [];
  for (const a of admins) if (!(await hasAction(a, def.action))) without.push([a.name?.first, a.name?.last].filter(Boolean).join(' '));
  if (without.length) throw badRequest(`These people cannot see this report: ${without.join(', ')}`);
}

const view = (s) => ({ ...s, title: reportById(s.reportId)?.title || s.reportId });

adminReports.get('/reports/schedules', async (req, res) => {
  const rows = await ReportSchedule.find().populate('recipients', 'name').sort({ createdAt: -1 }).lean();
  res.json({ schedules: rows.map(view) });
});

adminReports.post('/reports/schedules', validate({ body: scheduleBody }), async (req, res) => {
  await checkSchedule(req, req.body);
  const s = new ReportSchedule({ ...req.body, createdBy: req.user._id });
  s.nextRunAt = nextRunAt(s);
  await s.save();
  await audit(req, 'REPORT_SCHEDULE_CREATE', 'ReportSchedule', s._id, undefined, { reportId: s.reportId, frequency: s.frequency });
  res.status(201).json({ schedule: view(s.toObject()) });
});

adminReports.patch('/reports/schedules/:id', validate({ params: idParam, body: scheduleBody.partial() }), async (req, res) => {
  const s = await ReportSchedule.findById(req.params.id);
  if (!s) throw notFound('Schedule not found');
  const next = { ...s.toObject(), ...req.body, recipients: req.body.recipients || s.recipients.map(String) };
  await checkSchedule(req, next);
  s.set(req.body);
  s.nextRunAt = s.active ? nextRunAt(s) : null;
  await s.save();
  await audit(req, 'REPORT_SCHEDULE_UPDATE', 'ReportSchedule', s._id, undefined, { fields: Object.keys(req.body) });
  res.json({ schedule: view(s.toObject()) });
});

adminReports.delete('/reports/schedules/:id', validate({ params: idParam }), async (req, res) => {
  const s = await ReportSchedule.findById(req.params.id);
  if (!s) throw notFound('Schedule not found');
  if (!(await hasAction(req.user, reportById(s.reportId)?.action || 'reports.export'))) throw forbidden();
  await s.deleteOne();
  await audit(req, 'REPORT_SCHEDULE_DELETE', 'ReportSchedule', s._id);
  res.json({ ok: true });
});

adminReports.post('/reports/schedules/:id/run', validate({ params: idParam }), async (req, res) => {
  const s = await ReportSchedule.findById(req.params.id);
  if (!s) throw notFound('Schedule not found');
  if (!(await hasAction(req.user, reportById(s.reportId)?.action || 'reports.export'))) throw forbidden();
  const result = await runSchedule(s);
  res.json({ result });
});

/* -------------------------------------------------------------------- files */

adminReports.get('/reports/files', async (req, res) => {
  const files = await ReportFile.find({ allowed: req.user._id }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ files: files.map((f) => ({ ...f, title: f.title || reportById(f.reportId)?.title })) });
});

adminReports.get('/reports/files/:id/download', validate({ params: idParam }), async (req, res) => {
  const f = await ReportFile.findById(req.params.id).select('+data');
  if (!f || !f.allowed.some((u) => String(u) === String(req.user._id))) throw notFound('File not found');
  // permissions can change after the file was made: check again
  if (!(await hasAction(req.user, reportById(f.reportId)?.action || 'audit.view'))) throw forbidden('You no longer have permission for this report');
  await audit(req, 'REPORT_FILE_DOWNLOAD', 'ReportFile', f._id, undefined, { reportId: f.reportId });
  const types = { pdf: 'application/pdf', csv: 'text/csv; charset=utf-8', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  res.set('Content-Type', types[f.format]);
  res.set('Content-Disposition', `attachment; filename="${f.filename}"`);
  res.set('Cache-Control', 'no-store');
  res.send(f.data);
});
