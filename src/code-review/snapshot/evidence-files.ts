import type { ReviewCase } from "../history/index.js";
import type { ReviewSnapshot } from "./index.js";

/** Private evidence, not a runnable dataset or an input to the reviewer under evaluation. */
export function validationEvidenceFiles(seed: ReviewCase, snapshot: ReviewSnapshot) {
  const files: [string, string][] = [
    ["review.diff", snapshot.diff],
    ["rubric.json", JSON.stringify(seed.bugs, null, 2)],
    ["provenance.json", JSON.stringify(seed.validation ?? seed.provenance, null, 2)],
  ];
  return files.map(([path, text]) => ({ path, sizeBytes: Buffer.byteLength(text), text }));
}
