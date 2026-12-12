/**
 * Loaders for the `/leaderboard/` page. Two data shapes coexist:
 *
 * - **Legacy single-scorecard** (always present): `src/data/research.json`,
 *   produced by `@a14y/research`'s pre-TJ-583 publish path. Used by
 *   pages that only render the promoted scorecard.
 * - **Multi-scorecard** (present once TJ-583 publish runs):
 *   `src/data/leaderboard/<version>.json` for each scorecard the
 *   internal pipeline ran, plus `src/data/leaderboard/latest.json` as
 *   an alias of the promoted version. The selector UI reads these and
 *   the legacy file is kept as a backwards-compat mirror of the
 *   promoted version.
 *
 * The static-build constraint: keep legacy import (`import researchData
 * from '~/data/research.json'`) for the always-present file so Vite can
 * inline it at build time, but use `fs` for the per-version files —
 * they may be absent on fresh checkouts and Vite would error on a
 * missing import.
 */
// Relative, not the `~` alias: this module is now pulled in by the
// discovery-files integration, and Vite resolves astro.config.ts before
// Astro's tsconfig path aliases are in play, so `~/…` fails there.
import researchData from '../data/research.json';
import { BADGE_BASE_URL, SCORECARDS } from '@a14y/core';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type SiteCategory =
  | 'docs-platform'
  | 'consumer'
  | 'dev-tool'
  | 'enterprise'
  | 'reference';

export type RunMode = 'page' | 'site';

export interface LeaderboardEntry {
  slug: string;
  name: string;
  url: string;
  category: SiteCategory;
  mode: RunMode;
  score: number;
  summary: {
    passed: number;
    failed: number;
    warned: number;
    errored: number;
    na: number;
    total: number;
    applicable: number;
  };
  topFailures: string[];
  scannedAt: string;
  /**
   * Score in the previous aggregate for the same scorecard version, when
   * one exists. Absent for sites new to the catalog and for the first
   * aggregate of a version, so absent means "nothing to compare against"
   * and must not be read as an unchanged score.
   */
  previousScore?: number;
  /** `generatedAt` of the aggregate `previousScore` came from. */
  previousScannedAt?: string;
}

/**
 * How a site's score moved since the previous scan.
 *
 * `null` means there is nothing to show: no prior aggregate contained this
 * site. That is deliberately distinct from a delta of 0, which means the
 * score was measured before and did not move. Collapsing the two would make
 * every newly added site read as flat.
 */
export interface ScoreDelta {
  delta: number;
  direction: 'up' | 'down' | 'flat';
  /** Signed, display-ready: "+7", "-12", "0". */
  label: string;
  previousScore: number;
  /** ISO timestamp of the comparison point, when the artifact carried one. */
  since?: string;
}

export function scoreDelta(entry: LeaderboardEntry): ScoreDelta | null {
  const prev = entry.previousScore;
  if (typeof prev !== 'number' || !Number.isFinite(prev)) return null;
  const delta = entry.score - prev;
  return {
    delta,
    direction: delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat',
    // Explicit sign on gains. A bare "7" next to a score column reads as a
    // second score at a glance; "+7" cannot.
    label: delta > 0 ? `+${delta}` : String(delta),
    previousScore: prev,
    since: entry.previousScannedAt,
  };
}

