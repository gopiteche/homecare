/**
 * Website booking status machine (spec §8) and the simpler enquiry workflow.
 * Pure: routes call canTransition() before writing and push a history entry.
 */

export const BOOKING_STATUS = [
  'PENDING_REVIEW',
  'CONTACTED',
  'ASSESSMENT_REQUIRED',
  'AWAITING_CONFIRMATION',
  'CONFIRMED',
  'NURSE_ASSIGNED',
  'SERVICE_STARTED',
  'COMPLETED',
  'CANCELLED',
  'REJECTED',
];
export const ENQUIRY_STATUS = ['NEW', 'CONTACTED', 'CLOSED'];
export const ALL_REQUEST_STATUS = [...new Set([...BOOKING_STATUS, ...ENQUIRY_STATUS])];

export const BOOKING_TERMINAL = ['COMPLETED', 'CANCELLED', 'REJECTED'];
export const BOOKING_OPEN = BOOKING_STATUS.filter((s) => !BOOKING_TERMINAL.includes(s));
export const REASON_REQUIRED = ['CANCELLED', 'REJECTED'];

const PRE = ['CANCELLED', 'REJECTED'];
export const BOOKING_TRANSITIONS = {
  PENDING_REVIEW: ['CONTACTED', 'ASSESSMENT_REQUIRED', 'AWAITING_CONFIRMATION', 'CONFIRMED', ...PRE],
  CONTACTED: ['ASSESSMENT_REQUIRED', 'AWAITING_CONFIRMATION', 'CONFIRMED', ...PRE],
  ASSESSMENT_REQUIRED: ['AWAITING_CONFIRMATION', 'CONFIRMED', ...PRE],
  AWAITING_CONFIRMATION: ['CONFIRMED', ...PRE],
  // NURSE_ASSIGNED is reached through the assign action only (it needs a nurse)
  CONFIRMED: ['NURSE_ASSIGNED', 'CANCELLED'],
  NURSE_ASSIGNED: ['SERVICE_STARTED', 'CONFIRMED', 'CANCELLED'],
  SERVICE_STARTED: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
  REJECTED: [],
};
export const ENQUIRY_TRANSITIONS = { NEW: ['CONTACTED', 'CLOSED'], CONTACTED: ['CLOSED'], CLOSED: ['NEW'] };

export function allowedNext(type, from) {
  return (type === 'BOOKING' ? BOOKING_TRANSITIONS : ENQUIRY_TRANSITIONS)[from] ?? [];
}

/** Returns null when allowed, otherwise a human-readable reason. */
export function transitionError(type, from, to, { reason, viaAssign = false } = {}) {
  if (from === to) return `The request is already ${label(to).toLowerCase()}.`;
  if (!allowedNext(type, from).includes(to)) return `A request that is ${label(from).toLowerCase()} cannot move to ${label(to).toLowerCase()}.`;
  if (type === 'BOOKING' && to === 'NURSE_ASSIGNED' && !viaAssign) return 'Assign a nurse to move the booking to Nurse assigned.';
  if (REASON_REQUIRED.includes(to) && !String(reason || '').trim()) return `A reason is required to mark the request ${label(to).toLowerCase()}.`;
  return null;
}

export const STATUS_LABELS = {
  PENDING_REVIEW: 'Pending review',
  CONTACTED: 'Contacted',
  ASSESSMENT_REQUIRED: 'Assessment required',
  AWAITING_CONFIRMATION: 'Awaiting confirmation',
  CONFIRMED: 'Confirmed',
  NURSE_ASSIGNED: 'Nurse assigned',
  SERVICE_STARTED: 'Service started',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  REJECTED: 'Not accepted',
  NEW: 'Received',
  CLOSED: 'Closed',
};
export const label = (s) => STATUS_LABELS[s] || s;

/** Customer-facing wording for the tracking page and status messages (never internal notes). */
export const STATUS_PUBLIC_MESSAGE = {
  PENDING_REVIEW: 'We have received your request. A care coordinator will review it and call you shortly.',
  CONTACTED: 'Our care coordinator has spoken with you about the patient’s needs.',
  ASSESSMENT_REQUIRED: 'A short care assessment is being arranged so we can match the right professional.',
  AWAITING_CONFIRMATION: 'We have shared the care plan and estimate. We are waiting for your confirmation.',
  CONFIRMED: 'Your home care is confirmed. We are arranging the right care professional.',
  NURSE_ASSIGNED: 'A care professional has been assigned. We will confirm the first visit with you.',
  SERVICE_STARTED: 'Care has started. Contact us anytime if you need changes.',
  COMPLETED: 'This care booking is complete. Thank you for trusting us.',
  CANCELLED: 'This request has been cancelled. Contact us if you would like to book again.',
  REJECTED: 'We are unable to take up this request. Our team will have explained why; contact us with any questions.',
  NEW: 'We have received your message. Our team will get back to you shortly.',
  CLOSED: 'This enquiry is closed. Contact us anytime if you need anything else.',
};
