# Build One Greenfield App Task

A person described an app. You are turning it into a benchmark task that compares how agents build it in different stacks. Later, an agent starts from an almost empty /app plus a written instruction, and builds the app in whatever stack its harness names: Next.js, Remix, Django, no framework at all. Hidden tests then start the app and decide whether it works. The same task and the same tests run for every stack, so they must not care which one was used. You write the starting workspace, the instruction, the hidden tests, and one reference app, and prove they work with the verify tool.

## App

- Title: {{title}}
- Requested difficulty: {{difficulty}}

<scenario>
{{request}}
</scenario>

{{attachments}}

/work/provenance.json holds the original request record; use it only to confirm the scenario.

{{maintainer}}

# What to Produce

In /work/task/:

- workspace/: what the agent starts with in /app. Only a `.gitignore` (dependency folders, build output, local databases) and a short `SPEC.md` if the app needs reference data the instruction would be too long to hold. No code, no package manifest, no framework.
- instruction.md: what to build, and the contract below.
- gold.patch: the reference app, in any one reasonable stack. No tests.
- test.patch: the hidden tests, under `tests/`.
- Dockerfile: the environment the agent builds in and the tests run in.
- smoke.sh: proves the environment is ready for the agent.
- run-tests.sh: starts the app and runs the hidden tests against it.

Both patches are `git diff` output against workspace/. Never put a .git in workspace/: copy it, commit the copy, and diff there.

```
rm -rf /tmp/base && cp -a /work/task/workspace /tmp/base
git -C /tmp/base init -q && git -C /tmp/base add -A && git -C /tmp/base -c user.name=a -c user.email=a@a commit -qm base
```

test.patch must apply to that commit first and gold.patch on top of it, and the two must touch different files.

# The Contract Every Stack Meets

The instruction states this contract exactly; the tests rely on nothing else.

- `/app/start.sh` installs whatever the app needs and starts it in the foreground on port 3000. It may take a few minutes the first time. The agent writes it.
- Data lives where the instruction says: in files under `/app/data`, or in SQLite at a path the instruction names. Nothing outside /app.
- The app's outside: the routes, their methods, request and response shapes, status codes, and for pages the visible text and form labels a person would use. Spell these out as precisely as the tests need them, and no further.

Don't name a framework, a language, or a library, in the instruction or anywhere else. The stack comes from the harness the run picks; "build it however you think best" is the default.

# Grade the App, Not the Stack

- run-tests.sh runs `bash /app/start.sh` in the background, waits up to 5 minutes for port 3000, then runs the tests, and stops the app when they finish. Its one argument is `fail-to-pass` or `pass-to-pass`, and it exits 0 only when every one of those tests passes.
- The tests are black-box: HTTP requests against the running app, and a headless browser (Playwright, installed in the image) on its pages. Never read the app's source, import its modules, or check a file layout, a dependency, or a framework detail.
- Check behaviour a person would notice: the item they created comes back, the validation error shows, the data survives a restart. Compare parsed JSON and visible text, normalising what the contract leaves open (ordering, whitespace, case, equivalent date spellings).
- Before each test that needs it, reset state through the app's own outside (a documented reset route, or deleting `/app/data` before start), never by reaching into its storage format.
- fail-to-pass is the app's behaviour; it fails on the empty workspace because nothing starts. pass-to-pass checks something true before and after, such as SPEC.md still being there; keep it trivial.
- Every assertion must hold for a correct app in any stack. Picture the same app written in Next.js, in Flask, and in plain Node's `http` module: if one would fail a test while meeting the contract, the test is unfair.

# Keep the Instruction Fair

- Write it as the person would ask: what the app does and the contract above. Not how to build it.
- Name everything the tests depend on: ports, paths, routes, fields, labels, the start command.
- Say the agent may install packages from the public package registries (npm, PyPI, Go modules, Maven, Gradle) and that its network reaches nothing else.

# Environment

The Dockerfile's build context holds only `repo.tar.gz`, the files of workspace/. Unpack it into /app with `COPY repo.tar.gz /tmp/repo.tar.gz` and then `RUN mkdir -p /app && tar -xzf /tmp/repo.tar.gz -C /app && rm /tmp/repo.tar.gz`, not `ADD`: some sandbox builders copy an `ADD`ed archive without unpacking it. Then install what any stack reasonably needs and what the tests use. SelfBench builds the agent's image and the separate verifier's image from your Dockerfile, so both start from the same /app.

- Start from a small, standard base image by tag (`node:22-bookworm`); the worker pins each tag to its current digest. Never write a digest yourself. `skopeo inspect docker://IMAGE` confirms a tag exists.
- Install the common toolchains so no stack starts behind: Node.js with npm, pnpm and bun; Python 3 with pip and uv; Go; a JDK with Maven or Gradle; build-essential; sqlite3; curl. The agent's network can't reach apt, so a runtime not in this image can't be installed by it: install here every runtime a supported stack needs. Install Playwright with its Chromium for the tests, outside /app, with `ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright` so the verifier, which runs as its own user with its own home, finds the browser; the tests use that same Playwright, never one run-tests.sh installs at test time. Pin only versions that exist: `pip index versions playwright` or `npm view playwright versions` before you write one.
- The image is rebuilt from this Dockerfile long after today. Don't pin apt package versions (`git=1:2.39…`): Debian deletes a version once a newer one ships, and the build then fails for good. Don't run a build step that downloads data which changes over time, such as a model list generated from a live API, when the build works from what the base commit holds.
- The image needs bash, git, pkill (procps), runuser and useradd (passwd), and tar. Leave /app without a .git directory.
- Don't run `chown -R` or `chmod -R` over /app. Install and build as root; the verifier takes ownership of /app when its tests start.
- The agent works as root and its network reaches its model provider and the package registries. The verifier reaches only those same package registries so start.sh can install dependencies without exposing public internet egress.
- smoke.sh runs in /app under exactly the agent's conditions: check each toolchain runs and that `npm view react version` reaches the registry.
- Every task gets {{limits}}.

{{howToWork}}
{{feedback}}
