// private-view.js — ADR-018 option A: render the owner's private repos locally.
//
// The public pipeline never reads private data into anything it publishes
// (observe.js keeps `privateRepos` apart; three public sinks: Pages, the data
// branch, Actions logs). This module is the owner-side counterpart: it runs on
// the owner's machine with the owner's own token, renders through the same
// render-api the hosted view will use, and writes only to a user cache
// directory outside any checkout. It refuses to run in CI.

import { mkdir, writeFile, chmod, cp } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, relative, isAbsolute, dirname, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

// The dashboard's background art (public, shipped in the package), copied next
// to the pages as report.js does for Pages, so the relative assets/ URLs resolve.
const ASSETS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'dashboard');
import {
  toPortfolioRepo,
  fetchPortfolioDetails,
  analyzeDependencyInventory,
  generatePortfolioReport,
  generateDigestReport,
  generateLightRepoReport,
} from './render-api.js';
import { limitClient } from './limit.js';
import { fetchRepoChartData, renderFullRepoPage } from './report.js';

// Same threshold as the Pages pipeline: below it a repo gets the light card.
export const FULL_PAGE_MIN_COMMITS = 10;

/** Throws when running under CI: private data must never reach an Actions log. */
export function assertLocal(env = process.env) {
  for (const key of ['CI', 'GITHUB_ACTIONS']) {
    const v = env[key];
    if (v !== undefined && v !== '' && v !== '0' && String(v).toLowerCase() !== 'false') {
      throw new Error(`refuses to run with ${key} set: private data must never reach a CI log or artifact.`);
    }
  }
}

/** The owner's own token: $GITHUB_TOKEN, else `gh auth token`. */
export function ownerToken(env = process.env) {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error('no token: set GITHUB_TOKEN or log in with `gh auth login`.');
  }
}

/**
 * The output directory: $XDG_CACHE_HOME/repo-butler/private, else
 * ~/.cache/repo-butler/private. An explicit `override` is honoured, but never
 * inside `forbiddenRoot` (the repo-butler checkout), so private pages cannot
 * end up in `reports/` or a commit by accident.
 */
export function resolveOutputDir({ env = process.env, home, override = null, forbiddenRoot = null } = {}) {
  let dir;
  if (override) dir = resolve(override);
  else if (env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME)) dir = join(env.XDG_CACHE_HOME, 'repo-butler', 'private');
  else {
    if (!home) throw new Error('no home directory to place the cache in.');
    dir = join(home, '.cache', 'repo-butler', 'private');
  }
  if (forbiddenRoot && isInside(realish(forbiddenRoot), realish(dir))) {
    throw new Error('output directory must be outside the repo-butler checkout.');
  }
  return dir;
}

// The real path of `p`: its nearest existing ancestor resolved through any
// symlinks, with the not-yet-created tail appended. A link from outside into
// the checkout (say to reports/) therefore resolves to where it really writes.
export function realish(p) {
  let head = resolve(p);
  const tail = [];
  for (;;) {
    try { return join(realpathSync(head), ...tail.reverse()); } catch { /* not there yet */ }
    const parent = dirname(head);
    if (parent === head) return resolve(p);
    tail.push(basename(head));
    head = parent;
  }
}

// `..` counts only as a whole component: a child named `..cache` is inside.
export function isInside(root, p) {
  const rel = relative(root, p);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return !(rel === '..' || rel.startsWith(`..${sep}`));
}

// Repo pages share one flat directory with these, so such a repo is skipped.
const RESERVED = new Set(['index', 'digest', 'assets']);

/**
 * Private, owned, not archived, not a fork (the details fetch and both
 * portfolio renderers exclude forks, so one would get no health reads).
 */
export function eligibleRepos(rawRepos, owner, { includePublic = false } = {}) {
  return rawRepos.filter(r => (r.private === true || (includePublic && r.private === false)) && !r.archived && !r.fork && (!r.owner || r.owner.login === owner));
}

/** The eligible repos that can have a page: `{ repos, skipped }`, skipped counting reserved names. */
export function selectPrivateRepos(rawRepos, owner, { includePublic = false } = {}) {
  const eligible = eligibleRepos(rawRepos, owner, { includePublic });
  const repos = eligible.filter(r => !RESERVED.has(r.name.toLowerCase()));
  return { repos, skipped: eligible.length - repos.length };
}

/** Per-repo page file name; the portfolio links `<name>.html` flat. */
export function pageName(repoName) {
  if (!/^[A-Za-z0-9._-]+$/.test(repoName) || repoName === '.' || repoName === '..' || RESERVED.has(repoName.toLowerCase())) {
    throw new Error('unexpected repo name shape.');
  }
  return `${repoName}.html`;
}

