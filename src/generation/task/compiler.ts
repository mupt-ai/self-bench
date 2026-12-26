import { chmod, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DOCS_CONTEXT_ARCHIVE } from "../../contracts/docs-checks.js";
import type { VerificationFingerprints } from "../../contracts/verify.js";
import { sha256 } from "../../lib/hash.js";
import { COMPILER_REVISION, HARBOR_SCHEMA_VERSION } from "./constants.js";
import {
  agentDockerfile,
  baseDockerfile,
  type TaskIdentity,
  taskToml,
  verifierDockerfile,
} from "./render.js";
import { verifierRuntimeFiles } from "./runtime-assets.js";
import { SUBMISSION_FILES, type Submission } from "./submission.js";
import { solutionScript, testScript } from "./verifier.js";

/**
 * Layered content digests of one compiled submission:
 * - `base`: pinned Dockerfile + repository snapshot -> determines the shared base image.
 * - `nop`: `base` + smoke/services/test-runner/test.patch -> determines smoke & nop gates.
 * - `oracle`: `nop` + gold.patch -> determines oracle gate (all mechanical gates; excludes instruction.md).
 */
export function verificationFingerprints(
  submission: Submission,
  snapshotSha256: string,
  docsSha256?: string,
): VerificationFingerprints {
  const inputs = [baseDockerfile(submission.Dockerfile), snapshotSha256];
  if (docsSha256) inputs.push(docsSha256);
  const base = sha256(JSON.stringify(inputs));
  const nop = sha256(
    JSON.stringify([
      base,
      submission["smoke.sh"],
      submission["services.sh"],
      submission["run-tests.sh"],
      submission["test.patch"],
    ]),
  );
  const oracle = sha256(JSON.stringify([nop, submission["gold.patch"]]));
  return { base, nop, oracle };
}

/**
 * Renders a checked submission (checkSubmission, its base images pinned) as a Harbor task.
 * When `snapshot` is provided, copies it into both image contexts as `repo.tar.gz`; omit it to
 * render only the lightweight gate task (all files except the snapshots).
 */
export async function compileHarborTask(
  submission: Submission,
  task: TaskIdentity,
  snapshot: string | undefined,
  outputDirectory: string,
  docsArchive?: string,
): Promise<void> {
  await rm(outputDirectory, { recursive: true, force: true });
  const environment = join(outputDirectory, "environment");
  const solution = join(outputDirectory, "solution");
  const tests = join(outputDirectory, "tests");
  await Promise.all([
    mkdir(environment, { recursive: true }),
    mkdir(solution, { recursive: true }),
    mkdir(join(tests, "runtime"), { recursive: true }),
  ]);

  await Promise.all([
    ...(snapshot
      ? [cp(snapshot, join(environment, "repo.tar.gz")), cp(snapshot, join(tests, "repo.tar.gz"))]
      : []),
    ...(docsArchive
      ? [
          cp(docsArchive, join(environment, DOCS_CONTEXT_ARCHIVE)),
          cp(docsArchive, join(tests, DOCS_CONTEXT_ARCHIVE)),
        ]
      : []),
    writeFile(join(outputDirectory, "instruction.md"), `${submission["instruction.md"].trim()}\n`),
    writeFile(join(outputDirectory, "task.toml"), taskToml(task)),
    writeFile(join(environment, "Dockerfile"), agentDockerfile(submission.Dockerfile)),
    writeFile(join(environment, "Dockerfile.base"), `${baseDockerfile(submission.Dockerfile)}\n`),
    writeFile(join(environment, "smoke.sh"), submission["smoke.sh"]),
    writeFile(join(environment, "services.sh"), submission["services.sh"]),
    writeFile(join(tests, "Dockerfile"), verifierDockerfile(submission.Dockerfile)),
    writeFile(join(tests, "test.sh"), testScript(submission["test.patch"])),
    writeFile(join(tests, "test.patch"), submission["test.patch"]),
    writeFile(join(tests, "run-tests.sh"), submission["run-tests.sh"]),
    writeFile(join(tests, "services.sh"), submission["services.sh"]),
    ...Object.entries(verifierRuntimeFiles()).map(([path, content]) =>
      writeFile(join(tests, path), content),
    ),
    writeFile(join(solution, "gold.patch"), submission["gold.patch"]),
    writeFile(join(solution, "solve.sh"), solutionScript()),
  ]);
  await Promise.all([
    chmod(join(solution, "solve.sh"), 0o755),
    chmod(join(tests, "test.sh"), 0o755),
    chmod(join(environment, "smoke.sh"), 0o755),
  ]);
  await writeFile(
    join(outputDirectory, ".selfbench-manifest.json"),
    `${JSON.stringify(
      {
        generator: "selfbench",
        harborSchemaVersion: HARBOR_SCHEMA_VERSION,
        compilerRevision: COMPILER_REVISION,
        taskId: task.taskId,
        difficulty: task.difficulty,
        submissionSha256: Object.fromEntries(
          SUBMISSION_FILES.map((name) => [name, sha256(submission[name])]),
        ),
      },
      null,
      2,
    )}\n`,
  );
}
