import type { ReviewBug } from "../grading/index.js";

/** Read-only review evidence. The legacy Harbor verifier is no longer generated. */
export function reviewTaskFiles(seed: { bugs: ReviewBug[] }, diff: string) {
  const evidence = [
    ["environment/review.diff", diff],
    ["tests/bugs.json", JSON.stringify(seed.bugs, null, 2)],
  ] as const;
  return evidence.map(([path, text]) => ({ path, text, sizeBytes: Buffer.byteLength(text) }));
}
