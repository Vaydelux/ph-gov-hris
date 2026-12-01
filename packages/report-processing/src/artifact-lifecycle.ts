import type { ReportArtifact } from "./finalize-report";

export type PublicationResult = "committed" | "loser-removed" | "loser-retained";
export interface ArtifactPorts {
  upload: (artifact: ReportArtifact) => Promise<void>;
  finalize: (artifact: ReportArtifact) => Promise<boolean>;
  isReferenced: (path: string) => Promise<boolean>;
  remove: (path: string) => Promise<void>;
}

/** Requires a fresh attempt-specific object key, never a shared or reused key.
 * An ambiguous upload or database commit must retain the object for operator review.
 * Only a positively confirmed losing attempt may be deleted, after checking metadata.
 */
export async function publishReportArtifact(artifact: ReportArtifact, ports: ArtifactPorts): Promise<PublicationResult> {
  await ports.upload(artifact);
  const committed = await ports.finalize(artifact); // rejection: never guess whether commit happened
  if (committed) return "committed";
  try {
    if (await ports.isReferenced(artifact.storagePath)) return "loser-retained";
    await ports.remove(artifact.storagePath);
    return "loser-removed";
  } catch {
    return "loser-retained"; // do not turn cleanup failure into another report attempt
  }
}
