import { Context } from "@temporalio/activity";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import {
  type Difficulty,
  type DiscoveryResult,
  type PullRequestCandidate,
  pullRequestCandidateSchema,
  type RunRequest,
} from "../../contracts/index.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";
import type { SandboxExecutor } from "../../sandbox/index.js";
import type { SandboxJobOutcome } from "../../sandbox/jobs.js";
import {
  assertProvenanceMatchesPullRequest,
  type ProvenanceMessage,
} from "../../third_party/github/provenance.js";
import { assertPullRequestBelongsToRepository } from "../../third_party/github/repository.js";
import { tierSummary } from "../task/audit.js";
import { finishAgent, startAgent } from "./agent.js";
import { featureCandidates, featureDiscoveryPrompt, featureRun } from "./feature-discovery.js";
import { parseProvenance, readAsset } from "./helpers.js";
import { renderPrompt } from "./prompts.js";

export interface DiscoveryShardInput {
  /** The API already grouped this shard's PRs; otherwise the run's PRs are dealt round-robin. */
  readonly partitioned?: boolean;
  readonly run: RunRequest;
  readonly wave: number;
  readonly shardIndex: number;
  readonly shardCount: number;
  readonly targetCounts: Readonly<Record<Difficulty, number>>;
  readonly excludedSourcePrs: readonly number[];
}

const OUTPUT = "/work/discovery.json";
const LOG = "modal.log";
const planSchema = z.object({
  candidates: z.array(
    z.object({
      candidateId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
      difficulty: z.enum(["easy", "medium", "hard"]),
      sourcePr: z.number().int().positive(),
      sourceUrl: z.string().url(),
      baseCommit: z.string().regex(/^[0-9a-f]{40}$/i),
      completedCommit: z.string().regex(/^[0-9a-f]{40}$/i),
      provenance: z.object({
        sourceType: z.enum(["pi", "claude-code", "codex", "generic", "github-pull-request"]),
        sessionId: z.string().min(1),
        messageIndex: z.number().int().nonnegative(),
      }),
    }),
  ),
});

export interface FinishDiscoveryShardInput extends DiscoveryShardInput {
  readonly outcome: SandboxJobOutcome;
}

/** The discovery agent's instructions for one shard, with the requester's focus when set. */
export function discoveryPrompt(input: DiscoveryShardInput, count: number): string {
  const { run } = input;
  if (featureRun(run)) return featureDiscoveryPrompt(input, count);
  return renderPrompt("discovery", {
    repositoryUrl: run.repository.url,
    easy: input.targetCounts.easy,
    medium: input.targetCounts.medium,
    hard: input.targetCounts.hard,
    count,
    tiers: tierSummary(),
    inspect: run.focus
      ? "Shortlist PRs matching the focus below from their titles and bodies (jq over /work/provenance.jsonl), then inspect only the shortlist's diffs with gh and git."
      : "Inspect each PR's diff with gh and git.",
    // Quoted so the focus narrows the choice without replacing the rules above it.
    focus: run.focus
      ? [
          "# Focus",
          "",
          "The requester only wants candidates matching this description:",
          "",
          "```text",
          run.focus.replaceAll("```", "'''"),
          "```",
          "",
          "- Propose only PRs whose implementation core clearly matches it. Fewer or none is better than off-focus picks.",
          "- The rules above still apply.",
        ].join("\n")
      : "",
  });
}

async function shardProvenance(store: ArtifactStore, input: DiscoveryShardInput) {
  const all = parseProvenance(await store.get(input.run.provenance));
  return input.partitioned
    ? all
    : all.filter((_message, index) => index % input.shardCount === input.shardIndex);
}

/**
 * One discovery agent picks candidate PRs from its shard. The sandbox reports back through the
 * callback API; a shard that ends without a plan fails in the sandbox and Temporal retries it.
 */
