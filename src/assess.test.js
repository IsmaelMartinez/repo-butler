import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeTrends } from './assess.js';
import { isoWeekKey } from './store.js';

describe('computeTrends', () => {
  it('returns stable with empty weeks for empty array', () => {
    const result = computeTrends([]);
    assert.deepEqual(result.weeks, []);
    assert.equal(result.direction, 'stable');
  });

  it('returns stable with empty weeks for null input', () => {
    const result = computeTrends(null);
    assert.deepEqual(result.weeks, []);
    assert.equal(result.direction, 'stable');
  });

  it('keeps an unknown week as null and takes direction from known weeks only (#531)', () => {
    const snapshots = [
      { _week: '2026-W08', summary: { open_issues: 12 }, releases: [] },
      { _week: '2026-W09', summary: { open_issues: null }, releases: [] },
    ];
    const result = computeTrends(snapshots);
    assert.equal(result.weeks[1].open_issues, null, 'a gap, not a zero');
    assert.equal(result.direction, 'stable', 'an unread week is not a shrinking backlog');
    const later = computeTrends([...snapshots, { _week: '2026-W10', summary: { open_issues: 15 }, releases: [] }]);
    assert.equal(later.direction, 'growing', 'direction from 12 to 15, skipping the unknown week');
  });

  it('returns stable direction for a single week', () => {
    const snapshots = [{
      _week: '2026-W10',
      summary: { open_issues: 5, recently_merged_prs: 3 },
      releases: [{ tag: 'v1.0.0' }],
    }];
    const result = computeTrends(snapshots);
    assert.equal(result.weeks.length, 1);
    assert.equal(result.direction, 'stable');
    assert.equal(result.weeks[0].week, '2026-W10');
    assert.equal(result.weeks[0].open_issues, 5);
    assert.equal(result.weeks[0].merged_prs, 3);
    assert.equal(result.weeks[0].releases, 1);
  });

  it('detects growing direction when open issues increase', () => {
    const snapshots = [
      { _week: '2026-W08', summary: { open_issues: 3, recently_merged_prs: 2 }, releases: [] },
      { _week: '2026-W09', summary: { open_issues: 5, recently_merged_prs: 4 }, releases: [] },
      { _week: '2026-W10', summary: { open_issues: 8, recently_merged_prs: 1 }, releases: [{ tag: 'v1.1' }] },
    ];
    const result = computeTrends(snapshots);
    assert.equal(result.weeks.length, 3);
    assert.equal(result.direction, 'growing');
    assert.equal(result.weeks[0].open_issues, 3);
    assert.equal(result.weeks[2].open_issues, 8);
  });

  it('detects shrinking direction when open issues decrease', () => {
    const snapshots = [
      { _week: '2026-W05', summary: { open_issues: 20, recently_merged_prs: 10 }, releases: [] },
      { _week: '2026-W06', summary: { open_issues: 15, recently_merged_prs: 12 }, releases: [] },
      { _week: '2026-W07', summary: { open_issues: 10, recently_merged_prs: 8 }, releases: [] },
    ];
    const result = computeTrends(snapshots);
    assert.equal(result.direction, 'shrinking');
  });

  it('detects stable direction when open issues stay the same', () => {
    const snapshots = [
      { _week: '2026-W01', summary: { open_issues: 7, recently_merged_prs: 3 }, releases: [] },
      { _week: '2026-W02', summary: { open_issues: 10, recently_merged_prs: 5 }, releases: [] },
      { _week: '2026-W03', summary: { open_issues: 7, recently_merged_prs: 2 }, releases: [] },
    ];
    const result = computeTrends(snapshots);
    assert.equal(result.direction, 'stable');
  });

  it('handles missing summary fields gracefully', () => {
    const snapshots = [
      { _week: '2026-W01', summary: {} },
      { _week: '2026-W02', summary: { open_issues: 5 } },
    ];
    const result = computeTrends(snapshots);
    assert.equal(result.weeks.length, 2);
    assert.equal(result.weeks[0].open_issues, 0);
    assert.equal(result.weeks[0].merged_prs, 0);
    assert.equal(result.weeks[0].releases, 0);
    assert.equal(result.direction, 'growing');
  });
});

describe('isoWeekKey', () => {
  it('returns correct week for a mid-year date', () => {
    assert.equal(isoWeekKey(new Date('2026-03-20T00:00:00Z')), '2026-W12');
  });

  it('handles Jan 1 that belongs to previous year week 53', () => {
    // Jan 1, 2016 is a Friday — ISO week belongs to 2015-W53
    assert.equal(isoWeekKey(new Date('2016-01-01T00:00:00Z')), '2015-W53');
  });

  it('handles Dec 31 that belongs to next year week 1', () => {
    // Dec 31, 2018 is a Monday — ISO week belongs to 2019-W01
    assert.equal(isoWeekKey(new Date('2018-12-31T00:00:00Z')), '2019-W01');
  });

  it('handles Dec 28 in a year with 53 weeks', () => {
    // Dec 28, 2026 is a Monday — should be 2026-W53
    assert.equal(isoWeekKey(new Date('2026-12-28T00:00:00Z')), '2026-W53');
  });
});

// Weekly snapshots are read back from the unprotected data branch and these
// values are drawn on a chart inside an inline <script>.
describe('computeTrends type-checks what it reads', () => {
  const PAYLOAD = '0</script><script>alert(1)</script>';

  it('keeps a real week key and numbers as they are', () => {
    const { weeks } = computeTrends([{ _week: '2026-W07', summary: { open_issues: 4, recently_merged_prs: 2 }, releases: [1, 2] }]);
    assert.deepEqual(weeks, [{ week: '2026-W07', open_issues: 4, merged_prs: 2, releases: 2 }]);
  });

  it('turns a non-numeric count into unknown or zero, never passes it through', () => {
    const { weeks } = computeTrends([
      { _week: "2026-W07'</script>", summary: { open_issues: PAYLOAD, recently_merged_prs: PAYLOAD, releases: PAYLOAD } },
      { _week: '2026-W08', summary: { open_issues: '5' }, releases: PAYLOAD },
    ]);
    assert.deepEqual(weeks[0], { week: 'unknown', open_issues: null, merged_prs: 0, releases: 0 });
    assert.deepEqual(weeks[1], { week: '2026-W08', open_issues: null, merged_prs: 0, releases: 0 });
    assert.ok(!JSON.stringify(weeks).includes('script'));
  });

  it('still reads an explicit null as unknown and a missing count as 0', () => {
    const { weeks } = computeTrends([{ _week: '2026-W07', summary: { open_issues: null } }, { _week: '2026-W08', summary: {} }]);
    assert.equal(weeks[0].open_issues, null);
    assert.equal(weeks[1].open_issues, 0);
  });
});
