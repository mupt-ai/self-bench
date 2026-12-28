import { useEffect, useState } from "react";
import type { RunningJob } from "../../../../src/contracts/activity";
import { requestJson } from "../api";
export type Activity = RunningJob[] | "error" | undefined;

/** One poll for the Running Now page and both sidebars. */
export function useActivity(org: string): Activity {
  const [snapshot, setSnapshot] = useState<{ org: string; jobs: Activity }>();
  useEffect(() => {
    let timer: number | undefined;
    let pending: AbortController | undefined;
    function refresh() {
      window.clearTimeout(timer);
      pending?.abort();
      if (document.hidden) return;
      pending = new AbortController();
      const { signal } = pending;
      requestJson<RunningJob[]>(`/api/orgs/${encodeURIComponent(org)}/activity`, { signal })
        .then((jobs) => {
          if (!signal.aborted)
            setSnapshot((previous) =>
              previous?.org === org && JSON.stringify(previous.jobs) === JSON.stringify(jobs)
                ? previous
                : { org, jobs },
            );
        })
        .catch(() => {
          if (!signal.aborted) setSnapshot({ org, jobs: "error" });
        })
        .finally(() => {
          if (!signal.aborted) timer = window.setTimeout(refresh, 5000);
        });
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.clearTimeout(timer);
      pending?.abort();
    };
  }, [org]);
  return snapshot?.org === org ? snapshot.jobs : undefined;
}
