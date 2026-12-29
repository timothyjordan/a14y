# TJ-2379 Implementation Plan: Fix a14y.dev SEO Indexing, Per-Page Lastmod, Redirects, and Crawl Budget

**Spec:** [2026-12-29-docs-seo-indexing-design.md](../specs/2026-12-29-docs-seo-indexing-design.md)
**Branch:** `fix/docs-seo-indexing`
**Issue:** `TJ-2379`

This plan splits implementation into three strictly non-overlapping parallel tracks plus a short integration and verification pass. No two tracks edit the same file.

---

## Track 1: Per-Page `lastmod`, `dateModified`, and CI Full Git History

**Exclusive file ownership:**
- Create `packages/apps/docs/src/lib/page-lastmod.ts`
- Create `packages/apps/docs/test/page-lastmod.test.ts`
- Edit `packages/apps/docs/src/integrations/discovery-files.ts`
- Edit `packages/apps/docs/src/layouts/BaseLayout.astro`
- Edit `packages/apps/docs/src/pages/privacy.astro`
- Edit `packages/apps/docs/src/pages/release-notes.astro`
- Edit `packages/apps/docs/test/discovery-files.property.test.ts`
- Edit `packages/apps/docs/test/discovery-files.adversarial.test.ts`
- Edit `.github/workflows/deploy-docs.yml`
- Edit `.github/workflows/ci.yml`
- Edit `.github/workflows/e2e-docs.yml`

**Tasks:**
1. Implement `packages/apps/docs/src/lib/page-lastmod.ts`:
   - Export a pure git-log parser (`parseGitLogDates(stdout: string): Map<string, string>`) and `maxIsoDate(dates: Array<string | null | undefined>): string | null` helper for deterministic unit testing.
   - Cache a single `git log --format="COMMIT %cs" --name-only` pass per process (resolved from repo root, with graceful fallback when git is unavailable or fails).
   - Export `getPageLastmod(routePath: string): string` implementing the complete route-to-date mapping in the spec (leaderboard runs `finishedAt`, leaderboard index `generatedAt`, scorecard manifests `releasedAt` / draft manifest + `draft-changes.json`, check docs `src/content/checks/<id>.md`, scoring docs, research case studies / bulk data / static articles, content-collection static pages, and fallback for any new static `.astro` page).
   - Export `getSkillLastmod(filePath: string): string` for `.well-known/agent-skills/index.json` `updated` field so it stays deterministic without using `new Date()`.
2. Update `packages/apps/docs/src/integrations/discovery-files.ts`:
   - Replace blanket `const lastmodIso = new Date().toISOString().slice(0, 10)` with `getPageLastmod(p)` per route in `sitemap.xml` and `getSkillLastmod(...)` for the agent-skills index.
3. Update `packages/apps/docs/src/layouts/BaseLayout.astro`:
   - Replace `const dateModified = new Date().toISOString()` (L65) with `const dateModified = getPageLastmod(Astro.url.pathname)` (keep omitted when `isBaseline` is true).
4. Update `packages/apps/docs/src/pages/privacy.astro` and `src/pages/release-notes.astro`:
   - Replace `new Date().toISOString().slice(0, 10)` with `getPageLastmod('/privacy/')` and `getPageLastmod('/release-notes/')`.
5. Update `.github/workflows/deploy-docs.yml`, `.github/workflows/ci.yml`, and `.github/workflows/e2e-docs.yml`:
   - Add `with: { fetch-depth: 0 }` on every `actions/checkout@v4` step (all 4 checkout steps across the 3 files).
6. Add and update tests:
   - `packages/apps/docs/test/page-lastmod.test.ts`: test `parseGitLogDates`, `maxIsoDate`, fallback when git is unavailable, and real-repo assertions over `listSiteRoutes()` (every route yields valid `YYYY-MM-DD`, distinct dates exist across route categories, leaderboard slugs match `finishedAt`, published scorecards match `releasedAt`, `glossary` / `badge` / `scorecard-evals` reflect historical dates rather than today).
   - `packages/apps/docs/test/discovery-files.property.test.ts` and `discovery-files.adversarial.test.ts`: assert `sitemap.xml` contains multiple distinct `<lastmod>` dates (not a single blanket date) while preserving P3 and P4 idempotence.

**Track 1 local check:**
`npm test --workspace @a14y/docs -- test/page-lastmod.test.ts test/discovery-files.property.test.ts test/discovery-files.adversarial.test.ts test/baseline-build.test.ts`

---

## Track 2: Worker HTTP 301/302 Redirects and `/scorecards/draft/*` Cleanup

