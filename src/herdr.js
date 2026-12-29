// Herdr cockpit: pure rendering and planning for the portfolio panes, sidebar
// tokens and status line shown in herdr (a terminal workspace manager). The
// I/O half — reading the data branch through the MCP tools, calling the
// `herdr` CLI, running the analysis agent — lives in scripts/herdr.js so that
// everything here is testable without a terminal, a herdr server or a network.
//
// Every value reaching a pane comes from the same `callTool` answers the MCP
// server gives, so the cockpit can never disagree with a briefing.

import { hasUnreadableScanner, isScannerUnreadable } from './report-shared.js';

export const HERDR_CONFIG_VERSION = 1;
const PLACEHOLDERS = new Set(['${REPO}', '${HOME}', '${PROJECTS_DIR}']);
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const LABEL = /^[A-Za-z0-9 ._-]{1,40}$/;
// herdr caps a metadata token value at 80 characters.
export const TOKEN_MAX = 80;

// --- Colour ---------------------------------------------------------------

const CODES = { red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, dim: 2, bold: 1 };

export function painter(enabled) {
  const paint = {};
  for (const [name, code] of Object.entries(CODES)) {
    paint[name] = enabled ? (s) => `\x1b[${code}m${s}\x1b[0m` : (s) => String(s);
  }
  return paint;
}

// Width of a string as the terminal draws it: ANSI escapes take no columns.
export function visibleLength(s) {
  // eslint-disable-next-line no-control-regex
  return String(s).replace(/\x1b\[[0-9;]*m/g, '').length;
}

const pad = (s, n) => s + ' '.repeat(Math.max(0, n - visibleLength(s)));
const lpad = (s, n) => ' '.repeat(Math.max(0, n - visibleLength(s))) + s;
const pct = (rate) => (typeof rate === 'number' ? Math.round(rate * 100) : null);

export function meter(fraction, width, paint) {
  const f = Math.max(0, Math.min(1, Number(fraction) || 0));
  const full = Math.round(f * width);
  return '█'.repeat(full) + paint.dim('░'.repeat(width - full));
}

const SPARKS = '▁▂▃▄▅▆▇█';
export function sparkline(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) return '';
  const lo = Math.min(...nums), hi = Math.max(...nums);
  return values.map((v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return ' ';
    if (hi === lo) return SPARKS[3];
    return SPARKS[Math.round(((v - lo) / (hi - lo)) * (SPARKS.length - 1))];
  }).join('');
}

const tierPaint = (tier, paint) => (tier === 'gold' ? paint.yellow : tier === 'silver' ? paint.dim : tier === 'bronze' ? paint.magenta : paint.red);

function highByScanner(repo) {
  const sum = (o) => (o ? (o.critical || 0) + (o.high || 0) : 0);
  return { vulns: sum(repo.vulns), codeScanning: sum(repo.codeScanning), secretScanning: repo.secretScanning?.count || 0 };
}

const total = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);
const highFindings = (repo) => total(highByScanner(repo));

// --- Config ---------------------------------------------------------------

