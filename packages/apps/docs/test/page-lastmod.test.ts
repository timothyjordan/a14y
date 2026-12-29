import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import {
  createLastmodResolver,
  getPageLastmod,
  getSkillLastmod,
  maxIsoDate,
  parseGitLogDates,
  resolveRouteLastmodMap,
  toIsoDate,
} from '../src/lib/page-lastmod';
import { listSiteRoutes } from '../src/lib/site-routes';
import { listPublishedScorecards, getDraftScorecardVersion } from '../src/lib/scorecard-data';
import { loadDefaultSiteRun } from '../src/lib/site-run';
import { SKILLS_ROOT } from '../src/lib/skills-data';

function isRealCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

describe('toIsoDate', () => {
  it('extracts YYYY-MM-DD from dates and full ISO timestamps', () => {
    expect(toIsoDate('2026-05-07')).toBe('2026-05-07');
    expect(toIsoDate('2026-12-12T10:28:26.747Z')).toBe('2026-12-12');
    expect(toIsoDate('2026-12-13T17:30:45+02:00')).toBe('2026-12-13');
  });

  it('rejects sentinel values, malformed strings, and impossible calendar dates', () => {
    expect(toIsoDate(null)).toBeNull();
    expect(toIsoDate(undefined)).toBeNull();
    expect(toIsoDate('')).toBeNull();
    expect(toIsoDate('unreleased')).toBeNull();
    expect(toIsoDate('2026-02-30')).toBeNull();
    expect(toIsoDate('2026-13-01')).toBeNull();
    expect(toIsoDate('not-a-date')).toBeNull();
  });
});

describe('maxIsoDate', () => {
  it('returns the chronologically latest valid YYYY-MM-DD date', () => {
    expect(
      maxIsoDate(['2026-04-30', '2026-12-13T17:30:45.108Z', '2026-06-25', null, undefined, 'unreleased']),
    ).toBe('2026-12-13');
  });

  it('returns null when no valid dates are supplied', () => {
    expect(maxIsoDate([])).toBeNull();
    expect(maxIsoDate([null, undefined, '', 'unreleased', '2026-02-30'])).toBeNull();
  });
});

describe('parseGitLogDates', () => {
  it('records the first (most recent) commit date for each file path', () => {
    const stdout = [
      'COMMIT 2026-12-13',
      '',
      'packages/apps/docs/src/pages/research/index.astro',
      'packages/apps/docs/src/pages/glossary.astro',
      'COMMIT 2026-05-01',
      '',
      'packages/apps/docs/src/pages/glossary.astro',
      'packages/apps/docs/src/pages/spec.astro',
      '',
    ].join('\n');

    const map = parseGitLogDates(stdout);
    expect(map.get('packages/apps/docs/src/pages/research/index.astro')).toBe('2026-12-13');
    expect(map.get('packages/apps/docs/src/pages/glossary.astro')).toBe('2026-12-13');
    expect(map.get('packages/apps/docs/src/pages/spec.astro')).toBe('2026-05-01');
  });

  it('handles empty commits, Windows CRLF line endings, and invalid commit headers safely', () => {
    const stdout = [
      'COMMIT 2026-12-20',
      '',
      'COMMIT invalid-date',
      'should-be-ignored.txt',
      'COMMIT 2026-07-04',
      '',
      'packages/apps/docs/src/pages/badge.astro',
    ].join('\r\n');

    const map = parseGitLogDates(stdout);
    expect(map.has('should-be-ignored.txt')).toBe(false);
    expect(map.get('packages/apps/docs/src/pages/badge.astro')).toBe('2026-07-04');
  });
});

