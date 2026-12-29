// Tests for the local hygiene audit (factory design, Phase 1). The pure
// classifier is unit-tested; the reader and the guarded prune run against real
// throwaway git fixtures, because "is this branch really landed" is exactly
// what a mocked git would let us get wrong.

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyWorktree, summariseRepo, readRepo, auditDirs, pruneWorktree,
  recordApproval, approvalStreak, approvalsFile, shellQuote, syncApprovals,
} from './local-hygiene.js';

const CLI = join(import.meta.dirname, '..', 'scripts', 'local-hygiene.js');
// The CLI calls the real `gh`. Unauthenticated, it fails at once with no network
// call, so PR evidence reads as null and the tests stay deterministic.
const NO_GH = { ...process.env, GH_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'no-gh-')), GH_TOKEN: '', GITHUB_TOKEN: '', GH_ENTERPRISE_TOKEN: '' };
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: NO_GH });
after(() => rmSync(NO_GH.GH_CONFIG_DIR, { recursive: true, force: true }));

const HEAD = 'a'.repeat(40);
const clean = {
  path: '/r/.claude/worktrees/x', branch: 'feat/x', head: HEAD, isMain: false,
  idleHours: 48, dirty: false, ignored: [], lockPid: undefined, lockLive: false, unpushed: 0,
  stashOnBranch: false, ancestorOfDefault: true, pr: { state: 'NONE' },
};

