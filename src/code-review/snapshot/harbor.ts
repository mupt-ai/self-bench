import type { ReviewBug } from "../grading/index.js";
import type { ReviewSnapshot } from "./index.js";

/** Read-only review evidence. The legacy Harbor verifier is no longer generated. */
export async function reviewTaskFiles(
  seed: ReviewSnapshot["point"] & { bugs: ReviewBug[] },
  snapshot: ReviewSnapshot,
) {
  const evidence = [
    ["environment/review.diff", snapshot.diff],
    ["tests/bugs.json", JSON.stringify(seed.bugs, null, 2)],
  ] as const;
  return evidence.map(([path, text]) => ({ path, text, sizeBytes: Buffer.byteLength(text) }));
}
