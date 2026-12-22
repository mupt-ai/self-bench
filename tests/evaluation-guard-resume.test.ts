import { expect, test } from "bun:test";
import type { EvaluationBlocked, TrialGuardOutcome } from "../src/contracts/evaluation-guard.js";
import { runGuardedEvaluationTrials } from "../src/evaluation/failure-guard.js";
import { runGuardedEvaluation } from "../src/workflows/evaluation/guarded-run.js";
import { evaluationInput } from "./support/evaluation-fixture.js";

const GRADED: TrialGuardOutcome = { outcome: "graded", phase: "grade", solverStarted: true };
const POLICY = {
  backoffMs: [],
  maxUnprovenProbes: 2,
  sharedTransientThreshold: 2,
  sharedFatalThreshold: 1,
};

test("broken probe task or persistently failing preserved grading does not trap Resume in an infinite loop", async () => {
  // 1. Single-task prepare failure on probe 0 (broken Dockerfile) pauses, then Resume advances to 1..2.
  const prepareSeen: number[] = [];
  let pauses = 0;
  await runGuardedEvaluationTrials(
    3,
    2,
    {
      async runTrial(index) {
        prepareSeen.push(index);
        if (index === 0) {
          return {
            outcome: "failed",
            phase: "prepare",
            error: "Dockerfile syntax error on line 4",
            solverStarted: false,
          };
        }
        return GRADED;
      },
      gradeOnly: async () => GRADED,
      requeueUnsolved: async () => true,
      setBlocked: async (blocked) => {
        if (blocked) pauses += 1;
      },
      sleep: async () => {},
      waitForResume: async () => {},
      now: () => "2026-04-01T00:00:00.000Z",
    },
    POLICY,
  );
  expect(pauses).toBe(1);
  expect(prepareSeen).toEqual([0, 1, 2]);

  // 2. Preserved grading failure that still fails on Resume is retried at most once, then advances.
  const solved: number[] = [];
  let gradeRetries = 0;
  let gradePauses = 0;
  await runGuardedEvaluationTrials(
    3,
    2,
    {
      async runTrial(index) {
        solved.push(index);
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
      async gradeOnly() {
        gradeRetries += 1;
        return {
          outcome: "failed",
          phase: "grade",
          error: "Judge HTTP 503 Service Unavailable",
          solverStarted: true,
          solverArchiveKey: "eval/0/solver.tar.gz",
        };
      },
      requeueUnsolved: async () => false,
      setBlocked: async (blocked) => {
        if (blocked) gradePauses += 1;
      },
      sleep: async () => {},
      waitForResume: async () => {},
      now: () => "2026-04-01T00:00:00.000Z",
    },
    POLICY,
  );
  expect(gradeRetries).toBe(1);
  expect(gradePauses).toBe(2);
  expect(solved).toEqual([0, 1, 2]);
});

test("early resume signal delivered while setEvaluationBlocked is completing is not missed", async () => {
  let resumeCount = 0;
  let blockedAtResumeCount = 0;
  const blockedEvents: (EvaluationBlocked | null)[] = [];
  const ran: number[] = [];
  await runGuardedEvaluation(
    evaluationInput(),
    {
      startSolverEvaluation: async () => 2,
      failSolverTrial: async () => {},
      finishSolverEvaluation: async () => {},
      setEvaluationBlocked: async (_input, blocked) => {
        blockedEvents.push(blocked);
        // Simulate an operator sending resumeEvaluationSignal BEFORE setEvaluationBlocked resolves.
        if (blocked) resumeCount += 1;
      },
      requeueUnsolvedTrial: async () => false,
    },
    {
      prepare: async () => {},
      solve: async (_input, index) => {
        ran.push(index);
        if (index === 0) {
          return {
            outcome: "failed",
            phase: "solve",
            error: "Judge HTTP 424 Failed Dependency",
            solverStarted: true,
          };
        }
        return GRADED;
      },
      gradeOnly: async () => GRADED,
      sleep: async () => {},
      waitForResume: async () => {
        expect(resumeCount).toBeGreaterThan(blockedAtResumeCount);
      },
      onBlockedChange: (next) => {
        if (next) blockedAtResumeCount = resumeCount;
      },
    },
    2,
    POLICY,
  );
  expect(ran).toEqual([0, 1]);
  expect(blockedEvents.map((b) => b?.category ?? null)).toEqual(["judge", null]);
});

test("pre-solver retry after pause still preserves a subsequent grading-only retry", async () => {
  let trial0Runs = 0;
  let trial0Grades = 0;
  const blocks: (EvaluationBlocked | null)[] = [];
  await runGuardedEvaluationTrials(
    2,
    2,
    {
      async runTrial(index) {
        if (index === 0) {
          trial0Runs += 1;
          // Attempt 1 fails pre-solver (Docker Hub 429); post-resume attempt 2 solves, then judge 503s.
          if (trial0Runs === 1) {
            return {
              outcome: "failed",
              phase: "prepare",
              error: "Docker Hub 429 Too Many Requests",
              solverStarted: false,
            };
          }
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
        trial0Grades += 1;
        return { ...GRADED, solverArchiveKey: "eval/0/solver.tar.gz" };
      },
      requeueUnsolved: async () => true,
      setBlocked: async (blocked) => {
        blocks.push(blocked);
      },
      sleep: async () => {},
      waitForResume: async () => {},
      now: () => "2026-04-01T00:00:00.000Z",
    },
    POLICY,
  );
  expect(trial0Runs).toBe(2);
  expect(trial0Grades).toBe(1);
  expect(blocks.filter(Boolean).map((b) => b?.category)).toEqual(["infra", "judge"]);
  expect(blocks.filter(Boolean)[1]?.retryableGradingCount).toBe(1);
});
