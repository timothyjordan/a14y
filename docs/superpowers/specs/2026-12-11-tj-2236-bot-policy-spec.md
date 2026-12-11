# Spec & Implementation Plan: Bot Access Control & AI Preferences Checks (TJ-2236)

**Issue:** TJ-2236 (Phase 1, Spec PR, docs-first)
**Status:** Approved
**Target scorecard:** `0.3.0-draft` (`packages/core/src/scorecard/draft.ts`)
**Branch:** `docs/tj-2236-bot-policy-spec`
**Workflow:** Docs-first two-PR split per `AGENTS.md` and `CONTRIBUTING.md`. This Spec PR lands the check documentation pages, `draft.ts` pins, `na`-returning `'1.0.0'` stubs, registry wiring, and docs/core test updates. A follow-up Implementation PR replaces the stubs with real detectors without changing `draft.ts` or check IDs.

## 1. Summary of Approved Design Decisions

1. **Add two site-level checks to `0.3.0-draft`:**
   - `bot-policy.content-signals`: checks that a site declares AI content usage preferences using either Cloudflare `Content-Signal` (`robots.txt`) or IETF AIPREF `Content-Usage` (`robots.txt` and/or HTTP response header). Policy-neutral: allowing or disallowing AI training both pass when syntactically valid.
   - `bot-policy.granular-ai-bot-rules`: checks that `robots.txt` defines explicit `User-agent:` rule groups for named AI crawlers rather than relying solely on a blanket `User-agent: *` policy. Policy-neutral and returns `na` when `robots.txt` is absent or soft-200 HTML.
2. **Group placement: `Discoverability`:**
   - Both checks belong to `group: 'Discoverability'` in `v0.3.0-draft`, keeping them alongside `robots-txt.exists`, `robots-txt.allows-ai-bots`, and `robots-txt.allows-llms-txt`, avoiding a thin 2-check site group, and preserving a14y's vendor-neutral taxonomy.
   - `THEME_RULES` in `packages/apps/docs/src/lib/bulk-data.ts` maps `^bot-policy\.` to `Discoverability`.
3. **Defer `bot-policy.web-bot-auth` (RFC 9421) to `v0.4.0` (tracked in `TJ-2266`):**
   - Web Bot Auth's well-known JWKS directory (`/.well-known/http-message-signatures-directory`) is published by bot operators, not audited origin sites, and origin-side verification cannot be tested deterministically by a stateless, keyless local CLI and MV3 browser extension. See Section 5 for full rationale and `v0.4.0` re-entry criteria.
4. **Clean up three stale stub comments in `packages/core/src/scorecard/draft.ts`:**
   - `per-check-mean-v1`, the three Google-AIO checks (`html.ssr-content`, `discovery.no-duplicate-content`, `http.no-interstitial`), and `discovery.in-page-link` are all implemented in `main`, so their comments in `draft.ts` are updated to remove stale placeholder notes.
5. **Preserve all published immutability invariants:**
   - Zero edits to `packages/core/src/scorecard/v0_2.ts`, zero edits to existing `'1.0.0'` implementations, and zero hand-edits to `packages/core/src/scorecard/draft-changes.json` (which is reconciled post-merge by the `refresh-draft-diff` workflow).

## 2. Check Group Placement

- `group` is a cosmetic display bucket on `CheckSpec` and does not affect scoring.
- Existing site checks all live under `Discoverability`, including `robots-txt.exists`, `robots-txt.allows-ai-bots`, and `robots-txt.allows-llms-txt`.
- Changing an existing check's `group` would retroactively alter how frozen `v0.2.0` renders on `/scorecards/0.2.0/`.
- Placing both `bot-policy.*` checks in `Discoverability` keeps all five `robots.txt` and bot-policy checks under one heading in `v0.3.0-draft`. If `v0.4.0` expands bot-policy coverage to four or more checks, splitting out a dedicated `Bot access control` group later is a non-breaking cosmetic change.

## 3. Check 1 Specification: `bot-policy.content-signals`

### 3.1 Metadata

- **ID:** `bot-policy.content-signals`
- **Scope:** `site`
- **Phase:** `after-pages`
- **Group:** `Discoverability`
- **Name:** `Site declares AI content usage preferences`
- **Implementation version:** `'1.0.0'`

### 3.2 Rationale and policy neutrality

