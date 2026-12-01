/**
 * Payroll vertical slice — the authoritative server implementation.
 *  - Generation is QUEUED to BullMQ; the worker computes via
 *    @gov-hris/payroll-processing (same code path the API re-exports).
 *  - Idempotency: PayrollRun.idempotencyKey is UNIQUE per period; repeated
 *    /generate calls return the existing run instead of duplicating it.
 *  - State machine: contracts' PAYROLL_TRANSITIONS is enforced on every move.
 *  - Release is a single Prisma transaction: payslips + loan postings
 *    (LoanLedgerEntry unique [loanId, refType, refId] makes double-deduction
 *    structurally impossible) + attendance finalization + audit.
 *  - Released runs are immutable under normal operations; corrections require
 *    a separate reversal workflow (never plain CRUD).
 */
import {
  BadRequestException, Body, ConflictException, Controller, Get, Inject, Injectable, NotFoundException, Param, Post, ServiceUnavailableException, type OnModuleDestroy,
} from "@nestjs/common";
import { Queue } from "bullmq";
import { Prisma } from "@prisma/client";
import IORedis from "ioredis";
import { withDeliveryDeadline } from "./queue-delivery";
import { decimalCents, lineView, periodView, runView } from "./payroll-view";
import { reconcilePayroll } from "./payroll-reconciliation";
import { diagnoseLoan } from "./loan-reconciliation";
import { governanceIssue,validPolicyEvidence } from "../../../packages/payroll-processing/src/governance";
import {lockPayrollCalendar,countOverlappingPaidEmployees} from "../../../packages/payroll-processing/src/period-integrity";
import { productionPayrollEnabled } from "../../../packages/payroll-processing/src/policy-guard";
import { assertPayrollTransition } from "@gov-hris/contracts";
import { CurrentUser, RequirePermissions, type AuthUser } from "./auth";
import { env, PrismaService, structuredLog, writeAudit } from "./platform";

// Shared worker computation — one code path for API and worker.
export { computeRun } from "../../../packages/payroll-processing/src/compute-run";

export const PAYROLL_QUEUE = "payroll";

export function createPayrollQueue(): Queue {
  return new Queue(PAYROLL_QUEUE, {
    connection: new IORedis(env.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5000 }),
    defaultJobOptions: { attempts: 3, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: 200 },
  });
}

@Injectable()
export class PayrollService implements OnModuleDestroy {
  readonly queue = createPayrollQueue();
  async onModuleDestroy() { await this.queue.disconnect(); await this.queue.close(); }
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Persist the run and audit together. A repeat request repairs a missing enqueue. */
  private assertProductionPolicy() {
    if(!productionPayrollEnabled(process.env))throw new ConflictException({code:"POLICY_REVIEW",message:"Production payroll policy approval required."});
  }

  private assertGovernance(stage:"verify"|"approve"|"release",actor:AuthUser,run:{createdBy?:string|null;verifiedBy?:string|null;approvedBy?:string|null;policyEvidence?:unknown}) {
    if(process.env.NODE_ENV!=="production"&&process.env.HRIS_PAYROLL_REQUIRE_SEPARATION!=="1")return;
    if(governanceIssue(stage,actor.sub,run))throw new ConflictException({code:"SEGREGATION_REQUIRED",message:"Distinct recorded payroll actors are required."});
    if(!validPolicyEvidence(run.policyEvidence,process.env.NODE_ENV==="production"))throw new ConflictException({code:"POLICY_EVIDENCE_REQUIRED",message:"Historical policy evidence requires review."});
  }

