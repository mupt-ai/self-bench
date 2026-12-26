import { cp, lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DOCS_CONTEXT_ARCHIVE } from "../../contracts/docs-checks.js";
import type {
  FeatureCandidate,
  PullRequestCandidate,
  ScenarioCandidate,
  VerificationFingerprints,
} from "../../contracts/index.js";
import { sha256File } from "../../lib/hash.js";
import { runCommand } from "../../lib/process.js";
import type { RegistryOptions } from "../../registry/image-reference.js";
import { withTemporaryDirectory } from "../../sandbox/temporary.js";
import { githubRepository } from "../../third_party/github/repository.js";
import { compileHarborTask, verificationFingerprints } from "./compiler.js";
import { pinBaseImages } from "./dockerfile.js";
import type { TaskIdentity } from "./render.js";
import {
  WORKSPACE_DIRECTORY,
  workspaceProblems,
  workspaceRepository,
} from "./scenario-workspace.js";
import { checkSubmission, readSubmission } from "./submission.js";

export class TaskCompilerInfrastructureError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TaskCompilerInfrastructureError";
  }
}

export interface TaskCompilerServices {
  cloneRepository(
    repositoryUrl: string,
    commit: string,
    destination: string,
    token?: string,
    signal?: AbortSignal,
  ): Promise<void>;
  /** How base images are pinned; a test answers for the registries. */
  readonly registry?: RegistryOptions;
}

/** What the compiler needs of the candidate: its tier, and where its snapshot comes from. */
export type CompileCandidate =
  | (Pick<PullRequestCandidate, "sourcePr" | "baseCommit" | "difficulty"> & {
      readonly kind?: "pull_request";
    })
  | Pick<ScenarioCandidate, "kind" | "title" | "difficulty" | "baseCommit" | "greenfield">
  | (Pick<FeatureCandidate, "kind" | "title" | "difficulty" | "baseCommit"> & {
      readonly sourcePrs: readonly number[];
    });

export interface SubmissionCompileInput {
  readonly repositoryUrl: string;
  /** Where the submission bundle was unpacked. */
  readonly directory: string;
  readonly taskId: string;
  readonly candidate: CompileCandidate;
  readonly token?: string;
  /** An already-archived `repo.tar.gz` for `candidate.baseCommit`, skipping Git clone & archive. */
  readonly existingSnapshotPath?: string;
  /** Write compiled outputs straight to disk instead of returning the bundle in memory. */
  readonly outputs?: {
    readonly bundle: string;
    readonly gate: string;
    readonly snapshot?: string;
  };
  readonly signal?: AbortSignal;
}

export interface SubmissionCompileResult {
  readonly compileErrors: readonly string[];
  readonly auditBlockers: readonly string[];
  /** The compiled Harbor task in memory, when `outputs` was not given. */
  readonly bundle?: Uint8Array;
  /** Layered content digests for skipping unchanged image builds and gates. */
  readonly fingerprints?: VerificationFingerprints;
}

/**
 * Trusted compiler: checks a submission, pins its base images, and renders it as a Harbor task
 * over the repository cloned at the candidate's base commit (a PR's or a repository scenario's),
 * or over a workspace scenario's workspace. What the author must fix comes back as errors; a clone
 * or registry that fails throws, for the caller to retry.
 */
export async function compileSubmission(
  input: SubmissionCompileInput,
  services: TaskCompilerServices = defaultCompilerServices,
): Promise<SubmissionCompileResult> {
  const { candidate } = input;
  const scenario = candidate.kind === "scenario";
  const workspaceScenario = scenario && !candidate.baseCommit;
  const submission = await readSubmission(input.directory);
  const check = checkSubmission(
    submission,
    candidate.difficulty,
    candidate.kind === "scenario" || candidate.kind === "feature" ? candidate.kind : "pull_request",
  );
  const workspace = join(input.directory, WORKSPACE_DIRECTORY);
  const docs = join(input.directory, DOCS_CONTEXT_ARCHIVE);
  const docsStat = await lstat(docs).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const docsArchive = docsStat?.isFile() ? docs : undefined;
  const errors = [
    ...check.errors,
    ...(workspaceScenario ? await workspaceProblems(workspace) : []),
  ];
  if (errors.length > 0) return { compileErrors: errors, auditBlockers: [] };
  const signal = input.signal ? { signal: input.signal } : {};
  const pinned = await pinBaseImages(submission.Dockerfile, { ...services.registry, ...signal });
  if (pinned.problems.length > 0) {
    return { compileErrors: pinned.problems, auditBlockers: check.blockers };
  }
  const repo = githubRepository(input.repositoryUrl);
  const compiled = { ...submission, Dockerfile: pinned.dockerfile };
  const built = await withTemporaryDirectory(`selfbench-compile-${input.taskId}-`, async (root) => {
    const { task, snapshot } = await materializeSnapshot(
      root,
      repo,
      check.difficulty,
      workspace,
      input,
      services,
      signal,
    );
    const snapshotDigest = await sha256File(snapshot);
    const taskDir = join(root, "harbor-task");
    // Render the small gate task first (without repo.tar.gz), pack it directly, then copy the
    // snapshot into both contexts for the full Harbor bundle: zero redundant decompressions.
    await compileHarborTask(compiled, task, undefined, taskDir, docsArchive);
    if (input.outputs) {
      await runCommand("tar", ["-czf", input.outputs.gate, "-C", root, "harbor-task"], signal);
      if (input.outputs.snapshot && input.outputs.snapshot !== snapshot)
        await cp(snapshot, input.outputs.snapshot);
    }
    await Promise.all([
      cp(snapshot, join(taskDir, "environment/repo.tar.gz")),
      cp(snapshot, join(taskDir, "tests/repo.tar.gz")),
    ]);
    const archive = input.outputs?.bundle ?? join(root, "harbor-task.tar.gz");
    await runCommand("tar", ["-czf", archive, "-C", root, "harbor-task"], signal);
    const fingerprints = verificationFingerprints(
      compiled,
      snapshotDigest,
      docsArchive && (await sha256File(docsArchive)),
    );
    return {
      ...(input.outputs ? {} : { bundle: await readFile(archive) }),
      fingerprints,
    };
  });
  return { compileErrors: [], auditBlockers: check.blockers, ...built };
}