describe('layout-exclusion invariant and dependency isolation', () => {
  it('does not bump page lastmod dates when shared layout or stylesheet files change', () => {
    const baseDates = new Map<string, string>([
      ['packages/apps/docs/src/pages/glossary.astro', '2026-05-01'],
      ['packages/apps/docs/src/content/pages/glossary.md', '2026-05-07'],
      ['packages/apps/docs/src/pages/badge.astro', '2026-07-30'],
      ['packages/apps/docs/src/pages/chrome-extension.astro', '2026-07-30'],
      ['packages/apps/docs/src/pages/spec.astro', '2026-04-30'],
      ['packages/apps/docs/src/content/checks/llms-txt.exists.md', '2026-04-23'],
      ['packages/apps/docs/src/content/scoring/flat-pool-v1.md', '2026-05-18'],
      ['packages/apps/docs/src/layouts/BaseLayout.astro', '2026-04-01'],
      ['packages/apps/docs/src/styles/global.css', '2026-04-01'],
    ]);

    const bumpedLayoutDates = new Map(baseDates);
    bumpedLayoutDates.set('packages/apps/docs/src/layouts/BaseLayout.astro', '2029-01-01');
    bumpedLayoutDates.set('packages/apps/docs/src/styles/global.css', '2029-01-01');

    const r1 = createLastmodResolver({ gitDates: baseDates });
    const r2 = createLastmodResolver({ gitDates: bumpedLayoutDates });

    const routes = [
      '/',
      '/glossary/',
      '/badge/',
      '/chrome-extension/',
      '/spec/',
      '/leaderboard/',
      '/scorecards/0.2.0/',
      '/scorecards/0.3.0/checks/llms-txt.exists/',
      '/scorecards/scoring/flat-pool-v1/',
      '/research/scorecard-evals/',
    ];

    for (const route of routes) {
      expect(r2.getPageLastmod(route), `route ${route} changed when layout changed`).toBe(
        r1.getPageLastmod(route),
      );
      expect(r2.getPageLastmod(route)).not.toBe('2029-01-01');
    }
  });

  it('uses the max of direct content and page dependencies for content-backed routes', () => {
    const gitDates = new Map<string, string>([
      ['packages/apps/docs/src/pages/glossary.astro', '2026-05-01'],
      ['packages/apps/docs/src/content/pages/glossary.md', '2026-05-07'],
      ['packages/apps/docs/src/pages/privacy.astro', '2026-05-01'],
      ['packages/apps/docs/src/content/pages/privacy-intro.md', '2026-12-11'],
      ['packages/apps/docs/src/content/pages/privacy-tail.md', '2026-06-16'],
      ['packages/apps/docs/src/pages/release-notes.astro', '2026-05-06'],
      ['packages/apps/docs/src/content/pages/release-notes.md', '2026-12-11'],
      ['packages/apps/docs/src/pages/badge/how-to-embed.astro', '2026-12-11'],
      ['packages/apps/docs/src/pages/scorecards/scoring/index.astro', '2026-07-30'],
      ['packages/apps/docs/src/content/scoring/flat-pool-v1.md', '2026-05-18'],
      ['packages/apps/docs/src/content/scoring/per-check-mean-v1.md', '2026-12-11'],
      ['packages/core/src/scorecard/draft.ts', '2026-12-11'],
      ['packages/core/src/scorecard/draft-changes.json', '2026-12-12'],
    ]);

    const resolver = createLastmodResolver({ gitDates });
    expect(resolver.getPageLastmod('/glossary/')).toBe('2026-05-07');
    expect(resolver.getPageLastmod('/privacy/')).toBe('2026-12-11');
    expect(resolver.getPageLastmod('/release-notes/')).toBe('2026-12-11');
    expect(resolver.getPageLastmod('/badge/how-to-embed/')).toBe('2026-12-11');
    expect(resolver.getPageLastmod('/scorecards/scoring/')).toBe('2026-12-11');
    expect(resolver.getPageLastmod('/scorecards/scoring/flat-pool-v1/')).toBe('2026-05-18');
    const draftVersion = getDraftScorecardVersion();
    expect(resolver.getPageLastmod(`/scorecards/${draftVersion}/`)).toBe('2026-12-12');
    expect(resolver.getPageLastmod('/scorecards/draft/')).toBe('2026-12-12');
    expect(resolver.getPageLastmod(`/scorecards/${draftVersion}/changes/`)).toBe('2026-12-12');
  });
});

describe('non-git fallback behavior', () => {
  it('resolves valid YYYY-MM-DD dates for every site route when git is unavailable', () => {
    const resolver = createLastmodResolver({
      gitDates: null,
      getFileMtimeDate: () => '2026-08-15',
    });

    const routes = listSiteRoutes();
    const map = resolver.resolveRouteLastmodMap(routes);
    expect(map.size).toBe(routes.length);

    for (const route of routes) {
      const date = map.get(route);
      expect(date, `missing fallback date for ${route}`).toBeDefined();
      expect(isRealCalendarDate(date!), `invalid fallback date ${date} for ${route}`).toBe(true);
    }

    // Data-backed routes preserve their canonical timestamps even without git.
    expect(resolver.getPageLastmod('/scorecards/0.2.0/')).toBe('2026-04-06');
    expect(resolver.getPageLastmod('/scorecards/0.3.0/')).toBe('2026-12-11');
    expect(resolver.getPageLastmod('/research/scorecard-evals/')).toBe('2026-05-16');
    expect(resolver.getPageLastmod('/research/q4-2026-trends/')).toBe('2026-12-13');

    // Source-only routes fall back to file mtime when git is unavailable.
    expect(resolver.getPageLastmod('/glossary/')).toBe('2026-08-15');
    expect(resolver.getPageLastmod('/badge/')).toBe('2026-08-15');
  });

  it('falls back to the latest published scorecard release date when both git and mtime are unavailable', () => {
    const resolver = createLastmodResolver({
      gitDates: null,
      getFileMtimeDate: () => null,
    });
    const latestReleased = listPublishedScorecards()
      .map((c) => toIsoDate(c.releasedAt))
      .filter((d): d is string => d !== null)
      .sort()
      .at(-1)!;

    expect(resolver.getPageLastmod('/glossary/')).toBe(latestReleased);
    expect(resolver.getPageLastmod('/nonexistent-future-page/')).toBe(latestReleased);
    expect(resolver.getSkillLastmod('/nonexistent/SKILL.md')).toBe(latestReleased);
  });
});

