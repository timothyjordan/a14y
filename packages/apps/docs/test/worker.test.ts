import { describe, expect, it, vi } from 'vitest';
import worker from '../src/worker';
import {
  CONTENT_USAGE_VALUE,
  appendVary,
  canonicalOriginFor,
  canonicalPathForMarkdown,
  handleWorkerRequest,
  isStandaloneMarkdownPath,
  mirrorPathFor,
  prefersMarkdown,
  resolveDraftAliasRedirect,
  resolvePermanentRedirect,
} from '../src/lib/worker-handler';
import {
  DRAFT_SCORECARD_VERSION,
  PERMANENT_REDIRECTS,
} from '../src/generated/worker-redirects';

interface MockAssetEntry {
  status?: number;
  body?: string | null;
  headers?: Record<string, string>;
}

function makeEnv(
  assets: Record<string, MockAssetEntry>,
  onFetch?: (req: Request) => void,
): { env: Env; calls: string[] } {
  const calls: string[] = [];
  const fetcher = {
    fetch: vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input);
      onFetch?.(req);
      const url = new URL(req.url);
      calls.push(`${req.method} ${url.pathname}`);
      const entry = assets[url.pathname];
      if (!entry) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      const status = entry.status ?? 200;
      const body = status === 304 || req.method === 'HEAD' ? null : (entry.body ?? '');
      return new Response(body, {
        status,
        headers: entry.headers,
      });
    }),
  };

  return {
    env: { ASSETS: fetcher as unknown as Fetcher },
    calls,
  };
}

describe('prefersMarkdown', () => {
  it('returns false when Accept header is absent or empty', () => {
    expect(prefersMarkdown(null)).toBe(false);
    expect(prefersMarkdown('')).toBe(false);
    expect(prefersMarkdown('   ')).toBe(false);
  });

  it('returns true for explicit text/markdown and text/x-markdown', () => {
    expect(prefersMarkdown('text/markdown')).toBe(true);
    expect(prefersMarkdown('text/x-markdown')).toBe(true);
    expect(prefersMarkdown('TEXT/MARKDOWN')).toBe(true);
    expect(prefersMarkdown('text/markdown; charset=utf-8')).toBe(true);
  });

  it('returns false for browsers and wildcard-only Accept headers', () => {
    expect(
      prefersMarkdown(
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      ),
    ).toBe(false);
    expect(prefersMarkdown('*/*')).toBe(false);
    expect(prefersMarkdown('text/*')).toBe(false);
    expect(prefersMarkdown('text/html, */*')).toBe(false);
  });

  it('compares q-values between markdown and text/html', () => {
    expect(prefersMarkdown('text/markdown, text/html;q=0.9')).toBe(true);
    expect(prefersMarkdown('text/markdown, text/html')).toBe(true);
    expect(prefersMarkdown('text/markdown;q=0.5, text/html;q=0.5')).toBe(true);
    expect(prefersMarkdown('text/html, text/markdown;q=0.5')).toBe(false);
    expect(prefersMarkdown('text/html;q=0.9, text/markdown;q=0.8')).toBe(false);
    expect(prefersMarkdown('text/x-markdown; charset=utf-8; q=0.8, text/html; q=0.5')).toBe(true);
    expect(prefersMarkdown('text/markdown;q=0.2, text/markdown;q=0.9, text/html;q=0.8')).toBe(true);
  });

  it('ignores wildcards when markdown is explicitly listed with q > 0', () => {
    expect(prefersMarkdown('text/markdown;q=0.5, */*;q=0.8')).toBe(true);
  });

  it('rejects q=0 and malformed q-values', () => {
    expect(prefersMarkdown('text/markdown;q=0')).toBe(false);
    expect(prefersMarkdown('text/markdown;q=0.000')).toBe(false);
    expect(prefersMarkdown('text/markdown;q=0, text/html;q=0')).toBe(false);
    expect(prefersMarkdown('text/markdown;q=1.5')).toBe(false);
    expect(prefersMarkdown('text/markdown;q=-0.1')).toBe(false);
    expect(prefersMarkdown('text/markdown;q=abc')).toBe(false);
    expect(prefersMarkdown('text/markdown;q=0.1234')).toBe(false);
  });
});

