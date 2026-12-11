import { secretBox } from "@mupt-ai/dari-gateway/keys";
import { and, eq } from "drizzle-orm";
import { createSecretBox } from "../lib/crypto.js";
import { HttpError } from "../lib/http-error.js";
import type { Database } from "./client.js";
import { evaluationRecords } from "./schema.js";

export class RecordStoreError extends HttpError {
  constructor(status: number, message = "Encrypted credential storage unavailable") {
    super(status, message);
    this.name = "RecordStoreError";
  }
}

/** What seals values at rest with the evaluation credential key ring (vaultBox). */
export interface VaultBox {
  /** Seals a value for one place: `where` names its table and row. */
  seal(plaintext: string, where: string): string;
  /** Opens a value sealed for `where`, or one sealed before the key ring; throws otherwise. */
  open(stored: string, where: string): string;
  /** Whether a stored value is sealed under the key that seals now; rotation re-seals the rest. */
  current(stored: string): boolean;
}

/**
 * The evaluation credential key ring (`SELFBENCH_EVAL_CREDENTIAL_KEY`): one or more 32-byte keys,
 * hex or base64, comma-separated. The first seals; any opens. Each value is AES-256-GCM bound to
 * its place (@mupt-ai/dari-gateway's secretBox), so a value copied into another row does not open.
 * Values sealed before the key ring (base64, under one hex key, with no place bound) still open
 * under any hex key in the ring, and maintenance/reseal-vault.ts re-seals them.
 */
export function vaultBox(keys: string): VaultBox {
  let box: ReturnType<typeof secretBox>;
  try {
    box = secretBox(keys, "SELFBENCH_EVAL_CREDENTIAL_KEY");
  } catch {
    throw new RecordStoreError(503);
  }
  const legacy = keys
    .split(",")
    .map((key) => key.trim())
    .filter((key) => /^[a-f0-9]{64}$/i.test(key))
    .map((key) => createSecretBox(Buffer.from(key, "hex")));
  return {
    seal: (plaintext, where) => box.seal(plaintext, where),
    open(stored, where) {
      if (stored.startsWith("enc:")) return box.open(stored, where);
      for (const old of legacy) {
        try {
          return old.open(Buffer.from(stored, "base64"));
        } catch {
          // Sealed under another key of the ring.
        }
      }
      throw new Error("Sealed value does not open");
    },
    current: (stored) => box.current(stored),
  };
}

export interface EncryptedRecordStore {
  read<Value>(path: string): Promise<{ value: Value; version: number } | undefined>;
  write(path: string, value: unknown, version: number): Promise<void>;
  destroy(path: string): Promise<void>;
}

export function createEncryptedRecords(db: Database, key: string): EncryptedRecordStore {
  const box = vaultBox(key);

  return {
    async read<Value>(path: string) {
      const [record] = await db
        .select()
        .from(evaluationRecords)
        .where(eq(evaluationRecords.path, path));
      if (!record) return undefined;
      let decoded: { path: string; version: number; value: Value };
      try {
        decoded = JSON.parse(box.open(record.sealed, recordPlace(path)));
      } catch {
        throw new RecordStoreError(503, "Encrypted record integrity check failed");
      }
      if (decoded.path !== path || decoded.version !== record.version) {
        throw new RecordStoreError(503, "Encrypted record integrity check failed");
      }
      return { value: decoded.value, version: record.version };
    },
    async write(path, value, version) {
      const next = version + 1;
      const sealed = box.seal(JSON.stringify({ path, version: next, value }), recordPlace(path));
      const changed =
        version === 0
          ? await db
              .insert(evaluationRecords)
              .values({ path, version: next, sealed })
              .onConflictDoNothing()
              .returning({ path: evaluationRecords.path })
          : await db
              .update(evaluationRecords)
              .set({ version: next, sealed })
              .where(and(eq(evaluationRecords.path, path), eq(evaluationRecords.version, version)))
              .returning({ path: evaluationRecords.path });
      if (!changed.length) throw new RecordStoreError(409, "Concurrent update; retry");
    },
    async destroy(path) {
      await db.delete(evaluationRecords).where(eq(evaluationRecords.path, path));
    },
  };
}

/** Where a credential's secret is sealed for. */
export const credentialPlace = (id: string) => `credentials/${id}`;

/** Where an encrypted record's value is sealed for. */
export const recordPlace = (path: string) => `evaluation_records/${path}`;

/** Organization-scoped records never overlap run-scoped paths. */
export function orgRecords(records: EncryptedRecordStore, orgId: number): EncryptedRecordStore {
  if (!Number.isSafeInteger(orgId) || orgId <= 0)
    throw new Error("Invalid credential organization");
  const prefix = `organizations/${orgId}/`;
  return {
    read: (path) => records.read(`${prefix}${path}`),
    write: (path, value, version) => records.write(`${prefix}${path}`, value, version),
    destroy: (path) => records.destroy(`${prefix}${path}`),
  };
}
