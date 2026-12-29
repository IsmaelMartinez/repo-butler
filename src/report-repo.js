// Per-repo report generation: full dashboard and lightweight reports.

import { paginateIssues } from './github.js';
import { htmlPage } from './report-styles.js';
import {
  TIER_DISPLAY, COLOR_SUCCESS, COLOR_WARNING, COLOR_DANGER,
  isBotAuthor, escHtml, jsStr, fmt, numOr, countBy, isBlocked,
  daysAgoISO, last12Months, isReleaseExempt,
  colorByThreshold, nextTier, isCheckRequiredForTier, deployedLink, autofixActive, isScannerUnreadable,
  tierStatus, observedFailingChecks, unreadScannerNames,
} from './report-shared.js';

// Range tuples for value-to-colour mapping in per-repo dashboards.
const CYCLE_TIME_HOURS_RANGES = [
  { lt: 24, color: COLOR_SUCCESS },
  { lt: 48, color: COLOR_WARNING },
  { lt: Infinity, color: COLOR_DANGER },
];
const CONTRIBUTOR_RATIO_RANGES = [
  { lt: 1, color: 'var(--muted)' },
  { lt: 5, color: COLOR_WARNING },
  { lt: Infinity, color: COLOR_SUCCESS },
];
const PR_AGE_RANGES = [
  { lt: 14, color: 'var(--muted)' },
  { lt: 30, color: COLOR_WARNING },
  { lt: Infinity, color: COLOR_DANGER },
];
const STALE_DAYS_RANGES = [
  { lt: 14, color: 'var(--muted)' },
  { lt: 30, color: COLOR_WARNING },
  { lt: Infinity, color: COLOR_DANGER },
];
const BLOCKED_AGE_RANGES = [
  { lt: 30, color: 'var(--muted)' },
  { lt: 90, color: COLOR_WARNING },
  { lt: Infinity, color: COLOR_DANGER },
];

// --- Data fetchers for charts ---

// Most items one chart listing reads (100 to a call).
const UPDATED_LISTING_CAP = 2000;

// A /pulls or /issues listing read back to `since`, newest update first. An
// item created, merged or closed since then was also updated since then, so
// this reads all of them. `readFrom` is '' when it got that far, else the
// oldest update it read: nothing before that can be counted.
async function readUpdatedSince(gh, path, since, params) {
  const max = UPDATED_LISTING_CAP;
  const items = await gh.paginate(path, {
    params: { ...params, sort: 'updated', direction: 'desc' },
    max,
    until: page => page.at(-1).updated_at < since,
  });
  const oldest = items.at(-1)?.updated_at;
  return { items, readFrom: items.length < max || oldest < since ? '' : oldest };
}

// The chart months that were read in full. A month the listing did not reach is
// left out rather than plotted as zero.
const monthsReadFrom = readFrom => last12Months().filter(m => m.start > readFrom);

const readClosedPRs = (gh, owner, repo, since) =>
  readUpdatedSince(gh, `/repos/${owner}/${repo}/pulls`, since, { state: 'closed' });

export async function fetchMonthlyPRActivity(gh, owner, repo) {
  const since = daysAgoISO(365);
  const listing = await readClosedPRs(gh, owner, repo, since);
  const merged = listing.items.filter(pr => pr.merged_at && pr.merged_at >= since);
  const monthly = monthsReadFrom(listing.readFrom).map(({ label, start, end }) => ({
    month: label,
    count: merged.filter(pr => pr.merged_at >= start && pr.merged_at < end).length,
  }));
  const mergedPRs = merged.map(pr => ({ created_at: pr.created_at, merged_at: pr.merged_at }));
  return { monthly, mergedPRs, listing };
}

export async function fetchMonthlyIssueActivity(gh, owner, repo) {
  const since = daysAgoISO(365);
  // One listing for both series. The endpoint mixes in pull requests, which
  // count towards the cap and are dropped afterwards.
  // Issues disabled answers 410: no issues, not an unreadable list.
  const { items, readFrom } = await readUpdatedSince(gh, `/repos/${owner}/${repo}/issues`, since, { state: 'all', since })
    .catch(err => ({ items: emptyIfAbsent(err), readFrom: '' }));
  const issues = items.filter(i => !i.pull_request);
  return monthsReadFrom(readFrom).map(({ label, start, end }) => ({
    month: label,
    opened: issues.filter(i => i.created_at >= start && i.created_at < end).length,
    closed: issues.filter(i => i.closed_at && i.closed_at >= start && i.closed_at < end).length,
  }));
}

// Merged PRs per author over 90 days. `capped` means the listing stopped short
// of the window, so every count is a lower bound. `listing` lets a caller that
// has already read the closed PRs further back pass them in.
export async function fetchPRAuthors(gh, owner, repo, listing) {
  const since = daysAgoISO(90);
  const { items, readFrom } = listing ?? await readClosedPRs(gh, owner, repo, since);
  const counts = {};
  for (const pr of items) {
    if (!pr.merged_at || pr.merged_at < since) continue;
    const author = pr.user?.login || 'unknown';
    counts[author] = (counts[author] || 0) + 1;
  }
  const authors = Object.entries(counts)
    .map(([author, count]) => ({ author, count }))
    .sort((a, b) => b.count - a.count);
  return { authors, capped: readFrom > since };
}

/**
 * `.catch` handler for a REPORT listing: a 404 or 410 is the API saying the
 * list does not exist (issues disabled answers 410), which genuinely is empty.
 * Anything else (a 5xx, a malformed page, a network failure) is rethrown so
 * report.js's per-repo handler degrades the card and marks the run incomplete,
 * instead of caching "0 open PRs" read from data that was never read.
 */
export function emptyIfAbsent(err) {
  if (err?.status === 404 || err?.status === 410) return [];
  throw err;
}

