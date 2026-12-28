import { CommandExitError, E2B, TimeoutError } from "e2b";
import { raceAbort, sleep } from "../../lib/util.js";
import {
  buildE2BTemplate,
  e2bTemplateName,
  translateE2BPlanError,
  whenE2BFree,
} from "./e2b-template.js";
import { downloadDirectoryViaTar, uploadDirectoryViaTar } from "./tar-transfer.js";
import {
  type ExecOptions,
  type ExecResult,
  IMAGE_ENV_PROFILE_PATH,
  type NetworkPolicy,
  type PrepareImageResult,
  SANDBOX_LIFETIME_MS,
  type StartTaskEnvOptions,
  type TaskEnvironment,
  type TaskEnvironmentDriver,
  type TaskImageSource,
  wrapBashCommand,
} from "./types.js";

export { e2bTemplateName, translateE2BPlanError } from "./e2b-template.js";

const RECONNECTS = 3;
const RECONNECT_WAIT_MS = 5_000;
/** For installs, setup and cleanup. E2B waits forever on a sandbox that ran out of memory. */
const DEFAULT_LIMIT_MS = 10 * 60_000;
const E2B_PREPARED_ENV = "SELFBENCH_E2B_TEMPLATES_PREPARED";
/** After a failed first build, E2B says the template exists but has nothing to start. */
const NEVER_BUILT = /tag 'default' does not exist/i;

