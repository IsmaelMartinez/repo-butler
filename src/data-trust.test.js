import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  finiteOrNull, finiteOr, isWeekKey, withTrustedNumbers,
  trustedDetails, trustedChartData, trustedRepoCache, trustedRepoNames, CACHED_DETAIL_KEYS,
} from './data-trust.js';

// A count that came back from the data branch as markup rather than a number.
const PAYLOAD = '0</script><script>alert(1)</script>';

describe('finiteOrNull / finiteOr', () => {
  it('keeps finite numbers, zero and negatives included', () => {
    for (const n of [0, 1, -3, 2.5]) assert.equal(finiteOrNull(n), n);
  });

  it('turns everything else into null — a numeric string is not a number', () => {
    for (const v of ['7', PAYLOAD, '', null, undefined, NaN, Infinity, -Infinity, true, {}, [], [3]]) {
      assert.equal(finiteOrNull(v), null, String(v));
    }
  });

  it('finiteOr substitutes the fallback', () => {
    assert.equal(finiteOr(PAYLOAD, 0), 0);
    assert.equal(finiteOr(undefined, 5), 5);
    assert.equal(finiteOr(4, 5), 4);
  });
});

describe('isWeekKey', () => {
  it('accepts the store\'s own week keys and nothing else', () => {
    assert.equal(isWeekKey('2026-W07'), true);
    for (const v of ['2026-W7', "2026-W07'</script>", 'unknown', '', null, 202607]) assert.equal(isWeekKey(v), false, String(v));
  });
});

describe('withTrustedNumbers', () => {
  it('forces count-like keys to a number or null at any depth', () => {
    const out = withTrustedNumbers({ count: PAYLOAD, nested: [{ comments: '3', number: 12, title: 'kept <b>' }], views_14d: { count: 9, uniques: PAYLOAD } });
    assert.deepEqual(out, { count: null, nested: [{ comments: null, number: 12, title: 'kept <b>' }], views_14d: { count: 9, uniques: null } });
  });

  it('keeps strings, booleans, nulls and the unreadable-scanner marker as they are', () => {
    const v = { unreadable: true, max_severity: 'high', enabled: false, x: null };
    assert.deepEqual(withTrustedNumbers(v), v);
  });

  it('drops keys that could reach the prototype', () => {
    const out = withTrustedNumbers(JSON.parse('{"__proto__":{"polluted":1},"constructor":{"a":1},"ok":1}'));
    assert.deepEqual(Object.keys(out), ['ok']);
    assert.equal({}.polluted, undefined);
  });

  it('stops at a nesting depth no cached object reaches', () => {
    let deep = { count: 1 };
    for (let i = 0; i < 40; i++) deep = { child: deep };
    assert.doesNotThrow(() => withTrustedNumbers(deep));
  });
});

describe('trustedDetails', () => {
  const real = {
    commits: 41, weekly: [0, 3, 1], license: 'MIT', ci: 4, communityHealth: 85,
    vulns: { count: 2, critical: 0, high: 1, medium: 1, low: 0, max_severity: 'high' },
    ciPassRate: 0.97, open_issues: 3, open_bugs: 1, open_prs: 2, released_at: '2026-11-01T00:00:00Z',
    hasIssueTemplate: true, hasAutoMergeWorkflow: false, hasReleaseWorkflow: true, hasOsvScanner: true,
    allowAutoMerge: true, hasCodeowners: true, hasSecurityPolicy: true, hasCopilotReview: null,
    requiresStatusChecks: true, autofix: { enabled: true, paused: false }, libyear: null,
    codeScanning: { unreadable: true }, secretScanning: null,
    traffic: { views_14d: { count: 41, uniques: 22 }, clones_14d: null }, contributors: 2,
    sbom: { count: 1, packages: [{ id: 'SPDXRef-npm-widget', name: 'widget', version: null, purl: null, license: null }] },
  };

  it('returns a genuine entry unchanged', () => {
    assert.deepEqual(trustedDetails(real), real);
  });

  it('covers every key a genuine entry carries', () => {
    for (const k of Object.keys(real)) assert.ok(CACHED_DETAIL_KEYS.includes(k), k);
  });

  it('copies only allow-listed keys', () => {
    const out = trustedDetails({ ...real, injected: '<img src=x onerror=alert(1)>', __html: PAYLOAD });
    assert.deepEqual(out, real);
  });

  it('turns a wrong-typed value into null (unknown), never passes it through', () => {
    const out = trustedDetails({ ...real, open_issues: PAYLOAD, ci: '4', hasCodeowners: 'true', license: { a: 1 }, vulns: PAYLOAD, weekly: [1, PAYLOAD, 2] });
    assert.equal(out.open_issues, null);
    assert.equal(out.ci, null);
    assert.equal(out.hasCodeowners, null);
    assert.equal(out.license, null);
    assert.equal(out.vulns, null);
    assert.deepEqual(out.weekly, [1, 0, 2]);
    assert.ok(!JSON.stringify(out).includes('script'));
  });

  it('reads a malformed SBOM as unread, never as one with no packages', () => {
    for (const sbom of [PAYLOAD, {}, { count: 1 }, { count: '1', packages: [] }, { count: 1, packages: PAYLOAD }]) {
      assert.equal(trustedDetails({ sbom }).sbom, null);
    }
  });

  it('reads a partial SBOM as unread, never as the packages that survived', () => {
    const row = { id: 'a', name: 'a' };
    for (const sbom of [
      { count: 2, packages: [row] }, { count: 2, packages: [row, 7] }, { count: 1, packages: [{ name: { a: 1 } }] },
      { count: 1, packages: [{ id: 'a' }] }, { count: 1, packages: [{ name: 'a' }] },
      { count: 1, packages: [{ ...row, license: { a: 1 } }] },
    ]) {
      assert.equal(trustedDetails({ sbom }).sbom, null);
    }
    assert.deepEqual(trustedDetails({ sbom: { count: 0, packages: [] } }).sbom, { count: 0, packages: [] });
  });

  it('gives a cached package a null version and purl, whatever the branch holds', () => {
    assert.deepEqual(trustedDetails({ sbom: { count: 1, packages: [{ id: 'a', name: 'a', version: '1.0.0', purl: 'pkg:npm/a@1.0.0', license: 'MIT', extra: PAYLOAD }] } }).sbom,
      { count: 1, packages: [{ id: 'a', name: 'a', version: null, purl: null, license: 'MIT' }] });
  });

  it('keeps an absent key absent, so "never recorded" is not turned into null', () => {
    const out = trustedDetails({ ci: 2 });
    assert.deepEqual(out, { ci: 2 });
  });

  it('gives an empty object for anything that is not an object', () => {
    for (const v of [null, undefined, PAYLOAD, 3, []]) assert.deepEqual(trustedDetails(v), {});
  });
});

