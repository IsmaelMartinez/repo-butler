import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

describe('monitor module', () => {
  it('exports monitor, loadCursor, saveCursor', async () => {
    const mod = await import('./monitor.js');
    assert.equal(typeof mod.monitor, 'function');
    assert.equal(typeof mod.loadCursor, 'function');
    assert.equal(typeof mod.saveCursor, 'function');
  });

  it('exports EVENT_TYPES constants', async () => {
    const { EVENT_TYPES } = await import('./monitor.js');
    assert.equal(EVENT_TYPES.NEW_ISSUE, 'new_issue');
    assert.equal(EVENT_TYPES.NEW_PR, 'new_pr');
    assert.equal(EVENT_TYPES.SECURITY_ALERT, 'security_alert');
    assert.equal(EVENT_TYPES.CI_FAILURE, 'ci_failure');
    assert.equal(EVENT_TYPES.STALE_ISSUE, 'stale_issue');
    assert.equal(EVENT_TYPES.RELEASE, 'release');
  });
});

describe('detectSecurityAlerts (via monitor)', () => {
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  function mockResponse(body) {
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => body,
    };
  }
  // An HTTP error response, so the real client builds the error (message AND
  // numeric err.status) rather than the test inventing one.
  function errorResponse(status, text) {
    return { ok: false, status, headers: new Map(), text: async () => text, json: async () => ({}) };
  }
  function failingResponse() {
    return {
      ok: false,
      status: 404,
      headers: new Map(),
      text: async () => 'Not Found',
      json: async () => ({}),
    };
  }

  it('SCANNERS table covers dependabot, code_scanning, and secret_scanning', async () => {
    const { SCANNERS } = await import('./monitor.js');
    const sources = SCANNERS.map(s => s.source).sort();
    assert.deepEqual(sources, ['code_scanning', 'dependabot', 'secret_scanning']);
    // Each entry must declare the four fields the loop relies on.
    for (const s of SCANNERS) {
      assert.equal(typeof s.source, 'string');
      assert.equal(typeof s.path, 'string');
      assert.equal(typeof s.knownField, 'string');
      assert.equal(typeof s.buildEvent, 'function');
    }
  });

  it('emits an event per scanner success path with the right source/severity/title', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/dependabot/alerts')) {
        return mockResponse([{
          number: 1,
          security_vulnerability: { severity: 'high' },
          security_advisory: { summary: 'CVE-2026-0001' },
          dependency: { package: { name: 'left-pad' } },
          html_url: 'https://example/da/1',
          created_at: '2026-04-28T00:00:00Z',
        }]);
      }
      if (u.includes('/code-scanning/alerts')) {
        return mockResponse([{
          number: 2,
          rule: { security_severity_level: 'medium', description: 'SQL injection', id: 'js/sql-injection' },
          html_url: 'https://example/cs/2',
          created_at: '2026-04-28T00:00:00Z',
        }]);
      }
      if (u.includes('/secret-scanning/alerts')) {
        return mockResponse([{
          number: 3,
          secret_type_display_name: 'AWS Access Key',
          secret_type: 'aws_access_key_id',
          html_url: 'https://example/ss/3',
          created_at: '2026-04-28T00:00:00Z',
        }]);
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { monitor } = await import('./monitor.js');
    const result = await monitor({
      owner: 'alice', repo: 'repo', token: 'fake',
      store: { readJSON: async () => null, writeJSON: async () => {} },
    });

    const security = result.events.filter(e => e.type === 'security_alert');
    assert.equal(security.length, 3);

    const da = security.find(e => e.source === 'dependabot');
    assert.equal(da.severity, 'high');
    assert.equal(da.title, 'Dependabot: CVE-2026-0001');
    assert.equal(da.package, 'left-pad');
    assert.equal(da.number, 1);

    const cs = security.find(e => e.source === 'code_scanning');
    assert.equal(cs.severity, 'medium');
    assert.equal(cs.title, 'Code scanning: SQL injection');
    assert.equal(cs.rule, 'js/sql-injection');

    const ss = security.find(e => e.source === 'secret_scanning');
    assert.equal(ss.severity, 'critical');
    assert.equal(ss.title, 'Secret exposed: AWS Access Key');
  });

  it('skips alerts whose number is in the known-set for that scanner', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/dependabot/alerts')) {
        return mockResponse([
          { number: 1, security_vulnerability: { severity: 'high' }, html_url: 'x', created_at: 'x' },
          { number: 2, security_vulnerability: { severity: 'low' }, html_url: 'x', created_at: 'x' },
        ]);
      }
      // Make the other scanners return nothing so they don't pollute the result.
      if (u.includes('/code-scanning/alerts') || u.includes('/secret-scanning/alerts')) {
        return failingResponse();
      }
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { monitor } = await import('./monitor.js');
    const result = await monitor({
      owner: 'alice', repo: 'repo', token: 'fake',
      store: {
        readJSON: async () => ({
          timestamp: '2026-04-27T00:00:00Z',
          known_dependabot_alerts: [1],
        }),
        writeJSON: async () => {},
      },
    });

    const security = result.events.filter(e => e.type === 'security_alert');
    assert.equal(security.length, 1);
    assert.equal(security[0].number, 2);
  });

  it('logs a "not available" note for 403/404 scanner errors with humanised labels', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      // A 403/404 status routes detectSecurityAlerts to console.log
      // (informational, not a real failure).
      if (u.includes('/dependabot/alerts')) return errorResponse(403, 'Forbidden');
      if (u.includes('/code-scanning/alerts')) return errorResponse(404, 'Not Found');
      if (u.includes('/secret-scanning/alerts')) return errorResponse(403, 'token lacks scope');
      throw new Error(`Unexpected URL: ${u}`);
    });

    const logs = [];
    const logSpy = mock.method(console, 'log', (msg) => { logs.push(String(msg)); });

    try {
      const { monitor } = await import('./monitor.js');
      await monitor({
        owner: 'alice', repo: 'repo', token: 'fake',
        store: { readJSON: async () => null, writeJSON: async () => {} },
      });
    } finally {
      logSpy.mock.restore();
    }

    // Labels are humanised: dependabot → Dependabot, code_scanning → Code scanning, etc.
    const findNote = (label) => logs.find(l =>
      l.includes(`Note: ${label} alerts not available for alice/repo`)
    );

    assert.ok(findNote('Dependabot'), 'expected a Dependabot not-available note');
    assert.ok(findNote('Code scanning'), 'expected a Code scanning not-available note');
    assert.ok(findNote('Secret scanning'), 'expected a Secret scanning not-available note');
    assert.ok(findNote('Dependabot').includes(': 403 Forbidden'), 'note should include the original error');
  });

  it('logs a warning (not a Note) for non-403/404 scanner failures', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      // The body mentions 403 and 404 on purpose: only err.status classifies (#438).
      if (u.includes('/dependabot/alerts')) return errorResponse(500, 'upstream said: 404 / 403');
      if (u.includes('/code-scanning/alerts')) return mockResponse([]);
      if (u.includes('/secret-scanning/alerts')) return mockResponse([]);
      throw new Error(`Unexpected URL: ${u}`);
    });

    const warns = [];
    const logs = [];
    const warnSpy = mock.method(console, 'warn', (msg) => { warns.push(String(msg)); });
    const logSpy = mock.method(console, 'log', (msg) => { logs.push(String(msg)); });

    try {
      const { monitor } = await import('./monitor.js');
      await monitor({
        owner: 'alice', repo: 'repo', token: 'fake',
        store: { readJSON: async () => null, writeJSON: async () => {} },
      });
    } finally {
      warnSpy.mock.restore();
      logSpy.mock.restore();
    }

    const realFailure = warns.find(l => l.includes('Monitor: failed to detect Dependabot alerts'));
    assert.ok(realFailure, 'expected a console.warn for the 500 error');
    assert.ok(realFailure.includes('500'), 'warning should include the error message');
    // Real failures must NOT be silently labelled "not available".
    assert.ok(!logs.some(l => l.includes('Dependabot alerts not available')),
      '500 must not be classified as not-available');
  });

  it('swallows scanner errors and continues with the remaining scanners', async () => {
    globalThis.fetch = mock.fn(async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/dependabot/alerts')) return failingResponse();
      if (u.includes('/code-scanning/alerts')) {
        return mockResponse([{
          number: 9, rule: { security_severity_level: 'high', description: 'XSS', id: 'js/xss' },
          html_url: 'x', created_at: 'x',
        }]);
      }
      if (u.includes('/secret-scanning/alerts')) return failingResponse();
      throw new Error(`Unexpected URL: ${u}`);
    });

    const { monitor } = await import('./monitor.js');
    const result = await monitor({
      owner: 'alice', repo: 'repo', token: 'fake',
      store: { readJSON: async () => null, writeJSON: async () => {} },
    });

    const security = result.events.filter(e => e.type === 'security_alert');
    assert.equal(security.length, 1);
    assert.equal(security[0].source, 'code_scanning');
  });
});

