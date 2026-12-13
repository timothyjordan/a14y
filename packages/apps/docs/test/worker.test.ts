import { describe, expect, it, vi } from 'vitest';
import worker from '../src/worker';
import {
  CONTENT_USAGE_VALUE,
  appendVary,
  canonicalOriginFor,
  canonicalPathForMarkdown,
  isStandaloneMarkdownPath,
  mirrorPathFor,
  prefersMarkdown,
} from '../src/lib/worker-handler';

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
    expect(retiredNegotiated.status).toBe(200);
    expect(retiredNegotiated.headers.get('link')).toBe(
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
});
