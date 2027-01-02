import { type ConnectedRepo, formatAgo } from "../../shared/api/client";
import { repoPagePath } from "../paths";
import { useGitHubUrl } from "../session";
import { AddScopeButton, ScopeCard } from "../shell/ScopeCard";
import { CONNECT_LABELS, type ConnectMode } from "./repo-views";

export interface RepoStats {
  tasks: number;
  needsReview: number;
  lastPr?: number;
  approved?: number;
}

const grid = "grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3";

export function RepositoryList({
  repos,
  stats,
  onDisconnect,
  onConnect,
  pagePath,
  unit = "Tasks",
}: {
  repos: ConnectedRepo[];
  stats: Record<string, RepoStats>;
  onDisconnect(repo: ConnectedRepo): void;
  onConnect(mode: ConnectMode): void;
  /** Where a box opens, when not at its Code Generation benchmark. */
  pagePath?(fullName: string): string;
  /** What the list counts. */
  unit?: string;
}) {
  return (
    <ul className={grid}>
      {repos.map((repo) => (
        <li key={repo.fullName}>
          <RepositoryCard
            repo={repo}
            stats={stats[repo.fullName]}
            href={pagePath?.(repo.fullName)}
            unit={unit}
            onDisconnect={onDisconnect}
          />
        </li>
      ))}
      {(["public", "mine"] as const).map((mode) => (
        <li key={mode}>
          <AddScopeButton label={CONNECT_LABELS[mode]} onClick={() => onConnect(mode)} />
        </li>
      ))}
    </ul>
  );
}

function RepositoryCard({
  repo,
  stats,
  href,
  unit,
  onDisconnect,
}: {
  repo: ConnectedRepo;
  stats?: RepoStats;
  href?: string;
  unit: string;
  onDisconnect(repo: ConnectedRepo): void;
}) {
  return (
    <ScopeCard
      name={repo.fullName}
      to={href ?? repoPagePath(repo.fullName)}
      icon={<OwnerAvatar owner={repo.fullName.split("/")[0] ?? ""} />}
      details={[
        <span key="branch" className="font-mono">
          {repo.defaultBranch}
        </span>,
        repo.private ? "Private" : "Public",
        `Connected ${formatAgo(repo.connectedAt)}`,
      ]}
      stats={[
        { label: unit, value: stats?.tasks },
        { label: "Needs Review", value: stats?.needsReview, attention: !!stats?.needsReview },
        href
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
