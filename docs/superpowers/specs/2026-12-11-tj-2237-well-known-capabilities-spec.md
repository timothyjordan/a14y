# Design Spec and Implementation Plan: TJ-2237 (Capability and Protocol Discoverability)

**Issue:** TJ-2237 (Spec PR, docs-first), blocking TJ-2239 (Impl PR)
**Related:** TJ-460 (v0.3 Capability discoverability), TJ-2202 (Link rel for skills), TJ-2231 (Phase 1 sprint)
**Target repo:** `timothyjordan/a14y`
**Target scorecard:** `0.3.0-draft` (`packages/core/src/scorecard/draft.ts`), never touching frozen `v0_2.ts`
**Status:** Approved (Option D: tiered applicability, `Capabilities` group, `docs(scorecard):` Spec PR)

---

## 1. Overview and Goals

Scorecard `v0.2.0` measures whether AI agents can discover, parse, and comprehend documentation pages (`llms.txt`, `AGENTS.md`, sitemaps, markdown mirrors, structured data). Its only capability signal is a single page-level check (`api.schema-link`). Meanwhile, standards across IETF, MCP, A2A, AgentReady (`ora.ai`), and Cloudflare (`isitagentready.com`) have converged on a static `/.well-known/` plus RFC 8288 `Link` header discovery stack so agents can locate tools, skills, APIs, auth metadata, and peer agents without guessing URLs.

TJ-2237 ships the **docs-first Spec PR** (per `AGENTS.md` and `CONTRIBUTING.md`) for five static, site-level capability discoverability checks in `0.3.0-draft`:

