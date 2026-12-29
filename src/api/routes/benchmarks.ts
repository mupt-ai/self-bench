import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { expandBundle } from "../../artifacts/bundle.js";
import {
  IMPORT_ROUTE,
  PRIVATE_IMPORT_REF,
  REGISTRY_REFERENCE,
} from "../../contracts/harbor-registry.js";
import type { Benchmark, BenchmarkStore } from "../../db/benchmarks.js";
import type { User } from "../../db/users.js";
import { discardBundles, importBenchmark } from "../../evaluation/benchmarks/import.js";
import { benchmarkDataset } from "../../evaluation/dataset.js";
import { HttpError } from "../../lib/http-error.js";
import { BENCHMARKS } from "../../public/paths.js";
import { readBody } from "../http.js";
import { replaceTaskRoute, TASK_PATH } from "./benchmark-task-replace.js";
import { receiveBenchmark } from "./benchmark-upload.js";
import { serveBundleVideo } from "./bundle-video.js";
import { EVALUATIONS_PATH, handleScopedEvaluations } from "./evaluation-scope.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { openOrgScope, type Reply, unfinishedRuns } from "./org-scope.js";

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]{0,98}";
/** `/api/orgs/<org>/benchmarks`, or one benchmark (`<org>/<name>`) and what follows it. */
const route = new RegExp(`^/api/orgs/([A-Za-z0-9_.-]+)/benchmarks(?:/(${NAME}/${NAME})(/.*)?)?$`);
/** Private-only alias for CLI workflows; a public dataset with the same name never matches. */
const importsRoute = new RegExp(
  `^/api/orgs/([A-Za-z0-9_.-]+)/benchmark-imports(?:/(${NAME}/${NAME})(/.*)?)?$`,
);
/** `/api/orgs/<org>/benchmarks/registry`: Harbor registry's public datasets, for the add box. */
const registryRoute = /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/benchmarks\/registry$/;

const addSchema = z.strictObject({ reference: z.string() });

/** How long a box may stay `adding` before a worker is presumed lost and the add may restart it. */
const STRANDED_AFTER_MS = 10 * 60_000;

const METHOD_NOT_ALLOWED: Reply = [405, { error: "Method not allowed" }];

interface Context {
  options: EvaluationRoutesOptions;
  store: BenchmarkStore;
  tenant: { id: number; login: string };
  user: User;
  request: IncomingMessage;
  url: URL;
}

/**
 * An org's benchmarks: the Harbor registry datasets it added (list, add, remove), each one's
 * tasks and their files, and its evaluations, served exactly as a repository's are. True when the response
 * has been sent.
 */
