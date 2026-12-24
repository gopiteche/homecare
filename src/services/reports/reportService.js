/**
 * Runs reports for a person (checking the report's own permission each time), exports them, and
 * runs scheduled reports. The JSON preview is capped; files hold every row.
 */
import { hasAction } from '../../middleware/actionPolicy.js';
import { ReportFile, ReportSchedule, User } from '../../models/index.js';
import { logger } from '../../config/logger.js';
import { forbidden, notFound } from '../../utils/errors.js';
import { notify } from '../notificationService.js';
import { orgName } from '../payroll/runService.js';
import { istDay } from '../workforceService.js';
import { REPORTS, normaliseFilters, reportById } from './catalog.js';
import { toCsv, toPdf, toXlsx } from './render.js';

export const PREVIEW_ROWS = 500;
const IST = 330 * 60_000;
const DAY = 86400_000;

/** Reports this person may run, grouped as the admin page shows them. */
export async function catalogFor(user) {
  const out = [];
  for (const r of REPORTS) {
    if (!(await hasAction(user, r.action))) continue;
    out.push({ id: r.id, group: r.group, title: r.title, description: r.description, filters: r.filters, patientData: !!r.patientData, personalData: !!r.personalData });
  }
  return out;
}

export async function runReport(user, id, query) {
  const def = reportById(id);
  if (!def) throw notFound('No such report');
  if (!(await hasAction(user, def.action))) throw forbidden('You do not have permission for this report');
  const f = normaliseFilters(query);
  const result = await def.run(f);
  return { def, f, result };
}

function subtitle(def, f) {
  const period = def.filters.includes('month') ? `Month ${f.month}` : def.filters.includes('from') ? `${f.from} to ${f.to}` : `As of ${istDay(new Date())}`;
  const extra = [f.area && `Area: ${f.area}`, f.groupBy && `By ${f.groupBy}`, f.nurseId && 'One nurse', f.patientId && 'One patient'].filter(Boolean);
  return [period, ...extra].join(' · ');
}

