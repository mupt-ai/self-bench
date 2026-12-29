import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluationServer } from "./support/evaluation-fixture.js";

test("credential uploads use workspace write access and never echo the input", async () => {
  const site = await evaluationServer(undefined, {
    inferResourceLimits: async () => ({ source: "fixture" }),
  });
  const dir = await mkdtemp(join(tmpdir(), "sbench-upload-"));
  try {
    const writer = await site.apiKeys.create(site.user.id, { name: "writer", scope: "write" });
    const reader = await site.apiKeys.create(site.user.id, { name: "reader", scope: "read" });
    const secret = "dummy-modal-token-secret";
    const draft = {
      kind: "modal",
      name: "Test",
      tokenId: "dummy-modal-id",
      value: secret,
      resourceLimits: { cpus: 4 },
    };
    const file = join(dir, "credential.json");
    await writeFile(file, JSON.stringify(draft), { mode: 0o600 });
    async function run(args: string[], input = "", key = writer.secret) {
      const child = Bun.spawn(
        [
          process.execPath,
          "src/api/cli/bin.ts",
          "workspace",
          "credential",
          ...args,
          "--org",
          "avyay",
          "--json",
        ],
        {
          env: {
            PATH: process.env.PATH,
            XDG_CONFIG_HOME: dir,
            SELFBENCH_API_KEY: key,
            SELFBENCH_API_URL: site.origin,
          },
          stdin: new TextEncoder().encode(input),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      for (const value of [secret, draft.tokenId, key]) expect(out + err).not.toContain(value);
      return { code, out, err };
    }
    const fromFile = ["upload", "--file", file];
    expect((await run(fromFile, "", reader.secret)).err).toContain("403");
    expect((await run(["upload", "--stdin"], `{"value":"${secret}`)).code).toBe(1);
    expect(
      (await run(["upload", "--stdin"], JSON.stringify({ ...draft, kind: "invalid" }))).err,
    ).toContain("400");
    expect((await run([...fromFile, "--stdin"])).code).toBe(1);
    const first = await run(fromFile);
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    const { id } = JSON.parse(first.out);
    expect(JSON.parse(first.out)).toEqual({ id: expect.any(String) });
    const base = "/api/orgs/avyay/credentials";
    const edited = await site.request(`${base}/${id}/update`, {
      method: "POST",
      body: JSON.stringify({ name: "Renamed", maxSandboxes: 2, maxTotalMemoryMb: null }),
    });
    expect(await edited.json()).toMatchObject({ name: "Renamed", resourceLimits: { cpus: 4 } });
    const second = await run(["upload", "--stdin"], JSON.stringify({ ...draft, name: "Piped" }));
    expect(second.code).toBe(0);
    await writeFile(file, `${secret}\n`);
    const add = ["add", "--kind", "daytona", "--value-file", file];
    expect((await run(add)).code).toBe(0);
    expect((await run([...add, "--value-stdin"])).code).toBe(1);
    const listed = await (await site.request(base)).text();
    expect(JSON.parse(listed).credentials).toHaveLength(3);
    expect(listed).not.toContain(secret);
    expect(listed).not.toContain(draft.tokenId);
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