describe('real repository routes via default getPageLastmod / resolveRouteLastmodMap', () => {
  it('returns valid YYYY-MM-DD dates for every route in listSiteRoutes() with multiple distinct historical dates', () => {
    const routes = listSiteRoutes();
    const map = resolveRouteLastmodMap(routes);

    expect(map.size).toBe(routes.length);
    const distinctDates = new Set<string>();

    for (const route of routes) {
      const date = map.get(route)!;
      expect(date, `lastmod for ${route}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(isRealCalendarDate(date), `real calendar date for ${route}: ${date}`).toBe(true);
      expect(getPageLastmod(route)).toBe(date);
      distinctDates.add(date);
    }

    // Must reflect real historical diversity across route categories, not a single blanket date.
    expect(distinctDates.size).toBeGreaterThanOrEqual(6);
  });

  it('is deterministic and idempotent across repeated lookups and normalized route forms', () => {
    const first = resolveRouteLastmodMap();
    const second = resolveRouteLastmodMap();
    expect([...second.entries()]).toEqual([...first.entries()]);

    // Normalization: trailing slash optional, index.html maps to '/'.
    expect(getPageLastmod('/glossary')).toBe(getPageLastmod('/glossary/'));
    expect(getPageLastmod('/index.html')).toBe(getPageLastmod('/'));
    expect(getPageLastmod('/badge?s=90')).toBe(getPageLastmod('/badge/'));
  });

  it('matches published scorecard release dates for frozen scorecard overview and changes pages', () => {
    for (const card of listPublishedScorecards()) {
      expect(getPageLastmod(`/scorecards/${card.version}/`)).toBe(card.releasedAt.slice(0, 10));
      expect(getPageLastmod(`/scorecards/${card.version}/changes/`)).toBe(
        card.releasedAt.slice(0, 10),
      );
    }
  });

  it('matches loadDefaultSiteRun(slug).finishedAt for leaderboard site pages', async () => {
    const siteRoutes = listSiteRoutes().filter((r) => /^\/leaderboard\/[^/]+\/$/.test(r));
    expect(siteRoutes.length).toBeGreaterThanOrEqual(300);

    // Spot-check the first 10 plus the last 5 slugs against loadDefaultSiteRun.
    const sample = [...siteRoutes.slice(0, 10), ...siteRoutes.slice(-5)];
    for (const route of sample) {
      const slug = /^\/leaderboard\/([^/]+)\/$/.exec(route)![1]!;
      const run = await loadDefaultSiteRun(slug);
      expect(run, `default run for ${slug}`).not.toBeNull();
      expect(getPageLastmod(route)).toBe(run!.finishedAt.slice(0, 10));
    }
  });

  it('ignores wall-clock time for static pages and case studies', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2099-01-01T00:00:00Z'));
      const resolver = createLastmodResolver();
      for (const route of [
        '/glossary/',
        '/badge/',
        '/research/scorecard-evals/',
        '/chrome-extension/',
      ]) {
        const resolved = resolver.getPageLastmod(route);
        expect(resolved, `${route} should be YYYY-MM-DD`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(isRealCalendarDate(resolved), `${route} should be a real date`).toBe(true);
        expect(resolved, `${route} must not fall back to wall-clock date`).not.toBe('2099-01-01');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves deterministic skill lastmod dates from git history', () => {
    const skillPath = path.join(SKILLS_ROOT, 'a14y', 'SKILL.md');
    const date = getSkillLastmod(skillPath);
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(isRealCalendarDate(date)).toBe(true);
    expect(getSkillLastmod(skillPath)).toBe(date);
  });
});
