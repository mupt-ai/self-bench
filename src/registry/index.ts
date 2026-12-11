import type { TaskImageConfig } from "../contracts/config/task-images.js";
import { createAwsEcrRegistryClient, type EcrApi } from "./ecr.js";
import { createGcpArtifactRegistryClient } from "./gcp.js";
import { createGenericOciRegistryClient } from "./generic.js";
import type { OciRegistryClient } from "./types.js";

export type { OciRegistryClient } from "./types.js";

export interface OciRegistryFactoryDeps {
  readonly fetch?: typeof fetch;
  readonly gcpToken?: () => Promise<string>;
  readonly ecrClient?: EcrApi;
}

/** Creates the upstream OCI registry client for a deployment's `TaskImageConfig`. */
export function createOciRegistryClient(
  config: Pick<TaskImageConfig, "repository" | "auth" | "insecure">,
  deps: OciRegistryFactoryDeps = {},
): OciRegistryClient {
  const insecure = config.insecure ?? false;
  switch (config.auth.kind) {
    case "gcp":
      return createGcpArtifactRegistryClient({
        repository: config.repository,
        insecure,
        ...(deps.gcpToken ? { token: deps.gcpToken } : {}),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
    case "aws-ecr":
      return createAwsEcrRegistryClient({
        repository: config.repository,
        accountId: config.auth.accountId,
        region: config.auth.region,
        insecure,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.ecrClient ? { ecrClient: deps.ecrClient } : {}),
      });
    case "basic":
      return createGenericOciRegistryClient({
        repository: config.repository,
        credentials: { username: config.auth.username, password: config.auth.password },
        insecure,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
    case "none":
      return createGenericOciRegistryClient({
        repository: config.repository,
        insecure,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
  }
}
