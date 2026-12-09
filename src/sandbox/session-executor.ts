import type {
  SandboxExecutor,
  SandboxRequest,
  SandboxResult,
  SandboxRunOptions,
  StartedSandbox,
} from "./contracts.js";
import { runSandbox, type SandboxSession, startSandbox } from "./session.js";

/**
 * What every provider's executor shares: `run` and `start` are the common session lifecycle
 * around the provider's own `open`, which allocates one sandbox. A provider adds `stop` and
 * `close`.
 */
export abstract class SessionSandboxExecutor implements SandboxExecutor {
  /**
   * Allocates a sandbox for `request`. `attached` is true when the caller stays connected to the
   * command (`run`) and false when the command outlives the call (`start`).
   */
  protected abstract open(request: SandboxRequest, attached: boolean): Promise<SandboxSession>;

  abstract stop(sandbox: StartedSandbox): Promise<void>;

  abstract close(): void;

  run(request: SandboxRequest, options?: SandboxRunOptions): Promise<SandboxResult> {
    return runSandbox(() => this.open(request, true), request, options);
  }

  start(
    request: SandboxRequest,
    secretsFor?: (sandbox: StartedSandbox) => Readonly<Record<string, string>>,
  ): Promise<StartedSandbox> {
    return startSandbox(() => this.open(request, false), request, secretsFor);
  }
}
