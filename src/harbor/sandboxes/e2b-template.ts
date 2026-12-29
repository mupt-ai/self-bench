import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { E2B, RateLimitError, SandboxError } from "e2b";
import { TASK_LIMITS } from "../../contracts/task.js";
import { errorMessage, raceAbort, shellQuote, sleep } from "../../lib/util.js";
import { dockerfileEnv, fetchImageConfig, type OciImageConfig } from "./registry-config.js";
import {
  E2B_TEMPLATE_SUFFIX,
  formatMib,
  IMAGE_ENV_PROFILE_PATH,
  imageEnv,
  prebuiltImageHash,
  profileScript,
  registryLoginFromEnv,
  type TaskEnvironment,
  type TaskImageSource,
} from "./types.js";

const CAPACITY_WAIT_FIRST_MS = 5_000;
const CAPACITY_WAIT_MAX_MS = 120_000;
const PLAN_LIMIT = /cannot be greater than (\d+) hours?/i;
const MEMORY_LIMIT = /memory(?: size)? (?:cannot|can't) be (?:greater|higher) than (\d+)\s*MiB/i;

export function defaultE2BClient(env: NodeJS.ProcessEnv): E2B {
  const apiKey = env.E2B_API_KEY?.trim();
  const domain = env.E2B_DOMAIN?.trim();
  return new E2B({
    ...(apiKey ? { apiKey } : {}),
    ...(domain ? { domain } : {}),
  });
}

/**
 * E2B boots a template under systemd, which starts every server the image installed. A container
 * starts none of them, and a task's own Postgres then finds its port taken.
 */
export async function stopImageServices(
  environment: TaskEnvironment,
  signal?: AbortSignal,
  onLog?: (line: string) => void,
): Promise<void> {
  const command =
    "[ ! -d /run/systemd/system ] || systemctl stop 'postgresql*' 'redis*' mariadb mysql mongod memcached rabbitmq-server nginx apache2 clickhouse-server >/dev/null 2>&1; true";
  await environment
    .exec(command, { user: "root", ...(signal ? { signal } : {}) })
    .catch((error) => onLog?.(`Could not stop the image's services: ${errorMessage(error)}`));
}

/** Deterministic E2B template alias for a task image or Dockerfile context. */
export async function e2bTemplateName(source: TaskImageSource): Promise<string> {
  const safeName = source.taskName.replace(/\//g, "__").replace(/\./g, "-");
  const suffix = `${sizeSuffix(source)}${E2B_TEMPLATE_SUFFIX}`;
  if (source.dockerImage) {
    return `${safeName}__${prebuiltImageHash(source.dockerImage, 12)}${suffix}`;
  }
  const hash = createHash("sha256");
  const entries = (await readdir(source.contextDir, { withFileTypes: true }).catch(() => [])).sort(
    (a, b) => a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    hash.update(entry.name);
    // Streamed: a repository snapshot here runs to hundreds of MB.
    for await (const chunk of createReadStream(join(source.contextDir, entry.name)))
      hash.update(chunk);
  }
  return `${safeName}__${hash.digest("hex").slice(0, 12)}${suffix}`;
}

/**
 * E2B fixes a sandbox's size when its template is built, so a task whose size was changed needs a
 * template of its own. Tasks SelfBench didn't build aren't edited, and the size every built task
 * starts with keeps the name templates always had.
 */
function sizeSuffix({ taskName, resources: { cpus, memoryMb } }: TaskImageSource): string {
  if (!taskName.startsWith("selfbench/")) return "";
  if (cpus === TASK_LIMITS.cpus && memoryMb === TASK_LIMITS.memoryMb) return "";
  return `-${Math.ceil(cpus ?? 0)}c${memoryMb ?? 0}m`;
}

export function translateE2BPlanError(error: unknown, requestedMemoryMb?: number): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const planMatch = PLAN_LIMIT.exec(message);
  if (planMatch?.[1]) {
    const hours = Number(planMatch[1]);
    return new SandboxError(
      `This E2B key's plan allows sandboxes of at most ${hours} hour${hours === 1 ? "" : "s"}, and SelfBench trials run in 24-hour sandboxes. Use an E2B key on a plan that allows 24-hour sandboxes, such as Pro.`,
    );
  }
  const memMatch = MEMORY_LIMIT.exec(message);
  if (memMatch?.[1] && requestedMemoryMb !== undefined) {
    return new SandboxError(
      `This E2B key's plan allows sandboxes of at most ${formatMib(Number(memMatch[1]))} of memory, and this task asks for ${formatMib(requestedMemoryMb)}. Ask E2B support (support@e2b.dev) to raise the team's memory limit, or run the task on another sandbox.`,
    );
  }
  return error;
}

export async function whenE2BFree<T>(
  what: string,
  start: () => Promise<T>,
  signal?: AbortSignal,
  onLog?: (line: string) => void,
): Promise<T> {
  let waitMs = CAPACITY_WAIT_FIRST_MS;
  while (true) {
    signal?.throwIfAborted();
    try {
      return await start();
    } catch (error) {
      if (!(error instanceof RateLimitError)) throw error;
      const delayMs = waitMs * (0.75 + Math.random() * 0.5);
      onLog?.(`E2B refused ${what} (${error.message}); retrying in ${Math.round(delayMs / 1000)}s`);
      await (signal ? raceAbort(sleep(delayMs), signal) : sleep(delayMs));
      waitMs = Math.min(waitMs * 2, CAPACITY_WAIT_MAX_MS);
    }
  }
}

export async function buildE2BTemplate(
  client: E2B,
  name: string,
  source: TaskImageSource,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<void> {
  const login = source.registryLogin ?? registryLoginFromEnv(env, source.dockerImage);
  let config: OciImageConfig = {};
  let imageVars: Record<string, string> = {};
  let template: ReturnType<typeof client.Template.prototype.fromImage>;
  if (source.dockerImage) {
    config = await fetchImageConfig(
      source.dockerImage,
      login,
      signal ? { signal } : undefined,
    ).catch(() => ({}));
    template = login
      ? client.Template().fromImage(source.dockerImage, {
          username: login.username,
          password: login.password,
        })
      : client.Template().fromImage(source.dockerImage);
    imageVars = imageEnv(config);
  } else {
    const dockerfilePath = join(source.contextDir, "Dockerfile");
    template = client
      .Template({ fileContextPath: source.contextDir })
      .fromDockerfile(dockerfilePath);
    imageVars = await dockerfileEnv(dockerfilePath, signal ? { signal } : undefined).catch(
      () => ({}),
    );
  }
  const script = profileScript(imageVars);
  if (script) {
    template = template.runCmd(`printf %s ${shellQuote(script)} > ${IMAGE_ENV_PROFILE_PATH}`, {
      user: "root",
    });
  }
  if (config.User) template = template.setUser(config.User);
  if (config.WorkingDir) template = template.setWorkdir(config.WorkingDir);
  signal?.throwIfAborted();
  await client.Template.build(template, name, {
    ...(source.resources.cpus ? { cpuCount: Math.ceil(source.resources.cpus) } : {}),
    ...(source.resources.memoryMb ? { memoryMB: source.resources.memoryMb } : {}),
  });
}
