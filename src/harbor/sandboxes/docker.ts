import { access, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type CommandOptions, runCommand } from "../../lib/process.js";
import { shellQuote } from "../../lib/util.js";
import { downloadDirectoryViaTar, uploadDirectoryViaTar } from "./tar-transfer.js";
import {
  type ExecOptions,
  type ExecResult,
  type NetworkPolicy,
  type StartTaskEnvOptions,
  type TaskEnvironment,
  type TaskEnvironmentDriver,
  wrapBashCommand,
} from "./types.js";

const DOCKER_OP_TIMEOUT_MS = 10 * 60 * 1000;

/** Local Docker CLI task environment (supports prebuilt images, Dockerfiles, and compose). */
export function createDockerTaskEnvDriver(
  command: typeof runCommand = runCommand,
): TaskEnvironmentDriver {
  return {
    async start(options: StartTaskEnvOptions): Promise<TaskEnvironment> {
      const { source, network, env, signal, onLog } = options;
      const composePath = join(source.contextDir, "docker-compose.yaml");
      const useCompose = await access(composePath).then(
        () => true,
        () => false,
      );
      const id =
        `sb-${source.taskName.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32)}-${crypto.randomUUID().slice(0, 8)}`.toLowerCase();
      const dockerEnv = dockerProcessEnv(env);
      const buildTimeoutMs = Math.max(60_000, source.buildTimeoutSec * 1000);

      if (useCompose) {
        return await startComposeEnvironment(
          command,
          id,
          source.contextDir,
          composePath,
          dockerEnv,
          buildTimeoutMs,
          source.workdir,
          source.defaultUser,
          signal,
          onLog,
        );
      }

      let imageRef = source.dockerImage;
      let builtTag: string | undefined;
      if (!imageRef) {
        builtTag = `selfbench-task:${id}`;
        onLog?.(`Building Docker image ${builtTag} from ${source.contextDir}`);
        const built = await command("docker", ["build", "-t", builtTag, source.contextDir], {
          env: dockerEnv,
          timeoutMs: buildTimeoutMs,
          ...(signal ? { signal } : {}),
          onOutput: (_stream, chunk) => onLog?.(Buffer.from(chunk).toString("utf8").trimEnd()),
        });
        if (built.exitCode !== 0) {
          throw new Error(
            `Docker build failed (${built.exitCode}): ${built.stderr || built.stdout}`,
          );
        }
        imageRef = builtTag;
      } else {
        onLog?.(`Starting Docker container from ${imageRef}`);
      }

      const runArgs = ["run", "-d", "--name", id, "--init"];
      if (network.mode === "no-network") {
        runArgs.push("--network", "none");
      }
      if (source.resources.cpus) runArgs.push("--cpus", String(source.resources.cpus));
      if (source.resources.memoryMb) runArgs.push("--memory", `${source.resources.memoryMb}m`);
      if (source.workdir) runArgs.push("-w", source.workdir);
      runArgs.push(imageRef, "sh", "-c", "sleep infinity");

      const started = await command("docker", runArgs, {
        env: dockerEnv,
        timeoutMs: DOCKER_OP_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
      if (started.exitCode !== 0) {
        throw new Error(
          `Docker run failed (${started.exitCode}): ${started.stderr || started.stdout}`,
        );
      }
      const containerId = started.stdout.trim() || id;
      return buildDockerContainerEnv(
        command,
        containerId,
        dockerEnv,
        source.workdir,
        source.defaultUser,
        async () => {
          await command("docker", ["rm", "-f", containerId], {
            env: dockerEnv,
            allowFailure: true,
            timeoutMs: 60_000,
          }).catch(() => undefined);
          if (builtTag) {
            await command("docker", ["rmi", "-f", builtTag], {
              env: dockerEnv,
              allowFailure: true,
              timeoutMs: 60_000,
            }).catch(() => undefined);
          }
        },
        network,
      );
    },
  };
}

async function startComposeEnvironment(
  command: typeof runCommand,
  project: string,
  contextDir: string,
  composePath: string,
  dockerEnv: NodeJS.ProcessEnv,
  buildTimeoutMs: number,
  workdir: string | undefined,
  defaultUser: string | undefined,
  signal: AbortSignal | undefined,
  onLog: ((line: string) => void) | undefined,
): Promise<TaskEnvironment> {
  onLog?.(`Starting Docker Compose project ${project}`);
  const up = await command(
    "docker",
    ["compose", "-p", project, "-f", composePath, "up", "-d", "--build"],
    {
      cwd: contextDir,
      env: dockerEnv,
      timeoutMs: buildTimeoutMs,
      ...(signal ? { signal } : {}),
      onOutput: (_stream, chunk) => onLog?.(Buffer.from(chunk).toString("utf8").trimEnd()),
    },
  );
  if (up.exitCode !== 0) {
    throw new Error(`Docker compose up failed (${up.exitCode}): ${up.stderr || up.stdout}`);
  }
  const ps = await command(
    "docker",
    ["compose", "-p", project, "-f", composePath, "ps", "-q", "main"],
    {
      cwd: contextDir,
      env: dockerEnv,
      timeoutMs: 30_000,
      ...(signal ? { signal } : {}),
      allowFailure: true,
    },
  );
  const fallback =
    ps.stdout.trim() ||
    (
      await command("docker", ["compose", "-p", project, "-f", composePath, "ps", "-q"], {
        cwd: contextDir,
        env: dockerEnv,
        timeoutMs: 30_000,
        ...(signal ? { signal } : {}),
      })
    ).stdout
      .trim()
      .split("\n")[0];
  if (!fallback) throw new Error(`Docker compose started no container for ${project}`);
  return buildDockerContainerEnv(command, fallback, dockerEnv, workdir, defaultUser, async () => {
    await command(
      "docker",
      ["compose", "-p", project, "-f", composePath, "down", "--volumes", "--remove-orphans"],
      { cwd: contextDir, env: dockerEnv, allowFailure: true, timeoutMs: 120_000 },
    ).catch(() => undefined);
  });
}

function buildDockerContainerEnv(
  command: typeof runCommand,
  containerId: string,
  dockerEnv: NodeJS.ProcessEnv,
  workdir: string | undefined,
  defaultUser: string | undefined,
  cleanup: () => Promise<void>,
  initialNetwork?: NetworkPolicy,
): TaskEnvironment {
  let closed = false;
  const exec = async (
    cmd: string,
    options: ExecOptions = {},
    rawOutput?: CommandOptions["onOutput"],
  ): Promise<ExecResult> => {
    const args = ["exec"];
    const user = options.user ?? defaultUser;
    if (user) args.push("-u", user);
    const cwd = options.cwd ?? workdir;
    if (cwd) args.push("-w", cwd);
    if (options.env) {
      for (const [key, value] of Object.entries(options.env)) {
        args.push("-e", `${key}=${value}`);
      }
    }
    args.push(containerId, "bash", "-c", wrapBashCommand(cmd));
    const onOutput =
      rawOutput ??
      (options.onOutput
        ? (stream, chunk) => options.onOutput?.(stream, Buffer.from(chunk).toString("utf8"))
        : undefined);
    return await command("docker", args, {
      env: dockerEnv,
      allowFailure: true,
      timeoutMs: options.timeoutMs ?? 60 * 60 * 1000,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(onOutput ? { onOutput } : {}),
    });
  };

  const writeFile = async (remotePath: string, content: Buffer | string): Promise<void> => {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const b64 = buf.toString("base64");
    const parent = remotePath.slice(0, remotePath.lastIndexOf("/")) || "/";
    const res = await exec(
      `mkdir -p ${shellQuote(parent)} && printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(remotePath)}`,
      { user: "root" },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Docker writeFile ${remotePath} failed: ${res.stderr || res.stdout}`);
    }
  };

  const readFile = async (remotePath: string): Promise<Buffer | undefined> => {
    const path = shellQuote(remotePath);
    const chunks: Buffer[] = [];
    // ExecResult.stdout is a bounded text log, not a lossless file transport.
    const res = await exec(
      `if [ -f ${path} ]; then cat -- ${path}; elif [ ! -e ${path} ] && [ ! -L ${path} ]; then exit 42; else echo 'not a regular file' >&2; exit 1; fi`,
      { user: "root" },
      (stream, chunk) => {
        if (stream === "stdout") chunks.push(Buffer.from(chunk));
      },
    );
    if (res.exitCode === 42) return undefined;
    if (res.exitCode !== 0)
      throw new Error(`Docker readFile ${remotePath} failed (${res.exitCode}): ${res.stderr}`);
    return Buffer.concat(chunks);
  };

  const self: TaskEnvironment = {
    ...(defaultUser ? { defaultUser } : {}),
    ...(workdir ? { workdir } : {}),
    exec,
    writeFile,
    readFile,
    async uploadDir(localDir: string, remoteDir: string): Promise<void> {
      const stats = await lstat(localDir).catch(() => undefined);
      if (!stats?.isDirectory()) return;
      await uploadDirectoryViaTar(self, localDir, remoteDir);
    },
    async downloadDir(
      remoteDir: string,
      localDir: string,
      options?: { maxBytes?: number },
    ): Promise<void> {
      await mkdir(localDir, { recursive: true });
      await downloadDirectoryViaTar(self, remoteDir, localDir, options?.maxBytes);
    },
    async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
      if (initialNetwork?.mode === policy.mode) return;
      if (policy.mode === "no-network") {
        await command("docker", ["network", "disconnect", "bridge", containerId], {
          env: dockerEnv,
          allowFailure: true,
          timeoutMs: 30_000,
        }).catch(() => undefined);
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await cleanup();
    },
  };
  return self;
}

function dockerProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "DOCKER_HOST",
    "DOCKER_CONFIG",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
    "TMPDIR",
  ]) {
    if (env[key] !== undefined) kept[key] = env[key];
  }
  return kept;
}
