import {
  getLeaderboard,
  getResearchDataFor,
  listAvailableScorecards,
  type LeaderboardEntry,
} from '../../src/lib/research-data';
import {
  listSiteRunSlugs,
  listSiteRunSlugsForVersion,
  listVersionedRunScorecards,
} from '../../src/lib/site-run';

/**
 * Independent test oracle for the set of published leaderboard entries and
 * slugs across all available scorecards and legacy `research.json` / `runs/`.
 *
 * Built strictly from the public data loaders (never from `site-routes.ts`),
 * mirroring the union in `pages/leaderboard/[slug]/index.astro`'s
 * `getStaticPaths`.
 */
export function computeExpectedLeaderboardState(): {
  publishedRuns: Set<string>;
  entries: LeaderboardEntry[];
  knownSlugs: Set<string>;
  expectedSlugs: string[];
} {
  const publishedRuns = new Set(listSiteRunSlugs());
  for (const version of listVersionedRunScorecards()) {
    for (const slug of listSiteRunSlugsForVersion(version)) {
      publishedRuns.add(slug);
    }
  }

  const entriesBySlug = new Map<string, LeaderboardEntry>();
  for (const version of listAvailableScorecards()) {
    for (const entry of getResearchDataFor(version).sites) {
      if (!entriesBySlug.has(entry.slug)) entriesBySlug.set(entry.slug, entry);
    }
  }
  for (const entry of getLeaderboard()) {
    if (!entriesBySlug.has(entry.slug)) entriesBySlug.set(entry.slug, entry);
  }

  const entries = Array.from(entriesBySlug.values());
  const knownSlugs = new Set(entries.map((e) => e.slug));
  const expectedSlugs = entries
    .filter((e) => publishedRuns.has(e.slug))
    .map((e) => e.slug);

  return { publishedRuns, entries, knownSlugs, expectedSlugs };
}
