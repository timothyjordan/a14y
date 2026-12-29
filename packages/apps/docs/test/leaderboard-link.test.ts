import { describe, expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import LeaderboardTable from '../src/components/research/LeaderboardTable.astro';
import {
  getLatestAvailableScorecard,
  getLeaderboard,
  getResearchData,
  listAvailableScorecards,
} from '../src/lib/research-data';

describe('LeaderboardTable', () => {
  it('links each row to the internal /leaderboard/<slug>/ page, not the external site', async () => {
    const container = await AstroContainer.create();
    const entries = getLeaderboard().slice(0, 3);
    // Use the same version-selection logic the real page uses: the
    // latest available scorecard when multi-mode data is present,
    // otherwise the legacy single-version fallback. Linking to the
    // bare per-site URL is `siteRunUrl`'s contract for the latest
    // version, so the test asserts that contract.
    const scorecardVersion =
      getLatestAvailableScorecard() ?? getResearchData().scorecardVersion;
    const html = await container.renderToString(LeaderboardTable, {
      props: {
        entries,
        scorecardVersion,
      },
    });

    for (const entry of entries) {
      expect(html).toContain(`href="/leaderboard/${entry.slug}/"`);
      // Whole-row click target: every row carries its scorecard URL on
      // data-href so the inline script can navigate from any cell.
      expect(html).toContain(`data-href="/leaderboard/${entry.slug}/"`);
    }
    // External-link attributes should be gone — those were the old CTA.
    // The external URL is still surfaced on the per-site scorecard page,
    // never on the leaderboard row.
    const colNameAnchorMatches = html.match(/<td class="col-name"[^>]*>[\s\S]*?<\/td>/g) ?? [];
    expect(colNameAnchorMatches.length).toBeGreaterThan(0);
    for (const cell of colNameAnchorMatches) {
      expect(cell).not.toContain('rel="nofollow noopener"');
      expect(cell).not.toContain('target="_blank"');
    }
  });

  it('keeps canonical hrefs without ?scorecard= on non-latest panes while preserving data-href', async () => {
    const container = await AstroContainer.create();
    const entries = getLeaderboard().slice(0, 3);
    const latest = getLatestAvailableScorecard();
    const nonLatest =
      listAvailableScorecards().find((v) => v !== latest) ?? '0.2.0';
    const html = await container.renderToString(LeaderboardTable, {
      props: {
        entries,
        scorecardVersion: nonLatest,
      },
    });

    // Crawlers should never see ?scorecard= inside any anchor href.
    expect(html).not.toMatch(/<a\b[^>]*href="[^"]*\?scorecard=/);

    for (const entry of entries) {
      expect(html).toContain(`href="/leaderboard/${entry.slug}/"`);
      expect(html).toContain(
        `data-href="/leaderboard/${entry.slug}/?scorecard=${encodeURIComponent(nonLatest)}"`,
      );
    }
  });

  it('intercepts .col-name clicks on non-latest panes to navigate to data-href without hijacking badge or latest links', async () => {
    const container = await AstroContainer.create();
    const entries = getLeaderboard().slice(0, 1);
    const html = await container.renderToString(LeaderboardTable, {
      props: {
        entries,
        scorecardVersion: '0.2.0',
      },
    });
    const scriptMatch = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const scriptBody = scriptMatch![1]!;

    type MockEl = {
      attrs: Record<string, string>;
      parent: MockEl | null;
      matches: string[];
      listeners: Record<string, Array<(e: unknown) => void>>;
      getAttribute(k: string): string | null;
      closest(sel: string): MockEl | null;
      addEventListener(ev: string, fn: (e: unknown) => void): void;
      dispatch(ev: string, evt: Record<string, unknown>): void;
    };
    const makeEl = (
      attrs: Record<string, string>,
      parent: MockEl | null,
      matches: string[],
    ): MockEl => ({
      attrs,
      parent,
      matches,
      listeners: {},
      getAttribute(k) {
        return k in this.attrs ? this.attrs[k]! : null;
      },
      closest(sel) {
        if (this.matches.includes(sel)) return this;
        return this.parent ? this.parent.closest(sel) : null;
      },
      addEventListener(ev, fn) {
        (this.listeners[ev] ??= []).push(fn);
      },
      dispatch(ev, evt) {
        for (const fn of this.listeners[ev] ?? []) fn(evt);
      },
    });

    const latestTable = makeEl({}, null, ['.leaderboard']);
    const latestRow = makeEl({ 'data-href': '/leaderboard/stripe/' }, latestTable, ['tr.lb-row']);
    const latestCol = makeEl({}, latestRow, ['.col-name']);
    const latestAnchor = makeEl({ href: '/leaderboard/stripe/' }, latestCol, ['a']);
    const latestText = makeEl({}, latestAnchor, []);

    const oldTable = makeEl({}, null, ['.leaderboard']);
    const oldRow = makeEl(
      { 'data-href': '/leaderboard/stripe/?scorecard=0.2.0' },
      oldTable,
      ['tr.lb-row'],
    );
    const oldCol = makeEl({}, oldRow, ['.col-name']);
    const oldAnchor = makeEl({ href: '/leaderboard/stripe/' }, oldCol, ['a']);
    const oldText = makeEl({}, oldAnchor, []);
    const oldBadge = makeEl({ href: 'https://a14y.dev/badge/?s=90' }, oldRow, [
      'a',
      '.lb-badge-link',
    ]);

    let navigatedTo: string | null = null;
    const opened: Array<[string, string]> = [];
    const context = {
      document: {
        querySelectorAll(sel: string) {
          return sel === '.leaderboard' ? [latestTable, oldTable] : [];
        },
      },
      window: {
        location: {
          get href() {
            return navigatedTo;
          },
          set href(v: string | null) {
            navigatedTo = v;
          },
        },
        open(url: string, target: string) {
          opened.push([url, target]);
        },
      },
    };

    // Simulate two LeaderboardTable components on /leaderboard/ (inline script runs twice).
    runInNewContext(scriptBody, context);
    runInNewContext(scriptBody, context);
    expect(latestTable.listeners.click).toHaveLength(1);
    expect(oldTable.listeners.click).toHaveLength(1);

    // Latest pane .col-name click stays native.
    let prevented = false;
    latestTable.dispatch('click', {
      target: latestText,
      button: 0,
      preventDefault() {
        prevented = true;
      },
    });
    expect(prevented).toBe(false);
    expect(navigatedTo).toBeNull();

    // Non-latest pane .col-name click carries ?scorecard=0.2.0.
    prevented = false;
    oldTable.dispatch('click', {
      target: oldText,
      button: 0,
      preventDefault() {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(navigatedTo).toBe('/leaderboard/stripe/?scorecard=0.2.0');

    // Modifier click and middle-click open in a new tab with ?scorecard=0.2.0.
    prevented = false;
    navigatedTo = null;
    oldTable.dispatch('click', {
      target: oldText,
      button: 0,
      metaKey: true,
      preventDefault() {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(opened).toEqual([['/leaderboard/stripe/?scorecard=0.2.0', '_blank']]);

    prevented = false;
    opened.length = 0;
    oldTable.dispatch('auxclick', {
      target: oldText,
      button: 1,
      preventDefault() {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(opened).toEqual([['/leaderboard/stripe/?scorecard=0.2.0', '_blank']]);

    // Badge link click stays native even on non-latest panes.
    prevented = false;
    navigatedTo = null;
    opened.length = 0;
    oldTable.dispatch('click', {
      target: oldBadge,
      button: 0,
      preventDefault() {
        prevented = true;
      },
    });
    expect(prevented).toBe(false);
    expect(navigatedTo).toBeNull();
    expect(opened).toEqual([]);
  });
});