describe('classifyWorktree', () => {
  it('never offers the main checkout for pruning', () => {
    assert.equal(classifyWorktree({ ...clean, isMain: true }).status, 'main');
  });

  it('an open PR is live', () => {
    assert.equal(classifyWorktree({ ...clean, pr: { state: 'OPEN', headSha: HEAD } }).status, 'live');
  });

  it('a clean, pushed, ancestor-merged branch is prunable', () => {
    assert.deepEqual(classifyWorktree(clean), { status: 'prunable', reasons: [] });
  });

  it('a squash-merged branch whose tip the PR head contains is prunable even with "unpushed" commits', () => {
    const r = classifyWorktree({ ...clean, ancestorOfDefault: false, unpushed: 3, pr: { state: 'MERGED', headSha: HEAD, containsTip: true } });
    assert.equal(r.status, 'prunable');
  });

  it('a PR closed without merging is never landed', () => {
    const r = classifyWorktree({ ...clean, ancestorOfDefault: false, pr: { state: 'CLOSED', headSha: HEAD } });
    assert.equal(r.status, 'needs-look');
    assert.ok(r.reasons.some(x => /closed without merging/.test(x)));
  });

  it('a merged PR whose head does not contain the local tip needs a look', () => {
    const r = classifyWorktree({ ...clean, ancestorOfDefault: false, pr: { state: 'MERGED', headSha: 'b'.repeat(40), containsTip: false } });
    assert.equal(r.status, 'needs-look');
  });

  it('dirty, unreadable dirt, a stash or a detached HEAD each need a look', () => {
    assert.equal(classifyWorktree({ ...clean, dirty: true }).status, 'needs-look');
    const unread = classifyWorktree({ ...clean, dirty: null });
    assert.equal(unread.status, 'needs-look');
    assert.ok(unread.reasons.some(x => /could not read/.test(x)));
    assert.equal(classifyWorktree({ ...clean, stashOnBranch: true }).status, 'needs-look');
    assert.equal(classifyWorktree({ ...clean, branch: null }).status, 'needs-look');
  });

  it('a live lock needs a look; a lock whose PID is dead does not block', () => {
    assert.equal(classifyWorktree({ ...clean, lockPid: 4242, lockLive: true }).status, 'needs-look');
    assert.equal(classifyWorktree({ ...clean, lockPid: 999999, lockLive: false }).status, 'prunable');
  });

  it('unknown default branch and unreadable PR state cannot prove landing', () => {
    const r = classifyWorktree({ ...clean, ancestorOfDefault: null, pr: null });
    assert.equal(r.status, 'needs-look');
  });

  it('unpushed commits on an ancestor-merged branch need a look', () => {
    assert.equal(classifyWorktree({ ...clean, unpushed: 2 }).status, 'needs-look');
    assert.equal(classifyWorktree({ ...clean, unpushed: null }).status, 'needs-look');
  });

  it('ignored files that removal would delete need a look, counted, the first few named', () => {
    const r = classifyWorktree({ ...clean, ignored: ['.env', 'data/', 'a.log', 'b.log', 'c.log'] });
    assert.deepEqual(r, { status: 'needs-look', reasons: ['5 ignored path(s) that removal would delete: .env, data/, a.log and 2 more'] });
    assert.match(classifyWorktree({ ...clean, ignored: ['a\nb\x1b[2J.log'] }).reasons[0], /: a\\x0ab\\x1b\[2J\.log$/);
    assert.equal(classifyWorktree({ ...clean, ignored: null }).status, 'needs-look');
  });

  it('a worktree used in the last 24 hours, or of unknown age, is never prunable', () => {
    const fresh = classifyWorktree({ ...clean, idleHours: 2 });
    assert.equal(fresh.status, 'needs-look');
    assert.ok(fresh.reasons.some(x => /last 24 hours/.test(x)));
    assert.equal(classifyWorktree({ ...clean, idleHours: null }).status, 'needs-look');
  });

  it('no PR and not merged needs a look', () => {
    const r = classifyWorktree({ ...clean, ancestorOfDefault: false });
    assert.equal(r.status, 'needs-look');
    assert.ok(r.reasons.some(x => /no PR and not merged/.test(x)));
  });
});

describe('summariseRepo', () => {
  const base = {
    repo: 'r', repoDir: '/r', slug: 'o/r', stashes: [], mainDirtyCount: 0,
    mainDetached: false, staleEntries: [], scriptPath: '/s/local-hygiene.js', today: '2026-11-06',
  };
  const wt = (over) => ({ path: '/r', branch: 'main', head: HEAD, status: 'main', reasons: [], ...over });

  it('returns null when nothing needs attention', () => {
    assert.equal(summariseRepo({ ...base, worktrees: [wt(), wt({ path: '/r/w', status: 'live' })] }), null);
  });

  it('a prunable worktree is medium with exactly the guarded prune command', () => {
    const f = summariseRepo({ ...base, worktrees: [wt(), wt({ path: '/r/w', branch: 'feat/x', status: 'prunable' })] });
    assert.equal(f.type, 'local-hygiene');
    assert.equal(f.priority, 'medium');
    assert.equal(f.atRisk, false);
    assert.equal(f.remediation.executor, 'manual');
    assert.deepEqual(f.remediation.commands, [`node /s/local-hygiene.js prune /r /r/w --expect-tip ${HEAD}`]);
  });

  it('flags at-risk checkouts as high; only a detached HEAD gets a rescue branch, never a stash or reset', () => {
    const detached = summariseRepo({ ...base, mainDetached: true, worktrees: [wt()] });
    assert.equal(detached.atRisk, true);
    assert.equal(detached.priority, 'high');
    assert.ok(detached.remediation.commands.includes('git -C /r switch -c wip/2026-11-06-aaaaaaa-rescue'));

    const stashy = summariseRepo({ ...base, stashes: [1, 2, 3, 4].map(i => ({ ref: `stash@{${i}}` })), worktrees: [wt()] });
    assert.equal(stashy.atRisk, true);
    assert.ok(!stashy.remediation.commands.some(c => c.includes('switch -c')), 'stashes alone need no rescue branch');

    const dirty = summariseRepo({ ...base, mainDirtyCount: 21, stashes: [1, 2, 3, 4].map(i => ({ ref: `stash@{${i}}` })), worktrees: [wt()] });
    assert.equal(dirty.atRisk, true);
    assert.ok(!dirty.remediation.commands.some(c => c.includes('switch -c')), 'a new branch does not preserve uncommitted files');
    assert.match(dirty.remediation.rationale, /21 uncommitted files/);
    assert.equal(summariseRepo({ ...base, mainDirtyCount: 20, worktrees: [wt()] }), null, 'the threshold is more than 20');

    for (const f of [detached, stashy, dirty]) {
      for (const c of f.remediation.commands) assert.doesNotMatch(c, /--force|\s-D\b|stash|reset/);
    }
  });

  it('reports even one stash, as low priority without a risk flag', () => {
    const f = summariseRepo({ ...base, stashes: [{ ref: 'stash@{0}' }], worktrees: [wt()] });
    assert.notEqual(f, null);
    assert.equal(f.atRisk, false);
    assert.equal(f.priority, 'low');
  });

  it('an unread reading is reported, never folded into an all-clear', () => {
    const f = summariseRepo({ ...base, unread: ['stash list'], worktrees: [wt()] });
    assert.notEqual(f, null);
    assert.deepEqual(f.unread, ['stash list']);
    assert.match(f.remediation.rationale, /could not read: stash list/);
  });

  it('quotes paths with spaces or metacharacters in printed commands', () => {
    const f = summariseRepo({
      ...base, repoDir: '/Library/Application Support/r', mainDetached: true,
      worktrees: [wt(), wt({ path: "/r/it's $(x)", branch: 'feat/x', status: 'prunable' })],
    });
    assert.ok(f.remediation.commands.includes("git -C '/Library/Application Support/r' switch -c wip/2026-11-06-aaaaaaa-rescue"));
    assert.ok(f.remediation.commands.some(c => c.includes(`'/r/it'\\''s $(x)' --expect-tip ${HEAD}`)));
  });

  it('shellQuote leaves plain paths alone and single-quotes the rest', () => {
    assert.equal(shellQuote('/a/b-c_d.e'), '/a/b-c_d.e');
    assert.equal(shellQuote('a b'), "'a b'");
    assert.equal(shellQuote("it's"), "'it'\\''s'");
  });

  it('reports stale worktree entries', () => {
    const f = summariseRepo({ ...base, staleEntries: ['worktrees/gone'], worktrees: [wt()] });
    assert.deepEqual(f.staleEntries, ['worktrees/gone']);
    assert.ok(f.remediation.commands.includes('git -C /r worktree prune'));
  });
});

// ---- Real git fixtures -------------------------------------------------

// Isolate from the developer's git config (signing, hooks, templates).
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
});

