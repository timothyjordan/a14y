import { describe, expect, it } from 'vitest';
import { makeSiteCtx } from './_helpers';
import { createHttpClient } from '../src/fetch/httpClient';
import type { HttpFetchOptions } from '../src/fetch/types';
import type { SiteCheckContext, SiteCheckSpec } from '../src/scorecard/types';

import {
  llmsTxtExists,
  llmsTxtContentType,
  llmsTxtNonEmpty,
  llmsTxtMdExtensions,
} from '../src/checks/site/llmsTxt';
import {
  robotsTxtExists,
  robotsTxtAllowsAiBots,
  robotsTxtAllowsLlmsTxt,
} from '../src/checks/site/robotsTxt';
import {
  loadSitemapXml,
  sitemapXmlExists,
  sitemapXmlValid,
  sitemapXmlHasLastmod,
} from '../src/checks/site/sitemapXml';
import { sitemapMdExists, sitemapMdHasStructure } from '../src/checks/site/sitemapMd';
import { agentsMdExists, agentsMdHasMinSections } from '../src/checks/site/agentsMd';
import {
  discoveryNoDuplicateContent,
  CANONICAL_INDEX_KEY,
} from '../src/checks/site/duplicateContent';
import { discoveryInPageLink, AGENT_LINKS_INDEX_KEY } from '../src/checks/site/inPageLink';
import {
  botPolicyContentSignals,
  botPolicyGranularAiBotRules,
} from '../src/checks/site/botPolicy';
import {
  wellKnownAgentSkills,
  wellKnownMcp,
  wellKnownApiCatalog,
  wellKnownOauthProtectedResource,
  wellKnownAgentCard,
} from '../src/checks/site/wellKnownCapabilities';
import { getCheck } from '../src/scorecard/registry';
import { DISCOVERY_INDEXED_KEY } from '../src/checks/page/discovery';

const BASE = 'https://example.com';

function run(spec: SiteCheckSpec, ctx: ReturnType<typeof makeSiteCtx>) {
  return spec.implementations['1.0.0'].run(ctx);
}

describe('site/llmsTxt', () => {
  const llmsBody =
    '# Docs\n[Intro](https://example.com/intro.md)\n[API](https://example.com/api.mdx)\n';

  it('passes when llms.txt is reachable with text/plain', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/llms.txt': {
        body: llmsBody,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      },
    });
    expect((await run(llmsTxtExists, ctx)).status).toBe('pass');
    expect((await run(llmsTxtContentType, ctx)).status).toBe('pass');
    expect((await run(llmsTxtNonEmpty, ctx)).status).toBe('pass');
    expect((await run(llmsTxtMdExtensions, ctx)).status).toBe('pass');
  });

  it('falls back to llms-full.txt when llms.txt is missing', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/llms-full.txt': {
        body: llmsBody,
        headers: { 'content-type': 'text/plain' },
      },
    });
    const r = await run(llmsTxtExists, ctx);
    expect(r.status).toBe('pass');
    expect(r.message).toContain('llms-full.txt');
  });

  it('fails when llms.txt is missing entirely', async () => {
    const ctx = makeSiteCtx(BASE, {});
    expect((await run(llmsTxtExists, ctx)).status).toBe('fail');
    // Dependent checks return na rather than dragging the score down twice.
    expect((await run(llmsTxtContentType, ctx)).status).toBe('na');
    expect((await run(llmsTxtNonEmpty, ctx)).status).toBe('na');
    expect((await run(llmsTxtMdExtensions, ctx)).status).toBe('na');
  });

  it('warns when llms.txt is served with the wrong content type', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/llms.txt': {
        body: llmsBody,
        headers: { 'content-type': 'application/octet-stream' },
      },
    });
    expect((await run(llmsTxtContentType, ctx)).status).toBe('warn');
  });

  it('fails md-extensions when links point at .html', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/llms.txt': {
        body: '[Bad](https://example.com/page.html)\n',
        headers: { 'content-type': 'text/plain' },
      },
    });
    expect((await run(llmsTxtMdExtensions, ctx)).status).toBe('fail');
  });

  it('finds llms.txt under the audited subpath when sitePrefix is set', async () => {
    // Subpath-hosted site at /a14y/. Origin root has no llms.txt
    // (it would belong to a different repo or owner). The user-relative
    // llms.txt lives at /a14y/llms.txt. With sitePrefix the
    // loader should prefer the subpath copy and pass.
    const ctx = makeSiteCtx(
      BASE,
      {
        'https://example.com/a14y/llms.txt': {
          body: '[Index](/a14y/index.md)\n',
          headers: { 'content-type': 'text/plain' },
        },
      },
      '/a14y',
    );
    const r = await run(llmsTxtExists, ctx);
    expect(r.status).toBe('pass');
    expect(r.message).toContain('/a14y/llms.txt');
  });

  it('still finds llms.txt at the origin root when sitePrefix is empty', async () => {
    // Backward-compat: every existing test passes ctx without a
    // sitePrefix, behaviour must be unchanged. This explicit test
    // documents the invariant.
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/llms.txt': {
        body: '[Index](https://example.com/index.md)\n',
        headers: { 'content-type': 'text/plain' },
      },
    });
    expect((await run(llmsTxtExists, ctx)).status).toBe('pass');
  });
});

