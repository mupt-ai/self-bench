import { expect, test } from "bun:test";
import { CancelledFailure } from "@temporalio/workflow";
import type { EvaluationBlocked, TrialGuardOutcome } from "../src/contracts/evaluation-guard.js";
import { solverTrialOutcome } from "../src/evaluation/failure-classifier.js";
import {
  type GuardedTrialDriver,
  type GuardPolicy,
  runGuardedEvaluationTrials,
} from "../src/evaluation/failure-guard.js";

const POLICY: GuardPolicy = {
  backoffMs: [30_000, 60_000, 120_000],
  maxUnprovenProbes: 2,
  sharedTransientThreshold: 2,
  sharedFatalThreshold: 1,
};
const NOW = () => "2026-04-01T00:00:00.000Z";
const GRADED: TrialGuardOutcome = { outcome: "graded", phase: "grade", solverStarted: true };

function resumeGate() {
  let release: (() => void) | undefined;
  let rejecter: ((error: unknown) => void) | undefined;
  let pending: { kind: "resume" } | { kind: "cancel"; error: unknown } | undefined;
  return {
    wait: () =>
      new Promise<void>((resolve, reject) => {
        if (pending?.kind === "resume") {
          pending = undefined;
          return resolve();
        }
        if (pending?.kind === "cancel") {
          const { error } = pending;
          pending = undefined;
          return reject(error);
        }
        release = resolve;
        rejecter = reject;
      }),
    resume() {
      if (!release) {
        pending = { kind: "resume" };
        return;
      }
      const fn = release;
      release = rejecter = undefined;
      fn();
    },
    cancel(error: unknown) {
      if (!rejecter) {
        pending = { kind: "cancel", error };
        return;
      }
      const fn = rejecter;
      release = rejecter = undefined;
      fn(error);
    },
  };
}

function baseDriver(overrides: Partial<GuardedTrialDriver>): GuardedTrialDriver {
  return {
    runTrial: async () => GRADED,
    gradeOnly: async () => GRADED,
    requeueUnsolved: async () => true,
    setBlocked: async () => {},
    sleep: async () => {},
    waitForResume: async () => {},
    now: NOW,
    ...overrides,
  };
}

test("GolfBench HTTP 424 without solverArchiveKey blocks fanout immediately and never retries paid solves", async () => {
  const gate = resumeGate();
  const solveCalls: number[] = [];
  const sleeps: number[] = [];
  const blocks: (EvaluationBlocked | null)[] = [];
  await expect(
    runGuardedEvaluationTrials(
      10,
      4,
      baseDriver({
        async runTrial(index) {
          solveCalls.push(index);
          return {
            outcome: "failed",
            phase: "solve",
            error: "Judge API returned HTTP 424 Failed Dependency",
            solverStarted: true,
          };
        },
        async gradeOnly() {
          throw new Error("Should not grade without solverArchiveKey");
        },
        async requeueUnsolved() {
          throw new Error("Should never requeue after solver started");
        },
        async setBlocked(blocked) {
          blocks.push(blocked);
          if (blocked) gate.cancel(new CancelledFailure("Operator cancelled"));
        },
        async sleep(ms) {
          sleeps.push(ms);
        },
        waitForResume: gate.wait,
      }),
      POLICY,
    ),
  ).rejects.toThrow("Operator cancelled");
  expect(solveCalls).toEqual([0]);
  expect(sleeps).toEqual([]);
  expect(blocks[0]).toMatchObject({
    category: "judge",
    failedTrialIndex: 0,
    retryableGradingCount: 0,
    transient: false,
  });
});

