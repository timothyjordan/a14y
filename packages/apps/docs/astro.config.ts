import { defineConfig } from 'astro/config';
import { assertCoverageIntegration } from './src/lib/assert-coverage';
import { markdownMirrorsIntegration } from './src/integrations/markdown-mirrors';
import { discoveryFilesIntegration } from './src/integrations/discovery-files';
import { remarkPageSubstitutions } from './src/integrations/page-substitutions-remark';
import { listResearchRedirects, listRetiredDraftRedirects } from './src/lib/site-routes';

// Astro config for the a14y documentation site.
//
// Served from the custom domain a14y.dev on Cloudflare Workers with Static
// Assets (configured in wrangler.jsonc). The content-coverage integration runs at
// `astro:build:start`, so any check id shipped in a frozen scorecard
// manifest that lacks a corresponding markdown file will fail the
// build loudly — matching the runtime guarantee in @a14y/core's
// getScorecard().
//
// When A14Y_BASELINE=1, this config builds the un-enhanced "baseline"
// variant used by @a14y/benchmark as the "before" in before/after
// case studies: the agent-readability integrations (discovery files,
// markdown mirrors) are skipped so the baseline scores low on the
// scorecard while remaining visually identical for humans.
const isBaseline = process.env.A14Y_BASELINE === '1';

export default defineConfig({
  site: isBaseline ? 'https://baseline.a14y.dev' : 'https://a14y.dev',
  output: 'static',
  trailingSlash: 'always',
  // The per-site pages moved from /research/<slug>/ to /leaderboard/<slug>/
  // (TJ-439); Google still crawls the old URLs and reports them as 404
  // (TJ-1338). Redirect each old URL to its new home. Static output turns
  // these into meta-refresh + rel=canonical + noindex stubs, so search
  // engines consolidate onto the leaderboard page. The baseline benchmark
  // variant needs none of this.
  redirects: isBaseline
    ? {}
    : { ...listResearchRedirects(), ...listRetiredDraftRedirects() },
  build: {
    // Astro inlines small stylesheets into <head> by default. Our
    // global.css is ~3.5 KB which is "small" but it bloats the
    // body/html ratio a14y uses for html.text-ratio (the
    // landing page measured 11.5%, well below the 15% threshold,
    // because the inlined <style> block dominated the HTML byte
    // count). Forcing external stylesheets keeps the head lean.
    inlineStylesheets: 'never',
  },
  markdown: {
    remarkPlugins: [remarkPageSubstitutions],
    shikiConfig: {
      // Shiki by default emits <pre class="astro-code …" data-language="ts">
      // which is fine for syntax highlighting but doesn't carry the
      // class="language-*" attribute that a14y's
      // code.language-tags check looks for. This transformer just
      // appends the missing class to <pre> so both conventions are
      // satisfied without disturbing the existing astro-code class
      // or the data-language attribute.
      transformers: [
        {
          pre(node) {
            const lang = (this as { options: { lang?: string } }).options.lang;
            if (!lang) return;
            const existing =
              typeof node.properties.class === 'string'
                ? node.properties.class
                : '';
            node.properties.class = `${existing} language-${lang}`.trim();
          },
        },
      ],
    },
  },
  integrations: [
    assertCoverageIntegration(),
    ...(isBaseline
      ? []
      : [markdownMirrorsIntegration(), discoveryFilesIntegration()]),
  ],
});
