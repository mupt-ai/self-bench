import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { mayUseSubscriptions } from "../../db/api-keys.js";
import { isSandboxKind } from "../../db/credential-kinds.js";
import { credentialSchema, maxSandboxesSchema, savedModelsSchema } from "../../db/credentials.js";
import { RecordStoreError } from "../../db/encrypted-records.js";
import type { User } from "../../db/users.js";
import { assertCredentialUnused } from "../../evaluation/batches/create.js";
import { readOrgSpendCap, spendCapUsdSchema, writeOrgSpendCap } from "../../gateway/spend-cap.js";
import { accounts, embedded } from "../../gateway/subscriptions/accounts.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";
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
  /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/credentials(?:\/([a-f0-9-]{36})\/(delete|limit|update|infer-limits))?$/;

// Each field left out stays as it is; a null limit clears it. (`limit` is the old name of `update`.)
const updateSchema = z
  .object({
    name: credentialSchema.shape.name.optional(),
    value: z.string().min(1).max(24_000).optional(),
    tokenId: z.string().min(1).max(4096).optional(),
    maxSandboxes: maxSandboxesSchema.nullable().optional(),
    maxBuilds: maxSandboxesSchema.nullable().optional(),
    maxTotalMemoryMb: credentialSchema.shape.maxTotalMemoryMb.nullable().optional(),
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
  const [credentialId, action] = [match[2], match[3]];
  const infer = options.inferResourceLimits ?? inferResourceLimits;
  try {
    if (!options.vault) throw new RecordStoreError(503);
    const vault = options.vault;
    const { credentials, batches } = vault;
    if (!mutation && !credentialId) {
      const env = options.env ?? process.env;
      sendJson(response, 200, {
        credentials: await credentials.list(org.id),
        ...(mayUseSubscriptions(user) && embedded(env)
          ? { privateAccounts: await accounts(vault, { orgId: org.id, userId: user.id }).list() }
          : {}),
        canManage: org.role === "admin",
        // Runs need no sandbox credential where they may use the deployment's own Docker.
        dockerSandbox: dockerSandboxAllowed(options.env ?? process.env),
        // The model API key providers, and what a Bedrock role's trust policy must require: null
        // where this deployment cannot assume roles.
        keyProviders,
        bedrockExternalId: bedrockRolesAllowed(options.env ?? process.env)
          ? bedrockExternalId(org.id)
          : null,
      });
    } else if (mutation && credentialId && (action === "update" || action === "limit")) {
      const {
        name,
        value,
        tokenId,
        maxSandboxes,
        maxBuilds,
        maxTotalMemoryMb,
        models,
        resourceLimits,
      } = updateSchema.parse(JSON.parse((await readBody(request, 40_000)).toString()));
      if (tokenId !== undefined && value === undefined)
        throw new BadRequestError("A token ID requires a new secret");
      if (value !== undefined) {
        if (
          [name, maxSandboxes, maxBuilds, maxTotalMemoryMb, models, resourceLimits].some(
            (field) => field !== undefined,
          )
        )
          throw new BadRequestError("Update the API key separately from other settings");
        const current = await credentials.find(org.id, credentialId);
        const secret = current && (await credentials.secret(org.id, credentialId));
        if (!current || !secret) throw new BadRequestError("Credential not found");
        if (current.auth !== "api-key" || current.kind === "dari-link")
          throw new BadRequestError("Only API key credentials can be updated");
        if ((current.kind === "modal") !== (tokenId !== undefined))
          throw new BadRequestError("Modal requires a new token ID and secret");
        const parsed = credentialSchema.parse({
          name: current.name,
          kind: current.kind,
          auth: current.auth,
          ...secret,
          value,
          ...(tokenId !== undefined ? { tokenId } : {}),
          ...(current.endpoint ? { endpoint: current.endpoint } : {}),
        });
        const { draft, named } = await verifiedKey(
          parsed,
          org.id,
          options.env ?? process.env,
          options.fetch ? { fetch: options.fetch } : {},
        );
        await credentials.replaceSecret(
          org.id,
          credentialId,
          { ...secret, value: draft.value, ...(tokenId !== undefined ? { tokenId } : {}) },
          named,
        );
      }
      if (maxTotalMemoryMb !== undefined)
        await credentials.limit(
          org.id,
          credentialId,
          maxTotalMemoryMb ?? undefined,
          "maxTotalMemoryMb",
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
      await credentials.remove(org.id, credentialId);
      sendJson(response, 200, { deleted: true });
    } else if (mutation) {
      const env = options.env ?? process.env;
      const parsed = credentialSchema.parse(
        JSON.parse((await readBody(request, 40_000)).toString()),
      );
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
        error: "Invalid credential fields",
      });
    else throw error;
  }
  request.resume();
  return true;
}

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
