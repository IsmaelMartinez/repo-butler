// MCP (Model Context Protocol) server for repo-butler.
// Exposes portfolio health data as resources and tools via JSON-RPC 2.0 over stdio.
// Zero dependencies — uses Node built-in readline and child_process.
//
// Usage:
//   claude mcp add repo-butler node src/mcp.js
//   echo '{"jsonrpc":"2.0","id":1,"method":"initialize",...}' | node src/mcp.js

import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeHealthTier, tierStatus, isRecordProvisional, observedFailingChecks, REPO_EXCLUSION_PATTERNS, CAMPAIGN_DEFS, evaluateCampaign, nextTier, isCheckRequiredForTier, isAutofixNotDriven, isAutofixInFlight, isAutofixOnWithoutEvidence, computeCountTrend, isReleaseExempt } from './report-shared.js';
import { trustedRepoNames } from './data-trust.js';
import { loadConfigSync } from './config.js';
import { PERSONAS } from './council.js';
import { runGit, readCommitsBehindMain } from './staleness.js';
import { TRACK_RECORD_PATH, isValidEntry, summarise as summariseTrackRecord } from './track-record.js';
import { WORK_ORDERS_PATH } from './work-orders.js';
import { ACTIONABLE } from './release-advisor.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROTOCOL_VERSION = '2024-11-05';

// --- Config ---

// Every tier read must apply the same `release_exempt` list the dashboard,
// store.js and the governance detectors apply. Without it this server
// recomputes tiers with the exemption stripped and reports a repo as Silver
// that the rest of the pipeline calls Gold — a phantom regression that also
// skews get_weekly_trend's tier_distribution. Read from the working tree (the
// config lives on the default branch, not the data branch) and memoised for
// the process lifetime, matching how every other phase treats it as run-static.
const ROADMAP_CONFIG_PATH = join(__dirname, '..', '.github', 'roadmap.yml');
let cachedConfig;

function roadmapConfig() {
  if (cachedConfig === undefined) cachedConfig = loadConfigSync(ROADMAP_CONFIG_PATH);
  return cachedConfig;
}

// Tier options for a named repo. Every computeHealthTier call in this file
// must go through here so a new call site cannot silently omit the exemption.
function tierOptions(repoName) {
  return { releaseExempt: isReleaseExempt(repoName, roadmapConfig()) };
}

// --- Staleness (G8) ---

// This server answers from a local checkout and never fetches: it reads
// snapshots with `git show origin/repo-butler-data:<path>`, and its own logic
// is whatever that checkout contains. Both can be arbitrarily far behind
// without the answer looking any different, and both have produced materially
// wrong answers — a briefing claiming 12 Gold against a true 7 (stale data
// ref), and two exempt repos reported a tier low (stale code, fixed in #359).
// So the answer carries how old it is. Reporting rather than fetching is
// deliberate: a read-only tool should not perform network writes to the
// caller's repository as a side effect of being asked a question.
const STALE_DATA_HOURS = 48;

// The checkout this server is running out of. The behind-main half of the
// probe lives in staleness.js because the skills half of #350 asks the same
// question of a different checkout.
const CHECKOUT_DIR = join(__dirname, '..');

// Every subprocess this server runs goes through `io`, so the tests can answer
// from a fixture data branch and a stubbed gh instead of whatever this
// checkout's refs and gh login happen to hold. Nothing in production replaces
// it. `git` has runGit's contract (trimmed stdout, or null on any failure);
// `gh` throws like execFileSync, because the governance-PR tool tells a
// missing gh (ENOENT) apart from a per-repo failure.
const io = {
  git: (args) => runGit(args, { cwd: CHECKOUT_DIR }),
  commitsBehindMain: () => readCommitsBehindMain(CHECKOUT_DIR),
  gh: (args) => execFileSync('gh', args, { encoding: 'utf8', cwd: CHECKOUT_DIR, timeout: 10000 }),
};

// Test seam: replace some of `io`, returning a function that restores it.
function setIo(overrides) {
  const previous = { ...io };
  Object.assign(io, overrides);
  return () => Object.assign(io, previous);
}

// Pure: turns the two raw readings into an envelope. Split out from the git
// calls so the thresholds and the wording are testable without a fixture repo.
// An unreadable probe warns rather than staying silent — "we could not check"
// and "we checked and it is fine" must not look the same to a caller.
function computeStaleness(dataCommittedAt, commitsBehindMain, now = Date.now()) {
  const warnings = [];
  let ageHours = null;

  const committedMs = dataCommittedAt ? new Date(dataCommittedAt).getTime() : NaN;
  if (Number.isFinite(committedMs)) {
    // floor, not round: rounding reports 47.5h as 48 and fires the warning up
    // to half an hour before the documented threshold, so the number shown and
    // the number compared would disagree.
    ageHours = Math.max(0, Math.floor((now - committedMs) / 3600000));
    if (ageHours >= STALE_DATA_HOURS) {
      warnings.push(`Snapshot data is ${ageHours}h old and the pipeline runs 4x/day, so this answer may not reflect the current portfolio.`);
    }
  } else {
    warnings.push('Could not read the age of the snapshot data, so this answer is unverified.');
  }

  // Three distinguishable states, because collapsing any two of them is how
  // this guard would lie. `null` = the remote could not be reached at all.
  // `'unfetched'` = the remote tip is real but absent from this object store,
  // so we are definitely behind by an uncountable amount. A number = a true
  // count against the remote tip, and 0 is then a genuine all-clear.
  if (commitsBehindMain === 'unfetched') {
    warnings.push('This checkout has not fetched since origin/main moved, so its logic may predate fixes on the default branch. Run `git pull` and restart the server.');
  } else if (commitsBehindMain === null) {
    warnings.push('Could not determine whether this checkout is behind the remote default branch.');
  } else if (commitsBehindMain > 0) {
    warnings.push(`This server is running ${commitsBehindMain} commit(s) behind origin/main, so its logic may predate fixes on the default branch.`);
  }

  return {
    data_committed_at: Number.isFinite(committedMs) ? dataCommittedAt : null,
    data_age_hours: ageHours,
    commits_behind_main: typeof commitsBehindMain === 'number' ? commitsBehindMain : null,
    behind_main_state: commitsBehindMain === 'unfetched' ? 'unfetched'
      : commitsBehindMain === null ? 'unknown' : 'measured',
    warnings,
  };
}

function readStaleness() {
  // `||` not `??`: an empty string is as unusable as null here, and should
  // fall through to the bare local ref rather than be reported as a timestamp.
  const dataCommittedAt = io.git(['log', '-1', '--format=%cI', 'origin/repo-butler-data'])
    || io.git(['log', '-1', '--format=%cI', 'repo-butler-data']);
  return computeStaleness(dataCommittedAt, io.commitsBehindMain());
}

