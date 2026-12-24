/**
 * Salary maths. Pure functions: no database, all money in integer paise, every rounding in one
 * place. The run service gathers the facts (structures, unpaid days, visits…) and calls
 * calculatePayslip.
 *
 *   base earned  = Σ structure base × days under it ÷ days in the month
 *                  (= base for a full month; less for joining, leaving or a salary change mid-month)
 *   per-day      = base ÷ salary days (30, the month's days, or its working days: Rules → Payroll)
 *   unpaid       = per-day × unpaid days (unpaid leave, leave beyond balance, absent; half day = 0.5)
 *   incentive    = FIXED: amount if visits ≥ target
 *                  PER_VISIT: rate × (visits − target) if visits > target
 *                  SLABS: Σ rate × visits inside each slab, if visits ≥ target
 *   net          = base earned + allowances + overtime + incentive + adjustments
 *                  − unpaid − fixed deductions − PF − ESI − PT − TDS
 * Net is rounded to the rupee (or not) as the last step.
 */

const r = (n) => Math.round(n);
export const rupees = (p) => (p / 100).toLocaleString('en-IN', { minimumFractionDigits: p % 100 ? 2 : 0, maximumFractionDigits: 2 });

/** Incentive for a month's counted visits: { paise, workings }. */
export function incentiveFor(plan, visits) {
  if (!plan) return { paise: 0, workings: '' };
  const target = plan.target || 0;
  if (plan.type === 'FIXED') {
    const hit = visits >= target;
    return { paise: hit ? plan.amountPaise || 0 : 0, workings: `${visits} visits ${hit ? '≥' : '<'} target ${target}${hit ? ` → ₹${rupees(plan.amountPaise || 0)}` : ' → no bonus'}` };
  }
  if (plan.type === 'PER_VISIT') {
    const above = Math.max(0, visits - target);
    return { paise: above * (plan.ratePaise || 0), workings: above ? `(${visits} − ${target}) × ₹${rupees(plan.ratePaise || 0)} = ₹${rupees(above * (plan.ratePaise || 0))}` : `${visits} visits, none above target ${target}` };
  }
  if (plan.type === 'SLABS') {
    if (visits < target) return { paise: 0, workings: `${visits} visits < target ${target} → no incentive` };
    let total = 0;
    const parts = [];
    for (const s of [...(plan.slabs || [])].sort((a, b) => a.from - b.from)) {
      const top = s.to ? Math.min(visits, s.to) : visits;
      const n = Math.max(0, top - s.from + 1);
      if (!n) continue;
      total += n * s.ratePaise;
      parts.push(`slab ${s.from}–${s.to || '+'}: ${n} × ₹${rupees(s.ratePaise)} = ₹${rupees(n * s.ratePaise)}`);
    }
    return { paise: total, workings: parts.length ? parts.join('; ') : 'no visits inside a slab' };
  }
  return { paise: 0, workings: '' };
}

/** Structure in force on a day (the latest one starting on or before it). */
export const structureOn = (structures, day) => {
  let hit = null;
  for (const s of structures) if (s.effectiveFrom <= day && (!hit || s.effectiveFrom > hit.effectiveFrom)) hit = s;
  return hit;
};

/**
 * @param {object} f
 *  days: ['YYYY-MM-DD', …] every day of the month
 *  workingDays: Set of days that are not weekly off / holiday (for salaryDays = WORKING)
 *  structures: salary structures (any order)
 *  employedFrom, employedTo: 'YYYY-MM-DD' or null (joining / exit day; exit day is still paid)
 *  unpaid: [{ date, days: 1 | 0.5, why }]
 *  visits: counted visits for incentive
 *  plan: incentive plan or null
 *  overtimeMinutes
 *  adjustments: [{ _id, amountPaise, reason }]
 *  rules: { payroll: {...}, statutory: {...} } (values)
 */
