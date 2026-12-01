/**
 * PURE DOMAIN ENGINE — integer-centavo money math, effective-dated rule
 * resolution, attendance & payroll computations. No UI, no storage, no clock.
 *
 * This is the AUTHORITATIVE computation reference for the whole system:
 *   - apps/api domain services and apps/worker processors import it directly;
 *   - the web app only uses it behind the preview adapter or for formatting.
 * Money is integer centavos end-to-end; pesos are derived only at display.
 */
import type { ContributionRule, TaxBracket, WorkShift } from "./types";

const safeNumber = (n: bigint): number => {
  if(n>BigInt(Number.MAX_SAFE_INTEGER)||n<BigInt(Number.MIN_SAFE_INTEGER))throw new Error("Unsafe monetary result");
  return Number(n);
};
const sumCents = (xs: number[]) => safeNumber(xs.reduce((a,b)=>a+BigInt(b),0n));
// Math.round semantics (ties toward +Infinity) without intermediate floating point.
function roundedRatio(n:bigint,d:bigint):number{
  if(d<=0n)throw new Error("Invalid monetary divisor");
  const q=n/d,r=n%d;
  return safeNumber(q+(r>=0n?(r*2n>=d?1n:0n):(-r*2n>d?-1n:0n)));
}

/* ---------- salary schedule (Standardized Salary Schedule) ---------- */
export const stepSalaryCents = (step1Cents: number, step: number) =>
  step1Cents + (step - 1) * 2_000_00; // ₱2,000 step increment (demo SSL convention)

/* ---------- attendance ---------- */
export interface AttendanceInput { clockIn: number; clockOut: number; shift: WorkShift; isHoliday: boolean; isRestDay: boolean; }
export interface AttendanceComputed {
  totalMin: number; lateMin: number; undertimeMin: number; otMin: number;
  status: "ON_TIME" | "LATE" | "UNDERTIME" | "LATE_AND_UNDERTIME" | "HOLIDAY" | "REST_DAY";
}
export function processAttendance(i: AttendanceInput): AttendanceComputed {
  if (i.isHoliday) return { totalMin: Math.max(0, i.clockOut - i.clockIn), lateMin: 0, undertimeMin: 0, otMin: 0, status: "HOLIDAY" };
  if (i.isRestDay) return { totalMin: Math.max(0, i.clockOut - i.clockIn), lateMin: 0, undertimeMin: 0, otMin: 0, status: "REST_DAY" };
  const scheduledMin = i.shift.endMin - i.shift.startMin - i.shift.lunchMin;
  const lateMin = Math.max(0, i.clockIn - (i.shift.startMin + i.shift.graceMin));
  const undertimeMin = Math.max(0, i.shift.endMin - i.clockOut);
  const otMin = Math.max(0, i.clockOut - i.shift.endMin - 60); // OT credited beyond 1h past shift end
  const workedMin = Math.max(0, i.clockOut - i.clockIn - i.shift.lunchMin);
  const totalMin = Math.min(workedMin, scheduledMin);
  const status = lateMin > 0 && undertimeMin > 0 ? "LATE_AND_UNDERTIME"
    : lateMin > 0 ? "LATE" : undertimeMin > 0 ? "UNDERTIME" : "ON_TIME";
  return { totalMin, lateMin, undertimeMin, otMin, status };
}

/* ---------- government rules: effective-date resolution ----------
   Rule versions are immutable once published; a run resolves the newest rule
   whose effectiveFrom <= asOf. Released payroll keeps the resolved version. */
export function resolveEffectiveRule<T extends ContributionRule>(rules: T[], asOfISO: string): T | null {
  const applicable = rules.filter((r) => r.effectiveFrom <= asOfISO);
  if (!applicable.length) return null;
  return applicable.reduce((a, b) => (b.effectiveFrom > a.effectiveFrom ? b : a));
}

/* ---------- contributions (basis points on monthly compensation) ---------- */
export const bpsOf = (basisCents: number, bps: number) => roundedRatio(BigInt(basisCents)*BigInt(bps),10_000n);
export function contributionCents(rule: ContributionRule, monthlyCents: number): number {
  let basis = monthlyCents;
  if (rule.monthlyFloorCents != null) basis = Math.max(basis, rule.monthlyFloorCents);
  if (rule.monthlyCapCents != null) basis = Math.min(basis, rule.monthlyCapCents);
  return bpsOf(basis, rule.employeeBps ?? 0);
}

/* ---------- withholding tax (semi-monthly brackets, excess-over method) ---------- */
export function withholdingTaxCents(brackets: TaxBracket[], taxableCents: number): number {
  if (taxableCents <= 0) return 0;
  const sorted = [...brackets].sort((a, b) => a.fromCents - b.fromCents);
  const b = [...sorted].reverse().find((x) => taxableCents > x.fromCents) ?? sorted[0];
  if (!b) return 0;
  return b.baseCents + bpsOf(taxableCents - b.fromCents, b.rateBps);
}

