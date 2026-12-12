import type { ScorecardManifest } from './types';

/**
 * Scorecard v0.3.0: second public release.
 *
 * THIS FILE IS FROZEN. Once shipped it is never edited. To change the
 * scorecard, edit `draft.ts` and cut the next `v0_N.ts` when ready.
 *
 * Each entry pins a stable check id to a single implementation version.
 * The resolver in `./index.ts` will throw a loud error if any id or version
 * here is missing from the registry, so a frozen scorecard can never
 * silently drift if a check file is renamed or deleted.
 */
export const SCORECARD_0_3_0: ScorecardManifest = {
  version: '0.3.0',
  releasedAt: '2026-12-11',
  description:
    'Scorecard v0.3.0 adopts per-check-mean-v1 scoring and pins 52 checks across discoverability, parsing, comprehension, bot access policies, and well-known capability discovery.',
  scoringMethodology: 'per-check-mean-v1',
  checks: {
    // --- site-level (23) ---
    'llms-txt.exists': '1.1.0',
    'llms-txt.content-type': '1.1.0',
    'llms-txt.non-empty': '1.1.0',
    'llms-txt.md-extensions': '1.1.0',
    'robots-txt.exists': '1.0.0',
    'robots-txt.allows-ai-bots': '1.1.0',
    'robots-txt.allows-llms-txt': '1.1.0',
    'sitemap-xml.exists': '1.0.0',
    'sitemap-xml.valid': '1.0.0',
    'sitemap-xml.has-lastmod': '1.1.0',
    'sitemap-md.exists': '1.1.0',
    'sitemap-md.has-structure': '1.1.0',
    'agents-md.exists': '1.1.0',
    'agents-md.has-min-sections': '1.1.0',
    'discovery.no-duplicate-content': '1.0.0',
    'discovery.in-page-link': '1.0.0',
    'bot-policy.content-signals': '1.0.0',
    'bot-policy.granular-ai-bot-rules': '1.0.0',
    'well-known.agent-skills': '1.0.0',
    'well-known.mcp': '1.0.0',
    'well-known.api-catalog': '1.0.0',
    'well-known.oauth-protected-resource': '1.0.0',
    'well-known.agent-card': '1.0.0',

    // --- page-level (29) ---
    'http.status-200': '1.0.0',
    'http.redirect-chain': '1.0.0',
    'http.content-type-html': '1.0.0',
    'http.no-noindex-noai': '1.0.0',
    'html.canonical-link': '1.0.0',
    'html.meta-description': '1.0.0',
    'html.og-title': '1.0.0',
    'html.og-description': '1.0.0',
    'html.lang-attribute': '1.0.0',
    'html.json-ld': '1.0.0',
    'html.json-ld.date-modified': '1.1.0',
    'html.json-ld.breadcrumb': '1.0.0',
    'html.headings': '1.0.0',
    'html.text-ratio': '1.0.0',
    'html.glossary-link': '1.0.0',
    'markdown.mirror-suffix': '1.0.0',
    'markdown.alternate-link': '1.0.0',
    'markdown.frontmatter': '1.0.0',
    'markdown.canonical-header': '1.0.0',
    'markdown.content-negotiation': '1.0.0',
    'markdown.sitemap-section': '1.0.0',
    'code.language-tags': '1.0.0',
    'api.schema-link': '1.0.0',
    'discovery.indexed': '1.0.0',
    'markdown.navigation-stripped': '1.0.0',
    'markdown.size-reduction': '1.0.0',
    'markdown.valid-markdown': '1.0.0',
    'html.ssr-content': '1.0.0',
    'http.no-interstitial': '1.0.0',
  },
};
