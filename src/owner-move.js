// Owner-move detector (factory Phase 3, design section 1; ADR-016 section 5).
// For every eligible repo, the open issues and PRs whose next move is the
// owner's, decided from the comment trail rather than from labels.
//
// Accuracy beats coverage. The factory design's anti-goal is "a queue that
// cries wolf": if items that are really the author's move show up here, the
// owner stops reading it. So every uncertain read leaves an item OUT:
//   - a listing that may be truncated makes the whole repo unread;
//   - an item whose comment history cannot be read is left out, not guessed;
//   - a push since the owner's review is timed by the PR's updated_at, which
//     can only understate how long it has waited.
//
// It ships in soak (ADR-016): findings carry `soak: true` until the owner sets
// `owner-move: dispatch: true`, and factory.js stationFor keeps a soaking
// finding report-only. No title or body is stored, because findings reach MCP
// clients: an item is its number, kind, reason, waiting time and safe labels.

import { eligibleRepos, listOpenPRs } from './governance-repos.js';
import { REPO_NAME_PATTERN } from './safety.js';
import { actionsStateOn } from './release-pending.js';

const DAY_MS = 86_400_000;
// Above this, a listing may be truncated, and a truncated listing could hide
// the very comment that decides whose move it is.
const MAX_OPEN_ITEMS = 300;
const MAX_WINDOW_COMMENTS = 1000;
const MAX_ITEM_COMMENTS = 300;
// Full-history reads for long-quiet items, per repo per run.
const MAX_QUIET_READS = 60;
const SAFE_LABEL = /^[A-Za-z0-9 _.:/()-]{1,50}$/;

export const OWNER_MOVE_REASONS = Object.freeze(['stale-closing', 'ci-approval-needed', 'pushed-since-review', 'approved-unmerged', 'reporter-replied', 'no-response']);

/** Thresholds and lists from `owner-move:` in .github/roadmap.yml. */
export function ownerMoveConfig(config) {
  const c = config?.['owner-move'] ?? {};
  const int = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);
  const ignore = typeof c.ignore_actors === 'string' ? c.ignore_actors : '';
  return {
    dispatch: c.dispatch === true,
    graceDays: int(c.grace_days, 2),
    highAfterDays: int(c.high_after_days, 7),
    authorStaleDays: int(c.author_stale_days, 14),
    windowDays: int(c.comment_window_days, 60),
    ignoreActors: new Set(ignore.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)),
    staleLabel: typeof c.stale_label === 'string' && c.stale_label ? c.stale_label.toLowerCase() : 'stale',
    workers: config?.['factory-workers'] ?? {},
  };
}

/** The worker skill for a repo: its factory-workers entry, else pr-maintainer. */
export function workerFor(repo, workers) {
  const w = workers?.[repo];
  return typeof w === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(w) ? w : 'pr-maintainer';
}

const lower = s => (typeof s === 'string' ? s.toLowerCase() : '');
const days = (from, now) => Math.max(0, Math.floor((now - Date.parse(from)) / DAY_MS));

function isBotUser(user, ignore) {
  if (!user) return true;
  if (user.type === 'Bot') return true;
  const login = lower(user.login);
  return !login || login.endsWith('[bot]') || ignore.has(login);
}

const labelNames = item => (Array.isArray(item?.labels) ? item.labels : [])
  .map(l => (typeof l === 'string' ? l : l?.name))
  .filter(n => typeof n === 'string');

/**
 * Whose move is one item? Pure.
 * @param {object} args
 * @param {object} args.item — the /issues entry (issue or PR)
 * @param {object|null} args.pr — the /pulls entry for a PR (head sha, draft)
 * @param {Array} args.comments — the item's conversation comments, all of them
 * @param {Array} args.reviews — the PR's reviews ([] for an issue)
 * @param {string} args.owner — the owner's login
 * @param {Set<string>} args.approvalShas — head shas with runs awaiting approval
 * @param {object} args.cfg — ownerMoveConfig()
 * @param {number} args.now
 * @returns {{ ownerMove?: { reason: string, since: string }, authorStale?: { since: string } } | null}
 */
