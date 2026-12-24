// gold.js — what stands between one repo and Gold, read live.
//
// The data branch is hours old and never holds a private repo, so the
// repo-butler-gold skill and the Herdr app panel's private list read GitHub
// directly with the owner's own token (ADR-018 option A: on the owner's
// machine, on demand, never stored). The tier itself is always
// computeHealthTier's answer; this module only says what to do about it.

import { UNREADABLE_SCANNER, computeHealthTier, getAlertSummary, isHighSeverity, isPublishedRelease, isScannerUnreadable, observedFailingChecks, tierStatus, toPortfolioRepo } from './report-shared.js';
import { fetchPortfolioDetails } from './report-portfolio-data.js';
import { eligibleRepos, DETAIL_BATCH } from './private-view.js';
import { REPO_NAME_PATTERN } from './safety.js';

// Who moves each check. `pr`: a pull request can fix it. `owner`: a decision
// only the owner can make (a licence, a release, a setting). `work`: ordinary
// work with no shortcut.
export const CHECK_ROUTES = Object.freeze({
  'Has a license': { by: 'owner', how: 'Choose a licence (or decide the repo stays without one).' },
  'Has CI workflows': { by: 'pr', how: 'Add a workflow that runs the checks this repo already has.' },
  'Community health above 50%': { by: 'pr', how: 'Add the missing community files.' },
  'Activity in the last 6 months': { by: 'work', how: 'Nothing to fix: it passes with the next real push. If the repo is finished, archive it instead.' },
  'Some activity (within 1 year)': { by: 'work', how: 'Nothing to fix: it passes with the next real push. If the repo is finished, archive it instead.' },
  'Zero critical/high security findings': { by: 'pr', how: 'Fix each critical/high alert. Dismissing one is the owner\'s decision.' },
  'Security scanning configured': { by: 'owner', how: 'Turn on Dependabot alerts in the repo settings.' },
  'Has CI workflows (2+)': { by: 'pr', how: 'Add a second workflow that earns its place.' },
  'Community health above 80%': { by: 'pr', how: 'Add the missing community files.' },
  'Fewer than 10 open bugs': { by: 'work', how: 'Fix or triage open bugs; never close one just to pass.' },
  'Fewer than 20 open issues': { by: 'work', how: 'Fix or triage open issues; never close one just to pass.' },
  'Release in the last 90 days': { by: 'owner', how: 'Publish a release if there is something to ship.' },
});

const ORDER = Object.keys(CHECK_ROUTES);

// Checks that failed because their input could not be read (null), not because
// the repo falls short. The tier still withholds Gold; the plan must not call
// them work.
function unreadChecks(r) {
  const names = [];
  if (r.license == null) names.push('Has a license'); // a repo read without one says 'None'
  if (r.ci == null) names.push('Has CI workflows', 'Has CI workflows (2+)');
  if (r.communityHealth == null) names.push('Community health above 50%', 'Community health above 80%');
  if (r.open_bugs == null && r.open_issues == null) names.push('Fewer than 20 open issues');
  if (r.releasesUnread) names.push('Release in the last 90 days');
  return names;
}

/** The plan to Gold for one repo record: `{ tier, provisional, steps, unread }`. */
export function goldPlan(r, options = {}) {
  const { tier, checks, provisional } = tierStatus(r, options);
  return { tier, provisional, ...stepsToGold(r, checks) };
}

/** `{ steps, unread }` from a repo record and its tier checks, already computed. */
export function stepsToGold(r, checks) {
  const observed = new Set(observedFailingChecks(r, checks).map(c => c.name));
  const nulls = new Set(unreadChecks(r));
  // Bronze checks never block Gold on their own: silver's activity check is stricter.
  const failing = checks.filter(c => !c.passed && c.required_for !== 'bronze');
  const unread = failing.filter(c => !observed.has(c.name) || nulls.has(c.name)).map(c => c.name);
  const steps = failing.filter(c => !unread.includes(c.name))
    .map(c => ({ check: c.name, required_for: c.required_for, ...(CHECK_ROUTES[c.name] || { by: 'owner', how: '' }) }))
    .sort((a, b) => ORDER.indexOf(a.check) - ORDER.indexOf(b.check));
  return { steps, unread };
}

// Names of every check the tier rules can emit, for the test that keeps
// CHECK_ROUTES complete.
export function tierCheckNames() {
  const names = r => computeHealthTier(r).checks.map(c => c.name);
  return [...new Set([...names({ open_bugs: 0 }), ...names({})])];
}

// GitHub lists the temporary private fork behind a draft security advisory
// (`<repo>-ghsa-xxxx-xxxx-xxxx`) as an ordinary private repo. It has no
// issues, Actions or settings of its own and goes away with the advisory.
export const isAdvisoryFork = name => /-ghsa(-[23456789cfghjmpqrvwx]{4}){3}$/i.test(name);

const ALERT_PAGE = 100;
const read = (promise) => promise.then(value => ({ value }), err => ({ status: err?.status ?? 'failed' }));

// The details fetch folds two failed reads into real-looking values, which the
// plan would turn into owner decisions: a failed repo read gives the licence
// 'None', and a failed release list gives no release. The licence in the
// listing was already read, so it wins; a missing release date is read again,
// and one that still cannot be read is marked rather than taken as "none".
// An alert summary covers one page, so a full page with nothing high on it
// says nothing about the alerts after it.
const wholePage = s => (s?.count >= ALERT_PAGE && !isHighSeverity(s) ? UNREADABLE_SCANNER : s);
async function verified(gh, owner, repo, details = {}) {
  const r = { ...repo, ...details, license: repo.license ?? details.license ?? null,
    vulns: wholePage(details.vulns), codeScanning: wholePage(details.codeScanning) };
  if (r.released_at != null) return r;
  const releases = await read(gh.paginate(`/repos/${owner}/${repo.name}/releases`, { max: 20 }));
  if (!('value' in releases)) return { ...r, releasesUnread: true };
  return { ...r, released_at: releases.value.find(isPublishedRelease)?.published_at ?? null };
}

