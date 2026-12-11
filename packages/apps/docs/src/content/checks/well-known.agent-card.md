---
id: well-known.agent-card
title: A2A Agent Card is valid when published
group: Capabilities
scope: site
why: >
  The Agent2Agent (A2A) Protocol uses /.well-known/agent-card.json so peer agents can discover an
  agent's identity, skills, supported interfaces, and authentication requirements before initiating
  tasks. Validating the card catches malformed manifests and legacy /.well-known/agent.json paths
  without penalizing sites that do not host an A2A agent.
references:
  - title: "Agent2Agent (A2A) Protocol specification"
    url: https://a2a-protocol.org/
  - title: "RFC 8615: Well-Known Uniform Resource Identifiers (URIs)"
    url: https://www.rfc-editor.org/rfc/rfc8615
---

> **Status: spec.** This check is pinned in the `0.3.0-draft` scorecard with a placeholder that returns N/A while the detector is implemented. The contract below is what it will assert once detection ships; it does not yet affect your score.

## How the check decides

The check runs once per site (in the `before-pages` phase) and probes two well-known paths in order:

1. `/.well-known/agent-card.json` (canonical A2A v0.3+ and v1.0 path).
2. `/.well-known/agent.json` (legacy pre-v0.3 A2A draft path, probed only if the canonical path is absent or returns soft-200 HTML).

When a path returns a non-HTML HTTP 2xx response (soft-200 HTML shells and styled HTML 404 pages are treated as absent), the body must parse as a JSON object with all required core fields: non-empty string `name`, non-empty string `description`, non-empty string `version`, a `skills` array, and at least one endpoint or capability field (`supportedInterfaces` as a non-empty array for A2A v1.0, a non-empty string `url` for A2A v0.3, or a `capabilities` object).

- **Pass**: `/.well-known/agent-card.json` returns a valid A2A Agent Card JSON object.
- **Warn**: `/.well-known/agent-card.json` is absent (404 or soft-200 HTML), and legacy `/.well-known/agent.json` returns a valid Agent Card (prompts migration to the canonical path).
- **Fail**: no valid Agent Card exists at the probed path(s), and a non-HTML 2xx response at `/.well-known/agent-card.json` (or fallback `/.well-known/agent.json`) is invalid JSON or missing required Agent Card fields.
- **N/A**: both paths return non-2xx or soft-200 HTML.

This check uses presence and validity gating (Tier 3) so documentation and content sites that do not run an A2A agent are not penalized.

## How to implement it

If your site exposes an A2A agent, publish its Agent Card at `/.well-known/agent-card.json` with `Content-Type: application/json`.

### Pass

```json
{
  "name": "Example Support Agent",
  "description": "Answers billing and account questions via the A2A protocol.",
  "version": "1.0.0",
  "supportedInterfaces": [
    {
      "url": "https://agent.example.com/a2a/v1",
      "protocolBinding": "HTTP+JSON",
      "protocolVersion": "1.0"
    }
  ],
  "skills": [
    {
      "id": "billing-lookup",
      "name": "Billing Lookup",
      "description": "Checks invoice status for an authenticated account."
    }
  ]
}
```

### Fail

```json
{
  "name": "Example Support Agent"
}
```

A non-HTML 2xx JSON response at `/.well-known/agent-card.json` missing `description`, `version`, `skills`, or an endpoint/capability field (`supportedInterfaces`, `url`, or `capabilities`) fails validation.
