import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildActionItems, computeContributorStats, fetchMonthlyPRActivity, fetchMonthlyIssueActivity, fetchPRAuthors, generateRepoReport as render } from './report-repo.js';
import { last12Months, daysAgoISO } from './report-shared.js';

describe('buildActionItems', () => {
  const baseSnapshot = {
    repository: 'owner/repo',
    issues: { open: [] },
    dependabot_alerts: null,
    ci_pass_rate: null,
    summary: {},
  };

  it('returns empty array when no actionable data', () => {
    const items = buildActionItems(baseSnapshot, []);
    assert.deepEqual(items, []);
  });

  it('asks for a look, not a merge, at a PR with no review request pending', () => {
    const openPRs = [
      { number: 10, title: 'Fix typo', author: 'alice', age_days: 3, draft: false, bot: false, labels: [], review_requested: false },
      { number: 11, title: 'Draft PR', author: 'bob', age_days: 5, draft: true, bot: false, labels: [], review_requested: false },
    ];
    const items = buildActionItems(baseSnapshot, openPRs);
    const checkItem = items.find(i => i.text.startsWith('Check '));
    assert.ok(checkItem, 'should have a check action');
    assert.ok(checkItem.text.includes('#10'), 'should reference the open PR');
    assert.ok(!checkItem.text.includes('#11'), 'should not include draft PR');
    assert.ok(checkItem.text.includes('approval, conflicts and CI not read'), 'should say what is unknown');
    assert.ok(!items.some(i => /merge \S*<a|no review blockers/i.test(i.text)), 'the listing cannot support merge advice');
    assert.equal(checkItem.effort, 'quick win');
    assert.equal(checkItem.impact, 'medium');
  });

  it('says nothing about a PR whose label says it is waiting', () => {
    for (const label of ['awaiting user feedback', 'Waiting for author', 'waiting-on-response', 'status: blocked', 'on-hold', 'do not merge']) {
      const openPRs = [
        { number: 10, title: 'Parked', author: 'alice', age_days: 1, draft: false, bot: false, labels: [label], review_requested: false },
      ];
      assert.deepEqual(buildActionItems(baseSnapshot, openPRs), [], label);
    }
  });

  it('names a waiting PR in neither the review nor the draft line', () => {
    const openPRs = [
      { number: 10, title: 'Parked', author: 'alice', age_days: 14, draft: false, bot: false, labels: ['status: blocked'], review_requested: true },
      { number: 11, title: 'Parked draft', author: 'bob', age_days: 14, draft: true, bot: false, labels: ['on-hold'], review_requested: false },
    ];
    assert.deepEqual(buildActionItems(baseSnapshot, openPRs), []);
  });

  it('keeps a PR whose label says it is waiting on the owner, or no longer blocked', () => {
    for (const label of ['awaiting review', 'awaiting maintainer review', 'waiting for review', 'status: awaiting merge', 'ready - awaiting owner', 'unblocked']) {
      const openPRs = [
        { number: 10, title: 'Ready', author: 'alice', age_days: 3, draft: false, bot: false, labels: [label], review_requested: false },
      ];
      assert.equal(buildActionItems(baseSnapshot, openPRs).length, 1, label);
    }
  });

  it('ignores PRs with age_days 0', () => {
    const openPRs = [
      { number: 10, title: 'Just opened', author: 'alice', age_days: 0, draft: false, bot: false, labels: [], review_requested: false },
    ];
    const items = buildActionItems(baseSnapshot, openPRs);
    assert.deepEqual(items, [], 'brand-new PRs should not be flagged');
  });

  it('detects critical and high vulnerability alerts', () => {
    const snapshot = {
      ...baseSnapshot,
      dependabot_alerts: { count: 3, critical: 1, high: 2, medium: 0, low: 0, max_severity: 'critical' },
    };
    const items = buildActionItems(snapshot, []);
    const vulnItem = items.find(i => i.priority === 2);
    assert.ok(vulnItem, 'should have a vulnerability action');
    assert.ok(vulnItem.text.includes('1 critical'));
    assert.ok(vulnItem.text.includes('2 high'));
    assert.equal(vulnItem.effort, 'moderate');
    assert.equal(vulnItem.impact, 'high');
  });

  it('ignores medium/low-only vulnerability alerts', () => {
    const snapshot = {
      ...baseSnapshot,
      dependabot_alerts: { count: 2, critical: 0, high: 0, medium: 1, low: 1, max_severity: 'medium' },
    };
    const items = buildActionItems(snapshot, []);
    assert.ok(!items.some(i => i.priority === 2), 'should not flag medium/low vulns');
  });

  it('detects PRs awaiting review for more than 7 days', () => {
    const openPRs = [
      { number: 20, title: 'Feature', author: 'carol', age_days: 14, draft: false, bot: false, labels: [], review_requested: true },
      { number: 21, title: 'Quick fix', author: 'dave', age_days: 3, draft: false, bot: false, labels: [], review_requested: true },
    ];
    const items = buildActionItems(baseSnapshot, openPRs);
    const reviewItem = items.find(i => i.priority === 3);
    assert.ok(reviewItem, 'should have a needs-review action');
    assert.ok(reviewItem.text.includes('#20'), 'should reference old review PR');
    assert.ok(!reviewItem.text.includes('#21'), 'should not include recent PR');
  });

  it('detects stale awaiting-feedback issues older than 30 days', () => {
    const fortyDaysAgo = new Date(Date.now() - 40 * 86400000).toISOString();
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString();
    const snapshot = {
      ...baseSnapshot,
      issues: {
        open: [
          { number: 100, title: 'Stale issue', labels: ['awaiting-feedback'], updated_at: fortyDaysAgo, created_at: fortyDaysAgo, comments: 0 },
          { number: 101, title: 'Recent issue', labels: ['awaiting-feedback'], updated_at: tenDaysAgo, created_at: tenDaysAgo, comments: 1 },
          { number: 102, title: 'Not feedback', labels: ['bug'], updated_at: fortyDaysAgo, created_at: fortyDaysAgo, comments: 0 },
        ],
      },
    };
    const items = buildActionItems(snapshot, []);
    const staleItem = items.find(i => i.priority === 4);
    assert.ok(staleItem, 'should have a stale-feedback action');
    assert.ok(staleItem.text.includes('#100'), 'should reference stale feedback issue');
    assert.ok(!staleItem.text.includes('#101'), 'should not include recent feedback issue');
    assert.ok(!staleItem.text.includes('#102'), 'should not include non-feedback issue');
  });

  it('detects low CI pass rate', () => {
    const snapshot = {
      ...baseSnapshot,
      ci_pass_rate: { pass_rate: 0.55, total_runs: 20, passed: 11, failed: 9 },
    };
    const items = buildActionItems(snapshot, []);
    const ciItem = items.find(i => i.priority === 5);
    assert.ok(ciItem, 'should have a CI action');
    assert.ok(ciItem.text.includes('55%'));
    assert.equal(ciItem.effort, 'moderate');
  });

  it('does not flag CI when pass rate is healthy', () => {
    const snapshot = {
      ...baseSnapshot,
      ci_pass_rate: { pass_rate: 0.95, total_runs: 100, passed: 95, failed: 5 },
    };
    const items = buildActionItems(snapshot, []);
    assert.ok(!items.some(i => i.priority === 5), 'should not flag healthy CI');
  });

  it('detects draft PRs as needing author rework', () => {
    const openPRs = [
      { number: 30, title: 'WIP feature', author: 'eve', age_days: 10, draft: true, bot: false, labels: [], review_requested: false },
      { number: 31, title: 'Bot draft', author: 'dependabot[bot]', age_days: 5, draft: true, bot: true, labels: [], review_requested: false },
    ];
    const items = buildActionItems(baseSnapshot, openPRs);
    const draftItem = items.find(i => i.priority === 6);
    assert.ok(draftItem, 'should have a draft-PR action');
    assert.ok(draftItem.text.includes('#30'), 'should reference human draft PR');
    assert.ok(!draftItem.text.includes('#31'), 'should not include bot draft PR');
  });

  it('returns items sorted by priority', () => {
    const fortyDaysAgo = new Date(Date.now() - 40 * 86400000).toISOString();
    const snapshot = {
      ...baseSnapshot,
      dependabot_alerts: { count: 1, critical: 1, high: 0, medium: 0, low: 0, max_severity: 'critical' },
      ci_pass_rate: { pass_rate: 0.5, total_runs: 10, passed: 5, failed: 5 },
      issues: {
        open: [
          { number: 50, title: 'Old feedback', labels: ['awaiting-feedback'], updated_at: fortyDaysAgo, created_at: fortyDaysAgo, comments: 0 },
        ],
      },
    };
    const openPRs = [
      { number: 40, title: 'Ready PR', author: 'alice', age_days: 2, draft: false, bot: false, labels: [], review_requested: false },
      { number: 41, title: 'Review PR', author: 'bob', age_days: 10, draft: false, bot: false, labels: [], review_requested: true },
    ];
    const items = buildActionItems(snapshot, openPRs);
    assert.ok(items.length >= 4, 'should detect multiple action types');
    for (let i = 1; i < items.length; i++) {
      assert.ok(items[i].priority >= items[i - 1].priority, 'items should be in priority order');
    }
  });

  it('handles null openPRs gracefully', () => {
    const items = buildActionItems(baseSnapshot, null);
    assert.deepEqual(items, []);
  });

  it('limits stale feedback issue references to 5', () => {
    const fortyDaysAgo = new Date(Date.now() - 40 * 86400000).toISOString();
    const issues = Array.from({ length: 8 }, (_, i) => ({
      number: 200 + i, title: `Issue ${i}`, labels: ['awaiting-feedback'],
      updated_at: fortyDaysAgo, created_at: fortyDaysAgo, comments: 0,
    }));
    const snapshot = { ...baseSnapshot, issues: { open: issues } };
    const items = buildActionItems(snapshot, []);
    const staleItem = items.find(i => i.priority === 4);
    assert.ok(staleItem.text.includes('and 3 more'), 'should indicate remaining issues');
  });
});

