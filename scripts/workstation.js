#!/usr/bin/env node
// workstation.js — compare the skills, MCP servers and plugins installed on
// this machine with the workstation manifest (ADR-017, #522).
//
// Usage:
//   node scripts/workstation.js check [--json|--headline] [--skills-dir DIR]
//
// Read-only: it changes nothing, fetches nothing and starts no MCP server.
// Exit: 0 when the machine matches, 1 when something differs, 2 when the check
// could not run. Items installed but not in the manifest are listed without
// failing the check.
//
// The output can name private repos (overlay entries, unmanaged items, local
// paths). Do not paste it into a public issue, PR or log.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifest } from '../src/workstation.js';
import { inspectWorkstation } from '../src/workstation-io.js';
import { readLocalConfig } from '../src/local-config.js';

const MANIFEST = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'workstation.json');
const USAGE = 'Usage: node scripts/workstation.js check [--json|--headline] [--skills-dir DIR]\n';

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (args.shift() !== 'check') fail(`expected a subcommand\n${USAGE}`);
let format = 'report';
let skillsDir;
while (args.length) {
  const arg = args.shift();
  if (arg === '--json') format = 'json';
  else if (arg === '--headline') format = 'headline';
  else if (arg === '--skills-dir') skillsDir = args.shift() ?? fail('--skills-dir requires a folder');
  else fail(`unknown argument: ${arg}\n${USAGE}`);
}

const home = process.env.HOME;
if (!home) fail('HOME is not set, so there is nothing to check');
const { projectsDirs, overlayPath, warnings } = readLocalConfig();
for (const w of warnings) process.stderr.write(`Warning: ${w}\n`);

let result;
try {
  const { entries } = await loadManifest({ path: MANIFEST, overlayPath });
  result = inspectWorkstation({ entries, projectsDirs, home, skillsDir });
} catch (err) {
  fail(err.message);
}

if (format === 'json') {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else if (format === 'headline') {
  process.stdout.write(`${result.headline}\n`);
} else {
  const line = (f) => `  ${f.kind} ${f.name}: ${f.state} (${f.detail})\n`;
  const section = (title, lines) => { if (lines.length) process.stdout.write(`\n${title}\n${lines.join('')}`); };
  process.stdout.write(`${result.headline}\n`);
  section('To fix', result.findings.filter(f => f.level === 'warn').map(line));
  section('Source checkouts not current', result.checkouts.filter(c => !c.current).map(c => `  ${c.repo}: ${c.headline}\n`));
  section('For information', result.findings.filter(f => f.level === 'info').map(line));
  const n = result.inventory.projectSkills.length;
  if (n) process.stdout.write(`\n${n} skill(s) committed inside cloned repos (--json lists them)\n`);
}
process.exitCode = result.current ? 0 : 1;
