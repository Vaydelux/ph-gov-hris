import { describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

vi.mock("./platform", () => ({
  env: { SUPABASE_URL: "https://example.supabase.co", SUPABASE_JWKS_URL: "https://example.supabase.co/auth/v1/.well-known/jwks.json" },
  PrismaService: class PrismaService {},
}));
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(),
  jwtVerify: vi.fn(),
}));

import { jwtVerify } from "jose";
import { assertEmployeeScope, PermissionsGuard, SupabaseAuthGuard, type AuthUser } from "./auth";
import { PayrollController } from "./payroll";

const sub = "12345678-1234-1234-1234-123456789abc";
const profile = (active: boolean, grants: string[]) => ({
  active, fullName: "Synthetic Officer",
  roles: [{ role: { code: "OFFICER", rolePerms: grants.map(code => ({ permission: { code } })) } }],
});
function request(authorization = "Bearer test") {
  const req = { headers: { authorization }, user: undefined as AuthUser | undefined };
  const ctx = {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => PayrollController.prototype.overview,
    getClass: () => PayrollController,
  } as unknown as ExecutionContext;
  return { req, ctx };
}
function fixture() {
  vi.mocked(jwtVerify).mockResolvedValue({ payload: { sub, email: "fixture@example.test",iat:Math.floor(Date.now()/1000) }, protectedHeader: { alg: "RS256" } } as never);
  const findUnique = vi.fn().mockResolvedValue(profile(true, ["payroll.read"]));
  const guard = new SupabaseAuthGuard({ userProfile: { findUnique } } as never);
  return { findUnique, guard };
}

describe("authoritative authorization", () => {
  it("keeps the authenticated actor name and checks grants on every request", async () => {
    const { findUnique, guard } = fixture();
    const first = request();
    await guard.canActivate(first.ctx);
    expect(first.req.user?.fullName).toBe("Synthetic Officer");
    expect(first.req.user?.permissions.has("payroll.read")).toBe(true);
    findUnique.mockResolvedValue(profile(true, []));
    const second = request();
    await guard.canActivate(second.ctx);
    expect(second.req.user?.permissions.has("payroll.read")).toBe(false);
    expect(findUnique).toHaveBeenCalledTimes(2);
    expect(jwtVerify).toHaveBeenCalledWith("test", undefined, expect.objectContaining({ issuer: "https://example.supabase.co/auth/v1", audience: "authenticated", algorithms: ["RS256", "ES256"], requiredClaims: ["sub", "exp", "iat"] }));
  });
  it("rejects a disabled account immediately on its next request", async () => {
    const { findUnique, guard } = fixture();
    await guard.canActivate(request().ctx);
    findUnique.mockResolvedValue(profile(false, ["payroll.read"]));
    await expect(guard.canActivate(request().ctx)).rejects.toThrow();
  });
  it("rejects absent bearer and malformed subject before database access", async () => {
    const { findUnique, guard } = fixture();
    await expect(guard.canActivate(request("").ctx)).rejects.toThrow();
    vi.mocked(jwtVerify).mockResolvedValue({ payload: { sub: "not-a-uuid" } } as never);
    await expect(guard.canActivate(request().ctx)).rejects.toThrow();
    expect(findUnique).not.toHaveBeenCalled();
  });
  it("rejects stale and future-issued access tokens",async()=>{
    const {findUnique,guard}=fixture();
    findUnique.mockResolvedValue({...profile(true,[]),tokensValidAfter:new Date()});
    await expect(guard.canActivate(request().ctx)).rejects.toMatchObject({response:{code:"TOKEN_REVOKED"}});
    findUnique.mockResolvedValue({...profile(true,[]),tokensValidAfter:new Date(Date.now()-60000)});
    expect(await guard.canActivate(request().ctx)).toBe(true);
    vi.mocked(jwtVerify).mockResolvedValue({payload:{sub,iat:Math.floor(Date.now()/1000)+3600}} as never);
    await expect(guard.canActivate(request().ctx)).rejects.toMatchObject({response:{code:"INVALID_TOKEN"}});
  });
  it("denies payroll overview without the read grant", () => {
    const reflector = new Reflector();
    const guard = new PermissionsGuard(reflector);
    const { req, ctx } = request();
    req.user = { sub, email: "", fullName: "", roleCodes: [], permissions: new Set() };
    expect(() => guard.canActivate(ctx)).toThrow();
    req.user.permissions.add("payroll.read");
    expect(guard.canActivate(ctx)).toBe(true);
  });
  it("requires verified ownership or explicit manage capability", () => {
    const user: AuthUser = { sub, email: "", fullName: "", roleCodes: [], permissions: new Set() };
    expect(() => assertEmployeeScope(user, "target", "employee.manage")).toThrow();
    expect(() => assertEmployeeScope(user, "target", "employee.manage", "other")).toThrow();
    expect(() => assertEmployeeScope(user, "target", "employee.manage", "target")).not.toThrow();
    user.permissions.add("employee.manage");
    expect(() => assertEmployeeScope(user, "target", "employee.manage")).not.toThrow();
  });
});
