import type { FetchedPage } from '../../fetch/types';

/**
 * Shared-map key populated by `runSite.ts` after page processing completes
 * (in both single-page and site modes). Consumed by the `after-pages`
 * capability discoverability checks in `wellKnownCapabilities.ts`.
 */
export const CAPABILITY_SIGNALS_KEY = 'pages:capability-signals';

/**
 * Strict HTTP-API URL pathname regex from the TJ-2237 spec.
 * Deliberately excludes bare `/reference/` and unscoped `/endpoints/` or
 * `/graphql/` guide slugs so framework documentation sites stay N/A.
 */
export const STRICT_API_PATH_RE =
  /\/(swagger|openapi|rest-api|api\/v\d+|api\/(?:endpoints?|graphql))(?:\/|$)/i;

const OPENAPI_FILENAME_RE =
  /(?:^|\/)[^/]*(?:openapi|swagger)[^/]*\.(?:json|ya?ml)$/i;
const OPENAPI_SEGMENT_RE = /(?:^|\/)(?:openapi|swagger)(?:\/|$)/i;
const OPENAPI_MEDIA_TYPE_RE =
  /^application\/(?:openapi|vnd\.oai\.openapi|swagger)(?:\+|$)/i;

const MAX_LINK_HEADER_ENTRIES = 200;
const MAX_STORED_LINKS = 100;
const MAX_STORED_OAUTH_CHALLENGES = 50;
const MAX_STORED_API_SIGNALS = 50;

const CAPABILITY_REL_TOKENS = new Set([
  'agent-skills',
  'skill',
  'mcp-server-card',
  'mcp',
  'api-catalog',
]);

export interface CapabilityLink {
  /** Resolved absolute http(s) URL string. */
  href: string;
  /** Lowercased relation tokens declared on this link. */
  rels: string[];
  /** Optional lowercased media type (without parameters). */
  type?: string;
  /** Whether the link came from an HTTP Link header or an HTML <link> tag. */
  source: 'link-header' | 'html-link';
  /** Page URL where the link was observed (lexicographically smallest if seen on multiple pages). */
  pageUrl: string;
}

export interface OAuthChallengeSignal {
  /** Page URL that returned HTTP 401 with an OAuth Bearer or resource_metadata challenge. */
  pageUrl: string;
  /** Resolved resource_metadata URLs (may include invalid/unsafe raw strings flagged during validation). */
  resourceMetadataUrls: string[];
  /** Whether any malformed or non-http(s) resource_metadata value was advertised. */
  invalidResourceMetadata?: string[];
}

export interface CapabilitySignals {
  links: CapabilityLink[];
  oauthChallenges: OAuthChallengeSignal[];
  apiSignals: string[];
}

export interface ParsedLinkEntry {
  href: string;
  rels: string[];
  type?: string;
}

export interface ParsedWwwAuthenticate {
  isBearer: boolean;
  resourceMetadataUrls: string[];
  invalidResourceMetadata: string[];
}

/**
 * Check whether a lowercased link relation token is an extension relation URI
 * hosted on `agentskills.io` (or a subdomain of `agentskills.io`).
 */
export function isAgentSkillsExtensionRel(rel: string): boolean {
  if (!rel.startsWith('http://') && !rel.startsWith('https://')) return false;
  try {
    const u = new URL(rel);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'agentskills.io' || host.endsWith('.agentskills.io');
  } catch {
    return false;
  }
}

export function isCapabilityRel(rel: string): boolean {
  return CAPABILITY_REL_TOKENS.has(rel) || isAgentSkillsExtensionRel(rel);
}

/**
 * Extract the lowercased MIME essence from a Content-Type or link `type`
 * header/attribute (everything before `;`, trimmed).
 */
