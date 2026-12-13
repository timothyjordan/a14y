/**
 * Adversarial + property tests for `listLeaderboardSlugs`.
 *
 * Oracle source: `src/lib/site-routes.spec.md` (section "# listLeaderboardSlugs")
 * plus independent recomputation from the same data loaders the spec names
 * (`getLeaderboard`, `listSiteRunSlugs`) and the announced routes from
 * `listSiteRoutes`. The implementation body of `site-routes.ts` was never read
 * while writing these tests: every expectation is derived from the spec's
 * promises or recomputed independently, never from "what the code currently
 * does".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { listLeaderboardSlugs, listSiteRoutes } from '../src/lib/site-routes';
import type { LeaderboardEntry, ResearchData } from '../src/lib/research-data';
import { computeExpectedLeaderboardState } from './helpers/expected-leaderboard-slugs';

const {
  publishedRuns,
  entries: leaderboardEntries,
  knownSlugs,
  expectedSlugs,
} = computeExpectedLeaderboardState();

/** The `/leaderboard/<slug>/` paths `listSiteRoutes()` announces, slug-extracted. */
function announcedLeaderboardSlugs(): string[] {
  return listSiteRoutes()
    .filter((r) => r.startsWith('/leaderboard/') && r !== '/leaderboard/')
    .map((r) => r.slice('/leaderboard/'.length, -1));
}

describe('listLeaderboardSlugs shape', () => {
  it('returns a non-empty string[] (guards a vacuous test)', () => {
    const slugs = listLeaderboardSlugs();
    expect(Array.isArray(slugs)).toBe(true);
    expect(slugs.length).toBeGreaterThan(0);
    for (const slug of slugs) expect(typeof slug).toBe('string');
  });

  it('returns bare slugs: no slash, no /leaderboard/ prefix, no leading/trailing slash', () => {
    for (const slug of listLeaderboardSlugs()) {
      expect(slug).not.toContain('/');
      expect(slug.startsWith('/leaderboard/')).toBe(false);
      expect(slug.startsWith('/')).toBe(false);
      expect(slug.endsWith('/')).toBe(false);
      expect(slug.length).toBeGreaterThan(0);
    }
  });

  it('contains no duplicates', () => {
    const slugs = listLeaderboardSlugs();
    expect(new Set(slugs).size).toBe(slugs.length);
  });
});

describe('listLeaderboardSlugs published-run filter', () => {
  it('has published leaderboard runs to expect (guards a vacuous test)', () => {
    expect(expectedSlugs.length).toBeGreaterThan(0);
  });

  it('equals exactly the leaderboard entries whose site run is published (set-equality)', () => {
    // Recomputed independently from getLeaderboard() ∩ listSiteRunSlugs().
    // Anything extra advertises a URL that 404s; anything missing drops a live
    // per-site page.
    expect(new Set(listLeaderboardSlugs())).toEqual(new Set(expectedSlugs));
  });

  it('includes no slug for a leaderboard entry without a published run', () => {
    const unpublished = leaderboardEntries
      .filter((e) => !publishedRuns.has(e.slug))
      .map((e) => e.slug);
    const result = new Set(listLeaderboardSlugs());
    for (const slug of unpublished) {
      expect(result.has(slug)).toBe(false);
    }
  });

  it('every returned slug is a known leaderboard entry AND has a published run (reverse)', () => {
    // Reverse direction, so a slug source unrelated to getLeaderboard() (a raw
    // runs directory, a stale index) still has to satisfy both rules.
    for (const slug of listLeaderboardSlugs()) {
      expect(knownSlugs.has(slug), `${slug} is not a leaderboard entry`).toBe(true);
      expect(publishedRuns.has(slug), `${slug} has no published site run`).toBe(true);
    }
  });

  it('property: every element is bare, known, and published (exhaustive over the domain)', () => {
    // The returned slugs ARE the whole domain here, so an exhaustive check is
    // strictly stronger than random property sampling: the invariant must hold
    // for every element, with no counterexample.
    const invariant = (slug: string): boolean =>
      !slug.includes('/') &&
      !slug.startsWith('/') &&
      !slug.endsWith('/') &&
      knownSlugs.has(slug) &&
      publishedRuns.has(slug);
    const counterexamples = listLeaderboardSlugs().filter((slug) => !invariant(slug));
    expect(counterexamples).toEqual([]);
  });
});

describe('listLeaderboardSlugs one-to-one with announced leaderboard routes', () => {
  it('matches the /leaderboard/<slug>/ paths listSiteRoutes() emits, both directions', () => {
    const fromSlugs = new Set(
      listLeaderboardSlugs().map((slug) => `/leaderboard/${slug}/`),
    );
    const announced = new Set(
      listSiteRoutes().filter(
        (r) => r.startsWith('/leaderboard/') && r !== '/leaderboard/',
      ),
    );
    // Forward: every slug produces an announced route.
    expect(fromSlugs).toEqual(announced);
    // And the raw slug↔slug correspondence, symmetrically.
    expect(new Set(listLeaderboardSlugs())).toEqual(new Set(announcedLeaderboardSlugs()));
  });

  it('excludes the /leaderboard/ index (it is not a slug)', () => {
    const routes = listSiteRoutes();
    expect(routes).toContain('/leaderboard/');
    expect(listLeaderboardSlugs()).not.toContain('');
    expect(announcedLeaderboardSlugs()).not.toContain('');
  });
});

