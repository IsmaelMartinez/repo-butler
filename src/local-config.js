// The owner's local settings, for scripts that run on their machine.
//
// ~/.config/repo-butler/config.sh is a shell file the skills source, so the
// scripts have to source it too: reading only the environment made
// `local-hygiene.js audit` scan two default folders that did not exist and
// report a tidy machine. A variable already in the environment wins.
//
// The path is passed to bash as an argument, never spliced into the script.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const VARS = ['REPO_BUTLER_PROJECTS_DIRS', 'REPO_BUTLER_WORKSTATION_OVERLAY'];
// NUL-separated, because REPO_BUTLER_PROJECTS_DIRS itself holds newlines. The
// file's own output is discarded so it cannot be read as a value. `bash -n`
// first, because sourcing a file that does not parse still leaves the shell
// running; the status of the source itself is only that of its last line, which
// a harmless `[ -f x ] && ...` makes non-zero.
const SOURCE_SCRIPT = `[ -f "$1" ] && [ -r "$1" ] && bash -n "$1" 2>/dev/null || exit 1; . "$1" >/dev/null 2>&1; printf '%s\\0' ${VARS.map(v => `"$${v}"`).join(' ')}`;

function sourceConfig(path, env) {
  const out = execFileSync('bash', ['-c', SOURCE_SCRIPT, 'bash', path], {
    encoding: 'utf8', env, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const values = out.split('\0');
  return Object.fromEntries(VARS.map((v, i) => [v, values[i] || '']));
}

/**
 * @returns {{ projectsDirs: string[], overlayPath: string|null, warnings: string[] }}
 */
export function readLocalConfig({ env = process.env } = {}) {
  const home = env.HOME || '';
  const warnings = [];
  let file = {};
  const configPath = home ? join(home, '.config', 'repo-butler', 'config.sh') : null;
  if (configPath && existsSync(configPath)) {
    try {
      file = sourceConfig(configPath, env);
    } catch {
      warnings.push(`Could not read ${configPath}; using the environment and the defaults.`);
    }
  }
  const pick = (name) => env[name] || file[name] || '';

  const configured = pick('REPO_BUTLER_PROJECTS_DIRS').split('\n').map(s => s.trim()).filter(Boolean);
  const projectsDirs = configured.length > 0 || !home
    ? configured
    : [join(home, 'projects', 'github'), join(home, 'projects', 'gitlab')];
  const overlayPath = pick('REPO_BUTLER_WORKSTATION_OVERLAY').trim()
    || (home ? join(home, '.config', 'repo-butler', 'workstation.json') : null);
  return { projectsDirs, overlayPath, warnings };
}
