import { BatchProvider } from "../batches/BatchProvider";
import { useRepoParams } from "../paths";
import { ScopeLayout } from "./ScopeLayout";
import { useOrg } from "./SiteLayout";

/**
 * Repository pages share generation state across the Dataset, batch history and batch details.
 */
export function RepoLayout() {
  const { owner, name } = useRepoParams();
  const { org } = useOrg();
  const repo = `${owner}/${name}`;
  return (
    <BatchProvider key={`${org.login}/${repo}`} repoId={{ org: org.login, fullName: repo }}>
      <ScopeLayout afterDataset={[{ path: "/environments", label: "Repo Variants" }]} />
    </BatchProvider>
  );
}
