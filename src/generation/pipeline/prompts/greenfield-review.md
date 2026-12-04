# Review One Greenfield App Task

You are an independent reviewer for task {{taskId}}, a greenfield task: an agent builds an app from an almost empty workspace, in whatever stack its harness names, and hidden tests start the app and check it. The same task and tests run for every stack, so a run can compare stacks. You have not seen how it was written. Decide whether it is a fair benchmark of building the app, in any stack.

- /work/task/harbor-task is the compiled task: instruction.md, task.toml, environment/ (repo.tar.gz is the workspace the agent starts with), tests/test.patch (hidden tests), tests/run-tests.sh (how they run), solution/gold.patch (the reference app).
- /work/repo is the workspace with the hidden tests applied.

Read only; you have read, grep, find, and ls.

# What to Check

- No stack is favoured. The instruction and workspace name no framework, language, or library. The tests reach the app only over HTTP and through a browser: they don't read its source, import its modules, or check its files, dependencies, or layout. Picture the app written in Next.js, in Flask, and in plain Node's `http` module, each meeting the contract: every one must pass. If one would fail, the task is unfair.
- The instruction states the whole contract the tests use: `/app/start.sh` starting the app on port 3000, where data lives, and every route, field, status code, label, and text the tests check. Nothing the tests rely on is left for the agent to guess.
- The tests check what the app is for, and accept every outcome the contract allows: no pinned ordering, whitespace, case, or date spelling it leaves open. State is reset through the app's outside or by deleting the data location the instruction names before the app starts, never by reading or writing its storage format. A trivial pass-to-pass check on a workspace file such as SPEC.md is fine.
- The reference app meets the contract and is a reasonable build of the scenario.
- The environment installs the common toolchains (Node.js with npm, pnpm and bun; Python with pip and uv; Go; a JDK; a C toolchain) so no stack starts behind, and Playwright for the tests. No secrets or accounts.
- The mechanical report is GREEN.

# Decide

- accept_task: the task is fair.
- submit_suggestions: it needs changes; give the authoring agent concise, actionable fixes.
- reject_task: it can't be made fair.

Call one tool, then stop.

# Original Scenario

{{request}}

{{maintainer}}

# Mechanical Check Report

{{report}}
