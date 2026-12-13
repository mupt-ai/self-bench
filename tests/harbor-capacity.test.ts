import { expect, test } from "bun:test";
import { loadWorkerConfig } from "../src/contracts/config/index.js";
import { workerProcessSettings, workerTarget } from "../src/contracts/config/worker.js";
import { harborSlotsForMemory } from "../src/contracts/config/worker-capacity.js";

const GiB = 1024 ** 3;

test("Harbor slots follow worker memory with a floor of two", () => {
  expect(harborSlotsForMemory(2 * GiB)).toBe(2);
  expect(harborSlotsForMemory(8 * GiB)).toBe(7);
  expect(harborSlotsForMemory(16 * GiB)).toBe(10);
  expect(harborSlotsForMemory(32 * GiB)).toBe(10);
});

test("an explicit Harbor concurrency is validated and otherwise left to the worker", () => {
  const base = {
    SELFBENCH_EXECUTION_BACKEND: "modal",
    SELFBENCH_HARBOR_ENVIRONMENT: "modal",
    SELFBENCH_ACTIVITY_CONCURRENCY: "100",
  };
  expect(loadWorkerConfig({ ...base, SELFBENCH_HARBOR_CONCURRENCY: "100" }).harborConcurrency).toBe(
    100,
  );
  expect(loadWorkerConfig(base).harborConcurrency).toBeUndefined();
  expect(() => loadWorkerConfig({ ...base, SELFBENCH_HARBOR_CONCURRENCY: "0" })).toThrow();
  expect(() => loadWorkerConfig({ ...base, SELFBENCH_HARBOR_CONCURRENCY: "101" })).toThrow();
});

test("a worker polls both queues and stops at once unless its role and grace are set", () => {
  expect(workerProcessSettings({})).toEqual({ role: "all", shutdownGraceMs: 0 });
  expect(
    workerProcessSettings({
      SELFBENCH_WORKER_ROLE: "harbor",
      SELFBENCH_WORKER_SHUTDOWN_GRACE_SECONDS: "10800",
    }),
  ).toEqual({ role: "harbor", shutdownGraceMs: 10_800_000 });
  expect(workerProcessSettings({ SELFBENCH_WORKER_IDLE_EXIT_SECONDS: "300" }).idleExitMs).toBe(
    300_000,
  );
  expect(() => workerProcessSettings({ SELFBENCH_WORKER_ROLE: "api" })).toThrow();
});

test("split workers follow API routing and never compete for incompatible tasks", () => {
  const env = { SELFBENCH_EVAL_TASK_QUEUE: "eval", SELFBENCH_GENERATION_TASK_QUEUE: "gen" };
  expect(workerTarget(env, "legacy")).toEqual({ workload: "combined", taskQueue: "legacy" });
  for (const [workload, taskQueue] of [
    ["evaluation", "eval"],
    ["generation", "gen"],
  ] as const) {
    const split = { ...env, SELFBENCH_WORKER_WORKLOAD: workload };
    expect(workerTarget(split, "legacy")).toEqual({ workload, taskQueue });
    for (const collision of ["gen", "gen-harbor", ""]) {
      expect(() =>
        workerTarget({ ...split, SELFBENCH_EVAL_TASK_QUEUE: collision }, "legacy"),
      ).toThrow();
    }
  }
  expect(() => workerTarget({ SELFBENCH_WORKER_WORKLOAD: "typo" }, "legacy")).toThrow();
});
