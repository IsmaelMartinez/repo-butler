import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { STATIONS, ROUTES, routeFor, stationFor, actionClassSpec, applyActionClass, UNATTENDED_CLASSES, GRADUATION_STREAK } from './factory.js';
import { buildRemediationPlan, attachRemediationPlans, detectOpenVulnerabilities } from './governance.js';
import { selectLockfileUpdateTargets } from './lockfile-update.js';

const schema = JSON.parse(await readFile(new URL('../schemas/v1/governance-finding.v1.schema.json', import.meta.url), 'utf8'));

// One sample per type, enough for buildRemediationPlan to produce a plan.
const SAMPLES = {
  'standards-gap': { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['r'], adoptionRate: 0.5 },
  'tier-uplift': { type: 'tier-uplift', repo: 'r', currentTier: 'silver', targetTier: 'gold', failingChecks: [] },
  'tier-regression': { type: 'tier-regression', repo: 'r', previousTier: 'gold', currentTier: 'silver' },
  'policy-drift': { type: 'policy-drift', repo: 'r', category: 'license', expected: 'MIT', actual: 'GPL-3.0' },
  'dependabot-stale': { type: 'dependabot-stale', repo: 'r', stalePRs: [] },
  'open-vulnerability': { type: 'open-vulnerability', repo: 'r', critical: 1, high: 0, sources: ['dependabot'] },
  'stale-butler-pr': { type: 'stale-butler-pr', repo: 'r', stalePRs: [] },
  'stalled-alert': { type: 'stalled-alert', repo: 'r', alerts: [] },
  'security-pr-stuck': { type: 'security-pr-stuck', repo: 'r', stuckPRs: [] },
  'automerge-unguarded': { type: 'automerge-unguarded', repo: 'r' },
  'release-advice': { type: 'release-advice', repo: 'r', owner: 'o', number: 1, verdict: 'quiet', reason: 'x', state: 'unknown' },
  'owner-move': { type: 'owner-move', repo: 'r', items: [], authorStale: [], soak: true },
};

describe('routing table (ADR-016)', () => {
  it('routes exactly the finding types the schema admits', () => {
    assert.deepEqual(Object.keys(ROUTES).sort(), [...schema.properties.type.enum].sort());
  });

  it('every route names known stations, and the schema station enum is the station list', () => {
    for (const [type, route] of Object.entries(ROUTES)) {
      assert.ok(route.stations.length > 0, type);
      for (const s of route.stations) assert.ok(Object.hasOwn(STATIONS, s), `${type}: unknown station ${s}`);
      assert.ok(['portfolio', 'state'].includes(route.lane), type);
    }
    assert.deepEqual(schema.$defs.RemediationPlan.properties.station.enum.sort(), Object.keys(STATIONS).sort());
  });

  it("a route's executor is the one buildRemediationPlan returns", () => {
    for (const [type, finding] of Object.entries(SAMPLES)) {
      const route = routeFor(type);
      if (route.executor === 'by-tool') continue;
      assert.equal(buildRemediationPlan(finding).executor, route.executor, type);
    }
  });

  it('only a per-repo state lane may hold a state type, and the portfolio lane is standards-gap alone', () => {
    // ADR-002/ADR-011: state findings never reach the templated cross-repo path.
    const portfolio = Object.entries(ROUTES).filter(([, r]) => r.lane === 'portfolio').map(([t]) => t);
    assert.deepEqual(portfolio, ['standards-gap']);
  });

  it('attaches a station to every plan, always one of its route stations', () => {
    for (const f of attachRemediationPlans(Object.values(SAMPLES))) {
      assert.ok(routeFor(f.type).stations.includes(f.remediation.station), `${f.type} -> ${f.remediation.station}`);
    }
  });

  it('chooses a conditional station only on the finding\'s own evidence', () => {
    const stalled = a => stationFor({ type: 'stalled-alert', alerts: [{ number: 1, package: 'minimatch', manifestPath: 'package-lock.json', ...a }] });
    assert.equal(stalled({ ecosystem: 'npm', classification: 'reachable-by-update' }), 'lockfile-refresh');
    for (const manifestPath of ['yarn.lock', 'docs/pnpm-lock.yaml', null, '../x/package-lock.json']) {
      assert.equal(stalled({ ecosystem: 'npm', classification: 'reachable-by-update', manifestPath }), 'report-only', `lockfile-update refuses ${manifestPath}`);
      const finding = { type: 'stalled-alert', repo: 'r', alerts: [{ number: 1, package: 'minimatch', ecosystem: 'npm', classification: 'reachable-by-update', manifestPath }] };
      assert.deepEqual(selectLockfileUpdateTargets([finding]), [], 'the selector agrees');
    }
    assert.equal(stalled({ ecosystem: 'npm', classification: 'disjoint-ranges' }), 'report-only');
    assert.equal(stalled({ ecosystem: 'pip', classification: 'reachable-by-update' }), 'report-only');

    const vuln = f => stationFor({ type: 'open-vulnerability', sources: ['dependabot'], ...f });
    assert.equal(vuln({ autofixEnabled: false }), 'settings-write');
    assert.equal(vuln({ autofixEnabled: null }), 'report-only', 'unknown is not off');
    assert.equal(vuln({ autofixEnabled: false, autofixPaused: true }), 'report-only', 'apply skips a paused repo');
    assert.equal(vuln({ autofixEnabled: true }), 'report-only');
    assert.equal(stationFor({ type: 'open-vulnerability', sources: ['code-scanning'], autofixEnabled: false }), 'report-only');

    assert.equal(stationFor({ type: 'release-advice' }, { commands: ['gh pr reopen 1 -R o/r'] }), 'owner-command');
    assert.equal(stationFor({ type: 'release-advice' }, { commands: [] }), 'report-only');

    assert.equal(stationFor({ type: 'owner-move', soak: true }), 'report-only');
    assert.equal(stationFor({ type: 'owner-move' }), 'report-only', 'dispatch needs an explicit false');
    assert.equal(stationFor({ type: 'owner-move', soak: false }), 'worker-skill');
    assert.equal(stationFor({ type: 'owner-move', soak: false, unread: true }), 'report-only');

    assert.equal(stationFor({ type: 'standards-gap' }, { executor: 'template' }), 'template-pr');
    assert.equal(stationFor({ type: 'standards-gap' }, { executor: 'manual' }), 'report-only');
    assert.equal(stationFor({ type: 'no-such-type' }), 'report-only');
  });
});

