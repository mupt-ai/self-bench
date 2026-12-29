import { managedHarborEnvironment } from "../../contracts/config/managed.js";
import { LOCAL_DOCKER_SANDBOX } from "../../contracts/config/providers.js";
import type { CredentialInfo } from "../../db/credentials.js";
import { BadRequestError } from "../../lib/http-error.js";
import { DOCKER_SANDBOX_DISABLED, dockerSandboxAllowed } from "../../sandbox/local-docker.js";
import type { RunBatchSelection } from "./create.js";

/**
 * The sandbox a batch's trials hold: the platform's managed Modal account, the worker's own
 * Docker where the deployment allows it (neither a stored credential), or one of the org's saved
 * sandbox credentials of the selected provider.
 */
export function batchSandbox(
  selection: Pick<RunBatchSelection, "sandbox" | "sandboxCredentialId">,
  saved: ReadonlyMap<string, CredentialInfo>,
  environment: NodeJS.ProcessEnv,
): {
  id: string;
  kind: string;
  maxTotalMemoryMb?: number;
  resourceLimits?: CredentialInfo["resourceLimits"];
} {
  if (selection.sandbox === "managed") {
    if (managedHarborEnvironment(environment) !== "modal")
      throw new BadRequestError("Managed evaluation requires platform Modal credentials.");
    if (selection.sandboxCredentialId !== "managed-sandbox")
      throw new BadRequestError("Select your matching sandbox credential");
    return { id: "managed-sandbox", kind: "modal" };
  }
  if (selection.sandbox === "docker") {
    if (!dockerSandboxAllowed(environment)) throw new BadRequestError(DOCKER_SANDBOX_DISABLED);
    if (selection.sandboxCredentialId !== LOCAL_DOCKER_SANDBOX)
      throw new BadRequestError("Select your matching sandbox credential");
    return { id: LOCAL_DOCKER_SANDBOX, kind: "docker" };
  }
  const credential = saved.get(selection.sandboxCredentialId);
  if (credential?.kind !== selection.sandbox)
    throw new BadRequestError("Select your matching sandbox credential");
  return credential;
}
