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

const actor: AuthUser = { sub: "owner", email: "", fullName: "Owner", roleCodes: [], permissions: new Set(["reports.view"]) };
const admin: AuthUser = { ...actor, sub: "admin", permissions: new Set(["*"]) };

function fixture() {
  const prisma = {
    generatedFile: { findUnique: vi.fn().mockResolvedValue({ id: "file", storagePath: "reports/test.pdf" }) },
    reportRun: {
      findFirst: vi.fn().mockResolvedValue({ status: "DONE", requestedBy: actor.sub }),
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  return { prisma, controller: new ReportsController(prisma as never) };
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
      prisma.reportRun.findFirst.mockResolvedValue({ status, requestedBy: actor.sub });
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
    expect(prisma.reportRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { requestedBy: actor.sub } }));
  });
});
