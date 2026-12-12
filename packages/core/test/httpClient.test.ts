import { describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../src/fetch/httpClient';

/**
 * Build a fake fetch that returns a canned `Response` for each URL the
 * client visits, in the order it visits them. Lets us test redirect chains
 * deterministically without spinning up a real server.
 */
function makeFakeFetch(plan: Array<{ url: string; response: Response }>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let idx = 0;
  const fake = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = plan[idx++];
    if (!next) throw new Error(`Fake fetch ran out of responses (called ${url})`);
    if (next.url !== url) {
      throw new Error(
        `Fake fetch expected request #${idx} to be ${next.url}, got ${url}`,
      );
    }
    return next.response;
  });
  return { fake, calls };
}

function htmlResponse(body: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

function redirect(to: string, status = 301) {
  return new Response(null, { status, headers: { location: to } });
}

describe('createHttpClient', () => {
  it('returns body and headers for a simple 200 GET', async () => {
    const { fake } = makeFakeFetch([
      { url: 'https://example.com/', response: htmlResponse('<h1>hi</h1>') },
    ]);
    const client = createHttpClient({ fetchImpl: fake });
    const page = await client.fetchPage('https://example.com/');

    expect(page.status).toBe(200);
    expect(page.body).toBe('<h1>hi</h1>');
    expect(page.redirectChain).toEqual([]);
    expect(page.url).toBe('https://example.com/');
    expect(page.$('h1').text()).toBe('hi');
  });

  it('records the redirect chain when the server sends 301s', async () => {
    const { fake } = makeFakeFetch([
      { url: 'https://example.com/old', response: redirect('https://example.com/new') },
      { url: 'https://example.com/new', response: htmlResponse('<p>final</p>') },
    ]);
    const client = createHttpClient({ fetchImpl: fake });
    const page = await client.fetchPage('https://example.com/old');

    expect(page.url).toBe('https://example.com/new');
    expect(page.redirectChain).toEqual(['https://example.com/old']);
    expect(page.body).toBe('<p>final</p>');
  });

  it('resolves relative Location headers against the current URL', async () => {
    const { fake } = makeFakeFetch([
      { url: 'https://example.com/a', response: redirect('/b') },
      { url: 'https://example.com/b', response: htmlResponse('ok') },
    ]);
    const client = createHttpClient({ fetchImpl: fake });
    const page = await client.fetchPage('https://example.com/a');
    expect(page.url).toBe('https://example.com/b');
    expect(page.redirectChain).toEqual(['https://example.com/a']);
  });

  it('throws when the redirect chain exceeds the configured maximum', async () => {
    const { fake } = makeFakeFetch([
      { url: 'https://example.com/1', response: redirect('/2') },
      { url: 'https://example.com/2', response: redirect('/3') },
      { url: 'https://example.com/3', response: redirect('/4') },
    ]);
    const client = createHttpClient({ fetchImpl: fake, defaultMaxRedirects: 2 });
    await expect(client.fetchPage('https://example.com/1')).rejects.toThrow(/Too many redirects/);
  });

  it('issues a HEAD request and returns an empty body', async () => {
    const { fake, calls } = makeFakeFetch([
      { url: 'https://example.com/file.md', response: new Response(null, { status: 200 }) },
    ]);
    const client = createHttpClient({ fetchImpl: fake });
    const resp = await client.fetch('https://example.com/file.md', { method: 'HEAD' });

    expect(resp.status).toBe(200);
    expect(resp.body).toBe('');
    expect(calls[0].init?.method).toBe('HEAD');
  });

  it('throws clearly when no fetch implementation is available', () => {
    const original = (globalThis as { fetch?: unknown }).fetch;
    (globalThis as { fetch?: unknown }).fetch = undefined;
    try {
      expect(() => createHttpClient()).toThrow(/no fetch implementation/);
    } finally {
      (globalThis as { fetch?: unknown }).fetch = original;
    }
  });

  it('aborts a request that exceeds the per-call timeout', async () => {
    // Stub a fetch that resolves only when the caller aborts the signal —
    // mirrors a server that accepts the connection then never replies.
    const stalled = vi.fn((_url: string, init?: RequestInit): Promise<Response> => {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const client = createHttpClient({ fetchImpl: stalled, defaultTimeoutMs: 25 });
    const start = Date.now();
    await expect(client.fetch('https://stalled.example/')).rejects.toThrow(
      /exceeded 25ms timeout/,
    );
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('aborts a stalled body read once headers arrived', async () => {
    // Mimic undici's behaviour: when the request is aborted, the body stream
    // is cancelled and the consumer's `response.text()` rejects. The fake
    // here wires the AbortSignal directly into the ReadableStream.
    const slowBody = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal as AbortSignal;
      const stream = new ReadableStream({
        start(controller) {
          if (signal.aborted) {
            controller.error(new DOMException('aborted', 'AbortError'));
            return;
          }
          signal.addEventListener('abort', () => {
            controller.error(new DOMException('aborted', 'AbortError'));
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/xml' },
      });
    });
    const client = createHttpClient({ fetchImpl: slowBody, defaultTimeoutMs: 25 });
    const start = Date.now();
    await expect(client.fetch('https://slowbody.example/')).rejects.toThrow(
      /exceeded 25ms timeout/,
    );
    expect(Date.now() - start).toBeLessThan(1000);
  });

it('honours per-call timeoutMs override', async () => {
    const stalled = vi.fn((_url: string, init?: RequestInit): Promise<Response> => {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const client = createHttpClient({ fetchImpl: stalled, defaultTimeoutMs: 60_000 });
    await expect(
      client.fetch('https://stalled.example/', { timeoutMs: 20 }),
    ).rejects.toThrow(/exceeded 20ms timeout/);
  });

  it('cancels the response body stream on HEAD requests', async () => {
    const cancel = vi.fn(async () => {});
    const mockResp = {
      status: 200,
      headers: new Headers(),
      body: { cancel },
      text: vi.fn(async () => 'should not be read'),
    } as unknown as Response;
    const { fake } = makeFakeFetch([{ url: 'https://example.com/h', response: mockResp }]);
    const client = createHttpClient({ fetchImpl: fake });
    const resp = await client.fetch('https://example.com/h', { method: 'HEAD' });
    expect(resp.body).toBe('');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(mockResp.text).not.toHaveBeenCalled();
  });

  it('cancels 3xx redirect bodies on normal hops, maxRedirects overflow, and invalid Location', async () => {
    const hopCancel = vi.fn(async () => {});
    const hopResp = {
      status: 301,
      headers: new Headers({ location: '/next' }),
      body: { cancel: hopCancel },
      text: vi.fn(async () => 'huge redirect body'),
    } as unknown as Response;
    const { fake: fakeNormal } = makeFakeFetch([
      { url: 'https://example.com/start', response: hopResp },
      { url: 'https://example.com/next', response: htmlResponse('ok') },
    ]);
    const clientNormal = createHttpClient({ fetchImpl: fakeNormal });
    const res = await clientNormal.fetch('https://example.com/start');
    expect(res.body).toBe('ok');
    expect(hopCancel).toHaveBeenCalledTimes(1);
    expect(hopResp.text).not.toHaveBeenCalled();

    const overflowCancel = vi.fn(async () => {});
    const overflowResp = {
      status: 302,
      headers: new Headers({ location: '/too-far' }),
      body: { cancel: overflowCancel },
    } as unknown as Response;
    const { fake: fakeOverflow } = makeFakeFetch([
      { url: 'https://example.com/a', response: overflowResp },
    ]);
    const clientOverflow = createHttpClient({ fetchImpl: fakeOverflow, defaultMaxRedirects: 0 });
    await expect(clientOverflow.fetch('https://example.com/a')).rejects.toThrow(
      /Too many redirects/,
    );
    expect(overflowCancel).toHaveBeenCalledTimes(1);

    const invalidLocCancel = vi.fn(async () => {});
    const invalidLocResp = {
      status: 302,
      headers: new Headers({ location: 'http://[invalid' }),
      body: { cancel: invalidLocCancel },
    } as unknown as Response;
    const { fake: fakeInvalid } = makeFakeFetch([
      { url: 'https://example.com/bad', response: invalidLocResp },
    ]);
    const clientInvalid = createHttpClient({ fetchImpl: fakeInvalid });
    await expect(clientInvalid.fetch('https://example.com/bad')).rejects.toThrow();
    expect(invalidLocCancel).toHaveBeenCalledTimes(1);
  });

  it('truncates streaming bodies exceeding maxBodyBytes, marks truncated, and cancels the stream', async () => {
    let streamCancelled = false;
    let chunksPulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        controller.enqueue(new TextEncoder().encode('abcdefghij')); // 10 bytes per chunk
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const { fake } = makeFakeFetch([
      { url: 'https://example.com/big', response: new Response(stream, { status: 200 }) },
    ]);
    const client = createHttpClient({ fetchImpl: fake, maxBodyBytes: 25 });
    const resp = await client.fetch('https://example.com/big');
    expect(resp.body).toBe('abcdefghijabcdefghijabcde');
    expect(resp.truncated).toBe(true);
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(4);
  });

  it('does not set truncated when streaming body fits within or equals maxBodyBytes', async () => {
    const exactStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('0123456789'));
        controller.close();
      },
    });
    const { fake } = makeFakeFetch([
      { url: 'https://example.com/exact', response: new Response(exactStream, { status: 200 }) },
      { url: 'https://example.com/small', response: htmlResponse('ok') },
    ]);
    const client = createHttpClient({ fetchImpl: fake, maxBodyBytes: 10 });

    const exact = await client.fetch('https://example.com/exact');
    expect(exact.body).toBe('0123456789');
    expect(exact.truncated).toBeUndefined();

    const small = await client.fetch('https://example.com/small');
    expect(small.body).toBe('ok');
    expect(small.truncated).toBeUndefined();
  });

  it('honours per-call maxBodyBytes override and forwards truncated onto FetchedPage', async () => {
    const { fake } = makeFakeFetch([
      { url: 'https://example.com/override', response: htmlResponse('0123456789abcdef') },
      { url: 'https://example.com/capped', response: htmlResponse('0123456789abcdef') },
    ]);
    const client = createHttpClient({ fetchImpl: fake, maxBodyBytes: 8 });

    const full = await client.fetch('https://example.com/override', { maxBodyBytes: 32 });
    expect(full.body).toBe('0123456789abcdef');
    expect(full.truncated).toBeUndefined();

    const cappedPage = await client.fetchPage('https://example.com/capped');
    expect(cappedPage.body).toBe('01234567');
    expect(cappedPage.truncated).toBe(true);
  });

  it('falls back to response.text() when mock Response lacks body.getReader', async () => {
    const mockOversized = {
      status: 200,
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: null,
      text: async () => '0123456789abcdef',
    } as unknown as Response;
    const mockExact = {
      status: 200,
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: null,
      text: async () => '0123456789',
    } as unknown as Response;
    const { fake } = makeFakeFetch([
      { url: 'https://example.com/mock-over', response: mockOversized },
      { url: 'https://example.com/mock-exact', response: mockExact },
    ]);
    const client = createHttpClient({ fetchImpl: fake, maxBodyBytes: 10 });

    const over = await client.fetch('https://example.com/mock-over');
    expect(over.body).toBe('0123456789');
    expect(over.truncated).toBe(true);

    const exact = await client.fetch('https://example.com/mock-exact');
    expect(exact.body).toBe('0123456789');
    expect(exact.truncated).toBeUndefined();
  });

  it('aborts redirects before fetching when validateRedirectUrl rejects the next hop', async () => {
    const { fake, calls } = makeFakeFetch([
      {
        url: 'https://example.com/start',
        response: new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        }),
      },
      {
        url: 'http://169.254.169.254/latest/meta-data',
        response: new Response('secret', { status: 200 }),
      },
    ]);
    const client = createHttpClient({ fetchImpl: fake });

    await expect(
      client.fetch('https://example.com/start', {
        validateRedirectUrl: (u) => !u.includes('169.254.169.254'),
      }),
    ).rejects.toThrow(/Redirect target blocked/i);
    expect(calls.map((c) => c.url)).toEqual(['https://example.com/start']);
  });
});
