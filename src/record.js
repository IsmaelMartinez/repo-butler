// The butler's memory: an append-only record of what was proposed, decided,
// shipped, released and declined, one file per calendar month at
// snapshots/record-YYYY-MM.json on the public data branch.
//
// This module is the event's shape, its text cleaning, who may see it, and the
// only code that writes it. record-collect.js derives events from GitHub,
// record-ideas.js from the council, record-backfill.js from history.
//
// Four properties are load-bearing.
//   - An event's id and month depend only on the event, so deriving it again
//     lands on the same line of the same file and merges to nothing. That is
//     what makes a re-run, a crash and a second writer harmless.
//   - A month that cannot be read is never written (the watchlist lesson).
//   - Months are written before the position in record-state.json moves, so a
//     run that dies in between is repeated rather than skipped.
//   - The branch is public. Events are keyed by the name a repo was first
//     recorded with, tied to its numeric id in the state file, and every read
//     goes through visibleEvents, which shows only repos public right now.

import { createHash } from 'node:crypto';
import { findBlockedPattern, REPO_NAME_PATTERN } from './safety.js';

export const KINDS = Object.freeze(['proposed', 'decided', 'shipped', 'released', 'declined', 'reopened']);
export const REASONS = Object.freeze([
  'completed', 'not-planned', 'duplicate', 'unmerged', 'governance-declined', // GitHub
  'accepted', // ADR
  'approved', 'watch', 'dismissed', 'unsafe', // council idea ('duplicate' too)
]);
export const ROLES = Object.freeze(['owner', 'butler', 'bot', 'other']);
export const FIELDS = Object.freeze(['id', 'ts', 'repo', 'kind', 'title', 'url', 'by', 'author', 'type', 'reason', 'answers']);

// <repo>#<n> opened; <repo>#<n>@<epoch> closed or merged (the track record's id
// without its `cloud:` prefix, so the two files join); ...r reopened;
// <repo>:<tag>, <repo>:adr-NNN, <repo>:idea-<hash>, each with @<epoch> for a
// later decision about it.
export const ID_PATTERN = /^[A-Za-z0-9._-]{1,100}[#:][A-Za-z0-9._+-]{1,100}(@\d{1,11}r?)?$/;
const TS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const TYPE_PATTERN = /^[a-z]{2,12}!?$/;

export const MAX_TITLE = 120;
export const WITHHELD = '[withheld]';
export const OTHER_REPO = '[other-repo]';

// Not a directory of its own: readJSONForUpdate proves a file absent only from
// a non-empty listing, so the first file of a new directory would read as
// unreadable for ever and the record would never start.
const RECORD_PREFIX = 'snapshots/record-';
const MONTH_FILE = /^record-(\d{4}-\d{2})\.json$/;
export const RECORD_STATE_PATH = 'snapshots/record-state.json';
const MAX_WRITE_ATTEMPTS = 5;
const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });

export const epochOf = ts => Math.floor(Date.parse(ts) / 1000);
export const isoSeconds = t => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
export const shortHash = s => createHash('sha256').update(s).digest('hex').slice(0, 12);
export const pathOf = month => `${RECORD_PREFIX}${month}.json`;
const monthOf = e => e.ts.slice(0, 7);

// --- Text ---

