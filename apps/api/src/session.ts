import { Controller, ForbiddenException, Get, Inject } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "./auth";
import { PrismaService } from "./platform";

const displayRoles = ["SYSTEM_ADMIN", "ADMINISTRATOR", "HR_OFFICER", "PAYROLL_OFFICER", "ACCOUNTING", "SUPERVISOR", "DEPARTMENT_HEAD", "EMPLOYEE", "HIRING_MANAGER", "APPLICANT"];

@Controller("auth")
export class SessionController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get("me")
  async me(@CurrentUser() user: AuthUser) {
    const profile = await this.prisma.userProfile.findUnique({ where: { id: user.sub }, select: { id: true, email: true, fullName: true, active: true, employeeId: true } });
    const role = displayRoles.find(code => user.roleCodes.includes(code));
    if (!profile?.active || !role) throw new ForbiddenException({ code: "ACCOUNT_REVIEW_REQUIRED", message: "No active, supported account role." });
    return { id: profile.id, email: profile.email, fullName: profile.fullName, active: true, role,
      employeeId: profile.employeeId ?? undefined, permissions: [...user.permissions].sort(), roleCodes: [...user.roleCodes].sort() };
  }
}