Traditional `robots.txt` `Allow` and `Disallow` lines control whether a crawler may fetch a path, not what an operator may do with the fetched content afterward (search indexing, real-time RAG grounding, or model training). Two machine-readable preference mechanisms fill that gap:

1. **Cloudflare Content Signals** (`contentsignals.org`): `Content-Signal:` directives inside `robots.txt`.
2. **IETF AIPREF** (`draft-ietf-aipref-vocab` and `draft-ietf-aipref-attach`): `Content-Usage:` directives inside `robots.txt` and/or a `Content-Usage` HTTP response header.

**Policy-neutrality rule:** This check grades presence and syntactic validity, never the publisher's policy stance. A site declaring `ai-train=no` or `train-ai=n` passes identically to a site declaring `ai-train=yes` or `train-ai=y`. Publishers have legitimate commercial and legal reasons to allow or restrict AI training and grounding. The failure mode is leaving usage terms undeclared or publishing malformed directives that compliant crawlers must discard. Whether major AI crawlers can fetch the site root at all continues to be measured separately by `robots-txt.allows-ai-bots`.

### 3.3 Supported standards and exact grammar

#### Surface 1: Cloudflare `Content-Signal` in `robots.txt`

- **Directive name:** `Content-Signal` (matched case-insensitively before `:`, per RFC 9309 field-name matching).
- **Comments and whitespace:** Strip inline `#` comments to end of line and trim surrounding whitespace before parsing.
- **Value grammar:** Comma-separated `key=value` pairs. Whitespace around `,` and `=` is allowed.
- **Recognized keys (case-insensitive, normalized lowercase):**
  - `search` (traditional search indexing, hyperlinks, and brief snippets)
  - `ai-input` (real-time model input such as RAG, grounding, and generative answers)
  - `ai-train` (training or fine-tuning AI models)
- **Recognized values (case-insensitive, normalized lowercase):** `yes` or `no`.
- **Unknown extension keys:** Additional well-formed `key=value` pairs are tolerated without failing, provided at least one recognized key (`search`, `ai-input`, `ai-train`) is present with a valid value (`yes` or `no`) and every pair in the directive is syntactically well-formed (`token=token`).
- **Invalid syntax examples (trigger `warn`):**
  - Empty value (`Content-Signal:`)
  - Missing `=` or empty key/value (`Content-Signal: ai-train`, `Content-Signal: ai-train=`)
  - Invalid value on a recognized key (`Content-Signal: ai-train=false`, `Content-Signal: search=y`, `Content-Signal: ai-input=1`)
  - Only unrecognized keys (`Content-Signal: training=no`)

#### Surface 2: IETF AIPREF `Content-Usage` in `robots.txt`

Per `draft-ietf-aipref-attach` and `draft-ietf-aipref-vocab`:

- **Directive name:** `Content-Usage` (matched case-insensitively before `:`).
- **Optional path pattern:** `Content-Usage: [path-pattern SP+] <sf-dictionary>`, where an optional leading path pattern starts with `/` (for example `Content-Usage: / train-ai=n, ai-use=y, search=y` or `Content-Usage: /docs/ train-ai=y`). When omitted, the preference applies to the enclosing `User-agent:` group (for example `Content-Usage: train-ai=n, search=y`).
- **Value grammar:** RFC 9651 Structured Field Dictionary (`key=value` members separated by `,`, with optional RFC 9651 parameters such as `;...` on members).
- **Recognized keys (strictly lowercase per RFC 9651 and `draft-ietf-aipref-vocab`):**
  - `train-ai` (model training or modifying learned parameters)
  - `ai-use` (real-time AI input, RAG, or grounding)
  - `search` (search indexing pointing back to the source)
- **Recognized values (strictly lowercase RFC 9651 tokens):** `y` or `n`.
- **Unknown extension keys:** Additional valid RFC 9651 dictionary members are tolerated alongside at least one recognized key with a valid value.
- **Invalid syntax examples (trigger `warn`):**
  - Empty value (`Content-Usage:`)
  - Uppercase key or value (`Content-Usage: Train-AI=n`, `Content-Usage: train-ai=N`)
  - Wrong value vocabulary (`Content-Usage: train-ai=no`, `Content-Usage: search=yes`, `Content-Usage: train-ai=false`)
  - No recognized vocabulary key present (`Content-Usage: foo=n`)
  - Malformed Structured Field Dictionary syntax (unbalanced quotes, missing value, trailing invalid token)

