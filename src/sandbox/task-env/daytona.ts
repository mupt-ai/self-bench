import { join } from "node:path";
import { Daytona, Image, type Sandbox } from "@daytonaio/sdk";
import { shellQuote } from "../../lib/util.js";
import { downloadDirectoryViaTar, uploadDirectoryViaTar } from "./tar-transfer.js";
import {
  type ExecOptions,
  type ExecResult,
  registryLoginFromEnv,
  type StartTaskEnvOptions,
  type TaskEnvironment,
  type TaskEnvironmentDriver,
  wrapBashCommand,
} from "./types.js";

const CREATE_TIMEOUT_SEC = 20 * 60;
const DELETE_TIMEOUT_SEC = 60;

export interface DaytonaDriverOptions {
  readonly clientFactory?: (env: NodeJS.ProcessEnv) => Daytona;
}

function defaultDaytonaClient(env: NodeJS.ProcessEnv): Daytona {
  const apiKey = env.DAYTONA_API_KEY?.trim();
  const apiUrl = env.DAYTONA_API_URL?.trim();
  const target = env.DAYTONA_TARGET?.trim();
  return new Daytona({
    ...(apiKey ? { apiKey } : {}),
    ...(apiUrl ? { apiUrl } : {}),
    ...(target ? { target } : {}),
  });
}

/** Native Daytona JS SDK task environment driver (replaces SelfBenchDaytonaEnvironment). */
export function createDaytonaTaskEnvDriver(
  options: DaytonaDriverOptions = {},
): TaskEnvironmentDriver {
  const makeClient = options.clientFactory ?? defaultDaytonaClient;

  return {
    async start(startOptions: StartTaskEnvOptions): Promise<TaskEnvironment> {
      const { source, network, env, onLog } = startOptions;
      const client = makeClient(env);
      const image = source.dockerImage
        ? Image.base(source.dockerImage)
        : Image.fromDockerfile(join(source.contextDir, "Dockerfile"));
      const login = source.registryLogin ?? registryLoginFromEnv(env, source.dockerImage);
      const name = `sb-${source.taskName.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32)}-${crypto.randomUUID().slice(0, 8)}`;
      onLog?.(`Creating Daytona sandbox ${name}`);
      const sandbox = await client.create(
        {
          image,
          name,
          ...(source.resources.cpus || source.resources.memoryMb || source.resources.storageMb
            ? {
                resources: {
                  ...(source.resources.cpus ? { cpu: Math.ceil(source.resources.cpus) } : {}),
                  ...(source.resources.memoryMb
                    ? { memory: Math.ceil(source.resources.memoryMb / 1024) }
                    : {}),
                  ...(source.resources.storageMb
                    ? { disk: Math.ceil(source.resources.storageMb / 1024) }
                    : {}),
                },
              }
            : {}),
          ephemeral: true,
          autoStopInterval: 0,
          ...(network.mode === "no-network" ? { networkBlockAll: true } : {}),
          ...(login
            ? {
                envVars: {
                  SELFBENCH_REGISTRY_HOST: login.host,
                },
              }
            : {}),
        },
        { timeout: Math.min(CREATE_TIMEOUT_SEC, Math.max(120, source.buildTimeoutSec)) },
      );
      return wrapDaytonaSandbox(client, sandbox, source.workdir, source.defaultUser);
    },
  };
}

function wrapDaytonaSandbox(
  client: Daytona,
  sandbox: Sandbox,
  workdir: string | undefined,
  defaultUser: string | undefined,
): TaskEnvironment {
  let closed = false;
  const exec = async (command: string, options: ExecOptions = {}): Promise<ExecResult> => {
    const script = wrapBashCommand(command, {
      ...((options.cwd ?? workdir) ? { cwd: options.cwd ?? workdir } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    const full =
      options.user && options.user !== "root"
        ? `su -s /bin/bash ${shellQuote(options.user)} -c ${shellQuote(script)}`
        : `bash -c ${shellQuote(script)}`;
    const timeoutSec = options.timeoutMs ? Math.max(1, Math.ceil(options.timeoutMs / 1000)) : 3600;
    const response = await sandbox.process.executeCommand(
      full,
      options.cwd ?? workdir,
      options.env ? { ...options.env } : undefined,
      timeoutSec,
    );
    const stdout = response.result ?? "";
    if (stdout) options.onOutput?.("stdout", stdout);
    return {
      stdout,
      stderr: "",
      exitCode: response.exitCode ?? 0,
    };
  };

  const self: TaskEnvironment = {
    ...(defaultUser ? { defaultUser } : {}),
    ...(workdir ? { workdir } : {}),
    exec,
    async writeFile(remotePath: string, content: Buffer | string): Promise<void> {
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      await sandbox.fs.uploadFile(bytes, remotePath);
    },
    async readFile(remotePath: string): Promise<Buffer | undefined> {
      try {
        return await sandbox.fs.downloadFile(remotePath);
      } catch {
        return undefined;
      }
    },
    async uploadDir(localDir: string, remoteDir: string): Promise<void> {
      await uploadDirectoryViaTar(self, localDir, remoteDir);
    },
    async downloadDir(
      remoteDir: string,
      localDir: string,
      options?: { maxBytes?: number },
    ): Promise<void> {
      await downloadDirectoryViaTar(self, remoteDir, localDir, options?.maxBytes);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await sandbox.delete(DELETE_TIMEOUT_SEC).catch(() => undefined);
      await Promise.resolve(client[Symbol.asyncDispose]?.()).catch(() => undefined);
    },
  };
  return self;
}
