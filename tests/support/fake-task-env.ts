import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HarborEnvironment } from "../../src/contracts/config/providers.js";
import type {
  ExecOptions,
  ExecResult,
  NetworkPolicy,
  PrepareImageResult,
  StartTaskEnvOptions,
  TaskEnvFactory,
  TaskEnvironment,
  TaskImageSource,
} from "../../src/sandbox/task-env/types.js";

interface RecordedExec {
  readonly command: string;
  readonly options: ExecOptions;
  /** The sandbox's network when the command ran. */
  readonly network: NetworkPolicy;
}

export interface RecordedStart {
  readonly environment: HarborEnvironment;
  readonly options: StartTaskEnvOptions;
  readonly execs: RecordedExec[];
  readonly writes: Map<string, Buffer>;
  readonly uploads: Array<{ localDir: string; remoteDir: string }>;
  closed: boolean;
}

export interface FakeTaskEnvBehavior {
  readonly onExec?: (
    command: string,
    options: ExecOptions,
    files: Map<string, Buffer>,
    record: RecordedStart,
  ) => ExecResult | Promise<ExecResult> | undefined;
  readonly onStart?: (
    options: StartTaskEnvOptions,
    files: Map<string, Buffer>,
    record: RecordedStart,
  ) => void | Promise<void>;
  readonly onPrepare?: (
    source: TaskImageSource,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ) => PrepareImageResult | Promise<PrepareImageResult>;
  /** Runs before a network change applies; throwing leaves the old policy in place. */
  readonly onNetwork?: (policy: NetworkPolicy) => void | Promise<void>;
  /** Behaves like a driver that cannot restrict a running sandbox. */
  readonly fixedNetwork?: boolean;
  /** Static files seeded into the fake container filesystem before start (e.g. `/logs/verifier/reward.txt`). */
  readonly files?: Readonly<Record<string, string | Buffer>>;
}

/**
 * In-memory `TaskEnvFactory` for fast, deterministic tests of the native TypeScript eval runner.
 * Supports full file writes/reads, directory downloads (by prefix), exec hooks, and image prebuild hooks.
 */
export function createFakeTaskEnv(behavior: FakeTaskEnvBehavior = {}): {
  readonly factory: TaskEnvFactory;
  readonly starts: RecordedStart[];
  readonly prepares: Array<{
    environment: HarborEnvironment;
    source: TaskImageSource;
    env: NodeJS.ProcessEnv;
  }>;
} {
  const starts: RecordedStart[] = [];
  const prepares: Array<{
    environment: HarborEnvironment;
    source: TaskImageSource;
    env: NodeJS.ProcessEnv;
  }> = [];

  const factory: TaskEnvFactory = (environment: HarborEnvironment) => ({
    ...(behavior.fixedNetwork ? {} : { restrictsRunning: true as const }),
    async start(options: StartTaskEnvOptions): Promise<TaskEnvironment> {
      const files = new Map<string, Buffer>();
      for (const [path, value] of Object.entries(behavior.files ?? {})) {
        files.set(path, typeof value === "string" ? Buffer.from(value, "utf8") : value);
      }
      const record: RecordedStart = {
        environment,
        options,
        execs: [],
        writes: files,
        uploads: [],
        closed: false,
      };
      starts.push(record);
      await behavior.onStart?.(options, files, record);

      let network = options.network;
      const env: TaskEnvironment = {
        ...(options.source.defaultUser ? { defaultUser: options.source.defaultUser } : {}),
        ...(options.source.workdir ? { workdir: options.source.workdir } : {}),
        async exec(command: string, execOptions: ExecOptions = {}): Promise<ExecResult> {
          record.execs.push({ command, options: execOptions, network });
          const custom = await behavior.onExec?.(command, execOptions, files, record);
          if (custom) return custom;
          return { stdout: "", stderr: "", exitCode: 0 };
        },
        async writeFile(remotePath: string, content: Buffer | string): Promise<void> {
          files.set(
            remotePath,
            typeof content === "string" ? Buffer.from(content, "utf8") : content,
          );
        },
        async readFile(remotePath: string): Promise<Buffer | undefined> {
          return files.get(remotePath);
        },
        async uploadDir(localDir: string, remoteDir: string): Promise<void> {
          record.uploads.push({ localDir, remoteDir });
        },
        async downloadDir(remoteDir: string, localDir: string): Promise<void> {
          await mkdir(localDir, { recursive: true });
          const prefix = remoteDir.endsWith("/") ? remoteDir : `${remoteDir}/`;
          for (const [path, content] of files.entries()) {
            if (!path.startsWith(prefix)) continue;
            const rel = path.slice(prefix.length);
            if (!rel) continue;
            const target = join(localDir, rel);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, content);
          }
        },
        async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
          await behavior.onNetwork?.(policy);
          network = policy;
        },
        async close(): Promise<void> {
          record.closed = true;
        },
      };
      return env;
    },
    ...(behavior.onPrepare
      ? (() => {
          const onPrepare = behavior.onPrepare;
          return {
            async prepareImage(
              source: TaskImageSource,
              env: NodeJS.ProcessEnv,
              signal?: AbortSignal,
            ): Promise<PrepareImageResult> {
              prepares.push({ environment, source, env });
              return await onPrepare(source, env, signal);
            },
          };
        })()
      : {}),
  });

  return { factory, starts, prepares };
}

/** Outputs of a generated task's git collection command in the solver sandbox. */
export function seedAgentPatch(files: Map<string, Buffer>, patch: string) {
  files.set("/opt/selfbench/agent.patch", Buffer.from(patch));
  files.set("/opt/selfbench/agent-base", Buffer.from("setup\nsnapshot\n"));
}
