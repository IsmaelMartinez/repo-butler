// The factory's shared track record (ADR-016 section 3): one ledger on the
// data branch, fed by the pipeline (outcomes of the butler's own PRs) and by
// the owner's machine (approvals recorded by the apply skill), read for
// graduation readiness by the skill, MCP and the dashboard.
//
// Three properties are load-bearing.
//   - The ledger is written back whole, so an unreadable read must never look
//     like an empty one (the watchlist lesson): reads go through
//     store.readJSONChecked and a write is skipped when the read failed.
//   - Every entry has a stable id, so a re-derived cloud outcome or a re-sent
//     local entry merges instead of duplicating, and a lost write is repaired
//     by the next derivation or sync.
//   - The data branch is public. A repo name enters an entry only when it is
//     proven to be a public portfolio repo; an item is only ever a number.

import { actionClassSpec, applyActionClass, GRADUATION_STREAK } from './factory.js';
import { eligibleRepos } from './governance-repos.js';
import { REPO_NAME_PATTERN } from './safety.js';

export const TRACK_RECORD_PATH = 'snapshots/track-record.json';
export const MAX_ENTRIES = 1000;
// How many new outcomes one run records, and how many PR reads it may spend
// trying. They are separate so that PRs whose outcome cannot be told yet
// (merged_by missing, a commit list that will not read) cost reads but never
// hold the slots that newly closed PRs need.
const MAX_NEW_CLOUD_PER_RUN = 20;
const MAX_CLOUD_READS_PER_RUN = 40;
// Closed PRs read per repo. Butler PRs are rare, so one page of the most
// recently updated is plenty; an older one already has an entry.
const CLOSED_PAGE_SIZE = 50;

export const OUTCOMES = Object.freeze(['accepted-unchanged', 'edited', 'rejected', 'skipped', 'auto-merged']);
const OUTCOME_SET = new Set(OUTCOMES);
const ITEM_PATTERN = /^[0-9]{1,9}$/;
const ID_PATTERN = /^(cloud|local):[A-Za-z0-9._#@-]{1,120}$/;

/** True for an entry that may be stored: known class, outcome and shape. */
export function isValidEntry(e) {
  if (!e || typeof e !== 'object') return false;
  if (typeof e.id !== 'string' || !ID_PATTERN.test(e.id)) return false;
  if (e.source !== 'cloud' && e.source !== 'local') return false;
  if (typeof e.ts !== 'string' || !Number.isFinite(Date.parse(e.ts))) return false;
  if (!actionClassSpec(e.actionClass)) return false;
  if (!OUTCOME_SET.has(e.outcome)) return false;
  if (e.repo !== undefined && (typeof e.repo !== 'string' || !REPO_NAME_PATTERN.test(e.repo))) return false;
  if (e.item !== undefined && (typeof e.item !== 'string' || !ITEM_PATTERN.test(e.item))) return false;
  if (e.findingType !== undefined && (typeof e.findingType !== 'string' || !/^[a-z][a-z-]{0,40}$/.test(e.findingType))) return false;
  return true;
}

/** Only the stored fields, in a fixed order. */
function slim(e) {
  const out = { id: e.id, ts: e.ts, source: e.source, actionClass: e.actionClass, outcome: e.outcome };
  if (e.findingType !== undefined) out.findingType = e.findingType;
  if (e.repo !== undefined) out.repo = e.repo;
  if (e.item !== undefined) out.item = e.item;
  return out;
}

/**
 * Merge incoming entries into existing ones by id. An existing entry wins: a
 * closed PR's outcome is final, and a local entry is written once. Sorted by
 * time, oldest first, and capped to the newest MAX_ENTRIES.
 * @returns {{ entries: object[], added: number }}
 */
export function mergeEntries(existing, incoming) {
  const byId = new Map();
  for (const e of (Array.isArray(existing) ? existing : [])) if (isValidEntry(e)) byId.set(e.id, slim(e));
  let added = 0;
  for (const e of (Array.isArray(incoming) ? incoming : [])) {
    if (!isValidEntry(e) || byId.has(e.id)) continue;
    byId.set(e.id, slim(e));
    added += 1;
  }
  const entries = [...byId.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.id.localeCompare(b.id));
  return { entries: entries.slice(-MAX_ENTRIES), added };
}

/**
 * Trailing run of `accepted-unchanged` for a class, in time order. `edited` and
 * `rejected` reset it; `skipped` and `auto-merged` neither extend nor break
 * it, because nobody judged the action.
 */
export function classStreak(entries, actionClass) {
  let streak = 0;
  const sorted = (Array.isArray(entries) ? entries : [])
    .filter(e => e?.actionClass === actionClass)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  for (const e of sorted) {
    if (e.outcome === 'accepted-unchanged') streak += 1;
    else if (e.outcome === 'edited' || e.outcome === 'rejected') streak = 0;
  }
  return streak;
}

/**
 * Per-class summary for MCP and the dashboard. `ready` means the streak has
 * reached the graduation length for a class that can graduate at all; the
 * graduation itself is always the owner's config change.
 */
export function summarise(entries) {
  const out = {};
  const list = (Array.isArray(entries) ? entries : []).filter(isValidEntry);
  for (const e of list) {
    const spec = actionClassSpec(e.actionClass);
    const c = out[e.actionClass] ??= {
      station: spec.station, graduation: spec.graduation, total: 0,
      outcomes: Object.fromEntries(OUTCOMES.map(o => [o, 0])), last: null,
    };
    c.total += 1;
    c.outcomes[e.outcome] += 1;
    if (!c.last || Date.parse(e.ts) >= Date.parse(c.last.ts)) c.last = { outcome: e.outcome, ts: e.ts };
  }
  for (const [name, c] of Object.entries(out)) {
    c.streak = classStreak(list, name);
    c.target = GRADUATION_STREAK;
    c.ready = c.graduation !== 'never' && c.streak >= GRADUATION_STREAK;
  }
  return out;
}

/**
 * The action class of a butler PR, from its head branch, or null. Roadmap
 * PRs are excluded for the reason butler-pr-audit.js gives: UPDATE pushes onto
 * the same PR every run, so its outcome says nothing about a judged action.
 */
export function butlerActionClass(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('repo-butler/')) return null;
  const rest = ref.slice('repo-butler/'.length);
  if (rest === 'onboard') return 'onboard';
  if (rest.startsWith('apply-')) return applyActionClass(rest.slice('apply-'.length));
  return null;
}

