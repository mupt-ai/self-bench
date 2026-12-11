import { randomUUID } from "node:crypto";
import { and, count, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { createSecretBox } from "../api/auth/crypto.js";
import { type DariLinkModels, linkModelsOf } from "../gateway/dari-link/connection.js";
import { BadRequestError } from "../lib/http-error.js";
import { gatewayIds } from "../model-gateways/index.js";
import {
  type ResourceLimits,
  resourceLimitsSchema,
  savedResourceLimits,
} from "../sandbox/resources.js";
import type { Database } from "./client.js";
import { credentialEndpoint, dariEndpoint } from "./credential-endpoints.js";
import {
  type CredentialSecret,
  connectableAuths,
  type credentialAuths,
  dariLinkGrant,
  endpointHeadersSchema,
  isSandboxKind,
  providerId,
  sandboxKinds,
  savedModelsSchema,
} from "./credential-kinds.js";
import { RecordStoreError } from "./encrypted-records.js";
import { credentials } from "./schema.js";

const credentialKinds = [
  "dari",
  // A Dari Link connection: the user's plans (and keys, on one made before keys left Dari Link).
  "dari-link",
  "openai",
  "anthropic",
  "meta",
  ...gatewayIds,
  "custom",
  ...sandboxKinds,
] as const;
/**
 * How many sandboxes use a credential at once. For a sandbox account, those it runs (its plan's
 * limit, or less to leave room for other work); for a model key or sign-in, those whose agent
 * calls it, to stay under the provider's rate limits. Generation and evaluations share the slots.
 */
export const maxSandboxesSchema = z.number().int().min(1).max(1000);

export const credentialSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    kind: z.enum(credentialKinds),
    auth: z.enum(connectableAuths).default("api-key"),
    value: z.string().min(1).max(24_000),
    tokenId: z.string().max(4096).optional(),
    // Older clients still send an OpenRouter management key: accepted, never stored or read.
    managementKey: z.string().max(4096).optional(),
    teamId: providerId.optional(),
    projectId: providerId.optional(),
    endpoint: z.preprocess((value) => (value === "" ? undefined : value), z.url().optional()),
    maxSandboxes: maxSandboxesSchema.optional(),
    // Image builds a sandbox account runs at once; E2B counts them apart from its sandboxes.
    maxBuilds: maxSandboxesSchema.optional(),
    models: savedModelsSchema.optional(),
    headers: endpointHeadersSchema.optional(),
    resourceLimits: resourceLimitsSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const issue = (message: string) => context.addIssue({ code: "custom", message });
    if (value.auth === "dari-link" || value.kind === "dari-link") {
      if (value.auth !== "dari-link" || !dariLinkGrant(value))
        issue("Connect Dari plans with Connect with Dari");
    } else if (/[\r\n\0]/.test(value.value)) issue("API keys must be a single line");
    else if (value.kind === "anthropic" && value.value.startsWith("sk-ant-oat"))
      issue("This is a Claude subscription token; connect the plan with Connect with Dari");
    if ((value.kind === "modal") !== !!value.tokenId) issue("Modal requires a token ID and secret");
    if (
      value.kind === "vercel" ? !value.teamId || !value.projectId : value.teamId || value.projectId
    )
      issue("Vercel requires a team ID and project ID; other providers do not accept them");
    if (value.kind === "custom" && !value.endpoint) issue("Custom providers require an endpoint");
    if (value.kind === "dari" && value.endpoint) {
      try {
        dariEndpoint(value.endpoint);
      } catch (cause) {
        issue(cause instanceof Error ? cause.message : "Invalid Dari router");
      }
    }
    if (value.kind !== "custom" && value.kind !== "dari" && value.endpoint)
      issue("Only custom and Dari providers accept an endpoint");
    if (value.kind !== "custom" && (value.models?.length || value.headers))
      issue("Only custom providers save model IDs and headers");
    if (value.resourceLimits && !isSandboxKind(value.kind))
      issue("Only sandbox providers save resource limits");
  });
export type CredentialDraft = z.infer<typeof credentialSchema>;

type CredentialKind = (typeof credentialKinds)[number];

