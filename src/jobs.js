import { logger } from './config/logger.js';
import { sweepExpiredRings } from './services/consultationService.js';
import { backfillWhen, markNoShows, sendReminders } from './services/bookingService.js';
import { markMissedVisits } from './routes/visits.js';
import { runDailyDigest, runExpiryReminders, runVisitAlerts } from './services/automationService.js';
import { generatePlans } from './services/scheduleService.js';
import { runNightlyClose } from './services/attendanceClose.js';
import { autoEndDuties } from './services/dutyService.js';
import { openLeaveYear } from './services/leaveService.js';
import { runPayrollJobs } from './services/payroll/runService.js';
import { runReminders } from './services/reminderService.js';
import { runDueSchedules } from './services/reports/reportService.js';
import { runBackupJobs } from './services/backupService.js';
import { runRetention } from './services/privacyService.js';
import { Consultation } from './models/index.js';
import { CONSULT_STATUS } from './utils/constants.js';

/**
 * Lightweight in-process jobs. With several API instances, run these in exactly one
 * (e.g. a dedicated worker, or guard with a Mongo/Redis lock).
 */
export function startJobs() {
  const timers = [];
  const every = (ms, name, fn) => {
    const t = setInterval(() => fn().catch((err) => logger.error({ err, job: name }, 'job failed')), ms);
    t.unref();
    timers.push(t);
  };

  every(15_000, 'ring-sweeper', sweepExpiredRings);
  every(60_000, 'consult-reminders', sendReminders);
  every(5 * 60_000, 'consult-no-shows', markNoShows);
  backfillWhen().catch((err) => logger.error({ err }, 'when backfill failed'));
  every(10 * 60_000, 'missed-visits', async () => {
    const r = await markMissedVisits();
    if (r.modifiedCount) logger.info({ count: r.modifiedCount }, 'Visits marked missed');
  });
  // Late check-ins and overdue checkouts: nurse and administrators are told once per visit.
  every(5 * 60_000, 'visit-alerts', async () => {
    const r = await runVisitAlerts();
    if (r.late || r.overdue) logger.info(r, 'Visit alerts sent');
  });
  // Visit reminders (nurse, family) and medicine-time reminders, each sent once.
  every(5 * 60_000, 'reminders', async () => {
    const r = await runReminders();
    if (r.nurse || r.family || r.medicine) logger.info(r, 'Reminders sent');
  });
  // One attendance summary for administrators each evening (after 8 pm IST).
  every(10 * 60_000, 'daily-digest', async () => {
    const r = await runDailyDigest();
    if (r) logger.info(r, 'Daily digest sent');
  });
  // Care plans → visits for the next weeks. Safe to repeat (slot keys), so hourly is fine;
  // a day's new slots appear soon after midnight.
  every(60 * 60_000, 'care-plan-planner', async () => {
    const r = await generatePlans();
    if (r.created || r.needs) logger.info(r, 'Care-plan visits planned');
  });
  // Staff licence and certificate expiry reminders (30, 15, 7 days and on expiry), once per step.
  every(6 * 60 * 60_000, 'document-expiry', async () => {
    const r = await runExpiryReminders();
    if (r.sent) logger.info(r, 'Document expiry reminders sent');
  });
  // Nightly attendance close (Rules → Attendance → close time). Checks often, closes once a day.
  every(5 * 60_000, 'attendance-close', async () => {
    const r = await runNightlyClose();
    if (r) logger.info(r, 'Attendance days closed');
  });
  // Duty left on too long is switched off (location sharing stops).
  every(15 * 60_000, 'duty-auto-end', async () => {
    const r = await autoEndDuties();
    if (r.ended) logger.info(r, 'Duty switched off automatically');
  });
  // Payroll: tonight's salary estimate, last month's draft on the draft day, and changes to
  // locked months turned into adjustments. Each step does its work once a day.
  every(30 * 60_000, 'payroll', async () => {
    const r = await runPayrollJobs();
    if (r.draft || r.afterLock?.created) logger.info(r, 'Payroll jobs');
  });
  // Leave balances for the year (carry-forward), opened once a day; does nothing after the first.
  every(12 * 60 * 60_000, 'leave-year', async () => {
    await openLeaveYear();
  });
  // Accepted calls that never connected (both apps died) are closed after 10 minutes.
  // Scheduled reports: the file stays on our server; recipients are told only that it is ready.
  every(10 * 60_000, 'scheduled-reports', async () => {
    const r = await runDueSchedules();
    if (r.ran) logger.info(r, 'Scheduled reports made');
  });
  // Encrypted backups (daily) and restore tests (monthly), only when BACKUP_ENABLED=true.
  every(30 * 60_000, 'backups', async () => {
    const r = await runBackupJobs();
    if (r.backup || r.restoreTest) logger.info(r, 'Backup jobs');
  });
  // Privacy: closed website enquiries lose their contact details after Rules → Privacy period.
  every(12 * 60 * 60_000, 'retention', async () => {
    const r = await runRetention();
    if (r.enquiries) logger.info(r, 'Old enquiry contact details removed');
  });
  every(60_000, 'stale-accepted', async () => {
    const r = await Consultation.updateMany(
      { status: CONSULT_STATUS.ACCEPTED, mode: { $ne: 'SCHEDULED' }, acceptedAt: { $lt: new Date(Date.now() - 10 * 60_000) } },
      { status: CONSULT_STATUS.FAILED, failureReason: 'NEVER_CONNECTED', endedAt: new Date(), durationSeconds: 0 },
    );
    if (r.modifiedCount) logger.warn({ count: r.modifiedCount }, 'Stale accepted consultations closed');
  });

  return () => timers.forEach(clearInterval);
}
