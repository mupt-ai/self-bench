import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CancelledFailure } from "@temporalio/workflow";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import type { EvaluationBlocked } from "../src/contracts/evaluation-guard.js";
import type { CredentialInfo } from "../src/db/credentials.js";
import { withEvaluationStore } from "../src/db/evaluations.js";
import { cancelEvaluation } from "../src/evaluation/cancel.js";
import { runGuardedEvaluationTrials } from "../src/evaluation/failure-guard.js";
import {
  requeueUnsolvedTrial,
  setEvaluationBlocked,
  startEvaluation,
} from "../src/evaluation/lifecycle.js";
import { getEvaluation, initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { claimTrial } from "../src/evaluation/trials/claim.js";
import { judgeCompatibilityRefusal } from "../src/evaluation/trials/judge.js";
import { runGuardedEvaluation } from "../src/workflows/evaluation/guarded-run.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";
import { testDatabase } from "./support/site-fixture.js";

test("judge preflight rejects Claude judge on OpenAI-only Dari Link (GolfBench) and allows gateways/custom", () => {
  const cred = (overrides: Partial<CredentialInfo>): CredentialInfo => ({
    id: "cred-1",
    name: "Judge",
    kind: "openai",
    auth: "api-key",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });
  const openAiOnlyLink = cred({
    kind: "dari-link",
    auth: "dari-link",
    linkModels: { models: [{ id: "openai/gpt-5.4" }, { id: "openai/gpt-5.4-mini" }], prefixes: [] },
  });
  const claudeToml = {
    verifier: { env: { EVAL_MODEL: `\${EVAL_MODEL:-anthropic/claude-opus-4-5}` } },
  };
  expect(judgeCompatibilityRefusal(openAiOnlyLink, { config: claudeToml })).toContain("Anthropic");
  expect(
    judgeCompatibilityRefusal(openAiOnlyLink, { requiredVariables: ["ANTHROPIC_API_KEY"] }),
  ).toContain("Anthropic");
  expect(judgeCompatibilityRefusal(cred({ kind: "openai" }), { config: claudeToml })).toContain(
    "OpenAI",
  );
  // Allowed: gateways, Anthropic key, Dari Link serving Claude, custom routes, unknown link models,
  // and OpenAI-compatible base URLs without an explicit non-OpenAI model.
  expect(
    judgeCompatibilityRefusal(cred({ kind: "openrouter" }), { config: claudeToml }),
  ).toBeUndefined();
  expect(
    judgeCompatibilityRefusal(cred({ kind: "anthropic" }), { config: claudeToml }),
  ).toBeUndefined();
  expect(
    judgeCompatibilityRefusal(
      cred({
        kind: "dari-link",
        auth: "dari-link",
        linkModels: { models: [{ id: "anthropic/claude-opus-4-5" }], prefixes: [] },
      }),
      { config: claudeToml },
    ),
  ).toBeUndefined();
  expect(
    judgeCompatibilityRefusal(cred({ kind: "custom", endpoint: "https://proxy.example/v1" }), {
      config: claudeToml,
    }),
  ).toBeUndefined();
  expect(
    judgeCompatibilityRefusal(cred({ kind: "dari-link", auth: "dari-link" }), {
      config: claudeToml,
    }),
  ).toBeUndefined();
  expect(
    judgeCompatibilityRefusal(cred({ kind: "anthropic" }), {
      requiredVariables: ["OPENAI_API_KEY", "OPENAI_BASE_URL"],
    }),
  ).toBeUndefined();
});

test("Postgres store enforces solver_started_at guard on requeue and persists/clears run.blocked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eval-guard-pg-"));
  const database = await testDatabase();
  try {
    const store = withEvaluationStore(new LocalArtifactStore(dir), database.db);
    const input = {
      ...evaluationInput(),
      tasks: [
        { runId: "r", taskId: "t1", bundleKey: "tasks/t1.tar.gz" },
        { runId: "r", taskId: "t2", bundleKey: "tasks/t2.tar.gz" },
      ],
    };
    await startEvaluation(store, input);

    // 1. Pre-solver failure (solver_started_at IS NULL) CAN be safely requeued.
    await claimTrial(store, input, 0);
    await store.evaluations?.failTrial(input, input.id, 0, "Docker Hub 429");
    expect(await requeueUnsolvedTrial(store, input, 0)).toBe(true);
    const afterRequeue = await getEvaluation(store, input, input.id);
    expect(afterRequeue?.trials[0]?.status).toBe("queued");
    expect(afterRequeue?.trials[0]?.error).toBeUndefined();
    // Re-claiming after safe pre-solver requeue succeeds without RepeatSpendError.
    await expect(claimTrial(store, input, 0)).resolves.toBeDefined();

    // 2. Post-solver-start failure (solver_started_at IS NOT NULL) CANNOT be requeued.
    const claim1 = await claimTrial(store, input, 1);
    await claim1.startSolver();
    await store.evaluations?.failTrial(input, input.id, 1, "Judge HTTP 424");
    expect(await requeueUnsolvedTrial(store, input, 1)).toBe(false);
    const afterRefused = await getEvaluation(store, input, input.id);
    expect(afterRefused?.trials[1]?.status).toBe("failed");

    // 3. Blocking persists in evaluations.config JSONB while keeping run.status === "running".
    await setEvaluationBlocked(store, input, {
      category: "judge",
      reason: "Judge HTTP 424",
      blockedAt: "2026-04-01T00:00:00.000Z",
      failedTrialIndex: 1,
      retryableGradingCount: 0,
      transient: false,
    });
    const blocked = await getEvaluation(store, input, input.id);
    expect(blocked?.status).toBe("running");
    expect(blocked?.blocked?.category).toBe("judge");
    expect(blocked?.blocked?.reason).toBe("Judge HTTP 424");

    // 4. Cancelling a blocked run clears run.blocked and marks unfinished trials failed.
    await cancelEvaluation(store, input, input.id, "avyay", async () => {});
    const cancelled = await getEvaluation(store, input, input.id);
    expect(cancelled?.status).toBe("failed");
    expect(cancelled?.blocked).toBeUndefined();
    expect(cancelled?.trials[0]?.status).toBe("failed");
  } finally {
    await database.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST .../evaluations/<id>/resume validates state, signals blocked runs, and never touches cancelled runs", async () => {
  const fixture = await evaluationServer();
  try {
    const input = { ...evaluationInput(), repoId: fixture.repo.id };
    const run = initialEvaluation(input, "Model");
    run.status = "running";
    await saveEvaluation(fixture.artifacts, run);
    const url = `${fixture.base}/${input.id}/resume`;

    // Rejects untrusted origin.
    expect(
      (
        await fixture.request(url, {
          method: "POST",
          headers: { origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);

    // Rejects unknown run.
    expect(
      (await fixture.request(`${fixture.base}/${crypto.randomUUID()}/resume`, { method: "POST" }))
        .status,
    ).toBe(404);

    // Rejects a running run that is not blocked.
    expect((await fixture.request(url, { method: "POST" })).status).toBe(409);

    // Mark blocked -> 202 and signals Temporal workflow.
    await setEvaluationBlocked(fixture.artifacts, input, {
      category: "infra",
      reason: "Docker Hub 429",
      blockedAt: "2026-04-01T00:00:00.000Z",
      failedTrialIndex: 0,
      retryableGradingCount: 0,
      transient: true,
    });
    const ok = await fixture.request(url, { method: "POST" });
    expect(ok.status).toBe(202);
    const body = (await ok.json()) as { id: string; blocked?: unknown };
    expect(body.id).toBe(input.id);
    expect(body.blocked).toBeUndefined();
    expect(fixture.resumes).toEqual([`evaluation/${fixture.repo.id}/${input.id}`]);

    // Returns 409 when Temporal workflow is no longer running.
    fixture.setResumeRunning(false);
    expect((await fixture.request(url, { method: "POST" })).status).toBe(409);

    // Cancelled runs cannot be resumed.
    fixture.setResumeRunning(true);
    await cancelEvaluation(fixture.artifacts, input, input.id, "avyay", async () => {});
    expect((await fixture.request(url, { method: "POST" })).status).toBe(409);
  } finally {
    await fixture.close();
  }
});

test("ambiguous solver crash fails closed without retry, and single-task fanout failures do not block", async () => {
  const [solveCalls, requeueCalls, failed] = [[] as number[], [] as number[], [] as number[]];
  let cancelWait: ((error: unknown) => void) | undefined;
  let cancelled: unknown;
  await expect(
    runGuardedEvaluation(
      evaluationInput(),
      {
        startSolverEvaluation: async () => 3,
        failSolverTrial: async (_input, index) => {
          failed.push(index);
        },
        finishSolverEvaluation: async () => {
          throw new Error("Should not finish on cancel");
        },
        setEvaluationBlocked: async (_input, blocked) => {
          if (!blocked) return;
          const err = new CancelledFailure("Cancelled");
          if (cancelWait) cancelWait(err);
          else cancelled = err;
        },
        requeueUnsolvedTrial: async (_input, index) => {
          requeueCalls.push(index);
          return true;
        },
      },
      {
        prepare: async () => {},
        solve: async (_input, index) => {
          solveCalls.push(index);
          throw new Error("Worker lost with ETIMEDOUT after start");
        },
        gradeOnly: async () => ({ outcome: "graded", phase: "grade", solverStarted: true }),
        sleep: async () => {},
        waitForResume: () =>
          cancelled
            ? Promise.reject(cancelled)
            : new Promise<void>((_r, reject) => {
                cancelWait = reject;
              }),
      },
      2,
    ),
  ).rejects.toThrow("Cancelled");
  expect(solveCalls).toEqual([0]);
  expect(requeueCalls).toEqual([]);
  expect(failed).toEqual([0]);

  const blocks: (EvaluationBlocked | null)[] = [];
  const completed: number[] = [];
  await runGuardedEvaluationTrials(4, 2, {
    async runTrial(index) {
      completed.push(index);
      return index === 1
        ? {
            outcome: "failed",
            phase: "solve",
            error: "Harbor exited with status 1",
            solverStarted: true,
          }
        : { outcome: "graded", phase: "grade", solverStarted: true };
    },
    gradeOnly: async () => ({ outcome: "graded", phase: "grade", solverStarted: true }),
    requeueUnsolved: async () => false,
    setBlocked: async (blocked) => {
      blocks.push(blocked);
    },
    sleep: async () => {},
    waitForResume: async () => {},
    now: () => "2026-04-01T00:00:00.000Z",
  });
  expect(blocks).toEqual([]);
  expect(completed.sort()).toEqual([0, 1, 2, 3]);
});