test("real score 0 unlocks fanout, while verifierTimedOut, agentTimedOut, and cyberBlocked stay unproven and bounded", async () => {
  expect(
    solverTrialOutcome({ status: "completed" }, { needsGrading: false, solverStarted: true })
      .outcome,
  ).toBe("graded");
  for (const synthetic of [
    { status: "completed" as const, verifierTimedOut: true },
    { status: "completed" as const, agentTimedOut: true },
    { status: "completed" as const, cyberBlocked: true },
  ]) {
    expect(
      solverTrialOutcome(synthetic, { needsGrading: false, solverStarted: true }).outcome,
    ).toBe("unproven");
  }

  let active = 0;
  let peak = 0;
  const started: number[] = [];
  await runGuardedEvaluationTrials(
    5,
    3,
    baseDriver({
      async runTrial(index) {
        started.push(index);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return GRADED;
      },
    }),
    POLICY,
  );
  expect(peak).toBe(3);
  expect(started).toEqual([0, 1, 2, 3, 4]);

  const gate = resumeGate();
  const probed: number[] = [];
  const blocks: (EvaluationBlocked | null)[] = [];
  await expect(
    runGuardedEvaluationTrials(
      8,
      4,
      baseDriver({
        async runTrial(index) {
          probed.push(index);
          return { outcome: "unproven", phase: "grade", solverStarted: true };
        },
        async setBlocked(blocked) {
          blocks.push(blocked);
          if (blocked) gate.cancel(new CancelledFailure("Paused"));
        },
        waitForResume: gate.wait,
      }),
      POLICY,
    ),
  ).rejects.toThrow("Paused");
  expect(probed).toEqual([0, 1]);
  expect(blocks[0]?.category).toBe("probe");
});

test("Docker Hub 429 pre-solver triggers bounded backoff, fanout circuit breaker, and safe resume", async () => {
  const gate = resumeGate();
  const sleeps: number[] = [];
  const requeued: number[] = [];
  const seen = new Set<number>();
  const blocks: (EvaluationBlocked | null)[] = [];
  let outage = false;
  await runGuardedEvaluationTrials(
    5,
    2,
    baseDriver({
      async runTrial(index, attempt) {
        seen.add(index);
        if (index === 0 && attempt <= 2) {
          return {
            outcome: "failed",
            phase: "prepare",
            error: "toomanyrequests: You have reached your pull rate limit (429)",
            solverStarted: false,
          };
        }
        if (index >= 1 && outage) {
          return {
            outcome: "failed",
            phase: "prepare",
            error: "Docker Hub 429 Too Many Requests",
            solverStarted: false,
          };
        }
        if (index === 0) outage = true;
        return GRADED;
      },
      async requeueUnsolved(index) {
        requeued.push(index);
        return true;
      },
      async setBlocked(blocked) {
        blocks.push(blocked);
        if (blocked) {
          outage = false;
          gate.resume();
        }
      },
      async sleep(ms) {
        sleeps.push(ms);
      },
      waitForResume: gate.wait,
    }),
    POLICY,
  );
  expect(sleeps.slice(0, 2)).toEqual([30_000, 60_000]);
  expect(blocks.some((b) => b?.category === "infra" && b.transient)).toBe(true);
  expect(blocks.at(-1)).toBeNull();
  expect(requeued.includes(0)).toBe(true);
  expect(seen.size).toBe(5);
});

test("separate-verifier grading failure preserves solver output and retries ONLY grading on backoff and resume", async () => {
  const gate = resumeGate();
  const solveCounts = new Map<number, number>();
  let gradeAttempts = 0;
  let judgeUp = false;
  const blocks: (EvaluationBlocked | null)[] = [];
  await runGuardedEvaluationTrials(
    3,
    2,
    baseDriver({
      async runTrial(index) {
        solveCounts.set(index, (solveCounts.get(index) ?? 0) + 1);
        if (index === 0) {
          return {
            outcome: "failed",
            phase: "grade",
            error: "Judge HTTP 503 Service Unavailable",
            solverStarted: true,
            solverArchiveKey: "eval/0/solver.tar.gz",
          };
        }
        return GRADED;
      },
      async gradeOnly(index) {
        expect(index).toBe(0);
        gradeAttempts += 1;
        return judgeUp
          ? { ...GRADED, solverArchiveKey: "eval/0/solver.tar.gz" }
          : {
              outcome: "failed",
              phase: "grade",
              error: "Judge HTTP 503 Service Unavailable",
              solverStarted: true,
              solverArchiveKey: "eval/0/solver.tar.gz",
            };
      },
      async requeueUnsolved() {
        throw new Error("Should not requeue solved trial");
      },
      async setBlocked(blocked) {
        blocks.push(blocked);
        if (blocked) {
          judgeUp = true;
          gate.resume();
        }
      },
      waitForResume: gate.wait,
    }),
    POLICY,
  );
  expect([solveCounts.get(0), solveCounts.get(1), solveCounts.get(2)]).toEqual([1, 1, 1]);
  expect(gradeAttempts).toBe(4);
  expect(blocks[0]).toMatchObject({ category: "judge", retryableGradingCount: 1 });
  expect(blocks.at(-1)).toBeNull();
});