export interface E2BDriverOptions {
  readonly lease?: <T>(
    name: string,
    run: (deadline: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  readonly clientFactory?: (env: NodeJS.ProcessEnv) => E2B;
}

function defaultE2BClient(env: NodeJS.ProcessEnv): E2B {
  const apiKey = env.E2B_API_KEY?.trim();
  const domain = env.E2B_DOMAIN?.trim();
  return new E2B({
    ...(apiKey ? { apiKey } : {}),
    ...(domain ? { domain } : {}),
  });
}

/** Native E2B JS SDK task environment driver (replaces SelfBenchE2BEnvironment + selfbench_prepare). */
export function createE2BTaskEnvDriver(options: E2BDriverOptions = {}): TaskEnvironmentDriver {
  const makeClient = options.clientFactory ?? defaultE2BClient;

  const ensureTemplate = async (
    client: E2B,
    source: TaskImageSource,
    env: NodeJS.ProcessEnv,
    name: string,
    mode: "prepare" | "start" | "rebuild",
    signal?: AbortSignal,
    onLog?: (line: string) => void,
  ): Promise<PrepareImageResult> => {
    const ensure = async (signal?: AbortSignal): Promise<PrepareImageResult> => {
      const exists =
        mode !== "rebuild" &&
        (await whenE2BFree(
          `template lookup ${name}`,
          () => client.Template.exists(name),
          signal,
          onLog,
        ));
      if (exists) return { status: "exists", detail: name };
      if (env[E2B_PREPARED_ENV] === "1")
        onLog?.(`E2B template ${name} not found despite prebuild; building now`);
      try {
        await whenE2BFree(
          `template build ${name}`,
          () => buildE2BTemplate(client, name, source, env, signal),
          signal,
          onLog,
        );
        return { status: "built", detail: name };
      } catch (cause) {
        signal?.throwIfAborted();
        const error = translateE2BPlanError(cause, source.resources.memoryMb);
        const message = error instanceof Error ? error.message : String(error);
        if (mode !== "prepare" || /^5\d\d:/.test(message)) throw error;
        return {
          status: "failed",
          detail: `E2B could not make it into template ${name}: ${message.replace(/\s+/g, " ").trim()}`,
        };
      }
    };
    return options.lease ? options.lease(name, ensure, signal) : ensure(signal);
  };

  return {
    restrictsRunning: true,
    async start(startOptions: StartTaskEnvOptions): Promise<TaskEnvironment> {
      const { source, network, env, signal, onLog } = startOptions;
      const client = makeClient(env);
      const name = await e2bTemplateName(source);
      await ensureTemplate(client, source, env, name, "start", signal, onLog);
      const e2bNetwork = e2bNetworkConfig(network);
      const create = () =>
        whenE2BFree(
          "sandbox",
          async () => {
            try {
              return await client.Sandbox.create(name, {
                timeoutMs: SANDBOX_LIFETIME_MS,
                ...(e2bNetwork ? { network: e2bNetwork } : {}),
                ...(network.mode === "no-network" ? { allowInternetAccess: false } : {}),
              });
            } catch (error) {
              throw translateE2BPlanError(error, source.resources.memoryMb);
            }
          },
          signal,
          onLog,
        );
      const sandbox = await create().catch(async (error) => {
        if (!NEVER_BUILT.test(String(error))) throw error;
        onLog?.(`E2B never finished building template ${name}; building it again`);
        await ensureTemplate(client, source, env, name, "rebuild", signal, onLog);
        return create();
      });
      return wrapE2BSandbox(sandbox, source.workdir, source.defaultUser, onLog);
    },

    async prepareImage(
      source: TaskImageSource,
      env: NodeJS.ProcessEnv,
      signal?: AbortSignal,
    ): Promise<PrepareImageResult> {
      const client = makeClient(env);
      const name = await e2bTemplateName(source);
      return ensureTemplate(client, source, env, name, "prepare", signal);
    },
  };
}

function e2bNetworkConfig(
  network: NetworkPolicy,
): { allowOut?: string[]; denyOut?: string[] } | undefined {
  if (network.mode === "public") return undefined;
  if (network.mode === "no-network") return { denyOut: ["0.0.0.0/0"] };
  return { allowOut: [...new Set(network.allowedHosts)], denyOut: ["0.0.0.0/0"] };
}

function wrapE2BSandbox(
  sandbox: Awaited<ReturnType<E2B["Sandbox"]["create"]>>,
  workdir: string | undefined,
  defaultUser: string | undefined,
  onLog?: (line: string) => void,
): TaskEnvironment {
  let closed = false;
  const readExitStatus = async (path: string): Promise<number | undefined> => {
    try {
      if (!(await sandbox.files.exists(path))) return undefined;
      const raw = await sandbox.files.read(path, { format: "text" });
      const code = Number.parseInt(raw.trim(), 10);
      return Number.isNaN(code) ? undefined : code;
    } catch {
      return undefined;
    }
  };

  const exec = async (command: string, options: ExecOptions = {}): Promise<ExecResult> => {
    const statusPath = `/tmp/.selfbench-exit-${crypto.randomUUID()}`;
    const wrapped = `if [ -f ${IMAGE_ENV_PROFILE_PATH} ]; then . ${IMAGE_ENV_PROFILE_PATH}; fi\ntrap 'printf %s $? > ${statusPath}' EXIT\n${wrapBashCommand(command)}`;
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const user = options.user ?? defaultUser ?? "root";
    const cwd = options.cwd ?? workdir;
    const timeoutMs = options.timeoutMs || DEFAULT_LIMIT_MS;
    const deadline = Date.now() + timeoutMs;
    let handle = await sandbox.commands.run(wrapped, {
      background: true,
      user,
      ...(cwd ? { cwd } : {}),
      ...(options.env ? { envs: { ...options.env } } : {}),
      timeoutMs,
      onStdout: (data) => {
        stdoutChunks.push(data);
        options.onOutput?.("stdout", data);
      },
      onStderr: (data) => {
        stderrChunks.push(data);
        options.onOutput?.("stderr", data);
      },
    });
    const pid = handle.pid;
    let dropped: unknown;
    for (let attempt = 0; attempt <= RECONNECTS; attempt += 1) {
      if (attempt > 0) {
        const wait = RECONNECT_WAIT_MS * 2 ** (attempt - 1);
        await (options.signal ? raceAbort(sleep(wait), options.signal) : sleep(wait));
        const code = await readExitStatus(statusPath);
        if (code !== undefined) {
          return { stdout: stdoutChunks.join(""), stderr: stderrChunks.join(""), exitCode: code };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new TimeoutError(
            `Command exceeded its ${Math.round(timeoutMs / 1000)}s time limit`,
          );
        }
        try {
          handle = await sandbox.commands.connect(pid, {
            timeoutMs: remaining,
            onStdout: (data) => {
              stdoutChunks.push(data);
              options.onOutput?.("stdout", data);
            },
            onStderr: (data) => {
              stderrChunks.push(data);
              options.onOutput?.("stderr", data);
            },
          });
        } catch (error) {
          onLog?.(
            `Reconnecting to E2B pid ${pid} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
      }
      try {
        const result = await handle.wait();
        return {
          stdout: stdoutChunks.join("") || result.stdout,
          stderr: stderrChunks.join("") || result.stderr,
          exitCode: result.exitCode,
        };
      } catch (error) {
        if (error instanceof CommandExitError) {
          return {
            stdout: stdoutChunks.join("") || error.stdout,
            stderr: stderrChunks.join("") || error.stderr,
            exitCode: error.exitCode,
          };
        }
        if (error instanceof TimeoutError) throw error;
        dropped = error;
        onLog?.(
          `E2B dropped stream for pid ${pid}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const finalCode = await readExitStatus(statusPath);
    if (finalCode !== undefined) {
      return { stdout: stdoutChunks.join(""), stderr: stderrChunks.join(""), exitCode: finalCode };
    }
    throw dropped;
  };

  const self: TaskEnvironment = {
    ...(defaultUser ? { defaultUser } : {}),
    ...(workdir ? { workdir } : {}),
    exec,
    async writeFile(remotePath: string, content: Buffer | string): Promise<void> {
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      await sandbox.files.write(remotePath, Uint8Array.from(bytes).buffer);
    },
    async readFile(remotePath: string): Promise<Buffer | undefined> {
      try {
        const bytes = await sandbox.files.read(remotePath, { format: "bytes" });
        return Buffer.from(bytes);
      } catch {
        return undefined;
      }
    },
    async uploadDir(localDir: string, remoteDir: string): Promise<void> {
      await uploadDirectoryViaTar(self, localDir, remoteDir, {
        partBytes: 8 * 1024 * 1024,
        ...(onLog ? { onLog } : {}),
      });
    },
    async downloadDir(
      remoteDir: string,
      localDir: string,
      options?: { maxBytes?: number },
    ): Promise<void> {
      await downloadDirectoryViaTar(self, remoteDir, localDir, options?.maxBytes);
    },
    async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
      // The update replaces every rule, so an empty one is the public network.
      await sandbox.updateNetwork(e2bNetworkConfig(policy) ?? {});
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await sandbox.kill().catch(() => undefined);
    },
  };
  return self;
}
