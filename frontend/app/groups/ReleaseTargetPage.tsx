import { useLocation } from "react-router";
import { Breadcrumbs, PageFrame } from "../../shared/ui/ui";
import { BenchmarkReleasesPage } from "../benchmarks/BenchmarkReleasesPage";
import { ReleasesPage } from "../releases/ReleasesPage";

/**
 * One repository's, public benchmark's, or custom benchmark's Public Results page, under Release at
 * /releases/{repos|public|custom}/…, with a way back to the Release page.
 */
export function ReleaseTargetPage({ kind }: { kind: "repos" | "public" | "custom" }) {
  const { pathname } = useLocation();
  const name = pathname.split("/").slice(3).join("/");
  return (
    <PageFrame>
      <Breadcrumbs
        items={[
          { label: "Release", to: "/releases" },
          { label: name, mono: true },
        ]}
      />
      {kind === "public" ? <BenchmarkReleasesPage /> : <ReleasesPage />}
    </PageFrame>
  );
}