describe('computeContributorStats', () => {
  it('computes total unique human contributors', () => {
    const prAuthors = [
      { author: 'alice', count: 5 },
      { author: 'bob', count: 2 },
      { author: 'dependabot[bot]', count: 10 },
    ];
    const stats = computeContributorStats(prAuthors, 100);
    assert.equal(stats.total, 2, 'should count only human authors');
  });

  it('computes contributor confidence ratio as percentage', () => {
    const prAuthors = [
      { author: 'alice', count: 3 },
      { author: 'bob', count: 1 },
    ];
    const stats = computeContributorStats(prAuthors, 40);
    assert.equal(stats.ratio, 5.0, '2/40 = 5%');
  });

  it('returns 0 ratio when stargazers is 0', () => {
    const prAuthors = [
      { author: 'alice', count: 3 },
    ];
    const stats = computeContributorStats(prAuthors, 0);
    assert.equal(stats.ratio, 0);
  });

  it('handles empty prAuthors array', () => {
    const stats = computeContributorStats([], 100);
    assert.equal(stats.total, 0);
    assert.equal(stats.ratio, 0);
  });

  it('rounds ratio to one decimal place', () => {
    const prAuthors = [
      { author: 'alice', count: 1 },
      { author: 'bob', count: 1 },
      { author: 'carol', count: 1 },
    ];
    const stats = computeContributorStats(prAuthors, 7);
    assert.equal(stats.ratio, 42.9, '3/7 ≈ 42.857 rounds to 42.9');
  });
});

