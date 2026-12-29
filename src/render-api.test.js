// render-api.js is a cross-repo contract: an external, owner-only private view
// imports it to render private-repo data on demand (ADR-018). These tests pin
// what that consumer relies on, and that adding the facade changed nothing on
// the public path.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SRC = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SRC);
const GOLDEN = join(SRC, '__golden__', 'render-default-path.html');

const DAY = 86_400_000;
// Half a day past a whole number of days, so day-granular ages computed from
// Date.now() later in the run cannot straddle a boundary.
const ago = (days, now) => new Date(now - (days * DAY + DAY / 2)).toISOString();

function response(body, { status = 200, headers = [] } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(headers),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// A deterministic GitHub: two healthy-ish repos and one whose every read fails,
// so the default path's degrade branches are rendered too.
function fixtureFetch(now, calls = []) {
  const participation = { all: Array.from({ length: 52 }, (_, i) => i % 7), owner: Array.from({ length: 52 }, (_, i) => i % 4) };
  const raw = (name, extra = {}) => ({
    id: name.length, full_name: `fx/${name}`, name, description: `${name} description`, language: 'JavaScript',
    stargazers_count: 7, forks_count: 2, open_issues_count: 3, pushed_at: ago(3, now), archived: false, fork: false,
    license: { spdx_id: 'MIT' }, homepage: null, has_issues: true, default_branch: 'main', topics: ['tool'],
    private: false, visibility: 'public', owner: { login: 'fx' }, ...extra,
  });
  const repos = [raw('alpha'), raw('beta', { pushed_at: ago(40, now), topics: [] }), raw('gamma', { stargazers_count: 0 })];
  return async (url) => {
    const u = new URL(String(url));
    const p = u.pathname;
    calls.push(p + u.search);
    const page = Number(u.searchParams.get('page') || 1);
    const list = (items) => response(page === 1 ? items : []);
    if (p === '/installation/repositories') return response({ message: 'nope' }, { status: 404 });
    if (p === '/user/repos') return list(repos);
    const m = p.match(/^\/repos\/fx\/([^/]+)(\/.*)?$/);
    if (!m && p === '/search/commits') {
      const repo = (u.searchParams.get('q') || '').match(/repo:fx\/(\S+)/)?.[1];
      return repo === 'gamma' ? response({}, { status: 500 }) : response({ total_count: repo === 'alpha' ? 42 : 4 });
    }
    if (!m) return response({}, { status: 404 });
    const [, name, rest = ''] = m;
    if (name === 'gamma' && rest !== '/languages') return response({ message: 'boom' }, { status: 500 });
    switch (rest) {
      case '/languages': return response({ JavaScript: 1000, Shell: 20 });
      case '/stats/participation': return response(participation);
      case '': return response({ license: { spdx_id: 'MIT' }, allow_auto_merge: name === 'alpha' });
      case '/actions/workflows': return response({ total_count: 3, workflows: [
        { path: '.github/workflows/ci.yml', name: 'CI' },
        { path: '.github/workflows/release.yml', name: 'Release' },
        { path: '.github/workflows/codeql.yml', name: 'CodeQL' },
      ] });
      case '/contents/.github/workflows': return response([{ name: 'ci.yml' }, { name: 'osv-scanner.yml' }]);
      case '/community/profile': return response({ health_percentage: 85, files: { issue_template: {} } });
      case '/dependabot/alerts': return response(name === 'alpha' ? [{ security_vulnerability: { severity: 'high' } }] : []);
      case '/code-scanning/alerts': return response([]);
      case '/secret-scanning/alerts': return response([]);
      case '/actions/runs': return response({ workflow_runs: [
        ...Array(8).fill({ conclusion: 'success' }), { conclusion: 'failure' }, { conclusion: 'cancelled' },
      ] });
      case '/issues': return list([
        { number: 1, labels: [{ name: 'bug' }] }, { number: 2, labels: [] }, { number: 3, labels: [], pull_request: {} },
      ]);
      case '/dependency-graph/sbom': return response({ sbom: { packages: [
        { SPDXID: 'SPDXRef-a', name: 'golang.org/x/text', versionInfo: '0.3.0', licenseConcluded: 'BSD-3-Clause',
          externalRefs: [{ referenceType: 'purl', referenceLocator: 'pkg:golang/golang.org/x/text@0.3.0' }] },
        { SPDXID: 'SPDXRef-b', name: 'gpl-thing', versionInfo: '1.0.0', licenseConcluded: 'GPL-3.0-only', externalRefs: [] },
      ] } });
      case '/releases': return list([{ draft: false, prerelease: false, published_at: ago(10, now), tag_name: 'v1.0.0' }]);
      case '/pulls': return list([{ number: 9 }, { number: 10 }]);
      case '/traffic/views': return response({ count: 30, uniques: 5 });
      case '/traffic/clones': return response({ count: 4, uniques: 2 });
      case '/contents': return response([{ name: 'README.md' }, { name: 'SECURITY.md' }, { name: '.github' }]);
      case '/contents/.github': return response([{ name: 'CODEOWNERS' }]);
      case '/automated-security-fixes': return response({ enabled: name === 'alpha', paused: false });
      case '/rulesets': return list([{ id: 1, enforcement: 'active' }]);
      case '/rulesets/1': return response({ rules: [{ type: 'copilot_code_review' }] });
      case '/rules/branches/main': return list([]);
      case '/branches/main': return response({ protected: true, protection: { required_status_checks: { contexts: ['CI'] } } });
      default: return response({ message: 'Not Found' }, { status: 404 });
    }
  };
}

// Dates and anything derived from the clock are masked; everything else must
// match byte for byte.
function maskDates(html) {
  return html
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<ISO>')
    .replace(/\d{4}-\d{2}-\d{2}/g, '<DATE>')
    .replace(/\b\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}\b/g, '<HUMAN-DATE>')
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2},? \d{4}\b/g, '<HUMAN-DATE>');
}

