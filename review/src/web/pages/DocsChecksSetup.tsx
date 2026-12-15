import { Link, useSearchParams } from "react-router";
import type { ConnectedRepo } from "../api";
import { DocsChecksPage } from "../docs-checks/DocsChecksPage";
import { PageFrame } from "../primitives/ui";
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
  const [search] = useSearchParams();
  const repo = repos.find(({ fullName }) => fullName === search.get("repo"));
  if (search.has("repo")) {
    if (!repo?.docsDataset)
      return (
        <PageFrame>
          Repository not connected.{" "}
          <Link className="text-brand" to="/docs-checks">
            Back to Docs Checks
          </Link>
        </PageFrame>
      );
    return (
      <DocsChecksPage
        key={`${org}:${repo.docsDataset}`}
        org={org}
        repo={repo.fullName}
        dataset={repo.docsDataset}
      />
    );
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
      setupPath={docsChecksPath}
    />
  );
}
