import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { TaskImageConfig } from "../../contracts/config/task-images.js";
import type { ArtifactRef, TaskImages } from "../../contracts/index.js";
import type { runCommand } from "../../lib/process.js";
import type { CloudBuildApi } from "../../registry/cloud-build-api.js";
import { createOciRegistryClient, type OciRegistryClient } from "../../registry/index.js";
import { unpackTask } from "../../sandbox/remote-gate.js";
import { cloudBuild } from "./cloud-build.js";
import { dockerBuild } from "./docker.js";

/** One compile attempt's images to build. */
export interface ImageBuild {
  readonly runId: string;
  readonly candidateId: string;
  /**
   * Another run of the same candidate whose layer cache the build reads too: a variant's, whose
   * Dockerfile is its task's plus its own steps, reads its task's, so only those steps build.
   */
  readonly cacheFrom?: string;
  /** Tenant-scoped shared repository cache key so candidates in the same repo reuse base layers. */
  readonly sharedCacheKey?: string;
  /** The compiled task without its repository snapshot (gate-task.tar.gz). */
  readonly gate: ArtifactRef;
  /** The snapshot both contexts copy as repo.tar.gz. */
  readonly snapshot: ArtifactRef;
  /** The attempt's artifact folder, for what the build needs stored. */
  readonly prefix: string;
}

/** Baking the final `agent` and `verifier` pair directly on top of a verified base image. */
interface ImageBake {
  readonly runId: string;
  readonly candidateId: string;
  /** Digest-pinned base image built by `buildBase`. */
  readonly baseImage: string;
  /** The compiled gate task holding smoke.sh, services.sh, run-tests.sh, and held-out tests. */
  readonly gate: ArtifactRef;
  /** Artifact folder for storing the small bake context archive. */
  readonly prefix: string;
}

/** The images by digest, or why the task's own Dockerfile steps failed (the author's to fix). */
type ImageBuildResult = { readonly images: TaskImages } | { readonly failure: string };

/** One shared verification base image by digest, or why the author's Dockerfile failed. */
type BaseImageBuildResult = { readonly image: string } | { readonly failure: string };

/**
 * Builds task images into the task image repository:
 * - `build`: builds both `agent` and `verifier` images directly (used by task image rebuilds).
 * - `buildBase`: builds one shared verification base image from `Dockerfile.base` + snapshot.
 * - `bakeImages`: bakes final `agent` and `verifier` images `FROM` a verified base image.
 * Infrastructure trouble throws, so Temporal retries instead of charging the author.
 */
export interface TaskImageBuilder {
  build(store: ArtifactStore, build: ImageBuild, signal: AbortSignal): Promise<ImageBuildResult>;
  buildBase?(
    store: ArtifactStore,
    build: ImageBuild,
    signal: AbortSignal,
  ): Promise<BaseImageBuildResult>;
  bakeImages?(store: ArtifactStore, bake: ImageBake, signal: AbortSignal): Promise<TaskImages>;
}

/** Unpacked task folder handed to a backend builder implementation. */
interface UnpackedTask {
  readonly directory: string;
  readonly root: string;
}

/** Backend implementation of all three image build modes over an unpacked gate task. */
export interface TaskImageBackend {
  build(
    task: UnpackedTask,
    store: ArtifactStore,
    build: ImageBuild,
    signal: AbortSignal,
  ): Promise<ImageBuildResult>;
  buildBase(
    task: UnpackedTask,
    store: ArtifactStore,
    build: ImageBuild,
    signal: AbortSignal,
  ): Promise<BaseImageBuildResult>;
  bakeImages(
    task: UnpackedTask,
    store: ArtifactStore,
    bake: ImageBake,
    signal: AbortSignal,
  ): Promise<TaskImages>;
}

async function withUnpackedGate<T>(
  store: ArtifactStore,
  gate: ArtifactRef,
  signal: AbortSignal,
  action: (task: UnpackedTask) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "selfbench-images-"));
  try {
    const directory = await unpackTask(store, gate, root, signal);
    return await action({ directory, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The deployment's builder; none when it builds no task images (Harbor builds Dockerfiles). */
export function taskImageBuilder(
  config: TaskImageConfig | undefined,
  /** Stand-ins for Cloud Build's API, local `docker`, and OCI registry client in tests. */
  using: {
    readonly cloud?: CloudBuildApi;
    readonly command?: typeof runCommand;
    readonly registry?: Pick<OciRegistryClient, "host" | "dockerCredentials" | "ensureRepository">;
  } = {},
): TaskImageBuilder | undefined {
  const builder = config?.builder;
  if (!config || !builder) return undefined;
  const backend =
    builder.kind === "cloud-build"
      ? cloudBuild(config.repository, builder, using.cloud)
      : dockerBuild(
          config.repository,
          using.command,
          using.registry ?? createOciRegistryClient(config),
        );
  return {
    build: (store, build, signal) =>
      withUnpackedGate(store, build.gate, signal, (task) =>
        backend.build(task, store, build, signal),
      ),
    buildBase: (store, build, signal) =>
      withUnpackedGate(store, build.gate, signal, (task) =>
        backend.buildBase(task, store, build, signal),
      ),
    bakeImages: (store, bake, signal) =>
      withUnpackedGate(store, bake.gate, signal, (task) =>
        backend.bakeImages(task, store, bake, signal),
      ),
  };
}
