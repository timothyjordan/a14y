---
id: discovery.no-duplicate-content
title: No URLs share a canonical with another announced URL
group: Discoverability
scope: site
why: >
  When several URLs serve the same content, an agent spends its limited token budget re-reading
  material it already has, and crawlers waste fetches that could have reached new pages. Google
  raises the same concern for AI search. Collapsing duplicates to a single canonical keeps a site
  cheap to read and unambiguous to cite.
references:
  - title: "Google: AI optimization guide"
    url: https://developers.google.com/search/docs/fundamentals/ai-optimization-guide
  - title: "Google: consolidate duplicate URLs"
    url: https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls
---

## How the check decides

The check runs once per site, after every page has been fetched. For each crawled URL it records the resolved `<link rel="canonical">` href (falling back to the crawled URL when no canonical is declared) regardless of HTTP status, then groups crawled URLs by their canonical target. The site passes when every canonical is claimed by at most one crawled URL, and fails when two or more crawled URLs collapse to the same canonical (the message names how many duplicate groups were found and shows one example pair). In single-page mode there is no site-wide view, so the check returns N/A.

## How to implement it

Pick one canonical URL per piece of content and publish only that URL across every crawl surface (`sitemap.xml`, `sitemap.md`, `llms.txt`, and internal links). Common sources of duplicates include trailing-slash vs non-trailing-slash paths, `http` vs `https`, `www` vs apex domains, tracking query strings, and printer-friendly variants. Remove every duplicate URL variant from `sitemap.xml`, `sitemap.md`, `llms.txt`, and internal links; while HTTP `301` redirects are good hygiene for external visitors, a redirected URL that remains linked or listed in sitemaps is still fetched, follows the redirect to the canonical page, and counts as a duplicate.

### Pass

```html
<!-- Only https://example.com/docs/install/ appears in sitemap.xml, sitemap.md, llms.txt, and internal links -->
<!-- https://example.com/docs/install/ -->
<link rel="canonical" href="https://example.com/docs/install/">
```

Only one crawled URL points to this canonical, with no duplicate variants linked or listed in sitemaps.

### Fail

```html
<!-- Both URLs appear in sitemaps, llms.txt, or internal links -->
<!-- https://example.com/docs/install/ -->
<link rel="canonical" href="https://example.com/docs/install/">

<!-- https://example.com/docs/install/?ref=nav (whether served directly or 301-redirected) -->
<link rel="canonical" href="https://example.com/docs/install/">
```

Two crawled URLs resolve to the same `<link rel="canonical">` (regardless of HTTP status), so an agent fetches the same page twice.
