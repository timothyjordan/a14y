/**
 * Build-time resolver that maps any canonical docs site route to a
 * deterministic `YYYY-MM-DD` modification date for `sitemap.xml` `<lastmod>`,
 * JSON-LD `dateModified`, visible "last updated" stamps, and markdown mirror
 * frontmatter.
 *
 * Uses a single cached `git log` pass per process (never shells out per route)
 * combined with direct content and data timestamps. Shared layout and style
 * files (`BaseLayout.astro`, `global.css`) are deliberately excluded so global
 * chrome edits do not falsely bump every page's modification date.
 *
 * Relative imports only (no `~/` alias, no `import.meta.glob`) because this
 * module is pulled in by `discovery-files.ts` via `astro.config.ts` before
 * Astro's tsconfig path aliases are active.
 */
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDraftChanges } from '@a14y/core';
import {
  getDraftScorecardVersion,
  isDraftScorecardVersion,
  listAllScorecards,
  listPublishedScorecards,
} from './scorecard-data';
import {
  compareScorecardVersions,
  getLatestAvailableScorecard,
  getResearchData,
  getResearchDataFor,
  listAvailableScorecards,
} from './research-data';
import {
  FEATURE_ABLATION_PUBLISHED,
  LLMS_TXT_LINKING_PUBLISHED,
  Q4_2026_TRENDS_PUBLISHED,
  STATE_OF_AGENT_READABILITY_PUBLISHED,
} from './research-meta';
import { listVersionedRunScorecards } from './site-run';
import { listSiteRoutes } from './site-routes';

const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/;
const HEADER_READ_BYTES = 2048;
const GIT_LOG_MAX_BUFFER = 64 * 1024 * 1024;

/** Matches `SLUG_TO_PATH` in `case-study-data.ts` without pulling in `import.meta.glob`. */
const CASE_STUDY_SLUG_TO_ROUTE_SEGMENT: Record<string, string> = {
  'agent-readiness-layer-2026-05-16': 'scorecard-evals',
};

const RESEARCH_ARTICLE_PUBLISHED: Record<string, string> = {
  'state-of-agent-readability': STATE_OF_AGENT_READABILITY_PUBLISHED,
  'per-feature-ablation': FEATURE_ABLATION_PUBLISHED,
  'llms-txt-linking': LLMS_TXT_LINKING_PUBLISHED,
  'q4-2026-trends': Q4_2026_TRENDS_PUBLISHED,
};

export interface LastmodResolverOptions {
  /**
   * Override the git commit date index (`repo-relative POSIX path -> YYYY-MM-DD`).
   * Pass `null` to simulate an environment without git metadata.
   */
  gitDates?: Map<string, string> | null;
  /** Override repository root directory. */
  repoRoot?: string;
  /** Override docs package root directory (`packages/apps/docs`). */
  docsRoot?: string;
  /** Override file mtime lookup (returns `YYYY-MM-DD` or `null`). */
  getFileMtimeDate?: (absPath: string) => string | null;
}

export interface LastmodResolver {
  getPageLastmod(routePath: string): string;
  getSkillLastmod(filePath: string): string;
  resolveRouteLastmodMap(routes?: string[]): Map<string, string>;
}

/**
 * Extract and validate a real calendar `YYYY-MM-DD` date from a date string
 * or ISO 8601 timestamp. Returns `null` for sentinels like `'unreleased'`,
 * malformed strings, or non-existent calendar dates like `'2026-02-30'`.
 */
export function toIsoDate(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const m = ISO_DATE_PREFIX.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * Return the latest valid `YYYY-MM-DD` date among all inputs, or `null` if
 * none of the inputs contain a valid date.
 */
export function maxIsoDate(dates: ReadonlyArray<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const raw of dates) {
    const iso = toIsoDate(raw);
    if (iso && (best === null || iso > best)) {
      best = iso;
    }
  }
  return best;
}

