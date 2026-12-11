import { XMLParser } from 'fast-xml-parser';
import { ConcurrentQueue } from '../../crawler/queue';
import { registerCheck } from '../../scorecard/registry';
import type { SiteCheckContext, SiteCheckSpec } from '../../scorecard/types';
import { wellKnownCandidates } from './_wellKnown';
import { isW3CDateTime } from '../_dateValidation';

const SHARED_KEY = 'site:sitemap-xml';
/**
 * How many child sitemaps to fetch in parallel when the root is a
 * sitemapindex. 8 is a balance between throughput and politeness — large
 * indexes (developers.google.com has 40 children) finish in under a minute
 * even when individual children are slow, and we don't hammer a host with
 * dozens of simultaneous connections.
 */
const CHILD_SITEMAP_CONCURRENCY = 8;
/**
 * Defense-in-depth cap on how many child sitemaps we follow. Real-world
 * indexes top out in the low hundreds; capping prevents a pathological
 * `<sitemapindex>` (intentional or otherwise) from spending unbounded time
 * here. Children beyond the cap are dropped silently — the urlset/lastmod
 * checks remain meaningful on the sample.
 */
const MAX_CHILD_SITEMAPS = 200;
/**
 * Maximum `<url><loc>` entries allowed per individual sitemap file by the
 * sitemaps.org protocol (50,000). Applied per file rather than across a
 * sitemapindex so valid multi-child indexes are never truncated, while a
 * pathological single file cannot exhaust memory.
 */
const MAX_URLS_PER_SITEMAP = 50_000;
/**
 * Maximum uncompressed sitemap size allowed by the sitemaps.org protocol
 * (50 MB). Passed via `maxBodyBytes` so valid 50k-entry sitemaps aren't
 * truncated by the HTTP client's 10 MB default.
 */
const MAX_SITEMAP_BODY_BYTES = 50 * 1024 * 1024;

interface SitemapEntry {
  loc: string;
  lastmod?: string;
}

export interface SitemapXmlResource {
  found: boolean;
  url?: string;
  raw?: string;
  parsed?: boolean;
  isIndex?: boolean;
  /** Flat list of <url><loc> entries (sitemap index entries are followed). */
  entries?: SitemapEntry[];
  /** All loc strings, used by discovery.indexed in the runner. */
  urls?: string[];
}

const parser = new XMLParser({
  ignoreAttributes: true,
  isArray: (name) => name === 'url' || name === 'sitemap',
  // Pretty-printed sitemaps emit `<lastmod>\n  2026-04-01\n</lastmod>` and
  // year-only values like `<lastmod>2026</lastmod>`. With parseTagValue's
  // default of true, the parser strips surrounding whitespace but also
  // coerces numeric-looking strings to numbers — which would route a
  // declared `<lastmod>` into the "missing" bucket in the 1.1.0 check.
  // Disable coercion so values stay as strings, and trim in the mapper.
  parseTagValue: false,
  trimValues: true,
});

interface ParsedSitemap {
  ok: boolean;
  kind?: 'urlset' | 'sitemapindex';
  entries: SitemapEntry[];
  /** For sitemapindex: child sitemap URLs to follow. */
  childSitemaps: string[];
}

function parseSitemapBody(body: string): ParsedSitemap {
  let xml: unknown;
  try {
    xml = parser.parse(body);
  } catch {
    return { ok: false, entries: [], childSitemaps: [] };
  }
  const root = (xml as { urlset?: unknown; sitemapindex?: unknown }) ?? {};
  if (root.urlset) {
    const urls = ((root.urlset as { url?: Array<{ loc?: unknown; lastmod?: unknown }> }).url ?? [])
      .filter((u) => typeof u.loc === 'string')
      .map((u) => {
        // Coerce defensively: even with parseTagValue: false a future
        // schema change or extension could surface non-string values.
        // Empty `<lastmod></lastmod>` parses to "" — treat it as
        // absent so the 1.1.0 check reports "missing" (consistent
        // with omitting the element), not "invalid date".
        const raw = u.lastmod == null ? undefined : String(u.lastmod);
        return { loc: u.loc as string, lastmod: raw === '' ? undefined : raw };
      });
    return { ok: true, kind: 'urlset', entries: urls, childSitemaps: [] };
  }
  if (root.sitemapindex) {
    const children = ((root.sitemapindex as { sitemap?: Array<{ loc?: string }> }).sitemap ?? [])
      .map((s) => s.loc)
      .filter((s): s is string => typeof s === 'string');
    return { ok: true, kind: 'sitemapindex', entries: [], childSitemaps: children };
  }
  return { ok: false, entries: [], childSitemaps: [] };
}

