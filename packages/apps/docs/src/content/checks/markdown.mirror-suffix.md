---
id: markdown.mirror-suffix
title: Has .md or .mdx mirror
group: Markdown mirror
scope: page
why: >
  A markdown mirror at <page>.md is the cleanest format an agent can ingest, no HTML,
  no scripts, no styling, just the content. Mirrors are a small amount of work to
  generate but dramatically reduce the cost of ingesting a doc site.
references:
  - title: "Agent readability spec"
    url: https://timothyjordan.com/blog/2026/03/23/agent-readability-spec.html
---

## How the check decides

The check derives candidate markdown URLs by stripping any trailing slash and `.html` from the page path (mapping `/` to `/index`) and appending `.md`, then `.mdx`. For trailing-slash URLs, it also tries `/index.md` and `/index.mdx` under that path. It sends a `GET` request to each candidate in order and passes on the first 2xx response. Fails if no variant returns 2xx.

## How to implement it

Add a build step that emits a markdown version of every page alongside the HTML. Most modern SSGs already have an "export markdown" plugin or expose the source markdown directly via a route. The mirror should match the HTML page's URL with a `.md` extension.

### Pass

```text
GET /docs/install.md → 200 OK
```

### Fail

```text
GET /docs/install.md → 404 Not Found
GET /docs/install.mdx → 404 Not Found
```
