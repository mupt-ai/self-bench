const FLAG = "SELFBENCH_ALLOW_DOCKER_SANDBOX";

/**
 * Whether this deployment runs user sandboxes on its own Docker daemon: generation agents and
 * Harbor trials as containers beside the worker, with no provider credential. Off (the default),
 * the site offers only cloud sandbox providers, since every Docker sandbox would share the
 * worker's machine. An operator turns it on where that machine is theirs, as on-prem. The API
 * reads it to offer and accept Docker; the worker reads it again before starting one.
 */
export function dockerSandboxAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[FLAG]?.trim() ?? "";
  if (value === "true") return true;
  if (value === "false" || value === "") return false;
  // A typo must not quietly hide or offer Docker.
  throw new Error(`${FLAG} must be "true" or "false"`);
}

export const DOCKER_SANDBOX_DISABLED = "Docker sandboxes are not enabled on this deployment.";

/** The sandboxes a deployment offers: Docker first where allowed, then the cloud providers. */
export function offeredSandboxes<T extends string>(
  hosted: readonly T[],
  env: NodeJS.ProcessEnv = process.env,
): ("docker" | T)[] {
  return dockerSandboxAllowed(env) ? ["docker", ...hosted] : [...hosted];
}
