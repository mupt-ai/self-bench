import type { EvaluationInput } from "../../contracts/evaluation.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import { mayRunSubscriptions } from "../../db/api-keys.js";
import type { CredentialInfo } from "../../db/credentials.js";
import type { User } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import { accounts, embedded } from "../../gateway/subscriptions/accounts.js";
import { HttpError } from "../../lib/http-error.js";
/** Who a batch is for: its repository's or org's evaluations, and who asked. */
export interface RunBatchOwner {
  scope: EvaluationScope;
  /** A repository's agent time; a benchmark's tasks run with their own limits instead. */
  agentMinutes?: number;
  /** Sites the repository lets its tests reach while graded. */
  gradingHosts?: readonly string[];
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
  if (!embedded(env) || !mayRunSubscriptions(user)) return owner;
  const actor = { orgId: owner.orgId, userId: user.id };
  return {
    ...owner,
    privateModels: {
      userId: user.id,
      accounts: await accounts(vault, actor).list(),
    },
  };
}
function ownedBy(user: User, id: number | undefined, action: string) {
  if (id !== undefined && (id !== user.id || !mayRunSubscriptions(user)))
    throw new HttpError(403, `Only the subscription owner can ${action} this run.`);
}
/** Resuming a run calls its owner's private subscriptions again, so only the owner may. */
export function authorizeRetry(
  inputs: readonly Pick<EvaluationInput, "credentials">[],
  user: User,
) {
  for (const { credentials } of inputs) {
    ownedBy(user, credentials?.subscriptionUserId, "resume");
    ownedBy(user, credentials?.judgeSubscriptionUserId, "resume");
  }
}
/** A re-grade calls only the judge, so only a private judge's owner may start one. */
export function authorizeRegrade(input: Pick<EvaluationInput, "credentials">, user: User) {
  ownedBy(user, input.credentials?.judgeSubscriptionUserId, "re-grade");
}