describe('site/robotsTxt', () => {
  it('passes when robots.txt is missing (implicit allow)', async () => {
    const ctx = makeSiteCtx(BASE, {});
    expect((await run(robotsTxtExists, ctx)).status).toBe('fail');
    expect((await run(robotsTxtAllowsAiBots, ctx)).status).toBe('pass');
    expect((await run(robotsTxtAllowsLlmsTxt, ctx)).status).toBe('pass');
  });

  it('fails allows-ai-bots when robots.txt disallows ClaudeBot', async () => {
    const robots = `User-agent: ClaudeBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n`;
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': { body: robots },
    });
    expect((await run(robotsTxtExists, ctx)).status).toBe('pass');
    const r = await run(robotsTxtAllowsAiBots, ctx);
    expect(r.status).toBe('fail');
    expect(r.message).toContain('ClaudeBot');
  });

  it('fails allows-llms-txt when robots.txt disallows /llms.txt', async () => {
    const robots = `User-agent: *\nDisallow: /llms.txt\n`;
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': { body: robots },
    });
    expect((await run(robotsTxtAllowsLlmsTxt, ctx)).status).toBe('fail');
  });
});

describe('site/robotsTxt behind a cross-host redirect', () => {
  // fastmail.com's shape: the apex /robots.txt 302s to www, and the scan
  // targets the apex.
  async function expectRedirectedRobots(
    version: string,
    robots: string,
    expected: { aiBots: string; llmsTxt: string },
  ) {
    const ctx = makeSiteCtx('https://example.com/', {
      'https://example.com/robots.txt': { redirectTo: 'https://www.example.com/robots.txt' },
      'https://www.example.com/robots.txt': { body: robots },
    });
    expect({
      aiBots: (await robotsTxtAllowsAiBots.implementations[version].run(ctx)).status,
      llmsTxt: (await robotsTxtAllowsLlmsTxt.implementations[version].run(ctx)).status,
    }).toEqual(expected);
  }

  const commentsOnly = '# Content signals live here, but there are no rules.\n';

  it('1.1.0 passes a comment-only robots.txt', () =>
    expectRedirectedRobots('1.1.0', commentsOnly, { aiBots: 'pass', llmsTxt: 'pass' }));

  it('1.1.0 still enforces rules served from the redirect target', () =>
    expectRedirectedRobots(
      '1.1.0',
      'User-agent: ClaudeBot\nDisallow: /\n\nUser-agent: *\nDisallow: /llms.txt\n',
      { aiBots: 'fail', llmsTxt: 'fail' },
    ));

  it('1.0.0 keeps its frozen behavior and reports everything blocked', () =>
    expectRedirectedRobots('1.0.0', commentsOnly, { aiBots: 'fail', llmsTxt: 'fail' }));
});

