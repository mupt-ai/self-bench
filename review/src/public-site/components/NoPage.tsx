import type { ReactNode } from "react";
import { pageBody } from "../effects/marks";
import { APP_URL } from "../PublicLayout";

/**
 * What a results page shows when nothing is released at its address: the page's own `<h1>`, a
 * line saying so, and the way to run SelfBench on it. It is the whole page, with no title to fly
 * to, so an opening assembles it as it is.
 */
export function NoPage({ heading, message }: { heading: ReactNode; message: string }) {
  return (
    <section
      {...pageBody}
      className="mx-auto flex max-w-xl flex-col items-center gap-3 py-16 text-center"
    >
      {heading}
      <p className="text-muted-foreground">{message}</p>
      <a
        href={APP_URL}
        className="hit relative border border-foreground px-3 py-1.5 text-sm hover:bg-foreground hover:text-background"
      >
        Run SelfBench on It
      </a>
    </section>
  );
}