describe('ci_workflows rendering is tri-state', () => {
  const baseSnapshot = () => ({
    repository: 'owner/test', meta: { stars: 5, forks: 1, watchers: 2 },
    issues: { open: [] }, releases: [{ tag: 'v1', published_at: new Date().toISOString() }],
    community_profile: { health_percentage: 90, files: { readme: true, license: true } },
    dependabot_alerts: { count: 0, critical: 0, high: 0, medium: 0, low: 0, max_severity: null },
    code_scanning_alerts: null, secret_scanning_alerts: { count: 0 },
    ci_pass_rate: { pass_rate: 0.98, total_runs: 100, passed: 98, failed: 2 },
    pushed_at: new Date().toISOString(), license: 'MIT', sbom: null,
    summary: { open_issues: 0, open_bugs: 0, blocked_issues: 0, awaiting_feedback: 0, recently_merged_prs: 10, human_prs: 8, bot_prs: 2, releases: 1, latest_release: 'v1', ci_workflows: null, bus_factor: 2, time_to_close_median: { median_days: 3, sample_size: 10 } },
  });
  const render = async (snapshot) => {
    const { generateRepoReport } = await import('./report-repo.js');
    return generateRepoReport(snapshot, [{ month: 'Jan', count: 5 }], [{ month: 'Jan', opened: 2, closed: 3 }], [{ author: 'dev', count: 8 }], { direction: 'stable', weeks: [] }, [], null, [], null, null, {});
  };

  it('never states "0 workflows" for a repo whose workflow listing was not read', async () => {
    // The dashboard was asserting a fact nobody observed: an unread listing and
    // a repo with genuinely no CI both rendered as "0 workflows", and that
    // string was shown as the REASON for the tier the repo had just been given.
    const html = await render(baseSnapshot());
    assert.ok(!html.includes('0 workflows'), 'must not claim zero workflows on an unknown');
    assert.ok(html.includes('unavailable'), 'renders the same vocabulary open_bugs uses');
  });

  it('still shows a real count when the listing was read', async () => {
    const snap = baseSnapshot();
    snap.summary.ci_workflows = 4;
    const html = await render(snap);
    assert.ok(html.includes('4 workflows'));
  });

  it('shows a genuine zero as zero — an observed absence is still a fact', async () => {
    const snap = baseSnapshot();
    snap.summary.ci_workflows = 0;
    const html = await render(snap);
    assert.ok(html.includes('0 workflows'));
  });

  it('renders an unreadable scanner as unavailable in the tier table, never "undefined" (#452)', async () => {
    const snap = baseSnapshot();
    snap.summary.ci_workflows = 4;
    snap.dependabot_alerts = { unreadable: true };
    const html = await render(snap);
    assert.ok(!html.includes('undefined vuln'), 'no count exists to show');
    assert.ok(html.includes('Dependabot unavailable'));
    assert.ok(html.includes('vuln unavailable'));
  });
});

