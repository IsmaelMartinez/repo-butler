// Starting, repairing and withdrawing from the record, run by the owner
// through scripts/record-backfill.js.
//
// The backfill is the daily collector with no position, plus the idea verdicts
// that GitHub does not hold. It writes months first and positions last and
// merges by id, so stopping it, running it again or running it beside the
// daily pipeline are all safe.

import { execFileSync } from 'node:child_process';
import { toPortfolioRepo } from './report-shared.js';
import { ideaEvents } from './record-ideas.js';
import { collectRecord, graphql, recordPortfolio, saveCollected } from './record-collect.js';
import { isValidEvent, makeScrubber, readRecordState, recordKeys, restoreRepo, withdrawRepo } from './record.js';

const MAX_REPOS = 2000;

/**
 * The owner's repos, with the owner's own token: the only one that can see
 * every private repo, whose names have to be kept out of public titles.
 *
 * `privateReposKnown` only when the listing is proven whole: GitHub's own count
 * of private repos agrees, or, as it shows that count only to a token with the
 * `user` scope, the token is a classic one whose `repo` scope covers them all.
 * A fine-grained token limited to some repos proves neither.
 * @param {string|null} [scopes]  the token's X-OAuth-Scopes header
 */
export async function ownerPortfolio(gh, owner, { scopes = null } = {}) {
  const me = await gh.request('/user');
  if (me?.login?.toLowerCase() !== owner.toLowerCase()) {
    throw new Error(`the token must belong to ${owner}: another account cannot see which repos are private`);
  }
  const listed = (await gh.paginate('/user/repos', { params: { affiliation: 'owner', visibility: 'all' }, max: MAX_REPOS })).map(r => toPortfolioRepo(r));
  const privateRepos = listed.filter(r => r.private);
  const counted = Number.isInteger(me.owned_private_repos) ? me.owned_private_repos === privateRepos.length
    : (scopes ?? '').split(',').some(s => s.trim() === 'repo');
  return { repos: listed.filter(r => !r.private), privateRepos, privateReposKnown: counted && listed.length < MAX_REPOS };
}

// --- Idea verdicts from before the record ---

/**
 * Every version a data-branch file has had, oldest first. The soak ledger and
 * the watchlist are capped, so their past versions hold rows the current ones
 * dropped. Local git only; a version that does not parse is left out.
 */
export function fileHistory(repoDir, ref, path) {
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
  return git('log', '--reverse', '--format=%H', ref, '--', path).split('\n').filter(Boolean).flatMap(sha => {
    try {
      const data = JSON.parse(git('show', `${sha}:${path}`));
      return Array.isArray(data) ? [data] : [];
    } catch {
      return [];
    }
  });
}

const RESCUED = { dismissed: 'dismissed', 'skipped-duplicate': 'duplicate', 'safety-dropped': 'unsafe' };

/**
 * One row per idea verdict: approvals from the soak ledger, watches from the
 * watchlist, and the rest from a file rescued out of old Actions logs (a list
 * of `{ run, at, ideas: [{ title, verdict, number? }] }`).
 */
export function ideaRows({ soak = [], watchlist = [], rescued = [] }) {
  const rows = new Map();
  const add = r => {
    if (typeof r.title !== 'string' || !Number.isFinite(Date.parse(r.ts))) return;
    const id = [r.ts, r.outcome, r.target ?? '', r.title].join('\n');
    if (!rows.has(id)) rows.set(id, r);
  };
  for (const entry of soak.flat()) {
    for (const c of entry?.created ?? []) add({ ts: entry.at, title: c.title, target: c.target_repo, outcome: 'approved', file: 'propose-soak.json' });
  }
  const watched = new Map();
  for (const w of watchlist.flat()) {
    const key = `${w?.targetRepo ?? ''}/${w?.title}`;
    if (watched.has(key)) continue;
    watched.set(key, w);
    add({ ts: w?.added_at, title: w?.title, target: w?.targetRepo, outcome: 'watch', file: 'watchlist.json' });
  }
  const targetOf = new Map([...watched.values()].map(w => [w.title, w.targetRepo]));
  for (const run of rescued) {
    if (!/^\d+$/.test(run?.run ?? '')) continue;
    for (const i of run.ideas ?? []) {
      if (!Object.hasOwn(RESCUED, i.verdict)) continue;
      add({ ts: run.at, title: i.title, target: targetOf.get(i.title), outcome: RESCUED[i.verdict], run: run.run, duplicate: Number.isInteger(i.number) ? i.number : null });
    }
  }
  return [...rows.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || (a.title < b.title ? -1 : 1));
}

