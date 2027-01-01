import { Check, ChevronRight, FileCode, GitCommitHorizontal, GitPullRequest } from "lucide-react";
import type { ReactNode } from "react";
import type { ReviewCase } from "../../../src/code-review/history";

export function caseLabel(entry: ReviewCase, format: "full" | "name" = "full") {
  const pull = `PR #${entry.pullNumber}`;
  const bug = entry.bugs[0];
  const name = bug?.title ?? bug?.impact;
  if (!name) return pull;
  return format === "name" ? name : `${pull} · ${name}`;
}

export function BugSummary({ bug }: { bug: ReviewCase["bugs"][number] }) {
  return (
    <>
      {bug.title && <h3 className="font-medium">{bug.title}</h3>}
      <p>{bug.impact}</p>
    </>
  );
}

const severity = {
  P0: { label: "Critical", style: "bg-destructive/10 text-destructive" },
  P1: { label: "Severe", style: "bg-warning/10 text-warning" },
  P2: { label: "Minor", style: "bg-muted text-muted-foreground" },
};

function EvidenceDisclosure({
  label,
  aside,
  children,
}: {
  label: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className="group/disclosure min-w-0">
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-md px-2 py-2 text-[13px] transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="size-3.5 shrink-0 text-faint transition-transform group-open/disclosure:rotate-90"
          aria-hidden="true"
        />
        <span className="flex min-w-0 flex-1 items-center gap-2 wrap-anywhere">{label}</span>
        {aside}
      </summary>
      <div className="px-3 pt-2 pb-4 sm:px-6">{children}</div>
    </details>
  );
}

function EvidenceField({
  label,
  fullWidth,
  children,
}: {
  label: string;
  fullWidth?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={fullWidth ? "col-span-full min-w-0 space-y-1" : "min-w-0 space-y-1"}>
      <dt className="text-xs font-medium text-faint">{label}</dt>
      <dd className="text-muted-foreground wrap-anywhere">{children}</dd>
    </div>
  );
}

export function CaseEvidence({ entry }: { entry: ReviewCase }) {
  const verification = entry.validation;
  return (
    <div className="@container min-w-0 space-y-5 bg-background p-4 text-sm sm:p-5">
      {entry.bugs.map((bug, index) => {
        const proof = entry.provenance[index];
        const votes = verification?.bugs[bug.id]?.votes ?? [];
        const badge = bug.severity && severity[bug.severity];
        const split = bug.path.lastIndexOf("/") + 1;
        return (
          <article className="min-w-0 border border-border bg-card" key={bug.id}>
            <header className="flex items-start gap-2.5 border-b border-border px-3 py-3 sm:px-4">
              <FileCode className="mt-0.5 size-4 shrink-0 text-faint" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <h3 className="font-mono text-[13px] font-medium wrap-anywhere">
                  {bug.path.slice(split)}:{bug.line}
                </h3>
                {split > 0 && (
                  <p className="font-mono text-xs text-faint wrap-anywhere">
                    {bug.path.slice(0, split)}
                  </p>
                )}
              </div>
              {badge && (
                <span
                  className={`shrink-0 rounded-sm px-2 py-0.5 text-xs font-medium ${badge.style}`}
                >
                  {badge.label} ({bug.severity})
                </span>
              )}
            </header>
            <div className="space-y-4 px-3 py-4 leading-relaxed wrap-anywhere sm:px-4">
              <div className="space-y-1 text-[15px]">
                <BugSummary bug={bug} />
              </div>
              <dl className="space-y-3">
                <EvidenceField label="Cause">{bug.mechanism}</EvidenceField>
                <EvidenceField label="Supporting Evidence">
                  <span className="whitespace-pre-wrap">{bug.evidence}</span>
                </EvidenceField>
              </dl>
              {!verification && proof && (
                <div className="space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
                  <p>
                    Related PR #{proof.fixPullNumber}
                    {proof.reviewer && ` · ${proof.reviewer.login}`}
                  </p>
                  {proof.regression?.tests.map((id) => (
                    <div className="font-mono" key={id}>
                      {id}
                    </div>
                  ))}
                </div>
              )}
            </div>
            {votes.length > 0 && (
              <section className="border-t border-border">
                <h4 className="px-3 pt-3 pb-2 text-xs font-medium text-muted-foreground sm:px-4">
                  Model Verification
                </h4>
                <div className="divide-y divide-border px-1.5 pb-1.5 sm:px-2">
                  {votes.map((vote) => (
                    <EvidenceDisclosure
                      key={vote.model}
                      label={
                        <code className="font-mono text-xs text-muted-foreground">
                          {vote.model}
                        </code>
                      }
                      aside={
                        <span
                          className={`inline-flex shrink-0 items-center gap-1 text-xs ${vote.regression ? "text-success" : "text-muted-foreground"}`}
                        >
                          {vote.regression && <Check className="size-3.5" aria-hidden="true" />}
                          {vote.regression ? "Verified" : "Not Verified"}
                        </span>
                      }
                    >
                      <dl className="grid gap-x-6 gap-y-3 text-[13px] leading-relaxed @3xl:grid-cols-2">
                        <EvidenceField label="Trigger" fullWidth>
                          {vote.trigger}
                        </EvidenceField>
                        <EvidenceField label="Before the Change">{vote.prior}</EvidenceField>
                        <EvidenceField label="After the Change">{vote.head}</EvidenceField>
                        {!!vote.followups.length && (
                          <EvidenceField label="Related Fixes" fullWidth>
                            {vote.followups.map((pull) => `#${pull}`).join(", ")}
                          </EvidenceField>
                        )}
                        {vote.anchor && (
                          <EvidenceField label="Code Evidence" fullWidth>
                            <code className="font-mono text-xs whitespace-pre-wrap">
                              {vote.anchor.path}: {vote.anchor.quote}
                            </code>
                          </EvidenceField>
                        )}
                      </dl>
                    </EvidenceDisclosure>
                  ))}
                </div>
              </section>
            )}
          </article>
        );
      })}
      <div className="divide-y divide-border border-y border-border">
        {verification?.followups.map(({ proof, context, patch }) => (
          <EvidenceDisclosure
            key={proof.fixPullNumber}
            label={
              <>
                <GitPullRequest className="size-3.5 shrink-0 text-faint" aria-hidden="true" />
                <span>
                  {proof.method === "revert" ? "Revert" : "Follow-up Fix"} #{proof.fixPullNumber}
                </span>
              </>
            }
          >
            <div className="space-y-2 text-[13px]">
              <p className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">{context}</p>
              <pre className="rounded-md border border-border bg-muted p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
                {patch}
              </pre>
            </div>
          </EvidenceDisclosure>
        ))}
        <EvidenceDisclosure
          label={
            <>
              <GitCommitHorizontal className="size-3.5 shrink-0 text-faint" aria-hidden="true" />
              <span className="text-muted-foreground">Compared Commits</span>
            </>
          }
        >
          <dl className="grid gap-3 text-xs @3xl:grid-cols-2">
            <EvidenceField label="Before the Change">
              <code className="font-mono">{entry.baseSha}</code>
            </EvidenceField>
            <EvidenceField label="Just Before Merge">
              <code className="font-mono">{entry.headSha}</code>
            </EvidenceField>
          </dl>
        </EvidenceDisclosure>
      </div>
    </div>
  );
}
