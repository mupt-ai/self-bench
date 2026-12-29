import type { ComponentProps } from "react";
import { cn } from "../../shared/ui/cn";

/** Section links with an underline for the current page and optional counts. */
export function PageTabs({ className, ...props }: ComponentProps<"nav">) {
  return (
    <nav
      {...props}
      className={cn(
        "flex gap-6 overflow-x-auto border-b border-border [&_a]:flex [&_a]:shrink-0 [&_a]:items-center [&_a]:gap-2 [&_a]:border-b-2 [&_a]:border-transparent [&_a]:py-3 [&_a]:text-sm [&_a]:font-medium [&_a]:text-muted-foreground [&_a:hover]:text-foreground [&_a[aria-current=page]]:border-foreground [&_a[aria-current=page]]:text-foreground",
        className,
      )}
    />
  );
}
