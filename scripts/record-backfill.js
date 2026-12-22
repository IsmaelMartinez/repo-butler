#!/usr/bin/env node
// record-backfill.js — start the butler's record from GitHub's history, repair
// it, or take a repo out of it. The owner runs it; the daily pipeline keeps the
// record going from there and does nothing until this has run once.
//
// Usage:
//   node scripts/record-backfill.js [--verdicts FILE] [--from-scratch] [--out DIR] [--apply]
//   node scripts/record-backfill.js withdraw <repo> [--apply]
//   node scripts/record-backfill.js restore <repo> [--apply]
//
// Writes nothing to GitHub without --apply. Safe to stop, and to run again:
// what is already recorded is left as it is. --from-scratch derives all of
// history again and adds what is missing. --verdicts is a list of idea verdicts
// rescued from old Actions logs. --out saves the derived events to DIR, one
// file per month, to look at first.
//
// Approved and watched ideas come from the history of the data branch in this
// checkout, so fetch it first:  git fetch origin repo-butler-data
//
// withdraw takes a repo out and keeps it out, public or not, until restore.
//
// Uses GH_TOKEN or GITHUB_TOKEN, else `gh auth token`; it must be the owner's
// own token, and prove it sees every private repo: a classic one with the repo
// scope does (`gh auth login`). REPO_BUTLER_REPO (owner/name) names the butler's repo.
//
// Exit: 0 done, 1 something was left out or not written, 2 on a usage error.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '../src/github.js';
import { mergeEvents } from '../src/record.js';
import { fileHistory, ideaRows, ownerPortfolio, runBackfill, runRestore, runWithdraw } from '../src/record-backfill.js';
import { tally } from '../src/record-collect.js';
import { createStore } from '../src/store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_REF = 'origin/repo-butler-data';
const say = line => process.stdout.write(`${line}\n`);

function usage(message) {
  process.stderr.write(`Error: ${message}\nUsage:\n  node scripts/record-backfill.js [--verdicts FILE] [--from-scratch] [--out DIR] [--apply]\n  node scripts/record-backfill.js withdraw|restore <repo> [--apply]\n`);
  process.exit(2);
}

const opts = { apply: false, fromScratch: false, verdicts: null, out: null, withdraw: null, restore: null };
const args = process.argv.slice(2);
while (args.length) {
  const arg = args.shift();
  if (arg === '--apply') opts.apply = true;
  else if (arg === '--from-scratch') opts.fromScratch = true;
  else if (arg === '--verdicts') opts.verdicts = args.shift() ?? usage('--verdicts needs a file');
  else if (arg === '--out') opts.out = args.shift() ?? usage('--out needs a directory');
  else if (arg === 'withdraw') opts.withdraw = args.shift() ?? usage('withdraw needs a repo name');
  else if (arg === 'restore') opts.restore = args.shift() ?? usage('restore needs a repo name');
  else usage(`unknown argument: ${arg}`);
}

const [owner, host] = (process.env.REPO_BUTLER_REPO || 'IsmaelMartinez/repo-butler').split('/');
if (!owner || !host) usage('REPO_BUTLER_REPO must be owner/name');
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  || execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

// Which scopes a classic token has. A fine-grained one has no such header.
async function tokenScopes() {
  const res = await fetch('https://api.github.com/user', { method: 'HEAD', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  return res.headers.get('x-oauth-scopes');
}

function history(file) {
  try {
    return fileHistory(ROOT, DATA_REF, `snapshots/${file}`);
  } catch {
    process.stderr.write(`Warning: ${DATA_REF} is not in this checkout, so past verdicts in ${file} are left out. Run: git fetch origin repo-butler-data\n`);
    process.exitCode = 1;
    return [];
  }
}

try {
  const gh = createClient(token, { redactPaths: true });
  const store = createStore({ owner, repo: host, token });
  const portfolio = await ownerPortfolio(gh, owner, { scopes: await tokenScopes() });

  if (opts.withdraw) {
    const res = await runWithdraw({ store, owner, name: opts.withdraw, portfolio, apply: opts.apply });
    say(`${res.removed} event(s) in ${res.files} file(s) ${opts.apply ? 'withdrawn' : 'would be withdrawn (add --apply)'}.${res.ok ? '' : ` Not finished: ${res.reason}.`}`);
    if (opts.apply) say('A later pipeline run checks once more and then drops its name from the state file. The data branch\'s git history still holds everything.');
    if (!res.ok) process.exitCode = 1;
  } else if (opts.restore) {
    const res = await runRestore({ store, name: opts.restore, portfolio, apply: opts.apply });
    say(res.ok ? (opts.apply ? 'Restored: the next run records it from the beginning.' : 'Would be restored (add --apply).') : `Not restored: ${res.reason}.`);
    if (!res.ok) process.exitCode = 1;
  } else {
    const rows = ideaRows({
      soak: history('propose-soak.json'), watchlist: history('watchlist.json'),
      rescued: opts.verdicts ? JSON.parse(readFileSync(opts.verdicts, 'utf8')) : [],
    });
    const res = await runBackfill({ gh, store, owner, host, portfolio, rows, apply: opts.apply, fromScratch: opts.fromScratch });
    for (const r of res.repos) say(`${r.name}: ${r.events} event(s)`);
    say(`${res.events.length} event(s) derived, ${res.ideas} of them about ideas, in ${res.requests} GraphQL request(s).`);
    if (opts.out) {
      mkdirSync(opts.out, { recursive: true });
      const { events } = mergeEvents([], res.events);
      for (const month of new Set(events.map(e => e.ts.slice(0, 7)))) {
        writeFileSync(join(opts.out, `record-${month}.json`), JSON.stringify({ schema_version: 'v1', month, events: events.filter(e => e.ts.startsWith(month)) }, null, 2));
      }
      say(`Saved to ${opts.out}.`);
    }
    if (res.applied) {
      say(`${res.added} added and ${res.amended} amended in ${res.written.length} month(s).`);
      if (res.failed.size) say(`Not written: ${[...res.failed].map(([m, why]) => `${m} (${why})`).join(', ')}. Run it again.`);
      if (!res.stateSaved) say('The position was not saved. Run it again.');
    } else {
      say('Dry run: nothing was written to GitHub. Add --apply to write.');
    }
    if (res.invalid.length) say(`${res.invalid.length} event(s) failed validation and are left out (${tally(res.invalid)}).`);
    if (res.blocked.length) say(`Nothing ${res.applied ? '' : 'would be '}written for ${res.blocked.length} repo(s) (${tally(res.blocked)}). Run it again.`);
    if (res.refused) say(`${res.refused} repo(s) refused: their name is recorded for another repo.`);
    if (res.unread.length) say(`${res.unread.length} repo(s) could not be read (${tally(res.unread)}). Run it again.`);
    if (res.invalid.length || res.refused || res.unread.length || res.failed.size || res.blocked.length || !res.stateSaved) process.exitCode = 1;
  }
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = 1;
}
