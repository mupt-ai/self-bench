import {
  Activity,
  BookOpen,
  CreditCard,
  FolderGit2,
  Gauge,
  KeyRound,
  LockKeyhole,
  type LucideIcon,
  Send,
  SlidersHorizontal,
  Users,
} from "lucide-react";

/** One page in the sidebar: where it goes, and which paths mark it as the page you are on. */
interface NavItem {
  label: string;
  count?: number;
  to: string;
  icon: LucideIcon;
  active: (pathname: string) => boolean;
  /** Opens another site in a new tab instead of a page of the app. */
  external?: boolean;
}

/** SelfBench's documentation, a separate Mintlify site (docs/). */
const DOCS_URL = "https://docs.selfbench.dev";

/** The sidebar's sections, in order: benchmarks, agents and what they run with, the workspace, help. */
export function sectionsOf(
  billing: boolean,
  releases: boolean,
  runningCount?: number,
): { label: string; items: NavItem[] }[] {
  return [
    {
      label: "Benchmarks",
      items: [
        {
          label: "Running Now",
          to: "/running",
          icon: Activity,
          active: (path) => path === "/running",
          count: runningCount,
        },
        {
          // Repositories, mined from coding repos.
          label: "Repositories",
          to: "/repos",
          icon: FolderGit2,
          active: (path) =>
            path.startsWith("/repos") || /^\/(?:docs-checks|code-review)(?:\/|$)/.test(path),
        },
        {
          label: "Harbor Benchmarks",
          to: "/public",
          icon: Gauge,
          active: (path) => path.startsWith("/public") || path.startsWith("/custom"),
        },
      ],
    },
    {
      label: "Agents",
      items: [
        {
          // Saved changes to an agent, which any repository's or benchmark's runs pick.
          label: "Harnesses",
          to: "/harnesses",
          icon: SlidersHorizontal,
          active: (path) => path.startsWith("/harnesses"),
        },
        {
          // The model keys, subscriptions, sandboxes, and endpoints agents run on.
          label: "Credentials",
          to: "/settings/credentials",
          icon: LockKeyhole,
          active: (path) => path.startsWith("/settings/credentials"),
        },
      ],
    },
    {
      label: "Workspace",
      items: [
        {
          label: "Members",
          to: "/settings/members",
          icon: Users,
          active: (path) => path.startsWith("/settings/members"),
        },
        {
          label: "API Keys",
          to: "/settings/api-keys",
          icon: KeyRound,
          active: (path) => path.startsWith("/settings/api-keys"),
        },
        // Groups of repositories, released to selfbench.dev: only a workspace that may release has them.
        ...(releases
          ? [
              {
                label: "Release",
                to: "/releases",
                icon: Send,
                active: (path: string) =>
                  path.startsWith("/releases") || path.startsWith("/groups"),
              },
            ]
          : []),
        ...(billing
          ? [
              {
                label: "Billing",
                to: "/settings/billing",
                icon: CreditCard,
                active: (path: string) => path.startsWith("/settings/billing"),
              },
            ]
          : []),
      ],
    },
    {
      label: "Help",
      items: [{ label: "Docs", to: DOCS_URL, icon: BookOpen, active: () => false, external: true }],
    },
  ];
}
