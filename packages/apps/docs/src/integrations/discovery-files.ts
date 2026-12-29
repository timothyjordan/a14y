import type { AstroIntegration } from 'astro';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listAllScorecards } from '../lib/scorecard-data';
import { getAllSkills, getSkillBody } from '../lib/skills-data';
import { listCaseStudies, caseStudyUrl } from '../lib/case-study-data';
import { listSiteRoutes } from '../lib/site-routes';
import { RESEARCH_ARTICLE_TITLES } from '../lib/research-meta';
import { getPageLastmod, getSkillLastmod, maxIsoDate } from '../lib/page-lastmod';

/**
 * Astro integration that emits the site-level discovery files the
 * a14y scorecard expects, plus the open `.well-known/agent-skills/`
 * discovery surface (Cloudflare Agent Skills Discovery RFC):
 *
 *   - llms.txt                                   (markdown index of every check page)
 *   - robots.txt                                 (explicit AI crawler rules, content signals, allow-all, Sitemap pointer)
 *   - sitemap.xml                                (XML sitemap with <lastmod>)
 *   - sitemap.md                                 (markdown sitemap with section headings)
 *   - AGENTS.md                                  (agent skill file with install/usage/config)
 *   - .well-known/agent-skills/index.json        (skills index per the RFC)
 *   - .well-known/agent-skills/<name>/SKILL.md   (raw mirror of each skill in `skills/`)
 *
 * These are written into `public/` at `astro:config:setup`, BEFORE the
 * dev server starts or the build kicks off, so they exist as static
 * assets in both modes. (Astro 4 does not reliably serve endpoint
 * files like `pages/foo.txt.ts` from the dev server when
 * `output: 'static'` and `trailingSlash: 'always'` are combined, so
 * pure-endpoint approaches drop these in dev.)
 *
 * The generated files are gitignored to keep them out of source
 * control: they are derived from the scorecard registry and
 * `skills/` directory every time.
 */
