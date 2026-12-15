import { type ConnectedRepo, formatAgo } from "../api";
import type { GroupView } from "../groups/api";
import { GroupCard } from "../groups/GroupCard";
import { repoPagePath } from "../paths";
import { useGitHubUrl } from "../session";
import { AddScopeButton, ScopeCard } from "../shell/ScopeCard";

export interface RepoStats {
  tasks: number;
  needsReview: number;
  lastPr?: number;
  approved?: number;
}

const grid = "grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3";

/** The PR Benchmarks tab of Repositories: the connected repositories, then a card to connect one. */
export function RepositoryList({
  repos,
  stats,
  onDisconnect,
  onConnect,
  setupPath,
}: {
  repos: ConnectedRepo[];
  stats: Record<string, RepoStats>;
  onDisconnect(repo: ConnectedRepo): void;
  onConnect(): void;
  setupPath?(fullName: string): string;
}) {
  return (
    <ul className={grid}>
      {repos.map((repo) => (
        <li key={repo.fullName}>
          <RepositoryCard
            repo={repo}
            stats={stats[repo.fullName]}
            setupHref={setupPath?.(repo.fullName)}
            onDisconnect={onDisconnect}
          />
        </li>
      ))}
      <li>
        <AddScopeButton label="Connect a Repository" onClick={onConnect} />
      </li>
    </ul>
  );
}

/** The Groups tab of Repositories: the workspace's repository groups, then a card to make one. */
export function GroupCardList({
  groups,
  onRemoveGroup,
  onNewGroup,
}: {
  groups: GroupView[];
  onRemoveGroup(group: GroupView): void;
  onNewGroup(): void;
}) {
  return (
    <ul className={grid}>
      {groups.map((group) => (
        <li key={group.slug}>
          <GroupCard group={group} onRemove={() => onRemoveGroup(group)} />
        </li>
      ))}
      <li>
        <AddScopeButton label="New Group" onClick={onNewGroup} />
      </li>
    </ul>
  );
}

function RepositoryCard({
  repo,
  stats,
  setupHref,
  onDisconnect,
}: {
  repo: ConnectedRepo;
  stats?: RepoStats;
  setupHref?: string;
  onDisconnect(repo: ConnectedRepo): void;
}) {
  return (
    <ScopeCard
      name={repo.fullName}
      to={setupHref ?? repoPagePath(repo.fullName)}
      actionLabel={setupHref ? "Set Up" : undefined}
      icon={<OwnerAvatar owner={repo.fullName.split("/")[0] ?? ""} />}
      details={[
        <span key="branch" className="font-mono">
          {repo.defaultBranch}
        </span>,
        repo.private ? "Private" : "Public",
        `Connected ${formatAgo(repo.connectedAt)}`,
      ]}
      stats={[
        { label: "Tasks", value: stats?.tasks },
        { label: "Needs Review", value: stats?.needsReview, attention: !!stats?.needsReview },
        setupHref
          ? { label: "Approved", value: stats?.approved ?? 0 }
          : {
              label: "Last PR",
              value: stats ? (stats.lastPr ? `#${stats.lastPr}` : "—") : undefined,
            },
      ]}
      removeLabel="Disconnect"
      onRemove={() => onDisconnect(repo)}
    />
  );
}

function OwnerAvatar({ owner }: { owner: string }) {
  const githubUrl = useGitHubUrl();
  return (
    <img
      src={`${githubUrl}/${encodeURIComponent(owner)}.png?size=48`}
      alt=""
      width={24}
      height={24}
      loading="lazy"
      className="avatar size-6 shrink-0 rounded-full bg-muted object-contain"
    />
  );
}
