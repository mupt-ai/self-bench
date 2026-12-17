<p align="center">
  <a href="https://selfbench.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="review/public/icon-192.png">
      <img src="review/public/dari-logo.svg" alt="SelfBench" width="72">
    </picture>
  </a>
</p>

<h1 align="center">SelfBench</h1>

<p align="center">
  <b>Find the best models for your repo.</b><br>
  Private coding-agent benchmarks built from your repository's own merged pull requests.
</p>

<p align="center">
  <a href="https://selfbench.dev"><img src="https://img.shields.io/badge/Leaderboards-selfbench.dev-111111?style=for-the-badge" alt="Leaderboards at selfbench.dev"></a>
  <a href="https://app.selfbench.dev"><img src="https://img.shields.io/badge/Benchmark_Your_Repo-app.selfbench.dev-0f9d76?style=for-the-badge" alt="Benchmark your repo at app.selfbench.dev"></a>
  <a href="https://docs.selfbench.dev"><img src="https://img.shields.io/badge/Docs-docs.selfbench.dev-555555?style=for-the-badge" alt="Docs at docs.selfbench.dev"></a>
</p>

<p align="center">
  <a href="https://github.com/mupt-ai/self-bench/actions/workflows/ci.yml"><img src="https://github.com/mupt-ai/self-bench/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/mupt-ai/self-bench?color=green" alt="License"></a>
</p>

<p align="center">
  <a href="https://selfbench.dev">
    <img src="docs/media/selfbench-demo.gif" alt="Browsing selfbench.dev: searching for a repository, opening its accuracy vs cost chart, and reading every model setting's score" width="100%">
  </a>
</p>

Public benchmarks tell you how a model does on someone else's code. SelfBench tells you how it does on yours: it turns your merged PRs into tasks with hidden tests, runs agents and models on them, and plots accuracy against cost.

## Results

