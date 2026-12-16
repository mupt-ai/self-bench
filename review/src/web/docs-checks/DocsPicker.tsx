import { ChevronDown, FileText, Folder, Plus, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { docsPaths } from "../../../../src/contracts/docs-checks";
import { repoPath, requestJson } from "../api";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, fieldStyles, SearchInput } from "../primitives/ui";

function saved(key: string) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? docsPaths(raw) : undefined;
  } catch {
    return undefined;
  }
}
const clean = (name: string) => name.replace(/\/$/, "");
function priority(path: string) {
  if (/^readme(?:\.(?:mdx?|rst|txt|adoc))?$/i.test(path)) return 0;
  if (/^(?:docs?|documentation|guides?)\/$/i.test(path)) return 1;
  if (/^(?:docs?|documentation|guides?)\/.*\/$/i.test(path)) return 1;
  if (/\.(mdx?|rst|adoc)$/i.test(path)) return 2;
  return 3;
}

export function useDocsPicker(org: string, repo: string, key: string, pr = "") {
  const [selection, setSelection] = useState(() => saved(key));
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
            setResult({ scope, choices: choices.sort((a, b) => priority(a) - priority(b)) });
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
  const readme = choices?.find((path) => priority(path) === 0);
  const selected = useMemo(() => selection ?? (readme ? [readme] : []), [selection, readme]);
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
  const id = useId();
  useEffect(() => {
    if (open) {
      search.current?.focus({ preventScroll: true });
      panel.current?.scrollIntoView({ block: "nearest" });
    }
  }, [open]);
  const close = () => {
    setOpen(false);
    setQuery("");
    setLimit(30);
    trigger.current?.focus();
  };
  const matches = useMemo(() => {
    if (!open || !choices) return [];
    const needle = query.trim().toLowerCase();
    return choices.filter(
      (path) =>
        path.toLowerCase().includes(needle) &&
        !selected.some((item) => clean(path) === item || path.startsWith(`${item}/`)),
    );
  }, [open, choices, query, selected]);
  const missing = selected.filter((path) => !available.has(path));
  return (
    <fieldset className={`${fieldStyles} min-w-0`} aria-label="Documentation" disabled={disabled}>
      <legend className="mb-1.5 flex items-center gap-1.5">
        Documentation{" "}
        <InfoTooltip label="Pick up to 20 files or folders. A folder includes everything inside it. Only share files intended for the task author and agents. Up to 64 files, 1 MB total, 64 KB compressed and encoded." />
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
          <div className="flex min-w-0 flex-wrap items-center gap-2">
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
                    trigger.current?.focus();
                  }}
                  className={`inline-flex min-h-9 min-w-0 max-w-full items-center gap-2 rounded-md border border-input px-2.5 text-left font-mono text-xs hover:bg-accent ${name ? "text-foreground" : "text-destructive"}`}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="wrap-anywhere">{name ?? path}</span>
                  <X className="size-3.5 shrink-0" />
                </button>
              );
            })}
            {choices.length > 0 && (
              <Button
                ref={trigger}
                className="px-3"
                aria-expanded={open}
                aria-controls={open ? id : undefined}
                disabled={selected.length >= 20 && !open}
                onClick={() => (open ? close() : setOpen(true))}
              >
                {open ? <ChevronDown /> : <Plus />}
                {open ? "Done" : selected.length ? "Add Files" : "Choose Files"}
              </Button>
            )}
          </div>
          {missing.length > 0 && (
            <span role="alert" className="text-destructive wrap-anywhere">
              Unavailable: {missing.join(", ")}. Remove to continue.
            </span>
          )}
          {!choices.length && <span role="status">No supported files found.</span>}
          {open && (
            <fieldset
              ref={panel}
              id={id}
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
