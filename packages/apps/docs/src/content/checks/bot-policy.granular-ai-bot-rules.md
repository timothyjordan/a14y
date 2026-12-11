---
id: bot-policy.granular-ai-bot-rules
title: robots.txt defines explicit AI crawler rules
group: Discoverability
scope: site
why: >
  A robots.txt file with only User-agent: * treats every automated client the same, leaving your
  policy toward AI training crawlers and live retrieval agents implicit. Major AI operators publish
  separate user-agents for model training (such as GPTBot and ClaudeBot) and real-time search or
  user-triggered browsing (such as OAI-SearchBot, ChatGPT-User, Claude-SearchBot, and
  PerplexityBot). Naming AI crawlers explicitly makes your access policy intentional and clear.
references:
  - title: "RFC 9309: Robots Exclusion Protocol"
    url: https://www.rfc-editor.org/rfc/rfc9309
  - title: "OpenAI: Overview of OpenAI Crawlers"
    url: https://platform.openai.com/docs/bots
  - title: "Anthropic: Crawling data from the web"
    url: https://support.anthropic.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web
  - title: "Google: Google-Extended"
    url: https://developers.google.com/search/docs/crawling-indexing/overview-google-crawlers
  - title: "Perplexity: Perplexity Crawlers"
    url: https://docs.perplexity.ai/guides/bots
---

## How the check decides

The check loads `/robots.txt` (reusing the same fetch as `robots-txt.exists`). If `/robots.txt` is missing, unreachable, or returns a soft-200 HTML page, the check returns **N/A** so a missing `robots.txt` is not penalized twice.

When a real `robots.txt` is present, the check parses its RFC 9309 `User-agent:` groups (including consecutive `User-agent:` lines that share rules) and checks whether at least one group targets a recognized AI crawler token (case-insensitive exact match) with at least one rule directive (`Allow`, `Disallow` including empty `Disallow:`, `Content-Signal`, `Content-Usage`, or `Crawl-delay`).

Recognized AI crawler tokens:

- **OpenAI:** `GPTBot`, `OAI-SearchBot`, `ChatGPT-User`
- **Anthropic:** `ClaudeBot`, `Claude-SearchBot`, `Claude-User`, `anthropic-ai`
- **Google:** `Google-Extended`, `Google-CloudVertexBot`
- **Perplexity:** `PerplexityBot`, `Perplexity-User`
- **Common Crawl:** `CCBot`
- **Apple:** `Applebot-Extended`
- **Meta:** `Meta-ExternalAgent`, `Meta-ExternalFetcher`
- **ByteDance:** `Bytespider`
- **Amazon:** `Amazonbot`
- **Cohere:** `cohere-ai`, `cohere-training-data-crawler`
- **DuckDuckGo:** `DuckAssistBot`
- **Mistral:** `MistralAI-User`

Outcomes:

- **Pass**: `robots.txt` contains at least one rule group targeting a recognized AI crawler with at least one directive. Both explicit allow rules and explicit disallow rules pass; the check grades explicitness, not stance.
- **Fail**: `robots.txt` exists but relies solely on `User-agent: *` (or non-AI crawlers such as `Googlebot`) without explicit rules for any recognized AI crawler.
- **N/A**: `/robots.txt` is absent, unreachable, or returns HTML instead of plain text.

## How to implement it

Add explicit `User-agent:` blocks for the AI crawlers relevant to your site. For example, many documentation sites allow live search and user-triggered agents while stating an explicit choice on training crawlers.

### Pass (explicit allow for retrieval, disallow for training)

```text
User-agent: *
Allow: /

User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: Claude-SearchBot
User-agent: Claude-User
User-agent: PerplexityBot
Allow: /

User-agent: GPTBot
User-agent: ClaudeBot
User-agent: CCBot
Disallow: /
```

### Pass (explicit allow for all named AI crawlers)

```text
User-agent: *
Allow: /

User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ClaudeBot
User-agent: Google-Extended
Allow: /
```

### Fail (blanket wildcard only)

```text
User-agent: *
Allow: /

Sitemap: https://example.com/sitemap.xml
```

No named AI crawler has an explicit `User-agent:` block, so the site's AI crawler policy is implicit.