export function classifyItem({ item, pr, comments, reviews, owner, approvalShas, cfg, now }) {
  const ignore = cfg.ignoreActors;
  if (!item?.user || isBotUser(item.user, ignore)) return null; // bot PRs belong to other detectors
  const isPR = Boolean(item.pull_request);
  if (isPR && (pr?.draft || item.draft)) return null; // the author is still working
  const ownerL = lower(owner);
  const isOwner = login => lower(login) === ownerL;
  const ownerAuthored = isOwner(item.user.login);

  const humanComments = (Array.isArray(comments) ? comments : [])
    .filter(c => c?.created_at && !isBotUser(c.user, ignore))
    .map(c => ({ at: c.created_at, login: c.user.login, kind: 'comment' }));
  const humanReviews = (Array.isArray(reviews) ? reviews : [])
    .filter(r => r?.submitted_at && r.state !== 'PENDING' && !isBotUser(r.user, ignore))
    .map(r => ({ at: r.submitted_at, login: r.user.login, kind: 'review', state: r.state, commit: r.commit_id }));
  const events = [{ at: item.created_at, login: item.user.login, kind: 'open' }, ...humanComments, ...humanReviews]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const last = events.at(-1);
  const ownerEvents = events.filter(e => isOwner(e.login));
  const lastOwner = ownerEvents.at(-1);
  const lastOwnerReview = humanReviews.filter(r => isOwner(r.login)).at(-1);
  // The owner's standing decision: a later COMMENTED review does not revoke
  // an approval or a change request, so it is tracked apart from the latest
  // review of any kind.
  const decision = humanReviews.filter(r => isOwner(r.login) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)).at(-1);
  const head = pr?.head?.sha;
  const authorSpokeAfter = at => events.some(e => e.kind !== 'open' && lower(e.login) === lower(item.user.login) && Date.parse(e.at) > Date.parse(at));

  // The stale bot has warned when the newest comment of all is a bot's and
  // says so, or when the item carries the stale label.
  const allComments = (Array.isArray(comments) ? comments : []).filter(c => c?.created_at)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const newest = allComments.at(-1);
  const staleWarned = labelNames(item).some(n => lower(n) === cfg.staleLabel)
    || Boolean(newest && isBotUser(newest.user, ignore) && /\bstale\b/i.test(newest.body ?? ''));

  let move = null;
  if (isPR && !ownerAuthored && head && approvalShas.has(head)) {
    move = { reason: 'ci-approval-needed', since: pr.updated_at ?? item.updated_at };
  } else if (isPR && !ownerAuthored && lastOwnerReview && lastOwnerReview.commit && head && lastOwnerReview.commit !== head
    && lastOwner === lastOwnerReview) {
    // Pushed since the owner's latest review, and the owner has not said
    // anything since. updated_at is at or after the push, so this understates.
    // Never on the owner's own PR: their own push hands nothing to them.
    move = { reason: 'pushed-since-review', since: pr.updated_at ?? item.updated_at };
  } else if (isPR && !ownerAuthored && decision?.state === 'APPROVED' && decision.commit === head
    && days(decision.at, now) > cfg.graceDays) {
    // The owner's latest review approved the current head; a comment since
    // ("merging after the release") does not hand anything back.
    // Approved on the current head and never merged: the merge is the owner's.
    move = { reason: 'approved-unmerged', since: decision.at };
  } else if (isPR && decision?.state === 'CHANGES_REQUESTED' && decision.commit === head && lastOwner.kind === 'review'
    && !authorSpokeAfter(decision.at)) {
    move = null; // the author's move, until the author answers
  } else if (last && !isOwner(last.login)) {
    if (ownerEvents.length === 0 && !ownerAuthored) {
      if (days(item.created_at, now) > cfg.graceDays) move = { reason: 'no-response', since: item.created_at };
    } else if (lastOwner) {
      // Who answered since the owner's last word? On someone else's item only
      // its author can hand the move back: a drive-by "+1" after the owner
      // asked the reporter for logs does not. On the owner's own item, any
      // other person's reply is the owner's to answer.
      const after = events.filter(e => e.kind !== 'open' && Date.parse(e.at) > Date.parse(lastOwner.at) && !isOwner(e.login));
      const answer = ownerAuthored ? after[0] : after.find(e => lower(e.login) === lower(item.user.login));
      if (answer) move = { reason: 'reporter-replied', since: answer.at };
    } else if (ownerAuthored && last.kind !== 'open') {
      move = { reason: 'reporter-replied', since: events.find(e => !isOwner(e.login))?.at ?? last.at };
    }
  }

  if (move) {
    if (staleWarned) move = { ...move, reason: 'stale-closing' };
    return { ownerMove: move };
  }
  // The author owes a move. Worth a nudge only on someone else's PR, after a
  // long silence since the owner's last word, and never after an approval:
  // an approved PR waits on the owner, whatever its age.
  // Only the author's own silence counts: a bystander's "+1" does not hand
  // the move back, so it must not hide the PR from this list either.
  const approvedHead = decision?.state === 'APPROVED' && decision.commit === head;
  if (isPR && !ownerAuthored && lastOwner && !approvedHead && days(lastOwner.at, now) > cfg.authorStaleDays
    && !authorSpokeAfter(lastOwner.at)) {
    return { authorStale: { since: lastOwner.at } };
  }
  return null;
}

