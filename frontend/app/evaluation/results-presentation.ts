import type { CredentialInfo } from "../../../src/db/credentials";
import { settingOf } from "../../../src/evaluation/setting";
import { isGateway } from "../../../src/gateway/registry";
import { harnessLabels } from "../../../src/gateway/routing";
import type { EvaluationRun } from "../../shared/api/evaluation";
import { vendorColor, vendorName } from "../../shared/lib/results-format";
import { endpointLabel, providers, signIns } from "../credentials/credential-presentation";
import type { Configuration, Outcome, TaskResult } from "./results-model";
import { thinkingLabel } from "./run-presentation";

export const outcomeLabels: Record<Outcome, string> = {
  passed: "Passed",
  failed: "Failed",
  unscored: "Not Scored",
  error: "Error",
  cancelled: "Cancelled",
  running: "Running",
  queued: "Queued",
  unrun: "Left Out",
  added: "Added Later",
};

/**
 * A task by its pull request when its id names one ("owner-repo-pr-123-short-title"): "PR #123",
 * and the title that follows the number, if any. Other ids stay as they are.
 */
export function taskParts(taskId: string): { name: string; title?: string } {
  const match = /(?:^|-)pr-(\d+)(?:-(.+))?$/.exec(taskId);
  if (!match) return { name: taskId };
  return { name: `PR #${match[1]}`, ...(match[2] ? { title: match[2] } : {}) };
}

function harnessName(harness: string): string {
  return harnessLabels[harness as keyof typeof harnessLabels] ?? harness;
}

/** The configuration's model and harness, for sentences about it. */
export function configurationName(configuration: Configuration): string {
  const condition = configuration.condition ? ` · ${configuration.condition.name}` : "";
  return `${configuration.label} · ${harnessName(configuration.harness)}${condition}`;
}

/**
 * How a run reached its model: a custom endpoint's host, a sign-in, a gateway, or the provider's
 * API key. Its model credential, while it exists, gives the endpoint, and the sign-in for runs
 * from before runs recorded it; a run whose sign-in is unknown shows its provider.
 */
export function routeLabel(
  run: EvaluationRun,
  credential?: Pick<CredentialInfo, "auth" | "endpoint">,
): string {
  const provider = run.credentials?.provider ?? "";
  if (provider === "custom") {
    return credential?.endpoint ? endpointLabel(credential.endpoint) : "Custom Endpoint";
  }
  const auth = run.credentials?.auth ?? credential?.auth;
  // Every run on a Dari connection, including those saved when a connection was one per kind, by
  // its model's vendor: which plan or key served it, Dari does not say.
  if (auth === "dari-link") {
    const [harness] = run.harnesses;
    const setting = harness && settingOf(run, harness);
    const model = setting
      ? { provider: setting.provider, model: { name: setting.modelName } }
      : undefined;
    return `${model ? vendorName(model) : "Dari"} via Dari`;
  }
  const signIn = signIns.find((entry) => entry.id === auth);
  if (signIn) return signIn.label;
  const name = providers.find((entry) => entry.id === provider)?.label ?? provider;
  // A gateway's key, or Bedrock's AWS credential, is named for the service alone.
  return auth === "api-key" && !isGateway(provider) && provider !== "amazon-bedrock"
    ? `${name} API Key`
    : name;
}

/** Reasoning, harness and the routes its runs took, under the model's name. */
export function configurationDetail(configuration: Configuration): string {
  return [
    thinkingLabel(configuration.thinking),
    harnessName(configuration.harness),
    configuration.routes.join(", "),
  ].join(" · ");
}

export function configurationColor(configuration: Configuration): string {
  return vendorColor({
    provider: configuration.provider,
    model: { name: configuration.modelName },
  });
}

const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** "Sep 27, 14:05": when a batch started or something happened. */
export function momentLabel(iso: string): string {
  const date = new Date(iso);
  return `${day.format(date)}, ${time.format(date)}`;
}

export function minutesLabel(minutes: number | undefined): string {
  if (minutes === undefined) return "—";
  if (minutes < 1) return "<1 min";
  if (minutes < 120) return `${Math.round(minutes)} min`;
  return `${Math.floor(minutes / 60)} h ${Math.round(minutes % 60)} min`;
}

/**
 * How many of the scored results a provider's cyber classifier blocked, as a count beside the pass
 * rate. A block is a failure (reward 0), so it counts among the scored; undefined when none did.
 */
export function blockedNote(results: readonly TaskResult[]): string | undefined {
  const blocked = results.filter(({ trial }) => trial.cyberBlocked).length;
  if (blocked === 0) return undefined;
  const scored = results.filter(({ outcome }) => outcome === "passed" || outcome === "failed");
  return `Blocked: ${blocked}/${scored.length}`;
}

/** "36 passed · 3 failed · 1 error": the outcomes among some results, in a fixed order. */
export function outcomeSummary(results: readonly TaskResult[], showScores = false): string {
  const words: [Outcome, string, string][] = [
    ["passed", "passed", "passed"],
    ["failed", "failed", "failed"],
    ["unscored", "not scored", "not scored"],
    ["error", "error", "errors"],
    ["running", "running", "running"],
    ["queued", "queued", "queued"],
    ["cancelled", "cancelled", "cancelled"],
  ];
  const parts = words.flatMap(([outcome, one, many]) => {
    const count = results.filter((result) => result.outcome === outcome).length;
    return count ? [`${count} ${count === 1 ? one : many}`] : [];
  });
  if (showScores) {
    const scored = results.filter(
      ({ outcome }) => outcome === "passed" || outcome === "failed",
    ).length;
    const other = parts.filter((part) => !/ (passed|failed)$/.test(part));
    return [...(scored ? [`${scored} scored`] : []), ...other].join(" · ");
  }
  return parts.join(" · ");
}

/** The first line of an error, which is what repeats when many trials hit one cause. */
export function errorMessage(error: string | undefined): string {
  const line = (error ?? "").trim().split("\n")[0]?.trim() ?? "";
  if (!line) return "No error message";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}