function cleanOnce(text) {
  let t = text.normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]+/gu, ' ') // control, bidi, zero-width, line separators
    .replace(/(?:https?:\/\/|\bwww\.)\S+/gi, '[link]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/@+(?=[A-Za-z0-9])/g, '') // mentions
    .replace(/#(?=\d)/g, 'no. ').replace(/\bGH-(?=\d)/gi, 'no. ') // cross-reference autolinks
    .replace(/</g, '‹').replace(/>/g, '›')
    .replace(/\s+/g, ' ').trim();
  if (t.length > MAX_TITLE) {
    // Whole code points, but measured in UTF-16 units as the limit is.
    const chars = [...t];
    while (chars.join('').length > MAX_TITLE - 1) chars.pop();
    t = `${chars.join('').trimEnd()}…`;
  }
  return t;
}

/**
 * Untrusted text as one line that is inert in Markdown, HTML and GitHub
 * autolinks. Idempotent, because a stored title must survive being cleaned
 * again: text whose cleaning exposes something new is cleaned until it settles.
 */
export function cleanTitle(raw) {
  if (typeof raw !== 'string') return '';
  let t = raw;
  for (let i = 0; i < 5; i++) {
    if (findBlockedPattern(t)) return WITHHELD;
    const next = cleanOnce(t);
    if (next === t) return t;
    t = next;
  }
  return WITHHELD;
}

const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const anyOf = names => [...names].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).map(escapeRegExp).join('|');
const NAME_START = '(?<![A-Za-z0-9_-])';
const NAME_END = '(?![A-Za-z0-9_-])';
// A short plain word ("notes") is ordinary English far more often than a repo.
const isDistinctive = name => /[-_.]/.test(name) || name.length >= 10;

/**
 * A function that takes hidden repo names out of a text.
 *
 * `<owner>/<anything not public>` always goes, known or not. A private name
 * standing alone goes when it is distinctive, with or without a suffix
 * (`secret-thing-v2`), unless that makes it a public repo's name. `exact` names
 * go wherever they stand, ordinary word or not: only for what a reader is
 * shown, because in a stored title the original word could not be got back.
 * `onlyNamed` leaves `<owner>/<unknown>` alone.
 */
export function makeScrubber({ owner, publicNames = [], privateNames = [], exact = [], onlyNamed = false }) {
  const shown = new Set([...publicNames].map(n => n.toLowerCase()));
  const hidden = names => [...names].filter(n => n && !shown.has(n.toLowerCase()));
  const named = hidden(privateNames);
  const distinctive = named.filter(isDistinctive);
  const whole = hidden(exact);
  const other = onlyNamed
    ? (named.length ? `(?:${anyOf(named)})${NAME_END}` : '(?!)')
    : `${shown.size ? `(?!(?:${anyOf(shown)})${NAME_END})` : ''}[A-Za-z0-9._-]+`;
  const qualified = new RegExp(`${NAME_START}${escapeRegExp(owner)}/${other}`, 'gi');
  // A public name is matched first, and kept.
  const words = [
    distinctive.length && `(?:${anyOf(distinctive)})(?![A-Za-z0-9])`,
    whole.length && `(?:${anyOf(whole)})${NAME_END}`,
  ].filter(Boolean);
  const word = words.length
    ? new RegExp(`${NAME_START}(?:${shown.size ? `(?<kept>(?:${anyOf(shown)})${NAME_END})|` : '(?<kept>(?!))|'}${words.join('|')})`, 'gi') : null;
  return text => {
    if (typeof text !== 'string') return '';
    const t = text.replace(qualified, `${owner}/${OTHER_REPO}`);
    return word ? t.replace(word, (match, kept) => (kept === undefined ? OTHER_REPO : match)) : t;
  };
}

// --- Events ---

const rankOf = id => { const m = /#(\d+)/.exec(id); return m ? Number(m[1]) : -1; };
const byAnswer = (a, b) => rankOf(a) - rankOf(b) || (a < b ? -1 : a > b ? 1 : 0);
const byTime = (a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Only the stored fields, in a fixed order, with empty ones left out. */
export function slimEvent(e) {
  const out = {};
  for (const f of FIELDS) {
    const v = f === 'answers' && Array.isArray(e[f]) ? [...new Set(e[f])].sort(byAnswer) : e[f];
    if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)) out[f] = v;
  }
  return out;
}

