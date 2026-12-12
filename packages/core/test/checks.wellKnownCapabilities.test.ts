import { describe, expect, it } from 'vitest';
import { fakeHttpClient, makeSiteCtx, type FakeRoute } from './_helpers';
import { createHttpClient, makeFetchedPage } from '../src/fetch/httpClient';
import type { HttpClient, HttpFetchOptions } from '../src/fetch/types';
import type { SiteCheckContext, SiteCheckSpec } from '../src/scorecard/types';
import { validate } from '../src/runner/runSite';
import {
  CAPABILITY_SIGNALS_KEY,
  createCapabilitySignalsAccumulator,
  finalizeCapabilitySignals,
  isAgentSkillsExtensionRel,
  isExplicitOpenApiUrl,
  isSafeLinkTarget,
  parseLinkHeader,
  parseWwwAuthenticateHeader,
  recordPageCapabilitySignals,
  type CapabilitySignals,
} from '../src/checks/site/_capabilitySignals';
import {
  wellKnownAgentCard,
  wellKnownAgentSkills,
  wellKnownApiCatalog,
  wellKnownMcp,
  wellKnownOauthProtectedResource,
} from '../src/checks/site/wellKnownCapabilities';

const BASE = 'https://example.com';
const HTML_SHELL =
  '<!doctype html><html><head><title>App</title></head><body><div id="root"></div></body></html>';

const VALID_SKILLS_RFC = JSON.stringify({
  $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
  skills: [
    {
      name: 'example-cli',
      type: 'skill-md',
      description: 'Install, configure, and run the Example CLI.',
      url: 'https://example.com/skills/example-cli/SKILL.md',
      digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    },
  ],
});

const VALID_SKILLS_V1 = JSON.stringify({
  version: '1.0',
  skills: [
    {
      name: 'a14y-audit',
      description: 'Audit documentation sites for agent readability.',
      url: 'https://example.com/SKILL.md',
    },
  ],
});

const VALID_SKILL_MD =
  '# Example Skill\n\nRun `example-cli audit <url>` to inspect a target site and review all reported diagnostics.\n';

const VALID_MCP_CARD = JSON.stringify({
  $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
  name: 'example-docs-mcp',
  version: '1.0.0',
  remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp' }],
  capabilities: { tools: {} },
});

const VALID_API_CATALOG = JSON.stringify({
  linkset: [
    {
      anchor: 'https://api.example.com/v1',
      'service-desc': [
        { href: 'https://api.example.com/openapi.json', type: 'application/openapi+json' },
      ],
    },
  ],
});

const VALID_OAUTH_PRM = JSON.stringify({
  resource: 'https://api.example.com',
  authorization_servers: ['https://auth.example.com'],
  scopes_supported: ['read:docs'],
});

const VALID_OAUTH_AS = JSON.stringify({
  issuer: 'https://auth.example.com',
  authorization_endpoint: 'https://auth.example.com/oauth/authorize',
  token_endpoint: 'https://auth.example.com/oauth/token',
});

const VALID_AGENT_CARD_V1 = JSON.stringify({
  name: 'Example Support Agent',
  description: 'Answers billing and account questions via A2A.',
  version: '1.0.0',
  supportedInterfaces: [
    {
      url: 'https://agent.example.com/a2a/v1',
      protocolBinding: 'HTTP+JSON',
      protocolVersion: '1.0',
    },
  ],
  skills: [
    {
      id: 'billing-lookup',
      name: 'Billing Lookup',
      description: 'Checks invoice status.',
    },
  ],
});

const VALID_AGENT_CARD_V03 = JSON.stringify({
  name: 'Legacy A2A Agent',
  description: 'Answers product questions.',
  version: '0.3.0',
  url: 'https://agent.example.com/a2a',
  skills: [],
});

function run(spec: SiteCheckSpec, ctx: SiteCheckContext) {
  return spec.implementations['1.0.0'].run(ctx);
}

function withSignals(ctx: SiteCheckContext, signals: Partial<CapabilitySignals>): SiteCheckContext {
  ctx.shared.set(CAPABILITY_SIGNALS_KEY, {
    links: signals.links ?? [],
    oauthChallenges: signals.oauthChallenges ?? [],
    apiSignals: signals.apiSignals ?? [],
  } satisfies CapabilitySignals);
  return ctx;
}

function makeTruncatedClient(
  routes: Record<string, FakeRoute & { truncated?: boolean }>,
): HttpClient {
  const base = fakeHttpClient(routes);
  return {
    async fetch(url: string, options?: HttpFetchOptions) {
      const resp = await base.fetch(url, options);
      if (routes[url]?.truncated) {
        return { ...resp, truncated: true };
      }
      return resp;
    },
    async fetchPage(url: string, options?: HttpFetchOptions) {
      const resp = await base.fetch(url, options);
      return makeFetchedPage(routes[url]?.truncated ? { ...resp, truncated: true } : resp);
    },
  };
}

