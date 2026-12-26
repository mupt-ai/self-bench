import { and, desc, eq, sql } from "drizzle-orm";
import { EVAL_OWNER, type EvalPurpose } from "../contracts/evals.js";
import {
  isListed,
  LIST_FLAGS,
  type RepoList,
  type RepoListFlags,
} from "../contracts/repo-lists.js";
import { sha256 } from "../lib/hash.js";
import type { Database } from "./client.js";
import { repos, users } from "./schema.js";

/**
 * A repository connected to a tenant, or an eval (kind "eval"): an org's own collection of
 * workspace scenarios, with no GitHub repository and so no GitHub id (contracts/evals.ts).
 */
export interface ConnectedRepo extends RepoListFlags {
  readonly id: number;
  readonly orgId: number;
  readonly kind: "github" | "eval";
  readonly evalPurpose?: EvalPurpose;
  /** Null for an eval. */
  readonly githubId: number | null;
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly private: boolean;
  /** Keep building tasks as pull requests merge; off means on demand only. */
  readonly continuous: boolean;
  /** How long a solver's agent may work on each task (trialTimeouts). */
  readonly connectedBy: { readonly id: number; readonly login: string };
  readonly connectedAt: string;
}

/** A connected GitHub repository, which has a GitHub id. */
export type GitHubRepo = ConnectedRepo & { readonly kind: "github"; readonly githubId: number };

export function isGitHubRepo(repo: ConnectedRepo): repo is GitHubRepo {
  return repo.kind === "github" && repo.githubId !== null;
}

/** The internal eval name is stable across source repo renames and reconnects. */
export function docsDatasetName(orgId: number, githubId: number): string {
  return `${EVAL_OWNER}/docs-${sha256(`${orgId}:${githubId}`).slice(0, 20)}`;
}

/** A GitHub repository listed under Code Generation, which is what a group gathers. */
export function isPrBenchmark(repo: ConnectedRepo): repo is GitHubRepo {
  return isGitHubRepo(repo) && repo.prBenchmark;
}

/** A GitHub repository listed under Code Review, whatever other lists hold it. */
export function isCodeReview(repo: ConnectedRepo): repo is GitHubRepo {
  return isGitHubRepo(repo) && repo.codeReview;
}

interface ConnectRepoInput {
  readonly orgId: number;
  readonly githubId: number;
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly private: boolean;
  readonly connectedBy: number;
  /** The list the repository joins, Code Generation by default; a new row is in this one only. */
  readonly list?: RepoList;
}

export interface RepoStore {
  /** Connected repos for one tenant, most recently connected first. */
  list(orgId: number): Promise<ConnectedRepo[]>;
  find(orgId: number, fullName: string): Promise<ConnectedRepo | undefined>;
  /**
   * Connects a repo to one list, or refreshes the existing row when the GitHub id is already
   * connected and adds it to that list, keeping the others.
   */
  connect(input: ConnectRepoInput): Promise<ConnectedRepo>;
  /** Creates an eval named `evals/<slug>`; undefined when the org already has one by that name. */
  createEval(input: {
    readonly orgId: number;
    readonly slug: string;
    readonly createdBy: number;
    readonly docsEval?: boolean;
  }): Promise<ConnectedRepo | undefined>;
  /**
   * Takes a repository off one list, removing its row (and so its tasks) once no list holds it.
   * An eval is on no list, so it is always removed. True when the repository was on that list.
   */
  disconnect(orgId: number, fullName: string, list?: RepoList): Promise<boolean>;
  /** Undefined when the repo is not connected to this tenant. */
  update(
    orgId: number,
    fullName: string,
    settings: {
      continuous?: boolean | undefined;
    },
  ): Promise<ConnectedRepo | undefined>;
}

