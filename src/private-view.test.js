import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, stat, readFile, rm, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertLocal, resolveOutputDir, selectPrivateRepos, isInside, confirmCommits, pageName, renderPrivateView, writePrivateView,
} from './private-view.js';

describe('private-view — assertLocal', () => {
  it('refuses under CI or GITHUB_ACTIONS', () => {
    assert.throws(() => assertLocal({ CI: 'true' }), /CI/);
    assert.throws(() => assertLocal({ GITHUB_ACTIONS: 'true' }), /GITHUB_ACTIONS/);
    assert.throws(() => assertLocal({ CI: '1' }), /CI/);
  });
  it('runs when they are unset, empty or explicitly false', () => {
    assert.doesNotThrow(() => assertLocal({}));
    assert.doesNotThrow(() => assertLocal({ CI: '', GITHUB_ACTIONS: 'false' }));
    assert.doesNotThrow(() => assertLocal({ CI: '0' }));
  });
});

describe('private-view — resolveOutputDir', () => {
  it('uses XDG_CACHE_HOME, else ~/.cache', () => {
    assert.equal(resolveOutputDir({ env: { XDG_CACHE_HOME: '/x/cache' }, home: '/h' }), '/x/cache/repo-butler/private');
    assert.equal(resolveOutputDir({ env: {}, home: '/h' }), '/h/.cache/repo-butler/private');
  });
  it('ignores a relative XDG_CACHE_HOME (the spec requires absolute)', () => {
    assert.equal(resolveOutputDir({ env: { XDG_CACHE_HOME: 'rel' }, home: '/h' }), '/h/.cache/repo-butler/private');
  });
  it('refuses any directory inside the checkout, including reports/', () => {
    for (const override of ['/repo', '/repo/reports', '/repo/a/b']) {
      assert.throws(() => resolveOutputDir({ env: {}, home: '/h', override, forbiddenRoot: '/repo' }), /outside/);
    }
    assert.throws(() => resolveOutputDir({ env: { XDG_CACHE_HOME: '/repo/c' }, home: '/h', forbiddenRoot: '/repo' }), /outside/);
  });
  it('treats .. only as a whole component: a child named ..cache is inside', () => {
    assert.equal(isInside('/repo', '/repo/..cache'), true);
    assert.equal(isInside('/repo', '/repo/../x'), false);
    assert.throws(() => resolveOutputDir({ env: {}, home: '/h', override: '/repo/..private-cache', forbiddenRoot: '/repo' }), /outside/);
  });
  it('follows a symlink from outside into the checkout', async () => {
    const base = await mkdtemp(join(tmpdir(), 'pv-link-'));
    try {
      const checkout = join(base, 'checkout');
      await mkdir(join(checkout, 'reports'), { recursive: true });
      await symlink(join(checkout, 'reports'), join(base, 'link'));
      assert.throws(() => resolveOutputDir({ env: {}, home: '/h', override: join(base, 'link'), forbiddenRoot: checkout }), /outside/);
      assert.throws(() => resolveOutputDir({ env: {}, home: '/h', override: join(base, 'link', 'new', 'dir'), forbiddenRoot: checkout }), /outside/);
      assert.equal(resolveOutputDir({ env: {}, home: '/h', override: join(base, 'elsewhere'), forbiddenRoot: checkout }), join(base, 'elsewhere'));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
  it('allows a sibling whose name merely starts with the checkout name', () => {
    assert.equal(resolveOutputDir({ env: {}, home: '/h', override: '/repo-private', forbiddenRoot: '/repo' }), '/repo-private');
  });
});

describe('private-view — selectPrivateRepos and pageName', () => {
  it('keeps only private, unarchived, non-fork repos of the owner, skipping reserved names', () => {
    const raw = [
      { name: 'a', private: true, owner: { login: 'me' } },
      { name: 'b', private: false, owner: { login: 'me' } },
      { name: 'c', private: true, archived: true, owner: { login: 'me' } },
      { name: 'd', private: true, owner: { login: 'other' } },
      { name: 'e', private: true, fork: true },
      { name: 'f', private: true },
      { name: 'Index', private: true },
      { name: 'digest', private: true },
    ];
    const { repos, skipped } = selectPrivateRepos(raw, 'me');
    assert.deepEqual(repos.map(r => r.name), ['a', 'f']);
    assert.equal(skipped, 2);
  });
  it('adds public repos only when asked, with the same exclusions', () => {
    const raw = [
      { name: 'priv', private: true, owner: { login: 'me' } },
      { name: 'pub', private: false, owner: { login: 'me' } },
      { name: 'pub-old', private: false, archived: true, owner: { login: 'me' } },
      { name: 'pub-fork', private: false, fork: true, owner: { login: 'me' } },
      { name: 'theirs', private: false, owner: { login: 'other' } },
    ];
    assert.deepEqual(selectPrivateRepos(raw, 'me').repos.map(r => r.name), ['priv']);
    assert.deepEqual(selectPrivateRepos(raw, 'me', { includePublic: true }).repos.map(r => r.name), ['priv', 'pub']);
  });
  it('rejects names that could escape the output directory', () => {
    assert.equal(pageName('my-repo.js'), 'my-repo.js.html');
    for (const bad of ['..', '.', 'a/b', '../x', 'a\\b', '', 'index', 'digest', 'assets']) assert.throws(() => pageName(bad), /unexpected/);
  });
});

// A fake client: /user/repos answers, every other endpoint 404s, so the
// renderers run over "could not be read" data end to end.
function fakeClient(rawRepos) {
  const seen = [];
  const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });
  return {
    seen,
    async request(path) { seen.push(path); throw notFound(); },
    async paginate(path, opts) {
      seen.push(path);
      if (path === '/user/repos') {
        assert.equal(opts.params.visibility, 'private');
        return rawRepos;
      }
      throw notFound();
    },
    async getFileContent() { return null; },
    async listDir() { return []; },
  };
}

describe('private-view — renderPrivateView', () => {
  it('renders an index, a digest and one page per private repo, and never touches a public one', async () => {
    const raw = [
      { name: 'secret-one', full_name: 'me/secret-one', private: true, visibility: 'private', owner: { login: 'me' }, pushed_at: '2026-12-01T00:00:00Z' },
      { name: 'public-one', full_name: 'me/public-one', private: false, visibility: 'public', owner: { login: 'me' } },
    ];
    const gh = fakeClient(raw);
    const origLog = console.log; const origWarn = console.warn;
    console.log = () => {}; console.warn = () => {};
    let out;
    try { out = await renderPrivateView(gh, 'me', { now: new Date('2026-12-09T00:00:00Z'), sleep: async () => {} }); }
    finally { console.log = origLog; console.warn = origWarn; }
    assert.equal(out.repoCount, 1);
    assert.deepEqual(Object.keys(out.files).sort(), ['digest.html', 'index.html', 'secret-one.html']);
    assert.match(out.files['index.html'], /secret-one/);
    for (const html of Object.values(out.files)) assert.doesNotMatch(html, /public-one/);
    assert.ok(!gh.seen.some(p => p.includes('public-one')), 'no request names the public repo');
    assert.ok(!gh.seen.some(p => p.startsWith('/search/')), 'commits come from participation, not search');
  });
});

describe('private-view — language reads honour the concurrency bound', () => {
  it('never has more than `concurrency` language requests in flight', async () => {
    const raw = Array.from({ length: 12 }, (_, i) => ({ name: `r${i}`, private: true, owner: { login: 'me' } }));
    let inFlight = 0; let peak = 0;
    const gh = {
      async request(path) {
        if (path.endsWith('/languages')) {
          inFlight++; peak = Math.max(peak, inFlight);
          await new Promise(r => setTimeout(r, 5));
          inFlight--;
          return { JavaScript: 1 };
        }
        throw Object.assign(new Error('Not Found'), { status: 404 });
      },
      async paginate(path) { if (path === '/user/repos') return raw; throw Object.assign(new Error('nf'), { status: 404 }); },
      async getFileContent() { return null; },
      async listDir() { return []; },
    };
    const origLog = console.log; const origWarn = console.warn;
    console.log = () => {}; console.warn = () => {};
    try { await renderPrivateView(gh, 'me', { concurrency: 2, sleep: async () => {} }); }
    finally { console.log = origLog; console.warn = origWarn; }
    assert.ok(peak >= 1 && peak <= 2, `peak ${peak}`);
  });
});

describe('private-view — full pages for active repos', () => {
  it('renders the full dashboard for a repo at or above the commit threshold, and the light card below it', async () => {
    const raw = [
      { name: 'busy', private: true, owner: { login: 'me' } },
      { name: 'quiet', private: true, owner: { login: 'me' } },
    ];
    const weeks = n => ({ all: Array(52).fill(0).map((_, i) => (i >= 26 ? n : 0)), owner: Array(52).fill(0) });
    const gh = {
      async request(path) {
        if (path.endsWith('/stats/participation')) return path.includes('/busy/') ? weeks(2) : weeks(0);
        throw Object.assign(new Error('Not Found'), { status: 404 });
      },
      async paginate(path) { if (path === '/user/repos') return raw; return []; },
      async getFileContent() { return null; },
      async listDir() { return []; },
    };
    const origLog = console.log; const origWarn = console.warn;
    console.log = () => {}; console.warn = () => {};
    let out;
    try { out = await renderPrivateView(gh, 'me', { sleep: async () => {} }); }
    finally { console.log = origLog; console.warn = origWarn; }
    assert.doesNotMatch(out.files['busy.html'], /fewer than 10 commits/);
    assert.match(out.files['busy.html'], /<canvas/);
    assert.match(out.files['quiet.html'], /fewer than 10 commits/);
  });
});

describe('private-view — unknown activity is not quiet', () => {
  const noSleep = { sleep: async () => {} };
  it('re-reads participation that was still computing, within a bound', async () => {
    let calls = 0;
    const gh = { async request() { calls++; return calls < 3 ? {} : { all: Array(52).fill(1) }; } };
    assert.equal(await confirmCommits(gh, 'me', 'r', 0, noSleep), 26);
    assert.equal(calls, 3);
  });
  it('returns null, not 0, when activity cannot be read', async () => {
    let calls = 0;
    const gh = { async request() { calls++; return {}; } };
    assert.equal(await confirmCommits(gh, 'me', 'r', undefined, { ...noSleep, attempts: 3 }), null);
    assert.equal(calls, 3);
  });
  it('trusts a known count at or above the threshold without a request', async () => {
    const gh = { async request() { throw new Error('should not be called'); } };
    assert.equal(await confirmCommits(gh, 'me', 'r', 50, noSleep), 50);
  });
  it('gives an unreadable repo the could-not-be-read card, not the quiet one', async () => {
    const raw = [{ name: 'pending', private: true, owner: { login: 'me' } }];
    const gh = {
      async request(path) { if (path.endsWith('/stats/participation')) return {}; throw Object.assign(new Error('nf'), { status: 404 }); },
      async paginate(path) { return path === '/user/repos' ? raw : []; },
      async getFileContent() { return null; },
      async listDir() { return []; },
    };
    const origLog = console.log; const origWarn = console.warn;
    console.log = () => {}; console.warn = () => {};
    let out;
    try { out = await renderPrivateView(gh, 'me', noSleep); }
    finally { console.log = origLog; console.warn = origWarn; }
    assert.doesNotMatch(out.files['pending.html'], /fewer than 10 commits/);
    assert.match(out.files['pending.html'], /could not be read/);
  });
  it('never logs a repo name when a full-page fetch fails', async () => {
    const raw = [{ name: 'secret-name', private: true, owner: { login: 'me' } }];
    const gh = {
      async request(path) {
        if (path.endsWith('/stats/participation')) return { all: Array(52).fill(1), owner: Array(52).fill(0) };
        throw new Error(`rate limited on ${path}`);
      },
      async paginate(path) { if (path === '/user/repos') return raw; throw new Error(`rate limited on ${path}`); },
      async getFileContent() { return null; },
      async listDir() { return []; },
    };
    const lines = [];
    const origLog = console.log; const origWarn = console.warn; const origErr = console.error;
    console.log = (...a) => lines.push(a.join(' ')); console.warn = console.log; console.error = console.log;
    try { await renderPrivateView(gh, 'me', noSleep); }
    finally { console.log = origLog; console.warn = origWarn; console.error = origErr; }
    const own = lines.filter(l => l.startsWith('private-view:'));
    assert.ok(own.length > 0, 'the fallback was logged');
    for (const l of own) assert.doesNotMatch(l, /secret-name/);
  });
});

describe('private-view — no repo is dropped by a cap', () => {
  it('pages the whole listing and fetches details for every selected repo', async () => {
    const raw = Array.from({ length: 95 }, (_, i) => ({ name: `r${i}`, private: i % 2 === 0, owner: { login: 'me' } }));
    const detailReads = new Set();
    let listMax;
    const gh = {
      async request(path) {
        // Only fetchPortfolioDetails reads alerts; participation is also re-read by confirmCommits.
        const m = path.match(/^\/repos\/me\/([^/]+)\/dependabot\/alerts/);
        if (m) { detailReads.add(m[1]); return []; }
        if (path.endsWith('/stats/participation')) return { all: Array(52).fill(0), owner: Array(52).fill(0) };
        throw Object.assign(new Error('nf'), { status: 404 });
      },
      async paginate(path, opts) { if (path === '/user/repos') { listMax = opts.max; return raw; } return []; },
      async getFileContent() { return null; },
      async listDir() { return []; },
    };
    const origLog = console.log; const origWarn = console.warn;
    console.log = () => {}; console.warn = () => {};
    let out;
    try { out = await renderPrivateView(gh, 'me', { includePublic: true, sleep: async () => {} }); }
    finally { console.log = origLog; console.warn = origWarn; }
    assert.equal(listMax, Infinity);
    assert.equal(out.repoCount, 95);
    assert.equal(detailReads.size, 95, 'every repo, past the 40-repo cap, had its details read');
  });
});

describe('private-view — writePrivateView', () => {
  it('writes owner-only files', async () => {
    const base = await mkdtemp(join(tmpdir(), 'pv-'));
    try {
      const dir = join(base, 'out');
      const index = await writePrivateView(dir, { 'index.html': '<p>i</p>', 'a.html': '<p>a</p>' });
      assert.equal(index, join(dir, 'index.html'));
      assert.deepEqual((await readdir(dir)).sort(), ['a.html', 'assets', 'index.html']);
      assert.ok((await readdir(join(dir, 'assets'))).includes('hills-light.svg'), 'dashboard art copied');
      assert.equal((await stat(dir)).mode & 0o777, 0o700);
      assert.equal((await stat(index)).mode & 0o777, 0o600);
      assert.equal(await readFile(index, 'utf8'), '<p>i</p>');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
