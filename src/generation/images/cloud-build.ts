import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { TaskImageBuilderConfig } from "../../contracts/config/task-images.js";
import type { ArtifactRef } from "../../contracts/index.js";
import { sha256 } from "../../lib/hash.js";
import { runCommand } from "../../lib/process.js";
import { tail } from "../../lib/util.js";
import {
  type CloudBuildApi,
  type FinishedBuild,
  googleCloudBuild,
} from "../../registry/cloud-build-api.js";
import type { TaskImageBackend } from "./builder.js";
import {
  AGENT_STEP,
  BAKE_AGENT_STEP,
  BAKE_VERIFIER_STEP,
  BASE_STEP,
  bakeSteps,
  baseBuildSteps,
  buildSteps,
  VERIFIER_STEP,
} from "./cloud-build-steps.js";
import {
  buildSeconds,
  mirrorContexts,
  packContexts,
  rewriteBakeDockerfiles,
  stageBaseContext,
} from "./contexts.js";
import { candidateBaseImageName, candidateImageNames } from "./registry.js";

export { buildSteps };

type CloudBuildConfig = Extract<TaskImageBuilderConfig, { kind: "cloud-build" }>;

const BUILDKIT = "moby/buildkit:v0.17.0";
/** A signed link outlives any wait for a build to start. */
const LINK_TTL_MS = 6 * 60 * 60_000;
/** Allows for the fetch and BuildKit's start ahead of the task's own build limit. */
const OVERHEAD_SECONDS = 30 * 60;
/** Pulling the base image and pushing thin agent/verifier layers on Cloud Build. */
const BAKE_TIMEOUT = "1200s";

/**
 * Builds task images on Google Cloud Build, as the build's own service account (it may only push
 * task and cache images and read the Docker Hub mirror): the task's setup steps are code from the
 * repository under test, so they never run with the worker's identity.
 */
