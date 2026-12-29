import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { report, reportCacheHit, TEMPLATE_FILES } from './report.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('report module', () => {
  // report.js is the REPORT entry point, not a barrel: callers import render
  // and fetch functions from the module that defines them (#422).
  it('exports its own entry points and re-exports no report sub-module', async () => {
    const mod = await import('./report.js');
    assert.deepEqual(Object.keys(mod).sort(), ['TEMPLATE_FILES', 'fetchRepoChartData', 'forgetReportHash', 'renderFullRepoPage', 'report', 'reportCacheHit', 'runReport']);
  });
});

describe('report cache invalidation covers every report module', () => {
  it('TEMPLATE_FILES lists every src/report*.js module on disk', async () => {
    const { readdir } = await import('node:fs/promises');
    // A report module missing from the template hash leaves cached HTML stale
    // after a presentation change in that module.
    const modules = (await readdir('src'))
      .filter(f => f.startsWith('report') && f.endsWith('.js') && !f.endsWith('.test.js'))
      .map(f => `src/${f}`);
    assert.ok(modules.includes('src/report.js'));
    for (const f of modules) {
      assert.ok(TEMPLATE_FILES.includes(f), `TEMPLATE_FILES should include ${f}`);
    }
  });
});

describe('reportCacheHit', () => {
  it('is true only when the REPORT phase cache-hit (guards the report_cached output / #216)', () => {
    // Cache-hit: report() returned { cached: true } → guard treats missing
    // index.html as a healthy skip.
    assert.equal(reportCacheHit({ reportResult: { cached: true } }), true);
  });

  it('is false for a regenerated report (so a real missing-output failure still errors)', () => {
    // A regenerated run returns a summary object without cached:true.
    assert.equal(reportCacheHit({ reportResult: { cached: false } }), false);
    assert.equal(reportCacheHit({ reportResult: { generated: 12 } }), false);
  });

  it('is false when REPORT did not run or context is empty (no false cache-hit signal)', () => {
    assert.equal(reportCacheHit({}), false);
    assert.equal(reportCacheHit({ reportResult: undefined }), false);
    assert.equal(reportCacheHit(undefined), false);
    // Defensive: a truthy-but-not-true cached value must not read as a cache-hit.
    assert.equal(reportCacheHit({ reportResult: { cached: 'true' } }), false);
  });
});

