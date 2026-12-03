import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkOrders } from './work-orders.js';
import { attachRemediationPlans } from './governance.js';

const SEC = { name: 'Zero critical/high security findings', required_for: 'gold' };
const alert = (number, pkg, classification = 'disjoint-ranges') => ({ number, package: pkg, ecosystem: 'npm', manifestPath: 'package-lock.json', severity: 'medium', ageDays: 23, classification });

// The 2026-W49 portfolio: ten findings, four causes.
const W49 = attachRemediationPlans([
  { type: 'tier-uplift', repo: 'sound3fy', currentTier: 'silver', targetTier: 'gold', failingChecks: [SEC], priority: 'high' },
  { type: 'tier-uplift', repo: 'teams-for-linux', currentTier: 'silver', targetTier: 'gold', failingChecks: [SEC], priority: 'high' },
  { type: 'open-vulnerability', repo: 'sound3fy', critical: 1, high: 0, secretScanning: 0, sources: ['dependabot'], priority: 'high', autofixEnabled: true, fixInFlight: false },
  { type: 'open-vulnerability', repo: 'teams-for-linux', critical: 0, high: 2, secretScanning: 0, sources: ['dependabot'], priority: 'medium', autofixEnabled: true, fixInFlight: false },
  { type: 'stalled-alert', repo: 'betis-escocia', alerts: [alert(152, 'minimatch')], priority: 'medium' },
  { type: 'stalled-alert', repo: 'yourear', alerts: [alert(94, 'minimatch')], priority: 'medium' },
  { type: 'tier-regression', repo: 'sound3fy', previousTier: 'gold', currentTier: 'silver', priority: 'high' },
  { type: 'tier-regression', repo: 'teams-for-linux', previousTier: 'gold', currentTier: 'silver', priority: 'high' },
  { type: 'release-advice', repo: 'delegate-local', owner: 'o', number: 692, verdict: 'good-moment', reason: 'r', state: 'ci-awaiting-approval', priority: 'medium' },
  { type: 'release-advice', repo: 'teams-for-linux', owner: 'o', number: 3270, verdict: 'release-now', reason: 'r', state: 'ci-awaiting-approval', priority: 'high' },
]);

// Every unit of work: a finding, or one alert of a stalled-alert finding.
function units(findings) {
  return findings.flatMap(f => (f.type === 'stalled-alert' && f.alerts?.length
    ? f.alerts.map(a => `${f.type}|${f.repo}|${a.number}`)
    : [`${f.type}|${f.repo ?? f.tool ?? ''}|${f.number ?? ''}`]));
}
function orderUnits(orders) {
  return orders.flatMap(o => o.members.flatMap(m => (m.type === 'stalled-alert' && m.alerts?.length
    ? m.alerts.map(n => `${m.type}|${m.repo}|${n}`)
    : [`${m.type}|${m.repo ?? m.tool ?? ''}|${m.number ?? ''}`])));
}