export async function fetchOpenPRs(gh, owner, repo) {
  try {
    const prs = await gh.paginate(`/repos/${owner}/${repo}/pulls`, {
      params: { state: 'open', sort: 'updated', direction: 'desc' },
      max: 200,
    });
    const now = Date.now();
    return prs.map(pr => {
      const ageDays = Math.floor((now - new Date(pr.created_at).getTime()) / 86400000);
      const hasReviewRequested = (pr.requested_reviewers?.length > 0) || (pr.requested_teams?.length > 0);
      const isDraft = pr.draft;
      const labels = pr.labels?.map(l => l.name) || [];
      const isBot = isBotAuthor(pr.user?.login);
      return {
        number: pr.number,
        title: pr.title,
        author: pr.user?.login || 'unknown',
        age_days: ageDays,
        draft: isDraft,
        bot: isBot,
        labels,
        review_requested: hasReviewRequested,
        created_at: pr.created_at,
        updated_at: pr.updated_at,
      };
    });
  } catch (err) {
    return emptyIfAbsent(err);
  }
}

// The verified number of open issues, pull requests excluded. The issues
// listing mixes in pull requests and is read with a cap, so its length after
// filtering undercounts any repo with more open items than the cap (#531);
// the search API's total_count does not. Null when the total cannot be
// verified (a failed or incomplete search), never the repository's open_issues,
// which counts pull requests too. A repo with issues disabled searches to 0.
export async function fetchOpenIssueCount(gh, owner, repo) {
  try {
    const data = await gh.request('/search/issues', {
      params: { q: `repo:${owner}/${repo} is:issue is:open`, per_page: 1 },
    });
    if (data?.incomplete_results) return null;
    return Number.isInteger(data?.total_count) ? data.total_count : null;
  } catch {
    return null;
  }
}

