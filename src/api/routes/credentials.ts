import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { isSandboxKind } from "../../db/credential-kinds.js";
import { credentialSchema, maxSandboxesSchema, savedModelsSchema } from "../../db/credentials.js";
import { RecordStoreError } from "../../db/encrypted-records.js";
import type { User } from "../../db/users.js";
import { assertCredentialUnused } from "../../evaluation/batches/create.js";
import { connectDari, dariLinkToken, revokeDari } from "../../gateway/dari-link/connect.js";
import {
  DARI_LINK_CALLBACK_PATH,
  dariLinkApp,
  dariLinkGrants,
} from "../../gateway/dari-link/link.js";
import { privateApp } from "../../gateway/dari-link/private-app.js";
import { subscriptions } from "../../gateway/dari-link/private-store.js";
import { dariLinkStatus } from "../../gateway/dari-link/status.js";
import { readOrgSpendCap, spendCapUsdSchema, writeOrgSpendCap } from "../../gateway/spend-cap.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
import { reportError } from "../../lib/telemetry/sentry.js";
import { dockerSandboxAllowed } from "../../sandbox/local-docker.js";
import { inferResourceLimits } from "../../sandbox/resource-inference.js";
import { resourceLimitsSchema, savedResourceLimits } from "../../sandbox/resources.js";
import { readBody, sendJson } from "../http.js";
import {
  bedrockExternalId,
  bedrockRolesAllowed,
  keyProviders,
  verifiedKey,
} from "../model-keys.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { openAdminOrg } from "./org-scope.js";

const pattern =
  /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/credentials(?:\/([a-f0-9-]{36})\/(delete|limit|update|infer-limits|dari-status)|\/(dari-link)(\/token)?)?$/;
/**
 * What `DariLink.open` resolved with in the browser: a code from a link token comes without a PKCE
 * verifier (the client secret redeems it), one from an authorize URL with one.
 */
const dariLinkSchema = z
  .object({
    code: z.string().min(1).max(2048),
    codeVerifier: z.string().min(43).max(128).nullable().optional(),
  })
  .strict();
// Each field left out stays as it is; a null limit clears it. (`limit` is the old name of `update`.)
const updateSchema = z
  .object({
    name: credentialSchema.shape.name.optional(),
    maxSandboxes: maxSandboxesSchema.nullable().optional(),
    maxBuilds: maxSandboxesSchema.nullable().optional(),
    models: savedModelsSchema.optional(),
    resourceLimits: resourceLimitsSchema.nullable().optional(),
  })
  .strict();

/**
 * Organization credentials: anyone in the org lists them; only admins add, delete, rename, or set
 * a credential's limits.
 */