  async generate(periodId: string, actor: AuthUser) {
    this.assertProductionPolicy();
    if (typeof periodId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(periodId)) throw new BadRequestException({ code: "INVALID_PERIOD", message: "Invalid payroll period ID." });
    const key = `run:${periodId.toLowerCase()}`;
    periodId = periodId.toLowerCase();
    const run = await this.prisma.$transaction(async (tx) => {
      await lockPayrollCalendar(tx);
      // Serialize creation and check closed state after acquiring the row lock.
      // Prisma's parameterized tag keeps the user-supplied UUID out of SQL syntax.
      await tx.$queryRaw`SELECT id FROM "PayrollPeriod" WHERE id = ${periodId}::uuid FOR UPDATE`;
      const period = await tx.payrollPeriod.findUnique({ where: { id: periodId } });
      if (!period) throw new NotFoundException({ code: "NOT_FOUND", message: "Payroll period not found." });
      if (period.closed) throw new ConflictException({ code: "PERIOD_CLOSED", message: "Period is closed." });
      const existing = await tx.payrollRun.findUnique({ where: { idempotencyKey: key } });
      if (existing) {
        if (["CANCELLED", "FAILED"].includes(existing.status))
          throw new ConflictException({ code: "RUN_REQUIRES_REVIEW", message: "Existing failed or cancelled run requires operator review." });
        return existing;
      }
      if(period.from>period.to)throw new ConflictException({code:"INVALID_PERIOD",message:"Payroll period dates are inverted."});
      const overlap=await tx.payrollRun.count({where:{period:{from:{lte:period.to},to:{gte:period.from}},status:{not:"CANCELLED"}}});
      if(overlap)throw new ConflictException({code:"PAYROLL_PERIOD_OVERLAP",message:"An existing payroll run overlaps this period; review before creating another."});
      const created = await tx.payrollRun.create({
        data: { periodId, status: "QUEUED", idempotencyKey: key, stage: "Queued", createdBy: actor.sub, log: ["Queued for worker"] },
      });
      await writeAudit(tx, {
        actorId: actor.sub, actorName: actor.fullName, action: "payroll.queue_generate",
        entity: "PayrollRun", entityId: created.id, after: { period: period.label }, requestId: `${Date.now()}`,
      });
      return created;
    });
    if (run.status === "QUEUED") {
      try {
        await withDeliveryDeadline(() => this.queue.add("payroll.generate", { runId: run.id }, { jobId: `generate-${run.id}` }));
      } catch {
        // A database transaction cannot atomically commit with Redis. Keep the
        // audited queued intent and permit a repeat request to repair delivery.
        throw new ServiceUnavailableException({ code: "QUEUE_UNAVAILABLE", message: "Run saved. Retry generation to resume delivery." });
      }
      structuredLog("info", "payroll.queued", { runId: run.id });
    }
    return run;
  }

