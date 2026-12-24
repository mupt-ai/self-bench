import { ArrowUpRight } from "lucide-react";
import React from "react";
import { isEvalName } from "../../../../src/contracts/evals";
import { BENCHMARKS } from "../../../../src/public/paths";
import { formatAgo, plural } from "../api";
import { useRepoParams } from "../paths";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { GhostRelease } from "../primitives/ghosts";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { InfoTooltip } from "../primitives/tooltip";
import {
  Button,
  buttonStyles,
  EmptyState,
  Notice,
  PageContent,
  PageHeader,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import {
  publicPageUrl,
  ReleaseRequestError,
  type ReleaseSummary,
  type ReleaseView,
  releaseRequest,
  releasesUrl,
} from "./api";
import { Cohorts } from "./Cohorts";
import {
  PublishOptions,
  privacyNote,
  REPOSITORY_SUBJECT,
  type ReleaseSubject,
} from "./PublishOptions";
import { PublishTable } from "./PublishTable";
import { type Choice, changes, initialChoice, keptChoice, missing } from "./publish-choice";
import { Unsolved } from "./Unsolved";

/** What a publish page publishes: a repository, a benchmark, or a repository group. */
export interface ReleaseTarget {
  url: string;
  /** What titles name it by. */
  label: string;
  /** A repository's `owner/name`, for links to its tasks; none for a group. */
  repo?: string;
  /** What is published, as its privacy note names it; a repository by default. */
  subject?: ReleaseSubject;
  /** Its public page on selfbench.dev. */
  pageUrl(site: string, release: ReleaseSummary): string;
}

/** The repository the route names, as its publish page publishes it. */
function useRepositoryTarget(): ReleaseTarget {
  const { org } = useOrg();
  const { owner = "", name = "" } = useRepoParams();
  const repo = `${owner}/${name}`;
  // A custom benchmark is published as a public benchmark is: under Public Benchmarks, by its
  // workspace's name and its own, with no pull requests behind its tasks.
  if (isEvalName(repo))
    return {
      url: releasesUrl(org.login, repo),
      label: name,
      repo,
      pageUrl: (site, release) =>
        publicPageUrl(site, `${BENCHMARKS}/${release.fullName}`, release.publisher),
      subject: { name: "the benchmark", pullRequests: false },
    };
  return {
    url: releasesUrl(org.login, repo),
    label: repo,
    repo,
    pageUrl: (site, release) => publicPageUrl(site, release.fullName, release.publisher),
  };
}

export function ReleasesPage() {
  return <Releases target={useRepositoryTarget()} />;
}

/** What is public beside what the results give now, and the one button that makes them match. */
export function Releases({ target }: { target: ReleaseTarget }) {
  const { org } = useOrg();
  const { url, label } = target;
  useDocumentTitle(`Public Results · ${label}`);
  const [state, setState] = React.useState<{ view: ReleaseView; choice: Choice }>();
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [unpublishing, setUnpublishing] = React.useState(false);
  // Only the latest request may set state: one page instance serves every repository.
  const latest = React.useRef(0);
  const load = React.useCallback(async () => {
    latest.current += 1;
    const request = latest.current;
    try {
      const view = await releaseRequest<ReleaseView>(`${url}/preview`);
      if (request !== latest.current) return;
      setState({ view, choice: initialChoice(view) });
      setError("");
    } catch (cause) {
      if (request !== latest.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load the public results");
    }
  }, [url]);
  React.useEffect(() => {
    setState(undefined);
    setNotice("");
    void load();
  }, [load]);

  const view = state?.view;
  const choice = state?.choice;
  const cohort = choice && view?.preview.cohorts[choice.cohort];
  const current = view?.current;
  const site = view?.resultsSiteUrl;
  const setChoice = (next: Choice) => view && setState({ view, choice: next });

  const summaries = view?.summaries && {
    covered: view.summaries.configurations.filter((key) => choice?.ticked.has(key)).length,
    ticked: choice?.ticked.size ?? 0,
    summarizedAt: view.summaries.summarizedAt,
  };
  const publicSummaries = view?.preview.published?.summarizedAt;
  const newerSummaries =
    !!publicSummaries && !!summaries && summaries.summarizedAt > publicSummaries;
  const publishSummaries =
    !!choice?.publish.summaries && (!!publicSummaries || !!summaries?.covered);

  const publish = async () => {
    if (!view || !choice) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await releaseRequest<{ release: ReleaseSummary; unchanged?: boolean }>(url, {
        settings: [...choice.ticked],
        update: choice.cohort === "published" ? [...choice.update] : [],
        tasks: choice.cohort,
        head: view.head?.id ?? null,
        fingerprint: view.preview.fingerprint,
        publishTasks: choice.publish.tasks,
        publishTrials: choice.publish.tasks && choice.publish.trials,
        publishSummaries,
        updateSummaries: newerSummaries && choice.updateSummaries,
      });
      await load();
      setNotice(
        result.unchanged
          ? "The public page already matches."
          : `Published ${plural(result.release.settings, "setting")} on ${plural(result.release.tasks, "task")}.`,
      );
    } catch (cause) {
      if (cause instanceof ReleaseRequestError && cause.fresh) {
        setState({ view: cause.fresh, choice: keptChoice(choice, cause.fresh) });
        setError(cause.message);
      } else setError(cause instanceof Error ? cause.message : "Could not publish");
    } finally {
      setBusy(false);
    }
  };

  const change = cohort && choice ? changes(choice, cohort.rows) : undefined;
  const blocked =
    !cohort ||
    !choice ||
    choice.ticked.size === 0 ||
    cohort.rows.some((row) => missing(choice, row));

  return (
    <PageContent>
      <PageHeader title="Public Results" description="What anyone can see on selfbench.dev.">
        {current && site && (
          <a
            className={buttonStyles.secondary}
            href={target.pageUrl(site, current)}
            target="_blank"
            rel="noreferrer"
          >
            View Public Page
            <ArrowUpRight aria-hidden="true" />
          </a>
        )}
        {current && (
          <Button disabled={busy} onClick={() => setUnpublishing(true)}>
            Unpublish
          </Button>
        )}
        <Button variant="primary" disabled={busy || blocked} onClick={() => void publish()}>
          {busy ? "Publishing…" : "Publish"}
        </Button>
      </PageHeader>
      {notice && (
        <Notice tone="success" className="mb-4">
          {notice}
        </Notice>
      )}
      {error && <Notice className="mb-4">{error}</Notice>}
      {!view || !choice || !cohort ? (
        !error && <ListSkeleton label="Loading Public Results" />
      ) : cohort.rows.length === 0 ? (
        <EmptyState title="Nothing to Publish Yet" visual={<GhostRelease repo={label} />}>
          Run models on approved tasks first; every completed, verified result shows up here.
        </EmptyState>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-1.5 text-sm" aria-live="polite">
              <span>
                {current
                  ? `Published ${formatAgo(current.releasedAt)} by ${current.releasedBy}.`
                  : "Nothing is public yet."}
                {change &&
                  (change.added || change.updated || change.removed
                    ? ` Publishing adds ${change.added}, updates ${change.updated}, and removes ${change.removed}.`
                    : "")}
              </span>
              <InfoTooltip
                label={privacyNote(
                  org,
                  { ...choice.publish, summaries: publishSummaries },
                  target.subject ?? REPOSITORY_SUBJECT,
                )}
                contentClassName="border border-border bg-card text-foreground"
              />
            </p>
            {view.preview.cohorts.published && view.preview.cohorts.current ? (
              <Cohorts
                published={view.preview.cohorts.published.tasks}
                approved={view.preview.cohorts.current.tasks}
                value={choice.cohort}
                disabled={busy}
                onChange={(next) =>
                  setChoice(keptChoice({ ...choice, cohort: next, update: new Set() }, view))
                }
              />
            ) : (
              <p className="text-sm text-muted-foreground">{plural(cohort.tasks, "task")}</p>
            )}
          </div>
          <PublishTable rows={cohort.rows} choice={choice} disabled={busy} onChange={setChoice} />
          {target.repo && <Unsolved tasks={cohort.unsolved} repo={target.repo} />}
          <PublishOptions
            publish={choice.publish}
            disabled={busy}
            {...(summaries ? { summaries } : {})}
            summariesPublic={!!publicSummaries}
            {...(newerSummaries
              ? {
                  update: {
                    checked: choice.updateSummaries,
                    onChange: (updateSummaries: boolean) =>
                      setChoice({ ...choice, updateSummaries }),
                  },
                }
              : {})}
            onChange={(next) => setChoice({ ...choice, publish: next })}
          />
        </div>
      )}
      {unpublishing && (
        <ConfirmDialog
          title="Unpublish"
          confirmLabel="Unpublish"
          busyLabel="Unpublishing…"
          failure="Could not unpublish"
          onClose={() => setUnpublishing(false)}
          onConfirm={async () => {
            await releaseRequest(`${url}/unpublish`, {});
            setUnpublishing(false);
            await load();
            setNotice("Unpublished. The public page is gone within a minute.");
          }}
        >
          This workspace's results for {label} leave selfbench.dev. You can publish again at any
          time.
        </ConfirmDialog>
      )}
    </PageContent>
  );
}
