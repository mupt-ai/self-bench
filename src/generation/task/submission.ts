import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Difficulty } from "../../contracts/index.js";
import { errorMessage } from "../../lib/util.js";
import { auditFeaturePatches, auditPatches, auditScenarioPatches } from "./audit.js";
import { baseImageProblems } from "./dockerfile.js";
import { assertSafePatchPaths } from "./paths.js";

/**
 * What an author must write, in /work/task. The task's identity (repository, base commit, pull
 * request) is the candidate's, and its limits are every task's (contracts/task.ts).
 */
const REQUIRED_FILES = [
  "instruction.md",
  "Dockerfile",
  "smoke.sh",
  "run-tests.sh",
  "test.patch",
  "gold.patch",
] as const;

/** Every file an author may write: the required ones, and services.sh when the tests need any. */
export const SUBMISSION_FILES = [...REQUIRED_FILES, "services.sh"] as const;

export type Submission = Readonly<Record<(typeof SUBMISSION_FILES)[number], string>>;

/**
 * Where a task's snapshot comes from: a pull request's repository at its base commit, or the
 * `workspace/` a scenario's author writes beside these files (scenario-workspace.ts).
 */
export type TaskSource = "pull_request" | "scenario" | "feature";

export interface SubmissionCheck {
  /** What keeps the submission from compiling. */
  readonly errors: readonly string[];
  /** What keeps a compilable submission from being a benchmark (audit.ts). */
  readonly blockers: readonly string[];
  readonly difficulty: Difficulty;
}

/** Reads a submission; a missing file reads as empty, which the check reports when required. */
export async function readSubmission(directory: string): Promise<Submission> {
  const files = await Promise.all(
    SUBMISSION_FILES.map(
      async (name) =>
        [name, await readFile(join(directory, name), "utf8").catch(() => "")] as const,
    ),
  );
  return Object.fromEntries(files) as Submission;
}

/**
 * Every check that needs neither Docker nor the repository. The author's `verify` runs it in its
 * sandbox, and the trusted compiler runs it again.
 */
export function checkSubmission(
  submission: Submission,
  assigned: Difficulty,
  source: TaskSource = "pull_request",
): SubmissionCheck {
  const errors = REQUIRED_FILES.filter((name) => !submission[name].trim()).map(
    (name) => `${name} is missing or empty`,
  );
  for (const name of ["test.patch", "gold.patch"] as const) {
    const patch = submission[name];
    if (!patch.trim()) continue;
    const problems = malformedPatchProblems(name, patch);
    if (problems.length === 0) {
      try {
        assertSafePatchPaths(patch, name);
      } catch (error) {
        problems.push(errorMessage(error));
      }
    }
    errors.push(...problems);
  }
  if (submission.Dockerfile.trim()) {
    errors.push(...baseImageProblems(submission.Dockerfile));
    if (!submission.Dockerfile.includes("repo.tar.gz")) {
      errors.push("Dockerfile must unpack repo.tar.gz into /app: ADD repo.tar.gz /app/");
    }
  }
  for (const name of ["Dockerfile", "smoke.sh", "run-tests.sh", "services.sh"] as const) {
    if (SECRET_MATERIAL.test(submission[name])) errors.push(`${name} references secret material`);
  }
  if (errors.length > 0) return { errors, blockers: [], difficulty: assigned };
  const audit =
    source === "scenario"
      ? auditScenarioPatches
      : source === "feature"
        ? auditFeaturePatches
        : auditPatches;
  return { errors, ...audit(submission["gold.patch"], submission["test.patch"], assigned) };
}

const SECRET_MATERIAL =
  /\$\{\{\s*secrets\.|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:GH|GITHUB|NPM|PYPI|AWS|OPENAI|E2B|VERCEL|MODAL)_(?:TOKEN|KEY|SECRET)/i;

/** Text-level problems that make git reject a patch before it even reaches apply --check. */
function malformedPatchProblems(name: string, patch: string): string[] {
  const problems: string[] = [];
  if (!patch.startsWith("diff --git ")) {
    problems.push(`${name} must be a Git patch starting with diff --git`);
  }
  if (patch.includes("\r\n")) {
    problems.push(`${name} has CRLF line endings; write it with LF only`);
  }
  if (!patch.endsWith("\n")) {
    problems.push(`${name} is missing its final newline`);
  }
  return problems;
}