export function discoveryFilesIntegration(): AstroIntegration {
  return {
    name: 'a14y-discovery-files',
    hooks: {
      'astro:config:setup': async ({ config }) => {
        const publicDir = fileURLToPath(config.publicDir);
        const origin = 'https://a14y.dev';
        const sitemapXmlUrl = `${origin}/sitemap.xml`;
        const scorecards = listAllScorecards();

        // Every route the site builds, derived from src/pages/ rather
        // than restated here. See src/lib/site-routes.ts for why.
        const allPaths = listSiteRoutes();

        const xmlEntries = allPaths.map(
          (p) =>
            `  <url>\n    <loc>${escapeXml(`${origin}${p}`)}</loc>\n    <lastmod>${getPageLastmod(p)}</lastmod>\n  </url>`,
        );
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>\n` +
          `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
          xmlEntries.join('\n') +
          `\n</urlset>\n`;
        await fs.writeFile(path.join(publicDir, 'sitemap.xml'), xml, 'utf8');

        const llmsLines: string[] = [];
        llmsLines.push('# a14y scorecard documentation');
        llmsLines.push('');
        llmsLines.push(
          'Markdown-first documentation for the agent readability scorecard. Every check page below has a `.md` mirror that agents can fetch directly.',
        );
        llmsLines.push('');
        llmsLines.push(`- [Landing](/index.md)`);
        llmsLines.push(`- [Glossary](/glossary.md)`);
        llmsLines.push(`- [Release notes](/release-notes.md)`);
        llmsLines.push(`- [Chrome extension](/chrome-extension.md)`);
        llmsLines.push(`- [Badge](/badge.md)`);
        llmsLines.push(`- [Press kit](/press.md)`);
        llmsLines.push(`- [Scorecards index](/scorecards.md)`);
        // The leaderboard index only. Its 300+ per-site pages are real
        // routes and belong in the sitemaps, but listing every one here
        // would bury the docs in an index agents read start to finish.
        // The "Full sitemap" pointer at the bottom covers them.
        llmsLines.push(`- [Leaderboard](/leaderboard.md)`);
        llmsLines.push(`- [Research](/research.md)`);
        for (const url of allPaths) {
          const slug = researchArticleSlug(url);
          if (!slug) continue;
          llmsLines.push(`- [${researchTitle(slug)}](/research/${slug}.md)`);
        }
        llmsLines.push('');
        for (const card of scorecards) {
          llmsLines.push(`## Scorecard v${card.version}`);
          llmsLines.push('');
          llmsLines.push(`- [Overview](/scorecards/${card.version}.md)`);
          for (const id of Object.keys(card.checks)) {
            llmsLines.push(`- [${id}](/scorecards/${card.version}/checks/${id}.md)`);
          }
          llmsLines.push('');
        }
        llmsLines.push('---');
        llmsLines.push(`Full sitemap: [/sitemap.md](/sitemap.md)`);
        await fs.writeFile(path.join(publicDir, 'llms.txt'), llmsLines.join('\n'), 'utf8');

        const namedAiCrawlers = [
          'GPTBot',
          'OAI-SearchBot',
          'ClaudeBot',
          'Claude-SearchBot',
          'PerplexityBot',
          'Google-Extended',
        ];
        const robotsLines: string[] = [];
        for (const crawler of namedAiCrawlers) {
          robotsLines.push(`User-agent: ${crawler}`, 'Allow: /', '');
        }
        robotsLines.push(
          'User-agent: *',
          'Content-Signal: search=yes, ai-input=yes, ai-train=yes',
          'Content-Usage: train-ai=y, ai-use=y, search=y',
          'Allow: /',
          '',
          `Sitemap: ${sitemapXmlUrl}`,
          '',
        );
        await fs.writeFile(
          path.join(publicDir, 'robots.txt'),
          robotsLines.join('\n'),
          'utf8',
        );

        const groups = new Map<string, string[]>();
        for (const url of allPaths) {
          const segments = url.split('/').filter(Boolean);
          const top = segments[0] ?? 'Landing';
          let bucket = groups.get(top);
          if (!bucket) {
            bucket = [];
            groups.set(top, bucket);
          }
          bucket.push(url);
        }
        const smdLines: string[] = [];
        smdLines.push('# a14y docs sitemap');
        smdLines.push('');
        smdLines.push(
          'Every page on the a14y scorecard documentation site, with `.md` mirror links agents can ingest directly.',
        );
        smdLines.push('');
        for (const [group, urls] of groups) {
          smdLines.push(`## ${humanize(group)}`);
          smdLines.push('');
          for (const u of urls.sort()) {
            const cleanPath = u.replace(/\/$/, '') || '/index';
            const mdHref = cleanPath === '/index' ? '/index.md' : `${cleanPath}.md`;
            smdLines.push(`- [${u}](${mdHref})`);
          }
          smdLines.push('');
        }
        await fs.writeFile(path.join(publicDir, 'sitemap.md'), smdLines.join('\n'), 'utf8');

        const agentsMd = [
          '# a14y',
          '',
          'Score how well a documentation site can be consumed by AI agents. Two interchangeable surfaces back the same scorecard engine: a Node CLI and a Chrome extension.',
          '',
          '## Installation',
          '',
          '```sh',
          'npm install -g a14y',
          '```',
          '',
          'Or download the Chrome extension from https://a14y.dev/chrome-extension/ and load it unpacked from the bundled .zip.',
          '',
          '## Usage',
          '',
          '```sh',
          '# Single page',
          'a14y check https://example.com/',
          '',
          '# Whole site',
          'a14y check https://example.com/ --mode site --max-pages 200',
          '',
          '# JSON for scripting',
          'a14y check https://example.com/ --output json | jq .summary',
          '```',
          '',
          'See `a14y check --help` for the full flag list.',
          '',
          '## Configuration',
          '',
          'All knobs are CLI flags or extension options. The most common:',
          '',
          '- `--mode page|site`: single page (default) or full crawl.',
          '- `--scorecard <version>`: pin to a historical scorecard for trend stability.',
          '- `--max-pages <n>`: cap site mode at N pages (default 500).',
          '- `--concurrency <n>`: parallel page fetches (default 8).',
          '- `--page-check-concurrency <n>`: parallel page-check evaluations (default 4).',
          '- `--polite-delay <ms>`: minimum delay between request starts (default 250).',
          '- `--fail-under <score>`: exit non-zero if the score drops below a threshold.',
          '',
          '## Reference',
          '',
          'Full per-check documentation lives at https://a14y.dev/. Source: https://github.com/timothyjordan/a14y.',
          '',
        ].join('\n');
        await fs.writeFile(path.join(publicDir, 'AGENTS.md'), agentsMd, 'utf8');

        const skillsDir = path.join(publicDir, '.well-known', 'agent-skills');
        const skills = await getAllSkills();
        if (skills.length > 0) {
          await fs.mkdir(skillsDir, { recursive: true });
          const indexUrl = `${origin}/.well-known/agent-skills/index.json`;
          const skillsUpdated =
            maxIsoDate(skills.map((skill) => getSkillLastmod(skill.filePath))) ??
            getSkillLastmod(skills[0]!.filePath);
          const index = {
            version: '1.0',
            updated: skillsUpdated,
            skills: skills.map((skill) => ({
              name: skill.name,
              description: skill.description,
              url: `/.well-known/agent-skills/${skill.name}/SKILL.md`,
              ...(skill.license ? { license: skill.license } : {}),
              ...(skill.compatibility ? { compatibility: skill.compatibility } : {}),
              ...(skill.metadata ? { metadata: skill.metadata } : {}),
            })),
          };
          await fs.writeFile(
            path.join(skillsDir, 'index.json'),
            JSON.stringify(index, null, 2) + '\n',
            'utf8',
          );
          for (const skill of skills) {
            const dir = path.join(skillsDir, skill.name);
            await fs.mkdir(dir, { recursive: true });
            const raw = await fs.readFile(skill.filePath, 'utf8');
            await fs.writeFile(path.join(dir, 'SKILL.md'), raw, 'utf8');
            // Also expose the body without frontmatter for clients
            // that prefer rendered prose. Matches the `<skill>.md`
            // mirror convention used elsewhere on the site.
            const body = await getSkillBody(skill);
            await fs.writeFile(path.join(dir, 'README.md'), body, 'utf8');
          }
          // Surface the index URL in stderr so it's easy to spot in
          // build logs.
          // eslint-disable-next-line no-console
          console.log(`[a14y-discovery] wrote agent-skills index → ${indexUrl}`);
        }
      },
    },
  };
}

/**
 * The article slug for a `/research/<slug>/` URL, or null for anything
 * else (including the `/research/` index itself).
 */
function researchArticleSlug(url: string): string | null {
  const match = /^\/research\/([^/]+)\/$/.exec(url);
  return match ? match[1]! : null;
}

/**
 * Link text for a research article. Case studies carry their title in
 * the published snapshot; standalone articles declare one in
 * research-meta. A slug with neither still gets listed, under a
 * humanized fallback, because a clumsy label beats an invisible page.
 */
function researchTitle(slug: string): string {
  const study = listCaseStudies().find(
    (cs) => caseStudyUrl(cs.slug, '') === `/research/${slug}/`,
  );
  if (study) return study.shortTitle;
  return RESEARCH_ARTICLE_TITLES[slug] ?? humanize(slug);
}

function humanize(segment: string): string {
  if (segment === 'Landing') return 'Landing';
  return segment.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
