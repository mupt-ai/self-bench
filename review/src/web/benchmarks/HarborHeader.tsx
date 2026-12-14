import type { ReactNode } from "react";
import { NavLink } from "react-router";
import { PageHeader } from "../primitives/ui";

export function HarborHeader({ children }: { children?: ReactNode }) {
  return (
    <>
      <PageHeader
        title="Harbor Benchmarks"
        description="Run benchmarks from Harbor’s registry, import a private dataset, or create a custom benchmark from tasks you describe."
      >
        {children}
      </PageHeader>
      <nav
        className="mb-6 flex gap-6 overflow-x-auto border-b border-border [&_a]:flex [&_a]:shrink-0 [&_a]:items-center [&_a]:gap-2 [&_a]:border-b-2 [&_a]:border-transparent [&_a]:py-3 [&_a]:text-sm [&_a]:font-medium [&_a]:text-muted-foreground [&_a:hover]:text-foreground [&_a.active]:border-foreground [&_a.active]:text-foreground"
        aria-label="Harbor Benchmark Views"
      >
        <NavLink to="/public" end>
          Registry & Imports
        </NavLink>
        <NavLink to="/custom" end>
          Custom Benchmarks
        </NavLink>
      </nav>
    </>
  );
}
