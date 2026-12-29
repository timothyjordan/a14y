import { describe, expect, it } from 'vitest';
import {
  applyPageSubstitutions,
  getPageSubstitutions,
  routePathForPagesContentFile,
} from '../src/lib/page-substitutions';
import { remarkPageSubstitutions } from '../src/integrations/page-substitutions-remark';
import { getPageLastmod } from '../src/lib/page-lastmod';

describe('page substitutions', () => {
  it('exposes every documented token from the live scorecard', () => {
    const subs = getPageSubstitutions();
    expect(subs.LATEST_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(subs.RELEASED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number(subs.TOTAL_CHECKS)).toBeGreaterThan(0);
    expect(Number(subs.SITE_CHECK_COUNT)).toBeGreaterThanOrEqual(0);
    expect(Number(subs.PAGE_CHECK_COUNT)).toBeGreaterThanOrEqual(0);
    expect(
      Number(subs.SITE_CHECK_COUNT) + Number(subs.PAGE_CHECK_COUNT),
    ).toBe(Number(subs.TOTAL_CHECKS));
    expect(subs.LAST_UPDATED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(subs.LAST_UPDATED).toBe(getPageLastmod('/privacy/'));
  });

  it('substitutes every {{TOKEN}} occurrence with its mapped value', () => {
    const out = applyPageSubstitutions('v{{LATEST_VERSION}} released {{RELEASED_AT}}', {
      LATEST_VERSION: '1.2.3',
      RELEASED_AT: '2026-01-15',
    });
    expect(out).toBe('v1.2.3 released 2026-01-15');
  });

  it('leaves unknown tokens intact rather than blanking them', () => {
    const out = applyPageSubstitutions('keep {{UNKNOWN}} verbatim', {
      LATEST_VERSION: '1.0.0',
    });
    expect(out).toBe('keep {{UNKNOWN}} verbatim');
  });

  it('handles repeated tokens', () => {
    const out = applyPageSubstitutions(
      '{{LATEST_VERSION}} and {{LATEST_VERSION}} and {{LATEST_VERSION}}',
      { LATEST_VERSION: '0.2.0' },
    );
    expect(out).toBe('0.2.0 and 0.2.0 and 0.2.0');
  });

  it('resolves LAST_UPDATED per route when a routePath is supplied', () => {
    expect(getPageSubstitutions('/glossary/').LAST_UPDATED).toBe(
      getPageLastmod('/glossary/'),
    );
    expect(getPageSubstitutions('/release-notes/').LAST_UPDATED).toBe(
      getPageLastmod('/release-notes/'),
    );
  });

  it('maps content/pages markdown file paths to their canonical routes', () => {
    expect(routePathForPagesContentFile('/repo/src/content/pages/privacy-tail.md')).toBe(
      '/privacy/',
    );
    expect(routePathForPagesContentFile('/repo/src/content/pages/scorecards-intro.md')).toBe(
      '/scorecards/',
    );
    expect(
      routePathForPagesContentFile('/repo/src/content/pages/press-product-onepager.md'),
    ).toBe('/press/');
    expect(routePathForPagesContentFile('/repo/src/content/pages/glossary.md')).toBe(
      '/glossary/',
    );
    expect(routePathForPagesContentFile('/repo/src/content/checks/llms-txt.exists.md')).toBeUndefined();
    expect(routePathForPagesContentFile(undefined)).toBeUndefined();
  });

  it('passes the page-specific route into remarkPageSubstitutions via vfile.path', () => {
    const tree = {
      type: 'root',
      children: [{ type: 'text', value: 'Updated {{LAST_UPDATED}}' }],
    };
    const transform = remarkPageSubstitutions();
    transform(tree, { path: '/repo/packages/apps/docs/src/content/pages/glossary.md' });
    expect(tree.children[0]!.value).toBe(`Updated ${getPageLastmod('/glossary/')}`);
  });
});
