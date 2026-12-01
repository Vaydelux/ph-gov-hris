import { z } from "zod";

export const supportedReportTypes = ["EMPLOYEE_LIST","PAYSLIP","PAYROLL_REGISTER","ATTENDANCE_SUMMARY"] as const;
export const reportRequest = z.discriminatedUnion("type", [
  z.object({ type:z.literal("PAYROLL_REGISTER"), params:z.object({runId:z.string().uuid()}).strict(), paramsLabel:z.string().trim().max(200) }).strict(),
  z.object({ type:z.literal("ATTENDANCE_SUMMARY"), params:z.object({ym:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).refine(s=>Number(s.slice(0,4))>=2000&&Number(s.slice(0,4))<=2100)}).strict(), paramsLabel:z.string().trim().max(200) }).strict(),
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
  if (type === "PAYSLIP" || type === "PAYROLL_REGISTER") return has("payroll.read");
  if (type === "ATTENDANCE_SUMMARY") return has("attendance.read");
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
  if (type === "ATTENDANCE_SUMMARY") return permissions.has("*") || roles.some(role=>["SYSTEM_ADMIN","ADMINISTRATOR","HR_OFFICER","PAYROLL_OFFICER","ACCOUNTING"].includes(role));
  if (type !== "EMPLOYEE_LIST") return true;
  return permissions.has("*") || roles.some(role => ["SYSTEM_ADMIN","ADMINISTRATOR","HR_OFFICER","PAYROLL_OFFICER","ACCOUNTING","HIRING_MANAGER"].includes(role));
}