/** "22 Jun 2026", for the "since ..." caption. Falls back to the raw value. */
export function formatDeltaSince(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export interface CategoryStat {
  category: SiteCategory;
  n: number;
  meanScore: number;
  medianScore: number;
}

export interface ScoreHistogramBucket {
  from: number;
  to: number;
  label: string;
  n: number;
}

export interface CheckPassRate {
  checkId: string;
  name: string;
  group?: string;
  scope: 'site' | 'page';
  applicableSites: number;
  passingSites: number;
  passRate: number;
}

/**
 * Pinned per-scorecard scoring methodology. Mirrors `@a14y/core`'s
 * `ScoringMethodology` literal union. Optional because leaderboard
 * artifacts produced before TJ-559 lack the field.
 */
export type ScoringMethodology = 'flat-pool-v1' | 'per-check-mean-v1';

export interface ResearchData {
  scorecardVersion: string;
  scorecardReleasedAt: string;
  /** Pinned scoring methodology that produced these scores. Optional for legacy artifacts. */
  scoringMethodology?: ScoringMethodology;
  generatedAt: string;
  sites: LeaderboardEntry[];
  stats: {
    byCategory: CategoryStat[];
    scoreHistogram: ScoreHistogramBucket[];
    checkPassRates: CheckPassRate[];
  };
}

const data = researchData as ResearchData;

// Per-version leaderboard files live at `src/data/leaderboard/<version>.json`
// alongside an unversioned `latest.json` alias that mirrors the promoted
// version. Discovered at build time so the directory is allowed to be
// absent on fresh checkouts (the page degrades to single-scorecard mode).
const LEADERBOARD_DIR = resolve(process.cwd(), 'src', 'data', 'leaderboard');

interface VersionedLeaderboards {
  versions: string[];
  byVersion: Record<string, ResearchData>;
  /** Version that `latest.json` aliases (when the alias file is present). */
  promoted: string | null;
}

const VERSIONED: VersionedLeaderboards = (() => {
  // Best-effort: read every `<version>.json` (skipping the `latest.json`
  // alias) and the alias itself. We tolerate any single file being
  // malformed so a typo in one version's data doesn't take down the
  // whole site build — instead that version is silently dropped from
  // the selector.
  if (!existsSync(LEADERBOARD_DIR)) {
    return { versions: [], byVersion: {}, promoted: null };
  }
  let entries: string[];
  try {
    entries = readdirSync(LEADERBOARD_DIR);
  } catch {
    return { versions: [], byVersion: {}, promoted: null };
  }
  const byVersion: Record<string, ResearchData> = {};
  for (const f of entries) {
    if (!f.endsWith('.json')) continue;
    if (f === 'latest.json') continue;
    const version = f.slice(0, -'.json'.length);
    try {
      const raw = readFileSync(join(LEADERBOARD_DIR, f), 'utf8');
      const parsed = JSON.parse(raw) as ResearchData;
      // Skip leaderboards with no sites. The user-facing "latest" picker
      // is supposed to surface only versions with actual audit data —
      // a stub file (or an in-progress publish that wrote the leaderboard
      // before its runs/) shouldn't be selectable. Empty-leaderboard
      // versions are silently dropped from `versions`.
      if (Array.isArray(parsed.sites) && parsed.sites.length > 0) {
        byVersion[version] = parsed;
      }
    } catch {
      // Skip malformed file; the version is dropped from the selector.
    }
  }
  let promoted: string | null = null;
  if (entries.includes('latest.json')) {
    try {
      const raw = readFileSync(join(LEADERBOARD_DIR, 'latest.json'), 'utf8');
      promoted = (JSON.parse(raw) as ResearchData).scorecardVersion;
    } catch {
      promoted = null;
    }
  }
  // Sort newest → oldest. The UI defaults to the newest version with
  // data, and the selector lists versions in this order, so a user
  // hitting `/leaderboard/` lands on the most current scores by
  // default and the older versions read as "back in the day" rows
  // beneath. `compareScorecardVersions` handles semver semantics
  // (numeric major/minor/patch, pre-release < release).
  const versions = Object.keys(byVersion).sort((a, b) => compareScorecardVersions(b, a));
  return { versions, byVersion, promoted };
})();

/**
 * Compare two scorecard version strings using semver-ish rules:
 *   - major.minor.patch compared numerically (so 10.0.0 > 9.0.0).
 *   - within the same base, a pre-release suffix (e.g. `-draft`) sorts
 *     BELOW the corresponding release. So `0.3.0-draft` < `0.3.0`.
 *   - pre-releases at the same base are ordered alphabetically by suffix.
 *
 * Returns a negative number when a < b, 0 when equal, positive when a > b
 * — Array.prototype.sort contract.
 */
export function compareScorecardVersions(a: string, b: string): number {
  const parse = (v: string): { parts: number[]; pre: string } => {
    const dash = v.indexOf('-');
    const base = dash === -1 ? v : v.slice(0, dash);
    const pre = dash === -1 ? '' : v.slice(dash + 1);
    const parts = base.split('.').map((n) => {
      const x = parseInt(n, 10);
      return Number.isFinite(x) ? x : 0;
    });
    return { parts, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < len; i++) {
    const x = pa.parts[i] ?? 0;
    const y = pb.parts[i] ?? 0;
    if (x !== y) return x - y;
  }
  if (pa.pre === pb.pre) return 0;
  // Released > pre-release at the same base (`0.3.0` > `0.3.0-draft`).
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

/**
 * Returns the list of scorecard versions for which a per-version
 * leaderboard file is available, sorted newest → oldest by semver.
 * Empty in single-scorecard mode (no `leaderboard/` directory yet) —
 * pages should fall back to the legacy `getResearchData()` in that case.
 */
export function listAvailableScorecards(): string[] {
  return [...VERSIONED.versions];
}

/**
 * The newest scorecard version that has audit data on disk. Drives the
 * default selector position on `/leaderboard/` and the canonical URL
 * convention (bare path = latest; `?scorecard=<v>` for any older one).
 * Returns null when no per-version data is available yet — callers
 * should fall back to `getResearchData().scorecardVersion`.
 */
export function getLatestAvailableScorecard(): string | null {
  return VERSIONED.versions[0] ?? null;
}

/**
 * The scorecard version that `latest.json` aliases (set by the publish
 * step's `--promote` flag). Controls which version's data is mirrored
 * into the legacy `research.json` + `runs/` paths for the docs site's
 * pre-multi-scorecard consumers. Distinct from `getLatestAvailableScorecard()`,
 * which always returns the newest version present regardless of what
 * the operator promoted. Returns null when `latest.json` is absent.
 */
export function getPromotedScorecard(): string | null {
  return VERSIONED.promoted;
}

/**
 * Read a specific scorecard version's leaderboard. Throws if the
 * version isn't in `listAvailableScorecards()` — callers are expected
 * to gate on availability first.
 */
export function getResearchDataFor(version: string): ResearchData {
  const found = VERSIONED.byVersion[version];
  if (!found) {
    throw new Error(
      `No leaderboard data for scorecard "${version}". Known versions: ${VERSIONED.versions.join(', ') || '(none)'}`,
    );
  }
  return found;
}

export function getResearchData(): ResearchData {
  return data;
}

export function getLeaderboard(): LeaderboardEntry[] {
  return data.sites;
}

export function getCategoryStats(dataset: ResearchData = data): CategoryStat[] {
  return dataset.stats.byCategory;
}

export function getScoreHistogram(dataset: ResearchData = data): ScoreHistogramBucket[] {
  return dataset.stats.scoreHistogram;
}

/**
 * Returns the N hardest checks (lowest pass rate) where at least
 * `minApplicable` sites had the check applicable. The threshold filters
 * out checks that only one or two sites trigger, which would otherwise
 * dominate the bottom of the list.
 */
export function getHardestChecks(
  n = 12,
  minApplicable = 5,
  dataset: ResearchData = data,
): CheckPassRate[] {
  return dataset.stats.checkPassRates
    .filter((c) => c.applicableSites >= minApplicable)
    .slice(0, n);
}

export const CATEGORY_LABELS: Record<SiteCategory, string> = {
  'docs-platform': 'Docs platform',
  'dev-tool': 'Dev tool',
  enterprise: 'Enterprise SaaS',
  reference: 'Reference',
  consumer: 'Consumer',
};

/**
 * Bucket name used for color coding scores in the leaderboard.
 *  excellent ≥85, good ≥70, fair ≥50, poor <50.
 */
export function scoreBand(score: number): 'excellent' | 'good' | 'fair' | 'poor' {
  if (score >= 85) return 'excellent';
  if (score >= 70) return 'good';
  if (score >= 50) return 'fair';
  return 'poor';
}

/**
 * Build the badge embed URL for a leaderboard row. Mirrors @a14y/core's
 * `buildBadgeUrl()` query-key contract for the flattened LeaderboardEntry
 * shape (LeaderboardEntry hoists `score` to the top level instead of
 * nesting it under `summary`, so a SiteRun → URL helper doesn't fit).
 * Kept in sync by the `leaderboard-badge-url.test.ts` sync test.
 */
export function leaderboardEntryBadgeUrl(
  entry: LeaderboardEntry,
  scorecardVersion: string,
): string {
  const u = new URL('/badge/', BADGE_BASE_URL);
  const q = u.searchParams;
  q.set('s', String(entry.score));
  q.set('v', scorecardVersion);
  q.set('a', String(entry.summary.applicable));
  q.set('t', String(entry.summary.total));
  q.set('p', String(entry.summary.passed));
  q.set('f', String(entry.summary.failed));
  q.set('w', String(entry.summary.warned));
  q.set('e', String(entry.summary.errored));
  q.set('n', String(entry.summary.na));
  q.set('d', entry.scannedAt.slice(0, 10));
  q.set('m', entry.mode);
  q.set('u', entry.url);
  return u.toString();
}

/**
 * Map a scorecard version string to the version whose docs pages exist on
 * this site. When a `-draft` scorecard is cut into a frozen release (for
 * example `0.3.0-draft` -> `0.3.0`), historical leaderboard runs captured
 * under the draft still carry `0.3.0-draft` while the docs build only emits
 * pages for currently registered scorecards. Mapping retired drafts to their
 * frozen release keeps all leaderboard check links resolving to real pages.
 */
export function resolveDocsScorecardVersion(scorecardVersion: string): string {
  if (scorecardVersion in SCORECARDS) return scorecardVersion;
  if (scorecardVersion.endsWith('-draft')) {
    const released = scorecardVersion.slice(0, -'-draft'.length);
    if (released in SCORECARDS) return released;
  }
  return scorecardVersion;
}

/**
 * Build the docs URL for a scorecard check, e.g. "html.glossary-link" ->
 * "/scorecards/0.2.0/checks/html.glossary-link/". Honors the site's
 * BASE_URL so it works correctly when deployed under a non-root path, and
 * maps retired `-draft` versions to their frozen release so historical
 * leaderboard entries never link to 404s.
 */
export function checkDocsUrl(scorecardVersion: string, checkId: string): string {
  const base = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '');
  const resolved = resolveDocsScorecardVersion(scorecardVersion);
  return `${base}/scorecards/${resolved}/checks/${checkId}/`;
}

/**
 * Resolve the href for a check result card. Prefers `docsUrl` when present
 * on the check result, rewriting any retired `-draft` scorecard segment to
 * its frozen release, and falls back to `checkDocsUrl`.
 */
export function resolveCheckDocsHref(
  scorecardVersion: string,
  checkId: string,
  docsUrl?: string,
): string {
  if (docsUrl && docsUrl.length > 0) {
    return docsUrl.replace(
      /(\/scorecards\/)([^/]+-draft)(\/)/,
      (_match, prefix: string, version: string, suffix: string) =>
        `${prefix}${resolveDocsScorecardVersion(version)}${suffix}`,
    );
  }
  return checkDocsUrl(scorecardVersion, checkId);
}

/** Share of catalog sites where every site-level llms.txt check passed. */
export function getLlmsTxtAdoption(
  dataset: ResearchData = data,
): { passing: number; total: number; pct: number } {
  const llmsExists = dataset.stats.checkPassRates.find((c) => c.checkId === 'llms-txt.exists');
  if (!llmsExists) return { passing: 0, total: 0, pct: 0 };
  const pct =
    llmsExists.applicableSites === 0
      ? 0
      : Math.round((llmsExists.passingSites / llmsExists.applicableSites) * 100);
  return {
    passing: llmsExists.passingSites,
    total: llmsExists.applicableSites,
    pct,
  };
}

/** The check id that appears most often in any site's topFailures list across the catalog. */
export function getMostCommonTopFailure(
  dataset: ResearchData = data,
): { checkId: string; siteCount: number } | null {
  const counts = new Map<string, number>();
  for (const site of dataset.sites) {
    for (const id of site.topFailures) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  let best: { checkId: string; siteCount: number } | null = null;
  for (const [checkId, n] of counts) {
    if (!best || n > best.siteCount) best = { checkId, siteCount: n };
  }
  return best;
}
