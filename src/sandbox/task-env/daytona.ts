import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path/posix";
import { Daytona, DaytonaRateLimitError, Image, type Sandbox } from "@daytonaio/sdk";
import { raceAbort, shellQuote, sleep } from "../../lib/util.js";
import { hideLinks } from "../registry-grant.js";
import { execInDaytona, imageUser, NOTE_IMAGE_USER } from "./daytona-exec.js";
import { parseTaskDockerfile } from "./dockerfile.js";
import { dockerfileEnv, fetchImageConfig } from "./registry-config.js";
import { downloadDirectoryViaTar, uploadDirectoryViaTar } from "./tar-transfer.js";
import {
  imageEnv,
  type NetworkPolicy,
  profileScript,
  type RegistryLogin,
  registryLoginFromEnv,
  SANDBOX_LIFETIME_MS,
  type StartTaskEnvOptions,
  type TaskEnvironment,
  type TaskEnvironmentDriver,
  type TaskImageSource,
} from "./types.js";

const DAYTONA_API = "https://app.daytona.io/api";
/** The first sandbox of a task builds its image; Daytona keeps it for later ones. */
const CREATE_TIMEOUT_SEC = 30 * 60;
const DELETE_TIMEOUT_SEC = 60;
const API_TIMEOUT_MS = 60_000;
/** Waits between attempts while Daytona is out of room for this account. */
const CAPACITY_WAITS_MS = [15_000, 30_000, 60_000, 120_000, 240_000];
/** How much of a failed build's log its error carries. */
const BUILD_LOG_CHARS = 1500;

export interface DaytonaDriverOptions {
  readonly clientFactory?: (env: NodeJS.ProcessEnv) => Daytona;
  readonly fetch?: typeof fetch;
  readonly capacityWaitsMs?: readonly number[];
  readonly pollMs?: number;
}

function defaultDaytonaClient(env: NodeJS.ProcessEnv): Daytona {
  const apiKey = env.DAYTONA_API_KEY?.trim();
  const apiUrl = env.DAYTONA_API_URL?.trim();
  const target = env.DAYTONA_TARGET?.trim();
  return new Daytona({
    ...(apiKey ? { apiKey } : {}),
    ...(apiUrl ? { apiUrl } : {}),
    ...(target ? { target } : {}),
  });
}

/**
 * A network policy as Daytona takes it. An update keeps the lists it isn't given, so `running` ones
 * are cleared by name.
 */
export function daytonaNetwork(policy: NetworkPolicy, running = false) {
  const hosts = policy.mode === "allowlist" ? [...new Set(policy.allowedHosts)] : [];
  return {
    // An allowlist of nothing is no network.
    networkBlockAll: policy.mode !== "public" && hosts.length === 0,
    ...(running ? { networkAllowList: "", domainAllowList: "" } : {}),
    ...(hosts.length > 0 ? { domainAllowList: hosts.join(",") } : {}),
  };
}

/**
 * Has Daytona log in to `image`'s registry while `build` runs. Daytona pulls only with a registry
 * saved on the account, so the pull grant is saved for the build and removed after it.
 */