describe('generateRepoReport restructure', () => {
  it('has trends before activity history and no health grid', async () => {
    const { generateRepoReport } = await import('./report-repo.js');
    const snapshot = {
      repository: 'owner/test', meta: { stars: 5, forks: 1, watchers: 2 },
      issues: { open: [] }, releases: [{ tag: 'v1', published_at: new Date().toISOString() }],
      community_profile: { health_percentage: 90, files: { readme: true, license: true, contributing: true, code_of_conduct: true, issue_template: true, pull_request_template: true } },
      dependabot_alerts: { count: 0, critical: 0, high: 0, medium: 0, low: 0, max_severity: null },
      code_scanning_alerts: null, secret_scanning_alerts: { count: 0 },
      ci_pass_rate: { pass_rate: 0.98, total_runs: 100, passed: 98, failed: 2 },
      pushed_at: new Date().toISOString(), license: 'MIT', sbom: null,
      summary: { open_issues: 0, open_bugs: 0, blocked_issues: 0, awaiting_feedback: 0, recently_merged_prs: 10, human_prs: 8, bot_prs: 2, releases: 1, latest_release: 'v1', ci_workflows: 4, bus_factor: 2, time_to_close_median: { median_days: 3, sample_size: 10 } },
    };
    const prActivity = [{ month: 'Jan', count: 5 }];
    const issueActivity = [{ month: 'Jan', opened: 2, closed: 3 }];
    const prAuthors = [{ author: 'dev', count: 8 }];
    const trends = { direction: 'stable', weeks: [{ week: 'W1', open_issues: 3, merged_prs: 2 }, { week: 'W2', open_issues: 2, merged_prs: 3 }] };

    const html = generateRepoReport(snapshot, prActivity, issueActivity, prAuthors, trends, [], null, [], null, null, {});

    // Trends before Activity History
    const trendsPos = html.indexOf('Trends');
    const activityPos = html.indexOf('Activity History');
    assert.ok(trendsPos > 0, 'should have Trends section');
    assert.ok(activityPos > 0, 'should have Activity History section');
    assert.ok(trendsPos < activityPos, 'Trends should come before Activity History');

    // Collapsible sections
    assert.ok(html.includes('<details'), 'should use details elements');

    // No doughnut charts
    assert.ok(!html.includes('id="authorChart"'), 'no author doughnut');
    assert.ok(!html.includes('id="labelChart"'), 'no label chart');

    // No separate health grid
    assert.ok(!html.includes('Repository Health'), 'health grid merged into tier');

    // Health tier has Detail column
    assert.ok(html.includes('Detail'), 'tier table should have Detail column');

    // Stars in subtitle, not in a card
    assert.ok(html.includes('5 stars'), 'stars should be in subtitle');
  });

  it('renders assessment narrative when provided and escapes HTML', async () => {
    const { generateRepoReport } = await import('./report-repo.js');
    const snapshot = {
      repository: 'owner/test', meta: { stars: 5, forks: 1, watchers: 2 },
      issues: { open: [] }, releases: [],
      community_profile: null, dependabot_alerts: null,
      code_scanning_alerts: null, secret_scanning_alerts: null, ci_pass_rate: null,
      pushed_at: new Date().toISOString(), license: 'MIT', sbom: null,
      summary: { open_issues: 0, open_bugs: 0, blocked_issues: 0, awaiting_feedback: 0, recently_merged_prs: 0, human_prs: 0, bot_prs: 0, releases: 0, latest_release: 'none', ci_workflows: 0, bus_factor: 0, time_to_close_median: null },
    };
    const assessment = 'First paragraph with <script>alert(1)</script>.\n\nSecond paragraph on the roadmap.';
    const html = generateRepoReport(snapshot, [], [], [], null, [], null, [], null, null, {}, assessment);

    assert.ok(html.includes('<h2>Assessment</h2>'), 'renders Assessment heading');
    assert.ok(html.includes('First paragraph with &lt;script&gt;'), 'escapes HTML in narrative');
    assert.ok(!html.includes('<script>alert(1)'), 'no unescaped script tag');
    assert.ok(html.includes('Second paragraph on the roadmap.'), 'renders second paragraph');
  });

  // #477: the per-repo page matches the dashboard — Unconfirmed, not Silver
  // with a failing security check.
  it('shows a provisional tier as Unconfirmed with no unobserved check failed', async () => {
    const { generateRepoReport } = await import('./report-repo.js');
    const snapshot = {
      repository: 'owner/test', meta: { stars: 5, forks: 1, watchers: 2 },
      issues: { open: [] }, releases: [{ tag: 'v1', published_at: new Date().toISOString() }],
      community_profile: { health_percentage: 90, files: { readme: true, license: true, contributing: true, code_of_conduct: true, issue_template: true, pull_request_template: true } },
      dependabot_alerts: { count: 0, critical: 0, high: 0, medium: 0, low: 0, max_severity: null },
      code_scanning_alerts: { unreadable: true }, secret_scanning_alerts: { count: 0 },
      ci_pass_rate: { pass_rate: 0.98, total_runs: 100, passed: 98, failed: 2 },
      pushed_at: new Date().toISOString(), license: 'MIT', sbom: null,
      summary: { open_issues: 0, open_bugs: 0, blocked_issues: 0, awaiting_feedback: 0, recently_merged_prs: 10, human_prs: 8, bot_prs: 2, releases: 1, latest_release: 'v1', ci_workflows: 4, bus_factor: 2, time_to_close_median: { median_days: 3, sample_size: 10 } },
    };
    const html = generateRepoReport(snapshot, [], [], [], null, [], null, [], null, null, {});
    assert.ok(html.includes('>Unconfirmed</div>'), 'the hero names the tier Unconfirmed');
    assert.ok(html.includes('code scanning unread'));
    assert.ok(!html.includes('font-weight:700;color:var(--tier-silver-text)">Silver'), 'not drawn as Silver');
    assert.ok(!html.includes('To reach'), 'nothing observed stands between it and Gold');
    assert.ok(!html.includes('✗</td>\n      <td>Zero critical/high security findings'), 'an unobserved check is not marked failed');
  });

  it('omits Assessment section when no narrative is provided', async () => {
    const { generateRepoReport } = await import('./report-repo.js');
    const snapshot = {
      repository: 'owner/test', meta: { stars: 0, forks: 0, watchers: 0 },
      issues: { open: [] }, releases: [],
      community_profile: null, dependabot_alerts: null,
      code_scanning_alerts: null, secret_scanning_alerts: null, ci_pass_rate: null,
      pushed_at: new Date().toISOString(), license: 'MIT', sbom: null,
      summary: { open_issues: 0, open_bugs: 0, blocked_issues: 0, awaiting_feedback: 0, recently_merged_prs: 0, human_prs: 0, bot_prs: 0, releases: 0, latest_release: 'none', ci_workflows: 0, bus_factor: 0, time_to_close_median: null },
    };
    const html = generateRepoReport(snapshot, [], [], [], null, [], null, [], null, null, {});
    assert.ok(!html.includes('<h2>Assessment</h2>'), 'no Assessment heading when narrative is null');
  });
});

