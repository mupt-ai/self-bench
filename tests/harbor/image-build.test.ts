import { expect, test } from "bun:test";
import { authoredImageBuildFailure } from "../../src/harnesses/harbor/image-build.js";

test("a Dockerfile step that fails is handed to the author with its build log", () => {
  const message =
    'Step 3\nTerminating task due to error: failed to run builder command "/bin/sh setup.sh && command -v pkill": container exit status: 127\n';
  const log = authoredImageBuildFailure(message);
  expect(log).toContain("Image build log");
  expect(log).toContain("container exit status: 127");
});

test("an ADD of a local archive, which Modal's builder rejects, is handed to the author", () => {
  const message =
    "=> Step 5: ADD repo.tar.gz /app/\nTerminating task due to error: ADD only supports fetching a single http:// or https:// URL as its source; local files, directories, tar archives, and git repositories are not supported.\n";
  const log = authoredImageBuildFailure(message);
  expect(log).toContain("ADD only supports");
});

const pull = (reason: string) =>
  `=> Step 0: FROM node:22-bookworm@sha256:aa4a\ntime="…" level=fatal msg="initializing source docker://node@sha256:aa4a: ${reason}"\nTerminating task due to error: command skopeo copy docker://node@sha256:aa4a oci:… had exit status: 2\n`;

test("a base image its registry does not serve is handed to the author", () => {
  const log = authoredImageBuildFailure(
    pull("reading manifest sha256:aa4a in docker.io/library/node: manifest unknown"),
  );
  expect(log).toContain("manifest unknown");
  const dockerLog = authoredImageBuildFailure(
    "ERROR: failed to solve: node:99-missing: failed to resolve source metadata for docker.io/library/node:99-missing: manifest unknown",
  );
  expect(dockerLog).toContain("manifest unknown");
  const dockerNotFound = authoredImageBuildFailure(
    "ERROR: failed to solve: node:99-missing: failed to resolve source metadata for docker.io/library/node:99-missing: not found",
  );
  expect(dockerNotFound).toContain("not found");
});

test("a base image pull the registry throttled or denied stays an infrastructure failure", () => {
  for (const reason of [
    "toomanyrequests: You have reached your pull rate limit",
    "denied: requested access to the resource is denied",
  ]) {
    expect(authoredImageBuildFailure(pull(reason))).toBeUndefined();
  }
});

test("a build the provider itself failed stays an infrastructure failure", () => {
  expect(
    authoredImageBuildFailure("Step 0: FROM python\nError: registry timed out\n"),
  ).toBeUndefined();
  expect(authoredImageBuildFailure("ModalError: sandbox unavailable")).toBeUndefined();
  expect(
    authoredImageBuildFailure("Pulling from library/node\nError: blob 404 not found\n"),
  ).toBeUndefined();
  expect(
    authoredImageBuildFailure(
      "failed to resolve source metadata for docker.io/library/node:22: httpReadSeeker: failed open: content at https://registry-1.docker.io/v2/library/node/blobs/sha256:abc: not found",
    ),
  ).toBeUndefined();
});