// #501: paginate now throws on a page that is not a list, where it used to end
// the listing with a partial (often empty) result. The per-repo chart fetchers
// had no catch of their own, so one malformed page would have failed REPORT
// for the whole portfolio. One repo's bad read degrades that repo to the
// lightweight card and caches nothing for it; a 401, or every fresh repo
// failing, is an outage and still fails the phase.
describe('report — unreadable chart data (#501)', () => {
  let originalFetch, originalOutDir, outDir;
  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    originalOutDir = process.env.REPORT_OUTPUT_DIR;
    outDir = await mkdtemp(join(tmpdir(), 'rb-report-501-'));
    process.env.REPORT_OUTPUT_DIR = outDir;
  });
  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalOutDir === undefined) delete process.env.REPORT_OUTPUT_DIR;
    else process.env.REPORT_OUTPUT_DIR = originalOutDir;
    await rm(outDir, { recursive: true, force: true });
  });

  const ok = body => ({ ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
  const fail = (status, text = 'ZZBODYZZ') => ({ ok: false, status, headers: new Map(), json: async () => ({}), text: async () => text });
  // `bad` maps a repo name to the response its /pulls listing gets.
  function serve(bad) {
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      const m = u.hostname === 'api.github.com' && u.pathname.match(/^\/repos\/o\/([^/]+)\/pulls$/);
      if (m && bad[m[1]]) return bad[m[1]]();
      if (u.hostname === 'api.github.com' && /\/(pulls|issues|releases)$/.test(u.pathname)) return ok([]);
      return ok({});
    };
  }
  function makeContext(names) {
    const cacheWrites = [];
    const store = {
      readLastHash: async () => null,
      readRepoCache: async () => null,
      writeHash: async () => {},
      writeRepoCache: async (c) => { cacheWrites.push(c); },
      writePortfolioWeekly: async () => {},
      readLatestPortfolioWeekly: async () => null,
    };
    const now = new Date().toISOString();
    const context = {
      owner: 'o', token: 't', config: {}, store, snapshot: { repository: 'o/repo-a' }, forceReport: true,
      portfolio: { repos: names.map(name => ({ name, pushed_at: now, archived: false, fork: false })) },
      repoDetails: Object.fromEntries(names.map(n => [n, { commits: 20 }])),
    };
    return { context, cacheWrites };
  }
  async function run(context) {
    const lines = [];
    const orig = console.log;
    console.log = (...a) => { lines.push(a.join(' ')); };
    try { await report(context); return { lines }; } catch (err) { return { lines, err }; } finally { console.log = orig; }
  }

  it('re-reads an unknown cached open-issue total on a cache hit and caches the answer (#531)', async () => {
    const { REPO_CACHE_SCHEMA_VERSION } = await import('./report-shared.js');
    const searches = [];
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname === '/search/issues') { searches.push(u.searchParams.get('q')); return ok({ total_count: 12, incomplete_results: false }); }
      if (/\/(pulls|issues|releases)$/.test(u.pathname)) return ok([]);
      return ok({});
    };
    const { context, cacheWrites } = makeContext(['repo-a']);
    context.repoDetails._cachedRepos = ['repo-a'];
    const chartData = { prActivity: [], issueActivity: [], openPRs: [], weeklyCommits: [], cycleTime: null, releases: [], openIssues: [], closedIssues: [], meta: null, communityProfile: null, prAuthors: [], contributors: 0 };
    const entry = (openIssueCount) => ({ repos: { 'repo-a': { schemaVersion: REPO_CACHE_SCHEMA_VERSION, pushed_at: context.portfolio.repos[0].pushed_at, open_issues_count: 0, details: { commits: 20 }, chartData: { ...chartData, openIssueCount } } } });

    context.store.readRepoCache = async () => entry(null);
    const { err } = await run(context);
    assert.equal(err, undefined);
    assert.deepEqual(searches, ['repo:o/repo-a is:issue is:open'], 'the unknown total is re-read');
    assert.equal(cacheWrites.at(-1).repos['repo-a'].chartData.openIssueCount, 12, 'and the answer is cached');
    assert.match(await readFile(join(outDir, 'repo-a.html'), 'utf8'), /<h3>Open Issues<\/h3><div class="stat">12<\/div>/);

    searches.length = 0;
    context.store.readRepoCache = async () => entry(7);
    assert.equal((await run(context)).err, undefined);
    assert.deepEqual(searches, [], 'a known cached total is served without a search');
    assert.match(await readFile(join(outDir, 'repo-a.html'), 'utf8'), /<h3>Open Issues<\/h3><div class="stat">7<\/div>/);
  });

  // The contributor column of one repo's row on the portfolio page.
  const contributorCell = async (name) => {
    const html = await readFile(join(outDir, 'index.html'), 'utf8');
    const row = html.split('<tr').find(part => part.includes(`href="${name}.html"`) && part.includes('class="badge'));
    return [...row.matchAll(/<td>([^<]*)<\/td>/g)].at(-1)[1];
  };

  it('still prints capped figures as lower bounds when served from the cache', async () => {
    const { REPO_CACHE_SCHEMA_VERSION } = await import('./report-shared.js');
    const { trustedRepoCache } = await import('./data-trust.js');
    serve({});
    const { context } = makeContext(['repo-a']);
    context.repoDetails = { 'repo-a': { commits: 20, open_prs: 500, openPRsCapped: true }, _cachedRepos: ['repo-a'] };
    const chartData = { openIssueCount: 3, prAuthors: [{ author: 'dev', count: 3 }], releases: [{ tag_name: 'v1', published_at: new Date().toISOString() }], contributors: 1, prAuthorsCapped: true, releasesCapped: true, openIssuesCapped: true };
    context.store.readRepoCache = async () => trustedRepoCache({ repos: { 'repo-a': { schemaVersion: REPO_CACHE_SCHEMA_VERSION, pushed_at: context.portfolio.repos[0].pushed_at, open_issues_count: 0, details: { commits: 20 }, chartData } } });

    assert.equal((await run(context)).err, undefined);
    const page = await readFile(join(outDir, 'repo-a.html'), 'utf8');
    assert.match(page, /<h3>PRs Merged \(90d\)<\/h3><div class="stat">3\+</);
    assert.match(page, /<h3>Releases<\/h3><div class="stat">1\+</);
    assert.match(page, /0\+ blocked, 0\+ awaiting feedback/);
    assert.equal(await contributorCell('repo-a'), '1+');
    assert.match(await readFile(join(outDir, 'index.html'), 'utf8'), />500\+<\/span>/);
  });

  it('marks a fresh read that hit its cap on the full page, the light card\'s row and in the cache', async () => {
    // Every page of every listing is full, so each read stops at its cap.
    const at = new Date().toISOString();
    const full = Array.from({ length: 100 }, () => ({ created_at: at, updated_at: at, merged_at: at, closed_at: at, published_at: at, tag_name: 'v1', title: 't', labels: [], user: { login: 'dev' } }));
    globalThis.fetch = async url => ok(/\/(pulls|issues|releases)$/.test(new URL(url).pathname) ? full : {});
    const { context, cacheWrites } = makeContext(['repo-a', 'repo-b']);
    context.repoDetails['repo-b'] = { commits: 3 };

    const { err } = await run(context);
    assert.equal(err, undefined, err?.stack);
    const page = await readFile(join(outDir, 'repo-a.html'), 'utf8');
    assert.match(page, /<h3>PRs Merged \(90d\)<\/h3><div class="stat">2000\+</);
    assert.match(page, /<h3>Releases<\/h3><div class="stat">1000\+</);
    assert.match(page, /0\+ blocked, 0\+ awaiting feedback/);
    assert.equal(await contributorCell('repo-a'), '1+');
    assert.equal(await contributorCell('repo-b'), '1+');
    const { chartData } = cacheWrites[0].repos['repo-a'];
    assert.deepEqual([chartData.prAuthorsCapped, chartData.releasesCapped, chartData.openIssuesCapped], [true, true, true]);
  });

  // #558: a label change moves neither repo-cache key.
  it('reads the open PRs again on a cache hit, keeping the cached listing when unreadable', async () => {
    const { REPO_CACHE_SCHEMA_VERSION } = await import('./report-shared.js');
    const { context, cacheWrites } = makeContext(['repo-a']);
    context.repoDetails._cachedRepos = ['repo-a'];
    const parked = { number: 10, title: 'x', author: 'u', age_days: 3, draft: false, bot: false, labels: [], review_requested: false };
    const chartData = { openPRs: [parked], openIssueCount: 0 };
    context.store.readRepoCache = async () => ({ repos: { 'repo-a': { schemaVersion: REPO_CACHE_SCHEMA_VERSION, pushed_at: context.portfolio.repos[0].pushed_at, open_issues_count: 0, details: { commits: 20 }, chartData } } });
    const page = () => readFile(join(outDir, 'repo-a.html'), 'utf8');

    serve({ 'repo-a': () => ok([{ number: 10, title: 'x', user: { login: 'u' }, created_at: '2026-01-01T00:00:00Z', labels: [{ name: 'blocked' }] }]) });
    assert.equal((await run(context)).err, undefined);
    assert.doesNotMatch(await page(), /no review request pending/, 'the newly blocked PR is not recommended');
    assert.deepEqual(cacheWrites.at(-1).repos['repo-a'].chartData.openPRs[0].labels, ['blocked'], 'and the answer is cached');

    serve({ 'repo-a': () => fail(500) });
    assert.equal((await run(context)).err, undefined);
    assert.match(await page(), /no review request pending/, 'the cached listing still renders');
    assert.equal(cacheWrites.at(-1).repos['repo-a'].chartData.openPRs.length, 1, 'and is not replaced by an empty one');
  });

  it('degrades only the unreadable repo: light card written, portfolio still written, only the good repo cached', async () => {
    serve({ 'repo-a': () => ok({ message: 'ZZBODYZZ' }) });
    const { context, cacheWrites } = makeContext(['repo-a', 'repo-b']);
    const { lines, err } = await run(context);
    assert.equal(err, undefined);
    assert.ok((await readFile(join(outDir, 'repo-a.html'), 'utf8')).length > 0);
    assert.ok((await readFile(join(outDir, 'repo-b.html'), 'utf8')).length > 0);
    await readFile(join(outDir, 'index.html'), 'utf8');
    assert.equal(cacheWrites.length, 1);
    assert.deepEqual(Object.keys(cacheWrites[0].repos), ['repo-b'], 'the good repo is cached, the degraded one is not');
    assert.ok(cacheWrites[0].repos['repo-b'].chartData, 'with its chart data');
    assert.ok(lines.some(l => l.includes('chart data unreadable for repo-a') && l.includes('status 200')), lines.join('\n'));
    assert.ok(lines.some(l => l.includes('1 of 2 fresh repo(s) degraded')), lines.join('\n'));
    assert.ok(!lines.some(l => l.includes('ZZBODYZZ')), 'the response body never reaches the log');
  });

  it('passes the repos governance could not read to the dashboard', async () => {
    serve({});
    const { context } = makeContext(['repo-a']);
    context.governanceFindings = [];
    context.governanceUnread = ['repo-a'];
    assert.equal((await run(context)).err, undefined);
    assert.match(await readFile(join(outDir, 'index.html'), 'utf8'), /governance could not read everything for 1 repo/);
  });

  it('says on the degraded card that chart data could not be read, not that the repo is quiet', async () => {
    serve({ 'repo-a': () => ok({ message: 'ZZBODYZZ' }) });
    const { context } = makeContext(['repo-a', 'repo-b']);
    const { err } = await run(context);
    assert.equal(err, undefined);
    const card = await readFile(join(outDir, 'repo-a.html'), 'utf8');
    assert.match(card, /Chart data could not be read on this run; it will be retried next run\./);
    assert.ok(!card.includes('fewer than 10 commits'), 'a 20-commit repo must not be called low-activity');
  });

  // Copilot on #502 (second review): the listings fetched beside the charts
  // (open PRs, releases, open and closed issues) each swallowed any error as
  // []. One malformed page or 5xx then cached "0 open PRs" read from nothing
  // and wrote a complete hash, so no retry ever came. Each must degrade the
  // repo on its own; only a 404/410 (the list does not exist: issues disabled
  // answers 410) is a genuine empty list. Each case fails ONE endpoint for
  // repo-a, matched on path AND state, so the open-only failure is not masked
  // by a mock that fails every /pulls call.
  function serveWhere(pred, response) {
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.hostname === 'api.github.com' && u.pathname.startsWith('/repos/o/repo-a/') && pred(u)) return response();
      if (u.hostname === 'api.github.com' && /\/(pulls|issues|releases)$/.test(u.pathname)) return ok([]);
      return ok({});
    };
  }
  const ENDPOINTS = {
    'open PRs': u => u.pathname.endsWith('/pulls') && u.searchParams.get('state') === 'open',
    releases: u => u.pathname.endsWith('/releases'),
    'open issues': u => u.pathname.endsWith('/issues') && u.searchParams.get('state') === 'open',
    'closed issues': u => u.pathname.endsWith('/issues') && u.searchParams.get('state') === 'closed',
  };
  for (const [label, pred] of Object.entries(ENDPOINTS)) {
    for (const [why, response] of [['a malformed page', () => ok({ message: 'ZZBODYZZ' })], ['a 502', () => fail(502)]]) {
      it(`${label}: ${why} degrades the repo instead of caching an empty list`, async () => {
        serveWhere(pred, response);
        const { context, cacheWrites } = makeContext(['repo-a', 'repo-b']);
        const { lines, err } = await run(context);
        assert.equal(err, undefined);
        assert.ok(lines.some(l => l.includes('chart data unreadable for repo-a')), lines.join('\n'));
        assert.deepEqual(Object.keys(cacheWrites[0].repos), ['repo-b']);
        assert.match(await readFile(join(outDir, 'repo-a.html'), 'utf8'), /Chart data could not be read/);
      });
    }
  }
  for (const [label, pred, status] of [
    ['issues disabled (410 on every issues listing)', u => u.pathname.endsWith('/issues'), 410],
    ['open issues 410', ENDPOINTS['open issues'], 410],
    ['closed issues 410', ENDPOINTS['closed issues'], 410],
    ['releases 404', ENDPOINTS.releases, 404],
    ['open PRs 404', ENDPOINTS['open PRs'], 404],
  ]) {
    it(`${label} is a genuinely empty list: the repo is NOT degraded and is cached`, async () => {
      serveWhere(pred, () => fail(status));
      const { context, cacheWrites } = makeContext(['repo-a', 'repo-b']);
      const { lines, err } = await run(context);
      assert.equal(err, undefined);
      assert.ok(!lines.some(l => l.includes('chart data unreadable')), lines.join('\n'));
      assert.deepEqual(Object.keys(cacheWrites[0].repos).sort(), ['repo-a', 'repo-b']);
    });
  }

  // 10 commits is where the full page, with its own cache write, takes over.
  for (const commits of [0, 10]) {
    it(`keeps the dependency inventory on a second run where nothing changed (${commits} commits)`, async () => {
      const { trustedRepoCache } = await import('./data-trust.js');
      let sbomReads = 0;
      globalThis.fetch = async (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/dependency-graph/sbom')) {
          sbomReads++;
          return ok({ sbom: { packages: [{ SPDXID: 'SPDXRef-npm-widget', name: 'widget', versionInfo: '1.0.0', licenseConcluded: 'AGPL-3.0' }] } });
        }
        if (u.pathname === '/search/commits') return ok({ total_count: commits });
        if (/\/(pulls|issues|releases)$/.test(u.pathname)) return ok([]);
        // A permissively licensed repo, so the AGPL dependency is a concern.
        return ok(u.pathname === '/repos/o/repo-a' ? { license: { spdx_id: 'MIT' } } : {});
      };
      const { context, cacheWrites } = makeContext(['repo-a']);
      delete context.repoDetails;
      // Through JSON and the type check, as store.readRepoCache reads it.
      context.store.readRepoCache = async () => trustedRepoCache(JSON.parse(JSON.stringify(cacheWrites.at(-1) ?? null)));
      const inventory = async () => {
        const { err } = await run({ ...context });
        assert.equal(err, undefined);
        return readFile(join(outDir, 'index.html'), 'utf8');
      };

      assert.match(await inventory(), /across 1 repos with SBOM/);
      const second = await inventory();
      assert.match(second, /across 1 repos with SBOM/);
      assert.match(second, /<td>repo-a<\/td><td>widget<\/td>/, 'the licence concern survives the cache hit');
      assert.equal(sbomReads, 1, 'served from the cache');
      assert.equal('chartData' in cacheWrites[0].repos['repo-a'], commits >= 10, 'the intended cache write ran');
      // The first write is the one made from the fetched SBOM; a later one is
      // already slimmed by the type check on the way in.
      for (const write of [cacheWrites[0], cacheWrites.at(-1)]) {
        assert.deepEqual(write.repos['repo-a'].details.sbom,
          { count: 1, packages: [{ id: 'SPDXRef-npm-widget', name: 'widget', license: 'AGPL-3.0' }] });
      }
    });
  }

  // #558: the portfolio page renders governance, so a same-day, same-snapshot
  // run whose governance differs must not leave the earlier page standing.
  it('regenerates a non-forced repeat run only when the governance results differ', async () => {
    serve({});
    let hash = null;
    const runWith = async (governance) => {
      const { context } = makeContext(['repo-a']);
      Object.assign(context.store, { readLastHash: async () => hash, writeHash: async (h) => { hash = h; } });
      const { err, lines } = await run({ ...context, ...governance, forceReport: false });
      assert.equal(err, undefined);
      return !lines.some(l => l.includes('No changes since last report'));
    };
    const finding = { type: 'standards-gap', tool: 'license', priority: 'low', adoptionRate: 0, compliant: [], nonCompliant: ['repo-a'] };
    const clear = { governanceFindings: [], governanceUnread: [] };

    assert.equal(await runWith({}), true, 'first run');
    assert.equal(await runWith(clear), true, 'an empty result is not an absent one');
    assert.equal(await runWith(clear), false, 'unchanged');
    assert.equal(await runWith({ ...clear, governanceUnread: ['repo-a'] }), true, 'newly unread repo');
    assert.equal(await runWith({ ...clear, governanceFindings: [finding] }), true, 'new finding');
  });

  // Copilot on #502: leaving the degraded repo out of the repo cache is not a
  // retry if the global hash still short-circuits the next run before any
  // per-repo entry is looked at. A stateful store across runs, same snapshot,
  // same day.
  describe('a degraded run is retried by the next one', () => {
    function statefulStore() {
      const state = { hash: null, cache: null, hashWrites: [] };
      return {
        state,
        store: {
          readLastHash: async () => state.hash,
          writeHash: async (h) => { state.hash = h; state.hashWrites.push(h); },
          readRepoCache: async () => state.cache,
          writeRepoCache: async (c) => { state.cache = c; },
          writePortfolioWeekly: async () => {},
          readLatestPortfolioWeekly: async () => null,
        },
      };
    }
    const contextFor = (store, { force }) => {
      const { context } = makeContext(['repo-a', 'repo-b']);
      return { ...context, store, forceReport: force };
    };
    // Counts /pulls reads per repo: a retried repo is one whose charts are read.
    function serveCounting(bad) {
      const reads = {};
      serve(Object.fromEntries(['repo-a', 'repo-b'].map(n => [n, () => {
        reads[n] = (reads[n] ?? 0) + 1;
        return bad[n] ? bad[n]() : ok([]);
      }])));
      return reads;
    }

    for (const force of [false, true]) {
      it(`${force ? 'forced' : 'non-forced'} degraded run, then a non-forced run on the same snapshot regenerates and retries the repo`, async () => {
        const { state, store } = statefulStore();
        if (force) {
          // A complete earlier run left today's hash behind; a forced run
          // skips the check, so it must actively invalidate that hash.
          serveCounting({});
          const earlier = await run(contextFor(store, { force: false }));
          assert.equal(earlier.err, undefined);
          assert.equal(state.hashWrites.length, 1);
        }
        serveCounting({ 'repo-a': () => ok({ message: 'not a list' }) });
        const first = await run(contextFor(store, { force }));
        assert.equal(first.err, undefined);
        assert.ok(first.lines.some(l => l.includes('chart data unreadable for repo-a')), first.lines.join('\n'));

        const reads = serveCounting({});
        const second = await run(contextFor(store, { force: false }));
        assert.equal(second.err, undefined);
        assert.ok(!second.lines.some(l => l.includes('No changes since last report')), 'the second run must not short-circuit');
        assert.ok(reads['repo-a'] > 0, 'the degraded repo is read again');
        assert.ok(state.cache.repos['repo-a']?.chartData, 'and cached once it reads');
        assert.ok(!(await readFile(join(outDir, 'repo-a.html'), 'utf8')).includes('could not be read'));

        // A complete run stores the real hash again: the third run is a cache hit.
        const third = await run(contextFor(store, { force: false }));
        assert.ok(third.lines.some(l => l.includes('No changes since last report')), third.lines.join('\n'));
      });
    }
  });

  it('fails the phase when EVERY fresh repo degrades (a systemic outage, not one bad page)', async () => {
    serve({ 'repo-a': () => fail(500), 'repo-b': () => ok({}) });
    const { context, cacheWrites } = makeContext(['repo-a', 'repo-b']);
    const { err } = await run(context);
    assert.ok(err, 'REPORT must fail');
    assert.match(err.message, /all 2 fresh repo\(s\)/);
    assert.equal(await readFile(join(outDir, 'index.html'), 'utf8').catch(() => null), null, 'no degraded dashboard is published');
    assert.deepEqual(cacheWrites, []);
  });

  it('fails the phase on a 401 at the first repo instead of degrading it', async () => {
    serve({ 'repo-a': () => fail(401, 'Bad credentials') });
    const { context } = makeContext(['repo-a', 'repo-b']);
    const { err, lines } = await run(context);
    assert.equal(err?.status, 401);
    assert.ok(!lines.some(l => l.includes('writing lightweight card')), lines.join('\n'));
  });

  it('still fails the phase on an error the API did not answer (no status), so a fault is never masked', async () => {
    serve({ 'repo-a': () => { throw new TypeError('fetch failed'); } });
    const { context } = makeContext(['repo-a', 'repo-b']);
    const { err } = await run(context);
    assert.match(err?.message ?? '', /fetch failed/);
  });
});

