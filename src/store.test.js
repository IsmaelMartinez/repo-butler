import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeSnapshotHash, createStore } from './store.js';

// Minimal fake gh client for exercising prune behaviour through the public
// writePortfolioWeekly entry point. Records putFile/deleteFile calls so tests
// can assert which files were pruned and the commit message used.
function makeFakeGh({ existing = [], deleteThrows = false } = {}) {
  const files = new Set(existing);
  const calls = { put: [], delete: [] };
  return {
    files,
    calls,
    request: async (path) => {
      if (path.includes(`/branches/repo-butler-data`)) return { name: 'repo-butler-data' };
      throw new Error(`unexpected request ${path}`);
    },
    getFileContent: async () => null,
    putFile: async (_o, _r, path) => { calls.put.push(path); files.add(path.split('/').pop()); },
    listDir: async () => Array.from(files),
    deleteFile: async (_o, _r, path, opts) => {
      calls.delete.push({ path, message: opts.message });
      if (deleteThrows) throw new Error('boom');
    },
  };
}

const PORTFOLIO = {
  repos: [{ name: 'a', archived: false, fork: false, stars: 0, pushed_at: '2026-01-01T00:00:00Z', open_issues: 0 }],
};
const REPO_DETAILS = { a: { commits: 1, license: 'MIT', ci: 1, communityHealth: 80, vulns: null, ciPassRate: 1, released_at: '2026-01-01T00:00:00Z' } };

describe('computeSnapshotHash', () => {
  it('returns a consistent 64-char hex string', () => {
    const snapshot = { summary: { open_issues: 5, releases: 2 } };
    const hash = computeSnapshotHash(snapshot);
    assert.equal(typeof hash, 'string');
    assert.equal(hash.length, 64);
    assert.match(hash, /^[0-9a-f]{64}$/);
    // Same input produces same output.
    assert.equal(computeSnapshotHash(snapshot), hash);
  });

  it('produces different hashes for different summaries', () => {
    const a = computeSnapshotHash({ summary: { open_issues: 5 } });
    const b = computeSnapshotHash({ summary: { open_issues: 6 } });
    assert.notEqual(a, b);
  });

  it('handles null summary gracefully', () => {
    const hash = computeSnapshotHash({ summary: null });
    assert.equal(typeof hash, 'string');
    assert.equal(hash.length, 64);
    assert.match(hash, /^[0-9a-f]{64}$/);
  });

  it('handles missing summary gracefully', () => {
    const hash = computeSnapshotHash({});
    assert.equal(typeof hash, 'string');
    assert.equal(hash.length, 64);
    // Missing summary should produce the same hash as null summary.
    assert.equal(hash, computeSnapshotHash({ summary: null }));
  });

  it('handles null snapshot gracefully', () => {
    const hash = computeSnapshotHash(null);
    assert.equal(typeof hash, 'string');
    assert.equal(hash.length, 64);
  });

  it('ignores fields outside summary', () => {
    const a = computeSnapshotHash({ summary: { open_issues: 5 }, timestamp: '2026-01-01' });
    const b = computeSnapshotHash({ summary: { open_issues: 5 }, timestamp: '2026-03-20' });
    assert.equal(a, b);
  });

  it('produces different hashes when templateVersion differs', () => {
    const snapshot = { summary: { open_issues: 5 } };
    const a = computeSnapshotHash({ ...snapshot, _templateVersion: 'abc123' });
    const b = computeSnapshotHash({ ...snapshot, _templateVersion: 'def456' });
    assert.notEqual(a, b);
  });

  it('is backward compatible when no templateVersion provided', () => {
    const snapshot = { summary: { open_issues: 5 } };
    const withoutVersion = computeSnapshotHash(snapshot);
    const withEmptyVersion = computeSnapshotHash({ ...snapshot, _templateVersion: '' });
    assert.equal(withoutVersion, withEmptyVersion);
  });

  it('produces different hashes when dateBucket differs', () => {
    const snapshot = { summary: { open_issues: 5 } };
    const a = computeSnapshotHash({ ...snapshot, _dateBucket: '2026-04-08' });
    const b = computeSnapshotHash({ ...snapshot, _dateBucket: '2026-04-09' });
    assert.notEqual(a, b);
  });
});

