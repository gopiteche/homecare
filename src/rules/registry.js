/**
 * Rule registry: every business rule the system uses, in one place.
 *
 * Each group declares its fields (type, limits, default, label, help) so the admin panel can
 * build its forms from this file and the API can validate changes with the same definitions.
 * A rule that is not listed here must not exist in code: services read rules through
 * `getRules(group)` (rules/service.js), never from constants.
 *
 * `editBy`: 'ADMIN' (any admin with the rules.edit action) or 'SUPER_ADMIN' (restricted groups:
 * money, permissions and security).
 *
 * New groups (payroll, incentives, statutory, kits, assignment…) are added by the phase that
 * builds the feature which reads them, so no setting is shown that does nothing.
 */
import { z } from 'zod';

const int = (min, max) => ({ type: 'int', min, max });
const num = (min, max, step = 0.5) => ({ type: 'number', min, max, step });
const time = () => ({ type: 'time' });
const bool = () => ({ type: 'bool' });
const choice = (options) => ({ type: 'enum', options });
const weekdays = () => ({ type: 'weekdays' });

/** Actions an Admin can be given. Super Admin always has every action. */
export const ADMIN_ACTIONS = [
  ['patients.manage', 'Add and edit patients, care plans and assignments'],
  ['staff.manage', 'Add and edit nurses, doctors and their accounts'],
  ['schedule.manage', 'Create, move and cancel visits'],
  ['attendance.review', 'See attendance and leave reports'],
  ['attendance.approve', 'Approve attendance corrections, review phone checks and SOS'],
  ['leave.approve', 'Approve or reject leave'],
  ['devices.approve', 'Approve or block staff phones'],
  ['billing.manage', 'Invoices and payments'],
  ['payroll.view', 'See salaries, payroll runs and payslips'],
  ['payroll.manage', 'Salary structures, incentive plans, adjustments, leave balances; work out payroll drafts'],
  ['kits.manage', 'Medical kit stock: receive, issue, adjust and approve bag counts'],
  ['consultations.manage', 'Manage doctor consultations'],
  ['reports.view', 'See reports'],
  ['reports.export', 'Download reports (Excel, CSV, PDF)'],
  ['audit.view', 'See the audit log'],
  ['privacy.manage', 'Privacy requests (see, correct, erase data), patient data exports and the incident log'],
  ['settings.edit', 'Edit organisation and website settings'],
  ['rules.edit', 'Edit operational rules (attendance, leave, visits, alerts)'],
];
/** Only a Super Admin may ever do these. They cannot be granted to an Admin. */
export const SUPER_ADMIN_ONLY = [
  ['admins.manage', 'Add or remove administrators'],
  ['rules.edit.restricted', 'Edit money, permission and security rules'],
  ['payroll.approve', 'Approve, reopen and lock payroll'],
];
/** Salary data is personal: Admins see it only if the Super Admin turns it on. */
// Privacy tools export whole patient records, so they too must be turned on by the Super Admin.
export const NOT_BY_DEFAULT = ['payroll.view', 'payroll.manage', 'privacy.manage'];
export const ALL_ACTIONS = [...ADMIN_ACTIONS, ...SUPER_ADMIN_ONLY].map(([a]) => a);

