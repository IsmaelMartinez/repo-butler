import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHECK_ROUTES, fetchGoldReport, fetchPrivateHealth, goldPlan, isAdvisoryFork, tierCheckNames } from './gold.js';

const now = new Date().toISOString();
const clean = { count: 0, critical: 0, high: 0, medium: 0, low: 0, max_severity: null };
const golden = (over = {}) => ({
  name: 'alpha', ci: 3, license: 'MIT', open_bugs: 0, open_issues: 0, released_at: now, pushed_at: now, commits: 20,
  communityHealth: 100, vulns: clean, codeScanning: null, secretScanning: null, ...over,
});

test('every tier check has a route, and no route is left over', () => {
  assert.deepEqual(tierCheckNames().sort(), Object.keys(CHECK_ROUTES).sort());
});

test('a Gold repo has no steps', () => {
  assert.deepEqual(goldPlan(golden()), { tier: 'gold', provisional: false, steps: [], unread: [] });
});

test('steps name each blocker, silver ones first, with who moves it', () => {
  const plan = goldPlan(golden({ license: 'None', released_at: null, vulns: { ...clean, high: 1, max_severity: 'high' } }));
  assert.equal(plan.tier, 'bronze');
  assert.deepEqual(plan.steps.map(s => [s.check, s.by]), [
    ['Has a license', 'owner'], ['Zero critical/high security findings', 'pr'], ['Release in the last 90 days', 'owner'],
  ]);
});

test('release exemption removes the release step', () => {
  assert.equal(goldPlan(golden({ released_at: null }), { releaseExempt: true }).tier, 'gold');
});

test('a check whose input was not read is unread, never a step', () => {
  const plan = goldPlan(golden({ ci: null, communityHealth: null }));
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.unread.length, 4);
  assert.notEqual(plan.tier, 'gold');
  const scanner = goldPlan(golden({ codeScanning: { unreadable: true } }));
  assert.equal(scanner.provisional, true);
  assert.deepEqual(scanner.steps, []);
  assert.deepEqual(scanner.unread, ['Zero critical/high security findings']);
});

test('advisory forks are recognised, ordinary names are not', () => {
  assert.equal(isAdvisoryFork('alpha-ghsa-2xp8-p559-r942'), true);
  for (const n of ['alpha', 'ghsa-tools', 'alpha-ghsa-notes']) assert.equal(isAdvisoryFork(n), false);
});

const fail = status => { throw Object.assign(new Error('x'), { status }); };
function fakeClient({ repo = {}, dependabot = [], list = [] } = {}) {
  return {
    paginate: async (path) => (path === '/user/repos' ? list : []),
    request: async (path) => {
      if (path === '/repos/me/alpha') return { name: 'alpha', private: true, default_branch: 'main', pushed_at: now, license: { spdx_id: 'MIT' }, ...repo };
      if (path.endsWith('/dependabot/alerts')) return typeof dependabot === 'number' ? fail(dependabot) : dependabot;
      if (path.endsWith('/code-scanning/alerts')) return fail(403);
      if (path.endsWith('/community/profile')) return { health_percentage: 42, files: { readme: {}, license: null } };
      return fail(404);
    },
  };
}
const alert = (n, severity) => ({ number: n, security_vulnerability: { severity, first_patched_version: { identifier: '2.0.0' } }, dependency: { package: { name: 'p', ecosystem: 'npm' }, manifest_path: 'package-lock.json' } });

test('fetchGoldReport lists high alerts and says unread for what it could not read', async () => {
  const r = await fetchGoldReport(fakeClient({ dependabot: [alert(1, 'high'), alert(2, 'medium')] }), 'me', 'alpha');
  assert.equal(r.private, true);
  assert.deepEqual(r.alerts.dependabot.map(a => [a.number, a.patched]), [[1, '2.0.0']]);
  assert.deepEqual(r.alerts.code_scanning, { unread: 403 });
  assert.deepEqual(r.community, { health: 42, missing: ['license'] });
  const failed = await fetchGoldReport(fakeClient({ dependabot: 500 }), 'me', 'alpha');
  assert.deepEqual(failed.alerts.dependabot, { unread: 500 });
  const full = await fetchGoldReport(fakeClient({ dependabot: Array.from({ length: 100 }, (_, i) => alert(i, 'high')) }), 'me', 'alpha');
  assert.deepEqual(full.alerts.dependabot, { unread: 'truncated' });
});

test('fetchGoldReport refuses bad names, archived repos and forks', async () => {
  for (const n of ['../x', 'a/b', '..', '', undefined]) await assert.rejects(fetchGoldReport(fakeClient(), 'me', n), /invalid repo name/);
  await assert.rejects(fetchGoldReport(fakeClient({ repo: { archived: true } }), 'me', 'alpha'), /archived/);
  await assert.rejects(fetchGoldReport(fakeClient({ repo: { fork: true } }), 'me', 'alpha'), /forks/);
});

test('fetchPrivateHealth keeps only live private repos', async () => {
  const base = { private: true, owner: { login: 'me' }, pushed_at: now };
  const list = [{ ...base, name: 'keep' }, { ...base, name: 'pub', private: false }, { ...base, name: 'old', archived: true }, { ...base, name: 'keep-ghsa-2xp8-p559-r942' }];
  assert.deepEqual((await fetchPrivateHealth(fakeClient({ list }), 'me')).map(r => r.name), ['keep']);
});

test('the commands that can name a private repo refuse to run in CI', () => {
  for (const args of [['gold.js', 'alpha'], ['herdr.js', 'private']]) {
    const script = fileURLToPath(new URL(`../scripts/${args[0]}`, import.meta.url));
    const r = spawnSync(process.execPath, [script, args[1]], { encoding: 'utf8', env: { ...process.env, CI: 'true', GITHUB_TOKEN: 'unused' } });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /refuses to run with CI/);
  }
});

// `json`, tokens, status and watch feed prompts and notifications (ADR-018).
test('only the private command reads private repos', () => {
  const src = readFileSync(new URL('../scripts/herdr.js', import.meta.url), 'utf8');
  assert.equal(src.split('fetchPrivateHealth(').length - 1, 1);
  assert.equal(src.split('privateSnapshot(').length - 1, 2, 'the definition and the one command that calls it');
});
