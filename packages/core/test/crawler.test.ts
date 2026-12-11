import { describe, expect, it, vi } from 'vitest';
import { fakeHttpClient, type FakeRoute } from './_helpers';
import { createHttpClient } from '../src/fetch/httpClient';
import { crawlSite, crawlSiteToArray } from '../src/crawler';
import { collectSeeds } from '../src/crawler/sources';
import { extractSameOriginLinks } from '../src/crawler/linkExtract';
import { ConcurrentQueue } from '../src/crawler/queue';
import type { SiteCheckContext } from '../src/scorecard/types';

const BASE = 'https://example.com';

function siteCtx(routes: Record<string, FakeRoute>): SiteCheckContext {
  return {
    scope: 'site',
    baseUrl: BASE,
    http: fakeHttpClient(routes),
    shared: new Map(),
  };
}

describe('crawler/sources', () => {
  it('merges urls from sitemap.xml, llms.txt, and sitemap.md', async () => {
    const ctx = siteCtx({
      'https://example.com/sitemap.xml': {
        body: `<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/b</loc></url></urlset>`,
      },
      'https://example.com/llms.txt': {
        body: `[A](https://example.com/a)\n[C](https://example.com/c)\n`,
        headers: { 'content-type': 'text/plain' },
      },
      'https://example.com/sitemap.md': {
        body: `# Index\n- [d](/d.md)\n`,
      },
    });
    const seeds = await collectSeeds(ctx);
    expect([...seeds.urls].sort()).toEqual([
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/c',
      'https://example.com/d.md',
    ]);
    expect(seeds.bySource.get('https://example.com/a')).toEqual(
      new Set(['sitemap-xml', 'llms-txt']),
    );
  });

  it('returns an empty seed set when nothing is published', async () => {
    const ctx = siteCtx({});
    const seeds = await collectSeeds(ctx);
    expect(seeds.urls.size).toBe(0);
  });

  it('rejects off-origin and non-http(s) seed URLs and strips fragments', async () => {
    const ctx = siteCtx({
      'https://example.com/sitemap.xml': {
        body: `<urlset>
          <url><loc>https://example.com/ok#section</loc></url>
          <url><loc>https://evil.com/steal</loc></url>
          <url><loc>http://169.254.169.254/latest/meta-data</loc></url>
          <url><loc>file:///etc/passwd</loc></url>
        </urlset>`,
      },
      'https://example.com/llms.txt': {
        body: [
          '[Ok](https://example.com/ok#other)',
          '[Off](https://other.example/doc.md)',
          '[JS](javascript:alert(1))',
        ].join('\n'),
        headers: { 'content-type': 'text/plain' },
      },
      'https://example.com/sitemap.md': {
        body: [
          '- [Local](/local#top)',
          '- [Evil](https://attacker.test/x.md)',
          '- [Mail](mailto:test@example.com)',
        ].join('\n'),
      },
    });
    const seeds = await collectSeeds(ctx);
    expect([...seeds.urls].sort()).toEqual([
      'https://example.com/local',
      'https://example.com/ok',
    ]);
    expect(seeds.bySource.get('https://example.com/ok')).toEqual(
      new Set(['sitemap-xml', 'llms-txt']),
    );
  });

  it('allows redirected apex -> www hosts for child sitemaps and seeds while still rejecting third-party hosts', async () => {
    const fetchImpl = async (url: string): Promise<Response> => {
      switch (url) {
        case 'https://example.com/sitemap.xml':
          return new Response(null, {
            status: 301,
            headers: { location: 'https://www.example.com/sitemap.xml' },
          });
        case 'https://www.example.com/sitemap.xml':
          return new Response(
            `<sitemapindex>
              <sitemap><loc>https://www.example.com/sitemap-pages.xml</loc></sitemap>
              <sitemap><loc>https://evil.example/sitemap-evil.xml</loc></sitemap>
            </sitemapindex>`,
            { status: 200, headers: { 'content-type': 'application/xml' } },
          );
        case 'https://www.example.com/sitemap-pages.xml':
          return new Response(
            `<urlset>
              <url><loc>https://www.example.com/docs/start#intro</loc></url>
              <url><loc>https://evil.example/phish</loc></url>
              <url><loc>javascript:alert(1)</loc></url>
            </urlset>`,
            { status: 200, headers: { 'content-type': 'application/xml' } },
          );
        case 'https://example.com/llms.txt':
          return new Response(null, {
            status: 301,
            headers: { location: 'https://www.example.com/llms.txt' },
          });
        case 'https://www.example.com/llms.txt':
          return new Response(
            [
              '[Guide](https://www.example.com/guide.md)',
              '[Relative](/rel.md)',
              '[Evil](https://evil.example/doc.md)',
            ].join('\n'),
            { status: 200, headers: { 'content-type': 'text/plain' } },
          );
        default:
          return new Response('', { status: 404 });
      }
    };

    const ctx: SiteCheckContext = {
      scope: 'site',
      baseUrl: BASE,
      http: createHttpClient({ fetchImpl }),
      shared: new Map(),
    };

    const seeds = await collectSeeds(ctx);
    expect([...seeds.urls].sort()).toEqual([
      'https://www.example.com/docs/start',
      'https://www.example.com/guide.md',
      'https://www.example.com/rel.md',
    ]);
    expect(seeds.bySource.get('https://www.example.com/docs/start')).toEqual(
      new Set(['sitemap-xml']),
    );
    expect(seeds.bySource.get('https://www.example.com/guide.md')).toEqual(
      new Set(['llms-txt']),
    );
    expect(seeds.bySource.get('https://www.example.com/rel.md')).toEqual(
      new Set(['llms-txt']),
    );
  });
});