export async function benchmarkRoutes(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
): Promise<boolean> {
  const listing = registryRoute.exec(url.pathname);
  const importing = IMPORT_ROUTE.exec(url.pathname);
  const imports = importsRoute.exec(url.pathname);
  const match = importing ?? listing ?? imports ?? route.exec(url.pathname);
  if (!match?.[1]) return false;
  const [, login, name, rest = ""] = match;
  // A benchmark's releases are answered by benchmark-releases.ts.
  if (rest === "/releases" || rest.startsWith("/releases/")) return false;
  const store = options.benchmarks;
  const opened = await openOrgScope(options, request, response, user, login, !!store);
  if ("sent" in opened || !store) return true;
  const { tenant, send } = opened;
  const context: Context = { options, store, tenant, user, request, url };
  if (importing) {
    if (request.method !== "POST") return send(METHOD_NOT_ALLOWED);
    if (request.headers["content-type"] !== "application/gzip")
      return send([415, { error: "Choose a .tar.gz dataset" }]);
    try {
      const upload = await receiveBenchmark(request, tenant.id, user.id, options.artifacts);
      if (!upload) return send([202, { pending: true }]);
      const benchmark = await importBenchmark(
        upload,
        store,
        options.artifacts,
        tenant.id,
        user.id,
        options.env ?? process.env,
      );
      return send([201, { benchmark }]);
    } catch (error) {
      if (error instanceof HttpError) return send([error.status, { error: error.message }]);
      throw error;
    }
  }
  if (listing) return send(await registryListing(context));
  if (!name) {
    if (!imports && !(request.method === "GET" && url.searchParams.get("source") === "registry"))
      return send(await collection(context));
    if (request.method !== "GET") return send(METHOD_NOT_ALLOWED);
    const benchmarks = (await store.list(tenant.id)).filter(
      ({ ref }) => (ref === PRIVATE_IMPORT_REF) === Boolean(imports),
    );
    return send([200, { benchmarks }]);
  }

  const benchmark = await store.find(tenant.id, name);
  if (!benchmark || (imports && benchmark.ref !== PRIVATE_IMPORT_REF))
    return send([404, { error: "Benchmark not found" }]);
  const video = url.searchParams.get("video");
  if (rest === "/task-files" && request.method === "GET" && video !== null) {
    const wanted = url.searchParams.get("task");
    const task = (await store.tasks(benchmark.id)).find((entry) => entry.taskId === wanted);
    if (!task) return send([404, { error: "Task not found" }]);
    await serveBundleVideo(request, response, options.artifacts, task.bundleKey, video);
    return true;
  }
  const replacing = TASK_PATH.exec(rest);
  if (replacing?.[1])
    return send(
      await replaceTaskRoute(options, store, request, url, benchmark, replacing[1], tenant, user),
    );
  const evaluations = EVALUATIONS_PATH.exec(rest);
  if (!evaluations) return send(await member(context, benchmark, rest));
  // Its tasks exist once a worker has frozen them; until then there is nothing to run.
  if (benchmark.status !== "ready")
    return send([
      409,
      {
        error:
          benchmark.status === "adding"
            ? "This dataset is still being added"
            : "This dataset couldn't be added",
      },
    ]);
  const [, section, id, action] = evaluations;
  await handleScopedEvaluations(options, {
    request,
    url,
    response,
    user,
    // A benchmark's tasks run with their own limits, so there is no agent time to set.
    owner: {
      scope: { benchmarkId: benchmark.id },
      privateRepo: benchmark.ref === PRIVATE_IMPORT_REF,
      orgId: tenant.id,
      tenant: tenant.login,
      login: user.login,
    },
    tenant,
    dataset: benchmarkDataset(() => store.tasks(benchmark.id), {
      replaceable: benchmark.ref === PRIVATE_IMPORT_REF,
    }),
    section,
    id,
    action,
    properties: { benchmark: benchmark.ref === PRIVATE_IMPORT_REF ? "private" : benchmark.name },
  });
  return true;
}

/** Harbor registry's public datasets, which the add box searches as the visitor types. */
async function registryListing({ options, request }: Context): Promise<Reply> {
  if (request.method !== "GET") return METHOD_NOT_ALLOWED;
  if (!options.registryCatalog) return [404, { error: "Harbor's registry is not listed here" }];
  try {
    return [200, { datasets: await options.registryCatalog() }];
  } catch {
    return [502, { error: "Harbor's registry could not be reached" }];
  }
}

/** The org's benchmarks: listed, or one more added. */
async function collection(context: Context): Promise<Reply> {
  if (context.request.method === "GET")
    return [200, { benchmarks: await context.store.list(context.tenant.id) }];
  if (context.request.method === "POST") return add(context);
  return METHOD_NOT_ALLOWED;
}

/**
 * Adds a dataset, `org/name@ref` (`latest` when left out). The box is saved as `adding` and a
 * worker downloads, checks, and freezes every task (selfBenchBenchmarkAddWorkflow), so the API
 * never downloads a task; a dataset a batch would refuse fails its box with the reason.
 * Adding a failed box again tries again.
 */
