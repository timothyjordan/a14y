export const CONTENT_USAGE_VALUE = 'train-ai=y, ai-use=y, search=y';

export interface WorkerRedirectConfig {
  permanentRedirects: Record<string, string>;
  draftScorecardVersion?: string;
}

const DEFAULT_REDIRECT_CONFIG: WorkerRedirectConfig = {
  permanentRedirects: {},
};

const PRODUCTION_ORIGIN = 'https://a14y.dev';
const PRODUCTION_HOST = 'a14y.dev';
const WWW_HOST = 'www.a14y.dev';
const MARKDOWN_CONTENT_TYPE = 'text/markdown; charset=utf-8';
const MARKDOWN_MEDIA_TYPES = new Set(['text/markdown', 'text/x-markdown']);

/**
 * File extensions on non-trailing-slash paths that are standalone static
 * assets rather than HTML page routes, so we skip an unnecessary mirror
 * lookup when a client sends `Accept: text/markdown` for them.
 */
const NON_PAGE_ASSET_RE =
  /\.(?:html?|xml|txt|json|css|m?js|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|zip|map|webmanifest)$/i;

/**
 * Match a `-draft` scorecard markdown mirror path (overview, changes, or
 * check detail) so retired draft pointer stubs can resolve their canonical
 * `Link` header to the shipped stable release when one exists in `ASSETS`.
 */
const DRAFT_SCORECARD_MD_RE = /^\/scorecards\/([^/]+)-draft((?:\/[^/]+)*)\.md$/;

/** RFC 9110 section 12.4.2 quality value: 0(.000)? through 1(.000)?. */
const QVALUE_RE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * Return true when an RFC 9110 `Accept` header explicitly prefers
 * `text/markdown` or `text/x-markdown` over `text/html`.
 *
 * Wildcard ranges are ignored unless markdown is explicitly listed with
 * `q > 0`, so browsers sending `text/html, *\/*` or `*\/*` always receive
 * HTML. When markdown is explicitly listed with `q > 0`, markdown wins if
 * `q_markdown >= q_html` (with `q_html = 0` when `text/html` is absent).
 */
export function prefersMarkdown(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;

  let markdownQ = 0;
  let htmlQ = 0;

  for (const rawRange of acceptHeader.split(',')) {
    const trimmed = rawRange.trim();
    if (!trimmed) continue;

    const segments = trimmed.split(';');
    const mediaType = segments[0]?.trim().toLowerCase() ?? '';
    if (!mediaType) continue;

    const isMarkdown = MARKDOWN_MEDIA_TYPES.has(mediaType);
    const isHtml = mediaType === 'text/html';
    if (!isMarkdown && !isHtml) continue;

    let q = 1;
    let validQ = true;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== 'q') continue;
      const rawVal = param.slice(eqIdx + 1).trim();
      if (!QVALUE_RE.test(rawVal)) {
        validQ = false;
        break;
      }
      q = Number(rawVal);
      break;
    }

    if (!validQ) continue;
    if (isMarkdown) {
      if (q > markdownQ) markdownQ = q;
    } else if (isHtml) {
      if (q > htmlQ) htmlQ = q;
    }
  }

  return markdownQ > 0 && markdownQ >= htmlQ;
}

/**
 * Resolve the canonical origin for `Link: <...>; rel="canonical"` headers.
 * Production uses `https://a14y.dev`; staging (`*.workers.dev`) and local
 * dev (`localhost` / `127.0.0.1`) keep their own origin so audits against
 * staging match the audited host.
 */
export function canonicalOriginFor(url: URL): string {
  return url.hostname === PRODUCTION_HOST ? PRODUCTION_ORIGIN : url.origin;
}

/**
 * Standalone markdown discovery artifacts that do not mirror an HTML page
 * and must not receive a synthetic HTML canonical `Link` header.
 */
export function isStandaloneMarkdownPath(pathname: string): boolean {
  return (
    pathname === '/AGENTS.md' ||
    pathname === '/sitemap.md' ||
    pathname.startsWith('/.well-known/')
  );
}

/**
 * Map a markdown mirror path back to its canonical HTML page path.
 * `/index.md` maps to `/`; `/foo/bar.md` maps to `/foo/bar/`.
 */
