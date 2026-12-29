import { test, expect } from '@playwright/test';

/**
 * The per-site leaderboard pages carried 61% of the site's search
 * impressions and converted zero clicks, because their titles and
 * descriptions never named the discovery files people were searching
 * for (TJ-1348). These assert what a crawler actually receives.
 *
 * `merriam-webster` is the fixture on purpose: it is the site from the
 * one visible non-brand query in the Search Console export
 * (`merriam-webster robots sitemap.xml`).
 *
 * The `.md` mirrors are not asserted here. They are written at
 * `astro:build:done` from the rendered HTML, so they do not exist under
 * `astro dev`, which is what this suite runs against. Their wiring is
 * covered by the readRenderedMetadata and decodeHtmlEntities unit tests.
 */

const DISCOVERY_FILES = ['llms.txt', 'AGENTS.md', 'robots.txt', 'sitemap.xml'];

test.describe('leaderboard per-site metadata', () => {
  test('the title names the files people search for', async ({ page }) => {
    await page.goto('/leaderboard/merriam-webster/');
    const title = await page.title();

    expect(title).toContain('Merriam-Webster');
    for (const file of ['llms.txt', 'robots.txt', 'sitemap.xml']) {
      expect(title, `title should name ${file}`).toContain(file);
    }
    // Brand recognition: `a14y` is the site's best-converting query.
    expect(title).toContain('a14y');
    // An ampersand would reach the markdown mirrors escaped.
    expect(title).not.toContain('&');
    expect(title).not.toContain('—');
    expect(title.trim()).toBe(title);
  });

  test('the description leads with the score and names every discovery file', async ({ page }) => {
    await page.goto('/leaderboard/merriam-webster/');
    const description = await page
      .locator('meta[name="description"]')
      .getAttribute('content');

    expect(description).toBeTruthy();
    expect(description!).toMatch(/Merriam-Webster scores \d{1,3}\/100 for agent readability\./);
    for (const file of DISCOVERY_FILES) {
      expect(description!, `description should name ${file}`).toContain(file);
    }
    // The host, not the full URL: the budget is better spent on words.
    expect(description!).toContain('www.merriam-webster.com');
    expect(description!).not.toContain('https://');
    for (const junk of ['undefined', 'null', 'NaN']) {
      expect(description!).not.toContain(junk);
    }
  });

  test('titles stay distinct across sites so no two results collide', async ({ page }) => {
    const titles: string[] = [];
    for (const slug of ['merriam-webster', 'stripe', '1password']) {
      await page.goto(`/leaderboard/${slug}/`);
      titles.push(await page.title());
    }
    expect(new Set(titles).size).toBe(titles.length);
  });
});

test.describe('leaderboard parameter URL crawl-budget cleanup', () => {
  test('/leaderboard/ omits ?scorecard= from all anchor hrefs and marks /badge/? links nofollow', async ({
    page,
    request,
  }) => {
    // Raw HTML check matches what a non-JS crawler receives.
    const response = await request.get('/leaderboard/');
    expect(response.ok()).toBe(true);
    const rawHtml = await response.text();
    expect(rawHtml).not.toMatch(/<a\b[^>]*href="[^"]*\?scorecard=/i);

    await page.goto('/leaderboard/');
    await expect(page.locator('a[href*="scorecard="]')).toHaveCount(0);

    const badgeLinks = page.locator('a[href*="/badge/?"]');
    const badgeCount = await badgeLinks.count();
    expect(badgeCount).toBeGreaterThan(0);
    const relValues = await badgeLinks.evaluateAll((els) =>
      els.map((el) => el.getAttribute('rel') ?? ''),
    );
    for (const rel of relValues) {
      expect(rel.split(/\s+/)).toContain('nofollow');
    }
  });

  test('per-site leaderboard page marks /badge/? CTA with rel="nofollow"', async ({ page }) => {
    await page.goto('/leaderboard/merriam-webster/');

    const embedLink = page.getByRole('link', { name: /Embed Agent-Ready badge for Merriam-Webster/ });
    await expect(embedLink).toBeVisible();
    await expect(embedLink).toHaveAttribute('href', /\/badge\/\?/);
    await expect(embedLink).toHaveAttribute('rel', /\bnofollow\b/);

    const allBadgeLinks = page.locator('a[href*="/badge/?"]');
    const badgeCount = await allBadgeLinks.count();
    expect(badgeCount).toBeGreaterThan(0);
    const relValues = await allBadgeLinks.evaluateAll((els) =>
      els.map((el) => el.getAttribute('rel') ?? ''),
    );
    for (const rel of relValues) {
      expect(rel.split(/\s+/)).toContain('nofollow');
    }
  });

  test('switching /leaderboard/ to v0.2.0 and clicking a site link carries ?scorecard=0.2.0', async ({
    page,
  }) => {
    await page.goto('/leaderboard/');

    const versionSelect = page.locator('[data-scorecard-select]');
    await expect(versionSelect).toBeVisible();
    await versionSelect.selectOption('0.2.0');
    await expect(page).toHaveURL(/\/leaderboard\/\?scorecard=0\.2\.0$/);

    // Anchor href stays clean in the DOM while data-href carries the version.
    const activePane = page.locator('.leaderboard-pane[data-version="0.2.0"]');
    await expect(activePane).toBeVisible();
    const firstRow = activePane.locator('tr.lb-row:not([hidden])').first();
    const slug = await firstRow.getAttribute('data-slug');
    expect(slug).toBeTruthy();
    const siteLink = firstRow.locator('.col-name a');
    await expect(siteLink).toHaveAttribute('href', `/leaderboard/${slug}/`);
    await expect(firstRow).toHaveAttribute('data-href', `/leaderboard/${slug}/?scorecard=0.2.0`);

    await siteLink.click();
    await expect(page).toHaveURL(new RegExp(`/leaderboard/${slug}/\\?scorecard=0\\.2\\.0$`));
    await expect(page.locator('.score-meta [data-active-version]')).toHaveText('0.2.0');
  });
});
