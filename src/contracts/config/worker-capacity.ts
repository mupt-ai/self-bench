import type { ExecutionBackend } from "./providers.js";

const DEFAULT_ACTIVITY_CONCURRENCY = {
  docker: 1,
  modal: 20,
  vercel: 4,
  e2b: 4,
  daytona: 4,
} as const satisfies Record<ExecutionBackend, number>;

export function defaultActivityConcurrency(backend: ExecutionBackend): number {
  return DEFAULT_ACTIVITY_CONCURRENCY[backend];
}

// Native trials share one Node process. Keep the old conservative sizing for unconfigured
// workers: /tmp can still be memory-backed and task bundles can be hundreds of MiB. Workers
// with disk-backed scratch can explicitly raise SELFBENCH_HARBOR_CONCURRENCY after load testing.
const MAX_AUTO_SLOTS = 10;
const RESERVED_BYTES = 2.25 * 1024 ** 3;
const BYTES_PER_SLOT = 768 * 1024 ** 2;
const MINIMUM = 2;

export function harborSlotsForMemory(memoryBytes: number): number {
  return Math.min(
    MAX_AUTO_SLOTS,
    Math.max(MINIMUM, Math.floor((memoryBytes - RESERVED_BYTES) / BYTES_PER_SLOT)),
  );
}