  private async advance(
    runId: string, from: string[], to: Parameters<typeof assertPayrollTransition>[1],
    actor: AuthUser, action: string, stamp: "verifiedAt" | "approvedAt" | "releasedAt",
    field: "verifiedBy" | "approvedBy" | "releasedBy",
  ) {
    this.assertProductionPolicy();
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.payrollRun.findUnique({ where: { id: runId } });
      if (!run) throw new NotFoundException({ code: "NOT_FOUND", message: "Run not found." });
      if (!from.includes(run.status)) throw new ConflictException({ code: "INVALID_STATE", message: `Run is ${run.status}.` });
      assertPayrollTransition(run.status as never, to);
      this.assertGovernance(to==="VERIFIED"?"verify":"approve",actor,run);

      // Compare-and-set prevents concurrent verify/approve requests from
      // both advancing the same previously-read state.
      const changed = await tx.payrollRun.updateMany({
        where: { id: runId, status: run.status },
        data: { status: to, [stamp]: new Date(), [field]: actor.sub, log: { push: `${actor.fullName}: ${action}` } },
      });
      if (changed.count !== 1) {
        throw new ConflictException({ code: "INVALID_STATE", message: "Payroll run changed while this action was being applied. Refresh and retry." });
      }

      const updated = await tx.payrollRun.findUnique({ where: { id: runId } });
      if (!updated) throw new NotFoundException({ code: "NOT_FOUND", message: "Run not found." });
      await writeAudit(tx, {
        actorId: actor.sub, actorName: actor.fullName, action: `payroll.${action}`, entity: "PayrollRun",
        entityId: runId, before: { status: run.status }, after: { status: to }, requestId: `${Date.now()}`,
      });
      return updated;
    });
  }

  verify(runId: string, actor: AuthUser) { return this.advance(runId, ["COMPUTED"], "VERIFIED", actor, "verify", "verifiedAt", "verifiedBy"); }
  approve(runId: string, actor: AuthUser) { return this.advance(runId, ["VERIFIED"], "APPROVED", actor, "approve", "approvedAt", "approvedBy"); }

  /** Transactional release: payslips + loan amortizations + attendance lock. */
  async release(runId: string, actor: AuthUser) {
    this.assertProductionPolicy();
    const result = await this.prisma.$transaction(async (tx) => {
      await lockPayrollCalendar(tx);
      const run = await tx.payrollRun.findUnique({ where: { id: runId }, include: { period: true } });
      if (!run) throw new NotFoundException({ code: "NOT_FOUND", message: "Run not found." });
      if (run.status !== "APPROVED") throw new ConflictException({ code: "INVALID_STATE", message: "Only APPROVED runs release." });
      assertPayrollTransition(run.status, "RELEASED");
      this.assertGovernance("release",actor,run);
      if(run.period.closed||run.period.from>run.period.to)throw new ConflictException({code:"PERIOD_CLOSED",message:"Closed or invalid payroll period."});

      // Claim before side effects. The transaction rolls back the claim on any error.
      const changed = await tx.payrollRun.updateMany({
        where: { id: runId, status: "APPROVED" },
        data: { status: "RELEASED", releasedAt: new Date(), releasedBy: actor.sub },
      });
      if (changed.count !== 1) {
        throw new ConflictException({ code: "INVALID_STATE", message: "Payroll run changed while release was being applied. Refresh and retry." });
      }
      if(await countOverlappingPaidEmployees(tx,runId,run.period.from,run.period.to))
        throw new ConflictException({code:"PAYROLL_PERIOD_OVERLAP",message:"Employees already appear in overlapping released payroll."});
      const lines = await tx.employeePayroll.findMany({ where: { runId }, orderBy: { id: "asc" }, select: { id: true, employeeId: true, loan: true, gross:true,totalDeduct:true,net:true,rulesUsed: true } });
      // Never release inconsistent individual arithmetic, even when totals cancel.
      let sumGross=0n,sumDeduct=0n,sumNet=0n;
      for(const line of lines){
        const gross=BigInt(decimalCents(line.gross)),deduct=BigInt(decimalCents(line.totalDeduct)),net=BigInt(decimalCents(line.net)),loan=BigInt(decimalCents(line.loan));
        if(gross<0n||deduct<0n||net<0n||loan<0n||loan>deduct||gross-deduct!==net)
          throw new ConflictException({code:"PAYROLL_RECONCILIATION_REQUIRED",message:"Invalid individual payroll arithmetic."});
        sumGross+=gross;sumDeduct+=deduct;sumNet+=net;
      }
      const snapshots=await tx.payrollAttendanceSnapshot.count({where:{payroll:{runId}}});
      if(!lines.length||lines.length!==run.employeeCount||snapshots!==lines.length||sumGross!==BigInt(decimalCents(run.gross))||sumDeduct!==BigInt(decimalCents(run.deductions))||sumNet!==BigInt(decimalCents(run.net)))
        throw new ConflictException({code:"PAYROLL_RECONCILIATION_REQUIRED",message:"Payroll totals, employee count or attendance snapshots require review."});
      // The unique run ID makes numbers stable across retries and overlapping period labels.
      const existingSlips = await tx.payslip.findMany({ where: { payroll: { runId } }, select: { employeePayrollId: true } });
      // An approved run cannot legitimately contain committed release artifacts:
      // the state and artifacts are written atomically. Historical partial release
      // evidence must be reconciled, never silently adopted.
      const existingPostings = await tx.loanLedgerEntry.count({where:{refType:"PAYROLL_RUN",refId:runId}});
      if(existingSlips.length || existingPostings)
        throw new ConflictException({code:"RELEASE_ARTIFACT_REVIEW",message:"Unexpected existing release artifacts require reconciliation."});
      const missing = lines;
      let slips = 0; let loanPosts = 0;
      for (let i = 0; i < missing.length; i += 200) {
        const batch = missing.slice(i, i + 200);
        const inserted = await tx.payslip.createMany({ data: batch.map(line => ({
          number: runId + "-" + line.id, employeePayrollId: line.id,
        })) });
        slips += inserted.count;
      }
      // Preserve the current single-active-loan business rule. Fail closed for ambiguous
      // or missing loans instead of silently releasing an unmatched deduction.
      const debtLines = lines.filter(line => Number(line.loan) > 0);
      for (let i = 0; i < debtLines.length; i += 200) {
        const batch = debtLines.slice(i, i + 200);
        const loans = await tx.employeeLoan.findMany({ where: { employeeId: { in: batch.map(l => l.employeeId) }, status: "ACTIVE" },include:{ledger:{take:1001,select:{type:true,amount:true,refType:true,refId:true}}} });
        const byEmployee = new Map<string, typeof loans>();
        for (const loan of loans) {
          const matches = byEmployee.get(loan.employeeId) ?? [];
          matches.push(loan);
          byEmployee.set(loan.employeeId, matches);
        }
        const entries = batch.map(line => {
          const matches = byEmployee.get(line.employeeId) ?? [];
          const pinned = line.rulesUsed && typeof line.rulesUsed === "object" && !Array.isArray(line.rulesUsed) ? line.rulesUsed.loanId : null;
          if (matches.length !== 1 || matches[0].id !== pinned || !matches[0].installment.equals(line.loan) || matches[0].balance.lt(line.loan))
            throw new ConflictException({ code: "LOAN_REVIEW_REQUIRED", message: "Payroll loan deduction requires reconciliation before release." });
          if(matches[0].ledger.length>1000||!diagnoseLoan(matches[0].balance,matches[0].status,matches[0].ledger).balanced)
            throw new ConflictException({code:"LOAN_REVIEW_REQUIRED",message:"Loan opening and payment ledger must reconcile before payroll release."});
          return { loanId: matches[0].id, type: "PAYROLL_PAYMENT" as const, amount: line.loan,
            refType: "PAYROLL_RUN", refId: runId, memo: `Amortization — ${run.period.label}`, actorId: actor.sub };
        });
        // Apply the exact posted deduction to the stored outstanding balance in the
        // same transaction. The conditional batch write rejects stale concurrent balances.
        const amounts = entries.map(entry => {
          const loan = loans.find(item => item.id === entry.loanId)!;
          return Prisma.sql`(${entry.loanId}::uuid, ${entry.amount.toString()}::numeric, ${loan.balance.toString()}::numeric)`;
        });
        const applied = await tx.$executeRaw(Prisma.sql`
          UPDATE "EmployeeLoan" AS l
          SET balance = l.balance - v.amount,
              status = CASE WHEN l.balance = v.amount THEN 'PAID'::"LoanStatus" ELSE l.status END
          FROM (VALUES ${Prisma.join(amounts)}) AS v(id, amount, expected)
          WHERE l.id = v.id AND l.status = 'ACTIVE'::"LoanStatus"
            AND l.balance = v.expected AND l.balance >= v.amount AND l.installment = v.amount
        `);
        if(applied !== entries.length) throw new ConflictException({code:"LOAN_REVIEW_REQUIRED",message:"Loan balances changed during release; reconcile before retrying."});
        // Do not silently accept an already-posted ledger entry with unknown provenance.
        const inserted = await tx.loanLedgerEntry.createMany({ data: entries });
        loanPosts += inserted.count;
      }
      for (let i = 0; i < lines.length; i += 500) {
        await tx.attendanceDay.updateMany({
          where: { employeeId: { in: lines.slice(i, i + 500).map(line => line.employeeId) }, date: { gte: run.period.from, lte: run.period.to } },
          data: { finalized: true },
        });
      }
      await tx.payrollRun.update({ where: { id: runId }, data: { log: { push: `Released — ${slips} payslips, ${loanPosts} loan postings` } } });
      const updated = await tx.payrollRun.findUnique({ where: { id: runId } });
      if (!updated) throw new NotFoundException({ code: "NOT_FOUND", message: "Run not found." });
      await writeAudit(tx, {
        actorId: actor.sub, actorName: actor.fullName, action: "payroll.release", entity: "PayrollRun",
        entityId: runId, before: { status: "APPROVED" },
        after: { status: "RELEASED", net: run.net.toString(), payslips: slips, loanPosts },
        requestId: `${Date.now()}`,
      });
      return { updated, slips, loanPosts };
    }, { timeout: 60_000 });
    structuredLog("info", "payroll.released", { runId, payslips: result.slips, loanPosts: result.loanPosts });
    return result.updated;
  }

}