describe('enrichPortfolioSummary', () => {
  it('adds computed tier data to a gold-level repo', async () => {
    const { enrichPortfolioSummary } = await import('./store.js');
    const summary = {
      open_issues: 0, open_bugs: 0, commits_6mo: 100, stars: 5, license: 'MIT',
      communityHealth: 90, ciPassRate: 0.98, vulns: { count: 0, max_severity: null },
      codeScanning: null, secretScanning: { count: 0 }, ci: 4,
      released_at: new Date().toISOString(), pushed_at: new Date().toISOString(),
    };
    const result = enrichPortfolioSummary(summary, 'test-repo', {});
    assert.ok(result.computed, 'should have computed field');
    assert.equal(result.computed.tier, 'gold');
    assert.ok(Array.isArray(result.computed.checks));
    assert.equal(result.computed.next_step, null);
  });

  it('shows next_step for non-gold repo', async () => {
    const { enrichPortfolioSummary } = await import('./store.js');
    const summary = {
      open_issues: 0, open_bugs: 0, commits_6mo: 10, stars: 0, license: null,
      communityHealth: 40, ciPassRate: null, vulns: null, codeScanning: null,
      secretScanning: null, ci: 0, released_at: null, pushed_at: new Date().toISOString(),
    };
    const result = enrichPortfolioSummary(summary, 'test-repo', {});
    assert.ok(result.computed.tier !== 'gold');
    assert.ok(result.computed.next_step !== null);
  });
});

describe('buildPortfolioSnapshot', () => {
  it('records an unknown open-issue count as null, not the combined issues+PRs count (#531)', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [
      { name: 'unread', open_issues: 30, archived: false, fork: false, pushed_at: new Date().toISOString() },
      { name: 'read', open_issues: 30, archived: false, fork: false, pushed_at: new Date().toISOString() },
    ];
    const details = { unread: { open_issues: null, open_bugs: null }, read: { open_issues: 4, open_bugs: null } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.equal(snapshot.repos.unread.open_issues, null);
    assert.equal(snapshot.repos.read.open_issues, 4);
    const issueCheck = r => r.computed.checks.find(c => c.name === 'Fewer than 20 open issues');
    assert.equal(issueCheck(snapshot.repos.unread).passed, false, 'an unknown count does not pass the tier check');
    assert.equal(issueCheck(snapshot.repos.read).passed, true);
  });

  it('includes schema_version and computed tiers', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [{ name: 'a', archived: false, fork: false, stars: 1, pushed_at: new Date().toISOString(), open_issues: 0 }];
    const details = { a: { open_issues: 0, open_bugs: 0, commits: 10, license: 'MIT', ci: 2, communityHealth: 80, vulns: null, ciPassRate: 0.9, released_at: new Date().toISOString() } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.equal(snapshot.schema_version, 'v1');
    assert.ok(snapshot.repos.a, 'should have repo a');
    assert.ok(snapshot.repos.a.computed, 'repo should have computed field');
    assert.ok(snapshot.repos.a.computed.tier);
  });

  it('skips archived and fork repos', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [
      { name: 'active', archived: false, fork: false, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 },
      { name: 'archived', archived: true, fork: false, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 },
      { name: 'forked', archived: false, fork: true, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 },
    ];
    const details = { active: { commits: 5 }, archived: { commits: 1 }, forked: { commits: 1 } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.ok(snapshot.repos.active);
    assert.equal(snapshot.repos.archived, undefined);
    assert.equal(snapshot.repos.forked, undefined);
  });

  it('passes traffic through from details to the snapshot', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [{ name: 'a', archived: false, fork: false, stars: 4500, pushed_at: new Date().toISOString(), open_issues: 0 }];
    const traffic = {
      views_14d: { count: 1234, uniques: 567 },
      clones_14d: { count: 89, uniques: 45 },
    };
    const details = { a: { commits: 10, license: 'MIT', ci: 2, communityHealth: 80, vulns: null, ciPassRate: 0.9, released_at: new Date().toISOString(), traffic } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.deepEqual(snapshot.repos.a.traffic, traffic);
  });

  it('stores null traffic when details omit it', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [{ name: 'a', archived: false, fork: false, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 }];
    const details = { a: { commits: 1, license: 'MIT', ci: 1, communityHealth: 80, vulns: null, ciPassRate: 1, released_at: new Date().toISOString() } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.equal(snapshot.repos.a.traffic, null);
  });
});