**Exclusive file ownership:**
- Create `packages/apps/docs/scripts/build-worker-redirects.ts`
- Edit `packages/apps/docs/package.json`
- Edit `packages/apps/docs/tsconfig.worker.json`
- Edit `packages/apps/docs/src/worker.ts`
- Edit `packages/apps/docs/src/lib/worker-handler.ts`
- Edit `packages/apps/docs/astro.config.ts`
- Edit `packages/apps/docs/src/pages/scorecards/index.astro`
- Edit `packages/apps/docs/src/pages/scorecards/[version]/index.astro`
- Edit `packages/apps/docs/src/pages/scorecards/[version]/changes.astro`
- Edit `packages/apps/docs/src/pages/scorecards/[version]/checks/[id].astro`
- Edit `packages/apps/docs/src/integrations/markdown-mirrors.ts`
- Edit `packages/apps/docs/test/worker.test.ts`
- Edit `packages/apps/docs/test/markdown-mirrors.test.ts`

**Tasks:**
1. Create `packages/apps/docs/scripts/build-worker-redirects.ts`:
   - Combine `listResearchRedirects()` and `listRetiredDraftRedirects()` into sorted `PERMANENT_REDIRECTS` and read `getDraftScorecardVersion()` into `DRAFT_SCORECARD_VERSION`.
   - Emit `packages/apps/docs/src/generated/worker-redirects.ts` (creating `src/generated/` if absent).
2. Wire generation into `packages/apps/docs/package.json` and `tsconfig.worker.json`:
   - Add `"build:worker-redirects": "tsx scripts/build-worker-redirects.ts"`.
   - Run it in `prebuild`, `pretest`, and `pretypecheck:worker` (or inside `typecheck:worker`).
   - Add `"src/generated/worker-redirects.ts"` to `tsconfig.worker.json`'s `include`.
3. Update `packages/apps/docs/src/lib/worker-handler.ts` and `src/worker.ts`:
   - Add `WorkerRedirectConfig` (`permanentRedirects: Record<string, string>`, `draftScorecardVersion?: string`) as an optional third argument to `handleWorkerRequest` (defaulting to `{ permanentRedirects: {} }`).
   - Pass `{ permanentRedirects: PERMANENT_REDIRECTS, draftScorecardVersion: DRAFT_SCORECARD_VERSION }` from `src/worker.ts`.
   - Implement `302` redirect for `/scorecards/draft`, `/scorecards/draft/`, `/scorecards/draft/...`, `/scorecards/draft.md`, and `/scorecards/draft/...*.md` to the active `draftScorecardVersion` equivalent (preserving query string and using `canonicalOriginFor(url)`).
   - Keep existing direct `.md` handling for non-`/scorecards/draft` `.md` requests (including retired draft pointer stubs like `/scorecards/0.3.0-draft.md`).
   - Implement `301` redirect for non-`.md` requests matching `permanentRedirects` (matching both with and without trailing slash in a single hop, preserving query string and using `canonicalOriginFor(url)`).
4. Remove static redirect stubs and `/scorecards/draft/` static alias pages:
   - Remove `redirects` from `packages/apps/docs/astro.config.ts` (and unused imports `listResearchRedirects`, `listRetiredDraftRedirects`).
   - Remove `params: { version: 'draft' }` from `getStaticPaths` in `src/pages/scorecards/[version]/index.astro`, `changes.astro`, and `checks/[id].astro`.
5. Update internal links to use the concrete draft version:
   - `src/pages/scorecards/index.astro`: link to `/scorecards/${draft.version}/`.
   - `src/pages/scorecards/[version]/changes.astro`: link to `/scorecards/${draftVersion}/changes/` (import `getDraftScorecardVersion`).
   - `src/integrations/markdown-mirrors.ts`: update `renderShippedVersionsList()` and `renderFrozenChangesPage()` to emit `/scorecards/${draftVersion}/` and `/scorecards/${draftVersion}/changes/`.
6. Update and expand tests:
   - `packages/apps/docs/test/worker.test.ts`: test `301` permanent redirects (with and without trailing slash, query preservation, staging/localhost origin, `HEAD`), `302` `/scorecards/draft/*` redirects (index, no slash, changes, checks, `.md`), retired `.md` pointer stubs still returning `200` with canonical `Link`, and the real generated redirect map via `worker.fetch`.
   - `packages/apps/docs/test/markdown-mirrors.test.ts`: update draft link assertions to expect `/scorecards/${getDraftScorecardVersion()}/` and `/scorecards/${getDraftScorecardVersion()}/changes/`.

