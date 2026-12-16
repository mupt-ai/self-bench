import { Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import {
  type DocsIdea,
  docsSuggestions,
  NO_SUGGESTIONS,
} from "../../../../src/contracts/docs-suggestions";
import { repoPath, requestJson } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GenerationPanel } from "../generation/GenerationPanel";
import { generationSelectionProblem } from "../generation/generation-defaults";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { Dialog, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { Button, Notice } from "../primitives/ui";
import { useOrg } from "../shell/SiteLayout";
import { addDocsTask, loadDocs } from "./check";
import { useDocsData } from "./DocsLayout";
import { DocsPicker, useDocsPicker } from "./DocsPicker";
import { Idea, IdeaFields } from "./Idea";

type Draft = { id: number; idea: DocsIdea; selected: boolean };
interface Suggestions {
  paths: string;
  source: Awaited<ReturnType<typeof loadDocs>>;
  drafts: Draft[];
}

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
  const [result, setResult] = useState<Suggestions>();
  const current = result?.paths === paths ? result : undefined;
  const [busy, setBusy] = useState<"suggest" | "generate">();
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  const close = () => void navigate(pages + search, { replace: true });
  const selected = manual
    ? [custom]
    : (current?.drafts.filter((item) => item.selected).map((item) => item.idea) ?? []);
  const suggest = !manual && !current;
  const problem =
    generation.options && generationSelectionProblem(generation.settings, generation.options);
  const ready =
    paths &&
    data.loaded &&
    !data.error &&
    generation.valid &&
    (suggest ||
      (selected.length && selected.every((idea) => idea.title.trim() && idea.description.trim())));
  const submit = async () => {
    if (busy || !ready) return;
    setError("");
    setBusy(suggest ? "suggest" : "generate");
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    let started = 0;
    try {
      if (suggest) {
        const source = await loadDocs(scope, undefined, true, signal);
        const excerpt = source.snapshots[0]?.excerpt;
        if (!excerpt) throw new Error("Select readable documentation.");
        const { suggestions } = docsSuggestions.parse(
          await requestJson(`${repoPath(org, repo)}/docs-suggestions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal,
            body: JSON.stringify({ excerpt, generation: generation.settings }),
          }),
        );
        if (!suggestions.length) throw new Error(NO_SUGGESTIONS);
        if (!signal.aborted)
          setResult({
            source,
            paths,
            drafts: suggestions.map((idea, id) => ({ id, idea, selected: false })),
          });
        return;
      }
      for (const idea of selected) {
        await addDocsTask(
          scope,
          data.exists || started > 0,
          idea.description,
          signal,
          idea,
          manual ? undefined : current?.source,
        );
        started++;
        if (!manual)
          setResult(
            (previous) =>
              previous && {
                ...previous,
                drafts: previous.drafts.filter((row) => row.idea !== idea),
              },
          );
      }
      if (!signal.aborted) void navigate(pages, { replace: true });
    } catch (cause) {
      if (!signal.aborted)
        setError(`${started ? `${started} already submitted. ` : ""}${(cause as Error).message}`);
    } finally {
      if (!signal.aborted) {
        if (started) data.reload();
        setBusy(undefined);
      }
    }
  };
  return (
    <Dialog
      initialFocus={closeButton}
      onDismiss={close}
      busy={busy === "generate"}
      size="large"
      aria-labelledby="docs-add-title"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && busy !== "generate") {
          event.preventDefault();
          close();
        }
      }}
    >
      <DialogHeader
        title={manual ? "Write a Task" : current ? "Choose Tasks" : "Add Tasks"}
        titleId="docs-add-title"
        description={<span className="font-mono wrap-anywhere">{repo}</span>}
        onClose={close}
        closeRef={closeButton}
        busy={busy === "generate"}
      />
      <div className="grid min-w-0 gap-5 px-4 py-5 sm:px-6">
        <DocsPicker
          picker={{
            ...picker,
            setSelection: (change) => {
              setResult(undefined);
              setError("");
              picker.setSelection(change);
            },
          }}
          disabled={!!busy}
        />
        {manual ? (
          <fieldset disabled={!!busy} className="min-w-0">
            <IdeaFields idea={custom} change={setCustom} />
          </fieldset>
        ) : (
          current && (
            <fieldset disabled={!!busy} className="grid min-w-0 gap-2">
              <legend className="mb-2 text-sm font-medium">What Should Agents Try?</legend>
              {current.drafts.map((row) => {
                const update = (next: Draft) =>
                  setResult({
                    ...current,
                    drafts: current.drafts.map((item) => (item === row ? next : item)),
                  });
                return (
                  <Idea
                    key={row.id}
                    idea={row.idea}
                    selected={row.selected}
                    toggle={() => update({ ...row, selected: !row.selected })}
                    change={(idea) => update({ ...row, idea, selected: true })}
                  />
                );
              })}
            </fieldset>
          )
        )}
        <div className="border-t border-border pt-4">
          <GenerationPanel generation={generation} disabled={!!busy} />
        </div>
        {(error || data.error || problem) && <Notice>{error || data.error || problem}</Notice>}
      </div>
      <DialogFooter className="sticky bottom-0 flex-wrap justify-between gap-2 bg-card">
        <Button
          disabled={!!busy}
          onClick={() => {
            setManual(!manual);
            setError("");
          }}
        >
          {manual ? "Back" : "Write Your Own"}
        </Button>
        <Button variant="primary" disabled={!ready || !!busy} onClick={submit}>
          {suggest && <Sparkles aria-hidden="true" />}
          {busy === "suggest"
            ? "Reading Docs…"
            : busy
              ? "Starting…"
              : suggest
                ? "Suggest Tasks"
                : manual
                  ? "Generate Task"
                  : `Generate ${selected.length || ""} ${selected.length === 1 ? "Task" : "Tasks"}`}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
