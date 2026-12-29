#!/usr/bin/env node
// Herdr cockpit for the portfolio. Pure logic is in src/herdr.js; this file
// does the I/O: reading the data branch through the MCP tools, calling the
// herdr CLI, and running the read-only analysis agent behind an alert.
//
//   node scripts/herdr.js matrix|gaps|governance|monitor [--every SECONDS]
//   node scripts/herdr.js repo <name> [--every SECONDS]
//   node scripts/herdr.js status [--short]          one line for tab_bar_right
//   node scripts/herdr.js tokens [--every SECONDS]  push sidebar health tokens
//   node scripts/herdr.js up [--dry-run]            build the cockpit layout
//   node scripts/herdr.js json [--fetch]     snapshot for the Herdr app panel
//   node scripts/herdr.js private            private repos for that panel, read live
//   node scripts/herdr.js watch [--every SECONDS] [--no-analyse] [--fetch]
//
// See docs/herdr.md.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, linkSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callTool } from '../src/mcp.js';
import { isExcludedRepo } from '../src/report-shared.js';
import {
  acknowledge, alertState, analysisPrompt, appRow, deliverAlerts, findingTarget, healthToken, newAlerts,
  notificationFor, painter, parseAnalysis, planLayout, renderGaps, renderGovernance, renderMatrix, renderMonitor,
  renderRepo, statusLine, validateHerdrConfig, withheld, appListings,
} from '../src/herdr.js';

const REPO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = join(REPO_DIR, 'config', 'herdr.json');
const STATE_DIR = process.env.HERDR_PLUGIN_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'repo-butler');
const SOURCE = 'repo-butler';
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000; // a token older than 6 h vanishes rather than mislead
const ANALYSIS_TIMEOUT_MS = 10 * 60 * 1000;
const APP_ANALYSIS_TIMEOUT_MS = 9 * 60 * 1000; // inside the app's 10-minute exec cap

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };
const paint = painter(process.stdout.isTTY && !process.env.NO_COLOR);

// --- herdr ----------------------------------------------------------------

