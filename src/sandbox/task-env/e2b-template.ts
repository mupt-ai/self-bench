import { createHash } from "node:crypto";
import { readdir, readFile as readLocalFile } from "node:fs/promises";
import { join } from "node:path";
import { type E2B, RateLimitError, SandboxError } from "e2b";
import { raceAbort, shellQuote, sleep } from "../../lib/util.js";
import type { templateLease } from "../capacity.js";
import { dockerfileEnv, fetchImageConfig, type OciImageConfig } from "./registry-config.js";
import {
  E2B_TEMPLATE_SUFFIX,
  formatMib,
  IMAGE_ENV_PROFILE_PATH,
  imageEnv,
  prebuiltImageHash,
  profileScript,
  registryLoginFromEnv,
  type TaskImageSource,
} from "./types.js";

const CAPACITY_WAIT_FIRST_MS = 5_000;
const CAPACITY_WAIT_MAX_MS = 120_000;
const PLAN_LIMIT = /cannot be greater than (\d+) hours?/i;
const MEMORY_LIMIT = /memory(?: size)? cannot be greater than (\d+)\s*MiB/i;

/** Deterministic E2B template alias for a task image or Dockerfile context. */
export async function e2bTemplateName(source: TaskImageSource): Promise<string> {
  const safeName = source.taskName.replace(/\//g, "__").replace(/\./g, "-");
  if (source.dockerImage) {
    return `${safeName}__${prebuiltImageHash(source.dockerImage, 12)}${E2B_TEMPLATE_SUFFIX}`;
  }
  const hash = createHash("sha256");
  const entries = (await readdir(source.contextDir, { withFileTypes: true }).catch(() => [])).sort(
    (a, b) => a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    hash.update(entry.name);
    hash.update(await readLocalFile(join(source.contextDir, entry.name)));
  }
  return `${safeName}__${hash.digest("hex").slice(0, 12)}${E2B_TEMPLATE_SUFFIX}`;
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

/** After a failed first build, E2B says the template exists but has nothing to start. */
const NEVER_BUILT = /tag 'default' does not exist/i;

/** Starts a sandbox, first building its template again if no build of it ever succeeded. */
export async function startRebuilding<T>(
  name: string,
  create: () => Promise<T>,
  build: (signal?: AbortSignal) => Promise<void>,
  lease: ReturnType<typeof templateLease> | undefined,
  signal?: AbortSignal,
  onLog?: (line: string) => void,
): Promise<T> {
  const started = async (): Promise<{ sandbox: T } | undefined> => {
    try {
      return { sandbox: await create() };
    } catch (error) {
      if (!NEVER_BUILT.test(String(error))) throw error;
      return undefined;
    }
  };
  const first = await started();
  if (first) return first.sandbox;
  const rebuild = async (signal?: AbortSignal) => {
    // Another trial may have built it while this one waited for the lease.
    const waited = await started();
    if (waited) return waited.sandbox;
    onLog?.(`E2B never finished building template ${name}; building it again`);
    await whenE2BFree(`template build ${name}`, () => build(signal), signal, onLog);
    return create();
  };
  return lease ? lease(name, rebuild, signal) : rebuild(signal);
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
