import { BadRequestException, Controller, Get, Inject, NotFoundException, Param, Query } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { CurrentUser, RequirePermissions, type AuthUser } from "./auth";
import { PrismaService } from "./platform";

const globalRoles = new Set(["SYSTEM_ADMIN", "ADMINISTRATOR", "HR_OFFICER", "PAYROLL_OFFICER", "ACCOUNTING", "HIRING_MANAGER"]);
const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(12),
  q: z.string().trim().max(100).default(""),
  departmentId: z.string().uuid().optional(),
  status: z.enum(["ACTIVE","SEPARATED","ON_LEAVE"]).optional(),
}).strict();
const projection = { id: true, employeeNo: true, firstName: true, lastName: true, avatarHue: true, status: true, departmentId: true, appointmentType: true,
  position: { select: { title: true } }, department: { select: { name: true } } } as const;

async function scope(db: Prisma.TransactionClient, user: AuthUser): Promise<Prisma.EmployeeWhereInput> {
  if (user.permissions.has("*") || user.roleCodes.some(role => globalRoles.has(role))) return {};
  const profile = await db.userProfile.findUnique({ where: { id: user.sub }, select: { active: true, employee: { select: { id: true, departmentId: true, userId: true } }, employeeUser: { select: { id: true, departmentId: true, linkedProfile: { select: { id: true } } } } } });
  const direct = profile?.employee, reverse = profile?.employeeUser;
  if (!profile?.active || (direct?.userId && direct.userId !== user.sub) || (reverse?.linkedProfile && reverse.linkedProfile.id !== user.sub) || (direct && reverse && direct.id !== reverse.id)) return { id: { in: [] } };
  const me = direct ?? reverse;
  if (!me) return { id: { in: [] } };
  const allowed: Prisma.EmployeeWhereInput[] = [{ id: me.id }];
  if (user.roleCodes.includes("DEPARTMENT_HEAD")) allowed.push({ departmentId: me.departmentId });
  if (user.roleCodes.includes("SUPERVISOR")) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    allowed.push({ supervisorHistory: { some: { supervisorId: me.id, from: { lte: today }, OR: [{ to: null }, { to: { gte: today } }] } } });
  }
  return { OR: allowed };
}
function view(row: Prisma.EmployeeGetPayload<{ select: typeof projection }>) {
  return { ...row, fullName: row.firstName + " " + row.lastName, position: row.position.title, department: row.department.name };
}

@Controller("directory")
@RequirePermissions("employees.read")
export class DirectoryController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get()
  async list(@Query() raw: unknown, @CurrentUser() user: AuthUser) {
    const parsed = querySchema.safeParse(raw);
    if (!parsed.success) throw new BadRequestException({ code: "INVALID_QUERY", message: "Invalid directory filters." });
    const { q, page, pageSize, departmentId, status } = parsed.data;
    return this.prisma.$transaction(async db => {
      const permitted = await scope(db, user);
      const search: Prisma.EmployeeWhereInput = q ? { OR: [
        { firstName: { contains: q, mode: "insensitive" } }, { lastName: { contains: q, mode: "insensitive" } },
        { employeeNo: { contains: q, mode: "insensitive" } }, { position: { title: { contains: q, mode: "insensitive" } } },
      ] } : {};
      const where: Prisma.EmployeeWhereInput = { AND: [permitted, search, { departmentId, status }] };
      const [rows, total, departments] = await Promise.all([
        db.employee.findMany({ where, select: projection, orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { id: "asc" }], skip: (page - 1)*pageSize, take: pageSize }),
        db.employee.count({ where }),
        db.department.findMany({ where: { employees: { some: permitted } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      ]);
      return { rows: rows.map(view), total, page, pageSize, departments };
    }, { isolationLevel: "RepeatableRead" });
  }

  @Get(":id")
  async detail(@Param("id") id: string, @CurrentUser() user: AuthUser) {
    if (!z.string().uuid().safeParse(id).success) throw new NotFoundException();
    return this.prisma.$transaction(async db => {
      const employee = await db.employee.findFirst({ where: { AND: [await scope(db, user), { id }] }, select: projection });
      if (!employee) throw new NotFoundException({ code: "NOT_FOUND", message: "Employee not found." });
      return view(employee);
    }, { isolationLevel: "RepeatableRead" });
  }
}