// Validates config/herdr.json. Returns { config } or { errors }. The file is
// public, so like the workstation manifest it may not name a machine path:
// checkouts are templated from ${PROJECTS_DIR}, and repos come from the
// portfolio, never from a list here.
export function validateHerdrConfig(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['config must be an object'] };
  if (raw.version !== HERDR_CONFIG_VERSION) errors.push(`version must be ${HERDR_CONFIG_VERSION}`);
  const text = JSON.stringify(raw);
  if (/\/home\/|\/Users\//.test(text)) errors.push('config must not name a machine path; use ${PROJECTS_DIR}');
  for (const m of text.matchAll(/\$\{[^}]*\}/g)) if (!PLACEHOLDERS.has(m[0])) errors.push(`unknown placeholder ${m[0]}`);

  const home = raw.home;
  if (!home || !LABEL.test(home.label || '')) errors.push('home.label is required (letters, digits, space . _ -)');
  if (!Array.isArray(home?.tabs) || home.tabs.length === 0) errors.push('home.tabs must be a non-empty list');
  for (const [i, tab] of (home?.tabs || []).entries()) {
    if (!LABEL.test(tab?.name || '')) errors.push(`home.tabs[${i}].name is invalid`);
    if (!Array.isArray(tab?.panes) || tab.panes.length < 1 || tab.panes.length > 3) errors.push(`home.tabs[${i}].panes must hold 1 to 3 commands`);
    for (const p of tab?.panes || []) if (typeof p !== 'string' || !p.trim()) errors.push(`home.tabs[${i}] has an empty pane command`);
  }
  const repos = raw.repos;
  if (!repos || repos.from !== 'portfolio') errors.push('repos.from must be "portfolio"');
  if (typeof repos?.checkout !== 'string' || !repos.checkout.includes('{name}')) errors.push('repos.checkout must contain {name}');
  if (!Array.isArray(repos?.tabs)) errors.push('repos.tabs must be a list');
  for (const [i, tab] of (repos?.tabs || []).entries()) {
    if (!LABEL.test(tab?.name || '')) errors.push(`repos.tabs[${i}].name is invalid`);
    if (!Array.isArray(tab?.panes) || tab.panes.length < 1 || tab.panes.length > 3) errors.push(`repos.tabs[${i}].panes must hold 1 to 3 commands`);
    for (const p of tab?.panes || []) if (typeof p !== 'string' || !p.trim()) errors.push(`repos.tabs[${i}] has an empty pane command`);
  }
  if (repos?.exclude !== undefined && (!Array.isArray(repos.exclude) || repos.exclude.some((n) => !NAME.test(n)))) errors.push('repos.exclude must be a list of repo names');
  return errors.length ? { errors } : { config: raw };
}

export function expandPath(template, { name, home, projectsDir, repoDir }) {
  return template
    .replaceAll('${PROJECTS_DIR}', projectsDir)
    .replaceAll('${HOME}', home)
    .replaceAll('${REPO}', repoDir)
    .replaceAll('{name}', name);
}

// --- Tokens and status line -----------------------------------------------

// The sidebar line for one repo. Zero counts are left out, so a healthy repo
// reads as just its tier and the trouble stands out.
export function healthToken(repo) {
  const parts = [repo.tier_provisional ? `${repo.tier}?` : repo.tier || 'none'];
  const issues = repo.open_issues || 0;
  const bugs = repo.open_bugs || 0;
  const high = highFindings(repo);
  const ci = pct(repo.ciPassRate);
  if (issues) parts.push(`${issues} iss`);
  if (bugs) parts.push(`${bugs} bug`);
  if (high) parts.push(`${high} high`);
  if (ci !== null && ci < 90) parts.push(`ci ${ci}%`);
  return parts.join(' · ').slice(0, TOKEN_MAX);
}

// One repo as the Herdr app panel shows it. `gold` says whether to offer the
// go-for-gold button: not for Gold, nor for a provisional repo, whose only
// blocker is a scanner nobody could read.
export function appRow(repo, { url, blockers = [], unread = [], isPrivate = false }) {
  const token = healthToken(repo);
  return {
    name: repo.name, private: isPrivate, tier: repo.tier, provisional: Boolean(repo.tier_provisional),
    token: unread.length ? `${token} · ${unread.length} unread`.slice(0, TOKEN_MAX) : token,
    open_issues: repo.open_issues || 0, open_bugs: repo.open_bugs || 0, ci: pct(repo.ciPassRate),
    gold: repo.tier !== 'gold' && !repo.tier_provisional, blockers, url,
  };
}

export function statusLine(portfolio, { short = false } = {}) {
  const repos = portfolio?.repos || [];
  if (repos.length === 0) return '';
  const count = (t) => repos.filter((r) => r.tier === t && !r.tier_provisional).length;
  const high = repos.reduce((n, r) => n + highFindings(r), 0);
  const issues = repos.reduce((n, r) => n + (r.open_issues || 0), 0);
  const age = portfolio.staleness?.data_age_hours;
  const parts = short
    ? [`${count('gold')}g ${count('silver')}s`]
    : [`${count('gold')} gold`, `${count('silver')} silver`];
  if (count('bronze')) parts.push(short ? `${count('bronze')}b` : `${count('bronze')} bronze`);
  if (high) parts.push(short ? `▲${high}` : `${high} high`);
  if (!short) parts.push(`${issues} iss`);
  if (typeof age === 'number' && age >= (short ? 24 : 0)) parts.push(`data ${age}h`);
  return parts.join(' · ');
}

