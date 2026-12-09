#!/usr/bin/env node
// private-view.js — render the owner's private repos to a local cache directory
// (ADR-018 option A). Never run in CI; never writes inside this checkout.
//
// Usage:
//   node scripts/private-view.js [--owner LOGIN] [--out DIR] [--concurrency N] [--all] [--open]
//   --all also renders the owner's public repos, for one overall view.
//
// Token: $GITHUB_TOKEN, else `gh auth token`. Output (default):
//   ${XDG_CACHE_HOME:-~/.cache}/repo-butler/private/index.html
// Exit: 0 rendered, 1 failed, 2 usage error.

import { execFileSync, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '../src/render-api.js';
import { assertLocal, resolveOutputDir, renderPrivateView, writePrivateView } from '../src/private-view.js';

const CHECKOUT = join(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = { owner: null, out: null, concurrency: 8, open: false, all: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--owner') opts.owner = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--concurrency') opts.concurrency = Number(argv[++i]);
    else if (a === '--open') opts.open = true;
    else if (a === '--all') opts.all = true;
    else if (a === '-h' || a === '--help') { opts.help = true; }
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  return opts;
}

function ghToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error('no token: set GITHUB_TOKEN or log in with `gh auth login`.');
  }
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`private-view: ${e.message}`);
    return 2;
  }
  if (opts.help) {
    console.log('Usage: node scripts/private-view.js [--owner LOGIN] [--out DIR] [--concurrency N] [--all] [--open]');
    return 0;
  }
  assertLocal();
  const dir = resolveOutputDir({ home: homedir(), override: opts.out, forbiddenRoot: CHECKOUT });
  const gh = createClient(ghToken(), { maxRateLimitWaitSec: 120, redactPaths: true });
  const owner = opts.owner || (await gh.request('/user')).login;

  const started = Date.now();
  const { files, repoCount, skipped } = await renderPrivateView(gh, owner, { concurrency: opts.concurrency, includePublic: opts.all });
  const index = await writePrivateView(dir, files);
  if (skipped) console.warn(`Skipped ${skipped} repo(s) named index, digest or assets: their page would clash with the dashboard.`);
  console.log(`Rendered ${repoCount} ${opts.all ? 'public and private' : 'private'} repos in ${((Date.now() - started) / 1000).toFixed(1)}s → ${index}`);
  if (opts.open) spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [index], { detached: true, stdio: 'ignore' }).unref();
  return 0;
}

main().then(code => process.exit(code), err => {
  console.error(`private-view: ${err.message}`);
  process.exit(1);
});