export function mediaTypeEssence(raw?: string): string {
  if (!raw) return '';
  const semi = raw.indexOf(';');
  return (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
}

export function isOpenApiMediaType(raw?: string): boolean {
  const essence = mediaTypeEssence(raw);
  return essence.length > 0 && OPENAPI_MEDIA_TYPE_RE.test(essence);
}

/**
 * True when an `<a href>` or `<link href>` points to an explicit OpenAPI or
 * Swagger description file or path segment. Excludes bare `schema.json` links
 * so framework JSON Schema configs do not trigger API applicability.
 */
export function isExplicitOpenApiUrl(rawHref: string, baseUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawHref, baseUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const pathname = u.pathname;
  return OPENAPI_FILENAME_RE.test(pathname) || OPENAPI_SEGMENT_RE.test(pathname);
}

/**
 * Linear-time RFC 8288 HTTP `Link` header parser.
 *
 * Handles multiple comma-separated link values, commas/semicolons inside
 * `<...>` URI references and `"..."` quoted parameter values, escaped quotes,
 * and unquoted parameter tokens without regex backtracking.
 */
export function parseLinkHeader(header: string, baseUrl: string): ParsedLinkEntry[] {
  const entries: ParsedLinkEntry[] = [];
  const len = header.length;
  let i = 0;

  const skipWs = () => {
    while (i < len && (header[i] === ' ' || header[i] === '\t' || header[i] === '\r' || header[i] === '\n')) {
      i++;
    }
  };

  while (i < len && entries.length < MAX_LINK_HEADER_ENTRIES) {
    skipWs();
    if (i >= len) break;
    if (header[i] === ',') {
      i++;
      continue;
    }
    if (header[i] !== '<') {
      // Skip malformed entry up to next comma outside quotes.
      let inQuotes = false;
      while (i < len) {
        const ch = header[i];
        if (inQuotes) {
          if (ch === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (ch === '"') inQuotes = false;
        } else if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Read URI-Reference inside `<...>`.
    const uriStart = ++i;
    const uriEnd = header.indexOf('>', uriStart);
    if (uriEnd === -1) break;
    const rawHref = header.slice(uriStart, uriEnd).trim();
    i = uriEnd + 1;

    let firstRel: string | undefined;
    let linkType: string | undefined;

    // Parse `; param=value` pairs until `,` or end of header.
    while (i < len) {
      skipWs();
      if (i >= len) break;
      if (header[i] === ',') {
        i++;
        break;
      }
      if (header[i] !== ';') {
        // Unexpected char; advance until next `;` or `,`.
        while (i < len && header[i] !== ';' && header[i] !== ',') i++;
        continue;
      }
      i++; // consume ';'
      skipWs();

      const nameStart = i;
      while (i < len && header[i] !== '=' && header[i] !== ';' && header[i] !== ',') {
        i++;
      }
      const paramName = header.slice(nameStart, i).trim().toLowerCase();
      if (i >= len || header[i] !== '=') {
        continue;
      }
      i++; // consume '='
      skipWs();

      let paramValue = '';
      if (i < len && header[i] === '"') {
        i++; // consume opening '"'
        let buf = '';
        while (i < len) {
          const ch = header[i];
          if (ch === '\\' && i + 1 < len) {
            buf += header[i + 1];
            i += 2;
            continue;
          }
          if (ch === '"') {
            i++;
            break;
          }
          buf += ch;
          i++;
        }
        paramValue = buf;
      } else {
        const valStart = i;
        while (i < len && header[i] !== ';' && header[i] !== ',') {
          i++;
        }
        paramValue = header.slice(valStart, i).trim();
      }

      if (paramName === 'rel' && firstRel === undefined) {
        firstRel = paramValue;
      } else if (paramName === 'type' && linkType === undefined) {
        linkType = mediaTypeEssence(paramValue);
      }
    }

    if (!rawHref || !firstRel) continue;
    const rels = firstRel
      .split(/\s+/)
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean);
    if (rels.length === 0) continue;

    let resolved: URL;
    try {
      resolved = new URL(rawHref, baseUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;

    entries.push({
      href: resolved.toString(),
      rels,
      ...(linkType ? { type: linkType } : {}),
    });
  }

  return entries;
}

function isHttpTokenChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) // a-z
  ) {
    return true;
  }
  return "!#$%&'*+-.^_`|~".includes(ch);
}

/**
 * Linear-time RFC 9110 / RFC 9728 `WWW-Authenticate` header parser.
 *
 * Detects the `Bearer` auth scheme (without false-triggering on quoted values
 * like `Basic realm="Bearer"`) and extracts any `resource_metadata` parameter
 * values per RFC 9728 Section 5.1.
 */
export function parseWwwAuthenticateHeader(
  header: string,
  baseUrl: string,
): ParsedWwwAuthenticate {
  let isBearer = false;
  const resourceMetadataUrls: string[] = [];
  const invalidResourceMetadata: string[] = [];
  const seenUrls = new Set<string>();

  const len = header.length;
  let i = 0;
  let prevWasScheme = false;

  const skipWs = () => {
    while (i < len && (header[i] === ' ' || header[i] === '\t' || header[i] === '\r' || header[i] === '\n')) {
      i++;
    }
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    if (header[i] === ',') {
      i++;
      prevWasScheme = false;
      continue;
    }

    const tokStart = i;
    while (i < len && isHttpTokenChar(header[i])) {
      i++;
    }
    if (i === tokStart) {
      // Skip unexpected character to guarantee forward progress.
      i++;
      prevWasScheme = false;
      continue;
    }
    const token = header.slice(tokStart, i);
    skipWs();

    if (i < len && header[i] === '=') {
      // auth-param: key=value
      prevWasScheme = false;
      i++; // consume '='
      skipWs();

      let val = '';
      if (i < len && header[i] === '"') {
        i++;
        let buf = '';
        while (i < len) {
          const ch = header[i];
          if (ch === '\\' && i + 1 < len) {
            buf += header[i + 1];
            i += 2;
            continue;
          }
          if (ch === '"') {
            i++;
            break;
          }
          buf += ch;
          i++;
        }
        val = buf;
      } else {
        const valStart = i;
        while (i < len && header[i] !== ',' && header[i] !== ' ' && header[i] !== '\t') {
          i++;
        }
        val = header.slice(valStart, i);
      }

      if (token.toLowerCase() === 'resource_metadata') {
        const trimmed = val.trim();
        if (!trimmed) {
          invalidResourceMetadata.push('(empty)');
        } else {
          try {
            const u = new URL(trimmed, baseUrl);
            if (u.protocol === 'http:' || u.protocol === 'https:') {
              const href = u.toString();
              if (!seenUrls.has(href)) {
                seenUrls.add(href);
                resourceMetadataUrls.push(href);
              }
            } else {
              invalidResourceMetadata.push(trimmed);
            }
          } catch {
            invalidResourceMetadata.push(trimmed);
          }
        }
      }
    } else if (!prevWasScheme) {
      // auth-scheme
      prevWasScheme = true;
      if (token.toLowerCase() === 'bearer') {
        isBearer = true;
      }
    } else {
      // token68 (or trailing non-param token after scheme)
      prevWasScheme = false;
    }
  }

  return { isBearer, resourceMetadataUrls, invalidResourceMetadata };
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  // IPv6 literal (URL.hostname preserves brackets for IPv6)
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1);
    if (
      inner === '::1' ||
      inner === '::' ||
      inner.startsWith('::ffff:') ||
      inner.startsWith('fe80:') ||
      inner.startsWith('fe9') ||
      inner.startsWith('fea') ||
      inner.startsWith('feb') ||
      inner.startsWith('fc') ||
      inner.startsWith('fd')
    ) {
      return true;
    }
    return false;
  }

  // IPv4 literal (Node WHATWG URL normalizes decimal/octal/hex IPv4 into dotted-quad)
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC 6598
  }

  return false;
}

