import { Plus } from "lucide-react";
import React from "react";
import { NavLink, useLocation, useNavigate } from "react-router";
import { isListed, LIST_FLAGS, onList, type RepoList } from "../../../src/contracts/repo-lists";
import {
  type ConnectedRepo,
  disconnectRepo,
  fetchConnectedRepos,
  fetchTaskCounts,
  type RepoTaskCounts,
} from "../../shared/api/client";
import { Button, Notice, PageFrame, PageHeader } from "../../shared/ui/ui";
import { fetchReviewCounts } from "../code-review/api";
import { codeReviewPath } from "../code-review/CodeReviewLayout";
import { CardGridSkeleton } from "../primitives/LoadingSkeleton";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { ConnectRepoSheet } from "./ConnectRepoSheet";
import { DocsChecksSetup, docsChecksPath } from "./DocsChecksSetup";
import { type RepoStats, RepositoryList } from "./RepositoryList";

/**
 * Code Generation, Documentation Review, and Code Review are separate lists of the workspace's GitHub
 * repositories: one can be on any of them, and connecting it to one never adds it to another.
 */
type Repos = { status: "loading" } | { status: "ok"; github: ConnectedRepo[] };

function statsOf(counts: RepoTaskCounts | undefined): RepoStats {
  if (!counts) return { tasks: 0, needsReview: 0 };
  return {
    tasks: counts.total - counts.rejected,
    needsReview: counts.needsReview,
    approved: counts.accepted,
    ...(counts.lastPr !== undefined ? { lastPr: counts.lastPr } : {}),
  };
}

type ReposView = "repositories" | "docs" | "review";

const VIEWS: Record<
  ReposView,
  { list: RepoList; path: string; label: string; description: string }
> = {
  repositories: {
    list: "pr-benchmarks",
    path: "/repos",
    label: "Code Generation",
    description: "Benchmark coding agents on tasks from merged pull requests.",
  },
  review: {
    list: "code-review",
    path: "/code-review",
    label: "Code Review",
    description: "Benchmark code reviewers on bugs your repository has already fixed.",
  },
  docs: {
    list: "docs-checks",
    path: "/docs-checks",
    label: "Documentation Review",
    description: "See whether your docs help agents use your tool in another project.",
  },
};
const VIEW_NAMES = Object.keys(VIEWS) as ReposView[];