// --- Data loading ---

// Run a git subcommand against the repo-butler-data branch, trying the
// origin/-prefixed ref first and falling back to the bare local ref. The
// caller supplies argsFor(ref) which builds the full git argv given a ref
// name. Returns trimmed stdout, or null if neither ref works. `??`, not `||`:
// an origin ref that answered with nothing (an empty listing) is an answer,
// and only a failed command falls through to the local ref.
function runGitOnDataBranch(argsFor) {
  return io.git(argsFor('origin/repo-butler-data')) ?? io.git(argsFor('repo-butler-data'));
}

function loadFromDataBranch(path) {
  return runGitOnDataBranch(ref => ['show', `${ref}:${path}`]);
}

function loadSnapshot() {
  const raw = loadFromDataBranch('snapshots/latest.json');
  return raw ? JSON.parse(raw) : null;
}

function loadPortfolioWeekly() {
  try {
    const files = listWeeklyFiles('portfolio-weekly');
    if (files.length === 0) return null;
    const latest = files[files.length - 1];
    const raw = loadFromDataBranch(`snapshots/portfolio-weekly/${latest}`);
    return raw ? { week: latest.match(/(\d{4}-W\d{2})/)?.[1], data: JSON.parse(raw) } : null;
  } catch {
    return null;
  }
}

// Matches exactly the isoWeekKey format store.js writes ("2026-W18.json") for
// both weekly streams — strict, not just *.json, so a stray non-week file
// dropped into the directory (or a future naming change) can't be mistaken
// for a weekly snapshot. loadPortfolioWeekly relies on the last file and
// loadGovernanceWeekly on file[length-2] being a real ISO-week snapshot
// with an extractable week label; "notes.json" sorts after every week.
const WEEKLY_FILE_PATTERN = /^\d{4}-W\d{2}\.json$/;

// List the weekly files under snapshots/<dir>/ (basenames like
// "2026-W18.json"), sorted oldest→newest; empty when the branch is unreadable.
function listWeeklyFiles(dir) {
  const prefix = `snapshots/${dir}/`;
  const listing = runGitOnDataBranch(ref => ['ls-tree', '--name-only', ref, prefix]);
  if (!listing) return [];
  return listing.split('\n')
    .map(p => p.slice(prefix.length))
    .filter(f => WEEKLY_FILE_PATTERN.test(f))
    .sort();
}

// Load the "prior" governance-weekly snapshot for the trends the MCP tool
// exposes. This is NOT the same "prior" governance.js computes at write time
// (store.readLatestGovernanceWeekly, read before that run's write). Governance
// runs 4x/day (self-test.yml) and the weekly file is bucketed by ISO week and
// overwritten on every run, so by the time this read-only tool queries the
// data branch, the lexicographically-last file already holds the *current*
// run's findings (the same data as snapshots/governance.json) — any
// earlier-that-day run's findings were already overwritten and are gone.
// The only genuinely prior data point still on disk is the previous distinct
// weekly file, i.e. the second-most-recent entry in the sorted listing. That
// makes this a week-over-week comparison rather than governance.js's
// run-over-run one — the correct analogue for a consumer with no access to
// the in-process context.priorAutofixNotDrivenCount.
// `fromEnd` 2 is that prior file; 1 is the newest, i.e. the current run's.
function loadGovernanceWeekly(fromEnd = 2) {
  try {
    const files = listWeeklyFiles('governance-weekly');
    if (files.length < fromEnd) return null;
    const file = files[files.length - fromEnd];
    const raw = loadFromDataBranch(`snapshots/governance-weekly/${file}`);
    if (!raw) return null;
    return { week: file.match(/(\d{4}-W\d{2})/)?.[1], data: JSON.parse(raw) };
  } catch {
    return null;
  }
}

// Pure: derive a week-over-week trend for a governance finding count from the
// current count and a prior governance-weekly snapshot's parsed data (or
// null/malformed → no trend). `predicate` selects which findings count toward
// the metric (e.g. isAutofixNotDriven, or a `type === 'open-vulnerability'`
// check) — shared math via report-shared.js's computeCountTrend so this and
// the dashboard's buildAutofixNudge never drift on direction semantics. Kept
// separate from loadGovernanceWeekly's git I/O so it's unit-testable
// without a data branch, mirroring governance.js's priorAutofixNotDrivenCount.
// Every governance count trend reads as a regression when it rises (more
// repos in a bad state is worse), hence the fixed invert: true.
function computeGovernanceCountTrend(currentCount, priorWeeklyData, predicate) {
  if (!Array.isArray(priorWeeklyData?.findings)) return null;
  const previous = priorWeeklyData.findings.filter(predicate).length;
  return computeCountTrend(currentCount, previous, { invert: true });
}

function computeAutofixNotDrivenTrend(currentCount, priorWeeklyData) {
  return computeGovernanceCountTrend(currentCount, priorWeeklyData, isAutofixNotDriven);
}

// A repo whose scanner went unread drops out of the count without anything
// being fixed (#477), so when more repos are unread than in the prior week a
// fall or a flat line proves nothing and the direction is `unknown`. A rise
// stays `worsening`: the unread repos could only add to it. A file written
// before the field existed counts as none unread; a null current count (not
// known to belong to this run) is treated as a rise.
function computeOpenVulnerabilitiesTrend(currentCount, priorWeeklyData, currentUnread = 0) {
  const trend = computeGovernanceCountTrend(currentCount, priorWeeklyData, f => f.type === 'open-vulnerability');
  if (trend && trend.direction !== 'worsening' && (currentUnread === null || currentUnread > (priorWeeklyData.unreadSecurity ?? 0))) {
    trend.direction = 'unknown';
  }
  return trend;
}

function computeTierRegressionsTrend(currentCount, priorWeeklyData) {
  return computeGovernanceCountTrend(currentCount, priorWeeklyData, f => f.type === 'tier-regression');
}

// Normalize a parsed weekly snapshot to a flat { repoName: data } map.
// Supports both v1 envelope ({ schema_version, repos }) and legacy flat format.
function unwrapWeeklyRepos(parsed) {
  if (!parsed) return {};
  // v1 envelope: { schema_version, repos: {...} }. Require schema_version so a
  // legacy flat map that happens to contain a repo literally named "repos" is
  // not mistaken for the envelope.
  if (parsed.schema_version && parsed.repos && typeof parsed.repos === 'object') return parsed.repos;
  // Legacy flat shape — keys are repo names directly.
  return parsed;
}


// --- Resource definitions ---