async function withRegistry<T>(
  image: string,
  login: RegistryLogin,
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch,
  build: () => Promise<T>,
): Promise<T> {
  const url = `${env.DAYTONA_API_URL?.trim().replace(/\/+$/, "") || DAYTONA_API}/docker-registry`;
  const headers = {
    authorization: `Bearer ${env.DAYTONA_API_KEY?.trim() ?? ""}`,
    "content-type": "application/json",
  };
  const saved = await fetchFn(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `selfbench-${crypto.randomUUID()}`,
      url: login.host,
      project: image.slice(login.host.length + 1).split("@")[0],
      username: login.username,
      password: login.password,
    }),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!saved.ok)
    throw new Error(
      `Daytona would not save the task image's registry (${saved.status}). Its API key needs the write:registries and delete:registries permissions.`,
    );
  const { id } = (await saved.json()) as { id: string };
  try {
    return await build();
  } finally {
    await fetchFn(`${url}/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    }).catch(() => undefined);
  }
}

/** The image's own variables and folder, which a Daytona session doesn't promise to keep. */
async function imageDefaults(source: TaskImageSource, login: RegistryLogin | undefined) {
  if (source.dockerImage) {
    const config = await fetchImageConfig(source.dockerImage, login).catch(() => undefined);
    return { profile: profileScript(imageEnv(config ?? {})), workdir: config?.WorkingDir };
  }
  const path = join(source.contextDir, "Dockerfile");
  const [env, { workdir }] = await Promise.all([
    dockerfileEnv(path).catch(() => ({})),
    readFile(path, "utf8").then(parseTaskDockerfile),
  ]);
  return { profile: profileScript(env), workdir };
}

/** Daytona refuses a sandbox past the account's totals, and throttles; either way a slot may free. */
const outOfRoom = (error: unknown) =>
  error instanceof DaytonaRateLimitError ||
  (error instanceof Error && /total .*(limit exceeded|quota)/i.test(error.message));

/** Native Daytona JS SDK task environment driver. */
export function createDaytonaTaskEnvDriver(
  options: DaytonaDriverOptions = {},
): TaskEnvironmentDriver {
  const makeClient = options.clientFactory ?? defaultDaytonaClient;
  const waits = options.capacityWaitsMs ?? CAPACITY_WAITS_MS;

  return {
    restrictsRunning: true,
    async start(startOptions: StartTaskEnvOptions): Promise<TaskEnvironment> {
      const { source, network, env, signal, onLog } = startOptions;
      const client = makeClient(env);
      const { cpus, memoryMb, storageMb } = source.resources;
      const login = source.registryLogin ?? registryLoginFromEnv(env, source.dockerImage);
      const defaults = await imageDefaults(source, login);
      const label = source.taskName.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32);
      // Daytona remembers a Dockerfile's failed build and answers with it from then on, even once
      // what failed is fixed. A label makes it another Dockerfile; naming the hour, it shares a good
      // build among trials without ever being stuck on a bad one.
      const imageOf = (rebuild: boolean) => {
        const image = source.dockerImage
          ? Image.base(source.dockerImage)
          : Image.fromDockerfile(join(source.contextDir, "Dockerfile"));
        return image.dockerfileCommands([
          // Daytona runs commands as the image's last USER, whatever user the sandbox asks for. That
          // user is kept for commands that name none, unless the task sets one.
          ...(source.defaultUser ? [] : [NOTE_IMAGE_USER]),
          "USER root",
          ...(rebuild
            ? [`LABEL selfbench.rebuild="${new Date().toISOString().slice(0, 13)}"`]
            : []),
        ]);
      };
      const create = async (rebuild: boolean): Promise<Sandbox> => {
        const name = `sb-${label}-${crypto.randomUUID().slice(0, 8)}`;
        onLog?.(`Creating Daytona sandbox ${name}`);
        let built = "";
        const creating = client.create(
          {
            image: imageOf(rebuild),
            name,
            // Commands start as root and switch to the user they name.
            user: "root",
            resources: {
              ...(cpus ? { cpu: Math.ceil(cpus) } : {}),
              ...(memoryMb ? { memory: Math.ceil(memoryMb / 1024) } : {}),
              ...(storageMb ? { disk: Math.ceil(storageMb / 1024) } : {}),
            },
            ephemeral: true,
            autoStopInterval: 0,
            ttlMinutes: SANDBOX_LIFETIME_MS / 60_000,
            ...daytonaNetwork(network),
          },
          {
            timeout: Math.min(CREATE_TIMEOUT_SEC, Math.max(120, source.buildTimeoutSec)),
            onSnapshotCreateLogs: (chunk) => {
              built = `${built}${chunk}\n`.slice(-BUILD_LOG_CHARS);
            },
          },
        );
        try {
          return await (signal ? raceAbort(creating, signal) : creating);
        } catch (error) {
          // A create that outlives its trial must not leave a sandbox running.
          if (signal?.aborted) {
            creating.then((late) => late.delete(DELETE_TIMEOUT_SEC)).catch(() => undefined);
            throw error;
          }
          if (!(error instanceof Error)) throw error;
          // Daytona keeps a sandbox whose build failed, with the reason, until it is deleted.
          const failed = await client.get(name).catch(() => undefined);
          await failed?.delete(DELETE_TIMEOUT_SEC).catch(() => undefined);
          const reason = failed?.errorReason;
          const log = built.trim();
          const details = [
            ...(reason && !error.message.includes(reason) ? [reason] : []),
            ...(log ? [`The build's last output:\n${log}`] : []),
          ];
          const message = [error.message, ...details].join("\n");
          const hidden = hideLinks(message);
          if (hidden === message && details.length === 0) throw error;
          // A cause would carry an image link's grant along with the error.
          throw new Error(hidden, hidden === message ? { cause: error } : {});
        }
      };
      const start = async (): Promise<Sandbox> => {
        let rebuild = false;
        for (let attempt = 0; ; ) {
          try {
            return await create(rebuild);
          } catch (error) {
            if (!rebuild && /build_failed/.test(String(error)) && !signal?.aborted) {
              rebuild = true;
              onLog?.("Daytona could not build the image; building it again");
              continue;
            }
            const wait = waits[attempt];
            attempt += 1;
            if (wait === undefined || !outOfRoom(error)) throw error;
            onLog?.(`Daytona has no room for another sandbox; trying again in ${wait / 1000}s`);
            await (signal ? raceAbort(sleep(wait), signal) : sleep(wait));
          }
        }
      };
      const sandbox =
        login && source.dockerImage
          ? await withRegistry(source.dockerImage, login, env, options.fetch ?? fetch, start)
          : await start();
      const user = source.defaultUser ?? (await imageUser(sandbox));
      const run = { ...source, ...(user ? { defaultUser: user } : {}) };
      return wrapDaytonaSandbox(client, sandbox, run, defaults, options.pollMs);
    },
  };
}

