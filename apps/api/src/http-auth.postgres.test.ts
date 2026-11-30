import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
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
let ownerSlip = "", otherSlip = "";
let storageCalls = 0;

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
  return { status: response.status, data: await response.json() as T, correlation: response.headers.get("x-correlation-id") };
}

describe.skipIf(!enabled)("signed JWT through real NestJS HTTP and PostgreSQL", () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/hris_ci" || process.env.DIRECT_URL !== process.env.DATABASE_URL ||
        process.env.REDIS_URL !== "redis://127.0.0.1:6379") throw new Error("Disposable loopback database and Redis required");
    const pair = await generateKeyPair("RS256");
    key = pair.privateKey;
    const publicJwk = { ...await exportJWK(pair.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
    jwks = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/auth/v1/.well-known/jwks.json") { res.end(JSON.stringify({ keys: [publicJwk] })); return; }
      if (req.method === "POST" && req.url?.startsWith("/storage/v1/object/sign/hris-private/")) {
        storageCalls++;
        res.end(JSON.stringify({ signedURL: "/object/sign/hris-private/fixture?token=synthetic" })); return;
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
      if (label === "owner") { owner = profile.id; ownerLine = line.id; ownerSlip = slip.id; } else { other = profile.id; otherLine = line.id; otherSlip = slip.id; }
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
});