describe('cursor persistence', () => {
  it('round-trips through a store with readJSON/writeJSON', async () => {
    const { loadCursor, saveCursor } = await import('./monitor.js');
    const persisted = {};
    const store = {
      readJSON: async (path) => persisted[path] ?? null,
      writeJSON: async (path, value) => { persisted[path] = value; },
    };

    assert.equal(await loadCursor(store), null, 'first run has no cursor');

    const cursor = {
      timestamp: '2026-04-28T07:00:00Z',
      repository: 'owner/repo',
      known_issue_numbers: [1, 2, 3],
      known_pr_numbers: [10],
      known_dependabot_alerts: [],
      known_code_scanning_alerts: [],
      known_secret_scanning_alerts: [],
      known_release_tags: ['v1.0.0'],
      last_event_count: 4,
    };
    await saveCursor(store, cursor);
    assert.deepEqual(await loadCursor(store), cursor, 'round-trip preserves cursor shape');
  });

  it('returns null when store lacks readJSON', async () => {
    const { loadCursor } = await import('./monitor.js');
    assert.equal(await loadCursor(null), null);
    assert.equal(await loadCursor({}), null);
  });

  it('saveCursor no-ops when store lacks writeJSON', async () => {
    const { saveCursor } = await import('./monitor.js');
    await saveCursor(null, { timestamp: 'x' });
    await saveCursor({}, { timestamp: 'x' });
  });
});

