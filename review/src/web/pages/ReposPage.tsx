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
import { GroupCardList, type RepoStats, RepositoryList } from "./RepositoryList";

type Repos = { status: "loading" } | { status: "ok"; repos: ConnectedRepo[] };

function statsOf(counts: RepoTaskCounts | undefined): RepoStats {
  if (!counts) return { tasks: 0, needsReview: 0 };
  return {
    tasks: counts.total - counts.rejected,
    needsReview: counts.needsReview,
    ...(counts.lastPr !== undefined ? { lastPr: counts.lastPr } : {}),
  };
}

/** The two tabs of Repo Benchmarks, each at its own address. */
export type ReposView = "repositories" | "groups";

const VIEWS: Record<ReposView, { path: string; label: string }> = {
  repositories: { path: "/repos", label: "Repositories" },
  groups: { path: "/groups", label: "Groups" },
};

/**
 * Repo Benchmarks: the workspace's connected repositories on one tab (`/repos`) and its groups on
 * another (`/groups`). A group is evaluated like one repository over all its members' approved tasks.
 */
export function ReposPage({ view = "repositories" }: { view?: ReposView }) {
  const { org } = useOrg();
  const navigate = useNavigate();
  useDocumentTitle(`${org.login} · SelfBench`);
  const [repos, setRepos] = React.useState<Repos>({ status: "loading" });
  const [groups, setGroups] = React.useState<GroupList>();
  // Each tab shows only its own list's errors, so a failed groups request never blanks Repositories.
  const [errors, setErrors] = React.useState<Record<ReposView, string | null>>({
    repositories: null,
    groups: null,
  });
  const fail = React.useCallback(
    (tab: ReposView, cause: Error) =>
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
        // Evals have their own page.
        setRepos({ status: "ok", repos: found.filter((repo) => repo.kind !== "eval") });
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
        current.status === "ok" ? { status: "ok", repos: [repo, ...current.repos] } : current,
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
            ? { status: "ok", repos: current.repos.filter((r) => r.fullName !== repo.fullName) }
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

  const error = errors[view];

  return (
    <PageFrame>
      <PageHeader
        title="Repo Benchmarks"
        // An element, not a string, so the description shows under the header instead of in a
        // tooltip: a page header keeps its description in view.
        description={<span>{`Benchmarks mined from repositories available to ${org.login}.`}</span>}
      >
        {view === "repositories" ? (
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

/** Repositories | Groups, underlined like a scope's section tabs, each with its count once loaded. */
function ReposTabs({ counts }: { counts: Record<ReposView, number | undefined> }) {
  return (
    <nav
      className="mb-6 flex gap-6 overflow-x-auto border-b border-border [&_a]:flex [&_a]:shrink-0 [&_a]:items-center [&_a]:gap-2 [&_a]:border-b-2 [&_a]:border-transparent [&_a]:py-3 [&_a]:text-sm [&_a]:font-medium [&_a]:text-muted-foreground [&_a:hover]:text-foreground [&_a.active]:border-foreground [&_a.active]:text-foreground"
      aria-label="Repo Benchmark Views"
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
