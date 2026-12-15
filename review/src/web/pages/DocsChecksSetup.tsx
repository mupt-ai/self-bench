import { useSearchParams } from "react-router";
import type { ConnectedRepo } from "../api";
import { SetupDialog } from "../docs-checks/SetupDialog";
import { type RepoStats, RepositoryList } from "./RepositoryList";

export const docsChecksPath = (fullName: string) =>
  `/docs-checks?${new URLSearchParams({ repo: fullName })}`;

export function DocsChecksSetup({
  org,
  repos,
  stats = {},
  onDisconnect = () => {},
  onConnect,
}: {
  org: string;
  repos: ConnectedRepo[];
  stats?: Record<string, RepoStats>;
  onDisconnect?(repo: ConnectedRepo): void;
  onConnect(): void;
}) {
  const [search, setSearch] = useSearchParams();
  const repo = repos.find(({ fullName }) => fullName === search.get("repo"));
  return (
    <>
      <RepositoryList
        repos={repos}
        stats={Object.fromEntries(
          repos.map((repo) => [
            repo.fullName,
            stats[repo.docsDataset ?? ""] ?? { tasks: 0, needsReview: 0 },
          ]),
        )}
        onDisconnect={onDisconnect}
        onConnect={onConnect}
        setupPath={docsChecksPath}
      />
      {repo?.docsDataset && (
        <SetupDialog
          key={`${org}:${repo.docsDataset}`}
          org={org}
          repo={repo.fullName}
          dataset={repo.docsDataset}
          onClose={() => setSearch({}, { replace: true })}
        />
      )}
    </>
  );
}
