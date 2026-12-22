import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

// Import the module to test that it loads without errors.
// Full integration tests require a GitHub token.
describe('observe module', () => {
  it('exports observe and observePortfolio', async () => {
    const mod = await import('./observe.js');
    assert.equal(typeof mod.observe, 'function');
    assert.equal(typeof mod.observePortfolio, 'function');
  });

  it('exports computeBusFactor and computeTimeToCloseMedian', async () => {
    const mod = await import('./observe.js');
    assert.equal(typeof mod.computeBusFactor, 'function');
    assert.equal(typeof mod.computeTimeToCloseMedian, 'function');
  });
});

describe('observePortfolio — repo discovery', () => {
  let originalFetch;

  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const makeRepo = (name, overrides = {}) => ({
    id: overrides.id ?? name.length * 1000 + name.charCodeAt(0),
    full_name: `alice/${name}`,
    name,
    owner: { login: 'alice' },
    description: null,
    language: 'JavaScript',
    stargazers_count: 0,
    forks_count: 0,
    open_issues_count: 0,
    pushed_at: new Date().toISOString(),
    archived: false,
    fork: false,
    license: null,
    has_issues: true,
    default_branch: 'main',
    topics: [],
    private: false,
    visibility: 'public',
    ...overrides,
  });

  it('uses /installation/repositories and hides private repos', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/installation/repositories')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            total_count: 2,
            repositories: [
              makeRepo('public-repo'),
              makeRepo('sekrit-thing', { private: true, visibility: 'private' }),
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { observePortfolio } = await import('./observe.js');
    const result = await observePortfolio({ owner: 'alice', token: 'fake' });

    assert.equal(result.repos.length, 1);
    assert.equal(result.repos[0].name, 'public-repo');
    assert.equal(typeof result.repos[0].id, 'number', 'repo should carry its GitHub numeric id');
    assert.equal(result.repos[0].private, false);
    assert.ok(!result.repos.find(r => r.name === 'sekrit-thing'), 'private repo should be filtered out');
    assert.equal(result.privateReposKnown, true);
  });

  it('knows the private repos only when GitHub\'s own count agrees with the listing', async () => {
    const { observePortfolio } = await import('./observe.js');
    const headers = new Map([['x-ratelimit-remaining', '4999']]);
    const ok = body => ({ ok: true, status: 200, headers, json: async () => body });
    const missing = { ok: false, status: 404, headers, text: async () => '', json: async () => ({}) };
    const known = async answer => {
      globalThis.fetch = async url => { const u = new URL(url); return answer(u.pathname, Number(u.searchParams.get('page') ?? 1)); };
      return (await observePortfolio({ owner: 'alice', token: 'fake' })).privateReposKnown;
    };
    const installed = (listed, total_count) => (path, page) => (path === '/installation/repositories'
      ? ok({ total_count, repositories: Array.from({ length: Math.max(0, Math.min(100, listed - (page - 1) * 100)) }, (_, i) => makeRepo(`r${page}-${i}`)) }) : ok({}));
    assert.equal(await known(installed(120, 120)), true);
    assert.equal(await known(installed(100, 101)), false, 'a page went missing');
    assert.equal(await known(installed(600, 600)), false, 'past the 500-repo cap');
    assert.equal(await known(installed(3, undefined)), false, 'no count to check against');
    const user = me => path => (path === '/user/repos' ? ok([makeRepo('a'), makeRepo('b', { private: true })]) : path === '/user' ? me : path.startsWith('/repos/') ? ok({}) : missing);
    assert.equal(await known(user(ok({ owned_private_repos: 1 }))), true);
    assert.equal(await known(user(ok({ owned_private_repos: 7 }))), false);
    assert.equal(await known(user(ok({}))), false, 'the count is withheld');
    assert.equal(await known(user(missing)), false);
  });

  it('says private repos are not known when only the public listing answered', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = url.toString();
      const headers = new Map([['x-ratelimit-remaining', '4999']]);
      if (u.includes('/users/alice/repos')) return { ok: true, status: 200, headers, json: async () => [makeRepo('public-repo')] };
      return { ok: false, status: 404, headers, text: async () => 'Not Found', json: async () => ({}) };
    });
    const { observePortfolio } = await import('./observe.js');
    const result = await observePortfolio({ owner: 'alice', token: 'fake' });
    assert.deepEqual([result.repos.length, result.privateReposKnown], [1, false]);
  });

  // Private repos are monitored but never published. `repos` must stay
  // public-only — every pre-existing publisher reads it, so anything that leaks
  // into it leaks to GitHub Pages, the repo-butler-data branch AND the Actions
  // logs, all of which are world-readable because repo-butler is a public repo.
  it('returns private repos under privateRepos, absent from repos and classification', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/installation/repositories')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            total_count: 2,
            repositories: [
              makeRepo('public-repo'),
              makeRepo('sekrit-thing', { private: true, visibility: 'private' }),
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { observePortfolio } = await import('./observe.js');
    const result = await observePortfolio({ owner: 'alice', token: 'fake' });

    // Still hidden from the published set.
    assert.deepEqual(result.repos.map(r => r.name), ['public-repo']);

    // But now retained, and tagged, for governance to opt in to.
    assert.equal(result.privateRepos.length, 1);
    assert.equal(result.privateRepos[0].name, 'sekrit-thing');
    assert.equal(result.privateRepos[0].private, true);
    assert.equal(result.privateRepos[0].visibility, 'private');

    // classification feeds the GITHUB_OUTPUT summary, a public sink.
    const allClassified = Object.values(result.classification).flat();
    assert.ok(!allClassified.includes('sekrit-thing'),
      'private repo must not appear in any classification bucket');
  });

  // The blunt instrument: serialise everything observePortfolio would hand to a
  // publisher and assert the private name simply is not in it. This catches a
  // future field being added to `repos` that happens to carry private data,
  // which a field-by-field assertion would miss.
  it('never mentions a private repo name in the publishable payload', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/installation/repositories')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            total_count: 2,
            repositories: [
              makeRepo('public-repo'),
              makeRepo('sekrit-thing', { private: true, visibility: 'private', description: 'do not publish me' }),
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { observePortfolio } = await import('./observe.js');
    const { repos, classification } = await observePortfolio({ owner: 'alice', token: 'fake' });

    const publishable = JSON.stringify({ repos, classification });
    assert.ok(!publishable.includes('sekrit-thing'), 'private repo name leaked into publishable payload');
    assert.ok(!publishable.includes('do not publish me'), 'private repo description leaked into publishable payload');
  });

  it('hides private repos returned via /user/repos fallback', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      const headers = new Map([['x-ratelimit-remaining', '4999']]);
      if (u.includes('/installation/repositories')) {
        return { ok: false, status: 404, headers, text: async () => 'Not Found', json: async () => ({}) };
      }
      if (u.includes('/user/repos')) {
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => [
            makeRepo('pat-public'),
            makeRepo('pat-private', { private: true, visibility: 'private' }),
          ],
        };
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { observePortfolio } = await import('./observe.js');
    const result = await observePortfolio({ owner: 'alice', token: 'fake' });

    assert.equal(result.repos.length, 1);
    assert.equal(result.repos[0].name, 'pat-public');
    assert.equal(result.repos[0].private, false);
  });

  it('enriches portfolio repos with the /languages byte map', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      const headers = new Map();
      if (u.includes('/installation/repositories')) {
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => ({ total_count: 1, repositories: [makeRepo('shell-with-python', { language: 'Shell' })] }),
        };
      }
      if (u.includes('/repos/alice/shell-with-python/languages')) {
        return { ok: true, status: 200, headers, json: async () => ({ Shell: 241354, Python: 83047 }) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { observePortfolio } = await import('./observe.js');
    const result = await observePortfolio({ owner: 'alice', token: 'fake' });

    assert.equal(result.repos.length, 1);
    assert.deepEqual(result.repos[0].languages, { Shell: 241354, Python: 83047 });
    assert.equal(result.repos[0].language, 'Shell');
  });

  it('falls back to null languages on fetch failure (does not block discovery)', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      const headers = new Map();
      if (u.includes('/installation/repositories')) {
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => ({ total_count: 1, repositories: [makeRepo('langs-fail')] }),
        };
      }
      if (u.includes('/languages')) {
        return { ok: false, status: 403, headers, text: async () => 'Forbidden', json: async () => ({}) };
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { observePortfolio } = await import('./observe.js');
    const result = await observePortfolio({ owner: 'alice', token: 'fake' });

    assert.equal(result.repos.length, 1);
    assert.equal(result.repos[0].languages, null);
  });

  // #438: discovery falls through to the next endpoint only on a real
  // 401/403/404 status. A 500 whose body happens to say "404" is a failure and
  // must surface, not silently demote discovery to a narrower endpoint.
  const err500 = { ok: false, status: 500, headers: new Map(), text: async () => 'upstream said: 401 403 404', json: async () => ({}) };
  const notFound = { ok: false, status: 404, headers: new Map(), text: async () => 'Not Found', json: async () => ({}) };
  for (const [label, failAt] of [
    ['/installation/repositories', 0],
    ['/user/repos', 1],
    ['/users/{owner}/repos', 2],
  ]) {
    it(`surfaces a 500 on ${label} whose body mentions 404, rather than falling through (#438)`, async () => {
      const seen = [];
      globalThis.fetch = mock.fn(async (url) => {
        const u = typeof url === 'string' ? url : url.toString();
        const step = u.includes('/installation/repositories') ? 0 : u.includes('/user/repos') ? 1 : u.includes('/users/alice/repos') ? 2 : 3;
        seen.push(step);
        return step === failAt ? err500 : notFound;
      });
      const { observePortfolio } = await import('./observe.js');
      await assert.rejects(() => observePortfolio({ owner: 'alice', token: 'fake' }), /: 500/);
      assert.ok(!seen.some(st => st > failAt), `must not fall through past ${label}: ${seen}`);
    });
  }

  it('filters installation results to the requested owner', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/installation/repositories')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            total_count: 2,
            repositories: [
              makeRepo('mine'),
              makeRepo('someone-elses', { owner: { login: 'bob' }, full_name: 'bob/someone-elses' }),
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { observePortfolio } = await import('./observe.js');
    const result = await observePortfolio({ owner: 'alice', token: 'fake' });

    assert.equal(result.repos.length, 1);
    assert.equal(result.repos[0].name, 'mine');
  });
});

