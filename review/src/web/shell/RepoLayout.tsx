import { useMatch } from "react-router";
import { BatchProvider } from "../batches/BatchProvider";
import { repoPagePath, useRepoParams } from "../paths";
import { ScopeLayout } from "./ScopeLayout";
import { useOrg } from "./SiteLayout";

/**
 * Repository pages share generation state across the Dataset, batch history and batch details.
 */
export function RepoLayout() {
  const { owner, name } = useRepoParams();
  const { org } = useOrg();
  const repo = `${owner}/${name}`;
  const showingBatches = !!useMatch(`${repoPagePath(repo)}/batches/*`);
  return (
    <BatchProvider key={`${org.login}/${repo}`} repoId={{ org: org.login, fullName: repo }}>
      <ScopeLayout
        datasetSubpage={showingBatches}
        afterDataset={[{ path: "/environments", label: "Repo Variants" }]}
      />
    </BatchProvider>
  );
}
