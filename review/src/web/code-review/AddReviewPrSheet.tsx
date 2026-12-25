import { useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GenerationSteps } from "../generation/GenerationSteps";
import { PrSelectionList } from "../generation/PrSelectionList";
import { useMergedPrList } from "../generation/useMergedPrList";
import { Dialog, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, fieldStyles, Input, Notice } from "../primitives/ui";
import { useOrg } from "../shell/SiteLayout";
import { useCodeReview } from "./CodeReviewLayout";

export function AddReviewPrSheet() {
  const { org } = useOrg();
  const { label, pages } = useEvaluationScope();
  const navigate = useNavigate();
  const { search } = useLocation();
  const close = () => void navigate(pages + search);
  const [submitted, setSubmitted] = useState(false);
  const { busy, error, act } = useCodeReview();
  const listing = useMergedPrList(org.login, label);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [step, setStep] = useState<1 | 2>(1);
  const [numbers, setNumbers] = useState("");
  const [fixes, setFixes] = useState(true);
  const [comments, setComments] = useState(true);
  const selected = new Set(
    numbers
      .trim()
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number),
  );
  const invalid =
    selected.size > 10 || [...selected].some((n) => !Number.isSafeInteger(n) || n <= 0);
  function toggle(n: number) {
    if (selected.has(n)) selected.delete(n);
    else selected.add(n);
    setNumbers([...selected].join(", "));
  }
  async function generate(replay: boolean) {
    if (
      replay &&
      !window.confirm("Run regression tests from these pull requests in isolated containers?")
    )
      return;
    const source = replay
      ? "regression"
      : fixes && comments
        ? "both"
        : fixes
          ? "incident"
          : "comment";
    setSubmitted(true);
    const result = await act<{
      cases: { id: string }[];
      rejected: { pullNumber: number; reason: string }[];
    }>("generate", { source, ...(selected.size ? { pullNumbers: [...selected] } : {}) });
    if (!result) return;
    if (replay) {
      void navigate(`${pages}?state=all`);
      return;
    }
    const report = [
      `Found ${result.cases.length} ${result.cases.length === 1 ? "case" : "cases"}.`,
      ...result.rejected.map((r) => `#${r.pullNumber}: ${r.reason}`),
    ].join("\n");
    void navigate(`${pages}?state=all`, { state: { report } });
  }
  return (
    <Dialog
      initialFocus={closeButton}
      onDismiss={close}
      busy={!!busy}
      size={step === 1 ? "wide" : "large"}
      aria-labelledby="add-pr-title"
    >
      <section className="flex min-w-0 flex-col">
        <DialogHeader
          title="Add PRs"
          titleId="add-pr-title"
          description={<span className="font-mono">{label}</span>}
          onClose={close}
          closeRef={closeButton}
          busy={!!busy}
        />
        <GenerationSteps step={step} firstStep="Select PRs" secondStep="Configure Scan" />
        {step === 1 ? (
          <>
            <label className={`${fieldStyles} mx-4 mb-3 sm:mx-6`} htmlFor="prs">
              <span className="flex items-center gap-1.5">
                PR Numbers{" "}
                <InfoTooltip label="Select or enter up to ten PR numbers. Leave blank to scan recent merged PRs." />
              </span>
              <Input
                id="prs"
                aria-label="PR Numbers"
                placeholder="Recent Merged PRs"
                value={numbers}
                onChange={(e) => setNumbers(e.target.value)}
              />
            </label>
            {invalid && <Notice>Enter up to ten positive PR numbers.</Notice>}
            <PrSelectionList
              {...listing}
              selected={selected}
              started={new Set()}
              busy={!!busy}
              onToggle={toggle}
            />
          </>
        ) : (
          <fieldset disabled={!!busy} className="space-y-3 px-4 pb-6 text-sm sm:px-6">
            <legend className="mb-3 font-medium">Scan for Bugs</legend>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={fixes} onChange={(e) => setFixes(e.target.checked)} />
              Bug Fixes
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={comments}
                onChange={(e) => setComments(e.target.checked)}
              />
              Applied Review Comments
            </label>
            <div className="flex items-center gap-2 border-t border-border pt-3">
              <Button size="small" onClick={() => void generate(true)}>
                Run Regression Tests
              </Button>
              <InfoTooltip label="Instead of scanning history for bugs, run tests from the selected or recent PRs in isolated containers." />
            </div>
          </fieldset>
        )}
        {submitted && error && <Notice>{error}</Notice>}
        <DialogFooter className="sticky bottom-0 flex-wrap justify-between">
          <span className="text-sm text-muted-foreground">
            {selected.size ? `${selected.size} Selected` : "Recent Merged PRs"}
          </span>
          <div className="ml-auto flex gap-3">
            {step === 2 && (
              <Button variant="ghost" disabled={!!busy} onClick={() => setStep(1)}>
                Back
              </Button>
            )}
            <Button
              variant="primary"
              disabled={!!busy || invalid || (step === 2 && !fixes && !comments)}
              onClick={() => (step === 1 ? setStep(2) : void generate(false))}
            >
              {busy ? "Starting…" : step === 1 ? "Continue" : "Generate Tasks"}
            </Button>
          </div>
        </DialogFooter>
      </section>
    </Dialog>
  );
}