export function calculatePayslip(f) {
  const P = f.rules.payroll;
  const S = f.rules.statutory;
  const count = (d) => (P.salaryDays === 'WORKING' ? (f.workingDays?.has(d) ? 1 : 0) : 1);
  const monthCount = f.days.reduce((n, d) => n + count(d), 0) || 1;
  const salaryDays = P.salaryDays === 'FIXED_30' ? 30 : monthCount;
  const employed = (d) => (!f.employedFrom || d >= f.employedFrom) && (!f.employedTo || d <= f.employedTo);

  const lines = [];
  const anomalies = [];
  const earn = (code, label, amountPaise, note) => amountPaise && lines.push({ code, label, kind: 'EARNING', amountPaise, note });
  const deduct = (code, label, amountPaise, note) => amountPaise && lines.push({ code, label, kind: 'DEDUCTION', amountPaise, note });

  // Days under each structure, and days with none.
  const seg = new Map();
  let employedDays = 0;
  let noStructure = 0;
  for (const d of f.days) {
    if (!employed(d)) continue;
    employedDays += 1;
    const s = structureOn(f.structures, d);
    if (!s) { noStructure += 1; continue; }
    const k = String(s._id);
    const e = seg.get(k) || { s, days: 0, counted: 0 };
    e.days += 1;
    e.counted += count(d);
    seg.set(k, e);
  }
  if (noStructure) anomalies.push({ code: 'NO_STRUCTURE_DAYS', text: `${noStructure} day(s) before the first salary structure: not paid` });
  const segs = [...seg.values()].sort((a, b) => (a.s.effectiveFrom < b.s.effectiveFrom ? -1 : 1));
  const partial = segs.length > 1 || noStructure || employedDays < f.days.length;
  if (employedDays < f.days.length) anomalies.push({ code: 'MID_MONTH', text: `Employed ${employedDays} of ${f.days.length} days (joining or leaving)` });
  if (segs.length > 1) anomalies.push({ code: 'SALARY_CHANGED', text: `Salary changed during the month (${segs.map((x) => `₹${rupees(x.s.basePaise)} from ${x.s.effectiveFrom}`).join(', ')})` });

  // Base and allowances, for the share of the month under each structure.
  for (const { s, counted } of segs) {
    const share = (amount) => (partial ? r((amount * counted) / monthCount) : amount);
    const note = partial ? `${counted} of ${monthCount} days at ₹${rupees(s.basePaise)}` : undefined;
    earn('BASE', 'Basic salary', share(s.basePaise), note);
    for (const a of s.allowances || []) {
      const full = a.amountPaise ?? r((s.basePaise * (a.percentOfBase || 0)) / 100);
      earn('ALLOWANCE', a.name, share(full), a.percentOfBase ? `${a.percentOfBase}% of base` : undefined);
    }
  }
  const last = segs.length ? segs[segs.length - 1].s : structureOn(f.structures, f.days[f.days.length - 1]);

  // Unpaid days, each at the per-day rate of the structure in force that day.
  let unpaidDays = 0;
  const unpaidByStructure = new Map();
  const unpaidList = [];
  for (const u of f.unpaid || []) {
    if (!employed(u.date)) continue;
    const s = structureOn(f.structures, u.date);
    if (!s) continue;
    unpaidDays += u.days;
    unpaidList.push(u);
    unpaidByStructure.set(String(s._id), { s, days: (unpaidByStructure.get(String(s._id))?.days || 0) + u.days });
  }
  let unpaidPaise = 0;
  for (const { s, days } of unpaidByStructure.values()) unpaidPaise += r((s.basePaise * days) / salaryDays);
  // Never take more than the base earned.
  const baseEarned = lines.filter((l) => l.code === 'BASE').reduce((t, l) => t + l.amountPaise, 0);
  unpaidPaise = Math.min(unpaidPaise, baseEarned);
  deduct('UNPAID', `Unpaid days (${unpaidDays})`, unpaidPaise, last ? `₹${rupees(last.basePaise)} ÷ ${salaryDays} × ${unpaidDays}` : undefined);

  // Overtime, at the rate of the structure in force at the end of the month.
  const otHours = Math.round(((f.overtimeMinutes || 0) / 60) * 10) / 10;
  if (last?.overtimeHourPaise && f.overtimeMinutes) earn('OVERTIME', `Overtime (${otHours} h)`, r((last.overtimeHourPaise * f.overtimeMinutes) / 60), `₹${rupees(last.overtimeHourPaise)} an hour`);

  // Incentive.
  const inc = incentiveFor(f.plan, f.visits || 0);
  earn('INCENTIVE', f.plan ? `Incentive (${f.plan.name})` : 'Incentive', inc.paise, inc.workings);

  // Adjustments (from the office, or from a change after an earlier month was locked).
  for (const a of f.adjustments || []) {
    if (a.amountPaise > 0) earn('ADJUSTMENT', a.reason, a.amountPaise);
    else deduct('ADJUSTMENT', a.reason, -a.amountPaise);
  }

  // Fixed deductions on the structure.
  for (const d of last?.deductions || []) deduct('DEDUCTION', d.name, d.amountPaise);

  // Statutory (rates from Rules → Statutory; which apply from the structure).
  const earnedBasic = baseEarned - unpaidPaise;
  const grossForEsi = lines.filter((l) => l.kind === 'EARNING').reduce((t, l) => t + l.amountPaise, 0) - unpaidPaise;
  if (S.pfEnabled && last?.statutory?.pf && S.pfEmployeePercent) {
    const ceiling = S.pfWageCeilingRupees ? S.pfWageCeilingRupees * 100 : Infinity;
    const wage = Math.min(earnedBasic, ceiling);
    deduct('PF', 'Provident fund', r((wage * S.pfEmployeePercent) / 100), `${S.pfEmployeePercent}% of ₹${rupees(wage)}`);
  }
  if (S.esiEnabled && last?.statutory?.esi && S.esiEmployeePercent && (!S.esiWageLimitRupees || grossForEsi <= S.esiWageLimitRupees * 100)) {
    deduct('ESI', 'ESI', r((grossForEsi * S.esiEmployeePercent) / 100), `${S.esiEmployeePercent}% of ₹${rupees(grossForEsi)}`);
  }
  if (S.ptEnabled && last?.statutory?.pt && S.ptMonthlyRupees) deduct('PT', 'Professional tax', S.ptMonthlyRupees * 100);
  if (S.tdsEnabled && last?.statutory?.tdsMonthlyPaise) deduct('TDS', 'Income tax (TDS)', last.statutory.tdsMonthlyPaise);

  const grossPaise = lines.filter((l) => l.kind === 'EARNING').reduce((t, l) => t + l.amountPaise, 0);
  const deductionsPaise = lines.filter((l) => l.kind === 'DEDUCTION').reduce((t, l) => t + l.amountPaise, 0);
  const exact = grossPaise - deductionsPaise;
  const netPaise = P.roundNet === 'PAISA' ? exact : Math.round(exact / 100) * 100;
  if (netPaise < 0) anomalies.push({ code: 'NEGATIVE_NET', text: `Deductions are more than earnings (₹${rupees(netPaise)})` });

  return {
    lines,
    grossPaise,
    deductionsPaise,
    netPaise,
    roundingPaise: netPaise - exact,
    days: { month: f.days.length, salaryDays, employed: employedDays, unpaid: unpaidDays },
    unpaid: unpaidList,
    incentiveWorkings: inc.workings,
    overtimeHours: otHours,
    structureIds: segs.map((x) => x.s._id),
    anomalies,
  };
}
