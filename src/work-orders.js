// Work orders per cause (ADR-016 section 4). Findings stay the unit of
// detection and evidence; a work order is the unit the owner reads. Pure: no
// network, no store.
//
// The partition is the load-bearing property. Every unit of work (a finding,
// or one alert of a stalled-alert finding) lands in exactly one order, so
// grouping can never hide a finding. An order merges units only on a stated
// cause:
//   repo-security — one repo's open-vulnerability finding, with the tier
//                   findings, stuck security PRs and critical/high stalled
//                   alerts that exist because of it;
//   dependency    — the same stalled package, classification and ecosystem in
//                   two or more repos;
//   release-ci    — release PRs in two or more repos blocked in the same CI
//                   state.
// Anything else is a single-member order.

import { createHash } from 'node:crypto';
import { stationFor } from './factory.js';
import { ACTIONABLE } from './release-advisor.js';

export const WORK_ORDERS_PATH = 'snapshots/work-orders.json';

const SECURITY_CHECK = 'Zero critical/high security findings';
const PRIORITY_RANK = { high: 3, medium: 2, low: 1 };
// CI states that stop a release PR whatever its content, and usually share a
// cause across repos (a setting, a token, a broken shared workflow).
const BLOCKING_RELEASE_STATES = new Set(['ci-awaiting-approval', 'ci-not-triggered', 'blocked-persistent']);

const DEPENDENCY_REMEDY = {
  'reachable-by-update': 'a lockfile refresh reaches the patch in each repo (the lockfile-update apply tool).',
  'direct-dependency': 'it is a direct dependency: bump it in each repo.',
  'disjoint-ranges': 'no update reaches the patch, because the parents pin an older major. If it is dev-only, dismiss it with that reason in each repo; otherwise wait for the parents or override.',
  'out-of-scope': 'the fix crosses a release line; it needs a human decision about the dependency graph.',
  'override': 'a parent-scoped override would clear it; deciding to write one is an ADR-013 call.',
};

const RELEASE_REMEDY = {
  'ci-awaiting-approval': 'Their GitHub Actions runs wait for approval. Approve them now, then fix the cause once: the repos\' workflow-approval setting, or the token release-please runs with.',
  'ci-not-triggered': 'No Actions workflow ran on their heads. A close and reopen starts CI; the lasting fix is running release-please with a token that triggers workflows.',
  'blocked-persistent': 'CI fails the same way on each. Look for a shared workflow or action they all call.',
};