describe('computeBusFactor', () => {
  it('returns 1 for a single author', async () => {
    const { computeBusFactor } = await import('./observe.js');
    const prs = Array.from({ length: 10 }, () => ({ author: 'alice' }));
    assert.equal(computeBusFactor(prs), 1);
  });

  it('returns 1 for two authors split 50/50', async () => {
    const { computeBusFactor } = await import('./observe.js');
    const prs = [
      ...Array.from({ length: 5 }, () => ({ author: 'alice' })),
      ...Array.from({ length: 5 }, () => ({ author: 'bob' })),
    ];
    assert.equal(computeBusFactor(prs), 1);
  });

  it('returns 2 when two authors are needed to cover >= 50%', async () => {
    const { computeBusFactor } = await import('./observe.js');
    const prs = [
      ...Array.from({ length: 3 }, () => ({ author: 'alice' })),
      ...Array.from({ length: 3 }, () => ({ author: 'bob' })),
      ...Array.from({ length: 3 }, () => ({ author: 'charlie' })),
    ];
    assert.equal(computeBusFactor(prs), 2);
  });

  it('returns 1 for a heavily skewed distribution', async () => {
    const { computeBusFactor } = await import('./observe.js');
    const prs = [
      ...Array.from({ length: 8 }, () => ({ author: 'alice' })),
      { author: 'bob' },
      { author: 'charlie' },
    ];
    assert.equal(computeBusFactor(prs), 1);
  });

  it('returns 0 when all authors are bots', async () => {
    const { computeBusFactor } = await import('./observe.js');
    const prs = Array.from({ length: 10 }, () => ({ author: 'dependabot[bot]' }));
    assert.equal(computeBusFactor(prs), 0);
  });

  it('returns null when fewer than 5 human PRs', async () => {
    const { computeBusFactor } = await import('./observe.js');
    const prs = [
      ...Array.from({ length: 3 }, () => ({ author: 'alice' })),
      ...Array.from({ length: 2 }, () => ({ author: 'github-actions[bot]' })),
    ];
    assert.equal(computeBusFactor(prs), null);
  });

  it('filters bots and computes bus factor from human PRs only', async () => {
    const { computeBusFactor } = await import('./observe.js');
    const prs = [
      ...Array.from({ length: 8 }, () => ({ author: 'alice' })),
      ...Array.from({ length: 5 }, () => ({ author: 'bob' })),
      ...Array.from({ length: 10 }, () => ({ author: 'dependabot[bot]' })),
      ...Array.from({ length: 3 }, () => ({ author: 'app/github-actions' })),
    ];
    assert.equal(computeBusFactor(prs), 1);
  });

  it('returns null for an empty array', async () => {
    const { computeBusFactor } = await import('./observe.js');
    assert.equal(computeBusFactor([]), null);
  });
});