// --- Panes ----------------------------------------------------------------

export function renderMatrix(portfolio, paint) {
  const repos = [...(portfolio?.repos || [])].sort((a, b) => (b.commits_6mo || 0) - (a.commits_6mo || 0));
  if (repos.length === 0) return paint.dim('No portfolio data. Run the report phase or fetch origin/repo-butler-data.');
  const w = Math.min(24, Math.max(...repos.map((r) => r.name.length)) + 1);
  const lines = [paint.bold(`Portfolio ${portfolio.week || ''}`) + '  ' + paint.dim(statusLine(portfolio)), ''];
  lines.push(paint.dim(pad('repo', w) + pad('tier', 8) + lpad('iss', 4) + lpad('bug', 4) + lpad('high', 5) + '  ' + pad('ci', 15) + lpad('6mo', 5)));
  for (const r of repos) {
    const ci = pct(r.ciPassRate);
    const high = highFindings(r);
    lines.push(
      pad(r.name.slice(0, w - 1), w)
      + pad(tierPaint(r.tier, paint)(r.tier + (r.tier_provisional ? '?' : '')), 8)
      + lpad(r.open_issues ? String(r.open_issues) : paint.dim('·'), 4)
      + lpad(r.open_bugs ? paint.red(String(r.open_bugs)) : paint.dim('·'), 4)
      + lpad(high ? paint.red(String(high)) : paint.dim('·'), 5)
      + '  ' + (ci === null ? pad(paint.dim('n/a'), 15) : meter(r.ciPassRate, 10, paint) + lpad(`${ci}%`, 5))
      + lpad(String(r.commits_6mo ?? '·'), 5),
    );
  }
  return lines.join('\n');
}

// Portfolio-wide findings (standards gaps) carry tool and scope, not a repo.
export const findingTarget = (f) => f.repo || [f.tool, f.scope].filter(Boolean).join('/') || 'portfolio';

const findingLine = (f, paint) => {
  const pri = f.priority === 'high' ? paint.red('●') : f.priority === 'medium' ? paint.yellow('●') : paint.dim('●');
  const why = f.remediation?.rationale || f.remediation?.intent || '';
  return `${pri} ${pad(findingTarget(f), 22)} ${pad(f.type || '', 20)} ${paint.dim(why.slice(0, 80))}`;
};

// Why an MCP answer can't be trusted as a listing, or null when it can. The
// tools answer failures with `error` or `message` and an empty list, which
// must not read as "nothing to do".
export function unavailable(answer, listKey) {
  if (!answer) return 'no answer';
  if (answer.error) return String(answer.error);
  if (!Array.isArray(answer[listKey])) return String(answer.message || `no ${listKey} in the answer`);
  if (answer.message && !answer[listKey].length) return String(answer.message);
  return null;
}

// The Herdr app panel's listings, from the MCP answers. A list that could not be
// read is null, never empty, and `unread` names the kind of failure. A listing
// with warnings keeps what it found and is named there too.
const APP_LISTS = { repos: 'repos', findings: 'findings', prs: 'prs', stale: 'prs', campaigns: 'campaigns', watchlist: 'items' };

export function appListings(answers) {
  const lists = {};
  const unread = {};
  for (const [name, listKey] of Object.entries(APP_LISTS)) {
    const answer = answers[name];
    const incomplete = answer?.warnings?.length ? answer.warnings[0].kind ?? 'incomplete' : null;
    const failed = unavailable(answer, listKey) ? (!answer ? 'no answer' : answer.error ? 'error' : 'no data') : null;
    lists[name] = failed || (incomplete && !answer[listKey].length) ? null : answer[listKey];
    if (failed || incomplete) unread[name] = failed || incomplete;
  }
  return { lists, unread };
}