export async function fetchWeeklyCommits(gh, owner, repo) {
  // Warm up the stats API, then fetch.
  try { await gh.request(`/repos/${owner}/${repo}/stats/participation`); } catch { /* warm-up */ }
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/stats/participation`);
    // `all`, not `owner`: the commit count beside this chart counts every
    // contributor, so an owner-only series drew a flat line for a repo active
    // through collaborators (#531).
    return data.all?.slice(-26) || [];
  } catch {
    return [];
  }
}

// --- Cycle time ---

export function computePRCycleTime(mergedPRs) {
  if (!mergedPRs || mergedPRs.length === 0) return null;
  const durations = mergedPRs
    .map(pr => (new Date(pr.merged_at) - new Date(pr.created_at)) / (1000 * 60 * 60))
    .filter(h => h >= 0)
    .sort((a, b) => a - b);
  if (durations.length === 0) return null;
  const mid = Math.floor(durations.length / 2);
  const median_hours = durations.length % 2 === 1
    ? durations[mid]
    : (durations[mid - 1] + durations[mid]) / 2;
  const p90Index = Math.ceil(durations.length * 0.9) - 1;
  const p90_hours = durations[Math.min(p90Index, durations.length - 1)];
  return { median_hours, p90_hours, sample_size: durations.length };
}

function buildCycleTimeCard(cycleTime) {
  if (!cycleTime) return '';
  const h = cycleTime.median_hours;
  const color = colorByThreshold(h, CYCLE_TIME_HOURS_RANGES);
  const label = h < 24 ? 'elite' : h < 48 ? 'good' : 'needs attention';
  const display = h < 1 ? '<1h' : h < 24 ? `${Math.round(h)}h` : `${(h / 24).toFixed(1)}d`;
  const p90 = cycleTime.p90_hours;
  const p90Display = p90 < 1 ? '<1h' : p90 < 24 ? `${Math.round(p90)}h` : `${(p90 / 24).toFixed(1)}d`;
  return `<div class="grid">
  <div class="card"><h3>PR Cycle Time (median)</h3><div class="stat" style="color:${color}">${display}</div><div class="stat-label">${label} — p90: ${p90Display} — n=${numOr(cycleTime.sample_size)}</div></div>
</div>`;
}

// --- Contributor funnel ---

export function computeContributorStats(prAuthors, stargazers) {
  const humans = prAuthors.filter(a => !isBotAuthor(a.author));
  const total = humans.length;
  const ratio = stargazers > 0 ? (total / stargazers) * 100 : 0;
  return { total, ratio: Math.round(ratio * 10) / 10 };
}

function buildContributorCard(prAuthors, stargazers, capped) {
  const stats = computeContributorStats(prAuthors, stargazers);
  const plus = capped ? '+' : '';
  const ratioColor = colorByThreshold(stats.ratio, CONTRIBUTOR_RATIO_RANGES);
  return `<h2>Contributors</h2>
<div class="grid">
  <div class="card"><h3>Unique Contributors (90d)</h3><div class="stat">${stats.total}${plus}</div><div class="stat-label">${prAuthors.filter(a => isBotAuthor(a.author)).length}${plus} bots excluded</div></div>
  <div class="card"><h3>Contributor Confidence</h3><div class="stat" style="color:${ratioColor}">${stats.ratio}%${plus}</div><div class="stat-label">unique contributors / stargazers</div></div>
</div>`;
}

// --- Velocity imbalance ---

const VELOCITY_ALERT_MONTHS = 3;
const VELOCITY_CRITICAL_MONTHS = 5;
const VELOCITY_CRITICAL_DEFICIT = 20;

function detectVelocityImbalance(issueActivity) {
  let consecutive = 0;
  let deficit = 0;
  for (let i = issueActivity.length - 1; i >= 0; i--) {
    const m = issueActivity[i];
    if (m.opened > m.closed) {
      consecutive++;
      deficit += m.opened - m.closed;
    } else {
      break;
    }
  }
  if (consecutive >= VELOCITY_ALERT_MONTHS) {
    return { alert: true, consecutive_months: consecutive, total_deficit: deficit };
  }
  return { alert: false };
}

function buildVelocityAlert(imbalance) {
  if (!imbalance.alert) return '';
  const critical = imbalance.consecutive_months >= VELOCITY_CRITICAL_MONTHS || imbalance.total_deficit > VELOCITY_CRITICAL_DEFICIT;
  const cls = critical ? ' alert-critical' : '';
  return `<div class="alert-banner${cls}">\u26a0\ufe0f Backlog pressure: issues opened have exceeded issues closed for ${imbalance.consecutive_months} consecutive months (deficit: +${imbalance.total_deficit})</div>`;
}

// --- Action items ---

// A label saying the PR is blocked, held, or waiting on someone other than the
// owner. 'awaiting review' and 'awaiting merge' wait on the owner, so a bare
// 'awaiting' is not enough to hide a PR.
const WAITING_LABEL = /(?<![a-z])blocked|on[ _-]?hold|do[ _-]?not[ _-]?merge|(?:await(?:ing)?|waiting)[ _:-]*(?:(?:on|for)[ _:-]+)?(?:user|author|reporter|contributor|upstream|feedback|response|reply|changes)/i;

export function buildActionItems(snapshot, openPRs) {
  const items = [];
  const repo = snapshot.repository;
  const now = Date.now();

  // A PR with a waiting label is parked: none of the PR lines below names it.
  const activePRs = (openPRs || []).filter(pr => !pr.labels.some(l => WAITING_LABEL.test(l)));

  // 1. PRs to look at: not draft, not bot, no review request pending. Never "merge": the open-PR listing carries no review decision, no
  // mergeability and no CI state, so changes requested or a conflict would not
  // show, and the line says so.
  const toCheck = activePRs.filter(pr =>
    !pr.draft && !pr.bot && !pr.review_requested && pr.age_days >= 1
  );
  if (toCheck.length > 0) {
    const refs = toCheck.map(pr => `<a href="https://github.com/${repo}/pull/${pr.number}">#${pr.number}</a>`).join(', ');
    items.push({
      text: `Check ${refs} — no review request pending; approval, conflicts and CI not read`,
      effort: 'quick win',
      impact: 'medium',
      priority: 3,
    });
  }

  // 2. Critical/high vulnerability alerts.
  const da = snapshot.dependabot_alerts;
  if (da && (da.critical > 0 || da.high > 0)) {
    const parts = [];
    if (da.critical > 0) parts.push(`${da.critical} critical`);
    if (da.high > 0) parts.push(`${da.high} high`);
    items.push({
      text: `Fix ${parts.join(', ')} <a href="https://github.com/${repo}/security/dependabot">vulnerability alerts</a>`,
      effort: 'moderate',
      impact: 'high',
      priority: 2,
    });
  }

  // 3. Code scanning critical/high alerts.
  const cs = snapshot.code_scanning_alerts;
  if (cs && (cs.critical > 0 || cs.high > 0)) {
    const parts = [];
    if (cs.critical > 0) parts.push(`${cs.critical} critical`);
    if (cs.high > 0) parts.push(`${cs.high} high`);
    items.push({
      text: `Fix ${parts.join(', ')} <a href="https://github.com/${repo}/security/code-scanning">code scanning alerts</a>`,
      effort: 'moderate',
      impact: 'high',
      priority: 2,
    });
  }

  // 4. Secret scanning open alerts.
  const ss = snapshot.secret_scanning_alerts;
  if (ss && ss.count > 0) {
    items.push({
      text: `Resolve ${numOr(ss.count)} open <a href="https://github.com/${repo}/security/secret-scanning">secret scanning alerts</a>`,
      effort: 'low',
      impact: 'high',
      priority: 1,
    });
  }

  // 5. PRs awaiting review for > 7 days.
  const needsReview = activePRs.filter(pr =>
    pr.review_requested && !pr.draft && !pr.bot && pr.age_days > 7
  );
  if (needsReview.length > 0) {
    const refs = needsReview.map(pr => {
      return `<a href="https://github.com/${repo}/pull/${pr.number}">#${pr.number}</a> (${pr.age_days}d)`;
    }).join(', ');
    items.push({
      text: `Review ${refs} — awaiting review`,
      effort: 'quick win',
      impact: 'medium',
      priority: 3,
    });
  }

  // 6. Stale awaiting-feedback issues (> 30 days since last update).
  const feedbackIssues = (snapshot.issues?.open || [])
    .filter(i => i.labels.some(l => l.includes('feedback')) && Math.floor((now - new Date(i.updated_at).getTime()) / 86400000) > 30);
  if (feedbackIssues.length > 0) {
    const refs = feedbackIssues.slice(0, 5).map(i =>
      `<a href="https://github.com/${repo}/issues/${i.number}">#${i.number}</a>`
    ).join(', ');
    const extra = feedbackIssues.length > 5 ? ` and ${feedbackIssues.length - 5} more` : '';
    items.push({
      text: `Close stale awaiting-feedback issues: ${refs}${extra}`,
      effort: 'quick win',
      impact: 'medium',
      priority: 4,
    });
  }

  // 7. CI failures to investigate.
  const cipr = snapshot.ci_pass_rate;
  if (cipr && cipr.pass_rate != null && cipr.pass_rate < 0.8) {
    const pct = Math.round(cipr.pass_rate * 100);
    items.push({
      text: `Investigate CI failures — pass rate at <a href="https://github.com/${repo}/actions">${pct}%</a>`,
      effort: 'moderate',
      impact: 'medium',
      priority: 5,
    });
  }

  // 8. PRs needing author rework (draft PRs that are not bot).
  const needsRework = activePRs.filter(pr => pr.draft && !pr.bot);
  if (needsRework.length > 0) {
    const refs = needsRework.map(pr =>
      `<a href="https://github.com/${repo}/pull/${pr.number}">#${pr.number}</a>`
    ).join(', ');
    items.push({
      text: `Complete draft PRs: ${refs}`,
      effort: 'moderate',
      impact: 'medium',
      priority: 6,
    });
  }

  return items.sort((a, b) => a.priority - b.priority);
}

