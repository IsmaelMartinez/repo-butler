// Shared helpers and constants used by report-repo.js, report-portfolio.js and report-portfolio-data.js.

import { safeDeployedUrl } from './safety.js';

export const SIX_MONTHS_AGO = new Date(Date.now() - 180 * 86400000);
export const ONE_YEAR_AGO = new Date(Date.now() - 365 * 86400000);

export const TIER_DISPLAY = { gold: 'Gold', silver: 'Silver', bronze: 'Bronze', none: 'Unranked' };
// Ordinal rank for comparing tiers — shared by the dashboard's "since the last
// run" strip and the governance tier-regression detector (down = rank fell).
export const TIER_RANK = { none: 0, bronze: 1, silver: 2, gold: 3 };
const TIER_COLORS = { gold: '#ffd700', silver: '#c0c0c0', bronze: '#cd7f32', none: '#6e7681' };

// Return the next tier above `tier` in the gold > silver > bronze > none ladder,
// or null if `tier` is already 'gold' (or unrecognised).
export function nextTier(tier) {
  if (tier === 'none') return 'bronze';
  if (tier === 'bronze') return 'silver';
  if (tier === 'silver') return 'gold';
  return null;
}

// True if a check counts toward reaching `tier`. Gold tier inherits silver
// requirements (a Gold repo must pass everything Silver requires plus the
// Gold-specific checks), so a check.required_for of 'silver' also counts
// when targeting 'gold'. Centralised here so the rule lives in one place.
export function isCheckRequiredForTier(check, tier) {
  if (check.required_for === tier) return true;
  if (tier === 'gold' && check.required_for === 'silver') return true;
  return false;
}
export const COLOR_SUCCESS = 'var(--color-success)';
export const COLOR_WARNING = 'var(--color-warning)';
export const COLOR_DANGER = 'var(--color-danger)';
export const REPO_EXCLUSION_PATTERNS = ['shadow', 'test-repo'];

// True when a repo name matches any exclusion pattern (test/shadow repos that
// should be filtered out of dashboards, governance, MCP listings, etc.).
export function isExcludedRepo(name) {
  return REPO_EXCLUSION_PATTERNS.some(p => name.includes(p));
}

// Bumped when cached repo `details` shape or its derivation logic changes,
// so existing per-repo cache entries are recomputed even if pushed_at is unchanged.
// v3: added hasAutoMergeWorkflow + allowAutoMerge to details (dependabot-auto-merge standard).
// v4: added hasCodeowners + hasSecurityPolicy to details (codeowners + security-md standards).
// v5: added hasCopilotReview to details (code-review-bot standard).
// v6: added hasReleaseWorkflow to details (release-cadence standard).
// v7: added hasOsvScanner to details (osv-scanner standard).
// v8: hasAutoMergeWorkflow moved from the workflows registration listing to the
//     default-branch contents read, and became tri-state — a cached v7 boolean
//     would otherwise be trusted as a known verdict when it may be a phantom.
//
// `autofix` (ADR-012 Phase 3) and `hasCopilotReview` are both repo-settings
// toggles that can flip without a push or an open-issue-count change, so a
// cache-key match can never guarantee either is still current. hasCopilotReview
// still needed its one-time v5 bump above — that backfilled cache entries that
// predated the field entirely — but neither field needs a bump on every
// subsequent GitHub-side change: fetchPortfolioDetails's cache-hit path in
// report-portfolio-data.js re-reads both live on every hit and merges the result
// into a copy of the cached details, so they never go stale between bumps.
// This is the cache-refresh convention: a settings-toggle field gets a live
// read on every cache hit instead of a fresh version bump each time the
// underlying GitHub setting can change.
// v9: hasCopilotReview became TRI-STATE. Same reason v8 was needed for
// hasAutoMergeWorkflow — a cached v8 `false` may be a PHANTOM, written by the
// old code which absorbed every unreadable ruleset scan into `false`. Without
// the bump the new last-known-value fallback would resolve today's honest
// `null` to that phantom and serve it as a known verdict, reporting a
// code-review-bot gap for a compliant repo — one that can never clear, because
// the cache entry survives until the repo's next push and the apply path now
// fail-closed-skips rather than correcting anything. A tri-state conversion of
// a cached field always needs the bump; the live re-read convention below
// keeps it current AFTERWARDS, it cannot launder what is already stored.
// v10: open_issues became TRI-STATE (#531). A failed open-issues listing used
// to fall back to GitHub's combined issues+PRs count, and a cached v9 entry may
// hold that mixed number as if it were an issue count. Chart data also gained
// openIssueCount, a verified issue-only total, which a v9 entry lacks.
// v11: chartData's merged-PR, issue and release reads go back far enough for the
// figures they claim; a v10 entry holds capped counts printed as totals.
// v12: hasCodeowners and hasSecurityPolicy became TRI-STATE. A cached v11 `false`
// may be a failed directory listing.
export const REPO_CACHE_SCHEMA_VERSION = 12;

// The open-issue count to show or score for a repo. A details object that read
// the listing owns the answer, even when that answer is null (unknown): the
// repository's own open_issues counts issues AND pull requests, so falling back
// to it would put a mixed number where an issue count belongs (#531). Only a
// repo with no details at all (past the detail cap) keeps the repository count,
// as before; nothing better was ever read for it.
export function openIssuesOf(details, repo) {
  if (details && Object.hasOwn(details, 'open_issues')) return details.open_issues ?? null;
  return repo?.open_issues ?? 0;
}