const FETCH = { cache: null, libyear: false, commitsFromSearch: false };

async function withDetails(gh, owner, repos, concurrency) {
  const out = [];
  for (let i = 0; i < repos.length; i += DETAIL_BATCH) {
    const batch = repos.slice(i, i + DETAIL_BATCH);
    const details = await fetchPortfolioDetails(gh, owner, batch, { ...FETCH, concurrency });
    out.push(...await Promise.all(batch.map(r => verified(gh, owner, r, details[r.name]))));
  }
  return out;
}

/** The owner's private repos with live health, busiest first. */
export async function fetchPrivateHealth(gh, owner, { concurrency = 8 } = {}) {
  const raw = await gh.paginate('/user/repos', {
    params: { affiliation: 'owner', visibility: 'private', sort: 'pushed', direction: 'desc' }, max: Infinity,
  });
  const repos = eligibleRepos(raw, owner).filter(r => !isAdvisoryFork(r.name));
  const full = await withDetails(gh, owner, repos.map(r => toPortfolioRepo(r)), concurrency);
  return full.sort((a, b) => (b.commits || 0) - (a.commits || 0));
}

const HIGH = new Set(['critical', 'high']);

// The critical/high alerts on one page of open alerts: `{ found, unread }`.
// The alert endpoints page by cursor, which paginate() does not speak
// (Dependabot answers `page` with a 400), so a full page is `truncated`: what
// it shows is real, and there may be more.
async function highAlerts(gh, path, severityOf, params) {
  const page = await read(gh.request(path, { params: { state: 'open', per_page: ALERT_PAGE, ...params } }));
  if (!('value' in page)) return { found: [], unread: page.status };
  if (!Array.isArray(page.value)) return { found: [], unread: 'malformed' };
  return { found: page.value.filter(a => HIGH.has(severityOf(a))), unread: page.value.length >= ALERT_PAGE ? 'truncated' : null };
}

// The scanner summary the tier is computed from, corrected by the alert list
// read beside it: an alert seen in either always counts (the two run at the same
// time, so one can be newer), a complete list settles an unread summary, and a
// truncated one unsettles a clean summary.
function reconcile(summary, { found, unread }, severityOf) {
  if (found.length > 0) return getAlertSummary(found, severityOf);
  if (isHighSeverity(summary)) return summary;
  if (unread === null) return getAlertSummary([], severityOf);
  return unread === 'truncated' ? UNREADABLE_SCANNER : summary;
}

const dependabotSeverity = a => a.security_vulnerability?.severity || a.security_advisory?.severity;
const codeSeverity = a => a.rule?.security_severity_level;

/**
 * One repo, public or private, with the evidence the skill needs to act: the
 * critical/high alerts and the community files that are missing. A list that
 * could not be read whole is `{ unread: <status>, found: [...] }`, never an
 * empty list; `found` holds the alerts that were seen.
 */
export async function fetchGoldReport(gh, owner, name, options = {}) {
  if (typeof name !== 'string' || !REPO_NAME_PATTERN.test(name) || name === '.' || name === '..') throw new Error('invalid repo name');
  const path = `/repos/${owner}/${name}`;
  const raw = await gh.request(path);
  if (raw.archived || raw.fork) throw new Error(`${raw.archived ? 'archived repos' : 'forks'} carry no tier`);
  const [[details], dependabot, code, community] = await Promise.all([
    withDetails(gh, owner, [toPortfolioRepo(raw)], 8),
    highAlerts(gh, `${path}/dependabot/alerts`, dependabotSeverity, { severity: 'critical,high' }),
    highAlerts(gh, `${path}/code-scanning/alerts`, codeSeverity),
    read(gh.request(`${path}/community/profile`)),
  ]);
  const repo = {
    ...details,
    vulns: reconcile(details.vulns, dependabot, dependabotSeverity),
    codeScanning: reconcile(details.codeScanning, code, codeSeverity),
  };
  const list = ({ found, unread }, map) => (unread === null ? found.map(map) : { unread, found: found.map(map) });
  return {
    repo: name,
    private: Boolean(raw.private),
    default_branch: raw.default_branch,
    ...goldPlan(repo, options),
    alerts: {
      dependabot: list(dependabot, a => ({
        number: a.number,
        severity: dependabotSeverity(a),
        package: a.dependency?.package?.name ?? null,
        ecosystem: a.dependency?.package?.ecosystem ?? null,
        manifest: a.dependency?.manifest_path ?? null,
        relationship: a.dependency?.relationship ?? null,
        range: a.security_vulnerability?.vulnerable_version_range ?? null,
        patched: a.security_vulnerability?.first_patched_version?.identifier ?? null,
      })),
      code_scanning: list(code, a => ({
        number: a.number, severity: codeSeverity(a), rule: a.rule.id ?? null, path: a.most_recent_instance?.location?.path ?? null,
      })),
      secret_scanning: isScannerUnreadable(repo.secretScanning) ? { unread: 'failed' } : (repo.secretScanning?.count ?? null),
    },
    community: !('value' in community) ? { unread: community.status } : {
      health: community.value.health_percentage ?? null,
      missing: Object.entries(community.value.files || {}).filter(([, f]) => !f).map(([k]) => k)
        // The profile API does not see YAML issue forms; the details read does.
        .filter(k => !(k === 'issue_template' && repo.hasIssueTemplate)),
    },
  };
}
