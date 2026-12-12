import { describe, expect, it } from 'vitest';
import { SCORECARDS } from '@a14y/core';
import {
  diffCheckMaps,
  diffScorecards,
  getDraftDiff,
  getDraftDiffEntries,
  getDraftMethodologyDiff,
  getLatestScorecardVersion,
  getDraftScorecardVersion,
  getMethodologyHref,
} from '../src/lib/scorecard-data';

describe('diffCheckMaps', () => {
  it('returns empty buckets for identical maps', () => {
    const map = { 'a.one': '1.0.0', 'b.two': '1.0.0' };
    expect(diffCheckMaps(map, map)).toEqual({ added: [], removed: [], bumped: [] });
  });

  it('detects added ids', () => {
    const from = { 'a.one': '1.0.0' };
    const to = { 'a.one': '1.0.0', 'b.two': '1.0.0' };
    expect(diffCheckMaps(from, to)).toEqual({
      added: [{ id: 'b.two', toImpl: '1.0.0' }],
      removed: [],
      bumped: [],
    });
  });

  it('detects removed ids', () => {
    const from = { 'a.one': '1.0.0', 'b.two': '1.0.0' };
    const to = { 'a.one': '1.0.0' };
    expect(diffCheckMaps(from, to)).toEqual({
      added: [],
      removed: [{ id: 'b.two', fromImpl: '1.0.0' }],
      bumped: [],
    });
  });

  it('detects bumped implementation versions', () => {
    const from = { 'a.one': '1.0.0' };
    const to = { 'a.one': '1.1.0' };
    expect(diffCheckMaps(from, to)).toEqual({
      added: [],
      removed: [],
      bumped: [{ id: 'a.one', fromImpl: '1.0.0', toImpl: '1.1.0' }],
    });
  });

  it('categorises a combined diff correctly and sorts ids alphabetically', () => {
    const from = {
      'z.removed': '1.0.0',
      'b.bumped': '1.0.0',
      'k.stable': '1.0.0',
    };
    const to = {
      'm.added': '1.0.0',
      'a.added': '1.0.0',
      'b.bumped': '1.1.0',
      'k.stable': '1.0.0',
    };
    expect(diffCheckMaps(from, to)).toEqual({
      added: [
        { id: 'a.added', toImpl: '1.0.0' },
        { id: 'm.added', toImpl: '1.0.0' },
      ],
      removed: [{ id: 'z.removed', fromImpl: '1.0.0' }],
      bumped: [{ id: 'b.bumped', fromImpl: '1.0.0', toImpl: '1.1.0' }],
    });
  });
});