describe('fetchTraffic', () => {
  it('returns normalised 14-day counts when both endpoints succeed', async () => {
    const { fetchTraffic } = await import('./report-portfolio-data.js');
    const calls = [];
    const fakeGh = {
      request: async (path) => {
        calls.push(path);
        if (path.endsWith('/traffic/views')) return { count: 200, uniques: 90, views: [] };
        if (path.endsWith('/traffic/clones')) return { count: 30, uniques: 12, clones: [] };
        throw new Error(`unexpected path ${path}`);
      },
    };
    const result = await fetchTraffic(fakeGh, 'owner', 'repo');
    assert.equal(calls.length, 2);
    assert.deepEqual(result, {
      views_14d: { count: 200, uniques: 90 },
      clones_14d: { count: 30, uniques: 12 },
    });
  });

  it('returns null when both endpoints fail (e.g. 403 from missing scope)', async () => {
    const { fetchTraffic } = await import('./report-portfolio-data.js');
    const fakeGh = {
      request: async () => { throw new Error('403 Forbidden'); },
    };
    const result = await fetchTraffic(fakeGh, 'owner', 'repo');
    assert.equal(result, null);
  });

  it('returns a partial object when only one endpoint fails', async () => {
    const { fetchTraffic } = await import('./report-portfolio-data.js');
    const fakeGh = {
      request: async (path) => {
        if (path.endsWith('/traffic/views')) return { count: 5, uniques: 3 };
        throw new Error('404 Not Found');
      },
    };
    const result = await fetchTraffic(fakeGh, 'owner', 'repo');
    assert.deepEqual(result, {
      views_14d: { count: 5, uniques: 3 },
      clones_14d: null,
    });
  });

  it('coerces missing count/uniques to 0 rather than undefined', async () => {
    const { fetchTraffic } = await import('./report-portfolio-data.js');
    const fakeGh = {
      request: async (path) => {
        if (path.endsWith('/traffic/views')) return {};
        if (path.endsWith('/traffic/clones')) return { count: 1 };
        return null;
      },
    };
    const result = await fetchTraffic(fakeGh, 'owner', 'repo');
    assert.deepEqual(result, {
      views_14d: { count: 0, uniques: 0 },
      clones_14d: { count: 1, uniques: 0 },
    });
  });
});

describe('enrichPortfolioSummary', () => {
  it('adds computed tier data to a gold-level repo', async () => {
    const { enrichPortfolioSummary } = await import('./store.js');
    const summary = {
      open_issues: 0, open_bugs: 0, commits_6mo: 100, stars: 5, license: 'MIT',
      communityHealth: 90, ciPassRate: 0.98, vulns: { count: 0, max_severity: null },
      codeScanning: null, secretScanning: { count: 0 }, ci: 4,
      released_at: new Date().toISOString(), pushed_at: new Date().toISOString(),
    };
    const result = enrichPortfolioSummary(summary, 'test-repo', {});
    assert.ok(result.computed, 'should have computed field');
    assert.equal(result.computed.tier, 'gold');
    assert.ok(Array.isArray(result.computed.checks));
    assert.equal(result.computed.next_step, null);
  });

  it('shows next_step for non-gold repo', async () => {
    const { enrichPortfolioSummary } = await import('./store.js');
    const summary = {
      open_issues: 0, open_bugs: 0, commits_6mo: 10, stars: 0, license: null,
      communityHealth: 40, ciPassRate: null, vulns: null, codeScanning: null,
      secretScanning: null, ci: 0, released_at: null, pushed_at: new Date().toISOString(),
    };
    const result = enrichPortfolioSummary(summary, 'test-repo', {});
    assert.ok(result.computed.tier !== 'gold');
    assert.ok(result.computed.next_step !== null);
  });
});

describe('buildPortfolioSnapshot', () => {
  it('includes schema_version and computed tiers', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [{ name: 'a', archived: false, fork: false, stars: 1, pushed_at: new Date().toISOString(), open_issues: 0 }];
    const details = { a: { open_issues: 0, open_bugs: 0, commits: 10, license: 'MIT', ci: 2, communityHealth: 80, vulns: null, ciPassRate: 0.9, released_at: new Date().toISOString() } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.equal(snapshot.schema_version, 'v1');
    assert.ok(snapshot.repos.a, 'should have repo a');
    assert.ok(snapshot.repos.a.computed, 'repo should have computed field');
    assert.ok(snapshot.repos.a.computed.tier);
  });

  it('skips archived and fork repos', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [
      { name: 'active', archived: false, fork: false, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 },
      { name: 'archived', archived: true, fork: false, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 },
      { name: 'forked', archived: false, fork: true, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 },
    ];
    const details = { active: { commits: 5 }, archived: { commits: 1 }, forked: { commits: 1 } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.ok(snapshot.repos.active);
    assert.equal(snapshot.repos.archived, undefined);
    assert.equal(snapshot.repos.forked, undefined);
  });
});

