# Review Snapshot and Harbor Isolation

`materializeReviewSnapshot` takes the historical **merge base and reviewed head**, not a branch or PR number. History selection must establish that pair; the snapshot builder does not infer dates, remove content already committed at that point, or make a current checkout safe by redacting it.

- For GitHub.com it fetches both exact commit IDs into a temporary bare repository, shallowly, without tags, redirects, submodules, user configuration or credential helpers. A local offline test can point `localRepo` to a normal or bare clone's object store instead. This option is for a trusted local caller only.
- It reads raw head blobs and a base-to-head Git diff without running repository code, checking out files, following replacement refs or applying `export-ignore` / `export-subst`. Symlinks are inert text containing their targets, not links. Executable bits are preserved in the exported tree. LFS pointers remain pointers. Submodules, unsafe paths, non-UTF-8 paths or diffs, missing objects, empty diffs and oversized inputs fail rather than substituting a later tree. Limits include 100,000 files, 192 MiB of blobs, 8 MiB of diff, 16 MiB of tree listing and a file-size limit on incoming Git packs. The interactive reviewer applies a tighter diff limit of its own.
- Interactive tools can only list, read and search those in-memory bytes. They have no shell, network, Git, evaluator or host filesystem interface. The worker still contacts the selected model for inference. Repository content is untrusted and can influence the model; the snapshot is not a secret scanner or prompt injection filter.

## Private Harbor Dataset

Treat the **entire download as private**. It contains source code and the answer key. Import the `.tar.gz` through SelfBench's private benchmark importer. Never mount the dataset root in a solver or publish it. Only the `environment/` build context and `instruction.md` are for the solver. Its image has `/app` (the reviewed tree, no `.git`) and `/review.diff`. The solver writes `/logs/artifacts/review.json` in the findings format described in the instruction.

Use **Terminus 2** for the imported task: model calls run on the worker, outside the container. The native runner enforces `no-network` even when given gateway hosts; harnesses needing in-container model access cannot run it. Unlike the interactive tools, Terminus can execute commands inside the disposable sandbox. Use a backend honoring network isolation and building the supplied Dockerfiles including local `ADD` (tested on Docker). Do not override networking in external Harbor runners. Image acquisition and GitHub reconstruction happen before solving and require their own connectivity.

The separate `tests/` verifier reads the artifact as data and uses the original diff and private bugs with the shared review grader. It has network access for the judge. Configure a compatible judge credential (`OPENAI_BASE_URL`, `OPENAI_API_KEY` supplied to the verifier only; default model `gpt-4.1-mini`). Reward is strict recall. Empty or invalid submissions score zero without calling the judge. Judge failures do not produce a reward.

## Offline Checks

Run `bun test tests/review-snapshot.test.ts`. To exercise real Docker isolation and artifact handoff too, cache `node:22-bookworm-slim` and run `REVIEW_DOCKER_TEST=1 bun test tests/review-snapshot.test.ts`. Both use synthetic history and simulated model responses, not paid inference. The Docker test exercises the native Terminus loop, checks for loopback only and verifies that the separate verifier returns zero on an empty findings list. The nonempty scoring test uses a stub judge in Node, not a live provider.
