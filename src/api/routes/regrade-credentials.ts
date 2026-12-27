import { managedHarborEnvironment } from "../../contracts/config/managed.js";
import { isHarborEnvironment, LOCAL_DOCKER_SANDBOX } from "../../contracts/config/providers.js";
import { mayRunSubscriptions } from "../../db/api-keys.js";
import type { User } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import { judgeCredential } from "../../evaluation/batches/create.js";
import { batchSandbox } from "../../evaluation/batches/sandbox.js";
import type { EvaluationInput } from "../../evaluation/types.js";
import { accounts, embedded } from "../../gateway/subscriptions/accounts.js";
import { mergeJudgeNeeds } from "../../harnesses/harbor/host-variables.js";
import { BadRequestError } from "../../lib/http-error.js";

/** The credentials a re-grade may name in place of the ones its run saved. */
export interface CredentialOverride {
  sandboxCredentialId?: string;
  judgeCredentialId?: string;
}

/**
 * `input` with the sandbox and judge credentials a re-grade names, checked as a new batch checks
 * them: the organization's own, a sandbox credential, whose provider then grades whichever one the
 * run's solver used, and a judge its
 * tasks' variables accept (judgeCredential), which may be the caller's private Codex account. A run
 * whose saved credentials were deleted can be graded again this way. The model credential is never
 * needed: grading doesn't call the model. Throws the 400 that says what is wrong.
 */
export async function withCredentialOverride(
  input: EvaluationInput,
  override: CredentialOverride,
  context: {
    orgId: number;
    user: User;
    vault?: Pick<Vault, "credentials" | "memberRecords">;
    env: NodeJS.ProcessEnv;
  },
): Promise<EvaluationInput> {
  const { sandboxCredentialId, judgeCredentialId } = override;
  if (!input.credentials || (!sandboxCredentialId && !judgeCredentialId)) return input;
  const { vault, orgId, user, env } = context;
  if (!vault) throw new BadRequestError("Credentials are unavailable on this deployment.");
  const saved = new Map((await vault.credentials.list(orgId)).map((entry) => [entry.id, entry]));
  const next: NonNullable<EvaluationInput["credentials"]> = { ...input.credentials };
  let provider = input.sandbox;
  if (sandboxCredentialId) {
    // The platform's Modal and the worker's Docker are named by their own ids, never a saved one.
    const kind =
      sandboxCredentialId === "managed-sandbox"
        ? "managed"
        : sandboxCredentialId === LOCAL_DOCKER_SANDBOX
          ? "docker"
          : (saved.get(sandboxCredentialId)?.kind ?? "");
    // A model key is a saved credential too, and runs no sandbox.
    if (kind !== "managed" && !isHarborEnvironment(kind))
      throw new BadRequestError("Select your matching sandbox credential");
    const sandbox = batchSandbox({ sandbox: kind, sandboxCredentialId }, saved, env);
    if (
      !isHarborEnvironment(sandbox.kind) ||
      (kind === "managed" && managedHarborEnvironment(env) !== "modal")
    )
      throw new BadRequestError("Select your matching sandbox credential");
    next.sandboxCredentialId = sandbox.id;
    provider = sandbox.kind;
  }
  if (judgeCredentialId) {
    // The caller's private accounts can judge as well as run, as in a new batch.
    if (vault.memberRecords && embedded(env) && mayRunSubscriptions(user))
      for (const account of await accounts(vault, { orgId, userId: user.id }).list())
        saved.set(account.id, account);
    if (mergeJudgeNeeds(input.tasks.map((task) => task.judge)).variables.length === 0)
      throw new BadRequestError("These tasks have no LLM judge to give a credential");
    const id = judgeCredential(input.tasks, saved, judgeCredentialId);
    if (!id) throw new BadRequestError("Select a judge credential");
    next.judgeCredentialId = id;
    if (saved.get(id)?.subscription) next.judgeSubscriptionUserId = user.id;
    else delete next.judgeSubscriptionUserId;
  }
  return { ...input, sandbox: provider, credentials: next };
}
