import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { EncryptedRecordStore } from "../db/encrypted-records.js";
import { orgRecords } from "../db/encrypted-records.js";
import { reportError } from "../lib/telemetry/sentry.js";
import { credentialCapacity, HELD_LEASE_RENEW_MS, HELD_LEASE_TTL_MS } from "./capacity.js";
import { SandboxCapacityError } from "./contracts.js";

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
