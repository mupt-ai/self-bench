import { useMemo } from "react";
import { BatchProvider } from "../batches/BatchProvider";
import { generationBatches } from "../batches/generation-source";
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
  const source = useMemo(
    () => generationBatches({ org: org.login, fullName: repo }),
    [org.login, repo],
  );
  return (
    <BatchProvider key={source.key} source={source}>
      <ScopeLayout afterDataset={[{ path: "/environments", label: "Repo Variants" }]} />
    </BatchProvider>
  );
}