function wrapDaytonaSandbox(
  client: Daytona,
  sandbox: Sandbox,
  source: TaskImageSource,
  image: Awaited<ReturnType<typeof imageDefaults>>,
  pollMs: number | undefined,
): TaskEnvironment {
  let closed = false;
  const { defaultUser } = source;
  const workdir = source.workdir ?? image.workdir;
  const defaults = {
    profile: image.profile,
    ...(workdir ? { workdir } : {}),
    ...(defaultUser ? { user: defaultUser } : {}),
    ...(pollMs !== undefined ? { pollMs } : {}),
  };
  const exec: TaskEnvironment["exec"] = (command, options) =>
    execInDaytona(sandbox, defaults, command, options);

  const self: TaskEnvironment = {
    ...(defaultUser ? { defaultUser } : {}),
    ...(workdir ? { workdir } : {}),
    exec,
    async writeFile(remotePath, content) {
      await exec(`mkdir -p ${shellQuote(dirname(remotePath))}`, { user: "root", cwd: "/" });
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      await sandbox.fs.uploadFile(bytes, remotePath);
    },
    async readFile(remotePath) {
      return sandbox.fs.downloadFile(remotePath).catch(() => undefined);
    },
    async uploadDir(localDir, remoteDir) {
      await uploadDirectoryViaTar(self, localDir, remoteDir);
    },
    async downloadDir(remoteDir, localDir, options) {
      await downloadDirectoryViaTar(self, remoteDir, localDir, options?.maxBytes);
    },
    async setNetworkPolicy(policy) {
      await sandbox.updateNetworkSettings(daytonaNetwork(policy, true)).catch((cause) => {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new Error(
          `Daytona would not limit this sandbox's network: ${reason}. Accounts below Tier 3 can't.`,
          { cause },
        );
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      await sandbox.delete(DELETE_TIMEOUT_SEC).catch(() => undefined);
      await Promise.resolve(client[Symbol.asyncDispose]?.()).catch(() => undefined);
    },
  };
  return self;
}
