import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import { migrationsFolder } from "../src/db/client.js";
import { withEvaluationStore } from "../src/db/evaluations.js";
import * as schema from "../src/db/schema.js";
import { cancelEvaluation, deleteEvaluation } from "../src/evaluation/cancel.js";
import { failEvaluation, finishEvaluation, startEvaluation } from "../src/evaluation/lifecycle.js";
import {
  evaluationPrefix,
  getEvaluation,
  initialEvaluation,
  listEvaluations,
  RepeatSpendError,
} from "../src/evaluation/store.js";
import { claimTrial } from "../src/evaluation/trials/claim.js";
import { evaluationInput } from "./support/evaluation-fixture.js";
import { testDatabase } from "./support/site-fixture.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

test("Postgres trial claims enforce no-repeat-spend, track trial_attempts, and keep logs in object storage", async () => {
  const database = await testDatabase();
  try {
    const raw = new LocalArtifactStore(await tempDir("eval-pg-"));
    const store = withEvaluationStore(raw, database.db);
    const input = evaluationInput();
    expect(await startEvaluation(store, input)).toBe(1);

    // Attempt 1 claims and requeues before solver starts.
    const first = await claimTrial(store, input, 0);
    await first.requeue();

    // Attempt 2 claims, then stalls before startSolver -> attempt 3 takes over and supersedes attempt 2.
    const second = await claimTrial(store, input, 0);
    const third = await claimTrial(store, input, 0);
    await expect(second.startSolver()).rejects.toThrow(RepeatSpendError);

    // Attempt 3 starts the solver -> attempt 4 is refused with RepeatSpendError.
    await third.startSolver();
    await expect(claimTrial(store, input, 0)).rejects.toThrow(RepeatSpendError);

    // Attempt 3 completes with log, steps, and custom metadata fields.
    third.trial.status = "completed";
    third.trial.rewards = { reward: 1 };
    third.trial.log = "solver output";
    third.trial.steps = [{ id: "s1", role: "agent", text: "done", tools: [] }];
    third.trial.artifacts = ["0/solver/task/result.json"];
    third.trial.apiCostUsd = 0.42;
    (third.trial as unknown as Record<string, unknown>).solverArchiveKey = "patches/0.patch";
    await third.save();
    await finishEvaluation(store, input);

    const run = await getEvaluation(store, input, input.id);
    expect(run?.status).toBe("completed");
    expect(run?.trials[0]).toMatchObject({
      status: "completed",
      rewards: { reward: 1 },
      log: "solver output",
      steps: [{ id: "s1", role: "agent", text: "done", tools: [] }],
      artifacts: ["0/solver/task/result.json"],
      apiCostUsd: 0.42,
      solverArchiveKey: "patches/0.patch",
    });

    // Summary lookup skips trial output blobs.
    const summary = await getEvaluation(store, input, input.id, { includeOutput: false });
    expect(summary?.trials[0]?.log).toBe("");
    expect(summary?.trials[0]?.steps).toEqual([]);

    // trial_attempts recorded all three attempts in order.
    const attempts = await store.evaluations?.listAttempts(input.id, 0);
    expect(attempts?.map((a) => [a.attemptNumber, a.status])).toEqual([
      [1, "requeued"],
      [2, "superseded"],
      [3, "completed"],
    ]);

    // Object storage holds immutable trial output only — never whole-run snapshots.
    const keys = (await raw.list(evaluationPrefix(input, input.id).slice(0, -1))).map((e) => e.key);
    expect(keys.some((key) => key.includes("/snapshots/"))).toBe(false);
    expect(keys.some((key) => /\/trials\/0\/output-[a-f0-9]{64}\.json$/.test(key))).toBe(true);
  } finally {
    await database.close();
  }
});

test("cancel, delete, and fail isolate scopes and prevent stale trial writes", async () => {
  const database = await testDatabase();
  try {
    const store = withEvaluationStore(
      new LocalArtifactStore(await tempDir("eval-pg-")),
      database.db,
    );
    const input = evaluationInput();
    await startEvaluation(store, input);
    const claim = await claimTrial(store, input, 0);

    // Wrong scope cannot read or cancel the evaluation.
    expect(await getEvaluation(store, { repoId: 999 }, input.id)).toBeUndefined();
    await expect(
      cancelEvaluation(store, { repoId: 999 }, input.id, "other", async () => {}),
    ).rejects.toThrow();

    await cancelEvaluation(store, input, input.id, "avyay", async () => {});
    await expect(claim.startSolver()).rejects.toThrow(RepeatSpendError);
    claim.trial.status = "completed";
    await claim.save();

    const cancelled = await getEvaluation(store, input, input.id);
    expect(cancelled?.status).toBe("failed");
    expect(cancelled?.trials[0]?.status).toBe("failed");
    const attempts = await store.evaluations?.listAttempts(input.id, 0);
    expect(attempts?.[0]?.status).toBe("failed");

    // Soft-delete hides from listEvaluations while keeping the row readable by ID.
    await deleteEvaluation(store, input, input.id, "avyay", async () => {});
    expect(await listEvaluations(store, input)).toEqual([]);
    expect((await getEvaluation(store, input, input.id))?.deletedBy).toBe("avyay");

    // failEvaluation is idempotent on already-finished runs.
    const rev = (await getEvaluation(store, input, input.id))?.revision;
    await failEvaluation(store, input, "ignored");
    expect((await getEvaluation(store, input, input.id))?.revision).toBe(rev);
  } finally {
    await database.close();
  }
});