export function canonicalPathForMarkdown(pathname: string): string {
  if (pathname === '/index.md') return '/';
  const withoutExt = pathname.slice(0, -'.md'.length);
  return `${withoutExt}/`;
}

/**
 * Map an HTML page pathname to its static `.md` mirror pathname, or null
 * when the request is already for a `.md` file or a non-page static asset.
 */
export function mirrorPathFor(pathname: string): string | null {
  if (pathname === '/' || pathname === '') return '/index.md';
  if (pathname.endsWith('/')) {
    const clean = pathname.replace(/\/+$/, '');
    return clean === '' ? '/index.md' : `${clean}.md`;
  }
  if (pathname.endsWith('.md')) return null;
  if (NON_PAGE_ASSET_RE.test(pathname)) return null;
  return `${pathname}.md`;
}

/**
 * Append a header name to `Vary` without duplicating existing entries
 * (case-insensitive).
 */
export function appendVary(headers: Headers, value: string): void {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('vary', value);
    return;
  }
  const parts = existing
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const lowerValue = value.toLowerCase();
  if (parts.some((part) => part.toLowerCase() === lowerValue)) {
    return;
  }
  headers.set('vary', [...parts, value].join(', '));
}

export function safePathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return rawUrl;
  }
}

/**
 * Resolve temporary 302 targets for `/scorecards/draft` alias URLs (HTML and
 * `.md` forms) to the active concrete draft scorecard version in one hop.
 */
export function resolveDraftAliasRedirect(
  pathname: string,
  draftScorecardVersion: string | undefined,
): string | null {
  if (!draftScorecardVersion) return null;

  if (pathname === '/scorecards/draft.md') {
    return `/scorecards/${draftScorecardVersion}.md`;
  }
  if (pathname.startsWith('/scorecards/draft/') && pathname.endsWith('.md')) {
    const collapsed = pathname
      .slice('/scorecards/draft/'.length)
      .replace(/\/+/g, '/')
      .replace(/^\/+/, '');
    if (!collapsed || collapsed === '.md' || collapsed.endsWith('/.md')) {
      return null;
    }
    return `/scorecards/${draftScorecardVersion}/${collapsed}`;
  }

  if (pathname === '/scorecards/draft' || pathname === '/scorecards/draft/') {
    return `/scorecards/${draftScorecardVersion}/`;
  }
  if (pathname.startsWith('/scorecards/draft/')) {
    const cleanTail = pathname
      .slice('/scorecards/draft/'.length)
      .replace(/\/+/g, '/')
      .replace(/^\/+|\/+$/g, '');
    if (!cleanTail) {
      return `/scorecards/${draftScorecardVersion}/`;
    }
    return `/scorecards/${draftScorecardVersion}/${cleanTail}/`;
  }

  return null;
}

/**
 * Resolve permanent 301 targets from a trailing-slashed redirect map, matching
 * incoming paths both with and without trailing slashes in a single hop.
 */
export function resolvePermanentRedirect(
  pathname: string,
  permanentRedirects: Record<string, string>,
): string | null {
  const normalized =
    pathname === '/' ? '/' : `${pathname.replace(/\/+$/, '')}/`;
  if (!Object.prototype.hasOwnProperty.call(permanentRedirects, normalized)) {
    return null;
  }
  const target = permanentRedirects[normalized];
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//')) {
    return null;
  }
  return target;
}

async function resolveCanonicalPath(
  mirrorPathname: string,
  url: URL,
  env: Env,
): Promise<string> {
  const draftMatch = DRAFT_SCORECARD_MD_RE.exec(mirrorPathname);
  if (draftMatch) {
    const [, version, rest] = draftMatch;
    const stableMirrorPath = `/scorecards/${version}${rest}.md`;
    const probe = await env.ASSETS.fetch(
      new Request(new URL(stableMirrorPath, url.origin).toString(), { method: 'HEAD' }),
    );
    const probeCt = (probe.headers.get('content-type') ?? '').toLowerCase();
    await probe.body?.cancel();
    if (probe.status === 200 && !probeCt.includes('text/html')) {
      return canonicalPathForMarkdown(stableMirrorPath);
    }
  }
  return canonicalPathForMarkdown(mirrorPathname);
}

