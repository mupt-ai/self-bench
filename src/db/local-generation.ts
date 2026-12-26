import { and, eq, exists, gt, isNull, lte, or, sql } from "drizzle-orm";
import {
  type LocalAttempt,
  localOutputs,
  localTransferTimeout,
} from "../contracts/local-generation.js";
import { redactSecrets } from "../lib/redact.js";
import type { Database } from "./client.js";
import {
  apiKeys,
  localGenerationAttempts as attempts,
  generationBatches,
  orgMembers,
  repoRuns,
  localGenerationRuns as runs,
} from "./schema.js";

const WAIT = 15 * 60_000;
const LEASE = 20_000;
const EXECUTION = 12 * 60_000; // Ten-minute client timeout plus upload margin, from approval.

type Scope = { runId: string; orgId: number; repoId: number; owner: number };
type Claim = { id: string; lease: string; key: number };

export function localGenerationStore(db: Database, now = () => new Date()) {
  const member = exists(
    db
      .select({ one: sql`1` })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, runs.orgId), eq(orgMembers.userId, runs.owner))),
  );
  const attached = exists(
    db
      .select({ one: sql`1` })
      .from(repoRuns)
      .where(
        and(
          eq(repoRuns.repoId, runs.repoId),
          eq(repoRuns.runId, runs.runId),
          eq(repoRuns.attachedBy, runs.owner),
        ),
      ),
  );
  // Operator cancellations and terminal workflow transitions must stop the device, too.
  const running = exists(
    db
      .select({ one: sql`1` })
      .from(generationBatches)
      .where(
        and(
          eq(generationBatches.runId, runs.runId),
          sql`${generationBatches.state}->>'phase' in ('preparing', 'discovering', 'authoring', 'exporting')`,
        ),
      ),
  );
  const active = (scope: Scope) =>
    and(
      eq(runs.runId, scope.runId),
      eq(runs.orgId, scope.orgId),
      eq(runs.repoId, scope.repoId),
      eq(runs.owner, scope.owner),
      isNull(runs.revokedAt),
      member,
      attached,
      running,
    );
  const authorized = (scope: Scope) =>
    exists(db.select({ one: sql`1` }).from(runs).where(active(scope)));
  const validKey = (scope: Scope, id: number | typeof attempts.keyId) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(apiKeys)
        .where(
          and(
            eq(apiKeys.id, id),
            eq(apiKeys.userId, scope.owner),
            isNull(apiKeys.revokedAt),
            eq(apiKeys.scope, "write"),
            eq(apiKeys.subscriptions, true),
          ),
        ),
    );
  const live = (scope: Scope, instant: Date) =>
    and(
      eq(attempts.runId, scope.runId),
      gt(attempts.deadline, instant),
      gt(attempts.workerUntil, instant),
      authorized(scope),
      sql`${attempts.job} is not null`,
    );
  return {
    async register(scope: Scope) {
      await db.insert(runs).values(scope);
    },
    async owner(runId: string, repoId: number) {
      const [row] = await db
        .select({ owner: runs.owner })
        .from(runs)
        .where(and(eq(runs.runId, runId), eq(runs.repoId, repoId)));
      return row?.owner;
    },
    async active(scope: Scope) {
      const [row] = await db.select({ id: runs.runId }).from(runs).where(active(scope));
      return row !== undefined;
    },
    async revoke(scope: Scope) {
      await db.update(runs).set({ revokedAt: now() }).where(active(scope));
      const [revoked] = await db
        .select({ id: runs.runId })
        .from(runs)
        .where(
          and(
            eq(runs.runId, scope.runId),
            eq(runs.orgId, scope.orgId),
            eq(runs.repoId, scope.repoId),
            eq(runs.owner, scope.owner),
          ),
        );
      if (revoked) await db.delete(attempts).where(eq(attempts.runId, revoked.id));
    },
    async enqueue(scope: Scope, job: LocalAttempt) {
      // A completed result belongs to its polling worker even after the submission
      // deadline. Only reclaim abandoned rows; active workers discard their own.
      await db.delete(attempts).where(lte(attempts.workerUntil, now()));
      await db.insert(attempts).values({
        id: job.id,
        runId: scope.runId,
        job,
        workerUntil: new Date(+now() + 30_000),
        deadline: new Date(+now() + WAIT),
      });
    },
    async next(scope: Scope, key: number) {
      const [row] = await db
        .select({ job: attempts.job })
        .from(attempts)
        .where(and(live(scope, now()), isNull(attempts.lease), validKey(scope, key)))
        .orderBy(attempts.deadline, attempts.id)
        .limit(1);
      return row?.job;
    },
    async claim(scope: Scope, { id, lease, key }: Claim) {
      const instant = now();
      const [claimed] = await db
        .update(attempts)
        .set({
          lease,
          keyId: key,
          leaseUntil: new Date(+instant + LEASE),
          deadline: new Date(+instant + EXECUTION),
        })
        .where(
          and(
            live(scope, instant),
            eq(attempts.id, id),
            isNull(attempts.lease),
            validKey(scope, key),
          ),
        )
        .returning({ id: attempts.id });
      return claimed !== undefined;
    },
    async report(
      scope: Scope,
      { id, lease, key }: Claim,
      result?: Record<string, unknown>,
      uploading = false,
    ) {
      const instant = now();
      const leaseMatch = and(
        live(scope, instant),
        eq(attempts.id, id),
        eq(attempts.lease, lease),
        eq(attempts.keyId, key),
        gt(attempts.leaseUntil, instant),
        validKey(scope, key),
      );
      if (result) {
        const [row] = await db.select({ job: attempts.job }).from(attempts).where(leaseMatch);
        if (
          !row?.job ||
          !localOutputs[row.job.stage].safeParse(result).success ||
          Object.values(result).some(
            (value) =>
              typeof value === "string" && (value.includes("\0") || value !== redactSecrets(value)),
          )
        )
          return false;
      }
      // A delayed heartbeat cannot shorten the lease granted for an upload.
      const until = new Date(+instant + LEASE + (uploading ? localTransferTimeout : 0));
      const [row] = await db
        .update(attempts)
        .set(
          result
            ? { result, job: null }
            : {
                leaseUntil: sql`greatest(${attempts.leaseUntil}, ${until.toISOString()}::timestamptz)`,
              },
        )
        .where(leaseMatch)
        .returning({ id: attempts.id });
      return row !== undefined;
    },
    async outcome(scope: Scope, id: string) {
      // A crashed activity must stop accepting work well before Temporal retries it.
      const [row] = await db
        .update(attempts)
        .set({ workerUntil: new Date(+now() + 30_000) })
        .where(
          and(
            eq(attempts.id, id),
            eq(attempts.runId, scope.runId),
            gt(attempts.workerUntil, now()),
            authorized(scope),
            or(isNull(attempts.keyId), validKey(scope, attempts.keyId)),
          ),
        )
        .returning({
          result: attempts.result,
          deadline: attempts.deadline,
          leaseUntil: attempts.leaseUntil,
        });
      if (!row) return { kind: "revoked" } as const;
      if (row.result !== null) return { kind: "done", result: row.result } as const;
      if (+(row.leaseUntil ?? row.deadline) <= +now() || +row.deadline <= +now())
        return { kind: "offline" } as const;
      return { kind: "waiting" } as const;
    },
    async discard(id: string) {
      await db.delete(attempts).where(eq(attempts.id, id));
    },
  };
}

export type LocalGenerationStore = ReturnType<typeof localGenerationStore>;

export function localGenerationOptions(db: Database) {
  return {
    local: localGenerationStore(db),
    allowLocal: process.env.SELFBENCH_LOCAL_GENERATION === "true",
  };
}
