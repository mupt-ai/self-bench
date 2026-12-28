import React from "react";
import { fetchMergedPullRequests, type MergedPullRequest } from "../../shared/api/client";
export function useMergedPrList(org: string, fullName: string) {
  const [search, setSearch] = React.useState("");
  const [rows, setRows] = React.useState<MergedPullRequest[]>([]);
  const [page, setPage] = React.useState(1);
  const [nextPage, setNextPage] = React.useState<number | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [listError, setListError] = React.useState<string | null>(null);
  const [retry, setRetry] = React.useState(0);
  const [incomplete, setIncomplete] = React.useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry explicitly reloads the same page.
  React.useEffect(() => {
    let active = true;
    setLoading(true);
    setListError(null);
    fetchMergedPullRequests(org, fullName, page).then(
      (result) => {
        if (!active) return;
        setRows((previous) =>
          page === 1
            ? result.pullRequests
            : [
                ...previous,
                ...result.pullRequests.filter(
                  (row) => !previous.some((item) => item.number === row.number),
                ),
              ],
        );
        setNextPage(result.nextPage);
        setIncomplete(result.incomplete);
        setLoading(false);
      },
      (cause: Error) => {
        if (!active) return;
        setListError(cause.message);
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [org, fullName, page, retry]);

  const query = search.trim().toLowerCase();
  const visible = rows.filter((pr) =>
    `${pr.title} #${pr.number} ${pr.author}`.toLowerCase().includes(query),
  );

  return {
    search,
    setSearch,
    visible,
    loading,
    listError,
    query,
    incomplete,
    nextPage,
    onRetry: () => setRetry((value) => value + 1),
    onMore: () => {
      if (nextPage !== null) setPage(nextPage);
    },
  };
}
