// Readings for the workstation drift check (ADR-017). Read-only: nothing here
// writes, fetches or runs the claude CLI, because `claude mcp list` starts
// every server it lists. Each registry reader returns null when it could not
// read, and an empty value when there is nothing there.

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { runGit } from './staleness.js';
import { inspectSkillCheckout } from './skill-staleness.js';
import { computeDrift, repoKey } from './workstation-drift.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

// undefined when the file does not exist, null when it cannot be read or parsed.
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    return err.code === 'ENOENT' ? undefined : null;
  }
}

function listDir(path) {
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
}

// owner/repo from a GitHub remote URL (https, ssh:// or scp form, and an ssh
// host alias such as github-work), or null.
export function parseGitHubSlug(url) {
  return String(url ?? '').trim()
    .match(/^(?:[a-z+]+:\/\/)?(?:[^@/\s]+@)?github[^:/\s]*[:/]+([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i)?.[1] ?? null;
}

// The first checkout named `repo` whose origin really is owner/repo. A folder
// name alone proves nothing: a fork of someone else's repo has the same one.
export function resolveRepoDir(owner, repo, projectsDirs) {
  let reason = 'not-cloned';
  for (const parent of projectsDirs) {
    const dir = realpathOrNull(join(parent, repo));
    if (!dir || !existsSync(join(dir, '.git'))) continue;
    const slug = parseGitHubSlug(runGit(['config', '--get', 'remote.origin.url'], { cwd: dir }));
    if (slug && slug.toLowerCase() === repoKey(owner, repo)) return { dir };
    reason = 'origin-mismatch';
  }
  return { dir: null, reason };
}

// claude.ai keeps its own synced skills under `synced`; they are not ours.
export function readSkillRegistry(skillsDir) {
  let names;
  try {
    names = readdirSync(skillsDir);
  } catch (err) {
    return err.code === 'ENOENT' ? {} : null;
  }
  const out = {};
  for (const name of names.sort()) {
    if (name === 'synced' || name.startsWith('.')) continue;
    const path = join(skillsDir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) out[name] = { status: 'copy' };
    else if (stat?.isSymbolicLink()) {
      const target = realpathOrNull(path);
      out[name] = target ? { status: 'link', target } : { status: 'broken' };
    }
  }
  return out;
}

const serversOf = (o) => (isObject(o?.mcpServers)
  ? Object.fromEntries(Object.entries(o.mcpServers).filter(([, v]) => isObject(v)))
  : {});

export function readMcpServers(claudeJsonPath) {
  const json = readJson(claudeJsonPath);
  if (json === undefined) return { user: {}, local: {} };
  if (!isObject(json)) return null;
  const local = {};
  for (const [dir, project] of Object.entries(isObject(json.projects) ? json.projects : {})) {
    const servers = serversOf(project);
    if (Object.keys(servers).length > 0) local[realpathOrNull(dir) ?? dir] = servers;
  }
  return { user: serversOf(json), local };
}

export function readInstalledPlugins(path) {
  const json = readJson(path);
  if (json === undefined) return {};
  if (!isObject(json?.plugins)) return null;
  const out = {};
  for (const [id, installs] of Object.entries(json.plugins)) {
    // An unfamiliar shape is unread, not "not installed".
    if (!Array.isArray(installs) || !installs.every(isObject)) return null;
    out[id] = installs.map(i => ({ scope: i.scope, projectPath: i.projectPath ? realpathOrNull(i.projectPath) ?? i.projectPath : undefined }));
  }
  return out;
}

// What cloned repos declare for themselves: servers in .mcp.json and committed
// skills. Inventory only.
export function readProjectDeclarations(projectsDirs) {
  const mcp = [];
  const skills = [];
  for (const parent of projectsDirs) {
    for (const repo of listDir(parent)) {
      const dir = join(parent, repo);
      for (const name of Object.keys(serversOf(readJson(join(dir, '.mcp.json'))))) mcp.push({ repo, name });
      for (const name of listDir(join(dir, '.claude', 'skills'))) {
        if (existsSync(join(dir, '.claude', 'skills', name, 'SKILL.md'))) skills.push({ repo, name });
      }
    }
  }
  return { mcp, skills };
}

const MARKER = { skill: 'SKILL.md', plugin: join('.claude-plugin', 'plugin.json') };

function resolveSources(entries, projectsDirs) {
  const resolved = {};
  const locate = (owner, repo) => {
    resolved[repoKey(owner, repo)] ??= { ...resolveRepoDir(owner, repo, projectsDirs), repo, paths: {} };
    return resolved[repoKey(owner, repo)];
  };
  for (const e of entries.filter(x => x.enabled)) {
    const source = locate(e.source.owner, e.source.repo);
    if (Array.isArray(e.scope?.repos)) for (const repo of e.scope.repos) locate(e.source.owner, repo);
    if (source.dir && e.source.path) {
      const path = join(source.dir, e.source.path);
      source.paths[e.source.path] = !MARKER[e.kind] || existsSync(join(path, MARKER[e.kind])) ? realpathOrNull(path) : null;
    }
  }
  return resolved;
}

// Take every reading and compare. `home` holds the .claude files.
export function inspectWorkstation({ entries, projectsDirs, home, skillsDir = join(home, '.claude', 'skills'), inspectCheckout = inspectSkillCheckout }) {
  const resolved = resolveSources(entries, projectsDirs);
  const declared = readProjectDeclarations(projectsDirs);
  const sources = new Set(entries.filter(e => e.enabled && e.scope !== 'project').map(e => repoKey(e.source.owner, e.source.repo)));
  const checkouts = [...sources].map(k => resolved[k]).filter(r => r.dir).map(r => {
    const paths = Object.keys(r.paths).sort();
    const { current, headline } = inspectCheckout(r.dir, { paths: paths.length > 0 ? paths : ['.'] });
    return { repo: r.repo, dir: r.dir, current, headline };
  });
  const drift = computeDrift({
    entries,
    resolved,
    skills: readSkillRegistry(skillsDir),
    mcpServers: readMcpServers(join(home, '.claude.json')),
    plugins: readInstalledPlugins(join(home, '.claude', 'plugins', 'installed_plugins.json')),
    projectMcp: declared.mcp,
    checkouts,
    ctx: {
      home,
      projectsDir: projectsDirs[0],
      repos: Object.fromEntries(Object.values(resolved).filter(r => r.dir).map(r => [r.repo, r.dir])),
    },
  });
  return { ...drift, inventory: { projectSkills: declared.skills } };
}