describe('computeTimeToCloseMedian', () => {
  it('returns null for an empty array', async () => {
    const { computeTimeToCloseMedian } = await import('./observe.js');
    assert.equal(computeTimeToCloseMedian([]), null);
  });

  it('returns null for null input', async () => {
    const { computeTimeToCloseMedian } = await import('./observe.js');
    assert.equal(computeTimeToCloseMedian(null), null);
  });

  it('returns null for undefined input', async () => {
    const { computeTimeToCloseMedian } = await import('./observe.js');
    assert.equal(computeTimeToCloseMedian(undefined), null);
  });

  it('returns correct median for a single issue', async () => {
    const { computeTimeToCloseMedian } = await import('./observe.js');
    const issues = [
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-06T00:00:00Z' },
    ];
    assert.deepEqual(computeTimeToCloseMedian(issues), { median_days: 5, sample_size: 1 });
  });

  it('returns correct median for an odd number of issues', async () => {
    const { computeTimeToCloseMedian } = await import('./observe.js');
    const issues = [
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-03T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-06T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-11T00:00:00Z' },
    ];
    assert.deepEqual(computeTimeToCloseMedian(issues), { median_days: 5, sample_size: 3 });
  });

  it('returns correct median for an even number of issues', async () => {
    const { computeTimeToCloseMedian } = await import('./observe.js');
    const issues = [
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-02T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-04T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-08T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-12T00:00:00Z' },
    ];
    assert.deepEqual(computeTimeToCloseMedian(issues), { median_days: 5, sample_size: 4 });
  });

  it('reports sample_size matching input length', async () => {
    const { computeTimeToCloseMedian } = await import('./observe.js');
    const issues = [
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-02T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-03T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-04T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-05T00:00:00Z' },
      { created_at: '2025-01-01T00:00:00Z', closed_at: '2025-01-06T00:00:00Z' },
    ];
    const result = computeTimeToCloseMedian(issues);
    assert.equal(result.sample_size, 5);
  });
});

describe('fetchCodeScanningAlerts', () => {
  it('returns structured alert counts on success', async () => {
    const { fetchCodeScanningAlerts } = await import('./observe.js');
    const gh = {
      request: async () => [
        { rule: { security_severity_level: 'critical' } },
        { rule: { security_severity_level: 'high' } },
        { rule: { security_severity_level: 'high' } },
        { rule: { security_severity_level: 'medium' } },
        { rule: { security_severity_level: 'low' } },
      ],
    };
    const result = await fetchCodeScanningAlerts(gh, 'owner', 'repo');
    assert.deepEqual(result, { count: 5, critical: 1, high: 2, medium: 1, low: 1, max_severity: 'critical' });
  });

  it('returns zero counts with null max_severity for empty alert list', async () => {
    const { fetchCodeScanningAlerts } = await import('./observe.js');
    const gh = { request: async () => [] };
    const result = await fetchCodeScanningAlerts(gh, 'owner', 'repo');
    assert.deepEqual(result, { count: 0, critical: 0, high: 0, medium: 0, low: 0, max_severity: null });
  });

  it('returns null on 403', async () => {
    const { fetchCodeScanningAlerts } = await import('./observe.js');
    const gh = { request: async () => { throw Object.assign(new Error('403 Forbidden'), { status: 403 }); } };
    const result = await fetchCodeScanningAlerts(gh, 'owner', 'repo');
    assert.equal(result, null);
  });

  it('returns null on 404', async () => {
    const { fetchCodeScanningAlerts } = await import('./observe.js');
    const gh = { request: async () => { throw Object.assign(new Error('404 Not Found'), { status: 404 }); } };
    const result = await fetchCodeScanningAlerts(gh, 'owner', 'repo');
    assert.equal(result, null);
  });
});

describe('scanner "not available" note keys on status (#438)', () => {
  for (const name of ['fetchDependabotAlerts', 'fetchCodeScanningAlerts', 'fetchSecretScanningAlerts']) {
    it(`${name} notes a real 404 but not a 500 whose body mentions 404`, async () => {
      const mod = await import('./observe.js');
      const logs = [];
      const spy = mock.method(console, 'log', (m) => { logs.push(String(m)); });
      try {
        const throwing = (err) => ({ request: async () => { throw err; } });
        assert.equal(await mod[name](throwing(Object.assign(new Error('GitHub API GET x: 404 Not Found'), { status: 404 })), 'o', 'r'), null);
        assert.equal(logs.filter(l => l.includes('not available')).length, 1);
        // #452: a 500 is not the scanner's answer, so it must not read as the
        // "not enabled" null either — it is unreadable.
        assert.deepEqual(await mod[name](throwing(Object.assign(new Error('GitHub API GET x: 500 upstream said: 404'), { status: 500 })), 'o', 'r'), { unreadable: true });
        assert.equal(logs.filter(l => l.includes('not available')).length, 1, 'a 500 is not "not available"');
      } finally {
        spy.mock.restore();
      }
    });

    it(`${name} reads a non-array body as unreadable, never as zero alerts (#452)`, async () => {
      const mod = await import('./observe.js');
      assert.deepEqual(await mod[name]({ request: async () => ({ message: 'unexpected shape' }) }, 'o', 'r'), { unreadable: true });
    });
  }
});

