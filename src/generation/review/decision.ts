import type { ReviewCase } from "../../code-review/history/index.js";
import type { DatasetDecision } from "./types.js";

/**
 * Why a decision cannot be published, or undefined when it can: every ID names a case of this run,
 * none is decided twice, and no case is both accepted and rejected.
 */
export function checkDecision(
  cases: readonly Pick<ReviewCase, "id">[],
  decision: DatasetDecision,
): string | undefined {
  const known = new Set(cases.map((c) => c.id));
  const ids = [...decision.accept, ...decision.reject];
  if (new Set(ids).size !== ids.length) return "A case is decided more than once";
  if (!ids.every((id) => known.has(id))) return "A decided case is not part of this run";
  if (ids.length !== known.size) return "Decide every candidate before publishing";
  return undefined;
}
