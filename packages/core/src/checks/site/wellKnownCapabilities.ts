import { registerCheck } from '../../scorecard/registry';
import type { SiteCheckSpec } from '../../scorecard/types';

/**
 * Spec placeholders for TJ-2237 (Capability and Protocol Discoverability) ahead
 * of the TJ-2239 implementation PR.
 *
 * These five checks form the site-level `Capabilities` group in `0.3.0-draft`
 * using tiered applicability (Option D):
 *   - Tier 1 (universal pass/fail): `well-known.agent-skills`
 *   - Tier 2 (signal-gated): `well-known.api-catalog` (strict HTTP-API signals),
 *     `well-known.oauth-protected-resource` (HTTP 401 Bearer challenges or
 *     published metadata)
 *   - Tier 3 (presence and validity gated): `well-known.mcp`,
 *     `well-known.agent-card`
 *
 * Legacy `/.well-known/ai-plugin.json` is intentionally omitted because OpenAI
 * sunset ChatGPT Plugins in 2024.
 *
 * Each `'1.0.0'` implementation returns `na` until the detectors and the
 * `runSite.ts` capability-signals accumulator ship in TJ-2239, so these pins
 * do not alter `0.3.0-draft` scores while the spec is reviewed.
 */

const PLACEHOLDER_MESSAGE = 'spec placeholder: detection ships in the impl PR';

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
        'Pass if /.well-known/agent-skills/index.json returns a valid Agent Skills index JSON object, or if an HTTP Link header or HTML <link> element with rel="agent-skills", rel="skill", or an agentskills.io extension relation URI resolves to a valid skills index JSON or non-empty markdown skill document (recording any broken secondary sources in details); fail only when no valid source exists. Spec placeholder: detection ships in the follow-up implementation PR.',
      run: async () => ({ status: 'na', message: PLACEHOLDER_MESSAGE }),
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
        'Pass if any of /.well-known/mcp/server-card.json, /.well-known/mcp.json, /.well-known/mcp, or an advertised rel="mcp-server-card" or rel="mcp" link returns a valid MCP Server Card JSON object (recording any broken secondary sources in details); fail when no valid source exists and a non-HTML 2xx response or advertised link target fails validation; N/A when absent and not advertised. Spec placeholder: detection ships in the follow-up implementation PR.',
      run: async () => ({ status: 'na', message: PLACEHOLDER_MESSAGE }),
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
        'Pass if /.well-known/api-catalog or a rel="api-catalog" link returns a valid RFC 9727 Linkset JSON document served as application/linkset+json or application/json (recording any broken secondary sources in details); warn if the only valid Linkset JSON is served with an unexpected Content-Type; fail when no valid source exists and a candidate is malformed, a rel="api-catalog" target is broken, or strict HTTP-API signals are present; N/A when absent on non-API sites. Spec placeholder: detection ships in the follow-up implementation PR.',
      run: async () => ({ status: 'na', message: PLACEHOLDER_MESSAGE }),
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
        'Pass if any of /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server, or a WWW-Authenticate resource_metadata URI returns valid RFC 9728 or RFC 8414 JSON metadata (recording any broken secondary sources in details); fail when no valid source exists and either a non-HTML 2xx response is invalid or an HTTP 401 Bearer challenge was observed; N/A when absent and no OAuth challenge was observed. Spec placeholder: detection ships in the follow-up implementation PR.',
      run: async () => ({ status: 'na', message: PLACEHOLDER_MESSAGE }),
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
        'Pass if /.well-known/agent-card.json returns a valid A2A Agent Card JSON object; warn if /.well-known/agent-card.json is absent and legacy /.well-known/agent.json is valid; fail when no valid card exists and a non-HTML 2xx response at /.well-known/agent-card.json or fallback /.well-known/agent.json is malformed or missing required fields; N/A when both paths are absent or return soft-200 HTML. Spec placeholder: detection ships in the follow-up implementation PR.',
      run: async () => ({ status: 'na', message: PLACEHOLDER_MESSAGE }),
    },
  },
};

registerCheck(wellKnownAgentSkills);
registerCheck(wellKnownMcp);
registerCheck(wellKnownApiCatalog);
registerCheck(wellKnownOauthProtectedResource);
registerCheck(wellKnownAgentCard);