/** True for an event that may be stored. `repos`: the names allowed right now. */
export function isValidEvent(e, { owner, repos = null }) {
  return !!e && typeof e === 'object' && Object.keys(e).every(k => FIELDS.includes(k))
    && typeof e.id === 'string' && ID_PATTERN.test(e.id)
    // The month in `ts` becomes a file name, so the shape is checked, not just parsed.
    && typeof e.ts === 'string' && TS_PATTERN.test(e.ts) && Number.isFinite(Date.parse(e.ts))
    && typeof e.repo === 'string' && REPO_NAME_PATTERN.test(e.repo) && (!repos || repos.has(e.repo))
    && KINDS.includes(e.kind)
    && typeof e.title === 'string' && e.title.length > 0 && e.title.length <= MAX_TITLE && cleanTitle(e.title) === e.title
    && typeof e.url === 'string' && e.url.startsWith(`https://github.com/${owner}/`) && !/[\s<>"'`]/.test(e.url)
    && (e.by === undefined || ROLES.includes(e.by))
    && (e.author === undefined || ROLES.includes(e.author))
    && (e.type === undefined || (typeof e.type === 'string' && TYPE_PATTERN.test(e.type)))
    && (e.reason === undefined || REASONS.includes(e.reason))
    && (e.answers === undefined || (Array.isArray(e.answers) && e.answers.every(a => typeof a === 'string' && ID_PATTERN.test(a))));
}

/**
 * Merge derived events into a month. History is not edited: a stored event wins
 * over a second derivation of it, except for the two things GitHub can only say
 * later. A link made after the merge is added (never removed), and an owner's
 * `governance-declined` label put on an already closed item makes it declined.
 */
export function mergeEvents(existing, incoming) {
  const byId = new Map(existing.map(e => [e.id, e]));
  let added = 0;
  let amended = 0;
  for (const raw of incoming) {
    const e = slimEvent(raw);
    const held = byId.get(e.id);
    if (!held) {
      byId.set(e.id, e);
      added += 1;
      continue;
    }
    const heldAnswers = Array.isArray(held.answers) ? held.answers : [];
    const late = (e.answers ?? []).filter(a => !heldAnswers.includes(a));
    const declined = e.reason === 'governance-declined' && held.reason !== e.reason;
    if (late.length === 0 && !declined) continue;
    byId.set(e.id, slimEvent({ ...held, answers: [...heldAnswers, ...late], ...(declined ? { kind: 'declined', reason: e.reason } : {}) }));
    amended += 1;
  }
  return { events: [...byId.values()].sort(byTime), added, amended };
}

// --- Writing ---

const isMonthData = d => Array.isArray(d?.events) && d.events.every(e => typeof e?.id === 'string' && typeof e?.ts === 'string');

/**
 * Read, change and conditionally write one JSON file, a bounded number of
 * times. `change(data)` gets null for a file proven absent and returns the new
 * value, or null for "nothing to do". A file that cannot be read, or is not
 * what `accept` expects, is never written.
 * @returns {Promise<{ ok: boolean, wrote?: boolean, reason?: string }>}
 */
async function updateFile(store, path, accept, change, wait) {
  let reason = 'conflict';
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    if (attempt > 0) await wait(attempt * 300);
    const cur = await store.readJSONForUpdate(path);
    if (!cur.readable) return { ok: false, reason: cur.reason ?? 'unreadable' };
    if (cur.data !== null && !accept(cur.data)) return { ok: false, reason: 'malformed' };
    const next = change(cur.data);
    if (next === null) return { ok: true, wrote: false };
    try {
      const res = await store.writeJSONIfMatch(path, next, cur.sha);
      if (res.ok) return { ok: true, wrote: true };
      reason = 'conflict';
    } catch (err) {
      // The write may have landed with its answer lost; the next read tells.
      reason = `write failed (${err.status ?? err.name})`;
    }
  }
  return { ok: false, reason };
}