// True for releases that are actually published. GitHub returns drafts (with
// null published_at) at the top of /releases when ordered by created_at, so
// `releases[0]` without this filter can land on an unpublished draft.
// The portfolio shape of one repo, from a raw GitHub repository object (any of
// the discovery endpoints) plus its optional languages byte map. observe.js
// builds `portfolio.repos`/`privateRepos` with it, and render-api.js exports it
// so an external caller that discovers repos itself (the private view, ADR-018)
// feeds the renderers exactly the shape the pipeline does.
export function toPortfolioRepo(r, languages = null) {
  return {
    id: r.id,
    full_name: r.full_name,
    name: r.name,
    description: r.description,
    language: r.language,
    languages,
    stars: r.stargazers_count,
    forks: r.forks_count,
    open_issues: r.open_issues_count,
    pushed_at: r.pushed_at,
    archived: r.archived,
    fork: r.fork,
    license: r.license?.spdx_id || null,
    homepage: r.homepage || null,
    has_issues: r.has_issues,
    default_branch: r.default_branch,
    topics: r.topics || [],
    private: !!r.private,
    visibility: r.visibility || (r.private ? 'private' : 'public'),
  };
}

export function isPublishedRelease(rel) {
  return !rel.draft && !!rel.published_at;
}

const LIBYEAR_THRESHOLDS = { GREEN: 5, YELLOW: 20 };

// Map a numeric value to a colour based on ordered threshold ranges.
//
// `ranges` is an array of `{ lt?, lte?, color }` entries evaluated in order;
// the first whose upper-bound test passes wins. Use `lt` for strictly-less-than
// and `lte` for less-than-or-equal. The final entry is the "everything else"
// bucket and should use `lt: Infinity` (or `lte: Infinity`).
//
// If `value` is null/undefined the `fallback` colour is returned (default
// `TIER_COLORS.none`, the neutral grey used elsewhere for "unavailable" states).
export function colorByThreshold(value, ranges, fallback = TIER_COLORS.none) {
  if (value == null) return fallback;
  for (const r of ranges) {
    if (r.lt !== undefined && value < r.lt) return r.color;
    if (r.lte !== undefined && value <= r.lte) return r.color;
  }
  return fallback;
}

export function getLibyearColor(libyearVal) {
  return colorByThreshold(libyearVal, [
    { lt: LIBYEAR_THRESHOLDS.GREEN, color: COLOR_SUCCESS },
    { lt: LIBYEAR_THRESHOLDS.YELLOW, color: COLOR_WARNING },
    { lt: Infinity, color: COLOR_DANGER },
  ]);
}

// True when an alert summary's max_severity is 'critical' or 'high'. Accepts
// the shape returned by `getAlertSummary` (or null/undefined → false).
export function isHighSeverity(summary) {
  return summary?.max_severity === 'critical' || summary?.max_severity === 'high';
}

// A security-alert summary is tri-state (#452). A summary object is a read;
// null is the scanner's own answer that it is not available — a 403 or 404 from
// its alerts API; and UNREADABLE_SCANNER is a read that failed without an
// answer — a 5xx, a network error, an exhausted rate limit, a malformed body.
// The last two used to share null, so one 500 could hold a repo at Gold while
// the scanner carrying its high went unread, or make it an apply target for
// the scanner it already has. It is a marker object rather than a separate
// field so it travels with the value through the details cache, the portfolio
// snapshot and the per-repo snapshot without any carrier needing to know.
export const UNREADABLE_SCANNER = Object.freeze({ unreadable: true });

export function isScannerUnreadable(summary) {
  return summary?.unreadable === true;
}

// True when a repo record (a details entry, a classified repo or a stored
// weekly summary — all carry the three fields) has any scanner unreadable. A
// missing key (an older snapshot) is never a marker.
export function hasUnreadableScanner(r) {
  return [r?.vulns, r?.codeScanning, r?.secretScanning].some(isScannerUnreadable);
}

// The summary an alerts-API failure stands for: a 403/404 is an answer (not
// available), anything else — including a thrown error with no status — is not.
export function scannerReadFailure(err) {
  return err?.status === 403 || err?.status === 404 ? null : UNREADABLE_SCANNER;
}

// The Dependabot alerts failure, shared by observe.js and the portfolio fetch so
// both score the same repo alike. A 403 is "not enabled" unless dependabot.yml
// shows Dependabot is configured, in which case the alerts exist and could not
// be read (the token lacks alert scope, or alerts are off while updates run).
// That is unread (#477): it used to report a zero count, which passed Gold
// without a single alert having been read. Only a 404 proves the file absent,
// so this is a status-preserving read: getFileContent returns null alike for
// absent, a 5xx, a rate limit and a file over 1 MB, and a failed read of a
// present file must not become "not enabled".
export async function dependabotReadFailure(gh, owner, repo, err) {
  if (err?.status !== 403) return scannerReadFailure(err);
  try {
    await gh.request(`/repos/${owner}/${repo}/contents/.github/dependabot.yml`);
    return UNREADABLE_SCANNER;
  } catch (configErr) {
    return configErr?.status === 404 ? null : UNREADABLE_SCANNER;
  }
}