/** high, medium or low, from the items (authorStale never raises it). */
export function ownerMovePriority(items, authorStale, cfg) {
  if (items.some(i => i.reason === 'stale-closing'
    || (i.labels.some(l => lower(l) === 'bug') && i.waitingDays > cfg.graceDays)
    || i.waitingDays > cfg.highAfterDays)) return 'high';
  if (items.length > 0) return 'medium';
  return authorStale.length > 0 ? 'low' : null;
}

async function listCapped(gh, path, params, cap) {
  const rows = await gh.paginate(path, { params, max: cap + 1 });
  if (rows.length > cap) throw Object.assign(new Error('listing may be truncated'), { code: 'TRUNCATED' });
  return rows;
}

// Every page of a wrapped runs listing, checked against its total_count: a
// head on an unread page would never be nominated, and its PR would read as
// waiting on its author. A missing count, a short page or too many pages
// throws, and the repo is reported unread.
const MAX_RUN_PAGES = 5;
async function readAllRuns(gh, path, params) {
  const runs = [];
  for (let page = 1; page <= MAX_RUN_PAGES; page++) {
    const res = await gh.request(path, { params: { ...params, per_page: 100, page } });
    const batch = res?.workflow_runs;
    const total = res?.total_count;
    if (!Array.isArray(batch) || !Number.isInteger(total) || total < 0) throw Object.assign(new Error('malformed runs page'), { code: 'NON_ARRAY_PAGE' });
    runs.push(...batch);
    if (runs.length >= total) return runs;
    if (batch.length === 0) break;
  }
  throw Object.assign(new Error('runs listing incomplete'), { code: 'TRUNCATED' });
}

