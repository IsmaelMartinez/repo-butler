// What the workstation has against what the manifest wants (ADR-017). Pure:
// src/workstation-io.js takes the readings and this module compares them.
//
// One rule runs through it: "could not check" is never "checked, fine". A
// registry that could not be read is null and yields `unread`; an empty one is
// an empty object and yields `missing`.

import { expandPlaceholders } from './workstation.js';

// `warn` states are something to fix and decide the exit code. `info` states
// are choices the owner may well have made.
export const DRIFT_STATES = {
  missing: 'warn',
  mismatch: 'warn',
  copy: 'warn',
  broken: 'warn',
  'source-not-cloned': 'warn',
  'source-path-missing': 'warn',
  'disabled-but-installed': 'warn',
  unread: 'warn',
  unmanaged: 'info',
  shadowed: 'info',
};

export const repoKey = (owner, repo) => `${owner}/${repo}`.toLowerCase();

const CLONE_REASON = {
  'not-cloned': 'is not cloned in any project folder',
  ambiguous: 'is cloned from several owners, so which one is meant is unknown',
  'origin-mismatch': 'was found only as a checkout with a different origin',
};

const isRepoScope = (scope) => typeof scope === 'object' && scope !== null;
const pluginId = (e) => `${e.name}@${e.plugin.marketplace}`;

// Names what differs, never the values: an env value can be a secret, and this
// output is shown to an agent.
function mcpDifferences(want, have) {
  const diffs = [];
  if ((have.type ?? 'stdio') !== 'stdio') diffs.push('transport');
  if (want.command !== have.command) diffs.push('command');
  const args = have.args ?? [];
  if (want.args.length !== args.length || want.args.some((a, i) => a !== args[i])) diffs.push('args');
  const env = have.env ?? {};
  for (const k of [...new Set([...Object.keys(want.env), ...Object.keys(env)])].sort()) {
    if (want.env[k] !== env[k]) diffs.push(`env ${k}`);
  }
  return diffs;
}

function expandMcp(entry, ctx) {
  const x = (s) => expandPlaceholders(s, ctx);
  return {
    command: x(entry.mcp.command),
    args: (entry.mcp.args ?? []).map(x),
    env: Object.fromEntries(Object.entries(entry.mcp.env ?? {}).map(([k, v]) => [k, x(v)])),
  };
}

function checkSkill(entry, source, { skills }) {
  if (skills === null) return ['unread', 'the skill registry could not be read'];
  const have = Object.hasOwn(skills, entry.name) ? skills[entry.name] : null;
  if (!have) return ['missing', 'not in the skill registry'];
  if (have.status === 'broken') return ['broken', 'the registry link points at nothing'];
  if (have.status === 'copy') return ['copy', 'installed as a copy, so a merge never reaches it'];
  if (have.target !== source.paths[entry.source.path]) return ['mismatch', `linked to ${have.target}`];
  return null;
}

// [label, checkout dir] for each place a per-repo entry belongs, or the first
// repo that cannot be located.
function scopeTargets(entry, places) {
  const targets = [];
  for (const repo of entry.scope.repos) {
    const r = places[repoKey(entry.source.owner, repo)];
    if (!r?.dir) return { missing: repo, reason: r?.reason };
    targets.push([repo, r.dir]);
  }
  return { targets };
}

function checkMcp(entry, source, { mcpServers, targets: checkoutsByName, ctx }) {
  if (mcpServers === null) return ['unread', 'the Claude Code config could not be read'];
  let want;
  try {
    want = expandMcp(entry, { ...ctx, repo: source.dir, repos: ctx.repos?.[entry.source.owner.toLowerCase()] });
  } catch (err) {
    return ['unread', err.message];
  }
  let places = [['user scope', mcpServers.user]];
  if (isRepoScope(entry.scope)) {
    const { targets, missing, reason } = scopeTargets(entry, checkoutsByName);
    if (missing) return ['source-not-cloned', `${missing} ${CLONE_REASON[reason] ?? CLONE_REASON['not-cloned']}`];
    places = targets.map(([repo, dir]) => [repo, mcpServers.local[dir] ?? {}]);
  }
  for (const [label, servers] of places) {
    if (!Object.hasOwn(servers, entry.name)) return ['missing', `not registered (${label})`];
    const diffs = mcpDifferences(want, servers[entry.name]);
    if (diffs.length > 0) return ['mismatch', `registered with a different ${diffs.join(', ')} (${label})`];
  }
  return null;
}

function checkPlugin(entry, source, { plugins, targets: checkoutsByName }) {
  if (plugins === null) return ['unread', 'the plugin registry could not be read'];
  const installs = Object.hasOwn(plugins, pluginId(entry)) ? plugins[pluginId(entry)] : [];
  if (!isRepoScope(entry.scope)) {
    return installs.some(i => i.scope === 'user') ? null : ['missing', 'not installed (user scope)'];
  }
  const { targets, missing, reason } = scopeTargets(entry, checkoutsByName);
  if (missing) return ['source-not-cloned', `${missing} ${CLONE_REASON[reason] ?? CLONE_REASON['not-cloned']}`];
  const absent = targets.filter(([, dir]) => !installs.some(i => i.scope === 'local' && i.projectPath === dir));
  return absent.length === 0 ? null : ['missing', `not installed in ${absent.map(([repo]) => repo).join(', ')}`];
}

const CHECKS = { skill: checkSkill, mcp: checkMcp, plugin: checkPlugin };