@Controller("payroll")
export class PayrollController {
  constructor(@Inject(PayrollService) private readonly svc: PayrollService, @Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get()
  @RequirePermissions("payroll.read")
  async overview() {
    const periods = await this.prisma.payrollPeriod.findMany({
      include: { runs: { orderBy: [{ createdAt: "desc" }, { id: "asc" }] } }, orderBy: { from: "desc" },
    });
    return {
      periods: periods.map(period => {
        const current = period.runs.find(run => run.status !== "CANCELLED");
        return { ...periodView(period), run: current ? runView(current) : null };
      }),
      runs: periods.flatMap(period => period.runs.map(run => ({ ...runView(run), periodLabel: period.label })))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)),
    };
  }

  @Post("generate")
  @RequirePermissions("payroll.generate")
  generate(@Body("periodId") periodId: string, @CurrentUser() user: AuthUser) { return this.svc.generate(periodId, user).then(runView); }

  /** Self-service: the employee is resolved from the current database identity, never a query parameter. */
  @Get("payslips/mine")
  async mine(@CurrentUser() user: AuthUser) {
    const profile = await this.prisma.userProfile.findUnique({ where: { id: user.sub },
      select: { active: true, employee: { select: { id: true, userId: true } }, employeeUser: { select: { id: true, linkedProfile: { select: { id: true } } } } } });
    if (!profile?.active) return [];
    const direct = profile.employee;
    const reverse = profile.employeeUser;
    if ((direct?.userId && direct.userId !== user.sub) || (reverse?.linkedProfile && reverse.linkedProfile.id !== user.sub) || (direct && reverse && direct.id !== reverse.id))
      throw new ConflictException({ code: "IDENTITY_LINK_REVIEW", message: "Employee identity requires administrator review." });
    const employeeId = direct?.id ?? reverse?.id;
    if (!employeeId) return [];
    const rows = await this.prisma.payslip.findMany({
      where: { payroll: { employeeId, run: { status: "RELEASED" } } },
      orderBy: [{ releasedAt: "desc" }, { id: "asc" }],
      include: { payroll: { include: { earnings: true, deductions: true, attendance: true, run: { include: { period: true } } } } },
    });
    return rows.map(row => ({ id: row.id, number: row.number, employeePayrollId: row.employeePayrollId, employeeId,
      runId: row.payroll.runId, releasedAt: row.releasedAt.toISOString(), periodLabel: row.payroll.run.period.label, ep: lineView(row.payroll) }));
  }

  @Get(":id/reconciliation")
  @RequirePermissions("payroll.read")
  reconciliation(@Param("id") id: string) { return reconcilePayroll(this.prisma, id); }

  @Get(":id")
  @RequirePermissions("payroll.read")
  async run(@Param("id") id: string) {
    const run = await this.prisma.payrollRun.findUnique({
      where: { id },
      include: { period: true, lines: { include: { earnings: true, deductions: true, attendance: true } } },
    });
    if (!run) throw new NotFoundException({ code: "NOT_FOUND", message: "Run not found." });
    const period = periodView(run.period);
    const keys = ["gsis", "philhealth", "pagibig", "wtax"] as const;
    const ruleIds = keys.map(key => {
      const values = new Set(run.lines.map(line => {
        const pinned = line.rulesUsed;
        return pinned && typeof pinned === "object" && !Array.isArray(pinned) && typeof pinned[key] === "string" ? pinned[key] : null;
      }));
      return values.size === 1 ? [...values][0] : null;
    });
    const rules = await this.prisma.governmentContributionRule.findMany({ where: { id: { in: ruleIds.filter((id): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id)) } } });
    const rule = (index: number) => {
      const found = rules.find(r => r.id === ruleIds[index]);
      return found ? {
        id: found.id, schemeId: found.schemeId, effectiveFrom: found.effectiveFrom.toISOString().slice(0, 10),
        employeeBps: found.employeeBps ?? undefined, employerBps: found.employerBps ?? undefined,
        monthlyFloorCents: found.monthlyFloor ? decimalCents(found.monthlyFloor) : undefined,
        monthlyCapCents: found.monthlyCap ? decimalCents(found.monthlyCap) : undefined, note: found.note, demo: found.demo,
      } : null;
    };
    // Historical rules are retrieved by persisted IDs, never re-resolved from today's policy.
    return { run: { ...runView(run), periodLabel: period.label, period },
      rows: run.lines.map(lineView).sort((a, b) => a.snapshot.fullName.localeCompare(b.snapshot.fullName)),
      rulesUsed: { gsis: rule(0), philhealth: rule(1), pagibig: rule(2), wtax: rule(3) }, period };
  }

  @Post(":id/verify")
  @RequirePermissions("payroll.verify")
  verify(@Param("id") id: string, @CurrentUser() u: AuthUser) { return this.svc.verify(id, u).then(runView); }

  @Post(":id/approve")
  @RequirePermissions("payroll.approve")
  approve(@Param("id") id: string, @CurrentUser() u: AuthUser) { return this.svc.approve(id, u).then(runView); }

  @Post(":id/release")
  @RequirePermissions("payroll.release")
  release(@Param("id") id: string, @CurrentUser() u: AuthUser) { return this.svc.release(id, u).then(runView); }

  @Get(":id/bank-file")
  @RequirePermissions("payroll.export")
  async bankFile(@Param("id") id: string, @CurrentUser() u: AuthUser) {
    const run = await this.prisma.payrollRun.findUnique({
      where: { id }, include: { period: true, lines: { orderBy: { id: "asc" }, select: { snapshot: true, net: true } } },
    });
    if (!run) throw new NotFoundException({ code: "NOT_FOUND", message: "Run not found." });
    if (run.status !== "RELEASED") throw new ConflictException({ code: "INVALID_STATE", message: "Only RELEASED runs export." });
    const cell = (value: string) => {
      // Quote delimiters and neutralize spreadsheet formula prefixes in user-originated text.
      const safe = /^[\s\uFEFF]*[=+@-]/.test(value) || /^[\t\r\n]/.test(value) ? "'" + value : value;
      return '"' + safe.replace(/"/g, '""') + '"';
    };
    const rows = run.lines.map(line => {
      const snap = line.snapshot;
      if (!snap || typeof snap !== "object" || Array.isArray(snap)) throw new ConflictException({ code: "SNAPSHOT_REVIEW_REQUIRED", message: "Payroll snapshot requires review." });
      const name = snap.fullName ?? snap.name;
      if (typeof name !== "string" || typeof snap.employeeNo !== "string") throw new ConflictException({ code: "SNAPSHOT_REVIEW_REQUIRED", message: "Payroll snapshot requires review." });
      return [cell(snap.employeeNo), cell(name), line.net.toString()].join(",");
    });
    await writeAudit(this.prisma, {
      actorId: u.sub, actorName: u.fullName, action: "payroll.bank_export", entity: "PayrollRun",
      entityId: id, after: { records: run.lines.length }, requestId: `${Date.now()}`,
    });
    return { filename: `payroll_reconciliation_${id}.csv`, csv: ["Employee No,Name,Net (PHP)", ...rows].join("\r\n") };
  }
}
