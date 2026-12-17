import React from "react";
import { EvaluationRequestError, evaluationRequest } from "../evaluation/api";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { Button, controlStyles, fieldStyles, Notice } from "../primitives/ui";

type Attempt = {
  attempt: string;
  authorization: { url: string; expiresAt: string } & (
    | { type: "device_code"; code: string; interval: number }
    | { type: "authorization_code" }
  );
};
type Result = { status: "pending"; retryAfter: number } | { status: "connected" | "expired" };
export function ConnectSubscription({
  url,
  provider,
  kind,
  close,
  refresh,
}: {
  url: string;
  provider: string;
  kind: string;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const initialFocus = React.useRef<HTMLInputElement>(null);
  const titleId = React.useId();
  const [name, setName] = React.useState("");
  const [code, setCode] = React.useState("");
  const [attempt, setAttempt] = React.useState<Attempt>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const auth = attempt?.authorization;
  const connected = React.useCallback(async () => {
    await refresh();
    close();
  }, [refresh, close]);
  const onApproved = React.useEffectEvent(connected);
  async function cancel() {
    if (busy) return;
    if (!attempt) return close();
    setBusy(true);
    try {
      await evaluationRequest(url, { cancel: attempt.attempt });
    } catch {
      setError("Could not cancel sign-in. Please try again.");
      setBusy(false);
      return;
    }
    close();
    await refresh();
  }
  React.useEffect(() => {
    if (busy || !attempt || auth?.type !== "device_code") return;
    let stopped = false;
    let failures = 0;
    const expires = Date.parse(auth.expiresAt);
    let timer: ReturnType<typeof setTimeout>;
    function schedule(seconds: number) {
      timer = setTimeout(async () => {
        if (stopped) return;
        // Ask even after local expiry: the last approval response may have been lost.
        try {
          const result = await evaluationRequest<Result>(url, { attempt: attempt?.attempt });
          if (stopped) return;
          failures = 0;
          setError("");
          if (result.status === "pending") return schedule(result.retryAfter);
          if (result.status === "connected") return await onApproved();
          setError("Sign-in expired. Close this window and start again.");
        } catch (error) {
          if (stopped) return;
          if (
            !(error instanceof EvaluationRequestError) ||
            error.status >= 500 ||
            error.status === 429
          ) {
            if (Date.now() >= expires)
              return setError(
                "Could not confirm sign-in. Close this window and check your accounts.",
              );
            setError("Could not reach the server. Retrying…");
            return schedule(Math.max(seconds, Math.min(30, 2 ** ++failures)));
          }
          setError("Sign-in failed. Close this window and try again.");
        }
      }, seconds * 1000);
    }
    schedule(auth.interval);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [attempt, auth, url, busy]);
  const waiting = auth?.type === "device_code";
  return (
    <Dialog
      initialFocus={initialFocus}
      size="small"
      onDismiss={cancel}
      busy={busy}
      aria-labelledby={titleId}
    >
      <DialogHeader
        title={`Add ${provider} Subscription`}
        titleId={titleId}
        onClose={cancel}
        busy={busy}
      />
      <form
        className="ph-no-capture"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || waiting || !name.trim()) return;
          setBusy(true);
          setError("");
          try {
            if (!attempt)
              setAttempt(await evaluationRequest<Attempt>(url, { kind, name: name.trim() }));
            else {
              const result = await evaluationRequest<Result>(url, {
                attempt: attempt.attempt,
                code: code.trim(),
              });
              if (result.status !== "connected") throw Error();
              await connected();
            }
          } catch {
            setError("Could not connect. Close this window and try again.");
          } finally {
            setBusy(false);
            setCode("");
          }
        }}
      >
        <DialogBody>
          {!auth ? (
            <>
              <label className={fieldStyles}>
                Subscription Name
                <input
                  className={controlStyles}
                  required
                  maxLength={48}
                  ref={initialFocus}
                  value={name}
                  placeholder="Personal or Work"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <p className="text-sm text-muted-foreground">
                SelfBench will encrypt this sign-in for your private benchmark runs. Provider usage
                limits and overage charges may apply.
              </p>
            </>
          ) : (
            <>
              <a
                href={auth.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-brand underline"
              >
                Sign In with {waiting ? "ChatGPT" : "Claude"}
              </a>
              {auth.type === "device_code" ? (
                <div role="status">
                  Enter <strong className="font-mono select-all">{auth.code}</strong> on the sign-in
                  page. Waiting for approval…
                </div>
              ) : (
                <label className={fieldStyles}>
                  Authorization Code
                  <input
                    type="password"
                    autoComplete="off"
                    className={controlStyles}
                    required
                    maxLength={2048}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                </label>
              )}
            </>
          )}
          {error && <Notice>{error}</Notice>}
        </DialogBody>
        <DialogFooter>
          <Button disabled={busy} onClick={cancel}>
            Cancel
          </Button>
          {!waiting && (
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !name.trim() || (!!auth && !code.trim())}
            >
              {auth ? "Connect" : "Continue"}
            </Button>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
