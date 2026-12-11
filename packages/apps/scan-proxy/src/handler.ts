import {
  ALLOWED_ORIGINS,
  EXPOSED_HEADERS,
  MAX_BODY_BYTES,
  PROXY_USER_AGENT,
  UPSTREAM_TIMEOUT_MS,
} from './config.js';
import type { RateLimiter } from './rate-limit.js';
import {
  isBlockedHostError,
  isIpLiteral,
  isPrivateOrLoopbackIp,
  normalizeHostname,
  validateTargetUrl,
} from './validate.js';

export interface ProxyDeps {
  /** Override the upstream fetch. Wired to `pinnedFetch` by `server.ts` in
   *  production so DNS is re-validated at socket-connect time (no TOCTOU);
   *  defaults to global `fetch` here for direct unit tests. */
  fetchImpl?: typeof fetch;
  /** Optional per-IP limiter. When omitted, no limiting is applied. */
  rateLimiter?: RateLimiter;
  /** Override the body cap (tests). Defaults to MAX_BODY_BYTES. */
  maxBodyBytes?: number;
  /** Override the upstream fetch + body-read timeout (tests). Defaults to UPSTREAM_TIMEOUT_MS. */
  upstreamTimeoutMs?: number;
  /** CORS allow-list. Defaults to the hardcoded `ALLOWED_ORIGINS`; the server
   *  passes the env-resolved list so `PROXY_EXTRA_ORIGINS` takes effect. */
  allowedOrigins?: readonly string[];
  /** Peer IP address from the underlying socket (fallback when XFF is absent). */
  remoteIp?: string;
  /** DNS resolver for SSRF protection on non-literal hostnames. Wired to
   *  `dns.promises.lookup` by `server.ts` in production; optional here so
   *  offline unit tests calling `handleProxy` directly stay deterministic. */
  lookupHost?: (hostname: string) => Promise<string[]>;
}

const MAX_ACCEPT_LENGTH = 256;
const PASSTHROUGH_HEADERS = ['content-type', 'location', 'x-robots-tag', 'link'] as const;

/**
 * The whole proxy, as a single Web-standard request handler. The Node server
 * in `server.ts` is just a thin adapter around this; tests exercise it directly
 * with real Request/Response objects.
 *
 * Contract with the browser client (`createProxyFetch` in the docs app):
 *   - A *successful relay* always returns HTTP 200 and carries the real
 *     upstream status in `x-a14y-status` (even for upstream 404/500/3xx). The
 *     client rebuilds a Response from that so @a14y/core's manual redirect
 *     handling keeps working without the browser auto-following cross-origin.
 *   - A *proxy-level error* (bad target, method, rate limit, upstream failure,
 *     oversized body) returns a non-200 WITHOUT `x-a14y-status`, which the
 *     client treats as a hard failure to surface to the user.
 */
