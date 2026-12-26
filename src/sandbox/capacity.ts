import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ApplicationFailure } from "@temporalio/common";
import type { EncryptedRecordStore } from "../db/encrypted-records.js";
import { orgRecords, RecordStoreError } from "../db/encrypted-records.js";
import type { Vault } from "../db/vault.js";
import { reportError } from "../lib/telemetry/sentry.js";
import { SandboxCapacityError, type SandboxExecutor } from "./contracts.js";

/**
 * Admission under a saved credential's limit (`maxSandboxes`): one lease per running sandbox, or
 * per Harbor process that starts its own, in a record shared by every worker. This is the only
 * place SelfBench counts what it runs against an account. A refusal is a SandboxCapacityError,
 * which fails the activity at once without spending its retries; the workflow waits and starts it
 * again (whenSandboxFree, src/workflows/shared/sandbox-capacity.ts), as it does when a provider itself
 * refuses a sandbox at its limit (E2B's 429, src/generation/pipeline/sandbox-job.ts). The other
 * bounds are SelfBench's own resources, not accounts: each worker's activity and Harbor slots,
 * and KEDA scaling Harbor workers on the Harbor queue's backlog.
 */

interface Reservation {
  id: string;
  expiresAt: number;
}

/**
 * Shared across workers and batches; expired leases recover slots after a worker dies. A
 * credential's sandboxes and its image builds (`maxBuilds`) are counted apart.
 */
export function credentialCapacity(
  records: EncryptedRecordStore,
  credentialId: string,
  limit: number,
  counting: "sandbox" | "build" | "template" | "login" = "sandbox",
  /** Whether a lease already held allows another beside it. */
  shares: (held: string) => boolean = () => true,
) {
  const path = `${counting}-capacity/${credentialId}`;
  const update = async (change: (leases: Reservation[]) => Reservation[] | undefined) => {
    for (;;) {
      const saved = await records.read<Reservation[]>(path);
      const leases = (saved?.value ?? []).filter((lease) => lease.expiresAt > Date.now());
      const next = change(leases);
      if (next === undefined) return;
      try {
        await records.write(path, next, saved?.version ?? 0);
        return;
      } catch (error) {
        if (!(error instanceof RecordStoreError) || error.status !== 409) throw error;
      }
    }
  };
  return {
    async acquire(timeoutMs: number, id: string = randomUUID()): Promise<string> {
      await update((leases) => {
        if (leases.length >= limit || !leases.every((lease) => shares(lease.id)))
          throw new SandboxCapacityError(`Credential ${counting} limit (${limit}) reached`);
        return [...leases, { id, expiresAt: Date.now() + timeoutMs }];
      });
      return id;
    },
    async renew(id: string, timeoutMs: number, reclaim = false) {
      await update((leases) => {
        if (leases.some((lease) => lease.id === id))
          return leases.map((lease) =>
            lease.id === id ? { ...lease, expiresAt: Date.now() + timeoutMs } : lease,
          );
        if (!reclaim) return undefined;
        return [...leases, { id, expiresAt: Date.now() + timeoutMs }];
      });
    },
    async release(id: string) {
      await update((leases) =>
        leases.some((lease) => lease.id === id)
          ? leases.filter((lease) => lease.id !== id)
          : undefined,
      );
    },
  };
}

export type CredentialCapacity = ReturnType<typeof credentialCapacity>;

/**
 * Admission under every credential's limit at once, such as a sandbox account's and the model
 * key its agent calls. One lease ID is held in each, so a started sandbox records only one.
 */
function combinedCapacity(capacities: CredentialCapacity[]): CredentialCapacity {
  return {
    async acquire(timeoutMs: number, id: string = randomUUID()): Promise<string> {
      const held: CredentialCapacity[] = [];
      try {
        for (const capacity of capacities) {
          await capacity.acquire(timeoutMs, id);
          held.push(capacity);
        }
      } catch (error) {
        await Promise.all(held.map((capacity) => capacity.release(id)));
        throw error;
      }
      return id;
    },
    async renew(id: string, timeoutMs: number, reclaim = false) {
      await Promise.all(capacities.map((capacity) => capacity.renew(id, timeoutMs, reclaim)));
    },
    async release(id: string) {
      await Promise.all(capacities.map((capacity) => capacity.release(id)));
    },
  };
}

