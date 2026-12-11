import { describe, it, expect } from 'vitest';
import { handleProxy } from '../src/handler';

const ORIGIN = 'https://a14y.dev';

function req(
  target: string | null,
  opts: {
    method?: string;
    origin?: string | null;
    path?: string;
    headers?: Record<string, string>;
  } = {},
): Request {
  const path = opts.path ?? '/';
  const qs = target == null ? '' : `?url=${encodeURIComponent(target)}`;
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const origin = opts.origin === undefined ? ORIGIN : opts.origin;
  if (origin) headers.origin = origin;
  return new Request(`https://proxy.example${path}${qs}`, {
    method: opts.method ?? 'GET',
    headers,
  });
}

/** A fetch stub that records calls and returns a scripted Response. */
function stubFetch(resp: Response | (() => Promise<Response>)) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return typeof resp === 'function' ? await resp() : resp;
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe('handleProxy', () => {
  it('proxies a 200 and wraps the upstream status in x-a14y-status', async () => {
    const f = stubFetch(
      new Response('User-agent: *', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    );
    const res = await handleProxy(req('https://example.com/robots.txt'), { fetchImpl: f.impl });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-a14y-status')).toBe('200');
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(res.headers.get('access-control-expose-headers')).toContain('x-a14y-status');
    expect(await res.text()).toBe('User-agent: *');
    // upstream fetched with the a14y UA and manual redirect
    expect(f.calls[0].url).toBe('https://example.com/robots.txt');
    expect((f.calls[0].init.headers as Record<string, string>)['user-agent']).toMatch(/a14y/);
    expect(f.calls[0].init.redirect).toBe('manual');
  });

  it('passes an upstream 404 through as a 200 envelope with x-a14y-status 404', async () => {
    const f = stubFetch(new Response('nope', { status: 404 }));
    const res = await handleProxy(req('https://example.com/llms.txt'), { fetchImpl: f.impl });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-a14y-status')).toBe('404');
  });

  it('passes an upstream redirect through with location so core can follow it', async () => {
    const f = stubFetch(
      new Response(null, { status: 301, headers: { location: 'https://example.com/new' } }),
    );
    const res = await handleProxy(req('https://example.com/old'), { fetchImpl: f.impl });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-a14y-status')).toBe('301');
    expect(res.headers.get('location')).toBe('https://example.com/new');
  });

  it('answers OPTIONS preflight with CORS headers and no envelope', async () => {
    const res = await handleProxy(req(null, { method: 'OPTIONS' }), { fetchImpl: stubFetch(new Response()).impl });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(res.headers.get('x-a14y-status')).toBeNull();
  });

  it('serves /health and /healthz without a proxy fetch', async () => {
    for (const path of ['/health', '/healthz']) {
      const f = stubFetch(new Response('should not be called'));
      const res = await handleProxy(req(null, { path }), { fetchImpl: f.impl });
      expect(res.status).toBe(200);
      expect(f.calls.length).toBe(0);
    }
  });

  it('rejects disallowed methods (no envelope -> proxy-level error)', async () => {
    const res = await handleProxy(req('https://example.com/', { method: 'POST' }), {
      fetchImpl: stubFetch(new Response()).impl,
    });
    expect(res.status).toBe(405);
    expect(res.headers.get('x-a14y-status')).toBeNull();
  });

  it('rejects an invalid/blocked target with 400 and no envelope', async () => {
    const f = stubFetch(new Response('x'));
    const res = await handleProxy(req('http://169.254.169.254/'), { fetchImpl: f.impl });
    expect(res.status).toBe(400);
    expect(res.headers.get('x-a14y-status')).toBeNull();
    expect(f.calls.length).toBe(0); // never fetched the blocked target
  });

  it('returns 502 (no envelope) when the upstream fetch throws', async () => {
    const f = stubFetch(async () => {
      throw new Error('network down');
    });
    const res = await handleProxy(req('https://example.com/'), { fetchImpl: f.impl });
    expect(res.status).toBe(502);
    expect(res.headers.get('x-a14y-status')).toBeNull();
  });

  it('caps oversized bodies with 413', async () => {
    const big = 'a'.repeat(20);
    const f = stubFetch(new Response(big, { status: 200 }));
    const res = await handleProxy(req('https://example.com/'), { fetchImpl: f.impl, maxBodyBytes: 10 });
    expect(res.status).toBe(413);
    expect(res.headers.get('x-a14y-status')).toBeNull();
  });

  it('enforces the rate limiter (429, no envelope)', async () => {
    const f = stubFetch(new Response('ok'));
    const limiter = { take: () => false };
    const res = await handleProxy(req('https://example.com/'), { fetchImpl: f.impl, rateLimiter: limiter });
    expect(res.status).toBe(429);
    expect(f.calls.length).toBe(0);
  });

  it('does not set allow-origin for a disallowed origin', async () => {
    const f = stubFetch(new Response('ok', { status: 200 }));
    const res = await handleProxy(req('https://example.com/', { origin: 'https://evil.example' }), {
      fetchImpl: f.impl,
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('echoes an origin supplied via deps.allowedOrigins (env-extra path)', async () => {
    const devOrigin = 'http://100.68.69.57:4330';
    // Without the dep this origin is rejected; the server passes the
    // env-resolved list here so PROXY_EXTRA_ORIGINS origins are allowed.
    const rejected = await handleProxy(req('https://example.com/', { origin: devOrigin }), {
      fetchImpl: stubFetch(new Response('ok', { status: 200 })).impl,
    });
    expect(rejected.headers.get('access-control-allow-origin')).toBeNull();

    const allowed = await handleProxy(req('https://example.com/', { origin: devOrigin }), {
      fetchImpl: stubFetch(new Response('ok', { status: 200 })).impl,
      allowedOrigins: [ORIGIN, devOrigin],
    });
    expect(allowed.headers.get('access-control-allow-origin')).toBe(devOrigin);
  });

  it('keys rate limiting on the rightmost X-Forwarded-For IP and falls back to remoteIp', async () => {
    const seenKeys: string[] = [];
    const limiter = {
      take(key: string) {
        seenKeys.push(key);
        return true;
      },
    };
    const f = stubFetch(() => Promise.resolve(new Response('ok', { status: 200 })));

    await handleProxy(
      req('https://example.com/', {
        headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 198.51.100.7' },
      }),
      { fetchImpl: f.impl, rateLimiter: limiter, remoteIp: '10.0.0.1' },
    );
    await handleProxy(
      req('https://example.com/', {
        headers: { 'x-forwarded-for': '9.9.9.9, 198.51.100.7, ' },
      }),
      { fetchImpl: f.impl, rateLimiter: limiter, remoteIp: '10.0.0.1' },
    );
    await handleProxy(req('https://example.com/'), {
      fetchImpl: f.impl,
      rateLimiter: limiter,
      remoteIp: '203.0.113.5',
    });

    expect(seenKeys).toEqual(['198.51.100.7', '198.51.100.7', '203.0.113.5']);
  });

  it('forwards safe Accept header and exposes x-robots-tag and link headers', async () => {
    const preflight = await handleProxy(req(null, { method: 'OPTIONS' }), {
      fetchImpl: stubFetch(new Response()).impl,
    });
    expect(preflight.headers.get('access-control-allow-headers')).toBe('accept');

    const f = stubFetch(
      new Response('# Hello', {
        status: 200,
        headers: {
          'content-type': 'text/markdown',
          'x-robots-tag': 'noindex, nofollow',
          link: '</docs.md>; rel="alternate"; type="text/markdown"',
        },
      }),
    );
    const res = await handleProxy(
      req('https://example.com/page', { headers: { accept: 'text/markdown, text/html;q=0.9' } }),
      { fetchImpl: f.impl },
    );
    expect((f.calls[0].init.headers as Record<string, string>).accept).toBe(
      'text/markdown, text/html;q=0.9',
    );
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('link')).toBe('</docs.md>; rel="alternate"; type="text/markdown"');
    expect(res.headers.get('access-control-expose-headers')).toContain('x-robots-tag');
    expect(res.headers.get('access-control-expose-headers')).toContain('link');

    // Oversized Accept header is dropped rather than forwarded
    const f2 = stubFetch(new Response('ok', { status: 200 }));
    await handleProxy(
      req('https://example.com/page', { headers: { accept: 'a'.repeat(300) } }),
      { fetchImpl: f2.impl },
    );
    expect((f2.calls[0].init.headers as Record<string, string>).accept).toBeUndefined();
  });

  it('sets CSP sandbox and nosniff on every proxied response (anti-XSS)', async () => {
    const f = stubFetch(
      new Response('<svg onload="alert(1)"></svg>', {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      }),
    );
    const res = await handleProxy(req('https://example.com/evil.svg'), { fetchImpl: f.impl });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('blocks hostnames whose DNS resolves to private/loopback IPs via lookupHost', async () => {
    for (const resolved of [['127.0.0.1'], ['169.254.169.254'], ['93.184.216.34', '::1']]) {
      const f = stubFetch(new Response('secret'));
      const res = await handleProxy(req('https://rebind.example/'), {
        fetchImpl: f.impl,
        lookupHost: async () => resolved,
      });
      expect(res.status).toBe(400);
      expect(f.calls.length).toBe(0);
    }

    // Public resolution succeeds
    const fOk = stubFetch(new Response('public', { status: 200 }));
    const okRes = await handleProxy(req('https://public.example/'), {
      fetchImpl: fOk.impl,
      lookupHost: async () => ['93.184.216.34'],
    });
    expect(okRes.status).toBe(200);
    expect(fOk.calls.length).toBe(1);

    // DNS failure returns 502 without calling fetch
    const fErr = stubFetch(new Response('unused'));
    const errRes = await handleProxy(req('https://nxdomain.example/'), {
      fetchImpl: fErr.impl,
      lookupHost: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(errRes.status).toBe(502);
    expect(fErr.calls.length).toBe(0);
  });

  it('returns 502 when upstream body stream errors mid-read', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      pull(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    const f = stubFetch(new Response(stream, { status: 200 }));
    const res = await handleProxy(req('https://example.com/'), { fetchImpl: f.impl });
    expect(res.status).toBe(502);
    expect(res.headers.get('x-a14y-status')).toBeNull();
  });

  it('enforces upstreamTimeoutMs across the body read, not just response headers', async () => {
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([65]));
        // Never closes -> simulates slow-loris upstream after headers
      },
    });
    const f = stubFetch(new Response(stalledStream, { status: 200 }));
    const res = await handleProxy(req('https://example.com/slow'), {
      fetchImpl: f.impl,
      upstreamTimeoutMs: 40,
    });
    expect(res.status).toBe(502);
    expect(res.headers.get('x-a14y-status')).toBeNull();
  });

  it('handles multi-chunk upstream streams cleanly', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hello '));
        controller.enqueue(new TextEncoder().encode('world'));
        controller.close();
      },
    });
    const f = stubFetch(new Response(stream, { status: 200 }));
    const res = await handleProxy(req('https://example.com/multi'), { fetchImpl: f.impl });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello world');
  });
});