export function createRepoStore(db: Database, options: { now?: () => Date } = {}): RepoStore {
  const now = options.now ?? (() => new Date());
  const select = () =>
    db
      .select({ repo: repos, login: users.login })
      .from(repos)
      .innerJoin(users, eq(users.id, repos.connectedBy));
  const byName = (orgId: number, fullName: string) =>
    and(eq(repos.orgId, orgId), eq(sql`lower(${repos.fullName})`, fullName.toLowerCase()));
  const markDocsEval = (writer: Database, orgId: number, fullName: string) =>
    writer
      .update(repos)
      .set({ docsEval: true })
      .where(and(byName(orgId, fullName), eq(repos.kind, "eval"), eq(repos.docsEval, false)));
  const one = async (id: number): Promise<ConnectedRepo> => {
    const [row] = await select().where(eq(repos.id, id));
    if (!row) throw new Error(`repo ${id} vanished`);
    return repoFrom(row);
  };
  return {
    async list(orgId) {
      const rows = await select()
        .where(eq(repos.orgId, orgId))
        .orderBy(desc(repos.connectedAt), desc(repos.id));
      return rows.map(repoFrom);
    },
    async find(orgId, fullName) {
      const [row] = await select().where(byName(orgId, fullName));
      return row ? repoFrom(row) : undefined;
    },
    async connect({ list = "pr-benchmarks", ...input }) {
      const joins = { [LIST_FLAGS[list]]: true };
      const id = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(repos)
          .values({ ...input, prBenchmark: false, ...joins, connectedAt: now() })
          .onConflictDoUpdate({
            target: [repos.orgId, repos.githubId],
            set: {
              fullName: input.fullName,
              defaultBranch: input.defaultBranch,
              private: input.private,
              ...joins,
            },
          })
          .returning({ id: repos.id });
        if (!row) throw new Error("repo connect returned no row");
        if (list === "docs-checks") {
          // A legacy source may have been disconnected when the migration ran. Its stable
          // dataset name lets us classify it on reconnect without dropping any tasks.
          await markDocsEval(tx, input.orgId, docsDatasetName(input.orgId, input.githubId));
        }
        return row.id;
      });
      return one(id);
    },
    async createEval(input) {
      // Lookups go by name across both kinds, so no row of either kind may already hold it.
      const fullName = `${EVAL_OWNER}/${input.slug}`;
      const [taken] = await select().where(byName(input.orgId, fullName));
      if (!taken) {
        const [row] = await db
          .insert(repos)
          .values({
            orgId: input.orgId,
            kind: "eval",
            githubId: null,
            fullName,
            docsEval: input.docsEval ?? false,
            defaultBranch: "",
            // An eval has no GitHub repository to be public: it is released as a benchmark is.
            private: true,
            connectedBy: input.createdBy,
            connectedAt: now(),
          })
          .onConflictDoNothing()
          .returning({ id: repos.id });
        if (row) return one(row.id);
      }
      // The name may already hold an unmarked legacy row, including after a concurrent insert.
      if (input.docsEval) await markDocsEval(db, input.orgId, fullName);
      return undefined;
    },
    async disconnect(orgId, fullName, list = "pr-benchmarks") {
      const flag = LIST_FLAGS[list];
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select({ id: repos.id, kind: repos.kind, githubId: repos.githubId, on: repos[flag] })
          .from(repos)
          .where(byName(orgId, fullName))
          .for("update");
        if (!row) return false;
        if (row.kind === "eval") {
          await tx.delete(repos).where(eq(repos.id, row.id));
          return true;
        }
        if (!row.on) return false;
        // A legacy eval can be used by the web or CLI without going through createEval.
        // Remember that link before disconnecting removes the evidence of its purpose.
        if (list === "docs-checks" && row.githubId !== null)
          await markDocsEval(tx, orgId, docsDatasetName(orgId, row.githubId));
        const [left] = await tx
          .update(repos)
          .set({ [flag]: false })
          .where(eq(repos.id, row.id))
          .returning({
            prBenchmark: repos.prBenchmark,
            docsCheck: repos.docsCheck,
            codeReview: repos.codeReview,
          });
        if (left && !isListed(left)) await tx.delete(repos).where(eq(repos.id, row.id));
        return true;
      });
    },
    async update(orgId, fullName, settings) {
      const [row] = await db
        .update(repos)
        .set(settings)
        .where(byName(orgId, fullName))
        .returning({ id: repos.id });
      return row ? one(row.id) : undefined;
    },
  };
}

function repoFrom(row: { repo: typeof repos.$inferSelect; login: string }): ConnectedRepo {
  return {
    id: row.repo.id,
    orgId: row.repo.orgId,
    kind: row.repo.kind,
    ...(row.repo.kind === "eval" && {
      evalPurpose: row.repo.docsEval ? "documentation-review" : "custom",
    }),
    githubId: row.repo.githubId,
    fullName: row.repo.fullName,
    defaultBranch: row.repo.defaultBranch,
    private: row.repo.private,
    continuous: row.repo.continuous,
    prBenchmark: row.repo.prBenchmark,
    docsCheck: row.repo.docsCheck,
    codeReview: row.repo.codeReview,
    connectedBy: { id: row.repo.connectedBy, login: row.login },
    connectedAt: row.repo.connectedAt.toISOString(),
  };
}
