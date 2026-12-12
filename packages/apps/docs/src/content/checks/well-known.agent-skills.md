---
id: well-known.agent-skills
title: Agent skills manifest or link is published
group: Capabilities
scope: site
why: >
  Documentation sites, developer tools, and SaaS products increasingly ship reusable Agent Skills
  (SKILL.md bundles) so coding agents can follow exact workflows instead of guessing from prose.
  Publishing a machine-readable /.well-known/agent-skills/index.json manifest, or advertising a
  skill via an HTTP Link header or HTML <link> element, lets agents discover those skills
  automatically without manual setup.
references:
  - title: "Agent Skills specification"
    url: https://agentskills.io/
  - title: "RFC 8288: Web Linking"
    url: https://www.rfc-editor.org/rfc/rfc8288
---

> **Status: spec.** This check is pinned in the `0.3.0-draft` scorecard with a placeholder that returns N/A while the detector is implemented. The contract below is what it will assert once detection ships; it does not yet affect your score.

## How the check decides

The check runs once per site after pages have been fetched and checks two discovery sources in order:

1. `/.well-known/agent-skills/index.json` (checked under the site prefix first for subpath-hosted sites, then at the origin root).
2. HTTP `Link` headers and HTML `<link>` elements collected from crawled pages whose `rel` attribute contains `agent-skills`, `skill`, or an `agentskills.io` extension relation URI.

Every candidate URL must return HTTP 2xx and a non-HTML response (a soft-200 SPA shell or styled HTML 404 is rejected). JSON index targets (`index.json`, `rel="agent-skills"`, or JSON responses) must parse as a JSON object with a non-empty `skills` array where each entry has non-empty string `name`, `description`, and `url` fields. Both Cloudflare Agent Skills Discovery RFC v0.2.0+ manifests (`$schema`, `type`, `digest`) and v1.0 manifests are accepted. Direct markdown targets linked via `rel="skill"` must return non-HTML text with at least 50 trimmed characters.

- **Pass**: `/.well-known/agent-skills/index.json` returns a valid skills index, or at least one `Link` / `<link>` skill target resolves to a valid skills index or markdown skill document. Any broken or stale secondary sources are recorded in `details` and do not override a valid source.
- **Fail**: no valid source exists (neither a valid `/.well-known/agent-skills/index.json` nor a valid `Link` / `<link>` skill target, including when candidates return soft-200 HTML, fail JSON validation, or point to broken URLs).

This check applies to every site (universal Tier 1 check, alongside `llms-txt.exists` and `agents-md.exists`).

## How to implement it

Publish `/.well-known/agent-skills/index.json` at your origin root (or advertise your skills via HTTP `Link` / HTML `<link>` if you host on a shared subpath where you do not control the origin root).

### Pass

```json
{
  "$schema": "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
  "skills": [
    {
      "name": "example-cli",
      "type": "skill-md",
      "description": "Install, configure, and run the Example CLI.",
      "url": "https://example.com/skills/example-cli/SKILL.md",
      "digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  ]
}
```

Or advertise a skill index or `SKILL.md` directly on subpath-hosted pages:

```html
<link rel="agent-skills" href="/my-project/.well-known/agent-skills/index.json" type="application/json">
<!-- or point directly to a SKILL.md document -->
<link rel="skill" href="/my-project/SKILL.md" type="text/markdown">
```

### Fail

```html
<!-- Broken target or soft-200 HTML fallback does not pass -->
<link rel="skill" href="/skills/missing-SKILL.md">
```

Publishing no skills manifest or link, serving an HTML SPA fallback page with HTTP 200 at `/.well-known/agent-skills/index.json`, or advertising only links whose targets return 404 or invalid JSON (with no valid `index.json` or other valid skill link) fails the check.
