import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyItem, detectOwnerMoves, ownerMoveConfig, ownerMovePriority, workerFor } from './owner-move.js';
import { attachRemediationPlans } from './governance.js';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const ago = d => new Date(NOW - d * 86_400_000).toISOString();
const OWNER = 'IsmaelMartinez';
const cfg = ownerMoveConfig({ 'owner-move': { ignore_actors: 'stale-commenter' } });
const user = login => ({ login, type: login.endsWith('[bot]') ? 'Bot' : 'User' });
const comment = (login, d, body = 'x') => ({ user: user(login), created_at: ago(d), body });
const review = (login, d, state, commit) => ({ user: user(login), submitted_at: ago(d), state, commit_id: commit });
const issue = (over = {}) => ({ number: 1, user: user('reporter'), created_at: ago(10), updated_at: ago(1), labels: [], comments: 0, ...over });
const prItem = (over = {}) => issue({ pull_request: {}, user: user('contributor'), ...over });
const pr = (sha = 'head', over = {}) => ({ number: 1, head: { sha }, draft: false, updated_at: ago(1), ...over });

const run = ({ item, prRec = null, comments = [], reviews = [], approvalShas = new Set() }) =>
  classifyItem({ item, pr: prRec, comments, reviews, owner: OWNER, approvalShas, cfg, now: NOW });

