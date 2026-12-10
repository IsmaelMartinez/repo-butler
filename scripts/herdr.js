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
//   node scripts/herdr.js watch [--every SECONDS] [--no-analyse] [--fetch]
//
// See docs/herdr.md.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callTool } from '../src/mcp.js';
import {
  alertState, analysisPrompt, healthToken, newAlerts, notificationFor, painter, parseAnalysis, planLayout,
  renderGaps, renderGovernance, renderMatrix, renderMonitor, renderRepo, statusLine, validateHerdrConfig,
} from '../src/herdr.js';

const REPO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = join(REPO_DIR, 'config', 'herdr.json');
const STATE_DIR = process.env.HERDR_PLUGIN_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'repo-butler');
const SOURCE = 'repo-butler';
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000; // a token older than 6 h vanishes rather than mislead
const ANALYSIS_TIMEOUT_MS = 10 * 60 * 1000;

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

const tool = (name, args = {}) => callTool(name, args);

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
  gaps: () => renderGaps(tool('get_governance_findings'), tool('query_portfolio'), paint),
  governance: () => renderGovernance(tool('get_open_governance_prs'), tool('list_stale_dependabot_prs'), paint),
  monitor: () => renderMonitor(tool('get_monitor_events', { min_severity: 'low' }), tool('get_watchlist'), tool('get_campaign_status'), paint),
  repo: () => {
    const name = argv[1];
    const repo = tool('query_portfolio').repos?.find((r) => r.name === name);
    return renderRepo(repo, repo ? tool('get_weekly_trend', { repo: name, weeks: 12 }) : null, paint);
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
// carry a suggested next step. Only read tools are allowed; the prompt also
// forbids writes, but the allow-list is what enforces it.
function analyse(alert) {
  return new Promise((resolve) => {
    const child = spawn('claude', [
      '-p', analysisPrompt(alert), '--output-format', 'json', '--permission-mode', 'dontAsk', '--no-session-persistence',
      '--allowedTools', 'mcp__repo-butler__query_portfolio,mcp__repo-butler__get_health_tier,mcp__repo-butler__get_governance_findings,mcp__repo-butler__get_weekly_trend,mcp__repo-butler__get_snapshot_diff,mcp__repo-butler__get_monitor_events,Bash(gh issue view:*),Bash(gh pr view:*),Bash(gh pr list:*),Bash(gh run list:*),Bash(gh run view:*)',
    ], { cwd: REPO_DIR, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGTERM'), ANALYSIS_TIMEOUT_MS);
    child.on('close', () => { clearTimeout(timer); resolve(parseAnalysis(out)); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

async function watchOnce() {
  if (flag('--fetch')) fetchDataBranch();
  const statePath = join(STATE_DIR, 'herdr-alerts.json');
  let previous = null;
  try { previous = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  const current = alertState(tool('query_portfolio'), tool('get_governance_findings'));
  const alerts = newAlerts(previous, current);
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(statePath, JSON.stringify(current, null, 1));
  pushTokens();
  for (const alert of alerts) { // one at a time: never more than one agent running
    const analysis = flag('--no-analyse') ? null : await analyse(alert);
    const note = flag('--no-analyse') ? { title: alert.text.slice(0, 80), body: 'Open the portfolio space for details.' } : notificationFor(alert, analysis);
    herdr(['notification', 'show', note.title, '--body', note.body, '--sound', 'request']);
    console.log(`${new Date().toISOString()} ${note.title} — ${note.body}`);
  }
}

async function watch() {
  const every = Number(option('--every', 1800));
  for (;;) {
    try { await watchOnce(); } catch (err) { console.error(`watch: ${err.message}`); }
    if (every <= 0) return;
    await new Promise((r) => setTimeout(r, every * 1000));
  }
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
else if (cmd === 'watch') watch();
else if (cmd === 'check') { loadConfig(); console.log('config/herdr.json is valid'); }
else {
  console.error('usage: herdr.js matrix|gaps|governance|monitor|repo <name>|status [--short]|tokens|up [--dry-run]|watch|check');
  process.exit(cmd ? 2 : 0);
}
