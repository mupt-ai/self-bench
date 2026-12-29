import { findModel } from "../../contracts/models.js";
import type { CredentialInfo } from "../../db/credentials.js";

// Verification uses a text completion, so Claude Code-only accounts cannot participate.
export function verificationPlanModel(id: string, account: CredentialInfo) {
  const name = findModel(id)?.openRouter ?? id;
  if (
    account.subscription === "openai_codex" &&
    name.startsWith("openai/") &&
    account.linkModels?.models.some((model) => model.id === name)
  )
    return name;
}

export const VALIDATION_BATCH_LIMIT = 20;
export const VALIDATION_CALLS_PER_PR = 7;

/** Identify the underlying model, not its gateway or API key. Unknown/dynamic routers cannot vote. */
export function validationModelVendor(id: string) {
  const publisher = (findModel(id)?.openRouter ?? id).split("/");
  if (publisher.length !== 2 || /^(?:dari|custom|openrouter|auto)$/i.test(publisher[0] ?? ""))
    return;
  return publisher[0]?.toLowerCase();
}
