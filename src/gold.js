// gold.js — what stands between one repo and Gold, read live.
//
// The data branch is hours old and never holds a private repo, so the
// repo-butler-gold skill and the Herdr app panel's private list read GitHub
// directly with the owner's own token (ADR-018 option A: on the owner's
// machine, on demand, never stored). The tier itself is always
// computeHealthTier's answer; this module only says what to do about it.

import { computeHealthTier, isScannerUnreadable, observedFailingChecks, tierStatus, toPortfolioRepo } from './report-shared.js';
import { fetchPortfolioDetails } from './report-portfolio-data.js';
import { selectPrivateRepos, DETAIL_BATCH } from './private-view.js';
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
  if (r.ci == null) names.push('Has CI workflows', 'Has CI workflows (2+)');
  if (r.communityHealth == null) names.push('Community health above 50%', 'Community health above 80%');
  if (r.open_bugs == null && r.open_issues == null) names.push('Fewer than 20 open issues');
  return names;
}

/** The plan to Gold for one repo record: `{ tier, provisional, steps, unread }`. */
export function goldPlan(r, options = {}) {
  const { tier, checks, provisional } = tierStatus(r, options);
  const observed = new Set(observedFailingChecks(r, checks).map(c => c.name));
  const nulls = new Set(unreadChecks(r));
  // Bronze checks never block Gold on their own: silver's activity check is stricter.
  const failing = checks.filter(c => !c.passed && c.required_for !== 'bronze');
  const unread = failing.filter(c => !observed.has(c.name) || nulls.has(c.name)).map(c => c.name);
  const steps = failing.filter(c => !unread.includes(c.name))
    .map(c => ({ check: c.name, required_for: c.required_for, ...(CHECK_ROUTES[c.name] || { by: 'owner', how: '' }) }))
    .sort((a, b) => ORDER.indexOf(a.check) - ORDER.indexOf(b.check));
  return { tier, provisional, steps, unread };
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

const FETCH = { cache: null, libyear: false, commitsFromSearch: false };

async function withDetails(gh, owner, repos, concurrency) {
  const out = [];
  for (let i = 0; i < repos.length; i += DETAIL_BATCH) {
    const batch = repos.slice(i, i + DETAIL_BATCH);
    const details = await fetchPortfolioDetails(gh, owner, batch, { ...FETCH, concurrency });
    out.push(...batch.map(r => ({ ...r, ...details[r.name] })));
  }
  return out;
}

/** The owner's private repos with live health, busiest first. */
export async function fetchPrivateHealth(gh, owner, { concurrency = 8 } = {}) {
  const raw = await gh.paginate('/user/repos', {
    params: { affiliation: 'owner', visibility: 'private', sort: 'pushed', direction: 'desc' }, max: Infinity,
  });
  const repos = selectPrivateRepos(raw, owner).repos.filter(r => !isAdvisoryFork(r.name));
  const full = await withDetails(gh, owner, repos.map(r => toPortfolioRepo(r)), concurrency);
  return full.sort((a, b) => (b.commits || 0) - (a.commits || 0));
}

const read = (promise) => promise.then(value => ({ value }), err => ({ status: err?.status ?? 'failed' }));
const HIGH = new Set(['critical', 'high']);

// One page of open alerts. The alert endpoints page by
// cursor, which paginate() does not speak (Dependabot answers `page` with a
// 400), so a full page is reported as unread rather than as the whole list.
const ALERT_PAGE = 100;
async function alertPage(gh, path, params) {
  const data = await gh.request(path, { params: { state: 'open', per_page: ALERT_PAGE, ...params } });
  if (!Array.isArray(data)) throw Object.assign(new Error('not a list'), { status: 'malformed' });
  if (data.length >= ALERT_PAGE) throw Object.assign(new Error('truncated'), { status: 'truncated' });
  return data;
}

/**
 * One repo, public or private, with the evidence the skill needs to act: the
 * critical/high alerts and the community files that are missing. A list that
 * could not be read is `{ unread: <status> }`, never an empty list.
 */
export async function fetchGoldReport(gh, owner, name, options = {}) {
  if (typeof name !== 'string' || !REPO_NAME_PATTERN.test(name) || name === '.' || name === '..') throw new Error('invalid repo name');
  const path = `/repos/${owner}/${name}`;
  const raw = await gh.request(path);
  if (raw.archived || raw.fork) throw new Error(`${raw.archived ? 'archived repos' : 'forks'} carry no tier`);
  const [[repo], dependabot, code, community] = await Promise.all([
    withDetails(gh, owner, [toPortfolioRepo(raw)], 8),
    read(alertPage(gh, `${path}/dependabot/alerts`, { severity: 'critical,high' })),
    read(alertPage(gh, `${path}/code-scanning/alerts`)),
    read(gh.request(`${path}/community/profile`)),
  ]);
  const list = (r, map) => ('value' in r ? map(r.value) : { unread: r.status });
  return {
    repo: name,
    private: Boolean(raw.private),
    default_branch: raw.default_branch,
    ...goldPlan(repo, options),
    alerts: {
      dependabot: list(dependabot, as => as.filter(a => HIGH.has(a.security_vulnerability?.severity)).map(a => ({
        number: a.number,
        severity: a.security_vulnerability.severity,
        package: a.dependency?.package?.name ?? null,
        ecosystem: a.dependency?.package?.ecosystem ?? null,
        manifest: a.dependency?.manifest_path ?? null,
        relationship: a.dependency?.relationship ?? null,
        range: a.security_vulnerability.vulnerable_version_range ?? null,
        patched: a.security_vulnerability.first_patched_version?.identifier ?? null,
      }))),
      code_scanning: list(code, as => as.filter(a => HIGH.has(a.rule?.security_severity_level)).map(a => ({
        number: a.number, severity: a.rule.security_severity_level, rule: a.rule.id ?? null, path: a.most_recent_instance?.location?.path ?? null,
      }))),
      secret_scanning: isScannerUnreadable(repo.secretScanning) ? { unread: 'failed' } : (repo.secretScanning?.count ?? null),
    },
    community: list(community, p => ({
      health: p.health_percentage ?? null,
      missing: Object.entries(p.files || {}).filter(([, f]) => !f).map(([k]) => k)
        // The profile API does not see YAML issue forms; the details read does.
        .filter(k => !(k === 'issue_template' && repo.hasIssueTemplate)),
    })),
  };
}