const isBot = user => user?.type === 'Bot' || (typeof user?.login === 'string' && user.login.endsWith('[bot]'));

/**
 * The outcome of a closed butler PR, or null when it cannot be told yet.
 * @param {object} pr — the full PR (merged_at, merged_by)
 * @param {Array|null} commits — its commits, needed only when a person merged it
 */
export function cloudOutcome(pr, commits) {
  if (!pr || pr.state !== 'closed') return null;
  if (!pr.merged_at) return 'rejected';
  if (!pr.merged_by) return null;
  if (isBot(pr.merged_by)) return 'auto-merged';
  if (!Array.isArray(commits) || commits.length === 0 || commits.length >= 100) return null;
  // Unchanged means every commit is the butler's own: authored by the bot
  // that opened the PR. Another automation's commit is an edit, and so is a
  // commit whose author cannot be identified (a self-declared "[bot]" name
  // proves nothing). A merge commit counts too: two parents do not prove it
  // carries no conflict resolution, so a person's "Update branch" reads as
  // an edit. An edit resets the streak, the asking direction.
  const butler = isBot(pr.user) ? pr.user.login : null;
  const edited = !butler || commits.some(c => c?.author?.login !== butler);
  return edited ? 'edited' : 'accepted-unchanged';
}

/**
 * Derive outcomes for butler PRs closed on the public portfolio repos that
 * the ledger does not hold yet. Never throws; a repo whose listing fails is
 * reported in `unread` and simply contributes nothing this run.
 * @returns {Promise<{ entries: object[], unread: string[] }>}
 */
export async function collectCloudOutcomes(gh, owner, repos, { known = new Set(), notBefore = null } = {}) {
  const entries = [];
  const unread = [];
  let budget = MAX_NEW_CLOUD_PER_RUN;
  let reads = MAX_CLOUD_READS_PER_RUN;
  // portfolio.repos only, never privateRepos: these names reach a public branch.
  for (const r of eligibleRepos(repos)) {
    const repo = r.name;
    if (!REPO_NAME_PATTERN.test(repo)) continue;
    let closed;
    try {
      closed = await gh.request(`/repos/${owner}/${repo}/pulls`, { params: { state: 'closed', sort: 'updated', direction: 'desc', per_page: CLOSED_PAGE_SIZE } });
    } catch (err) {
      console.warn(`Track record: closed PRs unreadable for ${repo} (${err.status ?? 'no status'}).`);
      unread.push(repo);
      continue;
    }
    if (!Array.isArray(closed)) { unread.push(repo); continue; }
    for (const listed of closed) {
      if (budget <= 0) break;
      const actionClass = butlerActionClass(listed?.head?.ref);
      if (!actionClass || !Number.isInteger(listed.number)) continue;
      // The branch prefix is forgeable from a fork, so only same-repo heads.
      if (listed.head?.repo?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) continue;
      // One entry per closure, not per PR: a PR closed unmerged, then
      // reopened and merged, was judged twice, and both judgments count.
      const closedAt = Date.parse(listed.closed_at ?? listed.merged_at);
      if (!Number.isFinite(closedAt)) continue;
      const id = `cloud:${repo}#${listed.number}@${Math.floor(closedAt / 1000)}`;
      if (known.has(id)) continue;
      // Once the ledger is full, anything closed before its oldest entry was
      // recorded and evicted: re-deriving it would spend the budget on an
      // entry the write trims straight back out, every run.
      if (notBefore !== null && !(Date.parse(listed.closed_at ?? listed.merged_at) > notBefore)) continue;
      try {
        let outcome;
        if (!listed.merged_at) {
          outcome = cloudOutcome(listed, null);
        } else {
          // Out of detail reads: skip merged PRs this run, but keep recording
          // closures, which need none (a rejection resets a streak).
          if (reads <= 0) continue;
          reads -= 1;
          const pr = await gh.request(`/repos/${owner}/${repo}/pulls/${listed.number}`);
          const commits = pr?.merged_by && !isBot(pr.merged_by)
            ? await gh.request(`/repos/${owner}/${repo}/pulls/${listed.number}/commits`, { params: { per_page: 100 } })
            : null;
          outcome = cloudOutcome(pr, commits);
        }
        if (!outcome) continue;
        budget -= 1;
        entries.push({ id, ts: listed.closed_at ?? listed.merged_at ?? new Date().toISOString(), source: 'cloud', actionClass, outcome, repo, item: String(listed.number) });
      } catch (err) {
        console.warn(`Track record: ${repo}#${listed.number} unreadable (${err.status ?? 'no status'}).`);
      }
    }
  }
  return { entries, unread };
}

