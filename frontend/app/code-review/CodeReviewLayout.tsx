import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, Outlet, useMatch, useParams } from "react-router";
import type { ReviewCandidate, ReviewRun } from "../../../src/code-review/store";
import { fetchConnectedRepos, repoPath, requestJson } from "../../shared/api/client";
import { Notice, PageFrame } from "../../shared/ui/ui";
import { BatchProvider, useBatches } from "../batches/BatchProvider";
import { CodeReviewScope } from "../evaluation/useEvaluationScope";
import { ScopeLayout } from "../shell/ScopeLayout";
import { useOrg } from "../shell/SiteLayout";
import type { DatasetRepository } from "../task/DatasetHeader";
import { reviewBatches } from "./review-batches";

export const codeReviewPath = (fullName: string) => `/code-review/${fullName}`;

type Data = { cases: ReviewCandidate[]; runs: ReviewRun[]; runsTruncated?: boolean };
type Action = "approve" | "reject" | "run";

/**
 * A Code Review repository's cases and runs, shared by its Dataset, Run, and Results pages. The
 * request in progress is kept here too, so a review goes on while another page is open.
 */
interface CodeReview {
  /** The API its cases and runs are under. */
  base: string;
  repository: DatasetRepository | undefined;
  data?: Data;
  reload(): Promise<void>;
  error: string;
  busy?: Action;
  /** Sends one action and reloads the cases and runs. Undefined when it failed (`error`). */
  act<T>(action: Action, body: unknown): Promise<T | undefined>;
}

const Context = createContext<CodeReview | null>(null);

export function useCodeReview() {
  const review = useContext(Context);
  if (!review) throw new Error("useCodeReview must be used under CodeReviewLayout");
  return review;
}

/** A repository connected to Code Review: its own pages, apart from its Code Generation benchmark's. */
export function CodeReviewLayout() {
  const { owner, name } = useParams();
  const { org } = useOrg();
  const repo = `${owner}/${name}`;
  return <Connected key={`${org.login}/${repo}`} org={org.login} repo={repo} />;
}

function Connected({ org, repo }: { org: string; repo: string }) {
  const [connected, setConnected] = useState<DatasetRepository>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    fetchConnectedRepos(org).then(
      (repos) => {
        if (!live) return;
        const found = repos.find(
          (r) => r.codeReview && r.fullName.toLowerCase() === repo.toLowerCase(),
        );
        if (found) setConnected(found);
        else setError("This repository isn't connected to Code Review.");
      },
      (cause: Error) => live && setError(cause.message),
    );
    return () => {
      live = false;
    };
  }, [org, repo]);
  if (connected) return <CodeReviewPages org={org} repo={repo} repository={connected} />;
  return (
    <PageFrame>
      {error ? (
        <Notice>
          {error}
          <Link to="/code-review">Back to Code Review</Link>
        </Notice>
      ) : (
        <p role="status">Loading repository…</p>
      )}
    </PageFrame>
  );
}

export function CodeReviewPages({
  org,
  repo,
  repository,
}: {
  org: string;
  repo: string;
  repository?: DatasetRepository;
}) {
  const orgContext = useOrg();
  const viewingTask = useMatch("/code-review/:owner/:name/tasks/:taskId");
  const base = `${repoPath(org, repo)}/code-review`;
  const [data, setData] = useState<Data>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<Action>();
  // Batch approval and task decisions can reload concurrently. Keep the newest successful read.
  const version = useRef(0);
  const applied = useRef(0);
  // A fallback snapshot must not clear an error from a more recent refresh.
  const settled = useRef(0);
  const [loadError, setLoadError] = useState("");
  const reload = useCallback(async () => {
    const request = ++version.current;
    try {
      const found = await requestJson<Data>(base);
      if (request > applied.current) {
        applied.current = request;
        setData(found);
      }
      if (request > settled.current) {
        settled.current = request;
        setLoadError("");
      }
    } catch (cause) {
      if (request > settled.current) {
        settled.current = request;
        setLoadError(cause instanceof Error ? cause.message : "Could not refresh code review.");
      }
      // Pollers need to retry unless a newer successful read already covers their update.
      if (request > applied.current) throw cause;
    }
  }, [base]);
  // Initial and post-action reads surface the ordered loadError directly in the page.
  const refreshPage = useCallback(() => reload().catch(() => undefined), [reload]);
  useEffect(() => {
    void refreshPage();
    return () => {
      applied.current = ++version.current;
      settled.current = version.current;
    };
  }, [refreshPage]);
  const act = useCallback(
    async <T,>(action: Action, body: unknown) => {
      setError("");
      setBusy(action);
      let result: T | undefined;
      try {
        result = await requestJson<T>(`${base}/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Code review failed.");
      }
      // A failed review is still recorded, and a refused decision means the case has changed.
      await refreshPage();
      setBusy(undefined);
      return result;
    },
    [base, refreshPage],
  );
  const review = useMemo(
    () => ({ base, repository, data, reload, error: error || loadError, busy, act }),
    [base, repository, data, reload, error, loadError, busy, act],
  );
  const cases = data?.cases;
  const batches = useMemo(
    () => reviewBatches({ base, pages: codeReviewPath(repo), label: repo, cases: cases ?? [] }),
    [base, repo, cases],
  );
  return (
    <CodeReviewScope>
      <Context.Provider value={review}>
        <BatchProvider source={batches}>
          <FollowBatches reload={refreshPage} />
          {viewingTask ? <Outlet context={orgContext} /> : <ScopeLayout runsEnabled={false} />}
        </BatchProvider>
      </Context.Provider>
    </CodeReviewScope>
  );
}

/** A batch saves tasks as it verifies them, so the dataset is read again whenever one changes. */
function FollowBatches({ reload }: { reload(): Promise<unknown> }) {
  const { revision } = useBatches();
  useEffect(() => {
    if (revision > 0) void reload();
  }, [revision, reload]);
  return null;
}
