import { describe, expect, it } from 'vitest';
import { LATEST_SCORECARD, loadDraftChanges } from '../src/scorecard';

describe('loadDraftChanges', () => {
  it('is anchored to LATEST_SCORECARD (0.3.0) with no pending changes after cutting v0.3.0', () => {
    const file = loadDraftChanges();
    expect(file.since).toBe(LATEST_SCORECARD);
    expect(file.since).toBe('0.3.0');
    expect(file.changes).toEqual([]);
  });

  it('contains no duplicate methodology entries', () => {
    // Methodology bumps are scorecard-wide (singleton). If the schema ever
    // permits multiple, the refresh script + UI need rework; guard that here.
    const { changes } = loadDraftChanges();
    const count = changes.filter((c) => c.kind === 'methodology-bumped').length;
    expect(count).toBeLessThanOrEqual(1);
  });

  it('narrows correctly on kind (TypeScript discriminated-union sanity check)', () => {
    // Compile-time guarantee surfaced at runtime: a methodology-bumped entry
    // does NOT carry checkId; check-level entries do. If either invariant
    // breaks at the type level, this test fails to compile.
    const { changes } = loadDraftChanges();
    for (const change of changes) {
      if (change.kind === 'methodology-bumped') {
        expect(typeof change.fromMethodology).toBe('string');
        expect(typeof change.toMethodology).toBe('string');
      } else {
        expect(typeof change.checkId).toBe('string');
      }
    }
  });
});