const RESOURCES = [
  {
    uri: 'repo-butler://snapshot/latest',
    name: 'Latest Snapshot',
    description: 'Full observation snapshot from the most recent pipeline run',
    mimeType: 'application/json',
  },
  {
    uri: 'repo-butler://portfolio/health',
    name: 'Portfolio Health',
    description: 'Health tier classification for every portfolio repo',
    mimeType: 'application/json',
  },
  {
    uri: 'repo-butler://portfolio/campaigns',
    name: 'Campaign Status',
    description: 'Compliance status for each improvement campaign',
    mimeType: 'application/json',
  },
];

function readResource(uri) {
  if (uri === 'repo-butler://snapshot/latest') {
    const snapshot = loadSnapshot();
    if (!snapshot) return null;
    return JSON.stringify(snapshot, null, 2);
  }

  if (uri === 'repo-butler://portfolio/health') {
    return JSON.stringify(computePortfolioHealth(), null, 2);
  }

  if (uri === 'repo-butler://portfolio/campaigns') {
    return JSON.stringify(computeCampaigns(), null, 2);
  }

  return null;
}

// --- Tool definitions ---

const TOOLS = [
  {
    name: 'get_health_tier',
    description: 'Get the health tier (Gold/Silver/Bronze/None) for a specific repo, with a pass/fail checklist showing what\'s needed for the next tier.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository name (without owner prefix)' },
      },
      required: ['repo'],
    },
    handler: (args) => toolGetHealthTier(args.repo),
  },
  {
    name: 'get_campaign_status',
    description: 'Get compliance status for all improvement campaigns across the portfolio.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => toolGetCampaignStatus(),
  },
  {
    name: 'query_portfolio',
    description: 'Query portfolio repos by filter criteria. Returns matching repos with their health data.',
    inputSchema: {
      type: 'object',
      properties: {
        tier: { type: 'string', enum: ['gold', 'silver', 'bronze', 'none', 'provisional'], description: 'Filter by confirmed health tier, or "provisional" for repos whose only Gold blocker is an unread scanner (tier_provisional)' },
      },
    },
    handler: (args) => toolQueryPortfolio(args),
  },
  {
    name: 'get_snapshot_diff',
    description: 'Compare current snapshot against the previous one. Shows what changed since the last pipeline run.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => toolGetSnapshotDiff(),
  },
  {
    name: 'get_governance_findings',
    description: 'Get portfolio governance findings: standards gaps, policy drift, tier uplift opportunities, tier regressions (repos whose health tier fell since the previous weekly snapshot), stale butler PRs (repo-butler-opened PRs that never landed — counted as staleButlerPRs, each carrying per-PR state: awaiting-human / blocked-persistent / blocked-transient / ci-none / ci-pending / unknown), stalled alerts (open Dependabot alerts past the staleness threshold with no Dependabot PR addressing them — counted as stalledAlerts, each alert carrying a classification of why it is stuck: reachable-by-update / direct-dependency / disjoint-ranges / out-of-scope / override / unknown), stuck security PRs (open Dependabot PRs fixing an open critical/high alert, unmerged past a 3-day threshold — counted as securityPRsStuck, each PR carrying state awaiting-human / ci-red / ci-pending / ci-none / unknown / unclassified and majorBump), unguarded auto-merge (repos where Dependabot auto-merge is on but the default branch requires no status check, so a bump can merge before CI — counted as automergeUnguarded), release-advice findings (one per open release PR, judging whether what has accumulated since the last release is worth shipping: verdict release-now / good-moment / wait / breaking / quiet, with a one-sentence reason, the since date the verdict first held, daysSinceRelease against the repo\'s usual gapDays, counts of features and fixes, shipped-code security fixes, a state saying whether the PR could be merged as it stands, an optional lifecycle note on a lingering pre-release or open release-ready issues — counted as releasesToConsider; the note drafted for the release PR is never stored in a finding, it is read live with scripts/release-note.js draft and posted only through scripts/release-note.js post after the owner approves that exact text; a release PR is meant to stay open, so wait and quiet are information, never a nudge, and remediation.commands is shown to the owner, never run unprompted), owner-move findings (factory Phase 3, one per repo: open issues and PRs whose next move is the owner\'s, each with reason stale-closing / ci-approval-needed / pushed-since-review / reporter-replied / no-response and waitingDays, plus authorStale PRs waiting on their author; numbers and labels only, no titles; soak true while the detector is report-only — counted as ownerMoveItems), and open-vulnerability findings (repos with open critical/high Dependabot/code-scanning alerts, or any secret-scanning hit) from the latest pipeline run. When the audits could not read some repos the answer carries warnings and summary.unreadRepos names them: findings for those repos may be missing, so an empty or short list is not an all-clear (unreadRepos is null when nothing was recorded). Every finding\'s remediation.station names where it is acted on (ADR-016); get_work_orders groups the findings by cause. Dependabot-sourced open-vulnerability findings carry autofixEnabled (true = GitHub automated security fixes ON, false = OFF/paused, null = unknown); autofix-ON findings also carry fixInFlight (true = an open, recent Dependabot PR addresses every critical/high alert; false = it does not, with unaddressedAlerts / unpatchedAlerts, or the fix is stuck (fixStuck) or an alert stalled (alertStalled); null = could not be read), and only fixInFlight true is downgraded to medium; the summary counts autofixInFlight (evidenced) / autofixOnWithoutEvidence / autofixNotDriven, openVulnerabilities, and tierRegressions, each paired with a week-over-week trend (autofixNotDrivenTrend / openVulnerabilitiesTrend / tierRegressionsTrend: current/previous/delta/direction/previousWeek, null if no prior snapshot).',
    inputSchema: { type: 'object', properties: {} },
    handler: () => toolGetGovernanceFindings(),
  },
  {
    name: 'trigger_refresh',
    description: 'Trigger a fresh report regeneration via the GitHub Actions workflow. This is the one tool here that acts rather than reads: it dispatches a workflow run with your gh credentials. By default the run is a dry run, which still regenerates and publishes the dashboards but opens no pull request and files no issue. Pass live: true only when the user has asked for those writes too. The run is asynchronous and takes ~7 minutes. Returns a status message with a link to the Actions page.',
    inputSchema: {
      type: 'object',
      properties: {
        phase: { type: 'string', enum: ['report', 'all', 'monitor'], default: 'report', description: 'Pipeline phase to run. "report" regenerates dashboards only, "all" runs the full pipeline, "monitor" runs continuous event detection.' },
        live: { type: 'boolean', default: false, description: 'false (default) dispatches a dry run: dashboards are regenerated, but the roadmap pull request, onboarding pull requests and private tracking issues are not written. true dispatches a live run that may open them. Only set true on an explicit request from the user.' },
      },
    },
    handler: (args) => toolTriggerRefresh(args?.phase || 'report', { live: args?.live === true }),
    // Dispatches a workflow; reads nothing from the data branch, so a
    // staleness envelope on the response would describe nothing it returned.
    readsDataBranch: false,
  },
  {
    name: 'get_monitor_events',
    description: 'Get a summary of the last monitor run: when it ran, how many events it detected, how many issue and PR numbers it has already seen (not the open count) and how many security alerts it is tracking. Counts only: the events themselves are not stored.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => toolGetMonitorEvents(),
  },
  {
    name: 'get_watchlist',
    description: 'Get items the agent council placed on the watchlist for later re-evaluation. These are events or proposals that need more evidence before action.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => toolGetWatchlist(),
  },
  {
    name: 'get_council_personas',
    description: 'Get the agent council personas and their roles. Useful for understanding which perspectives evaluate events and proposals.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => toolGetCouncilPersonas(),
    // Reads PERSONAS from council.js in this checkout, not the data branch.
    readsDataBranch: false,
  },
  {
    name: 'get_weekly_trend',
    description: 'Get a weekly time-series of health metrics (open issues, CI pass rate, community health, tier) for a single repo, or aggregate metrics across the whole portfolio when no repo is specified.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository name (without owner). Omit or pass null for portfolio-wide aggregate.' },
        weeks: { type: 'number', description: 'Number of recent weeks to include (1–12, default 12).' },
      },
    },
    handler: (args) => toolGetWeeklyTrend(args?.repo ?? null, args?.weeks),
  },
  {
    name: 'get_open_governance_prs',
    description: 'List outstanding repo-butler/apply-* governance PRs across the active portfolio. Reads the latest weekly snapshot for the repo list, then queries the gh CLI for open PRs on that branch prefix per repo.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => toolGetOpenGovernancePrs(),
  },
  {
    name: 'get_work_orders',
    description: 'Get the factory work orders (ADR-016) from the latest pipeline run: the governance findings partitioned by cause, so one decision appears once. Causes are repo-security (one repo\'s critical/high alerts plus the tier findings and stuck security PRs that exist because of them), dependency (the same stalled package and classification across repos), release-ci (release PRs in several repos blocked in the same CI state) and single. Each order has a priority (its most urgent member\'s), the station that acts on it, the repos, its members (finding type and repo, plus alert numbers for stalled alerts) and a next action. Every finding is in exactly one order; get_governance_findings has the evidence behind each.',
    inputSchema: {
      type: 'object',
      properties: {
        min_priority: { type: 'string', enum: ['high', 'medium', 'low'], default: 'low', description: 'Only orders at or above this priority.' },
      },
    },
    handler: (args) => toolGetWorkOrders(args?.min_priority || 'low'),
  },
  {
    name: 'get_track_record',
    description: 'Get the factory track record (ADR-016): for each action class, how the owner judged the actions the butler took or drafted — accepted-unchanged, edited, rejected, skipped or auto-merged — with the current streak of unchanged accepts, the graduation mode (unattended / schedule / never), the streak target and whether the class is ready to graduate. Graduation is always the owner\'s config change; ready only says the evidence is there. Cloud entries are derived from closed repo-butler PRs; local entries are synced from the owner\'s machine.',
    inputSchema: {
      type: 'object',
      properties: {
        action_class: { type: 'string', description: 'Optional. One action class (e.g. apply:codeowners, prune-merged-worktree); also returns its recent entries.' },
      },
    },
    handler: (args) => toolGetTrackRecord(args?.action_class ?? null),
  },
  {
    name: 'list_stale_dependabot_prs',
    description: 'List stale Dependabot PRs detected by the dependabot-stale governance audit. Projects findings from snapshots/governance.json filtered by minimum age in days.',
    inputSchema: {
      type: 'object',
      properties: {
        min_age_days: { type: 'number', description: 'Minimum PR age in days (1–365, default 30).' },
      },
    },
    handler: (args) => toolListStaleDependabotPrs(args?.min_age_days),
  },
];

