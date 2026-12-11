import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  alertState, healthToken, newAlerts, notificationFor, painter, parseAnalysis, planLayout, renderGaps,
  renderMatrix, renderMonitor, renderRepo, sparkline, statusLine, validateHerdrConfig, visibleLength, TOKEN_MAX,
} from './herdr.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const plain = painter(false);

const repo = (over = {}) => ({
  name: 'alpha', tier: 'gold', tier_provisional: false, open_issues: 0, open_bugs: 0, ciPassRate: 0.95,
  vulns: { critical: 0, high: 0 }, codeScanning: { critical: 0, high: 0 }, secretScanning: { count: 0 }, commits_6mo: 10, ...over,
});

test('healthToken shows only what is wrong beyond the tier', () => {
  assert.equal(healthToken(repo()), 'gold');
  assert.equal(healthToken(repo({ open_issues: 22, open_bugs: 8, ciPassRate: 0.88 })), 'gold · 22 iss · 8 bug · ci 88%');
  assert.equal(healthToken(repo({ tier: 'silver', codeScanning: { high: 2 } })), 'silver · 2 high');
  assert.equal(healthToken(repo({ tier_provisional: true })), 'gold?');
  assert.ok(healthToken(repo({ tier: 'x'.repeat(200) })).length <= TOKEN_MAX);
});

test('statusLine counts tiers, findings and data age', () => {
  const p = { repos: [repo(), repo({ name: 'b', tier: 'silver', open_issues: 3, codeScanning: { high: 2 } })], staleness: { data_age_hours: 9 } };
  assert.equal(statusLine(p), '1 gold · 1 silver · 2 high · 3 iss · data 9h');
  assert.equal(statusLine(p, { short: true }), '1g 1s · ▲2');
  assert.equal(statusLine({ ...p, staleness: { data_age_hours: 30 } }, { short: true }), '1g 1s · ▲2 · data 30h');
  assert.equal(statusLine({ repos: [] }), '');
});

test('painter off writes no escapes; visibleLength ignores them', () => {
  assert.equal(plain.red('x'), 'x');
  assert.equal(visibleLength(painter(true).red('abc')), 3);
});

test('sparkline scales to the range and tolerates gaps', () => {
  assert.equal(sparkline([1, 2, 3]), '▁▅█');
  assert.equal(sparkline([5, 5]), '▄▄');
  assert.equal(sparkline([1, null, 3]), '▁ █');
  assert.equal(sparkline([]), '');
});

test('renderMatrix lists every repo, busiest first', () => {
  const out = renderMatrix({ week: '2026-W50', repos: [repo({ name: 'quiet', commits_6mo: 1 }), repo({ name: 'busy', commits_6mo: 99, open_bugs: 4 })] }, plain);
  assert.ok(out.indexOf('busy') < out.indexOf('quiet'));
  assert.match(out, /busy\s+gold\s+·\s+4/);
  assert.match(renderMatrix({ repos: [] }, plain), /No portfolio data/);
});

test('renderGaps names the blocking check and sorts findings by priority', () => {
  const out = renderGaps(
    { findings: [{ type: 'low-thing', repo: 'a', priority: 'low' }, { type: 'tier-uplift', repo: 'b', priority: 'high', remediation: { rationale: 'blocked' } }] },
    { repos: [repo({ name: 'b', tier: 'silver', computed: { next_step: 'Zero critical/high security findings' } })] }, plain);
  assert.match(out, /b\s+silver → ✗ Zero critical\/high/);
  assert.ok(out.indexOf('tier-uplift') < out.indexOf('low-thing'));
});

test('renderMonitor and renderRepo cope with missing data', () => {
  assert.match(renderMonitor({ message: 'No monitor data' }, null, null, plain), /No monitor data/);
  assert.match(renderRepo(undefined, null, plain), /not in the portfolio/);
  const r = renderRepo(repo({ computed: { checks: [{ name: 'Has a license', passed: false, required_for: 'silver' }] } }), { series: [{ week: 'W1', open_issues: 1 }, { week: 'W2', open_issues: 3 }] }, plain);
  assert.match(r, /✗ Has a license/);
  assert.match(r, /W1 → W2/);
});

