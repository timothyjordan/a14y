import { lookup } from 'node:dns/promises';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleProxy, type ProxyDeps } from './handler.js';
import {
  createPinnedFetch,
  pinnedFetch,
  type PinnedFetchOptions,
  type PinnedLookupFn,
} from './pinned-fetch.js';
import { createRateLimiter } from './rate-limit.js';

export { createPinnedFetch, pinnedFetch, type PinnedFetchOptions, type PinnedLookupFn };
import {
  ALLOWED_ORIGINS,
  EXTRA_ORIGINS_ENV,
  RATE_LIMIT_CAPACITY,
  RATE_LIMIT_REFILL_PER_SEC,
  resolveAllowedOrigins,
} from './config.js';

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export async function defaultLookupHost(hostname: string): Promise<string[]> {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
}

function toRequest(req: IncomingMessage): Request {
  const rawHost = req.headers.host;
  const host = rawHost === undefined ? 'localhost' : rawHost;
  const base = new URL(`http://${host}`);
  if (
    base.pathname !== '/' ||
    base.search !== '' ||
    base.hash !== '' ||
    base.username !== '' ||
    base.password !== ''
  ) {
    throw new Error('invalid host header');
  }

  const rawPath = req.url ?? '/';
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) {
    throw new Error('invalid request path');
  }
  const requestUrl = new URL(rawPath, base);
  if (requestUrl.origin !== base.origin) {
    throw new Error('invalid request url');
  }

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }

  return new Request(requestUrl, {
    method: req.method,
    headers,
  });
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  const buffer = Buffer.from(await response.arrayBuffer());
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(buffer);
}

function writePlainError(res: ServerResponse, status: number, message: string): void {
  if (!res.headersSent) {
    res.statusCode = status;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('x-content-type-options', 'nosniff');
    res.end(message);
  } else if (!res.writableEnded) {
    res.end();
  }
}

export function createRequestListener(
  deps: ProxyDeps = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const effectiveDeps: ProxyDeps = {
    lookupHost: defaultLookupHost,
    fetchImpl: pinnedFetch,
    ...deps,
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = (req.method ?? '').toUpperCase();
      if (!ALLOWED_METHODS.has(method)) {
        writePlainError(res, 405, 'method not allowed');
        return;
      }

      let request: Request;
      try {
        request = toRequest(req);
      } catch {
        writePlainError(res, 400, 'invalid request');
        return;
      }

      const response = await handleProxy(request, {
        ...effectiveDeps,
        remoteIp: effectiveDeps.remoteIp ?? req.socket?.remoteAddress,
      });
      await writeResponse(res, response);
    } catch {
      writePlainError(res, 500, 'internal error');
    }
  };
}

export function createProxyServer(deps: ProxyDeps = {}): Server {
  return createHttpServer(createRequestListener(deps));
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const rateLimiter = createRateLimiter({
    capacity: RATE_LIMIT_CAPACITY,
    refillPerSec: RATE_LIMIT_REFILL_PER_SEC,
  });

  // Hardcoded allow-list plus any PROXY_EXTRA_ORIGINS (unset in production).
  const allowedOrigins = resolveAllowedOrigins(process.env);

  // Cloud Run injects PORT (8080). Fall back to 8787 for local dev.
  const port = Number(process.env.PORT ?? 8787);

  const server = createProxyServer({
    rateLimiter,
    allowedOrigins,
    lookupHost: defaultLookupHost,
    fetchImpl: pinnedFetch,
  });

  server.listen(port, () => {
    // Coarse startup log only; never logs target URLs.
    console.log(`a14y scan-proxy listening on :${port}`);
    const extra = allowedOrigins.length - ALLOWED_ORIGINS.length;
    if (extra > 0) console.log(`  + ${extra} extra CORS origin(s) from ${EXTRA_ORIGINS_ENV}`);
  });
}
