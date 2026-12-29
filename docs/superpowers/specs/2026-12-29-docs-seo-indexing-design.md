# TJ-2379 Design Spec: Fix a14y.dev SEO Indexing, Per-Page Lastmod, Redirects, and Crawl Budget

## Goal

Resolve four technical SEO issues identified in Google Search Console for `a14y.dev` (`packages/apps/docs/`) while preserving `a14y.dev`'s `100 / 100` self-audit score under Scorecard `v0.3.0`:

1. Eliminate the canonical conflict on `/scorecards/0.4.0-draft/` caused by the unannounced `/scorecards/draft/*` static alias pages and internal links pointing to `/scorecards/draft/`.
2. Replace blanket build-day `<lastmod>` dates in `sitemap.xml` (and matching JSON-LD `dateModified` / visible "last updated" stamps) with accurate retroactive and ongoing per-page modification dates.
3. Stop emitting 1,000+ crawlable parameter URLs (`/badge/?s=...` and `/leaderboard/<slug>/?scorecard=0.2.0`) in static HTML so Googlebot stops burning crawl budget on parameterized duplicates.
4. Upgrade Astro's ~376 static HTML meta-refresh redirect stubs (`listResearchRedirects()` and `listRetiredDraftRedirects()`) to real Worker-level HTTP `301` redirects, and serve `/scorecards/draft/*` via Worker-level HTTP `302` redirects.

## Constraints and Invariants

- **a14y self-scorecard parity (`v0.3.0`):**
  - `discovery.no-duplicate-content` fails if any two crawled URLs collapse to the same canonical URL. No internal link on the site may point to `/scorecards/draft/*`, so `a14y`'s site-mode crawler never fetches an alias alongside `/scorecards/0.4.0-draft/*`.
  - `discovery.indexed` requires every crawled HTML page to appear in at least one index (`sitemap.xml`, `sitemap.md`, or `llms.txt`).
  - `sitemap-xml.has-lastmod` (v1.1.0) requires every `<url>` in `sitemap.xml` to carry a valid W3C Datetime (`YYYY-MM-DD`).
  - `html.json-ld.date-modified` (v1.1.0) requires a valid ISO 8601 Date or DateTime (`YYYY-MM-DD` is valid).
  - `http.no-noindex-noai` checks `x-robots-tag` HTTP headers; we must not emit `x-robots-tag: noindex`.
  - `robots-txt.*` and `bot-policy.*` checks plus existing docs tests (`test/discovery-files.property.test.ts`, `e2e/discovery-files.spec.ts`) require `robots.txt` to remain `Disallow:`-free.
- **`A14Y_BASELINE=1` builds:** Continue skipping `discoveryFilesIntegration()` and `markdownMirrorsIntegration()` in `astro.config.ts` and omitting JSON-LD in `BaseLayout.astro`.
- **Idempotence:** `discoveryFilesIntegration()` must produce byte-identical output across repeated runs on the same checkout (`test/discovery-files.property.test.ts` P4).
- **CI full git history:** Git-derived modification dates require `fetch-depth: 0` in `.github/workflows/deploy-docs.yml`, `.github/workflows/ci.yml`, and `.github/workflows/e2e-docs.yml` (user-approved).
- **Keep `amd` and `mckinsey` as HTTP 404:** Both are intentionally excluded (`excludeFromLeaderboard: true`, 0 crawled pages due to anti-bot blocks) and must remain 404 with no redirect.

---

## Design

### 1. Per-Page `lastmod` and `dateModified`

Add a shared build-time resolver at `packages/apps/docs/src/lib/page-lastmod.ts` that maps any canonical route path from `listSiteRoutes()` to a deterministic `YYYY-MM-DD` date.

#### Git commit date index (single pass)

Instead of spawning `git log` once per route (~500 subprocesses), run a single command once per process and cache the result in memory:

```sh
git log --format="COMMIT %cs" --name-only
```

Walking the output top to bottom records the first (most recent) commit date for each repo-relative file path in a `Map<string, string>`. On this 237-commit repository the single pass completes in ~20 ms and avoids any bulk-refactor distortion (git dates on `packages/apps/docs/src/pages/` and `src/content/` span `2026-04-23` to `2026-12-13` cleanly).

If git is unavailable (for example, an exported tarball without `.git`), fall back cleanly to data timestamps (`finishedAt`, `releasedAt`, `generatedAt`, static publish dates) and `fs.statSync(file).mtime` for source files, and finally the latest published scorecard release date so a build outside git never fails or emits invalid dates.