function buildActionabilitySection(snapshot, openPRs) {
  const items = buildActionItems(snapshot, openPRs);
  if (items.length === 0) return '';

  const effortColor = { 'quick win': 'var(--color-success)', 'moderate': 'var(--color-warning)', 'significant': 'var(--color-danger)' };
  const impactColor = { 'high': 'var(--color-danger)', 'medium': 'var(--color-warning)', 'low': 'var(--muted)' };

  const rows = items.map((item, i) => `<tr>
    <td class="muted" style="font-weight:600">${i + 1}</td>
    <td>${item.text}</td>
    <td><span style="color:${effortColor[item.effort] || 'var(--muted)'}">${item.effort}</span></td>
    <td><span style="color:${impactColor[item.impact] || 'var(--muted)'}">${item.impact} impact</span></td>
  </tr>`).join('');

  return `<h2>What To Do Next <span class="muted" style="font-size:0.8rem">(${items.length} action${items.length !== 1 ? 's' : ''})</span></h2>
<div class="chart-container">
<table><thead><tr><th>#</th><th>Action</th><th>Effort</th><th>Impact</th></tr></thead>
<tbody>${rows}</tbody></table>
</div>`;
}

// --- Health tier section ---

function snapshotToTierInput(snapshot) {
  const cp = snapshot.community_profile;
  const da = snapshot.dependabot_alerts;
  return {
    // `?? null` preserves the tri-state into computeHealthTier, where an unknown
    // fails both CI checks (correctly — gold is not awarded without evidence)
    // but stays distinguishable from a real 0 for the render and regression paths.
    ci: snapshot.summary?.ci_workflows ?? null,
    license: snapshot.license ?? (cp?.files?.license ? 'present' : 'None'),
    // Tri-state like ci above: an unverified count (null, #531) must fail the
    // issue-count check, not read as 0 and pass it.
    open_issues: snapshot.summary?.open_issues ?? null,
    open_bugs: snapshot.summary?.open_bugs ?? null,
    pushed_at: snapshot.pushed_at ?? null,
    released_at: snapshot.releases?.[0]?.published_at ?? null,
    communityHealth: cp?.health_percentage ?? null,
    vulns: da,
    commits: snapshot.summary?.recently_merged_prs || 0,
    codeScanning: snapshot.code_scanning_alerts ?? null,
    secretScanning: snapshot.secret_scanning_alerts ?? null,
  };
}

// Tier-table annotations for one scanner summary: null (not available) is
// omitted, an unreadable read is named as unavailable, a read shows its count.
const scannerLabel = (s, name) => (s == null ? null : isScannerUnreadable(s) ? `${name} unavailable` : name);
const scannerCount = (s, noun) => (s == null ? null : isScannerUnreadable(s) ? `${noun} unavailable` : `${numOr(s.count)} ${noun}`);

function buildHealthTierSection(snapshot, config, healthData = {}) {
  const input = snapshotToTierInput(snapshot);
  const repoName = snapshot.repository?.split('/')[1] || '';
  const { tier, checks, provisional } = tierStatus(input, { releaseExempt: isReleaseExempt(repoName, config) });
  // Matches the dashboard (#477): a provisional tier is Unconfirmed, and a
  // check that failed only because a scanner went unread is shown as unknown
  // (?) rather than failed, and is never listed as work to reach the next tier.
  const color = provisional ? 'var(--muted)' : `var(--tier-${tier}-text)`;
  const display = provisional ? 'Unconfirmed' : (TIER_DISPLAY[tier] || 'Unranked');
  const observed = observedFailingChecks(input, checks);
  const unobserved = new Set(checks.filter(c => !c.passed && !observed.includes(c)).map(c => c.name));
  const unreadLine = provisional
    ? `<div class="muted" style="font-size:0.85rem">Gold on every check that could be read \u00b7 ${escHtml(unreadScannerNames(input).join(', '))} unread</div>`
    : '';

  const next = nextTier(tier);
  const failedForNext = next
    ? observed.filter(c => isCheckRequiredForTier(c, next))
    : [];

  const checkRows = checks.map(c => {
    const unknown = unobserved.has(c.name);
    const icon = c.passed ? '\u2713' : unknown ? '?' : '\u2717';
    const iconColor = c.passed ? 'var(--color-success)' : unknown ? 'var(--muted)' : 'var(--color-danger)';
    const tierLabel = c.required_for === 'gold' ? 'Gold' : c.required_for === 'silver' ? 'Silver' : 'Bronze';
    const detail = healthData[c.name] || '';
    const detailHtml = detail ? `<span class="muted">${escHtml(detail)}</span>` : '';
    return `<tr>
      <td style="color:${iconColor};font-weight:600;text-align:center">${icon}</td>
      <td>${c.name}</td>
      <td><span class="tier-badge tier-${c.required_for}">${tierLabel}</span></td>
      <td>${detailHtml}</td></tr>`;
  }).join('');

  const nextTierHtml = next && failedForNext.length > 0
    ? `<div style="margin-top:1rem;padding:1rem;background:var(--bg);border-radius:6px;border:1px solid var(--border)">
<div class="muted" style="font-size:0.85rem;margin-bottom:0.5rem">To reach <span class="tier-badge tier-${next}">${TIER_DISPLAY[next]}</span>:</div>
${failedForNext.map(c => `<div class="text-danger" style="font-size:0.85rem;margin-left:0.5rem">\u2717 ${c.name}</div>`).join('')}
</div>`
    : tier === 'gold' ? '<div class="text-success" style="margin-top:1rem;font-size:0.85rem">All criteria met. This repo has achieved Gold tier.</div>' : '';

  // Dependabot autofix is a governance annotation, not a tier check (ADR-012 —
  // an open critical/high alert still drops the tier regardless of autofix
  // state), so it renders as a small line under the tier badge rather than a
  // row in the criteria table above.
  const autofixLine = buildDependabotAutofixLine(snapshot.summary?.automated_security_fixes_active);

  return `<h2>Health Tier</h2>
<div class="chart-container" style="text-align:center;padding-bottom:0.5rem">
<div style="font-size:3rem;font-weight:700;color:${color}">${display}</div>
${unreadLine}
${autofixLine}
<table style="margin-top:1rem;text-align:left"><thead><tr><th></th><th>Criteria</th><th>Required</th><th>Detail</th></tr></thead>
<tbody>${checkRows}</tbody></table>
${nextTierHtml}
</div>`;
}

