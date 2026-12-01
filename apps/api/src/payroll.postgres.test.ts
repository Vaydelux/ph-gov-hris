import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import type { PrismaClient } from "@prisma/client";
import type { PayrollService } from "./payroll";
import type { AuthUser } from "./auth";
import { randomUUID } from "node:crypto";

const enabled = process.env.HRIS_POSTGRES_TEST === "1";
const actor: AuthUser = {
  sub: randomUUID(), email: "officer@example.test", fullName: "Synthetic Officer",
  roleCodes: [], permissions: new Set(["payroll.verify", "payroll.approve", "payroll.release"]),
};
let db: PrismaClient;
let peer: PrismaClient;
let Service: typeof PayrollService;
function service(client: PrismaClient, queue?: Pick<Queue, "add">) {
  // Test actual service methods without constructing a Redis queue; none of these methods uses it.
  const instance = Object.create(Service.prototype) as PayrollService;
  Object.defineProperty(instance, "prisma", { value: client });
  if (queue) Object.defineProperty(instance, "queue", { value: queue });
  return instance;
}
const day = (s: string) => new Date(s + "T00:00:00Z");

describe.skipIf(!enabled)("disposable PostgreSQL payroll integration", () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/hris_ci" ||
        process.env.DIRECT_URL !== process.env.DATABASE_URL)
      throw new Error("Refusing integration tests outside the disposable loopback database");
    const { PrismaClient } = await import("@prisma/client");
    ({ PayrollService: Service } = await import("./payroll"));
    db = new PrismaClient();
    peer = new PrismaClient();
    await Promise.all([db.$connect(), peer.$connect()]);
  });
  afterAll(async () => { await Promise.all([db?.$disconnect(), peer?.$disconnect()]); });

  async function fixture(status: "COMPUTED" | "APPROVED" | "QUEUED" | "VERIFIED" | "RELEASED" | "FAILED" | "CANCELLED", withEmployee = false) {
    const key = randomUUID();
    const period = await db.payrollPeriod.create({ data: {
      label: key, from: day("2026-11-01"), to: day("2026-11-30"), cutoff: day("2026-11-30"),
    } });
    const run = await db.payrollRun.create({ data: {
      periodId: period.id, idempotencyKey: key, status, log: [], net: withEmployee?"1000.00":"0",gross:withEmployee?"1200":"0",deductions:withEmployee?"200":"0",employeeCount:withEmployee?1:0,
    } });
    if (!withEmployee) return { run, lineId: "", loanId: "", attendanceId: "" };
    const agency = await db.agency.create({ data: { code: key, name: "Fixture" } });
    const office = await db.office.create({ data: { agencyId: agency.id, code: key, name: "Fixture" } });
    const department = await db.department.create({ data: { officeId: office.id, code: key, name: "Fixture" } });
    const position = await db.position.create({ data: { departmentId: department.id, code: key, title: "Fixture", salaryGrade: 1 } });
    const schedule = await db.salarySchedule.create({ data: { name: key, effectiveFrom: day("2026-01-01") } });
    const shift = await db.shift.create({ data: { name: key, startMin: 480, endMin: 1020 } });
    const employee = await db.employee.create({ data: {
      employeeNo: key, firstName: "Synthetic", lastName: "Employee", email: key + "@example.test",
      departmentId: department.id, positionId: position.id, scheduleId: schedule.id, shiftId: shift.id,
      salaryGrade: 1, salaryStep: 1, hiredAt: day("2026-01-01"), gender: "X",
    } });
    const line = await db.employeePayroll.create({ data: {
      runId: run.id, employeeId: employee.id, snapshot: { name: "Synthetic Employee" },
      basic: "1200", gross: "1200", gsis: "0", philhealth: "0", pagibig: "0", wtax: "0",
      loan: "200", totalDeduct: "200", net: "1000", rulesUsed: {},attendance:{create:{present:1,lateDays:0,absent:0,otMin:0,lateMin:0,utMin:0}},
    } });
    const loanType = await db.loanType.create({ data: { code: key, name: "Fixture", maxAmount: "1000", maxTermMonths: 12 } });
    const loan = await db.employeeLoan.create({ data: {
      refNo: key, employeeId: employee.id, loanTypeId: loanType.id, appliedAmount: "1000",
      termMonths: 5, installment: "200", balance: "1000", status: "ACTIVE",
    } });
    await db.loanLedgerEntry.create({data:{loanId:loan.id,type:"DISBURSEMENT",amount:"1000",refType:"SYSTEM",refId:randomUUID(),memo:"Synthetic opening",actorId:actor.sub}});
    await db.employeePayroll.update({ where: { id: line.id }, data: { rulesUsed: { loanId: loan.id } } });
    const attendance = await db.attendanceDay.create({ data: {
      employeeId: employee.id, date: day("2026-11-01"), status: "ON_TIME",
    } });
    return { run, lineId: line.id, loanId: loan.id, attendanceId: attendance.id };
  }
  const auditCount = (id: string, action: string) => db.auditLog.count({ where: { entityId: id, action } });
  it("commits verify and approve with one audit each, rejects repeats", async () => {
    const { run } = await fixture("COMPUTED");
    await service(db).verify(run.id, actor);
    await expect(service(peer).verify(run.id, actor)).rejects.toThrow();
    await service(peer).approve(run.id, actor);
    expect((await db.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("APPROVED");
    expect(await auditCount(run.id, "payroll.verify")).toBe(1);
    expect(await auditCount(run.id, "payroll.approve")).toBe(1);
  });
  it("allows exactly one competing verification on independent connections", async () => {
    const { run } = await fixture("COMPUTED");
    const results = await Promise.allSettled([service(db).verify(run.id, actor), service(peer).verify(run.id, actor)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await auditCount(run.id, "payroll.verify")).toBe(1);
  });
  it("rolls back all release effects if the real audit insert is rejected", async () => {
    const { run, lineId, loanId, attendanceId } = await fixture("APPROVED", true);
    // Synthetic database constraint, scoped to this one generated run. No production connection.
    const constraint = "ci_reject_audit_" + run.id.replaceAll("-", "");
    await db.$executeRawUnsafe('ALTER TABLE "AuditLog" ADD CONSTRAINT "' + constraint + '" CHECK ("entityId" <> \'' + run.id + '\')');
    try {
      await expect(service(db).release(run.id, actor)).rejects.toThrow();
      expect((await peer.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("APPROVED");
      expect(await peer.payslip.count({ where: { employeePayrollId: lineId } })).toBe(0);
      expect(await peer.loanLedgerEntry.count({ where: { loanId, refId: run.id } })).toBe(0);
      expect((await peer.employeeLoan.findUniqueOrThrow({where:{id:loanId}})).balance.toString()).toBe("1000");
      expect((await peer.attendanceDay.findUniqueOrThrow({ where: { id: attendanceId } })).finalized).toBe(false);
      expect(await auditCount(run.id, "payroll.release")).toBe(0);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT "' + constraint + '"');
    }
  });
  it("commits one competing release with one payslip, ledger posting and audit", async () => {
    const { run, lineId, loanId, attendanceId } = await fixture("APPROVED", true);
    const results = await Promise.allSettled([service(db).release(run.id, actor), service(peer).release(run.id, actor)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect((await db.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("RELEASED");
    expect(await db.payslip.count({ where: { employeePayrollId: lineId } })).toBe(1);
    const entries = await db.loanLedgerEntry.findMany({ where: { loanId, refId: run.id } });
    expect(entries).toHaveLength(1);
    expect(entries[0].actorId).toBe(actor.sub);
    expect(entries[0].amount.toString()).toBe("200");
    expect((await db.employeeLoan.findUniqueOrThrow({where:{id:loanId}})).balance.toString()).toBe("800");
    expect((await db.attendanceDay.findUniqueOrThrow({ where: { id: attendanceId } })).finalized).toBe(true);
    expect(await auditCount(run.id, "payroll.release")).toBe(1);
  });

  it("rejects an approved run with premature payslip or loan posting evidence", async () => {
    for (const artifact of ["payslip","posting"]) {
      const {run,lineId,loanId,attendanceId}=await fixture("APPROVED",true);
      if(artifact==="payslip") await db.payslip.create({data:{employeePayrollId:lineId,number:randomUUID()}});
      else await db.loanLedgerEntry.create({data:{loanId,type:"PAYROLL_PAYMENT",amount:"200",refType:"PAYROLL_RUN",refId:run.id,memo:"Synthetic premature posting",actorId:actor.sub}});
      await expect(service(peer).release(run.id,actor)).rejects.toMatchObject({response:{code:"RELEASE_ARTIFACT_REVIEW"}});
      expect((await db.payrollRun.findUniqueOrThrow({where:{id:run.id}})).status).toBe("APPROVED");
      expect((await db.employeeLoan.findUniqueOrThrow({where:{id:loanId}})).balance.toString()).toBe("1000");
      expect((await db.attendanceDay.findUniqueOrThrow({where:{id:attendanceId}})).finalized).toBe(false);
      expect(await db.payslip.count({where:{employeePayrollId:lineId}})).toBe(artifact==="payslip"?1:0);
      expect(await db.loanLedgerEntry.count({where:{refId:run.id}})).toBe(artifact==="posting"?1:0);
      expect(await auditCount(run.id,"payroll.release")).toBe(0);
    }
  });
  it("ignores stale worker deliveries for every non-queued protected state", async () => {
    const { computeRun } = await import("./payroll");
    for (const status of ["COMPUTED", "VERIFIED", "APPROVED", "RELEASED", "FAILED", "CANCELLED"] as const) {
      const { run } = await fixture(status, true);
      const original = await db.employeePayroll.findMany({ where: { runId: run.id } });
      await computeRun(peer, run.id);
      expect((await db.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(status);
      expect(await db.employeePayroll.findMany({ where: { runId: run.id } })).toEqual(original);
    }
  });
  it("rolls back a queued claim if computation fails before completion", async () => {
    const { computeRun } = await import("./payroll");
    const { run } = await fixture("QUEUED", true);
    const original = await db.employeePayroll.findMany({ where: { runId: run.id } });
    // No government contribution rules exist in this unseeded disposable database.
    await expect(computeRun(peer, run.id)).rejects.toThrow(/No effective government rules/);
    expect((await db.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("QUEUED");
    expect(await db.employeePayroll.findMany({ where: { runId: run.id } })).toEqual(original);
  });
  it("computes one complete snapshot under competing deliveries and preserves it on replay", async () => {
    const { computeRun } = await import("./payroll");
    const { run, lineId } = await fixture("QUEUED", true);
    // Seed synthetic policy values only after the preceding missing-rule scenario.
    for (const code of ["GSIS", "PHILHEALTH", "PAGIBIG", "WTAX"] as const) {
      const scheme = await db.governmentContributionScheme.create({ data: { code, name: code } });
      const rule = await db.governmentContributionRule.create({ data: {
        schemeId: scheme.id, effectiveFrom: day("2026-01-01"), employeeBps: 0, employerBps: 0,
        note: "Synthetic integration fixture, not statutory rates", demo: true,
      } });
      if (code === "WTAX") await db.taxBracket.create({ data: {
        ruleId: rule.id, fromAmt: "0", baseAmt: "0", rateBps: 0,
      } });
    }
    const schedules = await db.salarySchedule.findMany();
    for (const schedule of schedules) {
      await db.salaryGrade.create({ data: {
        scheduleId: schedule.id, grade: 1, steps: { create: { step: 1, rate: "10000" } },
      } });
    }
    await db.payrollEarning.create({ data: { employeePayrollId: lineId, label: "Stale fixture", amount: "1" } });
    await db.payrollDeduction.create({ data: { employeePayrollId: lineId, label: "Stale fixture", amount: "1" } });
    await db.payrollAttendanceSnapshot.update({where:{employeePayrollId:lineId},data:{present:0,lateDays:0,absent:0,otMin:0,lateMin:0,utMin:0}});
    await Promise.all([computeRun(db, run.id), computeRun(peer, run.id)]);
    const finished = await db.payrollRun.findUniqueOrThrow({ where: { id: run.id } });
    const lines = await db.employeePayroll.findMany({ where: { runId: run.id }, orderBy: { id: "asc" } });
    const count = await db.employee.count({ where: { status: "ACTIVE" } });
    expect(finished.status).toBe("COMPUTED");
    expect(finished.employeeCount).toBe(count);
    expect(lines).toHaveLength(count);
    expect(new Set(lines.map(line => line.employeeId)).size).toBe(count);
    expect(finished.log.filter(entry => entry === "Computed and persisted as snapshots")).toHaveLength(1);
    expect(await db.employeePayroll.findUnique({ where: { id: lineId } })).toBeNull();
    await computeRun(peer, run.id);
    expect(await db.employeePayroll.findMany({ where: { runId: run.id }, orderBy: { id: "asc" } })).toEqual(lines);
  });
  let periodOffset=0;
  async function newPeriod() {
    const offset=periodOffset++;
    const from=new Date(Date.UTC(2027,offset,1)),to=new Date(Date.UTC(2027,offset+1,0));
    return db.payrollPeriod.create({data:{label:randomUUID(),from,to,cutoff:to}});
  }
  it("serializes overlapping period creation across distinct period IDs",async()=>{
    const a=await newPeriod();
    const b=await db.payrollPeriod.create({data:{label:randomUUID(),from:a.from,to:a.to,cutoff:a.to}});
    const add=vi.fn().mockResolvedValue({});
    const outcomes=await Promise.allSettled([service(db,{add}).generate(a.id,actor),service(peer,{add}).generate(b.id,actor)]);
    expect(outcomes.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    const rejected=outcomes.find(x=>x.status==="rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({response:{code:"PAYROLL_PERIOD_OVERLAP"}});
    expect(await db.payrollRun.count({where:{periodId:{in:[a.id,b.id]}}})).toBe(1);
    expect(add).toHaveBeenCalledTimes(1);
  });
  it("serializes competing generation requests into one run and one audit", async () => {
    const period = await newPeriod();
    const add = vi.fn().mockResolvedValue({});
    const [a, b] = await Promise.all([service(db, { add }).generate(period.id, actor), service(peer, { add }).generate(period.id, actor)]);
    expect(a.id).toBe(b.id);
    expect(await db.payrollRun.count({ where: { periodId: period.id } })).toBe(1);
    expect(await auditCount(a.id, "payroll.queue_generate")).toBe(1);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls.every(call => call[2].jobId === "generate-" + a.id)).toBe(true);
  });
  it("recovers missing queue delivery by repeating the same audited generation", async () => {
    const period = await newPeriod();
    const add = vi.fn().mockRejectedValueOnce(new Error("Redis unavailable")).mockResolvedValue({});
    const svc = service(db, { add });
    await expect(svc.generate(period.id, actor)).rejects.toMatchObject({ response: { code: "QUEUE_UNAVAILABLE" } });
    const original = await db.payrollRun.findUniqueOrThrow({ where: { idempotencyKey: "run:" + period.id } });
    const retried = await svc.generate(period.id, actor);
    expect(retried.id).toBe(original.id);
    expect(await auditCount(original.id, "payroll.queue_generate")).toBe(1);
    expect(add).toHaveBeenCalledTimes(2);
    await db.payrollRun.update({ where: { id: original.id }, data: { status: "FAILED" } });
    await expect(svc.generate(period.id, actor)).rejects.toMatchObject({ response: { code: "RUN_REQUIRES_REVIEW" } });
    expect(add).toHaveBeenCalledTimes(2);
  });
  it("rolls back generation if the audit insert fails before queue delivery", async () => {
    const period = await newPeriod();
    const add = vi.fn().mockResolvedValue({});
    const constraint = "ci_reject_generate_" + period.id.replaceAll("-", "");
    await db.$executeRawUnsafe('ALTER TABLE "AuditLog" ADD CONSTRAINT "' + constraint + '" CHECK ("action" <> \'payroll.queue_generate\') NOT VALID');
    try {
      await expect(service(db, { add }).generate(period.id, actor)).rejects.toThrow();
      expect(await db.payrollRun.count({ where: { periodId: period.id } })).toBe(0);
      expect(add).not.toHaveBeenCalled();
    } finally { await db.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT "' + constraint + '"'); }
  });
  it("rejects invalid and closed periods before delivering anything", async () => {
    const period = await newPeriod();
    await db.payrollPeriod.update({ where: { id: period.id }, data: { closed: true } });
    const add = vi.fn().mockResolvedValue({});
    await expect(service(db, { add }).generate("invalid", actor)).rejects.toMatchObject({ response: { code: "INVALID_PERIOD" } });
    await expect(service(db, { add }).generate(period.id, actor)).rejects.toMatchObject({ response: { code: "PERIOD_CLOSED" } });
    expect(add).not.toHaveBeenCalled();
  });

  it.skipIf(process.env.HRIS_REDIS_TEST !== "1")("delivers competing requests to real Redis as one BullMQ job", async () => {
    if (process.env.REDIS_URL !== "redis://127.0.0.1:6379") throw new Error("Only disposable loopback Redis is allowed");
    const { Queue } = await import("bullmq");
    const queue = new Queue("payroll-ci-" + randomUUID(), {
      connection: { host: "127.0.0.1", port: 6379, maxRetriesPerRequest: 1 },
    });
    try {
      const period = await newPeriod();
      const results = await Promise.all([service(db, queue).generate(period.id, actor), service(peer, queue).generate(period.id, actor)]);
      expect(results[0].id).toBe(results[1].id);
      expect(await queue.getWaitingCount()).toBe(1);
      const queued = await queue.getJob("generate-" + results[0].id);
      expect(queued?.data).toEqual({ runId: results[0].id });
      expect(await auditCount(results[0].id, "payroll.queue_generate")).toBe(1);
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });
  it("commits one report file and notification under competing finalization attempts", async () => {
    const { finalizeReport } = await import("../../../packages/report-processing/src/finalize-report");
    const user = randomUUID();
    const run = await db.reportRun.create({ data: { type: "EMPLOYEE_LIST", params: {}, paramsLabel: "Fixture", requestedBy: user, status: "PROCESSING" } });
    const artifact = (name: string) => ({ name, mime: "application/pdf", storagePath: "fixture/" + run.id + "/" + name, sizeBytes: 100 });
    const results = await Promise.all([finalizeReport(db, run.id, artifact("a.pdf")), finalizeReport(peer, run.id, artifact("b.pdf"))]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const saved = await db.reportRun.findUniqueOrThrow({ where: { id: run.id }, include: { file: true } });
    expect(saved.status).toBe("DONE");
    expect(saved.file?.storagePath).toBe(artifact(results[0] ? "a.pdf" : "b.pdf").storagePath);
    expect(await db.generatedFile.count({ where: { storagePath: { startsWith: "fixture/" + run.id + "/" } } })).toBe(1);
    expect(await db.notification.count({ where: { userId: user } })).toBe(1);
    expect(await finalizeReport(peer, run.id, artifact("replay.pdf"))).toBe(false);
    expect(await db.notification.count({ where: { userId: user } })).toBe(1);
  });
  it("rolls back report status and metadata when the notification write fails", async () => {
    const { finalizeReport } = await import("../../../packages/report-processing/src/finalize-report");
    const user = randomUUID();
    const run = await db.reportRun.create({ data: { type: "EMPLOYEE_LIST", params: {}, paramsLabel: "Fixture", requestedBy: user, status: "PROCESSING" } });
    const artifact = { name: "fixture.pdf", mime: "application/pdf", storagePath: "fixture/" + run.id, sizeBytes: 100 };
    const constraint = "ci_reject_notification_" + run.id.replaceAll("-", "");
    await db.$executeRawUnsafe('ALTER TABLE "Notification" ADD CONSTRAINT "' + constraint + '" CHECK ("userId" <> \'' + user + '\'::uuid)');
    try {
      await expect(finalizeReport(db, run.id, artifact)).rejects.toThrow();
      const original = await peer.reportRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(original.status).toBe("PROCESSING");
      expect(original.fileId).toBeNull();
      expect(await peer.generatedFile.count({ where: { storagePath: artifact.storagePath } })).toBe(0);
      expect(await peer.notification.count({ where: { userId: user } })).toBe(0);
    } finally { await db.$executeRawUnsafe('ALTER TABLE "Notification" DROP CONSTRAINT "' + constraint + '"'); }
  });
  it.skipIf(process.env.HRIS_REDIS_TEST !== "1")("reconciles audited missing queue jobs without reviving terminal or unaudited records", async () => {
    if (process.env.REDIS_URL !== "redis://127.0.0.1:6379") throw new Error("Disposable Redis required");
    const { Queue } = await import("bullmq");
    const { reconcileQueued } = await import("../../worker/src/reconcile");
    const connection = { host: "127.0.0.1", port: 6379, maxRetriesPerRequest: 1 };
    const queues = { payroll: new Queue("reconcile-payroll-" + randomUUID(), { connection }), reports: new Queue("reconcile-reports-" + randomUUID(), { connection }) };
    const old = new Date(Date.now() - 600_000);
    const user = randomUUID();
    const audit = (entity: string, entityId: string, action: string) => db.auditLog.create({ data: { entity, entityId, action, actorId: user, actorName: "Fixture", requestId: randomUUID() } });
    try {
      const period = await newPeriod();
      const payroll = await db.payrollRun.create({ data: { periodId: period.id, status: "QUEUED", idempotencyKey: randomUUID(), log: [], createdAt: old } });
      const report = await db.reportRun.create({ data: { type: "EMPLOYEE_LIST", params: {}, paramsLabel: "Fixture", status: "QUEUED", requestedBy: user, createdAt: old } });
      const unaudited = await db.reportRun.create({ data: { type: "EMPLOYEE_LIST", params: {}, paramsLabel: "Fixture", status: "QUEUED", requestedBy: user, createdAt: old } });
      const failed = await db.reportRun.create({ data: { type: "EMPLOYEE_LIST", params: {}, paramsLabel: "Fixture", status: "FAILED", requestedBy: user, createdAt: old } });
      await Promise.all([audit("PayrollRun", payroll.id, "payroll.queue_generate"), audit("ReportRun", report.id, "report.request"), audit("ReportRun", failed.id, "report.request")]);
      const cursor = {};
      const first = await reconcileQueued(db, queues, cursor);
      expect(first.enqueued).toBe(2);
      expect(first.review).toBe(1);
      expect(first.errors).toBe(0);
      const second = await reconcileQueued(peer, queues, cursor);
      expect(second.enqueued).toBe(0);
      expect(second.existing).toBe(2);
      expect(await queues.payroll.getWaitingCount()).toBe(1);
      expect(await queues.reports.getWaitingCount()).toBe(1);
      expect(await queues.reports.getJob("report-" + unaudited.id)).toBeUndefined();
      expect(await queues.reports.getJob("report-" + failed.id)).toBeUndefined();
      expect(await queues.payroll.getJob("generate-" + payroll.id)).toBeDefined();
    } finally {
      await Promise.all(Object.values(queues).map(async queue => { await queue.obliterate({ force: true }); await queue.close(); }));
    }
  });
  it("rejects changed loan identity or installment and rolls back release", async () => {
    const { run, lineId, loanId, attendanceId } = await fixture("APPROVED", true);
    await db.employeeLoan.update({ where: { id: loanId }, data: { installment: "201" } });
    await expect(service(db).release(run.id, actor)).rejects.toMatchObject({ response: { code: "LOAN_REVIEW_REQUIRED" } });
    expect((await db.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("APPROVED");
    expect(await db.payslip.count({ where: { employeePayrollId: lineId } })).toBe(0);
    expect(await db.loanLedgerEntry.count({ where: { refId: run.id } })).toBe(0);
    expect((await db.attendanceDay.findUniqueOrThrow({ where: { id: attendanceId } })).finalized).toBe(false);
    expect(await auditCount(run.id, "payroll.release")).toBe(0);
    await db.employeeLoan.update({ where: { id: loanId }, data: { installment: "200" } });
    await db.employeePayroll.update({ where: { id: lineId }, data: { rulesUsed: { loanId: randomUUID() } } });
    await expect(service(db).release(run.id, actor)).rejects.toMatchObject({ response: { code: "LOAN_REVIEW_REQUIRED" } });
  });
  it("finalizes attendance only for employees included in the released snapshot", async () => {
    const included = await fixture("APPROVED", true);
    const excluded = await fixture("APPROVED", true);
    await service(db).release(included.run.id, actor);
    expect((await db.attendanceDay.findUniqueOrThrow({ where: { id: included.attendanceId } })).finalized).toBe(true);
    expect((await db.attendanceDay.findUniqueOrThrow({ where: { id: excluded.attendanceId } })).finalized).toBe(false);
  });
  it("blocks an installment larger than the recorded balance and rolls back all release effects",async()=>{
    const {run,lineId,loanId,attendanceId}=await fixture("APPROVED",true);
    await db.employeeLoan.update({where:{id:loanId},data:{balance:"199.99"}});
    await expect(service(db).release(run.id,actor)).rejects.toMatchObject({response:{code:"LOAN_REVIEW_REQUIRED"}});
    expect((await db.payrollRun.findUniqueOrThrow({where:{id:run.id}})).status).toBe("APPROVED");
    expect((await db.employeeLoan.findUniqueOrThrow({where:{id:loanId}})).balance.toString()).toBe("199.99");
    expect(await db.payslip.count({where:{employeePayrollId:lineId}})).toBe(0);
    expect(await db.loanLedgerEntry.count({where:{loanId,refId:run.id}})).toBe(0);
    expect((await db.attendanceDay.findUniqueOrThrow({where:{id:attendanceId}})).finalized).toBe(false);
  });
  it("rejects missing historical disbursement and offset line corruption before release",async()=>{
    const {run,lineId,loanId,attendanceId}=await fixture("APPROVED",true);
    await db.loanLedgerEntry.deleteMany({where:{loanId}});
    await expect(service(db).release(run.id,actor)).rejects.toMatchObject({response:{code:"LOAN_REVIEW_REQUIRED"}});
    await db.employeePayroll.update({where:{id:lineId},data:{net:"1001"}});
    await expect(service(db).release(run.id,actor)).rejects.toMatchObject({response:{code:"PAYROLL_RECONCILIATION_REQUIRED"}});
    expect((await db.payrollRun.findUniqueOrThrow({where:{id:run.id}})).status).toBe("APPROVED");
    expect(await db.payslip.count({where:{employeePayrollId:lineId}})).toBe(0);
    expect((await db.attendanceDay.findUniqueOrThrow({where:{id:attendanceId}})).finalized).toBe(false);
    expect(await auditCount(run.id,"payroll.release")).toBe(0);
  });
  it("rejects incorrect run aggregates and missing attendance snapshots before release",async()=>{
    const {run,lineId}=await fixture("APPROVED",true);
    await db.payrollRun.update({where:{id:run.id},data:{net:"999"}});
    await expect(service(peer).release(run.id,actor)).rejects.toMatchObject({response:{code:"PAYROLL_RECONCILIATION_REQUIRED"}});
    await db.payrollRun.update({where:{id:run.id},data:{net:"1000"}});
    await db.payrollAttendanceSnapshot.delete({where:{employeePayrollId:lineId}});
    await expect(service(peer).release(run.id,actor)).rejects.toMatchObject({response:{code:"PAYROLL_RECONCILIATION_REQUIRED"}});
    expect(await db.payslip.count({where:{employeePayrollId:lineId}})).toBe(0);
    expect(await auditCount(run.id,"payroll.release")).toBe(0);
  });
  it("blocks overlapping releases for the same employee even across distinct runs",async()=>{
    const a=await fixture("APPROVED",true),b=await fixture("APPROVED",true);
    const line=await db.employeePayroll.findUniqueOrThrow({where:{id:a.lineId}});
    await db.employeePayroll.update({where:{id:b.lineId},data:{employeeId:line.employeeId,rulesUsed:{loanId:a.loanId}}});
    const results=await Promise.allSettled([service(db).release(a.run.id,actor),service(peer).release(b.run.id,actor)]);
    expect(results.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    const rejected=results.find(x=>x.status==="rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({response:{code:"PAYROLL_PERIOD_OVERLAP"}});
    expect(await db.payslip.count({where:{employeePayrollId:{in:[a.lineId,b.lineId]}}})).toBe(1);
    expect(await db.loanLedgerEntry.count({where:{loanId:a.loanId,type:"PAYROLL_PAYMENT"}})).toBe(1);
  });
  it("qualifies exact receipt replay, conflict, and atomic installment posting",async()=>{
    const {postQualifiedReceipt}=await import("./loan-receipt");
    const {loanId}=await fixture("APPROVED",true);
    const officer={...actor,permissions:new Set(["loans.manage"])};
    await db.loanPaymentSchedule.createMany({data:Array.from({length:5},(_,i)=>({loanId,seq:i+1,amount:"200"}))});
    const receiptId=randomUUID(),input={loanId,receiptId,amountCents:20000};
    const results=await Promise.all([postQualifiedReceipt(db,input,officer),postQualifiedReceipt(peer,input,officer)]);
    expect(results.filter(x=>!x.replayed)).toHaveLength(1);
    expect(results[0].ledgerId).toBe(results[1].ledgerId);
    expect(await db.loanReceipt.count({where:{loanId}})).toBe(1);
    expect(await db.loanPaymentSchedule.count({where:{loanId,paidAt:{not:null}}})).toBe(1);
    expect((await db.employeeLoan.findUniqueOrThrow({where:{id:loanId}})).balance.toString()).toBe("800");
    await expect(postQualifiedReceipt(db,{...input,amountCents:10000},officer)).rejects.toMatchObject({response:{code:"LOAN_RECEIPT_REVIEW"}});
    await expect(postQualifiedReceipt(db,{...input,receiptId:randomUUID(),amountCents:19999},officer)).rejects.toMatchObject({response:{code:"LOAN_RECEIPT_REVIEW"}});
    expect(await auditCount(loanId,"loan.receipt_qualified")).toBe(1);
    const constraint="ci_receipt_"+loanId.replaceAll("-","");
    await db.$executeRawUnsafe(`ALTER TABLE "AuditLog" ADD CONSTRAINT "${constraint}" CHECK ("action" <> 'loan.receipt_qualified') NOT VALID`);
    try{
      await expect(postQualifiedReceipt(peer,{...input,receiptId:randomUUID()},officer)).rejects.toThrow();
      expect(await db.loanReceipt.count({where:{loanId}})).toBe(1);
      expect(await db.loanPaymentSchedule.count({where:{loanId,paidAt:{not:null}}})).toBe(1);
      expect((await db.employeeLoan.findUniqueOrThrow({where:{id:loanId}})).balance.toString()).toBe("800");
    }finally{await db.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT "'+constraint+'"');}
    const another=await fixture("APPROVED",true);
    await expect(postQualifiedReceipt(db,{...input,loanId:another.loanId},officer)).rejects.toMatchObject({response:{code:"LOAN_RECEIPT_REVIEW"}});
    for(let i=0;i<4;i++)await postQualifiedReceipt(db,{...input,receiptId:randomUUID()},officer);
    expect((await db.employeeLoan.findUniqueOrThrow({where:{id:loanId}}))).toMatchObject({status:"PAID"});
    expect(await db.loanReceipt.count({where:{loanId}})).toBe(5);
  });
  it("posts the last exact installment once and closes the loan at zero",async()=>{
    const {run,loanId}=await fixture("APPROVED",true);
    await db.employeeLoan.update({where:{id:loanId},data:{balance:"200"}});
    await db.loanLedgerEntry.create({data:{loanId,type:"MANUAL_PAYMENT",amount:"800",refType:"MANUAL",refId:randomUUID(),memo:"Synthetic prior payment",actorId:actor.sub}});
    const outcomes=await Promise.allSettled([service(db).release(run.id,actor),service(peer).release(run.id,actor)]);
    expect(outcomes.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    const loan=await db.employeeLoan.findUniqueOrThrow({where:{id:loanId}});
    expect(loan.balance.toString()).toBe("0");expect(loan.status).toBe("PAID");
    expect(await db.loanLedgerEntry.count({where:{loanId,refId:run.id}})).toBe(1);
  });
});
