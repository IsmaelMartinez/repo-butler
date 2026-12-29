// Security watch for PRIVATE repos.
//
// Why this exists as its own phase rather than an extension of GOVERNANCE:
// repo-butler is a public repo, so all three of its normal sinks are
// world-readable — the Pages dashboard, the repo-butler-data branch, and the
// Actions logs. An earlier attempt threaded private repos through the governance
// pipeline and an adversarial review found 14 live disclosure paths, because
// `context.repoDetails` and `context.governanceFindings` are shared across
// phases and reach the report, the LLM prompt and the propose soak ledger
// without passing any filter.
//
// The lesson: redaction applied to a shared carrier is a convention, and
// conventions lose. So this module touches NONE of the shared carriers. It reads
// `portfolio.privateRepos`, keeps everything local, and writes only to the
// private repo itself. Nothing it produces is ever handed to governance, the
// report, the store, or an LLM.
//
// Two hard rules, both because Actions logs are public:
//   1. No log line in this file may contain a repo name. Count, never name.
//   2. All GitHub calls go through a client created with `redactPaths: true`, so
//      retry logs and thrown errors carry `/repos/owner/<redacted>/…`. The
//      fetchers below deliberately do NOT reuse observe.js's equivalents, whose
//      catch blocks log `${owner}/${repo}` on 403/404.

import { createClient } from './github.js';
import { notifyPrivateFindings, closeResolvedPrivateIssues } from './private-notify.js';

const SEVERITIES = ['critical', 'high', 'medium', 'low'];

const ALERTS_PER_PAGE = 100;

// The answers that say a scanner is switched off for the repository, so there is
// nothing of its to read. Each is matched on status and message together: any
// other 403 or 404 (no permission, "Not Found") leaves the scanner unread.
// Dependabot has no entry, so it is never treated as not applying.
const CODE_SCANNING_OFF = { status: 403, message: 'Code scanning is not enabled for this repository.' };
const SECRET_SCANNING_OFF = { status: 404, message: 'Secret scanning is disabled on this repository.' };
// What such a scanner reads as: no alerts, and told apart by identity.
const NOT_ENABLED = Object.freeze(summariseAlerts([]));

/**
 * Reduce raw alert objects to counts by severity plus the affected package
 * names. Pure, so the shaping is testable without a gh fixture.
 *
 * @param {Array} alerts
 * @param {(a: object) => string|undefined} severityOf
 * @param {(a: object) => string|undefined} [nameOf]
 * @returns {{total: number, bySeverity: object, packages: Array<string>}}
 */
export function summariseAlerts(alerts, severityOf, nameOf) {
  const list = Array.isArray(alerts) ? alerts : [];
  // `bySeverity` is keyed by a string from the GitHub API. Left as a plain
  // object deliberately: the values are numbers (so `__proto__` assignment is
  // silently ignored rather than polluting) and every read uses a fixed severity
  // name, so an unexpected key cannot reach the output. Object.create(null)
  // would be marginally tighter but changes the returned object's prototype,
  // which callers compare against literals.
  const bySeverity = {};
  const packages = new Set();
  for (const a of list) {
    const sev = String(severityOf(a) || 'unknown').toLowerCase();
    bySeverity[sev] = (bySeverity[sev] || 0) + 1;
    const name = nameOf ? nameOf(a) : null;
    if (name) packages.add(name);
  }
  return { total: list.length, bySeverity, packages: [...packages].sort() };
}

/**
 * Turn one private repo's alert summaries into findings.
 *
 * Shape deliberately matches governance findings (`type`, `repo`, `severity`,
 * `detail`, `private`) so private-notify.js can render them with no special
 * casing — but these findings never join `context.governanceFindings`.
 *
 * @param {string} repo
 * @param {{dependabot: object|null, codeScanning: object|null, secretScanning: object|null}} summaries
 * @returns {Array} findings (empty when the repo is clean)
 */
export function buildPrivateFindings(repo, summaries) {
  const findings = [];
  const { dependabot, codeScanning, secretScanning } = summaries;

  const addAlertFinding = (source, summary) => {
    if (!summary || summary.total === 0) return;
    const acute = SEVERITIES
      .filter(s => s === 'critical' || s === 'high')
      .map(s => [s, summary.bySeverity[s] || 0])
      .filter(([, n]) => n > 0);
    if (acute.length === 0) return;

    const counts = acute.map(([s, n]) => `${n} ${s}`).join(', ');
    const pkgs = summary.packages.length
      ? ` — ${summary.packages.slice(0, 12).join(', ')}${summary.packages.length > 12 ? `, +${summary.packages.length - 12} more` : ''}`
      : '';
    findings.push({
      type: 'open-vulnerability',
      repo,
      source,
      severity: acute.some(([s]) => s === 'critical') ? 'critical' : 'high',
      detail: `${counts} open ${source} alert(s)${pkgs}`,
      private: true,
    });
  };

  addAlertFinding('dependabot', dependabot);
  addAlertFinding('code-scanning', codeScanning);

  // Any secret-scanning hit is acute regardless of count.
  if (secretScanning && secretScanning.total > 0) {
    findings.push({
      type: 'open-vulnerability',
      repo,
      source: 'secret-scanning',
      severity: 'critical',
      detail: `${secretScanning.total} open secret-scanning alert(s)`,
      private: true,
    });
  }

  return findings;
}