**Track 2 local check:**
`npm run typecheck:worker --workspace @a14y/docs && npm test --workspace @a14y/docs -- test/worker.test.ts test/markdown-mirrors.test.ts test/research-redirects.test.ts test/retired-draft-links.test.ts test/baseline-build.test.ts`

---

## Track 3: Parameter URL Crawl-Budget Cleanup

**Exclusive file ownership:**
- Edit `packages/apps/docs/src/components/research/LeaderboardTable.astro`
- Edit `packages/apps/docs/src/pages/leaderboard/[slug]/index.astro`
- Edit `packages/apps/docs/test/leaderboard-card-embed.test.ts`
- Edit `packages/apps/docs/test/leaderboard-link.test.ts`
- Edit `packages/apps/docs/test/site-report-embed.test.ts`
- Edit `packages/apps/docs/e2e/leaderboard-metadata.spec.ts`

**Tasks:**
1. Update `packages/apps/docs/src/components/research/LeaderboardTable.astro`:
   - Add `rel="nofollow"` to `<a class="lb-badge-link">`.
   - Change `.col-name a` `href` from `siteRunUrl(entry.slug, scorecardVersion)` to `siteRunUrl(entry.slug)` (clean canonical `/leaderboard/<slug>/` with no `?scorecard=` query param), keeping `data-href={siteRunUrl(entry.slug, scorecardVersion)}` on `<tr class="lb-row">`.
   - Update the inline row-click script so that clicking a `.col-name a` link when its enclosing `tr.lb-row` has a `data-href` different from the anchor's `href` prevents default navigation and navigates to `data-href` (respecting `metaKey`/`ctrlKey`/`shiftKey`/middle-click). Clicking `.lb-fail-id` or `.lb-badge-link` continues to follow its own `href` natively.
2. Update `packages/apps/docs/src/pages/leaderboard/[slug]/index.astro`:
   - Add `rel="nofollow"` to `<a class="embed-badge-cta">`.
3. Update unit and E2E tests:
   - `test/leaderboard-card-embed.test.ts`: assert `.lb-badge-link` includes `rel="nofollow"`.
   - `test/leaderboard-link.test.ts`: add a test rendering `LeaderboardTable` with a non-latest `scorecardVersion` (`0.2.0`) confirming `<a href="/leaderboard/<slug>/">` has no `?scorecard=` while `data-href` retains `?scorecard=0.2.0`.
   - `test/site-report-embed.test.ts`: assert `.embed-badge-cta` includes `rel="nofollow"`.
   - `e2e/leaderboard-metadata.spec.ts`: add E2E tests verifying `/leaderboard/` HTML contains zero `<a href="...scorecard=...">`, all `/badge/?` links carry `rel="nofollow"` on `/leaderboard/` and a per-site page, and switching `/leaderboard/` to `v0.2.0` and clicking a site link still lands on `?scorecard=0.2.0`.

**Track 3 local check:**
`npm test --workspace @a14y/docs -- test/leaderboard-link.test.ts test/leaderboard-card-embed.test.ts test/site-report-embed.test.ts test/leaderboard-badge-url.test.ts`

---

## Integration and Final Verification Pass (After Tracks 1 to 3 Complete)

1. **Cross-track hook (`markdown-mirrors.ts`):**
   - Update `packages/apps/docs/src/integrations/markdown-mirrors.ts` so `last_updated` frontmatter uses `getPageLastmod(canonicalPath)` from Track 1's `src/lib/page-lastmod.ts` instead of `new Date().toISOString()`.
2. **Full verification:**
   - `npm run build --workspace @a14y/core`
   - `npm run typecheck:worker --workspace @a14y/docs`
   - `npm test`
   - `npm run build --workspace @a14y/docs`
   - Inspect built artifacts in `packages/apps/docs/dist/`:
     - `dist/sitemap.xml` has varied historical `<lastmod>` dates matching real modification history.
     - `dist/scorecards/draft/` does not exist.
     - `dist/research/turso/index.html` and `dist/scorecards/0.3.0-draft/index.html` do not exist.
     - `dist/scorecards/0.3.0-draft.md` still exists.
     - Zero `<a href` occurrences of `/scorecards/draft/` or `?scorecard=` in built HTML.
   - `npm run test:e2e --workspace @a14y/docs`
   - `npm run docs:check`
3. **Commit and PR:**
   - Stage only planned files (keep the pre-existing unstaged root `package.json` `packageManager` diff untouched unless the user instructs otherwise).
   - Push `fix/docs-seo-indexing`, open PR referencing `TJ-2379`, and monitor CI and roborev until green.
