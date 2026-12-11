// Tests for scripts/refresh-draft-diff.mjs.
//
// Run with: node --test scripts/refresh-draft-diff.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  diffCheckMaps,
  diffMethodology,
  entryNetKey,
  reconcile,
} from './refresh-draft-diff.mjs';

const OLD_ATTR = {
  pr: 10,
  prUrl: 'https://github.com/timothyjordan/a14y/pull/10',
  author: 'alice',
  authorUrl: 'https://github.com/alice',
  mergedAt: '2026-05-01T00:00:00.000Z',
};

const NEW_ATTR = {
  pr: 42,
  prUrl: 'https://github.com/timothyjordan/a14y/pull/42',
  author: 'bob',
  authorUrl: 'https://github.com/bob',
  mergedAt: '2026-06-01T00:00:00.000Z',
};

test('diffCheckMaps categorizes added, bumped, and removed checks', () => {
  const diff = diffCheckMaps(
    { 'a.keep': '1.0.0', 'b.bump': '1.0.0', 'c.drop': '1.0.0' },
    { 'a.keep': '1.0.0', 'b.bump': '1.1.0', 'd.new': '1.0.0' },
  );
  assert.deepEqual(diff, {
    added: [{ id: 'd.new', toImpl: '1.0.0' }],
    removed: [{ id: 'c.drop', fromImpl: '1.0.0' }],
    bumped: [{ id: 'b.bump', fromImpl: '1.0.0', toImpl: '1.1.0' }],
  });
});

test('entryNetKey namespaces check entries and methodology entries', () => {
  assert.equal(entryNetKey({ kind: 'added', checkId: 'foo.bar' }), 'added::foo.bar');
  assert.equal(entryNetKey({ kind: 'bumped', checkId: 'foo.bar' }), 'bumped::foo.bar');
  assert.equal(entryNetKey({ kind: 'removed', checkId: 'foo.bar' }), 'removed::foo.bar');
  assert.equal(
    entryNetKey({ kind: 'methodology-bumped' }),
    'methodology-bumped::root',
  );
});

test('reconcile replaces stale bumped entry when a check is re-bumped (1.0.0 -> 1.1.0 -> 1.2.0)', () => {
  const existing = {
    since: '0.2.0',
    changes: [
      {
        checkId: 'llms-txt.exists',
        kind: 'bumped',
        fromImpl: '1.0.0',
        toImpl: '1.1.0',
        ...OLD_ATTR,
      },
      {
        checkId: 'sitemap-xml.has-lastmod',
        kind: 'bumped',
        fromImpl: '1.0.0',
        toImpl: '1.1.0',
        ...OLD_ATTR,
      },
    ],
  };

  const netDiff = diffCheckMaps(
    { 'llms-txt.exists': '1.0.0', 'sitemap-xml.has-lastmod': '1.0.0' },
    { 'llms-txt.exists': '1.2.0', 'sitemap-xml.has-lastmod': '1.1.0' },
  );

  const result = reconcile(existing, netDiff, null, '0.2.0', NEW_ATTR);

  assert.equal(result.since, '0.2.0');
  assert.deepEqual(result.changes, [
    // Unchanged bump preserves original attribution.
    {
      checkId: 'sitemap-xml.has-lastmod',
      kind: 'bumped',
      fromImpl: '1.0.0',
      toImpl: '1.1.0',
      ...OLD_ATTR,
    },
    // Re-bumped check gets updated toImpl and new PR attribution.
    {
      checkId: 'llms-txt.exists',
      kind: 'bumped',
      fromImpl: '1.0.0',
      toImpl: '1.2.0',
      ...NEW_ATTR,
    },
  ]);
});

