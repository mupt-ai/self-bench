import { FileText, Folder, Plus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  coveredPath,
  DOC_LIMITS,
  docsPriority,
  MAX_DOC_FILES,
} from "../../../../src/contracts/docs-checks";
import { repoPath, requestJson } from "../api";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, fieldStyles, SearchInput } from "../primitives/ui";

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
          if (!controller.signal.aborted)
            setResult({
              scope,
              choices: choices.sort((a, b) => docsPriority(a) - docsPriority(b)),
            });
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
  const { choices, selected, setSelection, available, error, retry } = picker;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(30);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLFieldSetElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  const close = useCallback((restore = true) => {
    restoreFocus.current = restore;
    setOpen(false);
    setQuery("");
    setLimit(30);
  }, []);
  useEffect(() => {
    if (restoreFocus.current) trigger.current?.focus();
    restoreFocus.current = false;
  });
  useEffect(() => {
    if (!open) return;
    if (!choices || error) {
      close(false);
      return;
    }
    search.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "nearest" });
    // Wait for click so collapsing the list can't move the target before pointerup.
    const outside = (event: MouseEvent) => {
      if (panel.current && !event.composedPath().includes(panel.current)) close(false);
    };
    document.addEventListener("click", outside, true);
    return () => document.removeEventListener("click", outside, true);
  }, [open, close, choices, error]);
  const matches = useMemo(() => {
    if (!open || !choices) return [];
    const chosen = new Set(selected);
    const needle = query.trim().toLowerCase();
    return choices.filter(
      (path) => path.toLowerCase().includes(needle) && !coveredPath(clean(path), chosen),
    );
  }, [open, choices, query, selected]);
  const files = matches.filter((path) => !path.endsWith("/"));
  const [expanded, setExpanded] = useState(false);
  const missing = selected.filter((path) => !available.has(path));
  return (
    <fieldset className={`${fieldStyles} min-w-0`} aria-label="Documentation" disabled={disabled}>
      <legend className="mb-1.5 flex items-center gap-1.5">
        Documentation{" "}
        <InfoTooltip
          label={`Folders include all contents. Only share files intended for task authors and agents. ${DOC_LIMITS} Runs require a 64 KB encoded environment.`}
        />
      </legend>
      {!choices ? (
        <span role="status">Loading files…</span>
      ) : error ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-destructive" role="alert">
            {error}
          </span>
          <Button size="small" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          {(!open || selected.length > 0) && (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {selected.length > 4 && (
                <>
                  <Button size="small" onClick={() => setExpanded(!expanded)}>
                    {expanded
                      ? "Hide Selection"
                      : `Show ${selected.length.toLocaleString()} Selected Paths`}
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      setSelection([]);
                      setExpanded(false);
                    }}
                  >
                    Clear All
                  </Button>
                </>
              )}
              {(selected.length <= 4 || expanded) && (
                <div className="flex max-h-44 min-w-0 flex-wrap gap-2 overflow-y-auto">
                  {selected.map((path) => {
                    const name = available.get(path);
                    const Icon = name?.endsWith("/") ? Folder : FileText;
                    return (
                      <button
                        key={path}
                        type="button"
                        aria-label={`Remove ${path}`}
                        onClick={() => {
                          setSelection(selected.filter((item) => item !== path));
                          close();
                        }}
                        className={`inline-flex min-h-9 min-w-0 max-w-full items-center gap-2 rounded-md border border-input px-2.5 text-left font-mono text-xs hover:bg-accent ${name ? "text-foreground" : "text-destructive"}`}
                      >
                        <Icon className="size-4 shrink-0" />
                        <span className="wrap-anywhere">{name ?? path}</span>
                        <X className="size-3.5 shrink-0" />
                      </button>
                    );
                  })}
                </div>
              )}
              {!open && choices.length > 0 && (
                <Button
                  ref={trigger}
                  className="px-3"
                  disabled={selected.length >= MAX_DOC_FILES}
                  onClick={() => setOpen(true)}
                >
                  <Plus />
                  {selected.length ? "Add Files" : "Choose Files"}
                </Button>
              )}
            </div>
          )}
          {missing.length > 0 && (
            <span role="alert" className="text-destructive wrap-anywhere">
              Unavailable: {missing.join(", ")}. Remove to continue.
            </span>
          )}
          {!choices.length && <span role="status">No supported files found.</span>}
          {open && (
            <fieldset
              ref={panel}
              aria-label="Repository Files"
              className="min-w-0 scroll-mb-24 space-y-1 rounded-md border border-input bg-card p-2"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  close();
                }
              }}
            >
              <SearchInput
                ref={search}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(30);
                }}
                aria-label="Search Files and Folders"
                placeholder="Search Files and Folders…"
              />
              {files.length > 1 &&
                (selected.length + files.length <= MAX_DOC_FILES ? (
                  <Button
                    size="small"
                    onClick={() => {
                      setSelection([...selected, ...files]);
                      close();
                    }}
                  >
                    Select All {files.length.toLocaleString()} Matching Files
                  </Button>
                ) : (
                  <span role="status">Narrow the search to select up to 4,096 files.</span>
                ))}
              <div className="max-h-40 overflow-y-auto overscroll-contain">
                {matches.slice(0, limit).map((path) => {
                  const Icon = path.endsWith("/") ? Folder : FileText;
                  return (
                    <button
                      type="button"
                      key={path}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left font-mono text-xs text-foreground hover:bg-accent focus-visible:bg-accent"
                      onClick={() => {
                        setSelection([
                          ...selected.filter((item) => !item.startsWith(`${clean(path)}/`)),
                          clean(path),
                        ]);
                        close();
                      }}
                    >
                      <Icon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="wrap-anywhere">{path}</span>
                    </button>
                  );
                })}
                {!matches.length && (
                  <p role="status" className="p-2">
                    No more matching files or folders.
                  </p>
                )}
                {matches.length > limit && (
                  <Button size="small" onClick={() => setLimit(limit + 30)}>
                    Show More
                  </Button>
                )}
              </div>
            </fieldset>
          )}
        </>
      )}
    </fieldset>
  );
}