describe('pruneDir (via writePortfolioWeekly)', () => {
  it('only deletes the oldest files beyond MAX_WEEKLY_SNAPSHOTS', async () => {
    // 14 existing weekly files (sorted lexicographically by ISO week key); after
    // adding the new week, MAX is 12, so the 3 oldest should be pruned.
    const existing = Array.from({ length: 14 }, (_, i) => `2025-W${String(i + 1).padStart(2, '0')}.json`);
    const gh = makeFakeGh({ existing });
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    await store.writePortfolioWeekly(PORTFOLIO, REPO_DETAILS, {});

    // 15 files now exist (14 existing + 1 new); 12 retained → 3 deleted, the 3 oldest by name.
    assert.equal(gh.calls.delete.length, 3);
    const deletedNames = gh.calls.delete.map(c => c.path.split('/').pop()).sort();
    assert.deepEqual(deletedNames, ['2025-W01.json', '2025-W02.json', '2025-W03.json']);
  });

  it('uses the supplied messagePrefix in the commit message', async () => {
    const existing = Array.from({ length: 12 }, (_, i) => `2025-W${String(i + 1).padStart(2, '0')}.json`);
    const gh = makeFakeGh({ existing });
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    await store.writePortfolioWeekly(PORTFOLIO, REPO_DETAILS, {});

    assert.equal(gh.calls.delete.length, 1);
    assert.match(gh.calls.delete[0].message, /^chore: prune old portfolio snapshot /);
  });

  it('does not prune when file count is at or below the cap', async () => {
    // 11 existing + 1 new = 12, exactly at the cap, so no deletes.
    const existing = Array.from({ length: 11 }, (_, i) => `2025-W${String(i + 1).padStart(2, '0')}.json`);
    const gh = makeFakeGh({ existing });
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    await store.writePortfolioWeekly(PORTFOLIO, REPO_DETAILS, {});

    assert.equal(gh.calls.delete.length, 0);
  });

  it('swallows delete errors so pruning never propagates failure', async () => {
    const existing = Array.from({ length: 14 }, (_, i) => `2025-W${String(i + 1).padStart(2, '0')}.json`);
    const gh = makeFakeGh({ existing, deleteThrows: true });
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    // Should not throw despite every delete throwing.
    await store.writePortfolioWeekly(PORTFOLIO, REPO_DETAILS, {});
    assert.equal(gh.calls.delete.length, 3);
  });
});

// #477: a repo held below Gold only by an unread scanner is stored as
// provisional, and its next step never names a check nobody observed.
describe('enrichPortfolioSummary — provisional tier', () => {
  it('marks a provisional tier and names no unobserved next step', async () => {
    const { enrichPortfolioSummary } = await import('./store.js');
    const summary = {
      open_issues: 0, open_bugs: 0, commits_6mo: 100, stars: 5, license: 'MIT',
      communityHealth: 90, ciPassRate: 0.98, vulns: { count: 0, max_severity: null },
      codeScanning: { unreadable: true }, secretScanning: { count: 0 }, ci: 4,
      released_at: new Date().toISOString(), pushed_at: new Date().toISOString(),
    };
    const { computed } = enrichPortfolioSummary(summary, 'test-repo', {});
    assert.equal(computed.tier, 'silver');
    assert.equal(computed.provisional, true);
    assert.equal(computed.next_step, null);

    const real = enrichPortfolioSummary({ ...summary, communityHealth: 60 }, 'test-repo', {}).computed;
    assert.equal(real.provisional, false, 'an observed gap holds the tier');
    assert.equal(real.next_step, 'Community health above 80%');
  });
});