describe('classifyItem: whose move', () => {
  it('no-response: someone else opened it, the owner never answered, past grace', () => {
    assert.deepEqual(run({ item: issue() }), { ownerMove: { reason: 'no-response', since: ago(10) } });
    assert.equal(run({ item: issue({ created_at: ago(1) }) }), null, 'inside the grace period');
    // Another user's +1 does not make it anyone's but the owner's.
    assert.equal(run({ item: issue(), comments: [comment('bystander', 5)] }).ownerMove.reason, 'no-response');
  });

  it('reporter-replied: the last human word is not the owner\'s, after the owner engaged', () => {
    const r = run({ item: issue(), comments: [comment(OWNER, 6), comment('reporter', 3)] });
    assert.deepEqual(r, { ownerMove: { reason: 'reporter-replied', since: ago(3) } });
  });

  it('the author\'s move when the owner spoke last', () => {
    assert.equal(run({ item: issue(), comments: [comment('reporter', 6), comment(OWNER, 3)] }), null);
  });

  it('bots and ignored actors never count as the last word', () => {
    const r = run({ item: issue(), comments: [comment(OWNER, 6), comment('reporter', 5), comment('github-actions[bot]', 1), comment('stale-commenter', 1)] });
    assert.equal(r.ownerMove.reason, 'reporter-replied');
    assert.equal(run({ item: issue({ user: user('dependabot[bot]') }) }), null, 'bot-authored items belong to other detectors');
  });

  it('the owner\'s own items show up only when someone else spoke last', () => {
    assert.equal(run({ item: issue({ user: user(OWNER) }) }), null, 'a self-filed tracking issue is never no-response');
    assert.equal(run({ item: issue({ user: user(OWNER) }), comments: [comment('helper', 2)] }).ownerMove.reason, 'reporter-replied');
  });

  it('pushed-since-review: a new head after the owner\'s latest review, timed by updated_at', () => {
    const r = run({ item: prItem(), prRec: pr('new', { updated_at: ago(2) }), reviews: [review(OWNER, 5, 'CHANGES_REQUESTED', 'old')] });
    assert.deepEqual(r, { ownerMove: { reason: 'pushed-since-review', since: ago(2) } });
  });

  it('changes requested with no push since is the author\'s move', () => {
    assert.equal(run({ item: prItem({ created_at: ago(4) }), prRec: pr('same'), reviews: [review(OWNER, 3, 'CHANGES_REQUESTED', 'same')] }), null);
  });

  it('an owner comment after the review hands the move back to the author', () => {
    assert.equal(run({ item: prItem(), prRec: pr('new'), reviews: [review(OWNER, 5, 'COMMENTED', 'old')], comments: [comment(OWNER, 1)] }), null);
  });

  it('ci-approval-needed: a contributor PR whose runs wait for approval', () => {
    const r = run({ item: prItem({ created_at: ago(1) }), prRec: pr('h'), approvalShas: new Set(['h']) });
    assert.equal(r.ownerMove.reason, 'ci-approval-needed', 'no grace: nothing runs until the owner acts');
    assert.equal(run({ item: prItem({ user: user(OWNER), created_at: ago(1) }), prRec: pr('h'), approvalShas: new Set(['h']) }), null);
  });

  it('a draft PR is the author\'s', () => {
    assert.equal(run({ item: prItem(), prRec: pr('h', { draft: true }) }), null);
  });

  it('stale-closing: an owner-move item carrying the stale label, or warned by a bot', () => {
    assert.equal(run({ item: issue({ labels: [{ name: 'stale' }] }) }).ownerMove.reason, 'stale-closing');
    const warned = run({ item: issue(), comments: [comment('stale[bot]', 1, 'This issue has been automatically marked as stale.')] });
    assert.equal(warned.ownerMove.reason, 'stale-closing');
    // A stale item that is the author's move stays out: letting it close is fine.
    assert.equal(run({ item: issue({ labels: [{ name: 'stale' }], created_at: ago(30) }), comments: [comment(OWNER, 20)] }), null);
  });

  it('a drive-by comment after the owner asked the reporter is not a reply', () => {
    assert.equal(run({ item: issue(), comments: [comment('reporter', 9), comment(OWNER, 6), comment('bystander', 2, '+1')] }), null);
    // The reporter answering is.
    assert.deepEqual(run({ item: issue(), comments: [comment(OWNER, 6), comment('bystander', 4), comment('reporter', 2)] }), { ownerMove: { reason: 'reporter-replied', since: ago(2) } });
  });

  it('approved-unmerged: an approval on the current head is the owner\'s move, never waiting on the author', () => {
    const r = run({ item: prItem({ created_at: ago(40) }), prRec: pr('h'), reviews: [review(OWNER, 20, 'APPROVED', 'h')] });
    assert.deepEqual(r, { ownerMove: { reason: 'approved-unmerged', since: ago(20) } });
    assert.equal(run({ item: prItem({ created_at: ago(3) }), prRec: pr('h'), reviews: [review(OWNER, 1, 'APPROVED', 'h')] }), null, 'inside the grace period');
    // An owner comment after the approval does not make it the author's move.
    const later = run({ item: prItem({ created_at: ago(40) }), prRec: pr('h'), reviews: [review(OWNER, 25, 'APPROVED', 'h')], comments: [comment(OWNER, 20, 'merging after the release')] });
    assert.deepEqual(later, { ownerMove: { reason: 'approved-unmerged', since: ago(25) } });
  });

  it('a later COMMENTED review does not revoke an approval', () => {
    const r = run({ item: prItem({ created_at: ago(40) }), prRec: pr('h'), reviews: [review(OWNER, 25, 'APPROVED', 'h'), review(OWNER, 20, 'COMMENTED', 'h')] });
    assert.deepEqual(r, { ownerMove: { reason: 'approved-unmerged', since: ago(25) } });
  });

  it('the owner\'s own push after their own review is not their move', () => {
    assert.equal(run({ item: prItem({ user: user(OWNER), created_at: ago(10) }), prRec: pr('new'), reviews: [review(OWNER, 5, 'COMMENTED', 'old')] }), null);
  });

  it('a bystander does not hide a silent author from author-stale', () => {
    const r = run({ item: prItem({ created_at: ago(30) }), prRec: pr('h'), reviews: [review(OWNER, 20, 'CHANGES_REQUESTED', 'h')], comments: [comment('bystander', 1, '+1')] });
    assert.deepEqual(r, { authorStale: { since: ago(20) } });
  });

  it('author-stale: someone else\'s PR silent past the threshold since the owner\'s last word', () => {
    const r = run({ item: prItem({ created_at: ago(30) }), prRec: pr('h'), reviews: [review(OWNER, 20, 'CHANGES_REQUESTED', 'h')] });
    assert.deepEqual(r, { authorStale: { since: ago(20) } });
    assert.equal(run({ item: prItem({ created_at: ago(30) }), prRec: pr('h'), reviews: [review(OWNER, 5, 'CHANGES_REQUESTED', 'h')] }), null, 'not yet stale');
  });
});