describe('full repo page open-issue count (#531)', () => {
  // A repo whose 100 most recent open items are all pull requests: the capped
  // issues+PRs listing filters down to zero issues, while 30 issues are open.
  function fakeGh({ search = async () => ({ total_count: 30, incomplete_results: false }) } = {}) {
    const prs = Array.from({ length: 150 }, (_, i) => ({ number: i + 1, labels: [], pull_request: {} }));
    return {
      paginate: async (path, { params = {}, max = 100 } = {}) => {
        if (path === '/repos/o/busy/issues' && params.state === 'open') return prs.slice(0, max);
        return [];
      },
      request: async (path, opts) => {
        if (path === '/search/issues') return search(opts);
        if (path.endsWith('/stats/participation')) return { all: Array(52).fill(2), owner: Array(52).fill(0) };
        return {};
      },
    };
  }
  const render = async (chart) => {
    const { renderFullRepoPage } = await import('./report.js');
    const now = new Date().toISOString();
    return renderFullRepoPage({ owner: 'o', repo: { name: 'busy', pushed_at: now, stars: 1, forks: 0 }, details: { commits: 20, open_bugs: null, ci: 3 }, chart });
  };
  // The tier table row: its pass mark (✓/✗) precedes the check name.
  const issueCheckRow = html => html.match(/<td[^>]*>[✓✗]<\/td>\s*<td>Fewer than 20 open issues<\/td>[\s\S]*?<\/tr>/)?.[0] ?? '';

  it('counts open issues from a verified total, not the capped mixed sample', async () => {
    const { fetchRepoChartData } = await import('./report.js');
    const chart = await fetchRepoChartData(fakeGh(), 'o', 'busy');
    assert.equal(chart.openIssues.length, 0, 'the sample is all PRs once filtered');
    assert.equal(chart.openIssueCount, 30);
    const html = await render(chart);
    assert.match(html, /<h3>Open Issues<\/h3><div class="stat">30<\/div>/);
    assert.match(issueCheckRow(html), /30 issues/);
    assert.match(issueCheckRow(html), /✗/, 'thirty open issues do not pass the check');
  });

  it('shows an unverifiable total as unknown and does not pass the check on it', async () => {
    const { fetchRepoChartData } = await import('./report.js');
    const chart = await fetchRepoChartData(fakeGh({ search: async () => { throw new Error('rate limited'); } }), 'o', 'busy');
    assert.equal(chart.openIssueCount, null);
    const html = await render(chart);
    assert.match(html, /<h3>Open Issues<\/h3><div class="stat">—<\/div>/);
    assert.match(issueCheckRow(html), /unavailable/);
    assert.match(issueCheckRow(html), /✗/, 'an unknown count does not pass the check');
    assert.ok(!html.includes('0 issues'), 'never the filtered sample length');
  });

  it('plots every contributor\'s weekly commits', async () => {
    const { fetchRepoChartData } = await import('./report.js');
    const chart = await fetchRepoChartData(fakeGh(), 'o', 'busy');
    assert.deepEqual(chart.weeklyCommits, Array(26).fill(2));
  });
});