describe('fetchDependabotAlerts scores a 403 like the portfolio fetch (#477)', () => {
  // The per-repo snapshot's tier is scored from this value, so it must agree
  // with report-portfolio-data.js: a 403 with dependabot.yml present is unread,
  // not "not enabled", and only a 404 for the file proves it absent.
  const fail = (status) => Promise.reject(Object.assign(new Error(String(status)), { status }));
  const gh = (configStatus) => ({
    request: async (path) => (path.endsWith('/contents/.github/dependabot.yml')
      ? (configStatus === 200 ? { name: 'dependabot.yml' } : fail(configStatus))
      : fail(403)),
  });

  it('reads a 403 with dependabot.yml present as unread', async () => {
    const { fetchDependabotAlerts } = await import('./observe.js');
    assert.deepEqual(await fetchDependabotAlerts(gh(200), 'o', 'r'), { unreadable: true });
  });

  it('keeps a 403 with dependabot.yml absent (404) as not enabled', async () => {
    const { fetchDependabotAlerts } = await import('./observe.js');
    assert.equal(await fetchDependabotAlerts(gh(404), 'o', 'r'), null);
  });

  it('reads a 403 whose dependabot.yml read failed as unread, not absent', async () => {
    const { fetchDependabotAlerts } = await import('./observe.js');
    assert.deepEqual(await fetchDependabotAlerts(gh(500), 'o', 'r'), { unreadable: true });
  });
});

describe('fetchDependabotAlerts (via observe)', () => {
  // observe() calls fetchDependabotAlerts as part of the parallel fetch; check
  // its severity extractor matches the report-shared.getAlertSummary contract.
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('returns the same shape as getAlertSummary for a mixed-severity list', async () => {
    const { getAlertSummary } = await import('./report-shared.js');
    const alerts = [
      { security_vulnerability: { severity: 'critical' } },
      { security_vulnerability: { severity: 'high' } },
      { security_advisory: { severity: 'medium' } },
      { security_vulnerability: { severity: 'low' } },
    ];
    const expected = getAlertSummary(alerts, a => a.security_vulnerability?.severity || a.security_advisory?.severity);
    assert.deepEqual(expected, { count: 4, critical: 1, high: 1, medium: 1, low: 1, max_severity: 'critical' });
  });
});

describe('fetchCodeScanningAlerts delegates to getAlertSummary', () => {
  it('returns the same shape getAlertSummary would produce for the same alerts', async () => {
    const { fetchCodeScanningAlerts } = await import('./observe.js');
    const { getAlertSummary } = await import('./report-shared.js');
    const alerts = [
      { rule: { security_severity_level: 'critical' } },
      { rule: { security_severity_level: 'high' } },
      { rule: { security_severity_level: 'high' } },
      { rule: { security_severity_level: 'medium' } },
      { rule: { security_severity_level: 'low' } },
    ];
    const gh = { request: async () => alerts };
    const result = await fetchCodeScanningAlerts(gh, 'owner', 'repo');
    const expected = getAlertSummary(alerts, a => a.rule?.security_severity_level);
    assert.deepEqual(result, expected);
  });
});

describe('fetchSecretScanningAlerts', () => {
  it('returns structured alert count on success', async () => {
    const { fetchSecretScanningAlerts } = await import('./observe.js');
    const gh = {
      request: async () => [
        { number: 1 },
        { number: 2 },
        { number: 3 },
      ],
    };
    const result = await fetchSecretScanningAlerts(gh, 'owner', 'repo');
    assert.deepEqual(result, { count: 3 });
  });

  it('returns count of 0 for empty list', async () => {
    const { fetchSecretScanningAlerts } = await import('./observe.js');
    const gh = { request: async () => [] };
    const result = await fetchSecretScanningAlerts(gh, 'owner', 'repo');
    assert.deepEqual(result, { count: 0 });
  });

  it('returns null on 403', async () => {
    const { fetchSecretScanningAlerts } = await import('./observe.js');
    const gh = { request: async () => { throw Object.assign(new Error('403 Forbidden'), { status: 403 }); } };
    const result = await fetchSecretScanningAlerts(gh, 'owner', 'repo');
    assert.equal(result, null);
  });

  it('returns null on 404', async () => {
    const { fetchSecretScanningAlerts } = await import('./observe.js');
    const gh = { request: async () => { throw Object.assign(new Error('404 Not Found'), { status: 404 }); } };
    const result = await fetchSecretScanningAlerts(gh, 'owner', 'repo');
    assert.equal(result, null);
  });
});

describe('assess module', () => {
  it('exports assess', async () => {
    const mod = await import('./assess.js');
    assert.equal(typeof mod.assess, 'function');
  });

  it('returns no-changes when snapshot matches previous', async () => {
    const { assess } = await import('./assess.js');
    const snapshot = {
      summary: {
        open_issues: 5, blocked_issues: 1, awaiting_feedback: 2,
        recently_closed: 10, recently_merged_prs: 20,
        bot_prs: 5, human_prs: 15, unique_contributors: 3,
        releases: 2, latest_release: 'v1.0.0',
        top_open_labels: [], high_reaction_issues: [],
        stale_awaiting_feedback: [],
      },
      issues: {
        open: [{ number: 1, title: 'test', labels: [] }],
        recently_closed: [],
      },
      pull_requests: { recently_merged: [] },
      releases: [{ tag: 'v1.0.0' }],
    };
    const previous = JSON.parse(JSON.stringify(snapshot));

    const result = await assess({ snapshot, previousSnapshot: previous });
    assert.equal(result.diff.hasChanges, false);
    assert.equal(result.assessment, 'No changes detected since the previous observation.');
  });

  it('detects new issues', async () => {
    const { assess } = await import('./assess.js');
    const previous = {
      issues: { open: [], recently_closed: [] },
      pull_requests: { recently_merged: [] },
      releases: [],
    };
    const snapshot = {
      summary: {
        open_issues: 1, blocked_issues: 0, awaiting_feedback: 0,
        recently_closed: 0, recently_merged_prs: 0,
        bot_prs: 0, human_prs: 0, unique_contributors: 0,
        releases: 0, latest_release: 'none',
        top_open_labels: [], high_reaction_issues: [],
        stale_awaiting_feedback: [],
      },
      issues: {
        open: [{ number: 42, title: 'New bug', labels: ['bug'] }],
        recently_closed: [],
      },
      pull_requests: { recently_merged: [] },
      releases: [],
    };

    const result = await assess({ snapshot, previousSnapshot: previous });
    assert.equal(result.diff.hasChanges, true);
    assert.equal(result.diff.new_issues.length, 1);
    assert.equal(result.diff.new_issues[0].number, 42);
  });
});

