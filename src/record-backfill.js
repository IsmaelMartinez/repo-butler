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
import { collectRecord, graphql } from './record-collect.js';
import { eligibleRepos } from './governance-repos.js';
import { publish, readyState, recordKeys, restoreRepo, withdrawRepo } from './record.js';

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
  const usable = (title, ts) => typeof title === 'string' && Number.isFinite(Date.parse(ts));
  const add = r => {
    if (!usable(r.title, r.ts)) return;
    const id = [r.ts, r.outcome, r.target ?? '', r.title].join('\n');
    if (!rows.has(id)) rows.set(id, r);
  };
  for (const entry of soak.flat()) {
    for (const c of entry?.created ?? []) add({ ts: entry.at, title: c.title, target: c.target_repo, outcome: 'approved', file: 'propose-soak.json' });
  }
  const watched = new Map();
  for (const w of watchlist.flat()) {
    const key = `${w?.targetRepo ?? ''}/${w?.title}`;
    if (!usable(w?.title, w?.added_at) || watched.has(key)) continue;
    watched.set(key, w);
    add({ ts: w.added_at, title: w.title, target: w.targetRepo, outcome: 'watch', file: 'watchlist.json' });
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
export function eventsFromRows(rows, { owner, host, keyOf }) {
  const web = `https://github.com/${owner}/${host}`;
  const byId = new Map();
  for (const r of rows) {
    const hostKey = keyOf(host) ?? host;
    const url = r.run ? `${web}/actions/runs/${r.run}` : `${web}/blob/repo-butler-data/snapshots/${r.file}`;
    for (const e of ideaEvents({
      host: hostKey, targetKey: keyOf(r.target), title: r.title, ts: r.ts, url, outcome: r.outcome,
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
  const { state, problem } = await readyState(store, portfolio);
  if (problem && state !== null) {
    throw new Error(`${problem}; nothing was read or written${portfolio.privateReposKnown ? '' : '. Use a classic token with the repo scope (gh auth login), which proves the list of private repos is whole'}`);
  }
  const repos = eligibleRepos(portfolio.repos);
  const from = fromScratch && state ? { repos: Object.fromEntries(Object.entries(state.repos).map(([id, r]) => [id, { ...r, through: null }])) } : state;
  const { query, stats } = graphql(gh, { wait, attempts: 6 });
  const { results, unread, refused } = await collectRecord(query, { owner, host, repos, state: from });

  const { keys } = recordKeys(state, repos);
  const readKeys = new Set(results.map(r => r.key));
  // An idea about a repo that could not be read waits, like the repo's own events.
  const extra = eventsFromRows(rows, { owner, host, keyOf: name => keys.get(repos.find(r => r.name === name)?.id) ?? null }).filter(e => readKeys.has(e.repo));
  // One write a second: GitHub limits how fast one client may create content.
  const saved = await publish(store, { query, owner, portfolio, results, register: repos, extra, start: true, dryRun: !apply, betweenWrites: 1000, wait });
  return { ...saved, applied: apply, ideas: extra.length, repos: results.map(r => ({ name: r.key, events: r.events.length })), unread, refused, requests: stats.requests };
}

async function findRepo({ store, name, portfolio }) {
  // An incomplete listing must not stand in the way of taking something out.
  const { state, problem } = await readyState(store, { ...portfolio, privateReposKnown: true });
  // Without a state file there is nowhere to keep the owner's wish.
  if (problem) throw new Error(`${problem}; nothing was changed`);
  const repos = [...portfolio.repos, ...portfolio.privateRepos.map(r => ({ ...r, private: true }))];
  const id = Object.keys(state.repos).find(i => state.repos[i].name === name) ?? repos.find(r => r.name === name)?.id;
  if (id === undefined) throw new Error('no repo of yours is recorded or listed under that name');
  return { id: String(id), entry: state.repos[id], repos };
}

/**
 * Withdraw a repo by a name it is or was recorded under, or keep one out that
 * was never recorded. Lasts until runRestore, whether or not the repo is public.
 */
export async function runWithdraw({ store, owner, name, portfolio, apply = false, wait }) {
  const { id, repos } = await findRepo({ store, name, portfolio });
  return withdrawRepo(store, { owner, id, by: 'owner', repos, dryRun: !apply, wait });
}

/** Reverse a withdrawal: the next run records the repo again if it is public. */
export async function runRestore({ store, name, portfolio, apply = false, wait }) {
  const { id, entry } = await findRepo({ store, name, portfolio });
  if (!entry?.withdrawn) throw new Error('that repo is not withdrawn');
  return apply ? restoreRepo(store, id, { wait }) : { ok: true };
}