describe('site/sitemapXml', () => {
  const urlset = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://example.com/a</loc><lastmod>2026-01-01</lastmod></url>
    <url><loc>https://example.com/b</loc><lastmod>2026-01-02</lastmod></url>
  </urlset>`;

  it('passes for a valid urlset with lastmod', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/sitemap.xml': { body: urlset },
    });
    expect((await run(sitemapXmlExists, ctx)).status).toBe('pass');
    expect((await run(sitemapXmlValid, ctx)).status).toBe('pass');
    expect((await run(sitemapXmlHasLastmod, ctx)).status).toBe('pass');
  });

  it('fails when sitemap is missing', async () => {
    const ctx = makeSiteCtx(BASE, {});
    expect((await run(sitemapXmlExists, ctx)).status).toBe('fail');
    expect((await run(sitemapXmlValid, ctx)).status).toBe('na');
  });

  it('fails has-lastmod when entries omit lastmod', async () => {
    const noLastmod = `<?xml version="1.0"?><urlset>
      <url><loc>https://example.com/a</loc></url>
    </urlset>`;
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/sitemap.xml': { body: noLastmod },
    });
    expect((await run(sitemapXmlHasLastmod, ctx)).status).toBe('fail');
  });

  it('follows a sitemapindex in parallel and tolerates a stuck child', async () => {
    // 30 child sitemaps; one of them never resolves. Concurrency 8 means a
    // single hang shouldn't block more than one slot, so the other 29
    // should still complete and the loader should return their merged
    // entries without throwing.
    const N = 30;
    const STUCK = 17;
    const indexBody = `<?xml version="1.0"?><sitemapindex>${Array.from(
      { length: N },
      (_, i) => `<sitemap><loc>https://example.com/s_${i}.xml</loc></sitemap>`,
    ).join('')}</sitemapindex>`;

    type Route = { body: string; status?: number; headers?: Record<string, string> };
    const routes: Record<string, Route> = {
      'https://example.com/sitemap.xml': { body: indexBody },
    };
    for (let i = 0; i < N; i++) {
      if (i === STUCK) continue;
      routes[`https://example.com/s_${i}.xml`] = {
        body: `<?xml version="1.0"?><urlset><url><loc>https://example.com/p${i}</loc><lastmod>2026-01-01</lastmod></url></urlset>`,
      };
    }
    // Build a custom HttpClient that delegates to the fake routes but hangs
    // for the STUCK child until its signal aborts (or 2s elapses as a test
    // safety net) — we want to verify resilience, not block the suite.
    const baseCtx = makeSiteCtx(BASE, routes);
    const wrappedHttp = {
      async fetch(url: string) {
        if (url === `https://example.com/s_${STUCK}.xml`) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          throw new Error('simulated stall');
        }
        return baseCtx.http.fetch(url);
      },
      async fetchPage(url: string) {
        return baseCtx.http.fetchPage(url);
      },
    };
    const ctx = { ...baseCtx, http: wrappedHttp };

    const start = Date.now();
    const result = await run(sitemapXmlValid, ctx);
    const elapsed = Date.now() - start;
    expect(result.status).toBe('pass');
    // 30 children sequentially × 200ms stall ≈ 6s; with concurrency 8 the
    // stall only blocks one slot so total stays well under that.
    expect(elapsed).toBeLessThan(2_000);

    // has-lastmod should reflect the 29 healthy children.
    const lastmod = await run(sitemapXmlHasLastmod, ctx);
    expect(lastmod.status).toBe('pass');
    expect(lastmod.message).toContain(`${N - 1} entries`);
  });

  it('skips off-origin and non-http(s) child sitemaps in a sitemapindex', async () => {
    const indexBody = `<?xml version="1.0"?><sitemapindex>
      <sitemap><loc>https://example.com/good.xml</loc></sitemap>
      <sitemap><loc>https://evil.com/ssrf.xml</loc></sitemap>
      <sitemap><loc>http://169.254.169.254/latest/meta-data</loc></sitemap>
      <sitemap><loc>file:///etc/passwd</loc></sitemap>
    </sitemapindex>`;
    const baseCtx = makeSiteCtx(BASE, {
      'https://example.com/sitemap.xml': { body: indexBody },
      'https://example.com/good.xml': {
        body: `<urlset><url><loc>https://example.com/p1</loc><lastmod>2026-01-01</lastmod></url></urlset>`,
      },
      'https://evil.com/ssrf.xml': {
        body: `<urlset><url><loc>https://evil.com/pwn</loc><lastmod>2026-01-01</lastmod></url></urlset>`,
      },
    });
    const fetchedUrls: string[] = [];
    const ctx = {
      ...baseCtx,
      http: {
        async fetch(url: string) {
          fetchedUrls.push(url);
          return baseCtx.http.fetch(url);
        },
        fetchPage: baseCtx.http.fetchPage,
      },
    };

    const res = await loadSitemapXml(ctx);
    expect(res.found).toBe(true);
    expect(res.parsed).toBe(true);
    expect(res.raw).toBeUndefined();
    expect(res.urls).toEqual(['https://example.com/p1']);
    expect(fetchedUrls).toEqual([
      'https://example.com/sitemap.xml',
      'https://example.com/good.xml',
    ]);
  });

  it('retains all URLs across multi-child sitemapindexes in deterministic child order and caps per sitemap file', async () => {
    // Two children with 30,000 URLs each -> 60,000 total entries.
    // The 50,000 cap is per sitemap file (per sitemaps.org protocol), so all
    // 60,000 entries must be retained, and even when c2 resolves before c1,
    // entries must be flattened in deterministic child index order (c1 then c2).
    const makeChild = (prefix: string, count: number) => {
      const parts = ['<urlset>'];
      for (let i = 0; i < count; i++) {
        parts.push(`<url><loc>https://example.com/${prefix}/${i}</loc></url>`);
      }
      parts.push('</urlset>');
      return parts.join('');
    };
    const baseCtx = makeSiteCtx(BASE, {
      'https://example.com/sitemap.xml': {
        body: `<sitemapindex>
          <sitemap><loc>https://example.com/c1.xml</loc></sitemap>
          <sitemap><loc>https://example.com/c2.xml</loc></sitemap>
        </sitemapindex>`,
      },
      'https://example.com/c1.xml': { body: makeChild('a', 30_000) },
      'https://example.com/c2.xml': { body: makeChild('b', 30_000) },
    });
    const ctx: SiteCheckContext = {
      ...baseCtx,
      http: {
        async fetch(url: string, options?: HttpFetchOptions) {
          if (url === 'https://example.com/c1.xml') {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          return baseCtx.http.fetch(url, options);
        },
        fetchPage: baseCtx.http.fetchPage,
      },
    };

    const res = await loadSitemapXml(ctx);
    expect(res.found).toBe(true);
    expect(res.entries?.length).toBe(60_000);
    expect(res.urls?.length).toBe(60_000);
    // Deterministic child order: all 30,000 entries from c1 precede c2.
    expect(res.urls?.[0]).toBe('https://example.com/a/0');
    expect(res.urls?.[29_999]).toBe('https://example.com/a/29999');
    expect(res.urls?.[30_000]).toBe('https://example.com/b/0');
    expect(res.urls?.[59_999]).toBe('https://example.com/b/29999');
    expect(res.entries?.[30_000]?.loc).toBe('https://example.com/b/0');
    expect(res.entries?.[59_999]?.loc).toBe('https://example.com/b/29999');

    // A single sitemap file exceeding 50,000 URLs is still capped at 50,000.
    const singleCtx = makeSiteCtx(BASE, {
      'https://example.com/sitemap.xml': { body: makeChild('s', 50_005) },
    });
    const singleRes = await loadSitemapXml(singleCtx);
    expect(singleRes.found).toBe(true);
    expect(singleRes.entries?.length).toBe(50_000);
    expect(singleRes.urls?.length).toBe(50_000);
    expect(singleRes.urls?.[49_999]).toBe('https://example.com/s/49999');
  });

  it('follows child sitemaps on the redirected host (apex -> www) while still rejecting third-party hosts', async () => {
    const indexBody = `<?xml version="1.0"?><sitemapindex>
      <sitemap><loc>https://www.example.com/sitemap-posts.xml</loc></sitemap>
      <sitemap><loc>https://evil.example/ssrf.xml</loc></sitemap>
      <sitemap><loc>file:///etc/passwd</loc></sitemap>
    </sitemapindex>`;
    const childBody = `<?xml version="1.0"?><urlset>
      <url><loc>https://www.example.com/post-1</loc><lastmod>2026-01-01</lastmod></url>
    </urlset>`;

    const fetchedUrls: string[] = [];
    const fetchImpl = async (url: string): Promise<Response> => {
      fetchedUrls.push(url);
      if (url === 'https://example.com/sitemap.xml') {
        return new Response(null, {
          status: 301,
          headers: { location: 'https://www.example.com/sitemap.xml' },
        });
      }
      if (url === 'https://www.example.com/sitemap.xml') {
        return new Response(indexBody, {
          status: 200,
          headers: { 'content-type': 'application/xml' },
        });
      }
      if (url === 'https://www.example.com/sitemap-posts.xml') {
        return new Response(childBody, {
          status: 200,
          headers: { 'content-type': 'application/xml' },
        });
      }
      return new Response('', { status: 404 });
    };

    const ctx: SiteCheckContext = {
      scope: 'site',
      baseUrl: BASE,
      http: createHttpClient({ fetchImpl }),
      shared: new Map(),
    };

    const res = await loadSitemapXml(ctx);
    expect(res.found).toBe(true);
    expect(res.parsed).toBe(true);
    expect(res.url).toBe('https://www.example.com/sitemap.xml');
    expect(res.urls).toEqual(['https://www.example.com/post-1']);
    expect(fetchedUrls).toEqual([
      'https://example.com/sitemap.xml',
      'https://www.example.com/sitemap.xml',
      'https://www.example.com/sitemap-posts.xml',
    ]);
  });

  it('requests sitemaps and child sitemaps with the 50 MB protocol maxBodyBytes cap', async () => {
    const baseCtx = makeSiteCtx(BASE, {
      'https://example.com/sitemap.xml': {
        body: `<sitemapindex><sitemap><loc>https://example.com/child.xml</loc></sitemap></sitemapindex>`,
      },
      'https://example.com/child.xml': {
        body: `<urlset><url><loc>https://example.com/a</loc></url></urlset>`,
      },
    });
    const calls: Array<{ url: string; options?: HttpFetchOptions }> = [];
    const ctx: SiteCheckContext = {
      ...baseCtx,
      http: {
        async fetch(url: string, options?: HttpFetchOptions) {
          calls.push({ url, options });
          return baseCtx.http.fetch(url, options);
        },
        fetchPage: baseCtx.http.fetchPage,
      },
    };

    const res = await loadSitemapXml(ctx);
    expect(res.found).toBe(true);
    expect(calls).toEqual([
      { url: 'https://example.com/sitemap.xml', options: { maxBodyBytes: 50 * 1024 * 1024 } },
      { url: 'https://example.com/child.xml', options: { maxBodyBytes: 50 * 1024 * 1024 } },
    ]);
  });
});

