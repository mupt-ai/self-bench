import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProviderKey } from "@mupt-ai/dari-gateway/platform";
import type { ArtifactStore } from "../../artifacts/index.js";
import { platformModelKey } from "../../contracts/config/managed.js";
import { scopeOf } from "../../contracts/evaluation-scope.js";
import { FAILURE_SUMMARY_MODEL, findModel, type Model } from "../../contracts/models.js";
import { trialPassed, trialScore } from "../../contracts/scoring.js";
import type { Vault } from "../../db/vault.js";
import { modelApiKeyVariable } from "../../gateway/registry.js";
import type { runCommand } from "../../lib/process.js";
import { projectRoot } from "../../lib/project-paths.js";
import { getEvaluation, requireEvaluations } from "../store.js";
import { redactOutput } from "../trials/output.js";
import type { EvaluationTrial, FailedTrial, FailureSummary } from "../types.js";
import { explanationModel, headerSecrets } from "./explanation-model.js";
import { materialKey, storedFailureMaterial } from "./failure-material.js";
import { evaluationPrompt } from "./prompts.js";

const TIMEOUT_MS = 5 * 60_000;
/** The longest summary kept; the prompt asks for a few sentences. */
const SUMMARY_CHARS = 2_000;

export interface FailureSummaryOptions {
  readonly command: typeof runCommand;
  readonly vault?: Vault;
  /** The worker's environment, which holds the platform key; process.env by default. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly redact: (text: string) => string;
  readonly signal?: AbortSignal | undefined;
  /** Asks a provider whether it takes a key (`modelFailure`); the global fetch by default. */
  readonly fetch?: typeof fetch;
}

/**
 * A model call failed and its provider refuses the saved key a person chose. The page tells them
 * so; it is not a SelfBench failure (activity-errors.ts).
 */
export class ModelKeyRejectedError extends Error {
  override name = "ModelKeyRejectedError";
}

/**
 * What a model call a person asked for failed with. Pi reports a failure only as text, so the
 * provider is asked whether it takes the key. One it gives no answer on, or that has no check
 * (a custom endpoint), counts as taken, so the failure is still reported.
 */
export async function modelFailure(
  detail: string,
  provider: string,
  key: string,
  request: typeof fetch = fetch,
): Promise<Error> {
  const { result } = await checkProviderKey({ provider, key, fetch: request });
  return result === "rejected" ? new ModelKeyRejectedError(detail) : new Error(detail);
}

/**
 * Whether a trial completed, failed its tests, and has no explanation yet. A trial a cyber
 * classifier blocked is not explained: its error already says why.
 */
export function explainable(trial: EvaluationTrial): boolean {
  return (
    trial.status === "completed" &&
    trialScore(trial) !== undefined &&
    !trialPassed(trial) &&
    !trial.failureSummary &&
    !trial.cyberBlocked
  );
}

/**
 * Explains a trial that was saved failing its tests and adds the explanation to the trial: from the
 * material it kept, or else, given its task's bundle, from what its evaluation stored. Any other
 * trial is left alone. It needs no sandbox, so it runs apart from the trial, on its own.
 */
export async function explainTrialFailure(
  store: ArtifactStore,
  request: FailedTrial,
  options: FailureSummaryOptions,
): Promise<void> {
  const environment = options.env ?? process.env;
  const run = await getEvaluation(store, request, request.id);
  const trial = run?.trials[request.index];
  if (!trial || !explainable(trial)) return;
  let key: string | undefined;
  let selected: ReturnType<typeof explanationModel> | undefined;
  if (request.explanation) {
    const { orgId, credentialId, model } = request.explanation;
    if ((await options.vault?.scopeOrg?.(scopeOf(request))) !== orgId)
      throw new Error("Explanation repository or benchmark is unavailable in this organization.");
    const credential = await options.vault?.credentials.find(orgId, credentialId);
    if (!credential) throw new Error("Explanation API key is unavailable.");
    const secret = await options.vault?.credentials.secret(orgId, credentialId);
    selected = explanationModel(credential, model, environment, secret?.headers);
    key = secret?.value;
    if (!key) throw new Error("Explanation API key is unavailable.");
  } else key = platformModelKey(environment);
  if (!key) return;
  const secrets = [key, ...headerSecrets(selected)];
  const redact = (text: string) => options.redact(redactOutput(text, secrets));
  const kept = await store.getByKey(materialKey(request));
  const material = kept
    ? Buffer.from(kept).toString("utf8")
    : request.bundleKey &&
      options.redact(await storedFailureMaterial(store, request, request.bundleKey, trial));
  if (!material) return;
  const summary = await askModel(
    redact(material),
    key,
    environment,
    { ...options, redact },
    {
      system: evaluationPrompt("explain-failure"),
      ask: "Explain why this attempt failed its tests.",
      limit: SUMMARY_CHARS,
    },
    selected,
  );
  if (!summary) return;
  await requireEvaluations(store).setFailureSummary(request, request.id, request.index, summary);
}