async function buildMarkdownResponse(
  source: Response,
  url: URL,
  env: Env,
  mirrorPathname: string,
  method: string,
  options: { negotiated: boolean; includeCanonical: boolean },
): Promise<Response> {
  const headers = new Headers(source.headers);
  if (source.status === 200) {
    headers.set('content-type', MARKDOWN_CONTENT_TYPE);
  }
  if (options.negotiated) {
    appendVary(headers, 'Accept');
  }
  if (options.includeCanonical) {
    const canonicalPath = await resolveCanonicalPath(mirrorPathname, url, env);
    const canonicalUrl = `${canonicalOriginFor(url)}${canonicalPath}`;
    headers.set('link', `<${canonicalUrl}>; rel="canonical"`);
  }
  headers.set('content-usage', CONTENT_USAGE_VALUE);

  if (source.status === 304 || method === 'HEAD') {
    await source.body?.cancel();
    return new Response(null, {
      status: source.status,
      statusText: source.statusText,
      headers,
    });
  }

  return new Response(source.body, {
    status: source.status,
    statusText: source.statusText,
    headers,
  });
}

export async function handleWorkerRequest(
  request: Request,
  env: Env,
  config: WorkerRedirectConfig = DEFAULT_REDIRECT_CONFIG,
): Promise<Response> {
  const url = new URL(request.url);

  if (url.hostname === WWW_HOST) {
    const target = new URL(url.toString());
    target.protocol = 'https:';
    target.hostname = PRODUCTION_HOST;
    target.port = '';
    target.pathname = `/${target.pathname.replace(/^\/+/, '')}`;
    return Response.redirect(target.toString(), 301);
  }

  const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';
  if (!isGetOrHead) {
    return env.ASSETS.fetch(request);
  }

  const draftRedirectTarget = resolveDraftAliasRedirect(
    url.pathname,
    config.draftScorecardVersion,
  );
  if (draftRedirectTarget) {
    return Response.redirect(
      `${canonicalOriginFor(url)}${draftRedirectTarget}${url.search}`,
      302,
    );
  }

  if (url.pathname.endsWith('.md')) {
    const assetResponse = await env.ASSETS.fetch(request);
    const contentType = (assetResponse.headers.get('content-type') ?? '').toLowerCase();
    if (
      (assetResponse.status === 200 && !contentType.includes('text/html')) ||
      assetResponse.status === 304
    ) {
      return buildMarkdownResponse(assetResponse, url, env, url.pathname, request.method, {
        negotiated: false,
        includeCanonical: !isStandaloneMarkdownPath(url.pathname),
      });
    }
    return assetResponse;
  }

  const permanentRedirectTarget = resolvePermanentRedirect(
    url.pathname,
    config.permanentRedirects,
  );
  if (permanentRedirectTarget) {
    return Response.redirect(
      `${canonicalOriginFor(url)}${permanentRedirectTarget}${url.search}`,
      301,
    );
  }

  if (prefersMarkdown(request.headers.get('accept'))) {
    const mirrorPath = mirrorPathFor(url.pathname);
    if (mirrorPath) {
      const mirrorUrl = new URL(mirrorPath, url.origin);
      const mirrorRequest = new Request(mirrorUrl.toString(), {
        method: request.method,
        headers: request.headers,
      });
      const mirrorResponse = await env.ASSETS.fetch(mirrorRequest);
      const mirrorContentType = (
        mirrorResponse.headers.get('content-type') ?? ''
      ).toLowerCase();

      if (
        (mirrorResponse.status === 200 && !mirrorContentType.includes('text/html')) ||
        mirrorResponse.status === 304
      ) {
        return buildMarkdownResponse(mirrorResponse, url, env, mirrorPath, request.method, {
          negotiated: true,
          includeCanonical: true,
        });
      }

      await mirrorResponse.body?.cancel();
    }
  }

  const assetResponse = await env.ASSETS.fetch(request);
  const contentType = (assetResponse.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.startsWith('text/html')) {
    const headers = new Headers(assetResponse.headers);
    if (!contentType.includes('charset=')) {
      headers.set('content-type', 'text/html; charset=utf-8');
    }
    appendVary(headers, 'Accept');
    headers.set('content-usage', CONTENT_USAGE_VALUE);

    if (request.method === 'HEAD') {
      await assetResponse.body?.cancel();
      return new Response(null, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers,
      });
    }

    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  }

  return assetResponse;
}