describe('trustedChartData', () => {
  it('type-checks counts and keeps labels as strings for the render site to escape', () => {
    const out = trustedChartData({
      prActivity: [{ month: "Jan'</script>", count: PAYLOAD }, 'not-an-object'],
      issueActivity: [{ month: 'Feb 26', opened: 2, closed: PAYLOAD }],
      openPRs: [{ number: PAYLOAD, title: '<b>t</b>', age_days: 4, labels: ['x'] }],
      weeklyCommits: [1, PAYLOAD],
      cycleTime: { median_hours: 2, p90_hours: PAYLOAD, sample_size: 9 },
      openIssueCount: PAYLOAD,
      prAuthors: [{ author: 'dev', count: 3, firstTime: true }, { author: 7, count: 1e12 }, { author: 'x', count: -4 }],
      contributors: PAYLOAD,
      meta: { stargazers_count: PAYLOAD, homepage: 'https://example.com' },
    });
    assert.deepEqual(out.prActivity, [{ month: "Jan'</script>", count: 0 }]);
    assert.deepEqual(out.issueActivity, [{ month: 'Feb 26', opened: 2, closed: 0 }]);
    assert.deepEqual(out.openPRs, [{ number: null, title: '<b>t</b>', age_days: 4, labels: ['x'] }]);
    assert.deepEqual(out.weeklyCommits, [1, 0]);
    assert.deepEqual(out.cycleTime, { median_hours: 2, p90_hours: null, sample_size: 9 });
    assert.equal(out.openIssueCount, null);
    assert.equal(out.contributors, 0);
    assert.equal(out.prAuthorsCapped, false);
    assert.equal(trustedChartData({ prAuthorsCapped: true }).prAuthorsCapped, true);
    assert.equal(trustedChartData({ releasesCapped: true }).releasesCapped, true);
    assert.equal(trustedDetails({ contributorsCapped: true }).contributorsCapped, true);
    assert.equal(out.meta.stargazers_count, null);
    assert.equal(out.meta.homepage, 'https://example.com');
    // Per-author counts are expanded into arrays downstream: bounded, whole, non-negative.
    assert.deepEqual(out.prAuthors.map(a => a.count), [3, 10000, 0]);
    assert.deepEqual(out.prAuthors.map(a => a.author), ['dev', '7', 'x']);
    assert.equal(out.prAuthors[0].firstTime, true);
    assert.deepEqual(out.releases, []);
  });

  it('is null when there is no chart data', () => {
    assert.equal(trustedChartData(undefined), null);
    assert.equal(trustedChartData('x'), null);
  });
});

describe('trustedRepoNames', () => {
  it('keeps repo names and reads anything but a list as unknown', () => {
    assert.deepEqual(trustedRepoNames(['a', 'b.c_d-e', 7, null, '<b>', '../x', 'x'.repeat(101)]), ['a', 'b.c_d-e']);
    assert.deepEqual(trustedRepoNames([]), []);
    for (const v of [undefined, null, 'a', 3, { a: 1 }]) assert.equal(trustedRepoNames(v), null);
  });
});

describe('trustedRepoCache', () => {
  it('returns a genuine cache unchanged', () => {
    const cache = { repos: { a: { schemaVersion: 10, id: 5, pushed_at: '2026-01-01T00:00:00Z', open_issues_count: 2, details: { ci: 2 } } } };
    assert.deepEqual(trustedRepoCache(cache), cache);
  });

  it('keeps absent entry keys absent', () => {
    const cache = { repos: { a: { schemaVersion: 1, pushed_at: '2026-01-01T00:00:00Z', details: { ci: 2 } } } };
    assert.deepEqual(trustedRepoCache(cache), cache);
  });

  it('makes a wrong-typed cache key miss rather than match', () => {
    const out = trustedRepoCache({ repos: { a: { schemaVersion: '10', id: 'x', pushed_at: 5, open_issues_count: PAYLOAD, details: { ci: PAYLOAD } } } });
    assert.deepEqual(out.repos.a, { schemaVersion: null, id: null, pushed_at: null, open_issues_count: null, details: { ci: null } });
  });

  it('drops entries that are not objects and is null for a non-cache', () => {
    assert.deepEqual(trustedRepoCache({ repos: { a: PAYLOAD, b: null, c: { details: {} } } }).repos, { c: { details: {} } });
    for (const v of [null, PAYLOAD, [], { repos: PAYLOAD }, {}]) assert.equal(trustedRepoCache(v), null);
  });
});