/**
 * Pi answers `prompt` about the material through the explicitly selected key/model, or the legacy
 * platform model. It gets no tools and a home of its own, so the material cannot reach the
 * worker's files or environment. Undefined when Pi gives no answer.
 */
export async function askModel(
  material: string,
  key: string,
  environment: NodeJS.ProcessEnv,
  options: FailureSummaryOptions,
  prompt: {
    system: string;
    ask: string;
    /** The most characters of the answer kept; all of it by default. */
    limit?: number;
    /** How long Pi may take; five minutes by default. */
    timeoutMs?: number;
    /** Told what went wrong when Pi gives no answer: its error output, redacted. */
    onFailure?(detail: string): Promise<void>;
  },
  selected?: ReturnType<typeof explanationModel>,
): Promise<FailureSummary | undefined> {
  const model = findModel(FAILURE_SUMMARY_MODEL);
  if (!model) return undefined;
  const home = await mkdtemp(join(tmpdir(), "selfbench-failure-summary-"));
  try {
    const materialPath = join(home, "material.md");
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await Promise.all([
      writeFile(
        join(home, ".pi", "agent", "models.json"),
        selected?.models ?? JSON.stringify(piModels(model)),
      ),
      writeFile(
        join(home, ".pi", "agent", "settings.json"),
        JSON.stringify({
          retry: { enabled: false, provider: { maxRetries: 0 } },
          compaction: { enabled: false },
        }),
      ),
      writeFile(materialPath, material),
    ]);
    const result = await options.command(
      process.execPath,
      [
        join(
          projectRoot(import.meta.url),
          "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
        ),
        "--print",
        "--offline",
        "--no-session",
        "--no-tools",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-extensions",
        "--no-approve",
        "--provider",
        selected?.provider ?? "openrouter",
        "--model",
        selected?.model ?? model.openRouter,
        ...(selected?.thinking === "default" ? [] : ["--thinking", selected?.thinking ?? "high"]),
        "--system-prompt",
        prompt.system,
        `@${materialPath}`,
        prompt.ask,
      ],
      {
        cwd: home,
        env: {
          PATH: environment.PATH,
          HOME: home,
          LANG: "C.UTF-8",
          ...selected?.env,
          [modelApiKeyVariable(selected?.provider ?? "openrouter")]: key,
        },
        timeoutMs: prompt.timeoutMs ?? TIMEOUT_MS,
        allowFailure: true,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    const text = options.redact(result.stdout.trim()).slice(0, prompt.limit);
    if (result.exitCode !== 0 || !text) {
      const stderr = options.redact(result.stderr.trim()).slice(0, 500);
      console.warn(`Pi ended with status ${result.exitCode}: ${stderr}`);
      await prompt.onFailure?.(stderr || `Pi ended with status ${result.exitCode} and no answer.`);
      return undefined;
    }
    return { text, model: selected?.summaryModel ?? FAILURE_SUMMARY_MODEL };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * Pi's models.json entry for the model on OpenRouter, which Pi 0.84's catalog lacks. Without its
 * limits Pi would assume a 16k-token reply, which high reasoning can use up before it answers.
 */
function piModels(model: Model) {
  const rates = model.rates?.gateway;
  return {
    providers: {
      openrouter: {
        models: [
          {
            id: model.openRouter,
            name: model.label,
            reasoning: true,
            input: ["text"],
            contextWindow: 1_050_000,
            maxTokens: 128_000,
            ...(rates
              ? {
                  cost: {
                    input: rates[0],
                    output: rates[1],
                    cacheRead: rates[2],
                    cacheWrite: rates[3],
                  },
                }
              : {}),
          },
        ],
      },
    },
  };
}