export async function credentialRoutes(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = pattern.exec(url.pathname);
  if (!match) return false;
  const opened = await openAdminOrg(options, request, response, user, match[1] ?? "");
  if (!opened) return true;
  const { org, mutation } = opened;
  const dariLink =
    options.dariLinkApp === undefined
      ? dariLinkApp(options.env ?? process.env)
      : options.dariLinkApp;
  const [credentialId, action] = [match[2], match[3]];
  const linking = match[4] !== undefined;
  // A partial dedicated setup must not send new approvals to the legacy issuer.
  const dedicated = !!(options.env ?? process.env).SELFBENCH_SUBSCRIPTION_GATEWAY;
  const infer = options.inferResourceLimits ?? inferResourceLimits;
  try {
    if (!options.vault) throw new RecordStoreError(503);
    const vault = options.vault;
    const { credentials, batches } = vault;
    if (linking && dedicated) throw new RecordStoreError(403, "Workspace connections disabled.");
    if (linking && mutation && match[5]) {
      // Connect with Dari's link token: what the popup offers, and who keeps each sign-in.
      if (!dariLink) throw new RecordStoreError(503, "Dari Link is not configured here.");
      sendJson(response, 200, await dariLinkToken(vault, org.id, dariLink));
    } else if (linking && mutation) {
      // Connect with Dari: the browser's approved code, redeemed here.
      if (!dariLink) throw new RecordStoreError(503, "Dari Link is not configured here.");
      const { code, codeVerifier } = dariLinkSchema.parse(
        JSON.parse((await readBody(request, 4096)).toString()),
      );
      sendJson(
        response,
        201,
        await connectDari(vault, org.id, dariLink, {
          code,
          ...(codeVerifier ? { codeVerifier } : {}),
        }),
      );
    } else if (!mutation && !credentialId && !linking) {
      const { gatewayUrl, clientId, redirectUri } = dariLink ?? {};
      const app = !user.apiKey && privateApp(options.env ?? process.env);
      sendJson(response, 200, {
        credentials: await credentials.list(org.id),
        ...(app
          ? {
              subscriptions: await subscriptions(
                vault.records,
                { orgId: org.id, userId: user.id },
                app,
              ).list(),
            }
          : {}),
        canManage: org.role === "admin",
        // What the browser's Connect with Dari needs; null when this deployment has no Dari Link.
        dariLink:
          !dedicated && gatewayUrl && clientId && redirectUri
            ? { gatewayUrl, clientId, redirectUri }
            : null,
        // Runs need no sandbox credential where they may use the deployment's own Docker.
        dockerSandbox: dockerSandboxAllowed(options.env ?? process.env),
        // The model API key providers, and what a Bedrock role's trust policy must require: null
        // where this deployment cannot assume roles.
        keyProviders,
        bedrockExternalId: bedrockRolesAllowed(options.env ?? process.env)
          ? bedrockExternalId(org.id)
          : null,
      });
    } else if (!mutation && credentialId && action === "dari-status") {
      // Each plan's state and usage now, from Dari: never stored here.
      const grants = dariLinkGrants(credentials, dariLink ?? undefined);
      sendJson(response, 200, await dariLinkStatus(grants, org.id, credentialId));
    } else if (mutation && credentialId && (action === "update" || action === "limit")) {
      const { name, maxSandboxes, maxBuilds, models, resourceLimits } = updateSchema.parse(
        JSON.parse((await readBody(request, 8192)).toString()),
      );
      if (name !== undefined) await credentials.rename(org.id, credentialId, name);
      if (maxSandboxes !== undefined)
        await credentials.limit(org.id, credentialId, maxSandboxes ?? undefined);
      if (maxBuilds !== undefined)
        await credentials.limit(org.id, credentialId, maxBuilds ?? undefined, "maxBuilds");
      if (models !== undefined) await credentials.saveModels(org.id, credentialId, models);
      if (resourceLimits !== undefined)
        await credentials.setResourceLimits(org.id, credentialId, resourceLimits ?? undefined);
      sendJson(response, 200, await credentials.find(org.id, credentialId));
    } else if (mutation && credentialId && action === "infer-limits") {
      // Reads the account's limits with its saved key and returns them; saving is the editor's.
      const credential = await credentials.find(org.id, credentialId);
      const secret = credential && (await credentials.secret(org.id, credentialId));
      if (!credential || !secret) throw new BadRequestError("Credential not found");
      if (!isSandboxKind(credential.kind))
        throw new BadRequestError("Only sandbox providers have limits");
      sendJson(response, 200, await infer(credential.kind, secret));
    } else if (mutation && credentialId) {
      const credential = await credentials.find(org.id, credentialId);
      if (!credential) throw new BadRequestError("Credential not found");
      await assertCredentialUnused(batches, options.artifacts, org.id, credentialId);
      // A Dari Link grant is ended on Dari too, so Dari no longer lists SelfBench.
      const linked =
        credential.auth === "dari-link"
          ? (await credentials.secret(org.id, credentialId))?.value
          : undefined;
      await credentials.remove(org.id, credentialId);
      if (linked)
        // The row is gone either way; a grant Dari kept is reported, and the user can end it on Dari.
        await revokeDari(dariLink, linked).catch((error) =>
          reportError(error, { tags: { route: "credentials", step: "dari-revoke" } }),
        );
      sendJson(response, 200, { deleted: true });
    } else if (mutation) {
      const env = options.env ?? process.env;
      const parsed = credentialSchema.parse(
        JSON.parse((await readBody(request, 40_000)).toString()),
      );
      if (parsed.auth === "dari-link")
        throw new BadRequestError("Connect Dari plans with Connect with Dari");
      // A model API key is asked of its provider before it is saved, never of Dari.
      const { draft, named } = await verifiedKey(
        parsed,
        org.id,
        env,
        options.fetch ? { fetch: options.fetch } : {},
      );
      // A new sandbox account starts with its plan's limits, where its provider shares them.
      if (isSandboxKind(draft.kind) && !savedResourceLimits(draft.resourceLimits)) {
        const inferred = await infer(draft.kind, draft).catch(() => undefined);
        if (inferred?.limits) draft.resourceLimits = inferred.limits;
      }
      sendJson(response, 201, await credentials.create(org.id, draft, env, undefined, named));
    } else sendJson(response, 405, { error: "Method not allowed" });
  } catch (error) {
    if (error instanceof HttpError) sendJson(response, error.status, { error: error.message });
    else if (error instanceof z.ZodError || error instanceof SyntaxError)
      sendJson(response, 400, {
        error: linking ? "Invalid Dari Link request" : "Invalid credential fields",
      });
    else throw error;
  }
  request.resume();
  return true;
}

