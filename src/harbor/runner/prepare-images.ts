import { access } from "node:fs/promises";
import { join } from "node:path";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import {
  defaultTaskEnvFactory,
  type TaskEnvFactory,
  type TaskImageSource,
} from "../sandboxes/index.js";
import { loadTask } from "../tasks/task-config.js";

/** Pre-builds a task's agent and separate-verifier images (replaces `selfbench_prepare.py`). */
export async function prepareNativeImages(options: {
  readonly taskPath: string;
  readonly environment: HarborEnvironment;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly taskEnvFactory?: TaskEnvFactory;
}): Promise<string> {
  const factory = options.taskEnvFactory ?? defaultTaskEnvFactory;
  const driver = factory(options.environment);
  if (!driver.prepareImage) return "";
  const task = await loadTask(options.taskPath);
  const targets: Array<{ role: "agent" | "verifier"; source: TaskImageSource }> = [
    { role: "agent", source: task.agentSource },
  ];
  const hasTestsDockerfile = await access(join(options.taskPath, "tests", "Dockerfile")).then(
    () => true,
    () => false,
  );
  if (task.verifierSource && hasTestsDockerfile) {
    targets.push({ role: "verifier", source: task.verifierSource });
  }
  const prepare = driver.prepareImage;
  const lines = await Promise.all(
    targets.map(async ({ role, source }) => {
      const outcome = await prepare(source, options.env, options.signal);
      return outcome.detail
        ? `${role} ${outcome.status} ${outcome.detail}`
        : `${role} ${outcome.status}`;
    }),
  );
  return lines.join("\n");
}