/**
 * Append events to their months, oldest month first. A month that fails is
 * reported and the others still go ahead, so one damaged file cannot stop the
 * record; the caller must not move the position of a repo with an event in a
 * failed month.
 * @returns {Promise<{ added: number, amended: number, written: string[], failed: Map<string, string>, invalid: number, invalidKinds: string[] }>}
 *   `invalidKinds`: "<repo> <kind>" for each event that cannot be stored; the
 *   repo only when it is one of `repos`, because callers log it.
 */
export async function appendRecord(store, incoming, { owner, repos, wait = pause, betweenWrites = 0 }) {
  const months = new Map();
  const invalidKinds = [];
  for (const raw of incoming) {
    const e = slimEvent(raw);
    if (!isValidEvent(e, { owner, repos })) {
      invalidKinds.push(`${repos.has(e.repo) ? e.repo : 'other'} ${KINDS.includes(e.kind) ? e.kind : 'unknown'}`);
      continue;
    }
    if (!months.has(monthOf(e))) months.set(monthOf(e), []);
    months.get(monthOf(e)).push(e);
  }
  const out = { added: 0, amended: 0, written: [], failed: new Map(), invalid: invalidKinds.length, invalidKinds };
  for (const month of [...months.keys()].sort()) {
    let merged = null;
    const res = await updateFile(store, pathOf(month), isMonthData, data => {
      merged = mergeEvents(data?.events ?? [], months.get(month));
      return merged.added + merged.amended === 0 ? null : { schema_version: 'v1', month, events: merged.events };
    }, wait);
    if (!res.ok) { out.failed.set(month, res.reason); continue; }
    if (!res.wrote) continue;
    out.added += merged.added;
    out.amended += merged.amended;
    out.written.push(month);
    if (betweenWrites) await wait(betweenWrites);
  }
  return out;
}

/** For a log line: what could not be stored, by public repo and kind. */
export const invalidNote = ({ invalid, invalidKinds }) => (invalid ? `, ${invalid} invalid and left out (${[...new Set(invalidKinds)].join(', ')})` : '');

// --- State: which repo is which, and how far each has been read ---

// `{ name, through }`, or `{ withdrawn }` for a repo taken out: no name, as the
// file is public. 'owner' lasts until the owner restores the repo; 'private'
// until GitHub lists it as public again.
const WITHDRAWN = ['owner', 'private'];
const isState = s => !!s && typeof s.repos === 'object' && s.repos !== null && !Array.isArray(s.repos)
  && Object.entries(s.repos).every(([id, r]) => /^\d+$/.test(id) && (WITHDRAWN.includes(r?.withdrawn)
    || (REPO_NAME_PATTERN.test(r?.name ?? '') && (r.through === null || TS_PATTERN.test(r.through ?? '')))));

/**
 * @returns {Promise<{ readable: boolean, state: {repos: object}|null, reason?: string }>}
 *   `state: null` with `readable: true` means the record was never started.
 */
export async function readRecordState(store) {
  const cur = await store.readJSONForUpdate(RECORD_STATE_PATH);
  if (!cur.readable) return { readable: false, state: null, reason: cur.reason ?? 'unreadable' };
  if (cur.data !== null && !isState(cur.data)) return { readable: false, state: null, reason: 'malformed' };
  return { readable: true, state: cur.data };
}

/**
 * The name each public repo is recorded under: the one it was first recorded
 * with, found by numeric id, so a rename never forks its history. A new repo
 * that takes a name another id already holds is refused, not mixed in. A repo
 * the owner withdrew has no key.
 * @returns {{ keys: Map<number, string>, refused: number }}
 */
export function recordKeys(state, repos) {
  const known = state?.repos ?? {};
  const taken = new Set(Object.values(known).map(r => r.name).filter(Boolean));
  const keys = new Map();
  let refused = 0;
  for (const { id, name } of repos) {
    if (known[id]?.withdrawn === 'owner') continue;
    if (known[id]?.name) keys.set(id, known[id].name);
    else if (taken.has(name)) refused += 1;
    else keys.set(id, name);
  }
  return { keys, refused };
}