export async function handleProxy(request: Request, deps: ProxyDeps = {}): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const maxBodyBytes = deps.maxBodyBytes ?? MAX_BODY_BYTES;
  const timeoutMs = deps.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const allowedOrigins = deps.allowedOrigins ?? ALLOWED_ORIGINS;
  const cors = corsHeaders(request.headers.get('origin'), allowedOrigins);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }

  const url = new URL(request.url);
  // `/healthz` is reserved by Cloud Run's Google Frontend and never reaches the
  // container, so the canonical health path is `/health` (both are accepted).
  if (url.pathname === '/health' || url.pathname === '/healthz') {
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return proxyError(405, 'method not allowed', cors);
  }

  if (deps.rateLimiter && !deps.rateLimiter.take(clientIp(request, deps.remoteIp))) {
    return proxyError(429, 'rate limit exceeded', cors);
  }

  const target = validateTargetUrl(url.searchParams.get('url'));
  if (!target.ok) {
    return proxyError(400, target.reason, cors);
  }

  if (deps.lookupHost) {
    const hostname = normalizeHostname(target.url.hostname);
    if (!isIpLiteral(hostname)) {
      let addresses: string[];
      try {
        addresses = await deps.lookupHost(hostname);
      } catch {
        return proxyError(502, 'upstream fetch failed', cors);
      }
      if (addresses.some((ip) => isPrivateOrLoopbackIp(ip))) {
        return proxyError(400, 'blocked host', cors);
      }
      if (addresses.length === 0) {
        return proxyError(502, 'upstream fetch failed', cors);
      }
    }
  }

  const upstreamHeaders: Record<string, string> = { 'user-agent': PROXY_USER_AGENT };
  const accept = safeAcceptHeader(request);
  if (accept) upstreamHeaders.accept = accept;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let upstream: Response;
  let body: Uint8Array | null = null;
  try {
    upstream = await fetchImpl(target.url.toString(), {
      method: request.method,
      headers: upstreamHeaders,
      redirect: 'manual',
      credentials: 'omit',
      signal: controller.signal,
    });

    if (request.method !== 'HEAD') {
      const read = await readCapped(upstream, maxBodyBytes, controller.signal);
      if (read.truncated) {
        return proxyError(413, 'response too large', cors);
      }
      body = read.bytes;
    } else {
      await upstream.body?.cancel();
    }
  } catch (err) {
    if (isBlockedHostError(err)) {
      return proxyError(400, 'blocked host', cors);
    }
    return proxyError(502, 'upstream fetch failed', cors);
  } finally {
    clearTimeout(timer);
  }

  const headers = new Headers(cors);
  headers.set('x-a14y-status', String(upstream.status));
  for (const name of PASSTHROUGH_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('access-control-expose-headers', EXPOSED_HEADERS);
  headers.set('content-security-policy', "default-src 'none'; sandbox");
  headers.set('x-content-type-options', 'nosniff');
  // Always 200 to the client; the real status rides in x-a14y-status.
  // Cast: undici's Response accepts a Uint8Array body at runtime; the
  // lib.dom BodyInit type just doesn't model Node's generic typed arrays.
  return new Response(body as BodyInit | null, { status: 200, headers });
}

function corsHeaders(origin: string | null, allowedOrigins: readonly string[]): Headers {
  const headers = new Headers({
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': 'accept',
    vary: 'Origin',
  });
  if (origin && allowedOrigins.includes(origin)) {
    headers.set('access-control-allow-origin', origin);
  }
  return headers;
}

function safeAcceptHeader(request: Request): string | undefined {
  const raw = request.headers.get('accept');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ACCEPT_LENGTH) return undefined;
  if (/[\r\n]/.test(trimmed)) return undefined;
  return trimmed;
}

function proxyError(status: number, reason: string, cors: Headers): Response {
  const headers = new Headers(cors);
  headers.set('content-type', 'text/plain; charset=utf-8');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(reason, { status, headers });
}

function clientIp(request: Request, remoteIp?: string): string {
  // Cloud Run's Google Frontend appends the true client IP as the rightmost
  // entry of X-Forwarded-For; taking the leftmost allows spoofing.
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd) {
    const parts = fwd.split(',');
    for (let i = parts.length - 1; i >= 0; i--) {
      const ip = parts[i].trim();
      if (ip.length > 0) return ip;
    }
  }
  const sockIp = remoteIp?.trim();
  if (sockIp) return sockIp;
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'unknown';
}

async function readCapped(
  resp: Response,
  cap: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('aborted');
  }
  if (!resp.body) {
    const bytes = new Uint8Array(await resp.arrayBuffer());
    return { bytes, truncated: bytes.byteLength > cap };
  }
  const reader = resp.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw signal.reason ?? new Error('aborted');
      }
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel();
        return { bytes: new Uint8Array(0), truncated: true };
      }
      chunks.push(value);
    }
    if (chunks.length === 0) return { bytes: new Uint8Array(0), truncated: false };
    if (chunks.length === 1) return { bytes: chunks[0], truncated: false };
    return { bytes: Buffer.concat(chunks, total), truncated: false };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