describe('path and header helpers', () => {
  it('maps HTML page routes to mirror paths and skips static assets', () => {
    expect(mirrorPathFor('/')).toBe('/index.md');
    expect(mirrorPathFor('/spec/')).toBe('/spec.md');
    expect(mirrorPathFor('/spec')).toBe('/spec.md');
    expect(mirrorPathFor('/scorecards/0.3.0/checks/html.canonical-link/')).toBe(
      '/scorecards/0.3.0/checks/html.canonical-link.md',
    );
    expect(mirrorPathFor('/scorecards/0.3.0/checks/robots-txt.exists')).toBe(
      '/scorecards/0.3.0/checks/robots-txt.exists.md',
    );
    expect(mirrorPathFor('/index.md')).toBeNull();
    expect(mirrorPathFor('/robots.txt')).toBeNull();
    expect(mirrorPathFor('/sitemap.xml')).toBeNull();
    expect(mirrorPathFor('/.well-known/agent-skills/index.json')).toBeNull();
    expect(mirrorPathFor('/index.html')).toBeNull();
  });

  it('maps markdown mirrors back to canonical HTML paths', () => {
    expect(canonicalPathForMarkdown('/index.md')).toBe('/');
    expect(canonicalPathForMarkdown('/spec.md')).toBe('/spec/');
    expect(canonicalPathForMarkdown('/scorecards/0.3.0/checks/html.canonical-link.md')).toBe(
      '/scorecards/0.3.0/checks/html.canonical-link/',
    );
  });

  it('identifies standalone markdown discovery files', () => {
    expect(isStandaloneMarkdownPath('/AGENTS.md')).toBe(true);
    expect(isStandaloneMarkdownPath('/sitemap.md')).toBe(true);
    expect(isStandaloneMarkdownPath('/.well-known/agent-skills/a14y/SKILL.md')).toBe(true);
    expect(isStandaloneMarkdownPath('/index.md')).toBe(false);
    expect(isStandaloneMarkdownPath('/spec.md')).toBe(false);
  });

  it('resolves canonical origin for production, staging, and local hosts', () => {
    expect(canonicalOriginFor(new URL('https://a14y.dev/spec/'))).toBe('https://a14y.dev');
    expect(canonicalOriginFor(new URL('http://a14y.dev/spec/'))).toBe('https://a14y.dev');
    expect(canonicalOriginFor(new URL('https://a14y.oakandohmllc.workers.dev/spec/'))).toBe(
      'https://a14y.oakandohmllc.workers.dev',
    );
    expect(canonicalOriginFor(new URL('http://localhost:8788/spec/'))).toBe(
      'http://localhost:8788',
    );
  });

  it('appends to Vary without duplicating case-insensitive tokens', () => {
    const h1 = new Headers();
    appendVary(h1, 'Accept');
    expect(h1.get('vary')).toBe('Accept');

    const h2 = new Headers({ Vary: 'Accept-Encoding' });
    appendVary(h2, 'Accept');
    expect(h2.get('vary')).toBe('Accept-Encoding, Accept');

    const h3 = new Headers({ Vary: 'Accept-Encoding, accept' });
    appendVary(h3, 'Accept');
    expect(h3.get('vary')).toBe('Accept-Encoding, accept');
  });

  it('resolves /scorecards/draft alias redirects for HTML and .md paths', () => {
    expect(resolveDraftAliasRedirect('/scorecards/draft', '0.4.0-draft')).toBe(
      '/scorecards/0.4.0-draft/',
    );
    expect(resolveDraftAliasRedirect('/scorecards/draft/', '0.4.0-draft')).toBe(
      '/scorecards/0.4.0-draft/',
    );
    expect(resolveDraftAliasRedirect('/scorecards/draft///', '0.4.0-draft')).toBe(
      '/scorecards/0.4.0-draft/',
    );
    expect(resolveDraftAliasRedirect('/scorecards/draft/changes', '0.4.0-draft')).toBe(
      '/scorecards/0.4.0-draft/changes/',
    );
    expect(resolveDraftAliasRedirect('/scorecards/draft/changes/', '0.4.0-draft')).toBe(
      '/scorecards/0.4.0-draft/changes/',
    );
    expect(
      resolveDraftAliasRedirect('/scorecards/draft/checks/html.canonical-link', '0.4.0-draft'),
    ).toBe('/scorecards/0.4.0-draft/checks/html.canonical-link/');
    expect(resolveDraftAliasRedirect('/scorecards/draft.md', '0.4.0-draft')).toBe(
      '/scorecards/0.4.0-draft.md',
    );
    expect(resolveDraftAliasRedirect('/scorecards/draft/changes.md', '0.4.0-draft')).toBe(
      '/scorecards/0.4.0-draft/changes.md',
    );
    expect(
      resolveDraftAliasRedirect('/scorecards/draft/checks/html.canonical-link.md', '0.4.0-draft'),
    ).toBe('/scorecards/0.4.0-draft/checks/html.canonical-link.md');

    expect(resolveDraftAliasRedirect('/scorecards/draft2/', '0.4.0-draft')).toBeNull();
    expect(resolveDraftAliasRedirect('/scorecards/0.4.0-draft/', '0.4.0-draft')).toBeNull();
    expect(resolveDraftAliasRedirect('/scorecards/0.3.0-draft.md', '0.4.0-draft')).toBeNull();
    expect(resolveDraftAliasRedirect('/scorecards/draft/', undefined)).toBeNull();
  });

  it('resolves permanent redirects with or without trailing slashes and ignores prototype keys', () => {
    const map = { '/research/turso/': '/leaderboard/turso/' };
    expect(resolvePermanentRedirect('/research/turso/', map)).toBe('/leaderboard/turso/');
    expect(resolvePermanentRedirect('/research/turso', map)).toBe('/leaderboard/turso/');
    expect(resolvePermanentRedirect('/research/turso//', map)).toBe('/leaderboard/turso/');
    expect(resolvePermanentRedirect('/research/web/', map)).toBeNull();
    expect(resolvePermanentRedirect('/toString', map)).toBeNull();
    expect(resolvePermanentRedirect('/constructor/', map)).toBeNull();
  });
});