async function scanRepo(gh, owner, repo, { openPRs, cfg, now }) {
  const sinceIso = new Date(now - cfg.windowDays * DAY_MS).toISOString();
  const [open, windowComments, prs, runs] = await Promise.all([
    listCapped(gh, `/repos/${owner}/${repo}/issues`, { state: 'open' }, MAX_OPEN_ITEMS),
    listCapped(gh, `/repos/${owner}/${repo}/issues/comments`, { since: sinceIso, sort: 'created', direction: 'asc' }, MAX_WINDOW_COMMENTS),
    listOpenPRs(gh, owner, repo, openPRs),
    readAllRuns(gh, `/repos/${owner}/${repo}/actions/runs`, { status: 'action_required', event: 'pull_request' }),
  ]);
  const approvalShas = new Set(runs.map(r => r?.head_sha).filter(Boolean));
  const prByNumber = new Map((Array.isArray(prs) ? prs : []).map(p => [p.number, p]));

  const byIssue = new Map();
  for (const c of windowComments) {
    const n = Number(String(c?.issue_url ?? '').split('/').pop());
    if (Number.isInteger(n)) byIssue.set(n, [...(byIssue.get(n) ?? []), c]);
  }

  const items = [];
  const authorStale = [];
  let unreadItems = 0;
  let quietReads = 0;
  for (const item of open) {
    if (!Number.isInteger(item?.number) || !item.user || isBotUser(item.user, cfg.ignoreActors)) continue;
    const isPR = Boolean(item.pull_request);
    const pr = isPR ? prByNumber.get(item.number) ?? null : null;
    if (isPR && !pr) { unreadItems += 1; continue; } // no head to judge by
    if (isPR && pr.draft) continue;
    let comments = byIssue.get(item.number) ?? [];
    // The window is a shortcut. An item with comments but none in the window
    // could still hold an old question from the owner, so read its history;
    // and an item whose window holds fewer comments than it has might have
    // its decisive comment just outside it.
    const count = Number.isInteger(item.comments) ? item.comments : 0;
    if (count > comments.length) {
      if (quietReads >= MAX_QUIET_READS) { unreadItems += 1; continue; }
      quietReads += 1;
      try {
        comments = await listCapped(gh, `/repos/${owner}/${repo}/issues/${item.number}/comments`, {}, MAX_ITEM_COMMENTS);
      } catch {
        unreadItems += 1;
        continue;
      }
    }
    let reviews = [];
    let confirmedShas = new Set();
    if (isPR) {
      try {
        reviews = await listCapped(gh, `/repos/${owner}/${repo}/pulls/${item.number}/reviews`, {}, MAX_ITEM_COMMENTS);
        // Replies in inline review threads are part of the trail too: a
        // contributor who answers there has answered.
        const inline = await listCapped(gh, `/repos/${owner}/${repo}/pulls/${item.number}/comments`, {}, MAX_ITEM_COMMENTS);
        comments = [...comments, ...inline];
      } catch {
        unreadItems += 1;
        continue;
      }
      // The action_required listing keeps runs a later close-and-reopen or
      // approval superseded, so a candidate is confirmed on the latest run of
      // each workflow on that head, the rule release-pending uses.
      if (pr.head?.sha && approvalShas.has(pr.head.sha)) {
        const actions = await actionsStateOn(gh, owner, repo, pr.head.sha);
        if (!actions) { unreadItems += 1; continue; }
        if (actions.state === 'awaiting-approval') confirmedShas = new Set([pr.head.sha]);
      }
    }
    const verdict = classifyItem({ item, pr, comments, reviews, owner, approvalShas: confirmedShas, cfg, now });
    const labels = labelNames(item).filter(n => SAFE_LABEL.test(n)).slice(0, 10);
    if (verdict?.ownerMove) {
      items.push({ kind: isPR ? 'pr' : 'issue', number: item.number, reason: verdict.ownerMove.reason, waitingDays: days(verdict.ownerMove.since, now), labels });
    } else if (verdict?.authorStale) {
      authorStale.push({ kind: 'pr', number: item.number, waitingDays: days(verdict.authorStale.since, now), labels });
    }
  }
  // A stale-closing item always sorts first: it is the one that disappears.
  const staleFirst = i => (i.reason === 'stale-closing' ? 0 : 1);
  items.sort((a, b) => staleFirst(a) - staleFirst(b) || b.waitingDays - a.waitingDays || a.number - b.number);
  authorStale.sort((a, b) => b.waitingDays - a.waitingDays || a.number - b.number);
  return { items, authorStale, unreadItems };
}

/**
 * Detect owner-move findings across the eligible (public, active) repos.
 * Never throws: a repo that cannot be read in full is reported in `unread`
 * and yields no finding, never a partial one.
 * @returns {Promise<{ findings: object[], unread: string[] }>}
 */
export async function detectOwnerMoves(gh, owner, repos, { openPRs = null, config = null, now = Date.now() } = {}) {
  const cfg = ownerMoveConfig(config);
  const findings = [];
  const unread = [];
  // portfolio.repos only, never privateRepos (see AGENTS.md's private-repo section).
  for (const r of eligibleRepos(Array.isArray(repos) ? repos : [])) {
    const repo = r.name;
    if (!REPO_NAME_PATTERN.test(repo)) continue;
    try {
      const { items, authorStale, unreadItems } = await scanRepo(gh, owner, repo, { openPRs, cfg, now });
      const raw = ownerMovePriority(items, authorStale, cfg);
      if (!raw) {
        // Nothing to list, but items went unread: say so, or a partial scan
        // would look the same as a clean, empty queue.
        if (unreadItems > 0) {
          console.warn(`Owner-move: ${repo} has ${unreadItems} unread item(s) and nothing listed.`);
          unread.push(repo);
        }
        continue;
      }
      // While soaking, a report-only list must not flip the dashboard to
      // "attention" (a high finding does), so it is capped at medium, as G12
      // caps the butler's own stale PRs.
      const priority = !cfg.dispatch && raw === 'high' ? 'medium' : raw;
      findings.push({
        type: 'owner-move',
        repo,
        items,
        authorStale,
        ...(unreadItems ? { unreadItems } : {}),
        worker: workerFor(repo, cfg.workers),
        soak: !cfg.dispatch,
        priority,
      });
    } catch (err) {
      console.warn(`Owner-move: ${repo} unread (${err.status ?? err.code ?? 'no status'}).`);
      unread.push(repo);
    }
  }
  return { findings, unread };
}