// Tri-state "is Dependabot actively opening bump PRs" from the raw
// { enabled, paused } | null state (ADR-012 Phase 3): true when enabled and
// not paused, false when off or paused, null when the state is unreadable.
export function autofixActive(state) {
  return state == null ? null : (state.enabled === true && state.paused !== true);
}

// True for an open-vulnerability finding whose Dependabot automated security
// fixes are not actively driving remediation (ADR-012 Phase 3). autofixEnabled
// is only ever attached to dependabot-sourced findings (see governance.js), so
// this check alone is sufficient — no separate sources check needed. Single
// source of truth for both the MCP get_governance_findings summary count
// (mcp.js) and the portfolio dashboard's not-driven nudge (report-portfolio.js),
// so the two never drift apart.
export function isAutofixNotDriven(finding) {
  return finding.type === 'open-vulnerability' && finding.autofixEnabled === false;
}

// Autofix ON *and* evidenced as landing: an open, recent Dependabot PR for every
// critical/high alert (governance.js fixInFlight). The setting alone is not
// "in flight" — that reading hid repos with no Dependabot branch at all. Shared
// by the MCP summary and the dashboard so the two cannot drift.
export function isAutofixInFlight(finding) {
  return finding.type === 'open-vulnerability' && finding.autofixEnabled === true && finding.fixInFlight === true;
}

// Autofix ON but NOT evidenced as landing — the evidence said no (fixInFlight
// false, which includes a stuck fix or a stalled alert) or could not be read
// (null, or absent on findings persisted before the field existed).
export function isAutofixOnWithoutEvidence(finding) {
  return finding.type === 'open-vulnerability' && finding.autofixEnabled === true && finding.fixInFlight !== true;
}

// Week-over-week trend for a governance count, derived from `current` vs
// `previous`. `invert` controls which direction reads as an improvement:
// false (default) means a rising count is good (e.g. Gold %), true means a
// rising count is a regression (e.g. an open-findings count — more repos in a
// bad state is worse, not better). Returns null when there is no `previous`
// value to compare against, so callers can suppress trend UI/API fields on a
// first run. Single source of truth for both the dashboard's trend badges
// (report-portfolio.js buildAutofixNudge) and the MCP get_governance_findings
// summary trends (mcp.js), so the two never drift on direction semantics.
export function computeCountTrend(current, previous, { invert = false } = {}) {
  if (previous == null) return null;
  const delta = current - previous;
  if (delta === 0) return { current, previous, delta: 0, direction: 'unchanged' };
  const rose = delta > 0;
  const direction = (rose === !invert) ? 'improving' : 'worsening';
  return { current, previous, delta, direction };
}

// Tally an alert array into { count, critical, high, medium, low, max_severity }.
// `getSeverity(alert)` returns one of 'critical' | 'high' | 'medium' | 'low' (or
// anything else / falsy, which is ignored). Single source of truth for both the
// observe.js fetchers and the report-portfolio-data.js inline aggregations.
export function getAlertSummary(alerts, getSeverity) {
  const severityOrder = { critical: 4, high: 3, medium: 2, low: 1 };
  let critical = 0, high = 0, medium = 0, low = 0;
  let maxSeverity = null;
  for (const a of alerts) {
    const sev = getSeverity(a);
    if (sev === 'critical') critical++;
    else if (sev === 'high') high++;
    else if (sev === 'medium') medium++;
    else if (sev === 'low') low++;
    if (sev && severityOrder[sev] !== undefined && (maxSeverity === null || severityOrder[sev] > severityOrder[maxSeverity])) {
      maxSeverity = sev;
    }
  }
  return { count: alerts.length, critical, high, medium, low, max_severity: maxSeverity };
}

// Resolves an object of promises to an object of their values, so each result
// is read by name: adding or reordering a call cannot shift another's value.
export async function awaitNamed(promises) {
  const keys = Object.keys(promises);
  const values = await Promise.all(Object.values(promises));
  return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
}

const BUG_LABELS = ['bug', 'defect', 'bugfix', 'bug-fix', 'type: bug', 'type:bug', 'kind/bug'];
const FEATURE_LABELS = ['enhancement', 'feature', 'feature-request', 'feature request', 'type: feature', 'type:feature', 'kind/feature'];

export function isBugIssue(labels) {
  const l = Array.isArray(labels) ? labels : (labels?.labels || []);
  return l.some(item => {
    const name = typeof item === 'string' ? item : item?.name;
    return name ? BUG_LABELS.includes(name.toLowerCase()) : false;
  });
}

export function isBlocked(labels) {
  const l = Array.isArray(labels) ? labels : (labels?.labels || []);
  return l.some(item => {
    const name = typeof item === 'string' ? item : item?.name;
    return name ? name.toLowerCase() === 'blocked' : false;
  });
}

// A bug the maintainer can act on. Blocked bugs are excluded: counting them
// against the "Fewer than 10 open bugs" gold gate punishes repos that have
// correctly triaged upstream-dependent issues. Shared by OBSERVE and the
// portfolio details path so the two open_bugs counts never drift.
export function isActionableBug(labels) {
  return isBugIssue(labels) && !isBlocked(labels);
}