describe('diffScorecards', () => {
  it('returns an empty diff when comparing the latest published to itself', () => {
    const latest = getLatestScorecardVersion();
    const diff = diffScorecards(latest, latest);
    expect(diff.fromVersion).toBe(latest);
    expect(diff.toVersion).toBe(latest);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.bumped).toEqual([]);
  });

  it('resolves the `draft` and `latest` aliases to concrete versions', () => {
    const diff = diffScorecards('latest', 'draft');
    expect(diff.fromVersion).toBe(getLatestScorecardVersion());
    expect(diff.toVersion).toBe(getDraftScorecardVersion());
  });

  it('throws a descriptive error for unknown versions', () => {
    expect(() => diffScorecards('0.0.0-nope', getLatestScorecardVersion())).toThrow(
      /Unknown scorecard version "0\.0\.0-nope"/,
    );
  });

  it('reports the full v0.2.0 to v0.3.0 diff (14 added checks and 12 bumped to 1.1.0)', () => {
    const diff = diffScorecards('0.2.0', '0.3.0');
    expect(diff.added.map((a) => a.id).sort()).toEqual([
      'bot-policy.content-signals',
      'bot-policy.granular-ai-bot-rules',
      'discovery.in-page-link',
      'discovery.no-duplicate-content',
      'html.ssr-content',
      'http.no-interstitial',
      'markdown.navigation-stripped',
      'markdown.size-reduction',
      'markdown.valid-markdown',
      'well-known.agent-card',
      'well-known.agent-skills',
      'well-known.api-catalog',
      'well-known.mcp',
      'well-known.oauth-protected-resource',
    ]);
    expect(diff.removed).toEqual([]);
    expect(
      diff.bumped
        .map((b) => ({ id: b.id, fromImpl: b.fromImpl, toImpl: b.toImpl }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: 'agents-md.exists', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'agents-md.has-min-sections', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'html.json-ld.date-modified', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'llms-txt.content-type', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'llms-txt.exists', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'llms-txt.md-extensions', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'llms-txt.non-empty', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'robots-txt.allows-ai-bots', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'robots-txt.allows-llms-txt', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'sitemap-md.exists', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'sitemap-md.has-structure', fromImpl: '1.0.0', toImpl: '1.1.0' },
      { id: 'sitemap-xml.has-lastmod', fromImpl: '1.0.0', toImpl: '1.1.0' },
    ]);
  });

  it('reports an empty draft-vs-latest diff immediately after cutting v0.3.0', () => {
    const diff = getDraftDiff();
    expect(diff.fromVersion).toBe('0.3.0');
    expect(diff.toVersion).toBe('0.4.0-draft');
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.bumped).toEqual([]);
  });
});

describe('getDraftDiffEntries', () => {
  it('returns an empty list when 0.4.0-draft matches latest v0.3.0', () => {
    expect(getDraftDiffEntries()).toEqual([]);
  });

  it('places the methodology entry first when the draft diverges in both methodology and checks', () => {
    // Methodology bumps are scorecard-wide and should read above the per-check
    // changes in every consumer that does not re-sort.
    const draftVersion = getDraftScorecardVersion();
    const original = SCORECARDS[draftVersion];
    SCORECARDS[draftVersion] = {
      ...original,
      scoringMethodology: 'flat-pool-v1',
      checks: {
        ...original.checks,
        'llms-txt.exists': '1.0.0',
      },
    };
    try {
      const entries = getDraftDiffEntries();
      expect(entries[0]?.kind).toBe('methodology-bumped');
      if (entries[0]?.kind === 'methodology-bumped') {
        expect(entries[0].fromMethodology).toBe('per-check-mean-v1');
        expect(entries[0].toMethodology).toBe('flat-pool-v1');
      }
      expect(
        entries.some((e) => e.kind === 'bumped' && e.id === 'llms-txt.exists'),
      ).toBe(true);
    } finally {
      SCORECARDS[draftVersion] = original;
    }
  });
});

describe('getDraftMethodologyDiff', () => {
  it('returns null when 0.4.0-draft inherits v0.3.0 methodology unchanged', () => {
    expect(getDraftMethodologyDiff()).toBeNull();
  });

  it('returns the methodology diff when draft pins a different methodology', () => {
    const draftVersion = getDraftScorecardVersion();
    const original = SCORECARDS[draftVersion];
    SCORECARDS[draftVersion] = {
      ...original,
      scoringMethodology: 'flat-pool-v1',
    };
    try {
      expect(getDraftMethodologyDiff()).toEqual({
        fromMethodology: 'per-check-mean-v1',
        toMethodology: 'flat-pool-v1',
      });
    } finally {
      SCORECARDS[draftVersion] = original;
    }
  });
});

describe('getMethodologyHref', () => {
  it('builds the canonical /scorecards/scoring/<id>/ URL', () => {
    expect(getMethodologyHref('flat-pool-v1')).toMatch(
      /\/scorecards\/scoring\/flat-pool-v1\/$/,
    );
    expect(getMethodologyHref('per-check-mean-v1')).toMatch(
      /\/scorecards\/scoring\/per-check-mean-v1\/$/,
    );
  });
});
