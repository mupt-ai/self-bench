import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CredentialInfo } from "../../../src/db/credentials";
import { CredentialEditor } from "./CredentialEditor";
import { EditCredentialDialog } from "./CredentialSettings";
import { ReplacementKeyFields } from "./ReplacementKeyFields";

test("Edit Credential starts from the credential's name and limits", () => {
  const edit = (credential: CredentialInfo) =>
    renderToStaticMarkup(
      <EditCredentialDialog credential={credential} onSave={async () => {}} onClose={() => {}} />,
    );
  const e2b: CredentialInfo = {
    id: "credential",
    name: "Team",
    kind: "e2b",
    auth: "api-key",
    createdAt: "2026-09-09T00:00:00Z",
    maxSandboxes: 20,
    maxBuilds: 10,
    maxTotalMemoryMb: 512000,
  };
  const html = edit(e2b);
  expect(html).toContain("Edit Credential");
  expect(html).toMatch(/id="credential-max-total-memory"[^>]*value="500"/);
  expect(edit({ ...e2b, kind: "openai" })).not.toContain("Max Total Memory");
  const add = renderToStaticMarkup(
    <CredentialEditor kind="daytona" org="team" onSave={async () => {}} onCancel={() => {}} />,
  );
  for (const markup of [html, add]) expect(markup).not.toContain("Sandbox Resource Limits");
  expect(add).toContain('aria-label="Max Total Memory (GiB)"');
  expect(html).toMatch(/id="edit-credential-name"[^>]*value="Team"/);
  expect(html).toMatch(/id="credential-max-sandboxes"[^>]*value="20"/);
  expect(html).toMatch(/id="credential-max-builds"[^>]*value="10"/);
  expect(edit({ ...e2b, kind: "modal" })).not.toContain("Max Concurrent Builds");
});

test("replacement key input is blank and masked, without reading the saved key", () => {
  const credential: CredentialInfo = {
    id: "id",
    name: "Model",
    kind: "openai",
    auth: "api-key",
    createdAt: "2026-09-09T00:00:00Z",
    last4: "1234",
  };
  const html = renderToStaticMarkup(
    <ReplacementKeyFields
      credential={credential}
      tokenId=""
      onTokenId={() => {}}
      replace
      value=""
      externalId={null}
      onReplace={() => {}}
      onChange={() => {}}
    />,
  );
  expect(html).toContain('type="password"');
  expect(html).toContain('value=""');
  expect(html).not.toContain("1234");
  const modal = renderToStaticMarkup(
    <ReplacementKeyFields
      credential={{ ...credential, kind: "modal" }}
      tokenId=""
      onTokenId={() => {}}
      replace
      value=""
      externalId={null}
      onReplace={() => {}}
      onChange={() => {}}
    />,
  );
  expect(modal).toContain("Modal Token ID");
});
