import { describe, expect, it } from 'vitest';
import {
  compareScorecardVersions,
  getCategoryStats,
  getHardestChecks,
  getLatestAvailableScorecard,
  getLlmsTxtAdoption,
  getMostCommonTopFailure,
  getPromotedScorecard,
  getResearchData,
  getResearchDataFor,
  getScoreHistogram,
  listAvailableScorecards,
  type ResearchData,
} from '../src/lib/research-data';
import {
  listSiteRunSlugs,
  listSiteRunSlugsForVersion,
  listVersionedRunScorecards,
  loadDefaultSiteRun,
  loadSiteRun,
  siteRunUrl,
} from '../src/lib/site-run';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const LEADERBOARD_DIR = resolve(process.cwd(), 'src', 'data', 'leaderboard');
const HAS_MULTI = existsSync(LEADERBOARD_DIR);

// The /leaderboard/ page must work both before and after the TJ-583
// publish step has populated `src/data/leaderboard/`. The tests below
// assert the graceful-degrade contract when that directory is absent,
// and (when it IS present) assert the multi-scorecard contract.
describe('multi-scorecard loaders — graceful degrade', () => {
  it('listAvailableScorecards returns empty array when no leaderboard/ dir is published yet', () => {
    if (HAS_MULTI) return; // Skip when fixtures exist (multi-mode test below covers this case).
    expect(listAvailableScorecards()).toEqual([]);
  });

  it('getLatestAvailableScorecard returns null when no per-version data is on disk', () => {
    if (HAS_MULTI) return;
    expect(getLatestAvailableScorecard()).toBeNull();
  });

  it('getPromotedScorecard returns null when latest.json is absent', () => {
    if (HAS_MULTI) return;
    expect(getPromotedScorecard()).toBeNull();
  });

  it('getResearchDataFor throws a descriptive error for any version in single-scorecard mode', () => {
    if (HAS_MULTI) return;
    expect(() => getResearchDataFor('0.2.0')).toThrow(/No leaderboard data/i);
  });

  it('getResearchData still returns the legacy research.json shape unchanged', () => {
    const r = getResearchData();
    expect(typeof r.scorecardVersion).toBe('string');
    expect(Array.isArray(r.sites)).toBe(true);
  });

  it('listVersionedRunScorecards returns empty array in single-scorecard mode', () => {
    if (HAS_MULTI) return;
    expect(listVersionedRunScorecards()).toEqual([]);
  });

  it('siteRunUrl(slug) returns the bare per-site path in any mode', () => {
    expect(siteRunUrl('posthog')).toMatch(/\/leaderboard\/posthog\/$/);
  });

  it('siteRunUrl(slug, version) appends ?scorecard= in single-scorecard mode (no latest known)', () => {
    if (HAS_MULTI) return;
    // With no per-version data on disk, `latest` is null and every
    // explicit version arg is treated as non-latest, producing a query.
    expect(siteRunUrl('posthog', '0.2.0')).toMatch(/\?scorecard=0\.2\.0$/);
  });
});

describe('compareScorecardVersions', () => {
  it('orders major.minor.patch numerically (not lexicographically)', () => {
    expect(compareScorecardVersions('0.2.0', '0.10.0')).toBeLessThan(0);
    expect(compareScorecardVersions('9.0.0', '10.0.0')).toBeLessThan(0);
    expect(compareScorecardVersions('1.0.0', '1.0.0')).toBe(0);
  });

  it('treats pre-release as LOWER than the corresponding release at the same base', () => {
    // Semver convention: `0.3.0-draft` is older than `0.3.0`.
    expect(compareScorecardVersions('0.3.0-draft', '0.3.0')).toBeLessThan(0);
    expect(compareScorecardVersions('0.3.0', '0.3.0-draft')).toBeGreaterThan(0);
  });

  it('orders different bases by base, ignoring whether either has a pre-release', () => {
    // `0.3.0-draft` is newer than `0.2.0` even though one is pre-release —
    // the base 0.3.0 > 0.2.0 wins.
    expect(compareScorecardVersions('0.2.0', '0.3.0-draft')).toBeLessThan(0);
    expect(compareScorecardVersions('0.3.0-draft', '0.2.0')).toBeGreaterThan(0);
  });

  it('sorting a list descending yields newest → oldest', () => {
    const versions = ['0.3.0-draft', '0.2.0', '0.3.0', '0.10.0-draft'];
    const sorted = [...versions].sort((a, b) => compareScorecardVersions(b, a));
    expect(sorted).toEqual(['0.10.0-draft', '0.3.0', '0.3.0-draft', '0.2.0']);
  });
});

