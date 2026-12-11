import { describe, expect, it } from 'vitest';
import {
  listSiteRunSlugs,
  listSiteRunSlugsForVersion,
  listVersionedRunScorecards,
  loadSiteRun,
  scoreClass,
  siteRunUrl,
} from '../src/lib/site-run';
import { getLeaderboard } from '../src/lib/research-data';

describe('listSiteRunSlugs', () => {
  it('returns at least one published slug', () => {
    const slugs = listSiteRunSlugs();
    expect(slugs.length).toBeGreaterThan(0);
  });

  it('contains every slug present in the leaderboard (publish keeps them in lock-step)', () => {
    const slugs = new Set(listSiteRunSlugs());
    const missing = getLeaderboard()
      .filter((entry) => !slugs.has(entry.slug))
      .map((entry) => entry.slug);
    expect(missing).toEqual([]);
  });

  it('returns sorted, unique slugs', () => {
    const slugs = listSiteRunSlugs();
    const sorted = [...slugs].sort();
    expect(slugs).toEqual(sorted);
    expect(new Set(slugs).size).toBe(slugs.length);
  });
});

describe('loadSiteRun', () => {
  it('returns the SiteRun shape for a known leaderboard slug', async () => {
    const slug = listSiteRunSlugs()[0];
    const run = await loadSiteRun(slug);
    expect(run).not.toBeNull();
    expect(run!.url).toMatch(/^https?:\/\//);
    expect(typeof run!.summary.score).toBe('number');
    expect(Array.isArray(run!.pages)).toBe(true);
    expect(Array.isArray(run!.siteChecks)).toBe(true);
  });

  it('returns null for an unknown slug', async () => {
    expect(await loadSiteRun('definitely-not-a-real-site')).toBeNull();
  });

  it('returns null when an explicit version does not contain the slug (no fallback to legacy runs/)', async () => {
    const slug = listSiteRunSlugs()[0];
    expect(await loadSiteRun(slug)).not.toBeNull();
    expect(await loadSiteRun(slug, '99.9.9-nonexistent')).toBeNull();
    expect(await loadSiteRun(slug, '')).toBeNull();

    const versions = listVersionedRunScorecards();
    if (versions.includes('0.3.0-draft')) {
      const slugs03 = new Set(listSiteRunSlugsForVersion('0.3.0-draft'));
      const missingIn03 = listSiteRunSlugs().find((s) => !slugs03.has(s));
      if (missingIn03) {
        expect(await loadSiteRun(missingIn03, '0.3.0-draft')).toBeNull();
        expect(await loadSiteRun(missingIn03)).not.toBeNull();
      }
    }
  });

  it('contains no na checks (publish strips them)', async () => {
    const slug = listSiteRunSlugs()[0];
    const run = (await loadSiteRun(slug))!;
    for (const c of run.siteChecks) expect(c.status).not.toBe('na');
    for (const page of run.pages) {
      for (const c of page.checks) expect(c.status).not.toBe('na');
    }
  });
});

describe('scoreClass', () => {
  it('classifies pass/warn/fail at the extension thresholds', () => {
    expect(scoreClass(100)).toBe('pass');
    expect(scoreClass(90)).toBe('pass');
    expect(scoreClass(89)).toBe('warn');
    expect(scoreClass(70)).toBe('warn');
    expect(scoreClass(69)).toBe('fail');
    expect(scoreClass(0)).toBe('fail');
  });
});

describe('siteRunUrl', () => {
  it('builds an internal route for a slug', () => {
    expect(siteRunUrl('react-dev')).toMatch(/\/leaderboard\/react-dev\/$/);
  });
});