export function isFeatureIssue(labels) {
  const l = Array.isArray(labels) ? labels : (labels?.labels || []);
  return !isBugIssue(l) && l.some(item => {
    const name = typeof item === 'string' ? item : item?.name;
    return name ? FEATURE_LABELS.includes(name.toLowerCase()) : false;
  });
}

export function isReleaseExempt(repoName, config) {
  const exempt = config?.release_exempt || '';
  return exempt.split(',').map(s => s.trim()).filter(Boolean).includes(repoName);
}

export function isBotAuthor(author = '') {
  return author.includes('[bot]') || author.startsWith('app/');
}

// Escapes the single quote too, so a value stays inert in a single-quoted
// attribute as well as a double-quoted one — every call site quotes with `"`
// today, and nothing but this function would stop the first one that does not.
// A null or undefined value renders as nothing rather than throwing: one alert
// without a package name must not fail the whole report.
export function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Render a repo's deployed-page link for the dashboard, or '' when no valid
// homepage URL is set. The homepage is owner-set free text from the GitHub repo
// object, so it is scheme-checked (safeDeployedUrl rejects javascript:/data: and
// garbage) and HTML-escaped before reaching the public page. `label` is a
// trusted literal supplied by the caller, never user data.
export function deployedLink(homepage, label = '↗') {
  const site = safeDeployedUrl(homepage);
  // aria-label gives the (often icon-only) link an accessible name for screen
  // readers; escHtml on the label is defence-in-depth (callers pass trusted
  // literals today, but the helper is exported).
  return site
    ? `<a href="${escHtml(site)}" title="Live site" aria-label="Live site" class="site-link">${escHtml(label)}</a>`
    : '';
}

