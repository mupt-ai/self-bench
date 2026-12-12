import { Context } from "@temporalio/activity";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import { linkSharedSnapshot } from "../../artifacts/snapshot-store.js";
import type { SelfBenchConfig } from "../../contracts/config/index.js";
import {
  type ArtifactRef,
  type AuthoredTask,
  type AuthoredTaskDraft,
  type Candidate,
  type PipelineStage,
  type RunRequest,
  type VerifyCache,
  type VerifyOutcome,
  type VerifyReport,
  verificationFingerprintsSchema,
} from "../../contracts/index.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";
import { GATE_TASK_FILE, SNAPSHOT_FILE } from "../../sandbox/gate-bundle.js";
import type { SandboxExecutor } from "../../sandbox/index.js";
import type { SandboxJobOutcome } from "../../sandbox/jobs.js";
import { githubToken } from "../../third_party/github/token.js";
import type { TaskImageBuilder } from "../images/builder.js";
import { verifierRuntimeFiles } from "../task/runtime-assets.js";
import type { CompileCandidate } from "../task/submission-compiler.js";
import { authoringRoundResultKey } from "./authoring.js";
import { notRunGates, runHarborGates } from "./harbor-gates.js";
import { artifactFile, readAsset, withHeartbeats } from "./helpers.js";
import { runSandboxJob } from "./sandbox-job.js";
import { matchVerifyCache, nextVerifyCache, sharedRepoCacheKey } from "./verify-cache.js";
import { isGreen, renderVerifyReport } from "./verify-report.js";

export interface CompileAndVerifyInput {
  readonly run: RunRequest;
  readonly candidate: Candidate;
  readonly task: AuthoredTaskDraft;
  readonly stage: PipelineStage;
  readonly round: number;
  /** Set for a `verify` the author asked for mid-round: the turn that asked. */
  readonly turn?: number;
  /** The authoring session that produced this turn's draft (recorded if auto-submitted). */
  readonly session?: ArtifactRef;
  /** Another run whose image cache the build reads too (TaskRevision.cacheFrom). */
  readonly cacheFrom?: string;
  /** Reusable snapshot, base image, and passed gate results from earlier turns/rounds. */
  readonly cache?: VerifyCache;
}

const compileResultSchema = z.object({
  compileErrors: z.array(z.string()),
  auditBlockers: z.array(z.string()),
  fingerprints: verificationFingerprintsSchema.optional(),
});

export interface VerifyCompiledInput extends CompileAndVerifyInput {
  readonly compiled: SandboxJobOutcome;
}

const EXISTING_SNAPSHOT = "/work/existing-repo.tar.gz";

/** Every artifact of one check lands under this folder. */
function verifyPrefix(input: CompileAndVerifyInput): string {
  return `runs/${input.run.runId}/verify/${input.candidate.candidateId}/${input.stage}-round-${input.round}${input.turn ? `-turn-${input.turn}` : ""}`;
}

/**
 * The trusted compile of one submission, in its own sandbox: it checks the author's files, pins
 * their base images, and renders the Harbor task. When an earlier compile of this candidate already
 * archived its base commit snapshot, it reuses that tarball instead of re-cloning Git.
 */
export async function compileTask(
  store: ArtifactStore,
  sandbox: SandboxExecutor,
  input: CompileAndVerifyInput,
  callback: SandboxCallback,
): Promise<SandboxJobOutcome> {
  const { run, candidate } = input;
  const workspace = candidate.kind === "scenario" && !candidate.baseCommit;
  const cachedSnapshot = candidate.baseCommit ? input.cache?.snapshot : undefined;
  const [program, token, source, existingSnapshot] = await Promise.all([
    readAsset("dist/sandbox-compiler.bundle.js"),
    workspace || cachedSnapshot ? undefined : githubToken(),
    artifactFile(store, input.task.sourceBundle, "/work/source-task.tar.gz"),
    cachedSnapshot ? artifactFile(store, cachedSnapshot, EXISTING_SNAPSHOT) : undefined,
  ]);
  const compiled: CompileCandidate =
    candidate.kind === "scenario"
      ? {
          kind: "scenario",
          title: candidate.title,
          difficulty: candidate.difficulty,
          ...(candidate.baseCommit ? { baseCommit: candidate.baseCommit } : {}),
          ...(candidate.greenfield ? { greenfield: true as const } : {}),
        }
      : candidate.kind === "feature"
        ? {
            kind: "feature",
            title: candidate.title,
            difficulty: candidate.difficulty,
            baseCommit: candidate.baseCommit,
            sourcePrs: candidate.pullRequests.map((pr) => pr.number),
          }
        : {
            sourcePr: candidate.sourcePr,
            baseCommit: candidate.baseCommit,
            difficulty: candidate.difficulty,
          };
  return await runSandboxJob(
    sandbox,
    {
      request: {
        runId: run.runId,
        stage: `compile-${candidate.candidateId}`,
        timeoutMs: 30 * 60_000,
        command: ["node", "/work/compiler.js"],
        files: [
          { path: "/work/compiler.js", contents: program },
          ...Object.entries(verifierRuntimeFiles()).map(([path, contents]) => ({
            path: `/work/${path}`,
            contents,
          })),
          {
            path: "/work/input.json",
            contents: JSON.stringify({
              repositoryUrl: run.repository.url,
              taskId: input.task.taskId,
              candidate: compiled,
              ...(existingSnapshot ? { existingSnapshotPath: EXISTING_SNAPSHOT } : {}),
            }),
          },
          source,
          ...(existingSnapshot ? [existingSnapshot] : []),
        ],
        secrets: token ? { GH_TOKEN: token } : {},
      },
      outputs: [
        {
          name: "harbor-task.tar.gz",
          path: "/work/compiled.tar.gz",
          contentType: "application/gzip",
        },
        {
          name: GATE_TASK_FILE,
          path: `/work/${GATE_TASK_FILE}`,
          contentType: "application/gzip",
        },
        ...(!existingSnapshot
          ? [
              {
                name: SNAPSHOT_FILE,
                path: `/work/${SNAPSHOT_FILE}`,
                contentType: "application/gzip",
              },
            ]
          : []),
      ],
      inline: [{ name: "result.json", path: "/work/result.json" }],
      delivers: [["/work/result.json"]],
      requireDelivery: true,
      log: "compile.log",
      prefix: `${verifyPrefix(input)}/compile/attempt-${Context.current().info.attempt}`,
    },
    callback,
  );
}

