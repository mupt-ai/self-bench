import { IMAGE_CONTEXTS } from "../../contracts/task.js";
import { SNAPSHOT_IN_CONTEXT } from "./contexts.js";

// Google's own builder images: nothing a build runs before the task's steps comes from Docker Hub.
const FETCHER = "gcr.io/cloud-builders/gcloud";
const DOCKER = "gcr.io/cloud-builders/docker";

export const AGENT_STEP = 2;
export const VERIFIER_STEP = 3;
export const BASE_STEP = 2;
export const BAKE_AGENT_STEP = 1;
export const BAKE_VERIFIER_STEP = 2;

/** Cloud Build substitutes `$NAME` in a build's strings; `$$` is a literal `$`. */
function literal(text: string): string {
  return text.replace(/\$/g, () => "$$");
}

function script(lines: readonly string[]) {
  return ["-c", literal(lines.join("\n"))];
}

export interface CloudBuildStep {
  readonly id: string;
  readonly name: string;
  readonly entrypoint: string;
  readonly args: readonly string[];
  readonly env?: readonly string[];
  readonly waitFor?: readonly string[];
  readonly timeout?: string;
}

function buildkitStep(buildkit: string): CloudBuildStep {
  return {
    id: "buildkit",
    name: DOCKER,
    entrypoint: "bash",
    args: script([
      `docker buildx create --name selfbench --driver docker-container --driver-opt image=${buildkit} --bootstrap`,
    ]),
    waitFor: ["-"],
  };
}

/** One task's dual build: fetch, start BuildKit, then each image (AGENT_STEP and VERIFIER_STEP). */
export function buildSteps(input: {
  readonly contexts: { readonly url: string; readonly sha256: string };
  readonly snapshot: { readonly url: string; readonly sha256: string };
  readonly images: { readonly agent: string; readonly verifier: string };
  readonly cache?: { readonly agent: string; readonly verifier: string };
  /** Another run's caches, read but never written (ImageBuild.cacheFrom). */
  readonly seed?: { readonly agent: string; readonly verifier: string };
  readonly buildkit: string;
  readonly seconds: number;
}): CloudBuildStep[] {
  const fetch = [
    "set -euo pipefail",
    'curl -fsSL --retry 5 -o /workspace/contexts.tar.gz "$CONTEXTS_URL"',
    'curl -fsSL --retry 5 -o /workspace/snapshot.tar.gz "$SNAPSHOT_URL"',
    'echo "$CONTEXTS_SHA256  /workspace/contexts.tar.gz" | sha256sum -c -',
    'echo "$SNAPSHOT_SHA256  /workspace/snapshot.tar.gz" | sha256sum -c -',
    "mkdir -p /workspace/task",
    "tar -xzf /workspace/contexts.tar.gz -C /workspace/task",
    ...IMAGE_CONTEXTS.map(
      ({ context }) =>
        `cp /workspace/snapshot.tar.gz /workspace/task/${context}/${SNAPSHOT_IN_CONTEXT}`,
    ),
  ];
  const image = (role: "agent" | "verifier", context: string) => {
    const cache = input.cache?.[role];
    const other = input.cache?.[role === "agent" ? "verifier" : "agent"];
    return [
      "set -euo pipefail",
      [
        "docker buildx build --builder selfbench --platform linux/amd64 --progress plain",
        ...(cache
          ? [
              `--cache-from type=registry,ref=${cache}`,
              ...(other ? [`--cache-from type=registry,ref=${other}`] : []),
              ...(input.seed
                ? [
                    `--cache-from type=registry,ref=${input.seed[role]}`,
                    `--cache-from type=registry,ref=${input.seed[role === "agent" ? "verifier" : "agent"]}`,
                  ]
                : []),
              `--cache-to type=registry,ref=${cache},mode=max,image-manifest=true,oci-mediatypes=true`,
            ]
          : []),
        `--output type=image,name=${input.images[role]},push-by-digest=true,name-canonical=true,push=true`,
        `--metadata-file /workspace/${role}.json /workspace/task/${context}`,
      ].join(" "),
      `grep -o '"containerimage.digest": *"sha256:[0-9a-f]*"' /workspace/${role}.json | grep -o 'sha256:[0-9a-f]*' > "$BUILDER_OUTPUT/output"`,
    ];
  };
  return [
    {
      id: "fetch",
      name: FETCHER,
      entrypoint: "bash",
      args: script(fetch),
      env: [
        `CONTEXTS_URL=${input.contexts.url}`,
        `CONTEXTS_SHA256=${input.contexts.sha256}`,
        `SNAPSHOT_URL=${input.snapshot.url}`,
        `SNAPSHOT_SHA256=${input.snapshot.sha256}`,
      ].map(literal),
    },
    buildkitStep(input.buildkit),
    ...IMAGE_CONTEXTS.map(({ role, context }) => ({
      id: role,
      name: DOCKER,
      entrypoint: "bash",
      args: script(image(role, context)),
      waitFor: ["fetch", "buildkit"],
      timeout: `${input.seconds}s`,
    })),
  ];
}