1. `well-known.agent-skills`: Agent Skills Discovery (`/.well-known/agent-skills/index.json`, plus HTTP `Link` / HTML `<link>` skill discovery per TJ-2202)
2. `well-known.mcp`: MCP Server Card (`/.well-known/mcp/server-card.json`, `/.well-known/mcp.json`, `/.well-known/mcp`)
3. `well-known.api-catalog`: RFC 9727 API Catalog (`/.well-known/api-catalog`, plus `rel="api-catalog"` link relation)
4. `well-known.oauth-protected-resource`: RFC 9728 OAuth 2.0 Protected Resource Metadata (`/.well-known/oauth-protected-resource`) and RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server`)
5. `well-known.agent-card`: A2A Protocol Agent Card (`/.well-known/agent-card.json`)

### Explicit Omission: `/.well-known/ai-plugin.json`

This spec intentionally **omits** `/.well-known/ai-plugin.json` (the legacy OpenAI ChatGPT Plugins manifest listed in older competitive-analysis notes from TJ-460). OpenAI sunset ChatGPT Plugins in 2024 in favor of OpenAPI Actions and MCP. Including it in `0.3.0-draft` would add maintenance surface for a dead standard and encourage teams to publish obsolete files.

### Non-Goals for Phase A (TJ-2237 / TJ-2239)

- No live MCP Streamable HTTP handshakes (`tools/list`), no live OAuth PKCE dances, and no LLM calls. Every check remains fast, deterministic, headless, and CI-safe.
- No commerce protocol checks (`x402`, `ACP`, `UCP`, `MPP`).
- No edits to frozen `packages/core/src/scorecard/v0_2.ts` or any existing `'1.0.0'` implementation.

---

## 2. Scoring Impact under `per-check-mean-v1`

### 2.1 How `per-check-mean-v1` Works Today

In `packages/core/src/score/compute.ts`, `per-check-mean-v1` computes:

```text
score = round(mean({ passed / applicable for each check_id where applicable > 0 }))
```

Three properties of this formula govern how new checks affect site scores:

1. Every distinct `check_id` with at least one non-`na` result contributes **1 equal observation** to the denominator (`N`).
2. `pass` contributes `100` to the numerator; `fail`, `warn`, and `error` all contribute `0` to the numerator.
3. A check that returns `na` on every firing is dropped completely from both numerator and denominator (`0` penalty).

Today, `0.3.0-draft` pins **45 checks** (16 site-level, 29 page-level). Across the 321-site `v0.3.0-draft` research dataset (`a14y-internal/packages/research/data/v0.3.0-draft/`), typical docs platforms have **`N = 32` to `45`** distinct applicable check IDs (mean score `56.5` across 124 docs platforms; overall mean `52.4`).

Cloudflare's April 2026 web survey reported fewer than 15 sites globally publishing MCP Server Cards or RFC 9727 API Catalogs. Even `a14y.dev` itself only ships `/.well-known/agent-skills/index.json` (1 of the 5 endpoints). Pure documentation sites (React, Astro, MDN, framework docs) have no OAuth-protected API, no MCP server, and no A2A agent endpoint.

### 2.2 Evaluation of Scoring Options

Using exact runs from `a14y-internal/packages/research/data/v0.3.0-draft/runs/`, here is the concrete score impact on seven real sites under each option, assuming none of the five files are published yet (except the last column, which models adopting `agent-skills` alone):

| Site (category) | Current score (`N`) | Option A: 5 unconditional `pass`/`fail` | Option B1: 5 pure opt-in (`pass`/`na`, `fail` if malformed) | Option C: 1 consolidated `pass`/`fail` | Option D (Approved): Tiered applicability (0 published) | Option D: Tiered applicability (`agent-skills` published) |
|---|---|---|---|---|---|---|
| `agentsh` (dev-tool) | `100` (`44`) | `90` (`-10`) | `100` (`0`) | `98` (`-2`) | `98` (`-2`) | `100` (`0`) |
| `algolia-docs` (docs) | `83` (`44`) | `75` (`-8`) | `83` (`0`) | `81` (`-2`) | `81` (`-2`) | `84` (`+1`) |
| `vercel-docs` (docs/API) | `83` (`45`) | `75` (`-8`) | `83` (`0`) | `82` (`-1`) | `80` (`-3`)* | `82` (`-1`)* |
| `cloudflare-docs` (docs/API) | `72` (`44`) | `65` (`-7`) | `72` (`0`) | `71` (`-1`) | `69` (`-3`)* | `71` (`-1`)* |
| `stripe-docs` (docs/API) | `66` (`41`) | `59` (`-7`) | `66` (`0`) | `65` (`-1`) | `65` (`-1`) | `67` (`+1`) |
| `react-dev` (docs) | `61` (`39`) | `54` (`-7`) | `61` (`0`) | `60` (`-1`) | `60` (`-1`) | `62` (`+1`) |
| `astro` (docs) | `54` (`32`) | `46` (`-8`) | `54` (`0`) | `52` (`-2`) | `52` (`-2`) | `55` (`+1`) |

*\*On `vercel-docs` (`/docs/rest-api/...`) and `cloudflare-docs` (`/rest-api/`, `/openapi/`), strict HTTP-API signals trigger `well-known.api-catalog` as applicable (`2` applicable checks until adopted: `agent-skills` and `api-catalog`). On `react-dev` (`/reference/...`) and `astro` (`/guides/endpoints/`), strict HTTP-API gating excludes bare `/reference/` and non-API `/endpoints/` guide paths so `well-known.api-catalog` stays `na`.*

#### Approved Design: Option D (Tiered Applicability in a `Capabilities` Group)

Keep all five named checks in a dedicated site-level **`Capabilities`** group, matching each check's `na` vs `fail` rule to what is genuinely actionable for the audited site:

- **Tier 1, Universal (`pass` / `fail` on every site): `well-known.agent-skills`**
  - Every docs site, library, CLI, or SaaS product can publish an Agent Skills index or `Link` to a `SKILL.md` (just as `a14y.dev`, Cloudflare Docs, and developer tools already do).
  - Mirrors `agents-md.exists` and `llms-txt.exists`.
  - Max impact on a non-adopting docs site: **`-1` to `-2` points**, immediately recoverable in one static file.
- **Tier 2, Signal-Gated (`pass` / `fail` when signal present, `na` otherwise):**
  - **`well-known.api-catalog`**: Applicable (`fail` if missing) when the site exhibits **strict HTTP-API signals** (host prefix `api.`, crawled URL matching `/swagger`, `/openapi`, `/rest-api`, `/api/v<n>`, or `/api/endpoint(s)` / `/api/graphql`, any page linking to an explicit OpenAPI/Swagger description, or an explicit `rel="api-catalog"` / `rel="service-desc"` link). Returns `na` on pure docs/content sites without HTTP API signals.
    - *Empirical note:* `api.schema-link` uses a looser regex that includes `/reference/`, which fires on `90 / 323` leaderboard sites including JS library docs like `react-dev` (`/reference/react/...`) and `astro` (`/reference/configuration-reference/`). Excluding bare `/reference/` and unscoped `/endpoints/` or `/graphql/` guide slugs narrows host/path triggers to `11 / 323` sites (`~3.4%`) across the `v0.3.0-draft` research crawl (plus sites linking directly to explicit OpenAPI/Swagger descriptions or declaring `rel="service-desc"` / `rel="api-catalog"`), avoiding false penalties on framework docs like `astro` (`/guides/endpoints/`) and `storybook` (`/addons/tag/graphql`).
  - **`well-known.oauth-protected-resource`**: Applicable (`fail` if no valid metadata can be fetched) when an OAuth bearer challenge is observed (`401` response with `WWW-Authenticate` containing `Bearer` or `resource_metadata="<url>"`, per RFC 9728 Section 5.1). Also evaluated (`pass` or `fail`) whenever `/.well-known/oauth-protected-resource` or `/.well-known/oauth-authorization-server` returns a non-HTML 2xx response. Discovered via those well-known paths and `WWW-Authenticate: Bearer resource_metadata="..."` only (no HTTP `Link` or HTML `<link>` discovery). Returns `na` otherwise, because unauthenticated docs sites (and unauthenticated public MCP servers like `isitagentready.com`) have no OAuth protected resource to advertise.
- **Tier 3, Capability-Presence / Validity Gated (`pass` when valid, `fail` when present-but-malformed and no valid source exists, `na` when absent):**
  - **`well-known.mcp`**: Probes `/.well-known/mcp/server-card.json`, `/.well-known/mcp.json`, `/.well-known/mcp`, and HTTP `Link` / HTML `<link>` elements (`rel="mcp-server-card"` or `rel="mcp"`). Returns `na` when all well-known paths are absent or soft-200 HTML and no link advertises an MCP card. Returns `pass` if any source is valid (recording broken secondary sources in `details`), and `fail` only when no valid source exists and a non-HTML 2xx response or advertised link fails validation.
  - **`well-known.agent-card`**: Runs in `before-pages` and probes well-known paths only (`/.well-known/agent-card.json`, falling back to legacy `/.well-known/agent.json` when canonical is absent or soft-200 HTML; no HTTP `Link` or HTML `<link>` discovery). Returns `na` when both paths are absent or soft-200 HTML, `pass` on a valid canonical card, `warn` on a valid legacy-only card, and `fail` when a non-HTML 2xx response fails validation.

**Rationale for Option D:**

1. **Fair score math:** Pure docs sites see at most a **`-1` to `-2` point** delta (solely from `well-known.agent-skills`, which is actionable for them), rather than a `-7` to `-10` point drop.
2. **Real validation and credit:** Interactive products and API platforms earn `+1` to `+4` points for shipping valid manifests and get caught immediately if their JSON schema or `Link` target is broken.
3. **Full per-protocol telemetry:** All five standards keep stable IDs and dedicated `/scorecards/0.3.0-draft/checks/well-known.<id>/` docs pages.
4. **Clean upgrade path to `--type=content|api|all`:** If a14y later adds site-type selection, `--type=api` can promote Tier 3 checks to fail-when-absent without renaming check IDs.
5. **Reporting note for `a14y-internal`:** Because Tier 2 and Tier 3 checks return `na` when absent on non-matching sites, `a14y-internal` research reports should display both `ofAll` (`passing / totalSites`, adoption rate) and `ofApplicable` (`passing / applicableSites`, conformance rate). `packages/apps/docs/src/lib/bulk-data.ts` (`checkAdoptionPct`) already computes both fields.

---

## 3. Group Placement

Add a new site-level check group: **`Capabilities`**.

- **Why a new group instead of folding into `Discoverability`:** `Discoverability` already holds 17 checks covering content-crawling primitives (`robots.txt`, `sitemap.xml`, `sitemap.md`, `llms.txt`, `AGENTS.md`, `discovery.*`). Separating the five `.well-known/` protocol checks into `Capabilities` aligns with Cloudflare's "Protocol Discovery / Capabilities" dimension and AgentReady's "Capabilities" section, while separating content crawling from programmable capabilities in CLI and docs output.
- **Codebase compatibility:** `getChecksGroupedByCategory()` in `packages/apps/docs/src/lib/scorecard-data.ts` dynamically buckets by `${scope}::${group}` with no hardcoded allowlist. `THEME_RULES` in `packages/apps/docs/src/lib/bulk-data.ts` gains `[/^well-known\./, 'Capabilities']` so bulk reports classify these checks under `Capabilities` instead of `Other`.

---

## 4. TJ-2202: HTML `<link rel>` and HTTP `Link` Header Skill Discovery

TJ-2202 evaluates supporting HTML `<link rel="...">` and HTTP `Link` headers (RFC 8288) for discovering skills alongside `/.well-known/agent-skills/index.json`.

### Design

Accept HTTP `Link` headers and HTML `<link>` tags as a first-class discovery path inside `well-known.agent-skills` (and RFC 9727 `rel="api-catalog"` inside `well-known.api-catalog`), subject to target verification:

- **Motivation:** Subpath-hosted docs (such as `github.io/org/project/`, shared enterprise domains, and multi-product portals) often cannot write to the origin root's `/.well-known/` directory, and multi-product sites may want page-specific or section-specific skills.
- **Recognized `rel` tokens for `well-known.agent-skills`** (case-insensitive match against space-separated `rel` tokens):
  - `agent-skills` (points to a JSON skills index matching the `index.json` schema)
  - `skill` or an extension relation URI matching `agentskills.io` (points either to a JSON skills index OR directly to a non-HTML `SKILL.md` / markdown skill document with non-empty content)
- **Anti-spoofing and multi-source precedence:** Emitting `<link rel="skill" href="/missing.md">` MUST NOT pass on its own. The detector must fetch the resolved target URL (same-origin or cross-origin, bounded by `httpClient` timeout and cap, max 3 candidate link targets inspected) and verify that it returns HTTP 2xx, is not soft-200 HTML (`!looksLikeHtml`), and parses as a valid skills index JSON or non-empty markdown skill file (`>= 50` trimmed chars). If any valid source exists (a valid `/.well-known/agent-skills/index.json` or another valid `Link` / `<link>` target), the check returns `pass` and records any broken or stale secondary sources in `details`; a broken `<link rel="agent-skills">` or `<link rel="skill">` causes `fail` (with a specific diagnostic message) only when no valid source exists.
- **No separate 6th check:** Folding `Link` / `<link>` into `well-known.agent-skills` lets sites satisfy the check via either `/.well-known/agent-skills/index.json` or `Link` / `<link>` discovery (or both).

---

## 5. Shared Technical Conventions (for TJ-2239 Implementation)

All five checks share these invariants, matching the `1.1.0` hardening landed in PR #92 and PR #144:

1. **Soft-200 HTML rejection:** Every probed `.well-known/` or linked target URL is checked with `looksLikeHtml(resp.body, contentType)` from `packages/core/src/checks/site/_contentType.ts`. A SPA shell or styled HTML 404 returned with HTTP 200 is never counted as a valid manifest.
2. **Subpath resolution:** Use `wellKnownCandidates(ctx, paths)` from `packages/core/src/checks/site/_wellKnown.ts` for `.well-known/` probes. For origin-rooted sites this checks `<origin>/.well-known/...`; for subpath-hosted sites it checks `<origin><prefix>/.well-known/...` first and falls back to `<origin>/.well-known/...` (matching RFC 8615 origin-root placement).
3. **JSON parsing safety:** Parse JSON strictly (`JSON.parse`), require a non-null plain object (`typeof v === 'object' && v !== null && !Array.isArray(v)`), and treat truncated bodies (`resp.truncated === true`) as invalid/malformed rather than crashing.
4. **Shared per-run caching:** Cache each loader promise in `ctx.shared` (using the in-flight promise deduplication pattern from `llmsTxt.ts` and `agentsMd.ts`) under keys `site:well-known:<name>`, and respect `ctx.http` timeouts and redirect limits.
5. **Multi-source precedence:** When a check inspects multiple discovery sources (multiple well-known endpoints or well-known endpoints plus advertised links), if any valid source exists the check returns `pass` (or `warn` where explicitly specified for unexpected Content-Type in `well-known.api-catalog` or legacy-only path in `well-known.agent-card`) and records any broken or stale secondary sources in `details`. A broken link or malformed endpoint causes `fail` only when no valid source exists.
6. **Phase and `runSite.ts` accumulators (Impl PR TJ-2239):**
   - In the Spec PR (TJ-2237), declare the final `phase` on each `1.0.0` stub (`'after-pages'` for `well-known.agent-skills`, `well-known.api-catalog`, `well-known.oauth-protected-resource`, `well-known.mcp`; `'before-pages'` for `well-known.agent-card`).
   - In the Impl PR (TJ-2239), add one lightweight accumulator in `runSite.ts` (`CAPABILITY_SIGNALS_KEY`) recorded per page while `page.$` is live: collected RFC 8288 `Link` header entries and `<link rel href type>` tags for capability relations, observed HTTP `401` + `WWW-Authenticate` Bearer challenges, and strict HTTP-API path/schema-link signals. Both single-page mode and site mode populate this accumulator from every fetched page.

---

## 6. Per-Check Specifications

### 6.1 `well-known.agent-skills`

- **Title:** `Agent skills manifest or link is published`
- **Group:** `Capabilities`
- **Scope / Phase:** `site` / `after-pages`
- **Applicability Tier:** Tier 1 (Universal: `pass` or `fail` on every site)
- **Discovery sources (checked in order):**
  1. `/.well-known/agent-skills/index.json` (via `wellKnownCandidates`)
  2. HTTP `Link` header or HTML `<link>` element (collected from entry/crawled pages) with `rel` containing `agent-skills`, `skill`, or an `agentskills.io` extension relation URI.
- **Validation rules:**
  - **JSON index (`index.json` or `rel="agent-skills"` or JSON target):**
    - HTTP 2xx, `!looksLikeHtml(body, contentType)`, valid JSON object.
    - Must contain a non-empty `skills` array where every entry is an object with non-empty string `name`, `description`, and `url`.
    - Accepts both the Cloudflare Agent Skills Discovery RFC v0.2.0+ shape (`$schema`, `type: "skill-md" | "archive"`, `digest: "sha256:..."`) and v1.0 manifests (including `a14y.dev`'s `version: "1.0"` output in `discovery-files.ts`).
  - **Direct markdown skill target (`rel="skill"` pointing to `.md` / `text/markdown` / `text/plain`):**
    - HTTP 2xx, `!looksLikeHtml(body, contentType)`, non-empty trimmed body (`>= 50` chars).
- **Outcomes:**
  - **Pass:** Valid `/.well-known/agent-skills/index.json` found, OR at least one `Link` / `<link>` skill target resolves to a valid skills index or valid markdown skill document. Any broken or stale secondary sources are recorded in `details` and do not override a valid source.
  - **Fail:** No valid source exists (neither a valid `/.well-known/agent-skills/index.json` nor a valid `Link` / `<link>` skill target, including when candidates return soft-200 HTML, fail JSON validation, or point to broken URLs).
  - **N/A:** Not used in normal runs (only in Spec PR placeholder).
- **References:**
  - Agent Skills specification: `https://agentskills.io/`
  - RFC 8288 (Web Linking): `https://www.rfc-editor.org/rfc/rfc8288`

