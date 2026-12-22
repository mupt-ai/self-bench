import { useEffect, useMemo, useState } from "react";
import { DOC_LIMITS } from "../../../../src/contracts/docs-checks";
import { repoPath, requestJson } from "../api";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, fieldStyles } from "../primitives/ui";
import { DocsTree } from "./DocsTree";

const clean = (name: string) => name.replace(/\/$/, "");

export function useDocsPicker(org: string, repo: string, pr = "") {
  const [selected, setSelection] = useState<string[]>([]);
  const [result, setResult] = useState<{ scope: string; choices: string[]; error?: string }>();
  const [retry, setRetry] = useState(0);
  const url = `${repoPath(org, repo)}/docs-snapshots`;
  const scope = `${url}:${pr}:${retry}`;
  useEffect(() => {
    const controller = new AbortController();
    const valid = !pr || /^[1-9]\d{0,9}$/.test(pr);
    const timer = setTimeout(
      async () => {
        try {
          if (!valid) throw new Error("Enter a positive PR number.");
          const { choices } = await requestJson<{ choices: string[] }>(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({ browse: true, ...(pr ? { pr: Number(pr) } : {}) }),
          });
          if (!controller.signal.aborted) setResult({ scope, choices });
        } catch (error) {
          if (!controller.signal.aborted)
            setResult({ scope, choices: [], error: (error as Error).message });
        }
      },
      pr ? 400 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, pr, scope]);
  const current = result?.scope === scope ? result : undefined;
  const choices = current?.choices;
  const available = useMemo(() => new Map(choices?.map((path) => [clean(path), path])), [choices]);
  const valid = !!choices && selected.length > 0 && selected.every((path) => available.has(path));
  return {
    choices,
    available,
    selected,
    setSelection,
    paths: valid ? selected.join(",") : "",
    error: current?.error,
    retry: () => setRetry((n) => n + 1),
  };
}

type Picker = ReturnType<typeof useDocsPicker>;
export function DocsPicker({ picker, disabled = false }: { picker: Picker; disabled?: boolean }) {
  const { choices, error, retry } = picker;
  return (
    <fieldset className={`${fieldStyles} min-w-0`} aria-label="Documentation" disabled={disabled}>
      <legend className="mb-1.5 flex items-center gap-1.5">
        Documentation{" "}
        <InfoTooltip
          label={`Folders include all contents. Only share files intended for task authors and agents. ${DOC_LIMITS} Runs require a 64 KB encoded environment.`}
        />
      </legend>
      {!choices ? (
        <span role="status" className="font-normal text-muted-foreground">
          Loading files…
        </span>
      ) : error ? (
        <div className="flex flex-wrap items-center gap-2 font-normal">
          <span className="text-destructive" role="alert">
            {error}
          </span>
          <Button size="small" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : !choices.length ? (
        <span role="status" className="font-normal text-muted-foreground">
          No supported files found.
        </span>
      ) : (
        <DocsTree
          choices={choices}
          selected={picker.selected}
          setSelection={picker.setSelection}
          available={picker.available}
          disabled={disabled}
        />
      )}
    </fieldset>
  );
}