Every open-source repository released on **[selfbench.dev](https://selfbench.dev)** gets a live leaderboard: each model, harness, and reasoning setting placed by accuracy and cost per task, with the Pareto frontier drawn through the settings nothing else beats on both.

**Browse the leaderboards:** [vercel/next.js](https://selfbench.dev/vercel/next.js) · [supabase/supabase](https://selfbench.dev/supabase/supabase) · [earendil-works/pi](https://selfbench.dev/earendil-works/pi) · [getsentry/sentry](https://selfbench.dev/getsentry/sentry) · [PostHog/posthog](https://selfbench.dev/PostHog/posthog) · [pingdotgg/t3code](https://selfbench.dev/pingdotgg/t3code) · [vercel/vercel](https://selfbench.dev/vercel/vercel) · **[all repositories →](https://selfbench.dev)**

## How it works

<p align="center">
  <img src="docs/media/how-it-works.gif" alt="How SelfBench works: a merged PR is rebuilt from the commit before the change into an instruction, hidden tests, and a reference solution; Harbor's smoke, nop, oracle, and determinism gates and an independent review accept it; agents and models attempt every task; and accuracy is plotted against cost with the Pareto frontier" width="100%">
</p>

For each merged PR, SelfBench rebuilds the task from the commit before the change: the PR's own request becomes the instruction, and an authoring agent writes hidden tests and a reference solution. A task is accepted only if the tests fail without a solution, pass with the original implementation, pass again on a rerun, and survive an independent review. Every accepted task is a native [Harbor](https://harborframework.com/) task.

## Using SelfBench

Everything happens in the web app at [app.selfbench.dev](https://app.selfbench.dev):

1. **Sign in** with GitHub and **connect a repository**.
2. **Batch Generation**: choose how many easy, medium, and hard tasks to build, or use **Add PRs** on the Dataset page to build one task from each pull request you pick. A batch takes hours; it keeps running after you close the page.
3. **Dataset**: inspect each task (instruction, environment, hidden tests, reference patch, pipeline artifacts) and approve or reject it.
4. **Run**: pick models, harnesses, and a sandbox, and run them on the approved tasks.
5. **Results**: compare accuracy against cost, and open any trial's transcript and scores.
6. **Releases**: publish a public repository's results to [selfbench.dev](https://selfbench.dev).

Models and sandboxes run on your organization's own keys under **Credentials**. Automate the same workflows with the [CLI](#cli) or the [API](https://docs.selfbench.dev/api/overview). Read released results without a key through the [Public API](https://docs.selfbench.dev/api/public).

## CLI

Every step above also runs from the terminal. Install the CLI (needs Node.js 22+) and sign in:

```bash
curl -fsSL https://raw.githubusercontent.com/mupt-ai/self-bench/main/scripts/install-cli.sh | sh
sbench login
```

The installer puts `sbench` in `~/.local/bin`. Update it with `sbench update`, and print your version with `sbench --version`.

```bash
sbench repo connect acme/app
sbench repo batch create --repo acme/app --easy 2 --medium 4 --hard 2
sbench run create --repo acme/app --model gpt-6.1-sol --harness pi
sbench results --repo acme/app
```

`sbench --help` lists every command. See the [CLI docs](https://docs.selfbench.dev/cli/overview).

## Self-hosting

SelfBench's reference deployment runs on GCP: Cloud Run serves the API, while GKE Autopilot runs the Temporal workflow worker and KEDA-scaled Harbor jobs, with Cloud SQL and GCS. A Cloud Run worker pool remains available as an alternative.

1. Provision a GCP project, billing, Terraform state bucket, and GitHub Actions Workload Identity Federation.
2. Configure Terraform inputs and store each runtime secret value in its own Secret Manager secret.
3. Apply the environment with Terraform, or configure the protected GitHub `dev` and `prod` environments to deploy through Actions.
4. Point your domain at the provisioned load balancer and configure GitHub OAuth for the app URL.

For prerequisites, exact Terraform commands, runtime configuration, GitHub Actions setup, and GKE worker setup, see the [self-hosting and infrastructure guide](infra/README.md).

### Test a Dedicated Link Gateway

From a SelfBench checkout with dependencies installed, run this **synthetic rehearsal**. It needs a trusted local gateway checkout with dependencies installed and the restricted Link fixture (tested with `c2dbd866` in the Dari repository). The SDK pinned here doesn't have that fixture yet, so omitting `--sdk` stops before registration.

```bash
bun run link:setup --sdk ../dari/dari/packages/gateway
```

- Add `--check` for registration and capability checks only. Each run creates a disposable loopback gateway, checks the same confidential client twice and tears it down. No secrets to copy or JSON to edit.
- Add `--origin https://bench.example.org` to test the exact `/api/dari-link/callback` for a different SelfBench origin. Enter only the public HTTPS origin, not credentials or the callback path. The command does not contact that site.
- For offline Docker execution and grading, add `--docker` instead of `--check`. An active Docker context with a local Unix socket and cached `alpine:3.22` are required; the command never pulls images. Otherwise the exercise runs in memory.

The full check uses two signed test sessions, synthetic Claude Code and Codex responses, and the SelfBench evaluation routes and runner. It restarts the gateway, reads the scores back from the test database and API, and checks that changing a subscription to an API key cannot redirect a trial. The consent adapter, private vault, CLI calls and sandbox orchestration are test fixtures. This does **not** enable subscription use, configure hosted Link or change existing grants. Live use would require provider approval and durable per-user authorization.

## Development

Requires [Bun](https://bun.sh/) 1.3.14+ and Docker with Compose.

```bash
bun install --frozen-lockfile
bun run validate
```

Run the whole stack (API serving the app, worker, Temporal, Postgres, local Docker sandboxes) from a checkout:

```bash
cp .env.example .env   # GitHub OAuth app, session secret, credential key, managed keys
SELFBENCH_PUBLIC_URL=https://your-tunnel.example docker compose --profile sandbox up -d --build
docker compose port api 8080
```

Compose names the project after the checkout directory and publishes ephemeral host ports, so worktrees run side by side. Set `SELFBENCH_PUBLIC_URL` to the origin the browser opens (a tunnel or reverse proxy) before `up`, and register `<origin>/auth/github/callback` on the OAuth app.

For frontend work, `bun run dev:site` runs the API and Vite with hot reload (secrets in `.env.site`; see `scripts/dev-site.ts`).

## Documentation

Read the docs at **[docs.selfbench.dev](https://docs.selfbench.dev)**: quickstart, concepts, CLI, and API. Their source is in [`docs/`](docs/); preview edits with `cd docs && npm ci && npm run dev`.

## License

[Apache-2.0](LICENSE) © 2026 Mupt AI. See [`NOTICE`](NOTICE).
