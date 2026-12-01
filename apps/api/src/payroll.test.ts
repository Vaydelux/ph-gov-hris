import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./platform", () => ({
  env: { REDIS_URL: "redis://127.0.0.1:6379", SUPABASE_JWKS_URL: "https://example.supabase.co/auth/v1/.well-known/jwks.json" },
  PrismaService: class PrismaService {},
  writeAudit: async (prisma: any, audit: any) =>
    prisma.auditLog.create({ data: { ...audit, before: audit.before ?? undefined, after: audit.after ?? undefined } }),
  structuredLog: () => undefined,
}));

import { PayrollService } from "./payroll";
import type { AuthUser } from "./auth";

const actor = {
  sub: "actor-1",
  email: "payroll@example.test",
  fullName: "Payroll Officer",
  roleCodes: ["PAYROLL"],
  permissions: new Set(["payroll.verify", "payroll.release"]),
} as AuthUser;

function serviceFor(tx: any) {
  let committed = false;
  const prisma = {
    $transaction: async (work: (transaction: any) => Promise<unknown>) => {
      const result = await work(tx);
      committed = true;
      return result;
    },
  };
  const service = Object.create(PayrollService.prototype) as PayrollService;
  Object.defineProperty(service, "prisma", { value: prisma, writable: true });
  return { service, committed: () => committed };
}

describe("payroll state and audit transaction integrity", () => {
  beforeEach(() => vi.clearAllMocks());

  it("writes the verification audit in the same transaction as a compare-and-set transition", async () => {
    const computed = { id: "run-1", status: "COMPUTED" };
    const verified = { id: "run-1", status: "VERIFIED" };
    const tx = {
      payrollRun: {
        findUnique: vi.fn().mockResolvedValueOnce(computed).mockResolvedValueOnce(verified),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
    };
    const { service, committed } = serviceFor(tx);
    const result = await service.verify("run-1", actor);

    expect(result.status).toBe("VERIFIED");
    expect(tx.payrollRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", status: "COMPUTED" },
    }));
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: "payroll.verify",
        before: { status: "COMPUTED" },
        after: { status: "VERIFIED" },
      }),
    }));
    expect(committed()).toBe(true);
  });

  it("rejects a stale concurrent transition and does not write a misleading audit event", async () => {
    const tx = {
      payrollRun: {
        findUnique: vi.fn().mockResolvedValue({ id: "run-1", status: "COMPUTED" }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      auditLog: { create: vi.fn() },
    };
    const { service, committed } = serviceFor(tx);
    await expect(service.verify("run-1", actor)).rejects.toThrow(/changed while this action/i);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(committed()).toBe(false);
  });

  it("rolls back a state transition when its audit insert fails", async () => {
    const tx = {
      payrollRun: {
        findUnique: vi.fn().mockResolvedValueOnce({ id: "run-1", status: "COMPUTED" }).mockResolvedValueOnce({ id: "run-1", status: "VERIFIED" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: vi.fn().mockRejectedValue(new Error("audit storage unavailable")) },
    };
    const { service, committed } = serviceFor(tx);
    await expect(service.verify("run-1", actor)).rejects.toThrow("audit storage unavailable");
    expect(committed()).toBe(false);
  });

  it("releases payslips, attendance, state and audit as one transaction", async () => {
    const period = { label: "2026-11", from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-30T00:00:00Z") };
    const approved = { id: "run-1", status: "APPROVED", period,employeeCount:1,gross:"1234.56",deductions:"0.00", net: { toString: () => "1234.56" } };
    const released = { ...approved, status: "RELEASED" };
    const tx = {
      payrollRun: {
        findUnique: vi.fn().mockResolvedValueOnce(approved).mockResolvedValueOnce(released),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue(released),
      },
      employeePayroll: { findMany: vi.fn().mockResolvedValue([{ id: "line-1", employeeId: "employee-1", loan: "0.00",gross:"1234.56",totalDeduct:"0.00",net:"1234.56" }]) },
      $queryRaw:vi.fn().mockResolvedValue([{count:0n}]),
      payrollAttendanceSnapshot:{count:vi.fn().mockResolvedValue(1)},
      payslip: { findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn().mockResolvedValue({ count: 1 }) },
      employeeLoan: { findFirst: vi.fn() },
      loanLedgerEntry: { upsert: vi.fn(), count: vi.fn().mockResolvedValue(0) },
      attendanceDay: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
    };
    const { service, committed } = serviceFor(tx);
    const result = await service.release("run-1", actor);

    expect(result.status).toBe("RELEASED");
    expect(tx.payrollRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", status: "APPROVED" },
    }));
    expect(tx.payslip.createMany).toHaveBeenCalledTimes(1);
    expect(tx.attendanceDay.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: "payroll.release",
        before: { status: "APPROVED" },
        after: expect.objectContaining({ status: "RELEASED", net: "1234.56", payslips: 1 }),
      }),
    }));
    expect(committed()).toBe(true);
  });

  it("rejects a competing release and leaves no audit record", async () => {
    const period = { label: "2026-11", from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-30T00:00:00Z") };
    const approved = { id: "run-1", status: "APPROVED", period, net: { toString: () => "1234.56" } };
    const tx = {
      payrollRun: {
        findUnique: vi.fn().mockResolvedValue(approved),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      $queryRaw:vi.fn().mockResolvedValue([{count:0n}]),
      employeePayroll: { findMany: vi.fn().mockResolvedValue([]) },
      payslip: { findFirst: vi.fn(), create: vi.fn() },
      employeeLoan: { findFirst: vi.fn() },
      loanLedgerEntry: { upsert: vi.fn() },
      attendanceDay: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      auditLog: { create: vi.fn() },
    };
    const { service, committed } = serviceFor(tx);
    await expect(service.release("run-1", actor)).rejects.toThrow(/changed while release/i);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(committed()).toBe(false);
  });
});
