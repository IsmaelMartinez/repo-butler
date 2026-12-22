import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { jaccardSimilarity, buildIssueBody, buildCrossRepoIssueBody, ensureTrackingIssue, findDuplicates, findDuplicatePRs, isGovernanceDeclined, propose, resolveProposalDestination, appendSoakEntry, runPropose } from './propose.js';
import { validateIdeas, validateIssueBody } from './safety.js';
import { applyEnabledGate } from './apply.js';
import { loadConfigSync } from './config.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A minimal in-memory GitHub client stub. propose() takes context.gh when
// provided (falling back to createClient(token) in production), so tests can
// exercise the per-idea loop without touching the network. request() returns
// {} so ensureLabel finds the label already present; paginate() returns [] so
// no duplicate issue/PR is detected.
function stubGh() {
  const calls = [];
  return {
    calls,
    request: async (path, opts) => { calls.push({ path, method: opts?.method, body: opts?.body }); return {}; },
    paginate: async (path) => { calls.push({ path, method: 'GET' }); return []; },
    // Targets appear onboarded by default so the G9 onboarding precondition does
    // not downgrade cross-repo routing; tests that need a non-onboarded target
    // override gh.getFileContent to return null.
    getFileContent: async () => '# CLAUDE.md\n\nManaged by repo-butler.',
  };
}

describe('jaccardSimilarity', () => {
  it('returns 1.0 for identical strings', () => {
    assert.equal(jaccardSimilarity('dependency scanning pipeline', 'dependency scanning pipeline'), 1.0);
  });

  it('returns 0.0 for completely different strings', () => {
    assert.equal(jaccardSimilarity('dependency scanning', 'workflow automation'), 0.0);
  });

  it('returns partial overlap score', () => {
    const score = jaccardSimilarity('dependency scanning pipeline', 'dependency scanning workflow');
    // shared: dependency, scanning — unique: pipeline, workflow — 2/4 = 0.5
    assert.equal(score, 0.5);
  });

  it('returns 1.0 for two empty strings', () => {
    assert.equal(jaccardSimilarity('', ''), 1.0);
  });

  it('returns 0.0 when one string is empty', () => {
    assert.equal(jaccardSimilarity('dependency scanning', ''), 0.0);
    assert.equal(jaccardSimilarity('', 'dependency scanning'), 0.0);
  });

  it('is case-insensitive', () => {
    assert.equal(
      jaccardSimilarity('Dependency Scanning', 'dependency scanning'),
      1.0,
    );
  });

  it('strips stop words before comparison', () => {
    // "add" and "implement" are stop words, so "CI pipeline" vs "CI pipeline" => 1.0
    assert.equal(jaccardSimilarity('Add CI pipeline', 'Implement CI pipeline'), 1.0);
  });

  it('handles null/undefined gracefully', () => {
    assert.equal(jaccardSimilarity(null, null), 1.0);
    assert.equal(jaccardSimilarity(null, 'something'), 0.0);
    assert.equal(jaccardSimilarity(undefined, 'something'), 0.0);
  });

  it('returns 1.0 when both strings contain only stop words', () => {
    // After stripping stop words both sets are empty => 1.0
    assert.equal(jaccardSimilarity('add the', 'update a'), 1.0);
  });
});

describe('buildIssueBody', () => {
  it('uses plain format when no structured fields are present', () => {
    const idea = {
      body: 'This is a plain issue body.',
      priority: 'medium',
    };
    const result = buildIssueBody(idea);
    assert.ok(result.includes('This is a plain issue body.'));
    assert.ok(result.includes('---'));
    assert.ok(result.includes('*Priority: medium'));
    assert.ok(!result.includes('## Rationale'));
  });

  it('uses structured format when all Phase 4 fields are present', () => {
    const idea = {
      body: 'ignored in structured mode',
      priority: 'high',
      rationale: 'CI is slow and flaky.',
      currentState: 'Tests run sequentially in 12 minutes.',
      proposedState: 'Tests run in parallel in 3 minutes.',
      scope: 'CI configuration only',
      affectedFiles: ['.github/workflows/ci.yml', 'jest.config.js'],
    };
    const result = buildIssueBody(idea);
    assert.ok(result.includes('## Rationale\nCI is slow and flaky.'));
    assert.ok(result.includes('## Current State\nTests run sequentially in 12 minutes.'));
    assert.ok(result.includes('## Proposed State\nTests run in parallel in 3 minutes.'));
    assert.ok(result.includes('## Scope\nCI configuration only'));
    assert.ok(result.includes('## Affected Files'));
    assert.ok(result.includes('- .github/workflows/ci.yml'));
    assert.ok(result.includes('- jest.config.js'));
    assert.ok(result.includes('*Priority: high'));
  });

  it('composed body re-validation catches unsafe structured fields that validateIdeas misses', () => {
    // validateIdeas only checks idea.body — the structured fields (rationale,
    // currentState, …) are embedded by buildIssueBody and reach GitHub. This
    // is the gap propose() closes by running validateIssueBody on the
    // composed string before POSTing the issue.
    const idea = {
      title: 'Looks harmless',
      priority: 'high',
      labels: [],
      body: 'A perfectly safe body.',
      rationale: 'Ping @victim and see https://evil-site.com/payload',
    };
    assert.equal(validateIdeas([idea]).valid, true, 'validateIdeas alone does not see structured fields');
    const composed = buildIssueBody(idea);
    const result = validateIssueBody(composed);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(e => e.includes('@mention')));
    assert.ok(result.errors.some(e => e.includes('disallowed host')));
  });

  it('falls back to plain format when structured fields are missing (backward compat)', () => {
    const idea = {
      body: 'Legacy idea without new fields.',
      priority: 'low',
      title: 'Some idea',
      labels: [],
    };
    const result = buildIssueBody(idea);
    assert.ok(result.includes('Legacy idea without new fields.'));
    assert.ok(!result.includes('## Rationale'));
    assert.ok(result.includes('*Priority: low'));
  });

  it('falls back to plain format when only affected_files is present but empty', () => {
    const idea = {
      body: 'Important content here.',
      priority: 'medium',
      affectedFiles: [],
    };
    const result = buildIssueBody(idea);
    assert.ok(result.includes('Important content here.'));
    assert.ok(!result.includes('## Affected Files'));
  });

  it('omits affected_files section when array is empty', () => {
    const idea = {
      priority: 'medium',
      rationale: 'Needs improvement.',
      currentState: 'Current behavior.',
      proposedState: 'Better behavior.',
      scope: 'Small scope',
      affectedFiles: [],
    };
    const result = buildIssueBody(idea);
    assert.ok(result.includes('## Rationale'));
    assert.ok(!result.includes('## Affected Files'));
  });

  it('includes only present structured fields', () => {
    const idea = {
      priority: 'medium',
      rationale: 'Just a rationale.',
    };
    const result = buildIssueBody(idea);
    assert.ok(result.includes('## Rationale\nJust a rationale.'));
    assert.ok(!result.includes('## Current State'));
    assert.ok(!result.includes('## Proposed State'));
    assert.ok(!result.includes('## Scope'));
    assert.ok(!result.includes('## Affected Files'));
    assert.ok(result.includes('*Priority: medium'));
  });
});

describe('isGovernanceDeclined', () => {
  it('returns true when governance-declined label is present', () => {
    assert.equal(isGovernanceDeclined([{ name: 'governance-declined' }]), true);
  });

  it('returns false when label is absent', () => {
    assert.equal(isGovernanceDeclined([{ name: 'bug' }, { name: 'enhancement' }]), false);
    assert.equal(isGovernanceDeclined([]), false);
  });

  it('handles non-array input', () => {
    assert.equal(isGovernanceDeclined(null), false);
    assert.equal(isGovernanceDeclined(undefined), false);
  });

  it('handles string labels', () => {
    assert.equal(isGovernanceDeclined(['governance-declined']), true);
    assert.equal(isGovernanceDeclined(['bug']), false);
  });
});

