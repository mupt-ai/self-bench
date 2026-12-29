# Harbor Tasks

SelfBench runs tasks in [Harbor](https://harborframework.com/)'s format on its own runner. It does
not use the `harbor` package.

| Folder | Does |
| --- | --- |
| `tasks/` | Reads a task, refuses unsafe or unsupported ones, and applies its limits |
| `registry/` | Lists and downloads public datasets |
| `sandboxes/` | Docker, Modal, E2B, Daytona, and Vercel behind one interface |
| `agents/` | Installs and runs each agent, and reads its logs |
| `runner/` | Runs a trial, verifies it, re-grades it, and writes Harbor-format results |

Nothing here may import the code that uses it (`scripts/check-boundaries.ts`): pass what it needs in.

## What We Don't Run

A task that uses one of these is refused with the reason, never run without it
(`tasks/unsupported.ts`). To support one, implement it here, then drop it from that file and this list.

- `[[steps]]`: tasks with several steps
- `[environment]` settings `env`, `healthcheck`, `skills_dir`, `gpus`, `tpu`, and any `os` but Linux
- `artifacts` or `[[verifier.collect]]` entries from a service other than `main`
- `docker-compose.yaml` on any sandbox but Docker

Harbor's simulated user and most of its agents and sandboxes are choices of a run, not of a task, and
are not here either.