describe('multi-scorecard loaders — multi-mode (only runs when leaderboard/ is populated)', () => {
  it('listAvailableScorecards returns each published version newest → oldest', () => {
    if (!HAS_MULTI) return;
    const versions = listAvailableScorecards();
    expect(versions.length).toBeGreaterThan(0);
    // Confirm the order matches a semver descending sort.
    const expected = [...versions].sort((a, b) => compareScorecardVersions(b, a));
    expect(versions).toEqual(expected);
    for (const v of versions) {
      const data = getResearchDataFor(v);
      expect(data.scorecardVersion).toBe(v);
    }
  });

  it('getLatestAvailableScorecard returns the newest version in the available list', () => {
    if (!HAS_MULTI) return;
    const versions = listAvailableScorecards();
    expect(getLatestAvailableScorecard()).toBe(versions[0]);
  });

  it('getPromotedScorecard resolves to one of the available versions (or null when latest.json absent)', () => {
    if (!HAS_MULTI) return;
    // Promoted is set by the publish step's --promote flag and lives
    // in latest.json. It MAY differ from getLatestAvailableScorecard
    // (operator could deliberately point the legacy alias at an
    // older version during a rollout). The contract here is only
    // that when set, it must be one of the available versions.
    const promoted = getPromotedScorecard();
    if (promoted) {
      expect(listAvailableScorecards()).toContain(promoted);
    }
  });

  it('getResearchDataFor throws on unknown version even when others are published', () => {
    if (!HAS_MULTI) return;
    expect(() => getResearchDataFor('99.9.9-nonexistent')).toThrow(/No leaderboard data/);
  });

  it('listVersionedRunScorecards returns the versions with a runs/ subtree on disk, newest first', () => {
    if (!HAS_MULTI) return;
    const runVersions = listVersionedRunScorecards();
    // Order: matches the semver-descending sort.
    const expected = [...runVersions].sort((a, b) => compareScorecardVersions(b, a));
    expect(runVersions).toEqual(expected);
    // Every version listed here must also be in listAvailableScorecards
    // (publish writes per-version runs/ for every version it emits a
    // leaderboard/<version>.json for).
    const available = new Set(listAvailableScorecards());
    for (const v of runVersions) expect(available.has(v)).toBe(true);
  });

  it('siteRunUrl omits ?scorecard= only for the latest version', () => {
    if (!HAS_MULTI) return;
    const latest = getLatestAvailableScorecard();
    if (!latest) return;
    expect(siteRunUrl('posthog', latest)).toMatch(/\/leaderboard\/posthog\/$/);
    const others = listAvailableScorecards().filter((v) => v !== latest);
    if (others.length > 0) {
      const other = others[0];
      expect(siteRunUrl('posthog', other)).toContain(`?scorecard=${other}`);
    }
  });

  it('loadSiteRun returns null when an explicit version lacks a run for a legacy slug (no silent fallback)', async () => {
    const [slug] = listSiteRunSlugs();
    if (!slug) return;
    // Unversioned lookup still reads legacy runs/.
    const legacyRun = await loadSiteRun(slug);
    expect(legacyRun).not.toBeNull();
    // Nonexistent explicit version must return null, never fall back to legacy runs/.
    expect(await loadSiteRun(slug, '99.9.9-nonexistent')).toBeNull();

    if (!HAS_MULTI) return;
    const versions = listVersionedRunScorecards();
    if (versions.length >= 2) {
      const [newer, older] = versions;
      const newerSlugs = new Set(listSiteRunSlugsForVersion(newer!));
      const olderSlugs = listSiteRunSlugsForVersion(older!);
      const olderOnlySlug = olderSlugs.find((s) => !newerSlugs.has(s));
      expect(olderOnlySlug).toBeDefined();
      expect(await loadSiteRun(olderOnlySlug!, newer!)).toBeNull();
      const olderRun = await loadSiteRun(olderOnlySlug!, older!);
      expect(olderRun).not.toBeNull();
      expect(olderRun!.scorecardVersion).toBe(older);
      const defaultFallback = await loadDefaultSiteRun(olderOnlySlug!);
      expect(defaultFallback).not.toBeNull();
      expect(defaultFallback!.scorecardVersion).toBe(older);

      const sharedSlug = listSiteRunSlugsForVersion(newer!)[0];
      expect(sharedSlug).toBeDefined();
      const newerRun = await loadSiteRun(sharedSlug!, newer!);
      expect(newerRun).not.toBeNull();
      expect(newerRun!.scorecardVersion).toBe(newer);
    }
  });

  it('aggregate stat helpers compute from an explicit dataset rather than hardcoded legacy research.json', () => {
    if (!HAS_MULTI) return;
    const versions = listAvailableScorecards();
    const legacy = getResearchData();
    const explicitVersion = versions.find((v) => v !== legacy.scorecardVersion) ?? versions[0];
    expect(explicitVersion).toBeDefined();

    const explicit = getResearchDataFor(explicitVersion!);
    expect(explicit.sites.length).toBeGreaterThan(0);
    expect(legacy.sites.length).toBeGreaterThan(0);

    const histExplicit = getScoreHistogram(explicit);
    const histLegacy = getScoreHistogram();
    expect(histExplicit).toEqual(explicit.stats.scoreHistogram);
    const histExplicitSum = histExplicit.reduce((sum, b) => sum + b.n, 0);
    const histLegacySum = histLegacy.reduce((sum, b) => sum + b.n, 0);
    expect(histExplicitSum).toBe(explicit.sites.length);
    expect(histLegacySum).toBe(legacy.sites.length);

    const catExplicit = getCategoryStats(explicit);
    const catLegacy = getCategoryStats();
    expect(catExplicit).toEqual(explicit.stats.byCategory);
    const catExplicitSum = catExplicit.reduce((sum, c) => sum + c.n, 0);
    const catLegacySum = catLegacy.reduce((sum, c) => sum + c.n, 0);
    expect(catExplicitSum).toBe(explicit.sites.length);
    expect(catLegacySum).toBe(legacy.sites.length);

    const llmsExplicit = getLlmsTxtAdoption(explicit);
    const llmsLegacy = getLlmsTxtAdoption();
    expect(llmsExplicit.total).toBe(explicit.sites.length);
    expect(llmsLegacy.total).toBe(legacy.sites.length);

    const hardestExplicit = getHardestChecks(8, 10, explicit);
    expect(hardestExplicit.length).toBeLessThanOrEqual(8);
    expect(hardestExplicit.length).toBeGreaterThan(0);
    for (const c of hardestExplicit) {
      expect(c.applicableSites).toBeGreaterThanOrEqual(10);
      expect(c.applicableSites).toBeLessThanOrEqual(explicit.sites.length);
    }
    expect(hardestExplicit).toEqual(
      explicit.stats.checkPassRates.filter((c) => c.applicableSites >= 10).slice(0, 8),
    );

    // Recompute expected most common top failure directly from explicit.sites.
    const countsExplicit = new Map<string, number>();
    for (const s of explicit.sites) {
      for (const id of s.topFailures) countsExplicit.set(id, (countsExplicit.get(id) ?? 0) + 1);
    }
    const topFailureExplicit = getMostCommonTopFailure(explicit);
    expect(topFailureExplicit).not.toBeNull();
    expect(topFailureExplicit!.siteCount).toBe(countsExplicit.get(topFailureExplicit!.checkId));
    expect(topFailureExplicit!.siteCount).toBeLessThanOrEqual(explicit.sites.length);

    // Also prove parameterization with a synthetic dataset independent of on-disk fixtures.
    const synthetic: ResearchData = {
      ...explicit,
      sites: [
        { ...explicit.sites[0], topFailures: ['synthetic.check-a', 'synthetic.check-b'] },
        { ...explicit.sites[1], topFailures: ['synthetic.check-a'] },
      ],
    };
    expect(getMostCommonTopFailure(synthetic)).toEqual({
      checkId: 'synthetic.check-a',
      siteCount: 2,
    });
  });
});
