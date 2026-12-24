/**
 * Module 8 reports. Each report: id, group, title, filters it uses, the admin action needed to see
 * it, and run(filters) → { columns, rows, summary, notes }. The same result is shown on screen and
 * written as PDF, Excel or CSV (services/reports/render.js), so the numbers always match.
 *
 * Filters (all optional): from, to (IST days; default this month), month (YYYY-MM), nurseId,
 * patientId, area (patient city), groupBy. Money is kept in paise and shown in rupees.
 * Column types: text, code (short, narrow), int, num, pct, money, date, datetime, mins.
 * Reports list patient codes, not names, except where the office needs the name (consents).
 */
import mongoose from 'mongoose';
import {
  AttendanceDay, AuditLog, CarePlan, HealthAlert, Holiday, IntegrityFlag, KitItem, Patient, PayrollRun, Payslip,
  StockLocation, StockMovement, User, Visit, VisitNeed,
} from '../../models/index.js';
import { getRules } from '../../rules/service.js';
import { ACCOUNT_STATUS, ROLES } from '../../utils/constants.js';
import { badRequest } from '../../utils/errors.js';
import { balances } from '../kitService.js';
import { getPolicy, istDay, istDayStart, istMonth, monthBounds, monthReport } from '../workforceService.js';

const DAY_MS = 86400_000;
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const fullName = (n) => [n?.first, n?.last].filter(Boolean).join(' ');
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const avg = (xs) => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : null);
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const km = (a, b) => {
  if (a?.lat == null || b?.lat == null) return null;
  const R = (x) => (x * Math.PI) / 180;
  const h = Math.sin(R(b.lat - a.lat) / 2) ** 2 + Math.cos(R(a.lat)) * Math.cos(R(b.lat)) * Math.sin(R(b.lng - a.lng) / 2) ** 2;
  return Math.round(6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)) * 10) / 10;
};

/** Filters as dates: from/to IST days → instants [start, end). */
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ID_RE = /^[a-f0-9]{24}$/i;
export function normaliseFilters(q = {}) {
  if (q.month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(q.month)) throw badRequest('Month must be YYYY-MM');
  for (const k of ['from', 'to']) if (q[k] && !DAY_RE.test(q[k])) throw badRequest(`“${k}” must be a date (YYYY-MM-DD)`);
  for (const k of ['nurseId', 'patientId']) if (q[k] && !ID_RE.test(q[k])) throw badRequest(`Unknown ${k}`);
  if (q.area && (typeof q.area !== 'string' || q.area.length > 60)) throw badRequest('Area is too long');
  if (q.groupBy && !['nurse', 'area', 'service', 'item', 'patient'].includes(q.groupBy)) throw badRequest('Unknown grouping');
  const today = istDay(new Date());
  const month = q.month || (q.from ? q.from.slice(0, 7) : istMonth());
  const from = q.from || `${month}-01`;
  const to = q.to || (q.from ? today : addDays(monthBounds(month).days.slice(-1)[0], 0));
  if (to < from) throw badRequest('“To” is before “From”');
  if ((Date.parse(to) - Date.parse(from)) / DAY_MS > 400) throw badRequest('Choose at most about one year');
  return { ...q, month, from, to, start: istDayStart(from), end: new Date(istDayStart(to).getTime() + DAY_MS) };
}