describe('priority and config', () => {
  const item = (reason, waitingDays, labels = []) => ({ reason, waitingDays, labels });
  it('is high for stale-closing, a waiting bug, or a long wait; authorStale alone is low', () => {
    assert.equal(ownerMovePriority([item('stale-closing', 0)], [], cfg), 'high');
    assert.equal(ownerMovePriority([item('reporter-replied', 3, ['bug'])], [], cfg), 'high');
    assert.equal(ownerMovePriority([item('reporter-replied', 8)], [], cfg), 'high');
    assert.equal(ownerMovePriority([item('reporter-replied', 3)], [], cfg), 'medium');
    assert.equal(ownerMovePriority([], [{ waitingDays: 30 }], cfg), 'low');
    assert.equal(ownerMovePriority([], [], cfg), null);
  });

  it('defaults safely and routes workers', () => {
    const d = ownerMoveConfig(null);
    assert.equal(d.dispatch, false);
    assert.equal(d.graceDays, 2);
    assert.equal(ownerMoveConfig({ 'owner-move': { dispatch: 'true' } }).dispatch, false, 'only boolean true dispatches');
    assert.equal(workerFor('teams-for-linux', { 'teams-for-linux': 'teams-for-linux-issue-review' }), 'teams-for-linux-issue-review');
    assert.equal(workerFor('other', {}), 'pr-maintainer');
    assert.equal(workerFor('x', { x: 'rm -rf /' }), 'pr-maintainer');
  });
});

