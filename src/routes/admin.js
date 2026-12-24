import { Router } from 'express';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import {
  AuditLog, Assignment, CaregiverLink, CareService, Consultation, Invoice, LeaveRequest, Notification, Patient, Setting, User, Visit, nextSequence,
  WebsiteRequest,
} from '../models/index.js';
import { requireRole } from '../middleware/auth.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { audit } from '../services/auditService.js';
import { notify } from '../services/notificationService.js';
import { onlineUserIds } from '../services/realtime.js';
import { attentionItems } from '../services/automationService.js';
import { istDay, istMonth, leaveBalance, leaveConflicts, leaveDate, monthBounds, monthReport, todaySnapshot } from '../services/workforceService.js';
import { sendWebsiteMessage } from '../services/messagingService.js';
import { ACCOUNT_STATUS, CONSULT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/* ============================================================== notifications (all roles) */

export const notificationsRouter = Router();

notificationsRouter.get('/', validate({ query: z.object({ unread: z.coerce.boolean().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }) }), async (req, res) => {
  const f = { userId: req.user._id };
  if (req.query.unread) f.readAt = null;
  const [data, unread] = await Promise.all([
    Notification.find(f).sort({ createdAt: -1 }).limit(req.query.limit),
    Notification.countDocuments({ userId: req.user._id, readAt: null }),
  ]);
  res.json({ data, unread });
});
notificationsRouter.post('/read-all', async (req, res) => {
  await Notification.updateMany({ userId: req.user._id, readAt: null }, { readAt: new Date() });
  res.status(204).end();
});
notificationsRouter.post('/:id/read', validate({ params: idParam }), async (req, res) => {
  const n = await Notification.findOneAndUpdate({ _id: req.params.id, userId: req.user._id }, { readAt: new Date() }, { returnDocument: 'after' });
  if (!n) throw notFound();
  res.json({ notification: n });
});
notificationsRouter.post(
  '/broadcast',
  requireRole(ROLES.ADMIN),
  validate({ body: z.object({ roles: z.array(z.enum(['NURSE', 'DOCTOR', 'PATIENT', 'ADMIN'])).optional(), userIds: z.array(objectId).max(500).optional(), title: z.string().min(2).max(100), body: z.string().min(2).max(500), push: z.boolean().default(true) }) }),
  async (req, res) => {
    const { roles, userIds, title, body, push } = req.body;
    if (!roles?.length && !userIds?.length) throw badRequest('Choose roles or users');
    const f = { status: ACCOUNT_STATUS.ACTIVE, $or: [] };
    if (roles?.length) f.$or.push({ role: { $in: roles } });
    if (userIds?.length) f.$or.push({ _id: { $in: userIds } });
    const users = await User.find(f).select('_id');
    for (const u of users) await notify(u._id, { type: 'BROADCAST', title, body, push });
    await audit(req, 'NOTIFICATION_BROADCAST', 'Notification', undefined, undefined, { recipients: users.length, roles });
    res.json({ sent: users.length });
  },
);

/* ============================================================== dashboards (role-aware) */

export const dashboardRouter = Router();

const dayBounds = (d = new Date()) => {
  const s = new Date(d);
  s.setHours(0, 0, 0, 0);
  const e = new Date(s);
  e.setDate(e.getDate() + 1);
  return [s, e];
};

dashboardRouter.get('/', async (req, res) => {
  const [start, end] = dayBounds();
  const uid = req.user._id;
  switch (req.user.role) {
    case ROLES.ADMIN: {
      const online = new Set(onlineUserIds());
      const [nurses, doctors, patients, visitsToday, byStatus, openConsults, pendingVerification, overdueInvoices] = await Promise.all([
        User.find({ role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE }).select('_id'),
        User.find({ role: ROLES.DOCTOR, status: ACCOUNT_STATUS.ACTIVE }).select('_id availability'),
        Patient.countDocuments({ status: 'ACTIVE' }),
        Visit.countDocuments({ scheduledStart: { $gte: start, $lt: end } }),
        Visit.aggregate([{ $match: { scheduledStart: { $gte: start, $lt: end } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
        Consultation.find({ status: { $in: [CONSULT_STATUS.REQUESTED, CONSULT_STATUS.ACCEPTED, CONSULT_STATUS.IN_CALL] } })
          .populate('patientId', 'patientCode').populate('nurseId doctorId', 'name').sort({ requestedAt: -1 }).limit(20),
        User.countDocuments({ role: { $in: [ROLES.NURSE, ROLES.DOCTOR] }, 'professional.verificationStatus': 'PENDING' }),
        Invoice.countDocuments({ status: { $in: ['ISSUED', 'PARTIALLY_PAID'] }, dueDate: { $lt: new Date() } }),
      ]);
      const unassigned = await Patient.countDocuments({ status: 'ACTIVE', _id: { $nin: await Assignment.distinct('patientId', { active: true }) } });
      const websiteRequestsNew = await WebsiteRequest.countDocuments({ status: { $in: ['NEW', 'PENDING_REVIEW'] } });
      return res.json({
        counts: {
          activeNurses: nurses.length,
          nursesOnline: nurses.filter((n) => online.has(String(n._id))).length,
          activeDoctors: doctors.length,
          doctorsOnline: doctors.filter((d) => online.has(String(d._id))).length,
          doctorsAccepting: doctors.filter((d) => online.has(String(d._id)) && d.availability?.acceptingConsultations).length,
          activePatients: patients,
          unassignedPatients: unassigned,
          visitsToday,
          pendingVerification,
          overdueInvoices,
          websiteRequestsNew,
        },
        visitsTodayByStatus: Object.fromEntries(byStatus.map((s) => [s._id, s.n])),
        openConsultations: openConsults,
      });
    }
    case ROLES.NURSE: {
      const [today, inProgress, patients, awaitingAck] = await Promise.all([
        Visit.find({ nurseId: uid, scheduledStart: { $gte: start, $lt: end } }).sort({ scheduledStart: 1 }).select('-assessment').populate('patientId', 'patientCode name address').populate('serviceId', 'name'),
        Visit.findOne({ nurseId: uid, status: VISIT_STATUS.STARTED }).select('_id patientId').populate('patientId', 'name patientCode'),
        Assignment.countDocuments({ nurseId: uid, active: true }),
        Consultation.find({ nurseId: uid, status: CONSULT_STATUS.COMPLETED, adviceId: { $ne: null } }).populate({ path: 'adviceId', match: { 'acknowledgement.at': null, status: { $ne: 'DRAFT' } }, select: '_id' }).select('_id consultationNo patientId').populate('patientId', 'name'),
      ]);
      return res.json({ todayVisits: today, inProgress, assignedPatients: patients, adviceAwaitingAcknowledgement: awaitingAck.filter((c) => c.adviceId) });
    }
    case ROLES.DOCTOR: {
      const [pending, active, todayDone, unsigned] = await Promise.all([
        Consultation.find({ status: CONSULT_STATUS.REQUESTED, routing: { $elemMatch: { doctorId: uid, outcome: 'PENDING' } } }).populate('patientId', 'patientCode name').populate('nurseId', 'name'),
        Consultation.findOne({ doctorId: uid, status: { $in: [CONSULT_STATUS.ACCEPTED, CONSULT_STATUS.IN_CALL] } }).populate('patientId', 'patientCode name'),
        Consultation.countDocuments({ doctorId: uid, status: CONSULT_STATUS.COMPLETED, endedAt: { $gte: start, $lt: end } }),
        Consultation.find({ doctorId: uid, status: CONSULT_STATUS.COMPLETED }).populate({ path: 'adviceId', select: 'status' }).select('_id consultationNo patientId adviceId endedAt').populate('patientId', 'name').sort({ endedAt: -1 }).limit(50),
      ]);
      return res.json({
        availability: req.user.availability,
        pendingRequests: pending,
        activeConsultation: active,
        completedToday: todayDone,
        notesToSign: unsigned.filter((c) => !c.adviceId || c.adviceId.status === 'DRAFT'),
      });
    }
    default: {
      const own = await Patient.find({ userId: uid }).select('_id patientCode name');
      const links = await CaregiverLink.find({ caregiverUserId: uid, revokedAt: null }).populate('patientId', 'patientCode name');
      return res.json({
        patients: [
          ...own.map((p) => ({ patient: p, relation: 'SELF', permissions: ['ALL'] })),
          ...links.filter((l) => l.patientId).map((l) => ({ patient: l.patientId, relation: 'CAREGIVER', permissions: l.permissions })),
        ],
      });
    }
  }
});

/* ============================================================== admin-only */

export const adminRouter = Router();
adminRouter.use(requireRole(ROLES.ADMIN));

/* ---------- billing */

adminRouter.get('/invoices', validate({ query: z.object({ status: z.string().optional(), patientId: objectId.optional() }) }), async (req, res) => {
  const f = {};
  if (req.query.status) f.status = req.query.status;
  if (req.query.patientId) f.patientId = req.query.patientId;
  res.json({ data: await Invoice.find(f).populate('patientId', 'patientCode name').sort({ createdAt: -1 }).limit(300) });
});

/** Build a draft invoice from completed, unbilled visits in the period. */
adminRouter.post(
  '/invoices/generate',
  validate({ body: z.object({ patientId: objectId, from: z.coerce.date(), to: z.coerce.date(), discount: z.number().min(0).default(0), dueInDays: z.number().int().min(0).max(90).default(15) }) }),
  async (req, res) => {
    const { patientId, from, to, discount, dueInDays } = req.body;
    const visits = await Visit.find({ patientId, status: VISIT_STATUS.COMPLETED, billed: { $ne: true }, scheduledStart: { $gte: from, $lte: to } }).populate('serviceId');
    if (!visits.length) throw badRequest('No unbilled completed visits in this period');
    const round2 = (n) => Math.round(n * 100) / 100;
    const items = visits.map((v) => {
      const s = v.serviceId || { name: 'Home visit', price: 0, taxPercent: 0 };
      const amount = round2(s.price);
      return { description: `${s.name} – ${v.scheduledStart.toISOString().slice(0, 10)}`, visitId: v._id, serviceId: s._id, quantity: 1, unitPrice: s.price, taxPercent: s.taxPercent || 0, amount };
    });
    const subtotal = round2(items.reduce((t, i) => t + i.amount, 0));
    const tax = round2(items.reduce((t, i) => t + (i.amount * (i.taxPercent || 0)) / 100, 0));
    if (discount > subtotal + tax) throw badRequest('Discount exceeds invoice amount');
    const inv = await Invoice.create({
      invoiceNo: await nextSequence('invoice', `INV-${new Date().getFullYear()}-`),
      patientId, periodStart: from, periodEnd: to, items, subtotal, tax, discount, total: round2(subtotal + tax - discount),
      dueDate: new Date(Date.now() + dueInDays * 86400000), createdBy: req.user._id,
    });
    await Visit.updateMany({ _id: { $in: visits.map((v) => v._id) } }, { billed: true });
    await audit(req, 'INVOICE_GENERATE', 'Invoice', inv._id, { total: { to: inv.total } });
    res.status(201).json({ invoice: inv });
  },
);

adminRouter.post('/invoices/:id/issue', validate({ params: idParam }), async (req, res) => {
  const inv = await Invoice.findOneAndUpdate({ _id: req.params.id, status: 'DRAFT' }, { status: 'ISSUED', issuedAt: new Date() }, { returnDocument: 'after' });
  if (!inv) throw conflict('Only draft invoices can be issued');
  const p = await Patient.findById(inv.patientId).select('userId');
  if (p?.userId) notify(p.userId, { type: 'INVOICE_ISSUED', title: 'New invoice', body: `Invoice ${inv.invoiceNo} is available.`, data: { invoiceId: String(inv._id) } }).catch(() => {});
  await audit(req, 'INVOICE_ISSUE', 'Invoice', inv._id);
  res.json({ invoice: inv });
});

adminRouter.post(
  '/invoices/:id/payments',
  validate({ params: idParam, body: z.object({ amount: z.number().positive(), method: z.enum(['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'INSURANCE', 'OTHER']), reference: z.string().max(100).optional(), paidAt: z.coerce.date().optional() }) }),
  async (req, res) => {
    const inv = await Invoice.findById(req.params.id);
    if (!inv) throw notFound();
    if (!['ISSUED', 'PARTIALLY_PAID'].includes(inv.status)) throw conflict('Payments can only be recorded on issued invoices');
    const paid = inv.payments.reduce((t, p) => t + p.amount, 0);
    if (paid + req.body.amount > inv.total + 0.001) throw badRequest('Payment exceeds outstanding balance');
    inv.payments.push({ ...req.body, paidAt: req.body.paidAt || new Date(), recordedBy: req.user._id });
    inv.status = paid + req.body.amount >= inv.total - 0.001 ? 'PAID' : 'PARTIALLY_PAID';
    await inv.save();
    await audit(req, 'PAYMENT_RECORD', 'Invoice', inv._id, { status: { to: inv.status } }, { amount: req.body.amount, method: req.body.method });
    res.json({ invoice: inv });
  },
);

adminRouter.post('/invoices/:id/void', validate({ params: idParam, body: z.object({ reason: z.string().min(3).max(300) }) }), async (req, res) => {
  const inv = await Invoice.findById(req.params.id);
  if (!inv || inv.status === 'PAID' || inv.status === 'VOID') throw conflict('This invoice cannot be voided');
  inv.status = 'VOID';
  inv.notes = `VOID: ${req.body.reason}`;
  await inv.save();
  await Visit.updateMany({ _id: { $in: inv.items.map((i) => i.visitId).filter(Boolean) } }, { billed: false });
  await audit(req, 'INVOICE_VOID', 'Invoice', inv._id, undefined, { reason: req.body.reason });
  res.json({ invoice: inv });
});

/* ---------- reports */

function periodRange(period, dateStr) {
  const d = dateStr ? new Date(dateStr) : new Date();
  const start = new Date(d);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  if (period === 'daily') end.setDate(end.getDate() + 1);
  else if (period === 'weekly') {
    start.setDate(start.getDate() - start.getDay());
    end.setTime(start.getTime());
    end.setDate(end.getDate() + 7);
  } else {
    start.setDate(1);
    end.setTime(start.getTime());
    end.setMonth(end.getMonth() + 1);
  }
  return [start, end];
}

adminRouter.get('/reports/summary', validate({ query: z.object({ period: z.enum(['daily', 'weekly', 'monthly']).default('daily'), date: z.string().optional() }) }), async (req, res) => {
  const [start, end] = periodRange(req.query.period, req.query.date);
  const range = { $gte: start, $lt: end };
  const [visits, consults, avgCall, revenue, perNurse] = await Promise.all([
    Visit.aggregate([{ $match: { scheduledStart: range } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Consultation.aggregate([{ $match: { requestedAt: range } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Consultation.aggregate([{ $match: { requestedAt: range, status: 'COMPLETED' } }, { $group: { _id: null, avg: { $avg: '$durationSeconds' }, avgAnswerMs: { $avg: { $subtract: ['$acceptedAt', '$requestedAt'] } } } }]),
    Invoice.aggregate([{ $match: { issuedAt: range, status: { $ne: 'VOID' } } }, { $group: { _id: null, billed: { $sum: '$total' } } }]),
    Visit.aggregate([
      { $match: { scheduledStart: range } },
      { $group: { _id: '$nurseId', total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } }, missed: { $sum: { $cond: [{ $eq: ['$status', 'MISSED'] }, 1, 0] } } } },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'nurse' } },
      { $project: { total: 1, completed: 1, missed: 1, name: { $first: '$nurse.name' } } },
      { $sort: { total: -1 } },
    ]),
  ]);
  res.json({
    period: req.query.period, from: start, to: end,
    visitsByStatus: Object.fromEntries(visits.map((v) => [v._id, v.n])),
    consultationsByStatus: Object.fromEntries(consults.map((v) => [v._id, v.n])),
    avgCallSeconds: Math.round(avgCall[0]?.avg || 0),
    avgTimeToAnswerSeconds: Math.round((avgCall[0]?.avgAnswerMs || 0) / 1000),
    billed: revenue[0]?.billed || 0,
    nursePerformance: perNurse,
  });
});

const attendanceMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be YYYY-MM');
function selectedMonth(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  const from = new Date(Date.UTC(year, monthNumber - 1, 1));
  return { from, to: new Date(Date.UTC(year, monthNumber, 1)) };
}

adminRouter.get(
  '/attendance',
  validate({ query: z.object({ month: attendanceMonth.optional(), nurseId: objectId.optional() }) }),
  async (req, res) => {
    const month = req.query.month || new Date().toISOString().slice(0, 7);
    const { from, to } = selectedMonth(month);
    const filter = { scheduledStart: { $gte: from, $lt: to } };
    if (req.query.nurseId) filter.nurseId = req.query.nurseId;
    const visits = await Visit.find(filter)
      .sort({ scheduledStart: 1 })
      .limit(5000)
      .populate('patientId', 'patientCode name')
      .populate('nurseId', 'name')
      .select('scheduledStart scheduledEnd status checkIn.at checkOut.at patientId nurseId');
    const byNurse = new Map();
    for (const visit of visits) {
      const nurseId = String(visit.nurseId?._id || visit.nurseId);
      if (!byNurse.has(nurseId)) byNurse.set(nurseId, {
        nurseId,
        name: visit.nurseId?.name,
        scheduled: 0,
        attended: 0,
        checkedOut: 0,
        attendanceDays: new Set(),
      });
      const summary = byNurse.get(nurseId);
      summary.scheduled += 1;
      if (visit.checkIn?.at) {
        summary.attended += 1;
        summary.attendanceDays.add(new Date(visit.checkIn.at).toISOString().slice(0, 10));
      }
      if (visit.checkOut?.at) summary.checkedOut += 1;
    }
    const totals = [...byNurse.values()].map(({ attendanceDays, ...summary }) => ({ ...summary, attendanceDays: attendanceDays.size }));
    res.json({ month, totals, data: visits });
  },
);

/* ---------- attendance report (worked out from check-ins and approved leave) */

const DAY_CODE = { PRESENT: 'P', LATE: 'L', LEAVE: 'LV', ABSENT: 'A', SCHEDULED: 'S', OFF: '-' };

adminRouter.get(
  '/attendance/report',
  validate({ query: z.object({ month: attendanceMonth.optional() }) }),
  async (req, res) => {
    const report = await monthReport(req.query.month || istMonth());
    res.json({
      month: report.month,
      days: report.days,
      today: istDay(new Date()),
      policy: report.policy,
      nurses: report.nurses.map((n) => ({
        nurse: n.nurse,
        totals: n.totals,
        days: n.days.map((d) => ({ date: d.date, status: d.status, minutes: d.minutes, dayMinutes: d.dayMinutes, overtimeMinutes: d.overtimeMinutes, lateMinutes: d.lateMinutes, leaveType: d.leaveType, visits: d.visits, missed: d.missed, firstIn: d.firstIn, lastOut: d.lastOut, closed: d.closed, needsReview: d.needsReview, autoFixes: d.autoFixes?.length })),
      })),
    });
  },
);

adminRouter.get('/attendance/today', async (_req, res) => {
  res.json(await todaySnapshot());
});

adminRouter.get(
  '/attendance/nurse/:id',
  validate({ params: idParam, query: z.object({ month: attendanceMonth.optional() }) }),
  async (req, res) => {
    const month = req.query.month || istMonth();
    const nurse = await User.findOne({ _id: req.params.id, role: ROLES.NURSE }).select('name employeeId phone email status').lean();
    if (!nurse) throw notFound('Nurse not found');
    const { from, to } = selectedMonth(month); // leave is stored as calendar dates
    const ist = monthBounds(month);
    const [report, balance, visits, leaves] = await Promise.all([
      monthReport(month, { nurseIds: [nurse._id] }),
      leaveBalance(nurse._id, Number(month.slice(0, 4))),
      Visit.find({ nurseId: nurse._id, scheduledStart: { $gte: ist.from, $lt: ist.to } })
        .sort({ scheduledStart: 1 }).limit(1000)
        .select('scheduledStart scheduledEnd status checkIn.at checkOut.at patientId serviceId feedback assessment.vitals assessment.isDraft summary')
        .populate('patientId', 'patientCode name').populate('serviceId', 'name').lean(),
      LeaveRequest.find({ nurseId: nurse._id, startDate: { $lt: to }, endDate: { $gte: from } }).sort({ startDate: -1 }).lean(),
    ]);
    const mine = report.nurses[0];
    res.json({
      month,
      nurse,
      policy: report.policy,
      days: mine.days,
      totals: mine.totals,
      leaveBalance: balance,
      leaves,
      visits: visits.map((v) => ({
        _id: v._id,
        date: istDay(v.scheduledStart),
        scheduledStart: v.scheduledStart,
        scheduledEnd: v.scheduledEnd,
        status: v.status,
        checkInAt: v.checkIn?.at,
        checkOutAt: v.checkOut?.at,
        lateMinutes: v.checkIn?.at ? Math.round((new Date(v.checkIn.at) - new Date(v.scheduledStart)) / 60000) : null,
        minutes: v.checkIn?.at && v.checkOut?.at ? Math.round((new Date(v.checkOut.at) - new Date(v.checkIn.at)) / 60000) : null,
        patient: v.patientId ? { _id: v.patientId._id, patientCode: v.patientId.patientCode, name: v.patientId.name } : null,
        service: v.serviceId?.name,
        caseSheet: v.status === 'COMPLETED' ? (v.assessment?.vitals ? 'COMPLETE' : 'NO_VITALS') : v.status === 'STARTED' ? 'IN_PROGRESS' : null,
        feedback: v.feedback?.rating ? { rating: v.feedback.rating, comment: v.feedback.comment } : null,
      })),
    });
  },
);

adminRouter.get(
  '/attendance/export',
  validate({ query: z.object({ month: attendanceMonth, format: z.enum(['csv', 'xlsx']).default('xlsx') }) }),
  async (req, res) => {
    const report = await monthReport(req.query.month);
    const columns = ['Nurse', 'Employee ID', 'Days worked', 'Late days', 'Absent days', 'Leave days', 'Hours worked', 'Visits completed', 'Visits missed', 'On time %', 'Case sheets %', 'Patients served', 'Rating', ...report.days.map((d) => d.slice(8))];
    const rows = report.nurses.map((n) => [
      [n.nurse.name?.first, n.nurse.name?.last].filter(Boolean).join(' '), n.nurse.employeeId, n.totals.daysWorked, n.totals.lateDays, n.totals.absentDays, n.totals.leaveDays, n.totals.hoursWorked,
      n.totals.visitsCompleted, n.totals.visitsMissed, n.totals.onTimeRate, n.totals.caseSheetRate, n.totals.patientsServed, n.totals.rating,
      ...n.days.map((d) => DAY_CODE[d.status]),
    ]);
    const name = `attendance_${report.month}`;
    await audit(req, 'REPORT_EXPORT', 'Report', 'attendance', undefined, { format: req.query.format, rows: rows.length, month: report.month });
    if (req.query.format === 'csv') {
      res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"` });
      return res.send([columns, ...rows].map((r) => r.map(csvCell).join(',')).join('\n'));
    }
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(`Attendance ${report.month}`);
    ws.addRow(columns).font = { bold: true };
    rows.forEach((r) => ws.addRow(r.map((c) => (typeof c === 'string' && /^[=+\-@]/.test(c) ? `'${c}` : c))));
    ws.columns.forEach((c, i) => { c.width = i < 2 ? 22 : i < 13 ? 12 : 4; });
    ws.addRow([]);
    ws.addRow(['Key: P present · L late · LV leave · A absent · S scheduled · - off']);
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}.xlsx"` });
    await wb.xlsx.write(res);
    res.end();
  },
);

/** What needs an administrator now: late check-ins, missed visits, leave to review or cover, low ratings. */
adminRouter.get('/attention', async (_req, res) => {
  const items = await attentionItems();
  res.json({ items, counts: { high: items.filter((i) => i.severity === 'high').length, total: items.length } });
});

adminRouter.get(
  '/leaves',
  validate({ query: z.object({ month: attendanceMonth, status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']).optional(), nurseId: objectId.optional() }) }),
  async (req, res) => {
    const { from, to } = selectedMonth(req.query.month);
    const filter = { startDate: { $lt: to }, endDate: { $gte: from } };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.nurseId) filter.nurseId = req.query.nurseId;
    const rows = await LeaveRequest.find(filter).sort({ startDate: -1 }).limit(1000).populate('nurseId', 'name employeeId').populate('reviewedBy', 'name');
    // Visits that fall inside open or approved leave need another nurse
    const data = await Promise.all(rows.map(async (l) => {
      const out = l.toObject();
      if (['PENDING', 'APPROVED'].includes(l.status) && l.endDate >= new Date()) out.conflicts = (await leaveConflicts(l)).length;
      return out;
    }));
    res.json({ data });
  },
);

adminRouter.patch(
  '/leaves/:id',
  validate({ params: idParam, body: z.object({ status: z.enum(['APPROVED', 'REJECTED']), reviewNote: z.string().max(500).optional() }) }),
  async (req, res) => {
    const leave = await LeaveRequest.findById(req.params.id);
    if (!leave) throw notFound('Leave request not found');
    if (leave.status !== 'PENDING') throw conflict('Only pending leave requests can be reviewed');
    if (req.body.status === 'APPROVED') {
      const overlapping = await LeaveRequest.exists({
        _id: { $ne: leave._id },
        nurseId: leave.nurseId,
        status: 'APPROVED',
        startDate: { $lte: leave.endDate },
        endDate: { $gte: leave.startDate },
      });
      if (overlapping) throw conflict('This leave overlaps an already approved leave');
    }
    const updated = await LeaveRequest.findOneAndUpdate(
      { _id: leave._id, status: 'PENDING' },
      { $set: { status: req.body.status, reviewNote: req.body.reviewNote, reviewedBy: req.user._id, reviewedAt: new Date() } },
      { returnDocument: 'after' },
    ).populate('nurseId', 'name employeeId').populate('reviewedBy', 'name');
    if (!updated) throw conflict('Leave request has already been reviewed');
    await audit(req, `LEAVE_${req.body.status}`, 'LeaveRequest', updated._id, { status: { from: 'PENDING', to: updated.status } });
    const approved = updated.status === 'APPROVED';
    notify(updated.nurseId._id, {
      type: approved ? 'LEAVE_APPROVED' : 'LEAVE_REJECTED',
      title: approved ? 'Leave approved' : 'Leave not approved',
      body: `${leaveDate(updated.startDate)} to ${leaveDate(updated.endDate)}${updated.reviewNote ? ` · ${updated.reviewNote}` : ''}`,
      data: { leaveId: String(updated._id) },
    }).catch(() => {});
    const conflicts = approved ? await leaveConflicts(updated) : [];
    res.json({ leave: updated, conflicts });
  },
);

const fullName = (n) => [n?.first, n?.last].filter(Boolean).join(' ');
const EXPORTS = {
  visits: {
    columns: ['Visit ID', 'Scheduled', 'Patient code', 'Nurse', 'Service', 'Status', 'Check-in', 'Check-out'],
    load: (from, to) =>
      Visit.find({ scheduledStart: { $gte: from, $lte: to } }).populate('patientId', 'patientCode').populate('nurseId', 'name').populate('serviceId', 'name').sort({ scheduledStart: 1 }).lean(),
    row: (v) => [String(v._id), v.scheduledStart?.toISOString(), v.patientId?.patientCode, fullName(v.nurseId?.name), v.serviceId?.name, v.status, v.checkIn?.at?.toISOString(), v.checkOut?.at?.toISOString()],
  },
  leaves: {
    columns: ['Leave ID', 'Nurse', 'Start date', 'End date', 'Type', 'Reason', 'Status', 'Reviewed', 'Review note'],
    load: (from, to) =>
      LeaveRequest.find({ startDate: { $lte: to }, endDate: { $gte: from } }).populate('nurseId', 'name').sort({ startDate: 1 }).lean(),
    row: (l) => [String(l._id), fullName(l.nurseId?.name), l.startDate?.toISOString(), l.endDate?.toISOString(), l.type, l.reason, l.status, l.reviewedAt?.toISOString(), l.reviewNote],
  },
  consultations: {
    columns: ['Consultation', 'Requested', 'Patient code', 'Nurse', 'Doctor', 'Urgency', 'Status', 'Accepted', 'Started', 'Ended', 'Duration (s)', 'Failure reason'],
    load: (from, to) =>
      Consultation.find({ requestedAt: { $gte: from, $lte: to } }).populate('patientId', 'patientCode').populate('nurseId doctorId', 'name').sort({ requestedAt: 1 }).lean(),
    row: (c) => [c.consultationNo, c.requestedAt?.toISOString(), c.patientId?.patientCode, fullName(c.nurseId?.name), fullName(c.doctorId?.name), c.urgency, c.status, c.acceptedAt?.toISOString(), c.startedAt?.toISOString(), c.endedAt?.toISOString(), c.durationSeconds ?? '', c.failureReason ?? ''],
  },
  invoices: {
    columns: ['Invoice', 'Patient code', 'Issued', 'Status', 'Subtotal', 'Tax', 'Discount', 'Total', 'Paid'],
    load: (from, to) => Invoice.find({ createdAt: { $gte: from, $lte: to } }).populate('patientId', 'patientCode').sort({ createdAt: 1 }).lean(),
    row: (i) => [i.invoiceNo, i.patientId?.patientCode, i.issuedAt?.toISOString(), i.status, i.subtotal, i.tax, i.discount, i.total, i.payments.reduce((t, p) => t + p.amount, 0)],
  },
};

const csvCell = (v) => {
  if (v === undefined || v === null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

adminRouter.get(
  '/reports/export',
  validate({ query: z.object({ type: z.enum(['visits', 'leaves', 'consultations', 'invoices']), format: z.enum(['csv', 'xlsx']).default('csv'), from: z.coerce.date(), to: z.coerce.date() }) }),
  async (req, res) => {
    const { type, format, from, to } = req.query;
    if ((to - from) / 86400000 > 366) throw badRequest('Export range is limited to one year');
    const def = EXPORTS[type];
    const rows = (await def.load(from, to)).map(def.row);
    const name = `${type}_${from.toISOString().slice(0, 10)}_${to.toISOString().slice(0, 10)}`;
    await audit(req, 'REPORT_EXPORT', 'Report', type, undefined, { format, rows: rows.length, from, to });
    if (format === 'csv') {
      res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"` });
      return res.send([def.columns, ...rows].map((r) => r.map(csvCell).join(',')).join('\n'));
    }
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(type);
    ws.addRow(def.columns).font = { bold: true };
    rows.forEach((r) => ws.addRow(r.map((c) => (typeof c === 'string' && /^[=+\-@]/.test(c) ? `'${c}` : c))));
    ws.columns.forEach((c) => { c.width = 20; });
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}.xlsx"` });
    await wb.xlsx.write(res);
    res.end();
  },
);

/* ---------- audit log */

adminRouter.get(
  '/audit',
  validate({ query: z.object({ actorId: objectId.optional(), action: z.string().max(60).optional(), entity: z.string().max(60).optional(), entityId: z.string().max(60).optional(), from: z.coerce.date().optional(), to: z.coerce.date().optional(), page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(200).default(50) }) }),
  async (req, res) => {
    const { actorId, action, entity, entityId, from, to, page, limit } = req.query;
    const f = {};
    if (actorId) f.actorId = actorId;
    if (action) f.action = action;
    if (entity) f.entity = entity;
    if (entityId) f.entityId = entityId;
    if (from || to) f.at = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
    const [data, total] = await Promise.all([
      AuditLog.find(f).sort({ at: -1 }).skip((page - 1) * limit).limit(limit).populate('actorId', 'name role'),
      AuditLog.countDocuments(f),
    ]);
    res.json({ data, page, limit, total });
  },
);

/* ---------- settings */

const SETTINGS_SCHEMA = z.object({
  organizationName: z.string().max(120).optional(),
  supportPhone: z.string().max(20).optional(),
  currency: z.string().length(3).optional(),
  requireOtpForStaff: z.boolean().optional(),
  // Where the team is told about new website requests (private: not part of the public "website" setting)
  bookingAlerts: z
    .object({
      emails: z.array(z.string().trim().toLowerCase().email('Enter a valid email address').max(120)).max(5).optional(),
      phones: z.array(z.string().trim().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number')).max(5).optional(),
      phoneChannel: z.enum(['SMS', 'WHATSAPP']).optional(),
    })
    .optional(),
  // Public website (CareNest) contact details and service areas, served by GET /public/site
  website: z
    .object({
      phone: z.string().max(20).optional(),
      whatsapp: z.string().max(20).optional(),
      email: z.string().max(120).optional(),
      address: z.string().max(300).optional(),
      hours: z.string().max(120).optional(),
      cities: z.array(z.string().trim().min(2).max(60)).max(30).optional(),
      emergencyNote: z.string().max(300).optional(),
      // Hours when coordinators answer calls and WhatsApp (IST). Drives "open now" on the website.
      callHours: z
        .object({
          allDay: z.boolean().optional(),
          open: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM').optional(),
          close: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM').optional(),
          days: z.array(z.number().int().min(0).max(6)).max(7).optional(), // 0 = Sunday
        })
        .optional(),
      // Quick contact modules on the website (all on unless switched off)
      quickContact: z
        .object({
          quickBook: z.boolean().optional(),
          whatsappBook: z.boolean().optional(),
          whatsappChat: z.boolean().optional(),
          callMe: z.boolean().optional(),
          whatsappGreeting: z.string().max(200).optional(),
          replyTime: z.string().max(60).optional(),
        })
        .optional(),
      // Social profiles shown in the website footer (https links only)
      social: z
        .object(Object.fromEntries(['facebook', 'instagram', 'youtube', 'linkedin', 'x'].map((k) => [k, z.union([z.literal(''), z.string().trim().max(200).regex(/^https:\/\/[^\s<>"']+$/, 'Use an https:// link')]).optional()])))
        .optional(),
    })
    .optional(),
});

adminRouter.get('/settings', async (_req, res) => {
  const rows = await Setting.find();
  res.json({ settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) });
});
adminRouter.put('/settings', validate({ body: SETTINGS_SCHEMA }), async (req, res) => {
  for (const [key, value] of Object.entries(req.body)) {
    await Setting.findOneAndUpdate({ key }, { value, updatedBy: req.user._id }, { upsert: true });
  }
  await audit(req, 'SETTINGS_UPDATE', 'Setting', undefined, Object.fromEntries(Object.entries(req.body).map(([k, v]) => [k, { to: v }])));
  const rows = await Setting.find();
  res.json({ settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) });
});

/** Send a test message to every booking-alert address, so the team can check they arrive. */
adminRouter.post('/settings/booking-alerts/test', async (req, res) => {
  const cfg = (await Setting.findOne({ key: 'bookingAlerts' }))?.value || {};
  const text = 'Test alert from your Clinician India admin portal. New website bookings will be announced like this.';
  const targets = [
    ...(cfg.emails || []).map((to) => ({ channel: 'EMAIL', to, subject: 'Test booking alert', text })),
    ...(cfg.phones || []).map((p) => ({ channel: cfg.phoneChannel === 'WHATSAPP' ? 'WHATSAPP' : 'SMS', to: `+91${p}`, text })),
  ];
  const results = [];
  for (const m of targets) {
    let status;
    let error;
    try {
      status = await sendWebsiteMessage({ ...m, template: 'staff_alert_test' });
    } catch (err) {
      status = 'FAILED';
      error = String(err.message || err).slice(0, 200);
    }
    results.push({ channel: m.channel, to: m.to, status, error });
  }
  await audit(req, 'BOOKING_ALERT_TEST', 'Setting', undefined, { sent: results.length });
  res.json({ results });
});

/* ---------- service pricing lookup used by billing UI */
adminRouter.get('/services/pricing', async (_req, res) => res.json({ data: await CareService.find().select('name price taxPercent currency active') }));
