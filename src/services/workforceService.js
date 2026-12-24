/**
 * Nurse attendance and work analytics, worked out automatically from visit check-ins and
 * approved leave: nobody keeps a separate register.
 *
 * Days and months follow India time (IST, UTC+5:30, no daylight saving), whatever the
 * server's time zone.
 *
 * A nurse's day is:
 *  - PRESENT   checked in to at least one visit that day
 *  - LATE      present, but the first visit of the day was checked in after its start + grace
 *  - HALF_DAY  present, but the day (first check-in → last check-out, or duty time if longer)
 *              was shorter than Rules → Attendance → half day (off by default). Counts as 0.5.
 *  - LEAVE     approved leave covers the day (and no visit was worked)
 *  - ABSENT    visits were scheduled, the day is over, none was checked in and there is no leave
 *  - SCHEDULED today or later, with visits still to come
 *  - HOLIDAY   a company holiday with nothing scheduled
 *  - WEEKLY_OFF the nurse's weekly off with nothing scheduled
 *  - OFF       nothing scheduled and no leave
 * Visits belong to the day they are scheduled to start (a night shift counts on its start day).
 */
import { AttendanceDay, DutySession, Holiday, LeaveRequest, User, Visit } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';

const V = VISIT_STATUS;
export const IST_OFFSET_MS = 330 * 60_000;
export const LEAVE_TYPES = ['ANNUAL', 'SICK', 'EMERGENCY', 'OTHER'];

/** 'YYYY-MM-DD' of an instant in IST. */
export const istDay = (d) => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
export const istMonth = (d = new Date()) => istDay(d).slice(0, 7);
/** UTC instant at which an IST day starts. */
export const istDayStart = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS);

export function monthBounds(month) {
  const [y, m] = month.split('-').map(Number);
  const first = `${month}-01`;
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  return { from: istDayStart(first), to: istDayStart(next), days: daysBetween(first, next) };
}

