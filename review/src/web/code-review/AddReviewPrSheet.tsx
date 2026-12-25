import { useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GenerationSteps } from "../generation/GenerationSteps";
import { Dialog, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, Notice } from "../primitives/ui";
import { useCodeReview } from "./CodeReviewLayout";
import { ReviewPrPicker } from "./ReviewPrPicker";

export function AddReviewPrSheet() {
  const { label, pages } = useEvaluationScope();
  const navigate = useNavigate();
  const { search } = useLocation();
  const close = () => void navigate(pages + search);
  const [submitted, setSubmitted] = useState(false);
  const { busy, error, act } = useCodeReview();
  const closeButton = useRef<HTMLButtonElement>(null);
  const [step, setStep] = useState<1 | 2>(1);
  const [selected, setSelected] = useState(new Set<number>());
  const [fixes, setFixes] = useState(true);
  const [comments, setComments] = useState(true);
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
    }>("generate", { source, pullNumbers: [...selected] });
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
        <div className={step === 1 ? "flex min-h-0 flex-col" : "hidden"}>
          <ReviewPrPicker selected={selected} onChange={setSelected} limit={10} busy={!!busy} />
        </div>
        {step === 2 && (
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
              <InfoTooltip label="Instead of scanning history for bugs, run tests from the selected PRs in isolated containers." />
            </div>
          </fieldset>
        )}
        {submitted && error && <Notice>{error}</Notice>}
        <DialogFooter className="sticky bottom-0 flex-wrap justify-between">
          <span className="text-sm text-muted-foreground">{selected.size} Selected</span>
          <div className="ml-auto flex gap-3">
            {step === 2 && (
              <Button variant="ghost" disabled={!!busy} onClick={() => setStep(1)}>
                Back
              </Button>
            )}
            <Button
              variant="primary"
              disabled={
                !!busy ||
                !selected.size ||
                selected.size > 10 ||
                (step === 2 && !fixes && !comments)
              }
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