/* ---------- payroll ---------- */
export interface PayrollComputeInput {
  monthlyBasicCents: number;
  allowanceLines: Array<{ label: string; cents: number }>;
  otMin: number; lateMin: number; utMin: number;
  gsisRule: ContributionRule; philhealthRule: ContributionRule; pagibigRule: ContributionRule;
  taxBrackets: TaxBracket[];
  loanInstallmentCents: number;
  attendanceSnapshot: { present: number; lateDays: number; absent: number; otMin: number; lateMin: number; utMin: number; };
}
export interface PayrollComputeResult {
  basicCents: number; otCents: number; lateDeductCents: number; grossCents: number;
  gsisCents: number; philhealthCents: number; pagibigCents: number; wtaxCents: number;
  loanCents: number; totalDeductCents: number; netCents: number;
  earningLines: Array<{ label: string; cents: number }>;
  deductionLines: Array<{ label: string; cents: number }>;
}
const dailyRateCents = (monthlyCents: number) => roundedRatio(BigInt(monthlyCents),22n);
export function computePayroll(i: PayrollComputeInput): PayrollComputeResult {
  const basic = i.monthlyBasicCents;
  const daily = dailyRateCents(basic);
  const otCents = roundedRatio(BigInt(daily)*BigInt(i.otMin),384n);
  const lateDeductCents = roundedRatio(BigInt(daily)*(BigInt(i.lateMin)+BigInt(i.utMin)),480n); // 480 min/day
  const earningLines = [
    { label: "Basic Salary (SG)", cents: basic },
    ...i.allowanceLines,
    ...(otCents > 0 ? [{ label: "Overtime Pay (25%)", cents: otCents }] : []),
    ...(lateDeductCents > 0 ? [{ label: "Late / Undertime", cents: -lateDeductCents }] : []),
  ];
  const grossCents = sumCents(earningLines.map((l) => l.cents));
  const gsisCents = contributionCents(i.gsisRule, basic);
  const philhealthCents = contributionCents(i.philhealthRule, basic);
  const pagibigCents = contributionCents(i.pagibigRule, basic);
  const statutory = sumCents([gsisCents,philhealthCents,pagibigCents]);
  const wtaxCents = withholdingTaxCents(i.taxBrackets, Math.max(0, grossCents - statutory));
  const loanCents = Math.min(i.loanInstallmentCents, Math.max(0, grossCents - statutory - wtaxCents));
  const totalDeductCents = sumCents([statutory,wtaxCents,loanCents]);
  const deductionLines = [
    { label: "GSIS Premium", cents: gsisCents },
    { label: "PhilHealth", cents: philhealthCents },
    { label: "Pag-IBIG", cents: pagibigCents },
    { label: "Withholding Tax", cents: wtaxCents },
    ...(loanCents > 0 ? [{ label: "Loan Amortization", cents: loanCents }] : []),
  ];
  return { basicCents: basic, otCents, lateDeductCents, grossCents, gsisCents, philhealthCents, pagibigCents, wtaxCents, loanCents, totalDeductCents, netCents: grossCents - totalDeductCents, earningLines, deductionLines };
}

/* ---------- loans ---------- */
export function loanInstallmentCents(principalCents: number, months: number, annualRateBps = 600): number {
  const r = annualRateBps / 10_000 / 12;
  if (months <= 0) return principalCents;
  if (r === 0) return Math.ceil(principalCents / months);
  const f = Math.pow(1 + r, months);
  return Math.round((principalCents * r * f) / (f - 1));
}

/* ---------- leave: working-day count (ledger posting happens server-side) ---------- */
const isWeekendDate = (iso: string) => { const d = new Date(`${iso}T00:00:00Z`).getUTCDay(); return d === 0 || d === 6; };
const addDay = (iso: string) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
export function workingDaysInclusive(startISO: string, endISO: string, holidayDates: Set<string>): number {
  let n = 0;
  for (let d = startISO; d <= endISO; d = addDay(d)) if (!isWeekendDate(d) && !holidayDates.has(d)) n++;
  return n;
}

/* ---------- recruitment: keyword match (decision-support ONLY) ---------- */
export function computeMatchScore(resumeText: string, keywords: string[]): number {
  if (!keywords.length) return 50;
  const hay = resumeText.toLowerCase();
  const hits = keywords.filter((k) => hay.includes(k.trim().toLowerCase())).length;
  return Math.min(97, Math.round((hits / keywords.length) * 82 + 10));
}