async function fetchSitemapAt(ctx: SiteCheckContext, url: string): Promise<SitemapXmlResource> {
  try {
    const resp = await ctx.http.fetch(url, { maxBodyBytes: MAX_SITEMAP_BODY_BYTES });
    if (resp.status < 200 || resp.status >= 300) return { found: false };
    const parsed = parseSitemapBody(resp.body);
    if (!parsed.ok) {
      return { found: true, url: resp.url, parsed: false };
    }
    if (parsed.kind === 'urlset') {
      const entries = parsed.entries.slice(0, MAX_URLS_PER_SITEMAP);
      return {
        found: true,
        url: resp.url,
        parsed: true,
        isIndex: false,
        entries,
        urls: entries.map((e) => e.loc),
      };
    }
    // sitemapindex — follow same-origin http(s) children in parallel with
    // bounded concurrency. Rejecting off-origin / non-http(s) child locs
    // prevents SSRF and cross-origin amplification via untrusted sitemaps.
    // The previous sequential loop hung audits on hosts whose child
    // sitemaps respond slowly (e.g. developers.google.com under our UA
    // takes ~24s per child × 40 children ≈ 16 minutes). With concurrency 8
    // and the per-request timeout from httpClient, the worst case is
    // bounded to roughly ceil(N/concurrency) × timeoutMs.
    const allowedHosts = new Set<string>([new URL(ctx.baseUrl).host]);
    if (resp.url) {
      try {
        const finalUrl = new URL(resp.url);
        if (finalUrl.protocol === 'http:' || finalUrl.protocol === 'https:') {
          allowedHosts.add(finalUrl.host);
        }
      } catch {
        // Ignore malformed resp.url; baseUrl host remains allowed.
      }
    }
    const childUrls: string[] = [];
    for (const rawChild of parsed.childSitemaps) {
      if (childUrls.length >= MAX_CHILD_SITEMAPS) break;
      let u: URL;
      try {
        u = new URL(rawChild, resp.url || ctx.baseUrl);
      } catch {
        continue;
      }
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !allowedHosts.has(u.host)) {
        continue;
      }
      childUrls.push(u.toString());
    }
    const queue = new ConcurrentQueue({ concurrency: CHILD_SITEMAP_CONCURRENCY });
    const childResults: Array<SitemapEntry[] | undefined> = new Array(childUrls.length);
    let visited = 0;
    const total = childUrls.length;
    const onSeed = ctx.onSeedProgress;
    const tasks = childUrls.map((childUrl, idx) =>
      queue.add(async () => {
        try {
          const childResp = await ctx.http.fetch(childUrl, {
            maxBodyBytes: MAX_SITEMAP_BODY_BYTES,
          });
          if (childResp.status >= 200 && childResp.status < 300) {
            const child = parseSitemapBody(childResp.body);
            if (child.ok && child.kind === 'urlset') {
              childResults[idx] = child.entries.slice(0, MAX_URLS_PER_SITEMAP);
            }
          }
        } catch {
          // Skip unreachable / timed-out child sitemaps. One slow host
          // shouldn't poison the rest of the sitemap result.
        } finally {
          visited++;
          onSeed?.({ kind: 'child', resource: 'sitemap-xml', visited, total });
        }
      }),
    );
    await Promise.all(tasks);
    const allEntries: SitemapEntry[] = [];
    for (let i = 0; i < childResults.length; i++) {
      const batch = childResults[i];
      if (!batch) continue;
      for (const e of batch) {
        allEntries.push(e);
      }
    }
    return {
      found: true,
      url: resp.url,
      parsed: true,
      isIndex: true,
      entries: allEntries,
      urls: allEntries.map((e) => e.loc),
    };
  } catch {
    return { found: false };
  }
}

