/**
 * Loaders for the per-site scorecard pages at `/leaderboard/<slug>/`. Each
 * full SiteRun JSON is published from the private a14y-internal repo into
 * `src/data/runs/<slug>.json` by the `@a14y/research` publish command.
 *
 * **Bypass Vite's bundler.** The catalog has 240+ run files totalling 100+ MB
 * after trimming. Anything based on `import.meta.glob` (eager or lazy) pulls
 * all of them into Vite's module graph during the static build pass and
 * crashes Node's heap. Instead we read the files directly with `fs` at
 * render time — Vite never sees the JSON, the bundler stays small, and
 * each per-page render only holds its own SiteRun in memory.
 *
 * Types come from @a14y/core so the public site renders the exact
 * shape the CLI and extension produce.
 */
import type { SiteRun } from '@a14y/core';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compareScorecardVersions, getLatestAvailableScorecard } from './research-data';

const RUNS_DIR = resolve(process.cwd(), 'src', 'data', 'runs');
const LEADERBOARD_DIR = resolve(process.cwd(), 'src', 'data', 'leaderboard');

const SLUGS: string[] = (() => {
  try {
    return readdirSync(RUNS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort();
  } catch {
    // Fresh checkouts before `pnpm --filter @a14y/research start publish`
    // has been run won't have a runs/ dir. Empty list lets the dynamic
    // route resolve to no params instead of throwing at build time.
    return [];
  }
})();

/**
 * Per-version SiteRun lookup. After TJ-583 publish runs, runs land at
 * `src/data/leaderboard/<version>/runs/<slug>.json` alongside the
 * legacy `src/data/runs/<slug>.json` (which mirrors the promoted
 * version for backwards-compat). Discovered at build time so the
 * directory is allowed to be absent on single-scorecard publishes.
 *
 * Sorted newest → oldest so the per-site scorecard selector renders
 * the latest version first, matching the leaderboard root convention.
 */
const VERSIONED_RUN_VERSIONS: string[] = (() => {
  if (!existsSync(LEADERBOARD_DIR)) return [];
  try {
    return readdirSync(LEADERBOARD_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((name) => existsSync(join(LEADERBOARD_DIR, name, 'runs')))
      .sort((a, b) => compareScorecardVersions(b, a));
  } catch {
    return [];
  }
})();

/**
 * Load the SiteRun for a slug. When `version` is provided, only
 * `leaderboard/<version>/runs/<slug>.json` is consulted — returning null
 * if that version does not have a run for the slug, rather than silently
 * returning another scorecard's run from legacy `runs/`. When `version`
 * is omitted, the legacy `runs/<slug>.json` is returned.
 */
export async function loadSiteRun(slug: string, version?: string): Promise<SiteRun | null> {
  if (version !== undefined) {
    if (!version) return null;
    const versioned = join(LEADERBOARD_DIR, version, 'runs', `${slug}.json`);
    if (!existsSync(versioned)) return null;
    const raw = readFileSync(versioned, 'utf8');
    return JSON.parse(raw) as SiteRun;
  }
  if (!SLUGS.includes(slug)) return null;
  const raw = readFileSync(join(RUNS_DIR, `${slug}.json`), 'utf8');
  return JSON.parse(raw) as SiteRun;
}

/**
 * Resolve the default SiteRun for a leaderboard slug using the same precedence
 * as `/leaderboard/[slug]/`: newest available scorecard first, then any older
 * versioned scorecard (newest first), then the legacy `runs/` fallback.
 */
export async function loadDefaultSiteRun(slug: string): Promise<SiteRun | null> {
  const latest = getLatestAvailableScorecard();
  if (latest) {
    const latestRun = await loadSiteRun(slug, latest);
    if (latestRun) return latestRun;
  }
  for (const version of VERSIONED_RUN_VERSIONS) {
    if (version === latest) continue;
    const versionRun = await loadSiteRun(slug, version);
    if (versionRun) return versionRun;
  }
  return loadSiteRun(slug);
}

/**
 * Scorecard versions for which a `leaderboard/<version>/runs/`
 * directory was published. Empty in single-scorecard mode. Callers use
 * this to know which selector options to render on per-site pages.
 */
export function listVersionedRunScorecards(): string[] {
  return [...VERSIONED_RUN_VERSIONS];
}

/**
 * Slugs that have a published SiteRun in `leaderboard/<version>/runs/`.
 * Returns an empty array if that version has no runs directory.
 */
export function listSiteRunSlugsForVersion(version: string): string[] {
  if (!version) return [];
  const dir = join(LEADERBOARD_DIR, version, 'runs');
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort();
  } catch {
    return [];
  }
}

export function listSiteRunSlugs(): string[] {
  return [...SLUGS];
}

/**
 * Extension-compatible thresholds (≥90 pass, ≥70 warn, else fail). Used to
 * color per-page score chips on the scorecard page so they match the same
 * green/yellow/red bands users see in the extension's results UI.
 */
export function scoreClass(score: number): 'pass' | 'warn' | 'fail' {
  if (score >= 90) return 'pass';
  if (score >= 70) return 'warn';
  return 'fail';
}

/**
 * Build the path to a per-site scorecard page, honoring BASE_URL so it
 * works both at the root and under a deploy-prefix.
 *
 * When `version` is provided and isn't the latest available scorecard,
 * a `?scorecard=<version>` query is appended so the per-site page lands
 * on the selected version (its swap script reads the param on load).
 * The latest version uses the bare path so the canonical URL stays
 * clean — same convention as the leaderboard root URL.
 */
export function siteRunUrl(slug: string, version?: string): string {
  const base = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '');
  const latest = getLatestAvailableScorecard();
  const carry = version && version !== latest;
  const query = carry ? `?scorecard=${encodeURIComponent(version)}` : '';
  return `${base}/leaderboard/${slug}/${query}`;
}
