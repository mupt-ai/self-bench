import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../../src/artifacts/local.js";
import { taskImageBuilder } from "../../src/generation/images/builder.js";
import {
  candidateBaseImageName,
  candidateImageNames,
  discardCandidateImages,
} from "../../src/generation/images/registry.js";
import type { runCommand } from "../../src/lib/process.js";
import type { RegistryAccess } from "../../src/registry/artifact-registry.js";
import type { CloudBuildApi, FinishedBuild } from "../../src/registry/cloud-build-api.js";
import { gzippedTar, tarEntries } from "../support/tar.js";

const REPOSITORY = "us-central1-docker.pkg.dev/p/selfbench-tasks";
const MIRROR = "us-central1-docker.pkg.dev/p/dockerhub";
const CACHE = "us-central1-docker.pkg.dev/p/selfbench-task-cache";
const NODE = `node:22@sha256:${"1".repeat(64)}`;
const cloudConfig = {
  kind: "cloud-build" as const,
  project: "p",
  region: "us-central1",
  serviceAccount: "builder@p.iam.gserviceaccount.com",
  logsBucket: "p-task-builds",
  cache: CACHE,
  mirror: MIRROR,
};
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const digest = (fill: string) => `sha256:${fill.repeat(64)}`;
const output = (text: string) => Buffer.from(text).toString("base64");

async function attempt() {
  const root = await mkdtemp(join(tmpdir(), "selfbench-base-bake-"));
  roots.push(root);
  const local = new LocalArtifactStore(root);
  const store = Object.assign(local, {
    signedReadUrl: async (ref: { uri: string }) =>
      `https://signed.test/${ref.uri.split("/").pop()}`,
  });
  const prefix = "runs/run-1/verify/cand/authoring-round-1/compile/attempt-1";
  const gate = await store.put(
    `${prefix}/gate-task.tar.gz`,
    await gzippedTar({
      "harbor-task/task.toml": "[environment]\nbuild_timeout_sec = 900.0\n",
      "harbor-task/environment/Dockerfile": `FROM ${NODE}\nCOPY repo.tar.gz /tmp/repo.tar.gz\n`,
      "harbor-task/environment/Dockerfile.base": `FROM ${NODE}\nCOPY repo.tar.gz /tmp/repo.tar.gz\nWORKDIR /app\n`,
      "harbor-task/environment/smoke.sh": "echo ok\n",
      "harbor-task/environment/services.sh": "",
      "harbor-task/tests/Dockerfile": `FROM ${NODE}\n`,
      "harbor-task/tests/test.sh": "#!/bin/bash\n",
      "harbor-task/tests/test.patch": "diff --git a/a b/a\n",
      "harbor-task/tests/run-tests.sh": "true\n",
      "harbor-task/tests/services.sh": "",
      "harbor-task/tests/runtime/command.sh": "true\n",
    }),
    "application/gzip",
  );
  const snapshot = await store.put(
    `${prefix}/repo.tar.gz`,
    Buffer.from("repo"),
    "application/gzip",
  );
  return {
    store,
    build: {
      runId: "run-1",
      candidateId: "cand",
      sharedCacheKey: "repo-scope-123",
      cacheFrom: "orig-run",
      gate,
      snapshot,
      prefix,
    },
  };
}

function cloud(finished: Omit<FinishedBuild, "id">, log = "") {
  const runs: Record<string, unknown>[] = [];
  const api: CloudBuildApi = {
    run: async (build) => {
      runs.push(build);
      return { id: "build-1", ...finished };
    },
    log: async () => log,
  };
  return { api, runs };
}

test("Cloud Build buildBase builds one shared base image with candidate, shared-repo, and variant caches", async () => {
  const { store, build } = await attempt();
  const { api, runs } = cloud({
    status: "SUCCESS",
    results: { buildStepOutputs: ["", "", output(`${digest("9")}\n`)] },
  });
  const builder = taskImageBuilder(
    { repository: REPOSITORY, auth: { kind: "gcp" }, builder: cloudConfig },
    { cloud: api },
  );
  const result = await builder?.buildBase?.(store, build, new AbortController().signal);
  expect(result).toEqual({ image: `${REPOSITORY}/run-1/cand/base@${digest("9")}` });
  const steps = (runs[0]?.steps ?? []) as { id: string; args: string[] }[];
  expect(steps.map((s) => s.id)).toEqual(["fetch", "buildkit", "base"]);
  const baseStep = steps[2]?.args[1] ?? "";
  expect(baseStep).toContain(`--cache-from type=registry,ref=${CACHE}/run-1/cand/base:cache`);
  expect(baseStep).toContain(
    `--cache-from type=registry,ref=${CACHE}/shared/repo-scope-123/base:cache`,
  );
  expect(baseStep).toContain(`--cache-from type=registry,ref=${CACHE}/orig-run/cand/base:cache`);
  expect(baseStep).toContain(`--cache-from type=registry,ref=${CACHE}/orig-run/cand/agent:cache`);
  expect(baseStep).toContain(`--cache-to type=registry,ref=${CACHE}/run-1/cand/base:cache`);
  expect(baseStep).toContain(
    `--cache-to type=registry,ref=${CACHE}/shared/repo-scope-123/base:cache`,
  );
  const [contextEntry] = (await store.list(build.prefix)).filter((e) =>
    e.key.includes("base-context-"),
  );
  if (!contextEntry) throw new Error("missing base context");
  const entries = await tarEntries(Buffer.from((await store.getByKey(contextEntry.key)) ?? []));
  expect(entries.find((e) => e.path === "Dockerfile")?.text).toStartWith(
    `FROM ${MIRROR}/library/node:22@${digest("1")}\n`,
  );
});

