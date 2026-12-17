/**
 * Doctor availability shared by self-service (/me) and admin (/users/:id) endpoints:
 * weekly hours, time off, and which upcoming bookings a change affects.
 */
import { z } from 'zod';
import { Consultation } from '../models/index.js';
import { CONSULT_STATUS } from '../utils/constants.js';
import { badRequest } from '../utils/errors.js';

const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
export const availabilityBody = z.object({
  acceptingConsultations: z.boolean().optional(),
  weekly: z.array(z.object({ day: z.number().int().min(0).max(6), start: hm, end: hm })).max(21).optional(),
  timeOff: z.array(z.object({ from: z.coerce.date(), to: z.coerce.date(), reason: z.string().max(120).optional() })).max(60).optional(),
  note: z.string().max(200).optional(),
});

/** Windows must have start < end and must not overlap on the same day; time off must end after it starts. */
export function checkAvailability({ weekly, timeOff }) {
  if (weekly) {
    for (const w of weekly) if (w.start >= w.end) throw badRequest(`Hours on day ${w.day} must end after they start`);
    for (let d = 0; d < 7; d += 1) {
      const list = weekly.filter((w) => w.day === d).sort((a, b) => a.start.localeCompare(b.start));
      for (let i = 1; i < list.length; i += 1) if (list[i].start < list[i - 1].end) throw badRequest('Working hours on the same day overlap');
    }
  }
  if (timeOff) {
    for (const t of timeOff) if (t.to <= t.from) throw badRequest('Time off must end after it starts');
    const sorted = [...timeOff].sort((a, b) => a.from - b.from);
    for (let i = 1; i < sorted.length; i += 1) if (sorted[i].from < sorted[i - 1].to) throw badRequest('Time off periods overlap. Edit the existing period instead.');
  }
}

/** Merge a validated update into a user's availability and save. */
export async function applyAvailability(user, body) {
  checkAvailability(body);
  const prev = user.availability?.toObject?.() || {};
  user.availability = { ...prev, ...body, updatedAt: new Date() };
  await user.save();
  return { availability: user.availability, conflicts: await bookingConflicts(user) };
}

/** Upcoming bookings that now fall in time off or outside the doctor's weekly hours. */
export async function bookingConflicts(user) {
  const upcoming = await Consultation.find({ doctorId: user._id, status: CONSULT_STATUS.SCHEDULED, scheduledStart: { $gt: new Date() } })
    .select('bookingRef scheduledStart scheduledEnd patientId').populate('patientId', 'name patientCode');
  const off = user.availability?.timeOff || [];
  return upcoming
    .filter((c) => off.some((t) => c.scheduledStart < t.to && c.scheduledEnd > t.from))
    .map((c) => ({ _id: c._id, bookingRef: c.bookingRef, scheduledStart: c.scheduledStart, patient: c.patientId }));
}