export async function loadSitemapXml(ctx: SiteCheckContext): Promise<SitemapXmlResource> {
  // The shared cache holds either the resolved resource (after the first
  // load completes) or the in-flight Promise (while it's still loading).
  // Memoizing the promise means concurrent callers — site checks fan out
  // via Promise.all in the runner, plus collectSeeds — share a single
  // walk of the sitemapindex and don't each refetch every child.
  const cached = ctx.shared.get(SHARED_KEY) as
    | SitemapXmlResource
    | Promise<SitemapXmlResource>
    | undefined;
  if (cached) return cached;

  const promise = (async () => {
    const candidates = wellKnownCandidates(ctx, [
      '/sitemap.xml',
      '/sitemap_index.xml',
      '/sitemap-index.xml',
    ]);
    let result: SitemapXmlResource = { found: false };
    for (const url of candidates) {
      const tried = await fetchSitemapAt(ctx, url);
      if (tried.found) {
        result = tried;
        break;
      }
    }
    ctx.shared.set(SHARED_KEY, result);
    return result;
  })();
  ctx.shared.set(SHARED_KEY, promise);
  return promise;
}

export const sitemapXmlExists: SiteCheckSpec = {
  id: 'sitemap-xml.exists',
  scope: 'site',
  name: 'sitemap.xml is published',
  group: 'Discoverability',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      description:
        'Pass if /sitemap.xml (or sitemap_index.xml / sitemap-index.xml) returns a 2xx response.',
      run: async (ctx) => {
        const r = await loadSitemapXml(ctx as SiteCheckContext);
        return r.found
          ? { status: 'pass', message: r.url }
          : { status: 'fail', message: 'sitemap.xml not reachable' };
      },
    },
  },
};

export const sitemapXmlValid: SiteCheckSpec = {
  id: 'sitemap-xml.valid',
  scope: 'site',
  name: 'sitemap.xml parses as urlset or sitemapindex',
  group: 'Discoverability',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      description: 'Pass if the sitemap parses as XML and contains <urlset> or <sitemapindex>.',
      run: async (ctx) => {
        const r = await loadSitemapXml(ctx as SiteCheckContext);
        if (!r.found) return { status: 'na', message: 'sitemap.xml not present' };
        return r.parsed
          ? { status: 'pass', message: r.isIndex ? 'sitemapindex' : 'urlset' }
          : { status: 'fail', message: 'sitemap.xml did not parse as urlset/sitemapindex' };
      },
    },
  },
};

export const sitemapXmlHasLastmod: SiteCheckSpec = {
  id: 'sitemap-xml.has-lastmod',
  scope: 'site',
  name: 'sitemap entries include <lastmod>',
  group: 'Discoverability',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      description: 'Pass if every <url> in sitemap.xml has a <lastmod> child.',
      run: async (ctx) => {
        const r = await loadSitemapXml(ctx as SiteCheckContext);
        if (!r.found || !r.parsed) return { status: 'na', message: 'sitemap.xml unavailable' };
        // For sitemapindex, the loader followed children and merged their
        // <url> entries; we evaluate lastmod against the merged set.
        const entries = r.entries ?? [];
        if (entries.length === 0) {
          return { status: 'warn', message: 'sitemap.xml has no <url> entries' };
        }
        const missing = entries.filter((e) => !e.lastmod).length;
        return missing === 0
          ? { status: 'pass', message: `${entries.length} entries with lastmod` }
          : {
              status: 'fail',
              message: `${missing}/${entries.length} entries missing <lastmod>`,
            };
      },
    },
    '1.1.0': {
      version: '1.1.0',
      description:
        'Pass if every <url> in sitemap.xml has a <lastmod> child whose value parses as a W3C Datetime (the format sitemaps.org requires).',
      run: async (ctx) => {
        const r = await loadSitemapXml(ctx as SiteCheckContext);
        if (!r.found || !r.parsed) return { status: 'na', message: 'sitemap.xml unavailable' };
        const entries = r.entries ?? [];
        if (entries.length === 0) {
          return { status: 'warn', message: 'sitemap.xml has no <url> entries' };
        }
        const missing = entries.filter((e) => !e.lastmod).length;
        const invalid = entries.filter(
          (e) => typeof e.lastmod === 'string' && !isW3CDateTime(e.lastmod),
        ).length;
        if (missing === 0 && invalid === 0) {
          return { status: 'pass', message: `${entries.length} entries with valid lastmod` };
        }
        const parts: string[] = [];
        if (missing > 0) parts.push(`${missing} missing <lastmod>`);
        if (invalid > 0) parts.push(`${invalid} with invalid date`);
        return {
          status: 'fail',
          message: `${parts.join(', ')} of ${entries.length} entries`,
        };
      },
    },
  },
};

registerCheck(sitemapXmlExists);
registerCheck(sitemapXmlValid);
registerCheck(sitemapXmlHasLastmod);