/**
 * Fetch and render. Returns `{ files, repoCount, skipped }` where files maps a file name
 * to HTML; nothing is written here. Defaults follow the spikes: libyear off (no
 * registry fan-out), commits from participation (search rate-limits silently),
 * a bounded concurrency.
 */
// The 26-week commit count when fetchPortfolioDetails could not establish it:
// it reads 0 for participation that is still being computed (202, empty body)
// and has no details past its repo cap. Re-reads participation a bounded number
// of times; null means activity is unknown, never "quiet".
export async function confirmCommits(gh, owner, name, known, { attempts = 3, waitMs = 2000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  if (Number.isFinite(known) && known >= FULL_PAGE_MIN_COMMITS) return known;
  for (let i = 0; i < attempts; i++) {
    try {
      const p = await gh.request(`/repos/${owner}/${name}/stats/participation`);
      if (Array.isArray(p?.all) && p.all.length > 0) return p.all.slice(-26).reduce((s, n) => s + (n || 0), 0);
    } catch { /* unread: retry */ }
    if (i < attempts - 1) await sleep(waitMs);
  }
  return null;
}

// fetchPortfolioDetails fetches details for at most 40 repos (a cap shared with
// Pages and governance). The view asks in batches of that size, so no selected
// repo goes without details.
export const DETAIL_BATCH = 40;

// includePublic: render public repos alongside the private ones, for one
// overall view. Public data is public anyway; the output stays owner-only.
export async function renderPrivateView(gh, owner, { concurrency = 8, now = new Date(), includePublic = false, sleep } = {}) {
  const raw = await gh.paginate('/user/repos', {
    params: { affiliation: 'owner', visibility: includePublic ? 'all' : 'private', sort: 'pushed', direction: 'desc' },
    // Every page: the selection filters after GitHub's push-order sort, so a
    // cap could let recent public repos crowd out older private ones.
    max: Infinity,
  });
  const { repos: selected, skipped } = selectPrivateRepos(raw, owner, { includePublic });
  // Bounded like the details fetch; that one applies its own limiter.
  const limited = limitClient(gh, concurrency);
  const languages = await Promise.all(selected.map(r =>
    limited.request(`/repos/${owner}/${r.name}/languages`).catch(() => null)));
  const repos = selected.map((r, i) => toPortfolioRepo(r, languages[i]));

  const details = {};
  for (let i = 0; i < repos.length; i += DETAIL_BATCH) {
    Object.assign(details, await fetchPortfolioDetails(gh, owner, repos.slice(i, i + DETAIL_BATCH), {
      cache: null, libyear: false, commitsFromSearch: false, concurrency,
    }));
  }
  delete details._cachedRepos;
  const depInventory = analyzeDependencyInventory(details);
  const portfolio = { timestamp: now.toISOString(), owner, repos };

  const files = {
    'index.html': generatePortfolioReport({ owner, portfolio, details, depInventory, config: {} }),
    'digest.html': generateDigestReport(owner, repos, details),
  };
  for (const r of repos) {
    const d = details[r.name];
    const commits = await confirmCommits(limited, owner, r.name, d?.commits, sleep ? { sleep } : {});
    let html = null;
    if (commits !== null && commits >= FULL_PAGE_MIN_COMMITS) {
      try {
        const chart = await fetchRepoChartData(limited, owner, r.name);
        html = renderFullRepoPage({ owner, repo: r, details: { ...d, commits }, chart, depSummary: depInventory?.repoSummaries?.[r.name] || null });
      } catch (err) {
        // A status or a fixed phrase only: the error message can carry the
        // request path, and with it a private repo name.
        console.warn(`private-view: a full page was unavailable (${Number.isInteger(err?.status) ? `HTTP ${err.status}` : 'request failed'}); using the light card.`);
      }
    }
    // Unknown activity, or a failed full fetch, gets the "could not be read"
    // card, never the one that says the repo is quiet.
    const degraded = html === null && (commits === null || commits >= FULL_PAGE_MIN_COMMITS);
    files[pageName(r.name)] = html ?? generateLightRepoReport(owner, r, { ...d, commits: commits ?? d?.commits }, { degraded });
  }
  return { files, repoCount: repos.length, skipped };
}

/** Write the pages owner-only (dir 0700, files 0600). Returns the index path. */
export async function writePrivateView(dir, files, { assetsDir = ASSETS_DIR } = {}) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  for (const [name, html] of Object.entries(files)) {
    await writeFile(join(dir, name), html, { mode: 0o600 });
    await chmod(join(dir, name), 0o600);
  }
  await cp(assetsDir, join(dir, 'assets'), { recursive: true });
  return join(dir, 'index.html');
}
