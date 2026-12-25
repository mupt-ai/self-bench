import React from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router";
import { SESSION_EXPIRED } from "../session-expired";
import { forgetPerson, identifyPerson } from "../telemetry";
import { BatchesPage } from "./batches/BatchesPage";
import { BatchPage } from "./batches/BatchPage";
import { BenchmarkDatasetPage } from "./benchmarks/BenchmarkDatasetPage";
import { BenchmarkLayout } from "./benchmarks/BenchmarkLayout";
import { BenchmarksPage } from "./benchmarks/BenchmarksPage";
import { BenchmarkTaskPage } from "./benchmarks/BenchmarkTaskPage";
import { CodeReviewLayout } from "./code-review/CodeReviewLayout";
import { CodeReviewDatasetPage } from "./code-review/DatasetPage";
import { CodeReviewResultsPage } from "./code-review/ResultsPage";
import { ReviewBatchPage } from "./code-review/ReviewDataset";
import { ReviewTaskPage } from "./code-review/ReviewTaskPage";
import { CodeReviewRunPage } from "./code-review/RunPage";
import { CredentialsPage } from "./credentials/CredentialsPage";
import { DocsBatches } from "./docs-checks/DocsBatches";
import { DocsChecksPage, DocsRunPage } from "./docs-checks/DocsChecksPage";
import { DocsLayout, DocsResults } from "./docs-checks/DocsLayout";
import { ReviewSuggestions } from "./docs-checks/Suggestions";
import { EnvironmentsPage } from "./environments/EnvironmentsPage";
import { EvaluationPage } from "./evaluation/EvaluationPage";
import { GroupDatasetPage } from "./groups/GroupDatasetPage";
import { GroupLayout } from "./groups/GroupLayout";
import { GroupReleasesPage } from "./groups/GroupReleasesPage";
import { GroupSettingsPage } from "./groups/GroupSettingsPage";
import { ReleaseGate } from "./groups/ReleaseGate";
import { ReleasePage } from "./groups/ReleasePage";
import { ReleaseTargetPage } from "./groups/ReleaseTargetPage";
import { HarnessesPage } from "./harnesses/HarnessesPage";
import { AddPrPage } from "./pages/AddPrPage";
import { AddScenarioPage } from "./pages/AddScenarioPage";
import { EvalsPage } from "./pages/EvalsPage";
import { LoginPage } from "./pages/LoginPage";
import { RepoPage } from "./pages/RepoPage";
import { RepoSettingsPage } from "./pages/RepoSettingsPage";
import { ReposPage } from "./pages/ReposPage";
import { TaskPage } from "./pages/TaskPage";
import { ErrorBoundary } from "./primitives/ErrorBoundary";
import { SiteSkeleton } from "./primitives/LoadingSkeleton";
import { DemoRunPage } from "./run/DemoRunPage";
import { RunPage } from "./run/RunPage";
import {
  fetchSession,
  requestSignOut,
  SessionContext,
  type SessionState,
  useSession,
} from "./session";
import { ApiKeysPage } from "./settings/ApiKeysPage";
import { BillingPage } from "./settings/BillingPage";
import { MembersPage } from "./settings/MembersPage";
import { RepoLayout } from "./shell/RepoLayout";
import { SiteLayout } from "./shell/SiteLayout";

/**
 * selfbench.dev. One session probe on boot decides between the login page and the shell;
 * every route lives under the `.sb` root so the site's tokens apply.
 */
