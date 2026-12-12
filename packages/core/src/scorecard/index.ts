import type {
  CheckContext,
  CheckOutcome,
  ResolvedCheck,
  ResolvedScorecard,
  ScorecardManifest,
  ScoringMethodology,
} from './types';
import { getCheck } from './registry';
import { SCORECARD_0_2_0 } from './v0_2';
import { SCORECARD_0_3_0 } from './v0_3';
import { SCORECARD_DRAFT } from './draft';
// Side-effect import: every check file registers itself with the registry
// as it loads. Must come after the `./registry` import so registerCheck
// has been initialised by the time the check files reference it.
import './_imports';

/**
 * Every scorecard version that has ever shipped, plus the in-progress
 * draft, keyed by semver. New scorecards are appended here as they are
 * released; the draft entry is rewritten in place each time it is cut.
 */
export const SCORECARDS: Record<string, ScorecardManifest> = {
  '0.2.0': SCORECARD_0_2_0,
  '0.3.0': SCORECARD_0_3_0,
  [SCORECARD_DRAFT.version]: SCORECARD_DRAFT,
};

/** Latest published (frozen) scorecard. Does not include the draft. */
export const LATEST_SCORECARD = '0.3.0';

/**
 * Version identifier of the current draft scorecard (e.g. `0.4.0-draft`).
 * Resolves to the same manifest as the literal `'draft'` alias accepted
 * by `getScorecard()`.
 */
export const DRAFT_SCORECARD_VERSION = SCORECARD_DRAFT.version;

/** True if the given scorecard version string is a draft (semver pre-release `-draft`). */
export function isDraftScorecardVersion(version: string): boolean {
  return version.endsWith('-draft');
}

/**
 * Every scoring methodology the runner knows how to dispatch on. Updated when
 * a new variant lands in `score/compute.ts`. Resolver uses this list to reject
 * manifests that pin an unknown methodology rather than silently scoring zero.
 */
const KNOWN_SCORING_METHODOLOGIES: readonly ScoringMethodology[] = [
  'flat-pool-v1',
  'per-check-mean-v1',
] as const;

function resolveScoringMethodology(manifest: ScorecardManifest): ScoringMethodology {
  const declared = manifest.scoringMethodology ?? 'flat-pool-v1';
  if (!KNOWN_SCORING_METHODOLOGIES.includes(declared)) {
    throw new Error(
      `Scorecard ${manifest.version} declares unknown scoringMethodology "${declared}". ` +
        `Known methodologies: ${KNOWN_SCORING_METHODOLOGIES.join(', ')}.`,
    );
  }
  return declared;
}

/**
 * Resolve `'draft'` (alias) and `'latest'` (alias) to concrete version
 * strings. Any other input is returned unchanged so explicit version
 * strings still hit the registry directly.
 */
export function resolveScorecardSelector(selector: string): string {
  if (selector === 'draft') return DRAFT_SCORECARD_VERSION;
  if (selector === 'latest') return LATEST_SCORECARD;
  return selector;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(version: string): ParsedSemver | null {
  const m = version.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

/**
 * Compare two SemVer 2.0.0 version strings numerically by major, minor,
 * patch, and prerelease precedence (so `0.2.0 < 0.3.0 < 0.10.0` and
 * `0.3.0-alpha.1 < 0.3.0`). Falls back to `localeCompare` for non-semver strings.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export function listScorecards(): ScorecardManifest[] {
  // Sort published scorecards by semver, then push drafts to the
  // end so consumers that iterate this list see stable rows first.
  const all = Object.values(SCORECARDS).slice().sort((a, b) => compareSemver(a.version, b.version));
  const published = all.filter((c) => !isDraftScorecardVersion(c.version));
  const drafts = all.filter((c) => isDraftScorecardVersion(c.version));
  return [...published, ...drafts];
}

/**
 * Look up and resolve a scorecard manifest into a runnable form. Throws a
 * loud, descriptive error if the manifest references any check id or
 * implementation version that isn't in the registry, so frozen scorecards
 * cannot silently drift.
 *
 * Accepts the literal aliases `'draft'` (current draft) and `'latest'`
 * (latest published) in addition to explicit version strings.
 */
export function getScorecard(version: string = LATEST_SCORECARD): ResolvedScorecard {
  const resolvedVersion = resolveScorecardSelector(version);
  const manifest = SCORECARDS[resolvedVersion];
  if (!manifest) {
    const known = Object.keys(SCORECARDS).join(', ') || '(none)';
    throw new Error(
      `Unknown scorecard version "${version}". Known versions: ${known}`,
    );
  }

  const siteChecks: ResolvedCheck[] = [];
  const pageChecks: ResolvedCheck[] = [];

  for (const [id, implVersion] of Object.entries(manifest.checks)) {
    const spec = getCheck(id);
    if (!spec) {
      throw new Error(
        `Scorecard ${manifest.version} references unknown check id "${id}". ` +
          `Make sure the check file is implemented and registered in scorecard/_imports.ts.`,
      );
    }
    const impl = spec.implementations[implVersion];
    if (!impl) {
      const available = Object.keys(spec.implementations).join(', ') || '(none)';
      throw new Error(
        `Scorecard ${manifest.version} pins check "${id}" to implementation ` +
          `version "${implVersion}", but only these implementations exist: ${available}`,
      );
    }

    const resolved: ResolvedCheck = {
      id: spec.id,
      scope: spec.scope,
      name: spec.name,
      group: spec.group,
      implementationVersion: impl.version,
      description: impl.description,
      phase: spec.scope === 'site' ? impl.phase : undefined,
      run: impl.run as (ctx: CheckContext) => Promise<CheckOutcome>,
    };

    if (spec.scope === 'site') siteChecks.push(resolved);
    else pageChecks.push(resolved);
  }

  return {
    version: manifest.version,
    releasedAt: manifest.releasedAt,
    description: manifest.description,
    scoringMethodology: resolveScoringMethodology(manifest),
    siteChecks,
    pageChecks,
  };
}

export * from './types';
export {
  loadDraftChanges,
  type DraftChange,
  type DraftChangeKind,
  type DraftChangesFile,
  type DraftCheckChange,
  type DraftMethodologyChange,
} from './draft-changes';
