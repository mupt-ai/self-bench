import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseRubricFile, rubricRewards } from "../../contracts/scoring.js";
import type { EvaluationTrial } from "../types.js";

/** The values of the worker's secret variables, to redact from anything it records. */
export function environmentSecrets(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([name]) => /SECRET|TOKEN|PASSWORD|API_KEY/.test(name))
    .map(([, value]) => value ?? "")
    .filter(Boolean);
}

export function redactOutput(value: string, secrets: readonly string[]): string {
  let result = value;
  for (const secret of secrets.filter(Boolean).sort((left, right) => right.length - left.length)) {
    for (const variant of new Set([
      secret,
      JSON.stringify(secret).slice(1, -1),
      encodeURIComponent(secret),
    ])) {
      result = result.split(variant).join("[redacted]");
    }
  }
  return result
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b/g, "[redacted]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[redacted]");
}
export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
/** Whether `value` is a whole, non-negative number, as a token count is. */
export const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
/** The verifier's scores in Harbor's trial result: its finite numbers only. */
function verifierRewards(result: unknown): Record<string, number> {
  return Object.fromEntries(
    Object.entries(record(record(record(result).verifier_result).rewards)).filter(
      (pair): pair is [string, number] => typeof pair[1] === "number" && Number.isFinite(pair[1]),
    ),
  );
}
/** Whether Harbor's trial result says it stopped the agent at its time limit. */
export function agentTimedOut(result: unknown): boolean {
  return record(record(result).exception_info).exception_type === "AgentTimeoutError";
}
/** Records the agent minutes `config`, the trial's task.toml, gave an agent that ran out of them. */
export function recordAgentLimit(trial: EvaluationTrial, config: Record<string, unknown>): void {
  const seconds = record(config.agent).timeout_sec;
  if (trial.agentTimedOut && typeof seconds === "number")
    trial.agentMinutes = Math.round((seconds / 60) * 10) / 10;
}
/**
 * The scores of a trial Harbor stopped at a time limit, which is part of the task, as in Harbor's
 * own scores: a stopped agent is scored on what it left, if scored, and tests that run past theirs
 * fail. Undefined for a trial stopped for anything else, or not stopped.
 */
function timeLimitScores(
  result: unknown,
): Pick<EvaluationTrial, "rewards" | "agentTimedOut" | "verifierTimedOut"> | undefined {
  const stopped = record(record(result).exception_info).exception_type;
  if (stopped === "VerifierTimeoutError") return { rewards: { reward: 0 }, verifierTimedOut: true };
  const rewards = verifierRewards(result);
  if (agentTimedOut(result) && Object.keys(rewards).length > 0)
    return { rewards, agentTimedOut: true };
  return undefined;
}
/**
 * Applies verifier scores (and optional `/logs/verifier/rubric.json`) from a Harbor trial result
 * to `trial`. Shared by fused trials and decoupled `gradeTrial` runs.
 */
export function applyVerifierScoring(
  trial: EvaluationTrial,
  parsed: Record<string, unknown>,
  files: ReadonlyMap<string, string>,
): void {
  trial.rewards = verifierRewards(parsed);
  delete trial.rubric;
  const stopped = timeLimitScores(parsed);
  if (stopped) Object.assign(trial, stopped);
  else if (parsed.exception_info)
    throw new Error(
      String(record(parsed.exception_info).exception_message ?? "Harbor trial failed"),
    );
  // The task's services start before the agent's patch is applied, so their failure is not its.
  // (Older tasks report setup_completed=0 only along with a patch that did not apply.)
  if (trial.rewards.setup_completed === 0 && trial.rewards.patch_applied === 1) {
    trial.rewards = {};
    throw new Error("The task's services did not start, so its tests never ran");
  }
  // Apply optional structured rubric when setup and patch succeeded (never override a failed patch
  // or broken service setup, and never override a verifier timeout).
  const rubricFile = [...files].find(([name]) => /\/verifier\/rubric\.json$/.test(name));
  if (
    rubricFile &&
    !trial.verifierTimedOut &&
    trial.rewards.patch_applied !== 0 &&
    trial.rewards.setup_completed !== 0
  ) {
    const rubric = parseRubricFile(rubricFile[1]);
    if (rubric) {
      trial.rubric = rubric;
      trial.rewards = { ...trial.rewards, ...rubricRewards(rubric) };
    }
  }
  if (Object.keys(trial.rewards).length === 0)
    throw new Error("Harbor returned no verifier scores");
}
/**
 * The errors provider cyber classifiers raise when they block a request: Anthropic's through Claude
 * Code, and OpenAI's through Codex. Only these phrases count; any other failure stays a failure.
 */
const CYBER_BLOCKS = [
  "Cyber safeguards flagged this message",
  "flagged for possible cybersecurity risk",
];
/** Whether a trial's error is a provider's cyber classifier blocking its request. */
export function cyberBlocked(error: string): boolean {
  return CYBER_BLOCKS.some((phrase) => error.includes(phrase));
}
/**
 * The scores of a solver's failure that a provider's cyber classifier blocked: the trial completes
 * with reward 0, counted apart. Undefined for any other failure, which stays failed and unscored.
 */
