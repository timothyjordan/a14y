---
id: well-known.oauth-protected-resource
title: OAuth discovery metadata (RFC 9728 / RFC 8414) is valid
group: Capabilities
scope: site
why: >
  Agents connecting to protected APIs and authenticated MCP servers rely on RFC 9728 Protected
  Resource Metadata and RFC 8414 Authorization Server Metadata to discover authorization servers,
  scopes, and token endpoints automatically. Gating absence failures on observed HTTP 401 Bearer
  challenges avoids penalizing public documentation sites that require no authentication.
references:
  - title: "RFC 9728: OAuth 2.0 Protected Resource Metadata"
    url: https://www.rfc-editor.org/rfc/rfc9728
  - title: "RFC 8414: OAuth 2.0 Authorization Server Metadata"
    url: https://www.rfc-editor.org/rfc/rfc8414
---

> **Status: spec.** This check is pinned in the `0.3.0-draft` scorecard with a placeholder that returns N/A while the detector is implemented. The contract below is what it will assert once detection ships; it does not yet affect your score.

## How the check decides

The check runs once per site after pages have been fetched and inspects these discovery sources in order:

1. `/.well-known/oauth-protected-resource` (RFC 9728 OAuth 2.0 Protected Resource Metadata).
2. `/.well-known/oauth-authorization-server` (RFC 8414 OAuth 2.0 Authorization Server Metadata).
3. Any `resource_metadata="<url>"` URI advertised in an HTTP `401` `WWW-Authenticate: Bearer` header observed during the crawl (RFC 9728 Section 5.1).

Every non-HTML 2xx response (soft-200 HTML shells and styled HTML 404 pages are treated as absent) must parse as a JSON object and satisfy its standard's required fields:

- **RFC 9728** (`oauth-protected-resource` or `resource_metadata` target): must contain a non-empty string `resource` field (required by RFC 9728 Section 2). When `authorization_servers` is present, it should be a non-empty array of issuer URLs (a non-array or empty value is recorded as a diagnostic note in `details` without changing a `pass` status, since `authorization_servers` is optional in RFC 9728).
- **RFC 8414** (`oauth-authorization-server`): must contain a non-empty string `issuer` field and at least one non-empty string endpoint (`authorization_endpoint`, `token_endpoint`, or `jwks_uri`).

Outcomes:

- **Pass**: at least one discovery source (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, or an observed `WWW-Authenticate` `resource_metadata` URI) returns valid RFC 9728 or RFC 8414 metadata JSON. Any broken or malformed secondary sources are recorded in `details` and do not override a valid source.
- **Fail**: no valid RFC 9728 or RFC 8414 metadata source exists, and either a probed endpoint returns a non-HTML 2xx response that fails JSON parsing or required-field validation, or the site returned an HTTP `401` with `WWW-Authenticate: Bearer` (or `resource_metadata`).
- **N/A**: neither well-known endpoint is published (404 or soft-200 HTML) and no OAuth `401` Bearer challenge was observed during the crawl.

## How to implement it

If your site serves OAuth-protected resources or runs an authorization server, publish RFC 9728 metadata at `/.well-known/oauth-protected-resource` (and/or RFC 8414 metadata at `/.well-known/oauth-authorization-server`) with `Content-Type: application/json`.

### Pass

```json
{
  "resource": "https://api.example.com",
  "authorization_servers": [
    "https://auth.example.com"
  ],
  "scopes_supported": ["read:docs", "write:items"]
}
```

Or RFC 8414 authorization server metadata at `/.well-known/oauth-authorization-server`:

```json
{
  "issuer": "https://auth.example.com",
  "authorization_endpoint": "https://auth.example.com/oauth/authorize",
  "token_endpoint": "https://auth.example.com/oauth/token",
  "jwks_uri": "https://auth.example.com/.well-known/jwks.json"
}
```

### Fail

```json
{
  "authorization_servers": ["https://auth.example.com"]
}
```

When no valid RFC 9728 or RFC 8414 source exists, an RFC 9728 response missing the required `resource` string fails validation. Returning HTTP `401` with `WWW-Authenticate: Bearer` while `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, and any advertised `resource_metadata` URI return 404 or invalid JSON also fails.
