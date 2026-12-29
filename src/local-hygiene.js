// Local hygiene audit — the factory design's Phase 1
// (docs/superpowers/specs/2026-11-06-agentic-factory-design.md, section 4).
//
// Agent sessions create worktrees and stashes and rarely clear them up: the
// 2026-11-06 sweep found 90 linked worktrees in one repo, 40 of them for PRs
// that had already merged, and a checkout with 68 staged files on a detached
// HEAD. The pipeline reads only the GitHub API, so it cannot see any of this.
// This module does, locally, and never writes to the data branch — local
// state is per machine and the data branch is shared.
//
// Every reading is independently nullable and a null never passes: "could not
// check" must not look like "checked, it is fine". The only destructive path,
// pruneWorktree, re-checks everything at action time and deletes the branch
// ref with a compare-and-delete, so a commit added after the audit survives.
// Ignored files are the exception git does not guard: see readStatus.

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { GIT_NONINTERACTIVE_ENV } from './staleness.js';
import { UNATTENDED_CLASSES, GRADUATION_STREAK, actionClassSpec } from './factory.js';
import { appendTrackRecord, readTrackRecord, classStreak, isValidEntry } from './track-record.js';
import { createHash, randomUUID } from 'node:crypto';

const RESCUE_DIRTY_THRESHOLD = 20;
const RESCUE_STASH_THRESHOLD = 3;
const MIN_IDLE_HOURS = 24;
const PR_LIST_LIMIT = 1000;
// Ignored paths under a folder of one of these names can be rebuilt.
const REGENERABLE_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);
const IGNORED_SHOWN = 3;
const GIT_ENV = { ...process.env, ...GIT_NONINTERACTIVE_ENV };

// Output on success (possibly ''), null on any failure. `-z` output is kept as
// it is: trimming would change a first path that starts with a space. Not staleness.runGit:
// fetch needs a longer timeout than its 5 s default.
function git(args, cwd, timeout = 10000) {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: GIT_ENV });
    return args.includes('-z') ? out : out.trim();
  } catch {
    return null;
  }
}

// For commands that answer through their exit code (merge-base --is-ancestor):
// true on 0, false on 1, null on anything else (bad ref, missing repo).
function gitOk(args, cwd) {
  const r = spawnSync('git', args, { cwd, stdio: 'ignore', timeout: 10000, env: GIT_ENV });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  return null;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else — alive.
    return err.code === 'EPERM';
  }
}

/**
 * Every PR (any state) for a repo, from one `gh` call. Null on any failure, so
 * a missing or unauthenticated `gh` leaves PR evidence unread rather than "no PR".
 * @returns {Array<{ headRefName: string, headRefOid: string, state: string, number: number }>|null}
 */