export function WebApp() {
  const [session, setSession] = React.useState<SessionState>({ status: "loading" });
  React.useEffect(() => {
    let cancelled = false;
    const expired = () => {
      cancelled = true;
      // Whoever signs in next may be someone else; their events must not join this person's.
      forgetPerson();
      setSession({ status: "anonymous" });
    };
    window.addEventListener(SESSION_EXPIRED, expired);
    void fetchSession().then((found) => {
      if (cancelled) return;
      // A session that ended while the page was closed leaves its person identified.
      if (found.status === "anonymous") forgetPerson();
      setSession(found);
    });
    return () => {
      cancelled = true;
      window.removeEventListener(SESSION_EXPIRED, expired);
    };
  }, []);
  React.useEffect(() => {
    if (session.status === "signed-in") identifyPerson(session.user);
  }, [session]);
  const signOut = React.useCallback(async () => {
    await requestSignOut();
    forgetPerson();
    setSession({ status: "anonymous" });
  }, []);
  const value = React.useMemo(() => ({ session, signOut }), [session, signOut]);
  return (
    <SessionContext.Provider value={value}>
      <div className="sb min-h-full bg-background font-sans text-sm leading-6 text-foreground antialiased [&_a]:no-underline [&_button:not(:disabled)]:cursor-pointer [&_:focus-visible]:outline-1 [&_:focus-visible]:outline-ring [&_:focus-visible]:outline-offset-1 motion-reduce:[&_*]:transition-none">
        {session.status === "loading" ? (
          <SiteSkeleton />
        ) : (
          <BrowserRouter>
            <ErrorBoundary>
              <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/demo/run" element={<DemoRunPage />} />
                <Route element={<RequireUser />}>
                  <Route index element={<Navigate to="/repos" replace />} />
                  <Route path="repos" element={<ReposPage />} />
                  <Route path="docs-checks" element={<ReposPage view="docs" />} />
                  <Route path="docs-checks/:owner/:name" element={<DocsLayout />}>
                    <Route index element={<DocsChecksPage />} />
                    <Route path="add-task" element={<DocsChecksPage adding />} />
                    <Route path="batches" element={<DocsBatches />} />
                    <Route path="batches/new" element={<DocsChecksPage adding batch />} />
                    <Route path="batches/:jobId" element={<ReviewSuggestions />} />
                    <Route path="run" element={<DocsRunPage />} />
                    <Route path="results" element={<DocsResults />} />
                  </Route>
                  <Route path="code-review" element={<ReposPage view="review" />} />
                  <Route path="code-review/:owner/:name" element={<CodeReviewLayout />}>
                    <Route index element={<CodeReviewDatasetPage />} />
                    <Route path="tasks/:taskId" element={<ReviewTaskPage />} />
                    <Route path="add-prs" element={<CodeReviewDatasetPage adding />} />
                    <Route path="batches" element={<ReviewBatchPage />} />
                    <Route path="run" element={<CodeReviewRunPage />} />
                    <Route path="results" element={<CodeReviewResultsPage />} />
                  </Route>
                  <Route path="settings/credentials" element={<CredentialsPage />} />
                  <Route path="settings/api-keys" element={<ApiKeysPage />} />
                  <Route path="settings/members" element={<MembersPage />} />
                  <Route path="harnesses" element={<HarnessesPage />} />
                  <Route path="settings/harnesses" element={<Navigate to="/harnesses" replace />} />
                  <Route
                    path="settings/conditions"
                    element={<Navigate to="/harnesses" replace />}
                  />
                  {session.status === "signed-in" && session.managedOffering && (
                    <Route path="settings/billing" element={<BillingPage />} />
                  )}
                  <Route path="custom" element={<EvalsPage />} />
                  <Route path="evals" element={<Navigate to="/custom" replace />} />
                  <Route
                    path="repos/evals/:name/*"
                    element={<MovedTo prefix="/custom" from={3} />}
                  />
                  <Route path="benchmarks/*" element={<MovedTo prefix="/public" from={2} />} />
                  <Route path="groups" element={<Navigate to="/releases" replace />} />
                  <Route
                    path="releases"
                    element={
                      <ReleaseGate>
                        <ReleasePage />
                      </ReleaseGate>
                    }
                  />
                  <Route
                    path="releases/repos/:owner/:name"
                    element={
                      <ReleaseGate>
                        <ReleaseTargetPage kind="repos" />
                      </ReleaseGate>
                    }
                  />
                  <Route
                    path="releases/public/:owner/:name"
                    element={
                      <ReleaseGate>
                        <ReleaseTargetPage kind="public" />
                      </ReleaseGate>
                    }
                  />
                  <Route
                    path="releases/custom/:name"
                    element={
                      <ReleaseGate>
                        <ReleaseTargetPage kind="custom" />
                      </ReleaseGate>
                    }
                  />
                  <Route
                    path="groups/:slug"
                    element={
                      <ReleaseGate>
                        <GroupLayout />
                      </ReleaseGate>
                    }
                  >
                    <Route index element={<GroupDatasetPage />} />
                    <Route path="run" element={<RunPage />} />
                    <Route path="results" element={<EvaluationPage />} />
                    <Route path="releases" element={<GroupReleasesPage />} />
                    <Route path="settings" element={<GroupSettingsPage />} />
                  </Route>
                  <Route path="public" element={<BenchmarksPage />} />
                  <Route path="public/:owner/:name" element={<BenchmarkLayout />}>
                    <Route index element={<BenchmarkDatasetPage />} />
                    <Route path="run" element={<RunPage />} />
                    <Route path="results" element={<EvaluationPage />} />
                    <Route path="releases" element={<ReleaseRedirect />} />
                  </Route>
                  <Route path="repos/:owner/:name" element={<RepoLayout />}>
                    <Route path="add-task" element={<Navigate to=".." replace />} />
                    <Route path="add-scenario" element={<Navigate to=".." replace />} />
                    <Route path="add-workspace-scenario" element={<Navigate to=".." replace />} />
                    {repoRoutes()}
                  </Route>
                  <Route path="custom/:name" element={<RepoLayout />}>
                    <Route path="add-task" element={<AddScenarioPage />} />
                    <Route path="add-scenario" element={<Navigate to="../add-task" replace />} />
                    <Route
                      path="add-workspace-scenario"
                      element={<Navigate to="../add-task" replace />}
                    />
                    {repoRoutes()}
                  </Route>
                  <Route path="repos/:owner/:name/tasks/:runId/:taskId" element={<TaskPage />} />
                  <Route
                    path="docs-checks/:owner/:name/tasks/:runId/:taskId"
                    element={<DocsLayout />}
                  />
                  <Route path="custom/:name/tasks/:runId/:taskId" element={<TaskPage />} />
                  <Route path="public/:owner/:name/tasks/*" element={<BenchmarkTaskPage />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Route>
              </Routes>
            </ErrorBoundary>
          </BrowserRouter>
        )}
      </div>
    </SessionContext.Provider>
  );
}

function RequireUser() {
  const { session } = useSession();
  if (session.status !== "signed-in") return <Navigate to="/login" replace />;
  return (
    <SiteLayout user={session.user} orgs={session.orgs} managedOffering={session.managedOffering} />
  );
}

/** A repository's or custom benchmark's pages, the same under `/repos/:owner/:name` and `/custom/:name`. */
function repoRoutes() {
  return (
    <>
      <Route index element={<RepoPage />} />
      <Route path="batches" element={<BatchesPage />} />
      <Route path="batches/:batchId" element={<BatchPage />} />
      <Route path="add-prs" element={<AddPrPage />} />
      <Route path="evaluations" element={<EvaluationPage />} />
      <Route path="results" element={<EvaluationPage />} />
      <Route path="releases" element={<ReleaseRedirect />} />
      <Route path="dataset" element={<Navigate to=".." replace />} />
      <Route path="run" element={<RunPage />} />
      <Route path="environments" element={<EnvironmentsPage />} />
      <Route path="settings" element={<RepoSettingsPage />} />
      <Route
        path="settings/credentials"
        element={<Navigate to="/settings/credentials" replace />}
      />
    </>
  );
}

/** A Releases tab's old address (`/repos/o/n/releases`): the same page under Release. */
function ReleaseRedirect() {
  const { pathname, search } = useLocation();
  return <Navigate to={`/releases${pathname.replace(/\/releases$/, "")}${search}`} replace />;
}

/** An old address (`/benchmarks/...`, `/repos/evals/...`): the same page at its new one. */
function MovedTo({ prefix, from }: { prefix: string; from: number }) {
  const { pathname, search, hash } = useLocation();
  const rest = pathname.split("/").slice(from).join("/");
  return <Navigate to={`${prefix}${rest ? `/${rest}` : ""}${search}${hash}`} replace />;
}