export const RULE_GROUPS = {
  attendance: {
    label: 'Attendance',
    help: 'How check-ins become present, late or absent days.',
    editBy: 'ADMIN',
    fields: {
      lateGraceMinutes: { ...int(0, 120), default: 15, label: 'Late after (minutes)', help: 'A check-in later than this after the visit start counts as late.' },
      checkoutReminderMinutes: { ...int(5, 240), default: 30, label: 'Check-out reminder after (minutes)', help: 'Remind the nurse when a visit runs this long past its end time.' },
      closeTime: { ...time(), default: '23:30', label: 'Close the day at (IST)', help: 'Each nurse’s day is worked out and saved at this time.' },
      halfDayUnderHours: { ...num(0, 12), default: 0, label: 'Half day if the day is shorter than (hours)', help: 'First check-in to last check-out (or duty time, if longer). 0 = no half days: right for nurses who make short home visits; set it for shift nurses.' },
      overtimeAfterHours: { ...num(4, 16), default: 9, label: 'Overtime after (hours in a day)' },
      autoCheckout: { ...bool(), default: true, label: 'Close forgotten check-outs automatically', help: 'At the day close, a visit with a case sheet but no check-out is closed at its planned end time and marked “auto”. Visits without a case sheet go to the office for review.' },
    },
  },
  leave: {
    label: 'Leave',
    help: 'Weekly off, how leave days are counted and automatic approval. Leave types and their yearly days are under Leave → Leave types.',
    editBy: 'ADMIN',
    fields: {
      weeklyOff: { ...weekdays(), default: [0], label: 'Weekly off', help: 'Default weekly off days. Each nurse can be changed later.' },
      countOffDays: { ...bool(), default: false, label: 'Count weekly offs and holidays inside a leave', help: 'Off: a Monday-to-Monday leave over a Sunday takes 7 days, not 8.' },
      prorateNewJoiners: { ...bool(), default: true, label: 'Give a nurse who joins mid-year part of the year’s leave', help: 'By whole months left, counting the joining month.' },
      autoApprove: { ...bool(), default: true, label: 'Approve leave automatically when every check passes', help: 'Checks: balance covers it, no document needed, no visits to cover, not too long, enough nurses still working. Otherwise it comes to the office with the reasons.' },
      autoApproveMaxDays: { ...int(1, 30), default: 2, label: 'Approve automatically only up to (days)' },
      autoApproveMinWorkingPercent: { ...int(0, 100), default: 80, label: 'Approve automatically only if this % of nurses are still working each day' },
    },
  },
  visits: {
    label: 'Visits',
    help: 'Check-in location and patient feedback.',
    editBy: 'ADMIN',
    fields: {
      checkInRadiusMeters: { ...int(25, 1000), default: 100, label: 'Check-in distance (metres)', help: 'The nurse must be this close to the patient’s map pin to check in or out.' },
      outsideRadiusMode: { ...choice([['BLOCK', 'Do not allow check-in'], ['REASON', 'Allow with a reason, and flag it for the office']]), default: 'BLOCK', label: 'If the nurse is farther than the check-in distance', help: 'Offline check-ins are always accepted and flagged, because the phone could not ask the server.' },
      selfieAtCheckIn: { ...choice([['OFF', 'No selfie'], ['ASK', 'Ask for a selfie (the nurse may skip)'], ['REQUIRED', 'Selfie required']]), default: 'ASK', label: 'Selfie at check-in', help: 'A person in the office looks at the selfie. There is no face matching.' },
      clockDriftMinutes: { ...int(1, 60), default: 5, label: 'Flag a phone clock that is wrong by more than (minutes)' },
      offlineMaxHours: { ...int(1, 72), default: 24, label: 'Accept offline check-ins sent within (hours)', help: 'Later ones are still saved but flagged.' },
      ratingWindowDays: { ...int(1, 60), default: 14, label: 'Patients can rate a visit for (days)' },
      missedAfterHours: { ...num(0, 24), default: 2, label: 'Mark a visit missed after its end time + (hours)', help: 'A visit not started by then becomes Missed.' },
    },
  },
  alerts: {
    label: 'Alerts',
    help: 'When the office is told about something.',
    editBy: 'ADMIN',
    fields: {
      dailyDigestTime: { ...time(), default: '20:00', label: 'Evening summary time (IST)' },
      lowRatingAtOrBelow: { ...int(1, 4), default: 2, label: 'Flag patient ratings at or below (stars)' },
      leaveClashLookaheadDays: { ...int(1, 60), default: 7, label: 'Warn about approved leave with visits in the next (days)' },
    },
  },
  scheduling: {
    label: 'Scheduling',
    help: 'How care plans turn into visits, and when a nurse counts as free.',
    editBy: 'ADMIN',
    fields: {
      generateWeeksAhead: { ...int(1, 12), default: 4, label: 'Create visits from care plans for the next (weeks)', help: 'The planner runs every night and when a care plan changes.' },
      skipHolidays: { ...bool(), default: false, label: 'Do not plan care-plan visits on company holidays', help: 'Off by default: home care usually continues on holidays.' },
      maxVisitsPerDay: { ...int(1, 20), default: 8, label: 'Most visits for one nurse in a day', help: 'Used when a nurse has no limit of their own.' },
      keepInsideShift: { ...bool(), default: true, label: 'Only give a nurse visits inside their shift', help: 'Applies only to nurses who have a shift set.' },
      assignMode: { ...choice([['SUGGEST', 'Suggest a nurse; the office confirms'], ['AUTO', 'Give the visit to the best free nurse automatically']]), default: 'SUGGEST', label: 'Visits that need a nurse, and replacements for leave', help: 'Automatic mode only uses nurses already in the patient’s care team and free at that time; anything else still comes to the office.' },
    },
  },
  reminders: {
    label: 'Reminders and health alerts',
    help: 'Reminders to nurses, patients and families, and who is told when a reading is outside the patient’s limits. Messages never contain medical details: they say what time it is and ask to open the app.',
    editBy: 'ADMIN',
    fields: {
      nurseVisitMinutesBefore: { ...int(0, 240), default: 60, label: 'Remind the nurse before each visit (minutes, 0 = off)' },
      familyVisitMinutesBefore: { ...int(0, 1440), default: 120, label: 'Tell the patient and family before a visit (minutes, 0 = off)', help: 'Only for patients who allow messages.' },
      medicineReminders: { ...bool(), default: true, label: 'Medicine time reminders to the patient and family', help: 'Only for medicines with times set and “remind” ticked on the patient record. The message has no medicine name.' },
      healthAlertToDoctor: { ...bool(), default: true, label: 'Also tell the patient’s doctor when a reading is outside the limits', help: 'Admins are always told.' },
    },
  },
  vitalLimits: {
    label: 'Vital sign limits',
    help: 'General limits used for patients who have no limits of their own. Readings outside them are highlighted for the nurse. Please have your doctor review these numbers.',
    editBy: 'ADMIN',
    fields: {
      systolicMin: { ...int(40, 300), default: 90, label: 'Systolic BP lowest (mmHg)' },
      systolicMax: { ...int(40, 300), default: 160, label: 'Systolic BP highest (mmHg)' },
      diastolicMin: { ...int(20, 200), default: 50, label: 'Diastolic BP lowest (mmHg)' },
      diastolicMax: { ...int(20, 200), default: 100, label: 'Diastolic BP highest (mmHg)' },
      pulseMin: { ...int(20, 250), default: 50, label: 'Pulse lowest (per minute)' },
      pulseMax: { ...int(20, 250), default: 120, label: 'Pulse highest (per minute)' },
      temperatureMin: { ...num(30, 45, 0.1), default: 35.5, label: 'Temperature lowest (°C)' },
      temperatureMax: { ...num(30, 45, 0.1), default: 38, label: 'Temperature highest (°C)' },
      spo2Min: { ...int(50, 100), default: 92, label: 'SpO₂ lowest (%)' },
      glucoseMin: { ...int(10, 900), default: 70, label: 'Blood sugar lowest (mg/dL)' },
      glucoseMax: { ...int(10, 900), default: 250, label: 'Blood sugar highest (mg/dL)' },
      respiratoryMin: { ...int(4, 80), default: 10, label: 'Breathing rate lowest (per minute)' },
      respiratoryMax: { ...int(4, 80), default: 24, label: 'Breathing rate highest (per minute)' },
    },
    check: (v) => {
      for (const k of ['systolic', 'diastolic', 'pulse', 'temperature', 'glucose', 'respiratory']) {
        if (v[`${k}Min`] >= v[`${k}Max`]) return `${k}: the lowest value must be below the highest`;
      }
      return null;
    },
  },
  tracking: {
    label: 'Location sharing',
    help: 'Nurse location while on duty, for the live map and SOS. Never outside duty.',
    editBy: 'ADMIN',
    fields: {
      enabled: { ...bool(), default: true, label: 'Share nurse location while on duty' },
      pingMinutes: { ...int(1, 30), default: 2, label: 'Send location every (minutes)' },
      keepDays: { ...int(1, 365), default: 30, label: 'Delete location history after (days)' },
      autoEndHours: { ...int(4, 24), default: 14, label: 'Switch duty off automatically after (hours)' },
      staleMinutes: { ...int(5, 120), default: 15, label: 'Show a nurse as “no signal” after (minutes without location)' },
    },
  },
  kits: {
    label: 'Medical kits',
    help: 'Stock warnings for the central store and nurse bags.',
    editBy: 'ADMIN',
    fields: {
      expiryWarnDays: { ...int(1, 180), default: 30, label: 'Warn about stock expiring within (days)' },
      overuseAbovePercent: { ...int(0, 500), default: 50, label: 'Flag a visit that used more than the kit list by (%)', help: '0 = flag any use above the kit list.' },
      bagCountEveryDays: { ...int(7, 90), default: 30, label: 'Ask nurses to count their bag every (days)' },
    },
  },
  payroll: {
    label: 'Payroll',
    help: 'How salary is worked out each month. Only the Super Admin can change these.',
    editBy: 'SUPER_ADMIN',
    fields: {
      salaryDays: { ...choice([['FIXED_30', '30 days every month'], ['CALENDAR', 'Days in the month (28–31)'], ['WORKING', 'Working days in the month (weekly offs and holidays left out)']]), default: 'FIXED_30', label: 'Per-day salary = base ÷', help: 'Used for unpaid days and for a nurse who joins, leaves or gets a new salary during the month.' },
      absentIsUnpaid: { ...bool(), default: true, label: 'An absent day (visits planned, none done, no leave) is unpaid' },
      roundNet: { ...choice([['RUPEE', 'To the nearest rupee'], ['PAISA', 'No rounding (to the paisa)']]), default: 'RUPEE', label: 'Round net pay' },
      draftDay: { ...int(1, 10), default: 1, label: 'Make the payroll draft on day (of the next month)' },
      draftTime: { ...time(), default: '06:00', label: 'Make the payroll draft at (IST)' },
      netChangeAlertPercent: { ...int(1, 100), default: 20, label: 'Flag a payslip whose net changed by more than (%) from last month' },
      unpaidDaysAlert: { ...num(0.5, 31), default: 3, label: 'Flag a payslip with this many unpaid days or more' },
    },
  },
  statutory: {
    label: 'Statutory deductions',
    help: 'PF, ESI, professional tax and TDS. Nothing is filled in: your accountant enters and checks the rates. Each nurse’s salary structure says which apply to her. Every payslip records the version used.',
    editBy: 'SUPER_ADMIN',
    fields: {
      pfEnabled: { ...bool(), default: false, label: 'Deduct PF (employee share)' },
      pfEmployeePercent: { ...num(0, 30, 0.01), default: 0, label: 'PF employee share (% of earned base)' },
      pfWageCeilingRupees: { ...int(0, 1000000), default: 0, label: 'PF wage ceiling (₹ a month, 0 = none)' },
      esiEnabled: { ...bool(), default: false, label: 'Deduct ESI (employee share)' },
      esiEmployeePercent: { ...num(0, 10, 0.01), default: 0, label: 'ESI employee share (% of gross)' },
      esiWageLimitRupees: { ...int(0, 1000000), default: 0, label: 'ESI applies when gross is at most (₹ a month, 0 = always)' },
      ptEnabled: { ...bool(), default: false, label: 'Deduct professional tax' },
      ptMonthlyRupees: { ...int(0, 10000), default: 0, label: 'Professional tax (₹ a month)', help: 'Your accountant can spread the half-yearly amount over the months.' },
      tdsEnabled: { ...bool(), default: false, label: 'Deduct TDS', help: 'The monthly TDS amount is entered on each nurse’s salary structure.' },
    },
  },
  security: {
    label: 'Security',
    help: 'Phones and app lock.',
    editBy: 'SUPER_ADMIN',
    fields: {
      newDeviceMode: { ...choice([['FLAG', 'Flag new phones for approval (they still work)'], ['OFF', 'Do not track phones']]), default: 'FLAG', label: 'New staff phones' },
      appLockMinutes: { ...int(0, 240), default: 5, label: 'Lock the app after (minutes in background)', help: '0 = lock every time the app is opened.' },
      pinRequired: { ...bool(), default: false, label: 'Staff must set an app PIN or fingerprint' },
    },
  },
  privacy: {
    label: 'Privacy and record keeping',
    help: 'How long records are kept and how quickly privacy requests are answered. Your lawyer should set these periods; until they are set nothing is flagged or removed.',
    editBy: 'SUPER_ADMIN',
    fields: {
      patientRecordYears: { ...int(0, 30), default: 0, label: 'Keep patient records for (years after discharge)', help: '0 = not set. After this, the patient appears in “Records due for review”. Nothing is deleted automatically.' },
      staffRecordYears: { ...int(0, 30), default: 0, label: 'Keep former staff records for (years after leaving)', help: '0 = not set. Salary records may need to be kept longer for tax.' },
      websiteEnquiryMonths: { ...int(0, 120), default: 0, label: 'Remove contact details of closed website enquiries after (months)', help: '0 = keep. Only enquiries that are closed or cancelled and never became a patient. The enquiry stays, without name, phone, email and address.' },
      requestDueDays: { ...int(7, 90), default: 30, label: 'Answer privacy requests within (days)' },
    },
  },
  permissions: {
    label: 'Admin permissions',
    help: 'What an Admin (not Super Admin) may do. Super Admin can always do everything.',
    editBy: 'SUPER_ADMIN',
    custom: 'permissions',
    fields: {
      ADMIN: { type: 'actions', default: ADMIN_ACTIONS.map(([a]) => a).filter((a) => !NOT_BY_DEFAULT.includes(a)), label: 'Admin can' },
    },
  },
};