describe('_capabilitySignals parsers & URL safety', () => {
  it('parses RFC 8288 Link headers with multiple entries, quoted commas, and unquoted tokens', () => {
    const header =
      '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json", ' +
      '<https://cdn.example.com/a,b/SKILL.md>; title="Docs, v1; beta"; rel=skill; type=text/markdown, ' +
      '</skills.json>; REL="alternate agent-skills"; rel="ignored-second"';
    const entries = parseLinkHeader(header, 'https://example.com/docs/intro');
    expect(entries).toEqual([
      {
        href: 'https://example.com/.well-known/api-catalog',
        rels: ['api-catalog'],
        type: 'application/linkset+json',
      },
      {
        href: 'https://cdn.example.com/a,b/SKILL.md',
        rels: ['skill'],
        type: 'text/markdown',
      },
      {
        href: 'https://example.com/skills.json',
        rels: ['alternate', 'agent-skills'],
      },
    ]);
  });

  it('ignores non-http(s) and malformed Link header entries', () => {
    const header =
      '<javascript:alert(1)>; rel="skill", <file:///etc/passwd>; rel="skill", broken, </ok.md>; rel="skill"';
    const entries = parseLinkHeader(header, 'https://example.com/');
    expect(entries).toEqual([{ href: 'https://example.com/ok.md', rels: ['skill'] }]);
  });

  it('parses WWW-Authenticate Bearer challenges without false-triggering on Basic realm="Bearer"', () => {
    expect(parseWwwAuthenticateHeader('Basic realm="Bearer"', BASE)).toEqual({
      isBearer: false,
      resourceMetadataUrls: [],
      invalidResourceMetadata: [],
    });

    expect(
      parseWwwAuthenticateHeader(
        'Basic realm="admin", Bearer error="invalid_token", resource_metadata="/.well-known/oauth-protected-resource/api"',
        'https://api.example.com/v1/items',
      ),
    ).toEqual({
      isBearer: true,
      resourceMetadataUrls: ['https://api.example.com/.well-known/oauth-protected-resource/api'],
      invalidResourceMetadata: [],
    });

    expect(parseWwwAuthenticateHeader('Bearer', BASE)).toEqual({
      isBearer: true,
      resourceMetadataUrls: [],
      invalidResourceMetadata: [],
    });

    expect(
      parseWwwAuthenticateHeader('Bearer resource_metadata="file:///etc/passwd"', BASE),
    ).toEqual({
      isBearer: true,
      resourceMetadataUrls: [],
      invalidResourceMetadata: ['file:///etc/passwd'],
    });
  });

  it('matches only genuine agentskills.io extension relation URIs', () => {
    expect(isAgentSkillsExtensionRel('https://agentskills.io/rel/skill')).toBe(true);
    expect(isAgentSkillsExtensionRel('https://schemas.agentskills.io/rel/index')).toBe(true);
    expect(isAgentSkillsExtensionRel('https://evil.example/agentskills.io/skill')).toBe(false);
    expect(isAgentSkillsExtensionRel('https://notagentskills.io/skill')).toBe(false);
  });

  it('matches explicit OpenAPI/Swagger URLs while excluding bare schema.json', () => {
    expect(isExplicitOpenApiUrl('/openapi.json', BASE)).toBe(true);
    expect(isExplicitOpenApiUrl('/v1/openapi.yaml', BASE)).toBe(true);
    expect(isExplicitOpenApiUrl('/docs/swagger.yml', BASE)).toBe(true);
    expect(isExplicitOpenApiUrl('/openapi/v3', BASE)).toBe(true);
    expect(isExplicitOpenApiUrl('https://api.example.com/swagger/', BASE)).toBe(true);
    expect(isExplicitOpenApiUrl('/config/schema.json', BASE)).toBe(false);
    expect(isExplicitOpenApiUrl('https://swagger.io/docs', BASE)).toBe(false);
  });

  it('blocks cross-origin SSRF targets while allowing same-origin localhost and public cross-origin URLs', () => {
    expect(isSafeLinkTarget('http://localhost:3000/SKILL.md', 'http://localhost:3000/')).toBe(true);
    expect(isSafeLinkTarget('https://cdn.example.com/SKILL.md', 'https://example.com/')).toBe(true);
    expect(isSafeLinkTarget('http://169.254.169.254/latest/meta-data', 'https://example.com/')).toBe(
      false,
    );
    expect(isSafeLinkTarget('http://127.0.0.1:8080/admin', 'https://example.com/')).toBe(false);
    expect(isSafeLinkTarget('http://localhost/secret', 'https://example.com/')).toBe(false);
    expect(isSafeLinkTarget('http://[::1]/secret', 'https://example.com/')).toBe(false);
    expect(isSafeLinkTarget('http://[::ffff:127.0.0.1]/secret', 'https://example.com/')).toBe(false);
    expect(isSafeLinkTarget('http://10.0.0.1/internal', 'https://example.com/')).toBe(false);
    expect(isSafeLinkTarget('http://192.168.1.1/router', 'https://example.com/')).toBe(false);
    expect(isSafeLinkTarget('file:///etc/passwd', 'https://example.com/')).toBe(false);
  });
});

