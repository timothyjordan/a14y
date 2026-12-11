---
id: well-known.mcp
title: MCP Server Card is valid when published
group: Capabilities
scope: site
why: >
  Model Context Protocol (MCP) Server Cards let AI clients discover a site's MCP server endpoint,
  transport, and declared capabilities from a static JSON document before opening a live session.
  Validating the card catches malformed JSON, broken links, and soft-200 HTML fallbacks without
  penalizing sites that do not run an MCP server.
references:
  - title: "Model Context Protocol"
    url: https://modelcontextprotocol.io/
  - title: "RFC 8615: Well-Known Uniform Resource Identifiers (URIs)"
    url: https://www.rfc-editor.org/rfc/rfc8615
---

> **Status: spec.** This check is pinned in the `0.3.0-draft` scorecard with a placeholder that returns N/A while the detector is implemented. The contract below is what it will assert once detection ships; it does not yet affect your score.

## How the check decides

The check runs once per site after pages have been fetched and inspects these discovery sources in order:

1. `/.well-known/mcp/server-card.json` (canonical MCP Server Card path)
2. `/.well-known/mcp.json` (widely deployed variant)
3. `/.well-known/mcp` (bare well-known endpoint)
4. HTTP `Link` headers and HTML `<link>` elements collected from crawled pages whose `rel` attribute contains `mcp-server-card` or `mcp`.

When a candidate returns a non-HTML HTTP 2xx response (soft-200 HTML shells and styled HTML 404 pages are treated as absent), the body must parse as a JSON object that identifies an MCP server: a non-empty string `name` (either top-level `name` or nested `serverInfo.name`) and at least one capability or endpoint field (`remotes` as a non-empty array, `transport` or `transports`, a `capabilities` object, a `tools` array, a `version` string, or a `$schema` referencing `modelcontextprotocol`).

- **Pass**: any probed path or advertised `Link` / `<link>` target returns a valid MCP Server Card JSON object. Any broken or malformed secondary sources are recorded in `details` and do not override a valid source.
- **Fail**: no valid MCP Server Card exists, and either a probed path returns a non-HTML 2xx response that fails JSON parsing or required-field validation, or an explicit `Link` / `<link>` advertises an MCP server card whose target returns non-2xx, HTML, or invalid JSON.
- **N/A**: all candidate paths return non-2xx or soft-200 HTML, and no `Link` / `<link>` advertises an MCP server card.

This check uses presence and validity gating (Tier 3) so pure documentation sites without an MCP server are not penalized.

## How to implement it

If your site operates an MCP server, publish a static JSON card at `/.well-known/mcp/server-card.json` with `Content-Type: application/json`.

### Pass

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "example-docs-mcp",
  "version": "1.0.0",
  "remotes": [
    {
      "type": "streamable-http",
      "url": "https://mcp.example.com/mcp"
    }
  ],
  "capabilities": {
    "tools": {}
  }
}
```

### Fail

```json
{
  "status": "ok"
}
```

When no valid MCP Server Card exists at any source, a non-HTML 2xx JSON response at `/.well-known/mcp/server-card.json` that omits `name` (or `serverInfo.name`) or lacks any MCP endpoint/capability field fails validation. An explicit `<link rel="mcp-server-card" href="/missing.json">` whose target returns 404 or HTML also fails when no valid source exists.
