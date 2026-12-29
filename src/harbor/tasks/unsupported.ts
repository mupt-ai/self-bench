import { access } from "node:fs/promises";
import { join } from "node:path";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import { isRecord } from "../../lib/util.js";

/**
 * A task using a part of Harbor's format our runner lacks. Running it anyway would score the model
 * on a task other than the one its author wrote, so it is refused by name. Keep README.md in step.
 */
export class UnsupportedHarborTaskError extends Error {
  constructor(what: string) {
    super(`This task uses ${what}, which SelfBench can't run yet`);
    this.name = "UnsupportedHarborTaskError";
  }
}

const filled = (value: unknown) =>
  Array.isArray(value) ? value.length > 0 : isRecord(value) && Object.keys(value).length > 0;

/** What `task.toml` asks for that no sandbox of ours does. */
function unsupportedFeature(config: Record<string, unknown>): string | undefined {
  if (filled(config.steps)) return "several steps";
  const verifier = isRecord(config.verifier) ? config.verifier : {};
  for (const environment of [config.environment, verifier.environment]) {
    if (!isRecord(environment)) continue;
    if (typeof environment.os === "string" && environment.os !== "linux")
      return `${environment.os} sandboxes`;
    if (Number(environment.gpus) > 0 || filled(environment.tpu)) return "a GPU or TPU";
    if (filled(environment.healthcheck)) return "an environment health check";
    if (filled(environment.env)) return "environment variables for its sandbox";
    if (environment.skills_dir) return "its own agent skills";
  }
  const elsewhere = (entry: unknown) =>
    isRecord(entry) && typeof entry.service === "string" && entry.service !== "main";
  if (
    [config.artifacts, verifier.collect].some((list) => Array.isArray(list) && list.some(elsewhere))
  )
    return "files or commands from another service's container";
  return undefined;
}

export function assertSupportedTask(config: Record<string, unknown>): void {
  const feature = unsupportedFeature(config);
  if (feature) throw new UnsupportedHarborTaskError(feature);
}

/** Whether the task's sandbox, or its verifier's, is a Compose project rather than one container. */
export async function usesCompose(taskDirectory: string): Promise<boolean> {
  const found = await Promise.all(
    ["environment", "tests"].map((context) =>
      access(join(taskDirectory, context, "docker-compose.yaml")).then(
        () => true,
        () => false,
      ),
    ),
  );
  return found.includes(true);
}

/** Only our Docker sandbox starts Compose; on any other, a task's services would never run. */
export const composeRuns = (sandbox: string) => sandbox === "docker";

export async function assertComposeRuns(
  taskDirectory: string,
  sandbox: HarborEnvironment,
): Promise<void> {
  if (!composeRuns(sandbox) && (await usesCompose(taskDirectory)))
    throw new UnsupportedHarborTaskError("Docker Compose on a cloud sandbox");
}
