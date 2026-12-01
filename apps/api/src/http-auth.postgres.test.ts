import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { createRequire } from "node:module";
const exec = promisify(execFile);
import type { INestApplication } from "@nestjs/common";
import type { PrismaClient } from "@prisma/client";
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";

const enabled = process.env.HRIS_HTTP_TEST === "1";
const day = (s: string) => new Date(s + "T00:00:00Z");
let api: INestApplication | undefined;
let jwks: Server | undefined;
let db: PrismaClient;
let base = "", issuer = "";
let key: KeyLike;
let owner = "", other = "", officer = "", runId = "", ownerLine = "", otherLine = "", roleId = "", grantId = "";
let ownerSlip = "", otherSlip = "", ownerNumber = "", otherNumber = "";
let storageCalls = 0;
const uploaded = new Map<string, Buffer>();

async function token(sub: string, options: { iss?: string; aud?: string; exp?: number; omitExpiry?: boolean } = {}) {
  const jwt = new SignJWT({ email: "fictional@example.test", user_metadata: { role: "SYSTEM_ADMIN" } })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" }).setSubject(sub)
    .setIssuer(options.iss ?? issuer).setAudience(options.aud ?? "authenticated").setIssuedAt();
  if (!options.omitExpiry) jwt.setExpirationTime(options.exp ?? Math.floor(Date.now() / 1000) + 600);
  return jwt.sign(key);
}
async function request<T = unknown>(path: string, access?: string, method = "GET", body?: unknown) {
  const response = await fetch(base + path, { method, headers: { ...(access ? { Authorization: "Bearer " + access } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: (response.status === 204 ? undefined : await response.json()) as T, correlation: response.headers.get("x-correlation-id") };
}

describe.skipIf(!enabled)("signed JWT through real NestJS HTTP and PostgreSQL", () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/hris_ci" || process.env.DIRECT_URL !== process.env.DATABASE_URL ||
        process.env.REDIS_URL !== "redis://127.0.0.1:6379") throw new Error("Disposable loopback database and Redis required");
    const pair = await generateKeyPair("RS256");
    key = pair.privateKey;
    const publicJwk = { ...await exportJWK(pair.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
    jwks = createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.headers.origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(req.headers.origin)) res.setHeader("access-control-allow-origin", req.headers.origin);
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      res.setHeader("access-control-allow-headers", "authorization, apikey, content-type, x-client-info, x-supabase-api-version");
      if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
      if (req.method === "POST" && req.url?.startsWith("/auth/v1/token?grant_type=password")) {
        try {
          let raw = ""; for await (const part of req) raw += part;
          const body = JSON.parse(raw);
          const sub = body.email === "owner@example.test" ? owner : body.email === "other@example.test" ? other : "";
          if (!sub || body.password !== "synthetic-ci-only") { res.statusCode = 400; res.end(JSON.stringify({message:"Invalid fixture credentials"})); return; }
          res.end(JSON.stringify({ access_token: await token(sub), token_type: "bearer", expires_in: 600, expires_at: Math.floor(Date.now()/1000)+600,
            refresh_token: "synthetic-refresh-" + sub, user: { id: sub, aud: "authenticated", role: "authenticated", email: body.email, app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), identities: [] } }));
        } catch { res.statusCode = 400; res.end("{}"); }
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/auth/v1/logout")) { res.statusCode = 204; res.end(); return; }
      if (req.url === "/auth/v1/.well-known/jwks.json") { res.end(JSON.stringify({ keys: [publicJwk] })); return; }
      if (req.method === "POST" && req.url?.startsWith("/storage/v1/object/sign/hris-private/")) {
        storageCalls++;
        res.end(JSON.stringify({ signedURL: "/object/sign/hris-private/fixture?token=synthetic" })); return;
      }
      if (req.method === "POST" && req.url?.startsWith("/storage/v1/object/hris-private/")) {
        const objectPath = decodeURIComponent(req.url.slice("/storage/v1/object/hris-private/".length));
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 8_000_000) { res.statusCode=413; res.end("{}"); return; } chunks.push(Buffer.from(chunk)); }
        if (uploaded.has(objectPath)) { res.statusCode=409; res.end("{}"); return; }
        uploaded.set(objectPath, Buffer.concat(chunks));
        res.end(JSON.stringify({ Key: "hris-private/" + objectPath, Id: randomUUID() })); return;
      }
      res.statusCode = 404; res.end("{}");
    });
    await new Promise<void>(resolve => jwks!.listen(0, "127.0.0.1", resolve));
    const addr = jwks.address();
    if (!addr || typeof addr === "string") throw Error("No fixture server address");
    const origin = "http://127.0.0.1:" + addr.port;
    issuer = origin + "/auth/v1";
    process.env.SUPABASE_URL = origin;
    process.env.SUPABASE_JWKS_URL = issuer + "/.well-known/jwks.json";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "synthetic-ci-only";

    const { NestFactory } = await import("@nestjs/core");
    const { AppModule } = await import("./app.module");
    const { PrismaService } = await import("./platform");
    api = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    api.setGlobalPrefix("api/v1");
    api.enableCors({ origin: /^http:\/\/127\.0\.0\.1:\d+$/ });
    await api.listen(0, "127.0.0.1");
    base = await api.getUrl() + "/api/v1";
    db = api.get(PrismaService);
    const tag = randomUUID();
    const agency = await db.agency.create({ data: { code: tag, name: "Fixture" } });
    const office = await db.office.create({ data: { agencyId: agency.id, code: tag, name: "Fixture" } });
    const dept = await db.department.create({ data: { officeId: office.id, code: tag, name: "Fixture" } });
    const position = await db.position.create({ data: { departmentId: dept.id, code: tag, title: "Fixture", salaryGrade: 1 } });
    const schedule = await db.salarySchedule.create({ data: { name: tag, effectiveFrom: day("2026-01-01") } });
    const shift = await db.shift.create({ data: { name: tag, startMin: 480, endMin: 1020 } });
    const period = await db.payrollPeriod.create({ data: { label: tag, from: day("2026-11-01"), to: day("2026-11-30"), cutoff: day("2026-11-30") } });
    const run = await db.payrollRun.create({ data: { periodId: period.id, status: "RELEASED", idempotencyKey: tag, log: [], gross: "2000", net: "2000", employeeCount: 2 } });
    runId = run.id;
    const employeeRole = await db.role.create({ data: { code: "EMPLOYEE", description: "Fixture" } });
    const payrollRole = await db.role.create({ data: { code: "PAYROLL_OFFICER", description: "Fixture" } });
    roleId = payrollRole.id;
    for (const code of ["payroll.read", "reports.view", "employees.read"]) {
      const permission = await db.permission.create({ data: { code, description: "Fixture" } });
      const grant = await db.rolePermission.create({ data: { roleId, permissionId: permission.id } });
      if (code === "payroll.read") grantId = grant.id;
    }
    for (const label of ["owner", "other"]) {
      const employee = await db.employee.create({ data: { employeeNo: tag + label, firstName: "Synthetic", lastName: label, email: label + "@example.test", departmentId: dept.id, positionId: position.id, scheduleId: schedule.id, shiftId: shift.id, salaryGrade: 1, salaryStep: 1, hiredAt: day("2026-01-01"), gender: "X" } });
      const profile = await db.userProfile.create({ data: { id: randomUUID(), email: label + "@example.test", fullName: label, employeeId: employee.id, roles: { create: { roleId: employeeRole.id } } } });
      const line = await db.employeePayroll.create({ data: { employeeId: employee.id, runId, snapshot: { name: "Synthetic " + label, position: "Fixture", department: "Fixture", grade: 1, step: 1, schedule: "Fixture", employeeNo: employee.employeeNo }, basic: "1000", gross: "1000", gsis: "0", philhealth: "0", pagibig: "0", wtax: "0", totalDeduct: "0", net: "1000", rulesUsed: {}, attendance: { create: { present: 20, lateDays: 0, absent: 0, otMin: 0, lateMin: 0, utMin: 0 } } } });
      const slip = await db.payslip.create({ data: { number: tag + label, employeePayrollId: line.id } });
      if (label === "owner") { owner = profile.id; ownerLine = line.id; ownerSlip = slip.id; ownerNumber = slip.number; } else { other = profile.id; otherLine = line.id; otherSlip = slip.id; otherNumber = slip.number; }
    }
    officer = randomUUID();
    await db.userProfile.create({ data: { id: officer, email: "officer@example.test", fullName: "Officer", roles: { create: { roleId } } } });
  }, 60_000);
  afterAll(async () => {
    await api?.close();
    if (jwks) { jwks.closeAllConnections(); await new Promise<void>(resolve => jwks!.close(() => resolve())); }
  });

  it("rejects anonymous, expired, wrong issuer, wrong audience and missing-expiry tokens", async () => {
    expect((await request("/payroll")).status).toBe(401);
    for (const opts of [{ iss: issuer + "/wrong" }, { aud: "anon" }, { exp: 1 }, { omitExpiry: true }])
      expect((await request("/payroll", await token(officer, opts))).status).toBe(401);
  });
  it("ignores user-editable role metadata and returns only database-granted capabilities", async () => {
    const access = await token(owner);
    const response = await request("/auth/me", access);
    expect(response.status).toBe(200);
    expect(response.data).toMatchObject({ id: owner, role: "EMPLOYEE", permissions: [] });
    expect(response.data).not.toHaveProperty("password");
    expect(response.correlation).toBeTruthy();
    expect((await request("/payroll", access)).status).toBe(403);
  });
  it("rejects an already issued access token after an HRIS security cutoff",async()=>{
    const access=await token(owner);
    expect((await request("/auth/me",access)).status).toBe(200);
    await db.userProfile.update({where:{id:owner},data:{tokensValidAfter:new Date()}});
    try{expect((await request("/auth/me",access)).status).toBe(401);}
    finally{await db.userProfile.update({where:{id:owner},data:{tokensValidAfter:null}});}
  });
  it("returns exactly the released payslips belonging to the current employee", async () => {
    const a = await request<{id: string; ep: {netCents: number}}[]>("/payroll/payslips/mine?employeeId=" + other, await token(owner));
    const b = await request<{id: string; ep: {netCents: number}}[]>("/payroll/payslips/mine?employeeId=" + owner, await token(other));
    expect(a.status).toBe(200); expect(b.status).toBe(200);
    expect(a.data.map((p: { id: string }) => p.id)).toEqual([ownerSlip]);
    expect(b.data.map((p: { id: string }) => p.id)).toEqual([otherSlip]);
    expect(a.data[0].ep.netCents).toBe(100000);
    expect(JSON.stringify(a.data)).not.toContain(otherLine);
  });
  it("serializes payroll detail and revokes a held JWT's read permission immediately", async () => {
    const access = await token(officer);
    const overview = await request<{runs: {netCents: number}[]}>("/payroll", access);
    expect(overview.status).toBe(200);
    expect(overview.data.runs[0].netCents).toBe(200000);
    const detail = await request<{rows: {id: string}[]}>("/payroll/" + runId, access);
    expect(detail.status).toBe(200);
    expect(detail.data.rows.map((r: { id: string }) => r.id).sort()).toEqual([ownerLine, otherLine].sort());
    const clean = await request<{balanced: boolean; discrepancies: string[]}>("/payroll/" + runId + "/reconciliation", access);
    expect(clean.status).toBe(200); expect(clean.data.balanced).toBe(true);
    // Equal and opposite corruption preserves run totals but must not pass reconciliation.
    await db.employeePayroll.update({where:{id:ownerLine},data:{net:"999"}});
    await db.employeePayroll.update({where:{id:otherLine},data:{net:"1001"}});
    try {
      const offset=await request<{balanced:boolean;discrepancies:string[];counts:{lineIdentityErrors:number}}>("/payroll/"+runId+"/reconciliation",access);
      expect(offset.status).toBe(200);expect(offset.data.balanced).toBe(false);
      expect(offset.data.discrepancies).toContain("LINE_NET_IDENTITY");
      expect(offset.data.discrepancies).not.toContain("RUN_TOTALS");
      expect(offset.data.counts.lineIdentityErrors).toBe(2);
    } finally {
      await db.employeePayroll.update({where:{id:ownerLine},data:{net:"1000"}});
      await db.employeePayroll.update({where:{id:otherLine},data:{net:"1000"}});
    }
    await db.employeePayroll.update({ where: { id: ownerLine }, data: { net: "999" } });
    const mismatch = await request<{balanced: boolean; discrepancies: string[]}>("/payroll/" + runId + "/reconciliation", access);
    expect(mismatch.data.balanced).toBe(false); expect(mismatch.data.discrepancies).toContain("RUN_TOTALS");
    expect(mismatch.data.discrepancies).toContain("NET_IDENTITY");
    await db.employeePayroll.update({ where: { id: ownerLine }, data: { net: "1000" } });
    await db.rolePermission.delete({ where: { id: grantId } });
    expect((await request("/payroll", access)).status).toBe(403);
    expect((await request("/payroll/" + runId + "/reconciliation", access)).status).toBe(403);
    expect((await request<{permissions: string[]}>("/auth/me", access)).data.permissions).not.toContain("payroll.read");
  });
  it("scopes notification listing, counts and acknowledgements to the signed-in account", async () => {
    const first = await db.notification.create({data:{userId:owner,type:"SYSTEM",title:"Owner only",body:"Synthetic",link:"https://external.example.test"}});
    const second = await db.notification.create({data:{userId:other,type:"SYSTEM",title:"Other only",body:"Synthetic",link:"/payslips"}});
    const a = await token(owner);
    const b = await token(other);
    const listing = await request<{id:string;link?:string}[]>("/notifications",a);
    expect(listing.data.map(n=>n.id)).toEqual([first.id]); expect(listing.data[0].link).toBeUndefined();
    expect((await request<number>("/notifications/unread-count",a)).data).toBe(1);
    expect((await request("/notifications/"+second.id+"/read",a,"POST")).status).toBe(404);
    expect((await request("/notifications/"+first.id+"/read",a,"POST")).status).toBe(204);
    expect((await request("/notifications/"+first.id+"/read",a,"POST")).status).toBe(204);
    expect((await request<number>("/notifications/unread-count",a)).data).toBe(0);
    expect((await request<number>("/notifications/unread-count",b)).data).toBe(1);
    expect((await request("/notifications/read-all",b,"POST")).status).toBe(204);
    expect((await request<number>("/notifications/unread-count",b)).data).toBe(0);
  });
  it("enforces employee directory scope, bounded pagination, and minimal disclosure", async () => {
    const a = await token(owner), admin = await token(officer);
    expect((await request("/directory",a)).status).toBe(403);
    const global = await request<{rows:{id:string}[];total:number}>("/directory?pageSize=1",admin);
    expect(global.status).toBe(200); expect(global.data.total).toBe(2); expect(global.data.rows).toHaveLength(1);
    for (const field of ["email","bankAccountEnc","tin","birthDate","salaryGrade","address"]) expect(global.data.rows[0]).not.toHaveProperty(field);
    expect((await request("/directory?pageSize=101",admin)).status).toBe(400);
    expect((await request("/directory?status=unknown",admin)).status).toBe(400);
    const permission = await db.permission.findUniqueOrThrow({where:{code:"employees.read"}});
    const supervisor = await db.role.create({data:{code:"SUPERVISOR",description:"Fixture",rolePerms:{create:{permissionId:permission.id}}}});
    await db.userRole.create({data:{roleId:supervisor.id,userId:owner}});
    const ownerEmployee = await db.employeePayroll.findUniqueOrThrow({where:{id:ownerLine}});
    const otherEmployee = await db.employeePayroll.findUniqueOrThrow({where:{id:otherLine}});
    const own = await request<{rows:{id:string}[];total:number}>("/directory",a);
    expect(own.data.total).toBe(1); expect(own.data.rows[0].id).toBe(ownerEmployee.employeeId);
    expect((await request("/directory/"+otherEmployee.employeeId,a)).status).toBe(404);
    const relation = await db.employeeSupervisorHistory.create({data:{employeeId:otherEmployee.employeeId,supervisorId:ownerEmployee.employeeId,from:day("2020-01-01")}});
    expect((await request("/directory/"+otherEmployee.employeeId,a)).status).toBe(200);
    await db.employeeSupervisorHistory.update({where:{id:relation.id},data:{to:day("2020-02-01")}});
    expect((await request("/directory/"+otherEmployee.employeeId,a)).status).toBe(404);
    await db.userRole.deleteMany({where:{userId:owner,roleId:supervisor.id}});
  });
  it("isolates workforce attendance, leave, and loan records and protects pending changes",async()=>{
    const a=await token(owner),b=await token(other);
    const ownerEmployee=(await db.employeePayroll.findUniqueOrThrow({where:{id:ownerLine}})).employeeId;
    const otherEmployee=(await db.employeePayroll.findUniqueOrThrow({where:{id:otherLine}})).employeeId;
    const tag=randomUUID();
    const at=await db.attendanceDay.create({data:{employeeId:ownerEmployee,date:day("2026-11-15"),status:"INCOMPLETE",clockIn:480}});
    const foreign=await db.attendanceDay.create({data:{employeeId:otherEmployee,date:day("2026-11-15"),status:"ON_TIME",finalized:true}});
    const own=await request<{rows:{id:string}[]}>("/workforce/attendance?month=2026-11&mine=false",a);
    expect(own.status).toBe(200);expect(own.data.rows.map(x=>x.id)).toEqual([at.id]);
    expect((await request("/workforce/attendance?month=2026-99",a)).status).toBe(400);
    const body={kind:"CLOCK_OUT",time:"17:00",reason:"Synthetic correction"};
    expect((await request("/workforce/attendance/"+foreign.id+"/correction",a,"POST",body)).status).toBe(404);
    expect((await request("/workforce/attendance/"+foreign.id+"/correction",b,"POST",body)).status).toBe(409);
    const results=await Promise.all([request("/workforce/attendance/"+at.id+"/correction",a,"POST",body),request("/workforce/attendance/"+at.id+"/correction",a,"POST",body)]);
    expect(results.map(x=>x.status).sort()).toEqual([201,409]);
    expect(await db.attendanceAdjustment.count({where:{attendanceId:at.id}})).toBe(1);
    expect((await db.attendanceDay.findUniqueOrThrow({where:{id:at.id}})).clockOut).toBeNull();
    const type=await db.leaveType.create({data:{code:tag,name:"Synthetic",annualDays:10}});
    const leave=await db.leaveRequest.create({data:{employeeId:ownerEmployee,leaveTypeId:type.id,startDate:day("2026-12-01"),endDate:day("2026-12-01"),workingDays:1,reason:"Private fixture"}});
    await db.leaveLedgerEntry.create({data:{employeeId:ownerEmployee,leaveTypeId:type.id,type:"CREDIT",daysH:1000,memo:"Fixture",actorId:officer}});
    expect((await request<{rows:{id:string}[]}>("/workforce/leave?mine=false",b)).data.rows).toEqual([]);
    const list=await request<{rows:{id:string}[]}>("/workforce/leave",a);
    expect(list.data.rows[0].id).toBe(leave.id);expect(list.data.rows[0]).not.toHaveProperty("reason");
    expect((await request("/workforce/leave/"+leave.id+"/cancel",b,"POST")).status).toBe(404);
    expect((await request("/workforce/leave/"+leave.id+"/cancel",a,"POST")).status).toBe(201);
    expect((await request("/workforce/leave/"+leave.id+"/cancel",a,"POST")).status).toBe(409);
    expect(await db.leaveLedgerEntry.count({where:{employeeId:ownerEmployee}})).toBe(1);
    expect((await request<{rows:{daysH:number}[]}>("/workforce/leave/ledger",a)).data.rows[0].daysH).toBe(1000);
    const loanType=await db.loanType.create({data:{code:tag,name:"Synthetic",maxAmount:"1000",maxTermMonths:10}});
    const loan=await db.employeeLoan.create({data:{employeeId:ownerEmployee,loanTypeId:loanType.id,refNo:tag,appliedAmount:"1000",balance:"800",installment:"100",termMonths:10,status:"ACTIVE"}});
    await db.loanLedgerEntry.create({data:{loanId:loan.id,type:"PAYROLL_PAYMENT",amount:"200",refType:"SYSTEM",memo:"Fixture",actorId:officer}});
    expect((await request<{rows:{balanceCents:number}[]}>("/workforce/loans",a)).data.rows[0].balanceCents).toBe(80000);
    expect((await request("/workforce/loans/"+loan.id+"/ledger?mine=false",b)).status).toBe(404);
    expect((await request<{rows:{amountCents:number}[]}>("/workforce/loans/"+loan.id+"/ledger",a)).data.rows[0].amountCents).toBe(20000);
    expect((await request<{activeLoans:number}>("/workforce/summary",a)).data.activeLoans).toBe(1);
    expect((await request<{activeLoans:number}>("/workforce/summary",b)).data.activeLoans).toBe(0);
    expect(await db.auditLog.count({where:{entityId:leave.id,action:"leave.cancel_pending"}})).toBe(1);
    // Remove synthetic attendance rows so the earlier released payroll fixture remains consistent for subsequent browser tests.
  });
  it("qualifies review authority, payroll locking, audit rollback and conservative loan diagnosis",async()=>{
    const a=await token(owner),admin=await token(officer);
    const employeeId=(await db.employeePayroll.findUniqueOrThrow({where:{id:ownerLine}})).employeeId;
    const emp=await db.employee.findUniqueOrThrow({where:{id:employeeId}});
    const role=await db.role.create({data:{code:"HR_OFFICER",description:"Synthetic review"}});
    const grants=["attendance.read","attendance.adjust","leave.view.team","leave.approve.supervisor","leave.approve.hr","loans.manage","settings.manage"];
    for(const code of grants){
      const permission=await db.permission.upsert({where:{code},create:{code,description:"Fixture"},update:{}});
      await db.rolePermission.create({data:{roleId:role.id,permissionId:permission.id}});
    }
    await db.userRole.create({data:{roleId:role.id,userId:officer}});
    try{
      expect((await request("/operations/queue-intents",a)).status).toBe(403);
      const operations=await request<{source:string;payroll:Record<string,number>}>("/operations/queue-intents",admin);
      expect(operations.status).toBe(200);expect(operations.data.source).toBe("DATABASE_INTENTS");expect(operations.data.payroll.RELEASED).toBeGreaterThanOrEqual(1);
      expect((await request("/operations/queue-health",a)).status).toBe(403);
      const probe=await request<{status:string;queues:Record<string,Record<string,number>>}>("/operations/queue-health",admin);
      expect(probe.status).toBe(200);expect(probe.data.status).toBe("ok");expect(Object.keys(probe.data.queues).sort()).toEqual(["dlq","payroll","reports"]);
      const existingType=await db.leaveType.findFirstOrThrow();
      await db.leavePolicy.create({data:{leaveTypeId:existingType.id,employeeClass:"ALL",annualDays:10,effectiveFrom:day("2026-01-01")}});
      const ownEntitlement=await request<{rows:{id:string;balanceDaysH:number|null;evaluable:boolean}[]}>("/workforce/review/leave-entitlement",a);
      expect(ownEntitlement.status).toBe(200);expect(ownEntitlement.data.rows.find(x=>x.id===existingType.id)).toMatchObject({evaluable:true,balanceDaysH:1000});
      const otherEntitlement=await request<{rows:{id:string;balanceDaysH:number|null}[]}>("/workforce/review/leave-entitlement",await token(other));
      expect(otherEntitlement.data.rows.find(x=>x.id===existingType.id)?.balanceDaysH).toBeNull();
      const filePermission=await db.permission.create({data:{code:"leave.file",description:"Synthetic filing"}});
      const employeeRole=await db.role.findUniqueOrThrow({where:{code:"EMPLOYEE"}});
      const filingGrant=await db.rolePermission.create({data:{roleId:employeeRole.id,permissionId:filePermission.id}});
      const future=new Date();future.setUTCHours(0,0,0,0);future.setUTCDate(future.getUTCDate()+14);
      while([0,6].includes(future.getUTCDay()))future.setUTCDate(future.getUTCDate()+1);
      const when=future.toISOString().slice(0,10);
      await db.employeeScheduleAssignment.create({data:{employeeId,shiftId:emp.shiftId,from:future,to:future}});
      const filing={leaveTypeId:existingType.id,startDate:when,endDate:when,reason:"Synthetic pending filing"};
      expect((await request("/workforce/leave",await token(other),"POST",filing)).status).toBe(409);
      expect((await request("/workforce/leave",a,"POST",{...filing,startDate:"2026-02-30"})).status).toBe(400);
      const submitted=await Promise.all([request<{id:string}>("/workforce/leave",a,"POST",filing),request<{id:string}>("/workforce/leave",a,"POST",filing)]);
      expect(submitted.map(x=>x.status).sort()).toEqual([201,409]);
      const filed=submitted.find(x=>x.status===201)!.data.id;
      expect(await db.leaveRequest.findUniqueOrThrow({where:{id:filed}})).toMatchObject({employeeId,status:"PENDING_SUPERVISOR",workingDays:1});
      expect(await db.leaveLedgerEntry.count({where:{refId:filed}})).toBe(0);
      expect(await db.auditLog.count({where:{entityId:filed,action:"leave.file_pending"}})).toBe(1);
      expect((await request("/workforce/review/leave/"+filed+"/preflight",a)).status).toBe(403);
      const preflight=await request<{approvalEnabled:boolean;issues:string[]}>("/workforce/review/leave/"+filed+"/preflight",admin);
      expect(preflight.status).toBe(200);expect(preflight.data.approvalEnabled).toBe(false);expect(preflight.data.issues).toContain("INVALID_STATE");
      expect(await db.leaveLedgerEntry.count({where:{refId:filed}})).toBe(0);
      expect((await request("/workforce/leave/"+filed+"/cancel",a,"POST")).status).toBe(201);
      await db.rolePermission.delete({where:{id:filingGrant.id}});
      expect((await request("/workforce/leave",a,"POST",filing)).status).toBe(403);
      expect((await request("/workforce/review/loan-inventory",a)).status).toBe(403);
      const inventory=await request<{total:number;rows:{issues:string[]}[]}>("/workforce/review/loan-inventory",admin);
      expect(inventory.status).toBe(200);expect(inventory.data.total).toBe(1);expect(inventory.data.rows[0].issues).toContain("OPENING_BALANCE_UNVERIFIED");
      const locked=await db.attendanceAdjustment.findFirstOrThrow({where:{employeeId}});
      expect((await request("/workforce/review/corrections/"+locked.id,a,"POST",{action:"APPROVE",note:"Fixture review"})).status).toBe(403);
      expect((await request("/workforce/review/corrections/"+locked.id,admin,"POST",{action:"APPROVE",note:"Fixture review"})).status).toBe(409);
      const dayRow=await db.attendanceDay.create({data:{employeeId,date:day("2026-10-15"),status:"INCOMPLETE",clockIn:480}});
      const body={kind:"CLOCK_OUT",time:"17:00",reason:"Synthetic correction"};
      const created=await request<{id:string}>("/workforce/attendance/"+dayRow.id+"/correction",a,"POST",body);
      expect(created.status).toBe(201);
      expect((await request("/workforce/review/corrections/"+created.data.id,admin,"POST",{action:"APPROVE",note:"Fixture review"})).status).toBe(409);
      await db.employeeScheduleAssignment.create({data:{employeeId,shiftId:emp.shiftId,from:day("2026-10-01"),to:day("2026-10-31")}});
      const constraint="ci_reject_correction_"+created.data.id.replaceAll("-","");
      await db.$executeRawUnsafe('ALTER TABLE "AuditLog" ADD CONSTRAINT "'+constraint+'" CHECK ("entityId" <> \''+created.data.id+'\') NOT VALID');
      try{
        expect((await request("/workforce/review/corrections/"+created.data.id,admin,"POST",{action:"APPROVE",note:"Fixture audit failure"})).status).toBe(500);
        expect((await db.attendanceDay.findUniqueOrThrow({where:{id:dayRow.id}})).clockOut).toBeNull();
        expect((await db.attendanceAdjustment.findUniqueOrThrow({where:{id:created.data.id}})).status).toBe("PENDING");
      }finally{await db.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT "'+constraint+'"');}
      const decisions=await Promise.all([request("/workforce/review/corrections/"+created.data.id,admin,"POST",{action:"APPROVE",note:"Fixture review"}),request("/workforce/review/corrections/"+created.data.id,admin,"POST",{action:"APPROVE",note:"Fixture review"})]);
      expect(decisions.map(x=>x.status).sort()).toEqual([201,409]);
      const row=await db.attendanceDay.findUniqueOrThrow({where:{id:dayRow.id}});
      expect(row.clockOut).toBe(1020);expect(row.status).toBe("ON_TIME");
      expect(await db.auditLog.count({where:{entityId:created.data.id,action:"attendance.review_correction"}})).toBe(1);
      const leaveType=await db.leaveType.findFirstOrThrow();
      const leave=await db.leaveRequest.create({data:{employeeId,leaveTypeId:leaveType.id,startDate:day("2026-12-03"),endDate:day("2026-12-03"),workingDays:1,reason:"Synthetic"}});
      expect((await request("/workforce/review/leave/"+leave.id,admin,"POST",{action:"APPROVE",note:"Forward for HR"})).status).toBe(201);
      expect((await db.leaveRequest.findUniqueOrThrow({where:{id:leave.id}})).status).toBe("PENDING_HR");
      expect((await request("/workforce/review/leave/"+leave.id,admin,"POST",{action:"APPROVE",note:"Final review"})).status).toBe(409);
      expect(await db.leaveLedgerEntry.count({where:{refId:leave.id}})).toBe(0);
      expect((await request("/workforce/review/leave/"+leave.id,admin,"POST",{action:"REJECT",note:"Policy review required"})).status).toBe(201);
      expect(await db.leaveApproval.count({where:{requestId:leave.id}})).toBe(2);
      const loan=await db.employeeLoan.findFirstOrThrow({where:{employeeId}});
      const diagnosis=await request<{evaluable:boolean;issues:string[]}>("/workforce/review/loans/"+loan.id,a);
      expect(diagnosis.status).toBe(200);expect(diagnosis.data.evaluable).toBe(false);expect(diagnosis.data.issues).toContain("OPENING_BALANCE_UNVERIFIED");
      expect(diagnosis.data).toMatchObject({schedule:{consistent:false,issues:expect.arrayContaining(["SCHEDULE_MISSING","LEDGER_REVIEW_REQUIRED"]),allocationVerified:false}});
      expect(await db.loanPaymentSchedule.count({where:{loanId:loan.id}})).toBe(0);
      expect((await request("/workforce/review/loans/"+loan.id,await token(other))).status).toBe(404);
    }finally{await db.userRole.deleteMany({where:{roleId:role.id,userId:officer}});}
  });
  it("returns bounded audit metadata without exposing raw mutation payloads", async () => {
    const audit = await db.auditLog.create({data:{actorId:officer,actorName:"Fixture",action:"fixture.review",entity:"PayrollRun",entityId:runId,requestId:randomUUID(),before:{privateValue:"fixture-secret"},after:{privateValue:"fixture-new"}}});
    const access = await token(officer);
    expect((await request("/audit",access)).status).toBe(403);
    const permission=await db.permission.create({data:{code:"audit.view",description:"Fixture"}});
    const grant=await db.rolePermission.create({data:{roleId,permissionId:permission.id}});
    const page=await request<{rows:{id:string}[];total:number}>("/audit?action=fixture.review",access);
    expect(page.status).toBe(200);expect(page.data.total).toBe(1);
    expect(page.data.rows[0].id).toBe(audit.id);
    expect(page.data.rows[0]).not.toHaveProperty("before");expect(page.data.rows[0]).not.toHaveProperty("after");
    expect((await request("/audit?pageSize=101",access)).status).toBe(400);
    await db.rolePermission.delete({where:{id:grant.id}});
    expect((await request("/audit",access)).status).toBe(403);
  });
  it.skipIf(process.env.HRIS_REPORT_WORKER_TEST !== "1")("renders real PDF and XLSX reports through BullMQ, isolated storage and committed notifications", async () => {
    const permission=await db.permission.findUniqueOrThrow({where:{code:"payroll.read"}});
    const grant=await db.rolePermission.create({data:{roleId,permissionId:permission.id}});
    const attendancePermission=await db.permission.findUniqueOrThrow({where:{code:"attendance.read"}});
    const attendanceGrant=await db.rolePermission.create({data:{roleId,permissionId:attendancePermission.id}});
    const settingsPermission=await db.permission.findUniqueOrThrow({where:{code:"settings.manage"}});
    const settingsGrant=await db.rolePermission.create({data:{roleId,permissionId:settingsPermission.id}});
    const child=spawn(process.execPath,["--import","tsx","src/main.ts"],{cwd:resolve(process.cwd(),"../worker"),env:{...process.env,HRIS_RECONCILE_QUEUED:"0"},stdio:["ignore","pipe","pipe"]});
    let logs="";let processError:Error|undefined;
    child.on("error",e=>{processError=e;});
    child.stdout?.on("data",chunk=>{logs=(logs+String(chunk)).slice(-12000);});
    child.stderr?.on("data",chunk=>{logs=(logs+String(chunk)).slice(-12000);});
    const stopped=new Promise<void>(resolve=>child.once("close",()=>resolve()));
    const wait=async (condition:()=>Promise<boolean>)=>{
      for(let n=0;n<180;n++){if(processError)throw processError;if(child.exitCode!==null)throw Error("Synthetic worker exited: "+logs);if(await condition())return;await new Promise(r=>setTimeout(r,250));}
      throw Error("Synthetic worker condition timed out: "+logs);
    };
    try {
      await wait(async()=>logs.includes("worker.started"));
      const access=await token(officer);
      // Submit a real payroll job alongside the report backlog. This qualifies shared
      // worker coexistence, not guaranteed simultaneous CPU execution.
      const employees=await db.employee.findMany({select:{scheduleId:true}});
      for(const scheduleId of new Set(employees.map(e=>e.scheduleId))){
        await db.salaryGrade.create({data:{scheduleId,grade:1,steps:{create:{step:1,rate:"10000"}}}});
      }
      for(const code of ["GSIS","PHILHEALTH","PAGIBIG","WTAX"] as const){
        const scheme=await db.governmentContributionScheme.create({data:{code,name:code}});
        const rule=await db.governmentContributionRule.create({data:{schemeId:scheme.id,effectiveFrom:day("2026-01-01"),employeeBps:0,employerBps:0,note:"Synthetic coexistence only",demo:true}});
        if(code==="WTAX")await db.taxBracket.create({data:{ruleId:rule.id,fromAmt:"0",baseAmt:"0",rateBps:0}});
      }
      const period=await db.payrollPeriod.create({data:{label:randomUUID(),from:day("2027-01-01"),to:day("2027-01-31"),cutoff:day("2027-01-31")}});
      const generation=await db.permission.create({data:{code:"payroll.generate",description:"Synthetic worker coexistence"}});
      const generationGrant=await db.rolePermission.create({data:{roleId,permissionId:generation.id}});
      let queued:{id:string};
      try{
        const response=await request<{id:string}>("/payroll/generate",access,"POST",{periodId:period.id});
        expect(response.status).toBe(201);queued=response.data;
      }finally{await db.rolePermission.delete({where:{id:generationGrant.id}});}
      const xlsx=await request<{id:string}>("/reports",access,"POST",{type:"EMPLOYEE_LIST",params:{},paramsLabel:"Synthetic directory"});
      const pdf=await request<{id:string}>("/reports",access,"POST",{type:"PAYSLIP",params:{employeePayrollId:ownerLine},paramsLabel:"Synthetic payslip"});
      expect(xlsx.status).toBe(201);expect(pdf.status).toBe(201);
      const register=await request<{id:string}>("/reports",access,"POST",{type:"PAYROLL_REGISTER",params:{runId},paramsLabel:"Synthetic released register"});
      const attendance=await request<{id:string}>("/reports",access,"POST",{type:"ATTENDANCE_SUMMARY",params:{ym:"2026-11"},paramsLabel:"Synthetic monthly attendance"});
      expect(register.status).toBe(201);expect(attendance.status).toBe(201);
      expect((await request("/reports",await token(owner),"POST",{type:"ATTENDANCE_SUMMARY",params:{ym:"2026-11"},paramsLabel:"Unauthorized"})).status).toBe(403);
      await wait(async()=>{const probe=await request<{workerSignal:{status:string}}>("/operations/queue-health",access);return probe.status===200&&probe.data.workerSignal.status==="recent";});
      const ids=[xlsx.data.id,pdf.data.id,register.data.id,attendance.data.id];
      await wait(async()=>await db.reportRun.count({where:{id:{in:ids},status:"DONE"}})===4);
      await wait(async()=> (await db.payrollRun.findUniqueOrThrow({where:{id:queued.id}})).status==="COMPUTED");
      expect(await db.employeePayroll.count({where:{runId:queued.id}})).toBe(employees.length);
      expect(await db.payrollAttendanceSnapshot.count({where:{payroll:{runId:queued.id}}})).toBe(employees.length);
      expect(await db.auditLog.count({where:{entityId:queued.id,action:"payroll.queue_generate"}})).toBe(1);
      const rows=await db.reportRun.findMany({where:{id:{in:ids}},include:{file:true}});
      expect(rows).toHaveLength(4);
      const workerRequire=createRequire(resolve(process.cwd(),"../worker/package.json"));
      type FixtureCell={value:unknown};
      type FixtureRow={getCell:(n:number)=>FixtureCell};
      type FixtureSheet={rowCount:number;getRow:(n:number)=>FixtureRow};
      type FixtureBook={xlsx:{load:(bytes:Buffer)=>Promise<unknown>};getWorksheet:(name:string)=>FixtureSheet};
      const ExcelJS=workerRequire("exceljs") as {Workbook:new()=>FixtureBook};
      const fixtureEmployees=await db.employee.findMany({select:{employeeNo:true,firstName:true,lastName:true}});
      for(const row of rows){
        expect(row.file).toBeTruthy();
        const bytes=uploaded.get(row.file!.storagePath);
        expect(bytes).toBeDefined();expect(bytes!.length).toBe(row.file!.sizeBytes);
        expect(bytes!.subarray(0,row.type==="PAYSLIP"?5:2).toString()).toBe(row.type==="PAYSLIP"?"%PDF-":"PK");
        expect(row.file!.mime).toBe(row.type==="PAYSLIP"?"application/pdf":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        if(row.type==="PAYSLIP"){
          const extracted=execFileSync("pdftotext",["-","-"],{input:bytes!,encoding:"utf8",timeout:10000});
          expect(extracted).toContain("Government HRIS");
          expect(extracted).toContain("Employee: Synthetic owner");
          expect(extracted).toContain("Net: 1000.00");
          expect(extracted).toContain("Gross");
          expect(extracted).toContain("Total deductions");
          expect(extracted).toContain(ownerNumber);
          expect(extracted).not.toContain(otherNumber);
          expect(extracted).not.toContain("Synthetic other");
        }
        if(row.type!=="PAYSLIP"){
          const wb=new ExcelJS.Workbook();await wb.xlsx.load(bytes!);
          const ws=wb.getWorksheet(row.type);
          expect(ws.getRow(1).getCell(2).value).toBe(row.type);
          const start=row.type==="EMPLOYEE_LIST"?4:5;
          expect(ws.rowCount).toBe(start+fixtureEmployees.length-1);
          const observed=new Set<string>();
          for(let n=start;n<=ws.rowCount;n++){
            const cells=ws.getRow(n),no=String(cells.getCell(1).value);
            const emp=fixtureEmployees.find(e=>e.employeeNo===no)!;
            expect(emp).toBeDefined();expect(observed.has(no)).toBe(false);observed.add(no);
            if(row.type==="EMPLOYEE_LIST"){
              expect(cells.getCell(2).value).toBe(emp.lastName+", "+emp.firstName);
              expect(cells.getCell(3).value).toBe("1-1");expect(cells.getCell(4).value).toBe("ACTIVE");
            }else if(row.type==="PAYROLL_REGISTER"){
              expect(cells.getCell(2).value).toBe(emp.firstName+" "+emp.lastName);
              expect([3,4,5,6].map(col=>cells.getCell(col).value)).toEqual(["1000.00","0.00","1000.00","0.00"]);
            }else if(row.type==="ATTENDANCE_SUMMARY"){
              expect(cells.getCell(2).value).toBe(emp.firstName+" "+emp.lastName);
              expect([3,4,5,6,7,8].map(col=>cells.getCell(col).value)).toEqual([emp.lastName==="owner"?"INCOMPLETE":"ON_TIME",1,0,0,0,0]);
            }
          }
          expect(observed.size).toBe(fixtureEmployees.length);
        }
      }
      expect(await db.notification.count({where:{userId:officer,type:"REPORT",title:"Report ready"}})).toBe(4);
      expect(await db.auditLog.count({where:{entityId:{in:ids},action:"report.request"}})).toBe(4);
      expect(uploaded.size).toBe(4);
      console.log("Real report worker PDF and XLSX artifact pipeline passed against synthetic storage");
    } finally {
      child.kill("SIGTERM");
      const forced=setTimeout(()=>child.kill("SIGKILL"),5000);
      await stopped;clearTimeout(forced);
      await db.rolePermission.deleteMany({where:{id:{in:[grant.id,attendanceGrant.id,settingsGrant.id]}}});
    }
  },120_000);
  it("restricts report metadata and signing to the owner with the current data grant", async () => {
    const file = await db.generatedFile.create({ data: { name: "fixture.xlsx", mime: "application/octet-stream", storagePath: "reports/fixture", sizeBytes: 8 } });
    await db.reportRun.create({ data: { type: "EMPLOYEE_LIST", params: {}, paramsLabel: "Fixture", requestedBy: officer, status: "DONE", fileId: file.id } });
    const access = await token(officer);
    const denied = await request("/reports/files/" + file.id + "/download", await token(owner));
    expect(denied.status).toBe(403); expect(storageCalls).toBe(0);
    const list = await request<{file: {id: string}}[]>("/reports", access);
    expect(list.status).toBe(200);
    expect(list.data[0].file).not.toHaveProperty("storagePath");
    const signed = await request<{expiresInSec: number}>("/reports/files/" + file.id + "/download", access);
    expect(signed.status).toBe(200); expect(signed.data.expiresInSec).toBe(300);
    expect(storageCalls).toBe(1);
    await db.userProfile.update({ where: { id: officer }, data: { active: false } });
    expect((await request("/reports", access)).status).toBe(403);
  });
  it.skipIf(process.env.HRIS_BROWSER_TEST !== "1")("runs the built production UI through synthetic sign-in, own payslips, reload and logout in Chromium", async () => {
    const root = resolve(process.cwd(), "../..");
    await exec("pnpm", ["-w", "build"], { cwd: root, timeout: 90_000, maxBuffer: 5_000_000,
      env: { ...process.env, VITE_APP_MODE: "production", VITE_API_URL: base, VITE_SUPABASE_URL: issuer.replace(/\/auth\/v1$/, ""), VITE_SUPABASE_ANON_KEY: "sb_publishable_synthetic_fixture" } });
    const dist = resolve(root, "dist");
    const types: Record<string, string> = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
    const frontend = createServer(async (req, res) => {
      try {
        const path = resolve(dist, "." + new URL(req.url ?? "/", "http://127.0.0.1").pathname);
        const file = path === dist ? resolve(dist, "index.html") : path;
        if (!file.startsWith(dist + sep)) { res.statusCode = 403; res.end(); return; }
        const data = await readFile(file);
        res.setHeader("content-type", types[extname(file)] ?? "application/octet-stream");
        res.end(data);
      } catch { res.statusCode = 404; res.end(); }
    });
    await new Promise<void>(resolve => frontend.listen(0, "127.0.0.1", resolve));
    try {
      const address = frontend.address();
      if (!address || typeof address === "string") throw Error("No fixture browser address");
      const result = await exec("pnpm", ["--filter", "@gov-hris/worker", "exec", "node", "../../scripts/hris-browser-smoke.cjs"], { cwd: root, timeout: 100_000, maxBuffer: 2_000_000,
        env: { ...process.env, HRIS_BROWSER_ORIGIN: "http://127.0.0.1:" + address.port + "/", HRIS_BROWSER_OWNER_SLIP: ownerNumber, HRIS_BROWSER_OTHER_SLIP: otherNumber } });
      expect(result.stdout).toContain("Chromium production-mode session and owned payslip smoke passed");
      console.log(result.stdout.trim());
    } finally {
      frontend.closeAllConnections();
      await new Promise<void>(resolve => frontend.close(() => resolve()));
    }
  }, 220_000);
});