describe('Dependabot autofix indicator on the per-repo report (ADR-012 Phase 4)', () => {
  it('buildDependabotAutofixCard renders the three tri-state values with matching colours', async () => {
    const { buildDependabotAutofixCard } = await import('./report-repo.js');
    assert.match(buildDependabotAutofixCard(true), /color:var\(--color-success\)">On</);
    // The setting alone is never "in flight" — only the evidence-bearing
    // portfolio finding may say that (fixInFlight, governance.js).
    assert.doesNotMatch(buildDependabotAutofixCard(true), /in flight/i);
    assert.match(buildDependabotAutofixCard(false), /color:var\(--color-danger\)">Not driven</);
    assert.match(buildDependabotAutofixCard(null), /color:var\(--muted\)">Unknown</);
  });

  it('full-dashboard Health Tier section shows on / not driven / unknown', async () => {
    const { generateRepoReport } = await import('./report-repo.js');
    const base = {
      repository: 'owner/test', meta: { stars: 0, forks: 0, watchers: 0 },
      issues: { open: [] }, releases: [],
      community_profile: null, dependabot_alerts: null,
      code_scanning_alerts: null, secret_scanning_alerts: null, ci_pass_rate: null,
      pushed_at: new Date().toISOString(), license: 'MIT', sbom: null,
    };
    const summaryBase = { open_issues: 0, open_bugs: 0, blocked_issues: 0, awaiting_feedback: 0, recently_merged_prs: 0, human_prs: 0, bot_prs: 0, releases: 0, latest_release: 'none', ci_workflows: 0, bus_factor: 0, time_to_close_median: null };

    const inFlight = { ...base, summary: { ...summaryBase, automated_security_fixes_active: true } };
    const notDriven = { ...base, summary: { ...summaryBase, automated_security_fixes_active: false } };
    const unknown = { ...base, summary: { ...summaryBase, automated_security_fixes_active: null } };

    const htmlOn = generateRepoReport(inFlight, [], [], [], null, [], null, [], null, null, {});
    const htmlOff = generateRepoReport(notDriven, [], [], [], null, [], null, [], null, null, {});
    const htmlUnknown = generateRepoReport(unknown, [], [], [], null, [], null, [], null, null, {});

    assert.ok(htmlOn.includes('Dependabot autofix: <span style="color:var(--color-success)">automated security fixes on</span>'), 'shows the setting, not a claim it is landing');
    assert.ok(!/in flight/i.test(htmlOn), 'the setting alone must never read as in flight');
    assert.ok(htmlOff.includes('Dependabot autofix: <span style="color:var(--color-danger)">not driven</span>'), 'shows not-driven state');
    assert.ok(htmlUnknown.includes('Dependabot autofix: <span style="color:var(--muted)">unknown</span>'), 'shows unknown state');
  });

  it('lightweight per-repo card shows a Dependabot Autofix card for all states', async () => {
    const { generateLightRepoReport } = await import('./report-repo.js');
    const repo = { name: 'quiet', description: '', stars: 0, forks: 0, open_issues: 0, language: 'JS', pushed_at: new Date().toISOString() };

    const htmlOn = generateLightRepoReport('owner', repo, { commits: 1, ci: 0, license: 'MIT', autofix: { enabled: true, paused: false } });
    const htmlOff = generateLightRepoReport('owner', repo, { commits: 1, ci: 0, license: 'MIT', autofix: { enabled: false, paused: false } });
    const htmlPaused = generateLightRepoReport('owner', repo, { commits: 1, ci: 0, license: 'MIT', autofix: { enabled: true, paused: true } });
    const htmlUnknown = generateLightRepoReport('owner', repo, { commits: 1, ci: 0, license: 'MIT', autofix: null });

    assert.ok(htmlOn.includes('<h3>Dependabot Autofix</h3>'), 'renders the autofix card');
    assert.ok(htmlOn.includes('>On<'), 'on state shown when enabled and not paused');
    assert.ok(!/in flight/i.test(htmlOn), 'the setting alone must never read as in flight');
    assert.ok(htmlOff.includes('Not driven'), 'not-driven state shown when disabled');
    assert.ok(htmlPaused.includes('Not driven'), 'paused autofix also reads as not driven');
    assert.ok(htmlUnknown.includes('Unknown'), 'unknown state shown when autofix data is absent');
  });
});

describe('fetchWeeklyCommits plots every contributor (#531)', () => {
  it('returns the last 26 weeks of participation.all, not participation.owner', async () => {
    const { fetchWeeklyCommits } = await import('./report-repo.js');
    const all = Array.from({ length: 52 }, (_, i) => i + 1);
    const gh = { request: async () => ({ all, owner: Array(52).fill(0) }) };
    assert.deepEqual(await fetchWeeklyCommits(gh, 'o', 'r'), all.slice(-26));
  });

  it('returns an empty series when participation is unreadable', async () => {
    const { fetchWeeklyCommits } = await import('./report-repo.js');
    assert.deepEqual(await fetchWeeklyCommits({ request: async () => { throw new Error('500'); } }, 'o', 'r'), []);
    assert.deepEqual(await fetchWeeklyCommits({ request: async () => ({}) }, 'o', 'r'), []);
  });
});

describe('fetchOpenIssueCount (#531)', () => {
  it('asks the search API for open issues only and returns its total', async () => {
    const { fetchOpenIssueCount } = await import('./report-repo.js');
    const calls = [];
    const gh = { request: async (path, opts) => { calls.push({ path, opts }); return { total_count: 137, incomplete_results: false }; } };
    assert.equal(await fetchOpenIssueCount(gh, 'o', 'r'), 137);
    assert.equal(calls[0].path, '/search/issues');
    assert.equal(calls[0].opts.params.q, 'repo:o/r is:issue is:open');
  });

  it('returns 0 as 0', async () => {
    const { fetchOpenIssueCount } = await import('./report-repo.js');
    assert.equal(await fetchOpenIssueCount({ request: async () => ({ total_count: 0, incomplete_results: false }) }, 'o', 'r'), 0);
  });

  it('returns null (unknown) for a failed, incomplete or malformed search', async () => {
    const { fetchOpenIssueCount } = await import('./report-repo.js');
    assert.equal(await fetchOpenIssueCount({ request: async () => { throw new Error('rate limited'); } }, 'o', 'r'), null);
    assert.equal(await fetchOpenIssueCount({ request: async () => ({ total_count: 5, incomplete_results: true }) }, 'o', 'r'), null);
    assert.equal(await fetchOpenIssueCount({ request: async () => ({}) }, 'o', 'r'), null);
  });
});

describe('full report with an unknown open-issue count (#531)', () => {
  const snapshot = (open_issues) => ({
    repository: 'owner/test', meta: { stars: 5, forks: 1, watchers: 2 },
    issues: { open: [] }, releases: [{ tag: 'v1', published_at: new Date().toISOString() }],
    community_profile: { health_percentage: 90, files: { readme: true, license: true } },
    dependabot_alerts: { count: 0, critical: 0, high: 0, medium: 0, low: 0, max_severity: null },
    code_scanning_alerts: null, secret_scanning_alerts: { count: 0 },
    ci_pass_rate: { pass_rate: 0.98, total_runs: 100, passed: 98, failed: 2 },
    pushed_at: new Date().toISOString(), license: 'MIT', sbom: null,
    summary: { open_issues, open_bugs: null, blocked_issues: 0, awaiting_feedback: 0, recently_merged_prs: 10, human_prs: 8, bot_prs: 2, releases: 1, latest_release: 'v1', ci_workflows: 4, bus_factor: 2, time_to_close_median: null },
  });
  const render = async (snap) => {
    const { generateRepoReport } = await import('./report-repo.js');
    return generateRepoReport(snap, [], [], [], null, [], null, [], null, null, {});
  };

  it('renders the card as — and the tier detail as unavailable', async () => {
    const html = await render(snapshot(null));
    assert.match(html, /<h3>Open Issues<\/h3><div class="stat">—<\/div>/);
    assert.ok(html.includes('unavailable'));
    assert.ok(!html.includes('null issues'));
    assert.ok(!html.includes('0 issues'), 'an unknown is not shown as zero');
  });

  it('plots an unknown week in the trend chart as a gap (null), not a hole or a zero', async () => {
    const { generateRepoReport } = await import('./report-repo.js');
    const trends = { direction: 'stable', weeks: [{ week: 'W1', open_issues: 12, merged_prs: 0 }, { week: 'W2', open_issues: null, merged_prs: 0 }] };
    const html = generateRepoReport(snapshot(3), [], [], [], trends, [], null, [], null, null, {});
    assert.ok(html.includes("label:'Open Issues',data:[12,null]"), 'explicit null for the unknown week');
  });

  it('renders a known count as before', async () => {
    const html = await render(snapshot(3));
    assert.match(html, /<h3>Open Issues<\/h3><div class="stat">3<\/div>/);
    assert.ok(html.includes('3 issues'));
  });
});

describe('generateLightRepoReport — open issues', () => {
  it('shows issues without PRs when details carry the split count', async () => {
    const { generateLightRepoReport } = await import('./report-repo.js');
    const repo = { name: 'r', stars: 0, forks: 0, open_issues: 6 };
    const html = generateLightRepoReport('o', repo, { open_issues: 2, commits: 1 });
    assert.match(html, /<h3>Open Issues<\/h3><div class="stat">2<\/div>/);
    // Never repo.open_issues (6), which counts PRs too (#531): an unknown count
    // and a repo with no details both render as unknown.
    const unknown = generateLightRepoReport('o', repo, { open_issues: null, commits: 1 });
    assert.match(unknown, /<h3>Open Issues<\/h3><div class="stat">—<\/div>/);
    const noKey = generateLightRepoReport('o', repo, { commits: 1 });
    assert.match(noKey, /<h3>Open Issues<\/h3><div class="stat">—<\/div>/);
    const noDetails = generateLightRepoReport('o', repo, undefined);
    assert.match(noDetails, /<h3>Open Issues<\/h3><div class="stat">—<\/div>/);
    const zero = generateLightRepoReport('o', repo, { open_issues: 0, commits: 1 });
    assert.match(zero, /<h3>Open Issues<\/h3><div class="stat">0<\/div>/);
  });
});

// The per-repo page interpolates counts and chart labels without escaping. On
// a cache hit they come from the unprotected data branch, so whatever their
// type they must not be able to close the inline <script> or add markup.
describe('generateRepoReport with values that are not what the pipeline wrote', () => {
  const PAYLOAD = `0</script><script>alert(1)</script>`;
  const MARK = '<script>alert(1)</script>';
  const snapshot = () => ({
    repository: 'owner/test', meta: { stars: PAYLOAD, forks: PAYLOAD, watchers: PAYLOAD },
    issues: { open: [] }, releases: [{ tag: 'v1', published_at: new Date().toISOString() }],
    community_profile: null, dependabot_alerts: null, code_scanning_alerts: null, secret_scanning_alerts: null,
    ci_pass_rate: null, pushed_at: new Date().toISOString(), license: 'MIT', sbom: null,
    summary: {
      open_issues: PAYLOAD, open_bugs: PAYLOAD, blocked_issues: PAYLOAD, awaiting_feedback: PAYLOAD,
      recently_merged_prs: PAYLOAD, human_prs: PAYLOAD, bot_prs: PAYLOAD, releases: PAYLOAD,
      latest_release: 'v1', ci_workflows: PAYLOAD, bus_factor: 1, time_to_close_median: null,
    },
  });

  it('renders no injected markup from counts, months, weeks or PR rows', async () => {
    const { generateRepoReport } = await import('./report-repo.js');
    const prActivity = [{ month: `Jan'</script>${MARK}`, count: PAYLOAD }];
    const issueActivity = [{ month: `Feb'</script>${MARK}`, opened: PAYLOAD, closed: PAYLOAD }];
    const trends = { direction: 'stable', weeks: [
      { week: `W1'</script>${MARK}`, open_issues: PAYLOAD, merged_prs: PAYLOAD },
      { week: 'W2', open_issues: 2, merged_prs: 3 },
    ] };
    const openPRs = [{ number: PAYLOAD, title: 't', author: 'dev', age_days: PAYLOAD, labels: [], draft: false, bot: false }];
    const cycleTime = { median_hours: 2, p90_hours: 4, sample_size: PAYLOAD };
    const html = generateRepoReport(snapshot(), prActivity, issueActivity, [], trends, openPRs, cycleTime, [1, PAYLOAD, 2], null, null, {});
    assert.ok(!html.includes(MARK), 'injected script element reached the page');
    assert.ok(!html.includes('alert(1)</script>'), 'a value closed the inline script');
    // The genuine values beside them still render.
    assert.ok(html.includes('"W2"'));
    assert.ok(html.includes('data:[null,2]'), 'an unknown weekly count is a gap, a known one is drawn');
  });

  it('renders genuine numbers exactly as before', async () => {
    const { generateRepoReport } = await import('./report-repo.js');
    const snap = snapshot();
    snap.meta = { stars: 1500, forks: 3, watchers: 2 };
    snap.summary = { ...snap.summary, open_issues: 7, open_bugs: 1, blocked_issues: 2, awaiting_feedback: 3, recently_merged_prs: 10, human_prs: 8, bot_prs: 2, releases: 1, ci_workflows: 4 };
    const openPRs = [{ number: 12, title: 't', author: 'dev', age_days: 5, labels: [], draft: false, bot: false }];
    const html = generateRepoReport(snap, [{ month: 'Jan 26', count: 5 }], [{ month: 'Jan 26', opened: 2, closed: 3 }], [], null, openPRs, null, [], null, null, {});
    assert.ok(html.includes('1.5k stars'));
    assert.ok(html.includes('<div class="stat">7</div>'));
    assert.ok(html.includes('2 blocked, 3 awaiting feedback'));
    assert.ok(html.includes('pull/12">#12</a>'));
    assert.ok(html.includes('>5d</td>'));
    assert.ok(html.includes('labels:["Jan 26"]'));
  });
});

describe('chart listings read back to their window', () => {
  // `count` closed, merged PRs, newest update first, spread evenly over `days`.
  const listing = (count, days) => Array.from({ length: count }, (_, i) => {
    const at = new Date(Date.now() - (i / count) * days * 86400000).toISOString();
    return { created_at: at, updated_at: at, merged_at: at, closed_at: at, user: { login: 'dev' } };
  });
  function fakeGh(items) {
    const calls = [];
    return {
      calls,
      paginate: async (path, opts) => { calls.push({ path, ...opts }); return items.slice(0, opts.max); },
    };
  }

  it('plots every month and every merge when the listing covers the window', async () => {
    const gh = fakeGh(listing(900, 360));
    const { monthly, listing: read } = await fetchMonthlyPRActivity(gh, 'acme', 'widget');
    assert.equal(monthly.length, 12);
    const { authors, capped } = await fetchPRAuthors(gh, 'acme', 'widget', read);
    assert.equal(gh.calls.length, 1, 'the year listing serves the 90-day count');
    assert.equal(capped, false);
    assert.ok(authors[0].count >= 225 && authors[0].count <= 228, `a quarter of 900 over 360 days, got ${authors[0].count}`);
  });

  it('stops paging once a page reaches back past the window', async () => {
    const gh = fakeGh([]);
    await fetchPRAuthors(gh, 'acme', 'widget');
    const { until } = gh.calls[0];
    assert.equal(until([{ updated_at: daysAgoISO(10) }]), false);
    assert.equal(until([{ updated_at: daysAgoISO(100) }]), true);
  });

  it('leaves out the months a capped listing did not reach, never plotting them as zero', async () => {
    const gh = fakeGh(listing(2500, 200));
    const { monthly } = await fetchMonthlyPRActivity(gh, 'acme', 'widget');
    const oldestRead = listing(2500, 200)[1999].updated_at;
    assert.deepEqual(monthly.map(m => m.month), last12Months().filter(m => m.start > oldestRead).map(m => m.label));
    assert.ok(monthly.length > 0 && monthly.length < 12);
    assert.ok(monthly.every(m => m.count > 0));

    const issues = await fetchMonthlyIssueActivity(fakeGh(listing(2500, 200)), 'acme', 'widget');
    assert.deepEqual(issues.map(m => m.month), monthly.map(m => m.month));
  });

  it('keeps pull requests out of the issues chart', async () => {
    const at = new Date().toISOString();
    const issue = { created_at: at, updated_at: at, closed_at: at };
    const months = await fetchMonthlyIssueActivity(fakeGh([issue, { ...issue, pull_request: {} }]), 'acme', 'widget');
    assert.equal(months.reduce((s, m) => s + m.opened, 0), 1);
    assert.equal(months.reduce((s, m) => s + m.closed, 0), 1);
  });

  it('judges a passed-in listing against the 90-day window, not its own cap', async () => {
    const read = days => ({ items: [], readFrom: daysAgoISO(days) });
    assert.equal((await fetchPRAuthors(fakeGh([]), 'acme', 'widget', read(200))).capped, false);
    assert.equal((await fetchPRAuthors(fakeGh([]), 'acme', 'widget', read(30))).capped, true);
  });

  it('counts a listing that hit the cap after passing its window as read in full', async () => {
    const { listing: read } = await fetchMonthlyPRActivity(fakeGh(listing(2500, 500)), 'acme', 'widget');
    assert.equal(read.readFrom, '');
  });

  it('marks the 90-day authors as capped when the listing stops inside the window', async () => {
    const { authors, capped } = await fetchPRAuthors(fakeGh(listing(2500, 60)), 'acme', 'widget');
    assert.equal(authors[0].count, 2000);
    assert.equal(capped, true);
  });

  it('prints capped figures as lower bounds, and no first-time contributor card', () => {
    const summary = { open_issues: 0, recently_merged_prs: 2000, human_prs: 1990, bot_prs: 10, merged_capped: true, releases: 1000, releases_capped: true, latest_release: 'v1', ci_workflows: 1 };
    const snapshot = { repository: 'acme/widget', issues: { open: [] }, releases: [], summary };
    const html = render(snapshot, [], [], [{ author: 'dev', count: 2000 }], null);
    assert.match(html, /<h3>PRs Merged \(90d\)<\/h3><div class="stat">2000\+<\/div><div class="stat-label">1990\+ human, 10\+ bot</);
    assert.match(html, /<h3>Releases<\/h3><div class="stat">1000\+<\/div>/);
    assert.match(html, /<h3>Unique Contributors \(90d\)<\/h3><div class="stat">1\+<\/div><div class="stat-label">0\+ bots excluded</);
    assert.ok(!html.includes('First-Time'));
  });
});
