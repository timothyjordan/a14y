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
    if (versions.includes('0.3.0-draft') && versions.includes('0.2.0')) {
      const slugs03 = new Set(listSiteRunSlugsForVersion('0.3.0-draft'));
      const slugs02 = new Set(listSiteRunSlugsForVersion('0.2.0'));
      const legacyOnlySlug = listSiteRunSlugs().find((s) => !slugs03.has(s) && slugs02.has(s));
      if (legacyOnlySlug) {
        expect(await loadSiteRun(legacyOnlySlug, '0.3.0-draft')).toBeNull();
        const v02Run = await loadSiteRun(legacyOnlySlug, '0.2.0');
        expect(v02Run).not.toBeNull();
        expect(v02Run!.scorecardVersion).toBe('0.2.0');
      }

      const sharedSlug = listSiteRunSlugsForVersion('0.3.0-draft')[0];
      if (sharedSlug) {
        const v03Run = await loadSiteRun(sharedSlug, '0.3.0-draft');
        expect(v03Run).not.toBeNull();
        expect(v03Run!.scorecardVersion).toBe('0.3.0-draft');
      }
    }
  });

  it('aggregate stat helpers compute from an explicit dataset (0.3.0-draft) rather than hardcoded legacy 0.2.0', () => {
    if (!HAS_MULTI) return;
    const versions = listAvailableScorecards();
    if (!versions.includes('0.3.0-draft')) return;

    const legacy = getResearchData();
    const research03 = getResearchDataFor('0.3.0-draft');
    expect(research03.sites.length).toBeGreaterThan(0);
    expect(legacy.sites.length).toBeGreaterThan(0);

    const hist03 = getScoreHistogram(research03);
    const histLegacy = getScoreHistogram();
    expect(hist03).toEqual(research03.stats.scoreHistogram);
    const hist03Sum = hist03.reduce((sum, b) => sum + b.n, 0);
    const histLegacySum = histLegacy.reduce((sum, b) => sum + b.n, 0);
    expect(hist03Sum).toBe(research03.sites.length);
    expect(histLegacySum).toBe(legacy.sites.length);

    const cat03 = getCategoryStats(research03);
    const catLegacy = getCategoryStats();
    expect(cat03).toEqual(research03.stats.byCategory);
    const cat03Sum = cat03.reduce((sum, c) => sum + c.n, 0);
    const catLegacySum = catLegacy.reduce((sum, c) => sum + c.n, 0);
    expect(cat03Sum).toBe(research03.sites.length);
    expect(catLegacySum).toBe(legacy.sites.length);

    const llms03 = getLlmsTxtAdoption(research03);
    const llmsLegacy = getLlmsTxtAdoption();
    expect(llms03.total).toBe(research03.sites.length);
    expect(llmsLegacy.total).toBe(legacy.sites.length);

    const hardest03 = getHardestChecks(8, 10, research03);
    expect(hardest03.length).toBeLessThanOrEqual(8);
    expect(hardest03.length).toBeGreaterThan(0);
    for (const c of hardest03) {
      expect(c.applicableSites).toBeGreaterThanOrEqual(10);
      expect(c.applicableSites).toBeLessThanOrEqual(research03.sites.length);
    }
    expect(hardest03).toEqual(
      research03.stats.checkPassRates.filter((c) => c.applicableSites >= 10).slice(0, 8),
    );

    // Recompute expected most common top failure directly from research03.sites.
    const counts03 = new Map<string, number>();
    for (const s of research03.sites) {
      for (const id of s.topFailures) counts03.set(id, (counts03.get(id) ?? 0) + 1);
    }
    const topFailure03 = getMostCommonTopFailure(research03);
    expect(topFailure03).not.toBeNull();
    expect(topFailure03!.siteCount).toBe(counts03.get(topFailure03!.checkId));
    expect(topFailure03!.siteCount).toBeLessThanOrEqual(research03.sites.length);

    // Also prove parameterization with a synthetic dataset independent of on-disk fixtures.
    const synthetic: ResearchData = {
      ...research03,
      sites: [
        { ...research03.sites[0], topFailures: ['synthetic.check-a', 'synthetic.check-b'] },
        { ...research03.sites[1], topFailures: ['synthetic.check-a'] },
      ],
    };
    expect(getMostCommonTopFailure(synthetic)).toEqual({
      checkId: 'synthetic.check-a',
      siteCount: 2,
    });
  });
});
