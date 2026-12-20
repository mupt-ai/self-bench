import { and, eq, like } from "drizzle-orm";
import type { Database } from "./client.js";
import {
  createEncryptedRecords,
  type EncryptedRecordStore,
  RecordStoreError,
} from "./encrypted-records.js";
import { evaluationRecords, orgMembers } from "./schema.js";

export type Member = { orgId: number; userId: number };
function prefix({ orgId, userId }: Member) {
  if (![orgId, userId].every((id) => Number.isSafeInteger(id) && id > 0))
    throw new RecordStoreError(403);
  return `member-vault/${orgId}/${userId}/`;
}

/** Serialize access across replicas, including refresh-token rotation and membership removal. */
export function memberRecords(db: Database, key: string) {
  return async <T>(owner: Member, use: (records: EncryptedRecordStore) => Promise<T>) => {
    const base = prefix(owner);
    return db.transaction(async (tx) => {
      const [membership] = await tx
        .select({ id: orgMembers.userId })
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, owner.orgId), eq(orgMembers.userId, owner.userId)))
        .for("update");
      if (!membership) throw new RecordStoreError(403);
      const store = createEncryptedRecords(tx, key);
      return use({
        read: (path) => store.read(base + path),
        write: (path, value, version) => store.write(base + path, value, version),
        destroy: (path) => store.destroy(base + path),
      });
    });
  };
}

/** Call in the transaction dropping the membership. Rejoining must not restore old access. */
export async function forgetMember(db: Pick<Database, "delete">, owner: Member) {
  await db.delete(evaluationRecords).where(like(evaluationRecords.path, `${prefix(owner)}%`));
}
