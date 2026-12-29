import { isLockfileUpdateEligible } from './lockfile-update.js';

// The factory's routing table (ADR-016). Pure data plus two lookups: which
// station handles each finding type, and how each action class may graduate.
//
// Before this module, a finding's route was implied by three things that had
// to agree without anything checking that they did: the `executor` that
// governance.js buildRemediationPlan returns, the apply.js action that happens
// to consume the type, and prose in skills/repo-butler-apply/SKILL.md. The
// table states the route once; factory.test.js holds buildRemediationPlan,
// the schema's type enum and this table to each other, so a new finding type
// cannot ship without a route, and a route cannot quietly change its station.
//
// Nothing here performs a write or relaxes a gate. A station names the place
// that acts; that place keeps every ADR-005 gate it already has.

/**
 * Where work is done. Every write the butler can make happens at exactly one
 * of these, behind the gates listed for it.
 */
export const STATIONS = Object.freeze({
  'template-pr': {
    where: 'apply.yml (manual) and apply-scheduled.yml (weekly, allow-listed classes only)',
    writes: 'a pull request on the target repo carrying a fixed template',
    gates: ['apply_enabled', 'dry-run by default', 'per-run cap', 'repo-name validation', 'decline cooldown', 'apply-schedule allow-list on the scheduled path'],
    adrs: ['ADR-005', 'ADR-007'],
  },
  'settings-write': {
    where: 'apply.yml (manual); apply-scheduled.yml only for classes on the allow-list',
    writes: 'a repository setting or ruleset, no pull request',
    gates: ['apply_enabled', 'dry-run by default', 'per-run cap', 'live idempotency read'],
    adrs: ['ADR-009', 'ADR-012'],
  },
  'lockfile-refresh': {
    where: 'apply.yml with tools=lockfile-update',
    writes: 'a lockfile-only pull request produced by npm and accepted by computeLockfileGate',
    gates: ['apply_enabled', 'manual dispatch unless allow-listed', 'computeLockfileGate', 'decline cooldown', 'per-run cap'],
    adrs: ['ADR-013', 'ADR-015'],
  },
  'agent-pr': {
    where: 'repo-butler-apply skill, Section B, on the owner\'s machine',
    writes: 'a pull request limited to the finding\'s targetFiles',
    gates: ['owner yes in the same turn', 'targetFiles only', 'never merges'],
    adrs: ['ADR-007'],
  },
  'owner-command': {
    where: 'repo-butler-apply skill, Section C',
    writes: 'an exact command from remediation.commands, re-checked live first',
    gates: ['live re-check', 'owner yes per item', '--match-head-commit on a merge'],
    adrs: ['ADR-005'],
  },
  'worker-skill': {
    where: 'the skill named in remediation.worker, dispatched by repo-butler-apply',
    writes: 'drafts only; the owner approves each outward action',
    gates: ['drafts shown before sending', 'owner yes per item'],
    adrs: [],
  },
  'local-guarded': {
    where: 'repo-butler-apply skill, Section D (scripts/local-hygiene.js)',
    writes: 'local worktree and branch removal through the guarded helper',
    gates: ['action-time re-check', 'no --force', 'expected-tip ref delete'],
    adrs: [],
  },
  'report-only': {
    where: 'dashboard, MCP and the briefing',
    writes: 'nothing',
    gates: [],
    adrs: [],
  },
});

/**
 * One route per finding type. `executor` is what buildRemediationPlan returns
 * (`by-tool` for standards-gap, where the tool decides); `stations` lists every
 * place that may act on the type, first being the usual one; `lane` is
 * `portfolio` for a cross-repo statistic and `state` for a per-repo state
 * finding, which ADR-002/ADR-011 keep off the templated path and out of
 * cross-repo PROPOSE.
 */
export const ROUTES = Object.freeze({
  'standards-gap': { executor: 'by-tool', stations: ['template-pr', 'settings-write', 'agent-pr', 'report-only'], lane: 'portfolio' },
  'tier-uplift': { executor: 'agent', stations: ['agent-pr'], lane: 'state' },
  'tier-regression': { executor: 'manual', stations: ['report-only'], lane: 'state', note: 'the companion tier-uplift finding carries the route back up' },
  'policy-drift': { executor: 'manual', stations: ['report-only'], lane: 'state' },
  'dependabot-stale': { executor: 'manual', stations: ['template-pr', 'report-only'], lane: 'state', note: 'apply nudges with a rebase comment (dependabot-rebase)' },
  'open-vulnerability': { executor: 'manual', stations: ['settings-write', 'report-only'], lane: 'state', note: 'the dependabot-security action enables automated security fixes where they are off' },
  'stale-butler-pr': { executor: 'manual', stations: ['report-only'], lane: 'state' },
  'stalled-alert': { executor: 'manual', stations: ['lockfile-refresh', 'report-only'], lane: 'state', note: 'reachable-by-update npm alerts only; ADR-014 authorises nothing else' },
  'security-pr-stuck': { executor: 'manual', stations: ['report-only'], lane: 'state' },
  'automerge-unguarded': { executor: 'manual', stations: ['report-only'], lane: 'state' },
  'release-advice': { executor: 'manual', stations: ['owner-command', 'report-only'], lane: 'state' },
  'owner-move': { executor: 'manual', stations: ['worker-skill', 'report-only'], lane: 'state', note: 'report-only while owner-move.dispatch is off (the Phase 3 soak)' },
});

