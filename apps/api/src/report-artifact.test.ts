import { describe, expect, it, vi } from "vitest";
import { publishReportArtifact } from "../../../packages/report-processing/src/artifact-lifecycle";

const artifact = { name: "synthetic.pdf", mime: "application/pdf", storagePath: "reports/fixture/attempt/synthetic.pdf", sizeBytes: 10 };
const fixture = () => ({
  upload: vi.fn().mockResolvedValue(undefined),
  finalize: vi.fn().mockResolvedValue(true),
  isReferenced: vi.fn().mockResolvedValue(false),
  remove: vi.fn().mockResolvedValue(undefined),
});
describe("report artifact publication", () => {
  it("uploads before committing metadata and preserves the winning object", async () => {
    const ports = fixture();
    expect(await publishReportArtifact(artifact, ports)).toBe("committed");
    expect(ports.upload.mock.invocationCallOrder[0]).toBeLessThan(ports.finalize.mock.invocationCallOrder[0]);
    expect(ports.remove).not.toHaveBeenCalled();
  });
  it("does not publish metadata or delete an object after an ambiguous upload", async () => {
    const ports = fixture();
    ports.upload.mockRejectedValue(new Error("upload response lost"));
    await expect(publishReportArtifact(artifact, ports)).rejects.toThrow();
    expect(ports.finalize).not.toHaveBeenCalled();
    expect(ports.remove).not.toHaveBeenCalled();
  });
  it("retains the object when the database commit result is unknown", async () => {
    const ports = fixture();
    ports.finalize.mockRejectedValue(new Error("database connection lost"));
    await expect(publishReportArtifact(artifact, ports)).rejects.toThrow();
    expect(ports.remove).not.toHaveBeenCalled();
  });
  it("deletes only the positively confirmed unreferenced losing object", async () => {
    const ports = fixture();
    ports.finalize.mockResolvedValue(false);
    expect(await publishReportArtifact(artifact, ports)).toBe("loser-removed");
    expect(ports.isReferenced).toHaveBeenCalledWith(artifact.storagePath);
    expect(ports.remove).toHaveBeenCalledTimes(1);
    expect(ports.remove).toHaveBeenCalledWith(artifact.storagePath);
  });
  it("does not delete a referenced object even if finalization returns false", async () => {
    const ports = fixture();
    ports.finalize.mockResolvedValue(false);
    ports.isReferenced.mockResolvedValue(true);
    expect(await publishReportArtifact(artifact, ports)).toBe("loser-retained");
    expect(ports.remove).not.toHaveBeenCalled();
  });
  it("fails closed if the reference lookup is unavailable", async () => {
    const ports = fixture();
    ports.finalize.mockResolvedValue(false);
    ports.isReferenced.mockRejectedValue(new Error("database unavailable"));
    expect(await publishReportArtifact(artifact, ports)).toBe("loser-retained");
    expect(ports.remove).not.toHaveBeenCalled();
  });
  it("records a retained loser rather than retrying finalization on cleanup failure", async () => {
    const ports = fixture();
    ports.finalize.mockResolvedValue(false);
    ports.remove.mockRejectedValue(new Error("storage denied"));
    expect(await publishReportArtifact(artifact, ports)).toBe("loser-retained");
    expect(ports.finalize).toHaveBeenCalledTimes(1);
  });
});
