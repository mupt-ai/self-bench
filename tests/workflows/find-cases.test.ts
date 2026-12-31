import { expect, test } from "bun:test";
import { CancelledFailure } from "@temporalio/workflow";
import type { ReviewBatchProgress } from "../../src/code-review/batch.js";
import type { StepResult } from "../../src/generation/review/types.js";
import { findCases } from "../../src/workflows/code-review/find-cases.js";

const key = { orgId: 1, userId: 2, repoId: 3, id: "run" };
const rejected = { status: "rejected" as const, reason: "Does not correct a bug" };
type Traced = StepResult<{ original: number }>;
const from = (original: number): Traced => ({ status: "ok", original });

/** Runs the loop over scripted answers; an Error is a step whose answer never arrived. */
async function run(
  limit: number,
  traces: Record<number, Traced | Error>,
  verdicts: Record<number, StepResult> = {},
  unsaved: number[] = [],
  unreported?: Error,
) {
  const state: ReviewBatchProgress = {
    phase: "discovery",
    fixes: 0,
    read: 0,
    skipped: [],
    originals: [],
  };
  const calls: string[] = [];
  /** What each report showed as being checked, so progress is visible while a step runs. */
  const checking: number[] = [];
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
    publishCase: async (_key, pull) => {
      if (unsaved.includes(pull)) throw new Error("Access lost");
      return `case-${pull}`;
    },
  };
  await findCases(key, steps, state, async () => {
    const current = state.originals.find((original) => original.status === "checking");
    if (current && checking.at(-1) !== current.pull) checking.push(current.pull);
    if (unreported) throw unreported;
  });
  return { calls, state, checking };
}

test("tracing stops at enough originals, and each verified one is saved as it verifies", async () => {
  const { calls, state, checking } = await run(
    3,
    {
      30: from(7),
      31: rejected,
      32: { status: "failed" },
      33: from(7),
      34: from(8),
      35: from(9),
      36: from(10),
    },
    { 8: { status: "rejected", reason: "No verified P0 or P1 regression" } },
    [9],
  );
  expect(calls).toEqual([
    "trace 30",
    "trace 31",
    "trace 32",
    "trace 33",
    "trace 34",
    "trace 35",
    "verify 7 from 30,33",
    "verify 8 from 34",
    "verify 9 from 35",
  ]);
  expect(checking).toEqual([7, 8, 9]);
  expect(state).toEqual({
    phase: "verification",
    fixes: 7,
    read: 6,
    skipped: [{ pull: 31, reason: rejected.reason }, { pull: 32 }],
    originals: [
      { pull: 7, status: "task", caseId: "case-7" },
      { pull: 8, status: "rejected", reason: "No verified P0 or P1 regression" },
      { pull: 9, status: "failed" },
    ],
  });
});

test("nothing more is spent after a refusal or an answer that never arrived", async () => {
  for (const end of [{ status: "stopped" } as const, new Error("Worker lost")]) {
    const { calls, state } = await run(5, { 30: from(7), 31: end, 32: from(8) });
    expect(calls).toEqual(["trace 30", "trace 31"]);
    expect(state).toMatchObject({
      stopped: true,
      read: 2,
      skipped: [{ pull: 31 }],
      originals: [{ pull: 7, status: "queued" }],
    });
  }
});

test("cancelling the workflow is not mistaken for a lost answer", async () => {
  await expect(run(5, { 30: new CancelledFailure("cancelled") })).rejects.toThrow("cancelled");
});

test("a progress report that cannot be saved does not end a paid batch", async () => {
  const { calls, state } = await run(5, { 30: from(7) }, {}, [], new Error("Database unavailable"));
  expect(calls).toEqual(["trace 30", "verify 7 from 30"]);
  expect(state.originals).toEqual([{ pull: 7, status: "task", caseId: "case-7" }]);
  await expect(run(5, { 30: from(7) }, {}, [], new CancelledFailure("cancelled"))).rejects.toThrow(
    "cancelled",
  );
});