#### Surface 3: IETF AIPREF `Content-Usage` HTTP response header

Per `draft-ietf-aipref-attach`:

- **Header name:** `Content-Usage` (matched case-insensitively via `Headers.get('content-usage')`).
- **Where inspected:**
  - During a normal `validate()` or `validateMulti()` run, `runSite.ts` already fetches the audited entry URL (in both `page` and `site` modes) and the site root (when crawled in `site` mode). Recording the entry/root response's `Content-Usage` header (if present) into `ctx.shared` during `handlePage` lets this `after-pages` site check inspect the HTTP header with zero extra network requests.
  - When `runSite.ts` has not populated the shared key (for example, standalone unit tests calling the check directly), the implementation falls back to a single `HEAD` request (retrying with `GET` on `405` or `501`) against the first reachable candidate in `wellKnownCandidates(ctx, ['/'])`.
- **Value grammar:** Identical to Surface 2 without a path-pattern prefix (RFC 9651 Structured Field Dictionary, keys `train-ai`, `ai-use`, `search`, values `y` or `n`).

#### Soft-200 HTML guard on `robots.txt`

If `/robots.txt` returns HTTP 200 with an HTML body (`looksLikeHtml(body, contentType)` is true), ignore the `robots.txt` body when scanning for `Content-Signal` and `Content-Usage` directives so an HTML error shell cannot produce false positives or spurious parse warnings. The check still inspects the HTTP `Content-Usage` header on the entry/root page.

### 3.4 Outcome matrix (`pass` / `warn` / `fail` / `na`)

| Status | Condition | Example message |
|---|---|---|
| **`pass`** | At least one valid `Content-Signal` (in `robots.txt`) or valid `Content-Usage` (in `robots.txt` or HTTP header) is found, declaring at least one recognized key with a valid value, and no malformed `Content-Signal` or `Content-Usage` declaration was found on any inspected surface. | `Declared via robots.txt Content-Signal (search=yes, ai-input=yes, ai-train=no)` |
| **`warn`** | At least one `Content-Signal` or `Content-Usage` directive or header is present on an inspected surface, indicating publisher intent, but one or more declarations are malformed (empty value, invalid value token, wrong casing in `Content-Usage`, no recognized key, or unparseable syntax). Applies even if another declaration on the site is valid so broken directives are not hidden. | `Malformed Content-Signal in robots.txt: invalid value "false" for ai-train (expected yes or no)` |
| **`fail`** | At least one surface was reachable (valid `robots.txt` or entry/root HTTP response), and neither `robots.txt` nor the entry/root HTTP response headers contain any `Content-Signal` or `Content-Usage` declaration. Missing `robots.txt` is not `na` here because `Content-Usage` can be served via HTTP header without `robots.txt`. | `No Content-Signal or Content-Usage preference declared in robots.txt or HTTP headers` |
| **`na`** | In Spec PR stub: always returns `na` (`spec placeholder: detection ships in the impl PR`). In real `1.0.0` implementation: returns `na` only if neither `/robots.txt` nor the entry/root page produced an HTTP response (complete network failure). | `spec placeholder: detection ships in the impl PR` |

### 3.5 Structured `details` payload (for Implementation PR)

```ts
{
  sources: Array<'robots-txt:content-signal' | 'robots-txt:content-usage' | 'http:content-usage'>;
  signals: Record<string, string>;
  malformed?: string[];
}
```

## 4. Check 2 Specification: `bot-policy.granular-ai-bot-rules`

### 4.1 Metadata

- **ID:** `bot-policy.granular-ai-bot-rules`
- **Scope:** `site`
- **Phase:** `before-pages` (default; omitted on `CheckImpl`)
- **Group:** `Discoverability`
- **Name:** `robots.txt defines explicit AI crawler rules`
- **Implementation version:** `'1.0.0'`

### 4.2 Rationale and relationship to `robots-txt.allows-ai-bots`

The existing `robots-txt.allows-ai-bots` check (frozen in `v0.2.0`) asks whether `GPTBot`, `ClaudeBot`, `CCBot`, and `Google-Extended` are allowed to fetch `/`. A site with only `User-agent: *\nAllow: /` passes `robots-txt.allows-ai-bots` implicitly without ever stating an AI crawler policy.

