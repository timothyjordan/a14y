import type { HttpResponse } from '../../fetch/types';
import { registerCheck } from '../../scorecard/registry';
import type { CheckOutcome, SiteCheckContext, SiteCheckSpec } from '../../scorecard/types';
import {
  CAPABILITY_SIGNALS_KEY,
  STRICT_API_PATH_RE,
  isAgentSkillsExtensionRel,
  isSafeLinkTarget,
  mediaTypeEssence,
  type CapabilityLink,
  type CapabilitySignals,
} from './_capabilitySignals';
import { looksLikeHtml } from './_contentType';
import { wellKnownCandidates } from './_wellKnown';

export { CAPABILITY_SIGNALS_KEY } from './_capabilitySignals';

const MAX_LINK_TARGETS = 3;
const MIN_MARKDOWN_SKILL_CHARS = 50;

const BINARY_MEDIA_TYPE_PREFIXES = ['image/', 'audio/', 'video/'];
const BINARY_MEDIA_TYPES = new Set([
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-tar',
  'application/wasm',
]);

interface BrokenSource {
  url: string;
  reason: string;
}

function dedupeBrokenSources(list: BrokenSource[]): BrokenSource[] {
  const seen = new Set<string>();
  const out: BrokenSource[] = [];
  for (const item of list) {
    const key = `${item.url}\0${item.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

interface RawFetchEntry {
  resp?: HttpResponse;
  error?: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function memoizeInShared<T>(
  ctx: SiteCheckContext,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const cached = ctx.shared.get(key) as T | Promise<T> | undefined;
  if (cached !== undefined) return Promise.resolve(cached);

  const promise = (async () => load())().then(
    (result) => {
      if (ctx.shared.get(key) === promise) {
        ctx.shared.set(key, result);
      }
      return result;
    },
    (err) => {
      if (ctx.shared.get(key) === promise) {
        ctx.shared.delete(key);
      }
      throw err;
    },
  );
  ctx.shared.set(key, promise);
  return promise;
}

function createFetchCache(ctx: SiteCheckContext) {
  const cache = new Map<string, Promise<RawFetchEntry>>();
  const validateRedirectUrl = (targetUrl: string): boolean =>
    isSafeLinkTarget(targetUrl, ctx.baseUrl);
  return (url: string): Promise<RawFetchEntry> => {
    let entry = cache.get(url);
    if (!entry) {
      entry = ctx.http
        .fetch(url, { validateRedirectUrl })
        .then((resp): RawFetchEntry => {
          const finalUrl = resp.url || url;
          if (
            !isSafeLinkTarget(finalUrl, ctx.baseUrl) ||
            resp.redirectChain.some((hop) => !isSafeLinkTarget(hop, ctx.baseUrl))
          ) {
            return { error: 'disallowed private or non-http(s) redirect target' };
          }
          return { resp };
        })
        .catch((err): RawFetchEntry => ({
          error: err instanceof Error ? err.message : String(err),
        }));
      cache.set(url, entry);
    }
    return entry;
  };
}

function parseJsonObject(
  resp: HttpResponse,
): { ok: true; data: Record<string, unknown> } | { ok: false; reason: string } {
  if (resp.truncated) {
    return { ok: false, reason: 'response body was truncated' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(resp.body);
  } catch {
    return { ok: false, reason: 'invalid JSON' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'JSON root must be an object' };
  }
  return { ok: true, data: parsed };
}

function getSignals(ctx: SiteCheckContext): CapabilitySignals | undefined {
  return ctx.shared.get(CAPABILITY_SIGNALS_KEY) as CapabilitySignals | undefined;
}

interface MergedCandidateLink {
  href: string;
  rels: string[];
  type?: string;
  source: 'link-header' | 'html-link';
}

interface SelectedCandidateLinks {
  selected: MergedCandidateLink[];
  omitted: string[];
}

function selectCandidateLinks(
  signals: CapabilitySignals | undefined,
  predicate: (rel: string) => boolean,
): SelectedCandidateLinks {
  if (!signals) return { selected: [], omitted: [] };
  const byHref = new Map<string, MergedCandidateLink>();
  const omitted: string[] = [];
  const seenOmitted = new Set<string>();
  for (const link of signals.links) {
    if (!link.rels.some(predicate)) continue;
    const existing = byHref.get(link.href);
    if (existing) {
      const merged = new Set([...existing.rels, ...link.rels]);
      existing.rels = [...merged].sort();
      if (!existing.type && link.type) existing.type = link.type;
    } else if (byHref.size < MAX_LINK_TARGETS) {
      byHref.set(link.href, {
        href: link.href,
        rels: [...link.rels],
        type: link.type,
        source: link.source,
      });
    } else if (!seenOmitted.has(link.href)) {
      seenOmitted.add(link.href);
      omitted.push(link.href);
    }
  }
  return { selected: [...byHref.values()], omitted };
}

function looksLikeJsonResponse(url: string, resp: HttpResponse, linkType?: string): boolean {
  const ct = mediaTypeEssence(resp.headers.get('content-type') ?? undefined);
  if (ct === 'application/json' || ct.endsWith('+json')) return true;
  if (linkType === 'application/json' || (linkType !== undefined && linkType.endsWith('+json'))) {
    return true;
  }
  let pathname = '';
  try {
    pathname = new URL(resp.url || url).pathname.toLowerCase();
  } catch {
    // Ignore malformed URL.
  }
  if (pathname.endsWith('.json')) return true;
  if (
    ct === 'text/markdown' ||
    ct === 'text/x-markdown' ||
    pathname.endsWith('.md') ||
    pathname.endsWith('.mdx')
  ) {
    return false;
  }
  const trimmed = resp.body.trimStart();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

function isBinaryMediaType(contentType?: string): boolean {
  const ct = mediaTypeEssence(contentType);
  if (!ct) return false;
  if (BINARY_MEDIA_TYPES.has(ct)) return true;
  return BINARY_MEDIA_TYPE_PREFIXES.some((prefix) => ct.startsWith(prefix));
}

// ---------------------------------------------------------------------------
// 1. well-known.agent-skills
// ---------------------------------------------------------------------------

function validateAgentSkillsIndex(
  data: Record<string, unknown>,
): { ok: true; skillCount: number } | { ok: false; reason: string } {
  if (!Array.isArray(data.skills) || data.skills.length === 0) {
    return { ok: false, reason: 'missing non-empty skills array' };
  }
  for (let i = 0; i < data.skills.length; i++) {
    const item = data.skills[i];
    if (!isPlainObject(item)) {
      return { ok: false, reason: `skills[${i}] must be an object` };
    }
    if (!isNonEmptyString(item.name)) {
      return { ok: false, reason: `skills[${i}] missing non-empty name` };
    }
    if (!isNonEmptyString(item.description)) {
      return { ok: false, reason: `skills[${i}] missing non-empty description` };
    }
    if (!isNonEmptyString(item.url)) {
      return { ok: false, reason: `skills[${i}] missing non-empty url` };
    }
  }
  return { ok: true, skillCount: data.skills.length };
}

function validateMarkdownSkill(
  resp: HttpResponse,
): { ok: true; chars: number } | { ok: false; reason: string } {
  if (resp.truncated) {
    return { ok: false, reason: 'response body was truncated' };
  }
  const ct = resp.headers.get('content-type') ?? undefined;
  if (isBinaryMediaType(ct)) {
    return { ok: false, reason: `unsupported binary Content-Type "${mediaTypeEssence(ct)}"` };
  }
  const chars = resp.body.trim().length;
  if (chars < MIN_MARKDOWN_SKILL_CHARS) {
    return {
      ok: false,
      reason: `markdown skill document too short (${chars} chars, minimum ${MIN_MARKDOWN_SKILL_CHARS})`,
    };
  }
  return { ok: true, chars };
}

interface ValidAgentSkillsSource {
  url: string;
  kind: 'json-index' | 'markdown';
  via: 'well-known' | 'link-header' | 'html-link';
  skillCount?: number;
}

async function runAgentSkills(ctx: SiteCheckContext): Promise<CheckOutcome> {
  return memoizeInShared(ctx, 'site:well-known:agent-skills', async (): Promise<CheckOutcome> => {
    const fetchCached = createFetchCache(ctx);
    const validSources: ValidAgentSkillsSource[] = [];
    const brokenSources: BrokenSource[] = [];
    let wellKnownReturnedHtml = false;

    const candidates = wellKnownCandidates(ctx, ['/.well-known/agent-skills/index.json']);
    for (const url of candidates) {
      const entry = await fetchCached(url);
      if (entry.error || !entry.resp) continue;
      const resp = entry.resp;
      if (resp.status < 200 || resp.status >= 300) continue;
      const ct = resp.headers.get('content-type') ?? undefined;
      if (looksLikeHtml(resp.body, ct)) {
        wellKnownReturnedHtml = true;
        continue;
      }
      const parsed = parseJsonObject(resp);
      if (!parsed.ok) {
        brokenSources.push({ url: resp.url || url, reason: parsed.reason });
        continue;
      }
      const validated = validateAgentSkillsIndex(parsed.data);
      if (!validated.ok) {
        brokenSources.push({ url: resp.url || url, reason: validated.reason });
        continue;
      }
      validSources.push({
        url: resp.url || url,
        kind: 'json-index',
        via: 'well-known',
        skillCount: validated.skillCount,
      });
      break;
    }

    const { selected: linkCandidates, omitted: omittedLinkTargets } = selectCandidateLinks(
      getSignals(ctx),
      (rel) => rel === 'agent-skills' || rel === 'skill' || isAgentSkillsExtensionRel(rel),
    );
    for (const link of linkCandidates) {
      if (!isSafeLinkTarget(link.href, ctx.baseUrl)) {
        brokenSources.push({
          url: link.href,
          reason: 'disallowed private or non-http(s) target URL',
        });
        continue;
      }
      const entry = await fetchCached(link.href);
      if (entry.error || !entry.resp) {
        brokenSources.push({ url: link.href, reason: entry.error ?? 'request failed' });
        continue;
      }
      const resp = entry.resp;
      if (resp.status < 200 || resp.status >= 300) {
        brokenSources.push({ url: resp.url || link.href, reason: `HTTP ${resp.status}` });
        continue;
      }
      const ct = resp.headers.get('content-type') ?? undefined;
      if (looksLikeHtml(resp.body, ct)) {
        brokenSources.push({
          url: resp.url || link.href,
          reason: 'returned HTML instead of a skills index or markdown skill',
        });
        continue;
      }

      const allowsMarkdown = link.rels.some(
        (rel) => rel === 'skill' || isAgentSkillsExtensionRel(rel),
      );
      const isJson = !allowsMarkdown || looksLikeJsonResponse(link.href, resp, link.type);
      if (isJson) {
        const parsed = parseJsonObject(resp);
        if (!parsed.ok) {
          brokenSources.push({ url: resp.url || link.href, reason: parsed.reason });
          continue;
        }
        const validated = validateAgentSkillsIndex(parsed.data);
        if (!validated.ok) {
          brokenSources.push({ url: resp.url || link.href, reason: validated.reason });
          continue;
        }
        validSources.push({
          url: resp.url || link.href,
          kind: 'json-index',
          via: link.source,
          skillCount: validated.skillCount,
        });
      } else {
        const validated = validateMarkdownSkill(resp);
        if (!validated.ok) {
          brokenSources.push({ url: resp.url || link.href, reason: validated.reason });
          continue;
        }
        validSources.push({
          url: resp.url || link.href,
          kind: 'markdown',
          via: link.source,
        });
      }
    }

    const uniqueBroken = dedupeBrokenSources(brokenSources);
    if (validSources.length > 0) {
      const first = validSources[0];
      const message =
        first.kind === 'json-index'
          ? `Found valid agent skills index at ${first.url} (${first.skillCount} skill${first.skillCount === 1 ? '' : 's'})`
          : `Found valid skill document at ${first.url} via ${first.via}`;
      return {
        status: 'pass',
        message,
        details: {
          source: first.url,
          kind: first.kind,
          via: first.via,
          ...(first.skillCount !== undefined ? { skillCount: first.skillCount } : {}),
          ...(uniqueBroken.length > 0 ? { brokenSources: uniqueBroken } : {}),
          ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
        },
      };
    }

    if (uniqueBroken.length > 0) {
      const capNote =
        omittedLinkTargets.length > 0
          ? `; ${omittedLinkTargets.length} additional link target(s) omitted by the ${MAX_LINK_TARGETS}-target cap`
          : '';
      return {
        status: 'fail',
        message: `No valid agent skills manifest found (${uniqueBroken[0].url}: ${uniqueBroken[0].reason}${capNote})`,
        details: {
          brokenSources: uniqueBroken,
          ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
        },
      };
    }

    if (wellKnownReturnedHtml) {
      return {
        status: 'fail',
        message:
          '/.well-known/agent-skills/index.json returned an HTML page, and no valid skill link was found',
      };
    }

    return {
      status: 'fail',
      message: 'No /.well-known/agent-skills/index.json manifest or valid skill link found',
    };
  });
}

// ---------------------------------------------------------------------------
// 2. well-known.mcp
// ---------------------------------------------------------------------------

function validateMcpServerCard(
  data: Record<string, unknown>,
): { ok: true; serverName: string } | { ok: false; reason: string } {
  let serverName: string | undefined;
  if (isNonEmptyString(data.name)) {
    serverName = data.name.trim();
  } else if (isPlainObject(data.serverInfo) && isNonEmptyString(data.serverInfo.name)) {
    serverName = data.serverInfo.name.trim();
  }
  if (!serverName) {
    return { ok: false, reason: 'missing non-empty name or serverInfo.name' };
  }

  const hasRemotes = Array.isArray(data.remotes) && data.remotes.length > 0;
  const hasTransport = isNonEmptyString(data.transport) || isPlainObject(data.transport);
  const hasTransports =
    (Array.isArray(data.transports) && data.transports.length > 0) ||
    isPlainObject(data.transports);
  const hasCapabilities = isPlainObject(data.capabilities);
  const hasTools = Array.isArray(data.tools);
  const hasVersion = isNonEmptyString(data.version);
  const hasMcpSchema =
    isNonEmptyString(data.$schema) &&
    data.$schema.toLowerCase().includes('modelcontextprotocol');

  if (
    !hasRemotes &&
    !hasTransport &&
    !hasTransports &&
    !hasCapabilities &&
    !hasTools &&
    !hasVersion &&
    !hasMcpSchema
  ) {
    return {
      ok: false,
      reason:
        'missing MCP capability or endpoint field (remotes, transport, transports, capabilities, tools, version, or modelcontextprotocol $schema)',
    };
  }

  return { ok: true, serverName };
}

interface ValidMcpSource {
  url: string;
  serverName: string;
  via: 'well-known' | 'link-header' | 'html-link';
}

const MCP_WELL_KNOWN_PATHS = [
  '/.well-known/mcp/server-card.json',
  '/.well-known/mcp.json',
  '/.well-known/mcp',
];

async function runMcp(ctx: SiteCheckContext): Promise<CheckOutcome> {
  return memoizeInShared(ctx, 'site:well-known:mcp', async (): Promise<CheckOutcome> => {
    const fetchCached = createFetchCache(ctx);
    const validSources: ValidMcpSource[] = [];
    const brokenSources: BrokenSource[] = [];

    for (const logicalPath of MCP_WELL_KNOWN_PATHS) {
      for (const url of wellKnownCandidates(ctx, [logicalPath])) {
        const entry = await fetchCached(url);
        if (entry.error || !entry.resp) continue;
        const resp = entry.resp;
        if (resp.status < 200 || resp.status >= 300) continue;
        const ct = resp.headers.get('content-type') ?? undefined;
        if (looksLikeHtml(resp.body, ct)) continue;

        const parsed = parseJsonObject(resp);
        if (!parsed.ok) {
          brokenSources.push({ url: resp.url || url, reason: parsed.reason });
          continue;
        }
        const validated = validateMcpServerCard(parsed.data);
        if (!validated.ok) {
          brokenSources.push({ url: resp.url || url, reason: validated.reason });
          continue;
        }
        validSources.push({
          url: resp.url || url,
          serverName: validated.serverName,
          via: 'well-known',
        });
        break;
      }
    }

    const { selected: linkCandidates, omitted: omittedLinkTargets } = selectCandidateLinks(
      getSignals(ctx),
      (rel) => rel === 'mcp-server-card' || rel === 'mcp',
    );
    for (const link of linkCandidates) {
      if (!isSafeLinkTarget(link.href, ctx.baseUrl)) {
        brokenSources.push({
          url: link.href,
          reason: 'disallowed private or non-http(s) target URL',
        });
        continue;
      }
      const entry = await fetchCached(link.href);
      if (entry.error || !entry.resp) {
        brokenSources.push({ url: link.href, reason: entry.error ?? 'request failed' });
        continue;
      }
      const resp = entry.resp;
      if (resp.status < 200 || resp.status >= 300) {
        brokenSources.push({ url: resp.url || link.href, reason: `HTTP ${resp.status}` });
        continue;
      }
      const ct = resp.headers.get('content-type') ?? undefined;
      if (looksLikeHtml(resp.body, ct)) {
        brokenSources.push({
          url: resp.url || link.href,
          reason: 'returned HTML instead of an MCP Server Card JSON object',
        });
        continue;
      }
      const parsed = parseJsonObject(resp);
      if (!parsed.ok) {
        brokenSources.push({ url: resp.url || link.href, reason: parsed.reason });
        continue;
      }
      const validated = validateMcpServerCard(parsed.data);
      if (!validated.ok) {
        brokenSources.push({ url: resp.url || link.href, reason: validated.reason });
        continue;
      }
      validSources.push({
        url: resp.url || link.href,
        serverName: validated.serverName,
        via: link.source,
      });
    }

    const uniqueBroken = dedupeBrokenSources(brokenSources);
    if (validSources.length > 0) {
      const first = validSources[0];
      return {
        status: 'pass',
        message: `Found valid MCP Server Card (${first.serverName}) at ${first.url}`,
        details: {
          source: first.url,
          serverName: first.serverName,
          via: first.via,
          ...(uniqueBroken.length > 0 ? { brokenSources: uniqueBroken } : {}),
          ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
        },
      };
    }

    if (uniqueBroken.length > 0) {
      const capNote =
        omittedLinkTargets.length > 0
          ? `; ${omittedLinkTargets.length} additional link target(s) omitted by the ${MAX_LINK_TARGETS}-target cap`
          : '';
      return {
        status: 'fail',
        message: `Invalid MCP Server Card (${uniqueBroken[0].url}: ${uniqueBroken[0].reason}${capNote})`,
        details: {
          brokenSources: uniqueBroken,
          ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
        },
      };
    }

    return {
      status: 'na',
      message: 'No MCP Server Card published or advertised',
    };
  });
}

// ---------------------------------------------------------------------------
// 3. well-known.api-catalog
// ---------------------------------------------------------------------------

function validateApiCatalog(
  data: Record<string, unknown>,
  contentType?: string,
):
  | { ok: true; quality: 'pass' | 'warn'; entryCount: number; contentType: string }
  | { ok: false; reason: string } {
  if (!Array.isArray(data.linkset) || data.linkset.length === 0) {
    return { ok: false, reason: 'missing non-empty linkset array' };
  }
  for (let i = 0; i < data.linkset.length; i++) {
    if (!isPlainObject(data.linkset[i])) {
      return { ok: false, reason: `linkset[${i}] must be an object` };
    }
  }
  const essence = mediaTypeEssence(contentType);
  const quality: 'pass' | 'warn' =
    essence === 'application/linkset+json' || essence === 'application/json'
      ? 'pass'
      : 'warn';
  return {
    ok: true,
    quality,
    entryCount: data.linkset.length,
    contentType: essence,
  };
}

interface ValidApiCatalogSource {
  url: string;
  quality: 'pass' | 'warn';
  entryCount: number;
  contentType: string;
  via: 'well-known' | 'link-header' | 'html-link';
}

function collectApiSignals(ctx: SiteCheckContext): string[] {
  const signals = new Set<string>(getSignals(ctx)?.apiSignals ?? []);
  const host = new URL(ctx.baseUrl).hostname.toLowerCase();
  if (host.startsWith('api.')) {
    signals.add(`host:${host}`);
  }
  if (ctx.sitePrefix && STRICT_API_PATH_RE.test(ctx.sitePrefix)) {
    signals.add(`path:${ctx.sitePrefix}`);
  }
  return [...signals].sort();
}

async function runApiCatalog(ctx: SiteCheckContext): Promise<CheckOutcome> {
  return memoizeInShared(ctx, 'site:well-known:api-catalog', async (): Promise<CheckOutcome> => {
    const fetchCached = createFetchCache(ctx);
    const passSources: ValidApiCatalogSource[] = [];
    const warnSources: ValidApiCatalogSource[] = [];
    const brokenSources: BrokenSource[] = [];
    const apiSignals = collectApiSignals(ctx);

    for (const url of wellKnownCandidates(ctx, ['/.well-known/api-catalog'])) {
      const entry = await fetchCached(url);
      if (entry.error || !entry.resp) continue;
      const resp = entry.resp;
      if (resp.status < 200 || resp.status >= 300) continue;
      const ct = resp.headers.get('content-type') ?? undefined;
      if (looksLikeHtml(resp.body, ct)) continue;

      const parsed = parseJsonObject(resp);
      if (!parsed.ok) {
        brokenSources.push({ url: resp.url || url, reason: parsed.reason });
        continue;
      }
      const validated = validateApiCatalog(parsed.data, ct);
      if (!validated.ok) {
        brokenSources.push({ url: resp.url || url, reason: validated.reason });
        continue;
      }
      const source: ValidApiCatalogSource = {
        url: resp.url || url,
        quality: validated.quality,
        entryCount: validated.entryCount,
        contentType: validated.contentType,
        via: 'well-known',
      };
      if (validated.quality === 'pass') {
        passSources.push(source);
        break;
      } else {
        warnSources.push(source);
      }
    }

    const { selected: linkCandidates, omitted: omittedLinkTargets } = selectCandidateLinks(
      getSignals(ctx),
      (rel) => rel === 'api-catalog',
    );
    for (const link of linkCandidates) {
      if (!isSafeLinkTarget(link.href, ctx.baseUrl)) {
        brokenSources.push({
          url: link.href,
          reason: 'disallowed private or non-http(s) target URL',
        });
        continue;
      }
      const entry = await fetchCached(link.href);
      if (entry.error || !entry.resp) {
        brokenSources.push({ url: link.href, reason: entry.error ?? 'request failed' });
        continue;
      }
      const resp = entry.resp;
      if (resp.status < 200 || resp.status >= 300) {
        brokenSources.push({ url: resp.url || link.href, reason: `HTTP ${resp.status}` });
        continue;
      }
      const ct = resp.headers.get('content-type') ?? undefined;
      if (looksLikeHtml(resp.body, ct)) {
        brokenSources.push({
          url: resp.url || link.href,
          reason: 'returned HTML instead of an RFC 9727 Linkset JSON document',
        });
        continue;
      }
      const parsed = parseJsonObject(resp);
      if (!parsed.ok) {
        brokenSources.push({ url: resp.url || link.href, reason: parsed.reason });
        continue;
      }
      const validated = validateApiCatalog(parsed.data, ct);
      if (!validated.ok) {
        brokenSources.push({ url: resp.url || link.href, reason: validated.reason });
        continue;
      }
      const source: ValidApiCatalogSource = {
        url: resp.url || link.href,
        quality: validated.quality,
        entryCount: validated.entryCount,
        contentType: validated.contentType,
        via: link.source,
      };
      if (validated.quality === 'pass') {
        passSources.push(source);
      } else {
        warnSources.push(source);
      }
    }

    const uniqueBroken = dedupeBrokenSources(brokenSources);
    if (passSources.length > 0) {
      const first = passSources[0];
      return {
        status: 'pass',
        message: `Found valid RFC 9727 API catalog at ${first.url} (${first.entryCount} linkset ${first.entryCount === 1 ? 'entry' : 'entries'})`,
        details: {
          source: first.url,
          contentType: first.contentType,
          linksetCount: first.entryCount,
          via: first.via,
          ...(uniqueBroken.length > 0 ? { brokenSources: uniqueBroken } : {}),
          ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
        },
      };
    }

    if (warnSources.length > 0) {
      const first = warnSources[0];
      return {
        status: 'warn',
        message: `Found valid RFC 9727 API catalog at ${first.url}, but Content-Type is "${first.contentType || '(missing)'}" (expected application/linkset+json or application/json)`,
        details: {
          source: first.url,
          contentType: first.contentType || '(missing)',
          linksetCount: first.entryCount,
          via: first.via,
          ...(uniqueBroken.length > 0 ? { brokenSources: uniqueBroken } : {}),
          ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
        },
      };
    }

    if (uniqueBroken.length > 0) {
      const capNote =
        omittedLinkTargets.length > 0
          ? `; ${omittedLinkTargets.length} additional link target(s) omitted by the ${MAX_LINK_TARGETS}-target cap`
          : '';
      return {
        status: 'fail',
        message: `Invalid API catalog (${uniqueBroken[0].url}: ${uniqueBroken[0].reason}${capNote})`,
        details: {
          brokenSources: uniqueBroken,
          ...(apiSignals.length > 0 ? { apiSignals } : {}),
          ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
        },
      };
    }

    if (apiSignals.length > 0) {
      return {
        status: 'fail',
        message: `HTTP API signals detected (${apiSignals[0]}), but no /.well-known/api-catalog was published`,
        details: { apiSignals },
      };
    }

    return {
      status: 'na',
      message: 'No API catalog published and no HTTP API signals detected',
    };
  });
}

// ---------------------------------------------------------------------------
// 4. well-known.oauth-protected-resource
// ---------------------------------------------------------------------------

interface ValidOauthSource {
  url: string;
  standard: 'rfc9728' | 'rfc8414';
  via: 'well-known' | 'www-authenticate';
  authorizationServers?: string[];
  diagnostics?: string[];
}

function validateOauthProtectedResource(
  data: Record<string, unknown>,
):
  | { ok: true; authorizationServers?: string[]; diagnostics?: string[] }
  | { ok: false; reason: string } {
  if (!isNonEmptyString(data.resource)) {
    return { ok: false, reason: 'missing required non-empty resource string (RFC 9728)' };
  }
  const diagnostics: string[] = [];
  let authorizationServers: string[] | undefined;

  if (data.authorization_servers !== undefined) {
    if (!Array.isArray(data.authorization_servers)) {
      diagnostics.push('authorization_servers is present but not an array');
    } else if (data.authorization_servers.length === 0) {
      diagnostics.push('authorization_servers is present but empty');
    } else {
      const validServers = data.authorization_servers.filter((s): s is string =>
        isNonEmptyString(s),
      );
      if (validServers.length !== data.authorization_servers.length) {
        diagnostics.push('authorization_servers contains non-string or empty entries');
      }
      if (validServers.length > 0) {
        authorizationServers = validServers;
      }
    }
  }

  return {
    ok: true,
    ...(authorizationServers ? { authorizationServers } : {}),
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

function validateOauthAuthorizationServer(
  data: Record<string, unknown>,
): { ok: true } | { ok: false; reason: string } {
  if (!isNonEmptyString(data.issuer)) {
    return { ok: false, reason: 'missing required non-empty issuer string (RFC 8414)' };
  }
  const hasEndpoint =
    isNonEmptyString(data.authorization_endpoint) ||
    isNonEmptyString(data.token_endpoint) ||
    isNonEmptyString(data.jwks_uri);
  if (!hasEndpoint) {
    return {
      ok: false,
      reason:
        'missing endpoint URL (requires authorization_endpoint, token_endpoint, or jwks_uri per RFC 8414)',
    };
  }
  return { ok: true };
}

async function runOauthProtectedResource(ctx: SiteCheckContext): Promise<CheckOutcome> {
  return memoizeInShared(
    ctx,
    'site:well-known:oauth-protected-resource',
    async (): Promise<CheckOutcome> => {
      const fetchCached = createFetchCache(ctx);
      const validSources: ValidOauthSource[] = [];
      const brokenSources: BrokenSource[] = [];

      // 1. /.well-known/oauth-protected-resource (RFC 9728)
      for (const url of wellKnownCandidates(ctx, ['/.well-known/oauth-protected-resource'])) {
        const entry = await fetchCached(url);
        if (entry.error || !entry.resp) continue;
        const resp = entry.resp;
        if (resp.status < 200 || resp.status >= 300) continue;
        const ct = resp.headers.get('content-type') ?? undefined;
        if (looksLikeHtml(resp.body, ct)) continue;

        const parsed = parseJsonObject(resp);
        if (!parsed.ok) {
          brokenSources.push({ url: resp.url || url, reason: parsed.reason });
          continue;
        }
        const validated = validateOauthProtectedResource(parsed.data);
        if (!validated.ok) {
          brokenSources.push({ url: resp.url || url, reason: validated.reason });
          continue;
        }
        validSources.push({
          url: resp.url || url,
          standard: 'rfc9728',
          via: 'well-known',
          authorizationServers: validated.authorizationServers,
          diagnostics: validated.diagnostics,
        });
        break;
      }

      // 2. /.well-known/oauth-authorization-server (RFC 8414)
      for (const url of wellKnownCandidates(ctx, ['/.well-known/oauth-authorization-server'])) {
        const entry = await fetchCached(url);
        if (entry.error || !entry.resp) continue;
        const resp = entry.resp;
        if (resp.status < 200 || resp.status >= 300) continue;
        const ct = resp.headers.get('content-type') ?? undefined;
        if (looksLikeHtml(resp.body, ct)) continue;

        const parsed = parseJsonObject(resp);
        if (!parsed.ok) {
          brokenSources.push({ url: resp.url || url, reason: parsed.reason });
          continue;
        }
        const validated = validateOauthAuthorizationServer(parsed.data);
        if (!validated.ok) {
          brokenSources.push({ url: resp.url || url, reason: validated.reason });
          continue;
        }
        validSources.push({
          url: resp.url || url,
          standard: 'rfc8414',
          via: 'well-known',
        });
        break;
      }

      // 3. resource_metadata URIs from observed HTTP 401 WWW-Authenticate headers
      const challenges = getSignals(ctx)?.oauthChallenges ?? [];
      const advertisedUrls: string[] = [];
      const omittedLinkTargets: string[] = [];
      const seenAdvertised = new Set<string>();
      for (const challenge of challenges) {
        for (const bad of challenge.invalidResourceMetadata ?? []) {
          brokenSources.push({
            url: bad,
            reason: `invalid resource_metadata URI in WWW-Authenticate header on ${challenge.pageUrl}`,
          });
        }
        for (const href of challenge.resourceMetadataUrls) {
          if (seenAdvertised.has(href)) continue;
          seenAdvertised.add(href);
          if (advertisedUrls.length < MAX_LINK_TARGETS) {
            advertisedUrls.push(href);
          } else {
            omittedLinkTargets.push(href);
          }
        }
      }

      for (const href of advertisedUrls) {
        if (!isSafeLinkTarget(href, ctx.baseUrl)) {
          brokenSources.push({
            url: href,
            reason: 'disallowed private or non-http(s) resource_metadata URL',
          });
          continue;
        }
        const entry = await fetchCached(href);
        if (entry.error || !entry.resp) {
          brokenSources.push({ url: href, reason: entry.error ?? 'request failed' });
          continue;
        }
        const resp = entry.resp;
        if (resp.status < 200 || resp.status >= 300) {
          brokenSources.push({ url: resp.url || href, reason: `HTTP ${resp.status}` });
          continue;
        }
        const ct = resp.headers.get('content-type') ?? undefined;
        if (looksLikeHtml(resp.body, ct)) {
          brokenSources.push({
            url: resp.url || href,
            reason: 'returned HTML instead of RFC 9728 JSON metadata',
          });
          continue;
        }
        const parsed = parseJsonObject(resp);
        if (!parsed.ok) {
          brokenSources.push({ url: resp.url || href, reason: parsed.reason });
          continue;
        }
        const validated = validateOauthProtectedResource(parsed.data);
        if (!validated.ok) {
          brokenSources.push({ url: resp.url || href, reason: validated.reason });
          continue;
        }
        validSources.push({
          url: resp.url || href,
          standard: 'rfc9728',
          via: 'www-authenticate',
          authorizationServers: validated.authorizationServers,
          diagnostics: validated.diagnostics,
        });
      }

      const uniqueBroken = dedupeBrokenSources(brokenSources);
      if (validSources.length > 0) {
        const first = validSources[0];
        const label =
          first.standard === 'rfc9728'
            ? 'RFC 9728 OAuth protected resource metadata'
            : 'RFC 8414 OAuth authorization server metadata';
        return {
          status: 'pass',
          message: `Found valid ${label} at ${first.url}`,
          details: {
            source: first.url,
            standard: first.standard,
            via: first.via,
            ...(first.authorizationServers
              ? { authorization_servers: first.authorizationServers }
              : {}),
            ...(first.diagnostics && first.diagnostics.length > 0
              ? { diagnostics: first.diagnostics }
              : {}),
            ...(uniqueBroken.length > 0 ? { brokenSources: uniqueBroken } : {}),
            ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
          },
        };
      }

      if (uniqueBroken.length > 0) {
        const capNote =
          omittedLinkTargets.length > 0
            ? `; ${omittedLinkTargets.length} additional resource_metadata target(s) omitted by the ${MAX_LINK_TARGETS}-target cap`
            : '';
        return {
          status: 'fail',
          message: `Invalid OAuth discovery metadata (${uniqueBroken[0].url}: ${uniqueBroken[0].reason}${capNote})`,
          details: {
            brokenSources: uniqueBroken,
            ...(challenges.length > 0
              ? { oauthChallenges: challenges.map((c) => c.pageUrl) }
              : {}),
            ...(omittedLinkTargets.length > 0 ? { omittedLinkTargets } : {}),
          },
        };
      }

      if (challenges.length > 0) {
        return {
          status: 'fail',
          message: `Observed HTTP 401 OAuth Bearer challenge on ${challenges[0].pageUrl}, but no valid RFC 9728 or RFC 8414 metadata was found`,
          details: { oauthChallenges: challenges.map((c) => c.pageUrl) },
        };
      }

      return {
        status: 'na',
        message: 'No OAuth discovery metadata published and no 401 Bearer challenge observed',
      };
    },
  );
}

// ---------------------------------------------------------------------------
// 5. well-known.agent-card
// ---------------------------------------------------------------------------

function validateAgentCard(
  data: Record<string, unknown>,
): { ok: true; agentName: string } | { ok: false; reason: string } {
  if (!isNonEmptyString(data.name)) {
    return { ok: false, reason: 'missing non-empty name' };
  }
  if (!isNonEmptyString(data.description)) {
    return { ok: false, reason: 'missing non-empty description' };
  }
  if (!isNonEmptyString(data.version)) {
    return { ok: false, reason: 'missing non-empty version' };
  }
  if (!Array.isArray(data.skills)) {
    return { ok: false, reason: 'missing skills array' };
  }

  const hasSupportedInterfaces =
    Array.isArray(data.supportedInterfaces) && data.supportedInterfaces.length > 0;
  const hasUrl = isNonEmptyString(data.url);
  const hasCapabilities = isPlainObject(data.capabilities);

  if (!hasSupportedInterfaces && !hasUrl && !hasCapabilities) {
    return {
      ok: false,
      reason: 'missing endpoint or capability field (supportedInterfaces, url, or capabilities)',
    };
  }

  return { ok: true, agentName: data.name.trim() };
}

async function runAgentCard(ctx: SiteCheckContext): Promise<CheckOutcome> {
  return memoizeInShared(ctx, 'site:well-known:agent-card', async (): Promise<CheckOutcome> => {
    const fetchCached = createFetchCache(ctx);
    const canonicalBroken: BrokenSource[] = [];

    // 1. Canonical path: /.well-known/agent-card.json
    for (const url of wellKnownCandidates(ctx, ['/.well-known/agent-card.json'])) {
      const entry = await fetchCached(url);
      if (entry.error || !entry.resp) continue;
      const resp = entry.resp;
      if (resp.status < 200 || resp.status >= 300) continue;
      const ct = resp.headers.get('content-type') ?? undefined;
      if (looksLikeHtml(resp.body, ct)) continue;

      const parsed = parseJsonObject(resp);
      if (!parsed.ok) {
        canonicalBroken.push({ url: resp.url || url, reason: parsed.reason });
        continue;
      }
      const validated = validateAgentCard(parsed.data);
      if (!validated.ok) {
        canonicalBroken.push({ url: resp.url || url, reason: validated.reason });
        continue;
      }
      return {
        status: 'pass',
        message: `Found valid A2A Agent Card (${validated.agentName}) at ${resp.url || url}`,
        details: {
          source: resp.url || url,
          agentName: validated.agentName,
          ...(canonicalBroken.length > 0 ? { brokenSources: canonicalBroken } : {}),
        },
      };
    }

    // Per spec: only fall back to legacy /.well-known/agent.json if canonical is
    // absent or soft-200 HTML (not if canonical returned malformed non-HTML 2xx).
    if (canonicalBroken.length > 0) {
      return {
        status: 'fail',
        message: `Invalid A2A Agent Card (${canonicalBroken[0].url}: ${canonicalBroken[0].reason})`,
        details: { brokenSources: canonicalBroken },
      };
    }

    // 2. Legacy path: /.well-known/agent.json
    const legacyBroken: BrokenSource[] = [];
    for (const url of wellKnownCandidates(ctx, ['/.well-known/agent.json'])) {
      const entry = await fetchCached(url);
      if (entry.error || !entry.resp) continue;
      const resp = entry.resp;
      if (resp.status < 200 || resp.status >= 300) continue;
      const ct = resp.headers.get('content-type') ?? undefined;
      if (looksLikeHtml(resp.body, ct)) continue;

      const parsed = parseJsonObject(resp);
      if (!parsed.ok) {
        legacyBroken.push({ url: resp.url || url, reason: parsed.reason });
        continue;
      }
      const validated = validateAgentCard(parsed.data);
      if (!validated.ok) {
        legacyBroken.push({ url: resp.url || url, reason: validated.reason });
        continue;
      }
      return {
        status: 'warn',
        message: `Found valid A2A Agent Card (${validated.agentName}) at legacy ${resp.url || url}; move it to /.well-known/agent-card.json`,
        details: {
          source: resp.url || url,
          agentName: validated.agentName,
          legacy: true,
          ...(legacyBroken.length > 0 ? { brokenSources: legacyBroken } : {}),
        },
      };
    }

    if (legacyBroken.length > 0) {
      return {
        status: 'fail',
        message: `Invalid A2A Agent Card at legacy path (${legacyBroken[0].url}: ${legacyBroken[0].reason})`,
        details: { brokenSources: legacyBroken },
      };
    }

    return {
      status: 'na',
      message: 'No A2A Agent Card published at /.well-known/agent-card.json or /.well-known/agent.json',
    };
  });
}

// ---------------------------------------------------------------------------
// Check specs
// ---------------------------------------------------------------------------

export const wellKnownAgentSkills: SiteCheckSpec = {
  id: 'well-known.agent-skills',
  scope: 'site',
  name: 'Agent skills manifest or link is published',
  group: 'Capabilities',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      phase: 'after-pages',
      description:
        'Pass if /.well-known/agent-skills/index.json returns a valid Agent Skills index JSON object, or if an HTTP Link header or HTML <link> element with rel="agent-skills", rel="skill", or an agentskills.io extension relation URI resolves to a valid skills index JSON or non-empty markdown skill document (recording any broken secondary sources in details); fail only when no valid source exists.',
      run: async (ctx) => runAgentSkills(ctx as SiteCheckContext),
    },
  },
};

export const wellKnownMcp: SiteCheckSpec = {
  id: 'well-known.mcp',
  scope: 'site',
  name: 'MCP Server Card is valid when published',
  group: 'Capabilities',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      phase: 'after-pages',
      description:
        'Pass if any of /.well-known/mcp/server-card.json, /.well-known/mcp.json, /.well-known/mcp, or an advertised rel="mcp-server-card" or rel="mcp" link returns a valid MCP Server Card JSON object (recording any broken secondary sources in details); fail when no valid source exists and a non-HTML 2xx response or advertised link target fails validation; N/A when absent and not advertised.',
      run: async (ctx) => runMcp(ctx as SiteCheckContext),
    },
  },
};

export const wellKnownApiCatalog: SiteCheckSpec = {
  id: 'well-known.api-catalog',
  scope: 'site',
  name: 'RFC 9727 API Catalog is published for API sites',
  group: 'Capabilities',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      phase: 'after-pages',
      description:
        'Pass if /.well-known/api-catalog or a rel="api-catalog" link returns a valid RFC 9727 Linkset JSON document served as application/linkset+json or application/json (recording any broken secondary sources in details); warn if the only valid Linkset JSON is served with an unexpected Content-Type; fail when no valid source exists and a candidate is malformed, a rel="api-catalog" target is broken, or strict HTTP-API signals are present; N/A when absent on non-API sites.',
      run: async (ctx) => runApiCatalog(ctx as SiteCheckContext),
    },
  },
};

export const wellKnownOauthProtectedResource: SiteCheckSpec = {
  id: 'well-known.oauth-protected-resource',
  scope: 'site',
  name: 'OAuth discovery metadata (RFC 9728 / RFC 8414) is valid',
  group: 'Capabilities',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      phase: 'after-pages',
      description:
        'Pass if any of /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server, or a WWW-Authenticate resource_metadata URI returns valid RFC 9728 or RFC 8414 JSON metadata (recording any broken secondary sources in details); fail when no valid source exists and either a non-HTML 2xx response is invalid or an HTTP 401 Bearer challenge was observed; N/A when absent and no OAuth challenge was observed.',
      run: async (ctx) => runOauthProtectedResource(ctx as SiteCheckContext),
    },
  },
};

export const wellKnownAgentCard: SiteCheckSpec = {
  id: 'well-known.agent-card',
  scope: 'site',
  name: 'A2A Agent Card is valid when published',
  group: 'Capabilities',
  implementations: {
    '1.0.0': {
      version: '1.0.0',
      phase: 'before-pages',
      description:
        'Pass if /.well-known/agent-card.json returns a valid A2A Agent Card JSON object; warn if /.well-known/agent-card.json is absent and legacy /.well-known/agent.json is valid; fail when no valid card exists and a non-HTML 2xx response at /.well-known/agent-card.json or fallback /.well-known/agent.json is malformed or missing required fields; N/A when both paths are absent or return soft-200 HTML.',
      run: async (ctx) => runAgentCard(ctx as SiteCheckContext),
    },
  },
};

registerCheck(wellKnownAgentSkills);
registerCheck(wellKnownMcp);
registerCheck(wellKnownApiCatalog);
registerCheck(wellKnownOauthProtectedResource);
registerCheck(wellKnownAgentCard);

export type { CapabilityLink };
