# SelfBench Agent Instructions

## Verification

Run `bun verify --fast` during edits, `bun verify` for affected tests, and `bun verify --full` before shipping. See `bun verify --help` for focused checks. Prefer eliminating recurring mistakes through types or design, then executable checks, before adding instructions.

## UI Copy and Casing

- Use Title Case for authored UI labels: page and section headings, navigation, buttons, action links, field labels, table headings, menu items, and short selector options.
- Capitalize the first and last words and all significant words. Keep articles, coordinating conjunctions, and short prepositions lowercase inside a label (for example, `Back to Run`, `Continue with GitHub`, and `Provider or Sandbox`).
- Examples: `Manage Credentials`, not `Manage credentials`; `Run Dataset`, not `Run dataset`; `Model API Key`, not `Model API key`; `Estimated Model Cost / Task`, not `Estimated model cost / task`.
- Match accessible names and control tooltips to the same casing as their visible labels. Use Title Case for short search/filter placeholders; retain sentence case for instructional placeholders and full-sentence tooltips.
- Keep descriptions, helper text, confirmations, error messages, log output, and other prose in sentence case. Do not title-case entire sentences.
- Preserve brands, acronyms, filenames, model/provider IDs, repository names, user-authored content, and API values exactly (`OpenAI`, `OpenRouter`, `API`, `PR`, `auth.json`, `mupt-ai/self-bench`). Change presentation copy, not persisted values.
- Write the intended casing in the source. Do not add CSS `capitalize` or a runtime title-casing utility; existing intentional uppercase badge styling may remain.
- Apply this rule to new UI and update label-sensitive tests when changing existing copy.

## Helper Text Goes in Tooltips

- Page headers are the exception. A main page's header stays short, a few words, and its description sits under it as plain text, with no tooltip.
- Everywhere else, don't put explanatory helper text, hints, or disclaimers under fields, section headings, or buttons (for example "Leave blank for no limit." or "Provider charges apply."). Put it in an `InfoTooltip` (`frontend/shared/ui/tooltip.tsx`) next to the label, heading, or control it explains: `<span className="flex items-center gap-1.5">Label <InfoTooltip label="…" /></span>`.
- When the tooltip sits inside a `<label>`, give the control an `aria-label` matching the visible label so its accessible name doesn't swallow the tooltip text. Next to a heading, put the tooltip beside the `<h2>`, not inside it; in a `<legend>`, give the fieldset an `aria-label`.
- Keep inline only what the user must see without hovering: a page header's description, errors, live status ("Loading…", "Saving…"), empty states, a confirmation dialog's statement of what the action does, and one-time warnings such as an API key secret shown only once.

## Model Vendors

