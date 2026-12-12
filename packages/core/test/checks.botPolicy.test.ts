import { describe, expect, it } from 'vitest';
import {
  botPolicyContentSignals,
  botPolicyGranularAiBotRules,
  ENTRY_CONTENT_USAGE_KEY,
  parseContentSignalValue,
  parseContentUsageValue,
  RECOGNIZED_AI_BOTS,
} from '../src/checks/site/botPolicy';
import type { HttpClient, HttpFetchOptions, HttpResponse } from '../src/fetch/types';
import { makeFetchedPage } from '../src/fetch/httpClient';
import { validate, validateMulti } from '../src/runner/runSite';
import { SCORECARD_0_2_0 } from '../src/scorecard/v0_2';
import { SCORECARD_DRAFT } from '../src/scorecard/draft';
import type { SiteCheckContext, SiteCheckSpec } from '../src/scorecard/types';
import { fakeHttpClient, makeSiteCtx, type FakeRoute } from './_helpers';

const BASE = 'https://example.com';

const HTML_SHELL =
  '<!doctype html><html><head><title>App</title></head><body><div id="root"></div></body></html>';

function runCheck(spec: SiteCheckSpec, ctx: SiteCheckContext) {
  return spec.implementations['1.0.0'].run(ctx);
}

function throwingHttpClient(message = 'ECONNREFUSED'): HttpClient {
  return {
    async fetch() {
      throw new Error(message);
    },
    async fetchPage() {
      throw new Error(message);
    },
  };
}

function makeTrackingHttpClient(routes: Record<string, FakeRoute>) {
  const base = fakeHttpClient(routes);
  const fetchCalls: Array<{ url: string; method: string; accept?: string }> = [];
  const fetchPageCalls: string[] = [];
  const http: HttpClient = {
    async fetch(url: string, options?: HttpFetchOptions) {
      fetchCalls.push({
        url,
        method: options?.method ?? 'GET',
        accept: options?.headers?.Accept ?? options?.headers?.accept,
      });
      return base.fetch(url, options);
    },
    async fetchPage(url: string, options?: HttpFetchOptions) {
      fetchPageCalls.push(url);
      return base.fetchPage(url, options);
    },
  };
  return { http, fetchCalls, fetchPageCalls };
}