/**
 * One admission for the organization's saved credentials among `ids`: a sandbox account, and the
 * model key or sign-in its agent calls, whose limit then carries into that sandbox. With
 * `unlimited`, credentials without a limit take leases too, so a sandbox started under a limit
 * since cleared still releases its slot; otherwise they are left out.
 */
export async function credentialsCapacity(
  vault: Pick<Vault, "credentials" | "records">,
  orgId: number,
  ids: readonly (string | undefined)[],
  unlimited = false,
): Promise<CredentialCapacity | undefined> {
  const records = orgRecords(vault.records, orgId);
  const capacities = (
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        const credential = id ? await vault.credentials.find(orgId, id) : undefined;
        if (!id || !credential || (!credential.maxSandboxes && !unlimited)) return [];
        return [
          credentialCapacity(records, id, credential.maxSandboxes ?? Number.POSITIVE_INFINITY),
        ];
      }),
    )
  ).flat();
  if (capacities.length < 2) return capacities[0];
  return combinedCapacity(capacities);
}

/** Detached sandboxes retain their lease across activity completion and worker restarts. */
export function capacityLimitedSandbox(
  sandbox: SandboxExecutor,
  capacity: CredentialCapacity,
): SandboxExecutor {
  return {
    async run(request, options) {
      const id = await capacity.acquire(request.timeoutMs + 120_000);
      // A failed request may have failed teardown too. Keep its lease until the provider's
      // deadline rather than admit another sandbox while the old one might still be alive.
      const result = await sandbox.run(request, options);
      await capacity.release(id);
      return result;
    },
    async start(request, secretsFor) {
      // Allow creation to finish before the provider's timeout begins.
      const id = await capacity.acquire(request.timeoutMs + 120_000);
      try {
        return {
          ...(await sandbox.start(
            request,
            secretsFor ? (started) => secretsFor({ ...started, capacityLeaseId: id }) : undefined,
          )),
          capacityLeaseId: id,
        };
      } catch (error) {
        // Capacity refusal guarantees no allocation; other failures can leave an orphan.
        if (error instanceof SandboxCapacityError) await capacity.release(id);
        throw error;
      }
    },
    async stop(started, usage) {
      await sandbox.stop(started, usage);
      if (started.capacityLeaseId) await capacity.release(started.capacityLeaseId);
    },
    close: () => sandbox.close(),
  };
}

/** Short TTL for held in-process leases; heartbeats keep live work alive while dead pods recover fast. */
const HELD_LEASE_TTL_MS = 5 * 60_000;
/** How often a held lease extends its TTL while `run` is active. */
const HELD_LEASE_RENEW_MS = 60_000;

/** Runs `run` holding a heartbeated lease of `capacity`, refused as the SandboxCapacityError a workflow waits on. */
async function holding<T>(
  capacity: CredentialCapacity,
  run: () => Promise<T>,
  leaseTtlMs = HELD_LEASE_TTL_MS,
  renewMs = HELD_LEASE_RENEW_MS,
): Promise<T> {
  const lease = await capacity.acquire(leaseTtlMs).catch((error: unknown) => {
    if (!(error instanceof SandboxCapacityError)) throw error;
    throw ApplicationFailure.create({
      type: SandboxCapacityError.type,
      message: error.message,
      nonRetryable: true,
    });
  });
  let releasing = false;
  let renewing: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (releasing || renewing) return;
    renewing = capacity
      .renew(lease, leaseTtlMs, true)
      .catch((error) => reportError(error, { tags: { area: "sandbox-capacity" } }))
      .finally(() => {
        renewing = undefined;
      });
  }, renewMs);
  timer.unref();
  try {
    return await run();
  } finally {
    releasing = true;
    clearInterval(timer);
    await renewing;
    await capacity.release(lease);
  }
}