// Encode a string for safe embedding inside an inline <script> block (e.g.
// chart labels). JSON.stringify handles quotes/backslashes/newlines; the
// extra escapes stop a value containing `</script>` or `<!--` from breaking
// out of the script element. Git tag names may contain quotes and angle
// brackets, so raw `'${tag}'` interpolation is injectable — always use this.
export function jsStr(s) {
  return JSON.stringify(String(s)).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

// Always a number string. Its output goes into the page unescaped, so a value
// that is not a finite number (a string read back from the data branch, say)
// renders as 0 instead of being passed through.
export function fmt(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0;
  return v >= 1000 ? `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(v);
}

// A count for direct interpolation into HTML or an inline script: the number
// itself when it is finite, otherwise `fallback`. Counts are not escaped at
// their render sites, so they are type-checked instead.
export function numOr(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function countBy(arr) {
  const counts = {};
  for (const item of arr) counts[item] = (counts[item] || 0) + 1;
  return counts;
}

export function daysAgo(n) {
  return new Date(Date.now() - n * 86400000);
}

export function daysAgoISO(n) {
  const d = new Date(); d.setDate(d.getDate() - n);
  return d.toISOString().split('T')[0];
}

export function last12Months() {
  const months = [];
  const now = new Date();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const next = new Date(d.getFullYear(), d.getMonth() + 1, 1);
    const label = d.toLocaleString('en-GB', { month: 'short', year: '2-digit' });
    months.push({
      label,
      start: d.toISOString().split('T')[0],
      end: next.toISOString().split('T')[0],
    });
  }
  return months;
}

// Build the canonical per-repo snapshot shape consumed by computeHealthTier
// (via snapshotToTierInput in report-repo.js), buildActionItems, and the
// persisted repoSnapshot JSON. Each call site passes only the source data it
// has; missing inputs default to neutral values so the output is always a
// safe superset.
//
// Required inputs:
//   owner, repo            — used to populate `repository`
// Optional inputs (default to neutral values):
//   details                — entry from fetchPortfolioDetails (vulns, ci, etc)
//   meta                   — GitHub /repos/{owner}/{repo} response
//   communityProfile       — { health_percentage, files: { license, ... } }
//   releases               — array of release objects (already filtered)
//   openIssues             — array of open issue objects
//   prAuthors              — array of { author, count } (90-day merged PR authors)
//   mergedCapped           — true when `prAuthors` was read from a capped
//                            listing, so the merged counts are lower bounds
//   releasesCapped         — the same for `releases`
//   openIssuesCapped       — the same for `openIssues`
//   busFactor              — precomputed bus factor (number)
//   timeToCloseMedian      — precomputed median time-to-close (number|null)
//   openIssueCount         — verified issue-only total (number|null; null =
//                            unknown). Omitted, the count of `openIssues`
//                            stands in, which is right only when that list is
//                            complete rather than a capped sample.
//   pushedAt               — repo pushed_at timestamp (defaults to meta?.pushed_at)
//   stars, forks           — repo basics (used when meta is missing)
export function buildRepoSnapshot({
  owner,
  repo,
  details = null,
  meta = null,
  communityProfile = null,
  releases = [],
  openIssues = [],
  prAuthors = [],
  mergedCapped = false,
  releasesCapped = false,
  openIssuesCapped = false,
  busFactor = 0,
  timeToCloseMedian = null,
  openIssueCount,
  pushedAt = null,
  stars = 0,
  forks = 0,
  homepage = null,
} = {}) {
  return {
    repository: `${owner}/${repo}`,
    meta: meta ? {
      stars: meta.stargazers_count, forks: meta.forks_count,
      watchers: meta.subscribers_count, default_branch: meta.default_branch,
      homepage: homepage || meta.homepage || null,
    } : { stars, forks, homepage: homepage || null },
    issues: {
      open: openIssues.map(i => ({
        number: i.number, title: i.title, labels: i.labels.map(l => l.name),
        reactions: i.reactions?.total_count || 0, comments: i.comments,
        created_at: i.created_at, updated_at: i.updated_at,
      })),
    },
    releases: releases.map(rel => ({
      tag: rel.tag_name, published_at: rel.published_at, prerelease: rel.prerelease,
    })),
    pushed_at: pushedAt || meta?.pushed_at || null,
    license: meta?.license?.spdx_id || details?.license || null,
    community_profile: communityProfile,
    dependabot_alerts: details?.vulns || null,
    code_scanning_alerts: details?.codeScanning ?? null,
    secret_scanning_alerts: details?.secretScanning ?? null,
    // Dependabot automated security fixes state (ADR-012 Phase 3): { enabled,
    // paused } | null, threaded from portfolio details so the portfolio→per-repo
    // path carries the same field the OBSERVE→REPORT path sets in observe.js.
    automated_security_fixes: details?.autofix ?? null,
    ci_pass_rate: details?.ciPassRate != null ? { pass_rate: details.ciPassRate, total_runs: 0, passed: 0, failed: 0 } : null,
    sbom: details?.sbom || null,
    summary: {
      // Tri-state: null means the total could not be verified (#531), and it
      // must not be replaced by the sample's length, which is capped and so
      // undercounts a repo with many newer pull requests or issues.
      open_issues: openIssueCount === undefined ? openIssues.length : openIssueCount,
      open_bugs: details?.open_bugs ?? null,
      blocked_issues: openIssues.filter(i => i.labels.some(l => l.name === 'blocked')).length,
      awaiting_feedback: openIssues.filter(i => i.labels.some(l => l.name.includes('feedback'))).length,
      recently_merged_prs: prAuthors.reduce((s, a) => s + a.count, 0),
      human_prs: prAuthors.filter(a => !isBotAuthor(a.author)).reduce((s, a) => s + a.count, 0),
      bot_prs: prAuthors.filter(a => isBotAuthor(a.author)).reduce((s, a) => s + a.count, 0),
      open_issues_sample_capped: openIssuesCapped,
      merged_capped: mergedCapped,
      releases: releases.length,
      releases_capped: releasesCapped,
      latest_release: releases[0]?.tag_name || 'none',
      // Tri-state: null means unread, and the render sites distinguish it from
      // a real 0 so the dashboard never asserts "0 workflows" about a repo whose
      // workflow listing simply failed to load.
      ci_workflows: details?.ci ?? null,
      bus_factor: busFactor,
      time_to_close_median: timeToCloseMedian,
      automated_security_fixes_active: autofixActive(details?.autofix),
    },
  };
}

// The two gold checks the scanner summaries decide, named once so the checks
// an unread scanner failed can be told apart from the rest.
const SCANNER_CHECKS = Object.freeze({
  configured: 'Security scanning configured',
  clean: 'Zero critical/high security findings',
});

// The scanner half of computeHealthTier. An unreadable scanner is evidence of
// nothing: it neither counts as configured nor lets "Zero critical/high" pass,
// because the high that should fail it may be exactly the one that went unread
// (#452). A null (not available) keeps its meaning: skipped when another
// scanner read.
function scannerVerdict(r) {
  const scanners = [r.vulns, r.codeScanning, r.secretScanning];
  const configured = scanners.some(s => s != null && !isScannerUnreadable(s));
  if (!configured || scanners.some(isScannerUnreadable)) return { configured, clean: false };
  const dependabotOk = r.vulns == null || (r.vulns.max_severity !== 'critical' && r.vulns.max_severity !== 'high');
  const codeScanningOk = r.codeScanning == null || (r.codeScanning.max_severity !== 'critical' && r.codeScanning.max_severity !== 'high');
  const secretScanningOk = r.secretScanning == null || r.secretScanning.count === 0;
  return { configured, clean: dependabotOk && codeScanningOk && secretScanningOk };
}

// The failing checks that rest on evidence. A scanner check failed only
// because a summary went unread (#452) — one that would pass were the unread
// summaries clean — observed nothing, so it is dropped; a scanner check failed
// by a summary that was read (a real high) is kept.
export function observedFailingChecks(r, checks) {
  const failing = checks.filter(c => !c.passed);
  if (!hasUnreadableScanner(r)) return failing;
  const asClean = s => (isScannerUnreadable(s) ? { count: 0, max_severity: null } : s);
  const ifClean = scannerVerdict({ vulns: asClean(r.vulns), codeScanning: asClean(r.codeScanning), secretScanning: asClean(r.secretScanning) });
  const unobserved = new Set([
    ...(ifClean.configured ? [SCANNER_CHECKS.configured] : []),
    ...(ifClean.clean ? [SCANNER_CHECKS.clean] : []),
  ]);
  return failing.filter(c => !unobserved.has(c.name));
}

// True when a repo's tier is provisional (#452): an unread scanner is the
// only thing between it and Gold. The scanner checks are gold-only, so an
// unread scanner can only ever have withheld Gold; a repo failing anything
// observed holds its tier on that evidence and is not provisional. The checks
// come from `options.checks`, else the record's stored `computed.checks` (a
// weekly snapshot must not be re-scored with today's clock), else a recompute
// with the same options.
export function isTierProvisional(r, options = {}) {
  if (!hasUnreadableScanner(r)) return false;
  const { checks: given, ...tierOptions } = options;
  const checks = given ?? r.computed?.checks ?? computeHealthTier(r, tierOptions).checks;
  return observedFailingChecks(r, checks).length === 0;
}

// The tier a surface shows (#477): the computed tier together with whether it
// is provisional. Every surface that shows, counts, filters or diffs a tier
// goes through this, so none can show the computed Silver of a repo whose only
// Gold blocker is an unread scanner without also knowing it is unconfirmed.
export function tierStatus(r, options = {}) {
  const { tier, checks } = computeHealthTier(r, options);
  return { tier, checks, provisional: isTierProvisional(r, { checks }) };
}

// Whether a stored record (a weekly snapshot entry) was provisional: the flag
// the snapshot recorded, else one derived from its stored checks, so an older
// record is never re-scored with today's clock.
export function isRecordProvisional(r, options = {}) {
  const stored = r?.computed?.provisional;
  if (typeof stored === 'boolean') return stored;
  return isTierProvisional(r ?? {}, options);
}

// A repo's security posture as a reader may state it (#477): 'at-risk' when a
// scanner that was read shows a critical/high or any secret, which no unread
// scanner can undo; otherwise 'unknown' while any scanner went unread, since
// the alert that would change the answer may be the one nobody read; else
// 'clean'. Nothing may call a repo clean, or say it cleared its alerts, from
// an unread scanner.
export function securityState(r) {
  if (isHighSeverity(r?.vulns) || isHighSeverity(r?.codeScanning) || (r?.secretScanning?.count || 0) > 0) return 'at-risk';
  return hasUnreadableScanner(r) ? 'unknown' : 'clean';
}

const SCANNER_NAMES = [['vulns', 'Dependabot'], ['codeScanning', 'code scanning'], ['secretScanning', 'secret scanning']];

// The unread scanners by name, for lines such as "code scanning unread".
export function unreadScannerNames(r) {
  return SCANNER_NAMES.filter(([key]) => isScannerUnreadable(r?.[key])).map(([, name]) => name);
}

// The tier pill every table and list draws. A provisional tier is Unconfirmed
// (#477): a dashed neutral pill that claims neither its computed tier nor Gold.
export function tierBadge(tier, provisional = false) {
  if (provisional) {
    return '<span class="tier-badge tier-unconfirmed" title="Gold on every check that could be read; a security scanner\'s alerts could not be read">Unconfirmed</span>';
  }
  return `<span class="tier-badge tier-${tier}">${TIER_DISPLAY[tier]}</span>`;
}

// The portfolio badge's tier: the rounded mean of the confirmed tiers. A
// provisional repo is left out (#477) rather than pulling the mean down with a
// tier nobody observed.
export function portfolioBadgeTier(statuses) {
  const confirmed = statuses.filter(s => !s.provisional);
  if (confirmed.length === 0) return 'none';
  const mean = Math.round(confirmed.reduce((sum, s) => sum + (TIER_RANK[s.tier] ?? 0), 0) / confirmed.length);
  return mean >= 3 ? 'gold' : mean >= 2 ? 'silver' : mean >= 1 ? 'bronze' : 'none';
}

// Compute health tier for a classified repo object.
// Returns { tier: 'gold'|'silver'|'bronze'|'none', checks: [{ name, passed, required_for }] }
export function computeHealthTier(r, options = {}) {
  const now = Date.now();
  const pushedAt = r.pushed_at ? new Date(r.pushed_at).getTime() : 0;
  const daysSincePush = pushedAt ? Math.floor((now - pushedAt) / 86400000) : Infinity;
  const releasedAt = r.released_at ? new Date(r.released_at).getTime() : 0;
  const daysSinceRelease = releasedAt ? Math.floor((now - releasedAt) / 86400000) : Infinity;

  const { configured: anyScannerConfigured, clean: noSecurityFindings } = scannerVerdict(r);

  // An unknown issue count (null, #531) fails "Fewer than 20 open issues": like
  // an unread CI listing, gold is not awarded on no evidence.
  const checks = [
    { name: 'Has CI workflows (2+)', passed: (r.ci || 0) >= 2, required_for: 'gold' },
    { name: 'Has a license', passed: !!(r.license && r.license !== 'None'), required_for: 'silver' },
    { name: r.open_bugs != null ? 'Fewer than 10 open bugs' : 'Fewer than 20 open issues', passed: r.open_bugs != null ? r.open_bugs < 10 : (r.open_issues != null && r.open_issues < 20), required_for: 'gold' },
    { name: 'Release in the last 90 days', passed: options.releaseExempt || daysSinceRelease <= 90, required_for: 'gold' },
    { name: 'Community health above 80%', passed: (r.communityHealth ?? -1) >= 80, required_for: 'gold' },
    { name: SCANNER_CHECKS.configured, passed: anyScannerConfigured, required_for: 'gold' },
    { name: SCANNER_CHECKS.clean, passed: noSecurityFindings, required_for: 'gold' },
    { name: 'Has CI workflows', passed: (r.ci || 0) >= 1, required_for: 'silver' },
    { name: 'Community health above 50%', passed: (r.communityHealth ?? -1) >= 50, required_for: 'silver' },
    { name: 'Activity in the last 6 months', passed: daysSincePush <= 180, required_for: 'silver' },
    { name: 'Some activity (within 1 year)', passed: (r.commits || 0) > 0 || daysSincePush <= 365, required_for: 'bronze' },
  ];

  // Gold: all gold-required checks pass.
  const goldChecks = checks.filter(c => c.required_for === 'gold');
  const silverChecks = checks.filter(c => c.required_for === 'silver');
  const bronzeChecks = checks.filter(c => c.required_for === 'bronze');

  let tier;
  if (goldChecks.every(c => c.passed) && silverChecks.every(c => c.passed)) {
    tier = 'gold';
  } else if (silverChecks.every(c => c.passed)) {
    tier = 'silver';
  } else if (bronzeChecks.some(c => c.passed)) {
    tier = 'bronze';
  } else {
    tier = 'none';
  }

  return { tier, checks };
}

// Improvement campaign definitions, shared between the portfolio dashboard
// (buildCampaignSection in report-portfolio.js) and the MCP get_campaign_status
// tool (mcp.js). Each entry exposes:
//   - name, description: display strings
//   - applicable(repo, details): whether the repo is eligible for this campaign
//     (e.g. has the underlying data available). Defaults to all repos when omitted.
//   - test(repo, details): whether the repo currently complies.
// Predicates look up data via details[repo.name] so callers only need to pass
// a repo object exposing { name } plus a details map.
export const CAMPAIGN_DEFS = [
  {
    name: 'Community Health',
    description: 'Repos with community health score >= 80%',
    applicable: (r, details) => details[r.name]?.communityHealth != null,
    test: (r, details) => details[r.name].communityHealth >= 80,
  },
  {
    name: 'Vulnerability Free',
    description: 'Repos with zero critical/high vulnerabilities',
    applicable: (r, details) => details[r.name]?.vulns != null && !isScannerUnreadable(details[r.name].vulns),
    test: (r, details) => {
      const v = details[r.name].vulns;
      return v.max_severity !== 'critical' && v.max_severity !== 'high';
    },
  },
  {
    name: 'CI Reliability',
    description: 'Repos with CI pass rate >= 90%',
    applicable: (r, details) => details[r.name]?.ciPassRate != null,
    test: (r, details) => details[r.name].ciPassRate >= 0.9,
  },
  {
    name: 'License Compliance',
    description: 'Repos with a license configured',
    test: (r, details) => {
      const lic = details[r.name]?.license;
      return !!lic && lic !== 'None';
    },
  },
  {
    name: 'Issue Templates',
    description: 'Repos with issue templates configured',
    test: (r, details) => !!details[r.name]?.hasIssueTemplate,
  },
];

// Score one campaign over an already-filtered repo list. Repos the campaign's
// `applicable` predicate rejects (data unavailable) leave the pool rather than
// counting as non-compliant. Shared by the MCP get_campaign_status tool and the
// dashboard's buildCampaignSection so their numbers cannot diverge.
export function evaluateCampaign(campaign, repos, details) {
  const pool = campaign.applicable ? repos.filter(r => campaign.applicable(r, details)) : repos;
  const compliant = [];
  const nonCompliant = [];
  for (const r of pool) (campaign.test(r, details) ? compliant : nonCompliant).push(r);
  const total = pool.length;
  const percentage = total > 0 ? Math.round((compliant.length / total) * 100) : 0;
  return { total, compliant, nonCompliant, percentage };
}

// Generate a shields.io-style flat SVG badge showing the health tier.
// Usage: ![health](https://ismaelmartinez.github.io/repo-butler/badges/{repo-name}.svg)
// A provisional tier (#477) reads `unconfirmed` in the neutral grey: the badge
// is public and is rebuilt each run, so it can neither keep an old value nor
// claim one nobody observed.
export function generateHealthBadge(repoName, tier, { provisional = false } = {}) {
  const label = 'health';
  const value = provisional ? 'unconfirmed' : (TIER_DISPLAY[tier] || TIER_DISPLAY.none);
  const color = provisional ? TIER_COLORS.none : (TIER_COLORS[tier] || TIER_COLORS.none);

  // Approximate text widths using 6.5px per character (Verdana 11px).
  const labelWidth = Math.round(label.length * 6.5) + 10;
  const valueWidth = Math.round(value.length * 6.5) + 10;
  const totalWidth = labelWidth + valueWidth;
  const labelX = labelWidth / 2;
  const valueX = labelWidth + valueWidth / 2;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${escHtml(repoName)}: ${label} ${value}">
  <title>${escHtml(repoName)}: ${label} ${value}</title>
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r"><rect width="${totalWidth}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelWidth}" height="20" fill="#555"/>
    <rect x="${labelWidth}" width="${valueWidth}" height="20" fill="${color}"/>
    <rect width="${totalWidth}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">
    <text x="${labelX}" y="15" fill="#010101" fill-opacity=".3">${label}</text>
    <text x="${labelX}" y="14">${label}</text>
    <text x="${valueX}" y="15" fill="#010101" fill-opacity=".3">${value}</text>
    <text x="${valueX}" y="14">${value}</text>
  </g>
</svg>`;
}
// refactored from report.js

// --- SPDX license classification ---
// Pure helpers shared by the dependency-inventory analysis (report-portfolio-data.js)
// and its dashboard rendering (report-portfolio.js).

const COPYLEFT_LICENSES = new Set([
  'GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later',
  'AGPL-3.0-only', 'AGPL-3.0-or-later', 'LGPL-2.1-only', 'LGPL-2.1-or-later',
  'LGPL-3.0-only', 'LGPL-3.0-or-later', 'MPL-2.0', 'EUPL-1.2',
  'GPL-2.0', 'GPL-3.0', 'AGPL-3.0', 'LGPL-2.1', 'LGPL-3.0',
]);

// License concern levels: 'high' for licenses that may impose obligations on
// the whole project, 'low' for weak copyleft that only affects the library
// itself and is fine for non-commercial use as a dependency.
const LICENSE_CONCERNS = {
  'AGPL-3.0': { level: 'high', note: 'Network copyleft: even SaaS use triggers source disclosure.' },
  'AGPL-3.0-only': { level: 'high', note: 'Network copyleft: even SaaS use triggers source disclosure.' },
  'AGPL-3.0-or-later': { level: 'high', note: 'Network copyleft: even SaaS use triggers source disclosure.' },
  'GPL-2.0': { level: 'low', note: 'Copyleft applies to derivative works. Low risk when used as a dependency in non-commercial projects.' },
  'GPL-2.0-only': { level: 'low', note: 'Copyleft applies to derivative works. Low risk when used as a dependency in non-commercial projects.' },
  'GPL-2.0-or-later': { level: 'low', note: 'Copyleft applies to derivative works. Low risk when used as a dependency in non-commercial projects.' },
  'GPL-3.0': { level: 'low', note: 'Copyleft applies to derivative works. Low risk when used as a dependency in non-commercial projects.' },
  'GPL-3.0-only': { level: 'low', note: 'Copyleft applies to derivative works. Low risk when used as a dependency in non-commercial projects.' },
  'GPL-3.0-or-later': { level: 'low', note: 'Copyleft applies to derivative works. Low risk when used as a dependency in non-commercial projects.' },
  'LGPL-2.1': { level: 'low', note: 'Weak copyleft: only modifications to the library itself must be shared. Fine as a dependency.' },
  'LGPL-2.1-only': { level: 'low', note: 'Weak copyleft: only modifications to the library itself must be shared. Fine as a dependency.' },
  'LGPL-2.1-or-later': { level: 'low', note: 'Weak copyleft: only modifications to the library itself must be shared. Fine as a dependency.' },
  'LGPL-3.0': { level: 'low', note: 'Weak copyleft: only modifications to the library itself must be shared. Fine as a dependency.' },
  'LGPL-3.0-only': { level: 'low', note: 'Weak copyleft: only modifications to the library itself must be shared. Fine as a dependency.' },
  'LGPL-3.0-or-later': { level: 'low', note: 'Weak copyleft: only modifications to the library itself must be shared. Fine as a dependency.' },
  'MPL-2.0': { level: 'low', note: 'File-level copyleft: only modified files must stay MPL-2.0. Fine as a dependency.' },
  'EUPL-1.2': { level: 'low', note: 'EU copyleft similar to LGPL. Fine as a dependency.' },
};

// Longest licence expression parsed. A real one is a few identifiers; the
// longest in the SPDX examples is well under this.
export const MAX_SPDX_LENGTH = 1024;

// Parse SPDX expression into individual license identifiers.
// Handles AND/OR, parentheses, and WITH exceptions.
//
// Token by token rather than with `\s+(AND|OR)\s+` and `\s+WITH\s+.+$`, which
// backtrack quadratically on a long run of whitespace (CodeQL
// js/polynomial-redos); the string comes from a dependency's SBOM entry. An
// expression over MAX_SPDX_LENGTH, or one that is not a string, has no parts.
export function parseSpdxParts(license) {
  if (typeof license !== 'string' || license.length === 0 || license.length > MAX_SPDX_LENGTH) return [];
  const tokens = license.replace(/[()]/g, '').split(/\s/).filter(Boolean);
  const parts = [];
  let current = [];
  let inException = false;
  const flush = () => {
    if (current.length > 0) parts.push(current.join(' '));
    current = [];
    inException = false;
  };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const between = current.length > 0 && i < tokens.length - 1;
    if ((tok === 'AND' || tok === 'OR') && between) {
      flush();
      continue;
    }
    if (inException) continue;
    // `X WITH exception`: the identifier is X, the rest of the part is dropped.
    if (tok === 'WITH' && between) {
      inException = true;
      continue;
    }
    current.push(tok);
  }
  flush();
  return parts;
}

export function describeLicenseConcern(license) {
  if (!license) return { level: 'low', note: 'Unknown license terms.' };
  for (const part of parseSpdxParts(license)) {
    if (LICENSE_CONCERNS[part]) return LICENSE_CONCERNS[part];
  }
  return { level: 'low', note: 'Copyleft license — low risk as a dependency in non-commercial projects.' };
}

export function isHighConcernLicense(license) {
  return parseSpdxParts(license).some(part => LICENSE_CONCERNS[part]?.level === 'high');
}

export function isCopyleft(license) {
  return parseSpdxParts(license).some(part => COPYLEFT_LICENSES.has(part));
}