describe('full repo page release count', () => {
  const releases = n => Array.from({ length: n }, (_, i) => ({
    tag_name: `v${n - i}`, published_at: new Date().toISOString(), prerelease: false, body: 'notes', assets: [],
  }));
  const fakeGh = count => ({
    paginate: async (path, { max }) => (path.endsWith('/releases') ? releases(count).slice(0, max) : []),
    request: async () => ({}),
  });
  const page = async (count) => {
    const { fetchRepoChartData, renderFullRepoPage } = await import('./report.js');
    const chart = await fetchRepoChartData(fakeGh(count), 'acme', 'widget');
    const html = renderFullRepoPage({ owner: 'acme', repo: { name: 'widget', stars: 1, forks: 0 }, details: { commits: 20 }, chart });
    return { chart, html };
  };

  it('counts every release, keeping only the fields the page uses', async () => {
    const { chart, html } = await page(355);
    assert.match(html, /<h3>Releases<\/h3><div class="stat">355<\/div>/);
    assert.deepEqual(Object.keys(chart.releases[0]), ['tag_name', 'published_at', 'prerelease']);
  });

  it('marks the count as a lower bound past the cap', async () => {
    const { html } = await page(1200);
    assert.match(html, /<h3>Releases<\/h3><div class="stat">1000\+<\/div>/);
  });
});
