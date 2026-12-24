#!/usr/bin/env node
// gold.js — what stands between one of your repos and Gold, read live.
//
//   node scripts/gold.js <repo>     one JSON object (see fetchGoldReport)
//
// Read-only, public or private repos alike. Runs on the owner's machine with
// their own token ($GITHUB_TOKEN, else `gh auth token`) and refuses to run in
// CI, because the answer may name a private repo (ADR-018).
// Exit: 0 read, 1 failed, 2 usage error.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '../src/github.js';
import { loadConfigSync } from '../src/config.js';
import { fetchGoldReport } from '../src/gold.js';
import { assertLocal, ownerToken } from '../src/private-view.js';
import { isReleaseExempt } from '../src/report-shared.js';

const ROADMAP = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'roadmap.yml');

const name = process.argv[2];
if (!name || name.startsWith('-') || process.argv.length > 3) {
  console.error('Usage: node scripts/gold.js <repo>');
  process.exit(2);
}
// stdout carries the JSON alone; the fetchers' progress lines go to stderr.
console.log = console.error;
try {
  assertLocal();
  const gh = createClient(ownerToken(), { maxRateLimitWaitSec: 60, redactPaths: true });
  const owner = (await gh.request('/user')).login;
  const report = await fetchGoldReport(gh, owner, name, { releaseExempt: isReleaseExempt(name, loadConfigSync(ROADMAP)) });
  process.stdout.write(JSON.stringify(report, null, 1) + '\n');
} catch (err) {
  console.error(`gold: ${err.message}`);
  process.exitCode = 1;
}