Major AI operators split crawlers by purpose:

- **Training / corpus crawlers:** `GPTBot`, `ClaudeBot`, `anthropic-ai`, `Google-Extended`, `CCBot`, `Applebot-Extended`, `Meta-ExternalAgent`, `Bytespider`, `Amazonbot`, `cohere-ai`, `cohere-training-data-crawler`.
- **Search, live retrieval, and user-triggered agents:** `OAI-SearchBot`, `ChatGPT-User`, `Claude-SearchBot`, `Claude-User`, `PerplexityBot`, `Perplexity-User`, `Google-CloudVertexBot`, `Meta-ExternalFetcher`, `DuckAssistBot`, `MistralAI-User`.

Explicit `User-agent:` sections for named AI crawlers let site owners separate training crawlers from live search and user-triggered retrieval agents, or make an explicit allow/disallow choice rather than relying on a blanket `User-agent: *` fallback.

**Policy-neutrality rule:** Explicit `Allow:`, `Disallow:` (including empty `Disallow:`), `Content-Signal:`, `Content-Usage:`, or `Crawl-delay:` rules for a recognized AI crawler all satisfy the check.

### 4.3 Canonical recognized AI crawler list and RFC 9309 group parsing

The check parses `robots.txt` into RFC 9309 record groups (Section 2.2.1):

1. Strip `#` comments to end of line and trim whitespace.
2. Consecutive `User-agent:` lines belong to the same group and share all subsequent rule lines (`Allow`, `Disallow`, `Content-Signal`, `Content-Usage`, `Crawl-delay`) until the next `User-agent:` line that appears after at least one rule line (or end of file).
3. Match each `User-agent:` product token case-insensitively by exact token equality (not substring match) against the canonical 21-bot list:

| Operator | Training / corpus crawlers | Search / live-retrieval / agent crawlers |
|---|---|---|
| OpenAI | `GPTBot` | `OAI-SearchBot`, `ChatGPT-User` |
| Anthropic | `ClaudeBot`, `anthropic-ai` | `Claude-SearchBot`, `Claude-User` |
| Google | `Google-Extended` | `Google-CloudVertexBot` |
| Perplexity | (none separate) | `PerplexityBot`, `Perplexity-User` |
| Common Crawl | `CCBot` | (none) |
| Apple | `Applebot-Extended` | (none) |
| Meta | `Meta-ExternalAgent` | `Meta-ExternalFetcher` |
| ByteDance | `Bytespider` | (none) |
| Amazon | `Amazonbot` | (none) |
| Cohere | `cohere-ai`, `cohere-training-data-crawler` | (none) |
| DuckDuckGo | (none) | `DuckAssistBot` |
| Mistral | (none) | `MistralAI-User` |

A matched `User-agent:` group must contain at least one rule directive (`Allow`, `Disallow`, `Content-Signal`, `Content-Usage`, or `Crawl-delay`; an empty `Disallow:` line counts as a valid RFC 9309 allow-all directive). A bare `User-agent: GPTBot` line with zero directives before the end of the file does not express a rule and does not pass.

### 4.4 Outcome matrix (`pass` / `fail` / `na`)

| Status | Condition | Example message |
|---|---|---|
| **`pass`** | `/robots.txt` returns a real 2xx non-HTML file and contains at least one RFC 9309 rule group targeting a recognized AI crawler `User-agent` with at least one rule directive. | `Explicit rules for: GPTBot, OAI-SearchBot, ClaudeBot` |
| **`fail`** | `/robots.txt` returns a real 2xx non-HTML file, but only defines `User-agent: *` (and/or non-AI bots like `Googlebot` or `Bingbot`) with no valid rule group targeting any recognized AI crawler. | `No explicit User-agent rules for named AI crawlers (only blanket or non-AI rules)` |
| **`na`** | In Spec PR stub: always returns `na` (`spec placeholder: detection ships in the impl PR`). In real `1.0.0` implementation: `/robots.txt` is missing (non-2xx or unreachable) or returns soft-200 HTML (`looksLikeHtml(body, contentType)` is true), so a missing `robots.txt` is penalized once by `robots-txt.exists`, not twice. | `spec placeholder: detection ships in the impl PR` |

### 4.5 Structured `details` payload (for Implementation PR)

