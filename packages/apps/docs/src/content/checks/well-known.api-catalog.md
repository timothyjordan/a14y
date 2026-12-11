---
id: well-known.api-catalog
title: RFC 9727 API Catalog is published for API sites
group: Capabilities
scope: site
why: >
  RFC 9727 defines /.well-known/api-catalog as a standard Linkset JSON index of an organization's
  HTTP APIs, pointing agents directly to machine-readable OpenAPI specifications, documentation,
  and status pages without scraping HTML navigation. Requiring it only on sites with strict HTTP
  API signals avoids penalizing pure documentation or content sites.
references:
  - title: "RFC 9727: api-catalog: A Well-Known URI and Link Relation to Help Discovery of APIs"
    url: https://www.rfc-editor.org/rfc/rfc9727
  - title: "RFC 9264: Linkset: Media Types and a Link Relation Type for Link Sets"
    url: https://www.rfc-editor.org/rfc/rfc9264
---

> **Status: spec.** This check is pinned in the `0.3.0-draft` scorecard with a placeholder that returns N/A while the detector is implemented. The contract below is what it will assert once detection ships; it does not yet affect your score.

## How the check decides

The check runs once per site after pages have been fetched and inspects these discovery sources in order:

1. `/.well-known/api-catalog` (following 3xx redirects as permitted by RFC 9727 Section 3.1).
2. HTTP `Link` headers and HTML `<link>` elements collected from crawled pages with `rel="api-catalog"` (RFC 9727 Section 4).

When a non-HTML 2xx response is found, it must parse as a JSON object containing a non-empty `linkset` array of plain objects (RFC 9264 / RFC 9727). Soft-200 HTML shells and styled HTML 404 responses are treated as absent.

When no catalog is present, the check looks for strict HTTP-API signals on the site. A site is treated as an HTTP API host if any of the following hold:

- The origin hostname starts with `api.` (for example, `api.example.com`).
- Any crawled URL pathname matches `/swagger`, `/openapi`, `/rest-api`, `/api/v<n>`, `/api/endpoint`, `/api/endpoints`, or `/api/graphql` (bare `/reference/` and unscoped `/endpoints/` or `/graphql/` guide paths are excluded so JS and framework library docs do not false-trigger).
- Any crawled HTML page links to an explicit OpenAPI or Swagger description (URLs with `openapi` or `swagger` path segments or filenames such as `openapi.json`, `openapi.yaml`, `swagger.json`, `swagger.yaml`, or OpenAPI/Swagger media types such as `application/openapi+json` or `application/vnd.oai.openapi`) or declares a `Link` / `<link>` with `rel="service-desc"` or `rel="api-catalog"` (bare `schema.json` links are excluded so framework and library JSON Schema configs stay N/A).

Outcomes:

- **Pass**: any discovery source (`/.well-known/api-catalog` or a `rel="api-catalog"` link) returns a valid RFC 9727 Linkset JSON document served with `application/linkset+json` or `application/json`. Any broken or stale secondary sources are recorded in `details` and do not override a valid source.
- **Warn**: no source returns `pass`, and at least one source returns a valid RFC 9727 Linkset JSON document served with another non-HTML `Content-Type` (such as `text/plain`), recording any broken secondary sources in `details`.
- **Fail**: no valid Linkset JSON source exists, and either a non-HTML 2xx response is invalid JSON or lacks a non-empty `linkset` array, a `rel="api-catalog"` link points to a broken or invalid target, or the catalog is absent on a site matching the strict HTTP-API applicability signals.
- **N/A**: no catalog is published (404 or soft-200 HTML) and no strict HTTP-API signal was observed.

## How to implement it

Serve an RFC 9727 Linkset JSON document at `/.well-known/api-catalog` with `Content-Type: application/linkset+json`, and optionally advertise it with an HTTP `Link` header (`Link: </.well-known/api-catalog>; rel="api-catalog"`).

### Pass

```json
{
  "linkset": [
    {
      "anchor": "https://api.example.com/v1",
      "service-desc": [
        {
          "href": "https://api.example.com/openapi.json",
          "type": "application/openapi+json"
        }
      ],
      "service-doc": [
        {
          "href": "https://docs.example.com/api",
          "type": "text/html"
        }
      ]
    }
  ]
}
```

### Fail

```json
{
  "apis": ["https://api.example.com/v1"]
}
```

A response without a non-empty RFC 9264 `linkset` array fails validation. An API site that exposes `openapi.json` or `/api/v1` endpoints without publishing `/.well-known/api-catalog` also fails.
