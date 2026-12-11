---
id: bot-policy.content-signals
title: Site declares AI content usage preferences
group: Discoverability
scope: site
why: >
  Traditional robots.txt Allow and Disallow lines only control whether a crawler can fetch a URL,
  not how that content may be used afterward for search indexing, real-time AI grounding (RAG), or
  model training. Machine-readable usage preferences (Cloudflare Content Signals and IETF AIPREF
  Content-Usage) let publishers state those boundaries unambiguously. This check grades clarity
  and valid syntax, not policy stance: allowing or disallowing AI training both pass.
references:
  - title: "Content Signals specification"
    url: https://contentsignals.org/
  - title: "IETF AIPREF: A Vocabulary for Expressing AI Usage Preferences (draft-ietf-aipref-vocab)"
    url: https://datatracker.ietf.org/doc/draft-ietf-aipref-vocab/
  - title: "IETF AIPREF: Associating Preferences with Content (draft-ietf-aipref-attach)"
    url: https://datatracker.ietf.org/doc/draft-ietf-aipref-attach/
  - title: "RFC 9651: Structured Field Values for HTTP"
    url: https://www.rfc-editor.org/rfc/rfc9651
---

## How the check decides

The check inspects two surfaces for machine-readable AI content usage preferences:

1. **`robots.txt`** (ignoring soft-200 HTML responses) for either:
   - Cloudflare `Content-Signal:` directives using comma-separated `key=value` pairs with recognized keys (`search`, `ai-input`, `ai-train`) and values `yes` or `no`.
   - IETF AIPREF `Content-Usage:` directives (with an optional leading path pattern such as `/`) using RFC 9651 Structured Field Dictionary syntax with lowercase recognized keys (`train-ai`, `ai-use`, `search`) and lowercase values `y` or `n`.
2. **HTTP response headers** on the audited entry or site root page for an IETF AIPREF `Content-Usage` header using RFC 9651 Structured Field Dictionary syntax (`train-ai`, `ai-use`, `search` with values `y` or `n`).

Outcomes:

- **Pass**: at least one valid `Content-Signal` or `Content-Usage` declaration is found with at least one recognized key and valid value, and no malformed `Content-Signal` or `Content-Usage` declaration is present on the inspected surfaces. Both permissive (`ai-train=yes` / `train-ai=y`) and restrictive (`ai-train=no` / `train-ai=n`) policies pass.
- **Warn**: a `Content-Signal` or `Content-Usage` directive or header is present, but it has invalid syntax, invalid values (for example `ai-train=false` instead of `no`, or `train-ai=yes` instead of `y`), wrong casing in `Content-Usage`, or no recognized vocabulary key.
- **Fail**: neither `robots.txt` nor the inspected HTTP response headers declare any `Content-Signal` or `Content-Usage` preference. Missing `robots.txt` still fails unless an HTTP `Content-Usage` header is served.
- **N/A**: neither `robots.txt` nor the entry/root page could be reached due to a network failure.

## How to implement it

Declare your site's preferences using either IETF AIPREF `Content-Usage` (in `robots.txt` or as an HTTP response header) or Cloudflare `Content-Signal` (in `robots.txt`). Pick the values that match your actual policy.

### Pass (IETF AIPREF HTTP header)

```http
HTTP/1.1 200 OK
Content-Type: text/html; charset=utf-8
Content-Usage: train-ai=n, ai-use=y, search=y
```

### Pass (IETF AIPREF in robots.txt)

```text
User-agent: *
Allow: /
Content-Usage: / train-ai=n, ai-use=y, search=y
```

### Pass (Cloudflare Content Signals in robots.txt)

```text
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /
```

### Warn (malformed directive)

```text
User-agent: *
Content-Signal: ai-train=false, search=1
Allow: /
```

The publisher declared a `Content-Signal` line, but `false` and `1` are not valid values (`yes` and `no` are required).

### Fail

```text
User-agent: *
Allow: /
```

No `Content-Signal` or `Content-Usage` directive is declared in `robots.txt`, and no `Content-Usage` HTTP header is served.
