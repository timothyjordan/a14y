# TJ-917 Spec: Migrate a14y.dev to Cloudflare Workers with Static Assets

## Goal

Move `a14y.dev` from GitHub Pages to Cloudflare Workers with Static Assets and close the remaining four failing checks under Scorecard `v0.3.0`, taking `a14y.dev` to `100 / 100`.

## Baseline Audit (`a14y@0.4.37 --scorecard 0.3.0`)

Four checks fail on `https://a14y.dev` while hosted on GitHub Pages:

1. `markdown.content-negotiation`: returns `text/html; charset=utf-8` when requested with `Accept: text/markdown`.
2. `markdown.canonical-header`: `.md` mirrors have no `Link: <...>; rel="canonical"` response header.
3. `bot-policy.content-signals`: no `Content-Signal` or `Content-Usage` preference is declared in `robots.txt` or HTTP headers.
4. `bot-policy.granular-ai-bot-rules`: `robots.txt` contains only `User-agent: *` with no named AI crawler groups.

GitHub Pages does not support response-header customization or content negotiation based on `Accept`, so migrating to Cloudflare Workers with Static Assets is required to close checks 1 and 2 and to emit HTTP `Content-Usage` headers.

## Rollout Strategy (Two PRs)

To avoid downtime on `a14y.dev`, the migration splits into two PRs:

- **PR 1 (this change): Staging on `workers.dev` and bot-policy updates.**
  - Add `wrangler` as a `devDependency` in `@a14y/docs` with a `types:cf` script.
  - Add `packages/apps/docs/wrangler.jsonc` configured for `workers_dev: true` (no custom domain `routes` yet).
  - Add `packages/apps/docs/src/worker.ts` implementing host canonicalization, `Accept: text/markdown` negotiation, canonical `Link` headers on `.md` mirrors, `Vary: Accept`, and `Content-Usage` headers.
  - Update `packages/apps/docs/src/integrations/discovery-files.ts` so `robots.txt` emits explicit AI crawler rules, Cloudflare `Content-Signal`, and IETF AIPREF `Content-Usage`.
  - Keep `.github/workflows/deploy-docs.yml` and `packages/apps/docs/public/CNAME` untouched so GitHub Pages continues serving `a14y.dev` until staging is verified at `100 / 100`.
- **PR 2 (cutover): Custom domain, DNS, and CI deployment.**
  - Add `routes` for `a14y.dev` and `www.a14y.dev` (`custom_domain: true`) in `wrangler.jsonc`.
  - Update `.github/workflows/deploy-docs.yml` to deploy with `cloudflare/wrangler-action@v3` and remove `packages/apps/docs/public/CNAME`.
  - Remove legacy GitHub Pages `A`, `AAAA`, and `www` `CNAME` DNS records (preserving `MX` and `TXT` records) and verify `100 / 100` on `https://a14y.dev`.

## Worker Design (`packages/apps/docs/src/worker.ts`)

### Configuration (`packages/apps/docs/wrangler.jsonc`)

- `name`: `"a14y"`
- `main`: `"./src/worker.ts"`
- `compatibility_date`: `"2026-12-13"`
- `compatibility_flags`: `["nodejs_compat"]`
- `workers_dev`: `true` (PR 2 attaches custom domain routes)
- `observability`: logs enabled (`head_sampling_rate: 1`) and traces enabled (`head_sampling_rate: 0.01`)
- `assets`:
  - `directory`: `"./dist"`
  - `binding`: `"ASSETS"`
  - `html_handling`: `"auto-trailing-slash"`
  - `not_found_handling`: `"404-page"`
  - `run_worker_first`: `["/*", "!/_astro/*", "!/brand/*", "!/leaderboard/*.png", "!/favicon.ico"]`
- Generated binding types live in `packages/apps/docs/worker-configuration.d.ts` via `npx wrangler types`.

### Request Handling

