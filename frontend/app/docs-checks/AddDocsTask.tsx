import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import type { DocsIdea } from "../../../src/contracts/docs-suggestions";
import { repoPath, requestJson } from "../../shared/api/client";
import { generationSelectionProblem } from "../../shared/generation/generation-defaults";
import { Button, buttonStyles, Notice, PageHeader } from "../../shared/ui/ui";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GenerationPanel } from "../generation/GenerationPanel";
import { GenerationSteps } from "../generation/GenerationSteps";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { useSession } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { addDocsTask } from "./check";
import { useDocsData } from "./DocsLayout";
import { DocsPicker, useDocsPicker } from "./DocsPicker";
import { IdeaFields } from "./Idea";

// Keep the same server-side idempotency key through navigation, reloads and lost
// responses. Persist neither the docs selection nor generation settings.
async function pendingStart(scope: { paths: string }, user: number) {
  const payload = JSON.stringify([user, { ...scope, paths: scope.paths.split(",").sort() }]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  const key = `selfbench:docs-start:${Array.from(new Uint8Array(hash)).join("-")}`;
  const store = window.localStorage;
  const id = store.getItem(key) ?? crypto.randomUUID();
  store.setItem(key, id);
  return {
    id,
    confirmed: () => {
      if (store.getItem(key) === id) store.removeItem(key);
    },
  };
}
export function AddDocsTask({ manual }: { manual: boolean }) {
  const { session } = useSession();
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
    paths &&
    data.loaded &&
    !data.error &&
    (!manual || (custom.title.trim() && custom.description.trim()));
  const ready = described && generation.valid;
  const submit = async () => {
    if (request.current || !ready) return;
    setError("");
    setBusy(true);
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    try {
      if (manual) {
        await addDocsTask(scope, data.exists, custom.description, signal, custom);
        if (!signal.aborted) {
          data.reload();
          void navigate(pages, { replace: true });
        }
        return;
      }
      const { id, confirmed } = await pendingStart(
        scope,
        session.status === "signed-in" ? session.user.githubId : 0,
      );
      signal.throwIfAborted();
      await requestJson(`${repoPath(org, repo)}/docs-suggestions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal,
        body: JSON.stringify({
          id,
          paths,
          generation: scope.generation,
        }),
      });
      if (!signal.aborted) {
        confirmed();
        void navigate(`${pages}/batches/${id}${search}`, { replace: true });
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
        title={manual ? "Add Custom Task" : "Generate Batch"}
        description={
          manual
            ? "Describe a task an agent should complete using your docs."
            : "Discover tasks in your docs, then choose which ones to generate."
        }
      />
      <section className="panel">
        <GenerationSteps step={step} firstStep={manual ? "Describe Task" : "Choose Docs"} />
        <div className="grid gap-5 px-4 sm:px-6">
          {step === 1 ? (
            <>
              <DocsPicker picker={picker} />
              {manual && <IdeaFields idea={custom} change={setCustom} />}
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
              <Link
                className={buttonStyles.secondary}
                to={manual ? pages + search : `${pages}/batches${search}`}
              >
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
                {busy ? "Starting…" : manual ? "Generate Task" : "Start Discovery"}
              </Button>
            </>
          )}
        </div>
      </section>
    </>
  );
}
