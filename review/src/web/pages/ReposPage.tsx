import { Plus } from "lucide-react";
import React from "react";
import { NavLink, useNavigate } from "react-router";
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
import { DocsChecksSetup } from "./DocsChecksSetup";
import { GroupCardList, type RepoStats, RepositoryList } from "./RepositoryList";

type Repos =
  | { status: "loading" }
  | { status: "ok"; repos: ConnectedRepo[]; custom: ConnectedRepo[] };

function statsOf(counts: RepoTaskCounts | undefined): RepoStats {
  if (!counts) return { tasks: 0, needsReview: 0 };
  return {
    tasks: counts.total - counts.rejected,
    needsReview: counts.needsReview,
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
  const [connecting, setConnecting] = React.useState<"mine" | "public" | null>(null);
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
          repos: found.filter((repo) => repo.kind === "github"),
          custom: found.filter((repo) => repo.kind === "eval"),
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
  const onConnected = React.useCallback(
    (repo: ConnectedRepo) => {
      setRepos((current) =>
        current.status === "ok" ? { ...current, repos: [repo, ...current.repos] } : current,
      );
      setConnecting(null);
      void reloadGroups();
    },
    [reloadGroups],
  );
  const disconnect = (repo: ConnectedRepo) => {
    if (!window.confirm(`Disconnect ${repo.fullName}?`)) return;
    disconnectRepo(org.login, repo.fullName).then(
      () => {
        setRepos((current) =>
          current.status === "ok"
            ? { ...current, repos: current.repos.filter((r) => r.fullName !== repo.fullName) }
            : current,
        );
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
  const connected = new Set(
    repos.status === "ok" ? repos.repos.map((r) => r.fullName.toLowerCase()) : [],
  );

  const error = errors[view === "docs" ? "repositories" : view];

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
          // Docs Checks runs on the same connected repositories, so it connects them the same way.
          <>
            <Button size="small" onClick={() => setConnecting("public")}>
              <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
              Connect Public Repo
            </Button>
            <Button size="small" variant="primary" onClick={() => setConnecting("mine")}>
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
          repositories: repos.status === "ok" ? repos.repos.length : undefined,
          docs: repos.status === "ok" ? repos.repos.length : undefined,
          groups: groups?.groups.length,
        }}
      />
      {error && <Notice className="mb-4">{error}</Notice>}
      {view === "repositories" &&
        (repos.status === "ok" ? (
          <RepositoryList
            repos={repos.repos}
            stats={stats}
            onDisconnect={disconnect}
            onConnect={() => setConnecting("mine")}
          />
        ) : (
          !error && <CardGridSkeleton label="Loading Repositories" />
        ))}
      {view === "docs" &&
        (repos.status === "ok" ? (
          <DocsChecksSetup
            org={org.login}
            repos={repos.repos}
            custom={repos.custom}
            stats={stats}
            onDisconnect={disconnect}
            onConnect={() => setConnecting("mine")}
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
          mode={connecting}
          connected={connected}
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
