import type { EvaluationInput } from "../../contracts/evaluation.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { CredentialInfo } from "../../db/credentials.js";
import type { User } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import { privateApp } from "../../gateway/dari-link/private-app.js";
import { subscriptions } from "../../gateway/dari-link/private-store.js";
import { HttpError } from "../../lib/http-error.js";
/** Who a batch is for: its repository's or org's evaluations, and who asked. */
export interface RunBatchOwner {
  scope: EvaluationScope;
  /** A repository's agent time; a benchmark's tasks run with their own limits instead. */
  agentMinutes?: number;
  orgId: number;
  tenant: string;
  login: string;
  privateModels?: { userId: number; accounts: CredentialInfo[] };
  /**
   * Whether the repository is private on GitHub. A public repository's failed trials are
   * explained; also true for a private Harbor import.
   */
  privateRepo?: boolean;
  /** Other scopes whose finished results a "missing only" batch skips too: a group's members. */
  sources?: readonly EvaluationScope[];
}

export async function withSubscriptions(
  owner: RunBatchOwner,
  user: User,
  vault: Vault,
  env: NodeJS.ProcessEnv,
) {
  const app = privateApp(env);
  if (!app || user.apiKey) return owner;
  const actor = { orgId: owner.orgId, userId: user.id };
  return {
    ...owner,
    privateModels: {
      userId: user.id,
      accounts: await subscriptions(vault.records, actor, app).list(),
    },
  };
}
export function authorizeRetry(
  inputs: readonly Pick<EvaluationInput, "credentials">[],
  user: User,
) {
  for (const { credentials } of inputs) {
    const id = credentials?.subscriptionUserId;
    if (id !== undefined && (id !== user.id || user.apiKey))
      throw new HttpError(403, "Only the subscription owner can resume this run.");
  }
}