#### Route-to-date mapping

Each route uses the maximum (`max`) of its direct content and data dependency dates. Shared layout files (`BaseLayout.astro`, `global.css`) are intentionally excluded so global chrome tweaks do not falsely bump every page's `lastmod`.

| Route pattern | Date sources (take latest `YYYY-MM-DD`) |
|---|---|
| `/leaderboard/<slug>/` | `finishedAt.slice(0, 10)` from `loadDefaultSiteRun(slug)` (falls back to `siteRun.finishedAt` across versioned/legacy runs) |
| `/leaderboard/` | `generatedAt` across `src/data/leaderboard/*.json` and `src/data/research.json`, plus git date of `src/pages/leaderboard.astro` |
| `/scorecards/<published>/` | `card.releasedAt` (frozen manifest) |
| `/scorecards/<draft>/` | `max` of git dates for `packages/core/src/scorecard/draft.ts` and `packages/core/src/scorecard/draft-changes.json` |
| `/scorecards/<published>/changes/` | `card.releasedAt` (frozen page) |
| `/scorecards/<draft>/changes/` | `max` of git dates for `draft.ts`, `draft-changes.json`, and latest `attribution.mergedAt` in `draft-changes.json` |
| `/scorecards/<version>/checks/<id>/` | git date of `src/content/checks/<id>.md` (falls back to manifest release/draft date) |
| `/scorecards/scoring/` | `max` of git dates for `src/pages/scorecards/scoring/index.astro` and all `src/content/scoring/*.md` |
| `/scorecards/scoring/<id>/` | git date of `src/content/scoring/<id>.md` |
| `/research/scorecard-evals/` | `max` of `caseStudy.publishedAt`, git date of `src/pages/research/scorecard-evals.astro`, and git date of its `case-study.json` |
| `/research/web/` | `max` of default bulk dataset `generatedAt` and git date of `src/pages/research/web.astro` |
| `/research/<article>/` | `max` of fixed publish constant in `research-meta.ts` (when present) and git date of `src/pages/research/<article>.astro` |
| `/research/` | `max` of all `/research/<slug>/` dates and git date of `src/pages/research/index.astro` |
| `/glossary/` | `max` of git dates for `src/pages/glossary.astro` and `src/content/pages/glossary.md` |
| `/privacy/` | `max` of git dates for `src/pages/privacy.astro`, `privacy-intro.md`, and `privacy-tail.md` |
| `/release-notes/` | `max` of git dates for `src/pages/release-notes.astro` and `src/content/pages/release-notes.md` |
| `/scorecards/` | `max` of git dates for `src/pages/scorecards/index.astro`, `scorecards-intro.md`, `scorecards-tail.md`, and latest published `releasedAt` |
| `/press/` | `max` of git dates for `src/pages/press.astro`, `press-product-onepager.md`, `press-cli-output.txt`, and `research.json` `generatedAt` |
| `/` | `max` of git date for `src/pages/index.astro`, latest published `releasedAt`, and default bulk dataset `generatedAt` |
| `/spec/` | `max` of git date for `src/pages/spec.astro` and latest published `releasedAt` |
| `/badge/` | git date of `src/pages/badge.astro` |
| `/badge/how-to-embed/` | git date of `src/pages/badge/how-to-embed.astro` |
| `/chrome-extension/` | git date of `src/pages/chrome-extension.astro` (keeps `discoveryFilesIntegration()` offline-safe and idempotent; does not make network calls during `astro:config:setup`) |
| Any future static page `src/pages/<p>.astro` | git date of its `.astro` file |

#### Consumers updated

