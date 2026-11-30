import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { computeRun } from "../../../packages/payroll-processing/src/compute-run";

const size = Number(process.env.HRIS_SCALE_SIZE ?? 0);
const enabled = process.env.HRIS_POSTGRES_TEST === "1" && [100, 500, 1000].includes(size);
const day = (s: string) => new Date(s + "T00:00:00Z");
let db: PrismaClient | undefined;

describe.skipIf(!enabled)("isolated synthetic payroll scale", () => {
  afterAll(async () => { await db?.$disconnect(); });
  it("computes complete snapshots in bounded batches, preserving totals and replay", async () => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/hris_ci" || process.env.DIRECT_URL !== process.env.DATABASE_URL)
      throw new Error("Disposable database required");
    const prisma = new PrismaClient({ log: [{ level: "query", emit: "event" }] });
    db = prisma;
    let queries = 0;
    prisma.$on("query", () => { queries++; });
    const key = randomUUID();
    const agency = await prisma.agency.create({ data: { code: key, name: "Synthetic" } });
    const office = await prisma.office.create({ data: { agencyId: agency.id, code: key, name: "Synthetic" } });
    const department = await prisma.department.create({ data: { officeId: office.id, code: key, name: "Synthetic" } });
    const position = await prisma.position.create({ data: { departmentId: department.id, code: key, title: "Synthetic", salaryGrade: 1 } });
    const schedule = await prisma.salarySchedule.create({ data: { name: key, effectiveFrom: day("2026-01-01"), grades: { create: { grade: 1, steps: { create: { step: 1, rate: "10000" } } } } } });
    const shift = await prisma.shift.create({ data: { name: key, startMin: 480, endMin: 1020 } });
    for (const code of ["GSIS", "PHILHEALTH", "PAGIBIG", "WTAX"] as const) {
      const scheme = await prisma.governmentContributionScheme.create({ data: { code, name: code } });
      const rule = await prisma.governmentContributionRule.create({ data: { schemeId: scheme.id, effectiveFrom: day("2026-01-01"), employeeBps: 0, employerBps: 0, note: "Synthetic only", demo: true } });
      if (code === "WTAX") await prisma.taxBracket.create({ data: { ruleId: rule.id, fromAmt: "0", baseAmt: "0", rateBps: 0 } });
    }
    const employees = Array.from({ length: size }, (_, i) => ({ id: randomUUID(), employeeNo: key + "-" + i, firstName: "Synthetic", lastName: "Employee", email: key + "-" + i + "@example.test",
      departmentId: department.id, positionId: position.id, scheduleId: schedule.id, shiftId: shift.id, salaryGrade: 1, salaryStep: 1, hiredAt: day("2026-01-01"), gender: "X" }));
    for (let i = 0; i < size; i += 100) {
      const batch = employees.slice(i, i+100);
      await prisma.employee.createMany({ data: batch });
      await prisma.attendanceDay.createMany({ data: batch.map(e => ({ employeeId: e.id, date: day("2026-11-01"), status: "ON_TIME", totalMin: 480 })) });
    }
    const period = await prisma.payrollPeriod.create({ data: { label: key, from: day("2026-11-01"), to: day("2026-11-30"), cutoff: day("2026-11-30") } });
    const run = await prisma.payrollRun.create({ data: { periodId: period.id, status: "QUEUED", idempotencyKey: "run:" + period.id, log: [] } });
    const before = queries;
    const started = performance.now();
    await computeRun(prisma, run.id);
    const elapsedMs = Math.round(performance.now() - started);
    const computeQueries = queries - before;
    const saved = await prisma.payrollRun.findUniqueOrThrow({ where: { id: run.id } });
    const totals = await prisma.employeePayroll.aggregate({ where: { runId: run.id }, _count: true, _sum: { gross: true, totalDeduct: true, net: true } });
    expect(saved.status).toBe("COMPUTED");
    expect(saved.employeeCount).toBe(size);
    expect(totals._count).toBe(size);
    expect(saved.gross.equals(totals._sum.gross!)).toBe(true);
    expect(saved.deductions.equals(totals._sum.totalDeduct!)).toBe(true);
    expect(saved.net.equals(totals._sum.net!)).toBe(true);
    expect(await prisma.payrollAttendanceSnapshot.count({ where: { payroll: { runId: run.id } } })).toBe(size);
    expect(await prisma.payrollEarning.count({ where: { payroll: { runId: run.id } } })).toBeGreaterThanOrEqual(size);
    // Structural budget, not a claim about hosted latency.
    expect(computeQueries).toBeLessThan(100 + Math.ceil(size / 100) * 20);
    const ids = await prisma.employeePayroll.findMany({ where: { runId: run.id }, select: { id: true }, orderBy: { id: "asc" } });
    await computeRun(prisma, run.id);
    expect(await prisma.employeePayroll.findMany({ where: { runId: run.id }, select: { id: true }, orderBy: { id: "asc" } })).toEqual(ids);
    console.log(JSON.stringify({ benchmark: "synthetic-payroll", employees: size, elapsedMs, computeQueries }));
  }, 120_000);
});