describe('detectOwnerMoves', () => {
  const repos = [
    { name: 'pub', private: false, archived: false, fork: false },
    { name: 'secret', private: true, archived: false, fork: false },
  ];

  function fakeGh(data) {
    const calls = [];
    const answer = path => {
      calls.push(path);
      const v = data[path];
      if (v instanceof Error) throw v;
      if (v === undefined) throw Object.assign(new Error('nf'), { status: 404 });
      return structuredClone(v);
    };
    return {
      calls,
      async request(path) { return answer(path); },
      async paginate(path, { max = 500 } = {}) { return answer(path).slice(0, max); },
    };
  }

  const base = {
    '/repos/IsmaelMartinez/pub/issues': [
      issue({ number: 10, comments: 1, html_url: 'x' }),
      issue({ number: 11, user: user(OWNER) }),
      prItem({ number: 12, comments: 0 }),
      issue({ number: 13, comments: 2, created_at: ago(100) }),
    ],
    '/repos/IsmaelMartinez/pub/issues/comments': [{ ...comment(OWNER, 3), issue_url: 'https://api.github.com/repos/IsmaelMartinez/pub/issues/10' }],
    '/repos/IsmaelMartinez/pub/pulls': [pr('h12', { number: 12 })],
    // The head's runs: the latest run of the workflow still waits for approval.
    '/repos/IsmaelMartinez/pub/actions/runs': { total_count: 1, workflow_runs: [{ head_sha: 'h12', workflow_id: 1, status: 'completed', conclusion: 'action_required', created_at: ago(1) }] },
    '/repos/IsmaelMartinez/pub/pulls/12/reviews': [],
    '/repos/IsmaelMartinez/pub/pulls/12/comments': [],
    // #13 has comments outside the window: its full history is read.
    '/repos/IsmaelMartinez/pub/issues/13/comments': [comment(OWNER, 90), comment('reporter', 80)],
  };

  it('lists the owner\'s moves on public repos only, soaking by default', async () => {
    const gh = fakeGh(base);
    const { findings, unread } = await detectOwnerMoves(gh, OWNER, repos, { config: {}, now: NOW });
    assert.deepEqual(unread, []);
    assert.equal(findings.length, 1);
    const [f] = findings;
    assert.equal(f.repo, 'pub');
    assert.equal(f.soak, true);
    assert.equal(f.worker, 'pr-maintainer');
    assert.deepEqual(f.items.map(i => [i.number, i.kind, i.reason]), [[13, 'issue', 'reporter-replied'], [12, 'pr', 'ci-approval-needed']]);
    assert.equal(f.priority, 'medium', '#13 has waited 80 days, but a soaking finding is capped at medium');
    assert.ok(!gh.calls.some(c => c.includes('secret')), 'a private repo is never read');
    assert.ok(!JSON.stringify(f).includes('title'), 'no titles are stored');
    // Its plan carries the worker, and a soaking finding is report-only.
    const [planned] = attachRemediationPlans(findings);
    assert.equal(planned.remediation.worker, 'pr-maintainer');
    assert.equal(planned.remediation.station, 'report-only');
    assert.match(planned.remediation.rationale, /Soaking/);
  });

  it('a dispatching config routes to the worker skill, at full priority', async () => {
    const { findings } = await detectOwnerMoves(fakeGh(base), OWNER, repos, { config: { 'owner-move': { dispatch: true }, 'factory-workers': { pub: 'pub-review' } }, now: NOW });
    assert.equal(findings[0].priority, 'high');
    const [planned] = attachRemediationPlans(findings);
    assert.equal(planned.soak, false);
    assert.equal(planned.remediation.station, 'worker-skill');
    assert.equal(planned.remediation.worker, 'pub-review');
  });

  it('leaves out an item whose history cannot be read, never guessing', async () => {
    const gh = fakeGh({ ...base, '/repos/IsmaelMartinez/pub/issues/13/comments': Object.assign(new Error('x'), { status: 500 }) });
    const { findings } = await detectOwnerMoves(gh, OWNER, repos, { config: {}, now: NOW });
    assert.deepEqual(findings[0].items.map(i => i.number), [12]);
    assert.equal(findings[0].unreadItems, 1);
  });

  it('a repo with nothing listed but unread items is reported unread, never clean', async () => {
    const data = { ...base, '/repos/IsmaelMartinez/pub/issues': [issue({ number: 13, comments: 2, created_at: ago(100) })], '/repos/IsmaelMartinez/pub/issues/13/comments': Object.assign(new Error('x'), { status: 500 }) };
    const { findings, unread } = await detectOwnerMoves(fakeGh(data), OWNER, repos, { config: {}, now: NOW });
    assert.deepEqual(unread, ['pub']);
    assert.deepEqual(findings, [{ type: 'owner-move', repo: 'pub', items: [], authorStale: [], unread: true, unreadItems: 1, worker: 'pr-maintainer', soak: true, priority: 'low' }]);
  });

  it('a repo whose listing may be truncated is unread, with no partial finding', async () => {
    const many = Array.from({ length: 301 }, (_, i) => issue({ number: 100 + i }));
    const { findings, unread } = await detectOwnerMoves(fakeGh({ ...base, '/repos/IsmaelMartinez/pub/issues': many }), OWNER, repos, { config: { 'owner-move': { dispatch: true } }, now: NOW });
    assert.deepEqual(unread, ['pub']);
    assert.deepEqual(findings, [{ type: 'owner-move', repo: 'pub', items: [], authorStale: [], unread: true, worker: 'pr-maintainer', soak: false, priority: 'low' }]);
    // Visible wherever findings are read, and never handed to a worker.
    const [planned] = attachRemediationPlans(findings);
    assert.equal(planned.remediation.station, 'report-only');
    assert.match(planned.remediation.intent, /could not be read/);
    assert.match(planned.remediation.rationale, /not an empty queue/);
  });

  it('reads a busy repo: a cut comment window and a long approval history are no bar', async () => {
    const elsewhere = { ...comment('someone', 2), issue_url: 'https://api.github.com/repos/IsmaelMartinez/pub/issues/999' };
    const gh = fakeGh({
      ...base,
      '/repos/IsmaelMartinez/pub/issues': [...base['/repos/IsmaelMartinez/pub/issues'], issue({ number: 14 })],
      '/repos/IsmaelMartinez/pub/issues/comments': Array.from({ length: 1200 }, () => elsewhere),
      // #10's comment falls outside the window that was read.
      '/repos/IsmaelMartinez/pub/issues/10/comments': [comment(OWNER, 3)],
    });
    // The repo's whole run history is longer than any bounded read of it.
    const { request } = gh;
    gh.request = async (path, opts) => (path.endsWith('/actions/runs') && !opts?.params?.head_sha
      ? { total_count: 1200, workflow_runs: [{ head_sha: 'old', workflow_id: 1 }] }
      : request(path, opts));
    const { findings, unread } = await detectOwnerMoves(gh, OWNER, repos, { config: {}, now: NOW });
    assert.deepEqual(unread, []);
    assert.deepEqual(findings[0].items.map(i => i.number), [13, 14, 12]);
  });

  it('judges an item the cut window holds only in part by its full history', async () => {
    // The window has the reporter's answer; the owner's newer reply is outside it.
    const data = {
      ...base,
      '/repos/IsmaelMartinez/pub/issues': [issue({ number: 10, comments: 2 })],
      '/repos/IsmaelMartinez/pub/issues/comments': [{ ...comment('reporter', 5), issue_url: 'https://api.github.com/repos/IsmaelMartinez/pub/issues/10' }],
      '/repos/IsmaelMartinez/pub/issues/10/comments': [comment('reporter', 5), comment(OWNER, 3)],
    };
    const { findings, unread } = await detectOwnerMoves(fakeGh(data), OWNER, repos, { config: {}, now: NOW });
    assert.deepEqual([findings, unread], [[], []]);
  });

  it('never asks for runs on the owner\'s own PR or a draft', async () => {
    const gh = fakeGh({
      ...base,
      '/repos/IsmaelMartinez/pub/issues': [prItem({ number: 30, user: user(OWNER) }), prItem({ number: 31 })],
      '/repos/IsmaelMartinez/pub/pulls': [pr('h30', { number: 30 }), pr('h31', { number: 31, draft: true })],
      '/repos/IsmaelMartinez/pub/pulls/30/reviews': [],
      '/repos/IsmaelMartinez/pub/pulls/30/comments': [],
    });
    const { unread } = await detectOwnerMoves(gh, OWNER, repos, { config: {}, now: NOW });
    assert.deepEqual(unread, []);
    assert.ok(!gh.calls.some(c => c.includes('/actions/runs') || c.includes('/check-runs')));
  });

  it('a contributor\'s reply in an inline review thread is a reply', async () => {
    // The owner asked on a review; the author answered inline, not in the conversation.
    const data = {
      ...base,
      '/repos/IsmaelMartinez/pub/issues': [prItem({ number: 20, created_at: ago(30) })],
      '/repos/IsmaelMartinez/pub/pulls': [pr('h20', { number: 20 })],
      '/repos/IsmaelMartinez/pub/actions/runs': { total_count: 0, workflow_runs: [] },
      '/repos/IsmaelMartinez/pub/pulls/20/reviews': [review(OWNER, 20, 'CHANGES_REQUESTED', 'h20')],
      '/repos/IsmaelMartinez/pub/pulls/20/comments': [comment('contributor', 3)],
    };
    const { findings } = await detectOwnerMoves(fakeGh(data), OWNER, repos, { config: {}, now: NOW });
    assert.deepEqual(findings[0].items.map(i => [i.number, i.reason]), [[20, 'reporter-replied']]);
    assert.deepEqual(findings[0].authorStale, []);
  });

  it('an approval a later run superseded is not ci-approval-needed', async () => {
    const runs = { total_count: 2, workflow_runs: [
      { head_sha: 'h12', workflow_id: 1, status: 'completed', conclusion: 'action_required', created_at: ago(3) },
      { head_sha: 'h12', workflow_id: 1, status: 'completed', conclusion: 'success', created_at: ago(1) },
    ] };
    const { findings } = await detectOwnerMoves(fakeGh({ ...base, '/repos/IsmaelMartinez/pub/actions/runs': runs }), OWNER, repos, { config: {}, now: NOW });
    assert.ok(!findings[0].items.some(i => i.reason === 'ci-approval-needed'));
  });

  it('a run awaiting approval is seen beside another workflow still queued', async () => {
    const runs = { total_count: 2, workflow_runs: [
      { head_sha: 'h12', workflow_id: 1, status: 'completed', conclusion: 'action_required', created_at: ago(1) },
      { head_sha: 'h12', workflow_id: 2, status: 'queued', conclusion: null, created_at: ago(1) },
    ] };
    const { findings } = await detectOwnerMoves(fakeGh({ ...base, '/repos/IsmaelMartinez/pub/actions/runs': runs }), OWNER, repos, { config: {}, now: NOW });
    assert.equal(findings[0].items.find(i => i.number === 12)?.reason, 'ci-approval-needed');
  });

  it('runs on a head that cannot be read in full leave that PR out, never guessed', async () => {
    // total_count says 150 but the fake serves the same 1-run page forever.
    const partial = { total_count: 150, workflow_runs: [{ head_sha: 'h12', workflow_id: 1, status: 'completed', conclusion: 'action_required', created_at: ago(1) }] };
    for (const runs of [partial, {}]) {
      const { findings } = await detectOwnerMoves(fakeGh({ ...base, '/repos/IsmaelMartinez/pub/actions/runs': runs }), OWNER, repos, { config: {}, now: NOW });
      assert.deepEqual(findings[0].items.map(i => i.number), [13]);
      assert.equal(findings[0].unreadItems, 1);
    }
  });
});