describe('config module', () => {
  it('returns defaults when file does not exist', async () => {
    const { loadConfig } = await import('./config.js');
    const config = await loadConfig('/nonexistent/path.yml');
    assert.equal(config.roadmap.path, 'ROADMAP.md');
    assert.equal(config.limits.max_issues_per_run, 3);
    assert.equal(config.limits.apply_enabled, true);
    assert.equal(config.limits.propose_live, false);
  });
});

describe('ideate module', () => {
  it('parses structured ideas from LLM output', async () => {
    // Test the idea parsing by importing and calling ideate with a mock provider.
    const { ideate } = await import('./ideate.js');
    const mockProvider = {
      generate: async () => `Here are some ideas:

---IDEA---
TITLE: Add automated dependency updates
PRIORITY: high
LABELS: automation, dependencies
BODY: The project should set up Dependabot or Renovate to keep dependencies current.

This would reduce manual maintenance burden.
---END---

---IDEA---
TITLE: Improve test coverage
PRIORITY: medium
LABELS: testing
BODY: Current test coverage is low. Add unit tests for core modules.
---END---`,
    };

    const result = await ideate({
      snapshot: {
        repository: 'test/repo',
        meta: { stars: 100 },
        summary: {
          open_issues: 5, blocked_issues: 1, awaiting_feedback: 2,
          recently_closed: 10, recently_merged_prs: 20,
          bot_prs: 5, human_prs: 15, unique_contributors: 3,
          releases: 2, latest_release: 'v1.0.0',
          top_open_labels: [], high_reaction_issues: [],
          stale_awaiting_feedback: [],
        },
        issues: { open: [] },
        roadmap: null,
      },
      provider: mockProvider,
      config: { limits: { max_issues_per_run: 3 } },
    });

    assert.equal(result.ideas.length, 2);
    assert.equal(result.ideas[0].title, 'Add automated dependency updates');
    assert.equal(result.ideas[0].priority, 'high');
    assert.deepEqual(result.ideas[0].labels, ['automation', 'dependencies']);
    assert.equal(result.ideas[1].title, 'Improve test coverage');
  });
});

describe('input validation', () => {
  it('accepts valid owner/repo format', async () => {
    const { validateRepoFormat } = await import('./index.js');
    assert.doesNotThrow(() => validateRepoFormat('owner/repo'));
  });

  it('throws for repo format without slash', async () => {
    const { validateRepoFormat } = await import('./index.js');
    assert.throws(
      () => validateRepoFormat('just-repo-name'),
      /must be in "owner\/repo" format/,
    );
  });
});

describe('parsePhases', () => {
  it('expands "all" to every known phase', async () => {
    const { parsePhases } = await import('./index.js');
    assert.deepEqual(
      parsePhases('all'),
      ['observe', 'assess', 'update', 'governance', 'ideate', 'propose', 'report', 'monitor'],
    );
  });

  it('parses a single phase into a one-element array', async () => {
    const { parsePhases } = await import('./index.js');
    assert.deepEqual(parsePhases('report'), ['report']);
  });

  it('parses a comma-separated list, trimming whitespace', async () => {
    const { parsePhases } = await import('./index.js');
    assert.deepEqual(parsePhases('observe, report'), ['observe', 'report']);
    assert.deepEqual(parsePhases(' observe ,report '), ['observe', 'report']);
  });

  it('preserves order of phases as given', async () => {
    const { parsePhases } = await import('./index.js');
    assert.deepEqual(parsePhases('report,observe'), ['report', 'observe']);
  });

  it('throws on an unknown phase name', async () => {
    const { parsePhases } = await import('./index.js');
    assert.throws(() => parsePhases('observe,bogus'), /Unknown phase/);
  });
});

describe('fetchMergedPRs', () => {
  const makePR = (n, { merged_at = null, author = 'alice', labels = [], title = `PR #${n}` } = {}) => ({
    number: n,
    title,
    user: { login: author },
    labels: labels.map(name => ({ name })),
    merged_at,
    closed_at: '2026-04-20T00:00:00Z',
    pull_request: {},
  });

  it('returns only merged PRs after the since cutoff in the expected shape', async () => {
    const { fetchMergedPRs } = await import('./observe.js');
    const gh = {
      paginate: async (path, opts) => {
        assert.equal(path, '/repos/owner/repo/pulls');
        assert.equal(opts.params.state, 'closed');
        assert.equal(opts.params.sort, 'updated');
        assert.equal(opts.params.direction, 'desc');
        assert.equal(opts.max, 200);
        return [
          makePR(1, { merged_at: '2026-04-20T00:00:00Z', author: 'alice', labels: ['bug'] }),
          makePR(2, { merged_at: null, author: 'bob' }), // closed without merge — drop
          makePR(3, { merged_at: '2026-01-01T00:00:00Z', author: 'carol' }), // before cutoff — drop
          makePR(4, { merged_at: '2026-04-15T00:00:00Z', author: 'dave', labels: ['feature', 'docs'] }),
        ];
      },
    };

    const result = await fetchMergedPRs(gh, 'owner', 'repo', '2026-02-01');

    assert.equal(result.length, 2);
    assert.deepEqual(result[0], {
      number: 1,
      title: 'PR #1',
      author: 'alice',
      labels: ['bug'],
      merged_at: '2026-04-20T00:00:00Z',
    });
    assert.deepEqual(result[1], {
      number: 4,
      title: 'PR #4',
      author: 'dave',
      labels: ['feature', 'docs'],
      merged_at: '2026-04-15T00:00:00Z',
    });
  });

  it('returns an empty array when no PRs match', async () => {
    const { fetchMergedPRs } = await import('./observe.js');
    const gh = { paginate: async () => [] };
    const result = await fetchMergedPRs(gh, 'owner', 'repo', '2026-02-01');
    assert.deepEqual(result, []);
  });
});

