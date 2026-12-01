/**
 * Shared payroll-run computation — the single code path used by BOTH the
 * NestJS API slice and the BullMQ worker, so their behavior can never drift.
 * Pure orchestration over @gov-hris/contracts (pure engine) + Prisma.
 *
 * Safety properties:
 *  - only QUEUED runs can be claimed; later states cannot be overwritten
 *  - claim, snapshot replacement and completion commit atomically
 *  - effective-dated rule resolution pinned to the period end date
 *  - stores resolved rule ids in EmployeePayroll.rulesUsed (reproducibility)
 *  - money handled as integer centavos; Decimal only at the Prisma boundary
 */
import type { PrismaClient, Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { computePayroll, resolveEffectiveRule } from "@gov-hris/contracts";
import { validateContribution, validateTaxBrackets, validatePeriodRuleVersions, productionPayrollEnabled } from "./policy-guard";
import { capturePolicyEvidence } from "./governance";

const cents = (d: { toString(): string }) => {
  const m=/^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(d.toString());
  if(!m)throw new Error("Invalid monetary decimal");
  const n=(BigInt(m[2])*100n+BigInt((m[3]??"").padEnd(2,"0")))*(m[1]?-1n:1n);
  if(n>BigInt(Number.MAX_SAFE_INTEGER)||n<BigInt(Number.MIN_SAFE_INTEGER))throw new Error("Unsafe monetary amount");
  return Number(n);
};
const phpOf = (c: number) => {
  if(!Number.isSafeInteger(c))throw new Error("Unsafe payroll total");
  const n=BigInt(c),a=n<0n?-n:n;
  return (n<0n?"-":"")+(a/100n).toString()+"."+(a%100n).toString().padStart(2,"0");
};

export async function computeRun(prisma: PrismaClient, runId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const claim = await tx.payrollRun.updateMany({
      where: { id: runId, status: "QUEUED" },
      data: { status: "COMPUTING", progress: 5, error: null },
    });
    if (claim.count !== 1) return; // duplicate or stale delivery; never reopen a finished run
    const run = await tx.payrollRun.findUniqueOrThrow({ where: { id: runId }, include: { period: true } });

    if(!productionPayrollEnabled(process.env))throw new Error("Production payroll policy approval required");
    if(run.period.closed||run.period.from>run.period.to)throw new Error("Closed or invalid payroll period");
    const asOf = run.period.to.toISOString().slice(0, 10);
    const rules = await tx.governmentContributionRule.findMany({
      where: { effectiveFrom: { lte: run.period.to } },
      include: { taxBrackets: true, scheme: true },
    });
    const pick = (code: string) => {
      const applicable=rules.filter(r=>r.scheme.code===code).sort((a,b)=>b.effectiveFrom.getTime()-a.effectiveFrom.getTime());
      validatePeriodRuleVersions(applicable,run.period.from,run.period.to);
      if(applicable.length>1&&applicable[0].effectiveFrom.getTime()===applicable[1].effectiveFrom.getTime())throw new Error("Ambiguous effective contribution rule");
      return resolveEffectiveRule(
        rules
          .filter((r) => r.scheme.code === code)
          .map((r) => ({
            id: r.id, schemeId: r.schemeId, effectiveFrom: r.effectiveFrom.toISOString().slice(0, 10),
            employeeBps: r.employeeBps ?? undefined, employerBps: r.employerBps ?? undefined,
            monthlyCapCents: r.monthlyCap ? cents(r.monthlyCap) : undefined,
            monthlyFloorCents: r.monthlyFloor ? cents(r.monthlyFloor) : undefined,
            note: r.note, demo: r.demo,
          })),
        asOf,
      );
    };
    const gsis = pick("GSIS"); const ph = pick("PHILHEALTH"); const pi = pick("PAGIBIG"); const wtax = pick("WTAX");
    if (!gsis || !ph || !pi || !wtax) throw new Error(`No effective government rules for period ending ${asOf} — publish rule versions first.`);
    for(const rule of [gsis,ph,pi])validateContribution(rule);
    validateContribution(wtax,true);
    if(process.env.NODE_ENV==="production"&&[gsis,ph,pi,wtax].some(rule=>rule.demo))throw new Error("Demo contribution rules cannot compute production payroll");
    const brackets = rules.find((r) => r.id === wtax.id)!.taxBrackets.map((b) => ({
      id: b.id, ruleId: b.ruleId, fromCents: cents(b.fromAmt), toCents: b.toAmt ? cents(b.toAmt) : null,
      baseCents: cents(b.baseAmt), rateBps: b.rateBps,
    }));

    validateTaxBrackets(brackets);
    const policyEvidence=capturePolicyEvidence({periodFrom:run.period.from.toISOString().slice(0,10),periodTo:asOf,rules:[gsis,ph,pi,wtax],taxBrackets:[...brackets].sort((a,b)=>a.fromCents-b.fromCents)});
    const employees = await tx.employee.findMany({
      where: { status: "ACTIVE" },
      include: {
        position: true, department: true, schedule: true,
        attendanceDays: { where: { date: { gte: run.period.from, lte: run.period.to } } },
        allowances: { where: { active: true, effectiveFrom:{lte:run.period.to}, OR:[{effectiveTo:null},{effectiveTo:{gte:run.period.from}}] }, include: { allowanceType: true } },
        compensationHistory:{where:{effectiveFrom:{lte:run.period.to},OR:[{effectiveTo:null},{effectiveTo:{gte:run.period.from}}]}},
        loans: { where: { status: "ACTIVE" }, orderBy: { id: "asc" }, take: 2 },
      },
    });

    // Fetch each distinct salary schedule/grade once; avoid one lookup per employee.
    const keys = new Map(employees.map(e => [e.scheduleId + ":" + e.salaryGrade, { scheduleId: e.scheduleId, grade: e.salaryGrade }]));
    const grades = new Map<string, number>();
    const gradeKeys = [...keys.values()];
    for (let offset = 0; offset < gradeKeys.length; offset += 200) {
      const found = await tx.salaryGrade.findMany({
        where: { OR: gradeKeys.slice(offset, offset + 200) }, include: { steps: true },
      });
      for (const grade of found) {
        for(const step of grade.steps)grades.set(grade.scheduleId+":"+grade.grade+":"+step.step,cents(step.rate));
      }
    }
    let gross = 0; let deduct = 0; let net = 0;
    const lines: Prisma.EmployeePayrollCreateManyInput[] = [];
    const earnings: Prisma.PayrollEarningCreateManyInput[] = [];
    const deductions: Prisma.PayrollDeductionCreateManyInput[] = [];
    const attendance: Prisma.PayrollAttendanceSnapshotCreateManyInput[] = [];
    async function flush() {
      if (!lines.length) return;
      await tx.employeePayroll.createMany({ data: lines });
      for (let i = 0; i < earnings.length; i += 500) await tx.payrollEarning.createMany({ data: earnings.slice(i, i + 500) });
      for (let i = 0; i < deductions.length; i += 500) await tx.payrollDeduction.createMany({ data: deductions.slice(i, i + 500) });
      await tx.payrollAttendanceSnapshot.createMany({ data: attendance });
      lines.length = earnings.length = deductions.length = attendance.length = 0;
    }
    // Existing queued snapshots may contain dependent rows from older attempts.
    // Payslips are deliberately not deleted: their restrictive FK protects released evidence.
    const oldLines = await tx.employeePayroll.findMany({ where: { runId }, select: { id: true } });
    const oldIds = oldLines.map(line => line.id);
    if (oldIds.length) {
      const where = { employeePayrollId: { in: oldIds } };
      await tx.payrollEarning.deleteMany({ where });
      await tx.payrollDeduction.deleteMany({ where });
      await tx.payrollAttendanceSnapshot.deleteMany({ where });
      await tx.employeePayroll.deleteMany({ where: { runId } });
    }
    for (const e of employees) {
      const history=e.compensationHistory;
      if(history.length>1)throw new Error("Overlapping or mid-period compensation history requires review");
      const h=history[0];
      if(h&&(h.effectiveFrom>run.period.from||(h.effectiveTo&&h.effectiveTo<run.period.to)))throw new Error("Partial-period compensation requires review");
      if(h&&(h.scheduleId!==e.scheduleId||h.salaryGrade!==e.salaryGrade||h.salaryStep!==e.salaryStep))throw new Error("Historical compensation differs from current assignment; review required");
      if(e.schedule.effectiveFrom>run.period.from)throw new Error("Salary schedule not effective for entire period");
      const rate=grades.get(e.scheduleId+":"+e.salaryGrade+":"+e.salaryStep);
      if(rate===undefined||rate<=0)throw new Error("Missing or invalid exact salary step rate");
      if(h&&cents(h.monthlyRate)!==rate)throw new Error("Compensation rate conflicts with salary schedule");
      const allowanceTypes=new Set<string>();
      for(const a of e.allowances){
        if(a.effectiveFrom>run.period.from||(a.effectiveTo&&a.effectiveTo<run.period.to)||allowanceTypes.has(a.allowanceTypeId)||cents(a.monthly)<0)
          throw new Error("Partial-period or ambiguous allowance requires review");
        allowanceTypes.add(a.allowanceTypeId);
      }
      const att = e.attendanceDays;
      if(att.some(a=>[a.totalMin,a.lateMin,a.undertimeMin,a.otMin].some(n=>!Number.isSafeInteger(n)||n<0||n>1440)))
        throw new Error("Invalid attendance minutes require review");
      const snap = {
        present: att.filter((a) => ["ON_TIME", "LATE", "UNDERTIME", "LATE_AND_UNDERTIME", "OFFICIAL_BUSINESS"].includes(a.status)).length,
        lateDays: att.filter((a) => a.lateMin > 0).length,
        absent: att.filter((a) => a.status === "ABSENT").length,
        otMin: att.reduce((s, a) => s + a.otMin, 0),
        lateMin: att.reduce((s, a) => s + a.lateMin, 0),
        utMin: att.reduce((s, a) => s + a.undertimeMin, 0),
      };
      if (e.loans.length > 1) throw new Error("Multiple active loans require payroll reconciliation");
      if (e.loans[0] && (e.loans[0].installment.lte(0) || e.loans[0].balance.lt(e.loans[0].installment))) throw new Error("Loan balance or final installment requires reconciliation");
      const res = computePayroll({
        monthlyBasicCents: rate,
        allowanceLines: e.allowances.map((a) => ({ label: a.allowanceType.name, cents: cents(a.monthly) })),
        otMin: snap.otMin, lateMin: snap.lateMin, utMin: snap.utMin,
        gsisRule: gsis, philhealthRule: ph, pagibigRule: pi, taxBrackets: brackets,
        loanInstallmentCents: e.loans[0] ? cents(e.loans[0].installment) : 0,
        attendanceSnapshot: snap,
      });
      if([res.grossCents,res.totalDeductCents,res.netCents,res.loanCents].some(n=>!Number.isSafeInteger(n)||n<0) ||
        BigInt(res.grossCents)-BigInt(res.totalDeductCents)!==BigInt(res.netCents))
        throw new Error("Invalid payroll result requires review");
      if(e.loans[0]&&res.loanCents!==cents(e.loans[0].installment))
        throw new Error("Partial payroll loan deduction requires review");
      gross += res.grossCents; deduct += res.totalDeductCents; net += res.netCents;
      const lineId = randomUUID();
      lines.push({
          id: lineId, runId, employeeId: e.id,
          snapshot: {
            name: `${e.firstName} ${e.lastName}`, position: e.position.title, department: e.department.name,
            grade: e.salaryGrade, step: e.salaryStep, schedule: e.schedule.name, employeeNo: e.employeeNo,
          },
          basic: phpOf(res.basicCents), ot: phpOf(res.otCents), lateDeduct: phpOf(res.lateDeductCents), gross: phpOf(res.grossCents),
          gsis: phpOf(res.gsisCents), philhealth: phpOf(res.philhealthCents), pagibig: phpOf(res.pagibigCents), wtax: phpOf(res.wtaxCents),
          loan: phpOf(res.loanCents), totalDeduct: phpOf(res.totalDeductCents), net: phpOf(res.netCents),
          rulesUsed: { gsis: gsis.id, philhealth: ph.id, pagibig: pi.id, wtax: wtax.id, asOf, salaryRateCents:rate, compensationId:h?.id??null, allowanceIds:e.allowances.map(a=>a.id), loanId: e.loans[0]?.id ?? null },
      });
      earnings.push(...res.earningLines.map(l => ({ employeePayrollId: lineId, label: l.label, amount: phpOf(l.cents) })));
      deductions.push(...res.deductionLines.map(l => ({ employeePayrollId: lineId, label: l.label, amount: phpOf(l.cents) })));
      attendance.push({ employeePayrollId: lineId, ...snap });
      if (lines.length >= 100) await flush();
    }
    await flush();
    await tx.payrollRun.update({
      where: { id: runId },
      data: {
        status: "COMPUTED", progress: 100, employeeCount: employees.length, policyEvidence,
        gross: phpOf(gross), deductions: phpOf(deduct), net: phpOf(net),
        stage: "Computed", log: { push: "Computed and persisted as snapshots" },
      },
    });
  }, { timeout: 60_000 });
}