async function add({ options, store, tenant, user, request }: Context): Promise<Reply> {
  let body: unknown;
  try {
    body = JSON.parse((await readBody(request, 4096)).toString("utf8"));
  } catch {}
  const parsed = addSchema.safeParse(body);
  const match = parsed.success && REGISTRY_REFERENCE.exec(parsed.data.reference);
  if (!match) return [400, { error: "Enter a Harbor registry dataset as org/name@ref" }];
  if (!options.addBenchmark) return [503, { error: "Datasets can't be added here" }];
  const [name, ref] = [`${match[1]}/${match[2]}`, match[3] ?? "latest"];
  // A box being added is left alone. One still `adding` long after its worker should have
  // finished, with no workflow running, was stranded, and is restarted.
  const existing = await store.find(tenant.id, name);
  const strandedBefore = new Date(Date.now() - STRANDED_AFTER_MS);
  if (existing?.status === "adding") {
    if (new Date(existing.addedAt) >= strandedBefore) return [200, { benchmark: existing }];
    if (await options.addRunning?.(existing.id)) return [200, { benchmark: existing }];
  }
  const { benchmark, started } = await store.start({
    orgId: tenant.id,
    name,
    ref,
    addedBy: user.id,
    strandedBefore,
  });
  if (!started) return [200, { benchmark }];
  try {
    await options.addBenchmark({ id: benchmark.id, name, ref });
  } catch {
    await store.fail(benchmark.id, "Adding could not start; try again");
    return [503, { error: "Adding could not start; try again" }];
  }
  return [202, { benchmark: (await store.find(tenant.id, name)) ?? benchmark }];
}

/** One benchmark, its removal, its tasks, and a task's files. */
async function member(context: Context, benchmark: Benchmark, rest: string): Promise<Reply> {
  const { options, store, url } = context;
  const method = context.request.method;
  if (rest === "" && method === "GET") return [200, { benchmark }];
  if (rest === "" && method === "DELETE") return remove(context, benchmark);
  if (rest === "/tasks" && method === "GET") {
    const tasks = (await store.tasks(benchmark.id)).map(({ runId, taskId, registry }) => ({
      runId,
      taskId,
      registry,
    }));
    return [200, { tasks }];
  }
  if (rest === "/task-files" && method === "GET") {
    // The bundle frozen when the benchmark was added.
    const wanted = url.searchParams.get("task");
    const task = (await store.tasks(benchmark.id)).find((entry) => entry.taskId === wanted);
    return task
      ? [200, await expandBundle(options.artifacts, task.bundleKey)]
      : [404, { error: "Task not found" }];
  }
  return ["", "/tasks", "/task-files"].includes(rest)
    ? METHOD_NOT_ALLOWED
    : [404, { error: "Not found" }];
}

/**
 * Removes a benchmark once none of its batches is unfinished: its runs are followed and
 * cancelled only through it. Its public results go with it, as a group's do: nothing would be
 * left to withdraw them from, and adding it again starts a new line.
 */
async function remove(
  { options, store, tenant, user }: Context,
  benchmark: Benchmark,
): Promise<Reply> {
  const checked = benchmark.ref === PRIVATE_IMPORT_REF ? new Set<string>() : undefined;
  const refused = await unfinishedRuns(
    options,
    { benchmarkId: benchmark.id },
    "benchmark",
    checked,
  );
  if (refused) return refused;
  const withdrawn = await options.publicLines?.store.withdrawLine(
    { orgId: tenant.id, benchmarkId: benchmark.id },
    user.login,
  );
  if (withdrawn)
    options.publicLines?.changed?.([
      `/${BENCHMARKS}`,
      `/${BENCHMARKS}/${benchmark.name}`,
      `/${BENCHMARKS}/${benchmark.name}/${tenant.login}`,
    ]);
  const tasks = benchmark.ref === PRIVATE_IMPORT_REF ? await store.tasks(benchmark.id) : [];
  if (!(await store.remove(tenant.id, benchmark.id, checked)))
    return [409, { error: "Benchmark changed during removal. Refresh and try again." }];
  await discardBundles(
    options.artifacts,
    tasks.map((task) => task.bundleKey),
  );
  return [200, { ok: true }];
}