// --- Dependabot autofix indicators ---

// Dependabot automated-security-fixes tri-state (ADR-012 Phase 3) mapped to
// display text/colour, shared by the lightweight-card stat card and the Health
// Tier section's inline indicator so both per-repo render paths agree —
// consistent with the portfolio governance column's autofix cell
// (report-portfolio.js buildGovernanceSection). `active` is
// summary.automated_security_fixes_active: true = the setting is on, false =
// off/paused, null = unreadable or never fetched (e.g. lightweight cards for
// quiet repos). The SETTING only: "on" is not "in flight" — GitHub may open no
// PR at all (no patched version, unreachable by update) — so that word is left
// to the portfolio's open-vulnerability finding, which carries the evidence
// (fixInFlight, governance.js).
function dependabotAutofixState(active) {
  if (active === true) return { short: 'On', text: 'automated security fixes on', color: COLOR_SUCCESS, detail: 'GitHub may open bump PRs; whether they land is in Governance' };
  if (active === false) return { short: 'Not driven', text: 'not driven', color: COLOR_DANGER, detail: 'not being driven to resolution' };
  return { short: 'Unknown', text: 'unknown', color: 'var(--muted)', detail: 'state unavailable' };
}

export function buildDependabotAutofixCard(active) {
  const s = dependabotAutofixState(active);
  return `<div class="card"><h3>Dependabot Autofix</h3>
<div class="stat" style="color:${s.color}">${s.short}</div>
<div class="stat-label">${s.detail}</div></div>`;
}

function buildDependabotAutofixLine(active) {
  const s = dependabotAutofixState(active);
  return `<div class="muted" style="font-size:0.85rem;margin-top:0.25rem">Dependabot autofix: <span style="color:${s.color}">${s.text}</span></div>`;
}

// --- PR triage ---

function buildPRTriageSection(openPRs, repoFullName) {
  if (!openPRs || openPRs.length === 0) return '';

  const rows = openPRs.map(pr => {
    const stale = pr.age_days >= 30;
    const ageColor = colorByThreshold(pr.age_days, PR_AGE_RANGES);
    const authorDisplay = pr.bot ? `<span class="muted">${escHtml(pr.author)}</span>` : escHtml(pr.author);
    const labels = pr.labels.map(l => `<span style="background:var(--border);padding:0.1rem 0.4rem;border-radius:4px;font-size:0.7rem">${escHtml(l)}</span>`).join(' ');
    const draftBadge = pr.draft ? '<span class="muted" style="font-size:0.7rem"> draft</span>' : '';

    return `<tr>
      <td><a href="https://github.com/${repoFullName}/pull/${numOr(pr.number)}">#${numOr(pr.number)}</a>${draftBadge}</td>
      <td>${escHtml(pr.title.length > 60 ? pr.title.slice(0, 58) + '…' : pr.title)}</td>
      <td>${authorDisplay}</td>
      <td style="color:${ageColor}">${numOr(pr.age_days)}d</td>
      <td>${labels || '—'}</td></tr>`;
  }).join('');

  const toReview = openPRs.filter(pr => pr.review_requested && !pr.draft && !pr.bot).length;
  const drafts = openPRs.filter(pr => pr.draft).length;
  const botPRs = openPRs.filter(pr => pr.bot).length;
  const stale = openPRs.filter(pr => pr.age_days >= 30).length;

  const summary = [
    `${openPRs.length} open`,
    toReview > 0 ? `${toReview} awaiting review` : null,
    drafts > 0 ? `${drafts} draft` : null,
    botPRs > 0 ? `${botPRs} bot` : null,
    stale > 0 ? `<span class="text-danger">${stale} stale</span>` : null,
  ].filter(Boolean).join(', ');

  return `<h2>Open Pull Requests <span class="muted" style="font-size:0.8rem">(${summary})</span></h2>
<div class="chart-container">
<table><thead><tr><th>PR</th><th>Title</th><th>Author</th><th>Age</th><th>Labels</th></tr></thead>
<tbody>${rows}</tbody></table>
</div>`;
}

// --- Staleness / issue triage ---

const UPSTREAM_KEYWORDS = ['electron', 'chromium', 'upstream', 'webkit', 'node.js', 'v8', 'wayland', 'pipewire', 'xdg', 'gtk', 'libnotify', 'dbus', 'fedora', 'ubuntu'];

function classifyBlocker(title, labels) {
  const text = title.toLowerCase();
  if (UPSTREAM_KEYWORDS.some(k => text.includes(k))) return 'upstream';
  if (labels.some(l => l.toLowerCase().includes('upstream'))) return 'upstream';
  if (labels.some(l => l.toLowerCase().includes('depends') || l.toLowerCase().includes('dependency'))) return 'dependency';
  if (text.includes('depends on') || text.includes('blocked by') || text.includes('waiting for')) return 'dependency';
  return 'unknown';
}