/**
 * Single shared base image build: fetches the tiny base Dockerfile + snapshot, bootstraps
 * BuildKit, and builds ONE image (`base`) reading candidate, shared-repo, and variant caches.
 */
export function baseBuildSteps(input: {
  readonly contexts: { readonly url: string; readonly sha256: string };
  readonly snapshot: { readonly url: string; readonly sha256: string };
  readonly image: string;
  readonly cacheFrom: readonly string[];
  readonly cacheTo: readonly string[];
  readonly buildkit: string;
  readonly seconds: number;
}) {
  const fetch = [
    "set -euo pipefail",
    'curl -fsSL --retry 5 -o /workspace/contexts.tar.gz "$CONTEXTS_URL"',
    'curl -fsSL --retry 5 -o /workspace/snapshot.tar.gz "$SNAPSHOT_URL"',
    'echo "$CONTEXTS_SHA256  /workspace/contexts.tar.gz" | sha256sum -c -',
    'echo "$SNAPSHOT_SHA256  /workspace/snapshot.tar.gz" | sha256sum -c -',
    "mkdir -p /workspace/base",
    "tar -xzf /workspace/contexts.tar.gz -C /workspace/base",
    `cp /workspace/snapshot.tar.gz /workspace/base/${SNAPSHOT_IN_CONTEXT}`,
  ];
  const build = [
    "set -euo pipefail",
    [
      "docker buildx build --builder selfbench --platform linux/amd64 --progress plain",
      ...input.cacheFrom.map((ref) => `--cache-from type=registry,ref=${ref}`),
      ...input.cacheTo.map(
        (ref) =>
          `--cache-to type=registry,ref=${ref},mode=max,image-manifest=true,oci-mediatypes=true`,
      ),
      `--output type=image,name=${input.image},push-by-digest=true,name-canonical=true,push=true`,
      "--metadata-file /workspace/base.json /workspace/base",
    ].join(" "),
    `grep -o '"containerimage.digest": *"sha256:[0-9a-f]*"' /workspace/base.json | grep -o 'sha256:[0-9a-f]*' > "$BUILDER_OUTPUT/output"`,
  ];
  return [
    {
      id: "fetch",
      name: FETCHER,
      entrypoint: "bash",
      args: script(fetch),
      env: [
        `CONTEXTS_URL=${input.contexts.url}`,
        `CONTEXTS_SHA256=${input.contexts.sha256}`,
        `SNAPSHOT_URL=${input.snapshot.url}`,
        `SNAPSHOT_SHA256=${input.snapshot.sha256}`,
      ].map(literal),
    },
    buildkitStep(input.buildkit),
    {
      id: "base",
      name: DOCKER,
      entrypoint: "bash",
      args: script(build),
      waitFor: ["fetch", "buildkit"],
      timeout: `${input.seconds}s`,
    },
  ];
}

/**
 * Thin final bake: fetches only the ~20 KB scripts/tests contexts (no repo snapshot, no BuildKit
 * container bootstrap, no layer cache push) and builds `agent` and `verifier` directly FROM the
 * already-verified base image.
 */
export function bakeSteps(input: {
  readonly contexts: { readonly url: string; readonly sha256: string };
  readonly images: { readonly agent: string; readonly verifier: string };
  readonly tag: string;
}) {
  const fetch = [
    "set -euo pipefail",
    'curl -fsSL --retry 5 -o /workspace/contexts.tar.gz "$CONTEXTS_URL"',
    'echo "$CONTEXTS_SHA256  /workspace/contexts.tar.gz" | sha256sum -c -',
    "mkdir -p /workspace/task",
    "tar -xzf /workspace/contexts.tar.gz -C /workspace/task",
  ];
  const bake = (role: "agent" | "verifier", context: string) => {
    const target = `${input.images[role]}:${input.tag}`;
    return [
      "set -euo pipefail",
      `docker build --platform linux/amd64 -t ${target} /workspace/task/${context}`,
      `docker push ${target}`,
      `docker inspect --format '{{index .RepoDigests 0}}' ${target} | cut -d@ -f2 > "$BUILDER_OUTPUT/output"`,
    ];
  };
  return [
    {
      id: "fetch",
      name: FETCHER,
      entrypoint: "bash",
      args: script(fetch),
      env: [`CONTEXTS_URL=${input.contexts.url}`, `CONTEXTS_SHA256=${input.contexts.sha256}`].map(
        literal,
      ),
    },
    ...IMAGE_CONTEXTS.map(({ role, context }) => ({
      id: role,
      name: DOCKER,
      entrypoint: "bash",
      args: script(bake(role, context)),
      waitFor: ["fetch"],
    })),
  ];
}
