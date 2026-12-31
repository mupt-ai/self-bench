import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { repoPath, requestJson } from "../../shared/api/client";
import { generationSelectionProblem } from "../../shared/generation/generation-defaults";
import { useBatches } from "../batches/BatchProvider";
import { BatchSheet, GenerateBatchButton } from "../batches/BatchSheet";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GenerationPanel } from "../generation/GenerationPanel";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { useSession } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { useDocsData } from "./DocsLayout";
import { DocsPicker, useDocsPicker } from "./DocsPicker";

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

/** The Generate Batch button and its sheet: which docs to read, and what generates the tasks. */
export function GenerateDocsBatch({ disabled = false }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <GenerateBatchButton disabled={disabled} onClick={() => setOpen(true)} />
      {open && <DocsBatchSheet close={() => setOpen(false)} />}
    </>
  );
}

function DocsBatchSheet({ close }: { close(): void }) {
  const { session } = useSession();
  const data = useDocsData();
  const batches = useBatches();
  const {
    org: { login: org },
  } = useOrg();
  const { label: repo, repo: dataset = "", pages } = useEvaluationScope();
  const { search } = useLocation();
  const navigate = useNavigate();
  const picker = useDocsPicker(org, repo);
  const { paths } = picker;
  const generation = useGenerationSettings(org, repo);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const problem =
    generation.options && generationSelectionProblem(generation.settings, generation.options);
  const ready = !!paths && data.loaded && !data.error && generation.valid;
  const submit = async () => {
    if (request.current || !ready) return;
    setError("");
    setBusy(true);
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    try {
      const { id, confirmed } = await pendingStart(
        { org, repo, dataset, paths, generation: generation.settings } as { paths: string },
        session.status === "signed-in" ? session.user.githubId : 0,
      );
      signal.throwIfAborted();
      await requestJson(`${repoPath(org, repo)}/docs-suggestions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal,
        body: JSON.stringify({ id, paths, generation: generation.settings }),
      });
      if (!signal.aborted) {
        confirmed();
        batches.refresh();
        // Discovery ends with tasks to choose from, so the batch's own page is where to wait.
        void navigate(`${pages}/batches/${id}${search}`);
      }
    } catch (cause) {
      if (!signal.aborted) setError((cause as Error).message);
    } finally {
      request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  };
  const shown = error || data.error || problem;
  const count = picker.selected.length;
  return (
    <BatchSheet
      fullName={repo}
      busy={busy}
      canGenerate={ready}
      onClose={close}
      onGenerate={() => void submit()}
      summary={
        <>
          {shown && (
            <p className="w-full text-sm text-destructive" role="alert">
              {shown}
            </p>
          )}
          <span className="text-sm text-muted-foreground">
            {paths ? `${count} ${count === 1 ? "Path" : "Paths"} Selected` : "Choose Docs"}
          </span>
        </>
      }
    >
      <div className="grid gap-8">
        <DocsPicker picker={picker} disabled={busy} />
        <GenerationPanel generation={generation} disabled={busy} />
      </div>
    </BatchSheet>
  );
}