export function ReposPage({ view = "repositories" }: { view?: ReposView }) {
  const { org } = useOrg();
  const navigate = useNavigate();
  const { key, search } = useLocation();
  useDocumentTitle(`${org.login} · SelfBench`);
  const [repos, setRepos] = React.useState<Repos>({ status: "loading" });
  const [error, setError] = React.useState<string | null>(null);
  const fail = React.useCallback((cause: Error) => setError(cause.message), []);
  const [connecting, setConnecting] = React.useState<{
    mode: "mine" | "public";
    list: RepoList;
    key: string;
  } | null>(null);
  if (connecting && connecting.key !== key) setConnecting(null);
  const [stats, setStats] = React.useState<Record<string, RepoStats>>({});
  React.useEffect(() => {
    let cancelled = false;
    setError(null);
    fetchConnectedRepos(org.login).then(
      (found) => {
        if (cancelled) return;
        setRepos({
          status: "ok",
          github: found.filter((repo) => repo.kind === "github"),
        });
        fetchTaskCounts(org.login).then(
          (counts) =>
            !cancelled &&
            setStats(
              Object.fromEntries(
                found.map((repo) => [repo.fullName, statsOf(counts[repo.fullName])]),
              ),
            ),
          () => undefined,
        );
      },
      (cause: Error) => !cancelled && fail(cause),
    );
    return () => {
      cancelled = true;
    };
  }, [org.login, fail]);

  const [cases, setCases] = React.useState<Record<string, RepoStats>>();
  React.useEffect(() => {
    if (view !== "review") return;
    let cancelled = false;
    setCases(undefined);
    fetchReviewCounts(org.login).then(
      (counts) =>
        !cancelled &&
        setCases(
          Object.fromEntries(
            Object.entries(counts).map(([name, { cases: tasks, ...rest }]) => [
              name,
              { tasks, ...rest },
            ]),
          ),
        ),
      (cause: Error) => !cancelled && fail(cause),
    );
    return () => {
      cancelled = true;
    };
  }, [org.login, view, fail]);

  const closeSheet = React.useCallback(() => setConnecting(null), []);
  // Puts a repository's latest row in place, or first when new, dropping it once no list
  // holds it: the lists share one row, so connecting to one never changes another.
  const putRepo = (repo: ConnectedRepo) =>
    setRepos((current) => {
      if (current.status !== "ok") return current;
      const known = current.github.some((r) => r.fullName === repo.fullName);
      const github = known
        ? current.github.map((r) => (r.fullName === repo.fullName ? repo : r))
        : [repo, ...current.github];
      return { ...current, github: github.filter(isListed) };
    });
  const onConnected = (repo: ConnectedRepo, sheetOpen: boolean) => {
    putRepo(repo);
    if (!sheetOpen) return;
    if (connecting?.list === "docs-checks") navigate(docsChecksPath(repo.fullName));
    if (connecting?.list === "code-review") navigate(codeReviewPath(repo.fullName));
    setConnecting(null);
  };
  const { list, label, description } = VIEWS[view];
  const disconnect = (repo: ConnectedRepo) => {
    if (!window.confirm(`Disconnect ${repo.fullName} from ${label}?`)) return;
    disconnectRepo(org.login, repo.fullName, list).then(
      () => putRepo({ ...repo, [LIST_FLAGS[list]]: false }),
      fail,
    );
  };
  const listed = (on: RepoList) =>
    repos.status === "ok" ? repos.github.filter((repo) => onList(repo, on)) : [];
  const shown = listed(list);
  const connect = (mode: "mine" | "public") => setConnecting({ key, mode, list });
  const listProps = {
    repos: shown,
    onDisconnect: disconnect,
    onConnect: () => connect("mine"),
  };

  if (view === "docs" && new URLSearchParams(search).has("repo") && repos.status === "ok")
    return <DocsChecksSetup repos={shown} onConnect={() => connect("mine")} />;
  return (
    <PageFrame>
      <PageHeader title="Repositories" description={<span>{description}</span>}>
        {/* Each tab connects to its own list, never adding to another. */}
        <Button size="small" onClick={() => connect("public")}>
          <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
          Connect Public Repo
        </Button>
        <Button size="small" variant="primary" onClick={() => connect("mine")}>
          <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
          Connect My Repo
        </Button>
      </PageHeader>
      <ReposTabs
        count={(each) => (repos.status === "ok" ? listed(VIEWS[each].list).length : undefined)}
      />
      {error && <Notice className="mb-4">{error}</Notice>}
      {repos.status !== "ok" ? (
        !error && <CardGridSkeleton label="Loading Repositories" />
      ) : view === "docs" ? (
        <DocsChecksSetup {...listProps} stats={stats} />
      ) : view === "review" ? (
        <RepositoryList {...listProps} stats={cases ?? {}} pagePath={codeReviewPath} unit="Cases" />
      ) : (
        <RepositoryList {...listProps} stats={stats} />
      )}
      {connecting && (
        <ConnectRepoSheet
          org={org}
          mode={connecting.mode}
          list={connecting.list}
          connected={new Set(listed(connecting.list).map((repo) => repo.fullName.toLowerCase()))}
          onClose={closeSheet}
          onConnected={onConnected}
        />
      )}
    </PageFrame>
  );
}

function ReposTabs({ count }: { count(view: ReposView): number | undefined }) {
  return (
    <nav
      className="mb-6 flex gap-6 overflow-x-auto border-b border-border [&_a]:flex [&_a]:shrink-0 [&_a]:items-center [&_a]:gap-2 [&_a]:border-b-2 [&_a]:border-transparent [&_a]:py-3 [&_a]:text-sm [&_a]:font-medium [&_a]:text-muted-foreground [&_a:hover]:text-foreground [&_a.active]:border-foreground [&_a.active]:text-foreground"
      aria-label="Repository Views"
    >
      {VIEW_NAMES.map((each) => (
        <NavLink key={each} to={VIEWS[each].path} end>
          {VIEWS[each].label}
          {count(each) !== undefined && (
            <span className="text-xs text-faint tabular-nums">{count(each)}</span>
          )}
        </NavLink>
      ))}
    </nav>
  );
}