describe('site/sitemapMd', () => {
  it('passes for a sitemap.md with headings and links', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/sitemap.md': {
        body: '# Site\n\n## Docs\n- [intro](/intro.md)\n',
      },
    });
    expect((await run(sitemapMdExists, ctx)).status).toBe('pass');
    expect((await run(sitemapMdHasStructure, ctx)).status).toBe('pass');
  });

  it('fails has-structure when sitemap.md is missing headings', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/sitemap.md': { body: 'just text, no markup' },
    });
    expect((await run(sitemapMdHasStructure, ctx)).status).toBe('fail');
  });
});

describe('site/agentsMd', () => {
  const body = `# Project\n## Installation\nrun \`npm install\`\n## Usage\nimport it.\n`;

  it('passes when AGENTS.md exists with install + usage sections', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/AGENTS.md': { body },
    });
    expect((await run(agentsMdExists, ctx)).status).toBe('pass');
    expect((await run(agentsMdHasMinSections, ctx)).status).toBe('pass');
  });

  it('falls back to .cursorrules', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.cursorrules': { body },
    });
    expect((await run(agentsMdExists, ctx)).status).toBe('pass');
  });

  it('fails has-min-sections when only one section is present', async () => {
    const oneSection = `# Project\n## Installation\nrun foo\n`;
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/AGENTS.md': { body: oneSection },
    });
    expect((await run(agentsMdHasMinSections, ctx)).status).toBe('fail');
  });
});

