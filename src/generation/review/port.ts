import type { Candidate } from "../../code-review/history/index.js";
import type { RegressionPlan } from "../../code-review/history/regression.js";
import type { Phase } from "../regressions/replay.js";
import type { DatasetKey, DiscoverySource, Gate } from "./types.js";

/**
 * What the worker asks of the API for a dataset run. Only the API can read GitHub history with the
 * member's OAuth token, so every call is a grant-signed request the API answers (callback.ts).
 * A gate's verdict comes back as `{ rejected }`; anything else that goes wrong is an error.
 */
export interface ReviewSourcePort {
  /** Recent PR numbers from one source, at most `scanLimit`. The frozen source is never asked. */
  discover(key: DatasetKey, source: DiscoverySource, scanLimit: number): Promise<number[]>;
  /** Reconstructs the case evidence (incident or addressed feedback) for one PR. */
  reconstruct(key: DatasetKey, pull: number): Promise<Gate<{ candidates: Candidate[] }>>;
  /** Investigates causality: the PR that introduced the fix's regression, and its replay plan. */
  trace(key: DatasetKey, pull: number): Promise<Gate<{ plan: RegressionPlan }>>;
  validate(key: DatasetKey, pull: number): Promise<Gate<{ ok: true }>>;
  /** One phase's replay archive, built from the PR's stored plan. */
  archive(key: DatasetKey, pull: number, phase: Phase): Promise<Uint8Array>;
}