- `packages/apps/docs/src/integrations/discovery-files.ts`: emit per-URL `<lastmod>${getPageLastmod(p)}</lastmod>` in `sitemap.xml` (and derive `.well-known/agent-skills/index.json` `updated` from the skill file's git date rather than `new Date()`).
- `packages/apps/docs/src/layouts/BaseLayout.astro`: set JSON-LD `dateModified` to `getPageLastmod(Astro.url.pathname)` instead of `new Date().toISOString()`.
- `packages/apps/docs/src/pages/privacy.astro` and `src/pages/release-notes.astro`: set visible `lastUpdated` from `getPageLastmod('/privacy/')` and `getPageLastmod('/release-notes/')`.
- `packages/apps/docs/src/integrations/markdown-mirrors.ts` (wired in integration step): set per-page `last_updated` frontmatter using `getPageLastmod(canonicalPath)`.
- `.github/workflows/{deploy-docs,ci,e2e-docs}.yml`: add `fetch-depth: 0` to every `actions/checkout@v4` step.

---

### 2. Worker HTTP 301/302 Redirects and `/scorecards/draft/*` Cleanup

#### Generated redirect manifest

Add `packages/apps/docs/scripts/build-worker-redirects.ts`, invoked in `prebuild`, `pretest`, and `typecheck:worker` in `packages/apps/docs/package.json`. It writes `packages/apps/docs/src/generated/worker-redirects.ts` (already covered by `.gitignore`'s `packages/apps/docs/src/generated/` rule) containing:

- `PERMANENT_REDIRECTS: Record<string, string>`: merged output of `listResearchRedirects()` (~324 entries) and `listRetiredDraftRedirects()` (54 entries), roughly 26 KB uncompressed (~4 KB gzipped).
- `DRAFT_SCORECARD_VERSION: string`: `getDraftScorecardVersion()` (currently `'0.4.0-draft'`).

`packages/apps/docs/src/worker.ts` imports these constants and passes them into `handleWorkerRequest(request, env, config)` so `worker-handler.ts` remains pure and unit-testable with either real or synthetic redirect maps.

#### Request handling in `packages/apps/docs/src/lib/worker-handler.ts`

For `GET` and `HEAD` requests (after `www.a14y.dev` -> `https://a14y.dev` 301):

1. **Direct `.md` files (existing retired-draft mirrors preserved):**
   - Requests for `/scorecards/draft.md` or `/scorecards/draft/...*.md` return `302` to `${canonicalOriginFor(url)}/scorecards/${draftScorecardVersion}${rest}${url.search}` (1 hop to the active draft mirror).
   - Other `.md` requests (including retired draft pointer stubs like `/scorecards/0.3.0-draft.md`) continue through the existing `.md` handler so they serve `200` markdown with `Link: <...>; rel="canonical"` pointing to the shipped stable release (preserving `test/retired-draft-links.test.ts` and `test/worker.test.ts`).
2. **Temporary `/scorecards/draft/*` alias redirects (`302`):**
   - Match `/scorecards/draft`, `/scorecards/draft/`, or `/scorecards/draft/<tail>` (with or without trailing slash).
   - Return `302` with `Location: ${canonicalOriginFor(url)}/scorecards/${draftScorecardVersion}/${normalizedTail}${url.search}` (ensuring trailing slash on non-`.md` targets so the redirect completes in 1 hop).
3. **Permanent redirects (`301`):**
   - Normalize lookup key to trailing-slashed form (`pathname.endsWith('/') ? pathname : `${pathname}/``).
   - If present in `permanentRedirects`, return `301` with `Location: ${canonicalOriginFor(url)}${target}${url.search}` (1 hop even when the incoming request omitted the trailing slash).
   - Applies to both `Accept: text/html` and `Accept: text/markdown` requests on non-`.md` URLs: an agent requesting `/scorecards/0.3.0-draft/` with `Accept: text/markdown` receives a single `301` to `/scorecards/0.3.0/`, which serves `0.3.0.md` directly.

#### Remove duplicate static stubs and fix internal draft links

- `packages/apps/docs/astro.config.ts`: remove the `redirects` block so Astro no longer writes ~376 static meta-refresh HTML stubs to `dist/`.
- `packages/apps/docs/src/pages/scorecards/[version]/index.astro`, `changes.astro`, and `checks/[id].astro`: stop pushing `params: { version: 'draft' }` in `getStaticPaths`.
- `packages/apps/docs/src/pages/scorecards/index.astro`: change the draft card `href` from `/scorecards/draft/` to `/scorecards/${draft.version}/`.
- `packages/apps/docs/src/pages/scorecards/[version]/changes.astro`: change the frozen-version links from `/scorecards/draft/changes/` to `/scorecards/${draftVersion}/changes/`.
- `packages/apps/docs/src/integrations/markdown-mirrors.ts`: update `renderShippedVersionsList()` and `renderFrozenChangesPage()` to link to `/scorecards/${draftVersion}/` and `/scorecards/${draftVersion}/changes/` instead of `/scorecards/draft/`. Update `test/markdown-mirrors.test.ts` accordingly.

---

### 3. Parameter URL Crawl-Budget Cleanup

#### Root cause

1. `LeaderboardTable.astro` emits `<a class="lb-badge-link" href="https://a14y.dev/badge/?s=...">` for every row across BOTH server-rendered scorecard panes (`0.3.0` and hidden `0.2.0`), producing ~646 crawlable `/badge/?s=...` links on `/leaderboard/` alone.
2. `pages/leaderboard/[slug]/index.astro` emits `<a class="embed-badge-cta" href="https://a14y.dev/badge/?s=...">` on all 324 per-site pages.
3. Inside the hidden `0.2.0` pane of `/leaderboard/`, `LeaderboardTable.astro` emits ~324 `<a href="/leaderboard/<slug>/?scorecard=0.2.0">` links directly in raw HTML.

#### Changes

- **`LeaderboardTable.astro`:**
  - Add `rel="nofollow"` to `<a class="lb-badge-link">`.
  - Render `<a href={siteRunUrl(entry.slug)}>` (clean canonical `/leaderboard/<slug>/`, no `?scorecard=` query string) in `.col-name` for all panes, while keeping `data-href={siteRunUrl(entry.slug, scorecardVersion)}` on `<tr class="lb-row">`.
  - Update the inline table click script so clicking the `.col-name` anchor inside a non-latest pane (where `row.dataset.href !== anchor.getAttribute('href')`) navigates to `row.dataset.href` (supporting modifier/middle clicks for new tabs). Humans switching `/leaderboard/` to `v0.2.0` still carry `?scorecard=0.2.0` to the per-site page, while crawlers see zero `?scorecard=` `<a href>` links in raw HTML.
- **`pages/leaderboard/[slug]/index.astro`:**
  - Add `rel="nofollow"` to `<a class="embed-badge-cta">`.
- **`robots.txt`:** Leave untouched (no `Disallow:` rules). Existing `<link rel="canonical">` tags on `/badge/` and `/leaderboard/<slug>/` will consolidate already-crawled parameter URLs on recrawl without violating `robots.txt` tests or blocking Googlebot from seeing canonicals.

---

## Black-Box Verification Criteria

1. **Per-page `lastmod` and `dateModified`:**
   - `sitemap.xml` has valid `YYYY-MM-DD` `<lastmod>` on every `<url>`, spanning multiple distinct historical dates (not a single build-day date).
   - Running `discoveryFilesIntegration()` twice yields byte-identical output.
   - Built HTML pages carry JSON-LD `dateModified` matching their `sitemap.xml` `<lastmod>` date (not `new Date()`).
   - `page-lastmod` falls back cleanly to valid `YYYY-MM-DD` dates when git metadata is unavailable.
2. **Worker redirects and `/scorecards/draft/*`:**
   - `handleWorkerRequest` returns `301` for `/research/<slug>/` and `/research/<slug>` -> `/leaderboard/<slug>/`, and for `/scorecards/0.3.0-draft/...` -> `/scorecards/0.3.0/...`, preserving query strings and host origin rules.
   - `handleWorkerRequest` returns `302` for `/scorecards/draft`, `/scorecards/draft/`, `/scorecards/draft/changes/`, `/scorecards/draft/checks/<id>/`, and `/scorecards/draft.md` -> active `0.4.0-draft` equivalents.
   - Direct `.md` requests for retired draft mirrors (`/scorecards/0.3.0-draft.md`) still return `200` markdown with canonical `Link` header pointing to `/scorecards/0.3.0/`.
   - Built `dist/` contains zero `dist/scorecards/draft/` files, zero `dist/research/<slug>/index.html` redirect stubs, and zero `dist/scorecards/0.3.0-draft/index.html` stubs.
   - Zero internal links in built HTML or markdown mirrors point to `/scorecards/draft/`.
3. **Parameter crawl-budget cleanup:**
   - `/leaderboard/` raw HTML contains zero `<a href>` links with `?scorecard=`.
   - Every `/badge/?` anchor on `/leaderboard/` and `/leaderboard/<slug>/` has `rel="nofollow"`.
   - Switching `/leaderboard/` to `v0.2.0` in Playwright and clicking a site link navigates to `/leaderboard/<slug>/?scorecard=0.2.0`.
   - `/robots.txt` remains `Disallow:`-free.
4. **Full suite green:**
   - `npm run build --workspace @a14y/core`
   - `npm run typecheck:worker --workspace @a14y/docs`
   - `npm test`
   - `npm run build --workspace @a14y/docs`
   - `npm run test:e2e --workspace @a14y/docs`
