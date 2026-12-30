import { expect, test } from "bun:test";
import { CancelledFailure } from "@temporalio/workflow";
import type { StepResult } from "../../src/generation/review/types.js";
import { type DatasetPhase, findCases } from "../../src/workflows/code-review/find-cases.js";

const key = { orgId: 1, userId: 2, repoId: 3, id: "run" };
const rejected = { status: "rejected" as const, reason: "Does not correct a bug" };
type Traced = StepResult<{ original: number }>;
const from = (original: number): Traced => ({ status: "ok", original });

/** Runs the loop over scripted answers; an Error is a step whose answer never arrived. */
async function run(
  limit: number,
  traces: Record<number, Traced | Error>,
  verdicts: Record<number, StepResult> = {},
) {
  const state: DatasetPhase = {
    run: key.id,
    phase: "discovery",
    cases: [],
    kept: [],
    total: 0,
    completed: 0,
    found: 0,
  };
  const calls: string[] = [];
  const steps: Parameters<typeof findCases>[1] = {
    discoverFixes: async () => ({ fixes: Object.keys(traces).map(Number), limit }),
    traceFix: async (_key, fix) => {
      calls.push(`trace ${fix}`);
      const answer = traces[fix];
      if (!answer || answer instanceof Error) throw answer;
      return answer;
    },
    generateValidationCase: async (_key, pull, fixes) => {
      calls.push(`verify ${pull} from ${fixes}`);
      return verdicts[pull] ?? { status: "ok" };
    },
  };
  const summary = await findCases(key, steps, state);
  return { calls, state, summary };
}

test("tracing stops at enough originals, and fixes of one original are verified together", async () => {
  const { calls, state, summary } = await run(
    2,
    { 30: from(7), 31: rejected, 32: { status: "failed" }, 33: from(7), 34: from(8), 35: from(9) },
    { 8: { status: "rejected", reason: "No verified P0 or P1 regression" } },
  );
  expect(calls).toEqual([
    "trace 30",
    "trace 31",
    "trace 32",
    "trace 33",
    "trace 34",
    "verify 7 from 30,33",
    "verify 8 from 34",
  ]);
  expect(state).toMatchObject({ kept: [7], found: 2, total: 2, completed: 2 });
  expect(summary).toEqual({
    scanned: 5,
    candidates: 1,
    rejected: [
      { pull: 31, reason: rejected.reason },
      { pull: 8, reason: "No verified P0 or P1 regression" },
    ],
    failed: [32],
  });
});

test("nothing more is spent after a refusal or an answer that never arrived", async () => {
  for (const end of [{ status: "stopped" } as const, new Error("Worker lost")]) {
    const { calls, summary } = await run(5, { 30: from(7), 31: end, 32: from(8) });
    expect(calls).toEqual(["trace 30", "trace 31"]);
    expect(summary).toMatchObject({ scanned: 2, stopped: true, candidates: 0, failed: [31, 7] });
  }
});

test("cancelling the workflow is not mistaken for a lost answer", async () => {
  await expect(run(5, { 30: new CancelledFailure("cancelled") })).rejects.toThrow("cancelled");
});
