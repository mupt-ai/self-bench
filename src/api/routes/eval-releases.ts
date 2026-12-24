import type { ArtifactStore } from "../../artifacts/index.js";
import { buildCommit } from "../../contracts/config/build-metadata.js";
import { EVAL_OWNER } from "../../contracts/evals.js";
import type { Database } from "../../db/client.js";
import type { ReleaseStore } from "../../db/releases.js";
import { type ConnectedRepo, isGitHubRepo, type RepoStore } from "../../db/repos.js";
import { readModelSummaries } from "../../evaluation/summaries/model-summary.js";
import { catalogVersion } from "../../gateway/catalog.js";
import { track } from "../../lib/telemetry/posthog.js";
import { BENCHMARKS } from "../../public/paths.js";
import { releaseHash } from "../../public/release-build.js";
import { releaseInputs } from "../../public/release-sources.js";
import {
  buildRequested,
  createLineRoutes,
  isReply,
  type LineKind,
  type LineRoutesOptions,
  publisherOf,
} from "./release-line.js";

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]{0,79}";
/** `[org, slug, section?]`: a custom benchmark is a repo `evals/<slug>`. */
const route = new RegExp(
  `^/api/orgs/([A-Za-z0-9_.-]+)/repos/${EVAL_OWNER}/(${NAME})/releases(?:/(preview|unpublish))?$`,
);

export interface EvalReleaseRoutesOptions extends LineRoutesOptions {
  readonly db: Database;
  readonly artifacts: ArtifactStore;
  readonly repos: RepoStore;
  readonly releases: ReleaseStore;
  /** Told the paths whose public pages a release or withdrawal changed. */
  readonly onPublicChange?: (paths: string[]) => void;
}

/**
 * A custom benchmark's releases: a public benchmark's (benchmark-releases.ts), over the tasks the
 * workspace built and its runs. Its page is selfbench.dev's /evals/<workspace>/<name>, beside the
 * registry's benchmarks, and each workspace's release of it is its own line.
 */
export function createEvalReleaseRoutes(options: EvalReleaseRoutesOptions) {
  const kind: LineKind<ConnectedRepo> = {
    route,
    notFound: "Custom benchmark not found",
    async find(tenant, slug) {
      const repo = await options.repos.find(tenant.id, `${EVAL_OWNER}/${slug}`);
      return repo && !isGitHubRepo(repo) ? repo : undefined;
    },
    lineOf: (tenant, repo) => ({ orgId: tenant.id, evalRepoId: repo.id }),
    async gather(tenant, repo, rows) {
      const [inputs, { report }] = await Promise.all([
        releaseInputs(options.db, options.artifacts, { repoId: repo.id, orgId: tenant.id }, rows),
        readModelSummaries(options.artifacts, { repoId: repo.id }),
      ]);
      return { inputs, ...(report ? { report } : {}) };
    },
    async build({ tenant, subject: repo, body, gathered }) {
      // The workspace's name leads the benchmark's, as a repository's owner does.
      const name = `${tenant.login}/${repo.fullName.slice(EVAL_OWNER.length + 1)}`;
      const built = buildRequested(gathered, body, {
        repository: { id: repo.id, fullName: name },
        publisher: { login: tenant.login, kind: tenant.kind },
      });
      if (isReply(built)) return built;
      return {
        fullName: name,
        hash: releaseHash(built),
        payload: {
          ...built.payload,
          benchmark: { ref: "custom" },
          publisher: publisherOf(tenant),
        },
        detail: { ...built.detail, provenance: { selfbenchBuild: buildCommit, catalogVersion } },
      };
    },
    changed(tenant, row, user, released) {
      const page = `/${BENCHMARKS}/${row.fullName}`;
      options.onPublicChange?.([`/${BENCHMARKS}`, page, `${page}/${row.publisherLogin}`]);
      if (released)
        track(user, "custom benchmark release published", { name: row.fullName }, tenant);
    },
  };
  return createLineRoutes(options, kind);
}
export type EvalReleaseRoutes = ReturnType<typeof createEvalReleaseRoutes>;