/* ---------------------------------------------------------------- validation */

const fieldSchema = (f) => {
  switch (f.type) {
    case 'int': return z.number().int().min(f.min).max(f.max);
    case 'number': return z.number().min(f.min).max(f.max);
    case 'bool': return z.boolean();
    case 'time': return z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
    case 'enum': return z.enum(f.options.map(([v]) => v));
    case 'weekdays': return z.array(z.number().int().min(0).max(6)).max(7).transform((a) => [...new Set(a)].sort());
    case 'actions': return z.array(z.enum(ADMIN_ACTIONS.map(([a]) => a))).transform((a) => [...new Set(a)].sort());
    default: throw new Error(`Unknown rule field type ${f.type}`);
  }
};

/** Zod schema for a full update of one group (every field optional; missing = keep current). */
export function groupSchema(group) {
  const def = RULE_GROUPS[group];
  return z.object(Object.fromEntries(Object.entries(def.fields).map(([k, f]) => [k, fieldSchema(f).optional()]))).strict();
}

export const groupDefaults = (group) => Object.fromEntries(Object.entries(RULE_GROUPS[group].fields).map(([k, f]) => [k, f.default]));

/** Field metadata for the admin form (no functions, safe to send). */
export function describeGroups() {
  return Object.entries(RULE_GROUPS).map(([key, g]) => ({
    key,
    label: g.label,
    help: g.help,
    editBy: g.editBy,
    custom: g.custom,
    fields: Object.entries(g.fields).map(([name, f]) => ({ name, ...f })),
    ...(g.custom === 'permissions' ? { actions: ADMIN_ACTIONS.map(([a, label]) => ({ action: a, label })), superOnly: SUPER_ADMIN_ONLY.map(([a, label]) => ({ action: a, label })) } : {}),
  }));
}
