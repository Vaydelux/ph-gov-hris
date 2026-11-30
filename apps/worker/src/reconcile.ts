import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";

type Lane = "payroll" | "reports";
type Cursor = { payroll?: string; reports?: string };
export type ReconcileStats = { scanned: number; enqueued: number; existing: number; review: number; errors: number };

const policies = {
  payroll: { prefix: "generate", name: "payroll.generate", entity: "PayrollRun", action: "payroll.queue_generate", field: "runId", backoff: 5000 },
  reports: { prefix: "report", name: "report.generate", entity: "ReportRun", action: "report.request", field: "reportId", backoff: 4000 },
} as const;

/** A bounded page per lane, with a forward cursor so retained jobs cannot starve newer intents.
 * Existing job records (including terminal or legacy IDs) are not retried or removed.
 * Only audited, still-QUEUED intents are eligible; never revive COMPUTING/PROCESSING/FAILED.
 */
export async function reconcileQueued(
  db: PrismaClient,
  queues: Record<Lane, Pick<Queue, "getJob" | "add">>,
  cursor: Cursor,
  now = new Date(),
  pageSize = 50,
): Promise<ReconcileStats> {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error("Invalid reconciliation page size");
  const cutoff = new Date(now.getTime() - 120_000);
  const stats: ReconcileStats = { scanned: 0, enqueued: 0, existing: 0, review: 0, errors: 0 };
  const select = { id: true } as const;
  for (const lane of ["payroll", "reports"] as const) {
    const policy = policies[lane];
    const where = { status: "QUEUED" as const, createdAt: { lte: cutoff }, ...(cursor[lane] ? { id: { gt: cursor[lane] } } : {}) };
    const rows = lane === "payroll"
      ? await db.payrollRun.findMany({ where: { ...where, period: { closed: false } }, orderBy: { id: "asc" }, take: pageSize, select })
      : await db.reportRun.findMany({ where, orderBy: { id: "asc" }, take: pageSize, select });
    cursor[lane] = rows.length === pageSize ? rows[rows.length - 1].id : undefined;
    const audits = await db.auditLog.findMany({
      where: { entity: policy.entity, action: policy.action, entityId: { in: rows.map(row => row.id) } },
      select: { entityId: true }, distinct: ["entityId"],
    });
    const audited = new Set(audits.map(audit => audit.entityId));
    for (const row of rows) {
      stats.scanned++;
      if (!audited.has(row.id)) { stats.review++; continue; }
      try {
        const queue = queues[lane];
        const id = policy.prefix + "-" + row.id;
        const job = await queue.getJob(id) ?? await queue.getJob(policy.prefix + ":" + row.id);
        if (job) {
          const state = await job.getState();
          if (["completed", "failed", "unknown"].includes(state)) stats.review++;
          else stats.existing++;
          continue;
        }
        // Re-read state after checking Redis; competing delivery remains safe via job ID and worker CAS.
        const current = lane === "payroll"
          ? await db.payrollRun.findFirst({ where: { id: row.id, status: "QUEUED", period: { closed: false } }, select })
          : await db.reportRun.findFirst({ where: { id: row.id, status: "QUEUED" }, select });
        if (!current) continue;
        await queue.add(policy.name, { [policy.field]: row.id }, {
          jobId: id, attempts: 3, backoff: { type: "exponential", delay: policy.backoff }, removeOnComplete: 200,
        });
        stats.enqueued++;
      } catch { stats.errors++; }
    }
  }
  return stats;
}
