import type { LookupAddress, LookupAllOptions, LookupOptions } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Readable, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  BlockedHostError,
  isIpLiteral,
  isPrivateOrLoopbackIp,
  normalizeHostname,
} from './validate.js';

export type PinnedLookupFn = (
  hostname: string,
  options: LookupAllOptions,
) => Promise<LookupAddress[]>;

export interface PinnedFetchOptions {
  /** Override DNS lookup (for tests). Defaults to `dns.promises.lookup`. */
  lookup?: PinnedLookupFn;
  /** Override http/https transport (for tests). Defaults to `node:http` / `node:https`. */
  requestImpl?: (url: URL, options: RequestOptions) => ClientRequest;
}

type SupportedEncoding = 'gzip' | 'deflate' | 'br';

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const defaultDnsLookup: PinnedLookupFn = (hostname, options) => dnsLookup(hostname, options);

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  if (signal.reason !== undefined) return new Error(String(signal.reason));
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function isBlockedHostname(host: string): boolean {
  return (
    !host ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateOrLoopbackIp(host)
  );
}

function createValidatedLookup(resolveHost: PinnedLookupFn): LookupFunction {
  return (
    hostname: string,
    options: LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    const returnAll = Boolean(options && options.all);
    const failLookup = (err: NodeJS.ErrnoException) => {
      if (returnAll) callback(err, []);
      else callback(err, '', 4);
    };

    const normalized = normalizeHostname(hostname);
    if (isBlockedHostname(normalized)) {
      failLookup(new BlockedHostError(`blocked host: ${hostname}`));
      return;
    }

    resolveHost(hostname, { all: true, verbatim: true })
      .then((results) => {
        if (results.length === 0) {
          const err: NodeJS.ErrnoException = Object.assign(
            new Error(`ENOTFOUND ${hostname}`),
            { code: 'ENOTFOUND' },
          );
          failLookup(err);
          return;
        }

        // Validate EVERY resolved address before family filtering so dual-stack
        // records mixing a public IP with a private/loopback IP are rejected.
        if (results.some((r) => !isIpLiteral(r.address) || isPrivateOrLoopbackIp(r.address))) {
          failLookup(new BlockedHostError(`blocked host: ${hostname}`));
          return;
        }

        const familyFilter =
          options && (options.family === 4 || options.family === 6) ? options.family : undefined;
        const filtered = familyFilter
          ? results.filter((r) => r.family === familyFilter)
          : results;
        if (filtered.length === 0) {
          const err: NodeJS.ErrnoException = Object.assign(
            new Error(`ENOTFOUND ${hostname}`),
            { code: 'ENOTFOUND' },
          );
          failLookup(err);
          return;
        }

        if (returnAll) {
          callback(null, filtered);
        } else {
          callback(null, filtered[0].address, filtered[0].family);
        }
      })
      .catch((err) => {
        failLookup(err instanceof Error ? (err as NodeJS.ErrnoException) : new Error(String(err)));
      });
  };
}

function parseEncodings(header: string | string[] | undefined): SupportedEncoding[] | null {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const tokens = raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && t !== 'identity');
  if (tokens.length === 0 || tokens.length > 3) return null;

  const encodings: SupportedEncoding[] = [];
  for (const token of tokens) {
    if (token === 'gzip' || token === 'x-gzip') encodings.push('gzip');
    else if (token === 'deflate') encodings.push('deflate');
    else if (token === 'br') encodings.push('br');
    else return null;
  }
  // Content-Encoding lists encodings in the order applied; decode in reverse.
  return encodings.reverse();
}

function toWebHeaders(res: IncomingMessage, stripEncodingHeaders: boolean): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (stripEncodingHeaders && (key === 'content-encoding' || key === 'content-length')) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.append(key, value);
    }
  }
  return headers;
}