describe('bot-policy.content-signals', () => {
  describe('Surface 1: Cloudflare Content-Signal in robots.txt', () => {
    it('passes on valid restrictive Content-Signal directive (policy-neutral)', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: 'User-agent: *\nContent-Signal: search=yes, ai-input=yes, ai-train=no\nAllow: /\n',
          headers: { 'content-type': 'text/plain' },
        },
        'https://example.com/': { body: HTML_SHELL, headers: { 'content-type': 'text/html' } },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.message).toBe(
        'Declared via robots.txt Content-Signal (search=yes, ai-input=yes, ai-train=no)',
      );
      expect(res.details).toEqual({
        sources: ['robots-txt:content-signal'],
        signals: { search: 'yes', 'ai-input': 'yes', 'ai-train': 'no' },
        declarations: [
          {
            source: 'robots-txt:content-signal',
            signals: { search: 'yes', 'ai-input': 'yes', 'ai-train': 'no' },
          },
        ],
      });
    });

    it('passes on valid permissive Content-Signal directive (policy-neutral)', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: 'User-agent: *\nContent-Signal: ai-train=yes, ai-input=yes, search=yes\n',
        },
        'https://example.com/': { body: HTML_SHELL },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.details).toEqual({
        sources: ['robots-txt:content-signal'],
        signals: { 'ai-train': 'yes', 'ai-input': 'yes', search: 'yes' },
        declarations: [
          {
            source: 'robots-txt:content-signal',
            signals: { 'ai-train': 'yes', 'ai-input': 'yes', search: 'yes' },
          },
        ],
      });
    });

    it('handles case-insensitivity, whitespace, inline comments, BOM, and unknown extension keys', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body:
            '\uFEFFcontent-signal:  SEARCH = YES , AI-Input = No , vendor.ext=custom # comment\r\n' +
            'User-agent: *\r\nAllow: /\r\n',
        },
        'https://example.com/': { body: HTML_SHELL },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.details).toEqual({
        sources: ['robots-txt:content-signal'],
        signals: { search: 'yes', 'ai-input': 'no' },
        declarations: [
          {
            source: 'robots-txt:content-signal',
            signals: { search: 'yes', 'ai-input': 'no' },
          },
        ],
      });
    });

    const malformedSignals: Array<[string, string]> = [
      ['empty value', 'Content-Signal:'],
      ['comment-only value', 'Content-Signal:   # just a comment'],
      ['missing equals sign', 'Content-Signal: ai-train'],
      ['empty value after equals', 'Content-Signal: ai-train='],
      ['empty key before equals', 'Content-Signal: =no'],
      ['boolean false instead of no', 'Content-Signal: ai-train=false'],
      ['AIPREF token y instead of yes', 'Content-Signal: search=y'],
      ['numeric 1 instead of yes', 'Content-Signal: ai-input=1'],
      ['only unrecognized keys', 'Content-Signal: training=no'],
      ['trailing comma', 'Content-Signal: search=yes,'],
      ['missing comma between pairs', 'Content-Signal: ai-train=no search=yes'],
      ['double equals', 'Content-Signal: ai-train=no=yes'],
      ['valid pair followed by invalid pair', 'Content-Signal: search=yes, ai-train=maybe'],
    ];

    for (const [label, line] of malformedSignals) {
      it(`warns on malformed Content-Signal (${label})`, async () => {
        const ctx = makeSiteCtx(BASE, {
          'https://example.com/robots.txt': { body: `User-agent: *\n${line}\nAllow: /\n` },
          'https://example.com/': { body: HTML_SHELL },
        });
        const res = await runCheck(botPolicyContentSignals, ctx);
        expect(res.status).toBe('warn');
        expect(res.message).toMatch(/Malformed Content-Signal in robots\.txt/);
        const details = res.details as { malformed?: string[] };
        expect(details.malformed?.length).toBeGreaterThanOrEqual(1);
      });
    }
  });

  describe('Surface 2: IETF AIPREF Content-Usage in robots.txt', () => {
    it('passes with leading path pattern', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: 'User-agent: *\nAllow: /\nContent-Usage: / train-ai=n, ai-use=y, search=y\n',
        },
        'https://example.com/': { body: HTML_SHELL },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.message).toBe(
        'Declared via robots.txt Content-Usage (/ train-ai=n, ai-use=y, search=y)',
      );
      expect(res.details).toEqual({
        sources: ['robots-txt:content-usage'],
        signals: { 'train-ai': 'n', 'ai-use': 'y', search: 'y' },
        declarations: [
          {
            source: 'robots-txt:content-usage',
            path: '/',
            signals: { 'train-ai': 'n', 'ai-use': 'y', search: 'y' },
          },
        ],
      });
    });

    it('passes with subpath pattern and tab separator', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: 'User-agent: *\nContent-Usage: /docs/\ttrain-ai=y\n',
        },
        'https://example.com/': { body: HTML_SHELL },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.details).toEqual({
        sources: ['robots-txt:content-usage'],
        signals: { 'train-ai': 'y' },
        declarations: [
          {
            source: 'robots-txt:content-usage',
            path: '/docs/',
            signals: { 'train-ai': 'y' },
          },
        ],
      });
    });

    it('passes without path pattern', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: 'User-agent: *\nContent-Usage: train-ai=n, search=y\n',
        },
        'https://example.com/': { body: HTML_SHELL },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.details).toEqual({
        sources: ['robots-txt:content-usage'],
        signals: { 'train-ai': 'n', search: 'y' },
        declarations: [
          {
            source: 'robots-txt:content-usage',
            signals: { 'train-ai': 'n', search: 'y' },
          },
        ],
      });
    });

    it('preserves multiple path-scoped Content-Usage declarations without collapsing them', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body:
            'User-agent: *\n' +
            'Content-Usage: / train-ai=y\n' +
            'Content-Usage: /private/ train-ai=n\n',
        },
        'https://example.com/': { body: HTML_SHELL },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.message).toBe(
        'Declared via robots.txt Content-Usage (/ train-ai=y; /private/ train-ai=n)',
      );
      expect(res.details).toEqual({
        sources: ['robots-txt:content-usage'],
        signals: { '/ train-ai': 'y', '/private/ train-ai': 'n' },
        declarations: [
          {
            source: 'robots-txt:content-usage',
            path: '/',
            signals: { 'train-ai': 'y' },
          },
          {
            source: 'robots-txt:content-usage',
            path: '/private/',
            signals: { 'train-ai': 'n' },
          },
        ],
      });
    });

    it('accepts RFC 9651 parameters and unknown extension members', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body:
            'User-agent: *\n' +
            'Content-Usage: / train-ai=n;v=1;note="comma, \\"escaped\\"", ext-flag, ext-list=(a b);p=2, ext-num=42.5, ext-bytes=:aGVsbG8=:, ext-date=@1700000000, ext-disp=%"ok%20go"\n',
        },
        'https://example.com/': { body: HTML_SHELL },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.details).toEqual({
        sources: ['robots-txt:content-usage'],
        signals: { 'train-ai': 'n' },
        declarations: [
          {
            source: 'robots-txt:content-usage',
            path: '/',
            signals: { 'train-ai': 'n' },
          },
        ],
      });
    });

    const malformedUsage: Array<[string, string]> = [
      ['empty value', 'Content-Usage:'],
      ['path pattern only', 'Content-Usage: /'],
      ['path pattern with trailing spaces only', 'Content-Usage: /docs/   '],
      ['uppercase key', 'Content-Usage: Train-AI=n'],
      ['mixed-case key', 'Content-Usage: train-AI=n'],
      ['uppercase value N', 'Content-Usage: train-ai=N'],
      ['uppercase value Y', 'Content-Usage: search=Y'],
      ['wrong vocabulary no', 'Content-Usage: train-ai=no'],
      ['wrong vocabulary yes', 'Content-Usage: search=yes'],
      ['wrong vocabulary false', 'Content-Usage: train-ai=false'],
      ['string instead of token', 'Content-Usage: train-ai="n"'],
      ['boolean instead of token', 'Content-Usage: train-ai=?0'],
      ['inner list instead of token', 'Content-Usage: train-ai=(n)'],
      ['missing value on recognized key', 'Content-Usage: train-ai'],
      ['whitespace around equals', 'Content-Usage: train-ai = n'],
      ['no recognized key', 'Content-Usage: foo=n'],
      ['trailing comma', 'Content-Usage: train-ai=n,'],
      ['unbalanced quotes', 'Content-Usage: train-ai=n;note="unterminated'],
      ['invalid string escape', 'Content-Usage: train-ai=n;note="\\a"'],
      ['trailing invalid token', 'Content-Usage: train-ai=n extra'],
    ];

    for (const [label, line] of malformedUsage) {
      it(`warns on malformed Content-Usage in robots.txt (${label})`, async () => {
        const ctx = makeSiteCtx(BASE, {
          'https://example.com/robots.txt': { body: `User-agent: *\n${line}\n` },
          'https://example.com/': { body: HTML_SHELL },
        });
        const res = await runCheck(botPolicyContentSignals, ctx);
        expect(res.status).toBe('warn');
        expect(res.message).toMatch(/Malformed Content-Usage in robots\.txt/);
      });
    }
  });

  describe('Surface 3: IETF AIPREF Content-Usage HTTP response header', () => {
    it('passes on valid HTTP Content-Usage header even when /robots.txt is missing (404)', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/': {
          body: HTML_SHELL,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'Content-Usage': 'train-ai=n, ai-use=y, search=y',
          },
        },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.message).toBe('Declared via HTTP Content-Usage (train-ai=n, ai-use=y, search=y)');
      expect(res.details).toEqual({
        sources: ['http:content-usage'],
        signals: { 'train-ai': 'n', 'ai-use': 'y', search: 'y' },
        declarations: [
          {
            source: 'http:content-usage',
            signals: { 'train-ai': 'n', 'ai-use': 'y', search: 'y' },
          },
        ],
      });
    });

    it('rejects path-pattern prefix in HTTP Content-Usage header (warn)', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/': {
          body: HTML_SHELL,
          headers: { 'content-usage': '/ train-ai=n' },
        },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('warn');
      expect(res.message).toMatch(/Malformed Content-Usage HTTP header/);
    });

    it('warns on empty HTTP Content-Usage header', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/': {
          body: HTML_SHELL,
          headers: { 'content-usage': '' },
        },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('warn');
      expect(res.message).toMatch(/Malformed Content-Usage HTTP header/);
    });

    it('retries with GET when fallback HEAD returns 405 or 501', async () => {
      for (const rejectStatus of [405, 501]) {
        const methods: string[] = [];
        const http: HttpClient = {
          async fetch(url: string, options?: HttpFetchOptions): Promise<HttpResponse> {
            const method = options?.method ?? 'GET';
            methods.push(`${method} ${url}`);
            if (url.endsWith('/robots.txt')) {
              return {
                url,
                originalUrl: url,
                status: 404,
                headers: new Headers(),
                body: '',
                redirectChain: [],
              };
            }
            if (method === 'HEAD') {
              return {
                url,
                originalUrl: url,
                status: rejectStatus,
                headers: new Headers(),
                body: '',
                redirectChain: [],
              };
            }
            return {
              url,
              originalUrl: url,
              status: 200,
              headers: new Headers({ 'content-usage': 'train-ai=n' }),
              body: HTML_SHELL,
              redirectChain: [],
            };
          },
          async fetchPage(url: string) {
            return makeFetchedPage(await this.fetch(url));
          },
        };

        const ctx: SiteCheckContext = {
          scope: 'site',
          baseUrl: `${BASE}/`,
          http,
          shared: new Map(),
        };
        const res = await runCheck(botPolicyContentSignals, ctx);
        expect(res.status).toBe('pass');
        expect(methods).toContain('HEAD https://example.com/');
        expect(methods).toContain('GET https://example.com/');
      }
    });

    it('uses ctx.shared ENTRY_CONTENT_USAGE_KEY without issuing any fallback request', async () => {
      const { http, fetchCalls } = makeTrackingHttpClient({
        'https://example.com/robots.txt': { status: 404, body: '' },
      });
      const ctx: SiteCheckContext = {
        scope: 'site',
        baseUrl: `${BASE}/`,
        http,
        shared: new Map([
          [
            ENTRY_CONTENT_USAGE_KEY,
            { reachable: true, headerValue: 'train-ai=y, search=y', url: 'https://example.com/' },
          ],
        ]),
      };

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(fetchCalls).toEqual([{ url: 'https://example.com/robots.txt', method: 'GET' }]);
    });
  });

  describe('Combined surfaces, soft-200 HTML guard, absence, and network failure', () => {
    it('passes and lists all valid sources when multiple surfaces declare valid preferences', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body:
            'User-agent: *\n' +
            'Content-Signal: search=yes, ai-train=no\n' +
            'Content-Usage: / ai-use=y\n',
        },
        'https://example.com/': {
          body: HTML_SHELL,
          headers: { 'content-usage': 'train-ai=n' },
        },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.details).toEqual({
        sources: ['robots-txt:content-signal', 'robots-txt:content-usage', 'http:content-usage'],
        signals: { search: 'yes', 'ai-train': 'no', 'ai-use': 'y', 'train-ai': 'n' },
        declarations: [
          {
            source: 'robots-txt:content-signal',
            signals: { search: 'yes', 'ai-train': 'no' },
          },
          {
            source: 'robots-txt:content-usage',
            path: '/',
            signals: { 'ai-use': 'y' },
          },
          {
            source: 'http:content-usage',
            signals: { 'train-ai': 'n' },
          },
        ],
      });
    });

    it('preserves shared keys (such as search) across Content-Signal and Content-Usage without silent overwrite', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: 'User-agent: *\nContent-Signal: search=yes, ai-train=no\n',
        },
        'https://example.com/': {
          body: HTML_SHELL,
          headers: { 'content-usage': 'search=y, train-ai=n' },
        },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('pass');
      expect(res.message).toBe(
        'Declared via robots.txt Content-Signal (search=yes, ai-train=no), HTTP Content-Usage (search=y, train-ai=n)',
      );
      expect(res.details).toEqual({
        sources: ['robots-txt:content-signal', 'http:content-usage'],
        signals: {
          'robots-txt:content-signal:search': 'yes',
          'ai-train': 'no',
          'http:content-usage:search': 'y',
          'train-ai': 'n',
        },
        declarations: [
          {
            source: 'robots-txt:content-signal',
            signals: { search: 'yes', 'ai-train': 'no' },
          },
          {
            source: 'http:content-usage',
            signals: { search: 'y', 'train-ai': 'n' },
          },
        ],
      });
    });

    it('warns when one surface is valid and another is malformed so broken directives are not hidden', async () => {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: 'User-agent: *\nContent-Signal: ai-train=no\n',
        },
        'https://example.com/': {
          body: HTML_SHELL,
          headers: { 'content-usage': 'train-ai=false' },
        },
      });

      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('warn');
      expect(res.details).toEqual({
        sources: ['robots-txt:content-signal'],
        signals: { 'ai-train': 'no' },
        declarations: [
          {
            source: 'robots-txt:content-signal',
            signals: { 'ai-train': 'no' },
          },
        ],
        malformed: [
          'Malformed Content-Usage HTTP header: invalid value "false" for train-ai (expected y or n)',
        ],
      });
    });

    it('ignores soft-200 HTML robots.txt (no false pass and no spurious warn)', async () => {
      const htmlWithFakeDirectives =
        '<!doctype html><html><body>\nContent-Signal: ai-train=no\nContent-Usage: broken\n</body></html>';

      const ctxFail = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: htmlWithFakeDirectives,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
        'https://example.com/': { body: HTML_SHELL },
      });
      expect((await runCheck(botPolicyContentSignals, ctxFail)).status).toBe('fail');

      const ctxPass = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: htmlWithFakeDirectives,
          headers: { 'content-type': 'text/plain' },
        },
        'https://example.com/': {
          body: HTML_SHELL,
          headers: { 'content-usage': 'train-ai=n' },
        },
      });
      const res = await runCheck(botPolicyContentSignals, ctxPass);
      expect(res.status).toBe('pass');
      expect(res.details).toEqual({
        sources: ['http:content-usage'],
        signals: { 'train-ai': 'n' },
        declarations: [
          {
            source: 'http:content-usage',
            signals: { 'train-ai': 'n' },
          },
        ],
      });
    });

    it('fails when neither robots.txt nor HTTP headers declare preferences (including missing robots.txt)', async () => {
      const ctxWithRobots = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': { body: 'User-agent: *\nAllow: /\n' },
        'https://example.com/': { body: HTML_SHELL },
      });
      expect((await runCheck(botPolicyContentSignals, ctxWithRobots)).status).toBe('fail');

      const ctxWithoutRobots = makeSiteCtx(BASE, {
        'https://example.com/': { body: HTML_SHELL },
      });
      expect((await runCheck(botPolicyContentSignals, ctxWithoutRobots)).status).toBe('fail');
    });

    it('returns na only when neither /robots.txt nor entry/root produces an HTTP response', async () => {
      const ctx: SiteCheckContext = {
        scope: 'site',
        baseUrl: `${BASE}/`,
        http: throwingHttpClient(),
        shared: new Map(),
      };
      const res = await runCheck(botPolicyContentSignals, ctx);
      expect(res.status).toBe('na');
    });

    it('parses large adversarial inputs in linear time without backtracking', () => {
      const start = performance.now();
      const bigSignal = 'a=1,'.repeat(10_000) + 'ai-train=no';
      expect(parseContentSignalValue(bigSignal).ok).toBe(true);

      const bigUsage = 'train-ai=n;p="' + 'a'.repeat(50_000) + '"';
      expect(parseContentUsageValue(bigUsage, { allowPathPattern: false }).ok).toBe(true);

      const badUsage = 'a='.repeat(10_000);
      expect(parseContentUsageValue(badUsage, { allowPathPattern: false }).ok).toBe(false);
      expect(performance.now() - start).toBeLessThan(500);
    });
  });
});

