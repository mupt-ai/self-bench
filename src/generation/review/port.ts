import type { DatasetKey, Gate } from "./types.js";

/** Signed callback to the API. No credentials or repository code pass through Temporal. */
export interface ReviewSourcePort {
  discover(key: DatasetKey): Promise<number[]>;
  mine(key: DatasetKey, pull: number): Promise<Gate<{ original: number }>>;
  generate(
    key: DatasetKey,
    pull: number,
    fixes: number[],
  ): Promise<Gate<{ ok: true } | { stopped: true }>>;
  authorizePublish(key: DatasetKey): Promise<void>;
}