function buildBodyStream(
  req: ClientRequest,
  res: IncomingMessage,
  encodings: SupportedEncoding[] | null,
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
  let finished = false;
  let activeSource: Readable = res;
  let decompressors: Transform[] = [];
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  const destroyAll = () => {
    for (const d of decompressors) {
      if (!d.destroyed) d.destroy();
    }
    if (!res.destroyed) res.destroy();
    if (!req.destroyed) req.destroy();
  };

  const cleanup = () => {
    if (signal) signal.removeEventListener('abort', onAbort);
  };

  const fail = (err: unknown) => {
    if (finished) return;
    finished = true;
    cleanup();
    destroyAll();
    try {
      controllerRef?.error(err instanceof Error ? err : new Error(String(err)));
    } catch {
      // controller may already be closed or errored
    }
  };

  const close = () => {
    if (finished) return;
    finished = true;
    cleanup();
    try {
      controllerRef?.close();
    } catch {
      // controller may already be closed or errored
    }
  };

  function onAbort() {
    fail(abortError(signal!));
  }

  const wireOutput = (stream: Readable) => {
    stream.on('data', (chunk: Buffer | Uint8Array) => {
      if (finished || !controllerRef) return;
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      controllerRef.enqueue(bytes);
      if (controllerRef.desiredSize !== null && controllerRef.desiredSize <= 0) {
        stream.pause();
      }
    });
    stream.on('end', () => {
      if (!res.complete) {
        fail(new Error('upstream response truncated'));
        return;
      }
      close();
    });
    stream.on('error', (err) => fail(err));
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;

      if (signal) {
        if (signal.aborted) {
          fail(abortError(signal));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('error', (err) => fail(err));
      res.on('error', (err) => fail(err));
      res.on('close', () => {
        if (!finished && !res.complete) {
          fail(new Error('upstream connection closed prematurely'));
        }
      });

      if (!encodings) {
        wireOutput(res);
      } else {
        // Lazily attach decompressors on the first non-empty chunk so 0-byte
        // responses carrying `content-encoding: gzip` (common on 301/404) close
        // cleanly instead of failing with unexpected EOF.
        let started = false;
        const onFirstData = (firstChunk: Buffer) => {
          if (finished || firstChunk.byteLength === 0) return;
          started = true;
          res.removeListener('data', onFirstData);
          res.removeListener('end', onEmptyEnd);
          res.pause();
          res.unshift(firstChunk);

          const chain: Transform[] = encodings.map((enc) =>
            enc === 'gzip'
              ? createGunzip()
              : enc === 'br'
                ? createBrotliDecompress()
                : createInflate(),
          );
          decompressors = chain;
          for (const d of chain) {
            d.on('error', (err) => fail(err));
          }
          for (let i = 0; i < chain.length - 1; i++) {
            chain[i].pipe(chain[i + 1]);
          }
          const head = chain[0];
          const tail = chain[chain.length - 1];
          activeSource = tail;
          wireOutput(tail);
          res.pipe(head);
        };
        const onEmptyEnd = () => {
          if (started || finished) return;
          if (!res.complete) {
            fail(new Error('upstream response truncated'));
            return;
          }
          close();
        };
        res.on('data', onFirstData);
        res.on('end', onEmptyEnd);
      }
    },
    pull() {
      if (!finished) {
        activeSource.resume();
      }
    },
    cancel() {
      if (finished) return;
      finished = true;
      cleanup();
      destroyAll();
    },
  });
}

/**
 * Create a Web `fetch`-compatible upstream requester backed by Node's built-in
 * `http.request` / `https.request` with a custom `lookup` callback that validates
 * every resolved IP right at socket-connect time.
 *
 * Eliminates the DNS-rebinding TOCTOU window between pre-fetch DNS checks and
 * socket connection while keeping zero runtime dependencies.
 */
export function createPinnedFetch(options: PinnedFetchOptions = {}): typeof fetch {
  const resolveHost = options.lookup ?? defaultDnsLookup;
  const validatedLookup = createValidatedLookup(resolveHost);
  const requestFn =
    options.requestImpl ??
    ((url: URL, reqOpts: RequestOptions) =>
      url.protocol === 'https:' ? httpsRequest(url, reqOpts) : httpRequest(url, reqOpts));

  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      return Promise.reject(abortError(signal));
    }

    let url: URL;
    try {
      url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    } catch (err) {
      return Promise.reject(err);
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return Promise.reject(new TypeError(`unsupported protocol: ${url.protocol}`));
    }

    // Defense in depth: Node's net.connect skips `lookup` for IP literals, so
    // block private/loopback literals (and blocked hostnames) before creating a socket.
    const host = normalizeHostname(url.hostname);
    if (isBlockedHostname(host)) {
      return Promise.reject(new BlockedHostError(`blocked host: ${host}`));
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const reqHeaders: Record<string, string> = {};
    const inputHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    inputHeaders.forEach((value, key) => {
      reqHeaders[key] = value;
    });
    if (!inputHeaders.has('accept-encoding')) {
      reqHeaders['accept-encoding'] = 'gzip, deflate, br';
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;

      const reqOpts: RequestOptions = {
        method,
        headers: reqHeaders,
        // Disable keep-alive pooling so every request runs `validatedLookup`
        // and connects to a freshly validated IP.
        agent: false,
        lookup: validatedLookup,
      };

      const req = requestFn(url, reqOpts);

      const cleanupPreResponse = () => {
        if (signal) signal.removeEventListener('abort', onPreResponseAbort);
        req.removeListener('error', onPreResponseError);
      };

      const onPreResponseError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupPreResponse();
        reject(err);
      };

      const onPreResponseAbort = () => {
        if (settled) return;
        settled = true;
        cleanupPreResponse();
        const err = abortError(signal!);
        req.on('error', () => {});
        req.destroy(err);
        reject(err);
      };

      req.on('error', onPreResponseError);
      if (signal) {
        signal.addEventListener('abort', onPreResponseAbort, { once: true });
      }

      req.once('response', (res: IncomingMessage) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        cleanupPreResponse();

        const status = res.statusCode ?? 0;
        const isNullBody = method === 'HEAD' || NULL_BODY_STATUSES.has(status);
        const encodings = isNullBody ? null : parseEncodings(res.headers['content-encoding']);
        const headers = toWebHeaders(res, encodings !== null);

        try {
          if (isNullBody) {
            req.on('error', () => {});
            res.on('error', () => {});
            res.resume();
            resolve(new Response(null, { status, headers }));
            return;
          }

          const body = buildBodyStream(req, res, encodings, signal);
          resolve(new Response(body, { status, headers }));
        } catch (err) {
          req.on('error', () => {});
          res.on('error', () => {});
          res.destroy();
          req.destroy();
          reject(err);
        }
      });

      req.end();
    });
  };

  return impl as unknown as typeof fetch;
}

/** Default SSRF-pinned upstream fetch wired by `server.ts` in production. */
export const pinnedFetch: typeof fetch = createPinnedFetch();
