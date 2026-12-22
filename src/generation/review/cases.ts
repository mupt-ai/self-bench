import { addCandidate, type Candidate, type ReviewCase } from "../../code-review/history/index.js";
import { caseVersionId } from "../../code-review/store.js";
import type { PullRecord } from "./types.js";

/** What a run can publish: its verified candidates when it verifies, otherwise its reconstructed ones. */
export function evidenceOf(verify: boolean, records: readonly PullRecord[]): Candidate[] {
  return records.flatMap((r) => (verify ? (r.verified ?? []) : (r.candidates ?? [])));
}

/**
 * The cases a run's candidates make, each with the version ID a person decides on (its content
 * address, the ID the store saves it under). Same PRs, same IDs.
 */
export function versionedCases(
  repository: string,
  verify: boolean,
  records: readonly PullRecord[],
): ReviewCase[] {
  return casesFrom(repository, evidenceOf(verify, records)).map((seed) => ({
    ...seed,
    id: caseVersionId(seed),
  }));
}

/**
 * The cases a run's candidates make. Evidence on the same base and head is one case with several
 * bugs (addCandidate), so the IDs match what a person saw before publication.
 */
export function casesFrom(repository: string, candidates: readonly Candidate[]): ReviewCase[] {
  const cases = new Map<string, ReviewCase>();
  for (const candidate of candidates) addCandidate(cases, repository, candidate);
  return [...cases.values()];
}