/**
 * Stops the compile sandbox as soon as it reported, on the ordinary queue, so it never waits for
 * a Harbor slot while it is still billed.
 */
export async function finishCompile(
  sandbox: SandboxExecutor,
  input: VerifyCompiledInput,
): Promise<SandboxJobOutcome> {
  await sandbox.stop(input.compiled.sandbox).catch(() => undefined);
  return input.compiled;
}

/**
 * The check after the compile: builds (or reuses) ONE shared base image, skips unchanged gates via
 * content fingerprints, and runs Harbor smoke, nop, and oracle on it. Final agent/verifier images
 * are baked only once when the candidate is accepted (`bakeTaskImages`).
 */
export async function verifyCompiled(
  store: ArtifactStore,
  harborEnvironment: SelfBenchConfig["harborEnvironment"],
  input: VerifyCompiledInput,
  callback: SandboxCallback,
  builder?: TaskImageBuilder,
): Promise<VerifyOutcome> {
  const { stage, round, compiled } = input;
  const prefix = verifyPrefix(input);
  return await withHeartbeats(`verifying ${input.task.taskId}`, async (signal) => {
    const result = compileResultSchema.parse(compiled.inline["result.json"]);
    const bundle = compiled.files["harbor-task.tar.gz"];
    const task: AuthoredTask | undefined =
      result.compileErrors.length === 0 && bundle ? { ...input.task, bundle } : undefined;
    const gate = compiled.files[GATE_TASK_FILE];
    const snapshot = compiled.files[SNAPSHOT_FILE] ?? input.cache?.snapshot;
    if (task && !compiled.files[SNAPSHOT_FILE] && snapshot) {
      await linkSharedSnapshot(store, snapshot, compiled.prefix);
    }
    if (builder && task && (!gate || !snapshot))
      throw new Error("The compile wrote no gate task or snapshot to build images from");
    const fingerprints = result.fingerprints;
    const { cachedBaseImage, cachedGates } = matchVerifyCache(input.cache, fingerprints);
    const sharedCacheKey = sharedRepoCacheKey(input.run);
    const { images, baseImage, ...gates } =
      task && result.auditBlockers.length === 0
        ? await runHarborGates(
            store,
            task,
            harborEnvironment,
            prefix,
            signal,
            builder && gate && snapshot
              ? {
                  builder,
                  sharedBase: true,
                  ...(cachedBaseImage ? { cachedBaseImage } : {}),
                  build: {
                    runId: input.run.runId,
                    candidateId: input.candidate.candidateId,
                    ...(input.cacheFrom ? { cacheFrom: input.cacheFrom } : {}),
                    ...(sharedCacheKey ? { sharedCacheKey } : {}),
                    gate,
                    snapshot,
                    prefix: compiled.prefix,
                  },
                  serving: { env: process.env, callback },
                }
              : undefined,
            cachedGates,
          )
        : { ...notRunGates(), images: undefined, baseImage: undefined };
    const partial = {
      schemaVersion: 1 as const,
      stage,
      round,
      taskId: input.task.taskId,
      compile: { ok: result.compileErrors.length === 0, errors: result.compileErrors },
      audit: { ok: result.auditBlockers.length === 0, blockers: result.auditBlockers },
      ...gates,
    };
    const report: VerifyReport = { ...partial, green: isGreen(partial) };
    await store.put(
      `${prefix}/report.md`,
      Buffer.from(renderVerifyReport(report)),
      "text/markdown",
    );
    const reportRef = await store.put(
      `${prefix}/report.json`,
      Buffer.from(`${JSON.stringify(report, null, 2)}\n`),
      "application/json",
    );
    // A green mid-round verify auto-submits the round; record its submission so revisions find it.
    if (report.green && task && input.turn !== undefined) {
      const submission = {
        kind: "submitted",
        task: input.task,
        ...(input.session ? { session: input.session } : {}),
      };
      await store.put(
        authoringRoundResultKey(input.run.runId, input.candidate.candidateId, round),
        Buffer.from(`${JSON.stringify(submission, null, 2)}\n`),
        "application/json",
      );
    }
    const nextCache = nextVerifyCache(input.cache, {
      keepSnapshot: Boolean(input.candidate.baseCommit),
      ...(snapshot ? { snapshot } : {}),
      ...(fingerprints ? { fingerprints } : {}),
      ...(baseImage ? { baseImage } : {}),
      gates,
    });
    return {
      report,
      reportRef,
      ...(task ? { task: images ? { ...task, images } : task } : {}),
      ...(baseImage ? { baseImage } : {}),
      ...(gate ? { gate } : {}),
      cache: nextCache,
    };
  });
}