/**
 * Defense-in-depth URL safety check for advertised link targets (`Link`,
 * `<link>`, and `WWW-Authenticate` `resource_metadata`).
 *
 * Allows any same-origin `http(s)` URL (including localhost audits) and any
 * public cross-origin `http(s)` URL, while blocking cross-origin requests to
 * loopback, link-local, or private network literals to prevent SSRF.
 */
export function isSafeLinkTarget(targetUrl: string, baseUrl: string): boolean {
  let target: URL;
  let base: URL;
  try {
    target = new URL(targetUrl);
    base = new URL(baseUrl);
  } catch {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return false;
  }
  if (target.origin === base.origin) {
    return true;
  }
  return !isPrivateOrLocalHostname(target.hostname);
}

export interface CapabilitySignalsAccumulator {
  linksByKey: Map<string, CapabilityLink>;
  oauthByPage: Map<string, OAuthChallengeSignal>;
  apiSignals: Set<string>;
}

export function createCapabilitySignalsAccumulator(): CapabilitySignalsAccumulator {
  return {
    linksByKey: new Map(),
    oauthByPage: new Map(),
    apiSignals: new Set(),
  };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareCapabilityLinks(a: CapabilityLink, b: CapabilityLink): number {
  if (a.pageUrl !== b.pageUrl) return compareStrings(a.pageUrl, b.pageUrl);
  if (a.source !== b.source) return compareStrings(a.source, b.source);
  if (a.href !== b.href) return compareStrings(a.href, b.href);
  const relA = a.rels.join(' ');
  const relB = b.rels.join(' ');
  if (relA !== relB) return compareStrings(relA, relB);
  return compareStrings(a.type ?? '', b.type ?? '');
}

function addCapabilityLink(
  acc: CapabilitySignalsAccumulator,
  link: CapabilityLink,
): void {
  const sortedRels = [...new Set(link.rels)].sort(compareStrings);
  const normalized: CapabilityLink = { ...link, rels: sortedRels };
  const key = `${normalized.source}\0${normalized.href}\0${sortedRels.join(' ')}\0${normalized.type ?? ''}`;
  const existing = acc.linksByKey.get(key);
  if (existing) {
    if (compareStrings(normalized.pageUrl, existing.pageUrl) < 0) {
      existing.pageUrl = normalized.pageUrl;
    }
    return;
  }
  if (acc.linksByKey.size < MAX_STORED_LINKS) {
    acc.linksByKey.set(key, normalized);
    return;
  }
  // Keep the MAX_STORED_LINKS lexicographically smallest entries so concurrent
  // page completion order never changes which links survive the cap.
  let maxKey: string | undefined;
  let maxLink: CapabilityLink | undefined;
  for (const [k, v] of acc.linksByKey) {
    if (!maxLink || compareCapabilityLinks(v, maxLink) > 0) {
      maxKey = k;
      maxLink = v;
    }
  }
  if (maxKey !== undefined && maxLink && compareCapabilityLinks(normalized, maxLink) < 0) {
    acc.linksByKey.delete(maxKey);
    acc.linksByKey.set(key, normalized);
  }
}

function addApiSignal(acc: CapabilitySignalsAccumulator, signal: string): void {
  if (acc.apiSignals.has(signal)) return;
  if (acc.apiSignals.size < MAX_STORED_API_SIGNALS) {
    acc.apiSignals.add(signal);
    return;
  }
  // Keep the MAX_STORED_API_SIGNALS lexicographically smallest signals so the
  // capped set is deterministic regardless of concurrent crawl order.
  let maxSignal: string | undefined;
  for (const existing of acc.apiSignals) {
    if (maxSignal === undefined || compareStrings(existing, maxSignal) > 0) {
      maxSignal = existing;
    }
  }
  if (maxSignal !== undefined && compareStrings(signal, maxSignal) < 0) {
    acc.apiSignals.delete(maxSignal);
    acc.apiSignals.add(signal);
  }
}

function addOauthChallenge(
  acc: CapabilitySignalsAccumulator,
  pageUrl: string,
  resourceMetadataUrls: string[],
  invalidResourceMetadata: string[],
): void {
  const existing = acc.oauthByPage.get(pageUrl);
  if (existing) {
    const urlSet = new Set([...existing.resourceMetadataUrls, ...resourceMetadataUrls]);
    existing.resourceMetadataUrls = [...urlSet].sort(compareStrings);
    if (invalidResourceMetadata.length > 0) {
      const invSet = new Set([
        ...(existing.invalidResourceMetadata ?? []),
        ...invalidResourceMetadata,
      ]);
      existing.invalidResourceMetadata = [...invSet].sort(compareStrings);
    }
    return;
  }

  const nextEntry: OAuthChallengeSignal = {
    pageUrl,
    resourceMetadataUrls: [...resourceMetadataUrls].sort(compareStrings),
    ...(invalidResourceMetadata.length > 0
      ? { invalidResourceMetadata: [...invalidResourceMetadata].sort(compareStrings) }
      : {}),
  };

  if (acc.oauthByPage.size < MAX_STORED_OAUTH_CHALLENGES) {
    acc.oauthByPage.set(pageUrl, nextEntry);
    return;
  }
  let maxPage: string | undefined;
  for (const key of acc.oauthByPage.keys()) {
    if (maxPage === undefined || compareStrings(key, maxPage) > 0) {
      maxPage = key;
    }
  }
  if (maxPage !== undefined && compareStrings(pageUrl, maxPage) < 0) {
    acc.oauthByPage.delete(maxPage);
    acc.oauthByPage.set(pageUrl, nextEntry);
  }
}

/**
 * Inspect a single fetched page while `page.$` is still live and record all
 * capability discovery signals (RFC 8288 Link headers, HTML `<link>` tags,
 * HTTP 401 OAuth Bearer challenges, and strict HTTP-API signals).
 *
 * Called for every fetched page in both single-page and site modes.
 */
export function recordPageCapabilitySignals(
  page: FetchedPage,
  acc: CapabilitySignalsAccumulator,
): void {
  const pageUrl = page.url || page.originalUrl;

  // 1. Check page hostnames and URL pathnames for strict HTTP-API signals.
  for (const rawUrl of [page.originalUrl, page.url]) {
    if (!rawUrl) continue;
    try {
      const u = new URL(rawUrl);
      if (u.hostname.toLowerCase().startsWith('api.')) {
        addApiSignal(acc, `host:${u.hostname.toLowerCase()}`);
      }
      if (STRICT_API_PATH_RE.test(u.pathname)) {
        addApiSignal(acc, `path:${u.pathname}`);
      }
    } catch {
      // Ignore malformed page URL.
    }
  }

  // 2. Check HTTP 401 + WWW-Authenticate Bearer / resource_metadata challenges.
  if (page.status === 401) {
    const wwwAuth = page.headers.get('www-authenticate');
    if (wwwAuth) {
      const parsed = parseWwwAuthenticateHeader(wwwAuth, pageUrl);
      if (
        parsed.isBearer ||
        parsed.resourceMetadataUrls.length > 0 ||
        parsed.invalidResourceMetadata.length > 0
      ) {
        addOauthChallenge(
          acc,
          pageUrl,
          parsed.resourceMetadataUrls,
          parsed.invalidResourceMetadata,
        );
      }
    }
  }

  // 3. Parse HTTP `Link` response headers (RFC 8288).
  const linkHeader = page.headers.get('link');
  if (linkHeader) {
    for (const entry of parseLinkHeader(linkHeader, pageUrl)) {
      if (entry.rels.some(isCapabilityRel)) {
        addCapabilityLink(acc, {
          href: entry.href,
          rels: entry.rels,
          type: entry.type,
          source: 'link-header',
          pageUrl,
        });
      }
      if (
        entry.rels.includes('service-desc') ||
        entry.rels.includes('api-catalog')
      ) {
        addApiSignal(acc, `link-rel:${entry.rels.includes('api-catalog') ? 'api-catalog' : 'service-desc'}`);
      } else if (isOpenApiMediaType(entry.type) || isExplicitOpenApiUrl(entry.href, pageUrl)) {
        addApiSignal(acc, `openapi-link:${entry.href}`);
      }
    }
  }

  // 4. Inspect HTML `<link>` and `<a>` elements for capability links and OpenAPI descriptions.
  const ct = (page.headers.get('content-type') ?? '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml')) {
    const linkEls = page.$('link[href]').toArray();
    for (const el of linkEls) {
      const node = page.$(el);
      const rawHref = (node.attr('href') ?? '').trim();
      if (!rawHref) continue;
      const rawRel = (node.attr('rel') ?? '').trim();
      const rawType = mediaTypeEssence(node.attr('type'));
      const rels = rawRel
        .split(/\s+/)
        .map((r) => r.trim().toLowerCase())
        .filter(Boolean);

      let resolved: URL;
      try {
        resolved = new URL(rawHref, pageUrl);
      } catch {
        continue;
      }
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      const href = resolved.toString();

      if (rels.some(isCapabilityRel)) {
        addCapabilityLink(acc, {
          href,
          rels,
          ...(rawType ? { type: rawType } : {}),
          source: 'html-link',
          pageUrl,
        });
      }
      if (rels.includes('service-desc') || rels.includes('api-catalog')) {
        addApiSignal(acc, `link-rel:${rels.includes('api-catalog') ? 'api-catalog' : 'service-desc'}`);
      } else if (isOpenApiMediaType(rawType) || isExplicitOpenApiUrl(href, pageUrl)) {
        addApiSignal(acc, `openapi-link:${href}`);
      }
    }

    const anchorEls = page.$('a[href]').toArray();
    for (const el of anchorEls) {
      const node = page.$(el);
      const rawHref = (node.attr('href') ?? '').trim();
      if (!rawHref) continue;
      const rawType = mediaTypeEssence(node.attr('type'));
      if (isOpenApiMediaType(rawType) || isExplicitOpenApiUrl(rawHref, pageUrl)) {
        let label = rawHref;
        try {
          label = new URL(rawHref, pageUrl).toString();
        } catch {
          // Keep rawHref when type matched.
        }
        addApiSignal(acc, `openapi-link:${label}`);
      }
    }
  }
}

/**
 * Produce a deterministically sorted snapshot from the accumulator so
 * concurrent page processing never introduces ordering nondeterminism.
 */
export function finalizeCapabilitySignals(
  acc: CapabilitySignalsAccumulator,
): CapabilitySignals {
  const links = [...acc.linksByKey.values()].sort(compareCapabilityLinks);
  const oauthChallenges = [...acc.oauthByPage.values()].sort((a, b) =>
    compareStrings(a.pageUrl, b.pageUrl),
  );
  const apiSignals = [...acc.apiSignals].sort(compareStrings);
  return { links, oauthChallenges, apiSignals };
}