function isInstalled(entry, { skills, mcpServers, plugins }) {
  if (entry.kind === 'skill') return skills === null ? null : Object.hasOwn(skills, entry.name);
  if (entry.kind === 'plugin') return plugins === null ? null : Object.hasOwn(plugins, pluginId(entry));
  if (mcpServers === null) return null;
  return [mcpServers.user, ...Object.values(mcpServers.local)].some(s => Object.hasOwn(s, entry.name));
}

function checkEntry(entry, readings) {
  // Committed inside a repo, so there is nothing to install or compare, and a
  // same-named install elsewhere is not this entry.
  if (entry.scope === 'project') return null;
  if (!entry.enabled) {
    const installed = isInstalled(entry, readings);
    if (installed === null) return ['unread', 'could not check that this disabled entry is not installed'];
    return installed ? ['disabled-but-installed', 'the manifest disables it, but it is installed'] : null;
  }
  const source = readings.resolved[repoKey(entry.source.owner, entry.source.repo)];
  if (!source?.dir) {
    return ['source-not-cloned', `${entry.source.repo} ${CLONE_REASON[source?.reason] ?? CLONE_REASON['not-cloned']}`];
  }
  const { path } = entry.source;
  if (path && (!source.paths[path] || source.unmarked?.includes(`${entry.kind}:${path}`))) {
    return ['source-path-missing', `${entry.source.repo} has no ${entry.kind} at ${entry.source.path}`];
  }
  return CHECKS[entry.kind](entry, source, readings);
}

function unmanagedItems(entries, { skills, mcpServers, plugins }) {
  const ids = (kind, name = (e) => e.name) => new Set(entries.filter(e => e.kind === kind && e.scope !== 'project').map(name));
  const known = { skill: ids('skill'), mcp: ids('mcp'), plugin: ids('plugin', pluginId) };
  const items = [];
  const add = (kind, name, detail) => { if (!known[kind].has(name)) items.push({ kind, name, detail }); };
  for (const [name, s] of Object.entries(skills ?? {})) add('skill', name, s.target ? `linked to ${s.target}` : 'a folder in the skill registry');
  for (const name of Object.keys(mcpServers?.user ?? {})) add('mcp', name, 'registered at user scope');
  for (const [dir, servers] of Object.entries(mcpServers?.local ?? {})) {
    for (const name of Object.keys(servers)) add('mcp', name, `registered for ${dir}`);
  }
  for (const [name, installs] of Object.entries(plugins ?? {})) {
    add('plugin', name, `installed at ${[...new Set(installs.map(i => i.scope))].join(', ')} scope`);
  }
  return items;
}

/**
 * @param {object} r
 * @param {object[]} r.entries  loadManifest() entries
 * @param {Record<string, { dir: string|null, reason?: string, paths?: Record<string, string|null>, unmarked?: string[] }>} r.resolved
 *   by repoKey; `paths` maps a manifest source.path to its real path, or null when it is not there;
 *   `unmarked` lists the `kind:path` pairs whose folder lacks that kind's marker file
 * @param {Record<string, { dir: string|null, reason?: string }>} [r.targets]
 *   where a per-repo entry is installed, keyed by its source owner and the target's name;
 *   the checkout may belong to another owner, since a scope names only the repo
 * @param {Record<string, { status: 'link'|'copy'|'broken', target?: string }>|null} r.skills
 * @param {{ user: object, local: Record<string, object> }|null} r.mcpServers
 * @param {Record<string, { scope: string, projectPath?: string }[]>|null} r.plugins
 * @param {{ repo: string, name: string }[]} [r.projectMcp]  names declared in cloned repos' .mcp.json
 * @param {{ repo: string, current: boolean, headline: string }[]} [r.checkouts]
 * @param {{ home?: string, projectsDir?: string, repos?: object }} [r.ctx]  placeholder values;
 *   `repos` maps an owner (lower case) to name -> checkout, so ${REPO:x} means the entry's own owner's x
 */
export function computeDrift({ entries, resolved, targets = resolved, skills, mcpServers, plugins, projectMcp = [], checkouts = [], ctx = {} }) {
  const readings = { resolved, targets, skills, mcpServers, plugins, ctx };
  const findings = [];
  const add = (kind, name, state, detail, origin) => findings.push({
    type: 'workstation-drift', kind, name, state, level: DRIFT_STATES[state], origin, detail,
  });

  for (const entry of entries) {
    const drift = checkEntry(entry, readings);
    if (drift) add(entry.kind, entry.name, ...drift, entry.origin);
    if (entry.kind === 'mcp' && entry.enabled && entry.scope === 'user') {
      const also = projectMcp.filter(p => p.name === entry.name).map(p => p.repo);
      if (also.length > 0) add('mcp', entry.name, 'shadowed', `also declared in .mcp.json of ${also.join(', ')}`, entry.origin);
    }
  }
  // `origin: 'local'`: nothing says whether an unmanaged item is public.
  for (const u of unmanagedItems(entries, readings)) add(u.kind, u.name, 'unmanaged', u.detail, 'local');

  const toFix = findings.filter(f => f.level === 'warn').length;
  const stale = checkouts.filter(c => !c.current);
  const unmanaged = findings.filter(f => f.state === 'unmanaged').length;
  const parts = [];
  if (toFix > 0) parts.push(`${toFix} item(s) differ from the manifest`);
  if (stale.length > 0) parts.push(`${stale.length} source checkout(s) not current`);
  if (parts.length === 0) parts.push('workstation matches the manifest');
  if (unmanaged > 0) parts.push(`${unmanaged} installed but not in the manifest`);
  return { current: toFix === 0 && stale.length === 0, headline: parts.join(', '), findings, checkouts };
}
