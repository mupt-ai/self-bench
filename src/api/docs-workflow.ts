import { docsPaths } from "../contracts/docs-checks.js";
import { environmentGeneration, type Plan, settings } from "./docs-checks.js";

// Pin the runner revision that separates the source repository from the scenario dataset.
const runner = "a49ebd1350d379d773640237583aed5032175e51";
export function workflow(plan: Plan, apiUrl: string) {
  const config = {
    apiUrl,
    org: plan.org,
    repo: plan.repo,
    benchmark: plan.dataset.slice("evals/".length),
    docs: docsPaths(plan.paths),
    tasks: plan.tasks.map((task) => `${task.runId}/${task.taskId}`),
    generation: environmentGeneration(plan),
    ...settings(plan),
  };
  // Keep all user-controlled data out of YAML, Actions expressions and the shell.
  const encoded = btoa(
    Array.from(new TextEncoder().encode(JSON.stringify(config)), (byte) =>
      String.fromCharCode(byte),
    ).join(""),
  );
  return `name: Docs Checks
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, closed]
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: docs-checks-\${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  docs:
    if: github.event.pull_request.head.repo.full_name == github.repository && (!github.event.pull_request.draft || github.event.action == 'closed')
    runs-on: ubuntu-latest
    timeout-minutes: 300
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false
      - name: Write Docs Checks Configuration
        run: echo '${encoded}' | base64 -d > "$RUNNER_TEMP/docs-checks.json"
      - uses: mupt-ai/dari-docs@${runner}
        with:
          config: \${{ runner.temp }}/docs-checks.json
          selfbench-api-key: \${{ secrets.SELFBENCH_API_KEY }}
`;
}