describe('listLeaderboardSlugs determinism', () => {
  it('returns a deeply-equal list on repeated calls', () => {
    expect(listLeaderboardSlugs()).toEqual(listLeaderboardSlugs());
  });

  it('is not corrupted by a caller mutating a previously returned array', () => {
    // If the result were a memoised, shared array, this mutation would leak
    // into the next caller.
    const before = [...listLeaderboardSlugs()];
    const handed = listLeaderboardSlugs();
    handed.push('tbp-mutation-sentinel');
    (handed as string[]).length = 0; // also try clearing it entirely
    const after = listLeaderboardSlugs();
    expect(after).not.toContain('tbp-mutation-sentinel');
    expect(after).toEqual(before);
  });
});

describe('listLeaderboardSlugs multi-scorecard fixture coverage', () => {
  afterEach(() => {
    vi.doUnmock('../src/lib/research-data');
    vi.doUnmock('../src/lib/site-run');
    vi.resetModules();
  });

  function stubEntry(slug: string): LeaderboardEntry {
    return {
      slug,
      name: slug,
      url: `https://${slug}.example.com`,
      category: 'dev-tool',
      mode: 'site',
      score: 50,
      summary: { passed: 1, failed: 1, warned: 0, errored: 0, na: 0, total: 2, applicable: 2 },
      topFailures: [],
      scannedAt: '2026-12-12T00:00:00.000Z',
    };
  }

  function stubDataset(version: string, slugs: string[]): ResearchData {
    return {
      scorecardVersion: version,
      scorecardReleasedAt: '2026-12-01',
      generatedAt: '2026-12-13T00:00:00.000Z',
      sites: slugs.map(stubEntry),
      stats: { byCategory: [], scoreHistogram: [], checkPassRates: [] },
    };
  }

  it('includes a site published only in an older scorecard in routes and redirects, and excludes unpublished sites', async () => {
    const datasets: Record<string, ResearchData> = {
      '0.3.0': stubDataset('0.3.0', ['promoted-site']),
      '0.2.0': stubDataset('0.2.0', ['promoted-site', 'older-only-site', 'unpublished-site']),
    };
    const runsByVersion: Record<string, string[]> = {
      '0.3.0': ['promoted-site'],
      '0.2.0': ['promoted-site', 'older-only-site'],
    };

    vi.resetModules();
    vi.doMock('../src/lib/research-data', () => ({
      getLeaderboard: () => datasets['0.3.0']!.sites,
      listAvailableScorecards: () => ['0.3.0', '0.2.0'],
      getResearchDataFor: (v: string) => datasets[v]!,
    }));
    vi.doMock('../src/lib/site-run', () => ({
      listSiteRunSlugs: () => runsByVersion['0.3.0']!,
      listVersionedRunScorecards: () => ['0.3.0', '0.2.0'],
      listSiteRunSlugsForVersion: (v: string) => runsByVersion[v] ?? [],
    }));

    const fresh = await import('../src/lib/site-routes');
    const slugs = fresh.listLeaderboardSlugs();
    const routes = new Set(fresh.listSiteRoutes());
    const redirects = fresh.listResearchRedirects();

    expect(slugs).toEqual(['promoted-site', 'older-only-site']);
    expect(routes.has('/leaderboard/promoted-site/')).toBe(true);
    expect(routes.has('/leaderboard/older-only-site/')).toBe(true);
    expect(routes.has('/leaderboard/unpublished-site/')).toBe(false);
    expect(redirects['/research/older-only-site/']).toBe('/leaderboard/older-only-site/');
    expect(redirects['/research/unpublished-site/']).toBeUndefined();
  });
});

describe('listLeaderboardSlugs throws when no run resolves as published', () => {
  afterEach(() => {
    vi.doUnmock('../src/lib/site-run');
    vi.resetModules();
  });

  it('throws when the leaderboard has entries but no site run is published', async () => {
    // Spec: "Throw when the leaderboard has entries but no site run resolves as
    // published ... Returning an empty list would silently drop every per-site
    // page." Simulated by mocking the runs loader to report nothing published
    // while getLeaderboard() (real, non-empty) still has entries. No
    // implementation source was read to construct this; the mock targets the
    // public loader the spec references.
    expect(leaderboardEntries.length).toBeGreaterThan(0); // precondition for the throw
    vi.resetModules();
    vi.doMock('../src/lib/site-run', () => ({
      listSiteRunSlugs: () => [],
      listVersionedRunScorecards: () => [],
      listSiteRunSlugsForVersion: () => [],
    }));
    const fresh = await import('../src/lib/site-routes');
    expect(() => fresh.listLeaderboardSlugs()).toThrow();
  });
});