export async function renderReport(def, f, result, format) {
  const org = await orgName();
  const meta = { org, title: def.title, subtitle: subtitle(def, f), footer: `${org} · ${def.title} · made ${new Date(Date.now() + IST).toISOString().slice(0, 16).replace('T', ' ')} IST${def.patientData || def.personalData ? ' · Confidential' : ''}` };
  const base = `${def.id}-${def.filters.includes('month') ? f.month : def.filters.includes('from') ? `${f.from}_${f.to}` : istDay(new Date())}`;
  if (format === 'csv') return { body: Buffer.from(toCsv(result), 'utf8'), type: 'text/csv; charset=utf-8', filename: `${base}.csv` };
  if (format === 'xlsx') return { body: await toXlsx(meta, result), type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${base}.xlsx` };
  if (format === 'pdf') return { body: await toPdf(meta, result), type: 'application/pdf', filename: `${base}.pdf` };
  throw notFound('Unknown format');
}

/* ----------------------------------------------------------------- schedules */

/** IST wall-clock parts of an instant. */
const ist = (d) => {
  const x = new Date(d.getTime() + IST);
  return { y: x.getUTCFullYear(), m: x.getUTCMonth(), d: x.getUTCDate(), wd: x.getUTCDay(), h: x.getUTCHours() };
};
const istInstant = (y, m, d, h) => new Date(Date.UTC(y, m, d, h) - IST);

/** Next time a schedule is due, strictly after `after`. */
export function nextRunAt(s, after = new Date()) {
  const p = ist(after);
  for (let i = 0; i <= 62; i++) {
    const t = istInstant(p.y, p.m, p.d + i, s.hour ?? 7);
    if (t <= after) continue;
    const q = ist(t);
    if (s.frequency === 'DAILY') return t;
    if (s.frequency === 'WEEKLY' && q.wd === (s.dayOfWeek ?? 1)) return t;
    if (s.frequency === 'MONTHLY' && q.d === (s.dayOfMonth ?? 1)) return t;
  }
  return null;
}

/** The dates a schedule's period covers when it runs at `at`. */
export function periodFilters(period, at = new Date()) {
  const today = istDay(at);
  const back = (n) => new Date(Date.parse(`${today}T00:00:00Z`) - n * DAY).toISOString().slice(0, 10);
  const p = ist(at);
  switch (period) {
    case 'YESTERDAY': return { from: back(1), to: back(1) };
    case 'LAST_7_DAYS': return { from: back(7), to: back(1) };
    case 'LAST_WEEK': { // Monday to Sunday before this week
      const sinceMonday = (p.wd + 6) % 7;
      return { from: back(sinceMonday + 7), to: back(sinceMonday + 1) };
    }
    case 'THIS_MONTH': return { month: today.slice(0, 7), from: `${today.slice(0, 7)}-01`, to: today };
    case 'LAST_MONTH':
    default: {
      const first = new Date(Date.UTC(p.y, p.m - 1, 1)).toISOString().slice(0, 7);
      return { month: first };
    }
  }
}

/** Runs one schedule now: makes the file, keeps it, tells recipients (no data in the message). */
export async function runSchedule(s, now = new Date()) {
  const def = reportById(s.reportId);
  const recipients = await User.find({ _id: { $in: s.recipients }, status: 'ACTIVE' }).select('role adminRole status').lean();
  const allowed = [];
  for (const u of recipients) if (def && (await hasAction(u, def.action))) allowed.push(u._id);
  let lastResult;
  try {
    if (!def) throw new Error('This report no longer exists');
    if (!allowed.length) throw new Error('No recipient has permission for this report');
    const p = periodFilters(s.period, now);
    const q = { ...(s.filters?.toObject?.() ?? s.filters ?? {}) };
    if (def.filters.includes('month')) q.month = p.month || p.from.slice(0, 7);
    else if (p.from) Object.assign(q, { from: p.from, to: p.to });
    else {
      const [y, m] = p.month.split('-').map(Number);
      Object.assign(q, { from: `${p.month}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) });
    }
    const clean = Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const f = normaliseFilters(clean);
    const result = await def.run(f);
    const file = await renderReport(def, f, result, s.format);
    if (file.body.length > 15 * 1024 * 1024) throw new Error('The file is too large; narrow the filters');
    const saved = await ReportFile.create({ scheduleId: s._id, reportId: def.id, title: s.name, format: s.format, filename: file.filename, from: f.from, to: f.to, rows: result.rows.length, size: file.body.length, data: file.body, allowed });
    for (const userId of allowed) {
      await notify(userId, { type: 'REPORT_READY', title: 'Report ready', body: `“${s.name}” is ready. Log in to Reports to download it.`, data: { fileId: String(saved._id) } });
    }
    lastResult = { ok: true, rows: result.rows.length, fileId: saved._id };
  } catch (err) {
    logger.warn({ err: err.message, scheduleId: String(s._id) }, 'Scheduled report failed');
    lastResult = { ok: false, error: String(err.message).slice(0, 300) };
  }
  await ReportSchedule.updateOne({ _id: s._id }, { $set: { lastRunAt: now, lastResult, nextRunAt: nextRunAt(s, now) } });
  return lastResult;
}

export async function runDueSchedules(now = new Date()) {
  const due = await ReportSchedule.find({ active: true, nextRunAt: { $lte: now } }).limit(20);
  let ran = 0;
  for (const s of due) {
    // claim it first, so two servers never run the same schedule twice
    const claimed = await ReportSchedule.updateOne({ _id: s._id, nextRunAt: s.nextRunAt }, { $set: { nextRunAt: nextRunAt(s, now) } });
    if (!claimed.modifiedCount) continue;
    await runSchedule(s, now);
    ran += 1;
  }
  return { ran };
}