export function defaultListPRs(slug, branches = []) {
  const list = (extra) => {
    try {
      const out = execFileSync('gh', ['pr', 'list', '--repo', slug, '--state', 'all', '--limit', String(PR_LIST_LIMIT), ...extra,
        '--json', 'headRefName,headRefOid,state,number,isCrossRepository'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
      const prs = JSON.parse(out);
      // `gh` truncates silently at the limit, and a full page may be missing
      // the very PR that would make a branch live.
      return Array.isArray(prs) && prs.length < PR_LIST_LIMIT ? prs : null;
    } catch {
      return null;
    }
  };
  const all = list([]);
  if (all !== null) return all;
  // Repos with more PRs than one page (teams-for-linux has thousands): ask per
  // branch instead. One unread branch leaves the whole list unread.
  const perBranch = [];
  for (const branch of new Set(branches)) {
    const prs = list(['--head', branch]);
    if (prs === null) return null;
    perBranch.push(...prs);
  }
  return branches.length ? perBranch : null;
}

// Single-quote a value for a POSIX shell when it needs it, so printed commands
// survive paths with spaces or metacharacters when the owner runs them.
export function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_\-.,/:@%+=]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

// Hours since git last touched this worktree (HEAD or its reflog), or null.
// A worktree an agent session just created has no commits and no dirt, so
// without this it would look exactly like a merged-and-forgotten one.
function idleHours(worktreePath, now = Date.now()) {
  const gitDir = git(['rev-parse', '--absolute-git-dir'], worktreePath);
  if (!gitDir) return null;
  let newest = 0;
  for (const f of ['HEAD', join('logs', 'HEAD')]) {
    try {
      newest = Math.max(newest, statSync(join(gitDir, f)).mtimeMs);
    } catch {
      // A missing reflog is normal (core.logAllRefUpdates off); HEAD alone will do.
    }
  }
  return newest ? (now - newest) / 3600000 : null;
}

// The PR that best describes a branch: an open one wins, then a merged one
// whose head contains this tip, then any merged, then closed. `{ state: 'NONE' }`
// when the list was read and has no PR from this branch; null when unread.
// `contains(sha)` answers "is the tip equal to or an ancestor of sha"; an
// unfetched PR head answers no, so it can never prove landing.
function pickPR(prs, branch, contains) {
  if (prs === null) return null;
  // A fork PR's branch name says nothing about a local branch of the same name.
  const mine = prs.filter(p => p.headRefName === branch && p.isCrossRepository !== true);
  const open = mine.find(p => p.state === 'OPEN');
  const merged = mine.filter(p => p.state === 'MERGED');
  const containing = open ? undefined : merged.find(p => contains(p.headRefOid));
  const pick = open ?? containing ?? merged[0] ?? mine.find(p => p.state === 'CLOSED');
  if (!pick) return { state: 'NONE' };
  return { state: pick.state, headSha: pick.headRefOid, number: pick.number, containsTip: pick === containing };
}

function slugFromRemote(url) {
  const m = url?.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

function parseWorktrees(porcelain) {
  return porcelain.split('\n\n').filter(Boolean).map((block, i) => {
    const wt = { isMain: i === 0, branch: null, head: null, detached: false, locked: undefined, prunable: false };
    for (const line of block.split('\n')) {
      const [key, ...rest] = line.split(' ');
      const value = rest.join(' ');
      if (key === 'worktree') wt.path = value;
      else if (key === 'HEAD') wt.head = value;
      else if (key === 'branch') wt.branch = value.replace(/^refs\/heads\//, '');
      else if (key === 'detached') wt.detached = true;
      else if (key === 'locked') wt.locked = value;
      else if (key === 'prunable') wt.prunable = true;
    }
    return wt;
  });
}

function parseStashes(out) {
  if (!out) return [];
  return out.split('\n').filter(Boolean).map(line => {
    const [ref, date, subject = ''] = line.split('\t');
    const m = subject.match(/^(?:WIP on|On) ([^:]+):/);
    return { ref, date, subject, branch: m ? m[1] : null };
  });
}

function readContext(repoDir, { listPRs = defaultListPRs, branches = [] } = {}) {
  // The configured URL, not `remote get-url`: the latter applies insteadOf
  // rewrites, which can turn a github.com URL into something unparseable.
  const slug = slugFromRemote(git(['config', '--get', 'remote.origin.url'], repoDir));
  const stashOut = git(['stash', 'list', '--format=%gd%x09%ci%x09%gs'], repoDir);
  return {
    repoDir,
    slug,
    defaultRef: git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoDir) || null,
    prs: slug ? listPRs(slug, branches) : null,
    stashes: stashOut === null ? null : parseStashes(stashOut),
  };
}

// A file name can hold a newline or a terminal escape, and `-z` does not quote it.
const printable = (path) => path.replace(/[\x00-\x1f\x7f-\x9f]/g, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

// `status` never lists a `.git` inside a folder that holds tracked files, yet
// removal deletes that repository and its unpushed commits. Any other nested
// repository shows up in `status` as untracked or ignored.
function nestedRepos(root, files) {
  const dirs = new Set();
  for (const file of files) {
    for (let dir = dirname(file); dir !== '.' && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
  }
  return [...dirs].map(dir => `${dir}/.git`).filter(p => existsSync(join(root, p)));
}

// Whether the tree holds changes, and which ignored paths are not plainly
// rebuildable. `worktree remove` deletes ignored files without complaint, so
// plain `status` is not enough. `matching` names what the ignore rule matched,
// so a folder holding only a node_modules is not reported whole. The untracked
// mode is explicit because `status.showUntrackedFiles=no` would hide both.
function readStatus(worktreePath) {
  const out = git(['status', '--porcelain', '-z', '--untracked-files=normal', '--ignored=matching'], worktreePath);
  const tracked = git(['ls-files', '-z'], worktreePath);
  if (out === null || tracked === null) return { dirty: null, ignored: null };
  const entries = out.split('\0').filter(Boolean);
  return {
    dirty: entries.some(e => !e.startsWith('!! ')),
    // The last segment is a file's own name, or empty after a folder's slash.
    ignored: entries.filter(e => e.startsWith('!! ')).map(e => e.slice(3))
      // A rebuildable folder that is itself a checkout (a `dist` on gh-pages) is not.
      .filter(p => !p.split('/').slice(0, -1).some(dir => REGENERABLE_DIRS.has(dir)) || existsSync(join(worktreePath, p, '.git')))
      .concat(nestedRepos(worktreePath, tracked.split('\0'))),
  };
}

// Readings for one worktree, ready for classifyWorktree.
function readWorktree(wt, ctx) {
  const reading = { path: wt.path, branch: wt.detached ? null : wt.branch, head: wt.head, isMain: wt.isMain };
  if (wt.isMain) return reading;
  // Read idleness before `status`, which may refresh the index.
  const idle = idleHours(wt.path);
  const status = readStatus(wt.path);
  const unpushed = git(['rev-list', '--count', wt.head, '--not', '--remotes'], ctx.repoDir);
  const pid = wt.locked !== undefined ? Number(wt.locked.match(/pid[ =:]?(\d+)/i)?.[1]) || null : undefined;
  return {
    ...reading,
    idleHours: idle,
    ...status,
    unpushed: unpushed === null ? null : Number(unpushed),
    lockPid: pid,
    // A lock with no parseable PID is assumed live: we cannot prove it is not.
    lockLive: pid === undefined ? false : pid === null ? true : isAlive(pid),
    // Unread stashes fail closed. A stash whose subject names no branch is
    // linked to nothing (a detached worktree has branch null too).
    stashOnBranch: ctx.stashes === null ? true : ctx.stashes.some(s => s.branch !== null && s.branch === wt.branch),
    ancestorOfDefault: ctx.defaultRef ? gitOk(['merge-base', '--is-ancestor', wt.head, ctx.defaultRef], ctx.repoDir) : null,
    pr: wt.branch && !wt.detached
      ? pickPR(ctx.prs, wt.branch, sha => sha === wt.head || gitOk(['merge-base', '--is-ancestor', wt.head, sha], ctx.repoDir) === true)
      : null,
  };
}

/**
 * Audit one repo's worktrees and stashes. Null when the repo cannot be read or
 * has nothing to act on.
 * @param {string} repoDir
 * @param {{ listPRs?: Function, fetch?: boolean, scriptPath: string, today: string }} opts
 */
export function readRepo(repoDir, { listPRs = defaultListPRs, fetch = true, scriptPath, today } = {}) {
  if (fetch) git(['fetch', '--prune', '--quiet'], repoDir, 30000);
  // A read that fails is reported in `unread`, never folded into an empty
  // result: an unread repo must not look like a tidy one.
  const porcelain = git(['worktree', 'list', '--porcelain'], repoDir);
  if (porcelain === null) return unreadFinding(repoDir, ['worktree list']);

  const all = parseWorktrees(porcelain);
  const branches = all.filter(w => !w.isMain && !w.detached && !w.prunable && w.branch).map(w => w.branch);
  const ctx = readContext(repoDir, { listPRs, branches });
  const main = all[0];
  const mainStatus = git(['status', '--porcelain'], main.path);
  const pruneOut = git(['worktree', 'prune', '--dry-run', '--verbose'], repoDir);
  const unread = [];
  if (ctx.stashes === null) unread.push('stash list');
  if (mainStatus === null) unread.push('main checkout status');
  if (pruneOut === null) unread.push('stale worktree entries');

  const worktrees = all.filter(w => !w.prunable).map(w => {
    const reading = readWorktree(w, ctx);
    const { status, reasons } = classifyWorktree(reading);
    return { path: w.path, branch: reading.branch, head: w.head, status, reasons };
  });

  return summariseRepo({
    repo: basename(repoDir),
    repoDir,
    slug: ctx.slug,
    worktrees,
    stashes: ctx.stashes ?? [],
    mainDirtyCount: mainStatus ? mainStatus.split('\n').length : 0,
    mainDetached: main.detached,
    staleEntries: (pruneOut ?? '').split('\n').map(l => l.match(/^Removing (\S+?):/)?.[1]).filter(Boolean),
    unread,
    scriptPath,
    today,
  });
}

function unreadFinding(repoDir, unread) {
  return summariseRepo({
    repo: basename(repoDir), repoDir, slug: null, worktrees: [], stashes: [], mainDirtyCount: 0,
    mainDetached: false, staleEntries: [], unread, scriptPath: '', today: '',
  });
}

/**
 * Remove one worktree and its branch, re-checking everything at action time.
 * A check made when the command was printed protects nothing: an agent can
 * commit between the audit and the owner's yes. So the worktree is re-read and
 * re-classified here after a fresh fetch, `worktree remove` runs without
 * --force (it refuses a dirty tree, though not one holding only ignored files,
 * so those are read for here), and the branch goes through
 * `update-ref -d <ref> <expectTip>`,
 * which git refuses atomically if the ref moved — so new work always survives.
 * @returns {{ ok: boolean, reason?: string }}
 */
export function pruneWorktree({ repoDir, worktreePath, expectTip, listPRs = defaultListPRs }) {
  // Ancestry and "unpushed" are judged against remote-tracking refs, which may
  // be as old as the audit's fetch (or older, after a --no-fetch briefing).
  // Refresh them now, and refuse rather than decide on stale refs.
  if (git(['fetch', '--prune', '--quiet'], repoDir, 30000) === null) {
    return { ok: false, reason: 'could not refresh remote refs (git fetch failed)' };
  }
  const porcelain = git(['worktree', 'list', '--porcelain'], repoDir);
  if (porcelain === null) return { ok: false, reason: 'could not list worktrees' };
  let target;
  try {
    target = realpathSync(worktreePath);
  } catch {
    return { ok: false, reason: 'worktree path does not exist' };
  }
  // Compare resolved paths on both sides: git may record a worktree under a
  // symlinked prefix (/tmp versus /private/tmp on macOS).
  const resolve = p => { try { return realpathSync(p); } catch { return p; } };
  const wt = parseWorktrees(porcelain).find(w => resolve(w.path) === target);
  if (!wt) return { ok: false, reason: 'not a worktree of this repository' };
  if (wt.isMain) return { ok: false, reason: 'refusing to remove the main checkout' };
  if (wt.head !== expectTip) return { ok: false, reason: `tip moved: expected ${expectTip}, found ${wt.head}` };

  const ctx = readContext(repoDir, { listPRs, branches: wt.branch ? [wt.branch] : [] });
  const reading = readWorktree(wt, ctx);
  const { status, reasons } = classifyWorktree(reading);
  if (status !== 'prunable') return { ok: false, reason: `not prunable: ${reasons.join('; ') || status}` };

  // Git keeps a lock whatever became of the process that took it, and
  // `worktree remove` refuses a locked tree. The classifier has just proved the
  // locking PID dead, so release that stale lock rather than advertise a prune
  // the helper cannot perform.
  if (wt.locked !== undefined && git(['worktree', 'unlock', wt.path], repoDir) === null) {
    return { ok: false, reason: 'could not release the stale worktree lock' };
  }
  // Read the tree again, last thing: the checks above take time, and git would
  // not refuse over an ignored file written meanwhile.
  const last = classifyWorktree({ ...reading, ...readStatus(wt.path) });
  if (last.status !== 'prunable') return { ok: false, reason: `not prunable: ${last.reasons.join('; ')}` };
  if (git(['worktree', 'remove', wt.path], repoDir) === null) {
    return { ok: false, reason: 'git worktree remove refused' };
  }
  if (git(['update-ref', '-d', `refs/heads/${wt.branch}`, expectTip], repoDir) === null) {
    return { ok: false, reason: 'worktree removed but branch ref moved; left in place' };
  }
  return { ok: true };
}

// ---- Approvals record (design section 6, ADR-016 section 3) -------------
//
// Every dispatched action is logged with whether the owner took it as drafted.
// The record of truth is the shared ledger on the data branch
// (src/track-record.js); the file below is only an outbox for entries not yet
// synced, so a machine that is offline or loses its disk loses nothing that
// was synced and keeps everything that was not. Graduation itself is the
// owner's config change — this code only reports the streak.
// The list and the streak length live in the factory's routing table.
export const ELIGIBLE_CLASSES = UNATTENDED_CLASSES;
const OUTCOMES = new Set(['accepted-unchanged', 'edited', 'rejected', 'skipped']);

// A lock beside the outbox, held only for the few milliseconds of an append or
// a compaction, so two sessions recording and syncing at once cannot drop
// each other's lines. A lock older than LOCK_STALE_MS was left by a crashed
// process and is taken over.
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
function withOutboxLock(file, fn) {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { force: true }); continue; }
      } catch { continue; }
      if (Date.now() > deadline) throw new Error('the approvals outbox is locked by another session; try again');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

export function approvalsFile(env = process.env) {
  const base = env.XDG_STATE_HOME || join(env.HOME || '', '.local', 'state');
  return join(base, 'repo-butler', 'approvals.jsonl');
}

export function recordApproval({ findingType, actionClass, repo, item, outcome }, { file = approvalsFile(), now = new Date() } = {}) {
  if (!OUTCOMES.has(outcome)) throw new Error(`unknown outcome: ${outcome}`);
  for (const [k, v] of Object.entries({ findingType, actionClass, repo, item })) {
    if (typeof v !== 'string' || !v) throw new Error(`${k} is required`);
  }
  if (!actionClassSpec(actionClass)) throw new Error(`unknown action class: ${actionClass}`);
  const id = `local:${randomUUID()}`;
  withOutboxLock(file, () => appendFileSync(file, `${JSON.stringify({ id, ts: now.toISOString(), source: 'local', findingType, actionClass, repo, item, outcome })}\n`));
  return id;
}

// The outbox's entries, each with an id. Lines written before ids existed get
// one derived from the line itself, so re-sending them stays idempotent.
function readOutbox(file) {
  let lines = [];
  try {
    lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch (err) {
    // Only a missing file is an empty outbox. Anything else could hide a
    // streak-resetting rejection, so it propagates and graduation fails closed.
    if (err.code !== 'ENOENT') throw err;
  }
  const out = [];
  for (const line of lines) {
    // A line that does not parse may be a truncated rejection. Skipping it
    // could graduate a class past it, and compaction would delete it, so it
    // fails the read instead: graduation stays off and the outbox is kept
    // for the owner to repair.
    let entry;
    try { entry = JSON.parse(line); } catch { throw new Error('the approvals outbox has a line that is not valid JSON; repair it by hand'); }
    if (!entry || typeof entry !== 'object') throw new Error('the approvals outbox has a line that is not an entry; repair it by hand');
    const id = typeof entry.id === 'string' ? entry.id : `local:${createHash('sha256').update(line).digest('hex').slice(0, 32)}`;
    out.push({ line, entry: { ...entry, id, source: 'local' } });
  }
  return out;
}

/**
 * What of a local entry may reach the public data branch. A local-guarded
 * class keeps neither repo nor item (its item is a filesystem path and its
 * repo may be a private checkout); any other class keeps the repo only when it
 * is a public portfolio repo, and the item only when it is a number.
 */
export function publishableEntry(entry, publicRepos) {
  const spec = actionClassSpec(entry?.actionClass);
  if (!spec) return null;
  const out = { id: entry.id, ts: entry.ts, source: 'local', actionClass: entry.actionClass, outcome: entry.outcome };
  if (typeof entry.findingType === 'string' && /^[a-z][a-z-]{0,40}$/.test(entry.findingType)) out.findingType = entry.findingType;
  if (spec.station !== 'local-guarded') {
    const name = typeof entry.repo === 'string' ? entry.repo.split('/').pop() : null;
    if (name && publicRepos instanceof Set && publicRepos.has(name)) {
      out.repo = name;
      if (typeof entry.item === 'string' && /^[0-9]{1,9}$/.test(entry.item)) out.item = entry.item;
    }
  }
  return isValidEntry(out) ? out : null;
}

/**
 * Upload the outbox to the shared ledger, then keep only what the ledger does
 * not show. `publicRepos` is the set of public portfolio repo names; an empty
 * set strips every repo, which is the safe direction.
 * @returns {Promise<{ ok: boolean, synced: number, pending: number, reason?: string }>}
 */
export async function syncApprovals({ file = approvalsFile(), store, publicRepos = new Set() } = {}) {
  let outbox;
  try {
    outbox = readOutbox(file);
  } catch (err) {
    return { ok: false, synced: 0, pending: null, reason: err.message };
  }
  if (outbox.length === 0) return { ok: true, synced: 0, pending: 0 };
  const publishable = outbox.map(o => publishableEntry(o.entry, publicRepos)).filter(Boolean);
  const res = await appendTrackRecord(store, publishable);
  if (!res.ok) return { ok: false, synced: 0, pending: outbox.length, reason: res.reason };
  // Drop only what a fresh read shows: a write that silently lost a race must
  // not cost the outbox its entries.
  const after = await readTrackRecord(store);
  if (!after.readable) return { ok: false, synced: 0, pending: outbox.length, reason: after.reason };
  const stored = new Set(after.entries.map(e => e.id));
  // Re-read the outbox now: a `record` that appended while this sync was on
  // the network must keep its line. Only ids the ledger shows are dropped,
  // and an entry that can never be published (an unknown class) stays.
  // Under the lock, so no append lands between this read and the rewrite.
  return withOutboxLock(file, () => {
    const fresh = readOutbox(file);
    const keep = fresh.filter(o => !stored.has(o.entry.id));
    writeFileSync(file, keep.map(o => `${o.line}\n`).join(''));
    return { ok: true, synced: fresh.length - keep.length, pending: keep.length };
  });
}

/**
 * The streak for a class over the shared ledger plus any unsynced local
 * entries. If the shared ledger cannot be read, `graduated` is false whatever
 * the local count says: an outage may make the factory ask more, never less.
 */
export async function approvalStreak(actionClass, { file = approvalsFile(), store = null } = {}) {
  let local;
  try {
    local = readOutbox(file).map(o => o.entry);
  } catch {
    return { streak: 0, eligible: ELIGIBLE_CLASSES.has(actionClass), graduated: false, shared: false, outbox: 'unreadable' };
  }
  const shared = store ? await readTrackRecord(store) : { entries: [], readable: false };
  const ids = new Set(shared.entries.map(e => e.id));
  const all = [...shared.entries, ...local.filter(e => !ids.has(e.id))];
  const streak = classStreak(all, actionClass);
  const eligible = ELIGIBLE_CLASSES.has(actionClass);
  return { streak, eligible, graduated: eligible && shared.readable && streak >= GRADUATION_STREAK, shared: shared.readable };
}

/**
 * Audit every repo directly under the given parents (a child with a `.git`
 * directory; linked worktrees have a `.git` file and are reached through their
 * main checkout).
 */
export function auditDirs(parents, opts) {
  const findings = [];
  for (const parent of parents) {
    if (!existsSync(parent)) continue;
    for (const name of readdirSync(parent).sort()) {
      const dir = join(parent, name);
      try {
        if (!statSync(join(dir, '.git')).isDirectory()) continue;
      } catch {
        continue;
      }
      const finding = readRepo(dir, opts);
      if (finding) findings.push(finding);
    }
  }
  return findings;
}

/**
 * Classify one worktree from its readings. Pure.
 * @returns {{ status: 'main'|'live'|'prunable'|'needs-look', reasons: string[] }}
 */
export function classifyWorktree(r) {
  if (r.isMain) return { status: 'main', reasons: [] };
  if (r.pr?.state === 'OPEN') return { status: 'live', reasons: [] };

  const reasons = [];
  if (r.branch === null) reasons.push('detached HEAD');
  if (r.dirty === null || !r.ignored) reasons.push('could not read working-tree status');
  else {
    if (r.dirty) reasons.push('uncommitted changes');
    if (r.ignored.length) {
      const more = r.ignored.length - IGNORED_SHOWN;
      reasons.push(`${r.ignored.length} ignored path(s) that removal would delete: ${r.ignored.slice(0, IGNORED_SHOWN).map(printable).join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
    }
  }
  if (r.stashOnBranch) reasons.push('a stash references this branch');
  if (r.lockPid !== undefined && r.lockLive) reasons.push('locked by a live process');
  // A session may be working here without a lock: a fresh worktree has no
  // commits and no dirt yet, and would otherwise look merged and forgotten.
  if (r.idleHours === null) reasons.push('could not read when the worktree was last used');
  else if (r.idleHours < MIN_IDLE_HOURS) reasons.push(`used in the last ${MIN_IDLE_HOURS} hours`);

  // Landed: an ancestor of the default branch, or a MERGED PR whose final head
  // contains this tip — equal to it, or a descendant of it when the branch was
  // pushed further after this checkout last moved (squash merges are not
  // ancestors of main). The reader computes containsTip; a CLOSED PR proves
  // nothing landed.
  const prHeadMatches = r.pr?.state === 'MERGED' && r.pr.containsTip === true;
  const landed = r.ancestorOfDefault === true || prHeadMatches;
  if (!landed) {
    if (r.pr?.state === 'CLOSED') reasons.push('PR closed without merging');
    else if (r.pr?.state === 'MERGED') reasons.push('merged PR head differs from the local tip');
    else if (r.ancestorOfDefault === null || r.pr === null) reasons.push('could not establish whether the branch landed');
    else reasons.push('no PR and not merged');
  }

  // A squash-merged PR's source branch is usually deleted, so after
  // `fetch --prune` its commits look unpushed. A merged head containing the tip
  // proves nothing local was left out, so it stands in for remote reachability.
  if (!prHeadMatches) {
    if (r.unpushed === null) reasons.push('could not count unpushed commits');
    else if (r.unpushed > 0) reasons.push(`${r.unpushed} unpushed commit(s)`);
  }

  return reasons.length ? { status: 'needs-look', reasons } : { status: 'prunable', reasons: [] };
}

/**
 * Turn one repo's classified worktrees into a finding, or null when there is
 * nothing to act on. Pure. Commands are single lines, never chained, never
 * forced, and never stash or reset.
 */
export function summariseRepo({ repo, repoDir, slug, worktrees, stashes, mainDirtyCount, mainDetached, staleEntries, unread = [], scriptPath, today }) {
  const prunable = worktrees.filter(w => w.status === 'prunable');
  const needsLook = worktrees.filter(w => w.status === 'needs-look');
  const atRisk = mainDetached || mainDirtyCount > RESCUE_DIRTY_THRESHOLD || stashes.length > RESCUE_STASH_THRESHOLD;

  // Any stash is worth reporting; the threshold only decides whether it is a risk.
  if (!prunable.length && !needsLook.length && !staleEntries.length && !stashes.length && !unread.length && !atRisk) return null;

  const q = shellQuote;
  const commands = [];
  // Naming a branch at a detached HEAD is what keeps its commits reachable.
  // It does nothing for uncommitted files, so dirt alone gets no command:
  // committing someone's work in progress is the owner's call.
  if (mainDetached) {
    const head = worktrees.find(w => w.status === 'main')?.head ?? '';
    commands.push(`git -C ${q(repoDir)} switch -c wip/${today}-${head.slice(0, 7)}-rescue`);
  }
  if (staleEntries.length) commands.push(`git -C ${q(repoDir)} worktree prune`);
  for (const w of prunable) {
    commands.push(`node ${q(scriptPath)} prune ${q(repoDir)} ${q(w.path)} --expect-tip ${w.head}`);
  }

  const parts = [];
  if (prunable.length) parts.push(`${prunable.length} prunable worktree(s)`);
  if (needsLook.length) parts.push(`${needsLook.length} worktree(s) need a look`);
  if (stashes.length) parts.push(`${stashes.length} stash(es)`);
  if (staleEntries.length) parts.push(`${staleEntries.length} stale worktree entr(ies)`);
  if (unread.length) parts.push(`could not read: ${unread.join(', ')}`);
  if (atRisk) {
    const risks = [];
    if (mainDetached) risks.push('on a detached HEAD');
    if (mainDirtyCount > RESCUE_DIRTY_THRESHOLD) risks.push(`${mainDirtyCount} uncommitted files (commit them to a WIP branch)`);
    if (stashes.length > RESCUE_STASH_THRESHOLD) risks.push(`${stashes.length} stashes`);
    parts.push(`checkout at risk of losing work: ${risks.join(', ')}`);
  }

  return {
    type: 'local-hygiene',
    repo,
    slug,
    path: repoDir,
    worktrees,
    stashes,
    staleEntries,
    unread,
    atRisk,
    priority: atRisk ? 'high' : prunable.length ? 'medium' : 'low',
    remediation: {
      executor: 'manual',
      targetFiles: [],
      intent: `Tidy local worktrees and stashes in ${repo}`,
      rationale: `${parts.join(', ')}.`,
      acceptanceCriteria: ['No prunable worktree remains', 'Every needs-look worktree has been inspected by the owner'],
      commands,
    },
  };
}
