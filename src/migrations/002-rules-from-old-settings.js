import { RuleSet, RuleVersion, Setting } from '../models/index.js';
import { groupDefaults } from '../rules/registry.js';

/**
 * Moves the old free-form settings into the versioned rule groups:
 *   attendancePolicy.lateGraceMinutes / checkoutReminderMinutes → attendance
 *   attendancePolicy.leaveEntitlements                           → leave
 *   missedVisitGraceHours                                        → visits.missedAfterHours
 * A group that already has rules is left alone. The old keys are removed afterwards.
 */
export default {
  id: '002-rules-from-old-settings',
  description: 'Move attendance, leave and missed-visit settings into versioned rules',
  async up() {
    const old = Object.fromEntries((await Setting.find({ key: { $in: ['attendancePolicy', 'missedVisitGraceHours'] } }).lean()).map((s) => [s.key, s]));
    const ap = old.attendancePolicy?.value || {};
    const le = ap.leaveEntitlements || {};
    const pick = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
    const plans = {
      attendance: pick({ lateGraceMinutes: ap.lateGraceMinutes, checkoutReminderMinutes: ap.checkoutReminderMinutes }),
      leave: pick({ annualDays: le.ANNUAL, sickDays: le.SICK, emergencyDays: le.EMERGENCY, otherDays: le.OTHER }),
      visits: pick({ missedAfterHours: typeof old.missedVisitGraceHours?.value === 'number' ? old.missedVisitGraceHours.value : undefined }),
    };
    const moved = [];
    for (const [group, values] of Object.entries(plans)) {
      if (!Object.keys(values).length || (await RuleSet.exists({ group }))) continue;
      const value = { ...groupDefaults(group), ...values };
      const by = old.attendancePolicy?.updatedBy || old.missedVisitGraceHours?.updatedBy;
      await RuleSet.create({ group, value, version: 1, updatedBy: by });
      await RuleVersion.create({ group, version: 1, value, changedBy: by, note: 'Moved from the old settings screen' });
      moved.push(group);
    }
    await Setting.deleteMany({ key: { $in: ['attendancePolicy', 'missedVisitGraceHours'] } });
    return { moved };
  },
};
