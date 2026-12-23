/**
 * Automatic follow-up so coordinators don't have to watch the schedule all day:
 *  - late check-in: the nurse and the administrators are told once per visit
 *  - checkout reminder: the nurse is reminded once when a visit runs past its end
 *  - evening digest: administrators get one summary of the day
 *  - "needs attention": a live list of what an administrator should act on
 * Notifications carry names of staff and patient codes only, never clinical details.
 */
import { CaregiverLink, Device, LeaveRequest, Patient, Setting, User, Visit } from '../models/index.js';
import { ACCOUNT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';
import { notify } from './notificationService.js';
import { getRules } from '../rules/service.js';
import { getPolicy, istDay, leaveConflicts, leaveDate, todaySnapshot } from './workforceService.js';

const V = VISIT_STATUS;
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

/**
 * What an administrator should act on now, most urgent first. Each item has a kind, a
 * severity (high / medium / low), a short title and the ids needed to open it.
 */
export async function attentionItems(now = new Date()) {
  const [policy, alerts] = await Promise.all([getPolicy(), getRules('alerts')]);
  const dayStart = new Date(Date.parse(`${istDay(now)}T00:00:00Z`) - 330 * 60_000);
  const ahead = new Date(now.getTime() + alerts.leaveClashLookaheadDays * 86400_000);
  const [late, overdue, missedToday, pending, approvedSoon, lowRatings, noLocation, newPhones] = await Promise.all([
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
  ]);

  const items = [];
  for (const v of late) items.push({ kind: 'LATE_CHECKIN', severity: 'high', title: `${fullName(v.nurseId?.name)} has not checked in`, detail: `${v.patientId?.patientCode} · due ${hhmm(v.scheduledStart)}`, visitId: v._id, nurseId: v.nurseId?._id });
  for (const v of overdue) items.push({ kind: 'CHECKOUT_OVERDUE', severity: 'medium', title: `${fullName(v.nurseId?.name)} has not checked out`, detail: `${v.patientId?.patientCode} · ended ${hhmm(v.scheduledEnd)}`, visitId: v._id, nurseId: v.nurseId?._id });
  for (const v of missedToday) items.push({ kind: 'MISSED_VISIT', severity: 'high', title: `Missed visit · ${v.patientId?.patientCode}`, detail: `${fullName(v.nurseId?.name)} · ${hhmm(v.scheduledStart)}`, visitId: v._id, nurseId: v.nurseId?._id });

  for (const l of [...pending, ...approvedSoon]) {
    const clashes = await leaveConflicts(l);
    const isPending = l.status === 'PENDING';
    if (!isPending && !clashes.length) continue;
    items.push({
      kind: isPending ? 'LEAVE_PENDING' : 'LEAVE_CLASH',
      severity: clashes.length ? 'high' : 'medium',
      title: isPending ? `Leave request · ${fullName(l.nurseId?.name)}` : `Reassign visits · ${fullName(l.nurseId?.name)} is on leave`,
      detail: `${leaveDate(l.startDate)} to ${leaveDate(l.endDate)}${clashes.length ? ` · ${clashes.length} visit${clashes.length === 1 ? '' : 's'} need another nurse` : ''}`,
      leaveId: l._id,
      nurseId: l.nurseId?._id,
      conflicts: clashes.length,
    });
  }
  for (const v of lowRatings) items.push({ kind: 'LOW_RATING', severity: 'medium', title: `Low rating (${v.feedback.rating}/5) · ${v.patientId?.patientCode}`, detail: `${fullName(v.nurseId?.name)}${v.feedback.comment ? ` · “${v.feedback.comment.slice(0, 80)}”` : ''}`, visitId: v._id, nurseId: v.nurseId?._id });
  for (const p of noLocation) items.push({ kind: 'PATIENT_LOCATION', severity: 'medium', title: `Add map location · ${p.patientCode}`, detail: 'Visits this week cannot be checked in without it', patientId: p._id });

  for (const d of newPhones) {
    items.push({ kind: 'DEVICE_PENDING', severity: 'low', title: `New phone · ${fullName(d.userId?.name)}`, detail: `${d.deviceName || 'Unknown phone'} · first used ${istDay(d.firstSeenAt)} ${hhmm(d.firstSeenAt)}`, deviceId: d._id, userId: d.userId?._id });
  }

  const rank = { high: 0, medium: 1, low: 2 };
  return items.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