// `health` maps repo name to get_health_tier's answer: today's tier and checks,
// which the portfolio's snapshot-time `computed` block can lag behind.
export function renderGaps(findings, portfolio, paint, health = {}) {
  const lines = [paint.bold('Next tier')];
  const down = unavailable(portfolio, 'repos');
  if (down) lines.push(paint.red(`  portfolio unavailable: ${down}`));
  else if (portfolio.repos.length === 0) lines.push(paint.dim('  no repos observed yet'));
  else {
    let clear = true;
    for (const r of portfolio.repos) {
      const h = health[r.name] && !health[r.name].error ? health[r.name] : null;
      const tier = h?.tier ?? r.tier;
      const provisional = h ? Boolean(h.tier_provisional) : Boolean(r.tier_provisional);
      const next = h ? (h.needed_for_next || [])[0] : r.computed?.next_step;
      if (tier === 'gold' && !provisional) continue;
      clear = false;
      const label = tierPaint(tier, paint)(provisional ? `${tier}?` : tier);
      lines.push(`  ${pad(r.name, 22)} ${label} → ${next ? `${paint.red('✗')} ${next}` : paint.dim(provisional ? 'unconfirmed: a scanner was not read' : 'no failing check recorded')}`);
    }
    if (clear) lines.push(paint.green('  every repo is at the top tier'));
  }
  const fdown = unavailable(findings, 'findings');
  const list = fdown ? [] : findings.findings;
  // An empty ledger that came with warnings was not read in full, so it is no zero.
  const warnings = findings?.warnings || [];
  lines.push('', paint.bold(`Governance findings (${fdown || (!list.length && warnings.length) ? '?' : list.length})`));
  lines.push(...warnings.map((w) => paint.yellow(`  ! ${w.message || w.kind}`)));
  if (fdown) lines.push(paint.red(`  findings unavailable: ${fdown}`));
  else if (list.length === 0) lines.push(warnings.length ? paint.dim('  none found, but the audits were incomplete') : paint.green('  none'));
  const order = { high: 0, medium: 1, low: 2 };
  for (const f of [...list].sort((a, b) => (order[a.priority] ?? 3) - (order[b.priority] ?? 3)).slice(0, 25)) lines.push('  ' + findingLine(f, paint));
  if (list.length > 25) lines.push(paint.dim(`  … ${list.length - 25} more`));
  return lines.join('\n');
}

export function renderGovernance(prs, stale, paint) {
  // Warnings are objects ({kind, repo, message}) from some tools and strings from others.
  const text = (w) => (typeof w === 'string' ? w : `${w?.repo ? `${w.repo}: ` : ''}${w?.message || w?.kind || JSON.stringify(w)}`);
  const warn = (answer) => (answer?.warnings || []).map((w) => paint.yellow(`  ! ${text(w)}`));
  const pdown = unavailable(prs, 'prs');
  // An empty list that came with warnings was not read in full, so it is no zero.
  const count = (answer, down) => (down || (!answer.prs.length && answer.warnings?.length) ? '?' : answer.count ?? answer.prs.length);
  const lines = [paint.bold(`Open governance PRs (${count(prs, pdown)})`)];
  for (const p of pdown ? [] : prs.prs) lines.push(`  ${paint.green('●')} ${pad(p.repo || '', 22)} #${p.pr_number ?? p.number} ${p.tool || p.title || ''}`);
  if (pdown) lines.push(paint.red(`  unavailable: ${pdown}`));
  else if (!prs.prs.length) lines.push(paint.dim(prs.warnings?.length ? '  none found, but the listing was incomplete:' : '  none open'));
  lines.push(...warn(prs));
  const sdown = unavailable(stale, 'prs');
  lines.push('', paint.bold(`Stale Dependabot PRs, ${stale?.min_age_days ?? 30}+ days (${count(stale, sdown)})`));
  for (const p of sdown ? [] : stale.prs) lines.push(`  ${paint.yellow('●')} ${pad(p.repo || '', 22)} #${p.pr_number ?? p.number} ${p.title || ''} ${paint.dim(`${p.age_days ?? '?'}d`)}`);
  if (sdown) lines.push(paint.red(`  unavailable: ${sdown}`));
  else if (!stale.prs.length) lines.push(stale.warnings?.length ? paint.dim('  none found, but the listing was incomplete:') : paint.green('  none ✓'));
  lines.push(...warn(stale));
  lines.push('', paint.dim('Act on these with /repo-butler-apply in the butler tab.'));
  return lines.join('\n');
}