describe('cursor across runs', () => {
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const json = (body) => ({ ok: true, status: 200, headers: new Map(), json: async () => body });
  const release = (tag) => ({ tag_name: tag, name: tag, published_at: '2026-01-01T00:00:00Z' });
  const alert = (number) => ({ number, html_url: 'x', created_at: '2026-01-01T00:00:00Z' });

  function fakeGitHub() {
    const fresh = new Date(Date.now() - 60 * 1000).toISOString();
    const item = (number, created_at) => ({ number, title: `item ${number}`, labels: [], created_at });
    const data = {
      // #1 is old but recently updated, which is why `since` returns it.
      '/issues': [item(1, '2026-01-01T00:00:00Z'), item(2, fresh)],
      '/pulls': [item(3, fresh)],
      '/releases': ['v4', 'v3', 'v2', 'v1'].map(release),
      '/dependabot/alerts': [alert(5)],
      '/code-scanning/alerts': [alert(6)],
      '/secret-scanning/alerts': [alert(7)],
    };
    const failing = new Set();
    globalThis.fetch = mock.fn(async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/actions/runs')) return json({ workflow_runs: [] });
      const key = Object.keys(data).find(k => pathname.endsWith(k));
      if (failing.has(key)) return { ok: false, status: 404, headers: new Map(), text: async () => 'Not Found' };
      if (!Array.isArray(data[key])) return json(data[key]);
      const size = Number(searchParams.get('per_page'));
      const start = (Number(searchParams.get('page') ?? 1) - 1) * size;
      return json(data[key].slice(start, start + size));
    });
    return { data, failing };
  }

  function harness(cursor = null) {
    const saved = { cursor };
    const store = {
      readJSON: async () => structuredClone(saved.cursor),
      writeJSON: async (_path, value) => { saved.cursor = value; },
    };
    const run = async () => {
      const { runMonitor } = await import('./monitor.js');
      // runMonitor is what saves the cursor, and only with a usable model.
      const provider = { generate: async () => '' };
      const { events } = await runMonitor({ owner: 'acme', repo: 'widget', token: 'fake', store, provider });
      return events.map(e => e.tag ?? e.number).sort();
    };
    return { saved, run };
  }

  it('reports nothing new after the first run against an unchanged repo', async () => {
    fakeGitHub();
    const { run } = harness();
    assert.deepEqual(await run(), [2, 3, 5, 6, 7, 'v1', 'v2', 'v3', 'v4']);
    for (let i = 0; i < 3; i++) assert.deepEqual(await run(), []);
  });

  it('keeps each list when its listing fails, so nothing is reported again', async () => {
    const { data, failing } = fakeGitHub();
    const { saved, run } = harness();
    await run();
    const before = saved.cursor;

    for (const key of Object.keys(data)) failing.add(key);
    assert.deepEqual(await run(), []);
    for (const field of Object.keys(before).filter(k => k.startsWith('known_'))) {
      assert.deepEqual(saved.cursor[field], before[field], field);
    }

    failing.clear();
    assert.deepEqual(await run(), []);
  });

  it('reports an issue and a PR opened while their listings were failing', async () => {
    const { data, failing } = fakeGitHub();
    const ago = (minutes) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
    const { run } = harness({ timestamp: ago(60) });
    data['/issues'] = [];
    data['/pulls'] = [];
    failing.add('/issues').add('/pulls');
    await run();
    await run();
    failing.clear();
    data['/issues'] = [{ number: 9, title: 'x', labels: [{ name: 'security' }], created_at: ago(30) }];
    data['/pulls'] = [{ number: 10, title: 'y', labels: [], created_at: ago(30) }];
    assert.deepEqual(await run(), [10, 9]);
  });

  it('reports every issue and PR opened since the last read, past one page', async () => {
    const { data } = fakeGitHub();
    const { run } = harness({ timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
    const created_at = new Date(Date.now() - 60 * 1000).toISOString();
    const items = (from) => Array.from({ length: 120 }, (_, i) =>
      ({ number: from + i, title: 'x', labels: [], created_at }));
    data['/issues'] = items(1000);
    data['/pulls'] = items(2000);
    const numbers = (await run()).filter(n => n >= 1000);
    assert.equal(numbers.length, 240);
  });

  it('does not forget an alert pushed off a full page', async () => {
    const { data } = fakeGitHub();
    const { run } = harness();
    const full = Array.from({ length: 100 }, (_, i) => alert(200 - i));
    data['/dependabot/alerts'] = full;
    await run();
    data['/dependabot/alerts'] = [alert(201), ...full];
    assert.deepEqual(await run(), [201]);
    data['/dependabot/alerts'] = full;
    assert.deepEqual(await run(), []);
  });

  it('keeps an alert list when the response is not a list', async () => {
    const { data } = fakeGitHub();
    const { saved, run } = harness();
    await run();
    data['/dependabot/alerts'] = { message: 'odd' };
    await run();
    assert.deepEqual(saved.cursor.known_dependabot_alerts, [5]);
  });

  it('reports a reopened alert again', async () => {
    const { data } = fakeGitHub();
    const { run } = harness();
    await run();
    data['/dependabot/alerts'] = [];
    await run();
    data['/dependabot/alerts'] = [alert(5)];
    assert.deepEqual(await run(), [5]);
  });

  it('settles after one run from a cursor that held only that run\'s new items', async () => {
    fakeGitHub();
    const { run } = harness({ timestamp: new Date().toISOString(), known_release_tags: ['v4', 'v2'] });
    assert.deepEqual(await run(), [5, 6, 7, 'v1', 'v3']);
    assert.deepEqual(await run(), []);
  });

  it('bounds the remembered lists, dropping the longest-remembered first', async () => {
    fakeGitHub();
    const old = Array.from({ length: 1500 }, (_, i) => `old-${i}`);
    const { saved, run } = harness({ timestamp: new Date().toISOString(), known_release_tags: old });
    await run();
    const tags = saved.cursor.known_release_tags;
    assert.equal(tags.length, 1000);
    assert.deepEqual(tags.slice(0, 5), ['v4', 'v3', 'v2', 'v1', 'old-0']);
  });
});