### 6.2 `well-known.mcp`

- **Title:** `MCP Server Card is valid when published`
- **Group:** `Capabilities`
- **Scope / Phase:** `site` / `after-pages`
- **Applicability Tier:** Tier 3 (Presence and validity gated)
- **Discovery sources (checked in order):**
  1. `/.well-known/mcp/server-card.json` (canonical SEP-1649 / SEP-2127 path)
  2. `/.well-known/mcp.json` (widely deployed variant)
  3. `/.well-known/mcp` (bare well-known endpoint)
  4. HTTP `Link` header or HTML `<link>` with `rel` containing `mcp-server-card` or `mcp`.
- **Validation rules:**
  - HTTP 2xx, `!looksLikeHtml(body, contentType)`, valid JSON object.
  - Must identify an MCP server: non-empty string `name` (top-level `name` or nested `serverInfo.name`) AND at least one capability/endpoint field (`remotes` non-empty array, `transport` / `transports`, `capabilities` object, `tools` array, `version` string, or `$schema` referencing `modelcontextprotocol`).
- **Outcomes:**
  - **Pass:** Any probed path or advertised `Link` / `<link>` target returns a valid MCP Server Card JSON object. Any broken or malformed secondary sources are recorded in `details` and do not override a valid source.
  - **Fail:** No valid MCP Server Card exists, AND either a probed path returns a non-HTML 2xx response that fails JSON parsing or required-field validation, OR an explicit `Link` / `<link>` advertises an MCP server card whose target returns non-2xx, HTML, or invalid JSON.
  - **N/A:** All candidate paths return non-2xx or soft-200 HTML, and no `Link` / `<link>` advertises an MCP server card.
