import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { computeRun } from "../../../packages/payroll-processing/src/compute-run";

const size = Number(process.env.HRIS_SCALE_SIZE ?? 0);
const mixed=process.env.HRIS_SCALE_MIXED==="1";
const enabled = process.env.HRIS_POSTGRES_TEST === "1" && [100, 500, 1000, 2500, 5000, 10000].includes(size);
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
    const department2=mixed?await prisma.department.create({data:{officeId:office.id,code:key+"-2",name:"Synthetic second department"}}):department;
    const position2=mixed?await prisma.position.create({data:{departmentId:department2.id,code:key+"-2",title:"Synthetic second position",salaryGrade:2}}):position;
    if(mixed){
      const grade=await prisma.salaryGrade.findUniqueOrThrow({where:{scheduleId_grade:{scheduleId:schedule.id,grade:1}}});
      await prisma.salaryStep.create({data:{gradeId:grade.id,step:2,rate:"11234.56"}});
      await prisma.salaryGrade.create({data:{scheduleId:schedule.id,grade:2,steps:{create:[{step:1,rate:"17543.21"},{step:2,rate:"18987.65"}]}}});
    }
    const shift = await prisma.shift.create({ data: { name: key, startMin: 480, endMin: 1020 } });
    for (const code of ["GSIS", "PHILHEALTH", "PAGIBIG", "WTAX"] as const) {
      const scheme = await prisma.governmentContributionScheme.create({ data: { code, name: code } });
      const rule = await prisma.governmentContributionRule.create({ data: { schemeId: scheme.id, effectiveFrom: day("2026-01-01"), employeeBps: mixed && code==="GSIS"?300:0, employerBps: 0, note: "Synthetic only", demo: true } });
      if (code === "WTAX") await prisma.taxBracket.create({ data: { ruleId: rule.id, fromAmt: "0", baseAmt: "0", rateBps: 0 } });
    }
    const employees = Array.from({ length: size }, (_, i) => ({ id: randomUUID(), employeeNo: key + "-" + i, firstName: "Synthetic", lastName: "Employee", email: key + "-" + i + "@example.test",
      departmentId: mixed&&i%2===1?department2.id:department.id, positionId:mixed&&i%2===1?position2.id:position.id, scheduleId: schedule.id, shiftId: shift.id, salaryGrade: mixed&&i%2===1?2:1, salaryStep: mixed&&i%4>=2?2:1, hiredAt: day("2026-01-01"), gender: "X" }));
    const allowance = await prisma.allowanceType.create({ data: { code: key, name: "Synthetic allowance", monthly: "500" } });
    const loanType = await prisma.loanType.create({ data: { code: key, name: "Synthetic loan", maxAmount: "5000", maxTermMonths: 12 } });
    const actorId = randomUUID();
    for (let i = 0; i < size; i += 100) {
      const batch = employees.slice(i, i+100);
      await prisma.employee.createMany({ data: batch });
      const attendance = batch.flatMap(e => Array.from({ length: 20 }, (_, d) => ({
        employeeId: e.id, date: new Date(Date.UTC(2026, 10, d + 1)),
        status: d === 4 ? "LATE" as const : d === 9 ? "ABSENT" as const : "ON_TIME" as const,
        totalMin: d === 9 ? 0 : d === 4 ? 465 : 480, lateMin: d === 4 ? 15 : 0, otMin: d === 12 ? 60 : 0,
      })));
      for (let j = 0; j < attendance.length; j += 500) await prisma.attendanceDay.createMany({ data: attendance.slice(j, j + 500) });
      await prisma.employeeAllowance.createMany({ data: batch.filter((_, j) => j % 2 === 0).map(e => ({
        employeeId: e.id, allowanceTypeId: allowance.id, monthly: "500", effectiveFrom: day("2026-01-01"), grantedBy: actorId,
      })) });
      if(mixed){
        await prisma.employeeCompensation.createMany({data:batch.map(e=>({employeeId:e.id,scheduleId:e.scheduleId,salaryGrade:e.salaryGrade,salaryStep:e.salaryStep,monthlyRate:e.salaryGrade===1?(e.salaryStep===1?"10000":"11234.56"):(e.salaryStep===1?"17543.21":"18987.65"),effectiveFrom:day("2026-01-01"),changedBy:actorId}))});
        await prisma.employeeAllowance.createMany({data:batch.filter((_,j)=>j%2===1).flatMap(e=>[{employeeId:e.id,allowanceTypeId:allowance.id,monthly:"9999",effectiveFrom:day("2026-01-01"),effectiveTo:day("2026-10-31"),grantedBy:actorId},{employeeId:e.id,allowanceTypeId:allowance.id,monthly:"9999",effectiveFrom:day("2026-12-01"),grantedBy:actorId}])});
      }
      const loans=batch.filter((_, j) => j % 5 === 0).map(e => ({
        id:randomUUID(),
        employeeId: e.id, loanTypeId: loanType.id, refNo: e.employeeNo, appliedAmount: "1000", balance: "1000",
        installment: "100", termMonths: 10, status: "ACTIVE" as const,
      }));
      await prisma.employeeLoan.createMany({data:loans});
      await prisma.loanLedgerEntry.createMany({data:loans.map(l=>({loanId:l.id,type:"DISBURSEMENT",amount:"1000",refType:"SYSTEM",refId:randomUUID(),memo:"Synthetic opening",actorId}))});
    }
    const period = await prisma.payrollPeriod.create({ data: { label: key, from: day("2026-11-01"), to: day("2026-11-30"), cutoff: day("2026-11-30") } });
    const run = await prisma.payrollRun.create({ data: { periodId: period.id, status: "QUEUED", idempotencyKey: "run:" + period.id, log: [],createdBy:actorId } });
    if(mixed){
      const overlap=await prisma.employeeCompensation.create({data:{employeeId:employees[0].id,scheduleId:schedule.id,salaryGrade:1,salaryStep:1,monthlyRate:"10000",effectiveFrom:day("2026-11-15"),changedBy:actorId}});
      await expect(computeRun(prisma,run.id)).rejects.toThrow(/compensation history/);
      expect((await prisma.payrollRun.findUniqueOrThrow({where:{id:run.id}})).status).toBe("QUEUED");
      expect(await prisma.employeePayroll.count({where:{runId:run.id}})).toBe(0);
      await prisma.employeeCompensation.delete({where:{id:overlap.id}});
    }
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
    if(mixed){
      const rows=await prisma.employeePayroll.findMany({where:{runId:run.id},select:{employeeId:true,basic:true,gross:true,gsis:true,totalDeduct:true,net:true,loan:true,rulesUsed:true}});
      const indexed=new Map(rows.map(row=>[row.employeeId,row]));
      const round=(n:bigint,d:bigint)=>(n+d/2n)/d;
      const money=(n:bigint)=>String(n/100n)+"."+String(n%100n).padStart(2,"0");
      for(let i=0;i<employees.length;i++){
        const row=indexed.get(employees[i].id)!;
        const basic=[1000000n,1754321n,1123456n,1898765n][i%4];
        const daily=round(basic,22n),ot=round(daily*5n,32n),late=round(daily,32n);
        const gross=basic+(i%2===0?50000n:0n)+ot-late,gsis=round(basic*3n,100n),loan=i%5===0?10000n:0n;
        expect(row.basic.toFixed(2)).toBe(money(basic));expect(row.gross.toFixed(2)).toBe(money(gross));expect(row.gsis.toFixed(2)).toBe(money(gsis));expect(row.loan.toFixed(2)).toBe(money(loan));expect(row.totalDeduct.toFixed(2)).toBe(money(gsis+loan));expect(row.net.toFixed(2)).toBe(money(gross-gsis-loan));
        expect(row.rulesUsed).toMatchObject({salaryRateCents:Number(basic),compensationId:expect.any(String)});
      }
    }
    // Structural budget, not a claim about hosted latency.
    expect(computeQueries).toBeLessThan(100 + Math.ceil(size / 100) * 20);
    const ids = await prisma.employeePayroll.findMany({ where: { runId: run.id }, select: { id: true }, orderBy: { id: "asc" } });
    await computeRun(prisma, run.id);
    expect(await prisma.employeePayroll.findMany({ where: { runId: run.id }, select: { id: true }, orderBy: { id: "asc" } })).toEqual(ids);
    expect(await prisma.payrollAttendanceSnapshot.count({ where: { payroll: { runId: run.id }, present: 19, absent: 1, lateDays: 1, otMin: 60 } })).toBe(size);
    const { PayrollService } = await import("./payroll");
    const service = Object.create(PayrollService.prototype) as InstanceType<typeof PayrollService>;
    Object.defineProperty(service, "prisma", { value: prisma });
    const actor = { sub: actorId, email: "synthetic@example.test", fullName: "Synthetic Officer", roleCodes: [], permissions: new Set(["payroll.verify", "payroll.approve", "payroll.release"]) };
    const verifier={...actor,sub:randomUUID()},approver={...actor,sub:randomUUID()};
    const previous=process.env.HRIS_PAYROLL_REQUIRE_SEPARATION;
    process.env.HRIS_PAYROLL_REQUIRE_SEPARATION="1";
    try{
      await expect(service.verify(run.id,actor)).rejects.toMatchObject({response:{code:"SEGREGATION_REQUIRED"}});
      await service.verify(run.id,verifier);
      await service.approve(run.id,approver);
    }finally{
      if(previous===undefined)delete process.env.HRIS_PAYROLL_REQUIRE_SEPARATION;else process.env.HRIS_PAYROLL_REQUIRE_SEPARATION=previous;
    }
    const beforeRelease = queries;
    const releaseStarted = performance.now();
    process.env.HRIS_PAYROLL_REQUIRE_SEPARATION="1";
    try{await service.release(run.id,{...actor,sub:randomUUID()});}
    finally{if(previous===undefined)delete process.env.HRIS_PAYROLL_REQUIRE_SEPARATION;else process.env.HRIS_PAYROLL_REQUIRE_SEPARATION=previous;}
    const releaseMs = Math.round(performance.now() - releaseStarted);
    const releaseQueries = queries - beforeRelease;
    expect(await prisma.payslip.count({ where: { payroll: { runId: run.id } } })).toBe(size);
    expect(await prisma.loanLedgerEntry.count({ where: { refId: run.id, type:"PAYROLL_PAYMENT" } })).toBe(size / 5);
    expect(await prisma.employeeLoan.count({where:{balance:"900",status:"ACTIVE"}})).toBe(size/5);
    expect(await prisma.attendanceDay.count({ where: { finalized: true } })).toBe(size * 20);
    expect(await prisma.auditLog.count({ where: { entityId: run.id, action: "payroll.release" } })).toBe(1);
    expect(releaseQueries).toBeLessThan(50 + Math.ceil(size / 100) * 10);
    console.log(JSON.stringify({ benchmark: "synthetic-payroll-lifecycle", mixed, employees: size, attendanceRows: size * 20, elapsedMs, computeQueries, releaseMs, releaseQueries }));
  }, 240_000);
});