describe('worker.fetch', () => {
  it('redirects www.a14y.dev to https://a14y.dev with 301 preserving path and query', async () => {
    const { env, calls } = makeEnv({});
    const res = await worker.fetch(
      new Request('https://www.a14y.dev/scorecards/0.3.0/?tab=checks'),
      env,
    );

    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://a14y.dev/scorecards/0.3.0/?tab=checks');
    expect(calls).toEqual([]);
  });

  it('does not redirect workers.dev staging or localhost hosts', async () => {
    const { env } = makeEnv({
      '/': {
        body: '<!doctype html><html><body>hi</body></html>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    });

    const stagingRes = await worker.fetch(
      new Request('https://a14y.oakandohmllc.workers.dev/'),
      env,
    );
    expect(stagingRes.status).toBe(200);

    const localRes = await worker.fetch(new Request('http://localhost:8788/'), env);
    expect(localRes.status).toBe(200);
  });

  it('serves markdown mirror on Accept: text/markdown for root and nested pages', async () => {
    const { env, calls } = makeEnv({
      '/index.md': {
        body: '# a14y\n',
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
      },
      '/scorecards/0.3.0/checks/html.canonical-link.md': {
        body: '# html.canonical-link\n',
        headers: { 'content-type': 'text/plain' },
      },
    });

    const rootRes = await worker.fetch(
      new Request('https://a14y.dev/', { headers: { Accept: 'text/markdown' } }),
      env,
    );
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(rootRes.headers.get('vary')).toBe('Accept');
    expect(rootRes.headers.get('link')).toBe('<https://a14y.dev/>; rel="canonical"');
    expect(rootRes.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);
    expect(await rootRes.text()).toBe('# a14y\n');

    const checkRes = await worker.fetch(
      new Request('https://a14y.dev/scorecards/0.3.0/checks/html.canonical-link/', {
        headers: { Accept: 'text/markdown, text/html;q=0.9' },
      }),
      env,
    );
    expect(checkRes.status).toBe(200);
    expect(checkRes.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(checkRes.headers.get('vary')).toBe('Accept');
    expect(checkRes.headers.get('link')).toBe(
      '<https://a14y.dev/scorecards/0.3.0/checks/html.canonical-link/>; rel="canonical"',
    );
    expect(checkRes.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);
    expect(await checkRes.text()).toBe('# html.canonical-link\n');
    expect(calls).toEqual([
      'GET /index.md',
      'GET /scorecards/0.3.0/checks/html.canonical-link.md',
    ]);
  });

  it('uses staging origin in canonical Link header on workers.dev', async () => {
    const { env } = makeEnv({
      '/spec.md': {
        body: '# Spec\n',
        headers: { 'content-type': 'text/markdown' },
      },
    });

    const res = await worker.fetch(
      new Request('https://a14y.oakandohmllc.workers.dev/spec/', {
        headers: { Accept: 'text/markdown' },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('link')).toBe(
      '<https://a14y.oakandohmllc.workers.dev/spec/>; rel="canonical"',
    );
  });

  it('falls back to HTML when no .md mirror exists', async () => {
    const { env, calls } = makeEnv({
      '/no-mirror/': {
        body: '<!doctype html><html><body>Only HTML</body></html>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    });

    const res = await worker.fetch(
      new Request('https://a14y.dev/no-mirror/', { headers: { Accept: 'text/markdown' } }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('vary')).toBe('Accept');
    expect(res.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);
    expect(await res.text()).toContain('Only HTML');
    expect(calls).toEqual(['GET /no-mirror.md', 'GET /no-mirror/']);
  });

  it('falls back to HTML when mirror fetch returns HTML instead of markdown', async () => {
    const { env } = makeEnv({
      '/weird.md': {
        body: '<!doctype html><html><body>Soft 200</body></html>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
      '/weird/': {
        body: '<!doctype html><html><body>Real HTML</body></html>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    });

    const res = await worker.fetch(
      new Request('https://a14y.dev/weird/', { headers: { Accept: 'text/markdown' } }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await res.text()).toContain('Real HTML');
  });

  it('preserves 304 Not Modified on negotiated markdown mirrors', async () => {
    const { env } = makeEnv({
      '/spec.md': {
        status: 304,
        headers: { etag: '"md-v1"' },
      },
    });

    const res = await worker.fetch(
      new Request('https://a14y.dev/spec/', {
        headers: { Accept: 'text/markdown', 'If-None-Match': '"md-v1"' },
      }),
      env,
    );
    expect(res.status).toBe(304);
    expect(res.body).toBeNull();
    expect(res.headers.get('vary')).toBe('Accept');
    expect(res.headers.get('link')).toBe('<https://a14y.dev/spec/>; rel="canonical"');
    expect(res.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);
  });

  it('serves HTML with Vary: Accept and Content-Usage to normal browsers without mirror fetch', async () => {
    const { env, calls } = makeEnv({
      '/spec/': {
        body: '<!doctype html><html><body>Spec</body></html>',
        headers: {
          'content-type': 'text/html; charset=utf-8',
          vary: 'Accept-Encoding',
        },
      },
    });

    const res = await worker.fetch(
      new Request('https://a14y.dev/spec/', {
        headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('vary')).toBe('Accept-Encoding, Accept');
    expect(res.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);
    expect(res.headers.get('link')).toBeNull();
    expect(calls).toEqual(['GET /spec/']);
  });

  it('adds charset=utf-8 when static assets return bare text/html', async () => {
    const { env } = makeEnv({
      '/': {
        body: '<!doctype html><html><body>Home</body></html>',
        headers: { 'content-type': 'text/html' },
      },
      '/latin/': {
        body: '<!doctype html><html><body>Latin</body></html>',
        headers: { 'content-type': 'text/html; charset=iso-8859-1' },
      },
    });

    const home = await worker.fetch(new Request('https://a14y.dev/'), env);
    expect(home.status).toBe(200);
    expect(home.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(home.headers.get('vary')).toBe('Accept');
    expect(home.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);

    const latin = await worker.fetch(new Request('https://a14y.dev/latin/'), env);
    expect(latin.status).toBe(200);
    expect(latin.headers.get('content-type')).toBe('text/html; charset=iso-8859-1');
  });

  it('decorates direct .md mirror requests with canonical Link and Content-Usage', async () => {
    const { env } = makeEnv({
      '/index.md': {
        body: '# Landing\n',
        headers: { 'content-type': 'application/octet-stream' },
      },
      '/spec.md': {
        body: '# Spec\n',
        headers: { 'content-type': 'text/markdown' },
      },
    });

    const rootMd = await worker.fetch(new Request('https://a14y.dev/index.md'), env);
    expect(rootMd.status).toBe(200);
    expect(rootMd.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(rootMd.headers.get('link')).toBe('<https://a14y.dev/>; rel="canonical"');
    expect(rootMd.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);

    const specMd = await worker.fetch(new Request('https://a14y.dev/spec.md'), env);
    expect(specMd.status).toBe(200);
    expect(specMd.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(specMd.headers.get('link')).toBe('<https://a14y.dev/spec/>; rel="canonical"');
    expect(specMd.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);
  });

  it('points retired -draft scorecard mirrors to the shipped stable canonical URL', async () => {
    const { env } = makeEnv({
      '/scorecards/0.3.0-draft.md': {
        body: '# Moved to /scorecards/0.3.0/\n',
        headers: { 'content-type': 'text/markdown' },
      },
      '/scorecards/0.3.0.md': {
        body: '# Scorecard v0.3.0\n',
        headers: { 'content-type': 'text/markdown' },
      },
      '/scorecards/0.3.0-draft/checks/html.canonical-link.md': {
        body: '# Moved\n',
        headers: { 'content-type': 'text/markdown' },
      },
      '/scorecards/0.3.0/checks/html.canonical-link.md': {
        body: '# html.canonical-link\n',
        headers: { 'content-type': 'text/markdown' },
      },
      '/scorecards/0.4.0-draft.md': {
        body: '# Active draft\n',
        headers: { 'content-type': 'text/markdown' },
      },
    });

    const retiredDirect = await worker.fetch(
      new Request('https://a14y.dev/scorecards/0.3.0-draft.md'),
      env,
    );
    expect(retiredDirect.status).toBe(200);
    expect(retiredDirect.headers.get('link')).toBe(
      '<https://a14y.dev/scorecards/0.3.0/>; rel="canonical"',
    );

    const retiredNegotiated = await worker.fetch(
      new Request('https://a14y.dev/scorecards/0.3.0-draft/', {
        headers: { Accept: 'text/markdown' },
      }),
      env,
    );
    expect(retiredNegotiated.status).toBe(301);
    expect(retiredNegotiated.headers.get('location')).toBe('https://a14y.dev/scorecards/0.3.0/');

    const retiredNegotiatedWithoutRedirectMap = await handleWorkerRequest(
      new Request('https://a14y.dev/scorecards/0.3.0-draft/', {
        headers: { Accept: 'text/markdown' },
      }),
      env,
    );
    expect(retiredNegotiatedWithoutRedirectMap.status).toBe(200);
    expect(retiredNegotiatedWithoutRedirectMap.headers.get('link')).toBe(
      '<https://a14y.dev/scorecards/0.3.0/>; rel="canonical"',
    );

    const retiredCheck = await worker.fetch(
      new Request('https://a14y.dev/scorecards/0.3.0-draft/checks/html.canonical-link.md'),
      env,
    );
    expect(retiredCheck.status).toBe(200);
    expect(retiredCheck.headers.get('link')).toBe(
      '<https://a14y.dev/scorecards/0.3.0/checks/html.canonical-link/>; rel="canonical"',
    );

    const activeDraft = await worker.fetch(
      new Request('https://a14y.dev/scorecards/0.4.0-draft.md'),
      env,
    );
    expect(activeDraft.status).toBe(200);
    expect(activeDraft.headers.get('link')).toBe(
      '<https://a14y.dev/scorecards/0.4.0-draft/>; rel="canonical"',
    );
  });

  it('serves standalone markdown discovery files without synthetic canonical Link', async () => {
    const { env } = makeEnv({
      '/AGENTS.md': {
        body: '# a14y\n',
        headers: { 'content-type': 'text/plain' },
      },
      '/sitemap.md': {
        body: '# Sitemap\n',
        headers: { 'content-type': 'text/markdown' },
      },
      '/.well-known/agent-skills/a14y/SKILL.md': {
        body: '---\nname: a14y\n---\n',
        headers: { 'content-type': 'text/markdown' },
      },
    });

    for (const path of ['/AGENTS.md', '/sitemap.md', '/.well-known/agent-skills/a14y/SKILL.md']) {
      const res = await worker.fetch(new Request(`https://a14y.dev${path}`), env);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(res.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);
      expect(res.headers.get('link')).toBeNull();
    }
  });

  it('passes through 404 for missing .md files without synthetic canonical Link', async () => {
    const { env } = makeEnv({});
    const res = await worker.fetch(new Request('https://a14y.dev/missing.md'), env);
    expect(res.status).toBe(404);
    expect(res.headers.get('link')).toBeNull();
  });

  it('never returns a body for HEAD requests across HTML, negotiated markdown, and direct .md', async () => {
    const { env } = makeEnv({
      '/': {
        body: '<!doctype html><html><body>Home</body></html>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
      '/index.md': {
        body: '# Home\n',
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
      },
    });

    const htmlHead = await worker.fetch(new Request('https://a14y.dev/', { method: 'HEAD' }), env);
    expect(htmlHead.status).toBe(200);
    expect(htmlHead.body).toBeNull();
    expect(htmlHead.headers.get('vary')).toBe('Accept');
    expect(htmlHead.headers.get('content-usage')).toBe(CONTENT_USAGE_VALUE);

    const negotiatedHead = await worker.fetch(
      new Request('https://a14y.dev/', {
        method: 'HEAD',
        headers: { Accept: 'text/markdown' },
      }),
      env,
    );
    expect(negotiatedHead.status).toBe(200);
    expect(negotiatedHead.body).toBeNull();
    expect(negotiatedHead.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(negotiatedHead.headers.get('vary')).toBe('Accept');
    expect(negotiatedHead.headers.get('link')).toBe('<https://a14y.dev/>; rel="canonical"');

    const directMdHead = await worker.fetch(
      new Request('https://a14y.dev/index.md', { method: 'HEAD' }),
      env,
    );
    expect(directMdHead.status).toBe(200);
    expect(directMdHead.body).toBeNull();
    expect(directMdHead.headers.get('link')).toBe('<https://a14y.dev/>; rel="canonical"');
  });

  it('skips mirror lookup for non-page static files even when Accept: text/markdown is sent', async () => {
    const { env, calls } = makeEnv({
      '/robots.txt': {
        body: 'User-agent: *\nAllow: /\n',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      },
    });

    const res = await worker.fetch(
      new Request('https://a14y.dev/robots.txt', { headers: { Accept: 'text/markdown' } }),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('User-agent: *');
    expect(calls).toEqual(['GET /robots.txt']);
  });

  it('passes non-GET/HEAD requests directly to ASSETS without negotiation', async () => {
    const { env, calls } = makeEnv({
      '/': {
        status: 405,
        body: 'Method Not Allowed',
        headers: { 'content-type': 'text/plain' },
      },
    });

    const res = await worker.fetch(
      new Request('https://a14y.dev/', {
        method: 'POST',
        headers: { Accept: 'text/markdown' },
      }),
      env,
    );
    expect(res.status).toBe(405);
    expect(calls).toEqual(['POST /']);
  });

  it('logs structured JSON and returns 500 when ASSETS.fetch throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const env = {
        ASSETS: {
          fetch: vi.fn(async () => {
            throw new Error('assets boom');
          }),
        } as unknown as Fetcher,
      } satisfies Env;

      const res = await worker.fetch(new Request('https://a14y.dev/spec/'), env);
      expect(res.status).toBe(500);
      expect(await res.text()).toBe('Internal Server Error');
      expect(errorSpy).toHaveBeenCalledTimes(1);

      const logged = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(logged).toEqual({
        message: 'unhandled worker error',
        method: 'GET',
        path: '/spec/',
        error: 'assets boom',
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('serves 301 permanent redirects for legacy /research/<slug>/ and retired draft URLs in one hop', async () => {
    expect(Object.keys(PERMANENT_REDIRECTS).length).toBeGreaterThan(300);
    const { env, calls } = makeEnv({
      '/research/web/': {
        body: '<!doctype html><html><body>Web study</body></html>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    });

    const researchSlash = await worker.fetch(new Request('https://a14y.dev/research/turso/'), env);
    expect(researchSlash.status).toBe(301);
    expect(researchSlash.headers.get('location')).toBe('https://a14y.dev/leaderboard/turso/');

    const researchNoSlash = await worker.fetch(
      new Request('https://a14y.dev/research/turso?utm=search'),
      env,
    );
    expect(researchNoSlash.status).toBe(301);
    expect(researchNoSlash.headers.get('location')).toBe(
      'https://a14y.dev/leaderboard/turso/?utm=search',
    );

    const researchHead = await worker.fetch(
      new Request('https://a14y.dev/research/turso/', { method: 'HEAD' }),
      env,
    );
    expect(researchHead.status).toBe(301);
    expect(researchHead.body).toBeNull();
    expect(researchHead.headers.get('location')).toBe('https://a14y.dev/leaderboard/turso/');

    const retiredOverview = await worker.fetch(
      new Request('https://a14y.dev/scorecards/0.3.0-draft'),
      env,
    );
    expect(retiredOverview.status).toBe(301);
    expect(retiredOverview.headers.get('location')).toBe('https://a14y.dev/scorecards/0.3.0/');

    const retiredChanges = await worker.fetch(
      new Request('https://a14y.dev/scorecards/0.3.0-draft/changes'),
      env,
    );
    expect(retiredChanges.status).toBe(301);
    expect(retiredChanges.headers.get('location')).toBe(
      'https://a14y.dev/scorecards/0.3.0/changes/',
    );

    const retiredCheck = await worker.fetch(
      new Request('https://a14y.dev/scorecards/0.3.0-draft/checks/html.canonical-link?ref=x'),
      env,
    );
    expect(retiredCheck.status).toBe(301);
    expect(retiredCheck.headers.get('location')).toBe(
      'https://a14y.dev/scorecards/0.3.0/checks/html.canonical-link/?ref=x',
    );

    const staging = await worker.fetch(
      new Request('https://a14y.oakandohmllc.workers.dev/research/turso/'),
      env,
    );
    expect(staging.status).toBe(301);
    expect(staging.headers.get('location')).toBe(
      'https://a14y.oakandohmllc.workers.dev/leaderboard/turso/',
    );

    const local = await worker.fetch(new Request('http://localhost:8788/research/turso'), env);
    expect(local.status).toBe(301);
    expect(local.headers.get('location')).toBe('http://localhost:8788/leaderboard/turso/');

    expect(calls).toEqual([]);

    // Real /research/ articles and excluded slugs (amd, mckinsey) must not redirect.
    const article = await worker.fetch(new Request('https://a14y.dev/research/web/'), env);
    expect(article.status).toBe(200);

    const amd = await worker.fetch(new Request('https://a14y.dev/research/amd/'), env);
    expect(amd.status).toBe(404);

    const mckinsey = await worker.fetch(new Request('https://a14y.dev/research/mckinsey/'), env);
    expect(mckinsey.status).toBe(404);
  });

  it('serves 302 temporary redirects for /scorecards/draft/* HTML and .md aliases', async () => {
    const { env, calls } = makeEnv({});

    const indexNoSlash = await worker.fetch(new Request('https://a14y.dev/scorecards/draft'), env);
    expect(indexNoSlash.status).toBe(302);
    expect(indexNoSlash.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}/`,
    );

    const indexSlash = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft/?tab=checks'),
      env,
    );
    expect(indexSlash.status).toBe(302);
    expect(indexSlash.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}/?tab=checks`,
    );

    const changes = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft/changes'),
      env,
    );
    expect(changes.status).toBe(302);
    expect(changes.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}/changes/`,
    );

    const check = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft/checks/html.canonical-link/'),
      env,
    );
    expect(check.status).toBe(302);
    expect(check.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}/checks/html.canonical-link/`,
    );

    const rootMd = await worker.fetch(new Request('https://a14y.dev/scorecards/draft.md'), env);
    expect(rootMd.status).toBe(302);
    expect(rootMd.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}.md`,
    );

    const checkMd = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft/checks/html.canonical-link.md?raw=1'),
      env,
    );
    expect(checkMd.status).toBe(302);
    expect(checkMd.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}/checks/html.canonical-link.md?raw=1`,
    );

    const headDraft = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft/', { method: 'HEAD' }),
      env,
    );
    expect(headDraft.status).toBe(302);
    expect(headDraft.body).toBeNull();

    const stagingDraft = await worker.fetch(
      new Request('https://a14y.oakandohmllc.workers.dev/scorecards/draft/'),
      env,
    );
    expect(stagingDraft.status).toBe(302);
    expect(stagingDraft.headers.get('location')).toBe(
      `https://a14y.oakandohmllc.workers.dev/scorecards/${DRAFT_SCORECARD_VERSION}/`,
    );

    expect(calls).toEqual([]);
  });

  it('supports synthetic redirect configs in handleWorkerRequest without global state', async () => {
    const { env, calls } = makeEnv({});
    const config = {
      permanentRedirects: { '/legacy/page/': '/new/page/' },
      draftScorecardVersion: '9.9.0-draft',
    };

    const perm = await handleWorkerRequest(
      new Request('https://a14y.dev/legacy/page?k=v'),
      env,
      config,
    );
    expect(perm.status).toBe(301);
    expect(perm.headers.get('location')).toBe('https://a14y.dev/new/page/?k=v');

    const temp = await handleWorkerRequest(
      new Request('https://a14y.dev/scorecards/draft/changes/'),
      env,
      config,
    );
    expect(temp.status).toBe(302);
    expect(temp.headers.get('location')).toBe('https://a14y.dev/scorecards/9.9.0-draft/changes/');
    expect(calls).toEqual([]);
  });

  it('passes non-GET/HEAD requests on redirect paths directly to ASSETS', async () => {
    const { env, calls } = makeEnv({
      '/research/turso/': { status: 405, body: 'Method Not Allowed' },
      '/scorecards/draft/': { status: 405, body: 'Method Not Allowed' },
    });

    const r1 = await worker.fetch(
      new Request('https://a14y.dev/research/turso/', { method: 'POST' }),
      env,
    );
    expect(r1.status).toBe(405);

    const r2 = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft/', { method: 'POST' }),
      env,
    );
    expect(r2.status).toBe(405);

    expect(calls).toEqual(['POST /research/turso/', 'POST /scorecards/draft/']);
  });

  it('prevents open redirects on www.a14y.dev with protocol-relative or multi-slash paths', async () => {
    const { env, calls } = makeEnv({});

    const doubleSlash = await worker.fetch(
      new Request('https://www.a14y.dev//evil.com/?q=1'),
      env,
    );
    expect(doubleSlash.status).toBe(301);
    expect(doubleSlash.headers.get('location')).toBe('https://a14y.dev/evil.com/?q=1');

    const tripleSlash = await worker.fetch(
      new Request('https://www.a14y.dev///evil.com'),
      env,
    );
    expect(tripleSlash.status).toBe(301);
    expect(tripleSlash.headers.get('location')).toBe('https://a14y.dev/evil.com');

    const backslash = await worker.fetch(
      new Request('https://www.a14y.dev/\\evil.com/path'),
      env,
    );
    expect(backslash.status).toBe(301);
    expect(backslash.headers.get('location')).toBe('https://a14y.dev/evil.com/path');

    expect(calls).toEqual([]);
  });

  it('normalizes repeated slashes and rejects malformed .md stems on /scorecards/draft/* redirects', async () => {
    const { env } = makeEnv({});

    const multiHtml = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft//changes'),
      env,
    );
    expect(multiHtml.status).toBe(302);
    expect(multiHtml.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}/changes/`,
    );

    const multiEvil = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft//evil.com'),
      env,
    );
    expect(multiEvil.status).toBe(302);
    expect(multiEvil.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}/evil.com/`,
    );

    const multiMd = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft//changes.md'),
      env,
    );
    expect(multiMd.status).toBe(302);
    expect(multiMd.headers.get('location')).toBe(
      `https://a14y.dev/scorecards/${DRAFT_SCORECARD_VERSION}/changes.md`,
    );

    const emptyStemMd = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft/.md'),
      env,
    );
    expect(emptyStemMd.status).toBe(404);

    const nestedEmptyStemMd = await worker.fetch(
      new Request('https://a14y.dev/scorecards/draft/checks/.md'),
      env,
    );
    expect(nestedEmptyStemMd.status).toBe(404);
  });

  it('ignores non-relative or protocol-relative permanent redirect targets as defense in depth', async () => {
    const { env } = makeEnv({});
    const config = {
      permanentRedirects: {
        '/bad-proto/': '//evil.com/',
        '/bad-abs/': 'https://evil.com/',
        '/good/': '/safe/',
      },
    };

    const badProto = await handleWorkerRequest(
      new Request('https://a14y.dev/bad-proto/'),
      env,
      config,
    );
    expect(badProto.status).toBe(404);

    const badAbs = await handleWorkerRequest(
      new Request('https://a14y.dev/bad-abs/'),
      env,
      config,
    );
    expect(badAbs.status).toBe(404);

    const good = await handleWorkerRequest(
      new Request('https://a14y.dev/good/'),
      env,
      config,
    );
    expect(good.status).toBe(301);
    expect(good.headers.get('location')).toBe('https://a14y.dev/safe/');
  });
});