/**
 * Parse output of `git log --format="COMMIT %cs" --name-only` into a map from
 * repo-relative POSIX file path to its most recent commit date (`YYYY-MM-DD`).
 * Walks top to bottom so the first occurrence of each file wins.
 */
export function parseGitLogDates(stdout: string): Map<string, string> {
  const dates = new Map<string, string>();
  let currentDate: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.startsWith('COMMIT ')) {
      currentDate = toIsoDate(rawLine.slice('COMMIT '.length));
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || currentDate === null) continue;
    const normalized = trimmed.replace(/\\/g, '/');
    if (!dates.has(normalized)) {
      dates.set(normalized, currentDate);
    }
  }

  return dates;
}

function resolveDefaultDocsRoot(): string {
  const cwd = process.cwd();
  if (existsSync(path.join(cwd, 'src', 'pages'))) return cwd;
  const monorepoDocs = path.join(cwd, 'packages', 'apps', 'docs');
  if (existsSync(path.join(monorepoDocs, 'src', 'pages'))) return monorepoDocs;
  const fromModule = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  if (existsSync(path.join(fromModule, 'src', 'pages'))) return fromModule;
  return cwd;
}

function resolveDefaultRepoRoot(docsRoot: string): string {
  let dir = docsRoot;
  for (let i = 0; i < 8; i++) {
    // In a git worktree `.git` is a file rather than a directory; existsSync handles both.
    if (existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(docsRoot, '../../..');
}

function defaultGetFileMtimeDate(absPath: string): string | null {
  try {
    const stat = statSync(absPath);
    return toIsoDate(stat.mtime.toISOString());
  } catch {
    return null;
  }
}

function loadGitCommitDates(repoRoot: string, docsRelPrefix: string): Map<string, string> | null {
  try {
    const prefix = docsRelPrefix ? `${docsRelPrefix}/` : '';
    const pathspecs = [
      `${prefix}src/pages`,
      `${prefix}src/content`,
      `${prefix}src/data/case-studies`,
      `${prefix}src/data/press-cli-output.txt`,
      'packages/core/src/scorecard/draft.ts',
      'packages/core/src/scorecard/draft-changes.json',
      'skills',
    ];
    const stdout = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'log', '--format=COMMIT %cs', '--name-only', '--', ...pathspecs],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: GIT_LOG_MAX_BUFFER,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const parsed = parseGitLogDates(stdout);
    return parsed.size > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract a top-level JSON string field (such as `finishedAt` or `generatedAt`)
 * by reading only the leading 2 KB of the file, falling back to full
 * `JSON.parse` only if the key does not appear in the file header. Keeps scans
 * across 320+ multi-hundred-KB run files under ~40 ms total.
 */
function readJsonTimestampField(absPath: string, fieldName: string): string | null {
  if (!existsSync(absPath)) return null;
  try {
    const fd = openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(HEADER_READ_BYTES);
      const bytesRead = readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
      const head = buf.toString('utf8', 0, bytesRead);
      const re = new RegExp(`"${fieldName}"\\s*:\\s*"([^"]+)"`);
      const m = re.exec(head);
      if (m) return toIsoDate(m[1]);
    } finally {
      closeSync(fd);
    }
    const parsed = JSON.parse(readFileSync(absPath, 'utf8')) as Record<string, unknown>;
    return typeof parsed[fieldName] === 'string' ? toIsoDate(parsed[fieldName]) : null;
  } catch {
    return null;
  }
}

function normalizeRoutePath(routePath: string): string {
  let cleaned = routePath.split('#')[0]!.split('?')[0]!.trim();

  // Strip a non-root Astro BASE_URL prefix if present.
  const rawBase =
    typeof import.meta !== 'undefined' &&
    typeof (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL === 'string'
      ? (import.meta as { env?: { BASE_URL?: string } }).env!.BASE_URL!
      : '/';
  const base = rawBase.replace(/\/$/, '');
  if (base && base !== '/' && cleaned.startsWith(`${base}/`)) {
    cleaned = cleaned.slice(base.length);
  }

  if (!cleaned.startsWith('/')) cleaned = `/${cleaned}`;
  if (cleaned === '/' || cleaned === '/index' || cleaned === '/index.html') return '/';
  if (cleaned.endsWith('/index.html')) {
    cleaned = cleaned.slice(0, -'index.html'.length);
  } else if (cleaned.endsWith('.html')) {
    cleaned = `${cleaned.slice(0, -'.html'.length)}/`;
  }
  if (!cleaned.endsWith('/')) cleaned = `${cleaned}/`;
  return cleaned;
}

interface CaseStudyRecord {
  slug: string;
  routeSegment: string;
  publishedAt: string | null;
  relJsonPath: string;
}

export function createLastmodResolver(options: LastmodResolverOptions = {}): LastmodResolver {
  const docsRoot = options.docsRoot ?? resolveDefaultDocsRoot();
  const repoRoot = options.repoRoot ?? resolveDefaultRepoRoot(docsRoot);
  const getFileMtimeDate = options.getFileMtimeDate ?? defaultGetFileMtimeDate;
  const docsRelPrefix = path.relative(repoRoot, docsRoot).split(path.sep).join('/');
  const gitDates =
    options.gitDates !== undefined
      ? options.gitDates
      : loadGitCommitDates(repoRoot, docsRelPrefix);
  const toRepoRel = (docsRelative: string): string => {
    const clean = docsRelative.replace(/^\/+/, '').split(path.sep).join('/');
    return docsRelPrefix ? `${docsRelPrefix}/${clean}` : clean;
  };
  const absToRepoRel = (filePath: string): string => {
    const abs = path.isAbsolute(filePath) ? filePath : path.resolve(repoRoot, filePath);
    return path.relative(repoRoot, abs).split(path.sep).join('/');
  };

  const latestPublishedReleasedAt =
    maxIsoDate(listPublishedScorecards().map((c) => c.releasedAt)) ?? '2026-04-06';

  const routeCache = new Map<string, string>();
  const siteRunDateCache = new Map<string, string | null>();
  let bulkGeneratedAtCache: string | null | undefined;
  let caseStudiesCache: CaseStudyRecord[] | undefined;
  let scoringFilesByIdCache: Map<string, string> | undefined;
  let draftChangesMergedAtCache: string[] | undefined;

  function gitDateForRel(repoRelPath: string): string | null {
    if (gitDates === null) return null;
    return toIsoDate(gitDates.get(repoRelPath));
  }

  function mtimeForRel(repoRelPath: string): string | null {
    return getFileMtimeDate(path.join(repoRoot, repoRelPath));
  }

  /**
   * Combine canonical data timestamps and direct source file dependencies:
   * - When git history is available, take the max of data dates and git commit dates.
   * - When git history is unavailable, prefer canonical data dates so historical
   *   data timestamps are not overwritten by checkout/extraction mtimes.
   * - Fall back to source file mtimes only when no git or data date resolved,
   *   then finally to the latest published scorecard release date.
   */
  function combineDates(
    dataDates: ReadonlyArray<string | null | undefined>,
    repoRelFiles: ReadonlyArray<string>,
  ): string {
    if (gitDates !== null) {
      const gitFileDates = repoRelFiles.map((rel) => gitDateForRel(rel));
      const combined = maxIsoDate([...dataDates, ...gitFileDates]);
      if (combined) return combined;
    } else {
      const fromData = maxIsoDate(dataDates);
      if (fromData) return fromData;
    }

    const fromMtime = maxIsoDate(repoRelFiles.map((rel) => mtimeForRel(rel)));
    return fromMtime ?? latestPublishedReleasedAt;
  }

  function getDefaultBulkGeneratedAt(): string | null {
    if (bulkGeneratedAtCache !== undefined) return bulkGeneratedAtCache;
    const bulkDir = path.join(docsRoot, 'src', 'data', 'bulk');
    if (!existsSync(bulkDir)) {
      bulkGeneratedAtCache = null;
      return null;
    }
    let files: string[];
    try {
      files = readdirSync(bulkDir).filter((f) => f.endsWith('.json') && f !== 'latest.json');
    } catch {
      bulkGeneratedAtCache = null;
      return null;
    }
    const versions = files
      .map((f) => f.slice(0, -'.json'.length))
      .sort((a, b) => compareScorecardVersions(b, a));
    const defaultVersion = versions.find((v) => !v.includes('-')) ?? versions[0];
    if (!defaultVersion) {
      bulkGeneratedAtCache = null;
      return null;
    }
    bulkGeneratedAtCache = readJsonTimestampField(
      path.join(bulkDir, `${defaultVersion}.json`),
      'generatedAt',
    );
    return bulkGeneratedAtCache;
  }

  function getCaseStudies(): CaseStudyRecord[] {
    if (caseStudiesCache !== undefined) return caseStudiesCache;
    const dir = path.join(docsRoot, 'src', 'data', 'case-studies');
    const records: CaseStudyRecord[] = [];
    if (existsSync(dir)) {
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const jsonAbs = path.join(dir, entry.name, 'case-study.json');
          if (!existsSync(jsonAbs)) continue;
          const publishedAt = readJsonTimestampField(jsonAbs, 'publishedAt');
          const slug = entry.name;
          records.push({
            slug,
            routeSegment: CASE_STUDY_SLUG_TO_ROUTE_SEGMENT[slug] ?? slug,
            publishedAt,
            relJsonPath: toRepoRel(`src/data/case-studies/${slug}/case-study.json`),
          });
        }
      } catch {
        // Ignore unreadable directory and fall back gracefully.
      }
    }
    caseStudiesCache = records;
    return records;
  }

  function getScoringFilesById(): Map<string, string> {
    if (scoringFilesByIdCache !== undefined) return scoringFilesByIdCache;
    const dir = path.join(docsRoot, 'src', 'content', 'scoring');
    const map = new Map<string, string>();
    if (existsSync(dir)) {
      try {
        for (const name of readdirSync(dir)) {
          if (!name.endsWith('.md')) continue;
          const abs = path.join(dir, name);
          const rel = toRepoRel(`src/content/scoring/${name}`);
          const fileStem = name.slice(0, -'.md'.length);
          map.set(fileStem, rel);
          try {
            const raw = readFileSync(abs, 'utf8');
            const declared = /^id:\s*(.+)$/m.exec(raw)?.[1]?.trim();
            if (declared) map.set(declared, rel);
          } catch {
            // Keep filename-based mapping.
          }
        }
      } catch {
        // Ignore unreadable directory.
      }
    }
    scoringFilesByIdCache = map;
    return map;
  }

  function getDraftChangesMergedAtDates(): string[] {
    if (draftChangesMergedAtCache !== undefined) return draftChangesMergedAtCache;
    const dates: string[] = [];
    const draftChangesAbs = path.join(repoRoot, 'packages', 'core', 'src', 'scorecard', 'draft-changes.json');
    if (existsSync(draftChangesAbs)) {
      try {
        const parsed = JSON.parse(readFileSync(draftChangesAbs, 'utf8')) as {
          changes?: Array<{ mergedAt?: string; attribution?: { mergedAt?: string } }>;
        };
        for (const change of parsed.changes ?? []) {
          const merged = toIsoDate(change.mergedAt ?? change.attribution?.mergedAt);
          if (merged) dates.push(merged);
        }
        draftChangesMergedAtCache = dates;
        return dates;
      } catch {
        // Fall back to @a14y/core loader below.
      }
    }
    try {
      for (const change of loadDraftChanges().changes) {
        const merged = toIsoDate(change.mergedAt);
        if (merged) dates.push(merged);
      }
    } catch {
      // Ignore if core draft-changes cannot be loaded.
    }
    draftChangesMergedAtCache = dates;
    return dates;
  }

  function getDefaultSiteRunDate(slug: string): string | null {
    if (siteRunDateCache.has(slug)) return siteRunDateCache.get(slug)!;
    const leaderboardDir = path.join(docsRoot, 'src', 'data', 'leaderboard');
    const runsDir = path.join(docsRoot, 'src', 'data', 'runs');

    const candidates: string[] = [];
    const latest = getLatestAvailableScorecard();
    if (latest) {
      candidates.push(path.join(leaderboardDir, latest, 'runs', `${slug}.json`));
    }
    for (const version of listVersionedRunScorecards()) {
      if (version === latest) continue;
      candidates.push(path.join(leaderboardDir, version, 'runs', `${slug}.json`));
    }
    candidates.push(path.join(runsDir, `${slug}.json`));

    for (const candidate of candidates) {
      const finished = readJsonTimestampField(candidate, 'finishedAt');
      if (finished) {
        siteRunDateCache.set(slug, finished);
        return finished;
      }
    }

    // Fallback to leaderboard summary scannedAt if no run file exists for this slug.
    for (const version of listAvailableScorecards()) {
      const entry = getResearchDataFor(version).sites.find((s) => s.slug === slug);
      const scanned = toIsoDate(entry?.scannedAt);
      if (scanned) {
        siteRunDateCache.set(slug, scanned);
        return scanned;
      }
    }
    const legacyEntry = getResearchData().sites.find((s) => s.slug === slug);
    const legacyScanned = toIsoDate(legacyEntry?.scannedAt);
    siteRunDateCache.set(slug, legacyScanned);
    return legacyScanned;
  }

  function resolveScorecardVersionDate(version: string, includeChangesAttribution = false): string {
    const isDraft = version === 'draft' || isDraftScorecardVersion(version);
    if (isDraft) {
      const files = [
        'packages/core/src/scorecard/draft.ts',
        'packages/core/src/scorecard/draft-changes.json',
      ];
      const dataDates = includeChangesAttribution ? getDraftChangesMergedAtDates() : [];
      return combineDates(dataDates, files);
    }

    const card = listAllScorecards().find((c) => c.version === version);
    const released = toIsoDate(card?.releasedAt);
    return released ?? latestPublishedReleasedAt;
  }

  function staticAstroFilesForRoute(route: string): string[] {
    if (route === '/') return [toRepoRel('src/pages/index.astro')];
    const trimmed = route.replace(/^\/|\/$/g, '');
    const direct = toRepoRel(`src/pages/${trimmed}.astro`);
    const index = toRepoRel(`src/pages/${trimmed}/index.astro`);
    const existing: string[] = [];
    if (existsSync(path.join(repoRoot, direct))) existing.push(direct);
    if (existsSync(path.join(repoRoot, index))) existing.push(index);
    return existing.length > 0 ? existing : [direct, index];
  }

  function listResearchArticleSlugs(): string[] {
    const researchDir = path.join(docsRoot, 'src', 'pages', 'research');
    if (!existsSync(researchDir)) return [];
    const slugs: string[] = [];
    try {
      for (const entry of readdirSync(researchDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.astro') && entry.name !== 'index.astro') {
          const slug = entry.name.slice(0, -'.astro'.length);
          if (!slug.includes('[')) slugs.push(slug);
        } else if (entry.isDirectory() && !entry.name.includes('[')) {
          if (existsSync(path.join(researchDir, entry.name, 'index.astro'))) {
            slugs.push(entry.name);
          }
        }
      }
    } catch {
      // Ignore unreadable directory.
    }
    return slugs.sort();
  }

  function resolveNormalizedRoute(route: string): string {
    // 1. Landing page
    if (route === '/') {
      return combineDates(
        [latestPublishedReleasedAt, getDefaultBulkGeneratedAt()],
        [toRepoRel('src/pages/index.astro')],
      );
    }

    // 2. Leaderboard index
    if (route === '/leaderboard/') {
      const dataDates: Array<string | null> = [getResearchData().generatedAt];
      for (const version of listAvailableScorecards()) {
        dataDates.push(getResearchDataFor(version).generatedAt);
      }
      return combineDates(dataDates, [toRepoRel('src/pages/leaderboard.astro')]);
    }

    // 3. Per-site leaderboard page: /leaderboard/<slug>/
    const leaderboardMatch = /^\/leaderboard\/([^/]+)\/$/.exec(route);
    if (leaderboardMatch) {
      return getDefaultSiteRunDate(leaderboardMatch[1]!) ?? latestPublishedReleasedAt;
    }

    // 4. Scoring methodology index: /scorecards/scoring/
    if (route === '/scorecards/scoring/') {
      const files = [
        toRepoRel('src/pages/scorecards/scoring/index.astro'),
        ...new Set(getScoringFilesById().values()),
      ];
      return combineDates([], files);
    }

    // 5. Scoring methodology detail: /scorecards/scoring/<id>/
    const scoringMatch = /^\/scorecards\/scoring\/([^/]+)\/$/.exec(route);
    if (scoringMatch) {
      const id = scoringMatch[1]!;
      const rel = getScoringFilesById().get(id) ?? toRepoRel(`src/content/scoring/${id}.md`);
      return combineDates([], [rel]);
    }

    // 6. Scorecards index: /scorecards/
    if (route === '/scorecards/') {
      return combineDates(
        [latestPublishedReleasedAt],
        [
          toRepoRel('src/pages/scorecards/index.astro'),
          toRepoRel('src/content/pages/scorecards-intro.md'),
          toRepoRel('src/content/pages/scorecards-tail.md'),
        ],
      );
    }

    // 7. Scorecard check detail: /scorecards/<version>/checks/<id>/
    const checkMatch = /^\/scorecards\/([^/]+)\/checks\/([^/]+)\/$/.exec(route);
    if (checkMatch) {
      const [, rawVersion, checkId] = checkMatch;
      const version = rawVersion === 'draft' ? getDraftScorecardVersion() : rawVersion!;
      const checkRel = toRepoRel(`src/content/checks/${checkId}.md`);
      const gitCheckDate = gitDateForRel(checkRel);
      if (gitCheckDate) return gitCheckDate;
      // Fallback: manifest release/draft date (per spec).
      return resolveScorecardVersionDate(version, false);
    }

    // 8. Scorecard changes page: /scorecards/<version>/changes/
    const changesMatch = /^\/scorecards\/([^/]+)\/changes\/$/.exec(route);
    if (changesMatch) {
      return resolveScorecardVersionDate(changesMatch[1]!, true);
    }

    // 9. Scorecard overview page: /scorecards/<version>/
    const scorecardMatch = /^\/scorecards\/([^/]+)\/$/.exec(route);
    if (scorecardMatch) {
      return resolveScorecardVersionDate(scorecardMatch[1]!, false);
    }

    // 10. Research index: /research/
    if (route === '/research/') {
      const articleDates = listResearchArticleSlugs().map((slug) =>
        getPageLastmod(`/research/${slug}/`),
      );
      return combineDates(articleDates, [toRepoRel('src/pages/research/index.astro')]);
    }

    // 11. Research web bulk page: /research/web/
    if (route === '/research/web/') {
      return combineDates(
        [getDefaultBulkGeneratedAt()],
        [toRepoRel('src/pages/research/web.astro')],
      );
    }

    // 12. Research article / case study pages: /research/<slug>/
    const researchMatch = /^\/research\/([^/]+)\/$/.exec(route);
    if (researchMatch) {
      const slug = researchMatch[1]!;
      const pageFiles = staticAstroFilesForRoute(route);
      const caseStudy = getCaseStudies().find(
        (cs) => cs.routeSegment === slug || cs.slug === slug,
      );
      if (caseStudy) {
        return combineDates([caseStudy.publishedAt], [...pageFiles, caseStudy.relJsonPath]);
      }
      const fixedPublished = RESEARCH_ARTICLE_PUBLISHED[slug] ?? null;
      return combineDates([fixedPublished], pageFiles);
    }

    // 13. Content-backed static pages
    if (route === '/glossary/') {
      return combineDates(
        [],
        [toRepoRel('src/pages/glossary.astro'), toRepoRel('src/content/pages/glossary.md')],
      );
    }

    if (route === '/privacy/') {
      return combineDates(
        [],
        [
          toRepoRel('src/pages/privacy.astro'),
          toRepoRel('src/content/pages/privacy-intro.md'),
          toRepoRel('src/content/pages/privacy-tail.md'),
        ],
      );
    }

    if (route === '/release-notes/') {
      return combineDates(
        [],
        [
          toRepoRel('src/pages/release-notes.astro'),
          toRepoRel('src/content/pages/release-notes.md'),
        ],
      );
    }

    if (route === '/press/') {
      return combineDates(
        [getResearchData().generatedAt],
        [
          toRepoRel('src/pages/press.astro'),
          toRepoRel('src/content/pages/press-product-onepager.md'),
          toRepoRel('src/data/press-cli-output.txt'),
        ],
      );
    }

    if (route === '/spec/') {
      return combineDates([latestPublishedReleasedAt], [toRepoRel('src/pages/spec.astro')]);
    }

    if (route === '/badge/') {
      return combineDates([], [toRepoRel('src/pages/badge.astro')]);
    }

    if (route === '/badge/how-to-embed/') {
      return combineDates([], [toRepoRel('src/pages/badge/how-to-embed.astro')]);
    }

    if (route === '/chrome-extension/') {
      return combineDates([], [toRepoRel('src/pages/chrome-extension.astro')]);
    }

    // 14. Any future static page `src/pages/<p>.astro` or `src/pages/<p>/index.astro`
    return combineDates([], staticAstroFilesForRoute(route));
  }

  function getPageLastmod(routePath: string): string {
    const normalized = normalizeRoutePath(routePath);
    const cached = routeCache.get(normalized);
    if (cached) return cached;
    const resolved = resolveNormalizedRoute(normalized);
    routeCache.set(normalized, resolved);
    return resolved;
  }

  function getSkillLastmod(filePath: string): string {
    const rel = absToRepoRel(filePath);
    return combineDates([], [rel]);
  }

  function resolveRouteLastmodMap(routes: string[] = listSiteRoutes()): Map<string, string> {
    const map = new Map<string, string>();
    for (const route of routes) {
      map.set(route, getPageLastmod(route));
    }
    return map;
  }

  return {
    getPageLastmod,
    getSkillLastmod,
    resolveRouteLastmodMap,
  };
}

let defaultResolver: LastmodResolver | null = null;

function getDefaultResolver(): LastmodResolver {
  if (!defaultResolver) {
    defaultResolver = createLastmodResolver();
  }
  return defaultResolver;
}

/** Resolve the deterministic `YYYY-MM-DD` modification date for any docs route. */
export function getPageLastmod(routePath: string): string {
  return getDefaultResolver().getPageLastmod(routePath);
}

/** Resolve the deterministic `YYYY-MM-DD` modification date for an agent skill file. */
export function getSkillLastmod(filePath: string): string {
  return getDefaultResolver().getSkillLastmod(filePath);
}

/** Resolve a `Map<route, YYYY-MM-DD>` for all canonical site routes (or a custom route list). */
export function resolveRouteLastmodMap(routes?: string[]): Map<string, string> {
  return getDefaultResolver().resolveRouteLastmodMap(routes);
}
