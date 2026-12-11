import { useNavigate, useParams } from "react-router";
import { AddScenarioSheet } from "../generation/AddScenarioSheet";
import { repoPagePath } from "../paths";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { RepoPage } from "./RepoPage";

/** Add Custom Task opens the sheet over the dataset; the agent starts from the repository at a commit. */
export function AddScenarioPage() {
  const { owner, name } = useParams();
  const { org } = useOrg();
  const navigate = useNavigate();
  const fullName = `${owner}/${name}`;
  useDocumentTitle(`Add Custom Task · ${fullName}`);
  return (
    <>
      <RepoPage />
      <AddScenarioSheet
        key={`${org.login}/${fullName}`}
        org={org}
        fullName={fullName}
        onClose={() => void navigate(repoPagePath(fullName))}
        onComplete={() => void navigate(`${repoPagePath(fullName)}?state=in_progress`)}
      />
    </>
  );
}
