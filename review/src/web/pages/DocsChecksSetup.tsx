import { ArrowRight, ArrowUpRight, Check, Copy } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { EVAL_OWNER } from "../../../../src/contracts/evals";
import type { ConnectedRepo } from "../api";
import { repoPagePath } from "../paths";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { Button, fieldStyles, Select } from "../primitives/ui";
import { useGitHubUrl } from "../session";
import { type RepoStats, RepositoryList } from "./RepositoryList";

const link = "font-medium text-foreground hover:text-brand";
const action = `${link} inline-flex items-center gap-1.5`;
const shellArg = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

export const docsChecksPath = (fullName: string) =>
  `/docs-checks?${new URLSearchParams({ repo: fullName })}`;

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
  const [search, setSearch] = useSearchParams();
  const repo = repos.find(({ fullName }) => fullName === search.get("repo"));
  return (
    <>
      <RepositoryList
        repos={repos}
        stats={stats}
        onDisconnect={onDisconnect}
        onConnect={onConnect}
        setupPath={docsChecksPath}
      />
      {repo && (
        <SetupDialog
          key={repo.fullName}
          org={org}
          repo={repo}
          custom={custom}
          onClose={() => setSearch({}, { replace: true })}
        />
      )}
    </>
  );
}

function SetupDialog({
  org,
  repo,
  custom,
  onClose,
}: {
  org: string;
  repo: ConnectedRepo;
  custom: ConnectedRepo[];
  onClose(): void;
}) {
  const github = useGitHubUrl();
  const source = useRef<HTMLSelectElement>(null);
  const [selectedBenchmark, setSelectedBenchmark] = useState("");
  const benchmark = custom.find(({ fullName }) => fullName === selectedBenchmark);
  const slug = benchmark?.fullName.slice(EVAL_OWNER.length + 1);
  const parts = [
    "dari-docs init",
    `--org ${shellArg(org)}`,
    `--repo ${shellArg(repo.fullName)}`,
    ...(slug ? [`--benchmark ${shellArg(slug)}`] : []),
  ];

  return (
    <Dialog
      size="large"
      initialFocus={source}
      onDismiss={onClose}
      aria-labelledby="docs-checks-setup"
      className="text-[13px] leading-5 [overflow-wrap:anywhere] [&_h2]:text-balance"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <DialogHeader
        titleId="docs-checks-setup"
        title={
          <>
            Set Up Docs Checks for <span className="font-mono">{repo.fullName}</span>
          </>
        }
        onClose={onClose}
      />
      <DialogBody>
        <label className={fieldStyles} htmlFor="docs-task-source">
          Task Source
          <Select
            ref={source}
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
        <div className="space-y-2 text-muted-foreground">
          <p>
            Check that{" "}
            <Link className={link} to={repoPagePath(benchmark?.fullName ?? repo.fullName)}>
              {slug ?? "the PR benchmark"}
            </Link>{" "}
            has approved tasks.
          </p>
          <p>
            <a className={link} href="https://github.com/mupt-ai/dari-docs#get-started">
              Install Dari Docs
            </a>
            {slug && (
              <>
                {" "}
                with <code>--benchmark</code> support
              </>
            )}
            , sign in with <code>self-bench login</code>, then run from your checkout:
          </p>
          <InitCommand key={parts.join(" ")} parts={parts} />
          <p>
            Save a{" "}
            <Link className={link} to="/settings/api-keys">
              SelfBench API Key
            </Link>{" "}
            as the GitHub Actions secret <code>SELFBENCH_API_KEY</code>.
          </p>
          <p>
            Commit the generated config and workflow. The bot posts before/after results on PRs that
            edit the selected docs.
          </p>
        </div>
      </DialogBody>
      <DialogFooter className="justify-start gap-x-6 gap-y-3">
        <a className={action} href={`${github}/${repo.fullName}/actions`}>
          <span>View GitHub Actions</span>
          <ArrowUpRight aria-hidden="true" className="size-3.5" />
        </a>
        {!custom.length && (
          <Link className={action} to="/custom">
            <span>Create a Custom Benchmark</span>
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
        )}
      </DialogFooter>
    </Dialog>
  );
}

function InitCommand({ parts }: { parts: string[] }) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 3000);
    return () => window.clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(parts.join(" "));
      setStatus("Copied");
    } catch {
      setStatus("Select the command and copy it manually.");
    }
  }
  return (
    <div>
      <div className="flex items-center gap-3 rounded-md border border-border bg-background py-2 pr-2 pl-3 text-foreground">
        <pre className="min-w-0 flex-1 text-xs leading-5 whitespace-pre-wrap select-all">
          <code>
            {parts.map((part, index) => (
              <Fragment key={part}>
                {index > 0 && " "}
                <span className="inline-block max-w-full">{part}</span>
              </Fragment>
            ))}
          </code>
        </pre>
        <Button
          size="icon"
          className="shrink-0"
          aria-label="Copy Command"
          title="Copy Command"
          onClick={copy}
        >
          {status === "Copied" ? (
            <Check className="size-4 text-brand" />
          ) : (
            <Copy className="size-4" />
          )}
        </Button>
      </div>
      <span role="status" className={status === "Copied" ? "sr-only" : "text-destructive"}>
        {status}
      </span>
    </div>
  );
}
