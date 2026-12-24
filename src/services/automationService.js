/**
 * Automatic follow-up so coordinators don't have to watch the schedule all day:
 *  - late check-in: the nurse and the administrators are told once per visit
 *  - checkout reminder: the nurse is reminded once when a visit runs past its end
 *  - evening digest: administrators get one summary of the day
 *  - "needs attention": a live list of what an administrator should act on
 * Notifications carry names of staff and patient codes only, never clinical details.
 */
import { AttendanceCorrection, AttendanceDay, BackupLog, CaregiverLink, DataRequest, Device, HealthAlert, IntegrityFlag, LeaveRequest, Patient, PayrollRun, SecurityIncident, Setting, SosEvent, User, Visit, VisitNeed } from '../models/index.js';
import { OPEN_REQUEST } from '../models/privacy.js';
import { env } from '../config/env.js';
import { FLAG_TEXT } from './integrityService.js';
import { kitAlerts } from './kitService.js';
import { ACCOUNT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';
import { notify } from './notificationService.js';
import { getRules } from '../rules/service.js';
import { getPolicy, istDay, leaveConflicts, leaveDate, todaySnapshot } from './workforceService.js';

const V = VISIT_STATUS;
const NEED_TEXT = {
  NO_NURSE_ASSIGNED: 'no nurse assigned', NURSE_ON_LEAVE: 'usual nurse on leave', NURSE_WEEKLY_OFF: 'usual nurse’s weekly off',
  OUTSIDE_SHIFT: 'outside the usual nurse’s shift', NURSE_BUSY: 'usual nurse busy', NURSE_FULL: 'usual nurse fully booked', NURSE_INACTIVE: 'usual nurse not active', NURSE_ABSENT: 'usual nurse away',
};
const fullName = (n) => [n?.first, n?.last].filter(Boolean).join(' ');
const hhmm = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });

async function adminIds() {
  return (await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean()).map((u) => u._id);
}

/** The patient's own account and family members allowed to see appointments. */
export async function patientSideRecipients(patientId) {
  const [patient, links] = await Promise.all([
    Patient.findById(patientId).select('userId').lean(),
    CaregiverLink.find({ patientId, revokedAt: null, permissions: 'VIEW_APPOINTMENTS' }).select('caregiverUserId').lean(),
  ]);
  return [...new Set([patient?.userId, ...links.map((l) => l.caregiverUserId)].filter(Boolean).map(String))];
}

/** Tell the patient and family that the nurse has arrived or finished (no clinical detail). */
export async function notifyPatientSide(visit, kind) {
  const ids = await patientSideRecipients(visit.patientId);
  const at = hhmm(kind === 'arrived' ? visit.checkIn?.at : visit.checkOut?.at);
  const msg = kind === 'arrived'
    ? { type: 'VISIT_NURSE_ARRIVED', title: 'Your nurse has arrived', body: `Checked in at ${at}.` }
    : { type: 'VISIT_COMPLETED', title: 'Visit completed', body: visit.summaryApproved ? `Finished at ${at}. The visit summary is ready, and you can rate the visit.` : `Finished at ${at}. You can rate the visit in the app.` };
  await Promise.all(ids.map((id) => notify(id, { ...msg, data: { visitId: String(visit._id) } }).catch(() => {})));
}

/** Late check-ins and overdue checkouts. Each reminder is sent once per visit. */
export async function runVisitAlerts(now = new Date()) {
  const policy = await getPolicy();
  const lateCutoff = new Date(now - policy.lateGraceMinutes * 60_000);
  const late = await Visit.find({
    status: V.SCHEDULED,
    scheduledStart: { $lte: lateCutoff, $gte: new Date(now - 12 * 3600_000) },
    'alerts.lateAt': null,
  }).populate('nurseId', 'name').populate('patientId', 'patientCode').limit(200);

  const admins = late.length ? await adminIds() : [];
  for (const v of late) {
    const claimed = await Visit.updateOne({ _id: v._id, 'alerts.lateAt': null }, { $set: { 'alerts.lateAt': now } });
    if (!claimed.modifiedCount) continue;
    const code = v.patientId?.patientCode || 'patient';
    notify(v.nurseId._id, { type: 'VISIT_LATE', title: 'Visit not checked in', body: `Your ${hhmm(v.scheduledStart)} visit (${code}) has started. Check in when you arrive, or tell your coordinator if you are delayed.`, data: { visitId: String(v._id) }, highPriority: true }).catch(() => {});
    for (const a of admins) notify(a, { type: 'NURSE_LATE', title: 'Nurse has not checked in', body: `${fullName(v.nurseId.name)} · ${code} · due ${hhmm(v.scheduledStart)}`, data: { visitId: String(v._id) } }).catch(() => {});
  }

  const overdue = await Visit.find({
    status: V.STARTED,
    scheduledEnd: { $lte: new Date(now - policy.checkoutReminderMinutes * 60_000) },
    'alerts.checkoutReminderAt': null,
  }).populate('patientId', 'patientCode').limit(200);
  for (const v of overdue) {
    const claimed = await Visit.updateOne({ _id: v._id, 'alerts.checkoutReminderAt': null }, { $set: { 'alerts.checkoutReminderAt': now } });
    if (!claimed.modifiedCount) continue;
    notify(v.nurseId, { type: 'CHECKOUT_REMINDER', title: 'Remember to check out', body: `Your visit (${v.patientId?.patientCode || 'patient'}) was due to end at ${hhmm(v.scheduledEnd)}. Finish the case sheet and check out.`, data: { visitId: String(v._id) } }).catch(() => {});
  }
  return { late: late.length, overdue: overdue.length };
}

