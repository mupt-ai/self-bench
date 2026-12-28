import { ArrowUpRight, Check, Copy, LoaderCircle } from "lucide-react";
import React from "react";
import { EvaluationRequestError, evaluationRequest } from "../../shared/api/evaluation";
import { Button, buttonStyles, controlStyles, fieldStyles, Notice } from "../../shared/ui/ui";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";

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
  initialName,
  kind,
  close,
  refresh,
}: {
  url: string;
  provider: string;
  initialName: string;
  kind: string;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const initialFocus = React.useRef<HTMLInputElement>(null);
  const titleId = React.useId();
  const [name, setName] = React.useState(initialName);
  const signIn = React.useRef<HTMLAnchorElement>(null);
  const [code, setCode] = React.useState("");
  const [attempt, setAttempt] = React.useState<Attempt>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const auth = attempt?.authorization;
  React.useEffect(() => {
    if (auth) signIn.current?.focus();
    else initialFocus.current?.select();
  }, [auth]);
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
      <DialogHeader title={`Connect ${provider}`} titleId={titleId} onClose={cancel} busy={busy} />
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
            setError(
              attempt
                ? "Could not verify this code. Check the code and try again."
                : "Could not start sign-in. Check that the name is unique and try again.",
            );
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
                Account Name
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
              <p className="text-[13px] leading-5 text-muted-foreground">
                SelfBench encrypts your sign-in. Your plan’s usage limits and overage charges apply.
              </p>
            </>
          ) : auth.type === "device_code" ? (
            <>
              <DeviceCode code={auth.code} />
              <a
                ref={signIn}
                href={auth.url}
                target="_blank"
                rel="noopener noreferrer"
                className={`${buttonStyles.primary} w-full`}
              >
                Open ChatGPT <ArrowUpRight aria-hidden="true" />
              </a>
            </>
          ) : (
            <>
              <a
                ref={signIn}
                href={auth.url}
                target="_blank"
                rel="noopener noreferrer"
                className={`${buttonStyles.secondary} w-full`}
              >
                Sign In with Claude <ArrowUpRight aria-hidden="true" />
              </a>
              <label className={fieldStyles}>
                Authorization Code
                <input
                  type="password"
                  autoComplete="off"
                  className={controlStyles}
                  required
                  maxLength={2048}
                  value={code}
                  placeholder="Paste Code from Claude"
                  onChange={(e) => setCode(e.target.value)}
                />
              </label>
            </>
          )}
          {error && <Notice>{error}</Notice>}
        </DialogBody>
        <DialogFooter>
          {waiting && !error && !busy && (
            <span
              role="status"
              className="mr-auto flex items-center gap-2 text-xs text-muted-foreground"
            >
              <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
              Waiting for approval…
            </span>
          )}
          <Button disabled={busy} onClick={cancel}>
            Cancel
          </Button>
          {!waiting && (
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !name.trim() || (!!auth && !code.trim())}
            >
              {busy ? "Working…" : auth ? "Connect" : "Continue"}
            </Button>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function DeviceCode({ code }: { code: string }) {
  const [copy, setCopy] = React.useState<"idle" | "copied" | "failed">("idle");
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  }
  return (
    <div className="space-y-2">
      <p className="text-sm">Enter this code in ChatGPT.</p>
      <div className="flex items-center gap-2 rounded-md border border-input bg-background py-2 pr-2 pl-4">
        <code className="min-w-0 flex-1 select-all font-mono text-lg tracking-wider">{code}</code>
        <Button variant="ghost" size="small" aria-live="polite" onClick={copyCode}>
          {copy === "copied" ? (
            <Check aria-hidden="true" className="size-4 text-brand" />
          ) : (
            <Copy aria-hidden="true" className="size-4" />
          )}
          {copy === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {copy === "failed" && (
        <p role="alert" className="text-xs text-destructive">
          Select the code and copy it manually.
        </p>
      )}
    </div>
  );
}