describe('findDuplicates closed look-back (G7)', () => {
  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
  // Returns a gh stub whose closed-issue page is `closed` and open page is `open`.
  const ghWith = ({ open = [], closed = [] }) => ({
    paginate: async (path, opts) => (opts?.params?.state === 'closed' ? closed : open),
  });

  it('still detects open duplicates (state: open)', async () => {
    const gh = ghWith({ open: [{ number: 3, title: 'Add a security policy' }] });
    const matches = await findDuplicates(gh, 'o', 'r', 'Add a security policy', { includeClosedDays: 30 });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].state, 'open');
  });

  it('checks only open issues by default — no closed look-back unless requested', async () => {
    let closedQueried = false;
    const gh = { paginate: async (path, opts) => {
      if (opts?.params?.state === 'closed') { closedQueried = true; return [{ number: 7, title: 'X', closed_at: daysAgo(1), labels: [] }]; }
      return [];
    } };
    const matches = await findDuplicates(gh, 'o', 'r', 'X'); // includeClosedDays defaults to 0
    assert.equal(matches.length, 0);
    assert.equal(closedQueried, false);
  });

  it('matches a recently closed issue within the cooldown window', async () => {
    const gh = ghWith({ closed: [{ number: 7, title: 'Add a security policy', closed_at: daysAgo(10), labels: [] }] });
    const matches = await findDuplicates(gh, 'o', 'r', 'Add a security policy', { includeClosedDays: 30 });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].state, 'closed');
    assert.equal(matches[0].declined, false);
  });

  it('ignores an ordinary closed issue older than the cooldown', async () => {
    const gh = ghWith({ closed: [{ number: 7, title: 'Add a security policy', closed_at: daysAgo(60), labels: [] }] });
    const matches = await findDuplicates(gh, 'o', 'r', 'Add a security policy', { includeClosedDays: 30 });
    assert.equal(matches.length, 0);
  });

  it('matches a governance-declined closed issue regardless of age (permanent)', async () => {
    const gh = ghWith({ closed: [{ number: 7, title: 'Add a security policy', closed_at: daysAgo(365), labels: [{ name: 'governance-declined' }] }] });
    const matches = await findDuplicates(gh, 'o', 'r', 'Add a security policy', { includeClosedDays: 30 });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].declined, true);
  });

  it('only governance-declined earns permanence — a stale wontfix-labelled close still ages out', async () => {
    const gh = ghWith({ closed: [{ number: 7, title: 'Add a security policy', closed_at: daysAgo(365), labels: [{ name: 'wontfix' }] }] });
    const matches = await findDuplicates(gh, 'o', 'r', 'Add a security policy', { includeClosedDays: 30 });
    assert.equal(matches.length, 0, 'wontfix is not the governance-declined marker, so the cooldown applies');
  });

  it('ages out an ordinary closed issue with a missing or unparseable closed_at (no false match)', async () => {
    for (const closed_at of [undefined, null, 'not-a-date']) {
      const gh = ghWith({ closed: [{ number: 7, title: 'Add a security policy', closed_at, labels: [] }] });
      const matches = await findDuplicates(gh, 'o', 'r', 'Add a security policy', { includeClosedDays: 30 });
      assert.equal(matches.length, 0, `expected no match for closed_at=${JSON.stringify(closed_at)}`);
    }
  });

  // #501: the closed scan carries the cooldown and the permanent
  // governance-declined signal, so an unreadable one must not read as "none".
  it('throws when the closed scan errors (fail closed — the caller skips the idea)', async () => {
    const gh = { paginate: async (path, opts) => {
      if (opts?.params?.state === 'closed') throw Object.assign(new Error('API error'), { status: 500 });
      return [];
    } };
    await assert.rejects(findDuplicates(gh, 'o', 'r', 'Add a security policy', { includeClosedDays: 30 }), { status: 500 });
  });

  it('throws when the open scan errors', async () => {
    const gh = { paginate: async () => { throw Object.assign(new Error('x'), { status: 200, code: 'NON_ARRAY_PAGE' }); } };
    await assert.rejects(findDuplicates(gh, 'o', 'r', 'X'), { code: 'NON_ARRAY_PAGE' });
  });

  it('merges open and closed matches and sorts by similarity', async () => {
    const gh = ghWith({
      open: [{ number: 1, title: 'Add a security policy document' }],   // partial overlap
      closed: [{ number: 2, title: 'Add a security policy', closed_at: daysAgo(5), labels: [] }], // exact
    });
    const matches = await findDuplicates(gh, 'o', 'r', 'Add a security policy', { includeClosedDays: 30 });
    assert.equal(matches.length, 2);
    assert.equal(matches[0].similarity >= matches[1].similarity, true, 'sorted most-similar first');
    assert.equal(matches[0].number, 2); // exact closed match outranks the partial open one
  });
});

describe('findDuplicatePRs', () => {
  it('detects similar open PRs', async () => {
    const mockGh = {
      paginate: async () => [
        { number: 10, title: 'Dependabot scanning pipeline', state: 'open' },
      ],
    };
    // "Dependabot scanning pipeline" vs "Dependabot scanning pipeline"
    // After stop words: {configure, dependabot, scanning, pipeline} vs {dependabot, scanning, pipeline, setup}
    // Intersection: 3, Union: 5, Jaccard: 0.6
    const matches = await findDuplicatePRs(mockGh, 'owner', 'repo', 'Dependabot scanning pipeline');
    assert.ok(matches.length > 0);
    assert.equal(matches[0].number, 10);
    assert.equal(matches[0].state, 'open');
  });

  it('detects recently closed PRs within window', async () => {
    const recentDate = new Date(Date.now() - 30 * 86400000).toISOString();
    const mockGh = {
      paginate: async (path, opts) => {
        if (opts?.params?.state === 'closed') {
          return [{ number: 11, title: 'Dependabot scanning pipeline', state: 'closed', closed_at: recentDate, labels: [] }];
        }
        return [];
      },
    };
    const matches = await findDuplicatePRs(mockGh, 'owner', 'repo', 'Dependabot scanning pipeline', { includeClosedDays: 90 });
    assert.ok(matches.length > 0);
    assert.equal(matches[0].state, 'closed');
  });

  it('ignores closed PRs outside the window', async () => {
    const oldDate = new Date(Date.now() - 180 * 86400000).toISOString();
    const mockGh = {
      paginate: async (path, opts) => {
        if (opts?.params?.state === 'closed') {
          return [{ number: 11, title: 'Dependabot scanning pipeline', state: 'closed', closed_at: oldDate, labels: [] }];
        }
        return [];
      },
    };
    const matches = await findDuplicatePRs(mockGh, 'owner', 'repo', 'Dependabot scanning pipeline', { includeClosedDays: 90 });
    assert.equal(matches.length, 0);
  });

  it('marks declined PRs with governance-declined label', async () => {
    const recentDate = new Date(Date.now() - 10 * 86400000).toISOString();
    const mockGh = {
      paginate: async (path, opts) => {
        if (opts?.params?.state === 'closed') {
          return [{ number: 12, title: 'Dependabot scanning pipeline', state: 'closed', closed_at: recentDate, labels: [{ name: 'governance-declined' }] }];
        }
        return [];
      },
    };
    const matches = await findDuplicatePRs(mockGh, 'owner', 'repo', 'Dependabot scanning pipeline', { includeClosedDays: 90 });
    assert.ok(matches.length > 0);
    assert.equal(matches[0].declined, true);
  });

  // #501: an unreadable listing is not "no duplicate PR"; the caller skips.
  it('throws on an API error rather than returning [] (fail closed)', async () => {
    const mockGh = {
      paginate: async () => { throw Object.assign(new Error('API error'), { status: 500 }); },
    };
    await assert.rejects(findDuplicatePRs(mockGh, 'owner', 'repo', 'Some title'), { status: 500 });
  });

  it('throws when only the closed scan errors', async () => {
    const mockGh = {
      paginate: async (path, opts) => {
        if (opts?.params?.state === 'closed') throw Object.assign(new Error('API error'), { status: 502 });
        return [];
      },
    };
    await assert.rejects(findDuplicatePRs(mockGh, 'owner', 'repo', 'Some title', { includeClosedDays: 90 }), { status: 502 });
  });
});

