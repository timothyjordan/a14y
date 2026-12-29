import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SCORECARDS } from '@a14y/core';
import {
  HTML_DERIVED_PAGES,
  markdownMirrorsIntegration,
  readRenderedMetadata,
  resolvePagesSlug,
  renderShippedVersionsList,
  renderScorecardVersionChecks,
  renderScorecardDiffSection,
  renderDraftChangesPage,
  renderFrozenChangesPage,
} from '../src/integrations/markdown-mirrors';
import {
  getDraftScorecardVersion,
  getLatestScorecardVersion,
} from '../src/lib/scorecard-data';
import { getPageLastmod } from '../src/lib/page-lastmod';

describe('markdown-mirrors helpers', () => {
  describe('HTML_DERIVED_PAGES', () => {
    // These data-driven / interactive .astro pages have no markdown
    // source. They must be registered here so their mirrors are
    // generated from the rendered HTML (full content) instead of
    // falling through to the legacy stub fallback. Regression guard
    // for the research case study, research index, leaderboard, and
    // badge mirrors that used to be served as stubs.
    it.each([
      ['research', 'research/index.html'],
      ['research/q4-2026-trends', 'research/q4-2026-trends/index.html'],
      ['research/scorecard-evals', 'research/scorecard-evals/index.html'],
      ['research/llms-txt-linking', 'research/llms-txt-linking/index.html'],
      ['research/per-feature-ablation', 'research/per-feature-ablation/index.html'],
      ['research/state-of-agent-readability', 'research/state-of-agent-readability/index.html'],
      ['research/web', 'research/web/index.html'],
      ['leaderboard', 'leaderboard/index.html'],
      ['badge', 'badge/index.html'],
      ['badge/how-to-embed', 'badge/how-to-embed/index.html'],
    ])('routes %s to its rendered HTML', (cleanPath, htmlFile) => {
      expect(HTML_DERIVED_PAGES[cleanPath]).toBe(htmlFile);
    });

    it('registers every static .astro page under src/pages/research/', async () => {
      const researchPagesDir = nodePath.resolve(
        fileURLToPath(import.meta.url),
        '../../src/pages/research',
      );
      const entries = await fs.readdir(researchPagesDir, { withFileTypes: true });
      const staticAstroFiles = entries
        .filter((e) => e.isFile() && e.name.endsWith('.astro') && !e.name.startsWith('['))
        .map((e) => e.name);
      expect(staticAstroFiles.length).toBeGreaterThan(0);

      for (const file of staticAstroFiles) {
        const slug = file.slice(0, -'.astro'.length);
        const cleanPath = slug === 'index' ? 'research' : `research/${slug}`;
        const expectedHtml = `${cleanPath}/index.html`;
        expect(HTML_DERIVED_PAGES[cleanPath]).toBe(expectedHtml);
      }
    });

    it('does not also claim these paths as pages-collection entries', () => {
      // A page is either HTML-derived or pages-collection-backed, not
      // both. resolvePagesSlug must stay null for the HTML-derived set
      // so the integration takes the Turndown branch.
      for (const cleanPath of Object.keys(HTML_DERIVED_PAGES)) {
        expect(resolvePagesSlug(cleanPath)).toBeNull();
      }
    });
  });

  describe('resolvePagesSlug', () => {
    it('returns null for HTML-derived pages (index, spec)', () => {
      // The landing page and /spec/ are authored as .astro and have
      // their mirrors generated via Turndown from the rendered HTML
      // — not from a `pages` collection entry.
      expect(resolvePagesSlug('')).toBeNull();
      expect(resolvePagesSlug('spec')).toBeNull();
    });

    it('maps prose-heavy pages to their content collection slugs', () => {
      expect(resolvePagesSlug('glossary')).toBe('glossary');
      expect(resolvePagesSlug('release-notes')).toBe('release-notes');
      expect(resolvePagesSlug('privacy')).toBe('privacy');
      expect(resolvePagesSlug('scorecards')).toBe('scorecards');
    });

    it('maps any /scorecards/<version>/ to "scorecards-version"', () => {
      expect(resolvePagesSlug('scorecards/0.2.0')).toBe('scorecards-version');
      expect(resolvePagesSlug('scorecards/1.0.0')).toBe('scorecards-version');
    });

    it('maps /scorecards/<version>/changes/ to "scorecards-version-changes"', () => {
      expect(resolvePagesSlug('scorecards/draft/changes')).toBe('scorecards-version-changes');
      expect(resolvePagesSlug('scorecards/0.3.0/changes')).toBe('scorecards-version-changes');
      expect(resolvePagesSlug('scorecards/0.4.0-draft/changes')).toBe('scorecards-version-changes');
    });

    it('returns null for check-detail and unknown paths', () => {
      expect(resolvePagesSlug('scorecards/0.2.0/checks/foo')).toBeNull();
      expect(resolvePagesSlug('made-up-path')).toBeNull();
    });
  });

  describe('renderShippedVersionsList', () => {
    it('emits a "## Shipped versions" heading and a bullet per scorecard', () => {
      const out = renderShippedVersionsList();
      expect(out).toMatch(/^## Shipped versions/m);
      const latest = getLatestScorecardVersion();
      expect(out).toContain(`v${latest} (latest)`);
      expect(out).toContain(`/scorecards/${latest}/`);
      expect(out).toContain('checks pinned');
    });

    it('tags getLatestScorecardVersion() as (latest) rather than published[0]', () => {
      const latest = getLatestScorecardVersion();
      const baseManifest = SCORECARDS[latest];
      SCORECARDS['0.1.0'] = {
        ...baseManifest,
        version: '0.1.0',
        releasedAt: '2025-01-01',
        description: 'Older synthetic scorecard',
      };
      try {
        const out = renderShippedVersionsList();
        expect(out).toContain(`v${latest} (latest)`);
        expect(out).toContain('[v0.1.0](/scorecards/0.1.0/)');
        expect(out).not.toContain('v0.1.0 (latest)');
      } finally {
        delete SCORECARDS['0.1.0'];
      }
    });
  });

  describe('markdownMirrorsIntegration doc_version', () => {
    it('uses getLatestScorecardVersion() instead of published[0] for doc_version', async () => {
      const latest = getLatestScorecardVersion();
      const baseManifest = SCORECARDS[latest];
      SCORECARDS['0.1.0'] = {
        ...baseManifest,
        version: '0.1.0',
        releasedAt: '2025-01-01',
        description: 'Older synthetic scorecard',
      };
      const tmpDist = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'a14y-mirror-ver-'));
      try {
        await fs.mkdir(nodePath.join(tmpDist, 'research/web'), { recursive: true });
        await fs.writeFile(
          nodePath.join(tmpDist, 'research/web/index.html'),
          '<html><head><title>Web leaderboard</title><meta name="description" content="Bulk scan"></head><body><main><h1>How agent-ready is the web?</h1><p>Content.</p></main></body></html>',
          'utf8',
        );
        const integration = markdownMirrorsIntegration();
        const doneHook = integration.hooks['astro:build:done'];
        expect(doneHook).toBeDefined();
        await doneHook!({
          dir: pathToFileURL(tmpDist),
          pages: [{ pathname: 'research/web/' }],
        } as unknown as Parameters<NonNullable<typeof doneHook>>[0]);

        const md = await fs.readFile(nodePath.join(tmpDist, 'research/web.md'), 'utf8');
        expect(md).toContain(`doc_version: ${latest}`);
        expect(md).not.toContain('doc_version: 0.1.0');
        expect(md).toContain(`last_updated: ${getPageLastmod('/research/web/')}`);
        expect(md).toContain('# How agent-ready is the web?');
      } finally {
        delete SCORECARDS['0.1.0'];
        await fs.rm(tmpDist, { recursive: true, force: true });
      }
    });

    it('emits deterministic per-page last_updated dates for pages and retired draft stubs', async () => {
      const tmpDist = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'a14y-mirror-lastmod-'));
      try {
        const integration = markdownMirrorsIntegration();
        const doneHook = integration.hooks['astro:build:done'];
        expect(doneHook).toBeDefined();
        await doneHook!({
          dir: pathToFileURL(tmpDist),
          pages: [
            { pathname: 'glossary/' },
            { pathname: 'scorecards/0.2.0/' },
          ],
        } as unknown as Parameters<NonNullable<typeof doneHook>>[0]);

        const glossaryMd = await fs.readFile(nodePath.join(tmpDist, 'glossary.md'), 'utf8');
        const sc02Md = await fs.readFile(nodePath.join(tmpDist, 'scorecards/0.2.0.md'), 'utf8');
        const retiredDraftMd = await fs.readFile(
          nodePath.join(tmpDist, 'scorecards/0.3.0-draft.md'),
          'utf8',
        );

        const expectedGlossary = getPageLastmod('/glossary/');
        const expected02 = getPageLastmod('/scorecards/0.2.0/');
        const expected03 = getPageLastmod('/scorecards/0.3.0/');

        expect(glossaryMd).toContain(`last_updated: ${expectedGlossary}`);
        expect(sc02Md).toContain(`last_updated: ${expected02}`);
        expect(retiredDraftMd).toContain(`last_updated: ${expected03}`);
        expect(new Set([expectedGlossary, expected02, expected03]).size).toBeGreaterThanOrEqual(2);
      } finally {
        await fs.rm(tmpDist, { recursive: true, force: true });
      }
    });
  });

  describe('renderScorecardVersionChecks', () => {
    it('emits both Site checks and Page checks sections with grouped bullet links', () => {
      const latest = getLatestScorecardVersion();
      const out = renderScorecardVersionChecks(latest);
      expect(out).toMatch(/^## Site checks/m);
      expect(out).toMatch(/^## Page checks/m);
      // Site groups produce ### subheadings.
      expect(out).toMatch(/^### /m);
      // Each check links to its mirror at the .md suffix.
      expect(out).toMatch(/\[`[^`]+`\]\(\/scorecards\/[^/]+\/checks\/[^)]+\.md\)/);
    });

    it('resolves the "draft" alias to the current draft scorecard', () => {
      // Should not throw — the alias is resolved by getScorecardByVersion.
      const out = renderScorecardVersionChecks('draft');
      expect(out).toMatch(/^## Site checks/m);
    });
  });

  describe('renderShippedVersionsList draft section', () => {
    it('emits a "## Draft" section with a link to the concrete draft scorecard version', () => {
      const out = renderShippedVersionsList();
      const draftVersion = getDraftScorecardVersion();
      expect(out).toMatch(/^## Draft/m);
      expect(out).toContain('(draft)');
      expect(out).toContain(`/scorecards/${draftVersion}/`);
      expect(out).not.toContain('/scorecards/draft/');
    });
  });

  describe('renderScorecardDiffSection', () => {
    it('emits a "## Changes vs v<latest>" heading and empty state when the draft matches latest', () => {
      const out = renderScorecardDiffSection(getDraftScorecardVersion());
      const latest = getLatestScorecardVersion();
      expect(out).toMatch(new RegExp(`^## Changes vs v${latest.replace(/\./g, '\\.')}`, 'm'));
      expect(out).toContain('No changes yet');
    });

    it('renders Added and Methodology subheadings when the draft diverges from latest', () => {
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
        // Using a valid registry pin verifies both methodology and check-level sections render.
        const out = renderScorecardDiffSection(draftVersion);
        expect(out).not.toContain('No changes yet');
        expect(out).toMatch(/^### Methodology/m);
        expect(out).toContain('/scorecards/scoring/per-check-mean-v1/');
        expect(out).toContain('/scorecards/scoring/flat-pool-v1/');
        expect(out).toMatch(/^### Bumped/m);
        expect(out).toContain('llms-txt.exists');
      } finally {
        SCORECARDS[draftVersion] = original;
      }
    });
  });

  describe('renderDraftChangesPage', () => {
    it('mentions the latest published version and renders the empty state when reseeded', () => {
      const out = renderDraftChangesPage(getDraftScorecardVersion());
      const latest = getLatestScorecardVersion();
      expect(out).toContain(`v${latest}`);
      expect(out).toContain(`/scorecards/${latest}/`);
      expect(out).toContain('No contributions yet');
    });

    it('lists diverged checks and methodology changes under a Changes heading', () => {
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
        const out = renderDraftChangesPage(draftVersion);
        expect(out).not.toContain('No contributions yet');
        expect(out).toMatch(/^## Changes/m);
        expect(out).toContain('**Methodology**');
        expect(out).toContain('/scorecards/scoring/per-check-mean-v1/');
        expect(out).toContain('/scorecards/scoring/flat-pool-v1/');
        expect(out).toContain('llms-txt.exists');
      } finally {
        SCORECARDS[draftVersion] = original;
      }
    });
  });

  describe('renderFrozenChangesPage', () => {
    // Regression for the dropdown-404 bug (TJ-598): /<frozen>/changes/ used
    // to 404 because the page only existed for the draft. The mirror needs
    // to emit a static pointer body so direct-link + dropdown switches both
    // resolve to real markdown.
    it('frames v0.2.0 (first release) as "no predecessor to diff against"', () => {
      const out = renderFrozenChangesPage('0.2.0');
      const draftVersion = getDraftScorecardVersion();
      expect(out).toContain('v0.2.0');
      expect(out).toContain('first scorecard release');
      expect(out).toContain(`/scorecards/${draftVersion}/changes/`);
      expect(out).not.toContain('/scorecards/draft/changes/');
      expect(out).not.toContain('**Added**');
      expect(out).not.toContain('**Bumped**');
      expect(out).not.toContain('successor to');
    });

    it('frames v0.3.0 as the successor to v0.2.0 and links to release notes', () => {
      const out = renderFrozenChangesPage('0.3.0');
      const draftVersion = getDraftScorecardVersion();
      expect(out).toContain('v0.3.0');
      expect(out).toContain('successor to [v0.2.0](/scorecards/0.2.0/)');
      expect(out).toContain('/release-notes/');
      expect(out).toContain(`/scorecards/${draftVersion}/changes/`);
      expect(out).not.toContain('/scorecards/draft/changes/');
      expect(out).not.toContain('first scorecard release');
    });
  });

});

/**
 * The fallback mirror branch (any page with no `pages` collection entry
 * and no HTML_DERIVED_PAGES registration) used to derive frontmatter
 * from the URL slug. All 326 /leaderboard/<slug>/ pages land there, so
 * every one of them got `title: Stripe` and a boilerplate description,
 * discarding the metadata the page had already worked out. TJ-1348
 * makes the fallback read the rendered page instead.
 */
describe('readRenderedMetadata', () => {
  let distDir: string;

  beforeAll(async () => {
    distDir = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'a14y-mirror-test-'));
    const write = async (cleanPath: string, html: string) => {
      const dir = nodePath.join(distDir, cleanPath);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(nodePath.join(dir, 'index.html'), html, 'utf8');
    };
    await write(
      'leaderboard/merriam-webster',
      '<html><head><title>Merriam-Webster: llms.txt, robots.txt and sitemap.xml · a14y</title>' +
        '<meta name="description" content="Merriam-Webster scores 52/100 for agent readability."></head></html>',
    );
    // A site name carrying an ampersand: the HTML is correctly escaped,
    // and each field is escaped by a different rule.
    await write(
      'leaderboard/mckinsey',
      '<html><head><title>McKinsey &amp; Company: llms.txt · a14y</title>' +
        '<meta name="description" content="McKinsey &#38; Company scores 29/100."></head></html>',
    );
    await write('leaderboard/bare', '<html><body>no head metadata</body></html>');
  });

  afterAll(async () => {
    await fs.rm(distDir, { recursive: true, force: true });
  });

  it('reads the rendered title and description for a built page', async () => {
    const meta = await readRenderedMetadata(distDir, 'leaderboard/merriam-webster');
    expect(meta).not.toBeNull();
    expect(meta!.title).toBe('Merriam-Webster: llms.txt, robots.txt and sitemap.xml · a14y');
    expect(meta!.description).toBe('Merriam-Webster scores 52/100 for agent readability.');
  });

  it('decodes entities so frontmatter carries text, not markup', async () => {
    const meta = await readRenderedMetadata(distDir, 'leaderboard/mckinsey');
    expect(meta!.title).toContain('McKinsey & Company');
    expect(meta!.description).toContain('McKinsey & Company');
    for (const entity of ['&amp;', '&#38;']) {
      expect(meta!.title).not.toContain(entity);
      expect(meta!.description).not.toContain(entity);
    }
  });

  it('returns null for a route with no built HTML, so the caller can fall back', async () => {
    expect(await readRenderedMetadata(distDir, 'leaderboard/does-not-exist')).toBeNull();
  });

  it('returns null when the page carries neither title nor description', async () => {
    expect(await readRenderedMetadata(distDir, 'leaderboard/bare')).toBeNull();
  });
});
