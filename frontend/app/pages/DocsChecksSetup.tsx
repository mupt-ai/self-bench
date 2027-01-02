import { Link, Navigate, useSearchParams } from "react-router";
import type { ConnectedRepo } from "../../shared/api/client";
import { PageFrame } from "../../shared/ui/ui";
import { type RepoStats, RepositoryList } from "./RepositoryList";
import type { ConnectMode } from "./repo-views";

export const docsChecksPath = (fullName: string) => `/docs-checks/${fullName}`;

export function DocsChecksSetup({
  repos,
  stats = {},
  onDisconnect = () => {},
  onConnect,
}: {
  repos: ConnectedRepo[];
  stats?: Record<string, RepoStats>;
  onDisconnect?(repo: ConnectedRepo): void;
  onConnect(mode: ConnectMode): void;
}) {
  const [search] = useSearchParams();
  const repo = repos.find(({ fullName }) => fullName === search.get("repo"));
  if (search.has("repo")) {
    if (!repo?.docsDataset)
      return (
        <PageFrame>
          Repository not connected.{" "}
          <Link className="text-brand" to="/docs-checks">
            Back to Documentation Review
          </Link>
        </PageFrame>
      );
    return <Navigate replace to={docsChecksPath(repo.fullName)} />;
  }
  return (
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
      pagePath={docsChecksPath}
    />
  );
}
