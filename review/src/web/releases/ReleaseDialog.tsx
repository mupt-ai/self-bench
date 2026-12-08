import { CircleAlert, X } from "lucide-react";
import React from "react";
import { formatAgo, plural } from "../api";
import { Dialog, DialogBody } from "../primitives/Dialog";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, Notice } from "../primitives/ui";
import { ReleaseRequestError, type ReleaseSummary, type ReleaseView, releaseRequest } from "./api";
import {
  PUBLISH_DEFAULTS,
  PublishOptions,
  privacyNote,
  REPOSITORY_SUBJECT,
  type ReleaseSubject,
} from "./PublishOptions";
import { Notes, Unsolved } from "./ReleaseNotes";
import { SettingsPicker } from "./SettingsPicker";
import { selectionOf } from "./selection";

/**
 * Publishes the repository's results on selfbench.dev. Fetches its own fresh preview, lets the
 * releaser tick settings, and shows exactly what would be public. A 409 swaps in the server's
 * fresh preview and says why; pressing Release again is the deliberate retry.
 */
export function ReleaseDialog({
  url,
  repo,
  summary,
  subject = REPOSITORY_SUBJECT,
  workspace,
  onReleased,
  onClose,
}: {
  url: string;
  /** What the release publishes, under the title, when it is not a repository's or a group's. */
  summary?: string;
  /** What the release is of, as its privacy note names it; a repository by default. */
  subject?: ReleaseSubject;
  /** The repository's full name, for links to its unsolved tasks in the app; a group has none. */
  repo?: string;
  /** The publishing workspace: a GitHub org, or the person's own account. */
  workspace: { login: string; kind: "org" | "user" };
  onReleased(release: ReleaseSummary, unchanged: boolean): void;
  onClose(): void;
}) {
  const cancel = React.useRef<HTMLButtonElement>(null);
  const [view, setView] = React.useState<ReleaseView>();
  const [ticked, setTicked] = React.useState<Set<string>>(new Set());
  const [publish, setPublish] = React.useState(PUBLISH_DEFAULTS);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [query, setQuery] = React.useState("");
  const show = React.useCallback((next: ReleaseView, keep?: ReadonlySet<string>) => {
    setView(next);
    const available = new Set(next.preview.settings.map((setting) => setting.key));
    setTicked(
      keep
        ? new Set([...keep].filter((key) => available.has(key)))
        : new Set(next.preview.settings.filter((setting) => setting.ticked).map((s) => s.key)),
    );
  }, []);
  React.useEffect(() => {
    let disposed = false;
    releaseRequest<ReleaseView>(`${url}/preview`).then(
      (next) => !disposed && show(next),
      (cause) => !disposed && setError(cause instanceof Error ? cause.message : "Could not load"),
    );
    return () => {
      disposed = true;
    };
  }, [url, show]);

  const selection = view ? selectionOf(view.preview, ticked) : undefined;
  // What a freshly opened dialog ticks; Reset returns here.
  const defaults = React.useMemo(
    () =>
      new Set(
        view?.preview.settings.filter((setting) => setting.ticked).map((setting) => setting.key),
      ),
    [view],
  );
  const unchanged =
    query === "" &&
    publish.tasks === PUBLISH_DEFAULTS.tasks &&
    publish.trials === PUBLISH_DEFAULTS.trials &&
    publish.summaries === PUBLISH_DEFAULTS.summaries &&
    ticked.size === defaults.size &&
    [...ticked].every((key) => defaults.has(key));
  // How many of the ticked settings the latest Model Summaries report covers.
  const summarized = view?.summaries && {
    covered: view.summaries.configurations.filter((key) => ticked.has(key)).length,
    ticked: ticked.size,
    summarizedAt: view.summaries.summarizedAt,
  };
  const publishSummaries = publish.summaries && !!summarized?.covered;
  const blocked = !selection || selection.settings === 0 || selection.tasks.length === 0;
  const release = async () => {
    if (!view) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await releaseRequest<{ release: ReleaseSummary; unchanged?: boolean }>(url, {
        settings: [...ticked],
        head: view.head?.id ?? null,
        fingerprint: view.preview.fingerprint,
        publishTasks: publish.tasks,
        publishTrials: publish.tasks && publish.trials,
        publishSummaries,
      });
      onReleased(result.release, result.unchanged === true);
    } catch (cause) {
      if (cause instanceof ReleaseRequestError && cause.fresh) {
        show(cause.fresh, ticked);
        setNotice(cause.message);
      } else setError(cause instanceof Error ? cause.message : "Could not release");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      initialFocus={cancel}
      onDismiss={onClose}
      busy={busy}
      size="large"
      className="max-w-5xl"
      aria-labelledby="release-title"
      aria-describedby="release-description"
    >
      <header className="flex items-start justify-between gap-4 px-4 pt-4 sm:px-6 sm:pt-5">
        <div className="min-w-0">
          <h2 id="release-title" className="text-base font-medium">
            Release Results
          </h2>
          <p id="release-description" className="mt-0.5 text-sm text-muted-foreground">
            {summary ??
              (repo
                ? "Publish this repository's results on selfbench.dev, where anyone can see them."
                : "Publish this group's results on selfbench.dev, where anyone can see them: each setting's accuracy and cost, over the group and on each repository.")}
          </p>
        </div>
        <button
          type="button"
          aria-label="Close"
          disabled={busy}
          onClick={onClose}
          className="-mt-0.5 -mr-1.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </header>
      <DialogBody className="space-y-4 pt-4 sm:pt-4">
        {notice && (
          <p role="status" className="flex items-start gap-2 text-sm text-foreground">
            <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
            {notice}
          </p>
        )}
        {error && <Notice>{error}</Notice>}
        {!view ? (
          !error && <ListSkeleton label="Loading Preview" />
        ) : view.preview.settings.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nothing to release yet. Run models on approved tasks first; every completed, verified
            result counts.
          </p>
        ) : (
          <>
            <SettingsPicker
              settings={view.preview.settings.map((setting) => ({
                ...setting,
                covered: setting.coverage.length,
              }))}
              tasks={view.preview.tasks.length}
              ticked={ticked}
              query={query}
              disabled={busy}
              onQuery={setQuery}
              onChange={setTicked}
            />
            {selection && <Notes view={view} selection={selection} />}
            {selection && repo && <Unsolved view={view} selection={selection} repo={repo} />}
            <PublishOptions
              publish={publish}
              disabled={busy}
              {...(summarized ? { summaries: summarized } : {})}
              onChange={setPublish}
            />
          </>
        )}
        {/* One line when the dialog is wide. Narrow: the summary alone on top, then Reset on the
            left and Cancel and Release on the right. */}
        <div className="@container pt-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-3">
            {view && view.preview.settings.length > 0 && (
              <Button
                className="order-2 @2xl:order-1"
                disabled={busy || unchanged}
                onClick={() => {
                  setQuery("");
                  setTicked(new Set(defaults));
                  setPublish(PUBLISH_DEFAULTS);
                }}
              >
                Reset
              </Button>
            )}
            <div className="order-1 min-w-0 basis-full @2xl:order-2 @2xl:flex-1 @2xl:basis-auto">
              <div className="flex items-center gap-1.5 text-sm font-medium" aria-live="polite">
                <span>
                  {!selection
                    ? ""
                    : selection.settings === 0
                      ? "Tick at least one setting."
                      : selection.tasks.length === 0
                        ? "The ticked settings have no approved task in common."
                        : `Releases ${plural(selection.settings, "setting")} on ${plural(selection.tasks.length, "task")}.`}
                </span>
                {selection && (
                  <InfoTooltip
                    label={privacyNote(
                      workspace,
                      { ...publish, summaries: publishSummaries },
                      subject,
                    )}
                    contentClassName="border border-border bg-card text-foreground"
                  />
                )}
              </div>
              {view && view.preview.settings.length > 0 && (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {view.current
                    ? `Last released by ${view.current.releasedBy} ${formatAgo(view.current.releasedAt)}: ${plural(view.current.settings, "setting")} on ${plural(view.current.tasks, "task")}.`
                    : "Not released yet."}
                </p>
              )}
            </div>
            <div className="order-3 ml-auto flex shrink-0 gap-2">
              <Button ref={cancel} disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button variant="primary" disabled={busy || blocked} onClick={() => void release()}>
                {busy ? "Releasing…" : "Release"}
              </Button>
            </div>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  );
}