/**
 * Give each repo its entry before any of its events is written: only an entry
 * lets a repo that turns private be found and withdrawn.
 * @param {[number, string][]} entries  id and key
 * @returns {Promise<{ ok: boolean, held: Set<string>, reason?: string }>}
 *   `held`: the keys the file now ties to these ids. Not among them: a repo
 *   withdrawn, or whose name was taken, since the state was read.
 */
export async function registerRepos(store, entries, { wait = pause } = {}) {
  let after = {};
  const res = await updateFile(store, RECORD_STATE_PATH, isState, data => {
    after = { ...data?.repos };
    let changed = false;
    for (const [id, key] of entries) {
      if (after[id]?.name || after[id]?.withdrawn === 'owner' || Object.values(after).some(r => r.name === key)) continue;
      after[id] = { name: key, through: null };
      changed = true;
    }
    return changed ? { schema_version: 'v1', repos: after } : null;
  }, wait);
  const held = new Set(res.ok ? entries.filter(([id, key]) => after[id]?.name === key).map(([, key]) => key) : []);
  return { ok: res.ok, held, ...(res.ok ? {} : { reason: res.reason }) };
}

/** Move positions forward. Never moves one back: another run may have got further. */
export function advanceRecordState(store, moves, { wait = pause } = {}) {
  return updateFile(store, RECORD_STATE_PATH, isState, data => {
    const repos = { ...data?.repos };
    let changed = data === null;
    for (const { id, key, through } of moves) {
      const held = repos[id];
      if (held?.withdrawn === 'owner') continue;
      if (held?.name ? held.name !== key : Object.values(repos).some(r => r.name === key)) continue;
      if (held?.through && held.through >= through) continue;
      repos[id] = { name: key, through };
      changed = true;
    }
    return changed ? { schema_version: 'v1', repos } : null;
  }, wait);
}

// --- Visibility ---

const belongsTo = key => id => id.startsWith(`${key}#`) || id.startsWith(`${key}:`);

// `events` without what names `keys`: their own events, links to them, and
// their names in other events' titles.
function withoutRepos(events, keys, scrub) {
  const hiddenIds = [...keys].map(belongsTo);
  return events.filter(e => !keys.has(e.repo) && !hiddenIds.some(f => f(e.id))).map(e => {
    const title = typeof e.title === 'string' ? cleanTitle(scrub(e.title)) : e.title;
    const links = Array.isArray(e.answers) ? e.answers.filter(a => !hiddenIds.some(f => f(String(a)))) : null;
    if (title === e.title && (!links || links.length === e.answers.length)) return e;
    return slimEvent({ ...e, title, ...(links ? { answers: links } : {}) });
  });
}

/**
 * What a reader may show: the only way events should leave the record.
 *
 * A repo that is not public right now is hidden at once, whether or not its
 * events have been withdrawn from the files yet. A renamed repo appears under
 * its current name. The branch is unprotected, so invalid events are dropped.
 * An idea generated again months later has the same `proposed` id in two
 * files; the earliest is the proposal.
 * @param {object[]} events
 * @param {{ owner: string, state: object|null, repos: {id:number,name:string,private?:boolean}[], privateNames?: string[] }} now
 */