- Every model vendor has one color and one display name, in `vendors` in `src/public/vendors.ts`. Both results charts (the selfbench.dev repository page and the app's Results page), the public tables, and the link preview images the server draws use them, so a vendor looks the same everywhere.
- When a new vendor becomes available, whether through a new direct provider or through a gateway in `@mupt-ai/dari-gateway/models` (whose model names start with the vendor, as in `z-ai/glm-5.3`), add its name and color together. Vendors are keyed as OpenRouter spells them; a gateway that spells one differently maps it in its `vendorAliases`. An unlisted vendor falls back to the grey that Custom uses and to its raw id. Pick a hue that stays distinct from the other vendors in both light and dark mode.

## Frontend Layout

- `frontend/app/` is the signed-in app, `frontend/site/` is the public selfbench.dev site, and `frontend/shared/` is what both use. `frontend/public/` holds their static files.
- The app and the site never import each other, and `shared/` imports from neither (`scripts/check-boundaries.ts`). When both need something, move it to `shared/`.

## Public Site

- Work under `frontend/site/` (selfbench.dev) also follows `frontend/site/AGENTS.md`: how pages adapt to phones, and when and how to run the phone checks.
- Any change to what a selfbench.dev page shows, or a new page, also follows "selfbench.dev for Search Engines" below.

## selfbench.dev for Search Engines

**The approach.**
- selfbench.dev is a Vite React app rendered in the browser. The API server hands out its build, behind a CDN, as it does for the app.
- The server doesn't render React. It writes only the cheap parts that search engines, AI crawlers and link previews read before any script runs: each page's head, its text, and the API response its first render needs.
- The browser draws the page itself. The script replaces the server's text the moment it mounts, with no transition, so the finished page shows as soon as possible.
- This is deliberate instead of a server-rendering framework (Next.js, Astro, and the like):
  - it stays one service to run, with no React renderer on the server
  - pages change whenever someone releases, which rules out a static build
  - the site's browser-only effects (the water background, page transitions) need no server-side guards and cause no hydration mismatches
- Keep to it. Only revisit it if selfbench.dev grows into a content-heavy site: docs, a blog, many explainer pages.

All of it is built from the released lines on every request, so a release or withdrawal needs no step of its own. What does need keeping up is the server's copy of the site itself.

- **Only an explicit publish changes what is public.** A release row is an immutable copy; runs, re-runs and re-grades never touch it. The app's Public Results page (`ReleasesPage.tsx`) shows each setting's public score beside what results give now, and one Publish makes the page match: a public row keeps its score unless the publisher updates it (`buildRelease` in `src/public/release-build.ts`), new settings start unticked, and a published trial's grading is stored with the release (`release-grading.ts`). Unpublish withdraws the whole line. Release rows are internal: never show their history in the app.
- **Public rankings require a complete cohort.** The public snapshot omits whole settings that lack an eligible grade on any released task or have recorded coverage errors. It reranks only the remaining settings, without changing their scores or the task cohort. The same view drives the public API, page text, link cards, summaries, and trial access. The stored release and private diagnostics do not change; a graded failure remains a result.
- **What is automatic.** The server builds each of these from the released lines:
  - the head: title, description, canonical address, Open Graph and X tags, and the link preview image (`src/api/site-head.ts`, `src/api/link-card.ts`)
  - the page's text (`src/api/site-body.ts`) and the API response its first render reads (`pageData`)
  - schema.org data: WebSite on the home page; breadcrumbs and a Dataset on a repository page
  - `/sitemap.xml` (`src/api/sitemap.ts`) and `robots.txt`
  - IndexNow notifications on every release and withdrawal (`src/api/indexnow.ts`)

  `src/api/site-pages.ts` puts a page together, and the shared strings are in `src/public/seo.ts`.
- **Keep the server's text in step with the page.** `site-body.ts` repeats what the page shows: its headings ("All Settings", "Tasks", "Other Benchmarks of This Repo") and the settings table's column names (`ModelTable.tsx`). Use `REPO_HEADINGS` for shared section labels. The directory's views (Repositories at `/`, Public Benchmarks at `/evals`) take their titles, headings, descriptions, and tabs from `DIRECTORY_VIEWS` in `seo.ts`, which both use. Keep exactly one `<h1>` per page, with the page's own heading.
- **Repository groups** (`/groups/<publisher>/<slug>`, `GroupPage.tsx`) show a group's current release (`group_releases`, built in `src/api/routes/group-releases.ts`), not its members' own releases. Their head and text are in `src/api/site-group.ts`, and the home page lists groups and repositories in one list, in `site-body.ts`. A group's logo (`logo` on `repository_groups`, a small data URL checked by `isGroupLogo`) rides in its release payload, and the public API serves it at its own address (`groupLogoHref`, with a sandboxing CSP, since it may be an SVG) rather than inside the directory or group responses; without one, cards show `DEFAULT_GROUP_LOGO`. `groups` is reserved as a repository owner (`paths.ts`): GitHub has no such account. A group's card and page are a repository's (`ResultCard.tsx`, and the same `flightFrom`/`flightTo` marks), so they open and return with the same transitions; keep the two alike.
- **Public benchmarks** (Harbor registry datasets such as Terminal-Bench, the app's Public Benchmarks) release on their own line (`benchmark_id`, `src/db/release-lines.ts`, `src/api/routes/benchmark-releases.ts`). Their payload is a repository's, marked `benchmark`, so selfbench.dev shows them with the repository card and page, at `/evals/<org>/<name>` by registry name, each workspace's run a line of it. `resultsName` (`src/public/paths.ts`) is a line's address name (`owner/name` or `evals/org/name`): build every address and key from it, never from `repository.fullName`, since a benchmark and a repository can share a name.
- **Titles live in one place.** The site sets the same titles as the server (`useTitle` with a `DIRECTORY_VIEWS` title or `repositoryTitle`), so change them in `seo.ts` only.
- **A new page needs all of these,** or search engines get a 404, a generic head or an empty page:
  1. its status in `site-pages.ts`
  2. its own title, description and canonical address in `site-head.ts`
  3. its text in `site-body.ts`
  4. an entry in the sitemap (`sitemapOf`)
  5. `useTitle` with the same title

  If its first render reads the public API, carry that response with `pageData`, as the home and repository pages do.
- **Caching keeps every page within about 15 seconds of a release.**
  - Pages, the sitemap and the public API send `public, max-age=0, s-maxage=10`: `PAGE_CACHE` in `results-site.ts`, `CACHED` in `routes/public-releases.ts`.
  - The CDN keeps them 10 seconds and, because of `s-maxage`, never hands out an expired copy. Browsers check every time, which is a bodyless `304` while the `ETag` matches.
  - Don't drop `s-maxage` or add `stale-while-revalidate`. Without `s-maxage`, Cloud CDN hands an expired copy, possibly hours old, to the first request after its lifetime. `stale-while-revalidate` caps outage serving too.
  - Don't lengthen these lifetimes unless releases also clear the CDN.
  - Files whose address changes with their content may be cached long: hashed scripts, and link preview images, which carry the release id.
  - A release's task list, task files and downloads never change, but must go within a minute of a withdrawal, so they are kept a minute (`TASK_DATA` in `routes/public-tasks.ts`). A new release has new addresses, so this delays nothing.
  - IndexNow waits past the page lifetime before notifying.
- **Descriptions aim for 160 characters or fewer,** the most search results show and the most Bing accepts without a warning.
  - A generated one (`repositoryDescription`) drops whole sentences past 160 but always keeps its opening question. In an edge case, such as a very long repository name, it may run over. That's fine: search results just cut it off.
  - A hand-written one should fit.
- **Some copy states how SelfBench works:** `HOME_TITLE`, `HOME_DESCRIPTION`, `HOME_HEADING`, the benchmarks view in `DIRECTORY_VIEWS`, and the Dataset's `measurementTechnique` in `site-head.ts`. Update them if the product changes, such as how tasks are built or scored.
- **Addresses are what search engines know a page by.** Don't change a page's address, or the canonical rules (a repository's own casing; a publisher's default line shares the repository's address), without a redirect from the old one.
- **Published tasks stay out of search and training crawls.** A publisher can publish a release's tasks (the Public Results page's Publish Tasks; `tasksPublished` in the payload), on a repository's, a public benchmark's, or a group's release alike: every line builds through `buildRequested` (`release-line.ts`), its page shows them with `ReleaseSections` and `ReleaseViewers`, and `releasedTrials` finds a trial in the line's runs (a group's own, then each member's). A group's tasks name their member (`repository`). The site lists them and opens each in a viewer (`?task=` on the repository page, which keeps the page's canonical address), and anyone can download them. With Publish Results by Task as well (`trialsPublished`), the task list carries each setting's pass or fail, the page draws them as a grid, and each box opens that trial's grading (the verifier's checks and test output) and redacted transcript (`?trace=&setting=`, served at `/tasks/<task>/trials/<setting id>` from the run the release recorded); never the rest of its Harbor log, its artifacts, or its error. But the tasks are a benchmark: their data, all under `/api/public/releases/<id>/tasks`, answers `noindex`, and robots.txt disallows that path, ahead of its `Allow: /`, since many crawlers take the first rule that matches. The page text only says the tasks are there. Keep it that way. Agents under evaluation cannot reach the site at all: their network allows only the model provider's hosts.
- **Only prod is indexed.** Only where `SELFBENCH_RESULTS_SITE_INDEX` is `true`, as in prod, does the site serve a sitemap and the IndexNow key, and send notifications. Everywhere else it answers `noindex`. Keep new search features behind the same switch.
- **The IndexNow key is public by design.** `INDEXNOW_KEY` is served at `/<key>.txt` for engines to check, so it lives in the code. Leave it unchanged, since engines re-verify a new one.
- **Tests cover each piece:** `tests/results-site*.test.ts`, `site-head`, `site-body`, `page-data`, `indexnow` and `site-icons`. Update them with the change.

## Site Icons

- The app and selfbench.dev share one set of icons in `frontend/public/`, the static folder of both builds, served from the site root:
  - `dari-logo.svg`: the mark, and the SVG tab icon.
  - `favicon.ico`: the mark at 48, 32 and 16px, for tabs and search results.
  - `icon-192.png`: the mark with a white ring (a 32-unit white stroke on its circle), on transparency.
  - `apple-touch-icon.png`: the ringed mark on a black square, 180px, for phone home screens.
- Keep `favicon.ico` and `apple-touch-icon.png` at the root under those names: browsers and crawlers request those paths without reading the page.
- Both `index.html` files link the same icons, and the app serves each one without sign-in (`ICONS` in `src/api/http.ts`). `tests/site-icons.test.ts` checks both, so a new icon needs all three.

## Model Gateways

- Gateway metadata, model listings, pricing, and provider transports live in `@mupt-ai/dari-gateway`. `src/gateway/registry.ts` shares its browser-safe `/models` registry with the server's live catalog. Add new providers in the SDK, then update SelfBench's vendor labels and any Harbor adapter needed to pass the gateway's key variable to Pi.
- `src/gateway/mount.ts` uses `serveNode` from `@mupt-ai/dari-gateway/node` for both API and standalone mounts. `createGateway(selfBenchOptions(deps))` returns the Fetch handler (`gateway.fetch`); `resolveGrant({ token })` verifies trial keys, `credential` reads the vault, and `onUsage` attributes spend.
- Generation and evaluation share `src/gateway/catalog.ts`, `routing.ts`, and `link-routes.ts`. Keep these browser-safe. Only server processes load provider listings and prices through `live-catalog.ts`.
