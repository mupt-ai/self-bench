/** Help for the account, workspace, and operator commands. */

import type { Flag, Group, Noun } from "./help-spec.js";

const credentialLimits: Flag[] = [
  ["--max-sandboxes N", "maximum concurrent sandboxes"],
  ["--max-builds N", "maximum concurrent image builds"],
  ["--max-total-memory-gb GIB", "total GiB across active sandboxes"],
];

export const GET_STARTED: Group = {
  title: "Get Started",
  nouns: [
    {
      name: "login",
      summary: "Sign in through your browser; saves a key and workspace",
      long: "Sign in through your browser and save a personal API key and workspace.\n\nIn CI, set SELFBENCH_API_KEY (Settings → API Keys) and SELFBENCH_ORG instead.\nSELFBENCH_API_URL points at another deployment.",
      flags: [
        ["--api-url URL", "sign in to a self-hosted deployment"],
        ["--no-browser", "print the sign-in address instead of opening it"],
      ],
    },
    {
      name: "guide",
      summary: "Print the setup steps for a coding agent, sign-in to first results",
      flags: [
        ["--org NAME", "the workspace to set up"],
        ["--api-url URL", "a self-hosted deployment"],
      ],
    },
    { name: "logout", summary: "Revoke the saved key and forget it" },
    { name: "whoami", summary: "Show your account, its workspaces, and the key's scope" },
    {
      name: "org",
      args: "[use [NAME]]",
      summary: "Show or change the workspace commands act in",
      long: "Show the workspace commands act in; `org use` changes it. --org NAME overrides it once.",
    },
    {
      name: "update",
      summary: "Update the CLI to the newest release",
      long: "Download the newest CLI release, check its SHA-256, and replace this one.\n\n`sbench --version` prints the version you have.",
      flags: [["--check", "only say whether a newer release exists"]],
    },
  ],
};

export const WORKSPACE: Group = {
  title: "Workspace",
  nouns: [
    {
      name: "activity",
      summary: "Show running jobs across the workspace",
      args: "[--watch]",
      long: "Show the same jobs as Running Now. A generation batch counts once, not once per task.\nWith --watch, JSON output is one snapshot per line.",
      flags: [["--watch", "refresh every five seconds until Ctrl+C"]],
    },
    {
      name: "workspace",
      summary: "Manage the workspace, its members, and credentials",
      verbs: [
        {
          name: "create",
          args: "NAME",
          summary: "Create a shared workspace you administer",
          flags: [["--name TEXT", "display name"]],
        },
        {
          name: "connect",
          args: "GITHUB_ORG",
          summary: "Move a GitHub org's members and repos here",
        },
        { name: "rename", args: "TEXT", summary: "Set the display name; NAME never changes" },
      ],
      nouns: [
        {
          name: "member",
          summary: "People, roles, and invites",
          verbs: [
            { name: "list", summary: "List people, roles, and connected GitHub orgs" },
            {
              name: "invite",
              args: "LOGIN",
              summary: "Invite a GitHub user; they join at next sign-in",
              flags: [["--role admin|member", "their role"]],
            },
            { name: "invites", summary: "List pending invites" },
            { name: "revoke", args: "ID", summary: "Withdraw an invite" },
            { name: "role", args: "LOGIN admin|member", summary: "Change a member's role" },
            { name: "remove", args: "LOGIN", summary: "Remove a member" },
          ],
        },
        {
          name: "credential",
          summary: "Model and sandbox credentials (admins)",
          verbs: [
            { name: "list", summary: "List saved credentials, with the IDs flags take" },
            { name: "limits", summary: "Usage left on your Codex and Claude Code accounts" },
            {
              name: "add",
              summary: "Pick a provider and paste a key",
              long: "Pick a provider and paste a key. Without a terminal, pass --kind and the value.\nFor your own Codex or Claude subscription, use `credential connect`.",
              flags: [
                ["--kind KIND", "the provider"],
                ["--value-env VAR | --value-stdin | --value-file PATH", "where to read the key"],
                ["--name NAME", "a name for it"],
                ["--token-id ID", "Modal token ID"],
                ["--team-id ID --project-id ID", "Vercel team and project"],
                ["--endpoint URL", "a custom endpoint"],
                ...credentialLimits,
              ],
            },
            {
              name: "upload",
              summary: "Save one credential from JSON and print its ID",
              flags: [
                ["--file PATH | --stdin", "read the credential request from a file or stdin"],
              ],
            },
            {
              name: "limit",
              args: "ID",
              summary: "Set credential limits or pass none to clear a limit",
              flags: credentialLimits,
            },
            { name: "rename", args: "ID NAME", summary: "Rename a credential" },
            { name: "remove", args: "ID", summary: "Remove a credential" },
            {
              name: "connect",
              args: "codex|claude",
              summary: "Connect your own Codex or Claude subscription",
              long: "Connect your own Codex or Claude subscription for evaluations, by approving in a browser.\nWithout a terminal it returns the URL and an ATTEMPT for `credential finish`.",
              flags: [["--name NAME", "a name for the account"]],
            },
            {
              name: "finish",
              args: "ATTEMPT",
              summary: "Finish a sign-in started without a terminal",
              flags: [["--code CODE", "the code Claude shows; without it, waits for Codex"]],
            },
            { name: "disconnect", args: "ID", summary: "Remove one of your own subscriptions" },
          ],
        },
      ],
    },
  ],
};

export const OPERATOR: Noun = {
  name: "operator",
  summary: "Deployment operator commands (SELFBENCH_API_TOKEN)",
  nouns: [
    {
      name: "run",
      summary: "Batch runs across the deployment",
      verbs: [
        { name: "list", summary: "List runs" },
        { name: "show", args: "RUN_ID", summary: "Show a run" },
        { name: "cancel", args: "RUN_ID", summary: "Cancel a run" },
        {
          name: "download",
          args: "RUN_ID OUT.tar.gz",
          summary: "Download a batch's Harbor export, checked against its SHA-256",
        },
      ],
    },
    {
      name: "grant",
      summary: "Task access grants",
      verbs: [
        {
          name: "create",
          args: "--label TEXT --task ID [--task ID ...]",
          summary: "Grant access to tasks",
          flags: [
            ["--days N", "how long it lasts"],
            ["--with-verifier", "include the verifier"],
          ],
        },
        { name: "list", summary: "List grants" },
        { name: "revoke", args: "GRANT_ID", summary: "Revoke a grant" },
      ],
    },
  ],
};