describe('discovery.no-duplicate-content', () => {
  // Helper: build a site context with the runner-provided shared keys
  // already populated, simulating an after-pages firing.
  function withCanonicalIndex(
    pairs: [originalUrl: string, canonical: string][],
    opts: { siteMode?: boolean } = { siteMode: true },
  ) {
    const ctx = makeSiteCtx(BASE, {});
    if (opts.siteMode !== false) {
      ctx.shared.set(DISCOVERY_INDEXED_KEY, new Set(pairs.map(([u]) => u)));
    }
    ctx.shared.set(CANONICAL_INDEX_KEY, new Map(pairs));
    return ctx;
  }

  it('declares phase: after-pages so the runner defers it past page fan-out', () => {
    expect(
      discoveryNoDuplicateContent.implementations['1.0.0'].phase,
    ).toBe('after-pages');
  });

  it('passes when every announced URL has a distinct canonical', async () => {
    const ctx = withCanonicalIndex([
      ['https://example.com/a', 'https://example.com/a'],
      ['https://example.com/b', 'https://example.com/b'],
      ['https://example.com/c', 'https://example.com/c'],
    ]);
    const r = await run(discoveryNoDuplicateContent, ctx);
    expect(r.status).toBe('pass');
    expect(r.message).toMatch(/3 URLs/);
  });

  it('fails when two URLs share the same canonical', async () => {
    const ctx = withCanonicalIndex([
      ['https://example.com/page', 'https://example.com/page'],
      ['https://example.com/page?ref=nav', 'https://example.com/page'],
      ['https://example.com/other', 'https://example.com/other'],
    ]);
    const r = await run(discoveryNoDuplicateContent, ctx);
    expect(r.status).toBe('fail');
    expect(r.message).toMatch(/1 canonical group/);
    expect(r.message).toContain('https://example.com/page');
  });

  it('returns na in single-page mode (no DISCOVERY_INDEXED_KEY published)', async () => {
    const ctx = withCanonicalIndex(
      [['https://example.com/only', 'https://example.com/only']],
      { siteMode: false },
    );
    expect((await run(discoveryNoDuplicateContent, ctx)).status).toBe('na');
  });

  it('returns na when the canonical index is missing entirely', async () => {
    const ctx = makeSiteCtx(BASE, {});
    ctx.shared.set(DISCOVERY_INDEXED_KEY, new Set<string>());
    expect((await run(discoveryNoDuplicateContent, ctx)).status).toBe('na');
  });
});

