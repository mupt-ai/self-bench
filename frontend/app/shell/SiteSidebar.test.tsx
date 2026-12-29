import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { SiteOrg } from "../session";
import { SiteSidebar } from "./SiteSidebar";

function renderSidebar(
  path: string,
  kind: SiteOrg["kind"] = "org",
  billing = true,
  onSetup?: () => void,
  canRelease = false,
) {
  const org: SiteOrg = { login: "example-account", kind, role: "admin", canRelease };
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <SiteSidebar
        user={{ githubId: 1, login: "example-user" }}
        org={org}
        orgs={[org]}
        onSelect={() => {}}
        onSignOut={async () => {}}
        billing={billing}
        onSetup={onSetup}
      />
    </MemoryRouter>,
  );
}

test("sidebar exposes labeled navigation and credentials", () => {
  const html = renderSidebar("/");
  const links = html.match(/<a[^>]*data-slot="sidebar-menu-button"[^>]*>/g) ?? [];
  expect(links).toHaveLength(9);
  expect(html).toContain('aria-label="Members"');
  expect(html).toContain('aria-label="Workspace Navigation"');
  expect(html).toContain('aria-label="Repositories"');
  expect(html).not.toContain('aria-label="Custom Benchmarks"');
  expect(html).toContain('aria-label="Harbor Benchmarks"');
  expect(html).toContain(">Harbor Benchmarks</span>");
  expect(html).toContain('aria-label="Credentials"');
  expect(html).toContain("Credentials");
  expect(html).toContain('aria-label="Harnesses"');
  expect(html).toContain('aria-label="API Keys"');
  expect(html).toContain(">API Keys</span>");
  expect(html).toContain('aria-label="Billing"');
  expect(html).toContain(">Billing</span>");
  expect(html).toMatch(
    /<a[^>]*href="https:\/\/docs\.selfbench\.dev"[^>]*target="_blank"[^>]*aria-label="Docs"/,
  );
  expect(html).toContain('aria-label="selfbench.dev Home"');
  expect(html).toContain("selfbench.dev</span>");
});

test("sidebar sorts its pages into named sections, in order", () => {
  const html = renderSidebar("/");
  const order = ["Benchmarks", "Running Now", "Repositories", "Harbor Benchmarks"]
    .concat(["Agents", "Harnesses", "Credentials"])
    .concat(["Workspace", "Members", "API Keys", "Billing"])
    .map((label) => html.indexOf(`>${label}</`));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((left, right) => left - right));
  // Each section is a group named by its heading, so a screen reader announces where it is.
  for (const section of ["Benchmarks", "Agents", "Workspace"])
    expect(html).toContain(`aria-labelledby="sidebar-section-${section.toLowerCase()}"`);
});

test("sidebar leaves out Billing without the managed offering", () => {
  const html = renderSidebar("/", "org", false);
  expect(html.match(/<a[^>]*data-slot="sidebar-menu-button"[^>]*>/g) ?? []).toHaveLength(8);
  expect(html).not.toContain("Billing");
});

test("sidebar offers Finish Setup while the org still needs setup", () => {
  expect(renderSidebar("/", "org", false, () => {})).toContain('aria-label="Finish Setup"');
  expect(renderSidebar("/", "org", false)).not.toContain("Finish Setup");
});

test("sidebar supports the compact icon mode", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter initialEntries={["/"]}>
      <SiteSidebar
        user={{ githubId: 1, login: "example-user" }}
        org={{ login: "example-account", kind: "org", role: "admin" }}
        orgs={[]}
        onSelect={() => {}}
        onSignOut={async () => {}}
        billing
        runningCount={5}
        collapsed
      />
    </MemoryRouter>,
  );
  expect(html).toContain('aria-label="Running Now: 5"');
  expect(html).not.toContain(">Repositories</span>");
  expect(html).not.toContain(">Credentials</span>");
  expect(html).not.toContain(">API Keys</span>");
  expect(html).not.toContain(">Billing</span>");
  // Section names give way to rules, but each group keeps its name for screen readers.
  expect(html).not.toContain(">Evaluate</h2>");
  expect(html).toContain('aria-label="Workspace"');
});

test("sidebar preserves active navigation across repository and settings routes", () => {
  for (const [path, href] of [
    ["/running", "/running"],
    ["/repos", "/repos"],
    ["/docs-checks", "/repos"],
    ["/docs-checks/example/sdk/results", "/repos"],
    ["/code-review", "/repos"],
    ["/code-review/example/sdk/run", "/repos"],
    ["/repos/example-account/example-repo", "/repos"],
    ["/public/terminal-bench/terminal-bench-2", "/public"],
    ["/custom", "/public"],
    ["/custom/data-import-bugs/run", "/public"],
    ["/settings/credentials", "/settings/credentials"],
    ["/settings/api-keys", "/settings/api-keys"],
    ["/settings/members", "/settings/members"],
    ["/settings/billing", "/settings/billing"],
    ["/harnesses", "/harnesses"],
    // Groups are only for releasing.
    ["/releases", "/releases"],
    ["/groups/python-web/results", "/releases"],
  ]) {
    const html = renderSidebar(path, "org", true, undefined, true);
    const active = html.match(/<a[^>]*data-active="true"[^>]*>/g) ?? [];
    expect(active).toHaveLength(1);
    expect(active[0]).toContain(`href="${href}"`);
  }
});

test("only a workspace that may release has a Release page", () => {
  expect(renderSidebar("/")).not.toContain('aria-label="Release"');
  const html = renderSidebar("/", "org", true, undefined, true);
  expect(html).toContain('aria-label="Release"');
  expect(html).toContain('href="/releases"');
});

test("account picker keeps its menu affordance and readable personal account label", () => {
  const html = renderSidebar("/", "user");
  expect(html).toContain('aria-haspopup="menu"');
  expect(html).toContain('aria-label="Workspace"');
  expect(html).toContain("example-account");
});
