import { loadLlmsTxt } from '../checks/site/llmsTxt';
import { loadSitemapMd } from '../checks/site/sitemapMd';
import { loadSitemapXml } from '../checks/site/sitemapXml';
import type { SiteCheckContext } from '../scorecard/types';

export type DiscoverySource = 'sitemap-xml' | 'llms-txt' | 'sitemap-md' | 'crawl';

export interface SeedCollection {
  /** All discovered seed URLs, normalized and deduped. */
  urls: Set<string>;
  /** For each URL, which seed sources announced it. */
  bySource: Map<string, Set<DiscoverySource>>;
}

/**
 * Fetch every seed file in parallel and merge their advertised URLs into a
 * single deduped set. The site checks read from the same shared map keys
 * so each resource is fetched at most once per run.
 *
 * Each loader emits `start` and `done` `SeedProgressEvent`s through
 * `ctx.onSeedProgress` (when provided) so the CLI can surface movement
 * during long sitemap-index reads. `loadSitemapXml` additionally emits
 * `child` events per fetched child sitemap.
 */
export async function collectSeeds(ctx: SiteCheckContext): Promise<SeedCollection> {
  const onSeed = ctx.onSeedProgress;
  const wrap = async <T extends { found: boolean }>(
    resource: 'llms-txt' | 'sitemap-xml' | 'sitemap-md',
    load: () => Promise<T>,
  ): Promise<T> => {
    onSeed?.({ kind: 'start', resource });
    const result = await load();
    onSeed?.({ kind: 'done', resource, found: result.found });
    return result;
  };
  const [llms, xml, md] = await Promise.all([
    wrap('llms-txt', () => loadLlmsTxt(ctx)),
    wrap('sitemap-xml', () => loadSitemapXml(ctx)),
    wrap('sitemap-md', () => loadSitemapMd(ctx)),
  ]);

  const allowedHosts = new Set<string>([new URL(ctx.baseUrl).host]);
  const addAllowedHost = (rawUrl: string | undefined) => {
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowedHosts.add(parsed.host);
      }
    } catch {
      // Ignore malformed discovery URLs; baseUrl host remains allowed.
    }
  };
  if (xml.found) addAllowedHost(xml.url);
  if (llms.found) addAllowedHost(llms.url);
  if (md.found) addAllowedHost(md.url);

  const safeResolveBase = (rawUrl: string | undefined): string => {
    if (!rawUrl) return ctx.baseUrl;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
    } catch {
      // Fall back to ctx.baseUrl.
    }
    return ctx.baseUrl;
  };

  const urls = new Set<string>();
  const bySource = new Map<string, Set<DiscoverySource>>();

  const add = (raw: string, source: DiscoverySource, resolveBase: string) => {
    let u: URL;
    try {
      u = new URL(raw, resolveBase);
    } catch {
      return;
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !allowedHosts.has(u.host)) {
      return;
    }
    u.hash = '';
    const normalized = u.toString();
    urls.add(normalized);
    let bucket = bySource.get(normalized);
    if (!bucket) {
      bucket = new Set();
      bySource.set(normalized, bucket);
    }
    bucket.add(source);
  };

  if (xml.found && xml.urls) {
    const xmlBase = safeResolveBase(xml.url);
    for (const u of xml.urls) add(u, 'sitemap-xml', xmlBase);
  }
  if (llms.found && llms.links) {
    const llmsBase = safeResolveBase(llms.url);
    for (const u of llms.links) add(u, 'llms-txt', llmsBase);
  }
  if (md.found && md.body) {
    const mdBase = safeResolveBase(md.url);
    const linkRe = /\[[^\]]+\]\(([^)\s]+)/g;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(md.body)) !== null) add(m[1], 'sitemap-md', mdBase);
  }

  return { urls, bySource };
}