describe('well-known.agent-skills', () => {
  it('passes on a valid Cloudflare v0.2.0+ /.well-known/agent-skills/index.json', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-skills/index.json': {
        body: VALID_SKILLS_RFC,
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownAgentSkills, ctx);
    expect(res.status).toBe('pass');
    expect(res.message).toContain('1 skill');
  });

  it('passes on a valid v1.0 manifest', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-skills/index.json': {
        body: VALID_SKILLS_V1,
        headers: { 'content-type': 'application/json' },
      },
    });
    expect((await run(wellKnownAgentSkills, ctx)).status).toBe('pass');
  });

  it('supports subpath-hosted sites via wellKnownCandidates', async () => {
    const ctx = makeSiteCtx(
      BASE,
      {
        'https://example.com/docs/.well-known/agent-skills/index.json': {
          body: VALID_SKILLS_V1,
          headers: { 'content-type': 'application/json' },
        },
      },
      '/docs',
    );
    const res = await run(wellKnownAgentSkills, ctx);
    expect(res.status).toBe('pass');
    expect(res.message).toContain('/docs/.well-known/agent-skills/index.json');
  });

  it('fails when /.well-known/agent-skills/index.json returns soft-200 HTML', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-skills/index.json': {
        body: HTML_SHELL,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    });
    const res = await run(wellKnownAgentSkills, ctx);
    expect(res.status).toBe('fail');
    expect(res.message).toMatch(/HTML/i);
  });

  it('fails when skills array is empty or missing required fields', async () => {
    const emptyCtx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-skills/index.json': {
        body: JSON.stringify({ skills: [] }),
        headers: { 'content-type': 'application/json' },
      },
    });
    expect((await run(wellKnownAgentSkills, emptyCtx)).status).toBe('fail');

    const badEntryCtx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-skills/index.json': {
        body: JSON.stringify({ skills: [{ name: 'only-name', url: 'https://example.com/s.md' }] }),
        headers: { 'content-type': 'application/json' },
      },
    });
    expect((await run(wellKnownAgentSkills, badEntryCtx)).status).toBe('fail');
  });

  it('fails when JSON response is truncated', async () => {
    const ctx: SiteCheckContext = {
      scope: 'site',
      baseUrl: BASE,
      shared: new Map(),
      http: makeTruncatedClient({
        'https://example.com/.well-known/agent-skills/index.json': {
          body: VALID_SKILLS_RFC,
          headers: { 'content-type': 'application/json' },
          truncated: true,
        },
      }),
    };
    const res = await run(wellKnownAgentSkills, ctx);
    expect(res.status).toBe('fail');
    expect(res.message).toMatch(/truncated/i);
  });

  it('passes via rel="skill" pointing to a valid SKILL.md (>= 50 chars) or agentskills.io extension rel', async () => {
    const ctx = withSignals(
      makeSiteCtx(BASE, {
        'https://example.com/skills/SKILL.md': {
          body: VALID_SKILL_MD,
          headers: { 'content-type': 'text/markdown' },
        },
      }),
      {
        links: [
          {
            href: 'https://example.com/skills/SKILL.md',
            rels: ['https://agentskills.io/rel/skill'],
            type: 'text/markdown',
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    const res = await run(wellKnownAgentSkills, ctx);
    expect(res.status).toBe('pass');
    expect(res.details).toMatchObject({ kind: 'markdown', via: 'html-link' });
  });

  it('fails when rel="skill" points to a short (< 50 chars) markdown file or a broken URL', async () => {
    const shortCtx = withSignals(
      makeSiteCtx(BASE, {
        'https://example.com/SKILL.md': {
          body: '# Too short',
          headers: { 'content-type': 'text/markdown' },
        },
      }),
      {
        links: [
          {
            href: 'https://example.com/SKILL.md',
            rels: ['skill'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    expect((await run(wellKnownAgentSkills, shortCtx)).status).toBe('fail');

    const missingCtx = withSignals(makeSiteCtx(BASE, {}), {
      links: [
        {
          href: 'https://example.com/missing.md',
          rels: ['skill'],
          source: 'link-header',
          pageUrl: 'https://example.com/',
        },
      ],
    });
    const missingRes = await run(wellKnownAgentSkills, missingCtx);
    expect(missingRes.status).toBe('fail');
    expect(missingRes.message).toContain('HTTP 404');
  });

  it('rejects markdown when advertised strictly via rel="agent-skills" (requires JSON index)', async () => {
    const ctx = withSignals(
      makeSiteCtx(BASE, {
        'https://example.com/SKILL.md': {
          body: VALID_SKILL_MD,
          headers: { 'content-type': 'text/markdown' },
        },
      }),
      {
        links: [
          {
            href: 'https://example.com/SKILL.md',
            rels: ['agent-skills'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    expect((await run(wellKnownAgentSkills, ctx)).status).toBe('fail');
  });

  it('passes when primary index.json is valid and records a broken secondary link in details', async () => {
    const ctx = withSignals(
      makeSiteCtx(BASE, {
        'https://example.com/.well-known/agent-skills/index.json': {
          body: VALID_SKILLS_RFC,
          headers: { 'content-type': 'application/json' },
        },
      }),
      {
        links: [
          {
            href: 'https://example.com/stale-SKILL.md',
            rels: ['skill'],
            source: 'html-link',
            pageUrl: 'https://example.com/docs',
          },
        ],
      },
    );
    const res = await run(wellKnownAgentSkills, ctx);
    expect(res.status).toBe('pass');
    expect(res.details?.brokenSources).toEqual([
      { url: 'https://example.com/stale-SKILL.md', reason: 'HTTP 404' },
    ]);
  });

  it('does not fetch private cross-origin SSRF link targets', async () => {
    const fetched: string[] = [];
    const base = makeSiteCtx(BASE, {});
    const ctx = withSignals(
      {
        ...base,
        http: {
          async fetch(url, opts) {
            fetched.push(url);
            return base.http.fetch(url, opts);
          },
          fetchPage: base.http.fetchPage,
        },
      },
      {
        links: [
          {
            href: 'http://169.254.169.254/latest/meta-data',
            rels: ['skill'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    const res = await run(wellKnownAgentSkills, ctx);
    expect(res.status).toBe('fail');
    expect(fetched).not.toContain('http://169.254.169.254/latest/meta-data');
  });
});

describe('well-known.mcp', () => {
  it('returns na when all paths are 404 or soft-200 HTML and no link advertises MCP', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/mcp/server-card.json': {
        body: HTML_SHELL,
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/.well-known/mcp.json': {
        body: HTML_SHELL,
        headers: { 'content-type': 'text/html' },
      },
    });
    expect((await run(wellKnownMcp, ctx)).status).toBe('na');
  });

  it('passes on a valid canonical /.well-known/mcp/server-card.json', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/mcp/server-card.json': {
        body: VALID_MCP_CARD,
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownMcp, ctx);
    expect(res.status).toBe('pass');
    expect(res.message).toContain('example-docs-mcp');
  });

  it('passes with nested serverInfo.name + tools array at /.well-known/mcp.json', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/mcp.json': {
        body: JSON.stringify({ serverInfo: { name: 'nested-mcp' }, tools: [] }),
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownMcp, ctx);
    expect(res.status).toBe('pass');
    expect(res.message).toContain('nested-mcp');
  });

  it('fails when non-HTML 2xx response omits name or capability fields', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/mcp/server-card.json': {
        body: JSON.stringify({ status: 'ok' }),
        headers: { 'content-type': 'application/json' },
      },
    });
    expect((await run(wellKnownMcp, ctx)).status).toBe('fail');
  });

  it('fails when an advertised rel="mcp-server-card" points to 404 or soft-200 HTML', async () => {
    const ctx = withSignals(
      makeSiteCtx(BASE, {
        'https://example.com/mcp-card.json': {
          body: HTML_SHELL,
          headers: { 'content-type': 'text/html' },
        },
      }),
      {
        links: [
          {
            href: 'https://example.com/mcp-card.json',
            rels: ['mcp-server-card'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    expect((await run(wellKnownMcp, ctx)).status).toBe('fail');
  });

  it('passes when one source is valid and records malformed secondary endpoint in details', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/mcp/server-card.json': {
        body: '{not json',
        headers: { 'content-type': 'application/json' },
      },
      'https://example.com/.well-known/mcp.json': {
        body: VALID_MCP_CARD,
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownMcp, ctx);
    expect(res.status).toBe('pass');
    expect(res.details?.brokenSources).toEqual([
      { url: 'https://example.com/.well-known/mcp/server-card.json', reason: 'invalid JSON' },
    ]);
  });
});

describe('well-known.api-catalog', () => {
  it('passes when served as application/linkset+json or application/json (including 3xx redirect)', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/api-catalog': {
        redirectTo: 'https://example.com/api-catalog.json',
      },
      'https://example.com/api-catalog.json': {
        body: VALID_API_CATALOG,
        headers: { 'content-type': 'application/linkset+json; charset=utf-8' },
      },
    });
    const res = await run(wellKnownApiCatalog, ctx);
    expect(res.status).toBe('pass');
    expect(res.message).toContain('1 linkset entry');
  });

  it('warns when valid linkset JSON is served with an unexpected Content-Type', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/api-catalog': {
        body: VALID_API_CATALOG,
        headers: { 'content-type': 'text/plain' },
      },
    });
    const res = await run(wellKnownApiCatalog, ctx);
    expect(res.status).toBe('warn');
    expect(res.message).toContain('text/plain');
  });

  it('prefers a pass link over a warn well-known endpoint', async () => {
    const ctx = withSignals(
      makeSiteCtx(BASE, {
        'https://example.com/.well-known/api-catalog': {
          body: VALID_API_CATALOG,
          headers: { 'content-type': 'text/plain' },
        },
        'https://example.com/catalog.json': {
          body: VALID_API_CATALOG,
          headers: { 'content-type': 'application/linkset+json' },
        },
      }),
      {
        links: [
          {
            href: 'https://example.com/catalog.json',
            rels: ['api-catalog'],
            source: 'link-header',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    expect((await run(wellKnownApiCatalog, ctx)).status).toBe('pass');
  });

  it('fails when non-HTML 2xx response lacks a non-empty linkset array of objects', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/api-catalog': {
        body: JSON.stringify({ apis: ['https://api.example.com/v1'] }),
        headers: { 'content-type': 'application/json' },
      },
    });
    expect((await run(wellKnownApiCatalog, ctx)).status).toBe('fail');
  });

  it('fails when absent on an api.* host', async () => {
    const ctx = makeSiteCtx('https://api.example.com', {});
    const res = await run(wellKnownApiCatalog, ctx);
    expect(res.status).toBe('fail');
    expect(res.message).toContain('host:api.example.com');
  });

  it('stays na when absent on a non-API site (including soft-200 HTML)', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/api-catalog': {
        body: HTML_SHELL,
        headers: { 'content-type': 'text/html' },
      },
    });
    expect((await run(wellKnownApiCatalog, ctx)).status).toBe('na');
  });

  it('passes when primary catalog is valid and records a broken rel="api-catalog" link in details', async () => {
    const ctx = withSignals(
      makeSiteCtx(BASE, {
        'https://example.com/.well-known/api-catalog': {
          body: VALID_API_CATALOG,
          headers: { 'content-type': 'application/linkset+json' },
        },
      }),
      {
        links: [
          {
            href: 'https://example.com/missing-catalog.json',
            rels: ['api-catalog'],
            source: 'link-header',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    const res = await run(wellKnownApiCatalog, ctx);
    expect(res.status).toBe('pass');
    expect(res.details?.brokenSources).toEqual([
      { url: 'https://example.com/missing-catalog.json', reason: 'HTTP 404' },
    ]);
  });
});

describe('well-known.oauth-protected-resource', () => {
  it('passes on valid RFC 9728 metadata and surfaces authorization_servers in details', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/oauth-protected-resource': {
        body: VALID_OAUTH_PRM,
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownOauthProtectedResource, ctx);
    expect(res.status).toBe('pass');
    expect(res.details?.authorization_servers).toEqual(['https://auth.example.com']);
  });

  it('keeps pass and records a diagnostic in details when optional authorization_servers is empty or non-array', async () => {
    const emptyCtx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/oauth-protected-resource': {
        body: JSON.stringify({ resource: 'https://api.example.com', authorization_servers: [] }),
        headers: { 'content-type': 'application/json' },
      },
    });
    const emptyRes = await run(wellKnownOauthProtectedResource, emptyCtx);
    expect(emptyRes.status).toBe('pass');
    expect(emptyRes.details?.diagnostics).toEqual([
      'authorization_servers is present but empty',
    ]);

    const nonArrayCtx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/oauth-protected-resource': {
        body: JSON.stringify({
          resource: 'https://api.example.com',
          authorization_servers: 'https://auth.example.com',
        }),
        headers: { 'content-type': 'application/json' },
      },
    });
    const nonArrayRes = await run(wellKnownOauthProtectedResource, nonArrayCtx);
    expect(nonArrayRes.status).toBe('pass');
    expect(nonArrayRes.details?.diagnostics).toEqual([
      'authorization_servers is present but not an array',
    ]);
  });

  it('passes on valid RFC 8414 metadata at /.well-known/oauth-authorization-server', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/oauth-authorization-server': {
        body: VALID_OAUTH_AS,
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownOauthProtectedResource, ctx);
    expect(res.status).toBe('pass');
    expect(res.details?.standard).toBe('rfc8414');
  });

  it('passes via WWW-Authenticate resource_metadata URI when default well-known paths are 404', async () => {
    const ctx = withSignals(
      makeSiteCtx(BASE, {
        'https://example.com/.well-known/oauth-protected-resource/mcp': {
          body: VALID_OAUTH_PRM,
          headers: { 'content-type': 'application/json' },
        },
      }),
      {
        oauthChallenges: [
          {
            pageUrl: 'https://example.com/mcp',
            resourceMetadataUrls: [
              'https://example.com/.well-known/oauth-protected-resource/mcp',
            ],
          },
        ],
      },
    );
    const res = await run(wellKnownOauthProtectedResource, ctx);
    expect(res.status).toBe('pass');
    expect(res.details?.via).toBe('www-authenticate');
  });

  it('fails when HTTP 401 Bearer challenge is observed and no valid metadata exists', async () => {
    const ctx = withSignals(makeSiteCtx(BASE, {}), {
      oauthChallenges: [{ pageUrl: 'https://example.com/api', resourceMetadataUrls: [] }],
    });
    const res = await run(wellKnownOauthProtectedResource, ctx);
    expect(res.status).toBe('fail');
    expect(res.message).toContain('401');
  });

  it('fails when RFC 9728 omits required resource string and no fallback exists', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/oauth-protected-resource': {
        body: JSON.stringify({ authorization_servers: ['https://auth.example.com'] }),
        headers: { 'content-type': 'application/json' },
      },
    });
    expect((await run(wellKnownOauthProtectedResource, ctx)).status).toBe('fail');
  });

  it('passes when RFC 8414 is valid even if RFC 9728 is malformed, recording the broken endpoint in details', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/oauth-protected-resource': {
        body: JSON.stringify({ authorization_servers: ['https://auth.example.com'] }),
        headers: { 'content-type': 'application/json' },
      },
      'https://example.com/.well-known/oauth-authorization-server': {
        body: VALID_OAUTH_AS,
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownOauthProtectedResource, ctx);
    expect(res.status).toBe('pass');
    expect(res.details?.standard).toBe('rfc8414');
    expect(res.details?.brokenSources).toHaveLength(1);
  });

  it('returns na when endpoints return 404 or soft-200 HTML and no 401 challenge was seen', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/oauth-protected-resource': {
        body: HTML_SHELL,
        headers: { 'content-type': 'text/html' },
      },
    });
    expect((await run(wellKnownOauthProtectedResource, ctx)).status).toBe('na');
  });
});

