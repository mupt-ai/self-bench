import { tail } from "../../lib/util.js";

// Modal's builder ran one of the Dockerfile's own commands and it exited non-zero.
const BUILDER_COMMAND_FAILED = /Terminating task due to error: failed to run builder command/;
// The Dockerfile used an instruction Modal's builder does not support, such as ADD of a local
// archive; the same Dockerfile fails on every retry.
const UNSUPPORTED_INSTRUCTION = /Terminating task due to error: ADD only supports/;
// Modal or Docker could not pull the FROM image, and the registry said it does not serve that ref.
// A denied pull is left out: Docker Hub also answers it to throttled or blocked shared IPs.
const BASE_IMAGE_PULL_FAILED = /Terminating task due to error: command skopeo copy /;
const BASE_IMAGE_MISSING = /manifest unknown|name unknown|invalid reference format/i;
// Docker buildx failed to resolve FROM image metadata directly (missing tag/manifest, not
// transient httpReadSeeker / content-blob 404s wrapped after the image ref).
const DOCKER_BASE_IMAGE_MISSING =
  /failed to resolve source metadata for \S+: (?:manifest unknown|name unknown|invalid reference format|not found\s*$)/im;

// Docker buildx/daemon ran a Dockerfile RUN step and it exited non-zero.
const DOCKER_STEP_FAILED =
  /executor failed running|did not complete successfully: exit code [1-9]/i;

/**
 * Classifies an image build failure message from the native Modal/Docker builder: when the error
 * came from the task's own Dockerfile steps or a missing base image rather than transient provider
 * infrastructure, returns the formatted build log for the author; otherwise returns undefined so
 * the failure stays a retried infrastructure error.
 */
export function authoredImageBuildFailure(message: string): string | undefined {
  const authored =
    BUILDER_COMMAND_FAILED.test(message) ||
    UNSUPPORTED_INSTRUCTION.test(message) ||
    DOCKER_STEP_FAILED.test(message) ||
    DOCKER_BASE_IMAGE_MISSING.test(message) ||
    (BASE_IMAGE_PULL_FAILED.test(message) && BASE_IMAGE_MISSING.test(message));
  if (!authored) return undefined;
  return `--- Image build log ---\n${tail(message.trim(), 12_000)}`;
}
