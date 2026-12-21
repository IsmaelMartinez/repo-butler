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

// owner/repo from a GitHub remote URL, or null. Over HTTP only github.com is
// GitHub. An ssh host may be a local alias (github-work, github.com-work).
const HTTP_REMOTE = /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;
const SSH_REMOTE = /^(?:ssh:\/\/)?(?:[^@/:\s]+@)?github(?:\.com)?(?:-[\w-]+)?[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;
export function parseGitHubSlug(url) {
  const text = String(url ?? '').trim();
  return (text.match(HTTP_REMOTE) ?? text.match(SSH_REMOTE))?.[1] ?? null;
}

// Every git checkout in a folder named `repo`, with the owner/repo of its origin.
function checkoutsNamed(repo, projectsDirs) {
  return projectsDirs.map(parent => realpathOrNull(join(parent, repo)))
    .filter(dir => dir && existsSync(join(dir, '.git')))
    .map(dir => ({ dir, slug: parseGitHubSlug(runGit(['config', '--get', 'remote.origin.url'], { cwd: dir }))?.toLowerCase() }));
}

// The first checkout named `repo` whose origin really is owner/repo. A folder
// name alone proves nothing: a fork of someone else's repo has the same one.
export function resolveRepoDir(owner, repo, projectsDirs) {
  const found = checkoutsNamed(repo, projectsDirs);
  const dir = found.find(c => c.slug === repoKey(owner, repo))?.dir;
  return dir ? { dir } : { dir: null, reason: found.length > 0 ? 'origin-mismatch' : 'not-cloned' };
}

// Where a per-repo entry is installed. A scope gives only the repo's name, so
// its owner need not be the source's: the source owner's checkout is preferred,
// then the only owner's checkout of that name.
export function resolveTargetDir(sourceOwner, repo, projectsDirs) {
  const found = checkoutsNamed(repo, projectsDirs).filter(c => c.slug?.endsWith(`/${repo.toLowerCase()}`));
  const own = found.find(c => c.slug === repoKey(sourceOwner, repo));
  if (own) return { dir: own.dir };
  if (new Set(found.map(c => c.slug)).size > 1) return { dir: null, reason: 'ambiguous' };
  return found.length > 0 ? { dir: found[0].dir } : resolveRepoDir(sourceOwner, repo, projectsDirs);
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

// A map that is absent is empty; one of the wrong shape is unread.
const isMapOrAbsent = (v) => v === undefined || isObject(v);

const serversOf = (o) => (isObject(o?.mcpServers)
  ? Object.fromEntries(Object.entries(o.mcpServers).filter(([, v]) => isObject(v)))
  : {});

export function readMcpServers(claudeJsonPath) {
  const json = readJson(claudeJsonPath);
  if (json === undefined) return { user: {}, local: {} };
  if (!isObject(json) || !isMapOrAbsent(json.mcpServers) || !isMapOrAbsent(json.projects)) return null;
  const local = {};
  for (const [dir, project] of Object.entries(json.projects ?? {})) {
    if (!isMapOrAbsent(project?.mcpServers)) return null;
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

// The repo's own default branch, from the clone's record of it, else the remote.
function defaultBranchOf(dir) {
  const local = runGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: dir });
  if (local?.startsWith('origin/')) return local.slice('origin/'.length);
  const remote = runGit(['ls-remote', '--symref', 'origin', 'HEAD'], { cwd: dir, timeout: 8000 });
  return remote?.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1] ?? 'main';
}

// Repo names an MCP entry refers to as ${REPO:<name>}.
function placeholderRepos({ mcp }) {
  const text = [mcp?.command, ...(mcp?.args ?? []), ...Object.values(mcp?.env ?? {})].join('\n');
  return [...text.matchAll(/\$\{REPO:([^}]+)\}/g)].map(m => m[1]);
}

const MARKER = { skill: 'SKILL.md', plugin: join('.claude-plugin', 'plugin.json') };

function resolveSources(entries, projectsDirs) {
  const resolved = {};
  const repos = {};
  const targets = {};
  const locate = (owner, repo) => {
    resolved[repoKey(owner, repo)] ??= { ...resolveRepoDir(owner, repo, projectsDirs), repo, paths: {}, unmarked: [] };
    return resolved[repoKey(owner, repo)];
  };
  for (const e of entries.filter(x => x.enabled)) {
    const source = locate(e.source.owner, e.source.repo);
    if (Array.isArray(e.scope?.repos)) {
      for (const repo of e.scope.repos) targets[repoKey(e.source.owner, repo)] ??= resolveTargetDir(e.source.owner, repo, projectsDirs);
    }
    for (const name of placeholderRepos(e)) {
      const { dir } = locate(e.source.owner, name);
      if (dir) (repos[e.source.owner.toLowerCase()] ??= {})[name] = dir;
    }
    // An entry with no path can run anything in the repo.
    if (!e.source.path && e.scope !== 'project') source.wholeRepo = true;
    if (source.dir && e.source.path) {
      const path = join(source.dir, e.source.path);
      source.paths[e.source.path] = realpathOrNull(path);
      // Kept per kind: an MCP server may share its path with a skill.
      if (MARKER[e.kind] && !existsSync(join(path, MARKER[e.kind]))) source.unmarked.push(`${e.kind}:${e.source.path}`);
    }
  }
  return { resolved, repos, targets };
}

// Take every reading and compare. `home` holds the .claude files.
export function inspectWorkstation({ entries, projectsDirs, home, skillsDir = join(home, '.claude', 'skills'), inspectCheckout = inspectSkillCheckout }) {
  const { resolved, repos, targets } = resolveSources(entries, projectsDirs);
  const declared = readProjectDeclarations(projectsDirs);
  const sources = new Set(entries.filter(e => e.enabled && e.scope !== 'project').map(e => repoKey(e.source.owner, e.source.repo)));
  const checkouts = [...sources].map(k => resolved[k]).filter(r => r.dir).map(r => {
    const paths = r.wholeRepo ? ['.'] : Object.keys(r.paths).sort();
    const { current, headline } = inspectCheckout(r.dir, { paths, defaultBranch: defaultBranchOf(r.dir) });
    return { repo: r.repo, dir: r.dir, current, headline };
  });
  const drift = computeDrift({
    entries,
    resolved,
    targets,
    skills: readSkillRegistry(skillsDir),
    mcpServers: readMcpServers(join(home, '.claude.json')),
    plugins: readInstalledPlugins(join(home, '.claude', 'plugins', 'installed_plugins.json')),
    projectMcp: declared.mcp,
    checkouts,
    ctx: { home, projectsDir: projectsDirs[0], repos },
  });
  return { ...drift, inventory: { projectSkills: declared.skills } };
}