describe('writeGovernanceWeekly / readLatestGovernanceWeekly', () => {
  it('writes findings wrapped as { findings } to the current week file', async () => {
    const gh = makeFakeGh();
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });
    const findings = [{ type: 'open-vulnerability', repo: 'a', autofixEnabled: false }];

    await store.writeGovernanceWeekly(findings);

    assert.equal(gh.calls.put.length, 1);
    assert.match(gh.calls.put[0], /^snapshots\/governance-weekly\/\d{4}-W\d{2}\.json$/);
  });

  // #477: the unread count travels with the findings, so a trend can tell a
  // repo that dropped out because it went unread from one that was fixed.
  it('records how many repos had a scanner unread alongside the findings', async () => {
    const gh = makeFakeGh();
    const written = [];
    gh.putFile = async (_o, _r, path, content) => { written.push(JSON.parse(content)); };
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    await store.writeGovernanceWeekly([], { unreadSecurity: 2 });

    assert.deepEqual(written, [{ findings: [], unreadSecurity: 2 }]);
  });

  it('records which repos the audits could not read alongside the findings', async () => {
    const gh = makeFakeGh();
    const written = [];
    gh.putFile = async (_o, _r, path, content) => { written.push(JSON.parse(content)); };
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    await store.writeGovernanceWeekly([], { unreadSecurity: 0, unreadRepos: ['a'] });

    assert.deepEqual(written, [{ findings: [], unreadSecurity: 0, unreadRepos: ['a'] }]);
  });

  it('does nothing for non-array input', async () => {
    const gh = makeFakeGh();
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    await store.writeGovernanceWeekly(null);

    assert.equal(gh.calls.put.length, 0);
  });

  it('returns null when no weekly snapshots exist yet', async () => {
    const gh = makeFakeGh();
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    assert.equal(await store.readLatestGovernanceWeekly(), null);
  });

  it('reads the lexicographically-last file and tags it with _week', async () => {
    const latestFindings = [{ type: 'open-vulnerability', repo: 'x', autofixEnabled: false }];
    const gh = makeFakeGh({ existing: ['2025-W01.json', '2025-W02.json'] });
    gh.getFileContent = async (_o, _r, path) => {
      if (path.endsWith('2025-W02.json')) return JSON.stringify({ findings: latestFindings });
      if (path.endsWith('2025-W01.json')) return JSON.stringify({ findings: [] });
      return null;
    };
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    const result = await store.readLatestGovernanceWeekly();

    assert.equal(result._week, '2025-W02');
    assert.deepEqual(result.findings, latestFindings);
  });

  it('readLatestPortfolioWeekly beforeWeek skips the current-week file (tier-regression baseline)', async () => {
    // The governance tier-regression detector diffs against the PREVIOUS week:
    // the current-week file is overwritten up to 4x/day, so without beforeWeek
    // an intraday run would diff against its own earlier write and a regression
    // finding would vanish after one run instead of persisting for the week.
    const gh = makeFakeGh({ existing: ['2026-W26.json', '2026-W27.json'] });
    gh.getFileContent = async (_o, _r, path) => {
      if (path.endsWith('2026-W27.json')) return JSON.stringify({ schema_version: 'v1', repos: { a: { computed: { tier: 'silver' } } } });
      if (path.endsWith('2026-W26.json')) return JSON.stringify({ schema_version: 'v1', repos: { a: { computed: { tier: 'gold' } } } });
      return null;
    };
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    const latest = await store.readLatestPortfolioWeekly();
    assert.equal(latest._week, '2026-W27', 'without beforeWeek the newest file wins');

    const prior = await store.readLatestPortfolioWeekly({ beforeWeek: '2026-W27' });
    assert.equal(prior._week, '2026-W26', 'beforeWeek excludes the current week');
    assert.equal(prior.repos.a.computed.tier, 'gold');

    assert.equal(await store.readLatestPortfolioWeekly({ beforeWeek: '2026-W26' }), null,
      'no file strictly before the given week means no baseline');
  });

  it('prunes old governance-weekly snapshots beyond MAX_WEEKLY_SNAPSHOTS', async () => {
    const existing = Array.from({ length: 14 }, (_, i) => `2025-W${String(i + 1).padStart(2, '0')}.json`);
    const gh = makeFakeGh({ existing });
    const store = createStore({ owner: 'o', repo: 'r', token: 't', gh });

    await store.writeGovernanceWeekly([{ type: 'open-vulnerability', repo: 'a' }]);

    assert.equal(gh.calls.delete.length, 3);
    assert.match(gh.calls.delete[0].message, /^chore: prune old governance snapshot /);
  });
});

