// Build-time helper that resolves the latest Chrome-extension release
// from GitHub. The /chrome-extension/ page renders its download CTA
// from this metadata, so docs need to be re-deployed after every
// extension release for the link to update — that's wired up via
// deploy-docs.yml's `workflow_run` trigger on the Release workflow.
//
// We deliberately avoid reading packages/apps/extension/package.json
// directly: between the release-please PR landing and the publish
// workflow finishing, package.json is one version ahead of what's
// actually downloadable, and we'd link to a 404. Querying the
// Releases API as the source of truth means the page only ever
// advertises an asset that genuinely exists.

const REPO = 'timothyjordan/a14y';
const TAG_PREFIX = 'extension-v';
const MAX_PAGES = 10;

interface GitHubAsset {
  name: string;
  size: number;
  browser_download_url: string;
}

interface GitHubRelease {
  tag_name: string;
  html_url: string;
  published_at: string | null;
  created_at: string | null;
  draft: boolean;
  prerelease: boolean;
  assets: GitHubAsset[];
}

export interface ExtensionAsset {
  name: string;
  size: number;
  url: string;
}

export interface ExtensionRelease {
  tag: string;
  version: string;
  publishedAt: string;
  htmlUrl: string;
  zipAsset: ExtensionAsset | null;
}

function findZipAsset(release: GitHubRelease): GitHubAsset | undefined {
  return (release.assets ?? []).find(
    (a) => typeof a?.name === 'string' && a.name.endsWith('.zip'),
  );
}

function parseNextLink(linkHeader: string | null | undefined): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>([^,]*)/);
    if (!match) continue;
    const [, rawUrl, params] = match;
    if (!/;\s*rel=["']?next["']?(?:\s*;|\s*$)/i.test(params)) continue;
    const candidate = rawUrl.trim();
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' && parsed.hostname === 'api.github.com') {
        return candidate;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function getLatestExtensionRelease(
  fetchImpl: typeof fetch = fetch,
): Promise<ExtensionRelease | null> {
  let nextUrl: string | null =
    `https://api.github.com/repos/${REPO}/releases?per_page=100`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  // Unauthenticated requests are limited to 60/hour per IP, which is
  // enough for the per-deploy build but not for a tight CI loop.
  // Actions provides GITHUB_TOKEN for free and lifts the cap to
  // 1000/hour; honor it whenever it's set.
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }

  const matchedReleases: GitHubRelease[] = [];

  for (let page = 0; page < MAX_PAGES && nextUrl; page++) {
    let response: Response;
    try {
      response = await fetchImpl(nextUrl, { headers });
    } catch (err) {
      console.warn(
        `[extension-release] fetch failed: ${(err as Error).message}`,
      );
      if (matchedReleases.length === 0) return null;
      break;
    }
    if (!response.ok) {
      console.warn(
        `[extension-release] GitHub responded ${response.status}; rendering fallback`,
      );
      if (matchedReleases.length === 0) return null;
      break;
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch (err) {
      console.warn(
        `[extension-release] invalid JSON: ${(err as Error).message}`,
      );
      if (matchedReleases.length === 0) return null;
      break;
    }
    if (!Array.isArray(data)) {
      if (matchedReleases.length === 0) return null;
      break;
    }

    const pageMatches = (data as GitHubRelease[])
      .filter(
        (r) => typeof r?.tag_name === 'string' && r.tag_name.startsWith(TAG_PREFIX),
      )
      .filter((r) => !r.draft && !r.prerelease);
    matchedReleases.push(...pageMatches);

    // Releases come back newest-first from GitHub; once we've seen an
    // extension release with a .zip asset, older pages can't beat it.
    if (pageMatches.some((r) => findZipAsset(r) !== undefined)) {
      break;
    }

    nextUrl = parseNextLink(response.headers?.get?.('link'));
  }

  if (matchedReleases.length === 0) return null;

  matchedReleases.sort((a, b) => timestamp(b) - timestamp(a));
  const withZip = matchedReleases.find((r) => findZipAsset(r) !== undefined);
  const latest = withZip ?? matchedReleases[0];
  const zip = findZipAsset(latest);

  return {
    tag: latest.tag_name,
    version: latest.tag_name.slice(TAG_PREFIX.length),
    publishedAt: latest.published_at ?? latest.created_at ?? '',
    htmlUrl: latest.html_url ?? `https://github.com/${REPO}/releases/tag/${latest.tag_name}`,
    zipAsset: zip
      ? { name: zip.name, size: zip.size, url: zip.browser_download_url }
      : null,
  };
}

function timestamp(release: GitHubRelease): number {
  const t = release.published_at ?? release.created_at ?? '';
  const n = Date.parse(t);
  return Number.isFinite(n) ? n : 0;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
