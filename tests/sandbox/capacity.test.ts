import { expect, test } from "bun:test";
import { ApplicationFailure } from "@temporalio/common";
import { orgRecords } from "../../src/db/encrypted-records.js";
import { readSandboxGrant, signSandboxGrant } from "../../src/sandbox/callback-grant.js";
import {
  capacityLimitedSandbox,
  credentialCapacity,
  credentialsCapacity,
  holdingBuildSlot,
  holdingCapacity,
} from "../../src/sandbox/capacity.js";
import {
  SandboxCapacityError,
  type SandboxExecutor,
  type StartedSandbox,
} from "../../src/sandbox/contracts.js";
import { MemoryRecords, memoryVault } from "../support/evaluation-vault.js";

const request = { runId: "batch-test", stage: "discover", command: ["true"], timeoutMs: 60_000 };

// Independent executor objects represent activities in different workers; the shared record
// store enforces admission, not the fake provider. Regressions release the slot at start return
// or strip the lease from the signed callback, allowing a second sandbox or leaking capacity.
test("detached sandboxes share credential capacity until stop, including signed callbacks", async () => {
  const records = new MemoryRecords();
  const provider: SandboxExecutor = {
    async start(_request, secretsFor) {
      const started: StartedSandbox = {
        sandboxId: crypto.randomUUID(),
        stage: "discover",
        startedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      if (secretsFor) secretsFor(started);
      return started;
    },
    async run() {
      throw new Error("not used");
    },
    async stop() {},
    close() {},
  };
  const executor = () =>
    capacityLimitedSandbox(provider, credentialCapacity(orgRecords(records, 1), "e2b-key", 2));
  let callbackToken = "";
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () =>
      executor().start(request, (sandbox) => {
        callbackToken = signSandboxGrant(
          { taskToken: "token", prefix: "runs/test", sandbox, expiresAt: Date.now() + 60_000 },
          "secret",
        );
        return {};
      }),
    ),
  );
  const started = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  expect(started).toHaveLength(2);
  for (const r of results)
    if (r.status === "rejected") expect(r.reason).toBeInstanceOf(SandboxCapacityError);
  const callback = readSandboxGrant(callbackToken, "secret");
  expect(callback?.sandbox.capacityLeaseId).toBeDefined();
  if (!callback) throw new Error("Missing callback grant");
  await executor().stop(callback.sandbox);
  await executor().start(request);
  await expect(executor().start(request)).rejects.toBeInstanceOf(SandboxCapacityError);
  await executor().stop(callback.sandbox); // duplicate callback must not free another sandbox
  await expect(executor().start(request)).rejects.toBeInstanceOf(SandboxCapacityError);
  const other = started.find((s) => s.sandboxId !== callback.sandbox.sandboxId);
  if (!other) throw new Error("Missing second sandbox");
  await executor().stop(other);
  await executor().start(request);
});

test("credential reservations recover expiration, isolate organizations, and share with Harbor admission", async () => {
  const records = new MemoryRecords();
  const capacity = credentialCapacity(orgRecords(records, 1), "key", 1);
  const lease = await capacity.acquire(60_000);
  await expect(
    credentialCapacity(orgRecords(records, 1), "key", 1).acquire(60_000),
  ).rejects.toBeInstanceOf(SandboxCapacityError);
  await credentialCapacity(orgRecords(records, 2), "key", 1).acquire(60_000);
  await capacity.release(lease);

  // A Harbor process holds one slot of the same record for its whole run.
  const vault = memoryVault();
  const key = await vault.credentials.create(
    1,
    { name: "e2b", kind: "e2b", auth: "api-key", value: "k", maxSandboxes: 1 },
    {},
  );
  const held = credentialCapacity(orgRecords(vault.records, 1), key.id, 1);
  await held.acquire(-1); // expired worker reservation
  const hold = (run: () => Promise<void>) => holdingCapacity(vault, 1, [key.id], run);
  let entered = false;
  const harbor = hold(async () => {
    entered = true;
    await expect(held.acquire(60_000)).rejects.toBeInstanceOf(SandboxCapacityError);
    throw new Error("Harbor failed");
  });
  await expect(harbor).rejects.toThrow("Harbor failed");
  expect(entered).toBe(true);
  await held.acquire(60_000); // failed Harbor action released its slot
  entered = false;
  const waiting = hold(async () => {
    entered = true;
  });
  await expect(waiting).rejects.toMatchObject({
    type: SandboxCapacityError.type,
    nonRetryable: true,
  });
  await expect(waiting).rejects.toBeInstanceOf(ApplicationFailure);
  expect(entered).toBe(false);
  await expect(held.acquire(60_000)).rejects.toBeInstanceOf(SandboxCapacityError);
});