export function renderMonitor(monitor, watchlist, campaigns, paint) {
  const lines = [paint.bold('Monitor')];
  if (monitor?.last_run) {
    lines.push(`  last run ${monitor.last_run.replace('T', ' ').slice(0, 16)} UTC · ${monitor.total_events} events`
      + paint.dim(` · seen ${monitor.known_issues} issues, ${monitor.known_prs} PRs · tracking ${monitor.known_security_alerts} alerts`));
  } else lines.push(paint.dim('  ' + (monitor?.message || monitor?.error || 'no monitor data')));
  lines.push('', paint.bold('Campaigns'));
  const cdown = unavailable(campaigns, 'campaigns');
  if (cdown) lines.push(paint.red(`  unavailable: ${cdown}`));
  for (const c of cdown ? [] : campaigns.campaigns) {
    const miss = c.non_compliant?.length ? paint.dim(` missing: ${c.non_compliant.slice(0, 4).join(', ')}${c.non_compliant.length > 4 ? ', …' : ''}`) : '';
    lines.push(`  ${pad(c.name, 20)} ${meter((c.percentage || 0) / 100, 10, paint)} ${lpad(`${c.compliant}/${c.total}`, 5)}${miss}`);
  }
  const wdown = unavailable(watchlist, 'items');
  const items = wdown ? [] : watchlist.items;
  lines.push('', paint.bold(`Watchlist (${wdown ? '?' : watchlist.total ?? items.length})`));
  if (wdown) lines.push(paint.red(`  unavailable: ${wdown}`));
  for (const w of items.slice(0, 8)) lines.push(`  ${w.severity === 'high' ? paint.red('●') : paint.yellow('●')} ${pad(w.targetRepo || '', 20)} ${String(w.title || '').slice(0, 70)}`);
  if (items.length > 8) lines.push(paint.dim(`  … ${items.length - 8} more`));
  return lines.join('\n');
}

export function renderRepo(repo, trend, paint, health = null) {
  if (!repo) return paint.dim('Repo not in the portfolio (archived, a fork, or not observed yet).');
  const h = health && !health.error ? health : null;
  const tier = h?.tier ?? repo.tier;
  const provisional = h ? Boolean(h.tier_provisional) : Boolean(repo.tier_provisional);
  const series = trend?.series || [];
  const t = repo.traffic || {};
  const lines = [
    `${paint.bold(repo.name)}  ${tierPaint(tier, paint)(provisional ? `${tier}? (unconfirmed)` : tier)}  ★ ${repo.stars ?? 0}  ${paint.dim(repo.license || '')}`,
    paint.dim(`released ${String(repo.released_at || 'never').slice(0, 10)} · pushed ${String(repo.pushed_at || '').slice(0, 10)}`),
    '',
    `${pad(paint.dim('open issues'), 22)}${lpad(String(repo.open_issues ?? 0), 4)}  ${paint.blue(sparkline(series.map((s) => s.open_issues)))}`,
    `${pad(paint.dim('ci pass'), 22)}${lpad(`${pct(repo.ciPassRate) ?? '?'}%`, 4)}  ${paint.green(sparkline(series.map((s) => s.ci_pass_rate)))}`,
    `${pad(paint.dim('open bugs'), 22)}${lpad(String(repo.open_bugs ?? 0), 4)}`,
    `${pad(paint.dim('commits, 6 months'), 22)}${lpad(String(repo.commits_6mo ?? 0), 4)}`,
    `${pad(paint.dim('high findings'), 22)}${lpad(String(highFindings(repo)), 4)}`,
    `${pad(paint.dim('traffic, 14 days'), 22)}${t.views_14d?.count ?? 0} views · ${t.clones_14d?.count ?? 0} clones`,
  ];
  if (series.length) lines.push(paint.dim(`trend: ${series[0].week} → ${series[series.length - 1].week}`));
  const failing = (h?.checks || repo.computed?.checks || []).filter((c) => !c.passed);
  if (failing.length) {
    lines.push('', paint.bold('Failing checks'));
    for (const c of failing) lines.push(`  ${paint.red('✗')} ${c.name} ${paint.dim(`(${c.required_for})`)}`);
  }
  return lines.join('\n');
}

// --- Layout plan ----------------------------------------------------------

// One literal shell word, whatever the path holds.
export const shellQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