// Every tool answering from the data branch carries a staleness envelope, and
// it is attached here rather than in each handler so a new tool cannot ship
// without one. Opting out is explicit (`readsDataBranch: false`) and currently
// applies only to the two tools that read nothing from the branch. Errors are
// annotated too — an error is exactly when the caller most wants to know the
// checkout might be the problem.
function callTool(name, args = {}) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) return null;
  const result = tool.handler(args || {});
  if (tool.readsDataBranch === false) return result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  return { ...result, staleness: readStaleness() };
}

// --- Tool implementations ---

function toolGetHealthTier(repoName) {
  const weekly = loadPortfolioWeekly();
  if (!weekly?.data) return { error: 'No portfolio data available' };

  const allRepos = unwrapWeeklyRepos(weekly.data);
  const hasRepo = Object.prototype.hasOwnProperty.call(allRepos, repoName);
  const repoData = hasRepo ? allRepos[repoName] : undefined;
  if (!repoData) {
    const available = Object.keys(allRepos).join(', ');
    return { error: `Repo '${repoName}' not found. Available: ${available}` };
  }

  const { tier, checks, provisional } = tierStatus(repoData, tierOptions(repoName));
  const next = nextTier(tier);
  // Only observed failures are needed (#477): a check an unread scanner failed
  // is not work anyone can do, and for a provisional repo nothing is.
  const needed = next ? observedFailingChecks(repoData, checks).filter(c => isCheckRequiredForTier(c, next)) : [];

  return {
    repo: repoName,
    tier,
    tier_provisional: provisional,
    week: weekly.week,
    checks,
    next_tier: next,
    needed_for_next: needed.map(c => c.name),
  };
}

function toolGetCampaignStatus() {
  return computeCampaigns();
}

function toolQueryPortfolio(filters) {
  const weekly = loadPortfolioWeekly();
  if (!weekly?.data) return { error: 'No portfolio data available' };

  let repos = Object.entries(unwrapWeeklyRepos(weekly.data)).map(([name, data]) => {
    const { tier, provisional } = tierStatus(data, tierOptions(name));
    return { name, tier, tier_provisional: provisional, ...data };
  });

  // A provisional repo is confirmed in no tier (#477), so a tier filter leaves
  // it out and `provisional` selects exactly those repos.
  if (filters.tier === 'provisional') {
    repos = repos.filter(r => r.tier_provisional);
  } else if (filters.tier) {
    repos = repos.filter(r => r.tier === filters.tier && !r.tier_provisional);
  }

  return { week: weekly.week, count: repos.length, repos };
}

