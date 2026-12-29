import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { summariseAlerts, buildPrivateFindings, runPrivateWatch } from './private-watch.js';

describe('summariseAlerts', () => {
  const sev = a => a.severity;
  const name = a => a.pkg;

  it('counts by severity and collects sorted unique package names', () => {
    const s = summariseAlerts([
      { severity: 'high', pkg: 'pillow' },
      { severity: 'high', pkg: 'pillow' },
      { severity: 'medium', pkg: 'setuptools' },
    ], sev, name);

    assert.equal(s.total, 3);
    assert.deepEqual(s.bySeverity, { high: 2, medium: 1 });
    assert.deepEqual(s.packages, ['pillow', 'setuptools']);
  });

  it('lower-cases severities so GitHub casing variance cannot split a bucket', () => {
    const s = summariseAlerts([{ severity: 'HIGH' }, { severity: 'high' }], sev);
    assert.deepEqual(s.bySeverity, { high: 2 });
  });

  it('buckets a missing severity as unknown rather than dropping the alert', () => {
    const s = summariseAlerts([{ pkg: 'x' }], sev, name);
    assert.equal(s.total, 1);
    assert.deepEqual(s.bySeverity, { unknown: 1 });
  });

  it('returns an empty summary for non-array input', () => {
    for (const input of [null, undefined, {}, 'nope']) {
      assert.deepEqual(summariseAlerts(input, sev), { total: 0, bySeverity: {}, packages: [] });
    }
  });
});

describe('buildPrivateFindings', () => {
  const s = (bySeverity, packages = [], total = null) => ({
    total: total ?? Object.values(bySeverity).reduce((a, b) => a + b, 0),
    bySeverity,
    packages,
  });

  it('reports dependabot criticals and highs with the affected packages', () => {
    const f = buildPrivateFindings('secret-repo', {
      dependabot: s({ high: 16, medium: 4 }, ['gitpython', 'pillow']),
      codeScanning: null,
      secretScanning: null,
    });

    assert.equal(f.length, 1);
    assert.equal(f[0].type, 'open-vulnerability');
    assert.equal(f[0].repo, 'secret-repo');
    assert.equal(f[0].source, 'dependabot');
    assert.equal(f[0].severity, 'high');
    assert.equal(f[0].private, true, 'must be tagged private for the notifier');
    assert.match(f[0].detail, /16 high/);
    assert.match(f[0].detail, /gitpython, pillow/);
  });

  it('escalates severity to critical when any critical is present', () => {
    const f = buildPrivateFindings('r', {
      dependabot: s({ critical: 1, high: 2 }), codeScanning: null, secretScanning: null,
    });
    assert.equal(f[0].severity, 'critical');
    assert.match(f[0].detail, /1 critical, 2 high/);
  });

  it('stays silent on medium and low only — acute findings only', () => {
    const f = buildPrivateFindings('r', {
      dependabot: s({ medium: 9, low: 30 }), codeScanning: null, secretScanning: null,
    });
    assert.deepEqual(f, [], 'medium/low alone must not open a tracking issue');
  });

  it('treats any secret-scanning hit as critical regardless of count', () => {
    const f = buildPrivateFindings('r', {
      dependabot: null, codeScanning: null, secretScanning: { total: 1, bySeverity: {}, packages: [] },
    });
    assert.equal(f.length, 1);
    assert.equal(f[0].source, 'secret-scanning');
    assert.equal(f[0].severity, 'critical');
  });

  it('reports dependabot and code-scanning as separate findings', () => {
    const f = buildPrivateFindings('r', {
      dependabot: s({ high: 1 }),
      codeScanning: s({ critical: 2 }, ['js/sql-injection']),
      secretScanning: null,
    });
    assert.deepEqual(f.map(x => x.source), ['dependabot', 'code-scanning']);
  });

  it('returns nothing for a clean repo, and for one whose scanners are unreadable', () => {
    assert.deepEqual(buildPrivateFindings('r', {
      dependabot: s({}), codeScanning: s({}), secretScanning: { total: 0 },
    }), []);
    assert.deepEqual(buildPrivateFindings('r', {
      dependabot: null, codeScanning: null, secretScanning: null,
    }), []);
  });

  it('truncates a long package list rather than emitting an unbounded body', () => {
    const packages = Array.from({ length: 20 }, (_, i) => `pkg-${String(i).padStart(2, '0')}`);
    const f = buildPrivateFindings('r', {
      dependabot: s({ high: 20 }, packages), codeScanning: null, secretScanning: null,
    });
    assert.match(f[0].detail, /\+8 more/);
  });
});