const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Backdate a worktree's HEAD and reflog by two days, past the 24-hour idle guard.
function ageWorktree(repo, name) {
  const past = new Date(Date.now() - 48 * 3600000);
  for (const f of ['HEAD', join('logs', 'HEAD')]) {
    const p = join(repo, '.git', 'worktrees', name, f);
    if (existsSync(p)) utimesSync(p, past, past);
  }
}

// Builds remote.git (bare) and repo (its clone, origin/HEAD = origin/main,
// origin URL presented as github.com/o/r through insteadOf) with worktrees
// merged / squashed / closed / dirty / open under .claude/worktrees.
function buildFixture() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'hygiene-')));
  const remote = join(tmp, 'remote.git');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', remote);
  g(tmp, 'clone', '-q', remote, 'repo');
  const repo = join(tmp, 'repo');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-q', '-m', 'init');
  g(repo, 'push', '-q', '-u', 'origin', 'main');
  g(repo, 'remote', 'set-head', 'origin', 'main');
  g(repo, 'config', `url.${remote}.insteadOf`, 'https://github.com/o/r.git');
  g(repo, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');

  const wtDir = join(repo, '.claude', 'worktrees');
  mkdirSync(wtDir, { recursive: true });
  const heads = {};
  for (const name of ['merged', 'squashed', 'closed', 'dirty', 'open']) {
    const path = join(wtDir, name);
    g(repo, 'worktree', 'add', '-q', '-b', name, path, 'main');
    writeFileSync(join(path, `${name}.txt`), `${name}\n`);
    g(path, 'add', '.');
    g(path, 'commit', '-q', '-m', name);
    heads[name] = g(path, 'rev-parse', 'HEAD');
  }
  // merged and dirty land on main by merge; dirty then gets an uncommitted edit.
  g(repo, 'merge', '-q', '--no-edit', 'merged');
  g(repo, 'merge', '-q', '--no-edit', 'dirty');
  g(repo, 'push', '-q', 'origin', 'main');
  writeFileSync(join(wtDir, 'dirty', 'dirty.txt'), 'changed\n');
  // closed and open are pushed; squashed never is (its source branch was deleted).
  g(repo, 'push', '-q', 'origin', 'closed', 'open');

  // behind: the branch was pushed one commit further than this checkout, then
  // squash-merged and its remote branch deleted. The PR head object is still
  // local, and it contains the checkout's tip.
  const behindPath = join(wtDir, 'behind');
  g(repo, 'worktree', 'add', '-q', '-b', 'behind', behindPath, 'main');
  writeFileSync(join(behindPath, 'behind.txt'), '1\n');
  g(behindPath, 'add', '.');
  g(behindPath, 'commit', '-q', '-m', 'behind 1');
  heads.behind = g(behindPath, 'rev-parse', 'HEAD');
  writeFileSync(join(behindPath, 'behind.txt'), '2\n');
  g(behindPath, 'commit', '-q', '-am', 'behind 2');
  const behindPrHead = g(behindPath, 'rev-parse', 'HEAD');
  g(behindPath, 'push', '-q', 'origin', 'behind');
  g(behindPath, 'reset', '-q', '--hard', heads.behind);
  g(repo, 'push', '-q', 'origin', '--delete', 'behind');

  for (const name of Object.keys(heads)) ageWorktree(repo, name);

  const prs = [
    { headRefName: 'behind', headRefOid: behindPrHead, state: 'MERGED', number: 4 },
    { headRefName: 'squashed', headRefOid: heads.squashed, state: 'MERGED', number: 1 },
    { headRefName: 'closed', headRefOid: heads.closed, state: 'CLOSED', number: 2 },
    { headRefName: 'open', headRefOid: heads.open, state: 'OPEN', number: 3 },
  ];
  return { tmp, repo, wtDir, heads, prs };
}

