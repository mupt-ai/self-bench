import type { EvaluationTrial } from "../api/evaluation";
import { dollars } from "./benchmark";

export function TokenCosts({
  trial,
}: {
  trial: Partial<
    Pick<
      EvaluationTrial,
      | "tokenUsage"
      | "apiCostUsd"
      | "costSource"
      | "cacheWritesInferred"
      | "billedCostUsd"
      | "subagentCalls"
    >
  >;
}) {
  if (!trial.tokenUsage) return null;
  const usage = trial.tokenUsage;
  const counts = [
    ["Uncached Input", usage.input],
    ["Cached Input", usage.cacheRead],
    [trial.cacheWritesInferred ? "Cache Writes (Inferred)" : "Cache Writes", usage.cacheWrite],
    ["Output", usage.output],
  ] as const;
  return (
    <section aria-label="Token Usage and Estimated Cost">
      <h4 className="text-sm font-semibold">Token Usage</h4>
      <dl className="my-3 grid grid-cols-2 gap-4 border border-border bg-background p-4 sm:grid-cols-3 xl:grid-cols-5 [&_dt]:text-xs [&_dt]:text-muted-foreground [&_dd]:mt-1 [&_dd]:font-mono [&_dd]:text-sm [&_dd]:tabular-nums [&_dd]:text-foreground">
        {counts.map(([label, count]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{count.toLocaleString()}</dd>
          </div>
        ))}
        <div>
          <dt>Estimated Model Cost</dt>
          <dd>{trial.apiCostUsd === undefined ? "Not Available" : dollars(trial.apiCostUsd)}</dd>
        </div>
        {trial.billedCostUsd !== undefined && (
          <div>
            <dt>Billed by Gateway</dt>
            <dd>{dollars(trial.billedCostUsd)}</dd>
          </div>
        )}
        {trial.subagentCalls !== undefined && (
          <div>
            <dt>Subagent Model Calls</dt>
            <dd>{trial.subagentCalls.toLocaleString()}</dd>
          </div>
        )}
      </dl>
      <p className="mb-6 text-xs text-muted-foreground">
        {trial.cacheWritesInferred &&
          "Codex sign-in does not report cache writes; eligible uncached input is counted as inferred cache writes. Exact cache-write tokens may differ due to provider rounding. "}
        {trial.apiCostUsd === undefined
          ? "Cost unavailable: incomplete pricing or usage records."
          : trial.costSource === "router-reference-rates"
            ? "Dari-reported per-request reference-rate estimate for the selected models. Not an invoice or subscription charge; sandbox and selector infrastructure excluded."
            : trial.costSource === "gateway"
              ? "Gateway-reported model cost. Sandbox charges excluded."
              : `${trial.costSource === "harbor" ? "Harbor’s per-request" : "Reference-rate"} estimate from token usage. Not an invoice; sandbox charges excluded.`}
        {trial.billedCostUsd !== undefined &&
          " The gateway’s charge can differ: it reflects the provider it routed to and any discount."}
        {trial.subagentCalls !== undefined &&
          (trial.subagentCalls === 0
            ? " The agent never called its subagent model, so this trial ran on the run’s own model alone."
            : " Tokens and cost cover both the run’s model and its subagent model.")}
      </p>
    </section>
  );
}
