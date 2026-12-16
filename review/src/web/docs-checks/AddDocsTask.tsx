import { Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import type { DocsIdea } from "../../../../src/contracts/docs-suggestions";
import { repoPath, requestJson } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GenerationPanel } from "../generation/GenerationPanel";
import { generationSelectionProblem } from "../generation/generation-defaults";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { Button, buttonStyles, Notice, PageHeader } from "../primitives/ui";
import { useOrg } from "../shell/SiteLayout";
import { addDocsTask } from "./check";
import { useDocsData } from "./DocsLayout";
import { DocsPicker, useDocsPicker } from "./DocsPicker";
import { IdeaFields } from "./Idea";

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
  const [manual, setManual] = useState(false);
  const [custom, setCustom] = useState<DocsIdea>({
    title: "",
    description: "",
    difficulty: "medium",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const submission = useRef<{ key: string; id: string } | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const problem =
    generation.options && generationSelectionProblem(generation.settings, generation.options);
  const ready =
    paths &&
    data.loaded &&
    !data.error &&
    generation.valid &&
    (!manual || (custom.title.trim() && custom.description.trim()));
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
      const key = JSON.stringify(scope);
      if (submission.current?.key !== key) submission.current = { key, id: crypto.randomUUID() };
      const { id } = submission.current;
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
      if (!signal.aborted) void navigate(`${pages}/suggestions/${id}`, { replace: true });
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
        title={manual ? "Write a Task" : "Add Tasks"}
        description={
          manual
            ? "Describe what an agent should do with your tool in another project."
            : "An agent reads your docs in a separate sandbox. You choose which ideas become tasks."
        }
      >
        <Link className={buttonStyles.secondary} to={pages + search}>
          Back to Dataset
        </Link>
      </PageHeader>
      <section className="panel grid min-w-0 gap-5 p-4 sm:p-5">
        <DocsPicker picker={picker} disabled={busy} />
        {manual && (
          <fieldset disabled={busy} className="min-w-0">
            <IdeaFields idea={custom} change={setCustom} />
          </fieldset>
        )}
        <div className="border-t border-border pt-4">
          <GenerationPanel generation={generation} disabled={busy} />
        </div>
        {(error || data.error || problem) && <Notice>{error || data.error || problem}</Notice>}
        <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
          <Button
            disabled={busy}
            onClick={() => {
              setManual(!manual);
              setError("");
            }}
          >
            {manual ? "Back" : "Write Your Own"}
          </Button>
          <Button variant="primary" disabled={!ready || busy} onClick={submit}>
            {!manual && <Sparkles aria-hidden="true" />}
            {busy ? "Starting…" : manual ? "Generate Task" : "Suggest Tasks"}
          </Button>
        </div>
      </section>
    </>
  );
}