function buildStalenessSection(snapshot) {
  const issues = snapshot.issues?.open || [];
  if (issues.length === 0) return '';

  const now = Date.now();
  const feedbackIssues = issues
    .filter(i => i.labels.some(l => l.includes('feedback')))
    .map(i => ({ ...i, stale_days: Math.floor((now - new Date(i.updated_at).getTime()) / 86400000) }))
    .sort((a, b) => b.stale_days - a.stale_days);

  const blockedIssues = issues
    .filter(i => isBlocked(i.labels))
    .map(i => ({ ...i, age_days: Math.floor((now - new Date(i.created_at).getTime()) / 86400000) }))
    .sort((a, b) => b.age_days - a.age_days);

  if (feedbackIssues.length === 0 && blockedIssues.length === 0) return '';

  let html = '<h2>Issue Triage</h2>';

  if (feedbackIssues.length > 0) {
    const critical = feedbackIssues.filter(i => i.stale_days >= 30).length;
    const feedbackRows = feedbackIssues.map(i => {
      const color = colorByThreshold(i.stale_days, STALE_DAYS_RANGES);
      return `<tr>
        <td><a href="https://github.com/${snapshot.repository}/issues/${numOr(i.number)}">#${numOr(i.number)}</a></td>
        <td>${escHtml(i.title.length > 55 ? i.title.slice(0, 53) + '…' : i.title)}</td>
        <td style="color:${color}">${numOr(i.stale_days)}d</td>
        <td>${numOr(i.comments)}</td></tr>`;
    }).join('');

    html += `<div class="chart-container">
<div class="chart-title">Awaiting Feedback <span class="muted" style="font-size:0.8rem">(${feedbackIssues.length} issues${critical > 0 ? `, <span class="text-danger">${critical} stale 30d+</span>` : ''})</span></div>
<table><thead><tr><th>Issue</th><th>Title</th><th>Waiting</th><th>Comments</th></tr></thead>
<tbody>${feedbackRows}</tbody></table>
</div>`;
  }

  if (blockedIssues.length > 0) {
    const classified = blockedIssues.map(i => ({ ...i, reason: classifyBlocker(i.title, i.labels) }));
    const blockedRows = classified.map(i => {
      const color = colorByThreshold(i.age_days, BLOCKED_AGE_RANGES);
      const reasonColor = i.reason === 'upstream' ? 'var(--color-warning)' : i.reason === 'dependency' ? 'var(--link)' : 'var(--muted)';
      return `<tr>
        <td><a href="https://github.com/${snapshot.repository}/issues/${numOr(i.number)}">#${numOr(i.number)}</a></td>
        <td>${escHtml(i.title.length > 55 ? i.title.slice(0, 53) + '…' : i.title)}</td>
        <td style="color:${reasonColor}">${i.reason}</td>
        <td style="color:${color}">${numOr(i.age_days)}d</td>
        <td>${numOr(i.comments)}</td></tr>`;
    }).join('');

    const upstreamCount = classified.filter(i => i.reason === 'upstream').length;
    const blockedSummary = upstreamCount > 0 ? `${blockedIssues.length} total, ${upstreamCount} upstream` : `${blockedIssues.length}`;

    html += `<div class="chart-container">
<div class="chart-title">Blocked Issues <span class="muted" style="font-size:0.8rem">(${blockedSummary})</span></div>
<table><thead><tr><th>Issue</th><th>Title</th><th>Blocked on</th><th>Age</th><th>Comments</th></tr></thead>
<tbody>${blockedRows}</tbody></table>
</div>`;
  }

  return html;
}

// --- Calendar heatmap ---

function buildCalendarHeatmap(weeklyCommits) {
  if (!weeklyCommits || weeklyCommits.length === 0) return '';
  const max = Math.max(...weeklyCommits);
  function cellColor(count) {
    if (count === 0) return 'var(--surface-2)';
    const ratio = count / max;
    if (ratio <= 0.25) return 'var(--hm1)';
    if (ratio <= 0.5) return 'var(--hm2)';
    if (ratio <= 0.75) return 'var(--hm3)';
    return 'var(--hm4)';
  }
  const cells = weeklyCommits.map((count, i) =>
    `<div class="heatmap-cell" style="background:${cellColor(count)}" title="Week ${i + 1}: ${numOr(count)} commits"></div>`
  ).join('');
  const labels = weeklyCommits.map((_, i) => {
    if (i % 4 !== 0) return '<span></span>';
    const d = new Date(); d.setDate(d.getDate() - (weeklyCommits.length - 1 - i) * 7);
    return `<span>${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })}</span>`;
  }).join('');
  return `<h2>Commit Activity (${weeklyCommits.length} weeks)</h2>
<div class="chart-container"><div class="chart-title">Weekly Commits</div>
<div class="heatmap" style="grid-template-columns:repeat(${weeklyCommits.length},12px)">${cells}</div>
<div class="heatmap-labels" style="grid-template-columns:repeat(${weeklyCommits.length},12px)">${labels}</div>
</div>`;
}

// --- HTML generators ---

