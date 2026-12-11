import { EventEmitter } from 'node:events';
import { createServer as createRawHttpServer, request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage, RequestOptions, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import {
  createPinnedFetch,
  createProxyServer,
  createRequestListener,
  pinnedFetch,
} from '../src/server';
import { isBlockedHostError } from '../src/validate';

function makeMockRes() {
  const headers = new Map<string, string>();
  let statusCode = 0;
  let body = '';
  let headersSent = false;
  let writableEnded = false;

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      if (headersSent) throw new Error('ERR_HTTP_HEADERS_SENT');
      statusCode = code;
    },
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    setHeader(name: string, value: string) {
      if (headersSent) throw new Error('ERR_HTTP_HEADERS_SENT');
      headers.set(name.toLowerCase(), String(value));
    },
    end(chunk?: string | Uint8Array) {
      headersSent = true;
      writableEnded = true;
      if (chunk !== undefined) {
        body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      }
    },
  } as unknown as ServerResponse;

  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    headers,
    markHeadersSent() {
      headersSent = true;
    },
  };
}

function makeMockReq(opts: {
  method?: string;
  url?: string;
  headers?: Record<string, string | undefined>;
  remoteAddress?: string;
}): IncomingMessage {
  return {
    method: opts.method ?? 'GET',
    url: opts.url ?? '/',
    headers: opts.headers ?? { host: 'localhost:8080' },
    socket: { remoteAddress: opts.remoteAddress ?? '203.0.113.10' },
  } as unknown as IncomingMessage;
}

