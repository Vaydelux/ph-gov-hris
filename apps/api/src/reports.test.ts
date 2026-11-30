import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "./auth";

const mocks = vi.hoisted(() => ({ sign: vi.fn(), bucket: vi.fn(), add: vi.fn() }));
vi.mock("bullmq", () => ({ Queue: class { add = mocks.add; } }));
vi.mock("ioredis", () => ({ default: class {} }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ storage: { from: mocks.bucket } }) }));
vi.mock("./platform", () => ({
  env: { REDIS_URL: "redis://localhost:6379", SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "fixture-only", SUPABASE_JWKS_URL: "https://example.supabase.co/auth/v1/.well-known/jwks.json" },
  PrismaService: class PrismaService {},
  writeAudit: vi.fn(),
}));
import { ReportsController } from "./reports";

const actor: AuthUser = { sub: "owner", email: "", fullName: "Owner", roleCodes: ["HR_OFFICER"], permissions: new Set(["reports.view", "employees.read"]) };
const admin: AuthUser = { ...actor, sub: "admin", permissions: new Set(["*"]) };

function fixture() {
  const prisma = {
    generatedFile: { findUnique: vi.fn().mockResolvedValue({ id: "file", storagePath: "reports/test.pdf" }) },
    reportRun: {
      findFirst: vi.fn().mockResolvedValue({ status: "DONE", type: "EMPLOYEE_LIST", requestedBy: actor.sub }),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue({ id: "report", type: "EMPLOYEE_LIST", status: "QUEUED", requestedBy: actor.sub }),
      create: vi.fn().mockResolvedValue({ id: "report", status: "QUEUED" }),
    },
  };
  const tx = { reportRun: prisma.reportRun, employeePayroll: { findFirst: vi.fn().mockResolvedValue(null) }, payrollRun: { findFirst: vi.fn().mockResolvedValue(null) } };
  const transaction = vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx));
  return { prisma, tx, transaction, controller: new ReportsController({ ...prisma, $transaction: transaction } as never) };
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.bucket.mockReturnValue({ createSignedUrl: mocks.sign });
  mocks.sign.mockResolvedValue({ data: { signedUrl: "https://example.test/signed" }, error: null });
});
describe("report download authorization", () => {
  it("signs only a completed owned report, in the private bucket", async () => {
    const { controller } = fixture();
    expect(await controller.download("file", actor)).toEqual({ url: "https://example.test/signed", expiresInSec: 300 });
    expect(mocks.bucket).toHaveBeenCalledWith("hris-private");
    expect(mocks.sign).toHaveBeenCalledWith("reports/test.pdf", 300);
  });
  it("rejects another user's report before calling storage", async () => {
    const { controller } = fixture();
    await expect(controller.download("file", { ...actor, sub: "other" })).rejects.toThrow();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it("allows a completed report for the existing wildcard administrator", async () => {
    const { controller } = fixture();
    await expect(controller.download("file", admin)).resolves.toMatchObject({ expiresInSec: 300 });
  });
  it("rejects orphaned files even for wildcard administrators", async () => {
    const { controller, prisma } = fixture();
    prisma.reportRun.findFirst.mockResolvedValue(null);
    await expect(controller.download("file", admin)).rejects.toThrow();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it("rejects incomplete and failed report records", async () => {
    const { controller, prisma } = fixture();
    for (const status of ["QUEUED", "PROCESSING", "FAILED"]) {
      prisma.reportRun.findFirst.mockResolvedValue({ status, type: "EMPLOYEE_LIST", requestedBy: actor.sub });
      await expect(controller.download("file", actor)).rejects.toThrow();
    }
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it("handles absent file and signing failure without returning a URL", async () => {
    const { controller, prisma } = fixture();
    prisma.generatedFile.findUnique.mockResolvedValueOnce(null);
    await expect(controller.download("file", actor)).rejects.toThrow();
    expect(mocks.sign).not.toHaveBeenCalled();
    mocks.sign.mockResolvedValueOnce({ data: null, error: { message: "fixture failure" } });
    await expect(controller.download("file", actor)).rejects.toThrow();
  });
  it("lists only the requesting user's reports", async () => {
    const { controller, prisma } = fixture();
    await controller.list(actor);
    expect(prisma.reportRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { requestedBy: actor.sub, type: { in: ["EMPLOYEE_LIST"] } } }));
  });
  it("rejects unsupported report types and unexpected params before database access", async () => {
    const { controller, transaction } = fixture();
    await expect(controller.request({ type: "DTR", params: {}, paramsLabel: "" }, actor)).rejects.toThrow();
    await expect(controller.request({ type: "EMPLOYEE_LIST", params: { extra: "x" }, paramsLabel: "" }, actor)).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
  });
  it("requires the underlying data capability for requests and downloads", async () => {
    const { controller, transaction } = fixture();
    const basic = { ...actor, permissions: new Set(["reports.view"]) };
    await expect(controller.request({ type: "EMPLOYEE_LIST", params: {}, paramsLabel: "" }, basic)).rejects.toThrow();
    await expect(controller.download("file", basic)).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
  it("persists a report before enqueueing with a stable supported job ID", async () => {
    const { controller, transaction } = fixture();
    await expect(controller.request({ type: "EMPLOYEE_LIST", params: {}, paramsLabel: "" }, actor)).resolves.toEqual({ id: "report", status: "QUEUED" });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(mocks.add).toHaveBeenCalledWith("report.generate", { reportId: "report" }, expect.objectContaining({ jobId: "report-report" }));
  });
  it("allows only the owner to retry delivery of a queued report", async () => {
    const { controller, prisma } = fixture();
    await expect(controller.retryDelivery("report", { ...actor, sub: "other" })).rejects.toThrow();
    expect(mocks.add).not.toHaveBeenCalled();
    await expect(controller.retryDelivery("report", actor)).resolves.toMatchObject({ status: "QUEUED" });
    prisma.reportRun.findUnique.mockResolvedValue({ id: "report", type: "EMPLOYEE_LIST", status: "DONE", requestedBy: actor.sub });
    await expect(controller.retryDelivery("report", actor)).rejects.toThrow();
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });
  it("allows released registers only and rejects team attendance exports",async()=>{
    const {controller,tx,transaction}=fixture();
    const payroll={...actor,permissions:new Set(["reports.view","payroll.read"])};
    const params={runId:"12345678-1234-4234-8234-123456789abc"};
    await expect(controller.request({type:"PAYROLL_REGISTER",params,paramsLabel:""},payroll)).rejects.toThrow();
    tx.payrollRun.findFirst.mockResolvedValueOnce({id:params.runId});
    await expect(controller.request({type:"PAYROLL_REGISTER",params,paramsLabel:""},payroll)).resolves.toMatchObject({status:"QUEUED"});
    const team={...actor,roleCodes:["SUPERVISOR"],permissions:new Set(["reports.view","attendance.read"])};
    await expect(controller.request({type:"ATTENDANCE_SUMMARY",params:{ym:"2026-11"},paramsLabel:""},team)).rejects.toThrow();
    await expect(controller.request({type:"ATTENDANCE_SUMMARY",params:{ym:"2026-13"},paramsLabel:""},admin)).rejects.toThrow();
    expect(transaction).toHaveBeenCalledTimes(2);
  });
  it("rejects non-released payslips without creating a report", async () => {
    const { controller, prisma } = fixture();
    await expect(controller.request({ type: "PAYSLIP", params: { employeePayrollId: "12345678-1234-4234-8234-123456789abc" }, paramsLabel: "" }, { ...actor, permissions: new Set(["reports.view", "payroll.read"]) })).rejects.toThrow();
    expect(prisma.reportRun.create).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
  });
  it("surfaces queue unavailability without losing the saved report ID", async () => {
    const { controller, prisma } = fixture();
    mocks.add.mockRejectedValueOnce(new Error("fixture queue unavailable"));
    await expect(controller.request({ type: "EMPLOYEE_LIST", params: {}, paramsLabel: "" }, actor)).rejects.toMatchObject({ response: { code: "QUEUE_UNAVAILABLE", reportId: "report" } });
    expect(prisma.reportRun.create).toHaveBeenCalledTimes(1);
  });
  it("omits private storage paths and excludes capabilities the requester no longer holds", async () => {
    const { controller, prisma } = fixture();
    const date = new Date("2026-11-30T00:00:00Z");
    prisma.reportRun.findMany.mockResolvedValue([{ id: "report", type: "EMPLOYEE_LIST", paramsLabel: "Full scope", status: "DONE", progress: 100, requestedBy: actor.sub, createdAt: date, completedAt: date, fileId: "file", file: { id: "file", name: "report.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sizeBytes: 1025, createdAt: date } }] as never);
    const [row] = await controller.list(actor);
    expect(row.requestedByName).toBe("Owner");
    expect(row.file).toMatchObject({ id: "file", sizeKb: 2 });
    expect(row.file).not.toHaveProperty("storagePath");
    expect(prisma.reportRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ include: { file: { select: { id: true, name: true, mime: true, sizeBytes: true, createdAt: true } } } }));
    await controller.list({ ...actor, permissions: new Set(["reports.view"]) });
    expect(prisma.reportRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { requestedBy: actor.sub, type: { in: [] } } }));
  });
  it("does not let a team-scoped supervisor export the organization-wide employee list", async () => {
    const { controller, transaction, prisma } = fixture();
    const supervisor = { ...actor, roleCodes: ["SUPERVISOR"] };
    await expect(controller.request({ type: "EMPLOYEE_LIST", params: {}, paramsLabel: "" }, supervisor)).rejects.toThrow();
    await expect(controller.download("file", supervisor)).rejects.toThrow();
    await controller.list(supervisor);
    expect(prisma.reportRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { requestedBy: actor.sub, type: { in: [] } } }));
    expect(transaction).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });
});
