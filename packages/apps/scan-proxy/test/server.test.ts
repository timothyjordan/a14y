import { request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { createProxyServer, createRequestListener } from '../src/server';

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