describe('buildWorkOrders', () => {
  it('turns the W49 week\'s ten findings into four orders', () => {
    const orders = buildWorkOrders(W49);
    assert.deepEqual(orders.map(o => o.key).sort(), [
      'dependency:npm/minimatch/disjoint-ranges',
      'release-ci:ci-awaiting-approval',
      'repo-security:sound3fy',
      'repo-security:teams-for-linux',
    ]);
    const sound = orders.find(o => o.key === 'repo-security:sound3fy');
    assert.deepEqual(sound.members.map(m => m.type).sort(), ['open-vulnerability', 'tier-regression', 'tier-uplift']);
    assert.equal(sound.priority, 'high');
    assert.match(sound.nextAction, /1 critical/);
    assert.match(sound.nextAction, /clears 2 other findings/);
    const mini = orders.find(o => o.cause === 'dependency');
    assert.deepEqual(mini.repos, ['betis-escocia', 'yourear']);
    assert.match(mini.nextAction, /dev-only, dismiss/);
    const rel = orders.find(o => o.cause === 'release-ci');
    assert.equal(rel.priority, 'high', 'an order is as urgent as its most urgent member');
    assert.match(rel.nextAction, /workflow-approval setting/);
  });

  it('is a partition: every unit lands in exactly one order', () => {
    for (const findings of [W49, W49.slice(0, 3), W49.slice(4), []]) {
      const orders = buildWorkOrders(findings);
      assert.deepEqual(orderUnits(orders).sort(), units(findings).sort());
      assert.equal(new Set(orders.map(o => o.id)).size, orders.length);
    }
  });

  it('keeps a tier finding apart when security is not its only failing check', () => {
    const findings = attachRemediationPlans([
      { type: 'open-vulnerability', repo: 'r', critical: 1, sources: ['dependabot'], priority: 'high' },
      { type: 'tier-uplift', repo: 'r', currentTier: 'silver', targetTier: 'gold', failingChecks: [SEC, { name: 'Release in the last 90 days' }], priority: 'high' },
      { type: 'tier-regression', repo: 'r', previousTier: 'gold', currentTier: 'silver', priority: 'high' },
    ]);
    const orders = buildWorkOrders(findings);
    assert.equal(orders.length, 3, 'release staleness is a second cause, so nothing merges');
  });

  it('groups a dependency only across two or more repos, alert by alert', () => {
    const findings = attachRemediationPlans([
      { type: 'stalled-alert', repo: 'a', alerts: [alert(1, 'minimatch'), alert(2, 'lodash', 'reachable-by-update')], priority: 'medium' },
      { type: 'stalled-alert', repo: 'b', alerts: [alert(7, 'minimatch')], priority: 'medium' },
    ]);
    const orders = buildWorkOrders(findings);
    const dep = orders.find(o => o.cause === 'dependency');
    assert.deepEqual(dep.members, [{ type: 'stalled-alert', repo: 'a', alerts: [1] }, { type: 'stalled-alert', repo: 'b', alerts: [7] }]);
    const rest = orders.find(o => o.cause === 'single');
    assert.deepEqual(rest.members, [{ type: 'stalled-alert', repo: 'a', alerts: [2] }]);
    assert.equal(rest.station, 'lockfile-refresh', 'the leftover order keeps its finding\'s station');
    assert.match(rest.title, /1 stalled Dependabot alert in a/);
    assert.match(rest.nextAction, /lodash/);
    assert.doesNotMatch(rest.nextAction, /minimatch/, 'the grouped alert is not described here');
  });

  it('a critical stalled alert joins its repo-security order, which then routes to the lockfile refresh', () => {
    // sound3fy, with G13's 3-day wait for critical alerts: one cause, one order.
    const findings = attachRemediationPlans([
      { type: 'open-vulnerability', repo: 'sound3fy', critical: 1, sources: ['dependabot'], priority: 'high', autofixEnabled: true, fixInFlight: false },
      { type: 'tier-uplift', repo: 'sound3fy', currentTier: 'silver', targetTier: 'gold', failingChecks: [SEC], priority: 'high' },
      { type: 'stalled-alert', repo: 'sound3fy', priority: 'high', alerts: [
        { ...alert(5, 'cross-spawn', 'reachable-by-update'), severity: 'critical', ageDays: 4 },
        alert(6, 'minimatch'),
      ] },
      { type: 'stalled-alert', repo: 'other', alerts: [alert(9, 'minimatch')], priority: 'medium' },
    ]);
    const orders = buildWorkOrders(findings);
    const sec = orders.find(o => o.key === 'repo-security:sound3fy');
    assert.deepEqual(sec.members.map(m => [m.type, m.alerts]), [['open-vulnerability', undefined], ['tier-uplift', undefined], ['stalled-alert', [5]]]);
    assert.equal(sec.station, 'lockfile-refresh');
    assert.match(sec.nextAction, /clears 1 other finding and covers 1 stalled alert of a finding that has others/);
    // The medium minimatch alert is a different cause, shared with another repo.
    const dep = orders.find(o => o.cause === 'dependency');
    assert.deepEqual(dep.members.map(m => [m.repo, m.alerts]), [['sound3fy', [6]], ['other', [9]]]);
    assert.equal(dep.station, 'report-only', 'disjoint-ranges has nowhere to go');
    assert.equal(dep.priority, 'medium', 'the high finding\'s critical alert went elsewhere');
    assert.deepEqual(orderUnits(orders).sort(), units(findings).sort());
  });

  it('groups only release verdicts worth acting on', () => {
    const findings = attachRemediationPlans([
      { type: 'release-advice', repo: 'a', number: 1, verdict: 'good-moment', reason: 'r', state: 'ci-awaiting-approval', priority: 'medium' },
      { type: 'release-advice', repo: 'b', number: 2, verdict: 'wait', reason: 'r', state: 'ci-awaiting-approval', priority: 'medium' },
      { type: 'release-advice', repo: 'c', number: 3, verdict: 'quiet', reason: 'r', state: 'ci-awaiting-approval', priority: 'medium' },
    ]);
    assert.ok(buildWorkOrders(findings).every(o => o.cause === 'single'), 'one actionable PR is not a shared cause');
  });

  it('does not group one release PR, or release PRs in different states', () => {
    const findings = attachRemediationPlans([
      { type: 'release-advice', repo: 'a', number: 1, verdict: 'wait', reason: 'r', state: 'ci-awaiting-approval', priority: 'medium' },
      { type: 'release-advice', repo: 'b', number: 2, verdict: 'wait', reason: 'r', state: 'ci-not-triggered', priority: 'medium' },
      { type: 'release-advice', repo: 'c', number: 3, verdict: 'wait', reason: 'r', state: 'awaiting-human', priority: 'medium' },
    ]);
    assert.ok(buildWorkOrders(findings).every(o => o.cause === 'single'));
  });

  it('orders by priority, then reach', () => {
    const orders = buildWorkOrders(W49);
    const ranks = orders.map(o => ({ high: 3, medium: 2, low: 1 }[o.priority]));
    assert.deepEqual(ranks, [...ranks].sort((a, b) => b - a));
  });

  it('tolerates junk', () => {
    assert.deepEqual(buildWorkOrders(null), []);
    assert.equal(buildWorkOrders([null, { type: 'stalled-alert', repo: 'x', alerts: [null, { number: 1 }] }]).length, 1);
  });
});