describe('propose — dry-run targetRepo surfacing (G2)', () => {
  const baseContext = (overrides) => ({
    owner: 'octo',
    repo: 'repo-butler',
    token: 'unused',
    config: { limits: { propose_live: true } },
    dryRun: true,
    ...overrides,
  });

  it('surfaces a parsed targetRepo in the dry-run created record without changing routing', async () => {
    const gh = stubGh();
    const result = await propose(baseContext({
      gh,
      ideas: [{
        title: 'Add a repository description',
        priority: 'medium',
        labels: ['governance'],
        body: '12 of 14 active repos set a description; this one does not.',
        targetRepo: 'other-repo',
      }],
    }));

    assert.equal(result.created.length, 1);
    assert.equal(result.created[0].targetRepo, 'other-repo');
    assert.equal(result.created[0].url, null); // dry-run: nothing is actually created
    // Routing is unchanged in G2: no issue POST fires, and nothing is addressed
    // to the target repo's API path — every write still targets the host.
    assert.ok(!gh.calls.some(c => c.method === 'POST' && c.path.endsWith('/issues')));
    assert.ok(!gh.calls.some(c => c.path.includes('/other-repo/')));
  });

  it('records targetRepo as null for a host-only idea in the dry-run record', async () => {
    const gh = stubGh();
    const result = await propose(baseContext({
      gh,
      ideas: [{
        title: 'A host-only idea',
        priority: 'low',
        labels: [],
        body: 'No target repo here.',
        targetRepo: null,
      }],
    }));

    assert.equal(result.created.length, 1);
    assert.equal(result.created[0].targetRepo, null);
  });
});

describe('resolveProposalDestination (G5 routing composition)', () => {
  const base = {
    findings: [{ type: 'policy-drift', repo: 'teams-for-linux' }],
    eligibleRepoNames: ['teams-for-linux'],
    owner: 'octo',
    hostRepo: 'repo-butler',
    proposeTargets: { 'teams-for-linux': true },
    proposeClasses: { 'policy-drift': true },
  };
  const idea = (over = {}) => ({ title: 'x', targetRepo: 'teams-for-linux', rationale: '13/14 repos do X.', ...over });

  it('routes cross-repo only when the gate admits AND target+class are opted in', () => {
    assert.deepEqual(resolveProposalDestination(idea(), base),
      { action: 'file', repo: 'teams-for-linux', crossRepo: true, anchorType: 'policy-drift', reason: 'cross-repo' });
  });

  it('falls back to host when the target is not on propose-targets', () => {
    assert.deepEqual(resolveProposalDestination(idea(), { ...base, proposeTargets: {} }),
      { action: 'file', repo: 'repo-butler', crossRepo: false, reason: 'not-allowlisted' });
  });

  it('falls back to host when the class is not enabled in propose-classes', () => {
    assert.deepEqual(resolveProposalDestination(idea(), { ...base, proposeClasses: {} }),
      { action: 'file', repo: 'repo-butler', crossRepo: false, reason: 'not-allowlisted' });
  });

  it('with both maps empty, every idea files on the host (byte-identical to today)', () => {
    const d = resolveProposalDestination(idea(), { ...base, proposeTargets: {}, proposeClasses: {} });
    assert.equal(d.action, 'file');
    assert.equal(d.crossRepo, false);
    assert.equal(d.repo, 'repo-butler');
  });

  it('files a no-target idea on the host', () => {
    assert.deepEqual(resolveProposalDestination(idea({ targetRepo: null }), base),
      { action: 'file', repo: 'repo-butler', crossRepo: false, reason: 'no-target' });
  });

  it('DROPS a malformed target name outright — filed nowhere, not even the host', () => {
    assert.deepEqual(resolveProposalDestination(idea({ targetRepo: 'evil/../repo' }), base),
      { action: 'drop', reason: 'invalid-target-name' });
  });

  it('enables on boolean true or the quoted string "true", but not other truthy values', () => {
    assert.equal(resolveProposalDestination(idea(), { ...base, proposeTargets: { 'teams-for-linux': 1 } }).crossRepo, false);
    assert.equal(resolveProposalDestination(idea(), { ...base, proposeTargets: { 'teams-for-linux': 'true' } }).crossRepo, true);
  });
});