// Name-free alert fetch. Returns NOT_ENABLED when GitHub says the scanner is
// switched off (`off`), and null for any other failure or a body that is not a
// list, so a missing scope reads as "unknown" rather than "clean". Deliberately
// logs nothing at all — the caller reports aggregate counts.
async function fetchAlerts(gh, owner, repo, { endpoint, off, severityOf, nameOf }) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/${endpoint}`, {
      params: { state: 'open', per_page: ALERTS_PER_PAGE },
    });
    return Array.isArray(data) ? summariseAlerts(data, severityOf, nameOf) : null;
  } catch (err) {
    const switchedOff = off && err.status === off.status
      && typeof err.apiMessage === 'string' && err.apiMessage.startsWith(off.message);
    return switchedOff ? NOT_ENABLED : null;
  }
}

/**
 * Check every private repo's security posture and deliver the result to that
 * repo as a tracking issue.
 *
 * Reads `context.portfolio.privateRepos` and nothing else from the shared
 * context; writes nothing back onto it. Safe to call in any phase order, and a
 * no-op when there are no private repos.
 *
 * @param {object} context pipeline context ({ owner, token, portfolio, dryRun })
 * @returns {Promise<{repos: number, withFindings: number, notified: number, closed: number, unreadable: number}>}
 */
export async function runPrivateWatch(context) {
  const { owner, token, portfolio, dryRun } = context;
  const allPrivate = portfolio?.privateRepos || [];
  // Archived and forked repos are skipped, matching the public governance lane
  // (governance-repos.js eligibleRepos). Alerts do not run on an archived repo,
  // so reading one only ever adds to "unreadable" and reads as a permissions
  // fault. An archived repo's tracking issue is left as it is: the repo is
  // read-only, so the issue could be neither updated nor closed.
  const privateRepos = allPrivate.filter(r => !r.archived && !r.fork);
  const skipped = allPrivate.length - privateRepos.length;
  const result = { repos: privateRepos.length, withFindings: 0, notified: 0, closed: 0, unreadable: 0 };

  if (allPrivate.length === 0) return result;

  // Redacting client: every retry log and thrown error from here carries
  // /repos/owner/<redacted>/… instead of the real name.
  const gh = createClient(token, { redactPaths: true });

  const allFindings = [];
  // Repos where every scanner that applies was read to the end. Only these can
  // be called clean: an unread source is unknown, and it may be exactly where
  // the alert that opened the tracking issue lives, so a partial read keeps the
  // issue open. A full page counts as partial, because more may follow it.
  const fullyRead = [];
  let partlyRead = 0;
  for (const repo of privateRepos) {
    const name = repo.name;
    const [dependabot, codeScanning, secretScanning] = await Promise.all([
      fetchAlerts(gh, owner, name, {
        endpoint: 'dependabot/alerts',
        severityOf: a => a.security_vulnerability?.severity || a.security_advisory?.severity,
        nameOf: a => a.dependency?.package?.name,
      }),
      fetchAlerts(gh, owner, name, {
        endpoint: 'code-scanning/alerts',
        off: CODE_SCANNING_OFF,
        severityOf: a => a.rule?.security_severity_level,
        nameOf: a => a.rule?.id,
      }),
      fetchAlerts(gh, owner, name, {
        endpoint: 'secret-scanning/alerts',
        off: SECRET_SCANNING_OFF,
        severityOf: () => 'critical',
      }),
    ]);

    const summaries = [dependabot, codeScanning, secretScanning];
    if (summaries.every(s => s === null || s === NOT_ENABLED)) result.unreadable++;
    else if (summaries.every(s => s !== null && s.total < ALERTS_PER_PAGE)) fullyRead.push(name);
    else partlyRead++;

    const findings = buildPrivateFindings(name, { dependabot, codeScanning, secretScanning });
    if (findings.length > 0) result.withFindings++;
    allFindings.push(...findings);
  }

  console.log(`Private watch: ${result.repos} private repo(s) checked, ${result.withFindings} with acute findings${result.unreadable ? `, ${result.unreadable} unreadable` : ''}${partlyRead ? `, ${partlyRead} partly read` : ''}${skipped ? `, ${skipped} archived or forked skipped` : ''}.`);

  const notified = await notifyPrivateFindings(gh, owner, allFindings, { dryRun });
  result.notified = notified.notified;
  result.closed = await closeResolvedPrivateIssues(
    gh, owner, fullyRead, allFindings, { dryRun },
  );

  return result;
}
