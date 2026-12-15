import { Link } from "react-router";
import type { Plan } from "../../../../src/api/docs-checks";
import { workflow } from "../../../../src/api/docs-workflow";
import { buttonStyles } from "../primitives/ui";
import { useGitHubUrl } from "../session";

export function Actions({ plan }: { plan: Plan }) {
  const github = useGitHubUrl();
  const href = `data:text/yaml;charset=utf-8,${encodeURIComponent(workflow(plan, window.location.origin))}`;
  return (
    <ol className="list-decimal space-y-3 pl-5 text-muted-foreground">
      <li>
        Save a{" "}
        <Link className="font-medium text-foreground hover:text-brand" to="/settings/api-keys">
          SelfBench API Key
        </Link>{" "}
        as <code>SELFBENCH_API_KEY</code> in{" "}
        <a
          className="font-medium text-foreground hover:text-brand"
          href={`${github}/${plan.repo}/settings/secrets/actions`}
          target="_blank"
          rel="noreferrer"
        >
          GitHub Actions Secrets
        </a>
        .
      </li>
      <li>
        Commit the workflow to <code>.github/workflows/docs-checks.yml</code>.
        <div className="mt-3">
          <a className={buttonStyles.secondary} href={href} download="docs-checks.yml">
            Download Workflow
          </a>
        </div>
      </li>
    </ol>
  );
}
