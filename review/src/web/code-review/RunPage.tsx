import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { CredentialInfo } from "../../../../src/db/credentials";
import type { CatalogModel } from "../../../../src/gateway/catalog";
import { requestJson } from "../api";
import { isSandbox } from "../credentials/credential-presentation";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { InfoTooltip } from "../primitives/tooltip";
import {
  Button,
  buttonStyles,
  EmptyState,
  fieldStyles,
  Notice,
  PageContent,
  PageHeader,
  Select,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { ModelField } from "./ModelField";

/** Has a model review an approved case's code, and another judge what it found. */
export function CodeReviewRunPage() {
  const { org } = useOrg();
  const { label, url, pages } = useEvaluationScope();
  const { data, error, busy, act } = useCodeReview();
  useDocumentTitle(`Run · ${label} · Code Review · SelfBench`);
  const [keys, setKeys] = useState<CredentialInfo[]>();
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [failed, setFailed] = useState("");
  const [caseId, setCaseId] = useState("");
  const [context, setContext] = useState("agent");
  const [reviewer, setReviewer] = useState({ credentialId: "", model: "" });
  const [grader, setGrader] = useState({ credentialId: "", model: "" });
  const [done, setDone] = useState(false);
  useEffect(() => {
    let live = true;
    const fail = (cause: Error) => live && setFailed(cause.message);
    requestJson<{ credentials: CredentialInfo[] }>(
      `/api/orgs/${encodeURIComponent(org.login)}/credentials`,
    ).then(
      (found) =>
        live &&
        setKeys(found.credentials.filter((k) => k.auth === "api-key" && !isSandbox(k.kind))),
      fail,
    );
    requestJson<{ models: CatalogModel[] }>(`${url}/catalog`).then(
      (found) => live && setModels(found.models),
      fail,
    );
    return () => {
      live = false;
    };
  }, [org.login, url]);
  const approved = data?.cases.filter((each) => each.state === "accepted");
  const selected = approved?.find((each) => each.id === caseId) ?? approved?.[0];
  const problem = error || failed;
  async function run() {
    setDone(false);
    setDone(!!(await act("run", { caseId: selected?.id, reviewer, grader, context })));
  }
  return (
    <PageContent className="space-y-6 pb-12">
      <PageHeader
        title="Run"
        description="Give a reviewer the code before the fix, and see which known bugs it finds."
      />
      {problem && <Notice>{problem}</Notice>}
      {done && (
        <Notice tone="success">
          Review finished.
          <Link to={`${pages}/results`}>View Results</Link>
        </Notice>
      )}
      {!approved || !keys ? (
        !problem && <p role="status">Loading…</p>
      ) : !selected ? (
        <EmptyState
          title="No Approved Cases"
          action={
            <Link className={buttonStyles.primary} to={pages}>
              Open Dataset
            </Link>
          }
        >
          Approve a case before running a reviewer on it.
        </EmptyState>
      ) : !keys.length ? (
        <EmptyState
          title="No Model API Keys"
          action={
            <Link className={buttonStyles.primary} to="/settings/credentials">
              Manage Credentials
            </Link>
          }
        >
          Reviewers and judges run on a saved model API key.
        </EmptyState>
      ) : (
        <fieldset disabled={!!busy} aria-label="Run Review" className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label htmlFor="case" className={fieldStyles}>
              Case
              <Select id="case" value={selected.id} onChange={(e) => setCaseId(e.target.value)}>
                {approved.map((each) => (
                  <option key={each.id} value={each.id}>
                    {caseLabel(each)}
                  </option>
                ))}
              </Select>
            </label>
            <label htmlFor="context" className={fieldStyles}>
              Repository Access
              <Select id="context" value={context} onChange={(e) => setContext(e.target.value)}>
                <option value="agent">Read-Only Agent · 3 Calls</option>
                <option value="agent-plus">Deep Review · 8 Calls</option>
                <option value="files">Diff and Excerpts</option>
                <option value="diff">Diff Only</option>
              </Select>
            </label>
          </div>
          <ModelField
            name="Reviewer"
            keys={keys}
            models={models}
            value={reviewer}
            onChange={setReviewer}
          />
          <ModelField
            name="Judge"
            keys={keys}
            models={models}
            value={grader}
            onChange={setGrader}
          />
          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              disabled={!reviewer.model || !grader.model || !!busy}
              onClick={run}
            >
              {busy === "run" ? "Reviewing…" : "Run Review"}
            </Button>
            <InfoTooltip label="The reviewer gets the code as it was. A separate judge gets the known bugs and the findings. Both use the selected keys and may incur charges." />
          </div>
        </fieldset>
      )}
    </PageContent>
  );
}
