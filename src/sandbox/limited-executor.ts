import type { CredentialCapacity } from "./capacity.js";
import { SandboxCapacityError, type SandboxExecutor, type SandboxRequest } from "./contracts.js";

/** Detached sandboxes retain their lease across activity completion and worker restarts. */
export function capacityLimitedSandbox(
  sandbox: SandboxExecutor,
  capacity: CredentialCapacity,
): SandboxExecutor {
  async function admitted<T>(request: SandboxRequest, open: (id: string) => Promise<T>) {
    // Allow creation to finish before the provider's timeout begins.
    const id = await capacity.acquire(request.timeoutMs + 120_000, undefined, request);
    try {
      return await open(id);
    } catch (error) {
      // Capacity refusal guarantees no allocation. Other failures can leave an orphan until expiry.
      if (error instanceof SandboxCapacityError) await capacity.release(id);
      throw error;
    }
  }
  return {
    run(request, options) {
      return admitted(request, async (id) => {
        const result = await sandbox.run(request, options);
        await capacity.release(id);
        return result;
      });
    },
    start(request, secretsFor) {
      return admitted(request, async (id) => ({
        ...(await sandbox.start(
          request,
          secretsFor ? (started) => secretsFor({ ...started, capacityLeaseId: id }) : undefined,
        )),
        capacityLeaseId: id,
      }));
    },
    async stop(started, usage) {
      await sandbox.stop(started, usage);
      if (started.capacityLeaseId) await capacity.release(started.capacityLeaseId);
    },
    close: () => sandbox.close(),
  };
}
