import { useGitHubUrl } from "../session";

/** The merged pull requests a feature task was built over, each linked on GitHub / GHES. */
export function FeaturePullRequests({
  fullName,
  pullRequests,
  githubUrl,
}: {
  fullName: string;
  pullRequests: readonly number[];
  githubUrl?: string;
}) {
  const configured = useGitHubUrl();
  const base = (githubUrl ?? configured).replace(/\/+$/, "");
  return (
    <p className="mt-1 text-sm leading-6 text-muted-foreground">
      Feature built over{" "}
      {pullRequests.map((pr, index) => (
        <span key={pr}>
          {index > 0 && ", "}
          <a
            className="font-mono hover:text-foreground hover:underline hover:underline-offset-4"
            href={`${base}/${fullName}/pull/${pr}`}
            target="_blank"
            rel="noreferrer"
          >
            #{pr}
          </a>
        </span>
      ))}
    </p>
  );
}