const byName = (finding, name) => finding.worktrees.find(w => w.path.endsWith(`/${name}`));

describe('readRepo against a real repository', () => {
  let fx;
  before(() => { fx = buildFixture(); });
  after(() => rmSync(fx.tmp, { recursive: true, force: true }));

  const opts = (over = {}) => ({ fetch: false, scriptPath: '/s.js', today: '2026-11-06', listPRs: () => fx.prs, ...over });

  it('classifies each worktree from live git and PR state', () => {
    const f = readRepo(fx.repo, opts());
    assert.equal(f.slug, 'o/r');
    assert.equal(byName(f, 'merged').status, 'prunable');
    assert.equal(byName(f, 'squashed').status, 'prunable', 'tip equals the merged PR head');
    assert.equal(byName(f, 'behind').status, 'prunable', 'the merged PR head descends from the tip');
    assert.equal(byName(f, 'closed').status, 'needs-look');
    assert.equal(byName(f, 'dirty').status, 'needs-look');
    assert.equal(byName(f, 'open').status, 'live');
    assert.equal(f.worktrees.find(w => w.path === fx.repo).status, 'main');
  });

  it('a just-created worktree with no commits is not prunable, though its tip is on main', () => {
    const path = join(fx.wtDir, 'fresh');
    g(fx.repo, 'worktree', 'add', '-q', '-b', 'fresh', path, 'main');
    try {
      const w = byName(readRepo(fx.repo, opts()), 'fresh');
      assert.equal(w.status, 'needs-look');
      assert.ok(w.reasons.some(x => /last 24 hours/.test(x)));
    } finally {
      g(fx.repo, 'worktree', 'remove', path);
      g(fx.repo, 'branch', '-q', '-D', 'fresh');
    }
  });

  it('a fork PR with the same branch name is not evidence about the local branch', () => {
    const fork = { headRefName: 'merged', headRefOid: fx.heads.merged, state: 'OPEN', number: 9, isCrossRepository: true };
    const f = readRepo(fx.repo, opts({ listPRs: () => [...fx.prs, fork] }));
    assert.equal(byName(f, 'merged').status, 'prunable', 'the fork PR must not make it live');
  });

  it('unread PR state leaves a squash-merged branch as needs-look but still audits', () => {
    const f = readRepo(fx.repo, opts({ listPRs: () => null }));
    assert.equal(byName(f, 'squashed').status, 'needs-look');
    assert.equal(byName(f, 'merged').status, 'prunable', 'ancestry needs no PR evidence');
  });

  it('a branch referenced by a stash needs a look', () => {
    const wt = join(fx.wtDir, 'merged');
    writeFileSync(join(wt, 'a.txt'), 'stashed\n');
    g(wt, 'stash', 'push', '-q', '-m', 'hygiene-test');
    try {
      const f = readRepo(fx.repo, opts());
      assert.equal(byName(f, 'merged').status, 'needs-look');
      assert.equal(f.stashes.length, 1);
    } finally {
      g(wt, 'stash', 'drop', '-q');
      ageWorktree(fx.repo, 'merged'); // stash push wrote the worktree's HEAD reflog
    }
  });

  it('a lock held by a dead PID does not block; a lock without a PID does', () => {
    const wt = join(fx.wtDir, 'merged');
    g(fx.repo, 'worktree', 'lock', '--reason', 'claude agent (pid 999999)', wt);
    try {
      assert.equal(byName(readRepo(fx.repo, opts()), 'merged').status, 'prunable');
    } finally {
      g(fx.repo, 'worktree', 'unlock', wt);
    }
    g(fx.repo, 'worktree', 'lock', '--reason', 'held', wt);
    try {
      assert.equal(byName(readRepo(fx.repo, opts()), 'merged').status, 'needs-look');
    } finally {
      g(fx.repo, 'worktree', 'unlock', wt);
    }
  });

  it('auditDirs finds the repo and ignores plain directories', () => {
    mkdirSync(join(fx.tmp, 'not-a-repo'), { recursive: true });
    const findings = auditDirs([fx.tmp], opts());
    assert.deepEqual(findings.map(f => f.repo), ['repo']);
  });

  it('the CLI audit prints parsable JSON and exits 1 when there are findings', () => {
    // gh cannot resolve o/r, so PR evidence is unread; ancestry still works.
    const r = cli('audit', '--json', '--no-fetch', '--dir', fx.tmp);
    assert.equal(r.status, 1, r.stderr);
    const findings = JSON.parse(r.stdout);
    assert.equal(findings[0].repo, 'repo');
    assert.equal(byName(findings[0], 'merged').status, 'prunable');
  });
});