describe('paused Dependabot security fixes', () => {
  it('are flagged on the finding and routed to report-only, while off routes to the settings write', () => {
    const repos = [{ name: 'r', archived: false, fork: false, private: false }];
    const vulns = { count: 1, critical: 1, high: 0, max_severity: 'critical' };
    const at = autofix => attachRemediationPlans(detectOpenVulnerabilities(repos, { r: { vulns, autofix } }))[0];
    const paused = at({ enabled: true, paused: true });
    assert.equal(paused.autofixEnabled, false);
    assert.equal(paused.autofixPaused, true);
    assert.ok('autofixPaused' in schema.properties, 'declared in the schema');
    assert.equal(paused.remediation.station, 'report-only');
    const off = at({ enabled: false, paused: false });
    assert.equal(off.autofixPaused, undefined);
    assert.equal(off.remediation.station, 'settings-write');
  });
});

describe('action classes', () => {
  it('only the two classes the factory design names may run unattended', () => {
    assert.deepEqual([...UNATTENDED_CLASSES].sort(), ['prune-merged-worktree', 'release-reopen-for-ci']);
    assert.equal(GRADUATION_STREAK, 8);
  });

  it('merges, posts and replies never graduate', () => {
    for (const name of ['release-merge', 'release-note-post', 'owner-move-reply', 'agent-pr']) {
      assert.equal(actionClassSpec(name).graduation, 'never', name);
    }
  });

  it('apply classes graduate onto the schedule, and lockfile directories fold into one class', () => {
    assert.deepEqual(actionClassSpec('apply:codeowners'), { name: 'apply:codeowners', station: 'template-pr', graduation: 'schedule' });
    assert.equal(actionClassSpec('apply:lockfile-update').station, 'lockfile-refresh');
    assert.equal(applyActionClass('lockfile-update-docs-site-1a2b3c4d'), 'apply:lockfile-update');
    assert.equal(applyActionClass('lockfile-update-Docs-Site-55e0d001'), 'apply:lockfile-update', 'directory slugs keep their case');
    assert.equal(applyActionClass('dependabot-actions'), 'apply:dependabot-actions');
    for (const bad of [null, '', 'apply:', 'apply:Bad Tool', 'apply:../x', 'merge-everything']) {
      assert.equal(actionClassSpec(bad), null, String(bad));
    }
    assert.equal(applyActionClass('../x'), null);
  });

  it('every class station exists', () => {
    for (const name of ['prune-merged-worktree', 'release-reopen-for-ci', 'release-merge', 'release-note-post', 'owner-move-reply', 'agent-pr', 'onboard', 'apply:x']) {
      assert.ok(Object.hasOwn(STATIONS, actionClassSpec(name).station), name);
    }
  });
});
