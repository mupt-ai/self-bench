import { access, readFile as readLocalFile } from "node:fs/promises";
import { join } from "node:path";
import { type Image, ModalClient, type Sandbox } from "modal";
import { raceAbort, shellQuote, sleep } from "../../lib/util.js";
import { type DeferredCopy, translateModalDockerfile } from "./dockerfile.js";
import { downloadDirectoryViaTar, uploadDirectoryViaTar } from "./tar-transfer.js";
import {
  type ExecOptions,
  type ExecResult,
  type NetworkPolicy,
  type PrepareImageResult,
  registryLoginFromEnv,
  SANDBOX_IDLE_MS,
  SANDBOX_LIFETIME_MS,
  type StartTaskEnvOptions,
  type TaskEnvironment,
  type TaskEnvironmentDriver,
  type TaskImageSource,
  wrapBashCommand,
} from "./types.js";

const MODAL_APP_NAME = "__harbor__";
const BUILD_RETRY_WAIT_SECS = [30, 60, 120, 240] as const;

export interface ModalDriverOptions {
  readonly clientFactory?: (env: NodeJS.ProcessEnv) => ModalClient;
  readonly retryWaitsMs?: readonly number[];
}

function defaultModalClient(env: NodeJS.ProcessEnv): ModalClient {
  const tokenId = env.MODAL_TOKEN_ID?.trim();
  const tokenSecret = env.MODAL_TOKEN_SECRET?.trim();
  return tokenId && tokenSecret ? new ModalClient({ tokenId, tokenSecret }) : new ModalClient();
}

/** Native Modal JS SDK task environment driver (replaces SelfBenchModalEnvironment + selfbench_prepare). */
export function createModalTaskEnvDriver(options: ModalDriverOptions = {}): TaskEnvironmentDriver {
  const makeClient = options.clientFactory ?? defaultModalClient;
  const retryWaitsMs = options.retryWaitsMs ?? BUILD_RETRY_WAIT_SECS.map((s) => s * 1000);

  return {
    restrictsRunning: true,
    async start(startOptions: StartTaskEnvOptions): Promise<TaskEnvironment> {
      const { source, network, env, signal, onLog } = startOptions;
      const client = makeClient(env);
      const app = await client.apps.fromName(MODAL_APP_NAME, { createIfMissing: true });
      const { image, deferredCopies, workdir, user } = await resolveModalImage(
        client,
        source,
        env,
        onLog,
      );
      const networkParams = modalNetworkParams(network);
      const sandbox = await client.sandboxes.create(app, image, {
        timeoutMs: SANDBOX_LIFETIME_MS,
        idleTimeoutMs: SANDBOX_IDLE_MS,
        ...(source.resources.cpus ? { cpu: source.resources.cpus } : {}),
        ...(source.resources.memoryMb ? { memoryMiB: source.resources.memoryMb } : {}),
        ...((source.workdir ?? workdir) ? { workdir: source.workdir ?? workdir } : {}),
        ...networkParams,
      });
      const taskEnv = wrapModalSandbox(
        client,
        sandbox,
        source.workdir ?? workdir,
        source.defaultUser ?? user,
      );
      try {
        await stageDeferredCopies(taskEnv, deferredCopies);
      } catch (error) {
        await taskEnv.close().catch(() => undefined);
        throw error;
      }
      signal?.throwIfAborted();
      return taskEnv;
    },

    async prepareImage(
      source: TaskImageSource,
      env: NodeJS.ProcessEnv,
      signal?: AbortSignal,
    ): Promise<PrepareImageResult> {
      const composeExists = await access(join(source.contextDir, "docker-compose.yaml")).then(
        () => true,
        () => false,
      );
      if (composeExists) return { status: "skipped" };
      const registryHost = env.SELFBENCH_REGISTRY_HOST?.trim();
      if (source.dockerImage && registryHost && source.dockerImage.startsWith(`${registryHost}/`)) {
        return { status: "skipped" };
      }
      const client = makeClient(env);
      try {
        const app = await client.apps.fromName(MODAL_APP_NAME, { createIfMissing: true });
        for (let attempt = 0; ; attempt += 1) {
          signal?.throwIfAborted();
          const { image } = await resolveModalImage(client, source, env);
          try {
            const built = await image.build(app);
            return { status: "built", detail: built.imageId };
          } catch (error) {
            const waitMs = retryWaitsMs[attempt];
            if (waitMs === undefined) throw error;
            const delayMs = waitMs * (0.75 + Math.random() * 0.5);
            await (signal ? raceAbort(sleep(delayMs), signal) : sleep(delayMs));
          }
        }
      } finally {
        client.close();
      }
    },
  };
}

function modalNetworkParams(network: NetworkPolicy): {
  blockNetwork?: boolean;
  outboundDomainAllowlist?: string[];
} {
  if (network.mode === "no-network") return { blockNetwork: true };
  if (network.mode === "allowlist") {
    return network.allowedHosts.length > 0
      ? { outboundDomainAllowlist: [...new Set(network.allowedHosts)] }
      : { blockNetwork: true };
  }
  return {};
}

