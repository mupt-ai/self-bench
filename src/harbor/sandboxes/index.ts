import type { HarborEnvironment } from "../../contracts/config/providers.js";
import { createDaytonaTaskEnvDriver } from "./daytona.js";
import { createDockerTaskEnvDriver } from "./docker.js";
import { createE2BTaskEnvDriver } from "./e2b.js";
import { createModalTaskEnvDriver } from "./modal.js";
import type { TaskEnvFactory, TaskEnvironmentDriver } from "./types.js";
import { createVercelTaskEnvDriver } from "./vercel.js";

export { parseTaskDockerfile, translateModalDockerfile } from "./dockerfile.js";
export { createE2BTaskEnvDriver, e2bTemplateName, translateE2BPlanError } from "./e2b.js";
export { createModalTaskEnvDriver } from "./modal.js";
export { imageParts } from "./registry-config.js";
export * from "./types.js";
export { vercelNetworkPolicy } from "./vercel.js";

/** Default factory routing each sandbox provider to its native TypeScript driver. */
export const defaultTaskEnvFactory: TaskEnvFactory = (
  environment: HarborEnvironment,
): TaskEnvironmentDriver => {
  switch (environment) {
    case "docker":
      return createDockerTaskEnvDriver();
    case "modal":
      return createModalTaskEnvDriver();
    case "e2b":
      return createE2BTaskEnvDriver();
    case "daytona":
      return createDaytonaTaskEnvDriver();
    case "vercel":
      return createVercelTaskEnvDriver();
  }
};