/** One evening summary for administrators, once a day, after the time set in Settings → Alerts. */
export async function runDailyDigest(now = new Date()) {
  const day = istDay(now);
  const { dailyDigestTime } = await getRules('alerts');
  const istClock = new Date(now.getTime() + 330 * 60_000).toISOString().slice(11, 16);
  if (istClock < dailyDigestTime) return null;
  // Claim today's digest: matches only if it was not sent today; a duplicate-key error means it was.
  try {
    await Setting.findOneAndUpdate({ key: 'digest.lastSent', value: { $ne: day } }, { $set: { value: day } }, { upsert: true });
  } catch (err) {
    if (err?.code === 11000) return null;
    throw err;
  }
  const [snap, pendingLeaves, missed] = await Promise.all([
    todaySnapshot(now),
    LeaveRequest.countDocuments({ status: 'PENDING' }),
    Visit.countDocuments({ status: V.MISSED, scheduledStart: { $gte: new Date(now - 24 * 3600_000) } }),
  ]);
  const c = snap.counts;
  const on = c.PRESENT + c.LATE;
  const body = [
    `${on} nurse${on === 1 ? '' : 's'} worked today${c.LATE ? ` (${c.LATE} late)` : ''}`,
    c.ABSENT ? `${c.ABSENT} absent` : null,
    c.LEAVE ? `${c.LEAVE} on leave` : null,
    missed ? `${missed} missed visit${missed === 1 ? '' : 's'}` : null,
    pendingLeaves ? `${pendingLeaves} leave request${pendingLeaves === 1 ? '' : 's'} waiting` : null,
  ].filter(Boolean).join(' · ');
  const admins = await adminIds();
  await Promise.all(admins.map((a) => notify(a, { type: 'DAILY_DIGEST', title: 'Today’s attendance', body, data: { date: day } }).catch(() => {})));
  return { day, body };
}

const DAY_MS = 86400_000;
const EXPIRY_STEPS = [0, 7, 15, 30]; // days before expiry when a reminder goes out (0 = expired)
const docLabel = (d) => d.title || String(d.kind || 'Document').replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());

/** Licences and certificates of active staff that expire within 30 days (or already have). */
async function expiringCredentials(now) {
  const soon = new Date(now.getTime() + 30 * DAY_MS);
  const users = await User.find({
    role: { $in: [ROLES.NURSE, ROLES.DOCTOR] },
    status: ACCOUNT_STATUS.ACTIVE,
    $or: [{ 'professional.documents.expiresAt': { $lte: soon } }, { 'professional.registrationValidUntil': { $lte: soon } }],
  });
  const out = [];
  for (const u of users) {
    const reg = u.professional?.registrationValidUntil;
    if (reg && reg <= soon) out.push({ user: u, label: 'Council registration', expiresAt: reg, sent: u.professional.registrationRemindersSent || (u.professional.registrationRemindersSent = []) });
    for (const d of u.professional?.documents || []) {
      if (d.expiresAt && d.expiresAt <= soon && d.status !== 'REJECTED') out.push({ user: u, label: docLabel(d), expiresAt: d.expiresAt, sent: d.remindersSent || (d.remindersSent = []), docId: d._id });
    }
  }
  return out;
}

/**
 * Reminders 30, 15 and 7 days before a staff licence or certificate expires, and on the day it
 * expires: to the person and to administrators, once per step. Safe to run often.
 */
