import { randomUUID } from "node:crypto";
import {
  createLinkToken,
  exchange,
  type LinkCredentialsStorage,
  LinkError,
  type LinkTokenSet,
  revoke,
} from "@mupt-ai/dari-gateway/link/client";
import { CHATGPT_SIGN_IN_MAX_SANDBOXES } from "../../contracts/config/execution-limits.js";
import { credentialSchema } from "../../db/credentials.js";
import { RecordStoreError } from "../../db/encrypted-records.js";
import type { Vault } from "../../db/vault.js";
import {
  DARI_API_KEY,
  type DariLinkSecret,
  dariLinkRequest,
  readDariLinkSecret,
} from "./connection.js";
import { DARI_LINK_KEEP, type DariLinkApp, mergeKept } from "./link.js";

// Connect with Dari, through Dari's Link client: the server makes a link token, the browser's
// `DariLink.open` hands SelfBench a code, and `exchange` redeems it as a confidential client. The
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
function credentialName(grant: LinkTokenSet): string {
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
  // The new plans' sign-ins, which Dari hands over this once; merged below with those SelfBench
  // holds only when the grant is the same one.
  let added: string | undefined;
  const credentials: LinkCredentialsStorage = {
    load: () => undefined,
    save: (bundle) => {
      added = bundle;
    },
  };
  let tokens: LinkTokenSet;
  try {
    tokens = await exchange({
      ...app,
      redirectUri: app.redirectUri,
      code: approved.code,
      ...(approved.codeVerifier ? { codeVerifier: approved.codeVerifier } : {}),
      credentials,
    });
  } catch (error) {
    throw new RecordStoreError(
      error instanceof LinkError && error.status === 400 ? 400 : 502,
      `Dari did not connect: ${(error as Error).message}`,
    );
  }
  const { grantId, plans, models, refreshToken } = tokens;
  const sameGrant = connected?.secret?.grant.grantId === grantId;
  const sealed = (kept: string | undefined) =>
    JSON.stringify({
      refreshToken,
      grant: { grantId, plans, models },
      ...(kept ? { credentials: kept } : {}),
    } satisfies DariLinkSecret);
  // A grant SelfBench could not save would stay on the user's Dari with nothing here to end it;
  // one already saved here (update mode keeps the grant's id) stays, serving what it did.
  const unsaved = async (error: unknown): Promise<never> => {
    if (!sameGrant) await revoke({ ...app, token: refreshToken }).catch(() => undefined);
    throw error;
  };
  let draft: ReturnType<typeof credentialSchema.parse>;
  try {
    draft = credentialSchema.parse({
      name: credentialName(tokens),
      kind: "dari-link",
      auth: "dari-link",
      value: sealed(added),
      // Plans rate-limit far below API keys.
      ...(plans.some((plan) => plan.kind !== DARI_API_KEY)
        ? { maxSandboxes: CHATGPT_SIGN_IN_MAX_SANDBOXES }
        : {}),
    });
  } catch (error) {
    return unsaved(error);
  }
  const current = connected?.credential;
  if (!current) {
    const created = await vault.credentials.create(orgId, draft, {}, randomUUID()).catch(unsaved);
    return { id: created.id, name: created.name };
  }
  // Under the row's lock, and only over the grant this started from or its own: a connect that
  // finished first keeps its grant. The same grant's sign-ins are merged with those stored then,
  // which a refresh may have saved since; a plan no longer on the grant leaves with its sign-in.
  const planIds = new Set(plans.map((plan) => plan.id));
  // Unset when the row was gone: deleted while the user was in the popup.
  let outcome: "saved" | "superseded" | undefined;
  await vault.credentials
    .renew(orgId, current.id, (value) => {
      const stored = value ? readDariLinkSecret(value) : undefined;
      const storedGrant = stored?.grant.grantId;
      outcome =
        storedGrant === grantId || storedGrant === connected?.secret?.grant.grantId
          ? "saved"
          : "superseded";
      if (storedGrant === grantId) return sealed(mergeKept(stored?.credentials, added, planIds));
      return outcome === "saved" ? sealed(added) : undefined;
    })
    .catch((error: unknown) =>
      unsaved(
        sameGrant
          ? new RecordStoreError(
              error instanceof RecordStoreError ? error.status : 500,
              `Dari saved your changes, but SelfBench could not: ${(error as Error).message}. Choose Update Plans and connect again.`,
            )
          : error,
      ),
    );
  if (outcome !== "saved")
    await unsaved(
      outcome === "superseded"
        ? new RecordStoreError(
            409,
            "Another Connect with Dari finished first. Reload Credentials to see it.",
          )
        : new RecordStoreError(404, "The Dari connection was deleted. Connect with Dari again."),
    );
  // Saved: the grant it replaced ends on Dari, and the connection takes the new grant's name and cap.
  const previous = connected?.secret;
  if (previous && previous.grant.grantId !== grantId)
    await revoke({ ...app, token: previous.refreshToken }).catch(() => undefined);
  await vault.credentials.rename(orgId, current.id, draft.name);
  // A plan caps the connection's sandboxes (an admin's lower cap stays); keys alone lift the cap.
  const cap = draft.maxSandboxes;
  const limit = cap
    ? Math.min(current.maxSandboxes ?? cap, cap)
    : current.maxSandboxes === CHATGPT_SIGN_IN_MAX_SANDBOXES
      ? undefined
      : current.maxSandboxes;
  if (limit !== current.maxSandboxes) await vault.credentials.limit(orgId, current.id, limit);
  return { id: current.id, name: draft.name };
}

/** Ends a deleted credential's grant on Dari, so Dari no longer lists SelfBench. */
export async function revokeDari(
  app: DariLinkApp | null | undefined,
  value: string,
): Promise<void> {
  const secret = readDariLinkSecret(value);
  if (app && secret) await revoke({ ...app, token: secret.refreshToken });
}