describe('bot-policy.granular-ai-bot-rules', () => {
  it('recognizes all 21 canonical AI crawler tokens individually', async () => {
    expect(RECOGNIZED_AI_BOTS).toHaveLength(21);
    for (const bot of RECOGNIZED_AI_BOTS) {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: `User-agent: *\nAllow: /\n\nUser-agent: ${bot}\nDisallow: /private/\n`,
        },
      });
      const res = await runCheck(botPolicyGranularAiBotRules, ctx);
      expect(res.status, `expected ${bot} to pass`).toBe('pass');
      expect(res.message).toBe(`Explicit rules for: ${bot}`);
      expect(res.details).toEqual({
        matchedBots: [bot],
        rulesByBot: {
          [bot]: { allow: [], disallow: ['/private/'] },
        },
      });
    }
  });

  it('handles consecutive User-agent lines, case-insensitivity, comments, and BOM', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body:
          '\uFEFF# AI crawler policy\r\n' +
          'User-agent: *\r\nAllow: /\r\n\r\n' +
          'User-agent: oai-searchbot # retrieval\r\n' +
          'User-agent: CHATGPT-USER\r\n' +
          'Allow: /\r\n\r\n' +
          'User-agent: gptbot\r\n' +
          'User-agent: GPTBot\r\n' +
          'Disallow: /\r\n',
      },
    });

    const res = await runCheck(botPolicyGranularAiBotRules, ctx);
    expect(res.status).toBe('pass');
    expect(res.message).toBe('Explicit rules for: OAI-SearchBot, ChatGPT-User, GPTBot');
    expect(res.details).toEqual({
      matchedBots: ['OAI-SearchBot', 'ChatGPT-User', 'GPTBot'],
      rulesByBot: {
        'OAI-SearchBot': { allow: ['/'], disallow: [] },
        'ChatGPT-User': { allow: ['/'], disallow: [] },
        GPTBot: { allow: [], disallow: ['/'] },
      },
    });
  });

  it('merges separate groups targeting the same AI bot without duplicating matchedBots', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body:
          'User-agent: GPTBot\nDisallow: /admin/\n\n' +
          'User-agent: GPTBot\nAllow: /docs/\nContent-Signal: ai-train=no\n',
      },
    });

    const res = await runCheck(botPolicyGranularAiBotRules, ctx);
    expect(res.status).toBe('pass');
    expect(res.details).toEqual({
      matchedBots: ['GPTBot'],
      rulesByBot: {
        GPTBot: {
          allow: ['/docs/'],
          disallow: ['/admin/'],
          contentSignals: ['ai-train=no'],
        },
      },
    });
  });

  it('treats empty Disallow:, Content-Signal:, Content-Usage:, and Crawl-delay: as valid directives', async () => {
    const cases: Array<[string, string]> = [
      ['empty Disallow', 'User-agent: GPTBot\nDisallow:\n'],
      ['Content-Signal', 'User-agent: ClaudeBot\nContent-Signal: ai-train=no\n'],
      ['Content-Usage', 'User-agent: PerplexityBot\nContent-Usage: / train-ai=n\n'],
      ['Crawl-delay', 'User-agent: CCBot\nCrawl-delay: 10\n'],
    ];

    for (const [label, body] of cases) {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': { body },
      });
      const res = await runCheck(botPolicyGranularAiBotRules, ctx);
      expect(res.status, label).toBe('pass');
    }
  });

  it('fails when robots.txt only defines blanket User-agent: * or non-AI bots', async () => {
    const blanketCtx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body: 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n',
      },
    });
    expect((await runCheck(botPolicyGranularAiBotRules, blanketCtx)).status).toBe('fail');

    const nonAiCtx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body: 'User-agent: Googlebot\nAllow: /\n\nUser-agent: Bingbot\nDisallow: /tmp/\n\nUser-agent: Applebot\nAllow: /\n',
      },
    });
    expect((await runCheck(botPolicyGranularAiBotRules, nonAiCtx)).status).toBe('fail');
  });

  it('enforces exact token matching rather than substring matching', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body:
          'User-agent: GPTBot-Image\nDisallow: /\n\n' +
          'User-agent: MyGPTBot\nDisallow: /\n\n' +
          'User-agent: GPTBot/1.0\nDisallow: /\n\n' +
          'User-agent: ClaudeBot-Custom\nAllow: /\n',
      },
    });
    expect((await runCheck(botPolicyGranularAiBotRules, ctx)).status).toBe('fail');
  });

  it('fails on a bare User-agent: GPTBot group with zero rule directives', async () => {
    const bareCtx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body: 'User-agent: *\nAllow: /\n\nUser-agent: GPTBot\n',
      },
    });
    expect((await runCheck(botPolicyGranularAiBotRules, bareCtx)).status).toBe('fail');

    const mixedCtx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body: 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: ClaudeBot\n',
      },
    });
    const res = await runCheck(botPolicyGranularAiBotRules, mixedCtx);
    expect(res.status).toBe('pass');
    expect((res.details as { matchedBots: string[] }).matchedBots).toEqual(['GPTBot']);
  });

  it('closes the group on empty Allow/Content-Signal/Content-Usage/Crawl-delay without leaking subsequent group rules', async () => {
    for (const emptyDirective of ['Allow:', 'Content-Signal:', 'Content-Usage:', 'Crawl-delay:']) {
      const ctx = makeSiteCtx(BASE, {
        'https://example.com/robots.txt': {
          body: `User-agent: GPTBot\n${emptyDirective}\n\nUser-agent: *\nDisallow: /\n`,
        },
      });
      const res = await runCheck(botPolicyGranularAiBotRules, ctx);
      expect(res.status, `empty ${emptyDirective} must not inherit wildcard rules`).toBe('fail');
      expect(res.details).toEqual({ matchedBots: [], rulesByBot: {} });
    }
  });

  it('returns na when /robots.txt is missing, unreachable, or soft-200 HTML', async () => {
    const missingCtx = makeSiteCtx(BASE, {});
    expect((await runCheck(botPolicyGranularAiBotRules, missingCtx)).status).toBe('na');

    const unreachableCtx: SiteCheckContext = {
      scope: 'site',
      baseUrl: `${BASE}/`,
      http: throwingHttpClient(),
      shared: new Map(),
    };
    expect((await runCheck(botPolicyGranularAiBotRules, unreachableCtx)).status).toBe('na');

    const htmlRobots =
      '<!doctype html><html><body>User-agent: GPTBot\nDisallow: /\n</body></html>';
    const htmlCtx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body: htmlRobots,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    });
    const htmlRes = await runCheck(botPolicyGranularAiBotRules, htmlCtx);
    expect(htmlRes.status).toBe('na');
    expect(htmlRes.message).toMatch(/HTML page/);

    const mislabeledHtmlCtx = makeSiteCtx(BASE, {
      'https://example.com/robots.txt': {
        body: htmlRobots,
        headers: { 'content-type': 'text/plain' },
      },
    });
    expect((await runCheck(botPolicyGranularAiBotRules, mislabeledHtmlCtx)).status).toBe('na');
  });
});