- **References:**
  - Model Context Protocol: `https://modelcontextprotocol.io/`
  - RFC 8615 (Well-Known URIs): `https://www.rfc-editor.org/rfc/rfc8615`

### 6.3 `well-known.api-catalog`

- **Title:** `RFC 9727 API Catalog is published for API sites`
- **Group:** `Capabilities`
- **Scope / Phase:** `site` / `after-pages`
- **Applicability Tier:** Tier 2 (Strict HTTP-API signal gated)
- **Discovery sources (checked in order):**
  1. `/.well-known/api-catalog` (following 3xx redirects as permitted by RFC 9727 Section 3.1)
  2. HTTP `Link` header or HTML `<link>` with `rel="api-catalog"` (RFC 9727 Section 4).
- **Strict HTTP-API applicability trigger (when absent):**
  - Site is considered an HTTP API host if ANY of the following hold:
    - Origin hostname starts with `api.` (for example, `api.example.com`)
    - Any crawled URL pathname matches `/\/(swagger|openapi|rest-api|api\/v\d+|api\/(?:endpoints?|graphql))(?:\/|$)/i` (deliberately excludes bare `/reference/` and unscoped `/endpoints/` or `/graphql/` guide slugs so JS/framework library docs like Astro's `/guides/endpoints/` do not false-trigger)
    - Any crawled HTML page links to an explicit OpenAPI/Swagger description (URLs with `openapi` or `swagger` path segments or filenames such as `openapi.json`, `openapi.yaml`, `swagger.json`, `swagger.yaml`, or OpenAPI/Swagger media types such as `application/openapi+json` or `application/vnd.oai.openapi`) or declares a `Link`/`<link>` with `rel="service-desc"` or `rel="api-catalog"`. Bare `schema.json` links are excluded so framework and library JSON Schema configs stay `na`.
- **Validation rules:**
  - HTTP 2xx, `!looksLikeHtml(body, contentType)`, valid JSON object.
  - Must contain a non-empty `linkset` array (`Array.isArray(parsed.linkset) && parsed.linkset.length > 0`) where entries are plain objects (per RFC 9264 / RFC 9727).
  - Media type check: `application/linkset+json` (preferred per RFC 9727) or `application/json` passes; valid linkset JSON served with another non-HTML Content-Type returns `warn`.
- **Outcomes:**
  - **Pass:** Any discovery source (`/.well-known/api-catalog` or `rel="api-catalog"` link) returns a valid RFC 9727 Linkset JSON document served as `application/linkset+json` or `application/json`. Any broken or stale secondary sources are recorded in `details` and do not override a valid source.
  - **Warn:** No source returns `pass`, and at least one source returns a valid Linkset JSON document served with an unexpected non-HTML Content-Type (for example `text/plain`), recording any broken secondary sources in `details`.
  - **Fail:** No valid Linkset JSON source exists, AND either a non-HTML 2xx response is invalid JSON or lacks a non-empty `linkset` array, OR a `rel="api-catalog"` link points to a broken/invalid target, OR the catalog is absent on a site matching the strict HTTP-API applicability trigger.
  - **N/A:** Catalog is absent (404 or soft-200 HTML) and no strict HTTP-API signal was observed on the site.
- **References:**
  - RFC 9727 (api-catalog): `https://www.rfc-editor.org/rfc/rfc9727`
  - RFC 9264 (Linkset): `https://www.rfc-editor.org/rfc/rfc9264`

### 6.4 `well-known.oauth-protected-resource`

- **Title:** `OAuth discovery metadata (RFC 9728 / RFC 8414) is valid`
- **Group:** `Capabilities`
- **Scope / Phase:** `site` / `after-pages`
- **Applicability Tier:** Tier 2 (OAuth challenge signal gated)
- **Discovery sources (checked in order):**
  1. `/.well-known/oauth-protected-resource` (RFC 9728, OAuth 2.0 Protected Resource Metadata)
  2. `/.well-known/oauth-authorization-server` (RFC 8414, OAuth 2.0 Authorization Server Metadata)
  3. Any `resource_metadata="<url>"` URI advertised in a `WWW-Authenticate: Bearer` header observed during the run (RFC 9728 Section 5.1).
- **Validation rules:**
  - HTTP 2xx, `!looksLikeHtml(body, contentType)`, valid JSON object.
  - For **RFC 9728** (`oauth-protected-resource` or `resource_metadata` target): must contain non-empty string `resource` (REQUIRED by RFC 9728 Section 2). Surface `authorization_servers` in `details` when present; if `authorization_servers` is present as a non-array or empty array, record a diagnostic note in `details` while keeping the check status `pass` (because RFC 9728 Section 2 defines `authorization_servers` as optional).
  - For **RFC 8414** (`oauth-authorization-server`): must contain non-empty string `issuer` AND at least one non-empty string endpoint (`authorization_endpoint`, `token_endpoint`, or `jwks_uri`).
- **Outcomes:**
  - **Pass:** At least one discovery source (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, or an observed `WWW-Authenticate` `resource_metadata` URI) returns valid RFC 9728 or RFC 8414 metadata JSON. Any broken or malformed secondary sources are recorded in `details` and do not override a valid source.
  - **Fail:** No valid RFC 9728 or RFC 8414 metadata source exists, AND either a probed endpoint returns a non-HTML 2xx response that fails JSON or required-field validation, OR the site emitted an HTTP `401` with `WWW-Authenticate: Bearer` (or `resource_metadata`).
  - **N/A:** Neither endpoint is present (404 or soft-200 HTML) and no OAuth `401` Bearer challenge was observed.
- **References:**
  - RFC 9728 (OAuth 2.0 Protected Resource Metadata): `https://www.rfc-editor.org/rfc/rfc9728`
  - RFC 8414 (OAuth 2.0 Authorization Server Metadata): `https://www.rfc-editor.org/rfc/rfc8414`

### 6.5 `well-known.agent-card`

- **Title:** `A2A Agent Card is valid when published`
- **Group:** `Capabilities`
- **Scope / Phase:** `site` / `before-pages`
- **Applicability Tier:** Tier 3 (Presence and validity gated)
- **Discovery sources (checked in order):**
  1. `/.well-known/agent-card.json` (canonical A2A v0.3+ / v1.0 path)
  2. `/.well-known/agent.json` (legacy pre-v0.3 A2A draft path, checked only if canonical path is absent or soft-200 HTML).
- **Validation rules:**
  - HTTP 2xx, `!looksLikeHtml(body, contentType)`, valid JSON object.
  - Required core fields: non-empty string `name`, non-empty string `description`, non-empty string `version`, `skills` array, AND at least one endpoint/capability field (`supportedInterfaces` non-empty array for A2A v1.0, non-empty string `url` for A2A v0.3, or `capabilities` object).
- **Outcomes:**
  - **Pass:** `/.well-known/agent-card.json` returns a valid A2A Agent Card JSON object.
  - **Warn:** `/.well-known/agent-card.json` is absent (404 or soft-200 HTML), and legacy `/.well-known/agent.json` returns a valid Agent Card (guides migration to `agent-card.json`).
  - **Fail:** No valid Agent Card exists at the probed path(s), and a non-HTML 2xx response at `/.well-known/agent-card.json` (or fallback `/.well-known/agent.json`) is invalid JSON or missing required Agent Card fields.
  - **N/A:** Both paths return non-2xx or soft-200 HTML.
- **References:**
  - Agent2Agent (A2A) Protocol specification: `https://a2a-protocol.org/`
  - RFC 8615 (Well-Known URIs): `https://www.rfc-editor.org/rfc/rfc8615`

---

## 7. Spec PR File Plan (TJ-2237)

### New Files Created

1. `docs/superpowers/specs/2026-12-11-tj-2237-well-known-capabilities-spec.md`
2. `packages/core/src/checks/site/wellKnownCapabilities.ts`
3. `packages/apps/docs/src/content/checks/well-known.agent-skills.md`
4. `packages/apps/docs/src/content/checks/well-known.mcp.md`
5. `packages/apps/docs/src/content/checks/well-known.api-catalog.md`
6. `packages/apps/docs/src/content/checks/well-known.oauth-protected-resource.md`
7. `packages/apps/docs/src/content/checks/well-known.agent-card.md`

### Existing Files Updated

1. `packages/core/src/scorecard/_imports.ts`
2. `packages/core/src/scorecard/draft.ts`
3. `packages/core/test/checks.site.test.ts`
4. `packages/apps/docs/src/lib/bulk-data.ts`
5. `packages/apps/docs/test/bulk-check-adoption.test.ts`
6. `packages/apps/docs/test/scorecard-diff.test.ts`

### Files Explicitly Not Modified in the Spec PR

- `packages/core/src/scorecard/v0_2.ts` (frozen manifest, never touched).
- `packages/core/src/scorecard/draft-changes.json` and `packages/core/test/draft-changes.test.ts` (post-merge `refresh-draft-diff` workflow generates PR-attributed entries).
- `packages/core/src/runner/runSite.ts` (the `CAPABILITY_SIGNALS_KEY` accumulator ships in TJ-2239 Impl PR).
- Any `README.md`.

---

## 8. Approved Decisions

1. **Tiered applicability (Option D):** `well-known.agent-skills` is universal (`pass`/`fail` plus `Link` / `<link>` discovery per TJ-2202, `-1` to `-2` pts on docs sites until published); `well-known.api-catalog` and `well-known.oauth-protected-resource` use strict HTTP-API and OAuth 401 gating; `well-known.mcp` and `well-known.agent-card` use presence/validity gating (`pass`/`fail`/`na`).
2. **Group and scope:** New site-level `Capabilities` group; legacy `/.well-known/ai-plugin.json` is explicitly omitted.
3. **Check IDs:** Keep the uniform `well-known.*` prefix across all five checks (`well-known.agent-skills`, `well-known.mcp`, `well-known.api-catalog`, `well-known.oauth-protected-resource`, `well-known.agent-card`).
4. **Release cadence:** Use the `docs(scorecard):` Conventional Commit prefix for this placeholder-only Spec PR so it does not cut an empty npm release; the TJ-2239 Impl PR uses `feat(core,docs):`.