function daysBetween(firstDay, endDayExclusive) {
  const out = [];
  for (let t = Date.parse(`${firstDay}T00:00:00Z`); t < Date.parse(`${endDayExclusive}T00:00:00Z`); t += 86400000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/**
 * Calendar days a leave covers (start and end inclusive). Leave is stored as calendar dates:
 * start at 00:00 UTC of the first day, end at 23:59:59.999 UTC of the last day.
 */
/** A leave date as 'YYYY-MM-DD'. */
export const leaveDate = (d) => new Date(d).toISOString().slice(0, 10);

export function leaveDays(leave) {
  const first = new Date(leave.startDate).toISOString().slice(0, 10);
  const last = new Date(leave.endDate).toISOString().slice(0, 10);
  return daysBetween(first, new Date(Date.parse(`${last}T00:00:00Z`) + 86400000).toISOString().slice(0, 10));
}

/** Attendance and leave rules from Settings (rules registry), in the shape this service uses. */
export async function getPolicy() {
  const [att, leave] = await Promise.all([getRules('attendance'), getRules('leave')]);
  return {
    lateGraceMinutes: att.lateGraceMinutes,
    halfDayUnderHours: att.halfDayUnderHours ?? 0,
    overtimeAfterHours: att.overtimeAfterHours ?? 9,
    checkoutReminderMinutes: att.checkoutReminderMinutes,
    leaveEntitlements: { ANNUAL: leave.annualDays, SICK: leave.sickDays, EMERGENCY: leave.emergencyDays, OTHER: leave.otherDays },
    weeklyOff: leave.weeklyOff || [],
    isDefault: att._isDefault && leave._isDefault,
    versions: { attendance: att._version, leave: leave._version },
  };
}

const lateMinutes = (visit) => (visit.checkIn?.at ? Math.round((new Date(visit.checkIn.at) - new Date(visit.scheduledStart)) / 60000) : null);
const workedMinutes = (visit) => (visit.checkIn?.at && visit.checkOut?.at ? Math.max(0, Math.round((new Date(visit.checkOut.at) - new Date(visit.checkIn.at)) / 60000)) : 0);
const pct = (n, d) => (d ? Math.round((n / d) * 100) : null);

/**
 * One nurse's month from preloaded visits and approved leaves.
 * Returns { days: [...], totals }.
 */
export function buildMonth({ days, visits, leaves, policy, holidays = new Map(), weeklyOff, closedDays = new Map(), dutyByDay = new Map(), now = new Date() }) {
  const offDays = new Set(weeklyOff?.length ? weeklyOff : policy.weeklyOff || []);
  const today = istDay(now);
  const leaveByDay = new Map();
  for (const l of leaves) for (const d of leaveDays(l)) if (!leaveByDay.has(d)) leaveByDay.set(d, l.type);

  const byDay = new Map(days.map((d) => [d, []]));
  for (const v of visits) {
    const d = istDay(v.scheduledStart);
    if (byDay.has(d)) byDay.get(d).push(v);
  }

  const t = {
    daysWorked: 0, halfDays: 0, overtimeMinutes: 0, lateDays: 0, absentDays: 0, leaveDays: 0, offDays: 0, holidays: 0, leaveByType: {},
    minutesWorked: 0, visitsScheduled: 0, visitsCompleted: 0, visitsMissed: 0, visitsCancelled: 0, visitsInProgress: 0, visitsUpcoming: 0,
    checkedIn: 0, onTime: 0, caseSheetsComplete: 0, ratings: 0, ratingSum: 0,
  };
  const patients = new Set();

  const out = days.map((day) => {
    const list = (byDay.get(day) || []).sort((a, b) => new Date(a.scheduledStart) - new Date(b.scheduledStart));
    const live = list.filter((v) => v.status !== V.CANCELLED);
    const worked = live.filter((v) => v.checkIn?.at);
    const firstWorked = worked[0];
    const late = firstWorked ? lateMinutes(firstWorked) : null;
    const minutes = worked.reduce((s, v) => s + workedMinutes(v), 0);
    const leaveType = leaveByDay.get(day);
    const firstIn = firstWorked?.checkIn?.at;
    const lastOut = worked.map((v) => v.checkOut?.at).filter(Boolean).sort((a, b) => new Date(a) - new Date(b)).pop();
    const span = firstIn && lastOut ? Math.max(0, Math.round((new Date(lastOut) - new Date(firstIn)) / 60000)) : null;
    const duty = Math.round(dutyByDay.get(day) || 0);
    const dayLength = span === null ? (duty || null) : Math.max(span, duty);
    const overtime = dayLength && policy.overtimeAfterHours ? Math.max(0, dayLength - policy.overtimeAfterHours * 60) : 0;

    let status;
    if (worked.length) {
      const half = policy.halfDayUnderHours > 0 && day < today && dayLength !== null && dayLength < policy.halfDayUnderHours * 60;
      status = half ? 'HALF_DAY' : late !== null && late > policy.lateGraceMinutes ? 'LATE' : 'PRESENT';
    }
    else if (leaveType) status = 'LEAVE';
    else if (live.length && day < today) status = 'ABSENT';
    else if (live.length) status = 'SCHEDULED';
    else if (holidays.has(day)) status = 'HOLIDAY';
    else if (offDays.has(new Date(`${day}T00:00:00Z`).getUTCDay())) status = 'WEEKLY_OFF';
    else status = 'OFF';

    if (status === 'PRESENT' || status === 'LATE') t.daysWorked += 1;
    if (status === 'HALF_DAY') { t.daysWorked += 0.5; t.halfDays += 1; }
    if (worked.length) t.overtimeMinutes += overtime;
    if (status === 'LATE') t.lateDays += 1;
    if (status === 'ABSENT') t.absentDays += 1;
    if (status === 'LEAVE') {
      t.leaveDays += 1;
      t.leaveByType[leaveType] = (t.leaveByType[leaveType] || 0) + 1;
    }
    if (status === 'OFF' || status === 'WEEKLY_OFF') t.offDays += 1;
    if (status === 'HOLIDAY') t.holidays += 1;
    t.minutesWorked += minutes;

    for (const v of list) {
      if (v.status === V.CANCELLED) { t.visitsCancelled += 1; continue; }
      t.visitsScheduled += 1;
      if (v.status === V.COMPLETED) t.visitsCompleted += 1;
      if (v.status === V.MISSED) t.visitsMissed += 1;
      if (v.status === V.STARTED) t.visitsInProgress += 1;
      if (v.status === V.SCHEDULED) t.visitsUpcoming += 1;
      if (v.checkIn?.at) {
        t.checkedIn += 1;
        if (lateMinutes(v) <= policy.lateGraceMinutes) t.onTime += 1;
        patients.add(String(v.patientId?._id || v.patientId));
      }
      if (v.status === V.COMPLETED && v.assessment?.vitals) t.caseSheetsComplete += 1;
      if (v.feedback?.rating) { t.ratings += 1; t.ratingSum += v.feedback.rating; }
    }

    return {
      date: day,
      status,
      leaveType: status === 'LEAVE' ? leaveType : undefined,
      holiday: holidays.get(day),
      firstIn,
      lastOut,
      minutes,
      dayMinutes: dayLength ?? undefined,
      dutyMinutes: duty || undefined,
      overtimeMinutes: worked.length && overtime ? overtime : undefined,
      closed: closedDays.has(day) || undefined,
      autoFixes: closedDays.get(day)?.autoFixes?.length ? closedDays.get(day).autoFixes : undefined,
      needsReview: closedDays.get(day)?.needsReview || undefined,
      lateMinutes: status === 'LATE' ? late : undefined,
      visits: live.length,
      completed: live.filter((v) => v.status === V.COMPLETED).length,
      missed: live.filter((v) => v.status === V.MISSED).length,
    };
  });

  const closed = t.visitsCompleted + t.visitsMissed;
  return {
    days: out,
    totals: {
      daysWorked: t.daysWorked,
      halfDays: t.halfDays,
      overtimeHours: Math.round((t.overtimeMinutes / 60) * 10) / 10,
      lateDays: t.lateDays,
      absentDays: t.absentDays,
      leaveDays: t.leaveDays,
      leaveByType: t.leaveByType,
      offDays: t.offDays,
      holidays: t.holidays,
      hoursWorked: Math.round((t.minutesWorked / 60) * 10) / 10,
      avgVisitMinutes: t.visitsCompleted ? Math.round(t.minutesWorked / t.visitsCompleted) : null,
      visitsScheduled: t.visitsScheduled,
      visitsCompleted: t.visitsCompleted,
      visitsMissed: t.visitsMissed,
      visitsCancelled: t.visitsCancelled,
      visitsInProgress: t.visitsInProgress,
      visitsUpcoming: t.visitsUpcoming,
      patientsServed: patients.size,
      onTimeRate: pct(t.onTime, t.checkedIn),
      completionRate: pct(t.visitsCompleted, closed),
      caseSheetRate: pct(t.caseSheetsComplete, t.visitsCompleted),
      rating: t.ratings ? Math.round((t.ratingSum / t.ratings) * 10) / 10 : null,
      ratingCount: t.ratings,
    },
  };
}

const VISIT_FIELDS = 'nurseId patientId scheduledStart scheduledEnd status checkIn.at checkOut.at assessment.vitals feedback.rating';

/** Minutes of one duty session on each IST day it touches: [[day, minutes]]. */
export function dutySplit(d, now = new Date()) {
  const out = [];
  let t = new Date(d.startedAt).getTime();
  const end = new Date(d.endedAt || now).getTime();
  while (t < end) {
    const day = istDay(new Date(t));
    const next = Math.min(end, istDayStart(new Date(Date.parse(`${day}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10)).getTime());
    out.push([day, (next - t) / 60000]);
    t = next;
  }
  return out;
}

/** Month report for several nurses (all active nurses when nurseIds is omitted). */
export async function monthReport(month, { nurseIds } = {}) {
  const { from, to, days } = monthBounds(month);
  const nurses = await User.find({ role: ROLES.NURSE, ...(nurseIds ? { _id: { $in: nurseIds } } : { status: ACCOUNT_STATUS.ACTIVE }) })
    .select('name employeeId status work.weeklyOff').sort({ 'name.first': 1 }).lean();
  const ids = nurses.map((n) => n._id);
  const [visits, leaves, policy, holidayRows, closedRows, duties] = await Promise.all([
    Visit.find({ nurseId: { $in: ids }, scheduledStart: { $gte: from, $lt: to } }).select(VISIT_FIELDS).lean(),
    LeaveRequest.find({ nurseId: { $in: ids }, status: 'APPROVED', startDate: { $lt: to }, endDate: { $gte: from } }).select('nurseId type startDate endDate').lean(),
    getPolicy(),
    Holiday.find({ date: { $gte: days[0], $lte: days[days.length - 1] } }).select('date name').lean(),
    AttendanceDay.find({ nurseId: { $in: ids }, date: { $gte: days[0], $lte: days[days.length - 1] } }).select('nurseId date autoFixes needsReview').lean(),
    DutySession.find({ nurseId: { $in: ids }, startedAt: { $lt: to }, $or: [{ endedAt: null }, { endedAt: { $gt: from } }] }).select('nurseId startedAt endedAt').lean(),
  ]);
  const cBy = new Map();
  for (const c of closedRows) {
    if (!cBy.has(String(c.nurseId))) cBy.set(String(c.nurseId), new Map());
    cBy.get(String(c.nurseId)).set(c.date, c);
  }
  const dBy = new Map();
  for (const d of duties) {
    const m = dBy.get(String(d.nurseId)) || new Map();
    for (const [day, mins] of dutySplit(d)) m.set(day, (m.get(day) || 0) + mins);
    dBy.set(String(d.nurseId), m);
  }
  const holidays = new Map(holidayRows.map((h) => [h.date, h.name]));
  const group = (rows) => rows.reduce((m, r) => m.set(String(r.nurseId), [...(m.get(String(r.nurseId)) || []), r]), new Map());
  const vBy = group(visits);
  const lBy = group(leaves);
  return {
    month,
    days,
    policy,
    holidays: holidayRows,
    nurses: nurses.map((n) => ({ nurse: n, ...buildMonth({ days, visits: vBy.get(String(n._id)) || [], leaves: lBy.get(String(n._id)) || [], policy, holidays, weeklyOff: n.work?.weeklyOff, closedDays: cBy.get(String(n._id)), dutyByDay: dBy.get(String(n._id)) }) })),
  };
}

/** Leave used and left this calendar year, by type. Pending requests are shown separately. */
export async function leaveBalance(nurseId, year = Number(istMonth().slice(0, 4))) {
  const from = istDayStart(`${year}-01-01`);
  const to = istDayStart(`${year + 1}-01-01`);
  const [leaves, policy] = await Promise.all([
    LeaveRequest.find({ nurseId, status: { $in: ['APPROVED', 'PENDING'] }, startDate: { $lt: to }, endDate: { $gte: from } }).select('type status startDate endDate').lean(),
    getPolicy(),
  ]);
  const used = {};
  const pending = {};
  for (const l of leaves) {
    const n = leaveDays(l).filter((d) => d.startsWith(String(year))).length;
    const bucket = l.status === 'APPROVED' ? used : pending;
    bucket[l.type] = (bucket[l.type] || 0) + n;
  }
  return {
    year,
    isDefaultPolicy: policy.isDefault,
    types: LEAVE_TYPES.map((type) => {
      const entitled = policy.leaveEntitlements[type] ?? 0;
      return { type, entitled, used: used[type] || 0, pending: pending[type] || 0, remaining: Math.max(0, entitled - (used[type] || 0)) };
    }),
  };
}

/** Scheduled or in-progress visits that fall inside a leave: these need another nurse. */
export async function leaveConflicts(leave) {
  const days = new Set(leaveDays(leave));
  const visits = await Visit.find({
    nurseId: leave.nurseId?._id || leave.nurseId,
    status: { $in: [V.SCHEDULED, V.STARTED] },
    scheduledStart: { $gte: new Date(new Date(leave.startDate).getTime() - 86400_000), $lte: new Date(new Date(leave.endDate).getTime() + 86400_000) },
  }).select('scheduledStart patientId').populate('patientId', 'patientCode').sort({ scheduledStart: 1 }).limit(200).lean();
  return visits.filter((v) => days.has(istDay(v.scheduledStart)));
}

/** Today's attendance across nurses, for the admin dashboard. */
export async function todaySnapshot(now = new Date()) {
  const day = istDay(now);
  const report = await monthReport(day.slice(0, 7));
  const counts = { PRESENT: 0, HALF_DAY: 0, LATE: 0, LEAVE: 0, ABSENT: 0, SCHEDULED: 0, HOLIDAY: 0, WEEKLY_OFF: 0, OFF: 0 };
  const rows = report.nurses.map((n) => {
    const d = n.days.find((x) => x.date === day);
    counts[d.status] += 1;
    return { nurse: n.nurse, ...d };
  });
  return { date: day, counts, nurses: rows };
}