/** Patients in an area (city), for the area filter. */
async function areaPatientIds(area) {
  if (!area) return null;
  const rows = await Patient.find({ 'address.city': new RegExp(`^${area.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('_id').lean();
  return rows.map((p) => p._id);
}
async function visitMatch(f, extra = {}) {
  const m = { scheduledStart: { $gte: f.start, $lt: f.end }, ...extra };
  if (f.nurseId) m.nurseId = oid(f.nurseId);
  if (f.patientId) m.patientId = oid(f.patientId);
  const area = await areaPatientIds(f.area);
  if (area) m.patientId = f.patientId ? oid(f.patientId) : { $in: area };
  return m;
}
const nurseMap = async (ids) => new Map((await User.find({ _id: { $in: ids } }).select('name employeeId').lean()).map((u) => [String(u._id), u]));
const nurses = async (f) => User.find({ role: ROLES.NURSE, ...(f.nurseId ? { _id: oid(f.nurseId) } : { status: ACCOUNT_STATUS.ACTIVE }) }).select('name employeeId work').sort({ 'name.first': 1 }).lean();

const DAY_CODE = { PRESENT: 'P', LATE: 'L', HALF_DAY: 'HD', ABSENT: 'A', LEAVE: 'LV', HOLIDAY: 'H', WEEKLY_OFF: 'WO', OFF: '–', SCHEDULED: '·' };

export const REPORTS = [
  /* ------------------------------------------------------------- workforce */
  {
    id: 'attendance-register', group: 'Workforce', title: 'Attendance register', filters: ['month', 'nurseId'], action: 'attendance.review',
    description: 'Month grid for each nurse: P present, L late, HD half day, A absent, LV leave, H holiday, WO weekly off; a dot means visits still to come, a dash means no visits.',
    async run(f) {
      const r = await monthReport(f.month, { nurseIds: f.nurseId ? [oid(f.nurseId)] : undefined });
      const columns = [['nurse', 'Nurse', 'text'], ['employeeId', 'ID', 'text'], ...r.days.map((d) => [d, d.slice(8), 'code']), ['present', 'Worked', 'num'], ['late', 'Late', 'int'], ['absent', 'Absent', 'int'], ['leave', 'Leave', 'num'], ['ot', 'OT h', 'num']];
      const rows = r.nurses.map((n) => ({
        nurse: fullName(n.nurse.name), employeeId: n.nurse.employeeId,
        ...Object.fromEntries(n.days.map((d) => [d.date, DAY_CODE[d.status] || d.status])),
        present: n.totals.daysWorked, late: n.totals.lateDays, absent: n.totals.absentDays, leave: n.totals.leaveDays, ot: n.totals.overtimeHours,
      }));
      return { columns, rows, landscape: true, notes: ['P present, L late, HD half day, A absent, LV leave, H holiday, WO weekly off; a dot means visits still to come, a dash means no visits.', 'The register is final after the month ends and every day is closed.'] };
    },
  },
  {
    id: 'late-overtime', group: 'Workforce', title: 'Late, early exit and overtime', filters: ['from', 'to', 'nurseId'], action: 'attendance.review',
    description: 'For each nurse: late days and minutes, visits checked out early, overtime hours.',
    async run(f) {
      const days = await AttendanceDay.find({ date: { $gte: f.from, $lte: f.to }, ...(f.nurseId && { nurseId: oid(f.nurseId) }) }).lean();
      const visits = await Visit.find(await visitMatch(f, { status: 'COMPLETED', 'checkOut.at': { $ne: null } })).select('nurseId scheduledEnd checkOut.at').lean();
      const by = new Map();
      const row = (id) => by.get(id) || by.set(id, { late: 0, lateMins: [], ot: 0, early: 0, days: 0 }).get(id);
      for (const d of days) {
        const r = row(String(d.nurseId));
        r.days += 1;
        if (d.status === 'LATE' || d.lateMinutes > 0) { r.late += 1; if (d.lateMinutes) r.lateMins.push(d.lateMinutes); }
        r.ot += d.overtimeMinutes || 0;
      }
      for (const v of visits) if (v.scheduledEnd - v.checkOut.at > 15 * 60_000) row(String(v.nurseId)).early += 1;
      const names = await nurseMap([...by.keys()]);
      const rows = [...by.entries()].map(([id, r]) => ({ nurse: fullName(names.get(id)?.name), days: r.days, late: r.late, avgLate: avg(r.lateMins), early: r.early, ot: Math.round((r.ot / 60) * 10) / 10 })).sort((a, b) => b.late - a.late);
      return { columns: [['nurse', 'Nurse', 'text'], ['days', 'Days closed', 'int'], ['late', 'Late days', 'int'], ['avgLate', 'Avg late (min)', 'int'], ['early', 'Early check-outs (15+ min)', 'int'], ['ot', 'Overtime h', 'num']], rows, notes: ['From closed attendance days (nightly close).'] };
    },
  },
  {
    id: 'absence-pattern', group: 'Workforce', title: 'Absence and leave pattern', filters: ['from', 'to', 'nurseId'], action: 'attendance.review',
    description: 'Absent and leave days by weekday, and how many fall next to a holiday. Patterns only: talk to the nurse before drawing conclusions.',
    async run(f) {
      const [days, hol] = await Promise.all([
        AttendanceDay.find({ date: { $gte: f.from, $lte: f.to }, status: { $in: ['ABSENT', 'LEAVE'] }, ...(f.nurseId && { nurseId: oid(f.nurseId) }) }).lean(),
        Holiday.find({ date: { $gte: addDays(f.from, -1), $lte: addDays(f.to, 1) } }).select('date').lean(),
      ]);
      const holidays = new Set(hol.map((h) => h.date));
      const by = new Map();
      for (const d of days) {
        const r = by.get(String(d.nurseId)) || by.set(String(d.nurseId), { absent: 0, leave: 0, wd: Array(7).fill(0), nearHoliday: 0 }).get(String(d.nurseId));
        r[d.status === 'ABSENT' ? 'absent' : 'leave'] += 1;
        r.wd[new Date(`${d.date}T00:00:00Z`).getUTCDay()] += 1;
        if (holidays.has(addDays(d.date, -1)) || holidays.has(addDays(d.date, 1))) r.nearHoliday += 1;
      }
      const names = await nurseMap([...by.keys()]);
      const rows = [...by.entries()].map(([id, r]) => ({ nurse: fullName(names.get(id)?.name), absent: r.absent, leave: r.leave, ...Object.fromEntries(WEEKDAYS.map((w, i) => [w, r.wd[i]])), nearHoliday: r.nearHoliday }));
      return { columns: [['nurse', 'Nurse', 'text'], ['absent', 'Absent', 'int'], ['leave', 'Leave', 'int'], ...WEEKDAYS.map((w) => [w, w, 'int']), ['nearHoliday', 'Next to a holiday', 'int']], rows };
    },
  },
  {
    id: 'integrity-flags', group: 'Workforce', title: 'Phone checks (integrity flags)', filters: ['from', 'to', 'nurseId'], action: 'attendance.approve',
    description: 'Fake GPS, rooted phone, changed clock, unknown phone and distance flags. Flags are for review; none of them rejected a check-in.',
    async run(f) {
      const flags = await IntegrityFlag.find({ lastAt: { $gte: f.start, $lt: f.end }, ...(f.nurseId && { userId: oid(f.nurseId) }) }).populate('userId', 'name').sort({ lastAt: -1 }).limit(5000).lean();
      const rows = flags.map((x) => ({ nurse: fullName(x.userId?.name), type: x.type.replace(/_/g, ' ').toLowerCase(), count: x.count || 1, status: x.status, first: x.firstAt, last: x.lastAt }));
      const byType = {};
      for (const x of flags) byType[x.type] = (byType[x.type] || 0) + (x.count || 1);
      return { columns: [['nurse', 'Nurse', 'text'], ['type', 'Check', 'text'], ['count', 'Times', 'int'], ['status', 'Status', 'text'], ['first', 'First', 'datetime'], ['last', 'Last', 'datetime']], rows, summary: Object.entries(byType).map(([k, v]) => [k.replace(/_/g, ' ').toLowerCase(), v]) };
    },
  },
  {
    id: 'travel-care', group: 'Workforce', title: 'Travel time and care time', filters: ['from', 'to', 'nurseId'], action: 'attendance.review',
    description: 'Duty time split into time inside visits (care) and the rest (travel and waiting).',
    async run(f) {
      const rows0 = await AttendanceDay.aggregate([
        { $match: { date: { $gte: f.from, $lte: f.to }, ...(f.nurseId && { nurseId: oid(f.nurseId) }) } },
        { $group: { _id: '$nurseId', duty: { $sum: '$dutyMinutes' }, care: { $sum: '$careMinutes' }, worked: { $sum: '$workedMinutes' }, days: { $sum: { $cond: [{ $gt: ['$visits', 0] }, 1, 0] } } } },
      ]);
      const names = await nurseMap(rows0.map((r) => r._id));
      const rows = rows0.map((r) => {
        const base = Math.max(r.duty, r.worked);
        return { nurse: fullName(names.get(String(r._id))?.name), days: r.days, duty: base, care: r.care, travel: Math.max(0, base - r.care), carePct: pct(r.care, base) };
      });
      return { columns: [['nurse', 'Nurse', 'text'], ['days', 'Days with visits', 'int'], ['duty', 'On duty', 'mins'], ['care', 'In visits', 'mins'], ['travel', 'Travel and other', 'mins'], ['carePct', 'Care share', 'pct']], rows, notes: ['On duty = duty switched on, or first check-in to last check-out if longer.'] };
    },
  },

  /* -------------------------------------------------------- visits and care */
  {
    id: 'visits-outcome', group: 'Visits and care', title: 'Visits planned, done and missed', filters: ['from', 'to', 'nurseId', 'patientId', 'area', 'groupBy'], action: 'reports.view',
    description: 'Group by nurse, area or service.',
    async run(f) {
      const g = f.groupBy || 'nurse';
      const visits = await Visit.find(await visitMatch(f)).select('nurseId patientId serviceId status').populate('patientId', 'address.city').populate('serviceId', 'name').lean();
      const names = g === 'nurse' ? await nurseMap([...new Set(visits.map((v) => String(v.nurseId)))]) : null;
      const by = new Map();
      for (const v of visits) {
        const key = g === 'area' ? v.patientId?.address?.city || '(no city)' : g === 'service' ? v.serviceId?.name || '(no service)' : fullName(names.get(String(v.nurseId))?.name);
        const r = by.get(key) || by.set(key, { planned: 0, completed: 0, missed: 0, cancelled: 0, open: 0 }).get(key);
        r.planned += 1;
        if (v.status === 'COMPLETED') r.completed += 1;
        else if (v.status === 'MISSED') r.missed += 1;
        else if (v.status === 'CANCELLED') r.cancelled += 1;
        else r.open += 1;
      }
      const rows = [...by.entries()].map(([k, r]) => ({ key: k, ...r, rate: pct(r.completed, r.completed + r.missed) })).sort((a, b) => b.planned - a.planned);
      const t = rows.reduce((s, r) => ({ planned: s.planned + r.planned, completed: s.completed + r.completed, missed: s.missed + r.missed }), { planned: 0, completed: 0, missed: 0 });
      return { columns: [['key', g === 'area' ? 'Area' : g === 'service' ? 'Service' : 'Nurse', 'text'], ['planned', 'Planned', 'int'], ['completed', 'Done', 'int'], ['missed', 'Missed', 'int'], ['cancelled', 'Cancelled', 'int'], ['open', 'Not yet', 'int'], ['rate', 'Done of due', 'pct']], rows, summary: [['Planned', t.planned], ['Done', t.completed], ['Missed', t.missed], ['Done of due', `${pct(t.completed, t.completed + t.missed) ?? '–'}%`]] };
    },
  },
  {
    id: 'on-time', group: 'Visits and care', title: 'On-time rate and visit length', filters: ['from', 'to', 'nurseId', 'area'], action: 'reports.view',
    description: 'Check-ins within the late grace (Rules → Attendance), and average time in the home.',
    async run(f) {
      const { lateGraceMinutes } = await getPolicy();
      const visits = await Visit.find(await visitMatch(f, { 'checkIn.at': { $ne: null } })).select('nurseId scheduledStart checkIn.at checkOut.at').lean();
      const by = new Map();
      for (const v of visits) {
        const r = by.get(String(v.nurseId)) || by.set(String(v.nurseId), { n: 0, onTime: 0, mins: [] }).get(String(v.nurseId));
        r.n += 1;
        if (v.checkIn.at - v.scheduledStart <= lateGraceMinutes * 60_000) r.onTime += 1;
        if (v.checkOut?.at) r.mins.push(Math.round((v.checkOut.at - v.checkIn.at) / 60_000));
      }
      const names = await nurseMap([...by.keys()]);
      const rows = [...by.entries()].map(([id, r]) => ({ nurse: fullName(names.get(id)?.name), n: r.n, onTime: r.onTime, rate: pct(r.onTime, r.n), avg: avg(r.mins) }));
      return { columns: [['nurse', 'Nurse', 'text'], ['n', 'Checked in', 'int'], ['onTime', 'On time', 'int'], ['rate', 'On-time rate', 'pct'], ['avg', 'Avg visit', 'mins']], rows, notes: [`On time = within ${lateGraceMinutes} minutes of the start.`] };
    },
  },
  {
    id: 'health-alerts', group: 'Visits and care', title: 'Health alerts: response and open alerts', filters: ['from', 'to', 'nurseId', 'patientId'], action: 'reports.view', patientData: true,
    description: 'How quickly the office marked each alert as seen. Lists patient codes and how many readings, not the readings.',
    async run(f) {
      const q = { createdAt: { $gte: f.start, $lt: f.end } };
      if (f.nurseId) q.nurseId = oid(f.nurseId);
      if (f.patientId) q.patientId = oid(f.patientId);
      const alerts = await HealthAlert.find(q).populate('patientId', 'patientCode').populate('nurseId', 'name').populate('acknowledgedBy', 'name').sort({ createdAt: -1 }).lean();
      const rows = alerts.map((a) => ({ raised: a.createdAt, patient: a.patientId?.patientCode, nurse: fullName(a.nurseId?.name), readings: a.readings.length, status: a.status, seenBy: fullName(a.acknowledgedBy?.name), minutes: a.acknowledgedAt ? Math.round((a.acknowledgedAt - a.createdAt) / 60_000) : null }));
      const answered = rows.filter((r) => r.minutes != null).map((r) => r.minutes);
      return { columns: [['raised', 'Raised', 'datetime'], ['patient', 'Patient', 'text'], ['nurse', 'Nurse', 'text'], ['readings', 'Readings', 'int'], ['status', 'Status', 'text'], ['seenBy', 'Seen by', 'text'], ['minutes', 'Minutes to seen', 'int']], rows, summary: [['Alerts', rows.length], ['Still open', rows.filter((r) => r.status === 'OPEN').length], ['Average minutes to seen', avg(answered) ?? '–']] };
    },
  },
  {
    id: 'care-plan-adherence', group: 'Visits and care', title: 'Care-plan adherence', filters: ['from', 'to', 'patientId', 'area'], action: 'reports.view',
    description: 'For each patient with a care plan: care-plan visits planned against visits done.',
    async run(f) {
      const visits = await Visit.find(await visitMatch(f, { carePlanId: { $ne: null } })).select('patientId status').populate('patientId', 'patientCode').lean();
      const needs = await VisitNeed.countDocuments({ carePlanId: { $ne: null }, status: 'OPEN', scheduledStart: { $gte: f.start, $lt: f.end } });
      const by = new Map();
      for (const v of visits) {
        const k = v.patientId?.patientCode || '?';
        const r = by.get(k) || by.set(k, { planned: 0, done: 0, missed: 0, cancelled: 0 }).get(k);
        r.planned += 1;
        if (v.status === 'COMPLETED') r.done += 1;
        if (v.status === 'MISSED') r.missed += 1;
        if (v.status === 'CANCELLED') r.cancelled += 1;
      }
      const plans = await CarePlan.countDocuments({ status: 'ACTIVE' });
      const rows = [...by.entries()].map(([k, r]) => ({ patient: k, ...r, rate: pct(r.done, r.done + r.missed) })).sort((a, b) => (a.rate ?? 101) - (b.rate ?? 101));
      return { columns: [['patient', 'Patient', 'text'], ['planned', 'Planned', 'int'], ['done', 'Done', 'int'], ['missed', 'Missed', 'int'], ['cancelled', 'Cancelled', 'int'], ['rate', 'Delivered', 'pct']], rows, summary: [['Active care plans', plans], ['Care-plan visits still without a nurse', needs]] };
    },
  },
  {
    id: 'feedback', group: 'Visits and care', title: 'Patient feedback and ratings', filters: ['from', 'to', 'nurseId', 'area'], action: 'reports.view',
    description: 'Ratings and comments from patients and families.',
    async run(f) {
      const visits = await Visit.find(await visitMatch(f, { 'feedback.rating': { $ne: null } })).select('scheduledStart nurseId patientId feedback').populate('nurseId', 'name').populate('patientId', 'patientCode').sort({ scheduledStart: -1 }).lean();
      const rows = visits.map((v) => ({ day: istDay(v.scheduledStart), patient: v.patientId?.patientCode, nurse: fullName(v.nurseId?.name), rating: v.feedback.rating, comment: v.feedback.comment || '' }));
      return { columns: [['day', 'Visit day', 'text'], ['patient', 'Patient', 'text'], ['nurse', 'Nurse', 'text'], ['rating', 'Rating', 'int'], ['comment', 'Comment', 'text']], rows, summary: [['Ratings', rows.length], ['Average', rows.length ? (rows.reduce((s, r) => s + r.rating, 0) / rows.length).toFixed(1) : '–'], ['2 or below', rows.filter((r) => r.rating <= 2).length]] };
    },
  },

  /* ------------------------------------------------------------- operations */
  {
    id: 'utilisation', group: 'Operations', title: 'Nurse utilisation and workload', filters: ['from', 'to', 'nurseId'], action: 'reports.view',
    description: 'Visits and hours for each nurse, and how evenly the work is spread.',
    async run(f) {
      const list = await nurses(f);
      const [visits, days] = await Promise.all([
        Visit.aggregate([{ $match: await visitMatch(f, { status: 'COMPLETED' }) }, { $group: { _id: '$nurseId', n: { $sum: 1 } } }]),
        AttendanceDay.aggregate([{ $match: { date: { $gte: f.from, $lte: f.to } } }, { $group: { _id: '$nurseId', care: { $sum: '$careMinutes' }, duty: { $sum: { $max: ['$dutyMinutes', '$workedMinutes'] } }, worked: { $sum: { $cond: [{ $gt: ['$visits', 0] }, 1, 0] } } } }]),
      ]);
      const v = new Map(visits.map((x) => [String(x._id), x.n]));
      const d = new Map(days.map((x) => [String(x._id), x]));
      const rows = list.map((n) => {
        const x = d.get(String(n._id)) || {};
        const done = v.get(String(n._id)) || 0;
        return { nurse: fullName(n.name), visits: done, days: x.worked || 0, perDay: x.worked ? Math.round((done / x.worked) * 10) / 10 : null, care: x.care || 0, duty: x.duty || 0, util: pct(x.care || 0, x.duty || 0) };
      });
      const counts = rows.map((r) => r.visits);
      return { columns: [['nurse', 'Nurse', 'text'], ['visits', 'Visits done', 'int'], ['days', 'Days worked', 'int'], ['perDay', 'Visits a day', 'num'], ['care', 'Care time', 'mins'], ['duty', 'On duty', 'mins'], ['util', 'Utilisation', 'pct']], rows, summary: [['Most visits', counts.length ? Math.max(...counts) : 0], ['Fewest visits', counts.length ? Math.min(...counts) : 0]] };
    },
  },
  {
    id: 'replacements', group: 'Operations', title: 'Replacements (leave and absence)', filters: ['from', 'to', 'nurseId'], action: 'reports.view',
    description: 'Visits of nurses on leave or away: who covered them, and whether the visit happened.',
    async run(f) {
      const q = { replacesVisitId: { $ne: null }, scheduledStart: { $gte: f.start, $lt: f.end } };
      if (f.nurseId) q.awayNurseId = oid(f.nurseId);
      const needs = await VisitNeed.find(q).populate('awayNurseId', 'name').populate('patientId', 'patientCode').populate({ path: 'visitId', select: 'status nurseId', populate: { path: 'nurseId', select: 'name' } }).sort({ scheduledStart: 1 }).lean();
      const rows = needs.map((n) => ({ when: n.scheduledStart, patient: n.patientId?.patientCode, away: fullName(n.awayNurseId?.name), why: n.reason === 'NURSE_ON_LEAVE' ? 'leave' : 'away', result: n.status === 'FILLED' ? (n.autoFilled ? 'covered (automatic)' : 'covered') : n.status === 'OPEN' ? 'waiting' : 'cancelled', by: fullName(n.visitId?.nurseId?.name), visit: n.visitId?.status || '' }));
      return { columns: [['when', 'Visit', 'datetime'], ['patient', 'Patient', 'text'], ['away', 'Nurse away', 'text'], ['why', 'Why', 'text'], ['result', 'Result', 'text'], ['by', 'Covered by', 'text'], ['visit', 'Visit status', 'text']], rows, summary: [['Visits to cover', rows.length], ['Covered', rows.filter((r) => r.result.startsWith('covered')).length], ['Still waiting', rows.filter((r) => r.result === 'waiting').length], ['Missed after cover', rows.filter((r) => r.visit === 'MISSED').length]] };
    },
  },
  {
    id: 'coverage', group: 'Operations', title: 'Coverage by area', filters: ['area'], action: 'reports.view',
    description: 'Active patients in each area, their nurses, and distance from the nurse’s home (where both are set).',
    async run(f) {
      const ids = await areaPatientIds(f.area);
      const pats = await Patient.find({ status: 'ACTIVE', ...(ids && { _id: { $in: ids } }) }).select('address').lean();
      const { Assignment } = await import('../../models/index.js');
      const asg = await Assignment.find({ patientId: { $in: pats.map((p) => p._id) }, active: true }).populate('nurseId', 'work.homeGeo').lean();
      const by = new Map();
      for (const p of pats) {
        const k = p.address?.city || '(no city)';
        const r = by.get(k) || by.set(k, { patients: 0, noPin: 0, noNurse: 0, nurses: new Set(), dist: [] }).get(k);
        r.patients += 1;
        if (p.address?.geo?.lat == null) r.noPin += 1;
        const mine = asg.filter((a) => String(a.patientId) === String(p._id));
        if (!mine.length) r.noNurse += 1;
        for (const a of mine) {
          r.nurses.add(String(a.nurseId?._id));
          const dkm = km(a.nurseId?.work?.homeGeo, p.address?.geo);
          if (dkm != null) r.dist.push(dkm);
        }
      }
      const rows = [...by.entries()].map(([k, r]) => ({ area: k, patients: r.patients, nurses: r.nurses.size, noNurse: r.noNurse, noPin: r.noPin, avgKm: r.dist.length ? Math.round((r.dist.reduce((s, x) => s + x, 0) / r.dist.length) * 10) / 10 : null })).sort((a, b) => b.patients - a.patients);
      return { columns: [['area', 'Area', 'text'], ['patients', 'Active patients', 'int'], ['nurses', 'Nurses', 'int'], ['noNurse', 'Without a nurse', 'int'], ['noPin', 'Without map pin', 'int'], ['avgKm', 'Avg km from nurse home', 'num']], rows };
    },
  },

  /* ------------------------------------------------------------------ money */
  {
    id: 'payroll-summary', group: 'Money', title: 'Payroll summary', filters: ['month', 'nurseId'], action: 'payroll.view', personalData: true,
    description: 'Payslips for the month, cost by component, change from last month, things to check.',
    async run(f) {
      const run = await PayrollRun.findOne({ month: f.month }).lean();
      if (!run) return { columns: [['note', 'Note', 'text']], rows: [{ note: `No payroll worked out for ${f.month} yet.` }] };
      const prev = await Payslip.find({ month: prevMonthOf(f.month) }).select('nurseId netPaise').lean();
      const prevBy = new Map(prev.map((p) => [String(p.nurseId), p.netPaise]));
      const slips = await Payslip.find({ runId: run._id, ...(f.nurseId && { nurseId: oid(f.nurseId) }) }).populate('nurseId', 'name employeeId').lean();
      const comp = {};
      for (const s of slips) for (const l of s.lines) comp[`${l.kind === 'EARNING' ? '+' : '−'} ${l.code}`] = (comp[`${l.kind === 'EARNING' ? '+' : '−'} ${l.code}`] || 0) + l.amountPaise;
      const rows = slips.map((s) => {
        const p = prevBy.get(String(s.nurseId?._id));
        return { nurse: fullName(s.nurseId?.name), id: s.nurseId?.employeeId, gross: s.grossPaise, deductions: s.deductionsPaise, net: s.netPaise, prev: p ?? null, change: p ? pct(s.netPaise - p, p) : null, checks: (s.anomalies || []).map((a) => a.code || a).join(', ') };
      });
      return {
        columns: [['nurse', 'Nurse', 'text'], ['id', 'ID', 'text'], ['gross', 'Gross', 'money'], ['deductions', 'Deductions', 'money'], ['net', 'Net', 'money'], ['prev', 'Last month net', 'money'], ['change', 'Change', 'pct'], ['checks', 'To check', 'text']],
        rows,
        summary: [['Run status', run.status], ['Payslips', slips.length], ['Total net', { money: run.totals?.netPaise || 0 }], ...Object.entries(comp).map(([k, v]) => [k, { money: v }])],
      };
    },
  },
  {
    id: 'incentives', group: 'Money', title: 'Incentives: target and achieved', filters: ['month', 'nurseId'], action: 'payroll.view', personalData: true,
    description: 'Visits counted for the incentive against the plan target.',
    async run(f) {
      const slips = await Payslip.find({ month: f.month, ...(f.nurseId && { nurseId: oid(f.nurseId) }) }).populate('nurseId', 'name').lean();
      const rows = slips.map((s) => ({ nurse: fullName(s.nurseId?.name), target: s.visits?.target ?? null, counted: s.visits?.counted ?? 0, fromEarlier: s.visits?.fromEarlier ?? 0, notVerified: s.visits?.notVerified ?? 0, amount: s.lines.filter((l) => l.code === 'INCENTIVE').reduce((t, l) => t + l.amountPaise, 0), workings: s.incentiveWorkings || '' }));
      return { columns: [['nurse', 'Nurse', 'text'], ['target', 'Target', 'int'], ['counted', 'Visits counted', 'int'], ['fromEarlier', 'From earlier months', 'int'], ['notVerified', 'Not verified yet', 'int'], ['amount', 'Incentive', 'money'], ['workings', 'Workings', 'text']], rows };
    },
  },
  {
    id: 'statutory', group: 'Money', title: 'Statutory summary (for the accountant)', filters: ['month'], action: 'payroll.view', personalData: true,
    description: 'PF, ESI, professional tax and TDS deducted, as worked out from the rules entered. Check with your accountant.',
    async run(f) {
      const slips = await Payslip.find({ month: f.month }).populate('nurseId', 'name employeeId').lean();
      const code = (s, c) => s.lines.filter((l) => l.code === c).reduce((t, l) => t + l.amountPaise, 0);
      const rows = slips.map((s) => ({ nurse: fullName(s.nurseId?.name), id: s.nurseId?.employeeId, gross: s.grossPaise, pf: code(s, 'PF'), esi: code(s, 'ESI'), pt: code(s, 'PT'), tds: code(s, 'TDS') }));
      const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
      const rules = await getRules('statutory');
      return {
        columns: [['nurse', 'Nurse', 'text'], ['id', 'ID', 'text'], ['gross', 'Gross', 'money'], ['pf', 'PF (employee)', 'money'], ['esi', 'ESI (employee)', 'money'], ['pt', 'Prof. tax', 'money'], ['tds', 'TDS', 'money']],
        rows,
        summary: [['PF', { money: sum('pf') }], ['ESI', { money: sum('esi') }], ['Professional tax', { money: sum('pt') }], ['TDS', { money: sum('tds') }]],
        notes: [`Rules → Statutory (version ${rules._version ?? 0}). Employer contributions are not included.`, ...(rules.pfEnabled || rules.esiEnabled || rules.ptEnabled || rules.tdsEnabled ? [] : ['All statutory deductions are switched off in Rules.'])],
      };
    },
  },
  {
    id: 'kit-consumption', group: 'Money', title: 'Kit consumption and losses', filters: ['from', 'to', 'nurseId', 'patientId', 'groupBy'], action: 'kits.manage',
    description: 'Items used in visits (by item, nurse or patient), and stock written off as damaged or expired.',
    async run(f) {
      const g = ['nurse', 'patient'].includes(f.groupBy) ? f.groupBy : 'item';
      const q = { type: { $in: ['USE', 'DAMAGE'] }, at: { $gte: f.start, $lt: f.end } };
      if (f.patientId) q.patientId = oid(f.patientId);
      const moves = await StockMovement.find(q).populate('itemId', 'name unit unitCostPaise').populate('fromLocationId', 'nurseId kind').populate('patientId', 'patientCode').lean();
      const filtered = f.nurseId ? moves.filter((m) => String(m.fromLocationId?.nurseId) === String(f.nurseId)) : moves;
      const names = g === 'nurse' ? await nurseMap([...new Set(filtered.map((m) => String(m.fromLocationId?.nurseId)).filter(Boolean))]) : null;
      const by = new Map();
      for (const m of filtered) {
        const key = g === 'nurse' ? fullName(names.get(String(m.fromLocationId?.nurseId))?.name) || 'Central store' : g === 'patient' ? m.patientId?.patientCode || '(not a visit)' : m.itemId?.name;
        const r = by.get(key) || by.set(key, { used: 0, lost: 0, usedPaise: 0, lostPaise: 0, unit: g === 'item' ? m.itemId?.unit : '' }).get(key);
        const cost = Math.round(m.qty * (m.unitCostPaise ?? m.itemId?.unitCostPaise ?? 0));
        if (m.type === 'USE') { r.used += m.qty; r.usedPaise += cost; } else { r.lost += m.qty; r.lostPaise += cost; }
      }
      const rows = [...by.entries()].map(([k, r]) => ({ key: k, unit: r.unit, used: Math.round(r.used * 100) / 100, usedPaise: r.usedPaise, lost: Math.round(r.lost * 100) / 100, lostPaise: r.lostPaise })).sort((a, b) => b.usedPaise - a.usedPaise);
      const t = rows.reduce((s, r) => ({ u: s.u + r.usedPaise, l: s.l + r.lostPaise }), { u: 0, l: 0 });
      return { columns: [['key', g === 'nurse' ? 'Nurse' : g === 'patient' ? 'Patient' : 'Item', 'text'], ...(g === 'item' ? [['unit', 'Unit', 'text']] : []), ['used', 'Used', 'num'], ['usedPaise', 'Cost used', 'money'], ['lost', 'Damaged / expired', 'num'], ['lostPaise', 'Cost lost', 'money']], rows, summary: [['Cost used', { money: t.u }], ['Cost lost', { money: t.l }]], notes: ['Costs are the cost entered for each item or batch (placeholders until real costs are entered).'] };
    },
  },
  {
    id: 'stock-valuation', group: 'Money', title: 'Stock value and reorder list', filters: [], action: 'kits.manage',
    description: 'Stock in the central store and nurses’ bags today, its value, and items below the reorder level.',
    async run() {
      const [bal, items, locs] = await Promise.all([balances(), KitItem.find({ active: true }).lean(), StockLocation.find().lean()]);
      const central = new Set(locs.filter((l) => l.kind === 'CENTRAL').map((l) => String(l._id)));
      const rows = items.map((it) => {
        const mine = bal.filter((b) => String(b.itemId) === String(it._id));
        const c = mine.filter((b) => central.has(String(b.locationId))).reduce((s, b) => s + b.qty, 0);
        const bags = mine.filter((b) => !central.has(String(b.locationId))).reduce((s, b) => s + b.qty, 0);
        return { item: it.name, unit: it.unit, central: c, bags, value: Math.round((c + bags) * (it.unitCostPaise || 0)), reorder: it.reorderLevel, order: c < it.reorderLevel ? Math.ceil(it.reorderLevel * 2 - c) : 0 };
      }).sort((a, b) => b.order - a.order || a.item.localeCompare(b.item));
      return { columns: [['item', 'Item', 'text'], ['unit', 'Unit', 'text'], ['central', 'Central store', 'num'], ['bags', 'In bags', 'num'], ['value', 'Value', 'money'], ['reorder', 'Reorder level', 'num'], ['order', 'Suggested order', 'int']], rows, summary: [['Total value', { money: rows.reduce((s, r) => s + r.value, 0) }], ['Items to reorder', rows.filter((r) => r.order > 0).length]], notes: ['Suggested order brings the central store up to twice the reorder level.'] };
    },
  },

  /* ------------------------------------------------------------- compliance */
  {
    id: 'document-expiry', group: 'Compliance', title: 'Staff document expiry', filters: ['to'], action: 'staff.manage',
    description: 'Licences and certificates expired or expiring in the next 90 days (or up to the “to” date).',
    async run(f) {
      const until = new Date(Math.max(Date.now() + 90 * DAY_MS, f.end));
      const users = await User.find({ 'documents.expiresAt': { $ne: null, $lte: until }, role: { $in: [ROLES.NURSE, ROLES.DOCTOR] } }).select('name role employeeId status documents').lean();
      const rows = [];
      for (const u of users) for (const d of u.documents || []) {
        if (!d.expiresAt || d.expiresAt > until) continue;
        rows.push({ person: fullName(u.name), role: u.role.toLowerCase(), doc: d.title || d.kind, expires: istDay(d.expiresAt), days: Math.ceil((d.expiresAt - Date.now()) / DAY_MS), status: d.status });
      }
      rows.sort((a, b) => a.days - b.days);
      return { columns: [['person', 'Name', 'text'], ['role', 'Role', 'text'], ['doc', 'Document', 'text'], ['expires', 'Expires', 'text'], ['days', 'Days left', 'int'], ['status', 'Checked', 'text']], rows, summary: [['Expired', rows.filter((r) => r.days <= 0).length], ['Within 30 days', rows.filter((r) => r.days > 0 && r.days <= 30).length]] };
    },
  },
  {
    id: 'consent-retention', group: 'Compliance', title: 'Consent status and retention due', filters: ['area'], action: 'patients.manage', patientData: true,
    description: 'Each patient’s latest consent decisions, and when a discharged patient’s records are due for review under Rules → Privacy.',
    async run(f) {
      const ids = await areaPatientIds(f.area);
      const pats = await Patient.find(ids ? { _id: { $in: ids } } : {}).select('patientCode name status consents updatedAt dischargedAt').lean();
      const privacy = await getRules('privacy').catch(() => ({}));
      const years = privacy.patientRecordYears || null;
      const TYPES = [['TREATMENT', 'Treatment'], ['TELECONSULTATION', 'Video'], ['CLINICAL_PHOTOS', 'Photos'], ['DATA_SHARING_FAMILY', 'Family'], ['COMMUNICATIONS', 'Messages']];
      const latest = (p, t) => {
        const c = (p.consents || []).filter((x) => x.type === t).sort((a, b) => new Date(b.recordedAt) - new Date(a.recordedAt))[0];
        return c ? (c.granted ? 'yes' : 'no') : '–';
      };
      const rows = pats.map((p) => {
        const ended = ['DISCHARGED', 'DECEASED'].includes(p.status) ? p.dischargedAt || p.updatedAt : null;
        const due = ended && years ? istDay(new Date(new Date(ended).getTime() + years * 365.25 * DAY_MS)) : '';
        return { patient: p.patientCode, name: fullName(p.name), status: p.status, ...Object.fromEntries(TYPES.map(([t]) => [t, latest(p, t)])), due };
      });
      return { columns: [['patient', 'Patient', 'text'], ['name', 'Name', 'text'], ['status', 'Status', 'text'], ...TYPES.map(([t, l]) => [t, l, 'text']), ['due', 'Retention review due', 'text']], rows, landscape: true, notes: [years ? `Records reviewed ${years} years after discharge (Rules → Privacy). Your lawyer sets this period.` : 'Set the record-keeping period in Rules → Privacy.'] };
    },
  },
  {
    id: 'audit-trail', group: 'Compliance', title: 'Audit trail', filters: ['from', 'to'], action: 'audit.view',
    description: 'Who did what and when (up to 20,000 entries). Medical details are never written to the audit log.',
    async run(f) {
      const logs = await AuditLog.find({ at: { $gte: f.start, $lt: f.end } }).populate('actorId', 'name').sort({ at: -1 }).limit(20000).lean();
      const rows = logs.map((l) => ({ at: l.at, who: fullName(l.actorId?.name) || 'system', role: l.actorRole || '', action: l.action, entity: l.entity || '', id: l.entityId ? String(l.entityId) : '', ip: l.ip || '' }));
      return { columns: [['at', 'When', 'datetime'], ['who', 'Who', 'text'], ['role', 'Role', 'text'], ['action', 'Action', 'text'], ['entity', 'Record', 'text'], ['id', 'Record id', 'text'], ['ip', 'IP', 'text']], rows, landscape: true };
    },
  },
];

function prevMonthOf(m) {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
}

export const reportById = (id) => REPORTS.find((r) => r.id === id);