/**
 * Read the ledger. `readable: false` means it could not be read, which is
 * never the same as empty. `sha` is the version read, when the store can say.
 * @returns {Promise<{ entries: object[], readable: boolean, sha?: string|null, reason?: string }>}
 */
export async function readTrackRecord(store) {
  const read = store?.readJSONForUpdate ?? store?.readJSONChecked;
  if (!read) return { entries: [], readable: false, reason: 'no store' };
  const res = await read.call(store, TRACK_RECORD_PATH);
  if (!res.readable) return { entries: [], readable: false, reason: res.reason };
  const entries = Array.isArray(res.data?.entries) ? res.data.entries.filter(isValidEntry) : [];
  return { entries, readable: true, sha: res.sha ?? null };
}

const MAX_WRITE_ATTEMPTS = 3;

/**
 * Merge entries into the ledger and write it back. Skips the write, and says
 * so, when the ledger could not be read. Where the store supports it, the
 * write is conditional on the version read, and a conflict (the pipeline and
 * the owner's machine both write this file) re-reads and merges again, so
 * neither writer can erase the other's entries.
 * @returns {Promise<{ ok: boolean, added: number, total: number, reason?: string }>}
 */
export async function appendTrackRecord(store, incoming) {
  const conditional = typeof store?.writeJSONIfMatch === 'function' && typeof store?.readJSONForUpdate === 'function';
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const current = await readTrackRecord(store);
    if (!current.readable) return { ok: false, added: 0, total: 0, reason: current.reason ?? 'unreadable' };
    const { entries, added } = mergeEntries(current.entries, incoming);
    if (added === 0) return { ok: true, added: 0, total: entries.length };
    const value = { schema_version: 'v1', updated_at: new Date().toISOString(), entries };
    if (!conditional) {
      await store.writeJSON(TRACK_RECORD_PATH, value);
      return { ok: true, added, total: entries.length };
    }
    const res = await store.writeJSONIfMatch(TRACK_RECORD_PATH, value, current.sha);
    if (res.ok) return { ok: true, added, total: entries.length };
  }
  return { ok: false, added: 0, total: 0, reason: 'conflict' };
}

/**
 * Pipeline step: derive new cloud outcomes and record them. Never throws, so a
 * failure here cannot cost the governance phase its findings write.
 */
export async function runTrackRecord({ gh, owner, repos, store }) {
  try {
    const current = await readTrackRecord(store);
    if (!current.readable) {
      console.warn(`Track record: ledger unreadable (${current.reason}); not deriving or writing this run.`);
      return { ok: false };
    }
    const full = current.entries.length >= MAX_ENTRIES;
    const notBefore = full ? Math.min(...current.entries.map(e => Date.parse(e.ts))) : null;
    const { entries, unread } = await collectCloudOutcomes(gh, owner, repos, { known: new Set(current.entries.map(e => e.id)), notBefore });
    const res = entries.length ? await appendTrackRecord(store, entries) : { ok: true, added: 0, total: current.entries.length };
    console.log(`Track record: ${res.added} new outcome(s), ${res.total} total${unread.length ? `, ${unread.length} repo(s) unread` : ''}.`);
    return res;
  } catch (err) {
    console.error(`Track record failed: ${err.status ?? err.name}`);
    return { ok: false };
  }
}
