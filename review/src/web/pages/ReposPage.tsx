import { Plus } from "lucide-react";
import React from "react";
import { NavLink, useLocation, useNavigate } from "react-router";
import type { RepoList } from "../../../../src/contracts/repo-lists";
import {
  type ConnectedRepo,
  disconnectRepo,
  fetchConnectedRepos,
  fetchTaskCounts,
  type RepoTaskCounts,
} from "../api";
import {
  deleteGroup,
  type GroupList,
  type GroupView,
  groupRequest,
  groupsUrl,
} from "../groups/api";
import { GroupDialog } from "../groups/GroupDialog";
import { CardGridSkeleton } from "../primitives/LoadingSkeleton";
import { Button, Notice, PageFrame, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { ConnectRepoSheet } from "./ConnectRepoSheet";
import { DocsChecksSetup, docsChecksPath } from "./DocsChecksSetup";
import { GroupCardList, type RepoStats, RepositoryList } from "./RepositoryList";

/**
 * PR Benchmarks and Docs Checks are separate lists of the workspace's GitHub repositories: one can
 * be on either, or both, and connecting it to one never adds it to the other.
 */
type Repos = { status: "loading" } | { status: "ok"; github: ConnectedRepo[] };

const LIST_OF = { repositories: "pr-benchmarks", docs: "docs-checks" } as const;
const onList = (repo: ConnectedRepo, list: RepoList) =>
  list === "docs-checks" ? repo.docsCheck : repo.prBenchmark;

function statsOf(counts: RepoTaskCounts | undefined): RepoStats {
  if (!counts) return { tasks: 0, needsReview: 0 };
  return {
    tasks: counts.total - counts.rejected,
    needsReview: counts.needsReview,
    approved: counts.accepted,
    ...(counts.lastPr !== undefined ? { lastPr: counts.lastPr } : {}),
  };
}

type ReposView = "repositories" | "docs" | "groups";

const VIEWS: Record<ReposView, { path: string; label: string }> = {
  repositories: { path: "/repos", label: "PR Benchmarks" },
  docs: { path: "/docs-checks", label: "Docs Checks" },
  groups: { path: "/groups", label: "Groups" },
};

export function ReposPage({ view = "repositories" }: { view?: ReposView }) {
  const { org } = useOrg();
  const navigate = useNavigate();
  const { key, search } = useLocation();
  useDocumentTitle(`${org.login} · SelfBench`);
  const [repos, setRepos] = React.useState<Repos>({ status: "loading" });
  const [groups, setGroups] = React.useState<GroupList>();
  // Each tab shows only its own list's errors, so a failed groups request never blanks Repositories.
  const [errors, setErrors] = React.useState<Record<Exclude<ReposView, "docs">, string | null>>({
    repositories: null,
    groups: null,
  });
  const fail = React.useCallback(
    (tab: Exclude<ReposView, "docs">, cause: Error) =>
      setErrors((current) => ({ ...current, [tab]: cause.message })),
    [],
  );
  const [connecting, setConnecting] = React.useState<{
    mode: "mine" | "public";
    list: RepoList;
    key: string;
  } | null>(null);
  if (connecting && connecting.key !== key) setConnecting(null);
  const [creatingGroup, setCreatingGroup] = React.useState(false);
  const [stats, setStats] = React.useState<Record<string, RepoStats>>({});
  // Each groups request supersedes the ones before it, so a slow earlier response can't overwrite a later one.
  const groupsSeq = React.useRef(0);
  const loadGroups = React.useCallback(
    (login: string) => {
      const seq = ++groupsSeq.current;
      groupRequest<GroupList>(groupsUrl(login)).then(
        (next) => {
          if (seq !== groupsSeq.current) return;
          setGroups(next);
          setErrors((current) => ({ ...current, groups: null }));
        },
        (cause: Error) => seq === groupsSeq.current && fail("groups", cause),
      );
    },
    [fail],
  );
  // Reloads the groups after a change here, so the cards and the New Group picker stay current.
  const reloadGroups = React.useCallback(() => loadGroups(org.login), [loadGroups, org.login]);
  React.useEffect(() => {
    let cancelled = false;
    setGroups(undefined);
    setErrors({ repositories: null, groups: null });
    loadGroups(org.login);
    // Invalidates the groups request in flight when the org changes.
    const invalidate = () => {
      groupsSeq.current++;
    };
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
      (cause: Error) => !cancelled && fail("repositories", cause),
    );
    return () => {
      cancelled = true;
      invalidate();
    };
  }, [org.login, loadGroups, fail]);

  const closeSheet = React.useCallback(() => setConnecting(null), []);
  // Puts a repository's latest row in place, or first when new, dropping it once neither list
  // holds it: the lists share one row, so connecting to one never changes the other.
  const putRepo = (repo: ConnectedRepo) =>
    setRepos((current) => {
      if (current.status !== "ok") return current;
      const known = current.github.some((r) => r.fullName === repo.fullName);
      const github = known
        ? current.github.map((r) => (r.fullName === repo.fullName ? repo : r))
        : [repo, ...current.github];
      return { ...current, github: github.filter((r) => r.prBenchmark || r.docsCheck) };
    });
  const onConnected = (repo: ConnectedRepo, sheetOpen: boolean) => {
    putRepo(repo);
    void reloadGroups();
    if (!sheetOpen) return;
    if (connecting?.list === "docs-checks") navigate(docsChecksPath(repo.fullName));
    setConnecting(null);
  };
  const disconnect = (list: RepoList) => (repo: ConnectedRepo) => {
    const from = list === "docs-checks" ? "Docs Checks" : "PR Benchmarks";
    if (!window.confirm(`Disconnect ${repo.fullName} from ${from}?`)) return;
    disconnectRepo(org.login, repo.fullName, list).then(
      () => {
        putRepo({
          ...repo,
          ...(list === "docs-checks" ? { docsCheck: false } : { prBenchmark: false }),
        });
        void reloadGroups();
      },
      (cause: Error) => fail("repositories", cause),
    );
  };
  const removeGroup = (group: GroupView) =>
    deleteGroup(org.login, group).then(
      (deleted) => deleted && void reloadGroups(),
      (cause: Error) => fail("groups", cause),
    );
  const listed = (list: RepoList) =>
    repos.status === "ok" ? repos.github.filter((repo) => onList(repo, list)) : [];
  const prBenchmarks = listed("pr-benchmarks");
  const docsChecks = listed("docs-checks");
  const connect = (mode: "mine" | "public") =>
    view !== "groups" && setConnecting({ key, mode, list: LIST_OF[view] });

  const error = errors[view === "docs" ? "repositories" : view];

  if (view === "docs" && new URLSearchParams(search).has("repo") && repos.status === "ok")
    return <DocsChecksSetup org={org.login} repos={docsChecks} onConnect={() => connect("mine")} />;
  return (
    <PageFrame>
      <PageHeader
        title="Repositories"
        // An element, not a string, so the description shows under the header instead of in a
        // tooltip: a page header keeps its description in view.
        description={
          <span>
            Benchmark agents on merged PRs or check whether a docs change helps them complete tasks.
          </span>
        }
      >
        {view !== "groups" ? (
          // Each tab connects to its own list: Docs Checks never adds to PR Benchmarks.
          <>
            <Button size="small" onClick={() => connect("public")}>
              <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
              Connect Public Repo
            </Button>
            <Button size="small" variant="primary" onClick={() => connect("mine")}>
              <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
              Connect My Repo
            </Button>
          </>
        ) : (
          // The picker needs the groups' repository list, so New Group waits for it to load.
          <Button
            size="small"
            variant="primary"
            disabled={!groups}
            onClick={() => setCreatingGroup(true)}
          >
            <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
            New Group
          </Button>
        )}
      </PageHeader>
      <ReposTabs
        counts={{
          repositories: repos.status === "ok" ? prBenchmarks.length : undefined,
          docs: repos.status === "ok" ? docsChecks.length : undefined,
          groups: groups?.groups.length,
        }}
      />
      {error && <Notice className="mb-4">{error}</Notice>}
      {view === "repositories" &&
        (repos.status === "ok" ? (
          <RepositoryList
            repos={prBenchmarks}
            stats={stats}
            onDisconnect={disconnect("pr-benchmarks")}
            onConnect={() => connect("mine")}
          />
        ) : (
          !error && <CardGridSkeleton label="Loading Repositories" />
        ))}
      {view === "docs" &&
        (repos.status === "ok" ? (
          <DocsChecksSetup
            org={org.login}
            repos={docsChecks}
            stats={stats}
            onDisconnect={disconnect("docs-checks")}
            onConnect={() => connect("mine")}
          />
        ) : (
          !error && <CardGridSkeleton label="Loading Repositories" />
        ))}
      {view === "groups" &&
        (groups ? (
          <GroupCardList
            groups={groups.groups}
            onRemoveGroup={removeGroup}
            onNewGroup={() => setCreatingGroup(true)}
          />
        ) : (
          !error && <CardGridSkeleton label="Loading Groups" />
        ))}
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
      {creatingGroup && groups && (
        <GroupDialog
          org={org.login}
          repositories={groups.repositories}
          onClose={() => setCreatingGroup(false)}
          onSaved={(group) => navigate(`/groups/${group.slug}`)}
        />
      )}
    </PageFrame>
  );
}

function ReposTabs({ counts }: { counts: Record<ReposView, number | undefined> }) {
  return (
    <nav
      className="mb-6 flex gap-6 overflow-x-auto border-b border-border [&_a]:flex [&_a]:shrink-0 [&_a]:items-center [&_a]:gap-2 [&_a]:border-b-2 [&_a]:border-transparent [&_a]:py-3 [&_a]:text-sm [&_a]:font-medium [&_a]:text-muted-foreground [&_a:hover]:text-foreground [&_a.active]:border-foreground [&_a.active]:text-foreground"
      aria-label="Repository Views"
    >
      {(Object.keys(VIEWS) as ReposView[]).map((each) => (
        <NavLink key={each} to={VIEWS[each].path} end>
          {VIEWS[each].label}
          {counts[each] !== undefined && (
            <span className="text-xs text-faint tabular-nums">{counts[each]}</span>
          )}
        </NavLink>
      ))}
    </nav>
  );
}