describe('createRequestListener', () => {
  it('serves /health with 200 ok', async () => {
    const listener = createRequestListener({ lookupHost: async () => ['93.184.216.34'] });
    const mock = makeMockRes();
    await listener(makeMockReq({ method: 'GET', url: '/health' }), mock.res);
    expect(mock.statusCode).toBe(200);
    expect(mock.body).toBe('ok');
  });

  it('rejects TRACE and other disallowed methods with 405 before constructing a Request', async () => {
    const listener = createRequestListener();
    for (const method of ['TRACE', 'POST', 'PUT', 'DELETE', 'PATCH', 'CONNECT']) {
      const mock = makeMockRes();
      await listener(makeMockReq({ method, url: '/' }), mock.res);
      expect(mock.statusCode, `expected 405 for ${method}`).toBe(405);
      expect(mock.body).toBe('method not allowed');
    }
  });

  it('rejects malformed Host headers and bad request paths with 400 without throwing', async () => {
    const listener = createRequestListener();
    const badCases = [
      { headers: { host: 'bad host' }, url: '/' },
      { headers: { host: 'example.com:notaport' }, url: '/' },
      { headers: { host: '' }, url: '/' },
      { headers: { host: 'evil.com/injected' }, url: '/health' },
      { headers: { host: 'user@evil.com' }, url: '/health' },
      { headers: { host: 'localhost:8080' }, url: '//evil.com/path' },
    ];
    for (const tc of badCases) {
      const mock = makeMockRes();
      await listener(makeMockReq(tc), mock.res);
      expect(mock.statusCode, `expected 400 for ${JSON.stringify(tc)}`).toBe(400);
      expect(mock.body).toBe('invalid request');
    }
  });

  it('guards fallback error handling when headers were already sent', async () => {
    const listener = createRequestListener({
      fetchImpl: (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
      lookupHost: async () => ['93.184.216.34'],
    });
    const mock = makeMockRes();
    // Simulate headersSent before writeResponse runs so res.statusCode setter throws.
    mock.markHeadersSent();
    await expect(
      listener(makeMockReq({ url: '/?url=https%3A%2F%2Fexample.com%2F' }), mock.res),
    ).resolves.toBeUndefined();
    expect(mock.res.writableEnded).toBe(true);
  });
});

describe('createProxyServer (HTTP integration)', () => {
  it('handles /health, rejects TRACE with 405, and stays alive for subsequent requests', async () => {
    const server = createProxyServer({
      lookupHost: async () => ['93.184.216.34'],
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const send = (method: string, path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        });
        req.on('error', reject);
        req.end();
      });

    try {
      const trace = await send('TRACE', '/');
      expect(trace.status).toBe(405);

      const badHost = await send('GET', '/health', { host: 'bad host' });
      expect(badHost.status).toBe(400);

      const health = await send('GET', '/health');
      expect(health.status).toBe(200);
      expect(health.body).toBe('ok');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});

describe('pinnedFetch & DNS-rebinding TOCTOU protection', () => {
  it('exports default pinnedFetch', () => {
    expect(typeof pinnedFetch).toBe('function');
  });

  it('rejects DNS rebinding when 1st lookup returns a public IP and 2nd lookup returns 127.0.0.1', async () => {
    let lookupCalls = 0;
    const rebindResolve = async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      return [{ address: '127.0.0.1', family: 4 }];
    };

    const listener = createRequestListener({
      lookupHost: async (host) => (await rebindResolve()).map((r) => r.address),
      fetchImpl: createPinnedFetch({ lookup: rebindResolve }),
    });

    const mock = makeMockRes();
    await listener(
      makeMockReq({ url: '/?url=http%3A%2F%2Frebind.example%2Fsecret' }),
      mock.res,
    );

    expect(lookupCalls).toBe(2);
    expect(mock.statusCode).toBe(400);
    expect(mock.body).toBe('blocked host');
    expect(mock.headers.get('x-a14y-status')).toBeUndefined();
  });

  it('never connects to a real loopback server when lookup resolves to private/loopback IPs', async () => {
    let loopbackHits = 0;
    const loopbackServer = createRawHttpServer((_req, res) => {
      loopbackHits += 1;
      res.statusCode = 200;
      res.end('INTERNAL_SECRET');
    });
    await new Promise<void>((resolve) => loopbackServer.listen(0, '127.0.0.1', resolve));
    const { port } = loopbackServer.address() as AddressInfo;

    const privateCases = [
      [{ address: '127.0.0.1', family: 4 }],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      [{ address: '::1', family: 6 }],
      [{ address: '::ffff:127.0.0.1', family: 6 }],
      [{ address: '169.254.169.254', family: 4 }],
    ];

    try {
      for (const addresses of privateCases) {
        const fetchWithRebind = createPinnedFetch({
          lookup: async () => addresses,
        });
        let caught: unknown;
        try {
          await fetchWithRebind(`http://rebind.example:${port}/secret`);
        } catch (err) {
          caught = err;
        }
        expect(isBlockedHostError(caught), `expected BlockedHostError for ${JSON.stringify(addresses)}`).toBe(true);
      }
      expect(loopbackHits).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) =>
        loopbackServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('blocks private IP literals and localhost directly without invoking lookup', async () => {
    let lookupCalled = false;
    const fetchImpl = createPinnedFetch({
      lookup: async () => {
        lookupCalled = true;
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });

    for (const target of [
      'http://127.0.0.1/',
      'http://[::1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost/',
      'http://api.internal/',
    ]) {
      let caught: unknown;
      try {
        await fetchImpl(target);
      } catch (err) {
        caught = err;
      }
      expect(isBlockedHostError(caught), `expected BlockedHostError for ${target}`).toBe(true);
    }
    expect(lookupCalled).toBe(false);
  });

  it('handles lookup all/single/family modes and converts streaming, compressed, empty, and null-body responses', async () => {
    function makeMockTransport(
      responder: (
        url: URL,
        opts: RequestOptions,
        req: ClientRequest,
      ) => {
        statusCode: number;
        headers?: Record<string, string | string[]>;
        chunks?: Buffer[];
        complete?: boolean;
        stall?: boolean;
      },
    ) {
      let lastOpts: RequestOptions | undefined;
      let destroyedReq = false;
      const requestImpl = (url: URL, opts: RequestOptions): ClientRequest => {
        lastOpts = opts;
        const req = new EventEmitter() as ClientRequest;
        let destroyed = false;
        Object.defineProperty(req, 'destroyed', {
          get: () => destroyed,
        });
        req.destroy = ((err?: Error) => {
          destroyed = true;
          destroyedReq = true;
          if (err) queueMicrotask(() => req.emit('error', err));
          return req;
        }) as ClientRequest['destroy'];
        req.end = (() => {
          queueMicrotask(() => {
            if (destroyed) return;
            const spec = responder(url, opts, req);
            const resStream = new PassThrough() as unknown as IncomingMessage;
            resStream.statusCode = spec.statusCode;
            resStream.headers = spec.headers ?? {};
            resStream.complete = false;
            req.emit('response', resStream);
            if (!spec.stall) {
              for (const chunk of spec.chunks ?? []) {
                resStream.write(chunk);
              }
              resStream.complete = spec.complete ?? true;
              resStream.end();
            }
          });
          return req;
        }) as ClientRequest['end'];
        return req;
      };
      return {
        requestImpl,
        get lastOpts() {
          return lastOpts;
        },
        get destroyedReq() {
          return destroyedReq;
        },
      };
    }

    // 1. Standard 200 with multi-value headers + verify validated lookup callback in all/single/family modes
    const t1 = makeMockTransport(() => ({
      statusCode: 200,
      headers: {
        'content-type': 'text/plain',
        link: ['</a.md>; rel="alternate"', '</b.md>; rel="alternate"'],
      },
      chunks: [Buffer.from('hello '), Buffer.from('world')],
    }));
    const f1 = createPinnedFetch({
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ],
      requestImpl: t1.requestImpl,
    });
    const res1 = await f1('https://example.com/page', {
      headers: { 'user-agent': 'a14y/test', accept: 'text/markdown' },
    });
    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe('hello world');
    expect(res1.headers.get('link')).toContain('/a.md');
    expect(res1.headers.get('link')).toContain('/b.md');
    expect(t1.lastOpts?.agent).toBe(false);
    expect(typeof t1.lastOpts?.lookup).toBe('function');

    // Exercise lookup callback directly in both { all: true } and single-address + family: 6 modes
    const allResult = await new Promise<unknown>((resolve, reject) => {
      t1.lastOpts!.lookup!('example.com', { all: true }, (err, addr) =>
        err ? reject(err) : resolve(addr),
      );
    });
    expect(allResult).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
    const v6Single = await new Promise<{ addr: unknown; family: unknown }>((resolve, reject) => {
      t1.lastOpts!.lookup!('example.com', { family: 6 }, (err, addr, family) =>
        err ? reject(err) : resolve({ addr, family }),
      );
    });
    expect(v6Single).toEqual({
      addr: '2606:2800:220:1:248:1893:25c8:1946',
      family: 6,
    });

    // 2. Gzip + Brotli decompression and 0-byte gzip redirect
    const tGz = makeMockTransport(() => ({
      statusCode: 200,
      headers: { 'content-encoding': 'gzip', 'content-type': 'text/markdown' },
      chunks: [gzipSync(Buffer.from('# Gzipped Markdown'))],
    }));
    const resGz = await createPinnedFetch({ requestImpl: tGz.requestImpl })('https://example.com/gz');
    expect(await resGz.text()).toBe('# Gzipped Markdown');

    const tBr = makeMockTransport(() => ({
      statusCode: 200,
      headers: { 'content-encoding': 'br', 'content-type': 'text/plain' },
      chunks: [brotliCompressSync(Buffer.from('Brotli payload'))],
    }));
    const resBr = await createPinnedFetch({ requestImpl: tBr.requestImpl })('https://example.com/br');
    expect(await resBr.text()).toBe('Brotli payload');

    const tEmptyGz = makeMockTransport(() => ({
      statusCode: 301,
      headers: { 'content-encoding': 'gzip', location: 'https://example.com/next' },
      chunks: [],
    }));
    const resEmptyGz = await createPinnedFetch({ requestImpl: tEmptyGz.requestImpl })(
      'https://example.com/old',
    );
    expect(resEmptyGz.status).toBe(301);
    expect(resEmptyGz.headers.get('location')).toBe('https://example.com/next');
    expect(await resEmptyGz.text()).toBe('');

    // 3. HEAD & null-body statuses (204, 304)
    for (const [method, statusCode] of [
      ['HEAD', 200],
      ['GET', 204],
      ['GET', 304],
    ] as const) {
      const tNull = makeMockTransport(() => ({ statusCode, headers: { 'content-type': 'text/plain' } }));
      const resNull = await createPinnedFetch({ requestImpl: tNull.requestImpl })(
        'https://example.com/null',
        { method },
      );
      expect(resNull.status).toBe(statusCode);
      expect(resNull.body).toBeNull();
    }

    // 4. Abort mid-body and reader.cancel() destroy the underlying request
    const tStall = makeMockTransport(() => ({ statusCode: 200, stall: true }));
    const ac = new AbortController();
    const resStall = await createPinnedFetch({ requestImpl: tStall.requestImpl })(
      'https://example.com/stall',
      { signal: ac.signal },
    );
    const readPromise = resStall.text();
    ac.abort(new Error('timeout'));
    await expect(readPromise).rejects.toThrow('timeout');
    expect(tStall.destroyedReq).toBe(true);

    const tCancel = makeMockTransport(() => ({ statusCode: 200, stall: true }));
    const resCancel = await createPinnedFetch({ requestImpl: tCancel.requestImpl })(
      'https://example.com/cancel',
    );
    await resCancel.body!.cancel();
    expect(tCancel.destroyedReq).toBe(true);

    // 5. Premature close (complete = false) rejects stream read
    const tTrunc = makeMockTransport(() => ({
      statusCode: 200,
      chunks: [Buffer.from('partial')],
      complete: false,
    }));
    const resTrunc = await createPinnedFetch({ requestImpl: tTrunc.requestImpl })(
      'https://example.com/trunc',
    );
    await expect(resTrunc.text()).rejects.toThrow(/truncated|closed prematurely/);
  });
});