function toolGetSnapshotDiff() {
  const currentRaw = loadFromDataBranch('snapshots/latest.json');
  const previousRaw = loadFromDataBranch('snapshots/previous.json');

  if (!currentRaw) return { error: 'No current snapshot available' };
  if (!previousRaw) return { message: 'No previous snapshot to compare against (first run?)' };

  const current = JSON.parse(currentRaw);
  const previous = JSON.parse(previousRaw);

  const cs = current.summary || {};
  const ps = previous.summary || {};

  return {
    current_timestamp: current.timestamp,
    previous_timestamp: previous.timestamp,
    changes: {
      open_issues: { was: ps.open_issues, now: cs.open_issues, delta: (cs.open_issues || 0) - (ps.open_issues || 0) },
      merged_prs: { was: ps.recently_merged_prs, now: cs.recently_merged_prs, delta: (cs.recently_merged_prs || 0) - (ps.recently_merged_prs || 0) },
      releases: { was: ps.releases, now: cs.releases, delta: (cs.releases || 0) - (ps.releases || 0) },
      community_health: { was: ps.community_health, now: cs.community_health },
      ci_pass_rate: { was: ps.ci_pass_rate, now: cs.ci_pass_rate },
      bus_factor: { was: ps.bus_factor, now: cs.bus_factor },
    },
  };
}

// Stamp `previousWeek` onto a trend object when both are present, so a
// non-null trend is always fully shaped (never missing the label for what
// it's being compared against).
function withPreviousWeek(trend, week) {
  if (trend && week) trend.previousWeek = week;
  return trend;
}

// The unread counts live in the newest weekly file, a separate write from
// governance.json. It is paired with these findings only when that file carries
// the same findings, i.e. it is the same run; otherwise one failed write would
// pair one run's findings with another's counts, so they are unknown (null).
function weeklyOfSameRun(findings) {
  const latest = loadGovernanceWeekly(1)?.data;
  return Array.isArray(latest?.findings) && JSON.stringify(latest.findings) === JSON.stringify(findings) ? latest : null;
}

// Top-level `warnings` for a listing that comes from the governance audits, so
// that a partial or empty one is not read as complete. `null` is unknown, not
// none: only a recorded empty list is silent.
function unreadWarnings(unreadRepos) {
  if (!unreadRepos) return { warnings: [{ kind: 'governance_coverage_unknown', message: 'No record of which repos the governance audits could read for these findings, so some may be missing.' }] };
  if (!unreadRepos.length) return {};
  const count = `${unreadRepos.length} repo${unreadRepos.length === 1 ? '' : 's'}`;
  return { warnings: [{ kind: 'governance_unread', message: `Governance could not read everything for ${count} (${unreadRepos.join(', ')}), so findings for them may be missing.` }] };
}

function toolGetGovernanceFindings() {
  const raw = loadFromDataBranch('snapshots/governance.json');
  if (!raw) return { findings: [], message: 'No governance findings available — run the full pipeline first' };
  try {
    const findings = JSON.parse(raw);
    const openVulnerabilities = findings.filter(f => f.type === 'open-vulnerability').length;
    const autofixNotDriven = findings.filter(isAutofixNotDriven).length;
    const tierRegressions = findings.filter(f => f.type === 'tier-regression').length;
    const prior = loadGovernanceWeekly(2);
    const run = weeklyOfSameRun(findings);
    const unreadSecurity = run ? (run.unreadSecurity ?? 0) : null;
    // A file written before the field existed records nothing: null, unknown.
    const unreadRepos = trustedRepoNames(run?.unreadRepos);
    const autofixNotDrivenTrend = withPreviousWeek(computeAutofixNotDrivenTrend(autofixNotDriven, prior?.data), prior?.week);
    const openVulnerabilitiesTrend = withPreviousWeek(computeOpenVulnerabilitiesTrend(openVulnerabilities, prior?.data, unreadSecurity), prior?.week);
    const tierRegressionsTrend = withPreviousWeek(computeTierRegressionsTrend(tierRegressions, prior?.data), prior?.week);
    return {
      findings,
      ...unreadWarnings(unreadRepos),
      summary: {
        total: findings.length,
        gaps: findings.filter(f => f.type === 'standards-gap').length,
        drift: findings.filter(f => f.type === 'policy-drift').length,
        uplift: findings.filter(f => f.type === 'tier-uplift').length,
        // G7 Gold ratchet: repos whose tier fell since the previous weekly
        // portfolio snapshot. The loss-side mirror of `uplift`, with the same
        // week-over-week trend treatment as openVulnerabilitiesTrend below.
        tierRegressions,
        tierRegressionsTrend,
        // G12: repos with butler-opened PRs that never landed — the butler's own
        // remediation rotting. Each finding's stalePRs[] carries the per-PR state.
        staleButlerPRs: findings.filter(f => f.type === 'stale-butler-pr').length,
        // G13: repos carrying open Dependabot alerts past the staleness
        // threshold with no Dependabot PR addressing them. Each finding's
        // alerts[] carries the per-alert classification (why it is stuck).
        stalledAlerts: findings.filter(f => f.type === 'stalled-alert').length,
        // Repos with a Dependabot PR fixing an open critical/high alert left
        // open past the threshold. Each finding's stuckPRs[] carries the CI
        // state and whether it is a major bump.
        securityPRsStuck: findings.filter(f => f.type === 'security-pr-stuck').length,
        automergeUnguarded: findings.filter(f => f.type === 'automerge-unguarded').length,
        // Factory Phase 2: release advice. One finding per open release PR;
        // releasesToConsider counts the verdicts worth acting on (release-now,
        // good-moment, breaking), so wait and quiet never read as a nudge.
        releasesToConsider: findings.filter(f => f.type === 'release-advice' && ACTIONABLE.has(f.verdict)).length,
        // Factory Phase 3 (ADR-016): items whose next move is the owner's,
        // summed across repos. Soaking findings count too; soak only changes
        // where they route, not whether they are true.
        ownerMoveItems: findings.filter(f => f.type === 'owner-move').reduce((n, f) => n + (Array.isArray(f.items) ? f.items.length : 0), 0),
        openVulnerabilities,
        // Week-over-week trend for openVulnerabilities, from the same
        // governance-weekly history stream as autofixNotDrivenTrend below (see
        // loadGovernanceWeekly for why this is week-over-week rather than
        // run-over-run). null when no prior weekly snapshot exists yet.
        openVulnerabilitiesTrend,
        // #477: repos whose alerts went unread this run. They are absent from
        // openVulnerabilities, which is therefore a lower bound when this is > 0.
        // null when the weekly file is from a different run than these findings.
        unreadSecurity,
        // Repos the governance audits could not read this run: a finding for one
        // may be missing. null when not recorded for these findings.
        unreadRepos,
        // ADR-012 Phase 3: dependabot-sourced open-vulnerability findings split by
        // autofix state. autofixInFlight counts ON *with evidence* (fixInFlight —
        // an open, recent Dependabot PR definitely fixes every critical/high
        // alert), never the setting alone, which was the blind spot; the rest of
        // ON is autofixOnWithoutEvidence; OFF/paused is autofixNotDriven. Each
        // finding carries the per-repo `autofixEnabled` and `fixInFlight` detail.
        autofixInFlight: findings.filter(isAutofixInFlight).length,
        autofixOnWithoutEvidence: findings.filter(isAutofixOnWithoutEvidence).length,
        autofixNotDriven,
        autofixNotDrivenTrend,
        // ADR-007 remediation contract: route findings by executor hint.
        byExecutor: {
          template: findings.filter(f => f.remediation?.executor === 'template').length,
          settings: findings.filter(f => f.remediation?.executor === 'settings').length,
          agent: findings.filter(f => f.remediation?.executor === 'agent').length,
          manual: findings.filter(f => f.remediation?.executor === 'manual').length,
        },
      },
    };
  } catch {
    return { findings: [], error: 'Failed to parse governance findings' };
  }
}

