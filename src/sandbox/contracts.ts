interface InlineSandboxFile {
  readonly path: string;
  readonly contents: Uint8Array | string;
}

/**
 * A file the sandbox fetches itself from a URL (a signed artifact URL) and verifies by SHA-256,
 * so the worker never buffers or uploads large bundles: E2B's client-side request timeout made
 * concurrent 300 MB `files.write` calls fail, and E2B recommends pulling from a URL in-sandbox.
 */
export interface RemoteSandboxFile {
  readonly path: string;
  readonly url: string;
  readonly sha256: string;
}

export type SandboxFile = InlineSandboxFile | RemoteSandboxFile;

export function isRemoteSandboxFile(file: SandboxFile): file is RemoteSandboxFile {
  return "url" in file;
}

export interface SandboxRequest {
  readonly runId: string;
  readonly stage: string;
  readonly command: readonly string[];
  readonly files?: readonly SandboxFile[];
  /** Required after exit zero; best-effort diagnostic outputs after nonzero/failure. */
  readonly outputPaths?: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly cpu?: number;
  readonly memoryMiB?: number;
}

/** Model tokens an agent sandbox consumed, from Pi's per-message usage. */
export interface ModelUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly messages: number;
}

/** Provider/accounting-backed cost observed while one sandbox request is running. */
export interface SandboxCostSnapshot {
  readonly stage: string;
  readonly state: "estimated" | "partial" | "unpriced" | "unknown";
  readonly sandboxSeconds: number;
  readonly sandboxUsd?: number;
  readonly modelUsd?: number;
  readonly updatedAt: string;
}

/** A declared output's digest, computed in the sandbox. */
export interface SandboxFileDigest {
  readonly sha256: string;
  readonly sizeBytes: number;
}

/** Where the sandbox PUTs an output itself; undefined reads it back into this process instead. */
export type SandboxUploadTarget = (
  file: SandboxFileDigest,
) => Promise<
  { readonly url: string; readonly headers: Readonly<Record<string, string>> } | undefined
>;

export interface SandboxRunOptions {
  readonly signal?: AbortSignal;
  /**
   * Declared outputs the sandbox uploads after exit 0, keyed by path, so large archives never
   * pass through this process. They are never read back after a failure. An object that already
   * exists counts as uploaded, so the caller checks the stored digest.
   */
  readonly uploads?: Readonly<Record<string, SandboxUploadTarget>>;
}

export interface SandboxResult {
  readonly sandboxId: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputs: Readonly<Record<string, Uint8Array>>;
  /** Outputs the sandbox uploaded itself instead of returning. */
  readonly uploaded?: Readonly<Record<string, SandboxFileDigest>>;
}

export class SandboxExecutionError extends Error {
  constructor(
    message: string,
    readonly result: SandboxResult,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SandboxExecutionError";
  }
}

/**
 * The provider refused a new sandbox because the account is at its concurrent-sandbox quota.
 * Its name is the Temporal failure type workflows wait on (the workflow bundle shares it).
 */
export class SandboxCapacityError extends Error {
  static readonly type = "SandboxCapacityError";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = SandboxCapacityError.type;
  }
}

/** A sandbox left running by `start`: enough to stop it later and bill for its lifetime. */
export interface StartedSandbox {
  readonly sandboxId: string;
  /** Shared credential admission lease, retained while a detached sandbox is alive. */
  readonly capacityLeaseId?: string;
  readonly stage: string;
  readonly startedAt: string;
  /** When the provider deletes it on its own. */
  readonly expiresAt: string;
  readonly cpu?: number;
  readonly memoryMiB?: number;
  /** Set by metering: what its live cost is priced from. */
  readonly rates?: { readonly model?: string; readonly sandboxProvider?: SandboxProvider };
}

export type SandboxProvider = "docker" | "e2b" | "modal" | "vercel" | "daytona";

/**
 * `run` executes one command in a fresh sandbox and deletes the sandbox afterwards. Declared
 * outputs are required after exit 0 and best-effort otherwise; a hard deadline returns exit
 * code 124. `start` stages the files and launches the command detached instead, returning while
 * it runs: the sandbox lives until `stop` or its own timeout. `secretsFor` adds secrets that
 * depend on the new sandbox.
 */
export interface SandboxExecutor {
  run(request: SandboxRequest, options?: SandboxRunOptions): Promise<SandboxResult>;
  start(
    request: SandboxRequest,
    secretsFor?: (sandbox: StartedSandbox) => Readonly<Record<string, string>>,
  ): Promise<StartedSandbox>;
  /** Deletes a started sandbox; succeeds when it is already gone. `usage` is what it consumed. */
  stop(sandbox: StartedSandbox, usage?: ModelUsage): Promise<void>;
  close(): void;
}

/** Where sandboxes report back, and the secret the API checks their grants with. */
export interface SandboxCallback {
  readonly secret: string;
  readonly url: string;
}
