import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import type {
  FetchedPage,
  HttpClient,
  HttpFetchOptions,
  HttpResponse,
} from './types';

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export interface CreateHttpClientOptions {
  /**
   * Override the underlying fetch. Defaults to `globalThis.fetch`, which is
   * present in both Node 18+ and Chrome MV3 service workers — that is the
   * mechanism that lets the CLI and the extension share this client.
   */
  fetchImpl?: FetchImpl;
  /** Default maximum redirect hops to follow. Default 10. */
  defaultMaxRedirects?: number;
  /** Default User-Agent applied to outbound requests. */
  userAgent?: string;
  /**
   * Default per-request timeout in milliseconds. Aborts the underlying fetch
   * if a single hop exceeds it. Default 60_000 (60s) — long enough not to
   * trip on slow-but-valid servers, short enough that one stalled connection
   * cannot pin a worker indefinitely.
   */
  defaultTimeoutMs?: number;
  /**
   * Maximum response body size in bytes to buffer per request. Responses
   * exceeding this limit have their stream cancelled and the decoded UTF-8
   * prefix returned. Default `10 * 1024 * 1024` (10 MB).
   */
  maxBodyBytes?: number;
}

const DEFAULT_USER_AGENT = 'a14y/0.2 (+https://github.com/timothyjordan/a14y)';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

async function readCappedBody(
  response: Response,
  maxBytes: number,
): Promise<{ body: string; truncated: boolean }> {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength > maxBytes) {
      return {
        body: new TextDecoder('utf-8', { fatal: false }).decode(
          encoded.subarray(0, maxBytes),
        ),
        truncated: true,
      };
    }
    return { body: text, truncated: false };
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const chunks: string[] = [];
  let received = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - received;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(decoder.decode(value.subarray(0, remaining), { stream: false }));
        } else {
          const tail = decoder.decode();
          if (tail) chunks.push(tail);
        }
        await reader.cancel().catch(() => {});
        return { body: chunks.join(''), truncated: true };
      }

      chunks.push(decoder.decode(value, { stream: true }));
      received += value.byteLength;
    }
    const tail = decoder.decode();
    if (tail) chunks.push(tail);
    return { body: chunks.join(''), truncated: false };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Stream/reader may already be released or errored.
    }
  }
}

export function createHttpClient(opts: CreateHttpClientOptions = {}): HttpClient {
  const fetchImpl: FetchImpl | undefined = opts.fetchImpl ?? (globalThis as { fetch?: FetchImpl }).fetch;
  if (!fetchImpl) {
    throw new Error(
      'createHttpClient: no fetch implementation available. Pass `fetchImpl` or run on a platform with global fetch (Node >=18, modern browsers).',
    );
  }
  const defaultMaxRedirects = opts.defaultMaxRedirects ?? 10;
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  const defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultMaxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  async function doFetch(url: string, options: HttpFetchOptions = {}): Promise<HttpResponse> {
    const method = options.method ?? 'GET';
    const maxHops = options.maxRedirects ?? defaultMaxRedirects;
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const maxBodyBytes = options.maxBodyBytes ?? defaultMaxBodyBytes;
    const redirectChain: string[] = [];

    let currentUrl = url;
    let hops = 0;

    while (true) {
      // Re-arm the timeout per hop. A redirect chain that bounces through a
      // stalled host can't escape the per-request budget that way. The signal
      // also covers the body read below — some servers (e.g. Google sitemap
      // children under non-browser UAs) accept the connection then drip the
      // body out over many seconds, which would hang otherwise.
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const response = await fetchImpl!(currentUrl, {
          method,
          headers: { 'user-agent': userAgent, ...(options.headers ?? {}) },
          redirect: 'manual',
          credentials: 'omit',
          signal: ac.signal,
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (location) {
            // Cancel the 3xx body before resolving Location or checking
            // maxHops so neither an oversized redirect payload nor a thrown
            // error can leak the underlying connection/stream.
            await cancelBody(response);
            const nextUrl = new URL(location, currentUrl).toString();
            if (options.validateRedirectUrl && !options.validateRedirectUrl(nextUrl)) {
              throw new Error(`Redirect target blocked by URL validator: ${nextUrl}`);
            }
            redirectChain.push(currentUrl);
            currentUrl = nextUrl;
            hops++;
            if (hops > maxHops) {
              throw new Error(
                `Too many redirects (${hops}) starting at ${url}; last hop was ${currentUrl}`,
              );
            }
            continue;
          }
        }

        if (method === 'HEAD') {
          await cancelBody(response);
          return {
            url: currentUrl,
            originalUrl: url,
            status: response.status,
            headers: response.headers,
            body: '',
            redirectChain,
          };
        }

        const { body, truncated } = await readCappedBody(response, maxBodyBytes);

        return {
          url: currentUrl,
          originalUrl: url,
          status: response.status,
          headers: response.headers,
          body,
          redirectChain,
          ...(truncated ? { truncated: true } : {}),
        };
      } catch (e) {
        if (ac.signal.aborted) {
          throw new Error(
            `Request to ${currentUrl} exceeded ${timeoutMs}ms timeout`,
          );
        }
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async function fetchPage(url: string, options?: HttpFetchOptions): Promise<FetchedPage> {
    const resp = await doFetch(url, options);
    return makeFetchedPage(resp);
  }

  return { fetch: doFetch, fetchPage };
}

/**
 * Wrap an `HttpResponse` into a `FetchedPage` with a lazy/disposable `$`.
 * Exported so test helpers can produce the exact same shape without
 * duplicating the getter/dispose plumbing.
 *
 * Cheerio parsing is deferred until first read. After `dispose()` the
 * cached parse is dropped; the next read lazily re-parses from `body`.
 */
export function makeFetchedPage(resp: HttpResponse): FetchedPage {
  let dom: CheerioAPI | null = null;
  return {
    url: resp.url,
    originalUrl: resp.originalUrl,
    status: resp.status,
    headers: resp.headers,
    body: resp.body,
    redirectChain: resp.redirectChain,
    ...(resp.truncated ? { truncated: true } : {}),
    get $(): CheerioAPI {
      // Cheerio is happy with an empty string; non-HTML responses just
      // produce a $ that finds nothing, which is fine for non-HTML checks.
      return (dom ??= cheerio.load(resp.body));
    },
    dispose(): void {
      dom = null;
    },
  };
}