function getRepoSlug() {
  const match = io.git(['remote', 'get-url', 'origin'])?.match(/github\.com[/:]([^/]+\/[^/.]+)/);
  return match ? match[1] : null;
}

// The server's one write. It defaults to a dry run because its caller is an
// agent whose context holds text from the data branch (issue and PR titles
// written by third parties): a refresh it was talked into should not also open
// pull requests across the portfolio. `live` must be the boolean true.
function toolTriggerRefresh(phase, { live = false } = {}) {
  const validPhases = ['report', 'all', 'monitor'];
  if (!validPhases.includes(phase)) {
    return { error: `Invalid phase "${phase}". Use "report", "all", or "monitor".` };
  }

  const repo = getRepoSlug();
  if (!repo) {
    return { error: 'Could not determine repository from git remote.' };
  }

  try {
    const output = io.gh([
      'workflow', 'run', 'Repo Butler',
      '--repo', repo,
      '--ref', 'main',
      '-f', `phase=${phase}`,
      '-f', `dry-run=${live === true ? 'false' : 'true'}`,
      '-f', 'force-report=true',
    ]);

    return {
      status: 'triggered',
      phase,
      mode: live === true ? 'live' : 'dry-run',
      message: `Report regeneration triggered (phase: ${phase}, ${live === true ? 'live: may open pull requests and issues' : 'dry run: dashboards only, no pull requests or issues'}). Takes ~7 minutes. Check status at https://github.com/${repo}/actions`,
      output: output.trim() || undefined,
    };
  } catch (err) {
    return {
      error: `Failed to trigger refresh: ${err.message?.slice(0, 200)}`,
      hint: 'Ensure the gh CLI is installed and authenticated.',
    };
  }
}

function toolGetMonitorEvents() {
  const raw = loadFromDataBranch('snapshots/monitor-cursor.json');
  if (!raw) return { events: [], message: 'No monitor data available — run the monitor phase first.' };

  try {
    const cursor = JSON.parse(raw);
    return {
      last_run: cursor.timestamp,
      repository: cursor.repository,
      total_events: cursor.last_event_count || 0,
      known_issues: cursor.known_issue_numbers?.length || 0,
      known_prs: cursor.known_pr_numbers?.length || 0,
      known_security_alerts: (cursor.known_dependabot_alerts?.length || 0)
        + (cursor.known_code_scanning_alerts?.length || 0)
        + (cursor.known_secret_scanning_alerts?.length || 0),
    };
  } catch {
    return { events: [], error: 'Failed to parse monitor data.' };
  }
}

function toolGetWorkOrders(minPriority) {
  const raw = loadFromDataBranch(WORK_ORDERS_PATH);
  if (!raw) return { orders: [], message: 'No work orders available — either no pipeline run has written them yet, or snapshots/work-orders.json could not be read from the data branch.' };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'snapshots/work-orders.json is not valid JSON' };
  }
  const rank = { high: 3, medium: 2, low: 1 };
  const floor = rank[minPriority] ?? 1;
  const all = (Array.isArray(parsed?.orders) ? parsed.orders : []).filter(o => o && typeof o === 'object');
  const orders = all.filter(o => (rank[o?.priority] ?? 0) >= floor);
  return {
    generated_at: parsed?.generated_at ?? null,
    total: all.length,
    shown: orders.length,
    byCause: all.reduce((acc, o) => ({ ...acc, [o.cause]: (acc[o.cause] ?? 0) + 1 }), {}),
    orders,
    ...unreadWarnings(trustedRepoNames(parsed?.unread_repos)),
  };
}

function toolGetTrackRecord(actionClass) {
  const raw = loadFromDataBranch(TRACK_RECORD_PATH);
  // Absent and unreadable are told apart only as far as a failed read allows,
  // as get_watchlist does; never "no record" when the read failed.
  if (!raw) return { classes: {}, message: 'No track record available — either nothing has been recorded yet, or snapshots/track-record.json could not be read from the data branch.' };
  let entries;
  try {
    entries = (JSON.parse(raw)?.entries ?? []).filter(isValidEntry);
  } catch {
    return { error: 'snapshots/track-record.json is not valid JSON' };
  }
  const classes = summariseTrackRecord(entries);
  if (actionClass == null) return { total: entries.length, classes };
  if (typeof actionClass !== 'string' || !Object.hasOwn(classes, actionClass)) {
    return { error: `no entries for action class ${typeof actionClass === 'string' ? actionClass.slice(0, 60) : '(invalid)'}`, classes: Object.keys(classes) };
  }
  return { actionClass, ...classes[actionClass], recent: entries.filter(e => e.actionClass === actionClass).slice(-20) };
}

function toolGetWatchlist() {
  const raw = loadFromDataBranch('snapshots/watchlist.json');
  // Three claims are distinct here and only one of them is supported: the
  // council watchlisted nothing, IDEATE never wrote the file, and the read
  // failed. loadFromDataBranch returns null for all of the latter two (branch
  // not fetched, no git, wrong checkout), so say only what a failed read
  // supports and name both possibilities — the staleness envelope carries how
  // old the branch is.
  if (!raw) return { items: [], message: 'No watchlist available — either nothing has been watchlisted yet, or snapshots/watchlist.json could not be read from the data branch.' };

  try {
    const items = JSON.parse(raw);
    return {
      total: items.length,
      items: items.map(i => ({
        title: i.title,
        type: i.type,
        severity: i.severity,
        // A G8-demoted cross-repo proposal is the population this file exists
        // to surface; without these two it reads as an ordinary watch verdict
        // with no indication of which repo it targets or why it was held back.
        targetRepo: i.targetRepo,
        held_back_reason: i.held_back_reason,
        added_at: i.added_at,
        review_count: i.review_count || 0,
        council_summary: i.council_summary,
      })),
    };
  } catch {
    return { items: [], error: 'Failed to parse watchlist.' };
  }
}

