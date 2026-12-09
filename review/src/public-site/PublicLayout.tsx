import { type ComponentType, lazy, Suspense, useEffect, useRef } from "react";
import { Outlet, useLocation, useNavigate } from "react-router";
import { BENCHMARKS } from "../../../src/public/paths";
import { Lockup } from "../web/primitives/Lockup";
import { GITHUB_MARK } from "./components/Avatar";
import { OutLink } from "./components/OutLink";
import { CursorAura } from "./effects/CursorAura";
import { notePath } from "./effects/history-transitions";
import { lineOf, scrollRoot, select, siteEdge } from "./effects/marks";
import { returnHome } from "./effects/page-return";
import { plainClick } from "./effects/page-reveal";
import { WaterBackground, WaterBands } from "./effects/WaterBackground";
import { EDGE_FRAME, FRAME, RULER_WIDTH } from "./frame";
import { followJourney, homeView, journeyFrom, repositoryOf } from "./home-view";
import { RulerScrollbar } from "./RulerScrollbar";
import { DIRECTORY_VIEWS } from "./seo";
import { ThemeToggle } from "./ThemeToggle";

/** The app's origin: set by the server that serves the site, prod's app otherwise. */
export const APP_URL =
  (typeof document === "undefined"
    ? undefined
    : document.querySelector<HTMLMetaElement>('meta[name="selfbench-app-url"]')?.content) ||
  "https://app.selfbench.dev";

/**
 * Optional style widgets for trying palettes and effects: a local-only file, not in the
 * repository, loaded by the dev server when present and never included in the build.
 */
// Looked up only on the dev server: outside Vite (in tests) import.meta.glob does not exist.
const styleLab = import.meta.env.DEV
  ? import.meta.glob<{ default: ComponentType }>("./dev/StyleLab.tsx")["./dev/StyleLab.tsx"]
  : undefined;
const StyleLab = styleLab ? lazy(styleLab) : undefined;

/**
 * The footer's height, its border line included. `--bar-bottom` is the height the pinned
 * footer takes from the window: the same, or 0 on compact screens, where it is not pinned.
 */
const FOOTER = "h-[49px]";

/**
 * The frame every public page shares. The window scrolls, with the header and footer pinned
 * over it (see scroll-area.ts), so the browser's own scrolling, rubber-band included, applies
 * to the page. Two ruler lines run the full height at the frame's edges, on a window wide
 * enough for them (frame.css).
 */
export function PublicLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  const bands = useRef<HTMLCanvasElement>(null);
  useEffect(() => notePath(location.pathname), [location.pathname]);
  // Tracks the trip from the home page, entry by entry (see `followJourney`).
  const previousKey = useRef<string>(undefined);
  useEffect(() => {
    const repository = repositoryOf(location.pathname);
    if (repository) followJourney(location.key, repository, previousKey.current);
    previousKey.current = location.key;
  }, [location.key, location.pathname]);

  // From a repository page, the logo plays the return. If the visitor came from the directory
  // on this trip, it goes back to that view (tab, search, and scroll); otherwise to the top of
  // the view that lists the page: Evals for an eval, else Repositories.
  const goHome = (event: React.MouseEvent) => {
    const repository = repositoryOf(location.pathname);
    if (!repository || !plainClick(event)) return;
    event.preventDefault();
    const entry = journeyFrom(location.key, repository);
    const left = homeView(entry);
    const pathname =
      left?.path ??
      DIRECTORY_VIEWS[repository.startsWith(`${BENCHMARKS}/`) ? "benchmarks" : "repositories"].path;
    const shown = document.querySelector(select.shownLine);
    returnHome(shown ? lineOf(shown) : repository, () =>
      navigate(
        { pathname, search: left?.query ? `?q=${encodeURIComponent(left.query)}` : "" },
        { state: entry ? { restoreFrom: entry } : undefined },
      ),
    );
  };
  return (
    <div className="relative isolate flex min-h-dvh flex-col pt-(--bar-top) pb-(--bar-bottom) text-foreground">
      <WaterBackground bands={bands} />
      <CursorAura />
      {/* Referenced by theme.css to tint logos in dark mode: channels scaled, blue kept most. */}
      <svg aria-hidden="true" className="absolute size-0">
        <filter id="ink-cast" colorInterpolationFilters="sRGB">
          <feColorMatrix
            type="matrix"
            values="0.72 0 0 0 0  0 0.78 0 0 0  0 0 0.88 0 0  0 0 0 1 0"
          />
        </filter>
      </svg>
      <div
        aria-hidden="true"
        className={`pointer-events-none fixed inset-y-0 left-1/2 z-10 ${RULER_WIDTH} -translate-x-1/2 border-x border-(--ruler) rulerless:hidden`}
      />
      <RulerScrollbar />
      {/*
        The page scrolls under the pinned header and footer, so they hide it with the page's
        colour; a second copy of the water, shown only over those two strips, keeps the water
        running on unbroken behind them.
      */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 top-0 z-[7] h-(--bar-top) bg-background"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 bottom-0 z-[7] h-(--bar-bottom) bg-background"
      />
      <WaterBands ref={bands} />
      <header
        {...siteEdge("top")}
        className="fixed inset-x-0 top-0 z-[7] h-(--bar-top) border-b border-border"
      >
        <div className={`${EDGE_FRAME} flex h-full items-center justify-between gap-4`}>
          <Lockup className="hit relative" onClick={goHome} />
          <nav aria-label="Site" className="flex items-center gap-3 text-sm compact:gap-2">
            {StyleLab && (
              <Suspense fallback={null}>
                <StyleLab />
              </Suspense>
            )}
            <a
              href={APP_URL}
              className="hit relative font-semibold text-foreground/80 underline decoration-foreground/30 underline-offset-4 hover:text-foreground hover:decoration-foreground"
            >
              Sign In
            </a>
            {/*
              The theme button is 32px with 8px of space around its glyph, so the nav's gap
              comes out at 20px, and pulling it out by 8px puts the glyph on the frame edge.
            */}
            <ThemeToggle className="-mr-2" />
          </nav>
        </div>
      </header>
      <div {...scrollRoot} className="grow">
        <main className={`${FRAME} py-(--page-pad)`}>
          <Outlet />
        </main>
      </div>
      {/* Content passing under the pinned footer softens slightly instead of being cut off hard. */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 bottom-(--bar-bottom) z-[7] h-6 backdrop-blur-[1.5px] [mask-image:linear-gradient(to_top,black,transparent)] compact:hidden"
      />
      <footer
        {...siteEdge("bottom")}
        className={`fixed inset-x-0 bottom-0 z-[7] ${FOOTER} border-t border-border compact:static`}
      >
        <div
          className={`${EDGE_FRAME} flex h-full items-center justify-between gap-3 font-mono text-xs font-semibold text-foreground/90`}
        >
          <span>selfbench.dev</span>
          <span className="flex gap-4">
            <OutLink href="https://dari.dev">dari.dev</OutLink>
            <a
              href="https://github.com/mupt-ai/self-bench"
              target="_blank"
              rel="noreferrer"
              className="hit relative inline-flex items-center hover:text-foreground"
            >
              <svg viewBox="0 0 16 16" className="size-4" fill="currentColor" aria-hidden="true">
                <path d={GITHUB_MARK} />
              </svg>
              <span className="sr-only">GitHub</span>
            </a>
          </span>
        </div>
      </footer>
    </div>
  );
}