/**
 * How an action class may graduate once its track record earns it.
 *   unattended — may run without a per-item yes, inside an apply run the owner
 *                started, once the owner lists it in REPO_BUTLER_GRADUATED in
 *                ~/.config/repo-butler/config.sh (the apply skill reads it).
 *   schedule   — may be promoted onto apply-schedule (ADR-007), by the owner
 *                editing .github/roadmap.yml.
 *   never      — always asks. Merges, replies, reviews and posts are here and
 *                no track record changes that.
 * Graduation is always the owner's config change; code only reports readiness.
 */
export const GRADUATION_STREAK = 8;

const FIXED_CLASSES = Object.freeze({
  'prune-merged-worktree': { station: 'local-guarded', graduation: 'unattended' },
  'rescue-detached-head': { station: 'local-guarded', graduation: 'never' },
  'prune-stale-entries': { station: 'local-guarded', graduation: 'never' },
  'release-reopen-for-ci': { station: 'owner-command', graduation: 'unattended' },
  'release-merge': { station: 'owner-command', graduation: 'never' },
  'release-note-post': { station: 'owner-command', graduation: 'never' },
  'owner-move-reply': { station: 'worker-skill', graduation: 'never' },
  'agent-pr': { station: 'agent-pr', graduation: 'never' },
  'onboard': { station: 'template-pr', graduation: 'never' },
});

const TOOL_PATTERN = /^[a-z0-9][a-z0-9-]{0,80}$/;

/**
 * The spec for an action class, or null for a name the factory does not know.
 * `apply:<tool>` covers every templated, nudge and lockfile class; the tool is
 * the suffix of the `repo-butler/apply-<tool>` branch. A lockfile-update tool
 * carries a per-directory suffix, which folds into one `apply:lockfile-update`
 * class so the directory does not split its track record.
 */
export function actionClassSpec(name) {
  if (typeof name !== 'string') return null;
  if (Object.hasOwn(FIXED_CLASSES, name)) return { name, ...FIXED_CLASSES[name] };
  const m = name.match(/^apply:(.+)$/);
  if (!m || !TOOL_PATTERN.test(m[1])) return null;
  return { name, station: m[1] === 'lockfile-update' ? 'lockfile-refresh' : 'template-pr', graduation: 'schedule' };
}

/** Normalise an apply tool name into its action class. */
export function applyActionClass(tool) {
  if (typeof tool !== 'string') return null;
  // A lockfile-update tool carries the directory's slug, which keeps its case
  // (lockfile-update.js toolNameFor), so it is checked on its own pattern.
  if (/^lockfile-update(?:-[A-Za-z0-9-]{1,80})?$/.test(tool)) return 'apply:lockfile-update';
  return TOOL_PATTERN.test(tool) ? `apply:${tool}` : null;
}

/** The classes that may ever run without a per-item yes. */
export const UNATTENDED_CLASSES = new Set(
  Object.entries(FIXED_CLASSES).filter(([, s]) => s.graduation === 'unattended').map(([n]) => n),
);

/** The route for a finding type, or null when the table has none. */
export function routeFor(type) {
  return Object.hasOwn(ROUTES, type) ? ROUTES[type] : null;
}

/**
 * The station this specific finding goes to, always one of its route's
 * stations. A conditional station is chosen only on the finding's own
 * evidence, and anything short of that evidence is report-only: routing a
 * finding to a station that will refuse it is a queue that cries wolf.
 * @param {object} finding
 * @param {{ executor?: string, commands?: string[] }} [plan] — its remediation plan
 */
export function stationFor(finding, plan = {}) {
  const route = routeFor(finding?.type);
  if (!route) return 'report-only';
  let station;
  switch (finding.type) {
    case 'standards-gap':
      station = { template: 'template-pr', settings: 'settings-write', agent: 'agent-pr' }[plan.executor];
      break;
    case 'open-vulnerability':
      // The dependabot-security action only enables a setting that is off,
      // and skips one that is paused, so paused is report-only.
      station = finding.autofixEnabled === false && finding.autofixPaused !== true && (finding.sources || []).includes('dependabot') ? 'settings-write' : undefined;
      break;
    case 'stalled-alert':
      // Exactly the alerts lockfile-update would take: reachable-by-update npm
      // alerts at an npm manifest path, never yarn, pnpm or an unknown path.
      station = (finding.alerts || []).some(isLockfileUpdateEligible) ? 'lockfile-refresh' : undefined;
      break;
    case 'release-advice':
      station = Array.isArray(plan.commands) && plan.commands.length > 0 ? 'owner-command' : undefined;
      break;
    case 'owner-move':
      // An unread repo has no items to hand a worker.
      station = finding.soak === false && !finding.unread ? 'worker-skill' : undefined;
      break;
    default:
      station = route.stations[0];
  }
  return station && route.stations.includes(station) ? station : 'report-only';
}