describe('discovery.in-page-link', () => {
  // Helper: build a site context with the runner-provided shared keys
  // already populated, simulating an after-pages firing.
  function withAgentLinks(
    pairs: [originalUrl: string, hasLink: boolean][],
    opts: { siteMode?: boolean; sitePrefix?: string } = {},
  ) {
    const ctx = makeSiteCtx(BASE, {}, opts.sitePrefix);
    if (opts.siteMode !== false) {
      ctx.shared.set(DISCOVERY_INDEXED_KEY, new Set(pairs.map(([u]) => u)));
    }
    ctx.shared.set(AGENT_LINKS_INDEX_KEY, new Map(pairs));
    return ctx;
  }

  it('declares phase: after-pages so the runner defers it past page fan-out', () => {
    expect(discoveryInPageLink.implementations['1.0.0'].phase).toBe('after-pages');
  });

  it('passes when the homepage links to an agent file', async () => {
    const ctx = withAgentLinks([
      ['https://example.com/', true],
      ['https://example.com/about', false],
    ]);
    expect((await run(discoveryInPageLink, ctx)).status).toBe('pass');
  });

  it('passes when a first-level page (e.g. /docs) links to an agent file', async () => {
    const ctx = withAgentLinks([
      ['https://example.com/', false],
      ['https://example.com/docs', true],
    ]);
    expect((await run(discoveryInPageLink, ctx)).status).toBe('pass');
  });

  it('warns when only a deeper page links to an agent file', async () => {
    const ctx = withAgentLinks([
      ['https://example.com/', false],
      ['https://example.com/docs/agents', true],
    ]);
    const r = await run(discoveryInPageLink, ctx);
    expect(r.status).toBe('warn');
    expect(r.message).toContain('https://example.com/docs/agents');
  });

  it('fails when no crawled page links to an agent file', async () => {
    const ctx = withAgentLinks([
      ['https://example.com/', false],
      ['https://example.com/docs', false],
    ]);
    expect((await run(discoveryInPageLink, ctx)).status).toBe('fail');
  });

  it('treats the subpath root as top-level for subpath-hosted sites', async () => {
    const ctx = withAgentLinks([['https://example.com/docs/', true]], {
      sitePrefix: '/docs',
    });
    expect((await run(discoveryInPageLink, ctx)).status).toBe('pass');
  });

  it('returns na in single-page mode (no DISCOVERY_INDEXED_KEY published)', async () => {
    const ctx = withAgentLinks([['https://example.com/', true]], { siteMode: false });
    expect((await run(discoveryInPageLink, ctx)).status).toBe('na');
  });

  it('returns na when no pages were recorded', async () => {
    const ctx = makeSiteCtx(BASE, {});
    ctx.shared.set(DISCOVERY_INDEXED_KEY, new Set<string>());
    ctx.shared.set(AGENT_LINKS_INDEX_KEY, new Map<string, boolean>());
    expect((await run(discoveryInPageLink, ctx)).status).toBe('na');
  });
});

// TJ-872: the 1.1.0 *.exists impls (wired into the 0.3.0-draft scorecard)
// reject soft-200 HTML so "exists" reflects a real file, while the 1.0.0 impls
// (v0.2.0) keep their any-2xx behavior.
describe('discovery *.exists 1.1.0 rejects soft-200 HTML', () => {
  const run110 = (spec: SiteCheckSpec, ctx: ReturnType<typeof makeSiteCtx>) =>
    spec.implementations['1.1.0'].run(ctx);

  const HTML_SHELL =
    '<!doctype html><html><head><title>404</title></head><body>Not found</body></html>';

  const cases: Array<{
    name: string;
    spec: SiteCheckSpec;
    url: string;
    realBody: string;
    realType: string;
  }> = [
    {
      name: 'sitemap-md.exists',
      spec: sitemapMdExists,
      url: 'https://example.com/sitemap.md',
      realBody: '# Sitemap\n- [Home](/index.md)\n',
      realType: 'text/markdown',
    },
    {
      name: 'agents-md.exists',
      spec: agentsMdExists,
      url: 'https://example.com/AGENTS.md',
      realBody: '# AGENTS\n## Installation\nnpm i\n## Usage\nrun it\n',
      realType: 'text/markdown',
    },
    {
      name: 'llms-txt.exists',
      spec: llmsTxtExists,
      url: 'https://example.com/llms.txt',
      realBody: '# Docs\n[Intro](/intro.md)\n',
      realType: 'text/plain',
    },
  ];

  for (const c of cases) {
    it(`${c.name}: passes on a real (non-HTML) file`, async () => {
      const ctx = makeSiteCtx(BASE, {
        [c.url]: { body: c.realBody, headers: { 'content-type': c.realType } },
      });
      expect((await run110(c.spec, ctx)).status).toBe('pass');
    });

    it(`${c.name}: fails on a soft-200 HTML shell`, async () => {
      const ctx = makeSiteCtx(BASE, {
        [c.url]: { body: HTML_SHELL, headers: { 'content-type': 'text/html; charset=utf-8' } },
      });
      expect((await run110(c.spec, ctx)).status).toBe('fail');
    });

    it(`${c.name}: 1.0.0 still passes on the same HTML shell (v0.2.0 unchanged)`, async () => {
      const ctx = makeSiteCtx(BASE, {
        [c.url]: { body: HTML_SHELL, headers: { 'content-type': 'text/html; charset=utf-8' } },
      });
      expect((await run(c.spec, ctx)).status).toBe('pass');
    });

    it(`${c.name}: fails when the file is absent (404)`, async () => {
      const ctx = makeSiteCtx(BASE, {});
      expect((await run110(c.spec, ctx)).status).toBe('fail');
    });
  }
});

