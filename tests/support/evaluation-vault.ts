import { isDeepStrictEqual } from "node:util";
import { sameScope } from "../../src/contracts/evaluation-scope.js";
import { credentialEndpoint } from "../../src/db/credential-endpoints.js";
import { isSandboxKind } from "../../src/db/credential-kinds.js";
import {
  type CredentialInfo,
  type CredentialSecret,
  type CredentialStore,
  credentialSchema,
  savedModelsSchema,
} from "../../src/db/credentials.js";
import { type EncryptedRecordStore, RecordStoreError } from "../../src/db/encrypted-records.js";
import type { RunBatchRecord, RunBatchStore } from "../../src/db/run-batches.js";
import type { Vault } from "../../src/db/vault.js";
import { linkModelsOf } from "../../src/gateway/dari-link/connection.js";
import { BadRequestError } from "../../src/lib/http-error.js";

export class MemoryRecords implements EncryptedRecordStore {
  private entries = new Map<string, { value: unknown; version: number }>();

  async read<Value>(path: string) {
    return structuredClone(this.entries.get(path)) as { value: Value; version: number } | undefined;
  }

  async write(path: string, value: unknown, version: number) {
    if ((this.entries.get(path)?.version ?? 0) !== version) throw new RecordStoreError(409);
    this.entries.set(path, { value: structuredClone(value), version: version + 1 });
  }

  async destroy(path: string) {
    this.entries.delete(path);
  }
}

/** An in-memory Vault with the same contract as the Postgres stores. */
export function memoryVault(records: EncryptedRecordStore = new MemoryRecords()): Vault {
  const rows = new Map<string, CredentialInfo & { orgId: number; secret?: CredentialSecret }>();
  const saved = new Map<string, RunBatchRecord>();
  const view = ({
    orgId: _org,
    secret: _secret,
    ...info
  }: CredentialInfo & {
    orgId: number;
    secret?: CredentialSecret;
  }): CredentialInfo => {
    const models = info.auth === "dari-link" ? linkModelsOf(_secret?.value) : undefined;
    return structuredClone({ ...info, ...(models ? { linkModels: models } : {}) });
  };
  const live = (orgId: number, id: string) => {
    const row = rows.get(id);
    return row?.orgId === orgId && row.secret ? row : undefined;
  };
  const find = async (orgId: number, id: string) => {
    const row = live(orgId, id);
    return row ? view(row) : undefined;
  };
  const credentials: CredentialStore = {
    find,
    async list(orgId) {
      return [...rows.values()].filter((row) => live(orgId, row.id)).map(view);
    },
    async secret(orgId, id) {
      return structuredClone(live(orgId, id)?.secret);
    },
    async renew(orgId, id, change) {
      const row = live(orgId, id);
      const value = row && change(row.secret?.value);
      if (!row || value === undefined) return false;
      row.secret = { value };
      return true;
    },
    async create(orgId, draft, env, id = crypto.randomUUID()) {
      const parsed = credentialSchema.parse(draft);
      const endpoint = credentialEndpoint(parsed, env);
      const existing = rows.get(id);
      if (existing) {
        if (existing.orgId !== orgId) throw new RecordStoreError(409, "Credential ID already used");
        return view(existing);
      }
      const { value, tokenId, teamId, projectId, headers } = parsed;
      rows.set(id, {
        id,
        orgId,
        name: parsed.name,
        kind: parsed.kind,
        auth: parsed.auth,
        createdAt: new Date().toISOString(),
        ...(endpoint ? { endpoint } : {}),
        ...(parsed.maxSandboxes ? { maxSandboxes: parsed.maxSandboxes } : {}),
        ...(parsed.maxBuilds ? { maxBuilds: parsed.maxBuilds } : {}),
        ...(parsed.maxTotalMemoryMb ? { maxTotalMemoryMb: parsed.maxTotalMemoryMb } : {}),
        ...(parsed.models?.length ? { models: parsed.models } : {}),
        ...(parsed.resourceLimits && Object.keys(parsed.resourceLimits).length
          ? { resourceLimits: parsed.resourceLimits }
          : {}),
        secret: {
          value,
          ...(tokenId ? { tokenId } : {}),
          ...(teamId ? { teamId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(headers ? { headers } : {}),
        },
      });
      return (await find(orgId, id)) as CredentialInfo;
    },
    async setResourceLimits(orgId, id, limits) {
      const row = live(orgId, id);
      if (!row) throw new Error("Credential not found");
      if (limits && Object.keys(limits).length) row.resourceLimits = limits;
      else delete row.resourceLimits;
    },
    async rename(orgId, id, name) {
      const row = live(orgId, id);
      if (!row) throw new Error("Credential not found");
      row.name = credentialSchema.shape.name.parse(name);
    },
    async limit(orgId, id, value, column = "maxSandboxes") {
      const row = live(orgId, id);
      if (!row) throw new Error("Credential not found");
      if (column === "maxTotalMemoryMb" && !isSandboxKind(row.kind))
        throw new BadRequestError("Only sandbox providers save resource limits");
      if (value === undefined) delete row[column];
      else row[column] = credentialSchema.shape[column].unwrap().parse(value);
    },
    async saveModels(orgId, id, models) {
      const row = live(orgId, id);
      if (!row) throw new Error("Credential not found");
      const parsed = savedModelsSchema.parse(models);
      if (row.kind !== "custom" && parsed.length)
        throw new Error("Only custom providers save model IDs");
      if (parsed.length) row.models = parsed;
      else delete row.models;
    },
    async remove(orgId, id) {
      const row = live(orgId, id);
      if (!row) throw new Error("Credential not found");
      delete row.secret;
    },
  };
  const batches: RunBatchStore = {
    async find(id) {
      return structuredClone(saved.get(id));
    },
    async listForScope(scope) {
      return [...saved.values()].filter((record) => sameScope(record.scope, scope));
    },
    async listForOrg(orgId) {
      return [...saved.values()].filter((record) => record.orgId === orgId);
    },
    async updateInput(id, input, replacing) {
      const record = saved.get(id);
      const entry = record?.inputs.find((candidate) => candidate.id === input.id);
      if (
        !record ||
        !entry ||
        !isDeepStrictEqual(entry.tasks, replacing.tasks) ||
        !isDeepStrictEqual(entry.credentials, replacing.credentials) ||
        !isDeepStrictEqual(entry.gradingHosts, replacing.gradingHosts)
      )
        return false;
      record.inputs = record.inputs.map((each) => (each === entry ? structuredClone(input) : each));
      return true;
    },
    async insert(record) {
      if (!saved.has(record.id)) saved.set(record.id, structuredClone(record));
      return structuredClone(saved.get(record.id) as RunBatchRecord);
    },
  };
  return { records, credentials, batches };
}
