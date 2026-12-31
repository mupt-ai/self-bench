import { useEffect, useState } from "react";
import { Navigate, useSearchParams } from "react-router";
import { AppLockup } from "../../shared/ui/Lockup";
import { buttonStyles, Notice } from "../../shared/ui/ui";
import { GitHubMark } from "../primitives/GitHubMark";
import { GitHubRepoLink } from "../primitives/GitHubStars";
import { useDocumentTitle, useSession } from "../session";
import { REPO_VIEW_NAMES, REPO_VIEWS } from "./repo-views";

const PUBLIC_SITE_URL = "https://selfbench.dev";

const ERRORS: Record<string, string> = {
  state: "That sign-in attempt expired. Try again.",
  denied: "GitHub sign-in was cancelled.",
  github: "GitHub sign-in failed. Try again.",
  organization: "This deployment is limited to members of approved GitHub organizations.",
};

export function LoginPage() {
  useDocumentTitle("Sign In · SelfBench");
  const { session } = useSession();
  const [params] = useSearchParams();
  const [connecting, setConnecting] = useState(false);
  useEffect(() => {
    const reset = () => setConnecting(false);
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);
  const error = params.get("error");
  if (session.status === "signed-in") return <Navigate to="/" replace />;
  // One square panel: signing in on the left, what SelfBench measures on the right (below on phones).
  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="flex h-14 shrink-0 items-center justify-end gap-1 px-4 sm:px-6">
        <a
          href="https://dari.dev"
          target="_blank"
          rel="noreferrer"
          className="inline-flex h-8 items-center rounded-md px-2.5 text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          dari.dev
        </a>
        <GitHubRepoLink repo="mupt-ai/self-bench" />
      </header>
      <main className="flex flex-1 items-center justify-center px-6 pt-12 pb-26">
        <div className="grid w-full max-w-md border border-border bg-card md:max-w-4xl md:grid-cols-2">
          <section className="flex flex-col p-8 md:p-10">
            <AppLockup href={PUBLIC_SITE_URL} name="selfbench.dev" className="self-start" />
            <h1 className="mt-10 text-2xl font-medium md:mt-auto md:pt-10">Sign In</h1>
            <p className="mt-1.5 text-sm text-muted-foreground">
              See which coding agents and models work best on your repositories.
            </p>
            <a
              className={`${buttonStyles.primary} mt-6 w-full`}
              href="/auth/github"
              aria-busy={connecting}
              aria-disabled={connecting}
              onClick={(event) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                if (connecting) {
                  event.preventDefault();
                  return;
                }
                setConnecting(true);
              }}
            >
              {connecting ? (
                <span
                  aria-hidden="true"
                  className="size-4 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
                />
              ) : (
                <GitHubMark />
              )}
              <span aria-live="polite">
                {connecting ? "Connecting to GitHub…" : "Continue with GitHub"}
              </span>
            </a>
            {error && (
              <Notice className="mt-5 w-full text-left">{ERRORS[error] ?? ERRORS.github}</Notice>
            )}
          </section>
          <ul className="divide-y divide-border border-t border-border bg-background md:border-t-0 md:border-l">
            {REPO_VIEW_NAMES.map((view) => {
              const { label, description, icon: Icon } = REPO_VIEWS[view];
              return (
                <li key={view} className="flex gap-4 px-8 py-6 md:py-7">
                  <Icon className="mt-0.5 size-4 shrink-0 text-faint" aria-hidden="true" />
                  <div>
                    <h2 className="text-sm font-medium">{label}</h2>
                    <p className="mt-1 text-sm text-muted-foreground">{description}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </main>
    </div>
  );
}