```ts
{
  matchedBots: string[];
  rulesByBot: Record<
    string,
    {
      allow: string[];
      disallow: string[];
      contentSignals?: string[];
      contentUsage?: string[];
    }
  >;
}
```

## 5. Deferral of `bot-policy.web-bot-auth` (RFC 9421)

`bot-policy.web-bot-auth` is deferred to `v0.4.0` (tracked in `TJ-2266`) and is not pinned in `v0.3.0-draft`.

### Technical reasons

1. **Bot-side vs origin-side architectural mismatch:** Web Bot Auth (IETF `web-bot-auth`, built on RFC 9421 HTTP Message Signatures) defines `/.well-known/http-message-signatures-directory` as a JWKS endpoint hosted by bot operators so origin servers can verify outgoing signed requests from those bots. Websites audited by a14y are origins, not bot operators. Checking `/.well-known/http-message-signatures-directory` on audited websites tests the wrong side of the protocol and fails almost every legitimate origin with no valid remediation.
2. **Active signed probes break a14y's stateless client architecture and CLI/extension parity:** Testing whether an origin verifies incoming RFC 9421 signed requests requires sending a cryptographically signed request whose `Signature-Agent` points to a live, publicly reachable `/.well-known/http-message-signatures-directory` hosting the matching public key. a14y runs locally via `npx a14y` and inside a Chrome MV3 extension with strict parity and no hosted backend requirement. Distributing a private signing key in open-source client code is insecure, and requiring a central signing proxy breaks local, offline, and CI operation.
3. **Passive origin-side signaling is not yet standardized or deployed:** RFC 9421 defines an `Accept-Signature` response header, but there is no widely adopted origin convention emitting `Accept-Signature` with `tag="web-bot-auth"` on standard 200 OK HTML responses. Pinning an immature or vendor-specific heuristic into immutable `v0.3.0` would violate a14y's vendor neutrality.

### Re-entry criteria for `v0.4.0` (`TJ-2266`)

Reconsider `bot-policy.web-bot-auth` when both conditions hold:

1. IETF `web-bot-auth` finalizes a passive, deterministic origin-side advertisement signal (such as a standardized `Accept-Signature` profile or well-known origin policy field) that a stateless, keyless local CLI and MV3 browser extension can verify without a hosted signing service.
2. Independent (non-Cloudflare) CDNs, WAFs, and origin frameworks support emitting that signal so non-Cloudflare sites have a clear, vendor-neutral remediation path.

## 6. Stale Comments Cleanup in `packages/core/src/scorecard/draft.ts`

This Spec PR also cleans up three stale stub comments in `packages/core/src/scorecard/draft.ts` for features already implemented in `main`:

1. `scoringMethodology: 'per-check-mean-v1'`: remove the stale note claiming `computeScore()` returns `flat-pool-v1` as a stub (`perCheckMeanScore()` is implemented in `packages/core/src/score/compute.ts`).
2. `html.ssr-content`, `discovery.no-duplicate-content`, `http.no-interstitial`: remove the stale `Spec PR` placeholder note (detectors shipped in `#65`).
3. `discovery.in-page-link`: remove the stale `Spec PR` placeholder note (detector shipped in `#68`).

## 7. Follow-Up Implementation PR Blueprint

Once TJ-2236 merges, the follow-up Implementation PR will replace the two `'1.0.0'` stubs without touching `draft.ts` or check IDs:

1. `packages/core/src/checks/site/robotsTxt.ts`: export `loadRobotsTxt` and `RobotsTxtResource` and include optional `contentType?: string` without altering frozen `1.0.0` `robots-txt.*` behavior.
2. `packages/core/src/runner/runSite.ts`: record the `Content-Usage` HTTP response header observed on the audited entry URL and/or site root into `ctx.shared` during `handlePage` so `bot-policy.content-signals` adds zero extra network requests.
3. `packages/core/src/checks/site/botPolicy.ts`: implement deterministic, ReDoS-safe parsers for `Content-Signal`, `Content-Usage` (in `robots.txt` and HTTP headers), and RFC 9309 `User-agent:` record groups matched against the 21-bot list, guarded by `looksLikeHtml(r.body, r.contentType)`.
4. Tests: add unit, property-based, adversarial, and multi-scorecard runner tests verifying `0.3.0-draft` evaluation while `0.2.0` stays frozen.