export async function startDiscoveryShard(
  store: ArtifactStore,
  sandbox: SandboxExecutor,
  callback: SandboxCallback,
  input: DiscoveryShardInput,
): Promise<SandboxJobOutcome> {
  const { run, wave, shardIndex } = input;
  const shard = await shardProvenance(store, input);
  return await startAgent({
    store,
    sandbox,
    callback,
    run,
    label: `discover-${wave}-${shardIndex}`,
    prefix: `runs/${run.runId}/discovery/wave-${wave}/shard-${shardIndex}/attempt-${Context.current().info.attempt}`,
    logName: LOG,
    workspace: { kind: "clone", commit: run.repository.commit },
    extension: "/work/discovery.ts",
    tools: `read,bash,grep,find,ls,${featureRun(run) ? "submit_features" : "submit_discovery"}`,
    prompt: discoveryPrompt(input, shard.length),
    files: [
      {
        path: "/work/discovery.ts",
        contents: await readAsset("src/generation/extensions/discovery.ts"),
      },
      { path: "/work/excluded-source-prs.json", contents: JSON.stringify(input.excludedSourcePrs) },
      {
        path: "/work/provenance.jsonl",
        contents: `${shard.map((message) => JSON.stringify(message)).join("\n")}\n`,
      },
    ],
    outputs: [OUTPUT],
    inline: [OUTPUT],
    delivers: [[OUTPUT]],
    requireDelivery: true,
    environment: {
      SELFBENCH_DISCOVERY_EXCLUSIONS: "/work/excluded-source-prs.json",
      SELFBENCH_DISCOVERY_OUTPUT: OUTPUT,
    },
    timeoutMs: 45 * 60 * 1000,
  });
}

/** Stops the shard's sandbox and turns its plan into candidates with their requests. */
export async function finishDiscoveryShard(
  store: ArtifactStore,
  sandbox: SandboxExecutor,
  input: FinishDiscoveryShardInput,
): Promise<DiscoveryResult> {
  const { run } = input;
  const result = await finishAgent(store, sandbox, input.outcome, LOG);
  const shard = await shardProvenance(store, input);
  const prefix = input.outcome.prefix;
  const candidates = featureRun(run)
    ? await featureCandidates(store, input, shard, result.inline[OUTPUT])
    : await pullRequestCandidates(store, input, shard, result.inline[OUTPUT]);
  const report = await store.put(
    `${prefix}/report.json`,
    Buffer.from(`${JSON.stringify({ candidates, logs: result.log }, null, 2)}\n`),
    "application/json",
  );
  return { candidates, report };
}

async function pullRequestCandidates(
  store: ArtifactStore,
  input: DiscoveryShardInput,
  shard: readonly ProvenanceMessage[],
  output: unknown,
): Promise<PullRequestCandidate[]> {
  const { run, wave, shardIndex } = input;
  const plan = planSchema.parse(output);
  const excluded = new Set(input.excludedSourcePrs);
  const seen = new Set<number>();
  const candidates: PullRequestCandidate[] = [];
  for (const raw of plan.candidates) {
    assertPullRequestBelongsToRepository(run.repository.url, raw.sourceUrl, raw.sourcePr);
    // Over-quota, repeated, or excluded proposals are dropped rather than failing the shard.
    const perTier = candidates.filter(
      (candidate) => candidate.difficulty === raw.difficulty,
    ).length;
    if (
      seen.has(raw.sourcePr) ||
      excluded.has(raw.sourcePr) ||
      perTier >= input.targetCounts[raw.difficulty]
    )
      continue;
    const message = shard.find(
      (item) =>
        item.sourceType === raw.provenance.sourceType &&
        item.sessionId === raw.provenance.sessionId &&
        item.messageIndex === raw.provenance.messageIndex,
    );
    if (!message) throw new Error(`candidate ${raw.candidateId} references unknown provenance`);
    assertProvenanceMatchesPullRequest(message, raw.sourcePr, raw.sourceUrl);
    seen.add(raw.sourcePr);
    const candidateId = `w${wave}s${shardIndex}-${raw.candidateId}`;
    const provenance = await store.put(
      `runs/${run.runId}/provenance/${candidateId}.json`,
      Buffer.from(
        `${JSON.stringify({ source: message, messages: [{ role: "user", content: message.content }] })}\n`,
      ),
      "application/json",
    );
    candidates.push(
      pullRequestCandidateSchema.parse({
        ...raw,
        candidateId,
        request: message.content,
        provenance,
      }),
    );
  }
  return candidates;
}
