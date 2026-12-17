import { randomUUID } from "node:crypto";
import { LinkError } from "@mupt-ai/dari-gateway/link/client";
import { createLink, type LinkConnectionSecret } from "@mupt-ai/dari-gateway/link/connection";
import { CHATGPT_SIGN_IN_MAX_SANDBOXES } from "../../contracts/config/execution-limits.js";
import { credentialSchema } from "../../db/credentials.js";
import { RecordStoreError } from "../../db/encrypted-records.js";
import type { Vault } from "../../db/vault.js";
import { DARI_API_KEY, isCloudLink } from "./connection.js";
import { acceptsGrant, boundLink, type DariLinkApp, linkStore, sealLink } from "./link.js";

/** Update only cloud grants. Replacing a legacy grant requires fresh approval. */
export async function dariLinkToken(
  vault: Vault,
  orgId: number,
  app: DariLinkApp,
): Promise<{ gatewayUrl: string; linkToken: string }> {
  if (!app.redirectUri) throw new RecordStoreError(503, "Dari Link has no redirect URI here.");
  const current = await currentConnection(vault, orgId, app);
  const options = {
    redirectUri: app.redirectUri,
    plans: app.selfHosted
      ? [DARI_API_KEY]
      : ["anthropic_claude_code", "openai_codex", "meta_muse", "opencode_go"],
    purposes: {
      any_app:
        "Runs Pi, Codex, Claude Code and other agents on your repository's SelfBench benchmark tasks.",
    },
    keep: "dari" as const,
  };
  const grantId =
    current?.secret && isCloudLink(current.secret) ? current.secret.grant.grantId : undefined;
  try {
    const { linkToken } = await createLink(app).createToken({
      ...options,
      ...(grantId ? { grantId } : {}),
    });
    return { gatewayUrl: app.gatewayUrl, linkToken };
  } catch (error) {
    throw new RecordStoreError(
      error instanceof LinkError && error.status === 400 ? 400 : 502,
      `Dari did not start Connect with Dari: ${(error as Error).message}`,
    );
  }
}

/** The workspace's one Dari connection and what it seals. */
async function currentConnection(vault: Vault, orgId: number, app: DariLinkApp) {
  const current = (await vault.credentials.list(orgId)).find(
    (credential) => credential.auth === "dari-link",
  );
  if (!current) return undefined;
  const store = linkStore(app, vault.credentials, orgId, current.id);
  try {
    const secret = await store.load();
    if (!secret || (app.selfHosted && !acceptsGrant(app, secret)))
      throw new RecordStoreError(409, "This connection cannot be updated on this gateway.");
    return { credential: current, store, secret };
  } catch (error) {
    if (error instanceof LinkError) throw new RecordStoreError(error.status, error.message);
    throw error;
  }
}

/** `Dari · a@example.com`: the run picker lists credentials by name. */
function credentialName(grant: LinkConnectionSecret["grant"]): string {
  const which =
    grant.plans.find((plan) => plan.account_email)?.account_email ??
    grant.plans.find((plan) => plan.kind === DARI_API_KEY)?.label;
  return `Dari${which ? ` · ${which}` : ""}`.slice(0, 80);
}

/** Keep the workspace credential id stable when the user changes plans. */
export async function connectDari(
  vault: Vault,
  orgId: number,
  app: DariLinkApp,
  approved: { code: string; codeVerifier?: string | undefined },
): Promise<{ id: string; name: string }> {
  if (!app.redirectUri) throw new RecordStoreError(503, "Dari Link has no redirect URI here.");
  const connected = await currentConnection(vault, orgId, app);
  const current = connected?.credential;
  let saved: { id: string; name: string; maxSandboxes?: number | undefined } | undefined;
  try {
    await createLink(app).connect(
      {
        code: approved.code,
        redirectUri: app.redirectUri,
        ...(approved.codeVerifier ? { codeVerifier: approved.codeVerifier } : {}),
      },
      connected?.secret,
      async (secret, apply) => {
        if (!acceptsGrant(app, secret))
          throw new RecordStoreError(
            400,
            app.selfHosted
              ? "Self-hosted Dari Link requires gateway-held API keys."
              : "SelfBench requires credentials kept by Dari.",
          );
        const draft = credentialSchema.parse({
          name: credentialName(secret.grant),
          kind: "dari-link",
          auth: "dari-link",
          value: sealLink(app, secret),
          ...(secret.grant.plans.some((plan) => plan.kind !== DARI_API_KEY)
            ? { maxSandboxes: CHATGPT_SIGN_IN_MAX_SANDBOXES }
            : {}),
        });
        if (!connected) {
          const created = await vault.credentials.create(orgId, draft, {}, randomUUID());
          saved = { id: created.id, name: created.name };
          return;
        }
        try {
          await connected.store.update(apply);
        } catch (error) {
          if (error instanceof LinkError) throw error;
          if (connected.secret?.grant.grantId === secret.grant.grantId)
            throw new RecordStoreError(
              error instanceof RecordStoreError ? error.status : 500,
              `Dari saved your changes, but SelfBench could not: ${(error as Error).message}. Choose ${app.selfHosted ? "Update Keys" : "Update Plans"} and connect again.`,
            );
          throw error;
        }
        saved = { id: connected.credential.id, name: draft.name, maxSandboxes: draft.maxSandboxes };
      },
    );
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
    if (error.code === "not_linked")
      throw new RecordStoreError(404, "The Dari connection was deleted. Connect with Dari again.");
    if (error.code === "connection_changed")
      throw new RecordStoreError(
        409,
        "Another Connect with Dari finished first. Reload Credentials to see it.",
      );
    throw new RecordStoreError(
      error.status === 400 ? 400 : 502,
      `Dari did not connect: ${error.message}`,
    );
  }
  if (!saved) throw new RecordStoreError(500, "The Dari connection was not saved.");
  if (!current) return saved;
  // Metadata changes follow the grant commit: a rename failure must not revoke it.
  await vault.credentials.rename(orgId, current.id, saved.name);
  // A plan caps the connection's sandboxes (an admin's lower cap stays); keys alone lift the cap.
  const cap = saved.maxSandboxes;
  const limit = cap
    ? Math.min(current.maxSandboxes ?? cap, cap)
    : current.maxSandboxes === CHATGPT_SIGN_IN_MAX_SANDBOXES
      ? undefined
      : current.maxSandboxes;
  if (limit !== current.maxSandboxes) await vault.credentials.limit(orgId, current.id, limit);
  return { id: current.id, name: saved.name };
}

/** Ends a deleted credential's grant on Dari, so Dari no longer lists SelfBench. */
export async function revokeDari(
  app: DariLinkApp | null | undefined,
  value: string,
): Promise<void> {
  if (app) await createLink(app).revoke(boundLink(app, value));
}
