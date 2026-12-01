/**
 * Reports: the API only accepts a request, queues it, and returns a job id.
 * Generation (ExcelJS spreadsheets, Puppeteer PDFs) happens in apps/worker,
 * files land in PRIVATE Supabase Storage, downloads use short-lived signed
 * URLs issued by this API after an authorization check.
 */
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, Post, ServiceUnavailableException, type OnModuleDestroy } from "@nestjs/common";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { withDeliveryDeadline } from "./queue-delivery";
import { createClient } from "@supabase/supabase-js";
import { CurrentUser, RequirePermissions, type AuthUser } from "./auth";
import { env, PrismaService, writeAudit } from "./platform";
import { canAccessReport, reportRequest, supportedReportTypes } from "../../../packages/report-processing/src/policy";

const reportConnection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5000 });
const queue = new Queue("reports", { connection: reportConnection });
const storage = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

@Controller("reports")
export class ReportsController implements OnModuleDestroy {
  async onModuleDestroy() { try { await queue.close(); } finally { reportConnection.disconnect(); } }
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private async enqueue(id: string) {
    try {
      await withDeliveryDeadline(() => queue.add("report.generate", { reportId: id }, { jobId: `report-${id}`, attempts: 3, backoff: { type: "exponential", delay: 4_000 } }));
    } catch {
      throw new ServiceUnavailableException({ code: "QUEUE_UNAVAILABLE", message: "Report saved; retry delivery using its ID.", reportId: id });
    }
  }

  @Post()
  @RequirePermissions("reports.view")
  async request(@Body() body: unknown, @CurrentUser() user: AuthUser) {
    const parsed = reportRequest.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ code: "INVALID_REPORT", message: "Unsupported report type or parameters." });
    const input = parsed.data;
    if (!canAccessReport(user.permissions, user.roleCodes, input.type))
      throw new ForbiddenException({ code: "FORBIDDEN", message: "Missing report data capability." });
    const run = await this.prisma.$transaction(async (tx) => {
      if (input.type === "PAYSLIP") {
        const line = await tx.employeePayroll.findFirst({ where: { id: input.params.employeePayrollId, run: { status: "RELEASED" }, payslip: { isNot: null } }, select: { id: true } });
        if (!line) throw new NotFoundException({ code: "NOT_FOUND", message: "Released payslip not found." });
      }
      if (input.type === "PAYROLL_REGISTER") {
        const run = await tx.payrollRun.findFirst({where:{id:input.params.runId,status:"RELEASED"},select:{id:true}});
        if(!run) throw new NotFoundException({code:"NOT_FOUND",message:"Released payroll run not found."});
      }
      const created = await tx.reportRun.create({
        data: { type: input.type, params: input.params, paramsLabel: input.paramsLabel, requestedBy: user.sub },
      });
      await writeAudit(tx, { actorId: user.sub, actorName: user.fullName, action: "report.request", entity: "ReportRun", entityId: created.id, after: { type: input.type }, requestId: `${Date.now()}` });
      return created;
    });
    await this.enqueue(run.id);
    return { id: run.id, status: run.status };
  }

  @Post(":id/retry-delivery")
  @RequirePermissions("reports.view")
  async retryDelivery(@Param("id") id: string, @CurrentUser() user: AuthUser) {
    const run = await this.prisma.reportRun.findUnique({ where: { id } });
    if (!run || run.requestedBy !== user.sub || !canAccessReport(user.permissions, user.roleCodes, run.type))
      throw new NotFoundException({ code: "NOT_FOUND", message: "Report not found." });
    if (run.status !== "QUEUED")
      throw new ConflictException({ code: "INVALID_STATE", message: "Only queued reports can resume delivery." });
    await this.enqueue(run.id);
    return { id: run.id, status: run.status };
  }

  @Get()
  @RequirePermissions("reports.view")
  async list(@CurrentUser() user: AuthUser) {
    const types = supportedReportTypes.filter(type => canAccessReport(user.permissions, user.roleCodes, type));
    const rows = await this.prisma.reportRun.findMany({
      where: { requestedBy: user.sub, type: { in: types } }, orderBy: { createdAt: "desc" }, take: 50,
      include: { file: { select: { id: true, name: true, mime: true, sizeBytes: true, createdAt: true } } },
    });
    return rows.map(row => ({
      id: row.id, type: row.type, paramsLabel: row.paramsLabel, status: row.status, progress: row.progress,
      requestedBy: row.requestedBy, requestedByName: user.fullName, createdAt: row.createdAt.toISOString(),
      completedAt: row.completedAt?.toISOString(), fileId: row.fileId ?? undefined,
      file: row.status === "DONE" && row.file ? { ...row.file, createdAt: row.file.createdAt.toISOString(), sizeKb: Math.max(1, Math.ceil(row.file.sizeBytes / 1024)) } : undefined,
    }));
  }

  /** Authorized temporary signed URL — the file itself is never public. */
  @Get("files/:id/download")
  @RequirePermissions("reports.view")
  async download(@Param("id") fileId: string, @CurrentUser() user: AuthUser) {
    const file = await this.prisma.generatedFile.findUnique({ where: { id: fileId } });
    if (!file) throw new NotFoundException({ code: "NOT_FOUND", message: "File not found." });
    const run = await this.prisma.reportRun.findFirst({ where: { fileId } });
    if (!run || run.status !== "DONE" || !canAccessReport(user.permissions, user.roleCodes, run.type) || (run.requestedBy !== user.sub && !user.permissions.has("*")))
      throw new ForbiddenException({ code: "FORBIDDEN", message: "Not your report." });
    const { data, error } = await storage.storage.from("hris-private").createSignedUrl(file.storagePath, 300);
    if (error || !data) throw new NotFoundException({ code: "FILE_UNAVAILABLE", message: "Signed URL failed." });
    return { url: data.signedUrl, expiresInSec: 300 };
  }
}
