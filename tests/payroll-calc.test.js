/**
 * Salary maths (no database). The three cases required in the plan, then mid-month joining,
 * leaving, a salary change, allowances, overtime, statutory switches, rounding and slabs.
 * All amounts are fake.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { calculatePayslip, incentiveFor } from '../src/services/payroll/calculator.js';

const R = (n) => n * 100; // rupees → paise
const month = (y, m) => {
  const out = [];
  for (let d = new Date(Date.UTC(y, m - 1, 1)); d.getUTCMonth() === m - 1; d = new Date(d.getTime() + 86400000)) out.push(d.toISOString().slice(0, 10));
  return out;
};
const NOV = month(2026, 11); // 30 days
const OCT = month(2026, 10); // 31 days
const RULES = {
  payroll: { salaryDays: 'FIXED_30', roundNet: 'RUPEE', absentIsUnpaid: true },
  statutory: { pfEnabled: false, esiEnabled: false, ptEnabled: false, tdsEnabled: false },
};
const structure = (over = {}) => ({ _id: over._id || 's1', effectiveFrom: '2026-01-01', basePaise: R(18000), allowances: [], deductions: [], overtimeHourPaise: 0, statutory: {}, ...over });
const perVisit = { name: 'Per visit', type: 'PER_VISIT', target: 60, ratePaise: R(50) };
const calc = (over) => calculatePayslip({ days: NOV, structures: [structure()], unpaid: [], visits: 0, plan: null, overtimeMinutes: 0, adjustments: [], rules: RULES, ...over });
const line = (slip, code) => slip.lines.filter((l) => l.code === code).reduce((t, l) => t + l.amountPaise, 0);

describe('required cases (plan section 5)', () => {
  test('1: ₹18,000, 2 unpaid days, 68 visits, ₹50 per visit above 60 → ₹17,200', () => {
    const s = calc({ unpaid: [{ date: '2026-11-10', days: 1, why: 'unpaid' }, { date: '2026-11-11', days: 1, why: 'unpaid' }], visits: 68, plan: perVisit });
    assert.equal(line(s, 'UNPAID'), R(1200));
    assert.equal(line(s, 'INCENTIVE'), R(400));
    assert.equal(s.netPaise, R(17200));
  });

  test('2: ₹18,000, half an unpaid day, 60 visits (= target, none above) → ₹17,700', () => {
    const s = calc({ unpaid: [{ date: '2026-11-10', days: 0.5, why: 'unpaid half day' }], visits: 60, plan: perVisit });
    assert.equal(line(s, 'UNPAID'), R(300));
    assert.equal(line(s, 'INCENTIVE'), 0);
    assert.equal(s.netPaise, R(17700));
  });

  test('3: slabs 61–80 at ₹50 and 81+ at ₹75, 85 visits → ₹1,375 incentive', () => {
    const plan = { name: 'Slabs', type: 'SLABS', target: 60, slabs: [{ from: 61, to: 80, ratePaise: R(50) }, { from: 81, ratePaise: R(75) }] };
    assert.equal(incentiveFor(plan, 85).paise, R(1375));
    assert.equal(line(calc({ visits: 85, plan }), 'INCENTIVE'), R(1375));
  });
});

describe('incentive plans', () => {
  test('slabs below target pay nothing; inside the first slab only that slab', () => {
    const plan = { type: 'SLABS', target: 60, slabs: [{ from: 61, to: 80, ratePaise: R(50) }, { from: 81, ratePaise: R(75) }] };
    assert.equal(incentiveFor(plan, 59).paise, 0);
    assert.equal(incentiveFor(plan, 60).paise, 0);
    assert.equal(incentiveFor(plan, 70).paise, R(500));
  });
  test('fixed bonus only when the target is reached', () => {
    const plan = { type: 'FIXED', target: 50, amountPaise: R(1000) };
    assert.equal(incentiveFor(plan, 49).paise, 0);
    assert.equal(incentiveFor(plan, 50).paise, R(1000));
  });
});

describe('part months and changes', () => {
  test('a full 31-day month pays the base exactly (30-day basis)', () => {
    assert.equal(calc({ days: OCT }).netPaise, R(18000));
  });

  test('joining on the 16th of a 30-day month: 15 of 30 days', () => {
    const s = calc({ employedFrom: '2026-11-16' });
    assert.equal(line(s, 'BASE'), R(9000));
    assert.equal(s.days.employed, 15);
    assert.ok(s.anomalies.some((a) => a.code === 'MID_MONTH'));
  });

  test('leaving on the 10th: paid to the 10th, unpaid days after it are ignored', () => {
    const s = calc({ employedTo: '2026-11-10', unpaid: [{ date: '2026-11-20', days: 1, why: 'absent' }] });
    assert.equal(line(s, 'BASE'), R(6000));
    assert.equal(line(s, 'UNPAID'), 0);
  });

  test('salary change on the 16th: each part for its days; unpaid day at that day’s rate', () => {
    const s = calc({
      structures: [structure(), structure({ _id: 's2', effectiveFrom: '2026-11-16', basePaise: R(21000) })],
      unpaid: [{ date: '2026-11-20', days: 1, why: 'absent' }],
    });
    assert.equal(line(s, 'BASE'), R(9000) + R(10500));
    assert.equal(line(s, 'UNPAID'), R(700)); // 21,000 ÷ 30
    assert.ok(s.anomalies.some((a) => a.code === 'SALARY_CHANGED'));
  });

  test('days before the first salary structure are not paid and are flagged', () => {
    const s = calc({ structures: [structure({ effectiveFrom: '2026-11-11' })] });
    assert.equal(line(s, 'BASE'), R(12000));
    assert.ok(s.anomalies.some((a) => a.code === 'NO_STRUCTURE_DAYS'));
  });

  test('working-day basis: per-day = base ÷ working days', () => {
    const working = new Set(NOV.filter((d) => new Date(`${d}T00:00:00Z`).getUTCDay() !== 0)); // 25 days (Sundays off)
    const s = calc({ workingDays: working, rules: { ...RULES, payroll: { ...RULES.payroll, salaryDays: 'WORKING' } }, unpaid: [{ date: '2026-11-10', days: 1, why: 'absent' }] });
    assert.equal(s.days.salaryDays, 25);
    assert.equal(line(s, 'UNPAID'), R(720)); // 18,000 ÷ 25
  });
});

describe('other lines and rounding', () => {
  test('allowances (fixed and %), overtime, fixed deductions and adjustments', () => {
    const s = calc({
      structures: [structure({ allowances: [{ name: 'Travel', amountPaise: R(1500) }, { name: 'HRA', percentOfBase: 10 }], deductions: [{ name: 'Uniform', amountPaise: R(200) }], overtimeHourPaise: R(100) })],
      overtimeMinutes: 150,
      adjustments: [{ amountPaise: R(500), reason: 'Festival advance returned' }, { amountPaise: -R(250), reason: 'Phone recovery' }],
    });
    assert.equal(line(s, 'ALLOWANCE'), R(1500) + R(1800));
    assert.equal(line(s, 'OVERTIME'), R(250));
    assert.equal(s.netPaise, R(18000 + 3300 + 250 + 500 - 200 - 250));
  });

  test('statutory deductions only when switched on in Rules AND on the structure', () => {
    const on = { pfEnabled: true, pfEmployeePercent: 12, pfWageCeilingRupees: 15000, esiEnabled: true, esiEmployeePercent: 0.75, esiWageLimitRupees: 21000, ptEnabled: true, ptMonthlyRupees: 200, tdsEnabled: true };
    const st = { pf: true, esi: true, pt: true, tdsMonthlyPaise: R(100) };
    const off = calc({ structures: [structure({ statutory: st })] });
    assert.equal(off.deductionsPaise, 0, 'rules off: nothing');
    const s = calc({ structures: [structure({ statutory: st })], rules: { ...RULES, statutory: on } });
    assert.equal(line(s, 'PF'), R(1800)); // 12% of the ₹15,000 ceiling
    assert.equal(line(s, 'ESI'), R(135)); // 0.75% of ₹18,000 (under ₹21,000)
    assert.equal(line(s, 'PT'), R(200));
    assert.equal(line(s, 'TDS'), R(100));
    const notOnStructure = calc({ rules: { ...RULES, statutory: on } });
    assert.equal(notOnStructure.deductionsPaise, 0, 'structure off: nothing');
  });

  test('net is rounded to the rupee and the rounding is shown; paisa mode keeps it exact', () => {
    const s = calc({ structures: [structure({ basePaise: 1_800_050 })] }); // ₹18,000.50
    assert.equal(s.netPaise, R(18001));
    assert.equal(s.roundingPaise, 50);
    const exact = calc({ structures: [structure({ basePaise: 1_800_050 })], rules: { ...RULES, payroll: { ...RULES.payroll, roundNet: 'PAISA' } } });
    assert.equal(exact.netPaise, 1_800_050);
  });

  test('unpaid days never take more than the base earned', () => {
    // 31 absent days at ₹600 would be ₹18,600; the deduction stops at the ₹18,000 earned.
    const s = calc({ days: OCT, unpaid: OCT.map((date) => ({ date, days: 1, why: 'absent' })) });
    assert.equal(line(s, 'UNPAID'), R(18000));
    assert.equal(s.netPaise, 0);
  });

  test('every amount is whole paise', () => {
    const s = calc({ structures: [structure({ basePaise: 1_234_567, allowances: [{ name: 'x', percentOfBase: 3.3 }] })], unpaid: [{ date: '2026-11-03', days: 0.5, why: 'x' }], employedFrom: '2026-11-07' });
    for (const l of s.lines) assert.ok(Number.isInteger(l.amountPaise), l.label);
    assert.ok(Number.isInteger(s.netPaise));
  });
});