describe('buildPortfolioSnapshot — ci tri-state', () => {
  it('preserves an unknown ci as null rather than coercing it to zero', async () => {
    // This snapshot is what detectTierRegressions diffs. Coercing an unread ci
    // to 0 here makes it indistinguishable from a repo with genuinely no CI,
    // which is enough on its own to substantiate a high-priority tier-regression
    // finding for a decline nobody observed — the tri-state has to survive the
    // whole way from the fetch to the persisted snapshot to be worth anything.
    const { buildPortfolioSnapshot } = await import('./store.js');
    const mk = name => ({ name, archived: false, fork: false, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 });
    const repos = [mk('unread'), mk('observed'), mk('uncapped')];
    const details = {
      unread: { ci: null, license: 'MIT' },
      observed: { ci: 0, license: 'MIT' },
      uncapped: {},   // past PORTFOLIO_DETAIL_LIMIT — never fetched at all
    };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.equal(snapshot.repos.unread.ci, null);
    // A real zero is an observation and must stay one.
    assert.equal(snapshot.repos.observed.ci, 0);
    // A repo nobody fetched is unknown too, not zero.
    assert.equal(snapshot.repos.uncapped.ci, null);
  });

  it('persists an unreadable scanner as its marker, not as null, and never stores Gold on it (#452)', async () => {
    // detectTierRegressions keys on this marker; a null would read as the
    // scanner's own "not enabled" answer and substantiate a regression.
    const { buildPortfolioSnapshot } = await import('./store.js');
    const now = new Date().toISOString();
    const repos = [{ name: 'a', archived: false, fork: false, stars: 1, pushed_at: now, open_issues: 0 }];
    const details = { a: {
      open_issues: 0, open_bugs: 0, commits: 10, license: 'MIT', ci: 2, communityHealth: 90, ciPassRate: 0.9, released_at: now,
      vulns: { count: 0, max_severity: null }, codeScanning: { unreadable: true }, secretScanning: { count: 0 },
    } };
    const snapshot = JSON.parse(JSON.stringify(buildPortfolioSnapshot(repos, details, {})));
    assert.deepEqual(snapshot.repos.a.codeScanning, { unreadable: true });
    assert.notEqual(snapshot.repos.a.computed.tier, 'gold');
  });
});

describe('buildPortfolioSnapshot — repo ID propagation', () => {
  it('includes repo id in snapshot data when present', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [{ id: 12345, name: 'my-repo', archived: false, fork: false, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 }];
    const details = { 'my-repo': { commits: 5 } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.equal(snapshot.repos['my-repo'].id, 12345);
  });

  it('stores null id when repo object lacks it', async () => {
    const { buildPortfolioSnapshot } = await import('./store.js');
    const repos = [{ name: 'no-id', archived: false, fork: false, stars: 0, pushed_at: new Date().toISOString(), open_issues: 0 }];
    const details = { 'no-id': { commits: 1 } };
    const snapshot = buildPortfolioSnapshot(repos, details, {});
    assert.equal(snapshot.repos['no-id'].id, null);
  });
});

// readJSON collapses "absent" and "unreadable" into null, which is destructive
// for a file that is read, merged and written back whole: the unreadable case
// looks empty, and the write then replaces the accumulated history.
describe('readJSONChecked', () => {
  const store = (gh) => createStore({ owner: 'o', repo: 'r', token: 't', gh });

  it('returns the parsed data when the file reads', async () => {
    const gh = makeFakeGh();
    gh.getFileContent = async () => JSON.stringify([{ title: 'a' }]);
    const result = await store(gh).readJSONChecked('snapshots/watchlist.json');
    assert.deepEqual(result, { data: [{ title: 'a' }], readable: true });
  });

  // A non-empty listing that lacks the file is the only proof of absence.
  it('reports absence as readable when the directory listing excludes the file', async () => {
    const gh = makeFakeGh({ existing: ['latest.json'] });
    const result = await store(gh).readJSONChecked('snapshots/watchlist.json');
    assert.equal(result.readable, true);
    assert.equal(result.data, null);
    assert.equal(result.reason, 'absent');
  });

  // listDir also returns [] on error, so an empty listing proves nothing.
  it('reports unreadable when the directory listing is empty', async () => {
    const gh = makeFakeGh();
    const result = await store(gh).readJSONChecked('snapshots/watchlist.json');
    assert.equal(result.readable, false);
    assert.equal(result.reason, 'unreadable');
  });

  // getFileContent returns null for a rate-limited or over-1MB read while the
  // listing still names the file — the destructive case this exists to catch.
  it('reports unreadable when the file is listed but the read failed', async () => {
    const gh = makeFakeGh({ existing: ['watchlist.json'] });
    const result = await store(gh).readJSONChecked('snapshots/watchlist.json');
    assert.equal(result.readable, false);
    assert.equal(result.reason, 'unreadable');
  });

  // lastIndexOf('/') is -1 for a root-level path, and slicing on that asks for
  // a directory named after the path minus its last character.
  it('handles a root-level path with no directory separator', async () => {
    const gh = makeFakeGh();
    // Only a request for the ROOT directory lists anything, so asking for the
    // wrong directory name reads as an unreadable branch.
    const asked = [];
    gh.listDir = async (_o, _r, dir) => {
      asked.push(dir);
      return dir === '' ? ['other.json'] : [];
    };
    const result = await store(gh).readJSONChecked('watchlist.json');
    assert.deepEqual(asked, [''], 'must list the root, not a truncated path');
    assert.equal(result.readable, true, 'a listed root directory still proves absence');
    assert.equal(result.reason, 'absent');
  });

  it('reports unreadable for malformed JSON rather than replacing it', async () => {
    const gh = makeFakeGh();
    gh.getFileContent = async () => '{ truncated';
    const result = await store(gh).readJSONChecked('snapshots/watchlist.json');
    assert.equal(result.readable, false);
    assert.equal(result.reason, 'unparseable');
  });
});