export function generateRepoReport(snapshot, prActivity, issueActivity, prAuthors, trends, openPRs = [], cycleTime = null, weeklyCommits = [], depSummary = null, libyear = null, config = {}, assessment = null) {
  const s = snapshot.summary;
  const releases = snapshot.releases || [];

  // Everything below is written into an inline <script>. Labels go through
  // jsStr and counts through numOr, so a value read back from the data branch
  // cannot close the script element or carry markup, whatever its type.
  const prMonths = prActivity.map(m => jsStr(m.month)).join(',');
  const prCounts = prActivity.map(m => numOr(m.count)).join(',');
  const issueMonths = issueActivity.map(m => jsStr(m.month)).join(',');
  const issueOpened = issueActivity.map(m => numOr(m.opened)).join(',');
  const issueClosed = issueActivity.map(m => numOr(m.closed)).join(',');

  const relData = releases.slice(0, 20).map(r => ({
    tag: r.tag, date: r.published_at?.split('T')[0] || '',
  }));
  const relDays = relData.map((r, i) => {
    if (i === 0) return 0;
    return Math.round((new Date(relData[i - 1].date) - new Date(r.date)) / 86400000);
  });

  const now = new Date().toISOString().split('T')[0];
  // A capped read is a lower bound, never a total.
  const mergedPlus = s.merged_capped ? '+' : '';
  const samplePlus = s.open_issues_sample_capped ? '+' : '';

  // Build trends chart section if we have 2+ weeks of data.
  const hasTrends = trends && trends.weeks && trends.weeks.length >= 2;
  const trendsHtml = hasTrends ? `
<h2>Trends <span style="font-size:0.8rem;color:${trends.direction === 'growing' ? 'var(--color-danger)' : trends.direction === 'shrinking' ? 'var(--color-success)' : 'var(--muted)'}">(issues ${trends.direction})</span></h2>
<div class="chart-container"><div class="chart-title">Weekly Trends — Open Issues</div><canvas id="trendsChart"></canvas></div>` : '';

  // Assessment narrative from the ASSESS phase (LLM-generated, sanitised before render).
  const assessmentHtml = assessment
    ? `<h2>Assessment</h2>
<div class="chart-container">${assessment.split(/\n{2,}/).map(p => `<p style="margin:0 0 0.75rem 0">${escHtml(p.trim()).replace(/\n/g, '<br>')}</p>`).join('')}</div>`
    : '';

  const hasMergedPrData = hasTrends && trends.weeks.some(w => w.merged_prs > 0);
  const mergedPrDataset = hasMergedPrData ? `,{label:'Merged PRs',data:[${trends.weeks.map(w => numOr(w.merged_prs)).join(',')}],borderColor:__C.line,backgroundColor:__C.line+'1a',fill:true,tension:0.3,pointRadius:4,yAxisID:'y1'}` : '';
  const mergedPrScale = hasMergedPrData ? `,y1:{type:'linear',position:'right',beginAtZero:true,grid:{drawOnChartArea:false},title:{display:true,text:'Merged PRs'}}` : '';
  const trendsJs = hasTrends ? `
new Chart(document.getElementById('trendsChart'),{type:'line',data:{labels:[${trends.weeks.map(w => jsStr(w.week)).join(',')}],datasets:[{label:'Open Issues',data:[${trends.weeks.map(w => numOr(w.open_issues, 'null')).join(',')}],borderColor:__C.danger,backgroundColor:__C.danger+'1a',fill:true,tension:0.3,pointRadius:4,yAxisID:'y'}${mergedPrDataset}]},options:{responsive:true,plugins:{legend:{position:'top'}},scales:{y:{type:'linear',position:'left',beginAtZero:true,grid:{},title:{display:true,text:'Open Issues'}}${mergedPrScale},x:{grid:{display:false}}}}});` : '';

  // Build healthData annotations for the tier table
  const cp = snapshot.community_profile;
  const da = snapshot.dependabot_alerts;
  const cs = snapshot.code_scanning_alerts;
  const ss = snapshot.secret_scanning_alerts;
  const cipr = snapshot.ci_pass_rate;
  const healthData = {
    // ci_workflows is tri-state: null means the workflow listing was never read,
    // and the check fails for want of evidence rather than because the repo has
    // no CI. Saying "0 workflows" there states a fact nobody observed — same
    // reason open_bugs renders 'unavailable' below.
    'Has CI workflows (2+)': s.ci_workflows == null ? 'unavailable' : `${numOr(s.ci_workflows)} workflows${cipr?.pass_rate != null ? ', ' + Math.round(cipr.pass_rate * 100) + '% pass' : ''}`,
    'Has CI workflows': s.ci_workflows == null ? 'unavailable' : `${numOr(s.ci_workflows)} workflows`,
    'Has a license': snapshot.license || '—',
    'Fewer than 10 open bugs': s.open_bugs != null ? `${numOr(s.open_bugs)} bugs` : 'unavailable',
    'Fewer than 20 open issues': s.open_issues == null ? 'unavailable' : `${numOr(s.open_issues)} issues`,
    'Release in the last 90 days': s.latest_release !== 'none' ? s.latest_release : '—',
    'Community health above 80%': cp ? `${cp.health_percentage}%` : '—',
    'Community health above 50%': cp ? `${cp.health_percentage}%` : '—',
    // An unreadable scanner (#452) has no count; name it as unavailable rather
    // than dropping it (that would read as "not enabled") or printing undefined.
    'Security scanning configured': [scannerLabel(da, 'Dependabot'), scannerLabel(cs, 'Code Scanning'), scannerLabel(ss, 'Secret Scanning')].filter(Boolean).join(' + ') || 'none',
    'Zero critical/high security findings': [scannerCount(da, 'vuln'), scannerCount(cs, 'code'), scannerCount(ss, 'secret')].filter(Boolean).join(', ') || '—',
    'Activity in the last 6 months': snapshot.pushed_at ? `pushed ${Math.floor((Date.now() - new Date(snapshot.pushed_at).getTime()) / 86400000)}d ago` : '—',
    'Some activity (within 1 year)': snapshot.pushed_at ? `pushed ${Math.floor((Date.now() - new Date(snapshot.pushed_at).getTime()) / 86400000)}d ago` : '—',
  };

  const prTriageHtml = (buildPRTriageSection(openPRs, snapshot.repository) || '').replace(/<h2>/g, '<h3>').replace(/<\/h2>/g, '</h3>');
  const stalenessHtml = (buildStalenessSection(snapshot) || '').replace(/<h2>/g, '<h3>').replace(/<\/h2>/g, '</h3>');
  const openWorkHtml = prTriageHtml || stalenessHtml
    ? `<h2>Open Work</h2>${prTriageHtml}${stalenessHtml}`
    : '<h2>Open Work</h2><p class="muted" style="font-size:0.9rem">No open work</p>';

  const liveSite = deployedLink(snapshot.meta?.homepage, 'live site ↗');
  const body = `<h1><a href="https://github.com/${snapshot.repository}" class="repo-link">${snapshot.repository} <svg height="24" width="24" viewBox="0 0 16 16"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg></a></h1>
<div class="subtitle">${fmt(snapshot.meta?.stars)} stars · ${fmt(snapshot.meta?.forks)} forks · ${fmt(snapshot.meta?.watchers)} watchers — ${now} — <a href="index.html">portfolio</a> — <a href="digest.html">digest</a>${liveSite ? ` — ${liveSite}` : ''}</div>
<div class="grid">
  <div class="card"><h3>Open Issues</h3><div class="stat">${numOr(s.open_issues, '—')}</div><div class="stat-label">${numOr(s.blocked_issues)}${samplePlus} blocked, ${numOr(s.awaiting_feedback)}${samplePlus} awaiting feedback</div></div>
  <div class="card"><h3>PRs Merged (90d)</h3><div class="stat">${numOr(s.recently_merged_prs)}${mergedPlus}</div><div class="stat-label">${numOr(s.human_prs)}${mergedPlus} human, ${numOr(s.bot_prs)}${mergedPlus} bot</div></div>
  <div class="card"><h3>Releases</h3><div class="stat">${numOr(s.releases)}${s.releases_capped ? '+' : ''}</div><div class="stat-label">Latest: ${escHtml(String(s.latest_release ?? 'none'))}</div></div>
</div>
${buildActionabilitySection(snapshot, openPRs)}
${buildHealthTierSection(snapshot, config, healthData)}
${buildVelocityAlert(detectVelocityImbalance(issueActivity))}
${assessmentHtml}
${trendsHtml}
${openWorkHtml}
<details><summary>Activity History</summary>
${buildCycleTimeCard(cycleTime)}
<div class="chart-container"><div class="chart-title">Merged PRs per Month</div><canvas id="prChart"></canvas></div>
<div class="chart-container"><div class="chart-title">Issues Opened vs Closed per Month</div><canvas id="issueChart"></canvas></div>
<h2>Release Cadence</h2>
<div class="chart-container"><div class="chart-title">Days Between Releases</div><canvas id="releaseChart"></canvas></div>
${buildCalendarHeatmap(weeklyCommits)}
</details>
<details><summary>Community</summary>
${buildContributorCard(prAuthors, snapshot.meta?.stars || 0, s.merged_capped)}
</details>`;
  const charts = `new Chart(document.getElementById('prChart'),{type:'bar',data:{labels:[${prMonths}],datasets:[{label:'Merged PRs',data:[${prCounts}],backgroundColor:__C.heather+'b3',borderRadius:4}]},options:{responsive:true,plugins:{legend:{display:false}},scales:{y:{beginAtZero:true,grid:{}},x:{grid:{display:false}}}}});
new Chart(document.getElementById('issueChart'),{type:'line',data:{labels:[${issueMonths}],datasets:[{label:'Opened',data:[${issueOpened}],borderColor:__C.danger,backgroundColor:__C.danger+'1a',fill:true,tension:0.3,pointRadius:4},{label:'Closed',data:[${issueClosed}],borderColor:__C.success,backgroundColor:__C.success+'1a',fill:true,tension:0.3,pointRadius:4}]},options:{responsive:true,plugins:{legend:{position:'top'}},scales:{y:{beginAtZero:true,grid:{}},x:{grid:{display:false}}}}});
new Chart(document.getElementById('releaseChart'),{type:'bar',data:{labels:[${relData.map(r => jsStr(r.tag)).join(',')}],datasets:[{label:'Days',data:[${relDays.join(',')}],backgroundColor:__C.success+'b3',borderRadius:3}]},options:{responsive:true,plugins:{legend:{display:false}},scales:{y:{beginAtZero:true,grid:{},title:{display:true,text:'Days'}},x:{ticks:{maxRotation:45},grid:{display:false}}}}});${trendsJs}`;
  return htmlPage({ title: `${snapshot.repository} — Health Report`, body, charts });
}

