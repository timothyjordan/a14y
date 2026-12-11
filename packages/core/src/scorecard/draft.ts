import type { ScorecardManifest } from './types';
import { SCORECARD_0_2_0 } from './v0_2';

/**
 * Draft scorecard — the in-progress rubric the next published scorecard
 * will be cut from.
 *
 * Unlike the frozen `v0_*.ts` manifests, THIS FILE IS MUTABLE. It is the
 * only place where new check ids should be pinned, where existing pins
 * should be bumped to a new implementation version, or where deprecated
 * checks should be removed before the cut. Contributions to the scorecard
 * land here via PRs to `main`.
 *
 * On cut day, this file is copied to a frozen `v0_N.ts`, the `-draft`
 * suffix is dropped, and `draft.ts` is reseeded from the freshly cut
 * manifest with the next planned version. See RELEASING.md for the full
 * cut procedure.
 *
 * The version uses a semver pre-release identifier (`-draft`) so that:
 *   - it parses cleanly in any semver-aware tooling;
 *   - it sorts before the eventual stable release of the same number;
 *   - consumers can opt in explicitly via `--scorecard 0.3.0-draft` or the
 *     `'draft'` alias resolved by the registry.
 */
export const SCORECARD_DRAFT: ScorecardManifest = {
  version: '0.3.0-draft',
  releasedAt: 'unreleased',
  description:
    'Draft scorecard — subject to change before release. PRs adding or revising checks land here, then this manifest is frozen at cut time. See CONTRIBUTING.md.',
  // Pinned to per-check-mean-v1 for the v0.3.0 cut. See the
  // "Scoring methodology" section on /scorecards/ for the rationale.
  scoringMethodology: 'per-check-mean-v1',
  checks: {
    ...SCORECARD_0_2_0.checks,
    // Bumped to 1.1.0: the modified-date checks now require the value to
    // parse as the date format the upstream spec actually defines, not
    // just to be a non-empty string. See CONTRIBUTING.md "Updating an
    // existing check".
    'html.json-ld.date-modified': '1.1.0',
    'sitemap-xml.has-lastmod': '1.1.0',
    // Bumped to 1.1.0: the discovery-file existence checks now reject soft-200
    // HTML (SPA shells / styled 404s served with HTTP 200 at the file path), so
    // "exists" reflects a real file. The 50k bulk survey showed the 1.0.0
    // any-2xx behavior inflated these by ~24-30%. See CONTRIBUTING.md.
    'sitemap-md.exists': '1.1.0',
    'agents-md.exists': '1.1.0',
    'llms-txt.exists': '1.1.0',
    // Bumped to 1.1.0: companion checks for the three discovery files return
    // N/A on soft-200 HTML responses to stay consistent with the 1.1.0 *.exists
    // checks and avoid scoring SPA shells or styled 404s.
    'llms-txt.content-type': '1.1.0',
    'llms-txt.non-empty': '1.1.0',
    'llms-txt.md-extensions': '1.1.0',
    'sitemap-md.has-structure': '1.1.0',
    'agents-md.has-min-sections': '1.1.0',
    // Bumped to 1.1.0: robots.txt rules now apply to the scanned host even
    // when /robots.txt redirects to another host (apex -> www). 1.0.0 checked
    // apex URLs against a parser bound to the redirect target, which
    // robots-parser answers with "not my host" -- read as "disallowed", so
    // every bot and llms.txt looked blocked by any robots.txt at all.
    'robots-txt.allows-ai-bots': '1.1.0',
    'robots-txt.allows-llms-txt': '1.1.0',
    'markdown.navigation-stripped': '1.0.0',
    'markdown.size-reduction': '1.0.0',
    'markdown.valid-markdown': '1.0.0',
    // Agent-specific checks drawn from Google's AI optimization guide:
    // signals it endorses that Lighthouse does not already cover, sharpened
    // for agents that (unlike Googlebot) do not run JS or click through
    // consent walls. See the check pages under /scorecards/draft/checks/
    // for the rationale.
    'html.ssr-content': '1.0.0',
    'discovery.no-duplicate-content': '1.0.0',
    'http.no-interstitial': '1.0.0',
    // Discoverability: an agent can find your agent files in-page. Shipping
    // the files isn't enough; given a bare URL an agent crawls HTML and may
    // never probe for them, so a visible in-page "For agents" link is what
    // surfaces them. Site-wide, depth-aware (top-level pass, deeper-only warn).
    'discovery.in-page-link': '1.0.0',
    // Bot access control and AI content usage preferences (TJ-2236):
    // machine-readable Content-Signal / IETF AIPREF Content-Usage declarations
    // and explicit User-agent rules for named AI crawlers in robots.txt. Both
    // are policy-neutral. Spec PR: na-returning placeholders; detection ships
    // in the follow-up implementation PR.
    'bot-policy.content-signals': '1.0.0',
    'bot-policy.granular-ai-bot-rules': '1.0.0',
    // Capabilities: static /.well-known/ and RFC 8288 Link protocol discovery
    // checks using tiered applicability (TJ-2237). Legacy ai-plugin.json is
    // intentionally omitted. Spec PR: na-returning placeholders; detection
    // ships in the follow-up implementation PR (TJ-2239).
    'well-known.agent-skills': '1.0.0',
    'well-known.mcp': '1.0.0',
    'well-known.api-catalog': '1.0.0',
    'well-known.oauth-protected-resource': '1.0.0',
    'well-known.agent-card': '1.0.0',
  },
};