// Every herdr call goes through here. Without a herdr binary or a running
// server it returns null, so the panes still work in a plain terminal.
function herdr(args) {
  try {
    const out = execFileSync('herdr', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    try { return JSON.parse(out); } catch { return { raw: out }; }
  } catch {
    return null;
  }
}

const workspaces = () => herdr(['workspace', 'list'])?.result?.workspaces || null;

// --- data -----------------------------------------------------------------

// query_portfolio drops archived repos and forks, not test or shadow repos, so the
// cockpit filters it here once: panes, tokens, spaces and alerts all see one set.
const tool = (name, args = {}) => {
  const answer = callTool(name, args);
  if (name !== 'query_portfolio' || !Array.isArray(answer?.repos)) return answer;
  const repos = answer.repos.filter((r) => !isExcludedRepo(r.name));
  return { ...answer, repos, count: repos.length };
};
// Today's tier and checks per repo; the portfolio's `computed` block is snapshot-time.
const healthOf = (portfolio) => Object.fromEntries((portfolio?.repos || []).map((r) => [r.name, tool('get_health_tier', { repo: r.name })]));
const TOKEN_MAX_DATA_AGE_H = 48; // older than this, let tokens expire rather than renew stale health

function fetchDataBranch() {
  try {
    execFileSync('git', ['-C', REPO_DIR, 'fetch', '--quiet', 'origin', 'repo-butler-data:refs/remotes/origin/repo-butler-data'], { stdio: 'ignore', timeout: 60_000 });
  } catch { /* offline: keep answering from what we have, the staleness envelope says how old */ }
}

function loadConfig() {
  const parsed = validateHerdrConfig(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')));
  if (parsed.errors) throw new Error(`config/herdr.json: ${parsed.errors.join('; ')}`);
  return parsed.config;
}

// --- panes ----------------------------------------------------------------

const PANES = {
  matrix: () => renderMatrix(tool('query_portfolio'), paint),
  gaps: () => { const portfolio = tool('query_portfolio'); return renderGaps(tool('get_governance_findings'), portfolio, paint, healthOf(portfolio)); },
  governance: () => renderGovernance(tool('get_open_governance_prs'), tool('list_stale_dependabot_prs'), paint),
  monitor: () => renderMonitor(tool('get_monitor_events', { min_severity: 'low' }), tool('get_watchlist'), tool('get_campaign_status'), paint),
  repo: () => {
    const name = argv[1];
    const repo = tool('query_portfolio').repos?.find((r) => r.name === name);
    return renderRepo(repo, repo ? tool('get_weekly_trend', { repo: name, weeks: 12 }) : null, paint, repo ? tool('get_health_tier', { repo: name }) : null);
  },
};

function loop(draw) {
  const every = Number(option('--every', 0));
  const once = () => {
    let text;
    try { text = draw(); } catch (err) { text = paint.red(`error: ${err.message}`); }
    if (every > 0 && process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
    process.stdout.write(text + '\n');
    if (every > 0) process.stdout.write(paint.dim(`\nrefreshed ${new Date().toLocaleTimeString()} · every ${every}s · ctrl+c to stop\n`));
  };
  once();
  if (every > 0) setInterval(() => { if (flag('--fetch')) fetchDataBranch(); once(); }, every * 1000);
}

// --- tokens ---------------------------------------------------------------

function pushTokens() {
  const live = workspaces();
  if (!live) return 0;
  const byLabel = new Map(live.map((w) => [w.label, w.workspace_id]));
  const portfolio = tool('query_portfolio');
  // When freshness can't be shown (the fetch failed or the pipeline stopped
  // writing), don't renew: the tokens' TTL lets them vanish instead.
  const age = portfolio?.staleness?.data_age_hours;
  if (typeof age !== 'number' || age > TOKEN_MAX_DATA_AGE_H) return 0;
  let pushed = 0;
  for (const repo of portfolio.repos || []) {
    const id = byLabel.get(repo.name);
    if (!id) continue;
    if (herdr(['workspace', 'report-metadata', id, '--source', SOURCE, '--token', `health=${healthToken(repo)}`, '--ttl-ms', String(TOKEN_TTL_MS)])) pushed++;
  }
  const home = byLabel.get(loadConfig().home.label);
  if (home) herdr(['workspace', 'report-metadata', home, '--source', SOURCE, '--token', `health=${statusLine(portfolio, { short: true })}`, '--ttl-ms', String(TOKEN_TTL_MS)]);
  return pushed;
}

// --- up -------------------------------------------------------------------

function buildTab(workspaceId, tab, cwd, first, rootPane) {
  let pane = rootPane;
  let tabId;
  if (!first) {
    const made = herdr(['tab', 'create', '--workspace', workspaceId, '--cwd', cwd, '--label', tab.name, '--no-focus']);
    pane = made?.result?.root_pane?.pane_id;
    tabId = made?.result?.tab?.tab_id;
  } else {
    tabId = herdr(['workspace', 'get', workspaceId])?.result?.workspace?.active_tab_id;
    if (tabId) herdr(['tab', 'rename', tabId, tab.name]);
  }
  if (!pane) return;
  const panes = [pane];
  for (let i = 1; i < tab.panes.length; i++) {
    const split = herdr(['pane', 'split', panes[panes.length - 1], '--direction', i === 1 ? 'right' : 'down', '--cwd', cwd, '--no-focus']);
    const id = split?.result?.pane?.pane_id;
    if (id) panes.push(id);
  }
  tab.panes.forEach((cmd, i) => { if (panes[i] && cmd !== 'shell') herdr(['pane', 'run', panes[i], cmd]); });
}

function up() {
  const config = loadConfig();
  const live = workspaces();
  if (!live && !flag('--dry-run')) { console.error('herdr server is not reachable: start herdr first.'); process.exit(1); }
  const steps = planLayout(config, tool('query_portfolio'), live || [], {
    hasDir: (p) => { try { return statSync(p).isDirectory(); } catch { return false; } },
    home: homedir(), projectsDir: process.env.PROJECTS_DIR || join(homedir(), 'projects'), repoDir: REPO_DIR,
  });
  for (const step of steps) {
    if (step.kind !== 'create' || flag('--dry-run')) { console.log(`${step.kind.padEnd(6)} ${step.label}${step.reason ? ` (${step.reason})` : ''}`); continue; }
    const made = herdr(['workspace', 'create', '--cwd', step.cwd, '--label', step.label, '--no-focus']);
    const id = made?.result?.workspace?.workspace_id;
    if (!id) { console.log(`failed ${step.label}`); continue; }
    step.tabs.forEach((tab, i) => buildTab(id, tab, step.cwd, i === 0, made.result.root_pane?.pane_id));
    console.log(`create ${step.label}`);
  }
  if (!flag('--dry-run')) pushTokens();
}

// --- watch ----------------------------------------------------------------

// Runs Claude headless and read-only on one alert, so the notification can
// carry a suggested next step. It is isolated from the owner's setup: no
// settings files (so no inherited permission grants), only the repo-butler MCP
// server, and Bash as the only built-in tool. In dontAsk mode anything outside
// the allow-list is refused, so the allow-list is what it can do.
const ANALYSIS_MCP = JSON.stringify({ mcpServers: { 'repo-butler': { command: process.execPath, args: [join(REPO_DIR, 'src', 'mcp.js')] } } });

function analyse(alert, timeoutMs = ANALYSIS_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const child = spawn('claude', [
      '-p', analysisPrompt(alert), '--output-format', 'json', '--permission-mode', 'dontAsk', '--no-session-persistence',
      '--setting-sources', '', '--strict-mcp-config', '--mcp-config', ANALYSIS_MCP, '--tools', 'Bash',
      '--allowedTools', 'mcp__repo-butler__query_portfolio,mcp__repo-butler__get_health_tier,mcp__repo-butler__get_governance_findings,mcp__repo-butler__get_weekly_trend,mcp__repo-butler__get_snapshot_diff,mcp__repo-butler__get_monitor_events,Bash(gh issue view:*),Bash(gh pr view:*),Bash(gh pr list:*),Bash(gh run list:*),Bash(gh run view:*)',
    ], { cwd: REPO_DIR, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.on('close', () => { clearTimeout(timer); resolve(parseAnalysis(out)); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

// Written whole or not at all: a half-written state file would read as a first
// run, which drops every pending alert.
function saveState(path, state) {
  writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 1));
  renameSync(`${path}.tmp`, path);
}

function watchOnce() {
  return locked(watchOnceUnlocked, () => console.error('watch: another watcher is running; skipping this poll'));
}

async function watchOnceUnlocked(owns = () => true) {
  if (flag('--fetch')) fetchDataBranch();
  const statePath = join(STATE_DIR, 'herdr-alerts.json');
  let previous = null;
  try { previous = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  const current = alertState(tool('query_portfolio'), tool('get_governance_findings'), previous);
  pushTokens();
  if (!current) { console.error('watch: portfolio or findings unavailable; keeping the last baseline'); return; }
  const alerts = newAlerts(previous, current);
  const saved = withheld(current, previous, alerts);
  const lost = () => console.error('watch: lost the lock to another watcher; stopping');
  if (!owns()) return lost();
  mkdirSync(STATE_DIR, { recursive: true });
  saveState(statePath, saved);
  const delivered = await deliverAlerts(alerts, { // one at a time: never more than one agent running
    current, saved, owns,
    compose: async (alert) => {
      if (flag('--no-analyse')) return { title: alert.text.slice(0, 80), body: 'Open the portfolio space for details.', analysed: false };
      const analysis = await analyse(alert);
      return { ...notificationFor(alert, analysis), analysed: Boolean(analysis) };
    },
    show: (note) => herdr(['notification', 'show', note.title, '--body', note.body, '--sound', 'request']),
    save: (state) => saveState(statePath, state),
    log: (text) => console.log(`${new Date().toISOString()} ${text}`),
    warn: (text) => console.error(`watch: ${text}`),
  });
  if (!delivered) lost();
}

// One watcher at a time per state directory: the panel, a second panel and a
// terminal watcher would otherwise analyse the same alert and overwrite each
// other's acknowledgements. The holder touches the lock every minute for the
// whole poll; a lock nobody has touched for 3 minutes belongs to a dead
// process (the app kills its exec at 10 minutes).
//
// Reclaiming a stale lock never deletes a fresh one: the stale file is renamed
// aside (only one watcher's rename can succeed) and checked to still carry the
// token that was seen as stale; if a fresh lock was moved by mistake it is put
// back. As a second guard the poll checks `owns()` before each analysis and
// each state write, and stops if another watcher holds the lock.
const LOCK_BEAT_MS = 60 * 1000;
const LOCK_STALE_MS = 3 * LOCK_BEAT_MS;

function takeLock() {
  mkdirSync(STATE_DIR, { recursive: true });
  const path = join(STATE_DIR, 'herdr-alerts.lock');
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
  const owns = () => read(path) === token;
  const acquire = () => {
    try { writeFileSync(path, token, { flag: 'wx' }); } catch { return null; }
    const beat = setInterval(() => { if (owns()) { try { const now = new Date(); utimesSync(path, now, now); } catch { /* gone */ } } }, LOCK_BEAT_MS);
    beat.unref();
    return { owns, release: () => { clearInterval(beat); if (owns()) { try { unlinkSync(path); } catch { /* already gone */ } } } };
  };
  const got = acquire();
  if (got) return got;
  let age;
  const seen = read(path);
  try { age = Date.now() - statSync(path).mtimeMs; } catch { return acquire(); } // removed meanwhile
  if (seen === null || age < LOCK_STALE_MS) return null;
  const aside = `${path}.${token}`;
  try { renameSync(path, aside); } catch { return null; } // another watcher is reclaiming it
  if (read(aside) !== seen) { // a fresh lock replaced the stale one before the rename: put it back
    try { linkSync(aside, path); } catch { /* yet another holder; the displaced one stops at owns() */ }
    try { unlinkSync(aside); } catch { /* ignore */ }
    return null;
  }
  try { unlinkSync(aside); } catch { /* ignore */ }
  return acquire();
}

async function locked(run, busy) {
  const lock = takeLock();
  if (!lock) return busy();
  try { return await run(lock.owns); } finally { lock.release(); }
}

async function watch() {
  const every = Number(option('--every', 1800));
  for (;;) {
    try { await watchOnce(); } catch (err) { console.error(`watch: ${err.message}`); }
    if (every <= 0) return;
    await new Promise((r) => setTimeout(r, every * 1000));
  }
}

// --- the Herdr desktop app -------------------------------------------------
// The app draws native panels (mods) that read this JSON; it has no herdr TUI socket.

const SITE_URL = 'https://ismaelmartinez.github.io/repo-butler/';

async function appSnapshot() {
  const { stepsToGold } = await import('../src/gold.js');
  const portfolio = tool('query_portfolio');
  const watchlist = tool('get_watchlist');
  const { lists, unread: notRead } = appListings({
    repos: portfolio,
    findings: tool('get_governance_findings'),
    prs: tool('get_open_governance_prs'),
    stale: tool('list_stale_dependabot_prs'),
    campaigns: tool('get_campaign_status'),
    watchlist,
  });
  const order = { high: 0, medium: 1, low: 2 };
  const health = healthOf(portfolio);
  return {
    week: portfolio.week || null,
    site: SITE_URL,
    status: statusLine(portfolio),
    data_age_hours: portfolio.staleness?.data_age_hours ?? null,
    warnings: portfolio.staleness?.warnings || [],
    unread: notRead,
    repos: lists.repos && [...lists.repos].sort((a, b) => (b.commits_6mo || 0) - (a.commits_6mo || 0)).map((r) => {
      const { steps, unread } = stepsToGold(r, health[r.name]?.checks || []);
      return appRow(r, { url: `${SITE_URL}${r.name}.html`, blockers: steps.map((s) => s.check), unread });
    }),
    findings: lists.findings && [...lists.findings].sort((a, b) => (order[a.priority] ?? 3) - (order[b.priority] ?? 3))
      .map((f) => ({ repo: findingTarget(f), type: f.type, priority: f.priority, why: f.remediation?.rationale || f.remediation?.intent || '' })),
    prs: lists.prs,
    stale: lists.stale,
    campaigns: lists.campaigns && lists.campaigns.map((c) => ({ name: c.name, compliant: c.compliant, total: c.total, missing: c.non_compliant || [] })),
    watchlist: lists.watchlist && (watchlist.total ?? lists.watchlist.length),
  };
}

// The owner's private repos, read live with their own token and printed to the
// panel, which keeps them in memory only. Nothing here is written to disk, and
// they stay out of `json`, the tokens, the status line and the alerts, whose
// prompts and notifications are built from public data (ADR-018).
async function privateSnapshot() {
  const { assertLocal, ownerToken } = await import('../src/private-view.js');
  const { createClient } = await import('../src/github.js');
  const { fetchPrivateHealth, goldPlan } = await import('../src/gold.js');
  assertLocal();
  console.log = console.error; // stdout carries the JSON alone
  const gh = createClient(ownerToken(), { maxRateLimitWaitSec: 30, redactPaths: true });
  const owner = (await gh.request('/user')).login;
  const repos = (await fetchPrivateHealth(gh, owner)).map((r) => {
    const { tier, provisional, steps, unread } = goldPlan(r);
    return appRow({ ...r, tier, tier_provisional: provisional }, {
      url: `https://github.com/${owner}/${r.name}`, blockers: steps.map((s) => s.check), unread, isPrivate: true,
    });
  });
  process.stdout.write(JSON.stringify({ repos }) + '\n');
}

// One poll for the app: analyse at most one alert (its exec is capped at 10
// minutes) and print the notifications; alerts not looked at stay pending.
function watchJson() {
  return locked(watchJsonUnlocked, () => process.stdout.write(JSON.stringify({ notes: [], pending: 0, busy: true }) + '\n'));
}

async function watchJsonUnlocked(owns = () => true) {
  if (flag('--fetch')) fetchDataBranch();
  const statePath = join(STATE_DIR, 'herdr-alerts.json');
  let previous = null;
  try { previous = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  const current = alertState(tool('query_portfolio'), tool('get_governance_findings'), previous);
  if (!current) {
    process.stdout.write(JSON.stringify({ notes: [], pending: 0, error: 'portfolio or findings unavailable; baseline kept' }) + '\n');
    process.exitCode = 1;
    return;
  }
  const alerts = newAlerts(previous, current);
  const [now, later] = [alerts.slice(0, 1), alerts.slice(1)];
  // Nothing is acknowledged until it has been analysed: if the app kills this
  // run mid-analysis, the alert is still pending next time.
  const saved = withheld(current, previous, alerts);
  const lost = () => process.stdout.write(JSON.stringify({ notes: [], pending: 0, busy: true }) + '\n');
  if (!owns()) return lost();
  mkdirSync(STATE_DIR, { recursive: true });
  saveState(statePath, saved);
  const notes = [];
  for (const alert of now) {
    // A terminal watcher that could not show this alert has already paid for it.
    let note = saved.pending[alert.key];
    if (!note) {
      const analysis = flag('--no-analyse') ? null : await analyse(alert, APP_ANALYSIS_TIMEOUT_MS);
      if (!owns()) return lost(); // another watcher now owns this alert
      note = { ...notificationFor(alert, analysis), analysed: Boolean(analysis) };
    }
    notes.push({ title: note.title, body: note.body, repo: alert.repo, analysed: note.analysed });
    acknowledge(saved, current, alert);
    saveState(statePath, saved);
  }
  process.stdout.write(JSON.stringify({ notes, pending: later.length }) + '\n');
}

// --- main -----------------------------------------------------------------

const cmd = argv[0];
if (PANES[cmd]) loop(PANES[cmd]);
else if (cmd === 'status') {
  try { process.stdout.write(statusLine(tool('query_portfolio'), { short: flag('--short') }) + '\n'); } catch { /* a status bar must never show a stack trace */ }
} else if (cmd === 'tokens') {
  const every = Number(option('--every', 0));
  const run = () => { if (flag('--fetch')) fetchDataBranch(); console.log(`pushed ${pushTokens()} tokens`); };
  run();
  if (every > 0) setInterval(run, every * 1000);
} else if (cmd === 'up') up();
else if (cmd === 'watch') { if (flag('--once') || flag('--json')) watchJson(); else watch(); }
else if (cmd === 'json') { if (flag('--fetch')) fetchDataBranch(); appSnapshot().then((s) => process.stdout.write(JSON.stringify(s) + '\n'), (err) => { console.error(`json: ${err.message}`); process.exitCode = 1; }); }
else if (cmd === 'private') privateSnapshot().catch((err) => { console.error(`private: ${err.message}`); process.exitCode = 1; });
else if (cmd === 'check') { loadConfig(); console.log('config/herdr.json is valid'); }
else {
  console.error('usage: herdr.js matrix|gaps|governance|monitor|repo <name>|status [--short]|tokens|up [--dry-run]|watch [--once --json]|json|private|check');
  process.exit(cmd ? 2 : 0);
}