// What `up` should do, decided without touching herdr: which spaces exist
// (matched by label), which to create, and which repos to skip because there
// is no checkout. `existing` is herdr's workspace list; `hasDir` tests a path.
export function planLayout(config, portfolio, existing, { hasDir, home, projectsDir, repoDir }) {
  const byLabel = new Map((existing || []).map((w) => [w.label, w]));
  const exclude = new Set(config.repos.exclude || []);
  const steps = [];
  const homeCwd = repoDir;
  steps.push(byLabel.has(config.home.label)
    ? { kind: 'keep', label: config.home.label, workspaceId: byLabel.get(config.home.label).workspace_id }
    : { kind: 'create', label: config.home.label, cwd: homeCwd, tabs: config.home.tabs, home: true });
  for (const repo of portfolio?.repos || []) {
    if (exclude.has(repo.name)) continue;
    const cwd = expandPath(config.repos.checkout, { name: repo.name, home, projectsDir, repoDir });
    if (byLabel.has(repo.name)) { steps.push({ kind: 'keep', label: repo.name, workspaceId: byLabel.get(repo.name).workspace_id }); continue; }
    if (!hasDir(cwd)) { steps.push({ kind: 'skip', label: repo.name, reason: `no checkout at ${cwd}` }); continue; }
    const tabs = config.repos.tabs.map((t) => ({ ...t, panes: t.panes.map((p) => p.replaceAll('{name}', repo.name).replaceAll('${REPO}', shellQuote(repoDir))) }));
    steps.push({ kind: 'create', label: repo.name, cwd, tabs });
  }
  return steps;
}

// --- Alerts ---------------------------------------------------------------

// The state the watcher remembers between polls: one key per thing worth an
// alert. A key present now but not last time is a new alert.
//
// Returns null when either answer is unavailable, so the caller keeps its last
// good baseline instead of erasing it (which would re-alert old findings and
// hide tier drops on recovery). A provisional tier is not an observation: the
// last confirmed tier is carried forward instead. Nor is what an unread scanner
// left out: its own share of the high count, and the findings it can make
// disappear, keep what was last known, which includes an alert still waiting
// for its notification. The same goes for every finding of a repo the
// governance audits could not read.
export function alertState(portfolio, findings, previous = null) {
  if (unavailable(portfolio, 'repos') || unavailable(findings, 'findings')) return null;
  const known = { ...previous };
  for (const [key, note] of Object.entries(previous?.pending || {})) known[key] = note.value;
  const state = {};
  const held = new Set(); // `type:repo` findings whose absence proves nothing
  for (const r of portfolio.repos) {
    const key = `tier:${r.name}`;
    if (!r.tier_provisional) state[key] = r.tier;
    else if (known[key]) state[key] = known[key];
    const counts = highByScanner(r);
    for (const scanner of Object.keys(counts)) {
      if (isScannerUnreadable(r[scanner])) counts[scanner] = known[`scanners:${r.name}`]?.[scanner] || 0;
    }
    if (total(counts)) {
      state[`high:${r.name}`] = total(counts);
      state[`scanners:${r.name}`] = counts;
    }
    if (hasUnreadableScanner(r)) held.add(`open-vulnerability:${r.name}`);
    if (isScannerUnreadable(r.vulns)) held.add(`stalled-alert:${r.name}`);
    // Governance proposes neither for a provisional tier.
    if (r.tier_provisional) held.add(`tier-uplift:${r.name}`).add(`tier-regression:${r.name}`);
  }
  // null: nobody recorded what was read, so no absence proves anything.
  const coverageUnknown = findings.summary?.unreadRepos === null;
  const unreadRepos = new Set(findings.summary?.unreadRepos || []);
  for (const [key, value] of Object.entries(known)) {
    const [kind, ...rest] = key.split(':');
    if (kind === 'finding' && (coverageUnknown || held.has(rest.join(':')) || unreadRepos.has(rest.slice(1).join(':')))) state[key] = value;
  }
  for (const f of findings.findings) {
    if (f.priority === 'high') state[`finding:${f.type}:${findingTarget(f)}`] = f.remediation?.rationale || f.type;
  }
  return state;
}

const RANK = { gold: 3, silver: 2, bronze: 1, none: 0 };

