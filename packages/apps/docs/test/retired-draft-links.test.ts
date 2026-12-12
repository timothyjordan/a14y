import { describe, expect, it } from 'vitest';
import { SCORECARDS } from '@a14y/core';
import {
  checkDocsUrl,
  resolveCheckDocsHref,
  resolveDocsScorecardVersion,
} from '../src/lib/research-data';
import { listRetiredDraftRedirects, listSiteRoutes } from '../src/lib/site-routes';

describe('retired draft scorecard docs link resolution', () => {
  it('maps a retired -draft version to its frozen release', () => {
    expect(resolveDocsScorecardVersion('0.3.0-draft')).toBe('0.3.0');
  });

  it('leaves registered published and active draft versions untouched', () => {
    expect(resolveDocsScorecardVersion('0.2.0')).toBe('0.2.0');
    expect(resolveDocsScorecardVersion('0.3.0')).toBe('0.3.0');
    expect(resolveDocsScorecardVersion('0.4.0-draft')).toBe('0.4.0-draft');
  });

  it('leaves unknown versions untouched', () => {
    expect(resolveDocsScorecardVersion('9.9.9-draft')).toBe('9.9.9-draft');
    expect(resolveDocsScorecardVersion('9.9.9')).toBe('9.9.9');
  });

  it('checkDocsUrl resolves retired 0.3.0-draft to /scorecards/0.3.0/checks/<id>/', () => {
    expect(checkDocsUrl('0.3.0-draft', 'llms-txt.exists')).toMatch(
      /\/scorecards\/0\.3\.0\/checks\/llms-txt\.exists\/$/,
    );
    expect(checkDocsUrl('0.2.0', 'llms-txt.exists')).toMatch(
      /\/scorecards\/0\.2\.0\/checks\/llms-txt\.exists\/$/,
    );
    expect(checkDocsUrl('0.4.0-draft', 'llms-txt.exists')).toMatch(
      /\/scorecards\/0\.4\.0-draft\/checks\/llms-txt\.exists\/$/,
    );
  });

  it('resolveCheckDocsHref rewrites retired draft URLs on stored CheckResult.docsUrl', () => {
    expect(
      resolveCheckDocsHref(
        '0.3.0-draft',
        'llms-txt.exists',
        'https://a14y.dev/scorecards/0.3.0-draft/checks/llms-txt.exists/',
      ),
    ).toBe('https://a14y.dev/scorecards/0.3.0/checks/llms-txt.exists/');

    expect(
      resolveCheckDocsHref(
        '0.2.0',
        'llms-txt.exists',
        'https://a14y.dev/scorecards/0.2.0/checks/llms-txt.exists/',
      ),
    ).toBe('https://a14y.dev/scorecards/0.2.0/checks/llms-txt.exists/');

    expect(resolveCheckDocsHref('0.3.0-draft', 'llms-txt.exists')).toMatch(
      /\/scorecards\/0\.3\.0\/checks\/llms-txt\.exists\/$/,
    );
  });
});

describe('listRetiredDraftRedirects', () => {
  it('redirects /scorecards/0.3.0-draft/ overview, changes, and all 52 checks to v0.3.0', () => {
    const redirects = listRetiredDraftRedirects();
    expect(redirects['/scorecards/0.3.0-draft/']).toBe('/scorecards/0.3.0/');
    expect(redirects['/scorecards/0.3.0-draft/changes/']).toBe('/scorecards/0.3.0/changes/');
    const checkIds = Object.keys(SCORECARDS['0.3.0'].checks);
    expect(checkIds).toHaveLength(52);
    for (const id of checkIds) {
      expect(redirects[`/scorecards/0.3.0-draft/checks/${id}/`]).toBe(
        `/scorecards/0.3.0/checks/${id}/`,
      );
    }
    expect(Object.keys(redirects)).toHaveLength(2 + checkIds.length);
  });

  it('does not emit redirects for initial v0.2.0 or active 0.4.0-draft', () => {
    const redirects = listRetiredDraftRedirects();
    for (const source of Object.keys(redirects)) {
      expect(source.startsWith('/scorecards/0.2.0-draft/')).toBe(false);
      expect(source.startsWith('/scorecards/0.4.0-draft/')).toBe(false);
    }
  });

  it('targets only canonical routes in listSiteRoutes() and never leaks sources into the sitemap', () => {
    const redirects = listRetiredDraftRedirects();
    const routes = new Set(listSiteRoutes());
    for (const [from, to] of Object.entries(redirects)) {
      expect(routes.has(to), `redirect target ${to} must be a real route`).toBe(true);
      expect(routes.has(from), `redirect source ${from} must stay out of sitemap`).toBe(false);
    }
  });
});
