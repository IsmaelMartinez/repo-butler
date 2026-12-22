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
//   - The branch is public. Every write goes through publish(), which asks
//     GitHub what is public at that moment, and every read through
//     visibleEvents. Events are keyed by the name a repo was first recorded
//     with, tied to its numeric id in the state file.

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

export const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const anyOf = names => [...names].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).map(escapeRegExp).join('|');
const NAME_START = '(?<![A-Za-z0-9_-])';
// A dot ends a name only when nothing follows it: `app.docs` is not `app`.
const NAME_END = '(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])';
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

/** True for an event of the right shape. Whose events may be stored is publish()'s to say. */
export function isValidEvent(e, { owner }) {
  return !!e && typeof e === 'object' && Object.keys(e).every(k => FIELDS.includes(k))
    && typeof e.id === 'string' && ID_PATTERN.test(e.id)
    // The month in `ts` becomes a file name, so the shape is checked, not just parsed.
    && typeof e.ts === 'string' && TS_PATTERN.test(e.ts) && Number.isFinite(Date.parse(e.ts))
    && typeof e.repo === 'string' && REPO_NAME_PATTERN.test(e.repo)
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

// --- Who may be named ---

const keyOfId = id => /^([^#:]*)[#:]/.exec(id)?.[1];

// One event as it may appear where only the repos `keep` accepts exist and
// `scrub` takes out the names that must not be there. Null when it is not one
// of theirs. A name in a link's path (a tag, a file) shortens the link.
function cleared(e, keep, scrub) {
  if (!keep(e.repo) || !keep(keyOfId(e.id))) return null;
  const title = cleanTitle(scrub(e.title)) || '[untitled]';
  const [, root, rest] = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/?(.*)$/.exec(e.url) ?? [null, e.url, ''];
  const plain = decode(rest);
  const url = scrub(plain) === plain && !findBlockedPattern(plain) ? e.url : `${root}${rest.startsWith('releases/') ? '/releases' : ''}`;
  return slimEvent({ ...e, title, url, answers: Array.isArray(e.answers) ? e.answers.filter(a => keep(keyOfId(String(a)))) : undefined });
}
const decode = s => { try { return decodeURIComponent(s); } catch { return s; } };

/**
 * What may be named, from the state file and the repos as they are now: the one
 * rule both the writer and every reader use.
 *
 * `keys` maps the name a repo is recorded under to its name today, for each
 * recorded repo that is public and not withdrawn. Everything else this knows of
 * is hidden. A reader (`reading`) also hides ordinary words that are the name of
 * a repo once recorded; a stored title keeps them, since they could not be put
 * back.
 * @param {{id:number,name:string,private?:boolean}[]} repos
 */
function gateFor({ owner, state, repos, privateNames = [], reading = false }) {
  const listed = new Map(repos.map(r => [String(r.id), r]));
  const shown = new Map(repos.filter(r => !r.private).map(r => [String(r.id), r.name]));
  const keys = new Map();
  const once = [];
  for (const [id, r] of Object.entries(state?.repos ?? {})) {
    if (!r.withdrawn && shown.has(id)) { keys.set(r.name, shown.get(id)); continue; }
    once.push(r.name, listed.get(id)?.name);
    shown.delete(id);
  }
  const hidden = [...privateNames, ...repos.filter(r => r.private).map(r => r.name), ...once].filter(Boolean);
  const scrub = makeScrubber({ owner, publicNames: [...shown.values()], privateNames: hidden, exact: reading ? once : [] });
  return { keys, pass: e => cleared(e, key => keys.has(key), scrub) };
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
export function visibleEvents(events, { owner, state, repos, privateNames }) {
  const { keys, pass } = gateFor({ owner, state, repos, privateNames, reading: true });
  const seen = new Set();
  return events.filter(e => isValidEvent(e, { owner })).sort(byTime).map(pass).filter(e => {
    if (!e || seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  }).map(e => {
    const name = keys.get(e.repo);
    const old = `https://github.com/${owner}/${e.repo}`;
    const moved = name !== e.repo && (e.url === old || e.url.startsWith(`${old}/`));
    return { ...e, repo: name, url: moved ? `https://github.com/${owner}/${name}${e.url.slice(old.length)}` : e.url };
  });
}

// --- Files. Nothing outside this module writes them; publish() is the way in. ---

const isMonthData = d => Array.isArray(d?.events) && d.events.every(e => typeof e?.id === 'string' && typeof e?.ts === 'string');

// `{ name, through }`, or `{ withdrawn }` for a repo taken out, which keeps its
// `name` and `since` until its events are certain to be gone. 'owner' lasts
// until the owner restores the repo; 'private' until GitHub lists it as public.
const WITHDRAWN = ['owner', 'private'];
const isState = s => !!s && typeof s.repos === 'object' && s.repos !== null && !Array.isArray(s.repos)
  && Object.entries(s.repos).every(([id, r]) => /^\d+$/.test(id)
    && (REPO_NAME_PATTERN.test(r?.name ?? '') || (WITHDRAWN.includes(r?.withdrawn) && r.name === undefined))
    && (r.withdrawn !== undefined ? WITHDRAWN.includes(r.withdrawn) && (!r.name || TS_PATTERN.test(r.since ?? ''))
      : r.through === null || TS_PATTERN.test(r.through ?? '')));

// Only `reason: 'absent'` is a file that is not there: one holding JSON null
// reads as null data too, and is damaged.
async function readChecked(store, path, accept) {
  const cur = await store.readJSONForUpdate(path);
  if (!cur.readable) return { ok: false, reason: cur.reason ?? 'unreadable' };
  if (cur.data === null ? cur.reason !== 'absent' : !accept(cur.data)) return { ok: false, reason: 'malformed' };
  return { ok: true, data: cur.data, sha: cur.sha };
}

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
    const cur = await readChecked(store, path, accept);
    if (!cur.ok) return cur;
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

// Change repos' entries. `change(repos)` edits its copy and says whether it did.
// Returns the entries as they are afterwards.
async function updateState(store, change, { wait, dryRun = false }) {
  let repos = {};
  const res = await updateFile(store, RECORD_STATE_PATH, isState, data => {
    repos = { ...data?.repos };
    return change(repos) && !dryRun ? { schema_version: 'v1', repos } : null;
  }, wait);
  return { ...res, state: { repos } };
}

/**
 * The state, or why nothing may be recorded now: the record was never started,
 * its state cannot be read, or the private repos whose names must stay out are
 * not all known.
 */
export async function readyState(store, portfolio) {
  if (!portfolio?.repos || !portfolio.privateReposKnown) return { problem: 'private repos not all known' };
  const cur = await readChecked(store, RECORD_STATE_PATH, isState);
  if (!cur.ok) return { problem: `state ${cur.reason}` };
  return cur.data ? { state: cur.data } : { state: null, problem: 'not started' };
}

/**
 * The name each public repo is recorded under: the one it was first recorded
 * with, found by numeric id, so a rename never forks its history. A new repo
 * that takes a name another id already holds is refused, not mixed in. A repo
 * the owner withdrew, or that is still being taken out, has no key.
 * @returns {{ keys: Map<number, string>, refused: number }}
 */
export function recordKeys(state, repos) {
  const known = state?.repos ?? {};
  const taken = new Set(Object.values(known).map(r => r.name).filter(Boolean));
  const keys = new Map();
  let refused = 0;
  for (const { id, name } of repos) {
    const held = known[id];
    if (held?.withdrawn === 'owner' || (held?.withdrawn && held.name)) continue;
    if (held?.name) keys.set(id, held.name);
    else if (taken.has(name)) refused += 1;
    else keys.set(id, name);
  }
  return { keys, refused };
}

// The listed repos as GitHub has them this second: under the same name, the
// same id, and public. The listing they come from is minutes old by now.
async function liveRepos(query, owner, { repos, privateRepos = [] }) {
  const names = repos.map((_, n) => `$n${n}:String!`).join(',');
  const aliases = repos.map((_, n) => `a${n}: repository(owner:$o, name:$n${n}) { databaseId isPrivate }`).join('\n');
  const data = repos.length ? await query(`query($o:String!,${names}) { ${aliases} }`, { o: owner, ...Object.fromEntries(repos.map((r, n) => [`n${n}`, r.name])) }) : {};
  return [
    ...repos.map((r, n) => ({ id: r.id, name: r.name, private: data[`a${n}`]?.isPrivate !== false || data[`a${n}`].databaseId !== r.id })),
    ...privateRepos.map(r => ({ id: r.id, name: r.name, private: true })),
  ];
}

/**
 * The one way into the record's files.
 *
 * Events arrive as they were derived, names and all. What may be named is
 * decided here, just before writing, from GitHub's live answer and the
 * withdrawal markers; if either cannot be read, nothing is written and no
 * position moves. Then, in this order:
 *   1. every repo collected gets its state entry, without which it could never
 *      be withdrawn;
 *   2. events are cleared, and written oldest month first. A failed month does
 *      not stop the others;
 *   3. a repo's position moves if all its events landed, so a run that dies in
 *      between is read again;
 *   4. a repo withdrawn since step 1 is taken out of the months just written.
 *      Its marker is set before its sweep, so either this sees the marker or
 *      the sweep sees these events.
 * @param {object} o
 * @param {Function} o.query  GraphQL
 * @param {object} o.portfolio  `repos`, `privateRepos`, `privateReposKnown`
 * @param {object[]} [o.results]  collected repos: `{ id, key, events, through }`
 * @param {object[]} [o.register]  `{ id, name }` of repos to give an entry
 * @param {object[]} [o.extra]  events of repos recorded already (ideas)
 * @param {boolean} [o.start]  may create the record
 * @returns `events`: those cleared; `held`: repos to read again; `blocked`: why
 *   nothing of some repos was written, one code each; `invalid`: "<repo>
 *   <kind>" of each event that cannot be stored; `failed`: month to reason.
 */
export async function publish(store, { query, owner, portfolio, results = [], register = [], extra = [], start = false, dryRun = false, wait = pause, betweenWrites = 0 }) {
  const out = { events: [], added: 0, amended: 0, written: [], failed: new Map(), invalid: [], blocked: [], held: 0, stateSaved: true };
  const incoming = [...results.flatMap(r => r.events), ...extra];
  const none = why => ({ ...out, blocked: [...new Set([...results.map(r => r.key), ...extra.map(e => e.repo)])].map(() => why), held: results.length, stateSaved: false });

  const first = await readyState(store, portfolio);
  if (first.problem && !(start && first.state === null)) return none(first.problem);
  const isBehind = ({ id, through }) => !(first.state?.repos[id]?.through >= through);
  if (first.state && incoming.length === 0 && !results.some(isBehind)) return out;
  let repos;
  try {
    repos = await liveRepos(query, owner, portfolio);
  } catch (err) {
    return none(codeOf(err));
  }
  const live = new Set(repos.filter(r => !r.private).map(r => r.id));
  const reg = await updateState(store, held => {
    const fresh = [...recordKeys({ repos: held }, register.filter(r => live.has(r.id))).keys].filter(([id, name]) => !held[id]?.name && !Object.values(held).some(r => r.name === name));
    for (const [id, name] of fresh) held[id] = { name, through: null };
    return fresh.length > 0 || first.state === null;
  }, { wait, dryRun });
  if (!reg.ok) return none(`state ${reg.reason}`);

  const { keys, pass } = gateFor({ owner, state: reg.state, repos });
  const stopped = new Set([...results.map(r => r.key), ...extra.flatMap(e => [e.repo, keyOfId(e.id)])].filter(key => !keys.has(key)));
  out.blocked = [...stopped].map(key => (reg.state.repos[results.find(r => r.key === key)?.id]?.withdrawn ? 'WITHDRAWN' : 'NOT_PUBLIC'));
  const months = new Map();
  for (const raw of incoming) {
    const e = keys.has(raw.repo) ? pass(raw) : null;
    if (!e) continue;
    if (!isValidEvent(e, { owner })) { stopped.add(e.repo); out.invalid.push(`${e.repo} ${KINDS.includes(e.kind) ? e.kind : 'unknown'}`); continue; }
    out.events.push(e);
    const month = e.ts.slice(0, 7);
    months.set(month, [...(months.get(month) ?? []), e]);
  }
  if (dryRun) return { ...out, held: results.filter(r => stopped.has(r.key)).length };

  for (const month of [...months.keys()].sort()) {
    let merged = null;
    const res = await updateFile(store, pathOf(month), isMonthData, data => {
      merged = mergeEvents(data?.events ?? [], months.get(month));
      return merged.added + merged.amended === 0 ? null : { schema_version: 'v1', month, events: merged.events };
    }, wait);
    if (!res.ok) {
      out.failed.set(month, res.reason);
      for (const e of months.get(month)) stopped.add(e.repo);
    }
    if (!res.wrote) continue;
    out.added += merged.added;
    out.amended += merged.amended;
    out.written.push(month);
    if (betweenWrites) await wait(betweenWrites);
  }

  const landed = results.filter(r => !stopped.has(r.key));
  const end = await updateState(store, held => landed.filter(({ id, key, through }) => {
    // Never back: another run may have got further.
    if (held[id]?.withdrawn || held[id]?.name !== key || held[id].through >= through) return false;
    held[id] = { name: key, through };
    return true;
  }).length > 0, { wait });
  for (const [id, r] of Object.entries(end.state.repos)) {
    if (!r.withdrawn || reg.state.repos[id]?.withdrawn) continue;
    await sweep(store, out.written, { owner, key: reg.state.repos[id]?.name, names: [repos.find(x => String(x.id) === id)?.name], repos, wait });
  }
  return { ...out, held: results.length - landed.length, stateSaved: end.ok };
}

/** A status or code: the only part of an error that may reach a public log. */
export const codeOf = err => String(err.status ?? err.code ?? err.name);

// --- Taking a repo out ---

/** The months on the branch, oldest first, or null when they cannot be listed. */
export async function listRecordMonths(store) {
  const names = await store.listSnapshotFiles();
  return names === null ? null : names.map(n => MONTH_FILE.exec(n)?.[1]).filter(Boolean).sort();
}

// Take one repo out of these months: its events, links to them, and its names
// in other titles and links where they can only mean the repo.
async function sweep(store, months, { owner, key, names, repos, dryRun = false, wait }) {
  const out = { ok: true, removed: 0, files: 0 };
  const gone = [key, ...names].filter(Boolean);
  const publicNames = repos.filter(r => !r.private).map(r => r.name).filter(n => !gone.includes(n));
  const scrub = makeScrubber({ owner, publicNames, privateNames: gone, onlyNamed: true });
  for (const month of months) {
    let removed = 0;
    let touched = false;
    const res = await updateFile(store, pathOf(month), isMonthData, data => {
      if (data === null) return null;
      const events = data.events.map(e => cleared(e, k => k !== key, scrub)).filter(Boolean);
      removed = data.events.length - events.length;
      touched = JSON.stringify(events) !== JSON.stringify(data.events);
      return touched && !dryRun ? { ...data, events } : null;
    }, wait);
    if (!res.ok) { out.ok = false; out.reason ??= res.reason; continue; }
    out.removed += removed;
    if (touched) out.files += 1;
  }
  return out;
}

// A writer that read the state before the marker was set has finished or died
// by now: a pipeline job and a backfill both take minutes.
const SETTLED_MS = 60 * 60 * 1000;

/**
 * Withdraw a repo: mark it first, so no writer adds to it any more, then take
 * it out of every month. The marker keeps the name until a sweep made over an
 * hour later: a writer in flight could have added something and died before
 * looking again, and a sweep can fail half way. settleWithdrawals does that one.
 * An owner's marker is never replaced by an automatic one. An ordinary word
 * stays in other repos' titles, and the branch's git history still holds
 * everything.
 * `by`: 'owner' or 'private'; `repos`: the listing, private ones flagged.
 * @returns {Promise<{ ok: boolean, removed: number, files: number, reason?: string }>}
 */
export async function withdrawRepo(store, { owner, id, by, repos, dryRun = false, now = Date.now(), wait = pause }) {
  const mark = await updateState(store, held => {
    const was = held[id];
    if (was?.withdrawn && (was.withdrawn === by || by === 'private')) return false;
    // Never recorded: there is no name in the file, and none is put there.
    held[id] = { withdrawn: by, ...(was?.name ? { name: was.name, since: isoSeconds(now) } : {}) };
    return true;
  }, { wait, dryRun });
  const months = mark.ok ? await listRecordMonths(store) : null;
  if (!months) return { ok: false, removed: 0, files: 0, reason: mark.reason ?? 'unreadable' };
  const { name: key, since } = mark.state.repos[id];
  const res = await sweep(store, months, { owner, key, names: [repos.find(r => String(r.id) === String(id))?.name], repos, dryRun, wait });
  if (!res.ok || dryRun || !since || now - Date.parse(since) < SETTLED_MS) return res;
  const end = await updateState(store, held => {
    if (held[id]?.since !== since) return false;
    held[id] = { withdrawn: held[id].withdrawn };
    return true;
  }, { wait });
  return { ...res, ok: end.ok, ...(end.ok ? {} : { reason: end.reason }) };
}

/** Withdraw what turned private, and finish what is still being taken out. */
export async function settleWithdrawals(store, { owner, state, portfolio, ...options }) {
  const privateRepos = (portfolio.privateRepos ?? []).map(r => ({ ...r, private: true }));
  const due = Object.keys(state.repos).filter(id => state.repos[id].name && (state.repos[id].withdrawn || privateRepos.some(r => String(r.id) === id)));
  const done = [];
  for (const id of due) {
    done.push(await withdrawRepo(store, { owner, id, by: 'private', repos: [...portfolio.repos, ...privateRepos], ...options }));
  }
  return done;
}

/** Undo a withdrawal: the next run records the repo, if it is public, from the beginning. */
export function restoreRepo(store, id, { wait = pause } = {}) {
  return updateState(store, held => {
    if (!held[id]?.withdrawn) return false;
    // Still being taken out: an ordinary entry again, or its leftovers would be nobody's.
    if (held[id].name) held[id] = { name: held[id].name, through: null };
    else delete held[id];
    return true;
  }, { wait });
}