1. **Host canonicalization:** Requests to `www.a14y.dev` receive a `301` redirect to `https://a14y.dev<pathname><search>`. Staging hosts (`*.workers.dev`) and local hosts (`localhost`, `127.0.0.1`) are not redirected.
2. **Canonical origin:** Canonical `Link` URLs use `https://a14y.dev` when the request host is `a14y.dev`, and `url.origin` on staging or local hosts.
3. **Method gating:** Content negotiation and markdown header decoration run only for `GET` and `HEAD`. Other methods pass directly to `env.ASSETS.fetch(request)`.
4. **RFC 9110 `Accept` parsing:** A request prefers markdown only when `text/markdown` or `text/x-markdown` is explicitly listed with `q > 0` and its highest quality value is greater than or equal to the explicit `text/html` quality value (`0` if `text/html` is absent). Wildcard ranges (`*/*`, `text/*`) never trigger markdown by themselves, so browsers sending `*/*` or `text/html, */*` always receive HTML.
5. **Negotiated markdown on HTML page routes:**
   - Map `/` to `/index.md` and `/<path>/` or `/<path>` to `/<path>.md`. Skip non-page static extensions (such as `.txt`, `.xml`, `.json`, `.html`, `.css`, `.js`, images, and fonts) when the pathname has no trailing slash.
   - Fetch the candidate mirror from `env.ASSETS.fetch()`.
   - When the mirror returns `200` with a non-HTML `Content-Type` (or `304`), return it with `Content-Type: text/markdown; charset=utf-8` (for `200`), `Vary: Accept`, `Link: <<canonicalOrigin><canonicalPath>>; rel="canonical"`, and `Content-Usage: train-ai=y, ai-use=y, search=y`.
   - If no mirror exists (such as `404`) or the asset returned HTML, cancel the discarded body stream and fall back to the normal HTML response from `env.ASSETS.fetch(request)`.
6. **Direct `.md` requests:**
   - Fetch from `env.ASSETS.fetch(request)`.
   - On `200` non-HTML (or `304`), set `Content-Type: text/markdown; charset=utf-8` (for `200`) and `Content-Usage: train-ai=y, ai-use=y, search=y`.
   - For page mirrors (all `.md` paths except standalone discovery files `/AGENTS.md`, `/sitemap.md`, and `/.well-known/*`), also set `Link: <<canonicalOrigin><canonicalPath>>; rel="canonical"` where `/index.md` maps to `/` and `/<path>.md` maps to `/<path>/`. For retired `-draft` scorecard pointer stubs whose stable release mirror exists in `ASSETS` (such as `/scorecards/0.3.0-draft.md`), point the canonical `Link` at the shipped stable route (`/scorecards/0.3.0/`).
7. **HTML responses:** When `env.ASSETS.fetch(request)` returns a response whose `Content-Type` starts with `text/html`, append `Accept` to `Vary` (without duplicating existing tokens) and set `Content-Usage: train-ai=y, ai-use=y, search=y`.
8. **HEAD handling and errors:** `HEAD` responses never include a body. Unexpected errors are caught, logged as structured JSON via `console.error`, and returned as `500`.

## Discovery Files Update (`robots.txt`)

Update `packages/apps/docs/src/integrations/discovery-files.ts` to emit:

- Explicit `Allow: /` groups for named AI crawlers: `GPTBot`, `OAI-SearchBot`, `ClaudeBot`, `Claude-SearchBot`, `PerplexityBot`, and `Google-Extended`.
- A `User-agent: *` group with:
  - `Content-Signal: search=yes, ai-input=yes, ai-train=yes`
  - `Content-Usage: train-ai=y, ai-use=y, search=y`
  - `Allow: /`
- `Sitemap: https://a14y.dev/sitemap.xml`

This keeps all existing `robots-txt.*` checks passing while satisfying `bot-policy.content-signals` and `bot-policy.granular-ai-bot-rules` with zero warnings.

## Verification

- Unit tests in `packages/apps/docs/test/worker.test.ts` covering `Accept` parsing, negotiated markdown, HTML fallback, direct `.md` canonical headers, standalone `.md` files, `www` redirect vs staging hosts, `HEAD`, `Vary` preservation, `Content-Usage`, and error handling.
- Updated discovery-file unit and E2E tests verifying the new `robots.txt` directives.
- Full monorepo build (`npm run build --workspaces --if-present`), unit tests (`npm test`), and docs Playwright E2E suite (`npm run test:e2e --workspace @a14y/docs`).
- Local end-to-end verification running `a14y check --mode site --scorecard 0.3.0 --no-telemetry` against the built site served by `wrangler dev`, confirming a `100 / 100` score.