// The Contents API stops inlining content above 1 MB: it answers with
// `encoding: "none"`, an empty `content` and the blob `sha`. repo-cache.json
// crossed that line (#449), so a Contents-only read returned null on every run
// and fetchPortfolioDetails never saw a cache hit.
describe('readRepoCache', () => {
  const CACHE = { repos: { a: { schemaVersion: 1, pushed_at: '2026-01-01T00:00:00Z', details: { ci: 2 } } } };
  const BLOB_SHA = 'c1eee2546c92c6407e1107f6f88062808dc1553a';
  const store = (gh) => createStore({ owner: 'o', repo: 'r', token: 't', gh });

  // `contents` / `blob` are each either a response or a function that throws.
  function largeFileGh({ contents, blob }) {
    const asked = [];
    const gh = makeFakeGh();
    gh.request = async (path, opts) => {
      asked.push({ path, ref: opts?.params?.ref });
      if (path === '/repos/o/r/contents/snapshots/repo-cache.json') return typeof contents === 'function' ? contents() : contents;
      if (path === `/repos/o/r/git/blobs/${BLOB_SHA}`) return typeof blob === 'function' ? blob() : blob;
      throw new Error(`unexpected request ${path}`);
    };
    return { gh, asked };
  }
  const httpError = (status) => () => { throw Object.assign(new Error(`HTTP ${status}`), { status }); };
  const b64 = (s) => Buffer.from(s).toString('base64');

  it('reads an over-1 MB cache through the blob API', async () => {
    const { gh, asked } = largeFileGh({
      contents: { encoding: 'none', content: '', sha: BLOB_SHA, size: 1999870 },
      blob: { sha: BLOB_SHA, encoding: 'base64', content: b64(JSON.stringify(CACHE)) },
    });
    assert.deepEqual(await store(gh).readRepoCache(), CACHE);
    assert.equal(asked[0].ref, 'repo-butler-data', 'the contents read must target the data branch');
  });

  it('still reads an inline (under 1 MB) cache without a blob call', async () => {
    const { gh, asked } = largeFileGh({
      contents: { encoding: 'base64', content: b64(JSON.stringify(CACHE)), sha: BLOB_SHA },
      blob: httpError(500),
    });
    assert.deepEqual(await store(gh).readRepoCache(), CACHE);
    assert.equal(asked.length, 1);
  });

  // The branch is unprotected and the cache is rendered into the public
  // dashboard, so what comes back is type-checked (data-trust.js).
  it('type-checks the cache it reads: a count that is not a number is unknown', async () => {
    const payload = '0</script><script>alert(1)</script>';
    const tampered = { repos: { a: {
      schemaVersion: 1, pushed_at: '2026-01-01T00:00:00Z', open_issues_count: payload,
      details: { ci: payload, open_issues: payload, license: 'MIT', smuggled: payload },
      chartData: { prActivity: [{ month: 'Jan 26', count: payload }], openIssueCount: payload },
    } } };
    const { gh } = largeFileGh({
      contents: { encoding: 'base64', content: b64(JSON.stringify(tampered)), sha: BLOB_SHA },
      blob: httpError(500),
    });
    const cache = await store(gh).readRepoCache();
    assert.equal(cache.repos.a.open_issues_count, null);
    assert.deepEqual(cache.repos.a.details, { ci: null, open_issues: null, license: 'MIT' });
    assert.deepEqual(cache.repos.a.chartData.prActivity, [{ month: 'Jan 26', count: 0 }]);
    assert.equal(cache.repos.a.chartData.openIssueCount, null);
    assert.ok(!JSON.stringify(cache).includes('script'));
  });

  it('reads a file that is not a cache as a miss', async () => {
    const { gh } = largeFileGh({
      contents: { encoding: 'base64', content: b64(JSON.stringify({ repos: 'nope' })), sha: BLOB_SHA },
      blob: httpError(500),
    });
    assert.equal(await store(gh).readRepoCache(), null);
  });

  // Every failure below is a cache miss (a full refetch), never a throw out of
  // readRepoCache: that was the behaviour before #449 and is the safe direction.
  it('returns null for a genuine 404', async () => {
    const { gh } = largeFileGh({ contents: httpError(404), blob: httpError(500) });
    assert.equal(await store(gh).readRepoCache(), null);
  });

  it('returns null when the contents read fails', async () => {
    const { gh } = largeFileGh({ contents: httpError(500), blob: httpError(500) });
    assert.equal(await store(gh).readRepoCache(), null);
  });

  it('returns null when the blob fetch errors', async () => {
    const { gh } = largeFileGh({ contents: { encoding: 'none', content: '', sha: BLOB_SHA }, blob: httpError(502) });
    assert.equal(await store(gh).readRepoCache(), null);
  });

  it('returns null when the contents response has neither content nor a sha', async () => {
    const { gh } = largeFileGh({ contents: { encoding: 'none', content: '' }, blob: httpError(500) });
    assert.equal(await store(gh).readRepoCache(), null);
  });

  it('returns null when the blob carries no content', async () => {
    const { gh } = largeFileGh({ contents: { encoding: 'none', content: '', sha: BLOB_SHA }, blob: { sha: BLOB_SHA } });
    assert.equal(await store(gh).readRepoCache(), null);
  });

  it('returns null when the blob decodes to malformed JSON', async () => {
    const { gh } = largeFileGh({
      contents: { encoding: 'none', content: '', sha: BLOB_SHA },
      blob: { content: b64('{ "repos": { truncated') },
    });
    assert.equal(await store(gh).readRepoCache(), null);
  });

  it('returns null for a directory listing at the path', async () => {
    const { gh } = largeFileGh({ contents: [{ name: 'x.json' }], blob: httpError(500) });
    assert.equal(await store(gh).readRepoCache(), null);
  });
});