const goodConfig = () => JSON.parse(readFileSync(join(ROOT, 'config', 'herdr.json'), 'utf8'));

test('the committed config/herdr.json is valid', () => {
  assert.deepEqual(validateHerdrConfig(goodConfig()).errors, undefined);
});

test('validateHerdrConfig refuses machine paths, unknown placeholders and repo lists', () => {
  const c = goodConfig();
  c.repos.checkout = '/home/someone/{name}';
  assert.match(validateHerdrConfig(c).errors.join(), /machine path/);
  const d = goodConfig();
  d.repos.checkout = '${SECRET}/{name}';
  assert.match(validateHerdrConfig(d).errors.join(), /unknown placeholder/);
  const e = goodConfig();
  e.repos.from = ['a', 'b'];
  assert.match(validateHerdrConfig(e).errors.join(), /repos.from/);
  assert.ok(validateHerdrConfig(null).errors);
});

test('planLayout keeps existing spaces, creates missing ones and skips repos without a checkout', () => {
  const portfolio = { repos: [repo({ name: 'have' }), repo({ name: 'open' }), repo({ name: 'gone' }), repo({ name: 'skipme' })] };
  const config = { ...goodConfig(), repos: { ...goodConfig().repos, exclude: ['skipme'] } };
  const steps = planLayout(config, portfolio, [{ label: 'portfolio', workspace_id: 'w1' }, { label: 'have', workspace_id: 'w2' }], {
    hasDir: (p) => p !== '/p/gone', home: '/h', projectsDir: '/p', repoDir: '/r',
  });
  assert.deepEqual(steps.map((s) => `${s.kind}:${s.label}`), ['keep:portfolio', 'keep:have', 'create:open', 'skip:gone']);
  const open = steps.find((s) => s.label === 'open');
  assert.equal(open.cwd, '/p/open');
  assert.ok(open.tabs.some((t) => t.panes.includes('node /r/scripts/herdr.js repo open --every 1800')));
});

test('newAlerts is silent on the first poll and flags drops, new highs and new high findings', () => {
  const before = alertState({ repos: [repo({ name: 'a' }), repo({ name: 'b', codeScanning: { high: 1 } })] }, { findings: [] });
  const after = alertState(
    { repos: [repo({ name: 'a', tier: 'silver' }), repo({ name: 'b', codeScanning: { high: 2 } })] },
    { findings: [{ type: 'tier-regression', repo: 'a', priority: 'high', remediation: { rationale: 'regressed' } }, { type: 'meh', repo: 'b', priority: 'low' }] });
  assert.deepEqual(newAlerts(null, after), []);
  const texts = newAlerts(before, after).map((a) => a.text);
  assert.deepEqual(texts, ['a dropped from gold to silver', 'b has 2 critical/high findings (was 1)', 'new tier-regression on a: regressed']);
  assert.deepEqual(newAlerts(after, after), []);
});

test('parseAnalysis reads claude json output, fenced or bare, and rejects junk', () => {
  const inner = '```json\n{"summary":"CodeQL found two path issues","next_step":"Sanitise paths in report.js","confidence":7}\n```';
  assert.deepEqual(parseAnalysis(JSON.stringify({ result: inner })), { summary: 'CodeQL found two path issues', next_step: 'Sanitise paths in report.js', confidence: 7 });
  assert.equal(parseAnalysis('no json here'), null);
  assert.equal(parseAnalysis('{"summary":"x"}'), null);
});

test('notificationFor leads with the next step, and says so when analysis failed', () => {
  const alert = { repo: 'a', text: 'a dropped from gold to silver' };
  assert.equal(notificationFor(alert, { summary: 's', next_step: 'Fix CI', confidence: 6 }).title, 'a: Fix CI');
  assert.match(notificationFor(alert, null).body, /did not finish/);
});
