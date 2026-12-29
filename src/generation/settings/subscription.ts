import { mayUseSubscriptions } from "../../db/api-keys.js";
import type { CredentialInfo, CredentialStore } from "../../db/credentials.js";
import type { User } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import { accounts, embedded } from "../../gateway/subscriptions/accounts.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { isCodexGenerationSubscription } from "./models.js";

export type GenerationVault = Pick<Vault, "credentials"> & Partial<Pick<Vault, "memberRecords">>;

export interface GenerationCredentialAccess {
  /** Authenticated submitter, used at API submission to look up their own private Codex account. */
  readonly user?: User;
  /** Server-stamped owner on a persisted GenerationReference; enforces strict private lookup. */
  readonly subscriptionUserId?: number;
}

export interface ResolvedGenerationCredential {
  readonly credential: CredentialInfo;
  readonly subscriptionUserId?: number;
}

export function credentialStoreOf(store: CredentialStore | GenerationVault): CredentialStore {
  return "credentials" in store ? store.credentials : store;
}

/**
 * Finds the model credential for a generation request or running stage.
 * - With `subscriptionUserId` (worker/persisted run): strictly resolves the member's own Codex
 *   subscription — never falls back to shared org credentials or managed access.
 * - With `user` (submission): checks shared org credentials first, then the caller's own private
 *   subscriptions (gated by `SELFBENCH_SUBSCRIPTIONS=embedded` and `mayUseSubscriptions(user)`).
 */
export async function resolveGenerationModelCredential(
  store: CredentialStore | GenerationVault,
  orgId: number,
  credentialId: string,
  env: NodeJS.ProcessEnv,
  access: GenerationCredentialAccess = {},
): Promise<ResolvedGenerationCredential | undefined> {
  const credentials = credentialStoreOf(store);
  const memberRecords = "memberRecords" in store ? store.memberRecords : undefined;

  if (access.subscriptionUserId !== undefined) {
    if (!embedded(env) || !memberRecords)
      throw new BadRequestError("Private subscriptions are unavailable on this deployment.");
    const mine = accounts({ memberRecords }, { orgId, userId: access.subscriptionUserId });
    const account = (await mine.list()).find((entry) => entry.id === credentialId);
    if (!account || !isCodexGenerationSubscription(account))
      throw new BadRequestError("Private Codex subscription is unavailable.");
    return { credential: account, subscriptionUserId: access.subscriptionUserId };
  }

  const shared = await credentials.find(orgId, credentialId);
  if (shared) return { credential: shared };

  if (!access.user || !embedded(env) || !memberRecords) return undefined;
  const mine = accounts({ memberRecords }, { orgId, userId: access.user.id });
  const account = (await mine.list()).find((entry) => entry.id === credentialId);
  if (!account) return undefined;
  if (!mayUseSubscriptions(access.user))
    throw new HttpError(403, "This API key cannot use private subscriptions.");
  if (!isCodexGenerationSubscription(account))
    throw new BadRequestError(
      "Claude Code subscriptions cannot be used for task generation. Use a Codex subscription or a model API key.",
    );
  return { credential: account, subscriptionUserId: access.user.id };
}
