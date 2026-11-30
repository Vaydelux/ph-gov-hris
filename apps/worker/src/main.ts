/**
 * Government HRIS worker — BullMQ consumers.
 *
 * Policy (per PRD):
 *   - max 3 automatic retries with exponential backoff (configured per queue)
 *   - persistent failures move to a dead-letter queue ("dlq") and are reported
 *   - every financially-impacting operation is idempotent:
 *       payroll.computeRun: atomic queued-run claim and snapshot commit
 *       loan postings:      unique [loanId, refType, refId] ledger rows
 *       report files:       deterministic delivery ID + one committed metadata record
 */
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { reconcileQueued } from "./reconcile";
import { canAccessReport, profilePermissions, reportRequest } from "../../../packages/report-processing/src/policy";
import { finalizeReport } from "../../../packages/report-processing/src/finalize-report";
import { publishReportArtifact } from "../../../packages/report-processing/src/artifact-lifecycle";
import { createClient } from "@supabase/supabase-js";
import { Queue, QueueEvents, Worker, type Job } from "bullmq";
import IORedis from "ioredis";
import { z } from "zod";
import { computeRun } from "../../../packages/payroll-processing/src/compute-run";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1, "Upstash Redis required"),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  SENTRY_DSN: z.string().optional(),
  HRIS_RECONCILE_QUEUED: z.enum(["0", "1"]).default("0"),
});
const env = envSchema.parse(process.env);

const prisma = new PrismaClient();
const storage = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });
const dlq = new Queue("dlq", { connection });

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: "gov-hris-worker", event, ...fields }));

/** Sentry hook — wire @sentry/node init here when SENTRY_DSN is provided. */
const reportFailure = (queue: string, job: Job, err: unknown) => {
  log("job.failed_permanently", { queue, jobId: job.id, name: job.name, error: err instanceof Error ? err.name : "UnknownError" });
  void dlq.add("dead", { queue, jobId: job.id, name: job.name, error: err instanceof Error ? err.name : "UnknownError", at: new Date().toISOString() }).catch(() => log("dlq.write_failed", { queue, jobId: job.id }));
};

/* ---------------- payroll worker ---------------- */
const payrollWorker = new Worker(
  "payroll",
  async (job) => {
    if (job.name !== "payroll.generate") return;
    const { runId } = job.data as { runId: string };
    log("payroll.start", { runId, attempt: job.attemptsMade + 1 });
    try {
      await computeRun(prisma, runId); // same authoritative code path as the API slice
      log("payroll.done", { runId });
    } catch (err) {
      await prisma.payrollRun.updateMany({ where: { id: runId, status: "QUEUED" }, data: { status: job.attemptsMade + 1 >= (job.opts.attempts ?? 3) ? "FAILED" : "QUEUED", error: "Payroll computation failed", log: { push: "Payroll computation failed; inspect restricted worker logs" } } }).catch(() => undefined);
      throw err; // BullMQ retries with exponential backoff (queue defaultJobOptions)
    }
  },
  { connection, concurrency: 1 },
);
payrollWorker.on("failed", (job, err) => { if (job && job.attemptsMade >= (job.opts.attempts ?? 3)) reportFailure("payroll", job, err); });