/** What the browser sees: never the secret. */
export interface CredentialInfo {
  id: string;
  name: string;
  kind: CredentialKind;
  auth: (typeof credentialAuths)[number];
  createdAt: string;
  endpoint?: string;
  maxSandboxes?: number;
  maxBuilds?: number;
  /** A sandbox account's per-sandbox limits; tasks asking for more are refused before they run. */
  resourceLimits?: ResourceLimits;
  /** A custom endpoint's saved model IDs. */
  models?: string[];
  /** What a Dari connection serves, as its grant last said; read, never typed. */
  linkModels?: DariLinkModels;
}
export { type CredentialSecret, credentialAuths, savedModelsSchema } from "./credential-kinds.js";

const CREDENTIAL_LIMIT = 200;

/** Organization credentials; the secret column is sealed with the evaluation credential key. */
export function createCredentialStore(db: Database, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new RecordStoreError(503);
  const box = createSecretBox(Buffer.from(key, "hex"));
  const info = (row: typeof credentials.$inferSelect): CredentialInfo => ({
    id: row.id,
    name: row.name,
    kind: row.kind as CredentialKind,
    auth: row.auth as CredentialInfo["auth"],
    createdAt: row.createdAt.toISOString(),
    ...(row.endpoint ? { endpoint: row.endpoint } : {}),
    ...(row.maxSandboxes ? { maxSandboxes: row.maxSandboxes } : {}),
    ...(row.maxBuilds ? { maxBuilds: row.maxBuilds } : {}),
    ...(row.resourceLimits ? { resourceLimits: row.resourceLimits } : {}),
    ...(row.models?.length ? { models: row.models } : {}),
    ...linked(row),
  });
  const open = (row: typeof credentials.$inferSelect): CredentialSecret | undefined => {
    if (!row.secret) return undefined;
    try {
      const sealed = JSON.parse(box.open(Buffer.from(row.secret, "base64")));
      if (sealed.id !== row.id) throw new Error();
      return sealed.secret as CredentialSecret;
    } catch {
      throw new RecordStoreError(503, "Encrypted credential integrity check failed");
    }
  };
  /** A Dari connection's models, from its sealed grant: never stored apart from it. */
  const linked = (row: typeof credentials.$inferSelect) => {
    if (row.auth !== "dari-link") return {};
    // An unreadable connection lists without models rather than failing every credential.
    let models: ReturnType<typeof linkModelsOf>;
    try {
      models = linkModelsOf(open(row)?.value);
    } catch {
      return {};
    }
    return models ? { linkModels: models } : {};
  };
  const live = (orgId: number, id: string) =>
    and(eq(credentials.orgId, orgId), eq(credentials.id, id), isNull(credentials.deletedAt));
  const seal = (id: string, secret: CredentialSecret) =>
    Buffer.from(box.seal(JSON.stringify({ id, secret }))).toString("base64");
  const find = async (orgId: number, id: string): Promise<CredentialInfo | undefined> => {
    if (!z.uuid().safeParse(id).success) return undefined;
    const [row] = await db.select().from(credentials).where(live(orgId, id));
    return row ? info(row) : undefined;
  };
  return {
    find,
    async list(orgId: number): Promise<CredentialInfo[]> {
      const rows = await db
        .select()
        .from(credentials)
        .where(and(eq(credentials.orgId, orgId), isNull(credentials.deletedAt)))
        .orderBy(credentials.createdAt);
      return rows.map(info);
    },
    async secret(orgId: number, id: string): Promise<CredentialSecret | undefined> {
      if (!z.uuid().safeParse(id).success) return undefined;
      const [row] = await db.select().from(credentials).where(live(orgId, id));
      return row ? open(row) : undefined;
    },
    /** Saving the same `id` twice is a no-op, so a retried save never duplicates. */
    async create(
      orgId: number,
      draft: CredentialDraft,
      env: NodeJS.ProcessEnv,
      id: string = randomUUID(),
    ): Promise<CredentialInfo> {
      const parsed = credentialSchema.parse(draft);
      const endpoint = credentialEndpoint(parsed, env);
      const existing = await find(orgId, id);
      if (existing) return existing;
      const [total] = await db
        .select({ value: count() })
        .from(credentials)
        .where(and(eq(credentials.orgId, orgId), isNull(credentials.deletedAt)));
      if ((total?.value ?? 0) >= CREDENTIAL_LIMIT)
        throw new BadRequestError("Credential limit reached");
      const { value, tokenId, teamId, projectId, headers } = parsed;
      const secret: CredentialSecret = {
        value,
        ...(tokenId ? { tokenId } : {}),
        ...(teamId ? { teamId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(headers ? { headers } : {}),
      };
      const [row] = await db
        .insert(credentials)
        .values({
          id,
          orgId,
          name: parsed.name,
          kind: parsed.kind,
          auth: parsed.auth,
          endpoint,
          maxSandboxes: parsed.maxSandboxes,
          maxBuilds: parsed.maxBuilds,
          resourceLimits: savedResourceLimits(parsed.resourceLimits),
          ...(parsed.models?.length ? { models: parsed.models } : {}),
          secret: seal(id, secret),
        })
        .onConflictDoNothing()
        .returning();
      if (row) return info(row);
      const saved = await find(orgId, id);
      if (!saved) throw new RecordStoreError(409, "Credential ID already used");
      return saved;
    },
    /**
     * Sets or clears a limit for new work: on sandboxes, or with `column` on image builds. Work
     * already started is not stopped.
     */
    async limit(
      orgId: number,
      id: string,
      value: number | undefined,
      column: "maxSandboxes" | "maxBuilds" = "maxSandboxes",
    ): Promise<void> {
      if (!(await find(orgId, id))) throw new BadRequestError("Credential not found");
      const parsed = value === undefined ? null : maxSandboxesSchema.parse(value);
      await db
        .update(credentials)
        .set({ [column]: parsed })
        .where(live(orgId, id));
    },
    /** Sets or clears (undefined, or no dimension) a sandbox account's per-sandbox limits. */
    async setResourceLimits(orgId: number, id: string, limits?: ResourceLimits): Promise<void> {
      const credential = await find(orgId, id);
      if (!credential) throw new BadRequestError("Credential not found");
      const kept = savedResourceLimits(limits);
      if (kept && !isSandboxKind(credential.kind))
        throw new BadRequestError("Only sandbox providers save resource limits");
      await db.update(credentials).set({ resourceLimits: kept }).where(live(orgId, id));
    },
    /** Replaces a custom endpoint's saved model IDs; an empty list clears them. */
    async saveModels(orgId: number, id: string, models: string[]): Promise<void> {
      const credential = await find(orgId, id);
      if (!credential) throw new BadRequestError("Credential not found");
      const parsed = savedModelsSchema.parse(models);
      if (credential.kind !== "custom" && parsed.length)
        throw new BadRequestError("Only custom providers save model IDs");
      await db
        .update(credentials)
        .set({ models: parsed.length ? parsed : null })
        .where(live(orgId, id));
    },
    /** Renames a credential; work saved with it keeps its ID, so it shows the new name. */
    async rename(orgId: number, id: string, name: string): Promise<void> {
      const [renamed] = await db
        .update(credentials)
        .set({ name: credentialSchema.shape.name.parse(name) })
        .where(live(orgId, id))
        .returning({ id: credentials.id });
      if (!renamed) throw new BadRequestError("Credential not found");
    },
    /** Swaps a Dari Link connection's value under a row lock: `change` returns it, or undefined. */
    async renew(orgId: number, id: string, change: (value?: string) => string | undefined) {
      await db.transaction(async (tx) => {
        const [row] = await tx.select().from(credentials).where(live(orgId, id)).for("update");
        const value = row && change(open(row)?.value);
        const secret = value === undefined ? undefined : seal(id, { value });
        if (secret) await tx.update(credentials).set({ secret }).where(live(orgId, id));
      });
    },
    /** Soft delete: the row stays for history, the secret is erased. */
    async remove(orgId: number, id: string): Promise<void> {
      const removed = await db
        .update(credentials)
        .set({ deletedAt: new Date(), secret: null })
        .where(live(orgId, id))
        .returning({ id: credentials.id });
      if (!removed.length) throw new BadRequestError("Credential not found");
    },
    /** Seals a secret exactly as `create` does; the one-time records migration uses it. */
    seal,
  };
}
export type CredentialStore = ReturnType<typeof createCredentialStore>;