/**
 * Dari Link's redirect URI. Connect with Dari's popup normally posts its result straight to the
 * SelfBench window that opened it; when the popup lost its opener (a sign-in on the way can do
 * that), Dari sends the popup here instead, and this page does what `DariLink.callback()` does:
 * hands the code to that window over a same-origin BroadcastChannel and closes itself. The window
 * that opened the popup holds the PKCE verifier, so only it can redeem the code.
 */
const CALLBACK_SCRIPT = `(() => {
  const params = new URLSearchParams(location.search);
  const state = params.get("state"), code = params.get("code"), error = params.get("error");
  history.replaceState(null, "", location.pathname);
  if (state && (code || error) && "BroadcastChannel" in window) {
    const channel = new BroadcastChannel("dari-link");
    channel.postMessage(code
      ? { type: "dari-link", state, code }
      : { type: "dari-link", state, error, error_description: params.get("error_description") || undefined });
    channel.close();
    window.close();
  }
  document.getElementById("status").textContent = "You can close this window and return to SelfBench.";
})();`;
const CALLBACK_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect to SelfBench</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style>
</head><body><h1>Connect to SelfBench</h1><p id="status">Returning to SelfBench…</p>
<script>${CALLBACK_SCRIPT}</script></body></html>`;
const CALLBACK_CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${createHash("sha256").update(CALLBACK_SCRIPT).digest("base64")}'`;

const spendCapPattern = /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/spend-cap$/;
const spendCapBodySchema = z.object({ monthlyUsd: spendCapUsdSchema.nullable() }).strict();

/** Organization-level monthly gateway spend cap: members read, admins set or clear. */
export async function orgSpendCapRoute(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = spendCapPattern.exec(url.pathname);
  if (!match) return false;
  const opened = await openAdminOrg(options, request, response, user, match[1] ?? "");
  if (!opened) return true;
  try {
    if (!options.vault) throw new RecordStoreError(503);
    const { org, mutation } = opened;
    if (!mutation) {
      const monthlyUsd = await readOrgSpendCap(options.vault.records, org.id);
      sendJson(response, 200, { monthlyUsd: monthlyUsd ?? null });
    } else {
      const { monthlyUsd } = spendCapBodySchema.parse(
        JSON.parse((await readBody(request, 2048)).toString()),
      );
      await writeOrgSpendCap(options.vault.records, org.id, monthlyUsd ?? undefined);
      sendJson(response, 200, { monthlyUsd });
    }
  } catch (error) {
    if (error instanceof HttpError) sendJson(response, error.status, { error: error.message });
    else if (error instanceof z.ZodError || error instanceof SyntaxError)
      sendJson(response, 400, { error: "Invalid spend cap" });
    else throw error;
  }
  request.resume();
  return true;
}

export function dariLinkCallbackRoute(
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
): boolean {
  if (url.pathname !== DARI_LINK_CALLBACK_PATH) return false;
  request.resume();
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed" });
    return true;
  }
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": CALLBACK_CSP,
    "referrer-policy": "no-referrer",
  });
  response.end(CALLBACK_PAGE);
  return true;
}