describe('approvals record', () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'approvals-'));
    file = join(dir, 'nested', 'approvals.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // An in-memory data branch with the two read results that matter.
  const memoryStore = ({ readable = true } = {}) => {
    const files = new Map();
    return {
      files,
      async readJSONChecked(path) {
        if (!readable) return { data: null, readable: false, reason: 'unreadable' };
        return files.has(path) ? { data: structuredClone(files.get(path)), readable: true } : { data: null, readable: true, reason: 'absent' };
      },
      async writeJSON(path, value) { files.set(path, structuredClone(value)); },
    };
  };
  let n = 0;
  const rec = (actionClass, outcome, repo = 'r', item = 'w') =>
    recordApproval({ findingType: 'local-hygiene', actionClass, repo, item, outcome }, { file, now: new Date(Date.UTC(2026, 11, 1, 0, 0, n++)) });
  const outbox = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);

  it('counts the trailing run of accepted-unchanged; edited resets it, skipped does not', async () => {
    rec('prune-merged-worktree', 'accepted-unchanged');
    rec('prune-merged-worktree', 'edited');
    rec('prune-merged-worktree', 'accepted-unchanged');
    rec('prune-merged-worktree', 'skipped');
    rec('prune-merged-worktree', 'accepted-unchanged');
    rec('release-reopen-for-ci', 'rejected');
    assert.deepEqual(await approvalStreak('prune-merged-worktree', { file, store: memoryStore() }), { streak: 2, eligible: true, graduated: false, shared: true });
  });

  it('graduates an eligible class at 8, never an ineligible one, and never on an unreadable shared record', async () => {
    for (let i = 0; i < 8; i++) {
      rec('prune-merged-worktree', 'accepted-unchanged');
      rec('owner-move-reply', 'accepted-unchanged');
    }
    assert.equal((await approvalStreak('prune-merged-worktree', { file, store: memoryStore() })).graduated, true);
    assert.deepEqual(await approvalStreak('owner-move-reply', { file, store: memoryStore() }), { streak: 8, eligible: false, graduated: false, shared: true });
    assert.deepEqual(await approvalStreak('prune-merged-worktree', { file, store: memoryStore({ readable: false }) }), { streak: 8, eligible: true, graduated: false, shared: false });
    assert.equal((await approvalStreak('prune-merged-worktree', { file })).graduated, false, 'no store, no graduation');
  });

  it('rejects an unknown outcome, an unknown class and a missing field', () => {
    assert.throws(() => rec('prune-merged-worktree', 'approved'), /unknown outcome/);
    assert.throws(() => rec('merge-everything', 'accepted-unchanged'), /unknown action class/);
    assert.throws(() => recordApproval({ findingType: 'x', actionClass: '', repo: 'r', item: 'i', outcome: 'skipped' }, { file }), /actionClass/);
  });

  it('an outbox that exists but cannot be read never graduates', async () => {
    for (let i = 0; i < 8; i++) rec('prune-merged-worktree', 'accepted-unchanged');
    const store = memoryStore();
    await syncApprovals({ file, store });
    // The outbox is now a directory: reading it fails with EISDIR, not ENOENT.
    rmSync(file, { force: true });
    mkdirSync(file);
    const res = await approvalStreak('prune-merged-worktree', { file, store });
    assert.equal(res.graduated, false);
    assert.equal(res.outbox, 'unreadable');
  });

  it('a malformed outbox line blocks graduation and is never compacted away', async () => {
    for (let i = 0; i < 8; i++) rec('prune-merged-worktree', 'accepted-unchanged');
    const store = memoryStore();
    await syncApprovals({ file, store });
    writeFileSync(file, '{"id":"local:x","actionClass":"prune-merged-worktree","outcome":"rej\n');
    assert.equal((await approvalStreak('prune-merged-worktree', { file, store })).graduated, false);
    const res = await syncApprovals({ file, store });
    assert.equal(res.ok, false);
    assert.match(readFileSync(file, 'utf8'), /"rej/, 'the line is kept for repair');
  });

  it('reports a zero streak when there is no record yet', async () => {
    assert.deepEqual(await approvalStreak('prune-merged-worktree', { file: join(dir, 'missing.jsonl'), store: memoryStore() }), { streak: 0, eligible: true, graduated: false, shared: true });
  });

  it('syncs the outbox to the shared record and empties it', async () => {
    const store = memoryStore();
    rec('prune-merged-worktree', 'accepted-unchanged', 'secret-checkout', '/home/u/projects/secret-checkout/.worktrees/x');
    rec('release-reopen-for-ci', 'accepted-unchanged', 'IsmaelMartinez/teams-for-linux', '3270');
    rec('release-reopen-for-ci', 'skipped', 'private-thing', '12');
    const res = await syncApprovals({ file, store, publicRepos: new Set(['teams-for-linux']) });
    assert.deepEqual(res, { ok: true, synced: 3, pending: 0 });
    assert.deepEqual(outbox(), []);
    const stored = store.files.get('snapshots/track-record.json').entries;
    assert.equal(stored.length, 3);
    // A local-guarded class keeps neither repo nor path; a release keeps a
    // public repo and its PR number; a repo not proven public is dropped.
    assert.deepEqual(stored.map(e => [e.actionClass, e.repo, e.item]), [
      ['prune-merged-worktree', undefined, undefined],
      ['release-reopen-for-ci', 'teams-for-linux', '3270'],
      ['release-reopen-for-ci', undefined, undefined],
    ]);
    assert.ok(!JSON.stringify(stored).includes('secret') && !JSON.stringify(stored).includes('private'));
    // A second sync of the same entries adds nothing.
    rec('prune-merged-worktree', 'accepted-unchanged');
    assert.equal((await syncApprovals({ file, store, publicRepos: new Set() })).synced, 1);
    assert.equal(store.files.get('snapshots/track-record.json').entries.length, 4);
  });

  it('keeps a line recorded while a sync was on the network', async () => {
    const store = memoryStore();
    rec('prune-merged-worktree', 'accepted-unchanged');
    const writeJSON = store.writeJSON.bind(store);
    // The upload is in flight when the owner records another approval.
    store.writeJSON = async (path, value) => { rec('release-reopen-for-ci', 'skipped'); return writeJSON(path, value); };
    const res = await syncApprovals({ file, store });
    assert.deepEqual([res.synced, res.pending], [1, 1]);
    assert.equal(outbox()[0].actionClass, 'release-reopen-for-ci');
  });

  it('waits for the outbox lock, and takes over one a crashed process left', () => {
    mkdirSync(join(dir, 'nested'), { recursive: true });
    const lock = `${file}.lock`;
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    rec('prune-merged-worktree', 'accepted-unchanged');
    assert.equal(outbox().length, 1);
    assert.equal(existsSync(lock), false, 'released after the append');
  });

  it('keeps the outbox when the shared record cannot be read, and uploads legacy lines once', async () => {
    mkdirSync(join(dir, 'nested'), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ts: '2026-11-07T00:00:00.000Z', findingType: 'local-hygiene', actionClass: 'prune-merged-worktree', repo: 'r', item: '/p', outcome: 'accepted-unchanged' })}\n`);
    assert.deepEqual(await syncApprovals({ file, store: memoryStore({ readable: false }) }), { ok: false, synced: 0, pending: 1, reason: 'unreadable' });
    assert.equal(outbox().length, 1);
    const store = memoryStore();
    assert.equal((await syncApprovals({ file, store })).synced, 1);
    const [only] = store.files.get('snapshots/track-record.json').entries;
    assert.match(only.id, /^local:[0-9a-f]{32}$/);
  });

  it('honours XDG_STATE_HOME, else ~/.local/state', () => {
    assert.equal(approvalsFile({ XDG_STATE_HOME: '/x' }), '/x/repo-butler/approvals.jsonl');
    assert.equal(approvalsFile({ HOME: '/h' }), '/h/.local/state/repo-butler/approvals.jsonl');
  });

  it('the CLI audit says it could not look, rather than printing an empty list, when no folder exists', () => {
    const home = mkdtempSync(join(tmpdir(), 'rb-hygiene-home-'));
    try {
      const { REPO_BUTLER_PROJECTS_DIRS: _, ...env } = NO_GH;
      const audit = () => spawnSync(process.execPath, [CLI, 'audit', '--json', '--no-fetch'], { encoding: 'utf8', env: { ...env, HOME: home } });
      const lost = audit();
      assert.equal(lost.status, 2);
      assert.equal(lost.stdout, '', '`[]` would read as "every checkout is tidy"');
      assert.match(lost.stderr, /none of these folders exist: .*projects\/github/);

      // The folders the owner configured are the ones scanned.
      mkdirSync(join(home, '.config', 'repo-butler'), { recursive: true });
      mkdirSync(join(home, 'code'));
      writeFileSync(join(home, '.config', 'repo-butler', 'config.sh'), 'REPO_BUTLER_PROJECTS_DIRS="$HOME/code"\n');
      const found = audit();
      assert.equal(found.status, 0, found.stderr);
      assert.equal(found.stdout, '[]\n');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('the CLI exits 2 with no command', () => {
    assert.equal(cli().status, 2);
  });
});

describe('pruneWorktree', () => {
  // Each test mutates the repository, so each gets its own fixture.
  let fx;
  beforeEach(() => { fx = buildFixture(); });
  afterEach(() => rmSync(fx.tmp, { recursive: true, force: true }));

  const prune = (name, expectTip = fx.heads[name]) => pruneWorktree({
    repoDir: fx.repo, worktreePath: join(fx.wtDir, name), expectTip, listPRs: () => fx.prs,
  });
  const refExists = (name) => {
    try { g(fx.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`); return true; } catch { return false; }
  };

  it('removes a prunable worktree and its branch, merged or squash-merged', () => {
    for (const name of ['merged', 'squashed', 'behind']) {
      assert.deepEqual(prune(name), { ok: true });
      assert.equal(existsSync(join(fx.wtDir, name)), false);
      assert.equal(refExists(name), false);
    }
  });

  it('refuses when the tip is not the approved one', () => {
    const r = prune('merged', 'f'.repeat(40));
    assert.equal(r.ok, false);
    assert.match(r.reason, /tip moved/);
    assert.ok(existsSync(join(fx.wtDir, 'merged')));
    assert.ok(refExists('merged'));
  });

  it('a commit added after the audit survives', () => {
    const wt = join(fx.wtDir, 'squashed');
    const approved = fx.heads.squashed;
    writeFileSync(join(wt, 'late.txt'), 'late\n');
    g(wt, 'add', '.');
    g(wt, 'commit', '-q', '-m', 'late work');
    const late = g(wt, 'rev-parse', 'HEAD');
    assert.equal(prune('squashed', approved).ok, false);
    assert.equal(g(fx.repo, 'rev-parse', 'refs/heads/squashed'), late);
  });

  it('refuses a worktree that became dirty, and one whose PR was closed', () => {
    writeFileSync(join(fx.wtDir, 'merged', 'a.txt'), 'edit\n');
    const dirty = prune('merged');
    assert.equal(dirty.ok, false);
    assert.match(dirty.reason, /not prunable/);
    assert.equal(prune('closed').ok, false);
    assert.ok(refExists('closed'));
  });

  it('the CLI prunes with the approved tip and refuses a bad one', () => {
    const bad = cli('prune', fx.repo, join(fx.wtDir, 'merged'), '--expect-tip', 'f'.repeat(40));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /refused: tip moved/);
    const good = cli('prune', fx.repo, join(fx.wtDir, 'merged'), '--expect-tip', fx.heads.merged);
    assert.equal(good.status, 0, good.stderr);
    assert.equal(existsSync(join(fx.wtDir, 'merged')), false);
  });

  it('releases a lock left by a dead process, then prunes', () => {
    const wt = join(fx.wtDir, 'merged');
    g(fx.repo, 'worktree', 'lock', '--reason', 'claude agent (pid 999999)', wt);
    assert.deepEqual(prune('merged'), { ok: true });
    assert.equal(existsSync(wt), false);
  });

  // Ignore rules in the repo's own exclude file, so no worktree turns dirty.
  const ignore = (...patterns) => writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), patterns.map(p => `${p}\n`).join(''));
  const put = (path, text = 'x\n') => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };

  it('refuses a worktree holding an ignored file, naming its path and never its contents', () => {
    ignore('.env', 'build');
    const wt = join(fx.wtDir, 'merged');
    put(join(wt, '.env'), 'SYNTHETIC=do-not-print\n');
    put(join(wt, 'tools', 'build')); // a file called build is not a build folder
    const w = byName(readRepo(fx.repo, { fetch: false, scriptPath: '/s.js', today: '2026-11-06', listPRs: () => fx.prs }), 'merged');
    assert.equal(w.status, 'needs-look');
    assert.deepEqual(w.reasons, ['2 ignored path(s) that removal would delete: .env, tools/build']);
    const r = prune('merged');
    assert.equal(r.ok, false);
    assert.match(r.reason, /\.env/);
    assert.doesNotMatch(r.reason, /do-not-print/);
    assert.ok(existsSync(join(wt, '.env')));
  });

  it('refuses over a rebuildable folder that is itself a checkout', () => {
    ignore('dist/');
    const wt = join(fx.wtDir, 'merged');
    put(join(wt, 'dist', 'index.html'));
    g(join(wt, 'dist'), 'init', '-q');
    assert.match(prune('merged').reason, /removal would delete: dist\//);
    assert.ok(existsSync(join(wt, 'dist', '.git')));
  });

  it('ignored files under a rebuildable folder, at any depth, do not block', () => {
    ignore('node_modules/', '*.log');
    const wt = join(fx.wtDir, 'merged');
    put(join(wt, 'tools', 'node_modules', 'x', 'i.js'));
    put(join(wt, 'coverage', 'run.log'));
    assert.deepEqual(prune('merged'), { ok: true });
  });

  it('refuses over a repository nested in a tracked folder, which git status does not list', () => {
    const wt = join(fx.wtDir, 'nested');
    g(fx.repo, 'worktree', 'add', '-q', '--detach', wt, 'main');
    put(join(wt, ' docs', 'deep', 'a.md')); // sorts first, so a trimmed list would lose the space
    g(wt, 'add', '.');
    const plain = readRepo(fx.repo, { fetch: false, scriptPath: '/s.js', today: '2026-11-06', listPRs: () => fx.prs });
    const reasons = r => r.worktrees.find(w => w.path.endsWith('/nested')).reasons.join('; ');
    assert.doesNotMatch(reasons(plain), /removal would delete/);
    g(join(wt, ' docs'), 'init', '-q');
    assert.doesNotMatch(g(wt, 'status', '--porcelain', '--ignored') ?? '', /\.git/);
    const nested = readRepo(fx.repo, { fetch: false, scriptPath: '/s.js', today: '2026-11-06', listPRs: () => fx.prs });
    assert.match(reasons(nested), /1 ignored path\(s\) that removal would delete:  docs\/\.git/);
  });

  it('an untracked file is kept even where git is set to hide them', () => {
    g(fx.repo, 'config', 'status.showUntrackedFiles', 'no');
    const note = join(fx.wtDir, 'merged', 'notes.txt');
    put(note);
    assert.match(prune('merged').reason, /uncommitted changes/);
    assert.ok(existsSync(note));
  });

  // The prune CLI with a git on PATH that runs `before` and then the real one.
  const pruneWithGit = (before, wt) => {
    const bin = join(fx.tmp, 'bin');
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    put(join(bin, 'git'), `#!/bin/sh\n${before}\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    return spawnSync(process.execPath, [CLI, 'prune', fx.repo, wt, '--expect-tip', fx.heads.merged],
      { encoding: 'utf8', env: { ...NO_GH, PATH: `${bin}:${process.env.PATH}` } });
  };
  const lockStale = wt => g(fx.repo, 'worktree', 'lock', '--reason', 'claude agent (pid 999999)', wt);

  it('refuses over an ignored file written after the first check', () => {
    ignore('.env');
    const wt = join(fx.wtDir, 'merged');
    lockStale(wt);
    // The file is written as the stale lock is released, after every other
    // reading has been taken.
    const r = pruneWithGit('[ "$1 $2" = "worktree unlock" ] && echo x > "$3/.env"', wt);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /refused: not prunable: 1 ignored path\(s\).*\.env/);
    assert.ok(existsSync(join(wt, '.env')));
  });

  it('refuses when git status cannot be read, on the last check as on the first', () => {
    const wt = join(fx.wtDir, 'merged');
    lockStale(wt);
    // Status fails only once the lock is released, so the first check passes;
    // then it fails throughout.
    for (const before of [
      '[ "$1 $2" = "worktree unlock" ] && : > "$0.unlocked"\n[ "$1" = status ] && [ -e "$0.unlocked" ] && exit 1',
      '[ "$1" = status ] && exit 1',
    ]) {
      const r = pruneWithGit(before, wt);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /refused: not prunable: could not read working-tree status/);
      assert.ok(existsSync(wt));
    }
  });

  it('refuses when remote refs cannot be refreshed', () => {
    g(fx.repo, 'config', 'remote.origin.url', join(fx.tmp, 'gone.git'));
    const r = prune('merged');
    assert.equal(r.ok, false);
    assert.match(r.reason, /git fetch failed/);
    assert.ok(refExists('merged'));
  });

  it('refuses the main checkout and paths that are not its worktrees', () => {
    assert.equal(pruneWorktree({ repoDir: fx.repo, worktreePath: fx.repo, expectTip: g(fx.repo, 'rev-parse', 'HEAD'), listPRs: () => fx.prs }).ok, false);
    assert.match(pruneWorktree({ repoDir: fx.repo, worktreePath: fx.tmp, expectTip: 'x', listPRs: () => fx.prs }).reason, /not a worktree/);
  });
});