export function visibleEvents(events, { owner, state, repos, privateNames = [] }) {
  const shown = repos.filter(r => !r.private);
  const current = new Map(shown.map(r => [String(r.id), r.name]));
  const nameOf = new Map(shown.map(r => [r.name, r.name]));
  const hidden = new Set();
  const names = new Map(repos.map(r => [String(r.id), r.name]));
  const masked = new Set();
  // Its name today, unless a public repo has taken it.
  const mask = id => {
    if (names.has(id) && !shown.some(r => r.name === names.get(id) && String(r.id) !== id)) masked.add(names.get(id));
  };
  for (const [id, r] of Object.entries(state?.repos ?? {})) {
    if (r.withdrawn) {
      if (r.withdrawn === 'owner' || !current.has(id)) mask(id);
    } else if (current.has(id)) nameOf.set(r.name, current.get(id));
    else { hidden.add(r.name); mask(id); }
  }
  const scrub = makeScrubber({ owner, publicNames: shown.map(r => r.name).filter(n => !masked.has(n)), privateNames, exact: [...hidden, ...masked] });
  const seen = new Set();
  const usable = events.filter(e => typeof e?.id === 'string' && typeof e.ts === 'string');
  return withoutRepos([...usable].sort(byTime), new Set([...hidden, ...masked]), scrub).filter(e => {
    if (!nameOf.has(e.repo) || seen.has(e.id) || !isValidEvent(e, { owner })) return false;
    seen.add(e.id);
    return true;
  }).map(e => {
    const name = nameOf.get(e.repo);
    if (name === e.repo) return e;
    const old = `https://github.com/${owner}/${e.repo}/`;
    return { ...e, repo: name, url: e.url.startsWith(old) ? `https://github.com/${owner}/${name}/${e.url.slice(old.length)}` : e.url };
  });
}

/** The months on the branch, oldest first, or null when they cannot be listed. */
export async function listRecordMonths(store) {
  const names = await store.listSnapshotFiles();
  return names === null ? null : names.map(n => MONTH_FILE.exec(n)?.[1]).filter(Boolean).sort();
}

/**
 * Take a repo out of the files: its events, links to them, its names in other
 * titles where they can only mean the repo, and last its entry in the state
 * file, so a run that stops half way is picked up by the next one. A name that
 * is an ordinary word stays in other repos' titles: changing it there could not
 * be undone, and visibleEvents hides it from readers. The branch's git history
 * still holds what was there.
 * `names`: other names it goes by; `publicNames`: the repos still public;
 * `by`: 'owner' or 'private', the marker left in place of its entry.
 * @returns {Promise<{ ok: boolean, removed: number, files: number, reason?: string }>}
 */
export async function withdrawRepo(store, { owner, id, key, names = [], publicNames, by = 'private', dryRun = false, wait = pause }) {
  const out = { ok: false, removed: 0, files: 0 };
  const months = await listRecordMonths(store);
  if (months === null) return { ...out, reason: 'unreadable' };
  const scrub = makeScrubber({ owner, publicNames, privateNames: [key, ...names], onlyNamed: true });
  let failed = null;
  for (const month of months) {
    let removed = 0;
    let touched = false;
    const res = await updateFile(store, pathOf(month), isMonthData, data => {
      if (data === null) return null;
      const events = withoutRepos(data.events, new Set([key]), scrub);
      removed = data.events.length - events.length;
      touched = removed > 0 || events.some((e, i) => e !== data.events[i]);
      return touched && !dryRun ? { ...data, events } : null;
    }, wait);
    if (!res.ok) { failed ??= res.reason; continue; }
    out.removed += removed;
    if (touched) out.files += 1;
  }
  if (failed) return { ...out, reason: failed };
  if (dryRun) return { ...out, ok: true };
  const res = await updateFile(store, RECORD_STATE_PATH, isState, data => {
    if (data === null || data.repos[id]?.withdrawn === by) return null;
    return { ...data, repos: { ...data.repos, [id]: { withdrawn: by } } };
  }, wait);
  return { ...out, ok: res.ok, ...(res.ok ? {} : { reason: res.reason }) };
}

/** Undo a withdrawal: the next run records the repo from the beginning. */
export async function restoreRepo(store, id, { wait = pause } = {}) {
  return updateFile(store, RECORD_STATE_PATH, isState, data => {
    if (!data?.repos[id]?.withdrawn) return null;
    const { [id]: _marker, ...repos } = data.repos;
    return { ...data, repos };
  }, wait);
}
