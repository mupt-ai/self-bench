/**
 * Re-seals every credential secret and encrypted record under the first key of
 * SELFBENCH_EVAL_CREDENTIAL_KEY, which completes a key rotation: put the new key first, keep the
 * old one after it, deploy, run this with --apply, and only then drop the old key.
 *
 *   node dist/maintenance/reseal-vault.js           # dry run: counts what is not yet re-sealed
 *   node dist/maintenance/reseal-vault.js --apply   # re-seal
 *
 * Needs SELFBENCH_DATABASE_URL and SELFBENCH_EVAL_CREDENTIAL_KEY. Safe while the API and worker
 * run: each value is replaced only if it is still the one read, so a value saved meanwhile (a
 * renewed Dari connection, a record's next version) is kept and re-sealed on a later run.
 */
import { and, eq, isNotNull } from "drizzle-orm";
import { openDatabase } from "../src/db/client.js";
import { credentialPlace, recordPlace, vaultBox } from "../src/db/encrypted-records.js";
import { credentials, evaluationRecords } from "../src/db/schema.js";

export async function main(args = process.argv.slice(2)): Promise<void> {
  const apply = args.includes("--apply");
  const url = process.env.SELFBENCH_DATABASE_URL;
  const keys = process.env.SELFBENCH_EVAL_CREDENTIAL_KEY;
  if (!url || !keys) throw new Error("SELFBENCH_DATABASE_URL and SELFBENCH_EVAL_CREDENTIAL_KEY are required");
  const box = vaultBox(keys);
  const database = await openDatabase(url, { light: true });
  try {
    const counts = { credentials: 0, records: 0, resealed: 0, changedMeanwhile: 0 };
    const rows = await database.db
      .select({ id: credentials.id, secret: credentials.secret })
      .from(credentials)
      .where(isNotNull(credentials.secret));
    for (const { id, secret } of rows) {
      if (!secret || box.current(secret)) continue;
      counts.credentials++;
      if (!apply) continue;
      const resealed = box.seal(box.open(secret, credentialPlace(id)), credentialPlace(id));
      const changed = await database.db
        .update(credentials)
        .set({ secret: resealed })
        .where(and(eq(credentials.id, id), eq(credentials.secret, secret)))
        .returning({ id: credentials.id });
      counts[changed.length ? "resealed" : "changedMeanwhile"]++;
    }
    for (const { path, sealed } of await database.db.select().from(evaluationRecords)) {
      if (box.current(sealed)) continue;
      counts.records++;
      if (!apply) continue;
      const resealed = box.seal(box.open(sealed, recordPlace(path)), recordPlace(path));
      const changed = await database.db
        .update(evaluationRecords)
        .set({ sealed: resealed })
        .where(and(eq(evaluationRecords.path, path), eq(evaluationRecords.sealed, sealed)))
        .returning({ path: evaluationRecords.path });
      counts[changed.length ? "resealed" : "changedMeanwhile"]++;
    }
    console.log(JSON.stringify({ apply, ...counts }));
  } finally {
    await database.close();
  }
}
