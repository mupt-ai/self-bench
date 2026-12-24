import { useParams } from "react-router";
import { BENCHMARKS } from "../../../../src/public/paths";
import { publicPageUrl } from "../releases/api";
import { Releases } from "../releases/ReleasesPage";
import { useOrg } from "../shell/SiteLayout";

/**
 * A public benchmark's publish page: the repository's, over the benchmark's runs, with the same
 * choice of publishing its tasks, their trials, and its model summaries. selfbench.dev lists it under Public Benchmarks, at /evals/<org>/<name>, beside any
 * other workspace's release of the same benchmark.
 */
export function BenchmarkReleasesPage() {
  const { org } = useOrg();
  const { owner = "", name = "" } = useParams();
  const benchmark = `${owner}/${name}`;
  return (
    <Releases
      target={{
        url: `/api/orgs/${encodeURIComponent(org.login)}/benchmarks/${benchmark}/releases`,
        label: benchmark,
        pageUrl: (site, release) =>
          publicPageUrl(site, `${BENCHMARKS}/${release.fullName}`, release.publisher),
        subject: { name: "the benchmark", pullRequests: false },
      }}
    />
  );
}