describe('propose — cross-repo routing wired into the write path (G5)', () => {
  const ctx = (over) => ({
    owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: true,
    governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux' }],
    portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
    config: {
      limits: { propose_live: true },
      'propose-targets': { 'teams-for-linux': true },
      'propose-classes': { 'policy-drift': true },
    },
    ideas: [{
      title: 'Adopt the portfolio licence', priority: 'medium', labels: [],
      body: 'A nudge.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux',
    }],
    ...over,
  });

  it('records a cross-repo destination in the dry-run soak record', async () => {
    const gh = stubGh();
    const result = await propose(ctx({ gh }));
    assert.equal(result.created.length, 1);
    assert.equal(result.created[0].crossRepo, true);
    assert.equal(result.created[0].routedRepo, 'teams-for-linux');
    assert.equal(result.created[0].targetRepo, 'teams-for-linux');
  });

  it('files to the TARGET repo API path (and labels it) when not dry-run', async () => {
    const gh = stubGh();
    await propose(ctx({ gh, dryRun: false }));
    assert.ok(gh.calls.some(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues'), 'issue POSTed to target repo');
    assert.ok(gh.calls.some(c => c.path.includes('/repos/octo/teams-for-linux/labels')), 'labels ensured on target repo');
  });

  it('with empty maps, an anchored targeted idea still files on the HOST and never touches the target (byte-identical)', async () => {
    const gh = stubGh();
    const result = await propose(ctx({ gh, dryRun: false, config: { limits: { propose_live: true } } }));
    assert.ok(!gh.calls.some(c => c.path.includes('/teams-for-linux/')), 'no cross-repo API call');
    assert.ok(gh.calls.some(c => c.method === 'POST' && c.path === '/repos/octo/repo-butler/issues'), 'filed on host');
    assert.equal(result.created[0].crossRepo, false);
  });

  it('fails closed to host when governance findings / portfolio are absent from context', async () => {
    const gh = stubGh();
    const result = await propose(ctx({ gh, governanceFindings: undefined, portfolio: undefined }));
    assert.equal(result.created[0].crossRepo, false);
    assert.equal(result.created[0].routedRepo, 'repo-butler');
  });

  it('drops a malformed-target idea outright — no created entry and no issue POST anywhere', async () => {
    const gh = stubGh();
    const result = await propose(ctx({
      gh, dryRun: false,
      ideas: [{ title: 'x', priority: 'low', labels: [], body: 'b.', rationale: '13/14 repos.', targetRepo: 'evil/../repo' }],
    }));
    assert.equal(result.created.length, 0);
    assert.ok(!gh.calls.some(c => c.method === 'POST' && c.path.endsWith('/issues')), 'no issue POST anywhere');
  });

  it('builds a DETERMINISTIC cross-repo body that suppresses the LLM rationale (G9), so a #N in the rationale never reaches the target', async () => {
    const gh = stubGh();
    // Pre-G9 the LLM rationale was composed into the cross-repo body, so a #N in
    // it had to be caught by validateIssueBody({crossRepo:true}). G9 builds the
    // body from the anchoring finding alone, so the rationale — and its #42 —
    // never reaches the target at all: the stronger guarantee. The issue files,
    // and the posted body carries neither the rationale prose nor the #N.
    const result = await propose(ctx({
      gh, dryRun: false,
      ideas: [{ title: 'Adopt licence', priority: 'medium', labels: [], body: 'A nudge.', rationale: '13/14 repos declare a licence; see #42 for context.', targetRepo: 'teams-for-linux' }],
    }));
    assert.equal(result.created.length, 1);
    assert.equal(result.created[0].crossRepo, true);
    const post = gh.calls.find(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues');
    assert.ok(post, 'cross-repo issue filed on the target');
    assert.ok(!post.body.body.includes('#42'), 'rationale cross-reference not in the deterministic body');
    assert.ok(!post.body.body.includes('see #42'), 'rationale prose not in the deterministic body');
  });

  it('with empty maps, the exact host call sequence is unchanged and no other repo is touched', async () => {
    const gh = stubGh();
    await propose(ctx({
      gh, dryRun: false, config: { limits: { propose_live: true } },
      ideas: [{ title: 'Host idea', priority: 'medium', labels: [], body: 'A plain host idea.', targetRepo: null }],
    }));
    // Every API call is against the host repo; the issue is POSTed to the host.
    assert.ok(gh.calls.every(c => c.path.includes('/repos/octo/repo-butler/')), 'all calls target the host repo');
    assert.ok(gh.calls.some(c => c.method === 'POST' && c.path === '/repos/octo/repo-butler/issues'), 'issue filed on host');
  });

  it('a failed write (e.g. target with issues disabled) is isolated, not fatal to the run', async () => {
    const gh = {
      calls: [],
      request: async (path, opts) => {
        if (opts?.method === 'POST' && path.endsWith('/issues')) throw new Error('Issues are disabled for this repo');
        return {};
      },
      paginate: async () => [],
      getFileContent: async () => '# CLAUDE.md\n\nManaged by repo-butler.',
    };
    const result = await propose(ctx({ gh, dryRun: false }));
    assert.equal(result.created.length, 0);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].repo, 'teams-for-linux');
    assert.equal(result.failures[0].crossRepo, true);
  });
});

describe('propose — what the record reads', () => {
  const run = (ideas, over = {}) => propose({
    owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: true, governanceFindings: [],
    portfolio: { repos: [] }, config: { limits: { propose_live: true, max_issues_per_run: 5 } }, gh: stubGh(), ideas, ...over,
  });
  const idea = (title, body = 'Plain.') => ({ title, body, priority: 'medium', labels: [], targetRepo: null });
  const bad = { ...idea('Bad body', 'Ping @someone about it.'), targetRepo: 'app' };
  const dropped = { title: 'Bad body', targetRepo: 'app' };

  it('names every idea a safety check dropped, whichever way it returns', async () => {
    assert.deepEqual((await run([idea('Good one'), bad])).unsafe, [dropped]);
    assert.deepEqual((await run([bad])).unsafe, [dropped]);
    assert.deepEqual((await run([idea('Good one'), bad], { config: { limits: { propose_live: false } } })).unsafe, [dropped]);
    assert.deepEqual((await run([idea('Good one')])).unsafe, []);
  });

  it('says where a duplicate is, and whether it is an issue or a pull request', async () => {
    for (const [endpoint, item] of [['/issues', 'issue'], ['/pulls', 'pr']]) {
      const gh = { ...stubGh(), paginate: async path => (path.endsWith(endpoint) ? [{ number: 7, title: 'Good one', state: 'open', labels: [] }] : []) };
      const [skipped] = (await run([idea('Good one')], { gh })).skippedDuplicates;
      assert.equal(skipped.targetRepo, null);
      assert.deepEqual([skipped.repo, skipped.item, skipped.duplicate.number], ['repo-butler', item, 7]);
    }
  });
});

describe('propose — per-target volume cap (G6)', () => {
  const base = (over) => ({
    owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: true,
    governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux' }],
    portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
    config: {
      limits: { propose_live: true },
      'propose-targets': { 'teams-for-linux': true },
      'propose-classes': { 'policy-drift': true },
    },
    ideas: [
      { title: 'Adopt the portfolio licence', priority: 'high', labels: [], body: 'b1.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' },
      { title: 'Pin GitHub Actions by SHA', priority: 'medium', labels: [], body: 'b2.', rationale: '12/14 repos pin their actions.', targetRepo: 'teams-for-linux' },
    ],
    ...over,
  });

  it('caps cross-repo issues per target at the default of 1', async () => {
    const gh = stubGh();
    const result = await propose(base({ gh }));
    assert.equal(result.created.filter(c => c.crossRepo).length, 1, 'only one issue filed to the target');
    assert.equal(result.skippedCapped.length, 1);
    assert.equal(result.skippedCapped[0].repo, 'teams-for-linux');
  });

  it('honours a higher max_issues_per_target', async () => {
    const gh = stubGh();
    const result = await propose(base({ gh, config: {
      limits: { propose_live: true, max_issues_per_target: 2 },
      'propose-targets': { 'teams-for-linux': true },
      'propose-classes': { 'policy-drift': true },
    } }));
    assert.equal(result.created.filter(c => c.crossRepo).length, 2);
    assert.equal(result.skippedCapped.length, 0);
  });

  it('does not apply the per-target cap to the host (host stays bounded only by per-run)', async () => {
    const gh = stubGh();
    // Three host ideas; default max_issues_per_target is 1 but the host is exempt,
    // so all three still file (bounded only by max_issues_per_run = 3).
    const result = await propose(base({
      gh,
      ideas: [
        { title: 'Host one', priority: 'high', labels: [], body: 'b1.', targetRepo: null },
        { title: 'Host two', priority: 'medium', labels: [], body: 'b2.', targetRepo: null },
        { title: 'Host three', priority: 'low', labels: [], body: 'b3.', targetRepo: null },
      ],
    }));
    assert.equal(result.created.length, 3);
    assert.equal(result.skippedCapped.length, 0);
  });

  it('gives each distinct cross-repo target its own independent quota', async () => {
    const gh = stubGh();
    const result = await propose({
      gh,
      owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: true,
      governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux' }, { type: 'policy-drift', repo: 'bonnie-wee-plot' }],
      portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }, { name: 'bonnie-wee-plot', archived: false, fork: false }] },
      config: {
        limits: { propose_live: true },
        'propose-targets': { 'teams-for-linux': true, 'bonnie-wee-plot': true },
        'propose-classes': { 'policy-drift': true },
      },
      ideas: [
        { title: 'Licence for A', priority: 'high', labels: [], body: 'b.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' },
        { title: 'Licence for B', priority: 'medium', labels: [], body: 'b.', rationale: '12/14 repos declare a licence.', targetRepo: 'bonnie-wee-plot' },
      ],
    });
    const cross = result.created.filter(c => c.crossRepo);
    assert.equal(cross.length, 2, 'one per target — the cap is per-target, not global');
    assert.deepEqual(cross.map(c => c.routedRepo).sort(), ['bonnie-wee-plot', 'teams-for-linux']);
    assert.equal(result.skippedCapped.length, 0);
  });

  it('treats max_issues_per_target: 0 as a kill switch — no cross-repo issue files', async () => {
    const gh = stubGh();
    const result = await propose(base({ gh, config: {
      limits: { propose_live: true, max_issues_per_target: 0 },
      'propose-targets': { 'teams-for-linux': true },
      'propose-classes': { 'policy-drift': true },
    } }));
    assert.equal(result.created.filter(c => c.crossRepo).length, 0);
    assert.equal(result.skippedCapped.length, 2); // both base() ideas target teams-for-linux
  });

  it('caps the live (non-dry-run) write path at the target as well', async () => {
    const gh = stubGh();
    await propose(base({ gh, dryRun: false }));
    const posts = gh.calls.filter(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues');
    assert.equal(posts.length, 1, 'cap 1: only one POST to the target despite two eligible ideas');
  });

  it('fails safe to the default cap when max_issues_per_target is non-numeric (does not silently disable)', async () => {
    const gh = stubGh();
    // A YAML typo like `max_issues_per_target: two` must NOT disable the cap —
    // it falls back to the default of 1, so only one of the two ideas files.
    const result = await propose(base({ gh, config: {
      limits: { propose_live: true, max_issues_per_target: 'two' },
      'propose-targets': { 'teams-for-linux': true },
      'propose-classes': { 'policy-drift': true },
    } }));
    assert.equal(result.created.filter(c => c.crossRepo).length, 1);
    assert.equal(result.skippedCapped.length, 1);
  });

  it('does not re-file a cross-repo nudge that was previously governance-declined (closed long ago)', async () => {
    const old = new Date(Date.now() - 200 * 86400000).toISOString();
    const gh = {
      calls: [],
      request: async (path, opts) => { gh.calls.push({ path, method: opts?.method }); return {}; },
      paginate: async (path, opts) => {
        // A long-closed, governance-declined issue on the target whose title
        // matches the first idea — must permanently suppress re-filing (G7).
        if (path.includes('/issues') && opts?.params?.state === 'closed') {
          return [{ number: 8, title: 'Adopt the portfolio licence', closed_at: old, labels: [{ name: 'governance-declined' }] }];
        }
        return [];
      },
      getFileContent: async () => '# CLAUDE.md\n\nManaged by repo-butler.',
    };
    const result = await propose(base({
      gh, dryRun: false,
      ideas: [{ title: 'Adopt the portfolio licence', priority: 'high', labels: [], body: 'b.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' }],
    }));
    assert.equal(result.created.length, 0);
    assert.ok(!gh.calls.some(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues'), 'declined nudge not re-filed');
  });

  it('a duplicate-skipped idea does not consume the target quota', async () => {
    // The first idea matches an existing issue (a dup) and is skipped WITHOUT
    // consuming teams-for-linux's quota, so the second idea still files.
    const gh = {
      calls: [],
      request: async (path, opts) => { gh.calls.push({ path, method: opts?.method }); return {}; },
      paginate: async (path) => {
        gh.calls.push({ path });
        if (path.includes('/issues')) return [{ number: 9, title: 'Adopt the portfolio licence' }];
        return [];
      },
      getFileContent: async () => '# CLAUDE.md\n\nManaged by repo-butler.',
    };
    const result = await propose(base({ gh }));
    const cross = result.created.filter(c => c.crossRepo);
    assert.equal(cross.length, 1);
    assert.equal(cross[0].title, 'Pin GitHub Actions by SHA', 'the second idea fills the quota the dup did not consume');
  });
});

describe('buildCrossRepoIssueBody (G9 deterministic body)', () => {
  it('composes a standards-gap body from the finding statistic alone', () => {
    const finding = { type: 'standards-gap', tool: 'dependabot-auto-merge', compliant: ['a', 'b', 'c'], nonCompliant: ['target'], adoptionRate: 0.75 };
    const body = buildCrossRepoIssueBody(finding, { trackingUrl: 'https://github.com/IsmaelMartinez/repo-butler/issues/5' });
    assert.ok(body.includes('3 of 4'), 'adoption fraction from the finding');
    assert.ok(body.includes('75% adoption'));
    assert.ok(body.includes('dependabot-auto-merge'));
    assert.ok(body.includes('https://github.com/IsmaelMartinez/repo-butler/issues/5'), 'bare-URL back-link present');
  });

  it('composes a policy-drift body with the expected/actual comparison', () => {
    const body = buildCrossRepoIssueBody({ type: 'policy-drift', category: 'ci-reliability', expected: '95%', actual: '70%' }, {});
    assert.ok(body.includes('ci-reliability'));
    assert.ok(body.includes('70%') && body.includes('95%'));
  });

  it('composes a tier-uplift body listing the named failing checks', () => {
    const body = buildCrossRepoIssueBody({ type: 'tier-uplift', currentTier: 'silver', targetTier: 'gold', failingChecks: [{ name: 'Code scanning' }, { name: 'Secret scanning' }] }, {});
    assert.ok(body.includes('silver') && body.includes('gold'));
    assert.ok(body.includes('Code scanning') && body.includes('Secret scanning'));
    assert.ok(body.includes('2 check'));
  });

  it('omits the back-link line when no tracking URL is supplied (dry-run)', () => {
    const body = buildCrossRepoIssueBody({ type: 'policy-drift', category: 'license', expected: 'MIT', actual: 'None' }, { trackingUrl: null });
    assert.ok(!body.includes('Tracked in the repo-butler portfolio backlog'));
  });

  it('never carries a cross-reference autolink — passes validateIssueBody({crossRepo:true})', () => {
    const findings = [
      { type: 'standards-gap', tool: 't', compliant: ['a'], nonCompliant: ['b'], adoptionRate: 0.5 },
      { type: 'policy-drift', category: 'license', expected: 'MIT', actual: 'GPL-3.0' },
      { type: 'tier-uplift', currentTier: 'bronze', targetTier: 'silver', failingChecks: [{ name: 'CI' }] },
    ];
    for (const finding of findings) {
      const body = buildCrossRepoIssueBody(finding, { trackingUrl: 'https://github.com/IsmaelMartinez/repo-butler/issues/5' });
      assert.ok(validateIssueBody(body, { crossRepo: true }).valid, `clean cross-repo body for ${finding.type}`);
    }
  });

  it('falls back to a safe portfolio-grounded line for an unknown anchor type', () => {
    const body = buildCrossRepoIssueBody({ type: 'dependabot-stale' }, {});
    assert.ok(body.includes('portfolio-wide governance comparison'));
    assert.ok(validateIssueBody(body, { crossRepo: true }).valid);
  });
});

describe('ensureTrackingIssue (G9 host umbrella)', () => {
  const hostGh = (issues, posts) => ({
    paginate: async () => issues,
    request: async (path, opts) => { posts.push({ path, body: opts?.body }); return { html_url: 'https://github.com/octo/repo-butler/issues/99' }; },
  });

  it('returns null in dry-run and performs no write', async () => {
    const posts = [];
    const url = await ensureTrackingIssue(hostGh([], posts), 'octo', 'repo-butler', ['l'], { dryRun: true });
    assert.equal(url, null);
    assert.equal(posts.length, 0);
  });

  it('reuses an existing umbrella issue matched by its stable title', async () => {
    const posts = [];
    const existing = [{ number: 7, title: 'Portfolio nudges — cross-repo proposal tracker', html_url: 'https://github.com/octo/repo-butler/issues/7' }];
    const url = await ensureTrackingIssue(hostGh(existing, posts), 'octo', 'repo-butler', ['l'], { dryRun: false });
    assert.equal(url, 'https://github.com/octo/repo-butler/issues/7');
    assert.equal(posts.length, 0, 'no new umbrella created when one already exists');
  });

  it('creates the umbrella when none exists and returns its URL', async () => {
    const posts = [];
    const url = await ensureTrackingIssue(hostGh([], posts), 'octo', 'repo-butler', ['l'], { dryRun: false });
    assert.equal(url, 'https://github.com/octo/repo-butler/issues/99');
    assert.equal(posts.length, 1);
    assert.ok(posts[0].body.title.includes('Portfolio nudges'));
  });

  it('returns null on any API error rather than blocking the nudge', async () => {
    const gh = { paginate: async () => { throw new Error('boom'); }, request: async () => ({}) };
    assert.equal(await ensureTrackingIssue(gh, 'octo', 'repo-butler', ['l'], { dryRun: false }), null);
  });
});

describe('propose — onboarding precondition (G9)', () => {
  const ctx = (over) => ({
    owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: true,
    governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux', category: 'license', expected: 'MIT', actual: 'None' }],
    portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
    config: { limits: { propose_live: true }, 'propose-targets': { 'teams-for-linux': true }, 'propose-classes': { 'policy-drift': true } },
    ideas: [{ title: 'Adopt the portfolio licence', priority: 'medium', labels: [], body: 'b.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' }],
    ...over,
  });

  it('routes to the target when it carries the onboarding marker', async () => {
    const result = await propose(ctx({ gh: stubGh() }));
    assert.equal(result.created[0].crossRepo, true);
    assert.equal(result.created[0].routedRepo, 'teams-for-linux');
  });

  it('falls back to the host when the target is NOT onboarded (no marker)', async () => {
    const gh = stubGh();
    gh.getFileContent = async () => '# CLAUDE.md\n\nno marker here';
    const result = await propose(ctx({ gh }));
    assert.equal(result.created[0].crossRepo, false);
    assert.equal(result.created[0].routedRepo, 'repo-butler');
    assert.equal(result.created[0].routeReason, 'target-not-onboarded');
  });

  it('falls back to the host when CLAUDE.md is missing (getFileContent null)', async () => {
    const gh = stubGh();
    gh.getFileContent = async () => null;
    const result = await propose(ctx({ gh }));
    assert.equal(result.created[0].crossRepo, false);
  });

  it('fails closed to the host when the onboarding read throws', async () => {
    const gh = stubGh();
    gh.getFileContent = async () => { throw new Error('403'); };
    const result = await propose(ctx({ gh }));
    assert.equal(result.created[0].crossRepo, false);
    assert.equal(result.created[0].routedRepo, 'repo-butler');
  });

  it('performs NO onboarding read when the allow-lists are empty (byte-identical)', async () => {
    let reads = 0;
    const gh = stubGh();
    gh.getFileContent = async () => { reads++; return '# CLAUDE.md\n\nrepo-butler'; };
    // Empty maps → the targeted idea never routes cross-repo, so the onboarding
    // precondition (a read) must not fire at all.
    await propose(ctx({ gh, config: { limits: { propose_live: true } } }));
    assert.equal(reads, 0, 'no onboarding read when nothing routes cross-repo');
  });

  it('checks each distinct target only once per run (cached)', async () => {
    let reads = 0;
    const gh = stubGh();
    gh.getFileContent = async () => { reads++; return '# CLAUDE.md\n\nrepo-butler'; };
    await propose(ctx({
      gh,
      config: { limits: { propose_live: true, max_issues_per_target: 5 }, 'propose-targets': { 'teams-for-linux': true }, 'propose-classes': { 'policy-drift': true } },
      ideas: [
        { title: 'Adopt the portfolio licence', priority: 'high', labels: [], body: 'b.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' },
        { title: 'Pin GitHub Actions by SHA', priority: 'medium', labels: [], body: 'b.', rationale: '12/14 repos pin actions.', targetRepo: 'teams-for-linux' },
      ],
    }));
    assert.equal(reads, 1, 'onboarding read cached per target across ideas');
  });
});

describe('propose — portfolio-nudge label & host tracking issue (G9)', () => {
  const ctx = (over) => ({
    owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: false,
    governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux', category: 'license', expected: 'MIT', actual: 'None' }],
    portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
    config: { limits: { propose_live: true }, 'propose-targets': { 'teams-for-linux': true }, 'propose-classes': { 'policy-drift': true } },
    ideas: [{ title: 'Adopt the portfolio licence', priority: 'medium', labels: [], body: 'b.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' }],
    ...over,
  });

  it('adds the portfolio-nudge label to a cross-repo issue and ensures it on the target', async () => {
    const gh = stubGh();
    const result = await propose(ctx({ gh }));
    assert.ok(result.created[0].labels.includes('portfolio-nudge'), 'soak record carries the nudge label');
    assert.ok(gh.calls.some(c => c.path === '/repos/octo/teams-for-linux/labels/portfolio-nudge'), 'nudge label ensured on the target');
    const post = gh.calls.find(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues');
    assert.ok(post.body.labels.includes('portfolio-nudge'), 'filed issue carries the nudge label');
  });

  it('never adds the portfolio-nudge label to a host issue', async () => {
    const gh = stubGh();
    // Empty maps → the targeted idea falls back to the host backlog.
    const result = await propose(ctx({ gh, config: { limits: { propose_live: true } } }));
    assert.equal(result.created[0].crossRepo, false);
    assert.ok(!result.created[0].labels.includes('portfolio-nudge'));
    assert.ok(!gh.calls.some(c => c.path.includes('portfolio-nudge')), 'nudge label never touched on the host');
  });

  it('files a single host-side umbrella tracking issue when a cross-repo issue is filed', async () => {
    const gh = stubGh();
    await propose(ctx({ gh }));
    const umbrella = gh.calls.find(c => c.method === 'POST' && c.path === '/repos/octo/repo-butler/issues' && c.body?.title?.includes('Portfolio nudges'));
    assert.ok(umbrella, 'host-side umbrella tracking issue created');
  });

  it('reuses an existing umbrella and back-links the cross-repo body to it via a bare URL', async () => {
    const gh = stubGh();
    gh.paginate = async (path, opts) => {
      gh.calls.push({ path, method: 'GET' });
      if (path === '/repos/octo/repo-butler/issues' && opts?.params?.state === 'open') {
        return [{ number: 7, title: 'Portfolio nudges — cross-repo proposal tracker', html_url: 'https://github.com/octo/repo-butler/issues/7' }];
      }
      return [];
    };
    await propose(ctx({ gh }));
    assert.ok(!gh.calls.some(c => c.method === 'POST' && c.path === '/repos/octo/repo-butler/issues' && c.body?.title?.includes('Portfolio nudges')), 'existing umbrella reused, not recreated');
    const post = gh.calls.find(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues');
    assert.ok(post.body.body.includes('https://github.com/octo/repo-butler/issues/7'), 'bare-URL back-link to the reused umbrella');
  });

  it('creates no tracking issue in dry-run (no writes at all)', async () => {
    const gh = stubGh();
    await propose(ctx({ gh, dryRun: true }));
    assert.ok(!gh.calls.some(c => c.method === 'POST'), 'dry-run performs no writes, including the tracker');
  });
});

describe('propose — cross-repo title gate & anchor coverage (G9 review hardening)', () => {
  const base = (over) => ({
    owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: false,
    config: { limits: { propose_live: true }, 'propose-targets': { 'teams-for-linux': true } },
    ...over,
  });

  it('drives a standards-gap anchor (matched via nonCompliant) through the live path and posts the statistic in the body', async () => {
    const gh = stubGh();
    const result = await propose(base({
      gh,
      governanceFindings: [{ type: 'standards-gap', tool: 'dependabot-auto-merge', compliant: ['a', 'b', 'c'], nonCompliant: ['teams-for-linux'], adoptionRate: 0.75 }],
      portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
      config: { limits: { propose_live: true }, 'propose-targets': { 'teams-for-linux': true }, 'propose-classes': { 'standards-gap': true } },
      ideas: [{ title: 'Adopt dependabot auto-merge', priority: 'high', labels: [], body: 'b.', rationale: '3 of 4 repos adopt this.', targetRepo: 'teams-for-linux' }],
    }));
    assert.equal(result.created[0].crossRepo, true);
    const post = gh.calls.find(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues');
    assert.ok(post.body.body.includes('3 of 4'), 'live standards-gap body carries the adoption fraction');
    assert.ok(post.body.body.includes('75% adoption') && post.body.body.includes('dependabot-auto-merge'));
  });

  it('drives a tier-uplift anchor through the live path and posts the tiers and named checks', async () => {
    const gh = stubGh();
    const result = await propose(base({
      gh,
      governanceFindings: [{ type: 'tier-uplift', repo: 'teams-for-linux', currentTier: 'silver', targetTier: 'gold', failingChecks: [{ name: 'Code scanning' }] }],
      portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
      config: { limits: { propose_live: true }, 'propose-targets': { 'teams-for-linux': true }, 'propose-classes': { 'tier-uplift': true } },
      ideas: [{ title: 'Reach the gold tier', priority: 'high', labels: [], body: 'b.', rationale: '12 of 14 repos are gold.', targetRepo: 'teams-for-linux' }],
    }));
    assert.equal(result.created[0].crossRepo, true);
    const post = gh.calls.find(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues');
    assert.ok(post.body.body.includes('silver') && post.body.body.includes('gold') && post.body.body.includes('Code scanning'));
  });

  it('skips a cross-repo idea whose TITLE carries a #N / @mention / per-repo-code claim (gate, not just the body)', async () => {
    const gh = stubGh();
    const result = await propose(base({
      gh,
      governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux', category: 'license', expected: 'MIT', actual: 'None' }],
      portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
      config: { limits: { propose_live: true }, 'propose-targets': { 'teams-for-linux': true }, 'propose-classes': { 'policy-drift': true } },
      // Rationale is clean (admits at the gate), but the title makes a per-repo code
      // claim AND a bare #N cross-ref — both must be caught by the cross-repo title gate.
      ideas: [{ title: 'Fix the flaky test #42', priority: 'high', labels: [], body: 'b.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' }],
    }));
    assert.equal(result.created.length, 0, 'idea with a tainted cross-repo title is skipped');
    assert.ok(!gh.calls.some(c => c.method === 'POST' && c.path === '/repos/octo/teams-for-linux/issues'), 'no issue filed on the target');
  });

  it('a mixed host+cross-repo run labels only the target with portfolio-nudge, never the host', async () => {
    const gh = stubGh();
    const result = await propose(base({
      gh,
      governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux', category: 'license', expected: 'MIT', actual: 'None' }],
      portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
      config: { limits: { propose_live: true, max_issues_per_target: 5 }, 'propose-targets': { 'teams-for-linux': true }, 'propose-classes': { 'policy-drift': true } },
      ideas: [
        { title: 'A plain host idea', priority: 'high', labels: [], body: 'host.', targetRepo: null },
        { title: 'Align the portfolio licence', priority: 'medium', labels: [], body: 'x.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' },
      ],
    }));
    const host = result.created.find(c => !c.crossRepo);
    const cross = result.created.find(c => c.crossRepo);
    assert.ok(host && cross, 'both a host and a cross-repo issue filed in one run');
    assert.ok(!host.labels.includes('portfolio-nudge'), 'host issue not nudge-labelled');
    assert.ok(cross.labels.includes('portfolio-nudge'), 'cross-repo issue nudge-labelled');
    assert.ok(!gh.calls.some(c => c.path.includes('/repos/octo/repo-butler/') && c.path.includes('portfolio-nudge')), 'nudge label never ensured on the host repo');
  });

  it('a non-onboarded target downgrades every idea to the host and the per-target cap never fires', async () => {
    const gh = stubGh();
    gh.getFileContent = async () => '# CLAUDE.md\n\nno marker'; // target not onboarded
    const result = await propose(base({
      gh, dryRun: true,
      governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux', category: 'license', expected: 'MIT', actual: 'None' }],
      portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
      config: { limits: { propose_live: true }, 'propose-targets': { 'teams-for-linux': true }, 'propose-classes': { 'policy-drift': true } }, // default max_issues_per_target: 1
      ideas: [
        { title: 'Licence one', priority: 'high', labels: [], body: 'b.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux' },
        { title: 'Pin actions by SHA', priority: 'medium', labels: [], body: 'b.', rationale: '12/14 repos pin actions.', targetRepo: 'teams-for-linux' },
      ],
    }));
    assert.equal(result.created.length, 2, 'both ideas file on the host (downgraded), not capped');
    assert.ok(result.created.every(c => !c.crossRepo && c.routedRepo === 'repo-butler'));
    assert.equal(result.skippedCapped.length, 0, 'the cross-repo per-target cap never fires for downgraded ideas');
  });
});

describe('propose soak ledger persistence (G10)', () => {
  const memStore = () => {
    const persisted = {};
    return {
      persisted,
      readJSON: async (path) => persisted[path] ?? null,
      writeJSON: async (path, value) => { persisted[path] = value; },
    };
  };
  const PATH = 'snapshots/propose-soak.json';
  const result = (over = {}) => ({
    created: [{
      title: 'Adopt the portfolio licence', labels: ['roadmap-proposal'],
      targetRepo: 'teams-for-linux', routedRepo: 'repo-butler',
      crossRepo: false, routeReason: 'not-allowlisted', url: null,
    }],
    dropped: 2,
    skippedDuplicates: [{ title: 'dup' }],
    skippedCapped: [],
    failures: [],
    ...over,
  });

  it('appends a routing entry with the target/routed/reason fields', async () => {
    const store = memStore();
    await appendSoakEntry(store, result(), { dryRun: true });
    const log = store.persisted[PATH];
    assert.equal(log.length, 1);
    const entry = log[0];
    assert.equal(entry.dry_run, true);
    assert.ok(entry.at, 'entry is timestamped');
    assert.deepEqual(entry.created, [{
      title: 'Adopt the portfolio licence',
      target_repo: 'teams-for-linux',
      routed_repo: 'repo-butler',
      cross_repo: false,
      route_reason: 'not-allowlisted',
      number: null,
    }]);
    assert.equal(entry.dropped, 2);
    assert.equal(entry.skipped_duplicates, 1);
    assert.equal(entry.skipped_capped, 0);
    assert.equal(entry.failures, 0);
    assert.ok(!('propose_live_held' in entry), 'flag absent unless the live gate held the run');
  });

  it('appends to an existing log and caps it at 26 entries', async () => {
    const store = memStore();
    store.persisted[PATH] = Array.from({ length: 26 }, (_, i) => ({ at: `t${i}`, created: [] }));
    await appendSoakEntry(store, result(), { dryRun: true });
    const log = store.persisted[PATH];
    assert.equal(log.length, 26, 'log stays capped');
    assert.equal(log[0].at, 't1', 'oldest entry pruned');
    assert.equal(log[25].created[0].title, 'Adopt the portfolio licence', 'newest entry is last');
  });

  it('recovers from a corrupted (non-array) persisted log', async () => {
    const store = memStore();
    store.persisted[PATH] = { not: 'an array' };
    await appendSoakEntry(store, result(), { dryRun: true });
    assert.equal(store.persisted[PATH].length, 1);
  });

  it('records the propose_live_held flag when the live gate held a non-dry run', async () => {
    const store = memStore();
    await appendSoakEntry(store, { created: [], dropped: 3, propose_live_held: true }, { dryRun: false });
    const entry = store.persisted[PATH][0];
    assert.equal(entry.propose_live_held, true);
    assert.equal(entry.dry_run, false);
    assert.deepEqual(entry.created, []);
  });

  it('skips a null result (no ideas) and a store without the JSON helpers', async () => {
    const store = memStore();
    await appendSoakEntry(store, null, { dryRun: true });
    assert.ok(!(PATH in store.persisted), 'null result writes nothing');
    // Must not throw without a store.
    await appendSoakEntry(null, result(), { dryRun: true });
    await appendSoakEntry({}, result(), { dryRun: true });
  });

  it('a ledger write failure warns but never throws out of the phase', async () => {
    const store = {
      readJSON: async () => null,
      writeJSON: async () => { throw new Error('ref update conflict'); },
    };
    await appendSoakEntry(store, result(), { dryRun: true }); // must not throw
  });

  it('runPropose persists the ledger entry from the real propose result', async () => {
    const store = memStore();
    const gh = stubGh();
    const context = {
      owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: true, gh, store,
      config: { limits: { propose_live: true } },
      ideas: [{ title: 'A host idea', priority: 'low', labels: [], body: 'Body.' }],
    };
    const res = await runPropose(context);
    assert.equal(res.created.length, 1);
    const log = store.persisted[PATH];
    assert.equal(log.length, 1);
    assert.equal(log[0].created[0].routed_repo, 'repo-butler');
    assert.equal(log[0].dry_run, true);
  });
});

// Issue #423: one `require_approval` key used to mean "apply may run" in the
// apply lane and "hold in dry-run" in PROPOSE, so the documented G10 flip
// (false, to file issues) would have halted every apply action. Each lane now
// reads its own key, and each key must move only its own lane.
describe('apply_enabled and propose_live each drive only their own lane (#423)', () => {
  const idea = { title: 'A host idea', priority: 'low', labels: [], body: 'Body.' };
  const liveRun = async (config) => {
    const gh = stubGh();
    const result = await propose({ owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: false, gh, config, ideas: [idea] });
    return { result, filed: gh.calls.some(c => c.method === 'POST' && c.path === '/repos/octo/repo-butler/issues') };
  };
  const quietly = (fn) => {
    const orig = console.error;
    console.error = () => {};
    try { return fn(); } finally { console.error = orig; }
  };

  for (const applyEnabled of [true, false]) {
    for (const proposeLive of [true, false]) {
      it(`apply_enabled ${applyEnabled} + propose_live ${proposeLive}: apply ${applyEnabled ? 'runs' : 'refuses'}, PROPOSE ${proposeLive ? 'files' : 'holds'}`, async () => {
        const config = { limits: { apply_enabled: applyEnabled, propose_live: proposeLive } };
        assert.equal(quietly(() => applyEnabledGate(config, 'apply')), applyEnabled);
        const { result, filed } = await liveRun(config);
        assert.equal(filed, proposeLive);
        assert.equal(result.propose_live_held === true, !proposeLive);
      });
    }
  }

  // Fail closed toward dry-run: only the boolean true files. A quoted "true"
  // is what the hand-rolled YAML parser hands back for `propose_live: "true"`.
  const notTrue = [['absent', {}], ['"true"', { propose_live: 'true' }], ['yes', { propose_live: 'yes' }], ['1', { propose_live: 1 }], ['null', { propose_live: null }]];
  for (const [label, limits] of notTrue) {
    it(`PROPOSE holds a non-dry run when propose_live is ${label}`, async () => {
      const { result, filed } = await liveRun({ limits });
      assert.equal(filed, false);
      assert.deepEqual(result, { created: [], dropped: 1, propose_live_held: true });
    });
  }

  it('PROPOSE holds when the config has no limits section at all', async () => {
    const { result, filed } = await liveRun({});
    assert.equal(filed, false);
    assert.equal(result.propose_live_held, true);
  });

  it('quoted YAML values load as strings and leave both lanes closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'propose-live-'));
    try {
      const path = join(dir, 'roadmap.yml');
      writeFileSync(path, 'limits:\n  apply_enabled: "true"\n  propose_live: "true"\n');
      const config = loadConfigSync(path);
      assert.equal(config.limits.apply_enabled, 'true');
      assert.equal(config.limits.propose_live, 'true');
      assert.equal(quietly(() => applyEnabledGate(config, 'apply')), false);
      assert.equal((await liveRun(config)).filed, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const legacy of ['false', 'true']) {
    it(`a config still carrying require_approval: ${legacy} refuses apply and holds PROPOSE`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'propose-legacy-'));
      try {
        const path = join(dir, 'roadmap.yml');
        writeFileSync(path, `limits:\n  require_approval: ${legacy}\n`);
        const config = loadConfigSync(path);
        assert.equal(quietly(() => applyEnabledGate(config, 'apply')), false);
        const { result, filed } = await liveRun(config);
        assert.equal(filed, false);
        assert.equal(result.propose_live_held, true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("this repository's roadmap.yml keeps apply running and PROPOSE in dry-run", async () => {
    const config = loadConfigSync(join(import.meta.dirname, '..', '.github', 'roadmap.yml'));
    assert.equal(config.limits.apply_enabled, true);
    assert.equal(config.limits.propose_live, false);
    assert.equal(applyEnabledGate(config, 'apply'), true);
    assert.equal((await liveRun(config)).filed, false);
  });
});

// #501: the duplicate checks fail CLOSED. Before, both caught every read error
// and returned [], which propose() read as "no duplicate" and filed the issue —
// and once paginate() threw on a malformed page instead of returning page 1,
// that became the outcome of every malformed page, cross-repo nudges included.
describe('propose — unreadable duplicate check skips the idea (#501)', () => {
  const ctx = (over) => ({
    owner: 'octo', repo: 'repo-butler', token: 'unused', dryRun: false,
    governanceFindings: [{ type: 'policy-drift', repo: 'teams-for-linux' }],
    portfolio: { repos: [{ name: 'teams-for-linux', archived: false, fork: false }] },
    config: {
      limits: { propose_live: true },
      'propose-targets': { 'teams-for-linux': true },
      'propose-classes': { 'policy-drift': true },
    },
    ideas: [{
      title: 'Adopt the portfolio licence', priority: 'medium', labels: [],
      body: 'A nudge.', rationale: '13/14 repos declare a licence.', targetRepo: 'teams-for-linux',
    }],
    ...over,
  });
  const quiet = async (fn) => {
    const lines = [];
    const [ol, ow, oe] = [console.log, console.warn, console.error];
    console.log = (...a) => { lines.push(a.join(' ')); };
    console.warn = () => {}; console.error = () => {};
    try { return { value: await fn(), lines }; } finally { console.log = ol; console.warn = ow; console.error = oe; }
  };
  const issuePosts = gh => gh.calls.filter(c => c.method === 'POST' && c.path.endsWith('/issues'));

  for (const [label, failing] of [
    ['open issues', (path, opts) => path.endsWith('/issues') && opts?.params?.state === 'open'],
    ['closed issues', (path, opts) => path.endsWith('/issues') && opts?.params?.state === 'closed'],
    ['open PRs', (path, opts) => path.endsWith('/pulls') && opts?.params?.state === 'open'],
    ['closed PRs', (path, opts) => path.endsWith('/pulls') && opts?.params?.state === 'closed'],
  ]) {
    it(`an unreadable ${label} listing files no issue, cross-repo or host`, async () => {
      const gh = stubGh();
      gh.paginate = async (path, opts) => {
        gh.calls.push({ path, method: 'GET' });
        if (failing(path, opts)) throw Object.assign(new Error('GitHub API GET x: 500 ZZBODYZZ'), { status: 500 });
        return [];
      };
      const { value: result, lines } = await quiet(() => propose(ctx({ gh })));
      assert.equal(result.created.length, 0);
      assert.deepEqual(issuePosts(gh), [], 'no issue POST anywhere');
      assert.deepEqual(result.skippedUnreadable, [{ title: 'Adopt the portfolio licence', repo: 'teams-for-linux', status: 500 }]);
      assert.ok(lines.some(l => l.includes('duplicate check unreadable') && l.includes('status 500')), lines.join('\n'));
      assert.ok(!lines.some(l => l.includes('ZZBODYZZ')), 'status only, never the error body');
    });
  }

  it('control: the same setup with readable listings does file the issue', async () => {
    const gh = stubGh();
    const { value: result } = await quiet(() => propose(ctx({ gh })));
    assert.equal(result.created.length, 1);
    assert.ok(issuePosts(gh).some(c => c.path === '/repos/octo/teams-for-linux/issues'), 'the nudge is filed on the target');
    assert.deepEqual(result.skippedUnreadable, []);
  });

  it('one unreadable idea does not stop the next from filing', async () => {
    const gh = stubGh();
    let n = 0;
    gh.paginate = async (path) => {
      gh.calls.push({ path, method: 'GET' });
      if (n++ === 0) throw Object.assign(new Error('x'), { status: 502 });
      return [];
    };
    const { value: result } = await quiet(() => propose(ctx({
      gh,
      config: { limits: { propose_live: true } },
      ideas: [
        { title: 'First host idea', priority: 'high', labels: [], body: 'b1.', targetRepo: null },
        { title: 'Second unrelated thing', priority: 'medium', labels: [], body: 'b2.', targetRepo: null },
      ],
    })));
    assert.equal(result.skippedUnreadable.length, 1);
    assert.equal(result.created.length, 1);
  });

  it('behind the real client: a malformed issues page (paginate throws NON_ARRAY_PAGE) files nothing', async () => {
    const originalFetch = globalThis.fetch;
    const posts = [];
    globalThis.fetch = async (url, init) => {
      const u = new URL(url);
      const ok = body => ({ ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });
      if ((init?.method || 'GET') === 'POST') { posts.push(u.pathname); return ok({ number: 1, html_url: 'https://github.com/octo/x/issues/1', title: 't' }); }
      if (u.pathname.endsWith('/issues')) return ok({ message: 'not a list' });
      if (u.pathname.includes('/contents/')) return ok({ content: Buffer.from('Managed by repo-butler.').toString('base64') });
      return ok([]);
    };
    try {
      const { value: result } = await quiet(() => propose(ctx({ gh: undefined, token: 'tok' })));
      assert.equal(result.created.length, 0);
      assert.ok(!posts.some(p => p.endsWith('/issues')), posts.join(','));
      assert.equal(result.skippedUnreadable[0]?.status, 200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
