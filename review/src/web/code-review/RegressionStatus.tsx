import { useEffect, useState } from "react";
import { requestJson } from "../api";
import { useCodeReview } from "./CodeReviewLayout";

interface Status {
  status: string;
  cases?: { id: string }[];
  rejected?: { pullNumber: number; reason: string }[];
  failed?: number[];
}
export function RegressionStatus() {
  const { base, reload } = useCodeReview();
  const [text, setText] = useState("");
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await requestJson<Status>(`${base}/regression`);
        if (!live) return;
        if (result.status === "RUNNING") {
          setText("Replaying regression tests in isolated containers…");
          timer = setTimeout(poll, 10000);
          return;
        }
        if (result.status === "IDLE" || result.status === "DISABLED") {
          setText("");
          return;
        }
        if (result.status !== "COMPLETED") {
          setText(`Regression replay: ${result.status.toLowerCase()}.`);
          return;
        }
        await reload();
        if (!live) return;
        setText(
          [
            `Latest replay: ${result.cases?.length} ${result.cases?.length === 1 ? "candidate" : "candidates"}.`,
            ...(result.rejected ?? []).map((r) => `#${r.pullNumber}: ${r.reason}`),
            ...(result.failed ?? []).map(
              (n) =>
                `#${n}: verification unavailable. Check GitHub access, test dependencies and sandbox configuration.`,
            ),
          ].join("\n"),
        );
      } catch {
        if (!live) return;
        setText("Could not load regression replay status. Retrying in 10 seconds…");
        timer = setTimeout(poll, 10000);
      }
    }
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [base, reload]);
  return text ? (
    <p role="status" className="my-4 whitespace-pre-wrap text-sm text-muted-foreground">
      {text}
    </p>
  ) : null;
}