export async function runExpiryReminders(now = new Date()) {
  const items = await expiringCredentials(now);
  const admins = items.length ? await adminIds() : [];
  let sent = 0;
  const touched = new Set();
  for (const it of items) {
    const daysLeft = Math.ceil((it.expiresAt - now) / DAY_MS);
    const step = EXPIRY_STEPS.find((s) => daysLeft <= s);
    if (step === undefined || it.sent.includes(step)) continue;
    it.sent.push(step);
    touched.add(it.user);
    const when = daysLeft <= 0 ? 'has expired' : `expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
    notify(it.user._id, { type: 'DOCUMENT_EXPIRING', title: 'Document expiring', body: `Your ${it.label.toLowerCase()} ${when}. Please send the renewed copy to the office.` }).catch(() => {});
    for (const a of admins) notify(a, { type: 'STAFF_DOCUMENT_EXPIRING', title: 'Staff document expiring', body: `${fullName(it.user.name)} · ${it.label} ${when}` }).catch(() => {});
    sent += 1;
  }
  for (const u of touched) {
    u.markModified('professional');
    await u.save();
  }
  return { sent };
}

/**
 * What an administrator should act on now, most urgent first. Each item has a kind, a
 * severity (high / medium / low), a short title and the ids needed to open it.
 */
export async function attentionItems(now = new Date()) {
  const [policy, alerts] = await Promise.all([getPolicy(), getRules('alerts')]);
  const dayStart = new Date(Date.parse(`${istDay(now)}T00:00:00Z`) - 330 * 60_000);
  const ahead = new Date(now.getTime() + alerts.leaveClashLookaheadDays * 86400_000);
  const [late, overdue, missedToday, pending, approvedSoon, lowRatings, noLocation, newPhones, openNeeds, expiring] = await Promise.all([
    Visit.find({ status: V.SCHEDULED, scheduledStart: { $lte: new Date(now - policy.lateGraceMinutes * 60_000), $gte: dayStart } })
      .select('scheduledStart nurseId patientId').populate('nurseId', 'name').populate('patientId', 'patientCode').sort({ scheduledStart: 1 }).limit(50).lean(),
    Visit.find({ status: V.STARTED, scheduledEnd: { $lte: new Date(now - policy.checkoutReminderMinutes * 60_000) } })
      .select('scheduledEnd nurseId patientId').populate('nurseId', 'name').populate('patientId', 'patientCode').limit(50).lean(),
    Visit.find({ status: V.MISSED, scheduledStart: { $gte: dayStart } }).select('scheduledStart nurseId patientId').populate('nurseId', 'name').populate('patientId', 'patientCode').limit(50).lean(),
    LeaveRequest.find({ status: 'PENDING' }).populate('nurseId', 'name').sort({ startDate: 1 }).limit(50).lean(),
    LeaveRequest.find({ status: 'APPROVED', endDate: { $gte: now }, startDate: { $lte: ahead } }).populate('nurseId', 'name').limit(50).lean(),
    Visit.find({ 'feedback.rating': { $lte: alerts.lowRatingAtOrBelow }, 'feedback.at': { $gte: new Date(now - 7 * 86400_000) } })
      .select('feedback scheduledStart nurseId patientId').populate('nurseId', 'name').populate('patientId', 'patientCode').limit(20).lean(),
    Visit.distinct('patientId', { status: V.SCHEDULED, scheduledStart: { $gte: now, $lte: ahead } }).then((ids) => Patient.find({ _id: { $in: ids }, 'address.geo.lat': null }).select('patientCode name').limit(20).lean()),
    Device.find({ status: 'PENDING' }).populate('userId', 'name role').sort({ firstSeenAt: 1 }).limit(30).lean(),
    VisitNeed.find({ status: 'OPEN', scheduledStart: { $gte: now, $lte: new Date(now.getTime() + 30 * DAY_MS) } }).populate('patientId', 'patientCode').populate('awayNurseId', 'name').sort({ scheduledStart: 1 }).limit(100).lean(),
    expiringCredentials(now),
  ]);

  const items = [];
  for (const v of late) items.push({ kind: 'LATE_CHECKIN', severity: 'high', title: `${fullName(v.nurseId?.name)} has not checked in`, detail: `${v.patientId?.patientCode} · due ${hhmm(v.scheduledStart)}`, visitId: v._id, nurseId: v.nurseId?._id });
  for (const v of overdue) items.push({ kind: 'CHECKOUT_OVERDUE', severity: 'medium', title: `${fullName(v.nurseId?.name)} has not checked out`, detail: `${v.patientId?.patientCode} · ended ${hhmm(v.scheduledEnd)}`, visitId: v._id, nurseId: v.nurseId?._id });
  for (const v of missedToday) items.push({ kind: 'MISSED_VISIT', severity: 'high', title: `Missed visit · ${v.patientId?.patientCode}`, detail: `${fullName(v.nurseId?.name)} · ${hhmm(v.scheduledStart)}`, visitId: v._id, nurseId: v.nurseId?._id });

  const coveredLeaves = new Set(openNeeds.filter((n) => n.leaveId).map((n) => String(n.leaveId)));
  for (const l of [...pending, ...approvedSoon]) {
    const clashes = await leaveConflicts(l);
    const isPending = l.status === 'PENDING';
    if (!isPending && !clashes.length) continue;
    if (!isPending && coveredLeaves.has(String(l._id))) continue; // shown as a replacements card below
    items.push({
      kind: isPending ? 'LEAVE_PENDING' : 'LEAVE_CLASH',
      severity: clashes.length ? 'high' : 'medium',
      title: isPending ? `Leave request · ${fullName(l.nurseId?.name)}` : `Reassign visits · ${fullName(l.nurseId?.name)} is on leave`,
      detail: `${l.type ? `${l.type.toLowerCase()} · ` : ''}${leaveDate(l.startDate)}${leaveDate(l.startDate) === leaveDate(l.endDate) ? '' : ` to ${leaveDate(l.endDate)}`}${l.halfDay ? ` (half day ${l.halfDay})` : ''}${clashes.length ? ` · ${clashes.length} visit${clashes.length === 1 ? '' : 's'} need another nurse` : ''}${isPending && l.check?.reasons?.length ? ` · ${l.check.reasons.filter((r) => !/visit/.test(r)).slice(0, 2).join(' · ')}` : ''}`.replace(/ · $/, ''),
      leaveId: l._id,
      nurseId: l.nurseId?._id,
      conflicts: clashes.length,
    });
  }
  for (const v of lowRatings) items.push({ kind: 'LOW_RATING', severity: 'medium', title: `Low rating (${v.feedback.rating}/5) · ${v.patientId?.patientCode}`, detail: `${fullName(v.nurseId?.name)}${v.feedback.comment ? ` · “${v.feedback.comment.slice(0, 80)}”` : ''}`, visitId: v._id, nurseId: v.nurseId?._id });
  for (const p of noLocation) items.push({ kind: 'PATIENT_LOCATION', severity: 'medium', title: `Add map location · ${p.patientCode}`, detail: 'Visits this week cannot be checked in without it', patientId: p._id });

  // Replacements: one card per nurse who is away, with "Use suggestions" for all of them.
  const away = new Map();
  for (const n of openNeeds.filter((x) => x.replacesVisitId)) {
    const k = String(n.awayNurseId?._id || n.awayNurseId);
    if (!away.has(k)) away.set(k, { nurse: n.awayNurseId, needs: [] });
    away.get(k).needs.push(n);
  }
  for (const { nurse, needs } of away.values()) {
    const first = needs[0];
    items.push({
      kind: 'REPLACEMENTS', severity: first.scheduledStart - now < 2 * DAY_MS ? 'high' : 'medium',
      title: `Replace ${fullName(nurse?.name) || 'nurse'} · ${needs.length} visit${needs.length === 1 ? '' : 's'}`,
      detail: `${first.reason === 'NURSE_ON_LEAVE' ? 'On leave' : 'Away'} · first ${istDay(first.scheduledStart)} ${hhmm(first.scheduledStart)}`,
      needIds: needs.map((n) => n._id), nurseId: nurse?._id,
    });
  }
  // Planner needs: the next 7 days (replacements above look 30 days ahead, as leave is planned early).
  for (const n of openNeeds.filter((x) => !x.replacesVisitId && x.scheduledStart - now <= 7 * DAY_MS)) {
    const soon = n.scheduledStart - now < 2 * DAY_MS;
    items.push({ kind: 'VISIT_NEEDS_NURSE', severity: soon ? 'high' : 'medium', title: `Choose a nurse · ${n.patientId?.patientCode}`, detail: `${istDay(n.scheduledStart)} ${hhmm(n.scheduledStart)} · ${NEED_TEXT[n.reason] || 'needs a nurse'}`, needId: n._id, patientId: n.patientId?._id });
  }
  for (const e of expiring) {
    const daysLeft = Math.ceil((e.expiresAt - now) / DAY_MS);
    items.push({ kind: 'DOCUMENT_EXPIRING', severity: daysLeft <= 0 ? 'high' : daysLeft <= 7 ? 'medium' : 'low', title: `${e.label} ${daysLeft <= 0 ? 'expired' : 'expiring'} · ${fullName(e.user.name)}`, detail: daysLeft <= 0 ? `Expired on ${istDay(e.expiresAt)}` : `Expires ${istDay(e.expiresAt)} (${daysLeft} day${daysLeft === 1 ? '' : 's'})`, userId: e.user._id });
  }
  // Phase 3: SOS, phone checks, attendance corrections and days to review, medical kits.
  const [sos, flags, corrections, reviewDays, kits] = await Promise.all([
    SosEvent.find({ status: { $in: ['OPEN', 'ACKNOWLEDGED'] } }).populate('nurseId', 'name').sort({ at: -1 }).limit(20).lean(),
    IntegrityFlag.find({ status: 'OPEN' }).populate('userId', 'name').sort({ lastAt: -1 }).limit(40).lean(),
    AttendanceCorrection.find({ status: 'PENDING' }).populate('nurseId', 'name').sort({ createdAt: 1 }).limit(40).lean(),
    AttendanceDay.find({ needsReview: true }).populate('nurseId', 'name').sort({ date: -1 }).limit(40).lean(),
    kitAlerts(now),
  ]);
  // Health alerts: readings outside the patient's limits (no readings in this list; open to see them).
  for (const h of await HealthAlert.find({ status: 'OPEN' }).populate('patientId', 'patientCode').populate('nurseId', 'name').sort({ updatedAt: -1 }).limit(30).lean()) {
    items.push({ kind: 'HEALTH_ALERT', severity: 'critical', title: `Health alert · ${h.patientId?.patientCode}`, detail: `${h.readings.length} reading${h.readings.length === 1 ? '' : 's'} outside the limits · ${fullName(h.nurseId?.name)} · ${istDay(h.updatedAt)} ${hhmm(h.updatedAt)}`, alertId: h._id, visitId: h.visitId, patientId: h.patientId?._id });
  }
  for (const x of sos) {
    items.push({ kind: 'SOS', severity: x.status === 'OPEN' ? 'critical' : 'high', title: `SOS · ${fullName(x.nurseId?.name)}`, detail: `${x.status === 'OPEN' ? 'Not answered yet' : 'Acknowledged'} · ${istDay(x.at)} ${hhmm(x.at)}`, sosId: x._id, nurseId: x.nurseId?._id });
  }
  for (const f of flags) {
    items.push({ kind: 'INTEGRITY_FLAG', severity: ['MOCK_GPS', 'ROOTED'].includes(f.type) ? 'high' : 'low', title: `${FLAG_TEXT[f.type]} · ${fullName(f.userId?.name)}`, detail: `${f.count > 1 ? `${f.count} times · ` : ''}last ${istDay(f.lastAt)} ${hhmm(f.lastAt)}${f.evidence?.distanceMeters ? ` · ${f.evidence.distanceMeters} m away` : ''}`, flagId: f._id, nurseId: f.userId?._id });
  }
  for (const c of corrections) items.push({ kind: 'CORRECTION_PENDING', severity: 'medium', title: `Attendance correction · ${fullName(c.nurseId?.name)}`, detail: `${c.date} · ${c.reason.slice(0, 80)}`, correctionId: c._id, nurseId: c.nurseId?._id });
  for (const d of reviewDays) items.push({ kind: 'ATTENDANCE_REVIEW', severity: 'medium', title: `Check attendance · ${fullName(d.nurseId?.name)}`, detail: `${d.date} · ${d.reviewReasons.includes('VISIT_NOT_CHECKED_OUT') ? 'visit not checked out, no case sheet' : 'correction waiting'}`, nurseId: d.nurseId?._id, date: d.date });
  for (const l of kits.low.slice(0, 20)) items.push({ kind: 'KIT_LOW', severity: l.central ? 'medium' : 'low', title: `Low stock · ${l.item}`, detail: `${l.where}: ${l.qty} (keep ${l.level})`, nurseId: l.nurseId });
  for (const e of kits.expiring.slice(0, 20)) items.push({ kind: 'KIT_EXPIRING', severity: e.expired ? 'high' : 'low', title: `${e.expired ? 'Expired' : 'Expiring'} · ${e.item}`, detail: `${e.where} · ${e.qty}${e.batch ? ` · batch ${e.batch}` : ''} · ${istDay(e.expiresAt)}` });
  for (const v of kits.overuse.slice(0, 10)) items.push({ kind: 'KIT_OVERUSE', severity: 'low', title: `More kit used than listed · ${v.patientId?.patientCode}`, detail: `${fullName(v.nurseId?.name)} · ${istDay(v.checkOut.at)}`, visitId: v._id, nurseId: v.nurseId?._id });
  for (const c of kits.counts) items.push({ kind: 'BAG_COUNT', severity: 'low', title: `Bag count to approve · ${fullName(c.nurseId?.name)}`, detail: `${c.lines.filter((l) => l.counted !== l.expected).length} difference(s)`, countId: c._id, nurseId: c.nurseId?._id });
  for (const r of kits.requests) items.push({ kind: 'KIT_REQUEST', severity: 'low', title: `Kit refill · ${fullName(r.nurseId?.name)}`, detail: r.lines.map((l) => `${l.itemId?.name} × ${l.qty}`).join(', ').slice(0, 100), requestId: r._id, nurseId: r.nurseId?._id });

  // Payroll waiting for the Super Admin (no amounts here: every admin sees this list).
  for (const r of await PayrollRun.find({ status: 'DRAFT' }).select('month totals').lean()) {
    items.push({ kind: 'PAYROLL_DRAFT', severity: r.totals?.anomalies ? 'medium' : 'low', title: `Payroll ${r.month} to approve`, detail: `${r.totals?.count || 0} payslip(s)${r.totals?.anomalies ? ` · ${r.totals.anomalies} thing(s) to check` : ''}${r.totals?.skipped ? ` · ${r.totals.skipped} nurse(s) without a salary` : ''}`, month: r.month });
  }

  for (const d of newPhones) {
    items.push({ kind: 'DEVICE_PENDING', severity: 'low', title: `New phone · ${fullName(d.userId?.name)}`, detail: `${d.deviceName || 'Unknown phone'} · first used ${istDay(d.firstSeenAt)} ${hhmm(d.firstSeenAt)}`, deviceId: d._id, userId: d.userId?._id });
  }

  // Privacy requests past their due date, open personal-data incidents, backups not working.
  for (const r of await DataRequest.find({ status: { $in: OPEN_REQUEST }, dueAt: { $lt: new Date(now.getTime() + 3 * DAY_MS) } }).select('reference type dueAt').lean()) {
    const late = r.dueAt < now;
    items.push({ kind: 'PRIVACY_REQUEST', severity: late ? 'high' : 'medium', title: `Privacy request ${r.reference} ${late ? 'overdue' : 'due soon'}`, detail: `${r.type.replace(/_/g, ' ').toLowerCase()} · due ${istDay(r.dueAt)}`, requestId: r._id });
  }
  for (const i of await SecurityIncident.find({ status: { $ne: 'CLOSED' } }).select('reference title severity personalData boardToldAt detectedAt').lean()) {
    items.push({ kind: 'INCIDENT', severity: i.personalData && !i.boardToldAt ? 'critical' : 'high', title: `Incident ${i.reference} · ${i.title}`, detail: i.personalData && !i.boardToldAt ? 'Data Protection Board not yet told' : `since ${istDay(i.detectedAt)}`, incidentId: i._id });
  }
  if (env.BACKUP_ENABLED) {
    const last = await BackupLog.findOne({ kind: 'BACKUP', status: { $ne: 'RUNNING' } }).sort({ startedAt: -1 }).lean();
    const lastOk = await BackupLog.findOne({ kind: 'BACKUP', status: 'OK' }).sort({ startedAt: -1 }).lean();
    if (!lastOk || now - lastOk.startedAt > 2 * DAY_MS || last?.status === 'FAILED') {
      items.push({ kind: 'BACKUP', severity: 'high', title: last?.status === 'FAILED' ? 'The last backup failed' : 'No backup in the last 2 days', detail: lastOk ? `Last good backup ${istDay(lastOk.startedAt)}` : 'No good backup yet' });
    }
    const test = await BackupLog.findOne({ kind: 'RESTORE_TEST', status: { $ne: 'RUNNING' } }).sort({ startedAt: -1 }).lean();
    if (test?.status === 'FAILED') items.push({ kind: 'BACKUP', severity: 'high', title: 'The last restore test failed', detail: istDay(test.startedAt) });
  }

  const rank = { critical: -1, high: 0, medium: 1, low: 2 };
  return items.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
