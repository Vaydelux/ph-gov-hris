import { NotFoundException } from "@nestjs/common";
import type { PrismaClient } from "@prisma/client";
import { decimalCents } from "./payroll-view";
import {countOverlappingPaidEmployees} from "../../../packages/payroll-processing/src/period-integrity";

/** Diagnostic only: does not alter payroll, balances, attendance, or release state. */
export async function reconcilePayroll(prisma: PrismaClient, id: string) {
  return prisma.$transaction(async tx => {
    const run = await tx.payrollRun.findUnique({ where: { id }, include: { period: true } });
    if (!run) throw new NotFoundException({ code: "NOT_FOUND", message: "Run not found." });
    const totals = await tx.employeePayroll.aggregate({ where: { runId: id }, _count: true, _sum: { gross: true, totalDeduct: true, net: true, loan: true } });
    const snapshots = await tx.payrollAttendanceSnapshot.count({ where: { payroll: { runId: id } } });
    const slips = await tx.payslip.count({ where: { payroll: { runId: id } } });
    const debtLines = await tx.employeePayroll.count({ where: { runId: id, loan: { gt: 0 } } });
    const postings = await tx.loanLedgerEntry.aggregate({ where: { refId: id, refType: "PAYROLL_RUN", type: "PAYROLL_PAYMENT" }, _count: true, _sum: { amount: true } });
    const attendanceWhere = { employee: { payrollLines: { some: { runId: id } } }, date: { gte: run.period.from, lte: run.period.to } };
    const attendanceRows = await tx.attendanceDay.count({ where: attendanceWhere });
    const finalizedRows = await tx.attendanceDay.count({ where: { ...attendanceWhere, finalized: true } });
    const amounts = { grossCents: decimalCents(totals._sum.gross ?? "0"), deductionsCents: decimalCents(totals._sum.totalDeduct ?? "0"),
      netCents: decimalCents(totals._sum.net ?? "0"), loanCents: decimalCents(totals._sum.loan ?? "0"),
      postedLoanCents: decimalCents(postings._sum.amount ?? "0") };
    // Aggregates can cancel offsetting errors; count individual arithmetic violations in SQL.
    const invalidLines = await tx.employeePayroll.count({where:{runId:id,OR:[{gross:{lt:0}},{totalDeduct:{lt:0}},{loan:{lt:0}},{net:{lt:0}}]}});
    const [identity] = await tx.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*) AS count FROM "EmployeePayroll"
      WHERE "runId"=${id}::uuid AND (gross-"totalDeduct"<>net OR loan>"totalDeduct")
    `;
    const lineIdentityErrors=Number(identity.count);
    const overlappingPaidEmployees=await countOverlappingPaidEmployees(tx,id,run.period.from,run.period.to);
    const discrepancies: string[] = [];
    const evaluated = ["COMPUTED", "VERIFIED", "APPROVED", "RELEASED"].includes(run.status);
    if (evaluated) {
      if(overlappingPaidEmployees)discrepancies.push("OVERLAPPING_RELEASED_EMPLOYEES");
      if (invalidLines) discrepancies.push("INVALID_LINE_AMOUNTS");
      if (lineIdentityErrors) discrepancies.push("LINE_NET_IDENTITY");
      if (totals._count !== run.employeeCount) discrepancies.push("EMPLOYEE_COUNT");
      if (amounts.grossCents !== decimalCents(run.gross) || amounts.deductionsCents !== decimalCents(run.deductions) || amounts.netCents !== decimalCents(run.net))
        discrepancies.push("RUN_TOTALS");
      if (BigInt(amounts.grossCents) - BigInt(amounts.deductionsCents) !== BigInt(amounts.netCents)) discrepancies.push("NET_IDENTITY");
      if (snapshots !== totals._count) discrepancies.push("ATTENDANCE_SNAPSHOTS");
      if (run.status === "RELEASED") {
        if (slips !== totals._count) discrepancies.push("PAYSLIP_COUNT");
        if (postings._count !== debtLines || amounts.postedLoanCents !== amounts.loanCents) discrepancies.push("LOAN_POSTINGS");
        if (attendanceRows !== finalizedRows) discrepancies.push("UNFINALIZED_ATTENDANCE");
      } else if (slips || postings._count) discrepancies.push("PREMATURE_RELEASE_ARTIFACTS");
    }
    return { runId: id, status: run.status, evaluated, balanced: evaluated && discrepancies.length === 0, discrepancies,
      counts: { overlappingPaidEmployees,invalidLines, lineIdentityErrors, employees: totals._count, attendanceSnapshots: snapshots, payslips: slips, debtLines, loanPostings: postings._count, attendanceRows, finalizedRows }, amounts };
  }, { isolationLevel: "RepeatableRead", timeout: 15_000 });
}