async function materializeSnapshot(
  root: string,
  repo: string,
  difficulty: CompileCandidate["difficulty"],
  workspace: string,
  input: SubmissionCompileInput,
  services: TaskCompilerServices,
  signal: { signal?: AbortSignal },
): Promise<{ task: TaskIdentity; snapshot: string }> {
  const { candidate } = input;
  const baseCommit = candidate.baseCommit;
  if (!baseCommit) {
    if (candidate.kind !== "scenario") throw new Error("a pull request needs a base commit");
    const repository = join(root, "repository");
    const workspaceCommit = await workspaceRepository(workspace, repository, input.signal);
    const snapshot = join(root, "repo.tar.gz");
    await runCommand(
      "git",
      ["-C", repository, "archive", "--format=tar.gz", `--output=${snapshot}`, workspaceCommit],
      signal,
    );
    return {
      snapshot,
      task: {
        taskId: input.taskId,
        difficulty,
        repo,
        scenario: {
          title: candidate.title,
          workspaceCommit,
          ...(candidate.greenfield ? { greenfield: true } : {}),
        },
      },
    };
  }
  const task: TaskIdentity = {
    taskId: input.taskId,
    difficulty,
    repo,
    ...(candidate.kind === "scenario"
      ? { scenario: { title: candidate.title, baseCommit } }
      : candidate.kind === "feature"
        ? { baseCommit, feature: { title: candidate.title, sourcePrs: candidate.sourcePrs } }
        : { baseCommit, sourcePr: candidate.sourcePr }),
  };
  if (input.existingSnapshotPath) return { task, snapshot: input.existingSnapshotPath };
  const repository = join(root, "repository");
  await services
    .cloneRepository(input.repositoryUrl, baseCommit, repository, input.token, input.signal)
    .catch((error: unknown) => {
      throw new TaskCompilerInfrastructureError("failed to materialize source repository", {
        cause: error,
      });
    });
  // The snapshot holds no Git history, as the solver gets the repository.
  const snapshot = join(root, "repo.tar.gz");
  await runCommand(
    "git",
    ["-C", repository, "archive", "--format=tar.gz", `--output=${snapshot}`, baseCommit],
    signal,
  );
  return { task, snapshot };
}

const defaultCompilerServices: TaskCompilerServices = {
  async cloneRepository(repositoryUrl, commit, destination, token, signal): Promise<void> {
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      ...(token ? { GH_TOKEN: token } : {}),
    };
    await withTemporaryDirectory("selfbench-git-auth-", async (root) => {
      if (token) {
        const askpass = join(root, "git-askpass.sh");
        await writeFile(
          askpass,
          '#!/bin/sh\ncase "$1" in *Username*) printf x-access-token;; *) printf %s "$GH_TOKEN";; esac\n',
          { mode: 0o700 },
        );
        environment.GIT_ASKPASS = askpass;
        environment.GIT_TERMINAL_PROMPT = "0";
      }
      await runCommand(
        "git",
        ["clone", "--no-checkout", "--filter=blob:none", repositoryUrl, destination],
        { env: environment, ...(signal ? { signal } : {}) },
      );
      await runCommand("git", ["-C", destination, "fetch", "origin", commit], {
        env: environment,
        ...(signal ? { signal } : {}),
      });
      await runCommand("git", ["-C", destination, "checkout", "--detach", commit], {
        env: environment,
        ...(signal ? { signal } : {}),
      });
    });
  },
};
