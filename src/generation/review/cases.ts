import type { ReviewCase } from "../../code-review/history/index.js";
import type { PullRecord } from "./types.js";

export function casesFrom(records: readonly PullRecord[]): ReviewCase[] {
  return records.flatMap(({ candidate }) =>
    candidate?.protocol === "validationbench-v1" ? [candidate] : [],
  );
}
