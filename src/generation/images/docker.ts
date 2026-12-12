import { createWriteStream } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { IMAGE_CONTEXTS } from "../../contracts/task.js";
import { runCommand } from "../../lib/process.js";
import { tail } from "../../lib/util.js";
import type { DockerCredentials, OciRegistryClient } from "../../registry/types.js";
import type { TaskImageBackend } from "./builder.js";
import {
  buildSeconds,
  rewriteBakeDockerfiles,
  SNAPSHOT_IN_CONTEXT,
  stageBaseContext,
} from "./contexts.js";
import { candidateBaseImageName, candidateImageNames } from "./registry.js";

type DockerPushRegistry = Pick<
  OciRegistryClient,
  "host" | "dockerCredentials" | "ensureRepository"
>;

async function withDockerAuth<T>(
  host: string,
  credentials: DockerCredentials,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "selfbench-docker-auth-"));
  try {
    const auth = Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64");
    const auths: Record<string, { auth: string }> = { [host]: { auth } };
    if (host === "docker.io" || host === "index.docker.io") {
      auths["https://index.docker.io/v1/"] = { auth };
    }
    await writeFile(join(dir, "config.json"), JSON.stringify({ auths }), { mode: 0o600 });
    return await fn({ ...process.env, DOCKER_CONFIG: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Builds task images with the worker's own Docker and pushes them to `repository` (AWS ECR,
 * Harbor, GHCR, GCP Artifact Registry, or a local `registry:2`). When the configured registry
 * client supplies credentials (e.g. AWS ECR token or Basic auth), pushes use a temporary
 * `DOCKER_CONFIG` so worker hosts do not need manual `docker login` or credential helpers.
 */
export function dockerBuild(
  repository: string,
  command: typeof runCommand = runCommand,
  registry?: DockerPushRegistry,
): TaskImageBackend {
  async function buildAndPush(
    role: string,
    name: string,
    tag: string,
    directory: string,
    seconds: number,
    signal: AbortSignal,
    classifyAuthored: boolean,
  ): Promise<{ image: string } | { failure: string }> {
    const image = `${repository}/${name}:${tag}`;
    const built = await command(
      "docker",
      ["build", "--platform", "linux/amd64", "--progress", "plain", "-t", image, directory],
      { allowFailure: true, timeoutMs: seconds * 1000, signal },
    );
    const output = tail(`${built.stdout}\n${built.stderr}`.trim(), 12_000);
    if (built.exitCode === 124 && classifyAuthored)
      return {
        failure: `The ${role} image build exceeded its ${seconds}-second limit.\n\n${output}`,
      };
    if (built.exitCode !== 0) {
      if (
        classifyAuthored &&
        /did not complete successfully|returned a non-zero code|manifest unknown/i.test(output)
      )
        return { failure: `--- ${role} image build ---\n${output}` };
      throw new Error(`docker build of the ${role} image failed:\n${output}`);
    }
    await registry?.ensureRepository?.(name);
    const credentials = await registry?.dockerCredentials();
    const pushed =
      credentials && registry
        ? await withDockerAuth(registry.host, credentials, (env) =>
            command("docker", ["push", image], { env, signal }),
          )
        : await command("docker", ["push", image], { signal });
    const digest = /digest: (sha256:[0-9a-f]{64})/.exec(pushed.stdout)?.[1];
    if (!digest) throw new Error(`docker push printed no digest for the ${role} image`);
    return { image: `${repository}/${name}@${digest}` };
  }

  return {
    async build(task, store, build, signal) {
      const snapshot = join(task.root, SNAPSHOT_IN_CONTEXT);
      await pipeline(await store.openRead(build.snapshot), createWriteStream(snapshot), { signal });
      const seconds = await buildSeconds(task.directory);
      const names = candidateImageNames(build.runId, build.candidateId);
      const tag = `attempt-${Date.now().toString(36)}`;
      const images: Record<string, string> = {};
      for (const { role, context } of IMAGE_CONTEXTS) {
        const directory = join(task.directory, context);
        await copyFile(snapshot, join(directory, SNAPSHOT_IN_CONTEXT));
        const built = await buildAndPush(role, names[role], tag, directory, seconds, signal, true);
        if ("failure" in built) return built;
        images[role] = built.image;
      }
      const { agent, verifier } = images;
      if (!agent || !verifier) throw new Error("the Docker build produced no images");
      return { images: { agent, verifier } };
    },

    async buildBase(task, store, build, signal) {
      const baseDir = join(task.root, "base-context");
      await stageBaseContext(task.directory, baseDir, undefined);
      await pipeline(
        await store.openRead(build.snapshot),
        createWriteStream(join(baseDir, SNAPSHOT_IN_CONTEXT)),
        { signal },
      );
      const seconds = await buildSeconds(task.directory);
      const name = candidateBaseImageName(build.runId, build.candidateId);
      const tag = `base-${Date.now().toString(36)}`;
      return await buildAndPush("base", name, tag, baseDir, seconds, signal, true);
    },

    async bakeImages(task, _store, bake, signal) {
      await rewriteBakeDockerfiles(task.directory, bake.baseImage);
      const names = candidateImageNames(bake.runId, bake.candidateId);
      const tag = `bake-${Date.now().toString(36)}`;
      const images: Record<string, string> = {};
      for (const { role, context } of IMAGE_CONTEXTS) {
        const directory = join(task.directory, context);
        const built = await buildAndPush(role, names[role], tag, directory, 600, signal, false);
        if ("failure" in built) throw new Error(built.failure);
        images[role] = built.image;
      }
      const { agent, verifier } = images;
      if (!agent || !verifier) throw new Error("the Docker bake produced no images");
      return { agent, verifier };
    },
  };
}
