import { Sandbox } from "@vercel/sandbox";
import { shellQuote } from "../../lib/util.js";
import { downloadDirectoryViaTar, uploadDirectoryViaTar } from "./tar-transfer.js";
import {
  type ExecOptions,
  type ExecResult,
  type NetworkPolicy,
  SANDBOX_LIFETIME_MS,
  type StartTaskEnvOptions,
  type TaskEnvironment,
  type TaskEnvironmentDriver,
  wrapBashCommand,
} from "./types.js";

/** Translates a task network policy to `@vercel/sandbox`'s `NetworkPolicy`. */
export function vercelNetworkPolicy(
  network: NetworkPolicy,
): "allow-all" | "deny-all" | { allow: Record<string, []> } {
  if (network.mode === "public") return "allow-all";
  if (network.mode === "no-network") return "deny-all";
  const allow: Record<string, []> = {};
  for (const host of network.allowedHosts) allow[host] = [];
  return { allow };
}

function vercelCredentials(env: NodeJS.ProcessEnv): {
  token?: string;
  teamId?: string;
  projectId?: string;
} {
  const token = env.VERCEL_TOKEN?.trim() || env.VERCEL_OIDC_TOKEN?.trim();
  const teamId = env.VERCEL_TEAM_ID?.trim();
  const projectId = env.VERCEL_PROJECT_ID?.trim();
  return {
    ...(token ? { token } : {}),
    ...(teamId ? { teamId } : {}),
    ...(projectId ? { projectId } : {}),
  };
}

/** Native `@vercel/sandbox` task environment driver (replaces SelfBenchVercelEnvironment). */
export function createVercelTaskEnvDriver(): TaskEnvironmentDriver {
  return {
    restrictsRunning: true,
    async start(options: StartTaskEnvOptions): Promise<TaskEnvironment> {
      const { source, network, env, signal, onLog } = options;
      const name = `sb-${source.taskName.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48)}-${crypto.randomUUID().slice(0, 8)}`;
      const vcpus = Math.max(1, Math.ceil(source.resources.cpus ?? 2));
      onLog?.(`Creating Vercel sandbox ${name}`);
      const sandbox = await Sandbox.create({
        ...vercelCredentials(env),
        name,
        ...(source.dockerImage ? { image: source.dockerImage } : {}),
        networkPolicy: vercelNetworkPolicy(network),
        resources: { vcpus },
        timeout: Math.min(SANDBOX_LIFETIME_MS, 5 * 60 * 60 * 1000),
        ...(signal ? { signal } : {}),
      });
      return wrapVercelSandbox(sandbox, source.workdir, source.defaultUser);
    },
  };
}

function wrapVercelSandbox(
  sandbox: Sandbox,
  workdir: string | undefined,
  defaultUser: string | undefined,
): TaskEnvironment {
  let closed = false;
  const session = sandbox.currentSession();
  const exec = async (command: string, options: ExecOptions = {}): Promise<ExecResult> => {
    const cwd = options.cwd ?? workdir;
    const script = wrapBashCommand(command, cwd ? { cwd } : undefined);
    const signals = [
      options.signal,
      options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
    ].filter((s): s is AbortSignal => s !== undefined);
    const runSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    const run = await session.runCommand({
      cmd: "bash",
      args: ["-c", script],
      ...(cwd ? { cwd } : {}),
      ...(options.env ? { env: { ...options.env } } : {}),
      ...(options.user === "root" ? { sudo: true } : {}),
      detached: true,
      ...(runSignal ? { signal: runSignal } : {}),
    });
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    for await (const event of run.logs(runSignal ? { signal: runSignal } : {})) {
      if (event.stream === "stdout") stdoutChunks.push(event.data);
      else stderrChunks.push(event.data);
      options.onOutput?.(event.stream, event.data);
    }
    const done = await run.wait(runSignal ? { signal: runSignal } : {});
    return {
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      exitCode: done.exitCode,
    };
  };

  const self: TaskEnvironment = {
    ...(defaultUser ? { defaultUser } : {}),
    ...(workdir ? { workdir } : {}),
    exec,
    async writeFile(remotePath: string, content: Buffer | string): Promise<void> {
      const parent = remotePath.slice(0, remotePath.lastIndexOf("/")) || "/";
      await exec(`mkdir -p ${shellQuote(parent)}`, { user: "root" });
      const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      await session.writeFiles([{ path: remotePath, content: buf }]);
    },
    async readFile(remotePath: string): Promise<Buffer | undefined> {
      const buf = await session.readFileToBuffer({ path: remotePath }).catch(() => null);
      return buf ?? undefined;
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
      await sandbox.updateNetworkPolicy(vercelNetworkPolicy(policy));
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await sandbox.delete({ signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
    },
  };
  return self;
}