describe('well-known.agent-card', () => {
  it('passes on a valid A2A v1.0 card at /.well-known/agent-card.json', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-card.json': {
        body: VALID_AGENT_CARD_V1,
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownAgentCard, ctx);
    expect(res.status).toBe('pass');
    expect(res.message).toContain('Example Support Agent');
  });

  it('passes on a valid A2A v0.3 card with url and empty skills array', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-card.json': {
        body: VALID_AGENT_CARD_V03,
        headers: { 'content-type': 'application/json' },
      },
    });
    expect((await run(wellKnownAgentCard, ctx)).status).toBe('pass');
  });

  it('warns on legacy /.well-known/agent.json when canonical path is 404 or soft-200 HTML', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-card.json': {
        body: HTML_SHELL,
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/.well-known/agent.json': {
        body: VALID_AGENT_CARD_V1,
        headers: { 'content-type': 'application/json' },
      },
    });
    const res = await run(wellKnownAgentCard, ctx);
    expect(res.status).toBe('warn');
    expect(res.message).toContain('agent-card.json');
  });

  it('fails (without falling back to legacy) when canonical /.well-known/agent-card.json is malformed JSON', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-card.json': {
        body: JSON.stringify({ name: 'Incomplete Agent' }),
        headers: { 'content-type': 'application/json' },
      },
      'https://example.com/.well-known/agent.json': {
        body: VALID_AGENT_CARD_V1,
        headers: { 'content-type': 'application/json' },
      },
    });
    expect((await run(wellKnownAgentCard, ctx)).status).toBe('fail');
  });

  it('returns na when both canonical and legacy paths are 404 or soft-200 HTML', async () => {
    const ctx = makeSiteCtx(BASE, {
      'https://example.com/.well-known/agent-card.json': {
        body: HTML_SHELL,
        headers: { 'content-type': 'text/html' },
      },
      'https://example.com/.well-known/agent.json': {
        body: HTML_SHELL,
        headers: { 'content-type': 'text/html' },
      },
    });
    expect((await run(wellKnownAgentCard, ctx)).status).toBe('na');
  });
});