// The weekly file name becomes a chart label and its counts are drawn on the
// chart, both inside an inline <script>; the data branch is unprotected.
describe('weekly history is type-checked on read', () => {
  const PAYLOAD = '0</script><script>alert(1)</script>';
  function weeklyGh(filesByDir) {
    const gh = makeFakeGh();
    gh.listDir = async (_o, _r, dir) => Object.keys(filesByDir[dir] || {});
    gh.getFileContent = async (_o, _r, path) => {
      const dir = path.slice(0, path.lastIndexOf('/'));
      return filesByDir[dir]?.[path.slice(dir.length + 1)] ?? null;
    };
    return gh;
  }
  const store = (gh) => createStore({ owner: 'o', repo: 'r', token: 't', gh });

  it('readWeeklyHistory ignores a file whose name is not a week key', async () => {
    const gh = weeklyGh({ 'snapshots/weekly': {
      '2026-W07.json': JSON.stringify({ summary: { open_issues: 1 } }),
      "2026-W08'</script>.json": JSON.stringify({ summary: { open_issues: 2 } }),
      'notes.json': JSON.stringify({ summary: { open_issues: 3 } }),
    } });
    const weeks = await store(gh).readWeeklyHistory();
    assert.deepEqual(weeks.map(w => w._week), ['2026-W07']);
  });

  it('readRepoWeeklyHistory gives a number or null for open issues, and skips odd file names', async () => {
    const gh = weeklyGh({ 'snapshots/portfolio-weekly': {
      '2026-W07.json': JSON.stringify({ repos: { a: { open_issues: 4 } } }),
      '2026-W08.json': JSON.stringify({ repos: { a: { open_issues: PAYLOAD } } }),
      '<img src=x>.json': JSON.stringify({ repos: { a: { open_issues: 9 } } }),
    } });
    const weeks = await store(gh).readRepoWeeklyHistory('a');
    assert.deepEqual(weeks, [
      { _week: '2026-W07', summary: { open_issues: 4 } },
      { _week: '2026-W08', summary: { open_issues: null } },
    ]);
  });
});

describe('writeWeeklySnapshot', () => {
  it('is not a second data branch check inside writeSnapshot', async () => {
    const gh = makeFakeGh();
    let checks = 0;
    const request = gh.request;
    gh.request = async (path) => { checks++; return request(path); };
    await createStore({ owner: 'o', repo: 'r', gh }).writeSnapshot({ repository: 'o/r' });
    assert.equal(checks, 1);
  });

  it('writes the week file and neither baseline file', async () => {
    const gh = makeFakeGh();
    const store = createStore({ owner: 'o', repo: 'r', gh });
    await store.writeWeeklySnapshot({ repository: 'o/r' });
    assert.equal(gh.calls.put.length, 1);
    assert.match(gh.calls.put[0], /^snapshots\/weekly\/\d{4}-W\d{2}\.json$/);
  });
});