describe('discovery companion checks 1.1.0 return N/A on soft-200 HTML', () => {
  const run110 = (spec: SiteCheckSpec, ctx: ReturnType<typeof makeSiteCtx>) =>
    spec.implementations['1.1.0'].run(ctx);

  const HTML_SHELL =
    '<!doctype html><html><head><title>404</title></head><body>Not found</body></html>';

  const cases: Array<{
    name: string;
    spec: SiteCheckSpec;
    url: string;
    realBody: string;
    realType: string;
    expectedOnMislabeledHtmlType: 'pass' | 'warn';
    expected100OnHtmlShell: 'pass' | 'warn' | 'fail';
  }> = [
    {
      name: 'llms-txt.content-type',
      spec: llmsTxtContentType,
      url: 'https://example.com/llms.txt',
      realBody: '# Docs\n- [Intro](/intro.md)\n',
      realType: 'text/plain; charset=utf-8',
      expectedOnMislabeledHtmlType: 'warn',
      expected100OnHtmlShell: 'warn',
    },
    {
      name: 'llms-txt.non-empty',
      spec: llmsTxtNonEmpty,
      url: 'https://example.com/llms.txt',
      realBody: '# Docs\n- [Intro](/intro.md)\n',
      realType: 'text/plain',
      expectedOnMislabeledHtmlType: 'pass',
      expected100OnHtmlShell: 'pass',
    },
    {
      name: 'llms-txt.md-extensions',
      spec: llmsTxtMdExtensions,
      url: 'https://example.com/llms.txt',
      realBody: '# Docs\n- [Intro](/intro.md)\n',
      realType: 'text/plain',
      expectedOnMislabeledHtmlType: 'pass',
      expected100OnHtmlShell: 'warn',
    },
    {
      name: 'sitemap-md.has-structure',
      spec: sitemapMdHasStructure,
      url: 'https://example.com/sitemap.md',
      realBody: '# Sitemap\n- [Home](/index.md)\n',
      realType: 'text/markdown',
      expectedOnMislabeledHtmlType: 'pass',
      expected100OnHtmlShell: 'fail',
    },
    {
      name: 'agents-md.has-min-sections',
      spec: agentsMdHasMinSections,
      url: 'https://example.com/AGENTS.md',
      realBody: '# AGENTS\n## Installation\nnpm i\n## Usage\nrun it\n',
      realType: 'text/markdown',
      expectedOnMislabeledHtmlType: 'pass',
      expected100OnHtmlShell: 'fail',
    },
  ];

  for (const c of cases) {
    it(`${c.name}: passes on a real (non-HTML) file`, async () => {
      const ctx = makeSiteCtx(BASE, {
        [c.url]: { body: c.realBody, headers: { 'content-type': c.realType } },
      });
      expect((await run110(c.spec, ctx)).status).toBe('pass');
    });

    it(`${c.name}: still evaluates a real markdown file mislabeled as text/html`, async () => {
      const ctx = makeSiteCtx(BASE, {
        [c.url]: {
          body: c.realBody,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      });
      expect((await run110(c.spec, ctx)).status).toBe(c.expectedOnMislabeledHtmlType);
    });

    it(`${c.name}: returns na on a soft-200 HTML shell (text/html)`, async () => {
      const ctx = makeSiteCtx(BASE, {
        [c.url]: {
          body: HTML_SHELL,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      });
      const res = await run110(c.spec, ctx);
      expect(res.status).toBe('na');
      expect(res.message).toMatch(/HTML page/);
    });

    it(`${c.name}: returns na on a soft-200 HTML shell even with text/plain header`, async () => {
      const ctx = makeSiteCtx(BASE, {
        [c.url]: {
          body: HTML_SHELL,
          headers: { 'content-type': 'text/plain' },
        },
      });
      const res = await run110(c.spec, ctx);
      expect(res.status).toBe('na');
      expect(res.message).toMatch(/HTML page/);
    });

    it(`${c.name}: 1.0.0 retains v0.2.0 behavior on the same HTML shell`, async () => {
      const ctx = makeSiteCtx(BASE, {
        [c.url]: {
          body: HTML_SHELL,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      });
      expect((await run(c.spec, ctx)).status).toBe(c.expected100OnHtmlShell);
    });

    it(`${c.name}: returns na when the file is absent (404)`, async () => {
      const ctx = makeSiteCtx(BASE, {});
      expect((await run110(c.spec, ctx)).status).toBe('na');
    });
  }
});

describe('site loader in-flight promise memoization', () => {
  it('evicts rejected loader promises from ctx.shared so retries are not poisoned', async () => {
    // An invalid baseUrl causes wellKnownCandidates to throw before any fetch,
    // exercising the rejection cleanup path.
    const badCtx = makeSiteCtx('not-a-valid-url', {});
    await expect(run(llmsTxtExists, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:llms-txt')).toBe(false);

    await expect(run(robotsTxtExists, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:robots-txt')).toBe(false);

    await expect(run(sitemapMdExists, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:sitemap-md')).toBe(false);

    await expect(run(agentsMdExists, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:agents-md')).toBe(false);

    await expect(run(wellKnownAgentSkills, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:well-known:agent-skills')).toBe(false);

    await expect(run(wellKnownMcp, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:well-known:mcp')).toBe(false);

    await expect(run(wellKnownApiCatalog, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:well-known:api-catalog')).toBe(false);

    await expect(run(wellKnownOauthProtectedResource, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:well-known:oauth-protected-resource')).toBe(false);

    await expect(run(wellKnownAgentCard, badCtx)).rejects.toThrow();
    expect(badCtx.shared.has('site:well-known:agent-card')).toBe(false);
  });
});

describe('site/botPolicy (registration metadata)', () => {
  it('registers bot-policy.content-signals in Discoverability with after-pages phase', async () => {
    expect(botPolicyContentSignals.scope).toBe('site');
    expect(botPolicyContentSignals.group).toBe('Discoverability');
    expect(botPolicyContentSignals.implementations['1.0.0'].phase).toBe('after-pages');
    const ctx = makeSiteCtx(BASE, {});
    const r = await run(botPolicyContentSignals, ctx);
    expect(r.status).toBe('fail');
  });

  it('registers bot-policy.granular-ai-bot-rules in Discoverability with default phase', async () => {
    expect(botPolicyGranularAiBotRules.scope).toBe('site');
    expect(botPolicyGranularAiBotRules.group).toBe('Discoverability');
    expect(botPolicyGranularAiBotRules.implementations['1.0.0'].phase).toBeUndefined();
    const ctx = makeSiteCtx(BASE, {});
    const r = await run(botPolicyGranularAiBotRules, ctx);
    expect(r.status).toBe('na');
  });
});

describe('site/wellKnownCapabilities (registration & default tier behavior)', () => {
  const specs: Array<{
    spec: SiteCheckSpec;
    id: string;
    phase: 'before-pages' | 'after-pages';
    emptyStatus: 'fail' | 'na';
  }> = [
    {
      spec: wellKnownAgentSkills,
      id: 'well-known.agent-skills',
      phase: 'after-pages',
      emptyStatus: 'fail',
    },
    { spec: wellKnownMcp, id: 'well-known.mcp', phase: 'after-pages', emptyStatus: 'na' },
    {
      spec: wellKnownApiCatalog,
      id: 'well-known.api-catalog',
      phase: 'after-pages',
      emptyStatus: 'na',
    },
    {
      spec: wellKnownOauthProtectedResource,
      id: 'well-known.oauth-protected-resource',
      phase: 'after-pages',
      emptyStatus: 'na',
    },
    {
      spec: wellKnownAgentCard,
      id: 'well-known.agent-card',
      phase: 'before-pages',
      emptyStatus: 'na',
    },
  ];

  for (const { spec, id, phase, emptyStatus } of specs) {
    it(`${id}: is registered under Capabilities with phase ${phase} and returns ${emptyStatus} on an empty site`, async () => {
      expect(spec.id).toBe(id);
      expect(spec.scope).toBe('site');
      expect(spec.group).toBe('Capabilities');
      expect(getCheck(id)).toBe(spec);
      expect(spec.implementations['1.0.0'].phase).toBe(phase);

      const ctx = makeSiteCtx(BASE, {});
      const result = await run(spec, ctx);
      expect(result.status).toBe(emptyStatus);
    });
  }
});