test('reconcile re-attributes an added check whose implementation version is bumped', () => {
  const existing = {
    since: '0.2.0',
    changes: [
      {
        checkId: 'markdown.valid-markdown',
        kind: 'added',
        toImpl: '1.0.0',
        ...OLD_ATTR,
      },
    ],
  };

  const netDiff = diffCheckMaps(
    {},
    { 'markdown.valid-markdown': '1.1.0' },
  );

  const result = reconcile(existing, netDiff, null, '0.2.0', NEW_ATTR);

  assert.deepEqual(result.changes, [
    {
      checkId: 'markdown.valid-markdown',
      kind: 'added',
      toImpl: '1.1.0',
      ...NEW_ATTR,
    },
  ]);
});

test('reconcile drops entries reverted out of the net diff and re-attributes removed fromImpl changes', () => {
  const existing = {
    since: '0.2.0',
    changes: [
      {
        checkId: 'legacy.reverted',
        kind: 'removed',
        fromImpl: '1.0.0',
        ...OLD_ATTR,
      },
      {
        checkId: 'legacy.still-removed',
        kind: 'removed',
        fromImpl: '1.0.0',
        ...OLD_ATTR,
      },
      {
        checkId: 'legacy.shifted-from',
        kind: 'removed',
        fromImpl: '1.0.0',
        ...OLD_ATTR,
      },
    ],
  };

  const netDiff = diffCheckMaps(
    {
      'legacy.reverted': '1.0.0',
      'legacy.still-removed': '1.0.0',
      'legacy.shifted-from': '1.1.0',
    },
    {
      'legacy.reverted': '1.0.0',
    },
  );

  const result = reconcile(existing, netDiff, null, '0.2.0', NEW_ATTR);

  assert.deepEqual(result.changes, [
    {
      checkId: 'legacy.still-removed',
      kind: 'removed',
      fromImpl: '1.0.0',
      ...OLD_ATTR,
    },
    {
      checkId: 'legacy.shifted-from',
      kind: 'removed',
      fromImpl: '1.1.0',
      ...NEW_ATTR,
    },
  ]);
});

test('reconcile handles methodology bumps: preserves unchanged, updates changed, drops reverted', () => {
  const unchangedBump = diffMethodology(
    { scoringMethodology: 'flat-pool-v1' },
    { scoringMethodology: 'per-check-mean-v1' },
  );
  const existing = {
    since: '0.2.0',
    changes: [
      {
        kind: 'methodology-bumped',
        fromMethodology: 'flat-pool-v1',
        toMethodology: 'per-check-mean-v1',
        ...OLD_ATTR,
      },
    ],
  };
  const emptyDiff = { added: [], removed: [], bumped: [] };

  // Preserved when unchanged.
  const kept = reconcile(existing, emptyDiff, unchangedBump, '0.2.0', NEW_ATTR);
  assert.deepEqual(kept.changes, existing.changes);

  // Re-attributed when target methodology changes.
  const changedBump = diffMethodology(
    { scoringMethodology: 'flat-pool-v1' },
    { scoringMethodology: 'weighted-v2' },
  );
  const updated = reconcile(existing, emptyDiff, changedBump, '0.2.0', NEW_ATTR);
  assert.deepEqual(updated.changes, [
    {
      kind: 'methodology-bumped',
      fromMethodology: 'flat-pool-v1',
      toMethodology: 'weighted-v2',
      ...NEW_ATTR,
    },
  ]);

  // Dropped when reverted.
  const reverted = reconcile(existing, emptyDiff, null, '0.2.0', NEW_ATTR);
  assert.deepEqual(reverted.changes, []);
});

test('reconcile advances `since` to latestVersion on a scorecard cut', () => {
  const existing = {
    since: '0.2.0',
    changes: [
      {
        checkId: 'markdown.valid-markdown',
        kind: 'added',
        toImpl: '1.0.0',
        ...OLD_ATTR,
      },
    ],
  };

  // After cutting 0.3.0, draft matches 0.3.0 so netDiff is empty.
  const netDiff = diffCheckMaps(
    { 'markdown.valid-markdown': '1.0.0' },
    { 'markdown.valid-markdown': '1.0.0' },
  );

  const result = reconcile(existing, netDiff, null, '0.3.0', NEW_ATTR);

  assert.deepEqual(result, {
    since: '0.3.0',
    changes: [],
  });
});