// A model key's limit carries into the sandboxes whose agent calls it, alongside the sandbox
// account's own. Regressions keep the sandbox slot when the model refuses, or free only one of
// the two at stop.
test("a model credential's limit carries into the sandboxes that call it", async () => {
  const vault = memoryVault();
  const create = (kind: "e2b" | "meta", maxSandboxes: number) =>
    vault.credentials.create(
      1,
      { name: kind, kind, auth: "api-key", value: "k", maxSandboxes },
      {},
    );
  const sandboxKey = await create("e2b", 3);
  await vault.credentials.limit(1, sandboxKey.id, 3 * 8192, "maxTotalMemoryMb");
  const modelKey = await create("meta", 1);
  const provider: SandboxExecutor = {
    async start() {
      return {
        sandboxId: crypto.randomUUID(),
        stage: "author",
        startedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    async run() {
      throw new SandboxCapacityError("provider full");
    },
    async stop() {},
    close() {},
  };
  const capacity = async (ids: string[]) => {
    const found = await credentialsCapacity(vault, 1, ids);
    if (!found) throw new Error("Missing capacity");
    return found;
  };
  const agent = capacityLimitedSandbox(provider, await capacity([sandboxKey.id, modelKey.id]));
  const compile = capacityLimitedSandbox(provider, await capacity([sandboxKey.id]));
  await expect(agent.start({ ...request, memoryMiB: 3 * 8192 + 1 })).rejects.toThrow(
    "total memory",
  );
  await expect(compile.run({ ...request, memoryMiB: 3 * 8192 })).rejects.toThrow("provider full");
  const first = await agent.start(request);
  await expect(agent.start(request)).rejects.toBeInstanceOf(SandboxCapacityError);
  // The refused agent returned its sandbox slot: two sandboxes that call no model still fit.
  await compile.start(request);
  await compile.start(request);
  await expect(compile.start(request)).rejects.toBeInstanceOf(SandboxCapacityError);
  // Stopping the agent freed both of its slots.
  await agent.stop(first);
  await agent.start(request);
  await expect(compile.start(request)).rejects.toBeInstanceOf(SandboxCapacityError);
});

// E2B counts template builds apart from sandboxes, so a build slot neither takes nor waits on a
// sandbox slot. Regressions share one record, or let a refused build start.
test("image builds hold a slot of the account's build limit, apart from its sandboxes", async () => {
  const vault = memoryVault();
  const key = await vault.credentials.create(
    1,
    { name: "e2b", kind: "e2b", auth: "api-key", value: "k", maxSandboxes: 1, maxBuilds: 1 },
    {},
  );
  const sandboxes = credentialCapacity(orgRecords(vault.records, 1), key.id, 1);
  await sandboxes.acquire(60_000);
  const build = (run: () => Promise<void>) => holdingBuildSlot(vault, 1, key.id, run);
  let started = 0;
  await build(async () => {
    started++;
    // A second build waits while the first holds the only slot.
    const waiting = build(async () => {
      started++;
    });
    await expect(waiting).rejects.toMatchObject({
      type: SandboxCapacityError.type,
      nonRetryable: true,
    });
  });
  expect(started).toBe(1);
  await build(async () => {
    started++;
  });
  expect(started).toBe(2);
  // Without a build limit, builds start at once.
  await vault.credentials.limit(1, key.id, undefined, "maxBuilds");
  await Promise.all([build(async () => {}), build(async () => {})]);
});

test("held leases use a short TTL instead of 72h and renew extends live leases without resurrecting released ones", async () => {
  const vault = memoryVault();
  const key = await vault.credentials.create(
    1,
    { name: "e2b", kind: "e2b", auth: "api-key", value: "k", maxSandboxes: 1, maxBuilds: 1 },
    {},
  );
  const checkShortTtl = async (path: string, startedAt: number) => {
    const saved = await orgRecords(vault.records, 1).read<{ id: string; expiresAt: number }[]>(
      path,
    );
    expect(saved?.value).toHaveLength(1);
    const ttlMs = (saved?.value[0]?.expiresAt ?? 0) - startedAt;
    expect(ttlMs).toBeGreaterThan(60_000);
    expect(ttlMs).toBeLessThanOrEqual(10 * 60_000);
  };
  const now = Date.now();
  await holdingCapacity(vault, 1, [key.id], async () => {
    await checkShortTtl(`sandbox-capacity/${key.id}`, now);
  });
  await holdingBuildSlot(vault, 1, key.id, async () => {
    await checkShortTtl(`build-capacity/${key.id}`, Date.now());
  });

  // Renew extends a live lease, and is a no-op once released (never resurrects a freed slot).
  const capacity = credentialCapacity(orgRecords(vault.records, 1), key.id, 1);
  const lease = await capacity.acquire(10_000);
  const before = (
    await orgRecords(vault.records, 1).read<{ id: string; expiresAt: number }[]>(
      `sandbox-capacity/${key.id}`,
    )
  )?.value[0]?.expiresAt;
  await capacity.renew(lease, 300_000);
  const after = (
    await orgRecords(vault.records, 1).read<{ id: string; expiresAt: number }[]>(
      `sandbox-capacity/${key.id}`,
    )
  )?.value[0]?.expiresAt;
  expect(after).toBeGreaterThan((before ?? 0) + 200_000);
  await capacity.release(lease);
  await capacity.renew(lease, 300_000);
  const next = await capacity.acquire(10_000);
  expect(next).not.toBe(lease);
  await capacity.release(next);

  // An active heartbeat (reclaim=true) re-registers its slot if it expired during a transient outage.
  await capacity.renew("live-job", 300_000, true);
  await expect(capacity.acquire(10_000)).rejects.toBeInstanceOf(SandboxCapacityError);
  await capacity.release("live-job");
});

test("memory-only admission shares Daytona's rounded GiB across workers and Harbor", async () => {
  const vault = memoryVault();
  const key = await vault.credentials.create(
    1,
    {
      name: "Daytona",
      kind: "daytona",
      auth: "api-key",
      value: "k",
      maxTotalMemoryMb: 10240,
    },
    {},
  );
  const worker = async () => {
    const capacity = await credentialsCapacity(vault, 1, [key.id]);
    if (!capacity) throw new Error("Missing capacity");
    return capacity;
  };
  const first = await worker();
  const other = await worker();
  await first.acquire(-1);
  const lease = await first.acquire(60000, undefined, { ...request, memoryMiB: 1025 });
  await first.renew(lease, 60000);
  const full = await other.acquire(60000); // default 8 GiB plus 2 GiB
  await expect(
    first.acquire(60000, undefined, { ...request, memoryMiB: 1 }),
  ).rejects.toBeInstanceOf(SandboxCapacityError);
  await other.release(full);
  const hold = (memoryMb: number) =>
    holdingCapacity(vault, 1, [key.id], async () => true, false, memoryMb);
  await expect(hold(8193)).rejects.toMatchObject({
    type: SandboxCapacityError.type,
    nonRetryable: true,
  });
  expect(await hold(8192)).toBe(true);
  await first.release(lease);
  expect(await hold(10240)).toBe(true);
  await expect(hold(10241)).rejects.toMatchObject({
    type: "SandboxMemoryLimitExceeded",
    nonRetryable: true,
  });
  const race = await Promise.allSettled([first.acquire(60000), other.acquire(60000)]);
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
});
