import { randomUUID } from "node:crypto";
import { and, count, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { DariLinkModels } from "../gateway/dari-link/models.js";
import { BadRequestError } from "../lib/http-error.js";
import { type ResourceLimits, savedResourceLimits } from "../sandbox/resources.js";
import type { Database } from "./client.js";
import { type CredentialDraft, type CredentialKind, credentialSchema } from "./credential-draft.js";
import { credentialEndpoint } from "./credential-endpoints.js";
import {
  type CredentialSecret,
  type credentialAuths,
  isSandboxKind,
  type KeyName,
  savedModelsSchema,
} from "./credential-kinds.js";
import { credentialPlace, RecordStoreError, vaultBox } from "./encrypted-records.js";
import { credentials } from "./schema.js";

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
  maxTotalMemoryMb?: number;
  /** A sandbox account's per-sandbox limits; tasks asking for more are refused before they run. */
  resourceLimits?: ResourceLimits;
  /** A custom endpoint's saved model IDs. */
  models?: string[];
  /** What a private subscription's plan serves; read, never typed. */
  linkModels?: DariLinkModels;
  subscription?: "openai_codex" | "anthropic_claude_code";
  /** A model API key's last four characters and fingerprint, to tell keys apart unopened. */
  last4?: string;
  fingerprint?: string;
}
export { type CredentialDraft, credentialSchema, maxSandboxesSchema } from "./credential-draft.js";
export { type CredentialSecret, credentialAuths, savedModelsSchema } from "./credential-kinds.js";

const CREDENTIAL_LIMIT = 200;

/** Organization credentials; the secret column is sealed with the evaluation credential key ring. */
export function createCredentialStore(db: Database, key: string) {
  const box = vaultBox(key);
  const info = (row: typeof credentials.$inferSelect): CredentialInfo => ({
    id: row.id,
    name: row.name,
    kind: row.kind as CredentialKind,
    auth: row.auth as CredentialInfo["auth"],
    createdAt: row.createdAt.toISOString(),
    ...(row.endpoint ? { endpoint: row.endpoint } : {}),
    ...(row.maxSandboxes ? { maxSandboxes: row.maxSandboxes } : {}),
    ...(row.maxBuilds ? { maxBuilds: row.maxBuilds } : {}),
    ...(row.maxTotalMemoryMb ? { maxTotalMemoryMb: row.maxTotalMemoryMb } : {}),
    ...(row.resourceLimits ? { resourceLimits: row.resourceLimits } : {}),
    ...(row.models?.length ? { models: row.models } : {}),
    ...(row.keyLast4 ? { last4: row.keyLast4 } : {}),
    ...(row.keyFingerprint ? { fingerprint: row.keyFingerprint } : {}),
  });
  const open = (row: typeof credentials.$inferSelect): CredentialSecret | undefined => {
    if (!row.secret) return undefined;
    try {
      const sealed = JSON.parse(box.open(row.secret, credentialPlace(row.id)));
      if (sealed.id !== row.id) throw new Error();
      return sealed.secret as CredentialSecret;
    } catch {
      throw new RecordStoreError(503, "Encrypted credential integrity check failed");
    }
  };
  const live = (orgId: number, id: string) =>
    and(eq(credentials.orgId, orgId), eq(credentials.id, id), isNull(credentials.deletedAt));
  const seal = (id: string, secret: CredentialSecret) =>
    box.seal(JSON.stringify({ id, secret }), credentialPlace(id));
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
    /** Saving the same `id` twice is a no-op. `named` shows a model API key (verifiedKey). */
    async create(
      orgId: number,
      draft: CredentialDraft,
      env: NodeJS.ProcessEnv,
      id: string = randomUUID(),
      named?: KeyName,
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
          maxTotalMemoryMb: parsed.maxTotalMemoryMb,
          resourceLimits: savedResourceLimits(parsed.resourceLimits),
          ...(parsed.models?.length ? { models: parsed.models } : {}),
          ...(named ? { keyLast4: named.last4, keyFingerprint: named.fingerprint } : {}),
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
     * Sets or clears a limit for new work: on sandboxes, total memory or image builds. Work
     * already started is not stopped.
     */
    async limit(
      orgId: number,
      id: string,
      value: number | undefined,
      column: "maxSandboxes" | "maxBuilds" | "maxTotalMemoryMb" = "maxSandboxes",
    ): Promise<void> {
      const credential = await find(orgId, id);
      if (!credential) throw new BadRequestError("Credential not found");
      if (column === "maxTotalMemoryMb" && !isSandboxKind(credential.kind))
        throw new BadRequestError("Only sandbox providers save resource limits");
      const parsed = credentialSchema.shape[column].parse(value) ?? null;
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
    /** Replace only the sealed secret and its key identifier, retaining the credential's identity. */
    async replaceSecret(
      orgId: number,
      id: string,
      secret: CredentialSecret,
      named?: KeyName,
    ): Promise<void> {
      const [updated] = await db
        .update(credentials)
        .set({
          secret: seal(id, secret),
          keyLast4: named?.last4 ?? null,
          keyFingerprint: named?.fingerprint ?? null,
        })
        .where(live(orgId, id))
        .returning({ id: credentials.id });
      if (!updated) throw new BadRequestError("Credential not found");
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
    /** Soft delete: the row stays for history, the secret is erased. */
    async remove(orgId: number, id: string): Promise<void> {
      const removed = await db
        .update(credentials)
        .set({ deletedAt: new Date(), secret: null })
        .where(live(orgId, id))
        .returning({ id: credentials.id });
      if (!removed.length) throw new BadRequestError("Credential not found");
    },
  };
}
export type CredentialStore = ReturnType<typeof createCredentialStore>;