describe('runner integration: CAPABILITY_SIGNALS_KEY in page and site modes', () => {
  const HTML_HEADERS = { 'content-type': 'text/html; charset=utf-8' };

  function htmlPage(headExtra: string, bodyExtra = ''): string {
    return `<!doctype html><html lang="en"><head>${headExtra}</head><body><main>${bodyExtra}${'word '.repeat(50)}</main></body></html>`;
  }

  it('keeps well-known.api-catalog na for config schema.json and /guides/endpoints/ or /reference/ docs', async () => {
    const routes: Record<string, FakeRoute> = {
      'https://example.com/sitemap.xml': {
        body: `<urlset>
          <url><loc>https://example.com/</loc></url>
          <url><loc>https://example.com/guides/endpoints/</loc></url>
          <url><loc>https://example.com/reference/react/</loc></url>
          <url><loc>https://example.com/addons/tag/graphql</loc></url>
        </urlset>`,
      },
      'https://example.com/': {
        body: htmlPage('', '<a href="/config/schema.json">Config schema</a>'),
        headers: HTML_HEADERS,
      },
      'https://example.com/guides/endpoints/': {
        body: htmlPage('', '<p>Astro endpoints guide</p>'),
        headers: HTML_HEADERS,
      },
      'https://example.com/reference/react/': {
        body: htmlPage('', '<p>React reference</p>'),
        headers: HTML_HEADERS,
      },
      'https://example.com/addons/tag/graphql': {
        body: htmlPage('', '<p>GraphQL addon</p>'),
        headers: HTML_HEADERS,
      },
    };
    const siteRun = await validate({
      url: 'https://example.com/',
      mode: 'site',
      scorecardVersion: '0.3.0-draft',
      http: fakeHttpClient(routes),
      politeDelayMs: 0,
    });
    const apiCatalog = siteRun.siteChecks.find((c) => c.id === 'well-known.api-catalog');
    expect(apiCatalog?.status).toBe('na');
  });

  it('triggers well-known.api-catalog fail on /docs/rest-api/ or openapi.json links in site mode', async () => {
    const restRoutes: Record<string, FakeRoute> = {
      'https://example.com/sitemap.xml': {
        body: `<urlset>
          <url><loc>https://example.com/</loc></url>
          <url><loc>https://example.com/docs/rest-api/users</loc></url>
        </urlset>`,
      },
      'https://example.com/': {
        body: htmlPage('', '<a href="/docs/rest-api/users">REST API</a>'),
        headers: HTML_HEADERS,
      },
      'https://example.com/docs/rest-api/users': {
        body: htmlPage('', '<p>Users endpoint</p>'),
        headers: HTML_HEADERS,
      },
    };
    const restRun = await validate({
      url: 'https://example.com/',
      mode: 'site',
      scorecardVersion: '0.3.0-draft',
      http: fakeHttpClient(restRoutes),
      politeDelayMs: 0,
    });
    expect(restRun.siteChecks.find((c) => c.id === 'well-known.api-catalog')?.status).toBe('fail');

    const openApiRoutes: Record<string, FakeRoute> = {
      'https://example.com/': {
        body: htmlPage('', '<a href="/v1/openapi.yaml">OpenAPI Spec</a>'),
        headers: HTML_HEADERS,
      },
    };
    const openApiRun = await validate({
      url: 'https://example.com/',
      mode: 'page',
      scorecardVersion: '0.3.0-draft',
      http: fakeHttpClient(openApiRoutes),
    });
    expect(openApiRun.siteChecks.find((c) => c.id === 'well-known.api-catalog')?.status).toBe(
      'fail',
    );
  });

  it('discovers HTML <link> and HTTP Link headers in single-page mode', async () => {
    const routes: Record<string, FakeRoute> = {
      'https://example.com/': {
        body: htmlPage(
          '<link rel="skill" href="/skills/SKILL.md" type="text/markdown"><link rel="mcp-server-card" href="/cards/mcp.json">',
        ),
        headers: {
          ...HTML_HEADERS,
          link: '</catalog.json>; rel="api-catalog"',
        },
      },
      'https://example.com/skills/SKILL.md': {
        body: VALID_SKILL_MD,
        headers: { 'content-type': 'text/markdown' },
      },
      'https://example.com/cards/mcp.json': {
        body: VALID_MCP_CARD,
        headers: { 'content-type': 'application/json' },
      },
      'https://example.com/catalog.json': {
        body: VALID_API_CATALOG,
        headers: { 'content-type': 'application/linkset+json' },
      },
      'https://example.com/.well-known/agent-card.json': {
        body: VALID_AGENT_CARD_V1,
        headers: { 'content-type': 'application/json' },
      },
    };
    const pageRun = await validate({
      url: 'https://example.com/',
      mode: 'page',
      scorecardVersion: '0.3.0-draft',
      http: fakeHttpClient(routes),
    });
    const byId = new Map(pageRun.siteChecks.map((c) => [c.id, c]));
    expect(byId.get('well-known.agent-skills')?.status).toBe('pass');
    expect(byId.get('well-known.mcp')?.status).toBe('pass');
    expect(byId.get('well-known.api-catalog')?.status).toBe('pass');
    expect(byId.get('well-known.oauth-protected-resource')?.status).toBe('na');
    expect(byId.get('well-known.agent-card')?.status).toBe('pass');
  });

  it('detects HTTP 401 + WWW-Authenticate: Bearer challenges in both page and site modes', async () => {
    const failingRoutes: Record<string, FakeRoute> = {
      'https://example.com/protected': {
        status: 401,
        body: '{"error":"unauthorized"}',
        headers: {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer realm="api"',
        },
      },
    };
    const failRun = await validate({
      url: 'https://example.com/protected',
      mode: 'page',
      scorecardVersion: '0.3.0-draft',
      http: fakeHttpClient(failingRoutes),
    });
    expect(
      failRun.siteChecks.find((c) => c.id === 'well-known.oauth-protected-resource')?.status,
    ).toBe('fail');

    const passingRoutes: Record<string, FakeRoute> = {
      'https://example.com/sitemap.xml': {
        body: `<urlset>
          <url><loc>https://example.com/</loc></url>
          <url><loc>https://example.com/protected</loc></url>
        </urlset>`,
      },
      'https://example.com/': {
        body: htmlPage('', '<p>Home</p>'),
        headers: HTML_HEADERS,
      },
      'https://example.com/protected': {
        status: 401,
        body: '{"error":"unauthorized"}',
        headers: {
          'content-type': 'application/json',
          'www-authenticate':
            'Bearer realm="api", resource_metadata="https://example.com/.well-known/oauth-protected-resource/v1"',
        },
      },
      'https://example.com/.well-known/oauth-protected-resource/v1': {
        body: VALID_OAUTH_PRM,
        headers: { 'content-type': 'application/json' },
      },
    };
    const passRun = await validate({
      url: 'https://example.com/',
      mode: 'site',
      scorecardVersion: '0.3.0-draft',
      http: fakeHttpClient(passingRoutes),
      politeDelayMs: 0,
    });
    expect(
      passRun.siteChecks.find((c) => c.id === 'well-known.oauth-protected-resource')?.status,
    ).toBe('pass');
  });

  it('produces identical capped apiSignals across crawls with > 50 API pages and varied fetch delays', async () => {
    const pageCount = 65;
    const urls = Array.from({ length: pageCount }, (_, i) => {
      const n = String(i).padStart(3, '0');
      return `https://example.com/api/v1/resource-${n}`;
    });
    const sitemap = `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`;

    const buildDelayedRoutes = (reverseDelays: boolean): Record<string, FakeRoute> => {
      const routes: Record<string, FakeRoute> = {
        'https://example.com/sitemap.xml': { body: sitemap },
        'https://example.com/': { body: htmlPage('', '<p>Root</p>'), headers: HTML_HEADERS },
      };
      for (let i = 0; i < urls.length; i++) {
        routes[urls[i]] = {
          body: htmlPage('', `<p>Endpoint ${i}</p>`),
          headers: HTML_HEADERS,
          delayMs: reverseDelays ? (urls.length - i) % 7 : i % 7,
        };
      }
      return routes;
    };

    const runA = await validate({
      url: 'https://example.com/',
      mode: 'site',
      scorecardVersion: '0.3.0-draft',
      http: fakeHttpClient(buildDelayedRoutes(false)),
      concurrency: 6,
      pageCheckConcurrency: 4,
      politeDelayMs: 0,
    });
    const runB = await validate({
      url: 'https://example.com/',
      mode: 'site',
      scorecardVersion: '0.3.0-draft',
      http: fakeHttpClient(buildDelayedRoutes(true)),
      concurrency: 6,
      pageCheckConcurrency: 4,
      politeDelayMs: 0,
    });

    const catA = runA.siteChecks.find((c) => c.id === 'well-known.api-catalog');
    const catB = runB.siteChecks.find((c) => c.id === 'well-known.api-catalog');
    expect(catA?.status).toBe('fail');
    expect(catB?.status).toBe('fail');
    expect(catA?.message).toBe(catB?.message);
    expect(catA?.details).toEqual(catB?.details);
    expect((catA?.details?.apiSignals as string[]).length).toBe(50);
    expect((catA?.details?.apiSignals as string[])[0]).toBe('path:/api/v1/resource-000');
  });

  it('keeps deterministic top-N capped links and oauth challenges regardless of insertion order', () => {
    const pages = Array.from({ length: 120 }, (_, i) => {
      const n = String(i).padStart(3, '0');
      return makeFetchedPage({
        url: `https://example.com/p-${n}`,
        originalUrl: `https://example.com/p-${n}`,
        status: 401,
        headers: new Headers({
          'content-type': 'text/html; charset=utf-8',
          'www-authenticate': `Bearer resource_metadata="https://example.com/meta-${n}.json"`,
          link: `<https://example.com/skill-${n}.md>; rel="skill"`,
        }),
        body: htmlPage(''),
        redirectChain: [],
      });
    });

    const accForward = createCapabilitySignalsAccumulator();
    for (const p of pages) recordPageCapabilitySignals(p, accForward);
    const accReverse = createCapabilitySignalsAccumulator();
    for (const p of [...pages].reverse()) recordPageCapabilitySignals(p, accReverse);

    const outForward = finalizeCapabilitySignals(accForward);
    const outReverse = finalizeCapabilitySignals(accReverse);
    expect(outForward).toEqual(outReverse);
    expect(outForward.links).toHaveLength(100);
    expect(outForward.oauthChallenges).toHaveLength(50);
    expect(outForward.links[0].href).toBe('https://example.com/skill-000.md');
    expect(outForward.oauthChallenges[0].pageUrl).toBe('https://example.com/p-000');
  });

  it('blocks cross-origin 302 redirects to private/metadata IPs before fetching the private hop while allowing public cross-origin redirects', async () => {
    const fetchedUrls: string[] = [];
    const fetchImpl = async (url: string): Promise<Response> => {
      fetchedUrls.push(url);
      if (url === 'https://evil.example/redirect-private') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/mcp.json' },
        });
      }
      if (url === 'https://cdn.example.com/redirect-public') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://assets.example.com/mcp-card.json' },
        });
      }
      if (url === 'https://assets.example.com/mcp-card.json') {
        return new Response(VALID_MCP_CARD, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('', { status: 404 });
    };

    const blockedCtx = withSignals(
      {
        scope: 'site',
        baseUrl: BASE,
        shared: new Map(),
        http: createHttpClient({ fetchImpl }),
      },
      {
        links: [
          {
            href: 'https://evil.example/redirect-private',
            rels: ['mcp-server-card'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    const blockedRes = await run(wellKnownMcp, blockedCtx);
    expect(blockedRes.status).toBe('fail');
    expect(fetchedUrls).toContain('https://evil.example/redirect-private');
    expect(fetchedUrls).not.toContain('http://169.254.169.254/latest/meta-data/mcp.json');

    const publicCtx = withSignals(
      {
        scope: 'site',
        baseUrl: BASE,
        shared: new Map(),
        http: createHttpClient({ fetchImpl }),
      },
      {
        links: [
          {
            href: 'https://cdn.example.com/redirect-public',
            rels: ['mcp-server-card'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    const publicRes = await run(wellKnownMcp, publicCtx);
    expect(publicRes.status).toBe('pass');
    expect(publicRes.message).toContain('example-docs-mcp');
  });

  it('rejects disallowed redirect targets even when a custom HttpClient ignores validateRedirectUrl', async () => {
    const ctx = withSignals(
      makeSiteCtx(BASE, {
        'https://evil.example/redirect-private': {
          redirectTo: 'http://169.254.169.254/latest/meta-data',
        },
        'http://169.254.169.254/latest/meta-data': {
          body: VALID_MCP_CARD,
          headers: { 'content-type': 'application/json' },
        },
      }),
      {
        links: [
          {
            href: 'https://evil.example/redirect-private',
            rels: ['mcp-server-card'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    const res = await run(wellKnownMcp, ctx);
    expect(res.status).toBe('fail');
    expect(res.message).not.toContain('example-docs-mcp');
  });

  it('caps advertised link fetches at 3 unique targets and surfaces omitted targets in details', async () => {
    const fetched: string[] = [];
    const base = makeSiteCtx(BASE, {
      'https://example.com/skill-4.md': {
        body: VALID_SKILL_MD,
        headers: { 'content-type': 'text/markdown' },
      },
    });
    const ctx = withSignals(
      {
        ...base,
        http: {
          async fetch(url, opts) {
            fetched.push(url);
            return base.http.fetch(url, opts);
          },
          fetchPage: base.http.fetchPage,
        },
      },
      {
        links: [
          {
            href: 'https://example.com/skill-1.md',
            rels: ['skill'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
          {
            href: 'https://example.com/skill-2.md',
            rels: ['skill'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
          {
            href: 'https://example.com/skill-3.md',
            rels: ['skill'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
          {
            href: 'https://example.com/skill-4.md',
            rels: ['skill'],
            source: 'html-link',
            pageUrl: 'https://example.com/',
          },
        ],
      },
    );
    const res = await run(wellKnownAgentSkills, ctx);
    expect(res.status).toBe('fail');
    expect(fetched).toContain('https://example.com/skill-1.md');
    expect(fetched).toContain('https://example.com/skill-2.md');
    expect(fetched).toContain('https://example.com/skill-3.md');
    expect(fetched).not.toContain('https://example.com/skill-4.md');
    expect(res.details?.omittedLinkTargets).toEqual(['https://example.com/skill-4.md']);
    expect(res.message).toMatch(/1 additional link target\(s\) omitted by the 3-target cap/);
  });
});
