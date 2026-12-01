import type { PrismaClient } from "@prisma/client";

export interface ReportArtifact {
  name: string;
  mime: string;
  storagePath: string;
  sizeBytes: number;
}

/** One winner commits metadata, report state and notification; storage is external. */
export async function finalizeReport(prisma: PrismaClient, reportId: string, artifact: ReportArtifact): Promise<boolean> {
  return prisma.$transaction(async tx => {
    const changed = await tx.reportRun.updateMany({
      where: { id: reportId, status: "PROCESSING" },
      data: { status: "DONE", progress: 100, completedAt: new Date() },
    });
    if (changed.count !== 1) return false;
    const run = await tx.reportRun.findUniqueOrThrow({ where: { id: reportId } });
    const file = await tx.generatedFile.create({ data: artifact });
    await tx.reportRun.update({ where: { id: reportId }, data: { fileId: file.id } });
    await tx.notification.create({
      data: { userId: run.requestedBy, type: "REPORT", title: "Report ready",
        body: `${run.type} has been generated and stored privately.`, link: "/reports" },
    });
    return true;
  });
}