describe('observe — prs_merged_days config wiring', () => {
  // Verify the prs_merged_days key is wired through to fetchMergedPRs's
  // since cutoff (independently of issues_closed_days). Driven through
  // observe() with a permissive globalThis.fetch mock that returns []
  // for every endpoint except /pulls, where we return PRs with known
  // merged_at timestamps and check which survive the cutoff filter.
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const ok = (body) => ({
    ok: true,
    status: 200,
    headers: new Map(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const notFound = () => ({
    ok: false,
    status: 404,
    headers: new Map(),
    json: async () => ({}),
    text: async () => 'Not Found',
  });

  const makePR = (n, mergedAt) => ({
    number: n,
    title: `PR #${n}`,
    user: { login: 'alice' },
    labels: [],
    merged_at: mergedAt,
    closed_at: mergedAt,
    updated_at: mergedAt,
    pull_request: {},
  });

  function installFetchMock(pulls) {
    globalThis.fetch = mock.fn(async (url) => {
      const u = new URL(url);
      const p = u.pathname;
      if (p === '/repos/owner/repo/pulls') return ok(pulls);
      if (p === '/repos/owner/repo') return ok({ stargazers_count: 0, forks_count: 0, open_issues_count: 0 });
      // Content endpoints (roadmap, package.json) → 404 → null.
      if (p.startsWith('/repos/owner/repo/contents/')) return notFound();
      // Everything else (issues, labels, milestones, releases, workflows,
      // community profile, alerts, CI runs) → empty list / null.
      return ok([]);
    });
  }

  it('uses prs_merged_days for the merged-PR cutoff (independent of issues_closed_days)', async () => {
    const { observe } = await import('./observe.js');
    const now = Date.now();
    const isoDaysAgo = (n) => new Date(now - n * 86400000).toISOString();
    const pulls = [
      makePR(1, isoDaysAgo(3)),   // within a 7-day window
      makePR(2, isoDaysAgo(20)),  // outside a 7-day window, inside 60
    ];
    installFetchMock(pulls);

    const context = {
      owner: 'owner',
      repo: 'repo',
      token: 'fake',
      // issues_closed_days is intentionally a wide window — if the bug
      // re-appeared, both PRs would survive. With the fix, only PR #1
      // (3 days ago) is inside the 7-day prs_merged_days window.
      config: { observe: { issues_closed_days: 90, prs_merged_days: 7 } },
    };

    const snapshot = await observe(context);
    const merged = snapshot.pull_requests.recently_merged;
    assert.equal(merged.length, 1, 'only PR #1 should fall within the 7-day prs_merged_days window');
    assert.equal(merged[0].number, 1);
  });

  it('defaults prs_merged_days to 90 when unset', async () => {
    const { observe } = await import('./observe.js');
    const now = Date.now();
    const isoDaysAgo = (n) => new Date(now - n * 86400000).toISOString();
    const pulls = [
      makePR(10, isoDaysAgo(30)),   // inside default 90-day window
      makePR(11, isoDaysAgo(120)),  // outside default 90-day window
    ];
    installFetchMock(pulls);

    const context = {
      owner: 'owner',
      repo: 'repo',
      token: 'fake',
      config: {}, // no observe.* set
    };

    const snapshot = await observe(context);
    const merged = snapshot.pull_requests.recently_merged;
    assert.equal(merged.length, 1);
    assert.equal(merged[0].number, 10);
  });
});

describe('observe — Dependabot autofix state (ADR-012 Phase 3)', () => {
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const ok = (body) => ({ ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
  const err = (status) => ({ ok: false, status, headers: new Map(), json: async () => ({}), text: async () => 'error' });

  function run(autofixResponder) {
    globalThis.fetch = mock.fn(async (url) => {
      const p = new URL(url).pathname;
      if (p === '/repos/owner/repo/automated-security-fixes') return autofixResponder();
      if (p === '/repos/owner/repo') return ok({ stargazers_count: 0, forks_count: 0, open_issues_count: 0 });
      if (p.startsWith('/repos/owner/repo/contents/')) return err(404);
      return ok([]);
    });
    return import('./observe.js').then(({ observe }) => observe({ owner: 'owner', repo: 'repo', token: 'fake', config: {} }));
  }

  it('records the state on the snapshot and derives the active summary flag when enabled and not paused', async () => {
    const snapshot = await run(() => ok({ enabled: true, paused: false }));
    assert.deepEqual(snapshot.automated_security_fixes, { enabled: true, paused: false });
    assert.equal(snapshot.summary.automated_security_fixes_active, true);
  });

  it('reports active=false when paused', async () => {
    const snapshot = await run(() => ok({ enabled: true, paused: true }));
    assert.equal(snapshot.summary.automated_security_fixes_active, false);
  });

  it('degrades to null (state unreadable) on error, never annotating false', async () => {
    const snapshot = await run(() => err(403));
    assert.equal(snapshot.automated_security_fixes, null);
    assert.equal(snapshot.summary.automated_security_fixes_active, null);
  });
});

describe('observe — open_bugs counts actionable bugs only', () => {
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const ok = (body) => ({ ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
  const err = (status) => ({ ok: false, status, headers: new Map(), json: async () => ({}), text: async () => 'error' });
  const issue = (number, labels, extra = {}) => ({ number, title: `i${number}`, user: { login: 'u' }, labels: labels.map(name => ({ name })), comments: 0, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...extra });

  it('excludes blocked bugs, PRs and non-bug issues', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = new URL(url);
      if (u.pathname === '/repos/owner/repo/issues' && u.searchParams.get('state') === 'open') {
        return ok([issue(1, ['bug']), issue(2, ['kind/bug', 'blocked']), issue(3, ['bug'], { pull_request: {} }), issue(4, ['enhancement'])]);
      }
      if (u.pathname === '/repos/owner/repo') return ok({ stargazers_count: 0, forks_count: 0, open_issues_count: 0 });
      if (u.pathname.startsWith('/repos/owner/repo/contents/')) return err(404);
      return ok([]);
    });
    const { observe } = await import('./observe.js');
    const snapshot = await observe({ owner: 'owner', repo: 'repo', token: 'fake', config: {} });
    assert.equal(snapshot.summary.open_issues, 3);
    assert.equal(snapshot.summary.open_bugs, 1);
  });
});

describe('observe — every fetch lands on its own snapshot field', () => {
  // Each of observe()'s parallel fetches is mocked with a value no other field
  // could produce, so wiring a result to the wrong field — the failure a
  // positional destructure invites — changes the snapshot and fails a deepEqual.
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const ok = (body) => ({ ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
  const err = (status) => ({ ok: false, status, headers: new Map(), json: async () => ({}), text: async () => 'error' });

  it('maps all fourteen results by name', async () => {
    const recent = new Date(Date.now() - 86400000).toISOString();
    globalThis.fetch = mock.fn(async (url) => {
      const u = new URL(url);
      const p = u.pathname.replace('/repos/owner/repo', '');
      if (p === '/issues' && u.searchParams.get('state') === 'open') {
        return ok([{ number: 101, title: 'open', user: { login: 'o' }, labels: [{ name: 'bug' }], comments: 1, created_at: recent, updated_at: recent, assignees: [] }]);
      }
      if (p === '/issues' && u.searchParams.get('state') === 'closed') {
        return ok([201, 202].map(number => ({ number, title: 'closed', user: { login: 'c' }, labels: [], closed_at: recent, created_at: recent })));
      }
      if (p === '/pulls') {
        return ok([301, 302, 303].map(number => ({ number, title: 'pr', user: { login: 'p' }, labels: [], merged_at: recent, updated_at: recent })));
      }
      if (p === '/labels') return ok([{ name: 'lbl', description: 'label', color: 'abcdef' }]);
      if (p === '/milestones') return ok([{ title: 'M1', state: 'open', open_issues: 4, closed_issues: 5, due_on: null }]);
      if (p === '/releases') return ok([{ tag_name: 'v9.9.9', name: 'rel', published_at: recent, prerelease: false, draft: false }]);
      if (p === '/actions/workflows') return ok({ workflows: [{ name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] });
      if (p === '') return ok({ stargazers_count: 11, forks_count: 22, open_issues_count: 1, default_branch: 'main' });
      if (p === '/community/profile') return ok({ health_percentage: 73, files: { readme: {}, issue_template: {} } });
      if (p === '/dependabot/alerts') return ok([{ security_vulnerability: { severity: 'critical' } }]);
      if (p === '/code-scanning/alerts') return ok([{ rule: { security_severity_level: 'low' } }, { rule: { security_severity_level: 'medium' } }]);
      if (p === '/secret-scanning/alerts') return ok([{}, {}, {}]);
      if (p === '/actions/runs') return ok({ workflow_runs: [{ conclusion: 'success' }, { conclusion: 'success' }, { conclusion: 'success' }, { conclusion: 'failure' }] });
      if (p === '/automated-security-fixes') return ok({ enabled: true, paused: true });
      if (p.startsWith('/contents/')) return err(404);
      throw new Error(`unexpected request ${u.pathname}`);
    });
    const { observe } = await import('./observe.js');
    const snapshot = await observe({ owner: 'owner', repo: 'repo', token: 'fake', config: {} });

    assert.deepEqual(snapshot.issues.open.map(i => i.number), [101]);
    assert.deepEqual(snapshot.issues.recently_closed.map(i => i.number), [201, 202]);
    assert.deepEqual(snapshot.pull_requests.recently_merged.map(pr => pr.number), [301, 302, 303]);
    assert.deepEqual(snapshot.labels, [{ name: 'lbl', description: 'label', color: 'abcdef' }]);
    assert.deepEqual(snapshot.milestones, [{ title: 'M1', state: 'open', open_issues: 4, closed_issues: 5, due_on: null }]);
    assert.deepEqual(snapshot.releases, [{ tag: 'v9.9.9', name: 'rel', published_at: recent, prerelease: false }]);
    assert.deepEqual(snapshot.workflows, [{ name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }]);
    assert.equal(snapshot.meta.stars, 11);
    assert.equal(snapshot.meta.forks, 22);
    assert.equal(snapshot.community_profile.health_percentage, 73);
    assert.deepEqual(snapshot.dependabot_alerts, { count: 1, critical: 1, high: 0, medium: 0, low: 0, max_severity: 'critical' });
    assert.deepEqual(snapshot.code_scanning_alerts, { count: 2, critical: 0, high: 0, medium: 1, low: 1, max_severity: 'medium' });
    assert.deepEqual(snapshot.secret_scanning_alerts, { count: 3 });
    assert.deepEqual(snapshot.ci_pass_rate, { pass_rate: 0.75, total_runs: 4, passed: 3, failed: 1 });
    assert.deepEqual(snapshot.automated_security_fixes, { enabled: true, paused: true });
  });
});

describe('observe — an unreadable alerts read stays distinguishable (#452)', () => {
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const ok = (body) => ({ ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
  const err = (status) => ({ ok: false, status, headers: new Map(), json: async () => ({}), text: async () => 'error' });

  it('carries the marker on the snapshot and never an undefined count in the summary', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const p = new URL(url).pathname.replace('/repos/owner/repo', '');
      if (p === '') return ok({ stargazers_count: 0, forks_count: 0, open_issues_count: 0 });
      if (p === '/dependabot/alerts') return err(500);
      if (p === '/code-scanning/alerts') return err(404);
      if (p.startsWith('/contents/')) return err(404);
      return ok([]);
    });
    const { observe } = await import('./observe.js');
    const snapshot = await observe({ owner: 'owner', repo: 'repo', token: 'fake', config: {} });

    // The per-repo report scores its tier from these objects (report-repo.js).
    assert.deepEqual(snapshot.dependabot_alerts, { unreadable: true });
    assert.equal(snapshot.code_scanning_alerts, null, 'a 404 is still "not enabled"');
    assert.equal(snapshot.summary.dependabot_alert_count, null);
    assert.equal(snapshot.summary.dependabot_max_severity, null);
  });
});

describe("assess — the butler's own roadmap PRs are not new work", () => {
  // Each roadmap-update PR was being fed back into the next roadmap prompt as
  // "PRs merged since last update", so every roadmap PR became the subject of
  // the next one (#382, #392, #393, #394 all logged "Automated roadmap
  // self-maintenance updated …"). The butler recording itself is not a shipped
  // capability.
  const zeros = {
    open_issues: 0, blocked_issues: 0, awaiting_feedback: 0,
    recently_closed: 0, recently_merged_prs: 2,
    bot_prs: 2, human_prs: 0, unique_contributors: 0,
    releases: 0, latest_release: 'none',
    top_open_labels: [], high_reaction_issues: [], stale_awaiting_feedback: [],
  };
  const roadmapPr = { number: 394, title: 'chore: update roadmap (repo-butler)', author: 'repo-butler-app[bot]', labels: [], merged_at: '2026-09-07T04:36:25Z' };
  const realPr = { number: 391, title: 'chore(deps): bump the minor-and-patch group with 2 updates', author: 'dependabot[bot]', labels: [], merged_at: '2026-09-03T01:36:00Z' };

  it('drops a roadmap-update PR from new_merged_prs on a diff run', async () => {
    const { assess } = await import('./assess.js');
    const previous = { issues: { open: [], recently_closed: [] }, pull_requests: { recently_merged: [] }, releases: [] };
    const snapshot = { summary: zeros, issues: { open: [], recently_closed: [] }, pull_requests: { recently_merged: [roadmapPr, realPr] }, releases: [] };
    const result = await assess({ snapshot, previousSnapshot: previous });
    assert.deepEqual(result.diff.new_merged_prs.map(p => p.number), [391]);
    assert.equal(result.diff.counts.new_merged_prs, 1);
  });

  it('reports no changes when the only new merged PR is a roadmap update', async () => {
    const { assess } = await import('./assess.js');
    const previous = { issues: { open: [], recently_closed: [] }, pull_requests: { recently_merged: [] }, releases: [] };
    const snapshot = { summary: zeros, issues: { open: [], recently_closed: [] }, pull_requests: { recently_merged: [roadmapPr] }, releases: [] };
    const result = await assess({ snapshot, previousSnapshot: previous });
    assert.equal(result.diff.hasChanges, false);
  });

  it('drops a roadmap-update PR from merged_prs on a first run too', async () => {
    const { assess } = await import('./assess.js');
    const snapshot = { summary: zeros, issues: { open: [], recently_closed: [] }, pull_requests: { recently_merged: [roadmapPr, realPr] }, releases: [] };
    const result = await assess({ snapshot, previousSnapshot: null });
    assert.deepEqual(result.diff.merged_prs.map(p => p.number), [391]);
  });
});

describe('runObserve — snapshot persistence is gated on the diff being recorded', () => {
  // #394 merged Sunday night; Monday's Weekly Ideate run (observe,ideate,
  // propose) observed it first and wrote the snapshot, so the next daily tick
  // diffed against a snapshot that already contained it and ASSESS reported
  // new_merged_prs: 0. A run with no UPDATE consumed the diff nothing would
  // ever record. Only a run that records the diff may advance the snapshot it
  // is computed against — and gating on UPDATE being *scheduled* is not
  // enough, because UPDATE can dry-run, fail to parse, fail validation or
  // throw, so the write is deferred to UPDATE itself (see runUpdate).
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const ok = (body) => ({ ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
  const notFound = () => ({ ok: false, status: 404, headers: new Map(), json: async () => ({}), text: async () => 'Not Found' });

  function installFetchMock() {
    globalThis.fetch = mock.fn(async (url) => {
      const p = new URL(url).pathname;
      if (p === '/repos/owner/repo') return ok({ stargazers_count: 0, forks_count: 0, open_issues_count: 0, default_branch: 'main' });
      if (p.startsWith('/repos/owner/repo/contents/')) return notFound();
      return ok([]);
    });
  }

  function makeStore() {
    const calls = [];
    return {
      calls,
      readSnapshot: async () => null,
      writeSnapshot: async () => { calls.push('writeSnapshot'); },
      readWeeklyHistory: async () => [],
    };
  }

  async function run(phases) {
    const { runObserve } = await import('./observe.js');
    installFetchMock();
    const store = makeStore();
    const context = { owner: 'owner', repo: 'repo', token: 'fake', config: {}, store };
    if (phases) context.phases = phases;
    await runObserve(context);
    return { calls: store.calls, context };
  }

  it('does not write the snapshot on a run that records nothing (weekly ideate)', async () => {
    const { calls, context } = await run(['observe', 'ideate', 'propose']);
    assert.deepEqual(calls, []);
    assert.equal(context.pendingSnapshot, undefined, 'nothing downstream will record it, so it is not pending either');
  });

  it('defers the write to UPDATE when update is among the phases', async () => {
    // Writing here would advance the baseline even when UPDATE goes on to
    // dry-run, fail to parse, fail validation, or throw.
    const { calls, context } = await run(['observe', 'assess', 'update', 'governance', 'report']);
    assert.deepEqual(calls, []);
    assert.equal(context.pendingSnapshot?.repository, 'owner/repo', 'the snapshot is handed to UPDATE to write');
  });

  it('writes the snapshot on an explicit observe-only run (npm run observe)', async () => {
    // `--phase=observe` is the documented way to refresh the baseline by hand.
    const { calls } = await run(['observe']);
    assert.deepEqual(calls, ['writeSnapshot']);
  });

  it('writes the snapshot when no phase list is on context (direct callers)', async () => {
    const { calls } = await run(undefined);
    assert.deepEqual(calls, ['writeSnapshot']);
  });
});