/**
 * Runs `run` holding one slot of each limited credential among `ids` throughout, for work whose
 * sandboxes SelfBench does not start itself (a Harbor process) or that finishes before returning.
 * A full credential refuses before any paid work, as a SandboxCapacityError the workflow waits on.
 */
export async function holdingCapacity<T>(
  vault: Pick<Vault, "credentials" | "records">,
  orgId: number,
  ids: readonly (string | undefined)[],
  run: () => Promise<T>,
  unlimited = false,
): Promise<T> {
  const capacity = await credentialsCapacity(vault, orgId, ids, unlimited);
  if (!capacity) return run();
  return holding(capacity, run);
}

/**
 * Runs `run`, which builds images in the sandbox account `credentialId`, holding one of its build
 * slots (`maxBuilds`) throughout. A full account refuses as a SandboxCapacityError, which the
 * workflow waits on as it does for sandboxes. Without a limit, `run` starts at once.
 */
export async function holdingBuildSlot<T>(
  vault: Pick<Vault, "credentials" | "records">,
  orgId: number,
  credentialId: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const credential = credentialId ? await vault.credentials.find(orgId, credentialId) : undefined;
  if (!credentialId || !credential?.maxBuilds) return run();
  const capacity = credentialCapacity(
    orgRecords(vault.records, orgId),
    credentialId,
    credential.maxBuilds,
    "build",
  );
  return holding(capacity, run);
}

/** Across worker pods, only one evaluation may check and build a given E2B alias at once. */
export function templateLease(records: EncryptedRecordStore, orgId: number, credentialId: string) {
  return async <T>(
    name: string,
    run: (deadline: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ) => {
    const key = createHash("sha256")
      .update(JSON.stringify([credentialId, name]))
      .digest("hex");
    const capacity = credentialCapacity(orgRecords(records, orgId), key, 1, "template");
    // Do not reclaim or depend on renewal for mutual exclusion. Cover the whole one-hour
    // prepare deadline, with extra time for a submitted provider build to finish after a crash.
    const timeout = AbortSignal.timeout(60 * 60_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let lease: string;
    for (;;) {
      deadline.throwIfAborted();
      try {
        lease = await capacity.acquire(95 * 60_000);
        break;
      } catch (error) {
        if (!(error instanceof SandboxCapacityError)) throw error;
        await delay(2000, undefined, { signal: deadline });
      }
    }
    try {
      deadline.throwIfAborted();
      return await run(deadline);
    } finally {
      await capacity.release(lease);
    }
  };
}

/**
 * Across worker pods, only one image at a time may have a registry login saved on a Daytona account.
 * Daytona picks a login by registry host alone, so two images from one host would pull with each
 * other's grant and be told their image isn't there. Trials of the same image run together.
 */
export function registryLoginLease(
  records: EncryptedRecordStore,
  orgId: number,
  credentialId: string,
  { pollMs = 2000, ttlMs = HELD_LEASE_TTL_MS, renewMs = HELD_LEASE_RENEW_MS } = {},
) {
  return async <T>(image: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const host = image.split("/")[0];
    const key = createHash("sha256")
      .update(JSON.stringify([credentialId, host]))
      .digest("hex");
    const id = `${image}#${randomUUID()}`;
    const capacity = credentialCapacity(
      orgRecords(records, orgId),
      key,
      Number.POSITIVE_INFINITY,
      "login",
      (held) => held.startsWith(`${image}#`),
    );
    for (;;) {
      signal?.throwIfAborted();
      try {
        await capacity.acquire(ttlMs, id);
        break;
      } catch (error) {
        if (!(error instanceof SandboxCapacityError)) throw error;
        await delay(pollMs, undefined, signal ? { signal } : {});
      }
    }
    const timer = setInterval(() => {
      capacity
        .renew(id, ttlMs, true)
        .catch((error) => reportError(error, { tags: { area: "sandbox-capacity" } }));
    }, renewMs);
    timer.unref();
    try {
      return await run();
    } finally {
      clearInterval(timer);
      await capacity.release(id);
    }
  };
}
