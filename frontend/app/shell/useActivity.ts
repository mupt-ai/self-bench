import { useEffect, useState } from "react";
import { ACTIVITY_INTERVAL_MS, type ActivityFeed } from "../../../src/contracts/activity";
import { requestJson } from "../../shared/api/client";

export type Activity = ActivityFeed | "error" | undefined;

/** One poll for the Running Now page and both sidebars. */
export function useActivity(org: string): Activity {
  const [snapshot, setSnapshot] = useState<{ org: string; activity: Activity }>();
  useEffect(() => {
    let timer: number | undefined;
    let pending: AbortController | undefined;
    function refresh() {
      window.clearTimeout(timer);
      pending?.abort();
      if (document.hidden) return;
      pending = new AbortController();
      const { signal } = pending;
      requestJson<ActivityFeed>(`/api/orgs/${encodeURIComponent(org)}/activity`, { signal })
        .then((activity) => {
          if (!signal.aborted)
            setSnapshot((previous) =>
              previous?.org === org &&
              JSON.stringify(previous.activity) === JSON.stringify(activity)
                ? previous
                : { org, activity },
            );
        })
        .catch(() => {
          if (!signal.aborted) setSnapshot({ org, activity: "error" });
        })
        .finally(() => {
          if (!signal.aborted) timer = window.setTimeout(refresh, ACTIVITY_INTERVAL_MS);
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
  return snapshot?.org === org ? snapshot.activity : undefined;
}
