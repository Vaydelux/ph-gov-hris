/**
 * Authentication & authorization.
 *  - Identity: Supabase Auth. Access tokens are verified against the project
 *    JWKS (RS256) — the API never trusts unverified claims.
 *  - Authorization: roles and permissions are resolved from PostgreSQL
 *    (Role -> RolePermission -> Permission), never from browser metadata.
 *  - Capability checks via @RequirePermissions("payroll.release") + a single
 *    central guard — no scattered `role === "ADMIN"` logic.
 */
import {
  type CanActivate, createParamDecorator, ExecutionContext, ForbiddenException, Inject, Injectable,
  SetMetadata, UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { env, PrismaService } from "./platform";

const PERMS_KEY = "govhris:permissions";
export const RequirePermissions = (...perms: string[]) => SetMetadata(PERMS_KEY, perms);

export interface AuthUser {
  sub: string; email: string; fullName: string; roleCodes: string[]; permissions: Set<string>;
}
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthUser =>
  ctx.switchToHttp().getRequest<Request & { user: AuthUser }>().user);

const jwks = createRemoteJWKSet(new URL(env.SUPABASE_JWKS_URL));

@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) throw new UnauthorizedException({ code: "UNAUTHORIZED", message: "Missing bearer token." });
    let sub: string; let email: string; let issuedAt:number;
    try {
      const { payload } = await jwtVerify(token, jwks, { audience: "authenticated", issuer: env.SUPABASE_URL.replace(/\/$/, "") + "/auth/v1", algorithms: ["RS256", "ES256"], requiredClaims: ["sub", "exp", "iat"] });
      if (typeof payload.sub !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.sub)) throw new Error("Invalid subject");
      if(typeof payload.iat!=="number"||!Number.isSafeInteger(payload.iat)||payload.iat<=0||payload.iat>Math.floor(Date.now()/1000)+30)throw new Error("Invalid issuance time");
      issuedAt=payload.iat;
      sub = payload.sub;
      email = typeof payload.email === "string" ? payload.email : "";
    } catch {
      throw new UnauthorizedException({ code: "INVALID_TOKEN", message: "Token failed verification." });
    }

    // Resolve current grants on every request: disabled accounts and revoked
    // permissions must not remain usable through a process-local TTL.
    const profile = await this.prisma.userProfile.findUnique({
      where: { id: sub },
      include: { roles: { include: { role: { include: { rolePerms: { include: { permission: true } } } } } } },
    });
    if (!profile || !profile.active)
      throw new ForbiddenException({ code: "ACCOUNT_DISABLED", message: "Account is disabled or unknown to the HRIS." });

    if(profile.tokensValidAfter&&issuedAt<=Math.floor(profile.tokensValidAfter.getTime()/1000))
      throw new UnauthorizedException({code:"TOKEN_REVOKED",message:"Access token predates the account security cutoff."});
    const roles = profile.roles.map((r) => r.role.code as string);
    const perms = new Set<string>();
    for (const r of profile.roles) for (const rp of r.role.rolePerms) perms.add(rp.permission.code);
    if (roles.includes("SYSTEM_ADMIN") || roles.includes("ADMINISTRATOR")) perms.add("*");
    req.user = { sub, email, fullName: profile.fullName, roleCodes: roles, permissions: perms };
    return true;
  }
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[]>(PERMS_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (!required?.length) return true;
    const user = ctx.switchToHttp().getRequest<Request & { user: AuthUser }>().user;
    if (!user) throw new UnauthorizedException({ code: "UNAUTHORIZED", message: "Not authenticated." });
    const ok = required.every((p) => user.permissions.has(p) || user.permissions.has("*"));
    if (!ok) throw new ForbiddenException({ code: "FORBIDDEN", message: `Missing capability: ${required.join(", ")}` });
    return true;
  }
}

/** Anti horizontal-escalation helper: employees may only touch their own rows
 *  unless they hold a manage capability. Throws 403 otherwise. */
export function assertEmployeeScope(user: AuthUser, employeeId: string, managePerm: string, linkedEmployeeId?: string | null) {
  if (user.permissions.has("*") || user.permissions.has(managePerm)) return;
  // linkedEmployeeId must come from a server-side profile lookup, never request input.
  if (!linkedEmployeeId || linkedEmployeeId !== employeeId) throw new ForbiddenException({ code: "FORBIDDEN", message: "Scope violation." });
}
// Kept for compatibility with older callers; permissions are no longer cached.
export const invalidatePermissionCache = (_userId?: string): void => {};