describe('runPrivateWatch', () => {
  let logs;
  let originalLog;

  beforeEach(() => {
    logs = [];
    originalLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
  });
  afterEach(() => { console.log = originalLog; });

  const ctx = (privateRepos, extra = {}) => ({
    owner: 'alice',
    token: 'fake',
    dryRun: true,
    portfolio: { repos: [{ name: 'public-repo' }], privateRepos },
    ...extra,
  });

  it('is a no-op with no private repos and makes no API calls', async () => {
    globalThis.fetch = mock.fn(async () => { throw new Error('should not be called'); });
    const result = await runPrivateWatch(ctx([]));
    assert.deepEqual(result, { repos: 0, withFindings: 0, notified: 0, closed: 0, unreadable: 0 });
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  });

  it('tolerates a portfolio with no privateRepos field at all', async () => {
    const result = await runPrivateWatch({ owner: 'a', token: 't', portfolio: { repos: [] } });
    assert.equal(result.repos, 0);
  });

  // The canary guard. Actions logs on this public repo are world-readable, so a
  // private repo name appearing in ANY log line is a disclosure. Asserting on
  // captured stdout catches a future `console.log` that interpolates a name,
  // which no amount of reading the diff reliably would.
  it('never writes a private repo name to any log line', async () => {
    const CANARY = 'ZZLEAKCANARYZZ';
    globalThis.fetch = mock.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => ([
        { security_advisory: { severity: 'high' }, dependency: { package: { name: 'pillow' } } },
      ]),
    }));

    await runPrivateWatch(ctx([{ name: CANARY }]));

    const all = logs.join('\n');
    assert.ok(logs.length > 0, 'expected at least one log line, or this guard proves nothing');
    assert.ok(!all.includes(CANARY), `private repo name leaked into logs:\n${all}`);
  });

  it('still logs no name when every scanner errors', async () => {
    const CANARY = 'ZZLEAKCANARYZZ';
    globalThis.fetch = mock.fn(async () => ({
      ok: false, status: 403, headers: new Map(),
      // GitHub error bodies echo the path back — the redacting client must drop it.
      text: async () => `{"message":"Must have admin rights to /repos/alice/${CANARY}/dependabot/alerts"}`,
      json: async () => ({}),
    }));

    const result = await runPrivateWatch(ctx([{ name: CANARY }]));

    assert.equal(result.unreadable, 1, 'all-null scanners must count as unreadable, not clean');
    assert.ok(!logs.join('\n').includes(CANARY), 'private repo name leaked via an error path');
  });

  it('counts a repo with acute findings and reports it as notified in dry run', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      const body = u.includes('dependabot')
        ? [{ security_advisory: { severity: 'critical' }, dependency: { package: { name: 'pillow' } } }]
        : [];
      return { ok: true, status: 200, headers: new Map(), json: async () => body };
    });

    const result = await runPrivateWatch(ctx([{ name: 'priv' }]));

    assert.equal(result.repos, 1);
    assert.equal(result.withFindings, 1);
    assert.equal(result.notified, 1, 'dry run reports what it would notify');
    assert.match(logs.join('\n'), /1 private repo\(s\) checked, 1 with acute findings/);
  });

  it('reports zero findings for a clean private repo', async () => {
    globalThis.fetch = mock.fn(async () => ({
      ok: true, status: 200, headers: new Map(), json: async () => [],
    }));

    const result = await runPrivateWatch(ctx([{ name: 'priv' }]));

    assert.equal(result.withFindings, 0);
    assert.equal(result.unreadable, 0, 'an empty array is readable-and-clean, not unreadable');
  });

  // Live-mode close path. The tracking issue exists; the only question is
  // whether this run read enough to call the repo clean. `unread` lists the
  // alert endpoints that answer 404 (feature off / no scope → fetcher null).
  const liveCloseFetch = (unread) => {
    const calls = [];
    const fn = mock.fn(async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: opts.method || 'GET' });
      if (unread.some(e => u.includes(`/${e}/alerts`))) {
        return { ok: false, status: 404, headers: new Map(), text: async () => '{}', json: async () => ({}) };
      }
      const body = u.includes('/issues?') || u.endsWith('/issues')
        ? [{ number: 7, title: 'Repo Butler: open governance findings' }]
        : [];
      return { ok: true, status: 200, headers: new Map(), json: async () => body };
    });
    return { fn, calls };
  };
  const patchCount = calls => calls.filter(c => c.method === 'PATCH').length;

  it('closes the tracking issue of a fully-read repo with no findings', async () => {
    const { fn, calls } = liveCloseFetch([]);
    globalThis.fetch = fn;

    const result = await runPrivateWatch(ctx([{ name: 'fake-private-a' }], { dryRun: false }));

    assert.equal(result.closed, 1);
    assert.equal(patchCount(calls), 1);
    assert.equal(warnings().length, 0);
  });

  it('does not close the tracking issue of a repo it could not read', async () => {
    const { fn, calls } = liveCloseFetch(['dependabot', 'code-scanning', 'secret-scanning']);
    globalThis.fetch = fn;

    const result = await runPrivateWatch(ctx([{ name: 'fake-private-a' }], { dryRun: false }));

    assert.equal(result.unreadable, 1);
    assert.equal(result.closed, 0);
    assert.equal(patchCount(calls), 0, 'an unread repo is unknown, not clean');
  });

  it('does not close the tracking issue of a partially read repo', async () => {
    // The unread source is exactly where the alert that opened the issue may be.
    const { fn, calls } = liveCloseFetch(['dependabot']);
    globalThis.fetch = fn;

    const result = await runPrivateWatch(ctx([{ name: 'fake-private-a' }], { dryRun: false }));

    assert.equal(result.unreadable, 0, 'partial is not counted as unreadable');
    assert.equal(result.closed, 0);
    assert.equal(patchCount(calls), 0, 'a partially read repo is not clean');
  });

  // Alerts do not run on archived repos, so reading one only ever yields an
  // "unreadable" count that looks like a permissions fault. Forks are skipped
  // to match the public lane (governance-repos.js eligibleRepos).
  it('skips archived and forked private repos without reading their alerts', async () => {
    const calls = [];
    globalThis.fetch = mock.fn(async (url) => {
      calls.push(String(url));
      return { ok: false, status: 404, headers: new Map(), text: async () => '{}', json: async () => ({}) };
    });

    const result = await runPrivateWatch(ctx([
      { name: 'fake-private-active' },
      { name: 'fake-private-archived', archived: true },
      { name: 'fake-private-fork', fork: true },
    ]));

    assert.equal(calls.filter(u => u.includes('fake-private-archived') || u.includes('fake-private-fork')).length, 0,
      'no API call may be made for an archived or forked repo');
    assert.equal(result.repos, 1, 'only the active repo is checked');
    assert.equal(result.unreadable, 1, 'only the active repo can be unreadable');
    const all = logs.join('\n');
    assert.match(all, /1 private repo\(s\) checked, 0 with acute findings, 1 unreadable, 2 archived or forked skipped\./);
    assert.ok(!/fake-private/.test(all), `private repo name leaked into logs:\n${all}`);
  });

  it('leaves an archived repo\'s tracking issue alone in live mode', async () => {
    // The repo is read-only once archived, so a close attempt could only fail.
    const { fn, calls } = liveCloseFetch([]);
    globalThis.fetch = fn;

    const result = await runPrivateWatch(ctx([{ name: 'fake-private-archived', archived: true }], { dryRun: false }));

    assert.equal(calls.length, 0, 'no read or write for an archived repo');
    assert.equal(result.closed, 0);
    assert.match(logs.join('\n'), /0 private repo\(s\) checked, 0 with acute findings, 1 archived or forked skipped\./);
  });

  const warnings = () => logs.filter(l => l.startsWith('::warning::'));

  // A scanner GitHub says is switched off does not apply; anything else that
  // fails is unread. `answers` maps an alert source to its [status, message].
  const scannerFetch = (answers) => {
    const { fn, calls } = liveCloseFetch([]);
    const withAnswers = mock.fn(async (url, opts) => {
      const source = Object.keys(answers).find(e => String(url).includes(`/${e}/alerts`));
      if (!source) return fn(url, opts);
      const [status, message] = answers[source];
      const body = status === 200 ? message : { message };
      return { ok: status === 200, status, headers: new Map(), text: async () => JSON.stringify(body), json: async () => body };
    });
    return { fn: withAnswers, calls };
  };
  const CODE_OFF = [403, 'Code scanning is not enabled for this repository. Please enable code scanning in the repository settings.'];
  const SECRET_OFF = [404, 'Secret scanning is disabled on this repository.'];
  const watch = async (answers) => {
    const { fn, calls } = scannerFetch(answers);
    globalThis.fetch = fn;
    const result = await runPrivateWatch(ctx([{ name: 'fake-private-a' }], { dryRun: false }));
    return { result, patches: patchCount(calls) };
  };

  it('closes the issue when the only unanswering scanners are switched off', async () => {
    const { result, patches } = await watch({ 'code-scanning': CODE_OFF, 'secret-scanning': SECRET_OFF });
    assert.equal(result.closed, 1);
    assert.equal(patches, 1);
  });

  it('keeps the issue open on any other 403 or 404 from a scanner', async () => {
    for (const answers of [
      { dependabot: [403, 'Dependabot alerts are disabled for this repository.'] },
      { 'code-scanning': [403, 'Resource not accessible by integration'] },
      { 'code-scanning': [404, 'Not Found'] },
      { 'code-scanning': [404, CODE_OFF[1]] },
      { 'secret-scanning': [404, 'Not Found'] },
      { 'secret-scanning': [403, SECRET_OFF[1]] },
      { 'code-scanning': [500, CODE_OFF[1]] },
      { 'code-scanning': [403, {}] }, // a message that is no text
      { 'code-scanning': [403, [CODE_OFF[1]]] },
    ]) {
      const { result, patches } = await watch(answers);
      assert.equal(result.closed, 0, JSON.stringify(answers));
      assert.equal(patches, 0, JSON.stringify(answers));
    }
    assert.match(logs.join('\n'), /1 partly read/);
  });

  it('counts a repo with nothing read as unreadable, though two scanners are off', async () => {
    const { result, patches } = await watch({
      dependabot: [403, 'Resource not accessible by integration'],
      'code-scanning': CODE_OFF,
      'secret-scanning': SECRET_OFF,
    });
    assert.equal(result.unreadable, 1);
    assert.equal(patches, 0);
  });

  it('does not close on a body that is not a list, or on a full page of alerts', async () => {
    const fullPage = Array.from({ length: 100 }, () => ({ security_advisory: { severity: 'low' } }));
    for (const body of [{}, fullPage]) {
      const { result, patches } = await watch({ dependabot: [200, body] });
      assert.equal(result.closed, 0);
      assert.equal(patches, 0);
    }
  });

  // The App may read issues but not write them (#428).
  const refusingWrites = (readFetch, status = 403) => mock.fn(async (url, opts = {}) => {
    if (!opts.method || opts.method === 'GET') return readFetch(url, opts);
    const body = { message: 'Resource not accessible by integration' };
    return { ok: false, status, headers: new Map(), text: async () => JSON.stringify(body), json: async () => body };
  });

  it('warns on the run summary, naming no repo, when closing is refused', async () => {
    globalThis.fetch = refusingWrites(liveCloseFetch([]).fn);

    const result = await runPrivateWatch(ctx([{ name: 'fake-private-a' }], { dryRun: false }));

    assert.equal(result.closed, 0);
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0], /refused \(403\) tracking-issue delivery on 1 private repo/);
    assert.ok(!logs.join('\n').includes('fake-private'));
  });

  it('warns on the run summary, naming no repo, when delivering findings is refused', async () => {
    const { fn } = scannerFetch({ dependabot: [200, [{ security_advisory: { severity: 'high' } }]] });
    globalThis.fetch = refusingWrites(fn);

    const result = await runPrivateWatch(ctx([{ name: 'fake-private-a' }], { dryRun: false }));

    assert.equal(result.notified, 0);
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0], /on 1 private repo/);
    assert.ok(!logs.join('\n').includes('fake-private'));
  });

  it('raises no permission warning when a write fails for another reason', async () => {
    const acute = scannerFetch({ dependabot: [200, [{ security_advisory: { severity: 'high' } }]] });
    for (const { fn } of [acute, liveCloseFetch([])]) {
      globalThis.fetch = refusingWrites(fn, 500);

      const result = await runPrivateWatch(ctx([{ name: 'fake-private-a' }], { dryRun: false }));

      assert.equal(result.notified + result.closed, 0);
      assert.equal(warnings().length, 0);
    }
  });

  it('writes nothing when dryRun is true', async () => {
    const calls = [];
    globalThis.fetch = mock.fn(async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET' });
      return { ok: true, status: 200, headers: new Map(), json: async () => ([
        { security_advisory: { severity: 'high' }, dependency: { package: { name: 'p' } } },
      ]) };
    });

    await runPrivateWatch(ctx([{ name: 'priv' }], { dryRun: true }));

    assert.equal(calls.filter(c => c.method === 'POST' || c.method === 'PATCH').length, 0);
  });
});
