#!/usr/bin/env node
// local-hygiene.js — audit local worktrees and stashes, prune them safely, and
// keep the approvals record (factory design Phase 1,
// docs/superpowers/specs/2026-11-06-agentic-factory-design.md).
//
// Usage:
//   node scripts/local-hygiene.js audit [--json] [--no-fetch] [--dir DIR]...
//   node scripts/local-hygiene.js prune <repoDir> <worktreePath> --expect-tip <sha>
//   node scripts/local-hygiene.js record <findingType> <actionClass> <repo> <item> <outcome>
//   node scripts/local-hygiene.js sync
//   node scripts/local-hygiene.js streak <actionClass>
//
// record appends to the local outbox and then syncs it to the shared track
// record on the data branch (ADR-016); sync retries anything left over; streak
// reads the shared record. They use GH_TOKEN or GITHUB_TOKEN, else
// `gh auth token`, and REPO_BUTLER_REPO (owner/name), else this checkout's
// origin remote. A failed sync keeps the entry in the outbox.
//
// Without --dir, audit scans REPO_BUTLER_PROJECTS_DIRS (newline-separated),
// from the environment or ~/.config/repo-butler/config.sh, defaulting to
// $HOME/projects/github and $HOME/projects/gitlab.
//
// Exit: audit 0 when there is nothing to report and 1 when there is; prune 0
// when pruned and 1 when refused; 2 on a usage error, or when audit found no
// folder to scan (nothing on stdout, so it cannot read as "all tidy").

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { auditDirs, pruneWorktree, recordApproval, approvalStreak, syncApprovals } from '../src/local-hygiene.js';
import { createStore } from '../src/store.js';
import { readLocalConfig } from '../src/local-config.js';

const SCRIPT = fileURLToPath(import.meta.url);

function usage(stream = process.stdout) {
  stream.write([
    'Usage:',
    '  node scripts/local-hygiene.js audit [--json] [--no-fetch] [--dir DIR]...',
    '  node scripts/local-hygiene.js prune <repoDir> <worktreePath> --expect-tip <sha>',
    '  node scripts/local-hygiene.js record <findingType> <actionClass> <repo> <item> <outcome>',
    '  node scripts/local-hygiene.js sync',
    '  node scripts/local-hygiene.js streak <actionClass>',
    '',
  ].join('\n'));
}

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  usage(process.stderr);
  process.exit(2);
}

function defaultDirs() {
  const { projectsDirs, warnings } = readLocalConfig();
  for (const w of warnings) process.stderr.write(`Warning: ${w}\n`);
  return projectsDirs;
}

function audit(args) {
  let json = false;
  let fetch = true;
  const dirs = [];
  while (args.length) {
    const arg = args.shift();
    if (arg === '--json') json = true;
    else if (arg === '--no-fetch') fetch = false;
    else if (arg === '--dir') dirs.push(args.shift() ?? fail('--dir requires an argument'));
    else fail(`unknown argument: ${arg}`);
  }
  const wanted = dirs.length ? dirs : defaultDirs();
  if (!wanted.some(d => existsSync(d))) {
    process.stderr.write(`Error: nothing was audited, none of these folders exist: ${wanted.join(', ') || '(none configured)'}\n`);
    process.exitCode = 2;
    return;
  }
  const findings = auditDirs(wanted, {
    fetch,
    scriptPath: SCRIPT,
    today: new Date().toISOString().slice(0, 10),
  });

  if (json) {
    process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
  } else {
    for (const f of findings) {
      const count = s => f.worktrees.filter(w => w.status === s).length;
      process.stdout.write(`${f.repo}: ${count('prunable')} prunable, ${count('needs-look')} need a look, ${f.stashes.length} stash(es)${f.atRisk ? ', AT RISK' : ''}\n`);
      for (const c of f.remediation.commands) process.stdout.write(`    ${c}\n`);
    }
  }
  // exitCode, not exit(): writes to a pipe are asynchronous, and exiting
  // straight away can truncate a large JSON array mid-document.
  process.exitCode = findings.length ? 1 : 0;
}

function prune(args) {
  const positional = [];
  let expectTip = null;
  while (args.length) {
    const arg = args.shift();
    if (arg === '--expect-tip') expectTip = args.shift() ?? fail('--expect-tip requires a sha');
    else positional.push(arg);
  }
  if (positional.length !== 2 || !expectTip) fail('prune needs <repoDir> <worktreePath> --expect-tip <sha>');
  const [repoDir, worktreePath] = positional;
  const result = pruneWorktree({ repoDir, worktreePath, expectTip });
  if (result.ok) {
    process.stdout.write(`pruned ${worktreePath}\n`);
    return;
  }
  process.stderr.write(`refused: ${result.reason}\n`);
  process.exitCode = 1;
}

// The shared record lives on repo-butler's data branch. Any failure here
// returns null, which leaves entries in the outbox and graduation off.
function sharedStore() {
  // The shared client logs with console.log; keep stdout for this script's own output.
  console.log = (...a) => process.stderr.write(`${a.join(' ')}\n`);
  let token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) {
    try {
      token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      token = '';
    }
  }
  let slug = process.env.REPO_BUTLER_REPO || '';
  if (!slug) {
    try {
      const url = execFileSync('git', ['-C', join(dirname(SCRIPT), '..'), 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      slug = url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] ?? '';
    } catch {
      slug = '';
    }
  }
  const [owner, repo] = slug.split('/');
  if (!token || !owner || !repo) return null;
  return createStore({ owner, repo, token });
}

async function publicRepos(store) {
  try {
    const weekly = await store.readLatestPortfolioWeekly();
    return new Set(Object.keys(weekly?.repos ?? {}));
  } catch {
    return new Set();
  }
}

async function sync() {
  const store = sharedStore();
  if (!store) {
    process.stderr.write('sync skipped: no token or repo-butler slug; entries stay in the outbox\n');
    return { ok: false };
  }
  const res = await syncApprovals({ store, publicRepos: await publicRepos(store) }).catch(err => ({ ok: false, reason: err.status ?? err.name, pending: null }));
  process.stderr.write(res.ok
    ? `synced ${res.synced} entr${res.synced === 1 ? 'y' : 'ies'} to the shared track record${res.pending ? `, ${res.pending} kept in the outbox` : ''}\n`
    : `sync failed (${res.reason}); entries stay in the outbox\n`);
  return res;
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'audit') audit(rest);
else if (command === 'prune') prune(rest);
else if (command === 'record') {
  if (rest.length !== 5) fail('record needs <findingType> <actionClass> <repo> <item> <outcome>');
  const [findingType, actionClass, repo, item, outcome] = rest;
  try {
    recordApproval({ findingType, actionClass, repo, item, outcome });
  } catch (err) {
    fail(err.message);
  }
  // Recorded locally either way; the sync only decides where it lives now.
  await sync();
} else if (command === 'sync') {
  if (rest.length !== 0) fail('sync takes no arguments');
  const res = await sync();
  if (!res.ok) process.exitCode = 1;
} else if (command === 'streak') {
  if (rest.length !== 1) fail('streak needs <actionClass>');
  const result = await approvalStreak(rest[0], { store: sharedStore() }).catch(() => approvalStreak(rest[0], { store: null }));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else if (command === '-h' || command === '--help') {
  usage();
} else {
  fail(command ? `unknown command: ${command}` : 'a command is required');
}