describe('crawler/linkExtract', () => {
  it('keeps only same-origin http(s) links and strips fragments', async () => {
    const ctx = siteCtx({});
    const html = `<html><body>
      <a href="/page-a">a</a>
      <a href="https://example.com/page-b#section">b</a>
      <a href="https://other.com/x">other</a>
      <a href="mailto:foo@example.com">mail</a>
      <a href="javascript:void(0)">js</a>
    </body></html>`;
    const page = await ctx.http.fetchPage('https://example.com/');
    // Override body via fakeHttpClient routes
    const ctx2 = siteCtx({ 'https://example.com/': { body: html } });
    const fetched = await ctx2.http.fetchPage('https://example.com/');
    const links = extractSameOriginLinks(fetched, BASE);
    expect(links.sort()).toEqual([
      'https://example.com/page-a',
      'https://example.com/page-b',
    ]);
    // Avoid lint about unused
    expect(page).toBeTruthy();
  });
});

describe('crawler/linkExtract example detection', () => {
  it('skips <a> nested in <pre>, <code>, <samp>, or <kbd>', async () => {
    const html = `<html><body>
      <a href="/real">real</a>
      <pre><a href="/example-in-pre">x</a></pre>
      <code><a href="/example-in-code">y</a></code>
      <samp><a href="/example-in-samp">z</a></samp>
      <kbd><a href="/example-in-kbd">w</a></kbd>
      <pre><code><a href="/example-deeply-nested">d</a></code></pre>
    </body></html>`;
    const ctx = siteCtx({ 'https://example.com/': { body: html } });
    const fetched = await ctx.http.fetchPage('https://example.com/');
    const links = extractSameOriginLinks(fetched, BASE);
    expect(links.sort()).toEqual(['https://example.com/real']);
  });

  it('strips markdown fenced code blocks before extracting links', async () => {
    // Markdown body that mixes raw HTML (which mirror generators emit) with
    // fenced HTML examples. Only the unfenced <a> should be extracted.
    const body = `---
title: example
---

Some prose. <a href="/real-md">real</a>

\`\`\`html
<footer>
  <a href="/about">About</a>
  <a href="/contact">Contact</a>
</footer>
\`\`\`

More prose.
`;
    const ctx = siteCtx({
      'https://example.com/page.md': {
        body,
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
      },
    });
    const fetched = await ctx.http.fetchPage('https://example.com/page.md');
    const links = extractSameOriginLinks(fetched, BASE);
    expect(links.sort()).toEqual(['https://example.com/real-md']);
  });

  it('detects markdown by .md/.mdx URL extension when content-type is missing', async () => {
    const body = `\`\`\`html
<a href="/about">About</a>
\`\`\`
`;
    const ctx = siteCtx({
      'https://example.com/some.md': { body },
      'https://example.com/some.mdx': { body },
    });
    for (const url of ['https://example.com/some.md', 'https://example.com/some.mdx']) {
      const fetched = await ctx.http.fetchPage(url);
      expect(extractSameOriginLinks(fetched, BASE)).toEqual([]);
    }
  });

  it('strips tilde-fenced (~~~) blocks too', async () => {
    const body = `~~~html
<a href="/about">About</a>
~~~
`;
    const ctx = siteCtx({
      'https://example.com/page.md': {
        body,
        headers: { 'content-type': 'text/markdown' },
      },
    });
    const fetched = await ctx.http.fetchPage('https://example.com/page.md');
    expect(extractSameOriginLinks(fetched, BASE)).toEqual([]);
  });

  it('strips inline code spans in markdown', async () => {
    const body = `Try \`<a href="/inline-example">x</a>\` for the snippet syntax.

Real link: <a href="/real-inline">real</a>.
`;
    const ctx = siteCtx({
      'https://example.com/page.md': {
        body,
        headers: { 'content-type': 'text/markdown' },
      },
    });
    const fetched = await ctx.http.fetchPage('https://example.com/page.md');
    expect(extractSameOriginLinks(fetched, BASE).sort()).toEqual([
      'https://example.com/real-inline',
    ]);
  });

  it('does NOT strip fences on HTML pages (text in HTML can legitimately contain backticks)', async () => {
    // An HTML page that talks about markdown fences in plain text. Backtick
    // sequences in HTML body text shouldn't trigger fence stripping; the
    // ancestor filter still skips <a> inside <pre>/<code>.
    const html = `<html><body>
      <p>Markdown fences look like \`\`\` triple backticks \`\`\`. Here is a real anchor:</p>
      <a href="/real-html">real</a>
    </body></html>`;
    const ctx = siteCtx({
      'https://example.com/': {
        body: html,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    });
    const fetched = await ctx.http.fetchPage('https://example.com/');
    expect(extractSameOriginLinks(fetched, BASE)).toEqual(['https://example.com/real-html']);
  });

  it('handles nested fences and unclosed fences in linear time without ReDoS', async () => {
    // 100+ KB of unclosed fenced-block openers would catastrophically backtrack
    // under the old regex. Linear-time line scanning completes in a few ms.
    const adversarialFences = '<a href="/before">ok</a>\n' + '```html\n'.repeat(15_000) + '<a href="/inside">x</a>';
    const adversarialTicks = 'prose ' + '`'.repeat(50_000) + ' <a href="/after-ticks">ok</a>';
    const ctx = siteCtx({
      'https://example.com/fences.md': {
        body: adversarialFences,
        headers: { 'content-type': 'text/markdown' },
      },
      'https://example.com/ticks.md': {
        body: adversarialTicks,
        headers: { 'content-type': 'text/markdown' },
      },
      'https://example.com/nested.md': {
        body: '````md\n```html\n<a href="/inner">x</a>\n```\n````\n<a href="/outer">ok</a>\n',
        headers: { 'content-type': 'text/markdown' },
      },
    });

    const f1 = await ctx.http.fetchPage('https://example.com/fences.md');
    const t0 = performance.now();
    const links1 = extractSameOriginLinks(f1, BASE);
    const dt1 = performance.now() - t0;
    expect(dt1).toBeLessThan(100);
    expect(links1).toEqual(['https://example.com/before']);

    const f2 = await ctx.http.fetchPage('https://example.com/ticks.md');
    const t1 = performance.now();
    const links2 = extractSameOriginLinks(f2, BASE);
    const dt2 = performance.now() - t1;
    expect(dt2).toBeLessThan(100);
    expect(links2).toEqual(['https://example.com/after-ticks']);

    const f3 = await ctx.http.fetchPage('https://example.com/nested.md');
    expect(extractSameOriginLinks(f3, BASE)).toEqual(['https://example.com/outer']);
  });
});

describe('crawler/queue', () => {
  it('runs at most concurrency tasks at once', async () => {
    const queue = new ConcurrentQueue({ concurrency: 2 });
    let active = 0;
    let max = 0;
    const tasks = Array.from({ length: 6 }, () =>
      queue.add(async () => {
        active++;
        max = Math.max(max, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      }),
    );
    await Promise.all(tasks);
    expect(max).toBeLessThanOrEqual(2);
    expect(max).toBeGreaterThan(0);
  });

  it('onIdle resolves once everything has settled', async () => {
    const queue = new ConcurrentQueue({ concurrency: 1 });
    queue.add(() => new Promise<void>((r) => setTimeout(r, 5)));
    queue.add(() => new Promise<void>((r) => setTimeout(r, 5)));
    await queue.onIdle();
    // No assertion beyond reaching here without hanging.
    expect(true).toBe(true);
  });

  it('throws RangeError for invalid concurrency values', () => {
    expect(() => new ConcurrentQueue({ concurrency: 0 })).toThrow(RangeError);
    expect(() => new ConcurrentQueue({ concurrency: -2 })).toThrow(RangeError);
    expect(() => new ConcurrentQueue({ concurrency: Number.NaN })).toThrow(RangeError);
    expect(() => new ConcurrentQueue({ concurrency: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it('spaces concurrent task starts by at least politeDelayMs', async () => {
    const delayMs = 30;
    const queue = new ConcurrentQueue({ concurrency: 4, politeDelayMs: delayMs });
    const starts: number[] = [];
    await Promise.all(
      Array.from({ length: 4 }, () =>
        queue.add(async () => {
          starts.push(Date.now());
          await new Promise((r) => setTimeout(r, 5));
        }),
      ),
    );
    starts.sort((a, b) => a - b);
    // 4 starts spaced by 30ms require ~90ms total span (vs ~30ms under the old race).
    expect(starts[3] - starts[0]).toBeGreaterThanOrEqual(delayMs * 2 + 15);
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(delayMs - 10);
    }
  });
});

describe('crawler/crawlSite', () => {
  it('discovers pages from sitemap and follows in-site links', async () => {
    const sitemap = `<urlset><url><loc>https://example.com/start</loc></url></urlset>`;
    const start = `<html><body>
      <a href="/a">a</a>
      <a href="/b">b</a>
      <a href="https://other.com/skip">x</a>
    </body></html>`;
    const a = `<html><body><a href="/c">c</a></body></html>`;
    const b = `<html><body></body></html>`;
    const c = `<html><body></body></html>`;

    const ctx = siteCtx({
      'https://example.com/sitemap.xml': { body: sitemap },
      'https://example.com/start': { body: start },
      'https://example.com/a': { body: a },
      'https://example.com/b': { body: b },
      'https://example.com/c': { body: c },
    });

    const pages = await crawlSiteToArray({
      baseUrl: BASE,
      http: ctx.http,
      siteCtx: ctx,
      concurrency: 4,
      politeDelayMs: 0,
    });
    const urls = pages.map((p) => p.url).sort();
    // The base URL is always seeded too. It 404s in our route map but the
    // fake fetch still returns a FetchedPage; failing-status pages are
    // yielded so the http.status-200 check can flag them. We still expect
    // every sitemap-discovered URL plus the link-crawled descendants.
    expect(urls).toEqual([
      'https://example.com/',
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/c',
      'https://example.com/start',
    ]);
    const startPage = pages.find((p) => p.url === 'https://example.com/start')!;
    expect(startPage.sources.has('sitemap-xml')).toBe(true);
    const cPage = pages.find((p) => p.url === 'https://example.com/c')!;
    expect(cPage.sources.has('crawl')).toBe(true);
  });

  it('seeds from entryUrl when provided so subpath-hosted sites are reachable', async () => {
    // Subpath-hosted site at /docs/. The origin root 404s (typical for
    // shared github.io domains where the user doesn't own the top
    // level). Without entryUrl the crawler used to bounce off /, so
    // every page-level check ran against a 404 body.
    const subpathHtml = `<html lang="en"><body>
      <a href="/docs/install">install</a>
    </body></html>`;
    const installHtml = `<html lang="en"><body>installed</body></html>`;

    const ctx = siteCtx({
      'https://example.com/docs/': { body: subpathHtml },
      'https://example.com/docs/install': { body: installHtml },
      // origin root deliberately omitted -> 404 in the fake fetch
    });

    const pages = await crawlSiteToArray({
      baseUrl: BASE,
      http: ctx.http,
      siteCtx: ctx,
      entryUrl: 'https://example.com/docs/',
      concurrency: 4,
      politeDelayMs: 0,
    });
    const urls = pages.map((p) => p.url).sort();
    // The crawler should visit the subpath entry AND follow the link
    // to /docs/install. Origin root is NOT visited because we
    // explicitly told the crawler where to start.
    expect(urls).toEqual([
      'https://example.com/docs/',
      'https://example.com/docs/install',
    ]);
    const root = pages.find((p) => p.url === 'https://example.com/docs/')!;
    expect(root.sources.has('crawl')).toBe(true);
  });

  it('respects maxPages and stops crawling beyond the cap', async () => {
    const routes: Record<string, FakeRoute> = {
      'https://example.com/sitemap.xml': {
        body:
          `<urlset>` +
          Array.from({ length: 10 }, (_, i) => `<url><loc>https://example.com/p${i}</loc></url>`).join('') +
          `</urlset>`,
      },
    };
    for (let i = 0; i < 10; i++) {
      routes[`https://example.com/p${i}`] = { body: '<html></html>' };
    }
    const ctx = siteCtx(routes);
    const pages = await crawlSiteToArray({
      baseUrl: BASE,
      http: ctx.http,
      siteCtx: ctx,
      maxPages: 3,
      concurrency: 2,
      politeDelayMs: 0,
    });
    expect(pages.length).toBeLessThanOrEqual(3);
  });

  it('cleans up parked workers and stops fetching when consumer breaks early', async () => {
    const routes: Record<string, FakeRoute> = {
      'https://example.com/sitemap.xml': {
        body:
          `<urlset>` +
          Array.from(
            { length: 20 },
            (_, i) => `<url><loc>https://example.com/p${i}</loc></url>`,
          ).join('') +
          `</urlset>`,
      },
    };
    for (let i = 0; i < 20; i++) {
      routes[`https://example.com/p${i}`] = { body: '<html><body>ok</body></html>', delayMs: 5 };
    }
    const baseCtx = siteCtx(routes);
    const fetchPageSpy = vi.fn(baseCtx.http.fetchPage.bind(baseCtx.http));
    const http = { ...baseCtx.http, fetchPage: fetchPageSpy };
    const ctx = { ...baseCtx, http };

    const seen: string[] = [];
    for await (const page of crawlSite({
      baseUrl: BASE,
      http,
      siteCtx: ctx,
      concurrency: 2,
      maxBufferedPages: 1,
      politeDelayMs: 25,
    })) {
      seen.push(page.url);
      break;
    }

    // Give any in-flight workers a brief window to settle after abort.
    await new Promise((r) => setTimeout(r, 40));
    expect(seen).toHaveLength(1);
    expect(fetchPageSpy.mock.calls.length).toBeLessThan(5);
  });
});
