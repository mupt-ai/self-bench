import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { EVAL_OWNER } from "../../../../src/contracts/evals";
import type { ConnectedRepo } from "../api";
import { repoPagePath } from "../paths";
import { fieldStyles, Select } from "../primitives/ui";
import { useGitHubUrl } from "../session";
import { type RepoStats, RepositoryList } from "./RepositoryList";

const link = "font-medium text-foreground hover:text-brand";
const shellArg = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

/** Where a repository's box on Docs Checks opens: its setup, under the boxes. */
export const docsChecksPath = (fullName: string) =>
  `/docs-checks?${new URLSearchParams({ repo: fullName })}`;

/**
 * The Docs Checks tab of Repositories: the repositories connected for docs checks, a list of its own
 * apart from PR Benchmarks, each box opening its docs checks setup below them.
 */
export function DocsChecksSetup({
  org,
  repos,
  custom,
  stats = {},
  onDisconnect = () => {},
  onConnect,
}: {
  org: string;
  repos: ConnectedRepo[];
  custom: ConnectedRepo[];
  stats?: Record<string, RepoStats>;
  onDisconnect?(repo: ConnectedRepo): void;
  onConnect(): void;
}) {
  const github = useGitHubUrl();
  const [search] = useSearchParams();
  const selectedRepo = search.get("repo") ?? "";
  const setup = useRef<HTMLElement>(null);
  // Opening a box brings its setup into view, which sits below every box on a phone.
  useEffect(() => {
    if (selectedRepo) setup.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [selectedRepo]);
  const [selectedBenchmark, setSelectedBenchmark] = useState("");
  const repo =
    repos.find(({ fullName }) => fullName === selectedRepo) ??
    (repos.length === 1 ? repos[0] : undefined);
  const benchmark = custom.find(({ fullName }) => fullName === selectedBenchmark);
  const slug = benchmark?.fullName.slice(EVAL_OWNER.length + 1);
  const command =
    repo &&
    [
      "dari-docs init",
      "--org",
      shellArg(org),
      "--repo",
      shellArg(repo.fullName),
      ...(slug ? ["--benchmark", shellArg(slug)] : []),
    ].join(" ");

  const boxes = (
    <RepositoryList
      repos={repos}
      stats={stats}
      onDisconnect={onDisconnect}
      onConnect={onConnect}
      linkTo={(each) => docsChecksPath(each.fullName)}
    />
  );
  if (!repo) return boxes;

  return (
    <div className="space-y-6">
      {boxes}
      <section ref={setup} className="panel space-y-5 p-5" aria-labelledby="docs-checks-setup">
        <h2 id="docs-checks-setup" className="text-base font-medium">
          Set Up Docs Checks for <span className="font-mono">{repo.fullName}</span>
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className={fieldStyles} htmlFor="docs-task-source">
            Task Source
            <Select
              id="docs-task-source"
              value={benchmark?.fullName ?? ""}
              onChange={(event) => setSelectedBenchmark(event.target.value)}
            >
              <option value="">Tasks From Merged PRs</option>
              {custom.length > 0 && (
                <optgroup label="Custom Benchmarks">
                  {custom.map(({ fullName }) => (
                    <option key={fullName} value={fullName}>
                      {fullName.slice(EVAL_OWNER.length + 1)}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </label>
        </div>
        {repo && command && (
          <>
            <ol className="list-decimal space-y-3 pl-5 text-muted-foreground">
              <li>
                <a className={link} href="https://github.com/mupt-ai/dari-docs#get-started">
                  Install Dari Docs
                </a>
                {slug && (
                  <>
                    {" "}
                    with support for <code>--benchmark</code>
                  </>
                )}
                , sign in with <code>self-bench login</code>, then run this from the repository
                checkout:
                <pre className="mt-2 overflow-x-auto border border-border bg-background p-3 text-xs text-foreground">
                  <code>{command}</code>
                </pre>
              </li>
              <li>
                Make sure{" "}
                <Link className={link} to={repoPagePath(benchmark?.fullName ?? repo.fullName)}>
                  {slug ?? "the PR benchmark"}
                </Link>{" "}
                has approved tasks.
              </li>
              <li>
                Create a{" "}
                <Link className={link} to="/settings/api-keys">
                  SelfBench API key
                </Link>{" "}
                and add it as the GitHub Actions secret{" "}
                <code className="text-xs">SELFBENCH_API_KEY</code>.
              </li>
              <li>
                Commit the generated config and workflow. The bot posts the before/after results on
                PRs that change your selected docs.
              </li>
            </ol>
            <a className={link} href={`${github}/${repo.fullName}/actions`}>
              View GitHub Actions
            </a>
          </>
        )}
        {!custom.length && (
          <Link className={link} to="/custom">
            Create a Custom Benchmark
          </Link>
        )}
      </section>
    </div>
  );
}