const URGENT = new Set(['critical', 'high']);
const CONSEQUENCES = new Set(['tier-uplift', 'tier-regression']);
const rank = p => PRIORITY_RANK[p] ?? 0;
const orderId = key => `wo-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function memberOf(finding, extra = {}) {
  const m = { type: finding.type };
  if (finding.repo !== undefined) m.repo = finding.repo;
  if (finding.tool !== undefined) m.tool = finding.tool;
  if (finding.number !== undefined) m.number = finding.number;
  return { ...m, ...extra };
}

// A unit's station: its own (a stalled-alert unit covers only some alerts, so
// its station is recomputed for those), else its finding's.
const unitStation = u => u.station ?? u.finding.remediation?.station ?? 'report-only';
// Likewise its priority: G13's rule (high only with a critical alert), applied
// to the alerts this unit covers, not to the whole finding.
const unitPriority = u => u.priority ?? u.finding.priority;
const alertsPriority = alerts => (alerts.some(a => a?.severity === 'critical') ? 'high' : 'medium');

function makeOrder({ key, cause, title, nextAction, units }) {
  const byPriority = [...units].sort((a, b) => rank(unitPriority(b)) - rank(unitPriority(a)));
  // The station comes from the members that are the cause. A tier finding in
  // a repo-security order is a consequence: its agent route would raise the
  // tier by fixing the alert, which the cause's own station already names.
  const causes = byPriority.filter(u => !CONSEQUENCES.has(u.finding.type));
  const pool = causes.length ? causes : byPriority;
  // The lead cause's station, unless nothing acts there and another cause
  // has a station that does (a stalled alert a lockfile refresh would fix,
  // in an order whose open-vulnerability lead is report-only).
  const station = pool.map(unitStation).find(st => st !== 'report-only') ?? 'report-only';
  const repos = [...new Set(units.flatMap(u => (u.finding.repo ? [u.finding.repo] : (u.finding.nonCompliant || []))))].sort();
  return {
    id: orderId(key),
    key,
    cause,
    title,
    priority: units.reduce((best, u) => (rank(unitPriority(u)) > rank(best) ? unitPriority(u) : best), 'low'),
    station,
    repos,
    members: units.map(u => u.member),
    nextAction,
  };
}

/**
 * Partition findings into work orders, highest priority first.
 * @param {Array} findings — governance findings, ideally with remediation plans attached
 * @returns {Array} work orders
 */
export function buildWorkOrders(findings) {
  const list = (Array.isArray(findings) ? findings : []).filter(f => f && typeof f.type === 'string');
  const claimed = new Set();
  const orders = [];

  // Stalled alerts are claimed one by one, since one finding's alerts can
  // belong to different causes.
  const takenAlerts = new Set();

  // 1. repo-security: anchored on an open-vulnerability finding.
  for (const vuln of list.filter(f => f.type === 'open-vulnerability' && f.repo)) {
    const repo = vuln.repo;
    const units = [{ finding: vuln, member: memberOf(vuln) }];
    claimed.add(vuln);
    const uplift = list.find(f => f.type === 'tier-uplift' && f.repo === repo && !claimed.has(f)
      && Array.isArray(f.failingChecks) && f.failingChecks.length > 0
      && f.failingChecks.every(c => c?.name === SECURITY_CHECK));
    if (uplift) {
      units.push({ finding: uplift, member: memberOf(uplift) });
      claimed.add(uplift);
      // A regression joins only when the uplift shows security is the sole
      // reason the repo is below its old tier.
      for (const reg of list.filter(f => f.type === 'tier-regression' && f.repo === repo && !claimed.has(f))) {
        units.push({ finding: reg, member: memberOf(reg) });
        claimed.add(reg);
      }
    }
    for (const stuck of list.filter(f => f.type === 'security-pr-stuck' && f.repo === repo && !claimed.has(f))) {
      units.push({ finding: stuck, member: memberOf(stuck) });
      claimed.add(stuck);
    }
    // A critical or high stalled alert is one of the alerts this finding
    // counts, so it is the same cause; medium ones are not, and stay below.
    for (const stalled of list.filter(f => f.type === 'stalled-alert' && f.repo === repo)) {
      const urgent = (Array.isArray(stalled.alerts) ? stalled.alerts : [])
        .filter(a => a && typeof a === 'object' && URGENT.has(a.severity) && !takenAlerts.has(a));
      if (urgent.length === 0) continue;
      for (const a of urgent) takenAlerts.add(a);
      const whole = urgent.length === stalled.alerts.filter(a => a && typeof a === 'object').length;
      units.push({ finding: stalled, whole, station: stationFor({ type: 'stalled-alert', alerts: urgent }), priority: alertsPriority(urgent), member: memberOf(stalled, { alerts: urgent.map(a => a.number) }) });
    }
    const counts = [vuln.critical ? `${vuln.critical} critical` : null, vuln.high ? `${vuln.high} high` : null, vuln.secretScanning ? `${vuln.secretScanning} secret-scanning` : null].filter(Boolean).join(', ') || 'open';
    // Only a finding this order covers whole is cleared by it; a stalled-alert
    // finding with a medium alert elsewhere is not, so its share is named as
    // alerts instead.
    const others = units.slice(1);
    const cleared = others.filter(u => u.whole !== false).length;
    const partial = others.filter(u => u.whole === false).reduce((n, u) => n + (u.member.alerts?.length ?? 0), 0);
    const notes = [cleared ? `clears ${plural(cleared, 'other finding')}` : null, partial ? `covers ${plural(partial, 'stalled alert')} of a finding that has others` : null].filter(Boolean);
    const tierNote = notes.length ? ` That ${notes.join(' and ')} with it.` : '';
    orders.push(makeOrder({
      key: `repo-security:${repo}`,
      cause: 'repo-security',
      title: `${repo}: ${counts} security alert(s)`,
      nextAction: `Fix, or dismiss with a reason, the ${counts} alert(s) in ${repo}.${tierNote}`,
      units,
    }));
  }

  // 2. dependency: the same stalled package across repos, alert by alert.
  const alertUnits = [];
  for (const f of list.filter(x => x.type === 'stalled-alert' && x.repo && !claimed.has(x))) {
    for (const a of (Array.isArray(f.alerts) ? f.alerts : [])) {
      if (!a?.package || takenAlerts.has(a)) continue;
      alertUnits.push({ finding: f, alert: a, key: `dependency:${a.ecosystem ?? 'unknown'}/${a.package}/${a.classification ?? 'unknown'}` });
    }
  }
  const byKey = new Map();
  for (const u of alertUnits) byKey.set(u.key, [...(byKey.get(u.key) ?? []), u]);
  for (const [key, units] of [...byKey.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const repos = new Set(units.map(u => u.finding.repo));
    if (repos.size < 2) continue;
    const { package: pkg, classification = 'unknown', ecosystem = 'unknown' } = units[0].alert;
    for (const u of units) takenAlerts.add(u.alert);
    orders.push(makeOrder({
      key,
      cause: 'dependency',
      title: `${pkg} (${ecosystem}, ${classification}) stalled in ${plural(repos.size, 'repo')}`,
      nextAction: `One decision covers all ${repos.size} repos: ${DEPENDENCY_REMEDY[classification] ?? 'it needs a human decision about the dependency graph.'}`,
      units: units.map(u => ({ finding: u.finding, station: stationFor({ type: 'stalled-alert', alerts: [u.alert] }), priority: alertsPriority([u.alert]), member: memberOf(u.finding, { alerts: [u.alert.number] }) })),
    }));
  }
  // What is left of each stalled-alert finding stays together as its own order.
  for (const f of list.filter(x => x.type === 'stalled-alert' && !claimed.has(x))) {
    claimed.add(f);
    const all = (Array.isArray(f.alerts) ? f.alerts : []).filter(a => a && typeof a === 'object');
    const rest = all.filter(a => !takenAlerts.has(a));
    if (rest.length === 0 && all.length > 0) continue;
    // Described from the alerts this order still holds, not the whole finding:
    // a refresh advised for an alert that went to another order would be
    // advice for work that is not here.
    const partial = all.length > 0 && rest.length < all.length;
    const classes = [...new Set(rest.map(a => a.classification ?? 'unknown'))].sort();
    orders.push(makeOrder({
      key: `single:stalled-alert:${f.repo}`,
      cause: 'single',
      title: partial ? `Unblock ${plural(rest.length, 'stalled Dependabot alert')} in ${f.repo}` : (f.remediation?.intent ?? `Stalled alerts in ${f.repo}`),
      nextAction: partial
        ? `${plural(rest.length, 'alert')} (${[...new Set(rest.map(a => a.package).filter(Boolean))].join(', ') || 'unnamed'}; classified ${classes.join(', ')}): ${classes.map(c => DEPENDENCY_REMEDY[c] ?? 'it needs a human decision about the dependency graph.').join(' ')}`
        : (f.remediation?.rationale ?? 'Review the stalled alerts.'),
      units: [{ finding: f, station: stationFor({ type: 'stalled-alert', alerts: rest }), priority: rest.length ? alertsPriority(rest) : undefined, member: memberOf(f, { alerts: rest.map(a => a.number) }) }],
    }));
  }

  // 3. release-ci: release PRs blocked the same way in several repos.
  const releaseByState = new Map();
  // Only verdicts worth acting on: a wait or quiet PR's own plan offers no CI
  // action, and a group's instructions must not lend it one.
  for (const f of list.filter(x => x.type === 'release-advice' && ACTIONABLE.has(x.verdict) && BLOCKING_RELEASE_STATES.has(x.state) && !claimed.has(x))) {
    releaseByState.set(f.state, [...(releaseByState.get(f.state) ?? []), f]);
  }
  for (const [state, group] of [...releaseByState.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (new Set(group.map(f => f.repo)).size < 2) continue;
    for (const f of group) claimed.add(f);
    orders.push(makeOrder({
      key: `release-ci:${state}`,
      cause: 'release-ci',
      title: `${plural(group.length, 'release PR')} blocked: ${state}`,
      nextAction: RELEASE_REMEDY[state],
      units: group.map(f => ({ finding: f, member: memberOf(f) })),
    }));
  }

  // 4. Everything else, one order per finding.
  for (const f of list) {
    if (claimed.has(f)) continue;
    claimed.add(f);
    const scope = [f.repo, f.tool, f.category, f.number].filter(v => v !== undefined && v !== null).join(':') || 'portfolio';
    orders.push(makeOrder({
      key: `single:${f.type}:${scope}`,
      cause: 'single',
      title: f.remediation?.intent ?? `${f.type} ${scope}`,
      nextAction: f.remediation?.rationale ?? 'Review the finding.',
      units: [{ finding: f, member: memberOf(f) }],
    }));
  }

  // Keys are unique by construction; this keeps ids unique even if two
  // findings ever share every scoping field.
  const seen = new Map();
  for (const o of orders) {
    const n = seen.get(o.key) ?? 0;
    seen.set(o.key, n + 1);
    if (n > 0) { o.key = `${o.key}~${n}`; o.id = orderId(o.key); }
  }
  return orders.sort((a, b) => rank(b.priority) - rank(a.priority) || b.repos.length - a.repos.length || a.key.localeCompare(b.key));
}
