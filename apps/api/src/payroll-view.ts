import type { PayrollRun, PayrollPeriod, EmployeePayroll, PayrollEarning, PayrollDeduction, PayrollAttendanceSnapshot } from "@prisma/client";

export function decimalCents(value: { toString(): string }): number {
  const text = value.toString();
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error("Invalid monetary decimal");
  const cents = BigInt(match[2]) * 100n + BigInt((match[3] ?? "").padEnd(2, "0"));
  const signed = match[1] ? -cents : cents;
  if (signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < BigInt(Number.MIN_SAFE_INTEGER)) throw new Error("Monetary amount exceeds safe centavo representation");
  return Number(signed);
}

export function periodView(period: PayrollPeriod) {
  return { id: period.id, label: period.label, from: period.from.toISOString().slice(0,10), to: period.to.toISOString().slice(0,10), cutoff: period.cutoff.toISOString().slice(0,10), closed: period.closed };
}

export function runView(run: PayrollRun) {
  return {
    id: run.id, periodId: run.periodId, status: run.status, progress: run.progress,
    stage: run.stage ?? "", log: run.log, employeeCount: run.employeeCount,
    grossCents: decimalCents(run.gross), deductionsCents: decimalCents(run.deductions), netCents: decimalCents(run.net),
    idempotencyKey: run.idempotencyKey, error: run.error ?? undefined,
    createdBy: run.createdBy ?? undefined, verifiedBy: run.verifiedBy ?? undefined, approvedBy: run.approvedBy ?? undefined, releasedBy: run.releasedBy ?? undefined,
    createdAt: run.createdAt.toISOString(), verifiedAt: run.verifiedAt?.toISOString(), approvedAt: run.approvedAt?.toISOString(), releasedAt: run.releasedAt?.toISOString(),
  };
}

type Detail = EmployeePayroll & { earnings: PayrollEarning[]; deductions: PayrollDeduction[]; attendance: PayrollAttendanceSnapshot | null };
export function lineView(line: Detail) {
  const snapshot = line.snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new Error("Invalid employee snapshot");
  const fullName = snapshot.fullName ?? snapshot.name;
  const scheduleName = snapshot.scheduleName ?? snapshot.schedule;
  const { position, department, grade, step, employeeNo } = snapshot;
  if (typeof fullName !== "string" || typeof scheduleName !== "string" || typeof position !== "string" || typeof department !== "string" || typeof grade !== "number" || typeof step !== "number" || typeof employeeNo !== "string" || !line.attendance)
    throw new Error("Incomplete historical payroll snapshot requires review");
  const { present, lateDays, absent, otMin, lateMin, utMin } = line.attendance;
  return {
    id: line.id, runId: line.runId, employeeId: line.employeeId,
    snapshot: { fullName, scheduleName, position, department, grade, step, employeeNo },
    basicCents: decimalCents(line.basic), otCents: decimalCents(line.ot), lateDeductCents: decimalCents(line.lateDeduct), grossCents: decimalCents(line.gross),
    gsisCents: decimalCents(line.gsis), philhealthCents: decimalCents(line.philhealth), pagibigCents: decimalCents(line.pagibig), wtaxCents: decimalCents(line.wtax),
    loanCents: decimalCents(line.loan), totalDeductCents: decimalCents(line.totalDeduct), netCents: decimalCents(line.net),
    earningLines: line.earnings.map(row => ({ label: row.label, cents: decimalCents(row.amount) })),
    deductionLines: line.deductions.map(row => ({ label: row.label, cents: decimalCents(row.amount) })),
    attendanceSnapshot: { present, lateDays, absent, otMin, lateMin, utMin },
  };
}
