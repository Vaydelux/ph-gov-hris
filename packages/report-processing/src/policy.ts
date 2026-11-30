import { z } from "zod";

export const reportRequest = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("EMPLOYEE_LIST"),
    params: z.object({}).strict(),
    paramsLabel: z.string().trim().max(200),
  }).strict(),
  z.object({
    type: z.literal("PAYSLIP"),
    params: z.object({ employeePayrollId: z.string().uuid() }).strict(),
    paramsLabel: z.string().trim().max(200),
  }).strict(),
]);
export type ReportRequest = z.infer<typeof reportRequest>;

export function canGenerateReport(permissions: ReadonlySet<string>, type: string): boolean {
  const has = (permission: string) => permissions.has("*") || permissions.has(permission);
  if (!has("reports.view")) return false;
  // Only report types with implemented renderers are enabled.
  if (type === "EMPLOYEE_LIST") return has("employees.read");
  if (type === "PAYSLIP") return has("payroll.read");
  return false;
}

export function profilePermissions(profile: {
  active: boolean;
  roles: { role: { code: string; rolePerms: { permission: { code: string } }[] } }[];
} | null): Set<string> {
  const permissions = new Set<string>();
  if (!profile?.active) return permissions;
  for (const { role } of profile.roles) {
    if (role.code === "SYSTEM_ADMIN" || role.code === "ADMINISTRATOR") permissions.add("*");
    for (const { permission } of role.rolePerms) permissions.add(permission.code);
  }
  return permissions;
}

/** Organization-wide export is not a team-scoped directory permission. */
export function canAccessReport(permissions: ReadonlySet<string>, roles: readonly string[], type: string): boolean {
  if (!canGenerateReport(permissions, type)) return false;
  if (type !== "EMPLOYEE_LIST") return true;
  return permissions.has("*") || roles.some(role => ["SYSTEM_ADMIN","ADMINISTRATOR","HR_OFFICER","PAYROLL_OFFICER","ACCOUNTING","HIRING_MANAGER"].includes(role));
}