// The weekly chart labels its weeks without a year ('9 Dec'), relative to the
// run date. Masked at compare time, on both sides, so the golden stays exactly
// what main rendered and the test does not fail the day after it was written.
function maskYearlessLabels(html) {
  return html.replace(/(['"])\d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\1/g, '$1<WEEK>$1');
}

async function renderDefaultPath() {
  const now = Date.now();
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalWarn = console.warn;
  globalThis.fetch = fixtureFetch(now);
  console.log = () => {};
  console.warn = () => {};
  try {
    const { observePortfolio } = await import('./observe.js');
    const { createClient } = await import('./github.js');
    const { fetchPortfolioDetails, analyzeDependencyInventory } = await import('./report-portfolio-data.js');
    const { generatePortfolioReport, generateDigestReport } = await import('./report-portfolio.js');
    const { generateLightRepoReport } = await import('./report-repo.js');
    const portfolio = await observePortfolio({ owner: 'fx', token: 'tok' });
    const gh = createClient('tok');
    const details = await fetchPortfolioDetails(gh, 'fx', portfolio.repos, { cache: null });
    const depInventory = analyzeDependencyInventory(details);
    const parts = [
      generatePortfolioReport({ owner: 'fx', portfolio, details, depInventory, config: {} }),
      generateDigestReport('fx', portfolio.repos, details),
      ...portfolio.repos.map(r => generateLightRepoReport('fx', r, details[r.name])),
    ];
    return { html: maskDates(parts.join('\n<!-- ===== -->\n')), portfolio, details };
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.warn = originalWarn;
  }
}

describe('render-api — default public path is unchanged', () => {
  it('observe → fetchPortfolioDetails (default options) → renderers matches the golden render', async () => {
    const { html } = await renderDefaultPath();
    if (process.env.UPDATE_GOLDEN === '1') writeFileSync(GOLDEN, html);
    // The golden was written from main before the facade existed; regenerate
    // only for a deliberate rendering change (UPDATE_GOLDEN=1).
    assert.equal(maskYearlessLabels(html), maskYearlessLabels(readFileSync(GOLDEN, 'utf8')));
  });
});

describe('render-api — toPortfolioRepo', () => {
  // Pinned field by field to the closure observe.js used before the extraction.
  it('maps every field exactly as observe.js always has', async () => {
    const { toPortfolioRepo } = await import('./render-api.js');
    const raw = {
      id: 7, full_name: 'fx/a', name: 'a', description: 'd', language: 'Go', stargazers_count: 3, forks_count: 1,
      open_issues_count: 4, pushed_at: '2026-01-02T03:04:05Z', archived: false, fork: true,
      license: { spdx_id: 'MIT', name: 'MIT License' }, homepage: 'https://example.org', has_issues: true,
      default_branch: 'trunk', topics: ['t'], private: false, visibility: 'internal', extra: 'dropped',
    };
    assert.deepEqual(toPortfolioRepo(raw, { Go: 10 }), {
      id: 7, full_name: 'fx/a', name: 'a', description: 'd', language: 'Go', languages: { Go: 10 }, stars: 3, forks: 1,
      open_issues: 4, pushed_at: '2026-01-02T03:04:05Z', archived: false, fork: true, license: 'MIT',
      homepage: 'https://example.org', has_issues: true, default_branch: 'trunk', topics: ['t'], private: false,
      visibility: 'internal',
    });
  });

  it('observePortfolio still produces that shape (the extraction is wired in)', async () => {
    const { toPortfolioRepo } = await import('./render-api.js');
    const now = Date.now();
    const raws = await (await fixtureFetch(now)('https://api.github.com/user/repos?page=1')).json();
    const { portfolio } = await renderDefaultPath();
    for (const r of portfolio.repos) {
      const raw = raws.find(x => x.name === r.name);
      assert.deepEqual({ ...r, pushed_at: '' }, { ...toPortfolioRepo(raw, { JavaScript: 1000, Shell: 20 }), pushed_at: '' });
    }
  });

  it('defaults the optional fields the way observe always has', async () => {
    const { toPortfolioRepo } = await import('./render-api.js');
    const r = toPortfolioRepo({ name: 'x', private: true });
    assert.equal(r.languages, null);
    assert.equal(r.license, null);
    assert.equal(r.homepage, null);
    assert.deepEqual(r.topics, []);
    assert.equal(r.private, true);
    assert.equal(r.visibility, 'private');
  });
});

describe('render-api — contract', () => {
  const EXPECTED = [
    'analyzeDependencyInventory', 'createClient', 'fetchPortfolioDetails', 'generateDigestReport',
    'generateLightRepoReport', 'generatePortfolioReport', 'toPortfolioRepo',
  ];

  it('exports exactly the agreed names, all functions', async () => {
    const mod = await import('./render-api.js');
    assert.deepEqual(Object.keys(mod).sort(), EXPECTED);
    for (const name of EXPECTED) assert.equal(typeof mod[name], 'function', name);
  });

  it('the hand-written .d.ts declares the same names as the module exports', async () => {
    const dts = readFileSync(join(SRC, 'render-api.d.ts'), 'utf8');
    const declared = [...dts.matchAll(/^export (?:declare )?function (\w+)/gm)].map(m => m[1]);
    const mod = await import('./render-api.js');
    assert.deepEqual([...new Set(declared)].sort(), Object.keys(mod).sort());
  });

  it('the .d.ts declares paginate\'s early stop, so a typed caller can pass it', () => {
    const dts = readFileSync(join(SRC, 'render-api.d.ts'), 'utf8');
    assert.match(dts, /^ {2}paginate<T = any>\([^\n]*until\?: \(page: T\[\]\) => boolean/m);
  });

  it('package.json exposes the facade (with types) beside the action entry point and ships it', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.exports['.'], './src/index.js');
    assert.deepEqual(pkg.exports['./render'], { types: './src/render-api.d.ts', default: './src/render-api.js' });
    assert.ok(pkg.files.includes('src/'), 'src/ ships');
    assert.ok(pkg.files.includes('!src/**/*.test.js'), 'tests do not ship');
    assert.ok(pkg.files.includes('assets/dashboard/'), 'the dashboard CSS references these assets');
  });
});

// The consumer imports the facade under Node's permission model with read access
// to src/ and package.json only. Importing and rendering must need nothing more:
// no file write, no child process, no read outside src/.
describe('render-api — imports and renders under the permission model', () => {
  it('node --permission with read-only src/ + package.json renders a fixture via the package export', () => {
    const script = `
      import { generateLightRepoReport, generatePortfolioReport, toPortfolioRepo } from 'repo-butler/render';
      const repo = toPortfolioRepo({ name: 'perm-fixture', pushed_at: new Date().toISOString(), default_branch: 'main' });
      const html = generateLightRepoReport('fx', repo, { commits: 1, weekly: [], license: 'MIT', ci: 1 })
        + generatePortfolioReport({ owner: 'fx', portfolio: { repos: [repo] }, details: {}, config: {} });
      process.stdout.write(html.includes('perm-fixture') ? 'RENDERED' : 'MISSING');
    `;
    const res = spawnSync(process.execPath, [
      '--permission', `--allow-fs-read=${SRC}`, `--allow-fs-read=${join(ROOT, 'package.json')}`,
      '--input-type=module', '-e', script,
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'RENDERED');
  });
});

// The private view's logs are an exposure surface (hosting request/runtime logs).
// With a fake client whose every call fails, nothing fetchPortfolioDetails
// prints may carry a repo name.
describe('render-api — log sentinel', () => {
  const SENTINEL = 'zzsentinelrepozz';
  let captured, originals;
  beforeEach(() => {
    captured = [];
    originals = {};
    for (const k of ['log', 'warn', 'error', 'info', 'debug']) {
      originals[k] = console[k];
      console[k] = (...a) => captured.push(a.map(String).join(' '));
    }
  });
  afterEach(() => { for (const [k, fn] of Object.entries(originals)) console[k] = fn; });

  it('never logs the repo name when every GitHub call fails (libyear off)', async () => {
    const { fetchPortfolioDetails } = await import('./render-api.js');
    const fail = (path) => Promise.reject(Object.assign(new Error(`GitHub API GET ${path}: 500`), { status: 500 }));
    const gh = { request: fail, paginate: fail, getFileContent: fail, listDir: fail };
    const repos = [{ name: SENTINEL, pushed_at: new Date().toISOString(), open_issues: 1, default_branch: 'main' }];
    const details = await fetchPortfolioDetails(gh, 'fx', repos, { cache: null, libyear: false, commitsFromSearch: false, concurrency: 4 });
    assert.ok(details[SENTINEL], 'the repo was processed, or this proves nothing');
    const all = captured.join('\n');
    assert.ok(!all.includes(SENTINEL), `repo name reached a log line:\n${all}`);
  });
});

describe('fetchPortfolioDetails — libyear option', () => {
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const npmSbomGh = () => ({
    request: (path) => (path.endsWith('/dependency-graph/sbom')
      ? Promise.resolve({ sbom: { packages: [{ SPDXID: 'SPDXRef-x', name: 'left-pad', versionInfo: '1.0.0',
        externalRefs: [{ referenceType: 'purl', referenceLocator: 'pkg:npm/left-pad@1.0.0' }] }] } })
      : Promise.reject(Object.assign(new Error('nope'), { status: 404 }))),
    paginate: () => Promise.reject(Object.assign(new Error('nope'), { status: 404 })),
  });
  const repos = [{ name: 'lib', pushed_at: new Date().toISOString(), open_issues: 0 }];

  it('libyear: false never contacts a package registry', async () => {
    const { fetchPortfolioDetails } = await import('./render-api.js');
    const registryCalls = [];
    globalThis.fetch = async (url) => { registryCalls.push(String(url)); return response({}, { status: 404 }); };
    const details = await fetchPortfolioDetails(npmSbomGh(), 'fx', repos, { libyear: false });
    assert.equal(registryCalls.length, 0, registryCalls.join('\n'));
    assert.equal(details.lib.libyear, null);
  });

  it('the default still computes libyear (control: the registry is contacted)', async () => {
    const { fetchPortfolioDetails } = await import('./render-api.js');
    const registryCalls = [];
    globalThis.fetch = async (url) => { registryCalls.push(String(url)); return response({}, { status: 404 }); };
    const warn = console.warn;
    console.warn = () => {};
    try {
      await fetchPortfolioDetails(npmSbomGh(), 'fx', repos);
    } finally { console.warn = warn; }
    assert.ok(registryCalls.some(u => u.startsWith('https://registry.npmjs.org/')), registryCalls.join('\n'));
  });
});

describe('fetchPortfolioDetails — commitsFromSearch option', () => {
  const participation = { all: Array.from({ length: 52 }, (_, i) => i), owner: Array.from({ length: 52 }, () => 1) };
  const mkGh = (paths) => ({
    request: (path, opts) => {
      paths.push(path);
      if (path === '/search/commits') return Promise.resolve({ total_count: 999 });
      if (path.endsWith('/stats/participation')) return Promise.resolve(participation);
      return Promise.reject(Object.assign(new Error('nope'), { status: 404 }));
    },
    paginate: () => Promise.reject(Object.assign(new Error('nope'), { status: 404 })),
  });
  const repos = [{ name: 'c', pushed_at: new Date().toISOString(), open_issues: 0 }];

  it('false: no /search call; the count is the last 26 weeks of participation.all', async () => {
    const { fetchPortfolioDetails } = await import('./render-api.js');
    const paths = [];
    const details = await fetchPortfolioDetails(mkGh(paths), 'fx', repos, { libyear: false, commitsFromSearch: false });
    assert.ok(!paths.some(p => p.startsWith('/search')), paths.join('\n'));
    const expected = participation.all.slice(-26).reduce((a, b) => a + b, 0);
    assert.equal(details.c.commits, expected);
    assert.deepEqual(details.c.weekly, participation.owner.slice(-26), 'weekly is unchanged');
  });

  it('false with participation unreadable: 0, matching the search path\'s failure value', async () => {
    const { fetchPortfolioDetails } = await import('./render-api.js');
    const gh = { request: () => Promise.reject(new Error('x')), paginate: () => Promise.reject(new Error('x')) };
    const details = await fetchPortfolioDetails(gh, 'fx', repos, { libyear: false, commitsFromSearch: false });
    assert.equal(details.c.commits, 0);
    assert.deepEqual(details.c.weekly, []);
  });

  it('default: the count still comes from /search/commits', async () => {
    const { fetchPortfolioDetails } = await import('./render-api.js');
    const paths = [];
    const details = await fetchPortfolioDetails(mkGh(paths), 'fx', repos, { libyear: false });
    assert.ok(paths.includes('/search/commits'));
    assert.equal(details.c.commits, 999);
  });
});

// Measured: one portfolio pass over four repos peaked at 84 requests in flight.
// The limit applies per GitHub request, so the per-repo fan-out is covered too.
describe('fetchPortfolioDetails — concurrency option', () => {
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  async function peakInFlight(options) {
    const { fetchPortfolioDetails, createClient } = await import('./render-api.js');
    let inFlight = 0, peak = 0, total = 0;
    globalThis.fetch = async () => {
      inFlight++; total++;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 2));
      inFlight--;
      return response({ message: 'Not Found' }, { status: 404 });
    };
    const repos = ['a', 'b', 'c', 'd'].map(name => ({ name, pushed_at: new Date().toISOString(), open_issues: 0 }));
    await fetchPortfolioDetails(createClient('tok'), 'fx', repos, { libyear: false, ...options });
    return { peak, total };
  }

  it('keeps in-flight GitHub requests at or below the limit', async () => {
    const { peak, total } = await peakInFlight({ concurrency: 3 });
    assert.ok(total > 20, `expected a real fan-out, saw ${total} requests`);
    assert.ok(peak <= 3, `peak ${peak} exceeded the limit`);
    assert.ok(peak >= 2, `peak ${peak}: the limiter should still run requests in parallel`);
  });

  it('default (Infinity) is unchanged: the full fan-out runs at once (control)', async () => {
    const { peak } = await peakInFlight({});
    assert.ok(peak > 20, `peak ${peak}`);
  });

  it('rejects a nonsensical limit rather than deadlocking', async () => {
    const { fetchPortfolioDetails } = await import('./render-api.js');
    for (const concurrency of [0, -1, 1.5, NaN, '3']) {
      await assert.rejects(() => fetchPortfolioDetails({}, 'fx', [], { concurrency }), /concurrency/);
    }
  });
});