export function blockedScores(
  error: string,
): Pick<EvaluationTrial, "status" | "rewards" | "cyberBlocked"> | undefined {
  return cyberBlocked(error)
    ? { status: "completed", rewards: { reward: 0 }, cyberBlocked: true }
    : undefined;
}
export function completeLines(text: string): string {
  return text.slice(0, text.lastIndexOf("\n") + 1);
}
const TRIAL_LOG_CHARS = 100_000;
/** Keeps the last `limit` characters, starting on a whole line. */
function tailLines(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(-limit);
  const kept = cut.slice(cut.indexOf("\n") + 1);
  return `[${text.length - kept.length} earlier characters omitted]\n${kept}`;
}
/**
 * The readable trial log: Harbor's summary, the verifier's output, then Harbor's trial log.
 * Agent transcripts are left out (they are shown as steps), as is job.log when it only repeats a
 * trial log. Each section gets an equal share of the budget so none can evict the others.
 */
export function trialLog(stdout: string, files: ReadonlyMap<string, string>): string {
  const rank = (name: string) => {
    if (/\/verifier\/test-stdout\.txt$/.test(name)) return 1;
    if (/\/verifier\/[^/]+\.txt$/.test(name)) return 2;
    if (/(^|\/)trial\.log$/.test(name)) return 3;
    if (/(^|\/)job\.log$/.test(name)) return 4;
    return undefined;
  };
  const logs = [...files]
    .flatMap(([name, text]) => {
      const order = rank(name);
      return order === undefined ? [] : [{ order, name, text }];
    })
    .filter((file, _, all) => file.order !== 4 || !all.some((other) => other.order === 3))
    .sort((left, right) => left.order - right.order || left.name.localeCompare(right.name));
  const sections = [...(stdout.trim() ? [{ name: "Harbor output", text: stdout }] : []), ...logs];
  const share = Math.floor(TRIAL_LOG_CHARS / Math.max(1, sections.length));
  return sections
    .map(({ name, text }) => `--- ${name} ---\n${tailLines(text.trimEnd(), share)}`)
    .join("\n\n");
}
/** The error Pi's run ended on, if its last reply failed rather than finishing. */
export function piFailure(text: string): string | undefined {
  let last: Record<string, unknown> | undefined;
  for (const line of text.split("\n")) {
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(line));
    } catch {
      continue;
    }
    const message = record(event.message);
    if (event.type === "message_end" && message.role === "assistant") last = message;
  }
  const reason = last?.stopReason;
  if (reason !== "error" && reason !== "aborted") return undefined;
  return typeof last?.errorMessage === "string" && last.errorMessage
    ? last.errorMessage.slice(0, 2000)
    : `Model request ${reason}`;
}
/** Prefixed to a log collectOutput cut to its last megabyte. */
const TRUNCATED_OUTPUT = "[Earlier output truncated]\n";

export async function collectOutput(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  let remaining = 4 * 1024 * 1024;
  const walk = async (directory: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 3 || found.size >= 40 || remaining <= 0) return;
    const entries = (await readdir(directory, { withFileTypes: true }).catch(() => [])).sort(
      (left, right) => Number(right.name === "result.json") - Number(left.name === "result.json"),
    );
    for (const entry of entries) {
      if (remaining <= 0 || found.size >= 40) break;
      const path = join(directory, entry.name);
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory() && !(await lstat(path)).isSymbolicLink()) {
        await walk(path, `${name}/`, depth + 1);
      } else if (
        entry.isFile() &&
        /^(result\.json|trajectory\.json|agent\.txt|pi\.txt|codex\.txt|claude-code\.txt|trial\.log|job\.log|test-stdout\.txt|test-stderr\.txt|reward\.txt|reward\.json|rubric\.json)$/.test(
          entry.name,
        )
      ) {
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
          () => undefined,
        );
        if (!file) continue;
        try {
          const stat = await file.stat();
          if (!stat.isFile()) continue;
          const size = Math.min(stat.size, 1024 * 1024, remaining);
          const buffer = Buffer.alloc(size);
          const offset = /\.(txt|log)$/.test(name) ? Math.max(0, stat.size - size) : 0;
          const { bytesRead } = await file.read(buffer, 0, size, offset);
          found.set(
            name,
            `${offset ? TRUNCATED_OUTPUT : ""}${buffer.subarray(0, bytesRead).toString("utf8")}`,
          );
          remaining -= bytesRead;
        } finally {
          await file.close();
        }
      }
    }
  };
  await walk(root, "", 0);
  return found;
}

/** Transcripts past this size keep only their collected part. */
const WHOLE_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

/**
 * The collected files with each Harbor trial's transcript read whole, for cost and failure checks.
 * collectOutput cuts long transcripts and can skip them once its budget is spent.
 */
export async function wholeTranscripts(
  root: string,
  files: Map<string, string>,
  complete?: Set<string>,
): Promise<Map<string, string>> {
  const whole = new Map(files);
  const trials = await readdir(join(root, "solver"), { withFileTypes: true }).catch(() => []);
  for (const trial of trials) {
    const agent = `solver/${trial.name}/agent`;
    if (
      !trial.isDirectory() ||
      !(await lstat(join(root, agent)).catch(() => undefined))?.isDirectory()
    )
      continue;
    for (const name of [`${agent}/pi.txt`, `${agent}/trajectory.json`]) {
      const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW).catch(
        () => undefined,
      );
      if (!file) continue;
      try {
        const stat = await file.stat();
        if (stat.isFile() && stat.size <= WHOLE_TRANSCRIPT_BYTES) {
          whole.set(name, await file.readFile("utf8"));
          complete?.add(name);
        }
      } catch {
        // The collected part, if any, stands.
      } finally {
        await file.close();
      }
    }
  }
  return whole;
}
