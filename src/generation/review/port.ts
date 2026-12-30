import type { DatasetKey, FixScan, StepResult } from "./types.js";

/** Signed callback to the API. No credentials or repository code pass through Temporal. */
export interface ReviewSourcePort {
  discover(key: DatasetKey): Promise<FixScan>;
  trace(key: DatasetKey, fix: number): Promise<StepResult<{ original: number }>>;
  generate(key: DatasetKey, pull: number, fixes: number[]): Promise<StepResult>;
  authorizePublish(key: DatasetKey): Promise<void>;
}