/** `modalNetworkParams` for a running sandbox, whose update replaces both lists. */
function modalNetworkUpdate(network: NetworkPolicy): {
  outboundCidrAllowlist: string[];
  outboundDomainAllowlist: string[];
} {
  if (network.mode === "public")
    return { outboundCidrAllowlist: ["0.0.0.0/0"], outboundDomainAllowlist: ["*"] };
  const hosts = network.mode === "allowlist" ? network.allowedHosts : [];
  return { outboundCidrAllowlist: [], outboundDomainAllowlist: [...new Set(hosts)] };
}

async function resolveModalImage(
  client: ModalClient,
  source: TaskImageSource,
  env: NodeJS.ProcessEnv,
  onLog?: (line: string) => void,
): Promise<{
  image: Image;
  deferredCopies: readonly DeferredCopy[];
  workdir?: string;
  user?: string;
}> {
  if (source.dockerImage) {
    const login = source.registryLogin ?? registryLoginFromEnv(env, source.dockerImage);
    const secret = login
      ? await client.secrets.fromObject({
          REGISTRY_USERNAME: login.username,
          REGISTRY_PASSWORD: login.password,
        })
      : undefined;
    onLog?.(`Modal image from registry: ${source.dockerImage}`);
    const image =
      !secret && source.dockerImage.includes(".dkr.ecr.")
        ? client.images.fromRegistry(source.dockerImage)
        : client.images.fromRegistry(source.dockerImage, secret);
    return { image, deferredCopies: [] };
  }
  const dockerfilePath = join(source.contextDir, "Dockerfile");
  const translated = await translateModalDockerfile(dockerfilePath, source.contextDir);
  onLog?.(`Modal image from Dockerfile base: ${translated.baseImage}`);
  const login = source.registryLogin ?? registryLoginFromEnv(env, translated.baseImage);
  const secret = login
    ? await client.secrets.fromObject({
        REGISTRY_USERNAME: login.username,
        REGISTRY_PASSWORD: login.password,
      })
    : undefined;
  let image = client.images.fromRegistry(translated.baseImage, secret);
  if (translated.commands.length > 0) {
    image = image.dockerfileCommands([...translated.commands]);
  }
  return {
    image,
    deferredCopies: translated.deferredCopies,
    ...(translated.workdir ? { workdir: translated.workdir } : {}),
    ...(translated.user ? { user: translated.user } : {}),
  };
}

async function stageDeferredCopies(
  env: TaskEnvironment,
  copies: readonly DeferredCopy[],
): Promise<void> {
  for (const copy of copies) {
    if (copy.isDir) {
      await env.uploadDir(copy.localPath, copy.remotePath);
    } else {
      await env.writeFile(copy.remotePath, await readLocalFile(copy.localPath));
    }
  }
}

function wrapModalSandbox(
  client: ModalClient,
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
    const fullCommand =
      options.user && options.user !== "root"
        ? ["su", "-s", "/bin/bash", options.user, "-c", script]
        : ["bash", "-c", script];
    const proc = await sandbox.exec(fullCommand, {
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    });
    await proc.closeStdin().catch(() => undefined);
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const pump = async (
      stream: ReadableStream<string | Uint8Array>,
      kind: "stdout" | "stderr",
      chunks: string[],
    ) => {
      const reader = stream.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        const text =
          typeof next.value === "string" ? next.value : Buffer.from(next.value).toString("utf8");
        chunks.push(text);
        options.onOutput?.(kind, text);
      }
    };
    const work = Promise.all([
      proc.wait(),
      pump(proc.stdout, "stdout", stdoutChunks),
      pump(proc.stderr, "stderr", stderrChunks),
    ]);
    const [exitCode] = options.signal ? await raceAbort(work, options.signal) : await work;
    return {
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      exitCode,
    };
  };

  const self: TaskEnvironment = {
    ...(defaultUser ? { defaultUser } : {}),
    ...(workdir ? { workdir } : {}),
    exec,
    async writeFile(remotePath: string, content: Buffer | string): Promise<void> {
      const parent = remotePath.slice(0, remotePath.lastIndexOf("/")) || "/";
      await exec(`mkdir -p ${shellQuote(parent)}`, { user: "root" });
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      await sandbox.filesystem.writeBytes(bytes, remotePath);
    },
    async readFile(remotePath: string): Promise<Buffer | undefined> {
      const bytes = await sandbox.filesystem.readBytes(remotePath).catch(() => undefined);
      return bytes ? Buffer.from(bytes) : undefined;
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
    async setNetworkPolicy(policy: NetworkPolicy): Promise<void> {
      await sandbox.updateNetworkPolicy(modalNetworkUpdate(policy));
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await sandbox.terminate({ wait: true }).catch(() => undefined);
      } finally {
        client.close();
      }
    },
  };
  return self;
}
