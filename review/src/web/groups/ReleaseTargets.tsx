import React from "react";
import { Link } from "react-router";
import { EVAL_OWNER } from "../../../../src/contracts/evals";
import { PRIVATE_IMPORT_REF } from "../../../../src/contracts/harbor-registry";
import { type ConnectedRepo, fetchConnectedRepos } from "../api";
import { type Benchmark, fetchBenchmarks } from "../benchmarks/api";
import { DataTable, Notice } from "../primitives/ui";
import { useOrg } from "../shell/SiteLayout";

/** One thing the workspace can release, and where its Public Results page is. */
interface Releasable {
  name: string;
  to: string;
  /** Why it can't be released, when it can't. */
  blocked?: string;
}

/** What each list of the Release page is built from. */
interface Targets {
  repositories: Releasable[];
  benchmarks: Releasable[];
  custom: Releasable[];
}

const byName = (left: Releasable, right: Releasable) => left.name.localeCompare(right.name);

/** The repositories, public benchmarks, and custom benchmarks a workspace can release. */
function releasables(repos: ConnectedRepo[], benchmarks: Benchmark[]): Targets {
  return {
    repositories: repos
      .filter((repo) => repo.kind === "github" && repo.prBenchmark)
      .map((repo) => ({
        name: repo.fullName,
        to: `/releases/repos/${repo.fullName}`,
        ...(repo.private ? { blocked: "Private" } : {}),
      }))
      .sort(byName),
    benchmarks: benchmarks
      // A private import has no registry page to release under, and one still being added has no tasks.
      .filter((benchmark) => benchmark.ref !== PRIVATE_IMPORT_REF && benchmark.status === "ready")
      .map((benchmark) => ({ name: benchmark.name, to: `/releases/public/${benchmark.name}` }))
      .sort(byName),
    custom: repos
      .filter((repo) => repo.kind === "eval")
      .map((repo) => {
        const slug = repo.fullName.slice(EVAL_OWNER.length + 1);
        return { name: slug, to: `/releases/custom/${slug}` };
      })
      .sort(byName),
  };
}

/**
 * The Release page's lists of what can be released besides groups: the workspace's repositories,
 * its public benchmarks, and its custom benchmarks, each opening its own Public Results page.
 */
export function ReleaseTargets() {
  const { org } = useOrg();
  const [targets, setTargets] = React.useState<Targets>();
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    setTargets(undefined);
    setError(null);
    Promise.all([fetchConnectedRepos(org.login), fetchBenchmarks(org.login)]).then(
      ([repos, benchmarks]) => !cancelled && setTargets(releasables(repos, benchmarks)),
      (cause: Error) => !cancelled && setError(cause.message),
    );
    return () => {
      cancelled = true;
    };
  }, [org.login]);
  if (error) return <Notice className="mt-8">{error}</Notice>;
  if (!targets) return null;
  return (
    <>
      <TargetList title="Repositories" items={targets.repositories} />
      <TargetList title="Public Benchmarks" items={targets.benchmarks} />
      <TargetList title="Custom Benchmarks" items={targets.custom} />
    </>
  );
}

function TargetList({ title, items }: { title: string; items: Releasable[] }) {
  return (
    <section className="mt-10" aria-label={title}>
      <h2 className="mb-3 text-sm font-medium">{title}</h2>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">None yet.</p>
      ) : (
        <DataTable>
          <tbody>
            {items.map((item) => (
              <tr key={item.to}>
                <td className="font-mono">
                  {item.blocked ? (
                    item.name
                  ) : (
                    <Link
                      className="hover:underline"
                      to={item.to}
                      aria-label={`Public Results for ${item.name}`}
                    >
                      {item.name}
                    </Link>
                  )}
                  {item.blocked && <small className="font-sans">{item.blocked}</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
    </section>
  );
}
