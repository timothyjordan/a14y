import robotsParser from 'robots-parser';
import { registerCheck } from '../../scorecard/registry';
import type { SiteCheckContext, SiteCheckSpec } from '../../scorecard/types';
import { wellKnownCandidates } from './_wellKnown';

const SHARED_KEY = 'site:robots-txt';

const AI_BOTS = ['GPTBot', 'ClaudeBot', 'CCBot', 'Google-Extended'];

interface RobotsTxtResource {
  found: boolean;
  url?: string;
  body?: string;
  parser?: ReturnType<typeof robotsParser>;
}

async function loadRobotsTxt(ctx: SiteCheckContext): Promise<RobotsTxtResource> {
  const cached = ctx.shared.get(SHARED_KEY) as
    | RobotsTxtResource
    | Promise<RobotsTxtResource>
    | undefined;
  if (cached) return cached;

  const promise: Promise<RobotsTxtResource> = (async () => {
    let result: RobotsTxtResource = { found: false };
    for (const url of wellKnownCandidates(ctx, ['/robots.txt'])) {
      try {
        const resp = await ctx.http.fetch(url);
        if (resp.status >= 200 && resp.status < 300) {
          result = {
            found: true,
            url: resp.url,
            body: resp.body,
            parser: robotsParser(resp.url, resp.body),
          };
          break;
        }
      } catch {
        // ignore network errors and try next path
      }
    }
    return result;
  })().then(
    (result) => {
      if (ctx.shared.get(SHARED_KEY) === promise) {
        ctx.shared.set(SHARED_KEY, result);
      }
      return result;
    },
    (err) => {
      if (ctx.shared.get(SHARED_KEY) === promise) {
        ctx.shared.delete(SHARED_KEY);
      }
      throw err;
    },
  );
  ctx.shared.set(SHARED_KEY, promise);
  return promise;
}

export const robotsTxtExists: SiteCheckSpec = {
  id: 'robots-txt.exists',
  scope: 'site',
  name: 'robots.txt is published',
  group: 'Discoverability',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      description: 'Pass if /robots.txt returns a 2xx response.',
      run: async (ctx) => {
        const r = await loadRobotsTxt(ctx as SiteCheckContext);
        return r.found
          ? { status: 'pass', message: r.url }
          : { status: 'fail', message: '/robots.txt not reachable' };
      },
    },
  },
};

export const robotsTxtAllowsAiBots: SiteCheckSpec = {
  id: 'robots-txt.allows-ai-bots',
  scope: 'site',
  name: 'robots.txt allows AI bots',
  group: 'Discoverability',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      description:
        'Pass if robots.txt does not disallow GPTBot, ClaudeBot, CCBot, or Google-Extended from fetching the site root.',
      run: async (ctx) => {
        const r = await loadRobotsTxt(ctx as SiteCheckContext);
        if (!r.found || !r.parser) {
          // No robots.txt means an implicit allow-all, which is fine.
          return { status: 'pass', message: 'No robots.txt; defaults to allow all' };
        }
        const root = new URL('/', (ctx as SiteCheckContext).baseUrl).toString();
        const blocked = AI_BOTS.filter((bot) => r.parser!.isDisallowed(root, bot));
        return blocked.length === 0
          ? { status: 'pass', message: `Allowed: ${AI_BOTS.join(', ')}` }
          : {
              status: 'fail',
              message: `Blocks: ${blocked.join(', ')}`,
              details: { blocked },
            };
      },
    },
    // Stub: verbatim copy of 1.0.0 so the draft pin resolves. The impl PR
    // replaces this with the redirect-aware handler the check page describes.
    '1.1.0': {
      version: '1.1.0',
      description:
        'Pass if robots.txt does not disallow GPTBot, ClaudeBot, CCBot, or Google-Extended from fetching the site root, applying the rules to the scanned host even when robots.txt redirects to another host.',
      run: async (ctx) => {
        const r = await loadRobotsTxt(ctx as SiteCheckContext);
        if (!r.found || !r.parser) {
          return { status: 'pass', message: 'No robots.txt; defaults to allow all' };
        }
        const root = new URL('/', (ctx as SiteCheckContext).baseUrl).toString();
        const blocked = AI_BOTS.filter((bot) => r.parser!.isDisallowed(root, bot));
        return blocked.length === 0
          ? { status: 'pass', message: `Allowed: ${AI_BOTS.join(', ')}` }
          : {
              status: 'fail',
              message: `Blocks: ${blocked.join(', ')}`,
              details: { blocked },
            };
      },
    },
  },
};

export const robotsTxtAllowsLlmsTxt: SiteCheckSpec = {
  id: 'robots-txt.allows-llms-txt',
  scope: 'site',
  name: 'robots.txt does not disallow llms.txt',
  group: 'Discoverability',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      description:
        'Pass if /llms.txt and /.well-known/llms.txt are reachable to all user-agents per robots.txt rules.',
      run: async (ctx) => {
        const r = await loadRobotsTxt(ctx as SiteCheckContext);
        if (!r.found || !r.parser) return { status: 'pass', message: 'No robots.txt' };
        const checks = ['/llms.txt', '/.well-known/llms.txt'].map((p) =>
          new URL(p, (ctx as SiteCheckContext).baseUrl).toString(),
        );
        const blocked = checks.filter((u) => r.parser!.isDisallowed(u, '*'));
        return blocked.length === 0
          ? { status: 'pass' }
          : {
              status: 'fail',
              message: `robots.txt disallows: ${blocked.join(', ')}`,
            };
      },
    },
    // Stub: verbatim copy of 1.0.0 so the draft pin resolves. The impl PR
    // replaces this with the redirect-aware handler the check page describes.
    '1.1.0': {
      version: '1.1.0',
      description:
        'Pass if /llms.txt and /.well-known/llms.txt are reachable to all user-agents per robots.txt rules, applying the rules to the scanned host even when robots.txt redirects to another host.',
      run: async (ctx) => {
        const r = await loadRobotsTxt(ctx as SiteCheckContext);
        if (!r.found || !r.parser) return { status: 'pass', message: 'No robots.txt' };
        const checks = ['/llms.txt', '/.well-known/llms.txt'].map((p) =>
          new URL(p, (ctx as SiteCheckContext).baseUrl).toString(),
        );
        const blocked = checks.filter((u) => r.parser!.isDisallowed(u, '*'));
        return blocked.length === 0
          ? { status: 'pass' }
          : {
              status: 'fail',
              message: `robots.txt disallows: ${blocked.join(', ')}`,
            };
      },
    },
  },
};

registerCheck(robotsTxtExists);
registerCheck(robotsTxtAllowsAiBots);
registerCheck(robotsTxtAllowsLlmsTxt);