// `degraded: true` is the light card REPORT falls back to when a repo's chart
// data could not be read on this run. That repo may well have plenty of
// commits, so the low-activity explanation would be false and would hide why
// the charts are missing; the degraded copy says what actually happened.
export function generateLightRepoReport(owner, repo, details, { degraded = false } = {}) {
  const now = new Date().toISOString().split('T')[0];
  const pushed = repo.pushed_at?.split('T')[0] || 'unknown';
  const commits = details?.commits || 0;
  // Tri-state, like autofix below: an unread workflow listing renders as '—',
  // never as 0, which would assert the repo has no CI.
  const ci = details?.ci ?? null;
  const license = details?.license || 'None';
  // details.autofix is the raw { enabled, paused } | null state (fetchPortfolioDetails);
  // derive the same tri-state buildRepoSnapshot computes for the full-dashboard path.
  const autofix = autofixActive(details?.autofix);
  // Only an issue count the details read: never repo.open_issues, which counts
  // pull requests too (#531). Unknown, or no details at all, renders as '—'.
  const openIssues = details && Object.hasOwn(details, 'open_issues') ? details.open_issues : null;

  const liveSite = deployedLink(repo.homepage, 'live site ↗');
  const body = `<h1>${escHtml(repo.name)}</h1>
<div class="subtitle">${escHtml(repo.description || 'No description')} — ${now} — <a href="index.html">portfolio view</a>${liveSite ? ` — ${liveSite}` : ''}</div>
<div class="grid">
  <div class="card"><h3>Language</h3><div class="stat stat-sm">${repo.language ? escHtml(repo.language) : '—'}</div></div>
  <div class="card"><h3>Stars</h3><div class="stat">${repo.stars}</div><div class="stat-label">${repo.forks} forks</div></div>
  <div class="card"><h3>Open Issues</h3><div class="stat">${openIssues ?? '—'}</div></div>
  <div class="card"><h3>Commits (6mo)</h3><div class="stat">${commits}</div></div>
  <div class="card"><h3>CI Workflows</h3><div class="stat">${ci ?? '—'}</div></div>
  <div class="card"><h3>Last Push</h3><div class="stat stat-sm">${pushed}</div></div>
  ${buildDependabotAutofixCard(autofix)}
</div>
<div class="chart-container muted" style="text-align:center;padding:3rem">
  ${degraded
    ? 'Chart data could not be read on this run; it will be retried next run.'
    : 'This repo has fewer than 10 commits in the last 6 months.<br>\n  Full charts are generated for repos with more activity.'}
</div>
<p style="text-align:center;margin-top:2rem"><a href="https://github.com/${owner}/${escHtml(repo.name)}">View on GitHub</a></p>`;
  // Route through htmlPage so light cards get the same theme toggle, persisted
  // theme restore, and color-scheme meta as the full reports.
  return htmlPage({ title: `${owner}/${repo.name}`, body });
}