test("Cloud Build bakeImages bakes agent and verifier FROM base without BuildKit bootstrap or repo snapshot", async () => {
  const { store, build } = await attempt();
  const baseImage = `${REPOSITORY}/run-1/cand/base@${digest("9")}`;
  const { api, runs } = cloud({
    status: "SUCCESS",
    results: { buildStepOutputs: ["", output(`${digest("a")}\n`), output(digest("b"))] },
  });
  const builder = taskImageBuilder(
    { repository: REPOSITORY, auth: { kind: "gcp" }, builder: cloudConfig },
    { cloud: api },
  );
  const baked = await builder?.bakeImages?.(
    store,
    { runId: "run-1", candidateId: "cand", baseImage, gate: build.gate, prefix: build.prefix },
    new AbortController().signal,
  );
  expect(baked).toEqual({
    agent: `${REPOSITORY}/run-1/cand/agent@${digest("a")}`,
    verifier: `${REPOSITORY}/run-1/cand/verifier@${digest("b")}`,
  });
  const steps = (runs[0]?.steps ?? []) as { id: string; args: string[] }[];
  // No buildkit bootstrap step, and fetch downloads only the tiny bake contexts (no snapshot).
  expect(steps.map((s) => s.id)).toEqual(["fetch", "agent", "verifier"]);
  expect(steps[0]?.args[1]).not.toContain("SNAPSHOT_URL");
  const [contextEntry] = (await store.list(build.prefix)).filter((e) =>
    e.key.includes("bake-contexts-"),
  );
  if (!contextEntry) throw new Error("missing bake contexts");
  const entries = await tarEntries(Buffer.from((await store.getByKey(contextEntry.key)) ?? []));
  expect(entries.find((e) => e.path === "environment/Dockerfile")?.text).toStartWith(
    `FROM ${baseImage}\nCOPY smoke.sh services.sh /opt/selfbench-environment/`,
  );
  expect(entries.find((e) => e.path === "tests/Dockerfile")?.text).toStartWith(
    `FROM ${baseImage}\nRUN useradd --create-home`,
  );
});

test("local Docker builder builds one base image and bakes final agent/verifier FROM it", async () => {
  const { store, build } = await attempt();
  const dockerfiles: string[] = [];
  const command = (async (_name: string, args: readonly string[]) => {
    if (args[0] === "build") {
      dockerfiles.push(await readFile(join(args.at(-1) ?? "", "Dockerfile"), "utf8"));
    }
    const target = args[1] ?? "";
    const fill = target.includes("/base:") ? "9" : target.includes("/agent:") ? "a" : "b";
    return {
      exitCode: 0,
      stdout: args[0] === "push" ? `latest: digest: ${digest(fill)} size: 1` : "",
      stderr: "",
    };
  }) as unknown as typeof runCommand;
  const builder = taskImageBuilder(
    { repository: "localhost:5000/tasks", auth: { kind: "none" }, builder: { kind: "docker" } },
    { command },
  );
  const base = await builder?.buildBase?.(store, build, new AbortController().signal);
  expect(base).toEqual({ image: `localhost:5000/tasks/run-1/cand/base@${digest("9")}` });
  const baseImage = base && "image" in base ? base.image : "";
  const baked = await builder?.bakeImages?.(
    store,
    { runId: "run-1", candidateId: "cand", baseImage, gate: build.gate, prefix: build.prefix },
    new AbortController().signal,
  );
  expect(baked).toEqual({
    agent: `localhost:5000/tasks/run-1/cand/agent@${digest("a")}`,
    verifier: `localhost:5000/tasks/run-1/cand/verifier@${digest("b")}`,
  });
  expect(dockerfiles[1]).toStartWith(`FROM ${baseImage}\n`);
  expect(dockerfiles[2]).toStartWith(`FROM ${baseImage}\n`);
});

test("discardCandidateImages removes temporary base images while keeping the accepted pair", async () => {
  const names = candidateImageNames("run", "cand");
  const baseName = candidateBaseImageName("run", "cand");
  const api =
    "https://artifactregistry.googleapis.com/v1/projects/p/locations/us-central1/repositories/selfbench-tasks/packages";
  const versions: Record<string, string[]> = {
    [names.agent]: [digest("a")],
    [names.verifier]: [digest("b")],
    [baseName]: [digest("9")],
  };
  const deleted: string[] = [];
  const access: RegistryAccess = {
    token: async () => "token",
    fetch: async (input, init) => {
      const url = String(input);
      if (init?.method === "DELETE") {
        deleted.push(url);
        return new Response(null, { status: 200 });
      }
      const listed = /packages\/([^/]+)\/versions\?/.exec(url);
      const name = decodeURIComponent(listed?.[1] ?? "");
      const found = versions[name];
      if (!found) return new Response(null, { status: 404 });
      return Response.json({ versions: found.map((v) => ({ name: `${api}/x/versions/${v}` })) });
    },
  };
  const removed = await discardCandidateImages(
    REPOSITORY,
    "run",
    "cand",
    [
      `${REPOSITORY}/${names.agent}@${digest("a")}`,
      `${REPOSITORY}/${names.verifier}@${digest("b")}`,
    ],
    access,
  );
  expect(removed).toBe(1);
  expect(deleted).toEqual([
    `${api}/${encodeURIComponent(baseName)}/versions/${digest("9")}?force=true`,
  ]);
});