describe('runner integration: bot-policy checks across modes and scorecards', () => {
  const sampleHtml = `<!doctype html>
<html lang="en">
<head><title>Example</title></head>
<body><h1>Hello</h1><p><a href="/about">About</a></p></body>
</html>`;

  it('reuses entry page Content-Usage header in mode: page with zero extra HTTP fetches', async () => {
    const { http, fetchCalls, fetchPageCalls } = makeTrackingHttpClient({
      'https://example.com/': {
        body: sampleHtml,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-usage': 'train-ai=n, search=y',
        },
      },
      'https://example.com/robots.txt': {
        body: 'User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n',
        headers: { 'content-type': 'text/plain' },
      },
    });

    const run = await validate({
      url: 'https://example.com/',
      mode: 'page',
      scorecardVersion: SCORECARD_DRAFT.version,
      http,
    });

    const byId = new Map(run.siteChecks.map((c) => [c.id, c]));
    expect(byId.get('bot-policy.content-signals')?.status).toBe('pass');
    expect(byId.get('bot-policy.content-signals')?.details).toEqual({
      sources: ['http:content-usage'],
      signals: { 'train-ai': 'n', search: 'y' },
      declarations: [
        {
          source: 'http:content-usage',
          signals: { 'train-ai': 'n', search: 'y' },
        },
      ],
    });
    expect(byId.get('bot-policy.granular-ai-bot-rules')?.status).toBe('pass');

    // Entry page was fetched once via fetchPage; no fallback HEAD or plain GET to `/` was issued.
    expect(fetchPageCalls).toEqual(['https://example.com/']);
    expect(fetchCalls.filter((c) => c.method === 'HEAD')).toEqual([]);
    expect(fetchCalls.filter((c) => c.url === 'https://example.com/' && !c.accept)).toEqual([]);
  });

  it('reuses entry/root Content-Usage header in mode: site with zero extra HTTP fetches', async () => {
    const { http, fetchCalls } = makeTrackingHttpClient({
      'https://example.com/': {
        body: sampleHtml,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-usage': 'train-ai=n, ai-use=y',
        },
      },
      'https://example.com/about': {
        body: '<!doctype html><html><body><h1>About</h1></body></html>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
      'https://example.com/robots.txt': {
        body: 'User-agent: *\nContent-Signal: search=yes, ai-train=no\nAllow: /\n',
        headers: { 'content-type': 'text/plain' },
      },
    });

    const run = await validate({
      url: 'https://example.com/',
      mode: 'site',
      scorecardVersion: SCORECARD_DRAFT.version,
      http,
      politeDelayMs: 0,
    });

    const byId = new Map(run.siteChecks.map((c) => [c.id, c]));
    expect(byId.get('bot-policy.content-signals')?.status).toBe('pass');
    expect(byId.get('bot-policy.content-signals')?.details).toEqual({
      sources: ['robots-txt:content-signal', 'http:content-usage'],
      signals: { search: 'yes', 'ai-train': 'no', 'train-ai': 'n', 'ai-use': 'y' },
      declarations: [
        {
          source: 'robots-txt:content-signal',
          signals: { search: 'yes', 'ai-train': 'no' },
        },
        {
          source: 'http:content-usage',
          signals: { 'train-ai': 'n', 'ai-use': 'y' },
        },
      ],
    });
    expect(byId.get('bot-policy.granular-ai-bot-rules')?.status).toBe('fail');
    expect(fetchCalls.filter((c) => c.method === 'HEAD')).toEqual([]);
    expect(fetchCalls.filter((c) => c.url === 'https://example.com/' && !c.accept)).toEqual([]);
  });

  it('falls back to crawled site root Content-Usage when subpath entry page omits it', async () => {
    const { http, fetchCalls } = makeTrackingHttpClient({
      'https://example.com/docs': {
        body: '<!doctype html><html><body><a href="/">Home</a></body></html>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
      'https://example.com/': {
        body: '<!doctype html><html><body>Home</body></html>',
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-usage': 'train-ai=n',
        },
      },
      'https://example.com/robots.txt': {
        body: 'User-agent: *\nAllow: /\n',
      },
    });

    const run = await validate({
      url: 'https://example.com/docs',
      mode: 'site',
      scorecardVersion: SCORECARD_DRAFT.version,
      http,
      politeDelayMs: 0,
    });

    const contentSignals = run.siteChecks.find((c) => c.id === 'bot-policy.content-signals');
    expect(contentSignals?.status).toBe('pass');
    expect(contentSignals?.details).toEqual({
      sources: ['http:content-usage'],
      signals: { 'train-ai': 'n' },
      declarations: [
        {
          source: 'http:content-usage',
          signals: { 'train-ai': 'n' },
        },
      ],
    });
    expect(fetchCalls.filter((c) => c.method === 'HEAD')).toEqual([]);
    expect(
      fetchCalls.filter(
        (c) => (c.url === 'https://example.com/' || c.url === 'https://example.com/docs/') && !c.accept,
      ),
    ).toEqual([]);
  });

  it('produces deterministic results on 0.3.0-draft and leaves frozen 0.2.0 unaffected', async () => {
    const routes: Record<string, FakeRoute> = {
      'https://example.com/': {
        body: sampleHtml,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-usage': 'train-ai=n, search=y',
        },
      },
      'https://example.com/robots.txt': {
        body:
          'User-agent: *\n' +
          'Content-Signal: search=yes, ai-train=no\n' +
          'Allow: /\n\n' +
          'User-agent: OAI-SearchBot\n' +
          'Allow: /\n\n' +
          'User-agent: GPTBot\n' +
          'Disallow: /\n',
        headers: { 'content-type': 'text/plain' },
      },
    };

    const [run02A, runDraftA] = await validateMulti({
      url: 'https://example.com/',
      mode: 'page',
      scorecardVersions: [SCORECARD_0_2_0.version, SCORECARD_DRAFT.version],
      http: fakeHttpClient(routes),
    });
    const [run02B, runDraftB] = await validateMulti({
      url: 'https://example.com/',
      mode: 'page',
      scorecardVersions: [SCORECARD_0_2_0.version, SCORECARD_DRAFT.version],
      http: fakeHttpClient(routes),
    });

    // Frozen 0.2.0 does not include either bot-policy check.
    expect(run02A.siteChecks.some((c) => c.id.startsWith('bot-policy.'))).toBe(false);
    expect(run02A.summary).toEqual(run02B.summary);

    // 0.3.0-draft evaluates both checks deterministically.
    const draftA = new Map(runDraftA.siteChecks.map((c) => [c.id, c]));
    const draftB = new Map(runDraftB.siteChecks.map((c) => [c.id, c]));
    expect(draftA.get('bot-policy.content-signals')?.status).toBe('pass');
    expect(draftA.get('bot-policy.granular-ai-bot-rules')?.status).toBe('pass');
    expect(draftA.get('bot-policy.content-signals')).toEqual(
      draftB.get('bot-policy.content-signals'),
    );
    expect(draftA.get('bot-policy.granular-ai-bot-rules')).toEqual(
      draftB.get('bot-policy.granular-ai-bot-rules'),
    );
  });
});
