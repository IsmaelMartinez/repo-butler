import { test, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import {
  alertState, appRow, deliverAlerts, healthToken, newAlerts, notificationFor, painter, parseAnalysis, planLayout,
  renderGaps, renderGovernance, renderMatrix, renderMonitor, renderRepo, shellQuote, sparkline, statusLine,
  validateHerdrConfig, visibleLength, withheld, SHOW_TRIES, TOKEN_MAX, appListings,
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

test('appListings never turns an unread answer into an empty list', () => {
  const { lists, unread } = appListings({
    repos: { error: 'No portfolio data available' },
    findings: { findings: [], message: 'No governance findings available' },
    prs: { count: 0, prs: [], warnings: [{ kind: 'gh_unavailable', message: 'gh CLI not found in PATH' }] },
    stale: { count: 1, prs: [{ repo: 'widget' }], warnings: [{ kind: 'repo_query_failed' }] },
    campaigns: { campaigns: [] },
  });
  assert.deepEqual(lists, { repos: null, findings: null, prs: null, stale: [{ repo: 'widget' }], campaigns: [], watchlist: null });
  assert.deepEqual(unread, { repos: 'error', findings: 'no data', prs: 'gh_unavailable', stale: 'repo_query_failed', watchlist: 'no answer' });
});

test('herdr.js json reports what it could not read, not zeros', () => {
  // With no git or gh on PATH nothing can be read.
  const out = JSON.parse(execFileSync(process.execPath, [join(ROOT, 'scripts', 'herdr.js'), 'json'], { env: { PATH: '/nonexistent' }, encoding: 'utf8' }));
  for (const section of ['repos', 'findings', 'prs', 'stale', 'campaigns', 'watchlist']) {
    assert.equal(out[section], null, section);
    assert.ok(out.unread[section], section);
  }
});

test('the monitor pane does not call unread campaigns or watchlist empty', () => {
  const out = renderMonitor({ events: [], message: 'No monitor data' }, { items: [], message: 'No watchlist available' }, { error: 'no snapshot' }, plain);
  assert.match(out, /Campaigns\n  unavailable: no snapshot/);
  assert.match(out, /Watchlist \(\?\)\n  unavailable: No watchlist available/);
});

test('the monitor pane reports remembered issue and PR numbers as seen, not tracked', () => {
  const monitor = { last_run: '2026-12-01T06:00:00Z', total_events: 0, known_issues: 40, known_prs: 7, known_security_alerts: 2 };
  const out = renderMonitor(monitor, { items: [] }, { campaigns: [] }, plain);
  assert.match(out, /seen 40 issues, 7 PRs · tracking 2 alerts/);
});

// The panels import modules that only the Herdr app has. These stand-ins let one
// be rendered here: every element call chains and keeps the children it is given.
const element = () => {
  const children = [];
  const node = new Proxy({}, { get: (_, key) => key === 'children_' ? children : (...args) => {
    if (key === 'child') children.push(args[0]);
    if (key === 'children') children.push(...args[0]);
    if (key === 'when' && args[0]) args[1](node);
    return node;
  } });
  return node;
};
const textOf = (node) => (typeof node === 'string' ? node : node.children_.map(textOf).join('\n'));

test('the portfolio panel says what it could not read, never none or zero', async () => {
  globalThis.herdrElement = element;
  const stubs = {
    'gpui-kit': 'export class View {} export const div = () => globalThis.herdrElement();',
    'gpui-base': 'export const h_flex = () => globalThis.herdrElement(); export const v_flex = h_flex;',
    herdr: 'export const theme = () => ({}); export let exec, spaces, panes, run, notify, home, checking, nextCommand, window, appHome;',
  };
  const hooks = registerHooks({ resolve: (name, context, next) => (stubs[name]
    ? { url: `data:text/javascript,${encodeURIComponent(stubs[name])}`, shortCircuit: true } : next(name, context)) });
  const { default: Portfolio } = await import('../herdr/app-mod/portfolio/main.js');
  hooks.deregister();
  const panel = new Portfolio();
  panel.data = {
    repos: null, findings: null, prs: null, stale: null, campaigns: null, watchlist: null,
    unread: { repos: 'error', findings: 'no data', prs: 'gh_unavailable', stale: 'repo_query_failed', campaigns: 'no answer', watchlist: 'no data' },
  };
  panel.opening = new Map();
  const text = textOf(panel.render());
  for (const kind of Object.values(panel.data.unread)) assert.ok(text.includes(`could not read (${kind})`), kind);
  assert.match(text, /Findings \(\?\)/);
  assert.doesNotMatch(text, /^none$|\b0 (open|stale|on the)|\(0\)/m);
});

test('the panels open links through the app, not xdg-open, which macOS lacks', () => {
  for (const mod of ['portfolio', 'butler-site']) {
    const source = readFileSync(join(ROOT, 'herdr', 'app-mod', mod, 'main.js'), 'utf8');
    assert.doesNotMatch(source, /xdg-open/, mod);
    assert.match(source, /cx\.open_url\(/, mod);
  }
});

test('install.sh points the panel at the checkout it was run from', () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-install-'));
  try {
    // A stand-in herdr-app, so the script's own check passes without the app.
    writeFileSync(join(dir, 'herdr-app'), '#!/bin/sh\n', { mode: 0o755 });
    // A checkout whose name needs escaping in both JavaScript and the shell.
    const checkout = join(realpathSync(dir), 'a"b\\c $HOME');
    cpSync(join(ROOT, 'herdr', 'app-mod'), join(checkout, 'herdr', 'app-mod'), { recursive: true });
    execFileSync('git', ['init', '-q', checkout]);
    execFileSync('sh', [join(checkout, 'herdr', 'app-mod', 'install.sh')], { env: { ...process.env, HERDR_APP_HOME: dir, PATH: `${dir}:${process.env.PATH}` } });
    const written = readFileSync(join(dir, 'mods', 'portfolio', 'checkout.js'), 'utf8');
    assert.ok(written.startsWith(`export const CHECKOUT = ${JSON.stringify(checkout)};`), written);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appRow offers the gold button only where there is something to do', () => {
  assert.equal(appRow(repo(), { url: 'u' }).gold, false);
  assert.equal(appRow(repo({ tier: 'silver', tier_provisional: true }), { url: 'u' }).gold, false);
  const row = appRow(repo({ tier: 'bronze' }), { url: 'u', blockers: ['Has a license'], unread: ['x'], isPrivate: true });
  assert.deepEqual([row.gold, row.private, row.token, row.blockers], [true, true, 'bronze · 1 unread', ['Has a license']]);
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
  assert.ok(open.tabs.some((t) => t.panes.includes("node '/r'/scripts/herdr.js repo open --every 1800")));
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

describe('review fixes', () => {
  const p = painter(false);

  it('alertState returns null on an unavailable answer, so the baseline is kept', () => {
    assert.equal(alertState({ error: 'no snapshot' }, { findings: [] }), null);
    assert.equal(alertState({ repos: [] }, { message: 'no data' }), null);
    assert.equal(alertState({ repos: [] }, { findings: [], message: 'no data' }), null);
  });

  it('alertState carries the last confirmed tier over a provisional one', () => {
    const portfolio = { repos: [{ name: 'a', tier: 'silver', tier_provisional: true }] };
    const state = alertState(portfolio, { findings: [] }, { 'tier:a': 'gold' });
    assert.equal(state['tier:a'], 'gold');
    assert.deepEqual(newAlerts({ 'tier:a': 'gold' }, state), []);
  });

  it('portfolio-wide findings get a distinct key and a named target', () => {
    const findings = { findings: [
      { type: 'standards-gap', priority: 'high', tool: 'codeql', scope: 'public' },
      { type: 'standards-gap', priority: 'high', tool: 'license' },
    ] };
    const state = alertState({ repos: [] }, findings);
    assert.ok(state['finding:standards-gap:codeql/public']);
    assert.ok(state['finding:standards-gap:license']);
    const alerts = newAlerts({}, state);
    assert.ok(alerts.every((a) => a.repo && !a.text.includes('undefined')));
  });

  it('gaps never shows an all-clear for an unavailable or provisional portfolio', () => {
    assert.match(renderGaps({ findings: [] }, { error: 'boom' }, p), /portfolio unavailable: boom/);
    assert.match(renderGaps({ findings: [], message: 'no data' }, { repos: [] }, p), /findings unavailable: no data/);
    const provisional = { repos: [{ name: 'a', tier: 'silver', tier_provisional: true }] };
    assert.doesNotMatch(renderGaps({ findings: [] }, provisional, p), /top tier/);
    const stale = { repos: [{ name: 'a', tier: 'gold', computed: {} }] };
    const today = { a: { tier: 'silver', tier_provisional: false, needed_for_next: ['Release in the last 90 days'] } };
    assert.match(renderGaps({ findings: [] }, stale, p, today), /Release in the last 90 days/);
  });

  it('governance uses pr_number and tool, and does not call a failed listing clean', () => {
    const out = renderGovernance({ count: 1, prs: [{ repo: 'a', pr_number: 7, tool: 'codeql' }] }, { message: 'no governance data', prs: [] }, p);
    assert.match(out, /#7 codeql/);
    assert.doesNotMatch(out, /none ✓/);
    assert.match(out, /unavailable: no governance data/);
  });

  it('repo panes must be non-empty strings, and a quoted checkout path stays one word', () => {
    const bad = validateHerdrConfig({ version: 1, home: { label: 'portfolio', tabs: [{ name: 'm', panes: ['shell'] }] },
      repos: { from: 'portfolio', checkout: '${PROJECTS_DIR}/{name}', tabs: [{ name: 'c', panes: [42] }] } });
    assert.ok(bad.errors?.some((e) => e.includes('repos.tabs[0]')));
    assert.equal(shellQuote("/a b/it's"), `'/a b/it'\\''s'`);
  });

  it('the repo pane marks a provisional tier as unconfirmed', () => {
    assert.match(renderRepo({ name: 'a', tier: 'silver' }, null, p, { tier: 'silver', tier_provisional: true, checks: [] }), /silver\? \(unconfirmed\)/);
  });
});

describe('governance warnings', () => {
  it('renders object warnings by repo and message', () => {
    const out = renderGovernance({ count: 0, prs: [], warnings: [{ kind: 'gh-failed', repo: 'a', message: 'rate limited' }] }, { prs: [] }, painter(false));
    assert.match(out, /! a: rate limited/);
    assert.match(out, /Open governance PRs \(\?\)/, 'an empty partial listing is no zero');
    assert.match(out, /Stale Dependabot PRs, 30\+ days \(0\)/, 'a complete empty listing still is');
    assert.doesNotMatch(out, /object Object/);
  });
});

describe('unread scanners', () => {
  const unreadable = { unreadable: true };
  const poll = (over, previous, findings = []) => alertState({ repos: [repo(over)] }, { findings }, previous);

  it('keeps the last known high count, so reading the scanner again raises nothing', () => {
    const highs = { codeScanning: { high: 2 } };
    const first = poll(highs);
    const second = poll({ codeScanning: unreadable }, first);
    assert.deepEqual(newAlerts(first, second), []);
    assert.equal(second['high:alpha'], 2);
    assert.deepEqual(newAlerts(second, poll(highs, second)), []);
  });

  it('still raises what the scanners that were read add', () => {
    const first = poll({ codeScanning: { high: 2 } });
    const second = poll({ codeScanning: unreadable, vulns: { high: 3 } }, first);
    assert.deepEqual(newAlerts(first, second).map((a) => a.text), ['alpha has 5 critical/high findings (was 2)']);
  });

  it('holds only the unread scanner\'s share, so a read one can fall and rise again', () => {
    const first = poll({ vulns: { high: 3 } });
    const second = poll({ secretScanning: unreadable }, first);
    assert.equal(second['high:alpha'], undefined);
    assert.deepEqual(newAlerts(second, poll({ vulns: { high: 3 } }, second)).map((a) => a.key), ['high:alpha']);
  });

  it('keeps only the findings an unread scanner can make disappear', () => {
    const of = (type) => [{ type, repo: 'alpha', priority: 'high' }];
    const after = (type, over) => `finding:${type}:alpha` in poll(over, poll({}, null, of(type)));
    const secrets = { secretScanning: unreadable };
    const provisional = { ...secrets, tier_provisional: true };
    assert.equal(after('open-vulnerability', secrets), true);
    assert.equal(after('stalled-alert', { vulns: unreadable }), true);
    assert.equal(after('stalled-alert', secrets), false);
    assert.equal(after('tier-uplift', provisional), true);
    assert.equal(after('tier-regression', provisional), true);
    assert.equal(after('tier-uplift', secrets), false);
    assert.equal(after('automerge-unguarded', provisional), false);
  });

  it('raises nothing when a held finding is read again', () => {
    const findings = [{ type: 'open-vulnerability', repo: 'alpha', priority: 'high' }];
    const first = poll({}, null, findings);
    const second = poll({ codeScanning: unreadable }, first);
    assert.deepEqual(newAlerts(second, poll({}, second, findings)), []);
    assert.deepEqual(poll({}, first), { 'tier:alpha': 'gold' }); // read and gone: cleared
  });
});

describe('repos the governance audits could not read', () => {
  const finding = { type: 'dependabot-stale', repo: 'alpha', priority: 'high' };
  const answer = (findings, unreadRepos) => ({ findings, summary: { unreadRepos } });
  const poll = (findings, previous, unreadRepos = []) => alertState({ repos: [repo()] }, answer(findings, unreadRepos), previous);

  it('holds their findings, so reading them again raises nothing', () => {
    const first = poll([finding], null);
    const second = poll([], first, ['alpha']);
    assert.ok('finding:dependabot-stale:alpha' in second);
    assert.deepEqual(newAlerts(second, poll([finding], second)), []);
  });

  it('clears the findings only of a repo that is known to have been read', () => {
    const first = poll([finding], null);
    for (const [unread, held] of [[['beta'], false], [[], false], [null, true]]) {
      assert.equal('finding:dependabot-stale:alpha' in poll([], first, unread), held, String(unread));
    }
  });

  it('does not show an empty partial ledger as none', () => {
    const partial = { findings: [], warnings: [{ kind: 'governance_unread', message: 'could not read alpha' }] };
    const out = renderGaps(partial, { repos: [] }, plain);
    assert.match(out, /Governance findings \(\?\)\n  ! could not read alpha\n  none found, but the audits were incomplete/);
    assert.match(renderGaps({ findings: [] }, { repos: [] }, plain), /Governance findings \(0\)/);
    assert.equal(appListings({ findings: partial }).lists.findings, null);
  });
});

describe('notification delivery', () => {
  const calm = { 'tier:alpha': 'gold' };
  // One poll as the watcher runs it, with the state round-tripped as the file is.
  async function poll(previous, { over = {}, shows = false } = {}) {
    const seen = { composed: 0, shown: 0, warned: [] };
    const current = alertState({ repos: [repo(over)] }, { findings: [] }, previous);
    const alerts = newAlerts(previous, current);
    let file;
    await deliverAlerts(alerts, {
      current, saved: withheld(current, previous, alerts), owns: () => true,
      compose: async () => { seen.composed++; return { title: 't', body: 'b' }; },
      show: () => { seen.shown++; return shows; },
      save: (state) => { file = JSON.stringify(state); },
      log: () => {}, warn: (text) => seen.warned.push(text),
    });
    return { ...seen, state: file ? JSON.parse(file) : withheld(current, previous, alerts) };
  }
  const high = { over: { codeScanning: { high: 2 } } };

  it('composes once, retries the notification alone and logs each failure', async () => {
    const first = await poll(calm, high);
    const second = await poll(first.state, high);
    assert.deepEqual([first.composed, second.composed, second.shown], [1, 0, 1]);
    assert.match(second.warned[0], /could not show.*try 2 of.*t — b/);
    const third = await poll(second.state, { ...high, shows: true });
    assert.deepEqual([third.composed, third.state['high:alpha'], third.state.pending], [0, 2, {}]);
  });

  it('keeps the note while the scanner behind it is unread', async () => {
    const first = await poll(calm, high);
    const second = await poll(first.state, { over: { codeScanning: { unreadable: true } } });
    const third = await poll(second.state, high);
    assert.deepEqual([second.composed, third.composed, third.shown], [0, 0, 1]);
  });

  it('composes again when the count has changed', async () => {
    const first = await poll(calm, high);
    const second = await poll(first.state, { over: { codeScanning: { high: 5 } } });
    assert.equal(second.composed, 1);
  });

  it('gives up after SHOW_TRIES failures, logging the note', async () => {
    const first = await poll(calm, high);
    first.state.pending['high:alpha'].tries = SHOW_TRIES - 1;
    const last = await poll(first.state, high);
    assert.match(last.warned[0], /giving up.*t — b/);
    assert.deepEqual([last.state['high:alpha'], last.state.pending], [2, {}]);
  });
});