export function newAlerts(previous, current) {
  if (!previous) return []; // first poll records a baseline and says nothing
  const alerts = [];
  for (const [key, value] of Object.entries(current)) {
    const [kind, ...rest] = key.split(':');
    const was = previous[key];
    if (kind === 'tier') {
      if (was && (RANK[value] ?? 0) < (RANK[was] ?? 0)) alerts.push({ key, repo: rest[0], text: `${rest[0]} dropped from ${was} to ${value}` });
    } else if (kind === 'high') {
      if (!was || value > was) alerts.push({ key, repo: rest[0], text: `${rest[0]} has ${value} critical/high finding${value === 1 ? '' : 's'}${was ? ` (was ${was})` : ''}` });
    } else if (kind === 'finding' && was === undefined) {
      const target = rest.slice(1).join(':');
      alerts.push({ key, repo: target, text: `new ${rest[0]} on ${target}: ${value}` });
    }
  }
  return alerts;
}

// The state to save before alerts are delivered: the current one, with each
// pending alert's key put back to what it was (or left out if it is new). A
// note already composed for an alert is kept, so it is not analysed again,
// unless the tier or count it was written about has since changed.
export function withheld(current, previous, alerts) {
  const saved = { ...current, pending: {} };
  for (const { key } of alerts) {
    if (previous && key in previous) saved[key] = previous[key]; else delete saved[key];
    const note = previous?.pending?.[key];
    if (note && (key.startsWith('finding:') || note.value === current[key])) saved.pending[key] = note;
  }
  return saved;
}

export function acknowledge(saved, current, { key }) {
  saved[key] = current[key];
  delete saved.pending[key];
}

// A day of the watcher's default 30-minute polls.
export const SHOW_TRIES = 48;

// Shows each alert's note, one at a time, composing it only if none was kept.
// An alert is acknowledged once its notification is shown: until then the saved
// state keeps its old value and the note, so later polls retry the notification
// alone. After SHOW_TRIES failures the note is logged and given up on. Returns
// false as soon as `owns()` says another watcher has taken over.
export async function deliverAlerts(alerts, { current, saved, owns, compose, show, save, log, warn }) {
  for (const alert of alerts) {
    if (!owns()) return false;
    let note = saved.pending[alert.key];
    if (!note) {
      const composed = await compose(alert);
      if (!owns()) return false;
      note = saved.pending[alert.key] = { value: current[alert.key], ...composed, tries: 0 };
      save(saved); // before showing, so a restart does not pay for it again
    }
    const text = `${note.title} — ${note.body}`;
    if (show(note)) {
      acknowledge(saved, current, alert);
      log(text);
    } else if (++note.tries < SHOW_TRIES) {
      warn(`could not show a notification (try ${note.tries} of ${SHOW_TRIES}): ${text}`);
    } else {
      acknowledge(saved, current, alert);
      warn(`giving up on a notification after ${SHOW_TRIES} tries: ${text}`);
    }
    save(saved);
  }
  return true;
}

// The prompt for the read-only analysis that runs before an alert is shown,
// so the notification carries a suggested next step rather than a heads-up.
export function analysisPrompt(alert) {
  return [
    `Repo Butler raised an alert: ${alert.text}.`,
    'Investigate it read-only with the repo-butler MCP tools and read-only gh commands. Do not open, comment on, label or merge anything, and do not push.',
    'Reply with only a JSON object: {"summary": one sentence on what happened and why, "next_step": the one action you recommend, in under 80 characters, "confidence": 0-10}.',
  ].join(' ');
}

// Pull the JSON object out of the agent's answer; claude --output-format json
// wraps it in { result }, and the model may add a code fence.
export function parseAnalysis(stdout) {
  let text = String(stdout || '');
  try { const outer = JSON.parse(text); if (typeof outer?.result === 'string') text = outer.result; } catch { /* plain text */ }
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    if (typeof o.next_step !== 'string' || !o.next_step.trim()) return null;
    return { summary: String(o.summary || ''), next_step: o.next_step.trim(), confidence: Number.isFinite(o.confidence) ? o.confidence : null };
  } catch { return null; }
}

export function notificationFor(alert, analysis) {
  if (!analysis) return { title: alert.text.slice(0, 80), body: 'Analysis did not finish; open the portfolio space to look.' };
  const conf = analysis.confidence === null ? '' : ` (confidence ${analysis.confidence})`;
  return { title: `${alert.repo}: ${analysis.next_step}`.slice(0, 80), body: `${analysis.summary}${conf}`.slice(0, 300) };
}