function toolGetCouncilPersonas() {
  return {
    description: 'The agent council evaluates events and proposals from five specialist perspectives before deciding to act, watch, or dismiss.',
    personas: Object.values(PERSONAS).map(({ name, role, focus }) => ({ name, role, focus })),
    verdicts: ['act (take action now)', 'watch (re-evaluate later)', 'dismiss (no action needed)'],
    modes: ['quick (single LLM call, all perspectives)', 'full (separate call per agent + synthesis)'],
  };
}

// --- Input validators ---

// GitHub repo names: alphanumerics, dots, hyphens, underscores; 1–100 chars.
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function isValidRepoName(name) {
  return typeof name === 'string' && REPO_NAME_RE.test(name);
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

// --- New read-only tools ---

// The tier a weekly snapshot RECORDS, not one re-derived from it.
// `computeHealthTier` measures release and push age against `Date.now()`, so
// recomputing an archived week re-scores it with today's clock: a release that
// was 30 days old in W22 reads as 100+ days old now, and that week
// retroactively fails the Gold release check. Historical Gold counts therefore
// decayed as the snapshots aged, which is not a trend — it is the clock moving.
// `store.js` already wrote the correct tier at the time, with the exemption
// applied, so read it. The recompute stays as the fallback for any snapshot
// written before `computed` existed.
function weekTier(data, repoName) {
  const stored = data?.computed?.tier;
  if (stored) return stored;
  return computeHealthTier(data, tierOptions(repoName)).tier;
}

// Whether a week's tier was provisional (#477), on the same record-first rule
// as weekTier: the stored flag, else one derived from the stored checks (which
// isTierProvisional prefers to a recompute, so no clock enters it).
function weekProvisional(data, repoName) {
  return isRecordProvisional(data, tierOptions(repoName));
}

function projectWeekRow(week, data, repoName) {
  if (!data) return null;
  const tier = weekTier(data, repoName);
  return {
    week,
    open_issues: data.open_issues ?? null,
    ci_pass_rate: data.ciPassRate ?? null,
    community_health: data.communityHealth ?? null,
    tier,
    tier_provisional: weekProvisional(data, repoName),
  };
}

function toolGetWeeklyTrend(repoName, weeksArg) {
  const weeks = clampInt(weeksArg, 12, 1, 12);

  if (repoName !== null && repoName !== undefined && !isValidRepoName(repoName)) {
    return { error: 'Invalid repo name. Must match [A-Za-z0-9][A-Za-z0-9._-]{0,99}.' };
  }

  const files = listWeeklyFiles('portfolio-weekly');
  if (files.length === 0) return { error: 'No portfolio-weekly snapshots available.' };

  const selected = files.slice(-weeks);
  const parsed = selected.map(file => {
    const week = file.match(/(\d{4}-W\d{2})/)?.[1] ?? file.replace(/\.json$/, '');
    const raw = loadFromDataBranch(`snapshots/portfolio-weekly/${file}`);
    if (!raw) return null;
    try {
      return { week, repos: unwrapWeeklyRepos(JSON.parse(raw)) };
    } catch {
      return null;
    }
  }).filter(Boolean);

  if (parsed.length === 0) return { error: 'Could not parse any weekly snapshots.' };

  // Per-repo time-series. When a name lookup misses, fall back to matching
  // by GitHub repo ID — this bridges renames across historical snapshots.
  if (repoName) {
    const latest = parsed[parsed.length - 1];
    const repoId = latest?.repos?.[repoName]?.id ?? null;
    const findRepo = (repos) => repos[repoName]
      ?? (repoId ? Object.values(repos).find(r => r?.id === repoId) : undefined);
    const series = parsed
      .map(({ week, repos }) => projectWeekRow(week, findRepo(repos), repoName))
      .filter(Boolean);
    return { repo: repoName, weeks: series.length, series };
  }

  // Portfolio-wide aggregate per week.
  const aggregate = parsed.map(({ week, repos }) => {
    const entries = Object.entries(repos);
    const tierCounts = { gold: 0, silver: 0, bronze: 0, none: 0 };
    let tierUnknown = 0;
    let totalOpenIssues = 0;
    let ciSum = 0, ciCount = 0;
    let chSum = 0, chCount = 0;
    for (const [name, data] of entries) {
      const tier = weekTier(data, name);
      // A week whose run left a scanner unread must not read as a Gold dip.
      if (weekProvisional(data, name)) tierUnknown++;
      else if (tierCounts[tier] !== undefined) tierCounts[tier]++;
      if (typeof data.open_issues === 'number') totalOpenIssues += data.open_issues;
      if (typeof data.ciPassRate === 'number') { ciSum += data.ciPassRate; ciCount++; }
      if (typeof data.communityHealth === 'number') { chSum += data.communityHealth; chCount++; }
    }
    return {
      week,
      repos: entries.length,
      total_open_issues: totalOpenIssues,
      avg_ci_pass_rate: ciCount > 0 ? ciSum / ciCount : null,
      avg_community_health: chCount > 0 ? chSum / chCount : null,
      tier_distribution: tierCounts,
      tier_unknown: tierUnknown,
    };
  });

  return { weeks: aggregate.length, series: aggregate };
}

function toolGetOpenGovernancePrs() {
  const weekly = loadPortfolioWeekly();
  if (!weekly?.data) return { prs: [], error: 'No portfolio data available.' };

  const owner = getRepoSlug()?.split('/')[0];
  if (!owner) return { prs: [], error: 'Could not determine repo owner from git remote.' };

  const repos = Object.keys(unwrapWeeklyRepos(weekly.data)).filter(isValidRepoName);

  const prs = [];
  const warnings = [];
  let ghMissing = false;

  for (const repo of repos) {
    if (ghMissing) break; // gh isn't installed — no point retrying every repo

    try {
      // gh's --head is exact-match, not prefix-match. List ALL open PRs and
      // filter client-side for our prefix. Modest per-repo cost; the pre-filter
      // approach silently returned empty for every repo.
      const output = io.gh([
        'pr', 'list',
        '--repo', `${owner}/${repo}`,
        '--state', 'open',
        '--json', 'number,url,headRefName,createdAt',
        '--limit', '50',
      ]);

      const list = JSON.parse(output || '[]');
      for (const pr of list) {
        if (typeof pr.headRefName !== 'string' || !pr.headRefName.startsWith('repo-butler/apply-')) continue;
        const tool = pr.headRefName.replace(/^repo-butler\/apply-/, '').split('/')[0] || null;
        prs.push({
          repo,
          pr_number: pr.number,
          pr_url: pr.url,
          tool,
          opened_at: pr.createdAt,
        });
      }
    } catch (err) {
      // Distinguish "gh not installed" (single global warning) from per-repo
      // failures (auth, missing repo, rate limit). Surface both — silently
      // returning empty made "no PRs" indistinguishable from "infra broken".
      if (err.code === 'ENOENT') {
        warnings.push({ kind: 'gh_unavailable', message: 'gh CLI not found in PATH' });
        ghMissing = true;
      } else {
        warnings.push({ kind: 'repo_query_failed', repo, message: err.message?.split('\n')[0] || 'unknown error' });
      }
    }
  }

  return warnings.length > 0
    ? { owner, count: prs.length, prs, warnings }
    : { owner, count: prs.length, prs };
}

function toolListStaleDependabotPrs(minAgeArg) {
  const minAgeDays = clampInt(minAgeArg, 30, 1, 365);

  const raw = loadFromDataBranch('snapshots/governance.json');
  if (!raw) return { min_age_days: minAgeDays, count: 0, prs: [], message: 'No governance findings available — run the governance phase first.' };

  let findings;
  try {
    findings = JSON.parse(raw);
  } catch {
    return { min_age_days: minAgeDays, count: 0, prs: [], error: 'Failed to parse governance findings.' };
  }

  const owner = getRepoSlug()?.split('/')[0] || null;
  const prs = [];

  for (const finding of findings) {
    if (finding?.type !== 'dependabot-stale') continue;
    const repo = finding.repo;
    if (!isValidRepoName(repo)) continue;
    for (const pr of finding.stalePRs || []) {
      const age = Number(pr.age);
      if (!Number.isFinite(age) || age < minAgeDays) continue;
      // pr.number comes from a data-branch JSON file; validate before
      // interpolating into a URL to prevent path traversal (e.g. "1/../settings").
      const prNumber = Number(pr.number);
      if (!Number.isInteger(prNumber) || prNumber < 1) continue;
      prs.push({
        repo,
        pr_number: prNumber,
        pr_url: owner ? `https://github.com/${owner}/${repo}/pull/${prNumber}` : null,
        age_days: age,
        title: pr.title ?? null,
      });
    }
  }

  prs.sort((a, b) => b.age_days - a.age_days);

  const unreadRepos = trustedRepoNames(weeklyOfSameRun(findings)?.unreadRepos);
  return { min_age_days: minAgeDays, count: prs.length, prs, ...unreadWarnings(unreadRepos) };
}

// --- Portfolio computation helpers ---

function computePortfolioHealth() {
  const weekly = loadPortfolioWeekly();
  if (!weekly?.data) return { error: 'No portfolio data available' };

  const repos = Object.entries(unwrapWeeklyRepos(weekly.data)).map(([name, data]) => {
    const { tier, checks, provisional } = tierStatus(data, tierOptions(name));
    return { name, tier, tier_provisional: provisional, checks };
  });

  // A provisional repo is counted as unknown, never in a tier it was not
  // confirmed in (#477).
  const tiers = { gold: 0, silver: 0, bronze: 0, none: 0 };
  let tierUnknown = 0;
  for (const r of repos) {
    if (r.tier_provisional) tierUnknown++;
    else tiers[r.tier]++;
  }

  return { week: weekly.week, total: repos.length, tiers, tier_unknown: tierUnknown, repos };
}

function computeCampaigns() {
  const weekly = loadPortfolioWeekly();
  if (!weekly?.data) return { error: 'No portfolio data available' };
  return { week: weekly.week, campaigns: campaignsFor(unwrapWeeklyRepos(weekly.data)) };
}

// Pure half of computeCampaigns (details keyed by repo name), so the dashboard
// parity test in report-shared.test.js runs this code rather than a copy of it.
function campaignsFor(details) {
  // Filter out exclusion patterns (shadow, test-repo) to match dashboard logic.
  const repos = Object.keys(details)
    .filter(name => !REPO_EXCLUSION_PATTERNS.some(p => name.includes(p)))
    .map(name => ({ name }));

  return CAMPAIGN_DEFS.map(c => {
    const { total, compliant, nonCompliant, percentage } = evaluateCampaign(c, repos, details);
    return {
      name: c.name,
      description: c.description,
      total,
      compliant: compliant.length,
      percentage,
      non_compliant: nonCompliant.map(r => r.name),
    };
  });
}

// --- JSON-RPC transport ---

function respond(id, result) {
  const msg = JSON.stringify({ jsonrpc: '2.0', id, result });
  process.stdout.write(msg + '\n');
}

function respondError(id, code, message) {
  const msg = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
  process.stdout.write(msg + '\n');
}

function handleMessage(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    respondError(null, -32700, 'Parse error');
    return;
  }

  // Notifications (no id) get no response.
  if (msg.id === undefined || msg.id === null) return;

  const { id, method, params } = msg;

  switch (method) {
    case 'initialize':
      respond(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { resources: {}, tools: {} },
        serverInfo: { name: 'repo-butler', version: '1.0.0' },
      });
      break;

    case 'ping':
      respond(id, {});
      break;

    case 'resources/list':
      respond(id, { resources: RESOURCES });
      break;

    case 'resources/read': {
      const uri = params?.uri;
      if (!uri) { respondError(id, -32602, 'Missing uri parameter'); break; }
      const content = readResource(uri);
      if (content === null) { respondError(id, -32602, `Unknown resource: ${uri}`); break; }
      respond(id, { contents: [{ uri, mimeType: 'application/json', text: content }] });
      break;
    }

    case 'tools/list':
      // Project to the protocol's own fields. TOOLS entries also carry
      // internals — `handler` (dropped by JSON.stringify anyway) and
      // `readsDataBranch` (which would otherwise appear on the two tools that
      // set it, as an undocumented field in a public MCP response). Listing
      // the wire fields explicitly keeps any future internal flag from
      // leaking the same way.
      respond(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      break;

    case 'tools/call': {
      const toolName = params?.name;
      if (!toolName) { respondError(id, -32602, 'Missing tool name'); break; }
      const tool = TOOLS.find(t => t.name === toolName);
      if (!tool) { respondError(id, -32602, `Unknown tool: ${toolName}`); break; }
      const result = callTool(toolName, params?.arguments || {});
      if (result === null) { respondError(id, -32603, 'Tool execution failed'); break; }
      respond(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
      break;
    }

    default:
      respondError(id, -32601, `Method not found: ${method}`);
  }
}

// --- Main (only when run directly, not when imported for testing) ---

const isMain = process.argv[1]?.endsWith('mcp.js') || process.argv[1]?.endsWith('src/mcp.js');
if (isMain) {
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', handleMessage);
  rl.on('close', () => process.exit(0));
}

// Export for testing.
export { handleMessage, unwrapWeeklyRepos, computeAutofixNotDrivenTrend, computeOpenVulnerabilitiesTrend, computeTierRegressionsTrend, WEEKLY_FILE_PATTERN, callTool, setIo, weekTier, weekProvisional, computePortfolioHealth, computeStaleness, campaignsFor, TOOLS, RESOURCES };