/** Rows as events. An idea seen again later keeps its first `proposed` event. */
export function eventsFromRows(rows, { owner, host, keyOf, scrub }) {
  const web = `https://github.com/${owner}/${host}`;
  const byId = new Map();
  for (const r of rows) {
    const hostKey = keyOf(host) ?? host;
    const url = r.run ? `${web}/actions/runs/${r.run}` : `${web}/blob/repo-butler-data/snapshots/${r.file}`;
    for (const e of ideaEvents({
      host: hostKey, targetKey: keyOf(r.target), title: r.title, ts: r.ts, url, outcome: r.outcome, scrub,
      answers: r.duplicate ? [`${hostKey}#${r.duplicate}`] : [],
    })) if (!byId.has(e.id)) byId.set(e.id, e);
  }
  return [...byId.values()];
}

// --- The commands ---

/**
 * @param {object} o
 * @param {boolean} [o.apply]  write; otherwise read everything and write nothing
 * @param {boolean} [o.fromScratch]  ignore saved positions and derive all of history again
 * @param {object[]} [o.rows]  idea rows (ideaRows)
 */
export async function runBackfill({ gh, store, owner, host, portfolio, rows = [], apply = false, fromScratch = false, wait }) {
  if (!portfolio.privateReposKnown) {
    throw new Error('the list of private repos may be incomplete, so their names cannot be kept out of public titles; use a classic token with the repo scope (gh auth login)');
  }
  const { readable, state, reason } = await readRecordState(store);
  if (!readable) throw new Error(`the record's state file is ${reason}; nothing was read or written`);
  const { repos, publicNames, privateRepos } = recordPortfolio(portfolio);
  const privateNames = privateRepos.map(r => r.name);
  const { keys } = recordKeys(state, repos);
  const from = fromScratch && state ? { repos: Object.fromEntries(Object.entries(state.repos).map(([id, r]) => [id, { ...r, through: null }])) } : state;

  const { query, stats } = graphql(gh, { wait, attempts: 6 });
  const { results, unread, refused } = await collectRecord(query, { owner, host, repos, state: from, publicNames, privateNames });

  const keyOf = name => keys.get(repos.find(r => r.name === name)?.id) ?? null;
  const readKeys = new Set(results.map(r => r.key));
  // An idea about a repo that could not be read waits, like the repo's own events.
  const ideas = eventsFromRows(rows, { owner, host, keyOf, scrub: makeScrubber({ owner, publicNames, privateNames }) }).filter(e => readKeys.has(e.repo));
  const allowed = new Set(keys.values());
  const events = [...results.flatMap(r => r.events), ...ideas];
  const report = {
    events, derived: events.length, ideas: ideas.length, invalid: events.filter(e => !isValidEvent(e, { owner, repos: allowed })).length, invalidKinds: events.filter(e => !isValidEvent(e, { owner, repos: allowed })).map(e => `${e.repo} ${e.kind}`),
    repos: results.map(r => ({ name: r.key, events: r.events.length })), unread, refused, requests: stats.requests,
  };
  if (!apply) return { ...report, applied: false };
  // One write a second: GitHub limits how fast one client may create content.
  const saved = await saveCollected(store, { query, owner, repos, keys, results, extra: ideas, betweenWrites: 1000, wait });
  return { ...report, applied: true, ...saved };
}

async function findRepo({ store, name, portfolio }) {
  const { readable, state, reason } = await readRecordState(store);
  if (!readable) throw new Error(`the record's state file is ${reason}`);
  const all = [...portfolio.repos, ...portfolio.privateRepos];
  const recorded = state?.repos ?? {};
  const id = Object.keys(recorded).find(i => recorded[i].name === name) ?? all.find(r => r.name === name)?.id;
  if (id === undefined) throw new Error('no repo of yours is recorded or listed under that name');
  return { id: String(id), entry: recorded[id], current: all.find(r => String(r.id) === String(id))?.name };
}

/**
 * Withdraw a repo by a name it is or was recorded under, or keep one out that
 * was never recorded. Lasts until runRestore, whether or not the repo is public.
 */
export async function runWithdraw({ store, owner, name, portfolio, apply = false, wait }) {
  const { id, entry, current } = await findRepo({ store, name, portfolio });
  const key = entry?.name ?? current ?? name;
  const publicNames = portfolio.repos.map(r => r.name).filter(n => n !== key && n !== current);
  return withdrawRepo(store, { owner, id, key, names: [current].filter(Boolean), publicNames, by: 'owner', dryRun: !apply, wait });
}

/** Reverse a withdrawal: the next run records the repo again if it is public. */
export async function runRestore({ store, name, portfolio, apply = false, wait }) {
  const { id, entry } = await findRepo({ store, name, portfolio });
  if (!entry?.withdrawn) throw new Error('that repo is not withdrawn');
  return apply ? restoreRepo(store, id, { wait }) : { ok: true, wrote: false };
}
