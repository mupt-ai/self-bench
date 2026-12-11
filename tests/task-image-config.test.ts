import { expect, test } from "bun:test";
import { loadConfig } from "../src/contracts/config/index.js";

const repository = "us-central1-docker.pkg.dev/selfbench-prod/selfbench-tasks";
const ecr = "123456789012.dkr.ecr.us-east-1.amazonaws.com/selfbench-tasks";
const harbor = "harbor.internal.example.com/selfbench/tasks";

test("Cloud Build images live in Artifact Registry, built as the builder's own account", () => {
  expect(loadConfig({}).taskImages).toBeUndefined();
  // A repository alone still serves the images earlier tasks were given.
  expect(loadConfig({ SELFBENCH_TASK_IMAGE_REPOSITORY: repository }).taskImages).toEqual({
    repository,
    auth: { kind: "gcp" },
  });
  expect(
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: repository,
      SELFBENCH_TASK_IMAGE_BUILDER: "cloud-build",
      SELFBENCH_CLOUD_BUILD_SERVICE_ACCOUNT: "builder@selfbench-prod.iam.gserviceaccount.com",
      SELFBENCH_CLOUD_BUILD_LOGS_BUCKET: "selfbench-prod-task-builds",
      SELFBENCH_TASK_IMAGE_CACHE: "us-central1-docker.pkg.dev/selfbench-prod/selfbench-task-cache",
      SELFBENCH_DOCKER_HUB_MIRROR: "us-central1-docker.pkg.dev/selfbench-prod/dockerhub",
    }).taskImages,
  ).toEqual({
    repository,
    auth: { kind: "gcp" },
    builder: {
      kind: "cloud-build",
      project: "selfbench-prod",
      region: "us-central1",
      serviceAccount: "builder@selfbench-prod.iam.gserviceaccount.com",
      logsBucket: "selfbench-prod-task-builds",
      cache: "us-central1-docker.pkg.dev/selfbench-prod/selfbench-task-cache",
      mirror: "us-central1-docker.pkg.dev/selfbench-prod/dockerhub",
    },
  });
  expect(() =>
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: harbor,
      SELFBENCH_TASK_IMAGE_BUILDER: "cloud-build",
    }),
  ).toThrow("<region>-docker.pkg.dev");
  expect(() =>
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: repository,
      SELFBENCH_TASK_IMAGE_BUILDER: "cloud-build",
    }),
  ).toThrow("SELFBENCH_CLOUD_BUILD_SERVICE_ACCOUNT");
  expect(() => loadConfig({ SELFBENCH_TASK_IMAGE_BUILDER: "docker" })).toThrow(
    "needs SELFBENCH_TASK_IMAGE_REPOSITORY",
  );
});

test("AWS ECR, Harbor/Basic, and local OCI registries auto-detect auth and validate inputs", () => {
  expect(loadConfig({ SELFBENCH_TASK_IMAGE_REPOSITORY: ecr }).taskImages).toEqual({
    repository: ecr,
    auth: { kind: "aws-ecr", accountId: "123456789012", region: "us-east-1" },
  });
  expect(
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY:
        "123456789012.dkr.ecr-fips.us-gov-west-1.amazonaws.com/org/tasks",
    }).taskImages,
  ).toEqual({
    repository: "123456789012.dkr.ecr-fips.us-gov-west-1.amazonaws.com/org/tasks",
    auth: { kind: "aws-ecr", accountId: "123456789012", region: "us-gov-west-1" },
  });
  expect(
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: harbor,
      SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME: "robot$selfbench",
      SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD: "secret",
    }).taskImages,
  ).toEqual({
    repository: harbor,
    auth: { kind: "basic", username: "robot$selfbench", password: "secret" },
  });
  expect(
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: "localhost:5000/selfbench-tasks",
      SELFBENCH_TASK_IMAGE_REGISTRY_INSECURE: "true",
      SELFBENCH_TASK_IMAGE_BUILDER: "docker",
    }).taskImages,
  ).toEqual({
    repository: "localhost:5000/selfbench-tasks",
    auth: { kind: "none" },
    insecure: true,
    builder: { kind: "docker" },
  });

  // Malformed repositories and mismatched auth combinations fail fast at boot.
  for (const invalid of [
    "https://harbor.internal/selfbench/tasks",
    "selfbench/tasks",
    "localhost:5000",
    "localhost:99999/tasks",
    `${harbor}:latest`,
    `${harbor}@sha256:${"a".repeat(64)}`,
  ]) {
    expect(() => loadConfig({ SELFBENCH_TASK_IMAGE_REPOSITORY: invalid })).toThrow(
      "SELFBENCH_TASK_IMAGE_REPOSITORY must be <host>[:<port>]/<path>",
    );
  }
  expect(() =>
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: harbor,
      SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME: "only-user",
    }),
  ).toThrow("must both be set");
  expect(() =>
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: harbor,
      SELFBENCH_TASK_IMAGE_REGISTRY_AUTH: "aws-ecr",
    }),
  ).toThrow("AWS ECR auth requires");
  expect(() =>
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: harbor,
      SELFBENCH_TASK_IMAGE_REGISTRY_AUTH: "gcp",
    }),
  ).toThrow("GCP registry auth requires");
  expect(() =>
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: harbor,
      SELFBENCH_TASK_IMAGE_REGISTRY_AUTH: "basic",
    }),
  ).toThrow("Basic registry auth requires");
  expect(() =>
    loadConfig({
      SELFBENCH_TASK_IMAGE_REPOSITORY: harbor,
      SELFBENCH_TASK_IMAGE_REGISTRY_AUTH: "none",
      SELFBENCH_TASK_IMAGE_REGISTRY_USERNAME: "u",
      SELFBENCH_TASK_IMAGE_REGISTRY_PASSWORD: "p",
    }),
  ).toThrow("only apply to basic registry auth");
  expect(() => loadConfig({ SELFBENCH_TASK_IMAGE_REGISTRY_AUTH: "none" })).toThrow(
    "need SELFBENCH_TASK_IMAGE_REPOSITORY",
  );
  // Compose/Helm default insecure=false is ignored when no repository is configured.
  expect(
    loadConfig({ SELFBENCH_TASK_IMAGE_REGISTRY_INSECURE: "false" }).taskImages,
  ).toBeUndefined();
});