export function cloudBuild(
  repository: string,
  config: CloudBuildConfig,
  api: CloudBuildApi | undefined = undefined,
): TaskImageBackend {
  const cloud = api ?? googleCloudBuild(config);
  const buildkit = config.mirror ? `${config.mirror}/${BUILDKIT}` : BUILDKIT;

  async function uploadContexts(
    store: ArtifactStore,
    prefix: string,
    archive: string,
    tag: string,
  ) {
    const bytes = await readFile(archive);
    const key = `${prefix}/${tag}-${sha256(bytes).slice(0, 16)}.tar.gz`;
    const existing = await store.stat(key);
    return existing
      ? { ...existing, contentType: "application/gzip" }
      : await store.put(key, bytes, "application/gzip");
  }

  async function signedLink(store: ArtifactStore, ref: ArtifactRef): Promise<string> {
    const url = await store.signedReadUrl?.(ref, LINK_TTL_MS);
    if (!url) throw new Error("Cloud Build needs an artifact store that signs read links");
    return url;
  }

  return {
    async build(task, store, build, signal) {
      await mirrorContexts(task.directory, config.mirror);
      const archive = join(task.root, "contexts.tar.gz");
      await packContexts(task.directory, archive, signal);
      const contexts = await uploadContexts(store, build.prefix, archive, "image-contexts");
      const names = candidateImageNames(build.runId, build.candidateId);
      const seconds = await buildSeconds(task.directory);
      const steps = buildSteps({
        contexts: { url: await signedLink(store, contexts), sha256: contexts.sha256 },
        snapshot: { url: await signedLink(store, build.snapshot), sha256: build.snapshot.sha256 },
        images: {
          agent: `${repository}/${names.agent}`,
          verifier: `${repository}/${names.verifier}`,
        },
        ...(config.cache
          ? {
              cache: {
                agent: `${config.cache}/${names.agent}:cache`,
                verifier: `${config.cache}/${names.verifier}:cache`,
              },
              ...(build.cacheFrom
                ? { seed: seedCache(config.cache, build.cacheFrom, build.candidateId) }
                : {}),
            }
          : {}),
        buildkit,
        seconds,
      });
      const finished = await cloud.run(
        { steps, timeout: `${seconds + OVERHEAD_SECONDS}s`, tags: ["selfbench-task-images"] },
        signal,
      );
      if (finished.status === "SUCCESS") {
        return {
          images: {
            agent: `${repository}/${names.agent}@${stepDigest(finished, AGENT_STEP)}`,
            verifier: `${repository}/${names.verifier}@${stepDigest(finished, VERIFIER_STEP)}`,
          },
        };
      }
      const failure = await authoredStepFailure(
        cloud,
        finished,
        { [AGENT_STEP]: "agent", [VERIFIER_STEP]: "verifier" },
        seconds,
      );
      if (failure) return { failure };
      throw buildError(finished);
    },

    async buildBase(task, store, build, signal) {
      const baseDir = join(task.root, "base-context");
      await stageBaseContext(task.directory, baseDir, config.mirror);
      const archive = join(task.root, "base-contexts.tar.gz");
      await runCommand("tar", ["-czf", archive, "-C", baseDir, ...(await readdir(baseDir))], {
        signal,
      });
      const contexts = await uploadContexts(store, build.prefix, archive, "base-context");
      const baseName = candidateBaseImageName(build.runId, build.candidateId);
      const seconds = await buildSeconds(task.directory);
      const cache = config.cache ? baseCaches(config.cache, build) : { from: [], to: [] };
      const steps = baseBuildSteps({
        contexts: { url: await signedLink(store, contexts), sha256: contexts.sha256 },
        snapshot: { url: await signedLink(store, build.snapshot), sha256: build.snapshot.sha256 },
        image: `${repository}/${baseName}`,
        cacheFrom: cache.from,
        cacheTo: cache.to,
        buildkit,
        seconds,
      });
      const finished = await cloud.run(
        { steps, timeout: `${seconds + OVERHEAD_SECONDS}s`, tags: ["selfbench-task-base"] },
        signal,
      );
      if (finished.status === "SUCCESS") {
        return { image: `${repository}/${baseName}@${stepDigest(finished, BASE_STEP)}` };
      }
      const failure = await authoredStepFailure(cloud, finished, { [BASE_STEP]: "base" }, seconds);
      if (failure) return { failure };
      throw buildError(finished);
    },

    async bakeImages(task, store, bake, signal) {
      await rewriteBakeDockerfiles(task.directory, bake.baseImage);
      const archive = join(task.root, "bake-contexts.tar.gz");
      await packContexts(task.directory, archive, signal);
      const contexts = await uploadContexts(store, bake.prefix, archive, "bake-contexts");
      const names = candidateImageNames(bake.runId, bake.candidateId);
      const tag = `bake-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
      const steps = bakeSteps({
        contexts: { url: await signedLink(store, contexts), sha256: contexts.sha256 },
        images: {
          agent: `${repository}/${names.agent}`,
          verifier: `${repository}/${names.verifier}`,
        },
        tag,
      });
      const finished = await cloud.run(
        { steps, timeout: BAKE_TIMEOUT, tags: ["selfbench-task-bake"] },
        signal,
      );
      if (finished.status === "SUCCESS") {
        return {
          agent: `${repository}/${names.agent}@${stepDigest(finished, BAKE_AGENT_STEP)}`,
          verifier: `${repository}/${names.verifier}@${stepDigest(finished, BAKE_VERIFIER_STEP)}`,
        };
      }
      throw buildError(finished);
    },
  };
}

/** The caches another run of the candidate wrote, for a build that reads them too. */
function seedCache(cache: string, runId: string, candidateId: string) {
  const names = candidateImageNames(runId, candidateId);
  return { agent: `${cache}/${names.agent}:cache`, verifier: `${cache}/${names.verifier}:cache` };
}

/** Candidate, variant-seed, and tenant-scoped shared repository caches for one base build. */
function baseCaches(
  cache: string,
  build: { runId: string; candidateId: string; cacheFrom?: string; sharedCacheKey?: string },
): { from: string[]; to: string[] } {
  const own = `${cache}/${candidateBaseImageName(build.runId, build.candidateId)}:cache`;
  const shared = build.sharedCacheKey
    ? `${cache}/shared/${build.sharedCacheKey}/base:cache`
    : undefined;
  const seed = build.cacheFrom
    ? [
        `${cache}/${candidateBaseImageName(build.cacheFrom, build.candidateId)}:cache`,
        // Variants of older tasks built before shared base images still find their agent cache.
        `${cache}/${candidateImageNames(build.cacheFrom, build.candidateId).agent}:cache`,
      ]
    : [];
  const from = [own, ...(shared ? [shared] : []), ...seed];
  const to = [own, ...(shared ? [shared] : [])];
  return { from, to };
}

function stepDigest(finished: FinishedBuild, index: number): string {
  const output = Buffer.from(finished.results?.buildStepOutputs?.[index] ?? "", "base64")
    .toString("utf8")
    .trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(output))
    throw new Error(`Cloud Build ${finished.id} returned no digest for step ${index}`);
  return output;
}

async function authoredStepFailure(
  cloud: CloudBuildApi,
  finished: FinishedBuild,
  roles: Readonly<Record<number, string>>,
  seconds: number,
): Promise<string | undefined> {
  const failed = finished.steps?.findIndex((step) =>
    ["FAILURE", "TIMEOUT"].includes(step.status ?? ""),
  );
  const role = failed === undefined || failed < 0 ? undefined : roles[failed];
  const step = failed === undefined || failed < 0 ? undefined : finished.steps?.[failed];
  if (!["FAILURE", "TIMEOUT"].includes(finished.status) || !role || !step) return undefined;
  const log = stepLog(await cloud.log(finished.id), step.id ?? role);
  if (step.status === "TIMEOUT")
    return `The ${role} image build exceeded its ${seconds}-second limit.\n\n${log}`;
  if (authoredFailure(log)) return `--- ${role} image build ---\n${log}`;
  return undefined;
}

function buildError(finished: FinishedBuild): Error {
  return new Error(
    `Cloud Build ${finished.id} ended ${finished.status}${finished.statusDetail ? `: ${finished.statusDetail}` : ""}`,
  );
}

/** A Dockerfile step of the task's own failed, or its base image does not exist: the author's. */
function authoredFailure(log: string): boolean {
  return /did not complete successfully: exit code|manifest unknown|name unknown/i.test(log);
}

/** One step's lines of a build log (`Step #2 - "agent": …`), without the prefix, at most ~12 KB. */
export function stepLog(log: string, id: string): string {
  const prefix = new RegExp(`^Step #\\d+ - "${id}": ?`);
  const lines = log
    .split("\n")
    .filter((line) => prefix.test(line))
    .map((line) => line.replace(prefix, ""));
  return tail(lines.join("\n").trim(), 12_000);
}