/* ---------------- reports worker (ExcelJS + Puppeteer → private storage) ---------------- */
const reportsWorker = new Worker(
  "reports",
  async (job) => {
    if (job.name !== "report.generate") return;
    const { reportId } = job.data as { reportId: string };
    const run = await prisma.reportRun.findUnique({ where: { id: reportId } });
    if (!run || !["QUEUED", "PROCESSING"].includes(run.status)) return;
    const parsed = reportRequest.safeParse({ type: run.type, params: run.params, paramsLabel: run.paramsLabel });
    const profile = await prisma.userProfile.findUnique({ where: { id: run.requestedBy }, include: { roles: { include: { role: { include: { rolePerms: { include: { permission: true } } } } } } } });
    if (!parsed.success || !canAccessReport(profilePermissions(profile), profile?.roles.map(r => r.role.code) ?? [], run.type)) throw new Error("Report authorization or parameters no longer valid");
    const claimed = await prisma.reportRun.updateMany({ where: { id: reportId, status: { in: ["QUEUED", "PROCESSING"] } }, data: { status: "PROCESSING", progress: 30 } });
    if (claimed.count !== 1) return;

    let fileName: string; let mime: string; let buffer: Buffer;
    if (run.type === "PAYSLIP") {
      // PDF via Puppeteer (server-side only — never in the browser)
      const { default: puppeteer } = await import("puppeteer");
      if (parsed.data.type !== "PAYSLIP") throw new Error("Invalid payslip request");
      const line = await prisma.employeePayroll.findFirst({ where: { id: parsed.data.params.employeePayrollId, run: { status: "RELEASED" }, payslip: { isNot: null } } });
      if (!line) throw new Error("Released payslip no longer available");
      const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const html = `<html><body style="font-family:Inter,Arial;padding:32px">
        <h2>Government HRIS — Payslip</h2>
        <p>${escapeHtml(JSON.stringify(line.snapshot))}</p>
        <p>Net: ${escapeHtml(line.net.toString())}</p></body></html>`;
      const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox"] });
      try {
        const page = await browser.newPage();
        await page.setJavaScriptEnabled(false);
        await page.setRequestInterception(true);
        page.on("request", request => { void request.abort().catch(() => undefined); });
        await page.setContent(html, { waitUntil: "domcontentloaded" });
        buffer = Buffer.from(await page.pdf({ format: "A4", printBackground: true }));
      } finally { await browser.close(); }
      fileName = `payslip_${reportId}.pdf`; mime = "application/pdf";
    } else {
      // Excel via ExcelJS
      const ExcelJS = (await import("exceljs")).default;
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet(run.type);
      ws.addRow(["Government HRIS", run.type, run.paramsLabel, new Date().toISOString()]);
      ws.addRow([]);
      if (run.type === "EMPLOYEE_LIST") {
        ws.addRow(["Employee No", "Name", "Grade-Step", "Status"]);
        for (const e of await prisma.employee.findMany()) ws.addRow([e.employeeNo, `${e.lastName}, ${e.firstName}`, `${e.salaryGrade}-${e.salaryStep}`, e.status]);
      }
      buffer = Buffer.from(await wb.xlsx.writeBuffer());
      fileName = `${run.type.toLowerCase()}_${reportId}.xlsx`; mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }

    // Each attempt gets a distinct object; a losing retry must never overwrite a committed report.
    const path = `reports/${reportId}/${randomUUID()}/${fileName}`;
    const artifact = { name: fileName, mime, storagePath: path, sizeBytes: buffer.byteLength };
    const result = await publishReportArtifact(artifact, {
      upload: async item => {
        const { error } = await storage.storage.from("hris-private").upload(item.storagePath, buffer, { contentType: item.mime, upsert: false });
        if (error) throw new Error("Report object upload failed; inspect storage separately");
      },
      finalize: item => finalizeReport(prisma, reportId, item),
      isReferenced: async objectPath => (await prisma.generatedFile.count({ where: { storagePath: objectPath } })) > 0,
      remove: async objectPath => {
        const { error } = await storage.storage.from("hris-private").remove([objectPath]);
        if (error) throw new Error("Report object cleanup failed");
      },
    });
    if (result !== "committed") {
      log("report.duplicate_attempt", { reportId, disposition: result });
      return;
    }
    log("report.done", { reportId });
  },
  { connection, concurrency: 2 },
);
reportsWorker.on("failed", (job, err) => {
  if (job && job.attemptsMade >= (job.opts.attempts ?? 3)) {
    reportFailure("reports", job, err);
    void prisma.reportRun.updateMany({ where: { id: String((job.data as { reportId?: string }).reportId), status: { in: ["QUEUED", "PROCESSING"] } }, data: { status: "FAILED" } }).catch(() => log("report.failure_state_write_failed", { jobId: job.id }));
  }
});

/* ---------------- housekeeping ---------------- */
const events = new QueueEvents("payroll", { connection });
events.on("completed", ({ jobId }) => log("queue.completed", { queue: "payroll", jobId }));
const dependencyError = (component: string) => (error: Error) => log("dependency.error", { component, error: error.name });
payrollWorker.on("error", dependencyError("payroll"));
reportsWorker.on("error", dependencyError("reports"));
events.on("error", dependencyError("events"));
connection.on("error", dependencyError("redis"));
dlq.on("error", dependencyError("dlq"));

// Opt-in recovery for audited queued intents only. Use a separate bounded producer
// connection; a Redis outage cannot stall the consumers' own connections.
let stopRecovery = false;
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let recoveryInFlight: Promise<unknown> | undefined;
const recoveryConnection = env.HRIS_RECONCILE_QUEUED === "1"
  ? new IORedis(env.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5000, commandTimeout: 5000 })
  : undefined;
const recoveryQueues = recoveryConnection ? {
  payroll: new Queue("payroll", { connection: recoveryConnection }),
  reports: new Queue("reports", { connection: recoveryConnection }),
} : undefined;
const recoveryCursor = {};
function scheduleRecovery() {
  if (stopRecovery || !recoveryQueues) return;
  recoveryTimer = setTimeout(() => {
    const queues = recoveryQueues;
    recoveryInFlight = reconcileQueued(prisma, queues, recoveryCursor)
      .then(stats => log("queue.reconcile", stats))
      .catch(() => log("queue.reconcile_failed"))
      .finally(() => { recoveryInFlight = undefined; scheduleRecovery(); });
  }, 30_000);
}
scheduleRecovery();

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopRecovery = true;
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryConnection?.disconnect();
  await recoveryInFlight;
  await Promise.allSettled([payrollWorker.close(), reportsWorker.close(), events.close(), dlq.close()]);
  if (recoveryQueues) await Promise.allSettled([recoveryQueues.payroll.close(), recoveryQueues.reports.close()]);
  connection.disconnect();
  await prisma.$disconnect();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
log("worker.started", { env: env.NODE_ENV });
