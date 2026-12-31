import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import type { DocsIdea } from "../../../src/contracts/docs-suggestions";
import { generationSelectionProblem } from "../../shared/generation/generation-defaults";
import { Button, buttonStyles, Notice, PageHeader } from "../../shared/ui/ui";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GenerationPanel } from "../generation/GenerationPanel";
import { GenerationSteps } from "../generation/GenerationSteps";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { useOrg } from "../shell/SiteLayout";
import { addDocsTask } from "./check";
import { useDocsData } from "./DocsLayout";
import { DocsPicker, useDocsPicker } from "./DocsPicker";
import { IdeaFields } from "./Idea";

/** Describe a task by hand; the author builds it from the chosen docs. */
export function AddDocsTask() {
  const data = useDocsData();
  const {
    org: { login: org },
  } = useOrg();
  const { label: repo, repo: dataset = "", pages } = useEvaluationScope();
  const { search } = useLocation();
  const navigate = useNavigate();
  const picker = useDocsPicker(org, repo);
  const { paths } = picker;
  const generation = useGenerationSettings(org, repo);
  const scope = { org, repo, dataset, paths, generation: generation.settings };
  const [step, setStep] = useState<1 | 2>(1);
  const [custom, setCustom] = useState<DocsIdea>({
    title: "",
    description: "",
    difficulty: "medium",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);
  const problem =
    generation.options && generationSelectionProblem(generation.settings, generation.options);
  const described =
    paths && data.loaded && !data.error && custom.title.trim() && custom.description.trim();
  const ready = described && generation.valid;
  const submit = async () => {
    if (request.current || !ready) return;
    setError("");
    setBusy(true);
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    try {
      await addDocsTask(scope, data.exists, custom.description, signal, custom);
      if (!signal.aborted) {
        data.reload();
        void navigate(pages, { replace: true });
      }
    } catch (cause) {
      if (!signal.aborted) setError((cause as Error).message);
    } finally {
      request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  };
  return (
    <>
      <PageHeader
        title="Add Custom Task"
        description="Describe a task an agent should complete using your docs."
      />
      <section className="panel">
        <GenerationSteps step={step} firstStep="Describe Task" />
        <div className="grid gap-5 px-4 sm:px-6">
          {step === 1 ? (
            <>
              <DocsPicker picker={picker} />
              <IdeaFields idea={custom} change={setCustom} />
            </>
          ) : (
            <GenerationPanel generation={generation} disabled={busy} />
          )}
          {(error || data.error || (step === 2 && problem)) && (
            <Notice>{error || data.error || problem}</Notice>
          )}
        </div>
        <div className="mt-6 flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-4 sm:px-6">
          {step === 1 ? (
            <>
              <Link className={buttonStyles.secondary} to={pages + search}>
                Cancel
              </Link>
              <Button variant="primary" disabled={!described} onClick={() => setStep(2)}>
                Continue
              </Button>
            </>
          ) : (
            <>
              <Button
                disabled={busy}
                onClick={() => {
                  setStep(1);
                  setError("");
                }}
              >
                Back
              </Button>
              <Button variant="primary" disabled={!ready || busy} onClick={submit}>
                {busy ? "Starting…" : "Generate Task"}
              </Button>
            </>
          )}
        </div>
      </section>
    </>
  );
}