test("migration 0046 migrates legacy summaries and lazily hydrates legacy bucket snapshots", async () => {
  const client = new PGlite();
  await client.waitReady;
  try {
    const journal = JSON.parse(
      await readFile(join(migrationsFolder(), "meta", "_journal.json"), "utf8"),
    ) as { entries: { tag: string }[] };
    for (const { tag } of journal.entries) {
      if (tag === "0046_evaluations") break;
      await client.exec(await readFile(join(migrationsFolder(), `${tag}.sql`), "utf8"));
    }

    // Seed parent user/org/repo and a legacy evaluation_summaries row (with comparisonId).
    await client.exec(`
      INSERT INTO users (github_id, login, github_token) VALUES (1, 'avyay', 'tok');
      INSERT INTO orgs (login, kind) VALUES ('acme', 'org');
      INSERT INTO repos (org_id, kind, github_id, full_name, default_branch, connected_by)
        VALUES (1, 'github', 42, 'acme/app', 'main', 1);
    `);
    const raw = new LocalArtifactStore(await tempDir("eval-mig-"));
    const legacyBatchId = crypto.randomUUID();
    const migratedInput = { ...evaluationInput(), repoId: 1 };
    const migratedRun = initialEvaluation(migratedInput, "Model");
    migratedRun.status = "completed";
    const [migratedTrial] = migratedRun.trials;
    if (!migratedTrial) throw new Error("Missing migrated trial");
    migratedTrial.status = "completed";
    migratedTrial.rewards = { reward: 1 };
    migratedTrial.agentTimedOut = true;
    migratedTrial.log = "legacy-log";
    migratedTrial.steps = [{ id: "1", role: "agent", text: "legacy-step", tools: [] }];
    migratedTrial.artifacts = ["0/solver/task/result.json"];
    // Save a lagging summary (revision 1: running, trial still queued) while the bucket snapshot
    // has already moved to revision 2 (completed with reward 1, log, steps, artifacts).
    const laggingSummary = JSON.stringify({
      ...migratedRun,
      revision: 1,
      status: "running",
      comparisonId: legacyBatchId,
      trials: migratedRun.trials.map((t) => ({
        ...t,
        status: "queued",
        rewards: {},
        log: "",
        steps: [],
        artifacts: [],
      })),
    });
    const putLegacySnapshot = (run: Record<string, unknown> & { id: string; revision: number }) =>
      raw.put(
        `${evaluationPrefix({ repoId: 1 }, run.id)}snapshots/${String(run.revision).padStart(10, "0")}.json`,
        Buffer.from(JSON.stringify(run)),
        "application/json",
      );
    await putLegacySnapshot({
      ...migratedRun,
      revision: 2,
      comparisonId: legacyBatchId,
    });
    await client.query(
      `INSERT INTO evaluation_summaries (repo_id, id, revision, body) VALUES ($1, $2, $3, $4)`,
      [1, migratedRun.id, 1, laggingSummary],
    );

    // Also create a bucket-only legacy snapshot never cached in evaluation_summaries.
    const uncachedInput = { ...evaluationInput(), repoId: 1 };
    const uncachedRun = initialEvaluation(uncachedInput, "Model");
    uncachedRun.status = "completed";
    const [uncachedTrial] = uncachedRun.trials;
    if (!uncachedTrial) throw new Error("Missing uncached trial");
    uncachedTrial.status = "completed";
    uncachedTrial.log = "bucket-only-log";
    await putLegacySnapshot({ ...uncachedRun, revision: 1 });

    // Apply migration 0046_evaluations.sql.
    await client.exec(await readFile(join(migrationsFolder(), "0046_evaluations.sql"), "utf8"));
    // Later migrations add columns the current schema reads (such as a trial's judge grant).
    for (const { tag } of journal.entries.slice(
      journal.entries.findIndex((entry) => entry.tag === "0046_evaluations") + 1,
    ))
      await client.exec(await readFile(join(migrationsFolder(), `${tag}.sql`), "utf8"));

    const db = drizzle(client, { schema });
    // Legacy summary tables are gone.
    const legacyTables = await db.execute(
      sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('evaluation_summaries', 'benchmark_summaries', 'group_summaries')`,
    );
    expect(legacyTables.rows).toHaveLength(0);

    const store = withEvaluationStore(raw, db);
    // Attempting to claim a trial whose summary lagged behind a completed snapshot refuses spend.
    await expect(claimTrial(store, migratedInput, 0)).rejects.toThrow(RepeatSpendError);

    // The list preserves legacy scoring metadata and artifact names, without the output blobs.
    const listed = await listEvaluations(store, { repoId: 1 });
    expect(listed.map((r) => r.id)).toEqual([migratedRun.id]);
    expect(listed[0]?.batchId).toBe(legacyBatchId);
    expect(listed[0]?.status).toBe("completed");
    expect(listed[0]?.revision).toBe(2);
    expect(listed[0]?.trials[0]).toMatchObject({
      status: "completed",
      rewards: { reward: 1 },
      agentTimedOut: true,
      log: "",
      steps: [],
      artifacts: ["0/solver/task/result.json"],
    });
    expect((await getEvaluation(store, migratedInput, migratedRun.id))?.trials[0]).toMatchObject({
      log: "legacy-log",
      steps: [{ id: "1", role: "agent", text: "legacy-step", tools: [] }],
    });

    // Bucket-only legacy run is imported on demand via getEvaluation.
    const imported = await getEvaluation(store, { repoId: 1 }, uncachedRun.id);
    expect(imported?.trials[0]?.log).toBe("bucket-only-log");
    expect((await listEvaluations(store, { repoId: 1 })).map((r) => r.id).sort()).toEqual(
      [migratedRun.id, uncachedRun.id].sort(),
    );
  } finally {
    await client.close();
  }
});
