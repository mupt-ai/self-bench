import { CommandExitError, type E2B, FileNotFoundError, RateLimitError, TimeoutError } from "e2b";
import { raceAbort, sleep } from "../../lib/util.js";
import { SandboxCapacityError } from "../../sandbox/contracts.js";
import {
  buildE2BTemplate,
  defaultE2BClient,
  e2bTemplateName,
  stopImageServices,
  translateE2BPlanError,
  whenE2BFree,
} from "./e2b-template.js";
import { execOutput, outputTail } from "./output.js";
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
        if (mode !== "prepare" || /^5\d\d:|an internal error occurred/i.test(message)) throw error;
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
      const create = async () => {
        signal?.throwIfAborted();
        try {
          return await client.Sandbox.create(name, {
            timeoutMs: SANDBOX_LIFETIME_MS,
            ...(e2bNetwork ? { network: e2bNetwork } : {}),
            ...(network.mode === "no-network" ? { allowInternetAccess: false } : {}),
          });
        } catch (error) {
          if (error instanceof RateLimitError)
            throw new SandboxCapacityError("E2B has no room for another sandbox");
          throw translateE2BPlanError(error, source.resources.memoryMb);
        }
      };
      const sandbox = await create().catch(async (error) => {
        if (!NEVER_BUILT.test(String(error))) throw error;
        onLog?.(`E2B never finished building template ${name}; building it again`);
        await ensureTemplate(client, source, env, name, "rebuild", signal, onLog);
        return create();
      });
      const environment = wrapE2BSandbox(sandbox, source.workdir, source.defaultUser, onLog);
      await stopImageServices(environment, signal, onLog);
      return environment;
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
    const output = execOutput(options.onOutput);
    // The SDK's handle keeps everything a command prints, in fields it has no option to bound.
    const take = (stream: "stdout" | "stderr", data: string) => {
      output.take(stream, data);
      if (handle) Object.assign(handle, { _stdout: "", _stderr: "" });
    };
    const finished = (exitCode: number, unstreamed = { stdout: "", stderr: "" }): ExecResult => ({
      stdout: output.text("stdout") || outputTail(unstreamed.stdout),
      stderr: output.text("stderr") || outputTail(unstreamed.stderr),
      exitCode,
    });
    const user = options.user ?? defaultUser ?? "root";
    const cwd = options.cwd ?? workdir;
    const timeoutMs = options.timeoutMs || DEFAULT_LIMIT_MS;
    const deadline = Date.now() + timeoutMs;
    let handle: Awaited<ReturnType<typeof sandbox.commands.connect>> | undefined;
    const started = await sandbox.commands.run(wrapped, {
      background: true,
      user,
      ...(cwd ? { cwd } : {}),
      ...(options.env ? { envs: { ...options.env } } : {}),
      timeoutMs,
      onStdout: (data) => take("stdout", data),
      onStderr: (data) => take("stderr", data),
    });
    handle = started;
    const pid = started.pid;
    let dropped: unknown;
    for (let attempt = 0; attempt <= RECONNECTS; attempt += 1) {
      if (attempt > 0) {
        const wait = RECONNECT_WAIT_MS * 2 ** (attempt - 1);
        await (options.signal ? raceAbort(sleep(wait), options.signal) : sleep(wait));
        const code = await readExitStatus(statusPath);
        if (code !== undefined) return finished(code);
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new TimeoutError(
            `Command exceeded its ${Math.round(timeoutMs / 1000)}s time limit`,
          );
        }
        try {
          handle = await sandbox.commands.connect(pid, {
            timeoutMs: remaining,
            onStdout: (data) => take("stdout", data),
            onStderr: (data) => take("stderr", data),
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
        return finished(result.exitCode, result);
      } catch (error) {
        if (error instanceof CommandExitError) return finished(error.exitCode, error);
        if (error instanceof TimeoutError) throw error;
        dropped = error;
        onLog?.(
          `E2B dropped stream for pid ${pid}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const finalCode = await readExitStatus(statusPath);
    if (finalCode !== undefined) return finished(finalCode);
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
      } catch (error) {
        // Only a missing file is an answer; a failed transfer must not pass for one.
        if (error instanceof FileNotFoundError) return undefined;
        throw error;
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
