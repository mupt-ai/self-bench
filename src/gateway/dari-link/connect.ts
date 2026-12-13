import { randomUUID } from "node:crypto";
import { createLinkToken, LinkError, revoke } from "@mupt-ai/dari-gateway/link/client";
import { connectLink, type LinkConnectionSecret } from "@mupt-ai/dari-gateway/link/connection";
import { CHATGPT_SIGN_IN_MAX_SANDBOXES } from "../../contracts/config/execution-limits.js";
import { credentialSchema } from "../../db/credentials.js";
import { RecordStoreError } from "../../db/encrypted-records.js";
import type { Vault } from "../../db/vault.js";
import { DARI_API_KEY, dariLinkRequest, readDariLinkSecret } from "./connection.js";
import { DARI_LINK_KEEP, type DariLinkApp } from "./link.js";

// Connect with Dari, through Dari's Link client: the server makes a link token, the browser's
// `DariLink.open` hands SelfBench a code, and `connectLink` redeems it as a confidential client. The
// workspace's one Dari credential seals the grant's refresh token and the provider sign-ins
// SelfBench keeps, which come back once, with the code.

/**
 * A link token for the browser's `DariLink.open`. With the workspace's connection already made, it
 * opens on that grant (update mode), where the user adds or removes plans and the grant keeps its
 * id; Dari starts a fresh connection itself when it no longer has that grant.
 */
export async function dariLinkToken(
  vault: Vault,
  orgId: number,
  app: DariLinkApp,
): Promise<{ gatewayUrl: string; linkToken: string }> {
  if (!app.redirectUri) throw new RecordStoreError(503, "Dari Link has no redirect URI here.");
  const current = await currentConnection(vault, orgId);
  const { keep = DARI_LINK_KEEP, ...client } = app;
  const options = {
    ...client,
    redirectUri: app.redirectUri,
    plans: dariLinkRequest.plans,
    purposes: { any_app: dariLinkRequest.purposes.any_app },
    keep: [...keep],
  };
  const grantId = current?.secret?.grant.grantId;
  try {
    const { linkToken } = await createLinkToken({ ...options, ...(grantId ? { grantId } : {}) });
    return { gatewayUrl: app.gatewayUrl, linkToken };
  } catch (error) {
    throw new RecordStoreError(
      error instanceof LinkError && error.status === 400 ? 400 : 502,
      `Dari did not start Connect with Dari: ${(error as Error).message}`,
    );
  }
}

/** The workspace's one Dari connection and what it seals. */
async function currentConnection(vault: Vault, orgId: number) {
  const current = (await vault.credentials.list(orgId)).find(
    (credential) => credential.auth === "dari-link",
  );
  if (!current) return undefined;
  const value = (await vault.credentials.secret(orgId, current.id))?.value;
  return { credential: current, secret: value ? readDariLinkSecret(value) : undefined };
}

/** `Dari · a@example.com`: the run picker lists credentials by name. */
function credentialName(grant: LinkConnectionSecret["grant"]): string {
  const which =
    grant.plans.find((plan) => plan.account_email)?.account_email ??
    grant.plans.find((plan) => plan.kind === DARI_API_KEY)?.label;
  return `Dari${which ? ` · ${which}` : ""}`.slice(0, 80);
}

/**
 * Redeems the popup's code and saves the grant as the workspace's one Dari connection (a
 * credential of kind `dari-link`). Connecting again puts the grant on that same credential, so runs
 * and pickers that name it keep working: the same grant (update mode) keeps the sign-ins SelfBench
 * holds and adds the new plans'; a new grant replaces them, and the grant it replaced ends on Dari.
 */
export async function connectDari(
  vault: Vault,
  orgId: number,
  app: DariLinkApp,
  approved: { code: string; codeVerifier?: string | undefined },
): Promise<{ id: string; name: string }> {
  if (!app.redirectUri) throw new RecordStoreError(503, "Dari Link has no redirect URI here.");
  const connected = await currentConnection(vault, orgId);
  const current = connected?.credential;
  let saved: { id: string; name: string; maxSandboxes?: number | undefined } | undefined;
  try {
    await connectLink(
      app,
      {
        code: approved.code,
        redirectUri: app.redirectUri,
        ...(approved.codeVerifier ? { codeVerifier: approved.codeVerifier } : {}),
      },
      connected?.secret,
      async (secret, apply) => {
        const draft = credentialSchema.parse({
          name: credentialName(secret.grant),
          kind: "dari-link",
          auth: "dari-link",
          value: JSON.stringify(secret),
          ...(secret.grant.plans.some((plan) => plan.kind !== DARI_API_KEY)
            ? { maxSandboxes: CHATGPT_SIGN_IN_MAX_SANDBOXES }
            : {}),
        });
        if (!current) {
          const created = await vault.credentials.create(orgId, draft, {}, randomUUID());
          saved = { id: created.id, name: created.name };
          return;
        }
        let updated = false;
        try {
          await vault.credentials.renew(orgId, current.id, (value) => {
            const stored = value ? readDariLinkSecret(value) : undefined;
            if (!stored) return undefined;
            const next = apply(stored);
            updated = true;
            return JSON.stringify(next);
          });
        } catch (error) {
          if (error instanceof LinkError) throw error;
          if (connected.secret?.grant.grantId === secret.grant.grantId)
            throw new RecordStoreError(
              error instanceof RecordStoreError ? error.status : 500,
              `Dari saved your changes, but SelfBench could not: ${(error as Error).message}. Choose Update Plans and connect again.`,
            );
          throw error;
        }
        if (!updated)
          throw new RecordStoreError(
            404,
            "The Dari connection was deleted. Connect with Dari again.",
          );
        saved = { id: current.id, name: draft.name, maxSandboxes: draft.maxSandboxes };
      },
    );
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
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
  const secret = readDariLinkSecret(value);
  if (app && secret) await revoke({ ...app, token: secret.refreshToken });
}
