// Workstation manifest (ADR-017): the skills, MCP servers and plugins wanted on
// the owner's machine, as data. This module is the pure core: the validator,
// the loader that merges the public file with the private overlay, placeholder
// expansion and the canonical form. It reads files and nothing else; it never
// touches ~/.claude, the claude CLI or the network.
//
// Two files share one schema (schemas/v1/workstation-manifest.v1.schema.json):
// config/workstation.json is committed to this public repo and holds public
// entries only; the overlay is a local file (versioned in a private repo) for
// entries whose source is private. A private repo name must never reach the
// committed file, since a commit here is a permanent disclosure.
//
// The validator is hand-written (zero dependencies). src/workstation.test.js
// holds the constants below to the schema, so the two cannot drift.

import { readFile } from 'node:fs/promises';
import { findBlockedPattern } from './safety.js';

export const KINDS = ['skill', 'mcp', 'plugin'];
// String scopes. The third form is { repos: [...] } (MCP servers and plugins only).
export const SCOPE_KEYWORDS = ['user', 'project'];
export const MCP_TRANSPORTS = ['stdio'];
export const MAX_NOTES_LENGTH = 500;

export const TOP_KEYS = ['$schema', 'version', 'owner', 'entries'];
export const TOP_REQUIRED = ['version', 'owner', 'entries'];
export const ENTRY_KEYS = ['kind', 'name', 'source', 'scope', 'enabled', 'mcp', 'plugin', 'notes'];
export const ENTRY_REQUIRED = ['kind', 'name', 'source', 'scope', 'enabled'];
export const SOURCE_KEYS = ['repo', 'owner', 'path'];
export const MCP_KEYS = ['transport', 'command', 'args', 'env'];
export const MCP_REQUIRED = ['transport', 'command'];
export const PLUGIN_KEYS = ['marketplace', 'marketplaceSource'];

export const PATTERNS = {
  name: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
  // A repo short name, never `.` or `..`, since it becomes a directory name.
  repo: /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/,
  owner: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/,
  // Relative to the repo root; `.` is the root itself; no `..` segment.
  path: /^(?!(?:.*\/)?\.\.(?:\/|$))(?:\.|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/,
  envKey: /^[A-Za-z_][A-Za-z0-9_]*$/,
};

// A literal home directory in either file would tie it to one machine and,
// in the committed file, publish a local path. ${HOME}/${REPO} exist for this.
const HOME_PATH = /\/home\/|\/Users\//;

const PLACEHOLDER_SIMPLE = { REPO: 'repo', HOME: 'home', PROJECTS_DIR: 'projectsDir' };

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;

// Every `${...}` in `str`, each as { inner } or { malformed: true }.
function scanPlaceholders(str) {
  const found = [];
  let i = str.indexOf('${');
  while (i !== -1) {
    const end = str.indexOf('}', i + 2);
    if (end === -1) { found.push({ malformed: true, start: i, end: str.length }); break; }
    found.push({ inner: str.slice(i + 2, end), start: i, end: end + 1 });
    i = str.indexOf('${', end + 1);
  }
  return found;
}

// null when the placeholder body is a known form, else the reason.
function placeholderProblem(p) {
  if (p.malformed) return 'unterminated placeholder';
  if (Object.hasOwn(PLACEHOLDER_SIMPLE, p.inner)) return null;
  if (p.inner.startsWith('REPO:')) {
    return PATTERNS.repo.test(p.inner.slice(5)) ? null : `bad repo name in placeholder \${${p.inner}}`;
  }
  return `unknown placeholder \${${p.inner}}`;
}

function checkPlaceholders(str, where, errors) {
  for (const p of scanPlaceholders(str)) {
    const problem = placeholderProblem(p);
    if (problem) errors.push(`${where}: ${problem}`);
  }
}

function checkKeys(obj, allowed, where, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push(`${where}: unknown key "${k}"`);
  }
}

function walkStrings(value, where, visit) {
  if (typeof value === 'string') visit(value, where);
  else if (Array.isArray(value)) value.forEach((v, i) => walkStrings(v, `${where}[${i}]`, visit));
  else if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      visit(k, where ? `${where} key` : 'key');
      walkStrings(v, where ? `${where}.${k}` : k, visit);
    }
  }
}

function validateScope(scope, kind, where, errors) {
  if (typeof scope === 'string') {
    if (!SCOPE_KEYWORDS.includes(scope)) errors.push(`${where}.scope: must be one of ${SCOPE_KEYWORDS.join(', ')} or { repos: [...] }`);
    return;
  }
  if (!isObject(scope)) { errors.push(`${where}.scope: must be a string or { repos: [...] }`); return; }
  // Skills stay user or project scope in v1 (owner decision on #522).
  if (kind === 'skill') { errors.push(`${where}.scope: skills are user or project scope in v1; per-repo scope is for MCP servers and plugins`); return; }
  checkKeys(scope, ['repos'], `${where}.scope`, errors);
  const { repos } = scope;
  if (!Array.isArray(repos) || repos.length === 0) { errors.push(`${where}.scope.repos: must be a non-empty array`); return; }
  if (repos.some(r => typeof r !== 'string' || !PATTERNS.repo.test(r))) errors.push(`${where}.scope.repos: every item must be a repo name`);
  if (new Set(repos).size !== repos.length) errors.push(`${where}.scope.repos: items must be unique`);
}

function validateSource(source, kind, where, errors) {
  if (!isObject(source)) { errors.push(`${where}.source: must be an object`); return; }
  checkKeys(source, SOURCE_KEYS, `${where}.source`, errors);
  if (typeof source.repo !== 'string' || !PATTERNS.repo.test(source.repo)) errors.push(`${where}.source.repo: required, a repo name`);
  if (source.owner !== undefined && (typeof source.owner !== 'string' || !PATTERNS.owner.test(source.owner))) {
    errors.push(`${where}.source.owner: must be a GitHub owner name`);
  }
  if (source.path !== undefined && (typeof source.path !== 'string' || !PATTERNS.path.test(source.path))) {
    errors.push(`${where}.source.path: must be a relative path inside the repo`);
  } else if (source.path === undefined && (kind === 'skill' || kind === 'plugin')) {
    errors.push(`${where}.source.path: required for a ${kind}`);
  }
}

function validateMcp(block, where, errors) {
  if (!isObject(block)) { errors.push(`${where}.mcp: must be an object`); return; }
  checkKeys(block, MCP_KEYS, `${where}.mcp`, errors);
  if (!MCP_TRANSPORTS.includes(block.transport)) errors.push(`${where}.mcp.transport: must be one of ${MCP_TRANSPORTS.join(', ')}`);
  if (!isNonEmptyString(block.command)) errors.push(`${where}.mcp.command: required, a non-empty string`);
  else checkPlaceholders(block.command, `${where}.mcp.command`, errors);
  if (block.args !== undefined) {
    if (!Array.isArray(block.args) || block.args.some(a => typeof a !== 'string')) errors.push(`${where}.mcp.args: must be an array of strings`);
    else block.args.forEach((a, i) => checkPlaceholders(a, `${where}.mcp.args[${i}]`, errors));
  }
  if (block.env !== undefined) {
    if (!isObject(block.env)) { errors.push(`${where}.mcp.env: must be an object of strings`); return; }
    for (const [k, v] of Object.entries(block.env)) {
      if (!PATTERNS.envKey.test(k)) errors.push(`${where}.mcp.env: bad variable name "${k}"`);
      if (typeof v !== 'string') errors.push(`${where}.mcp.env.${k}: must be a string`);
      else checkPlaceholders(v, `${where}.mcp.env.${k}`, errors);
    }
  }
}

function validatePlugin(block, where, errors) {
  if (!isObject(block)) { errors.push(`${where}.plugin: must be an object`); return; }
  checkKeys(block, PLUGIN_KEYS, `${where}.plugin`, errors);
  if (typeof block.marketplace !== 'string' || !PATTERNS.name.test(block.marketplace)) errors.push(`${where}.plugin.marketplace: required, a marketplace name`);
  if (!isNonEmptyString(block.marketplaceSource)) errors.push(`${where}.plugin.marketplaceSource: required, a non-empty string`);
  else checkPlaceholders(block.marketplaceSource, `${where}.plugin.marketplaceSource`, errors);
}

function validateEntry(entry, where, errors) {
  if (!isObject(entry)) { errors.push(`${where}: must be an object`); return; }
  checkKeys(entry, ENTRY_KEYS, where, errors);
  for (const k of ENTRY_REQUIRED) if (entry[k] === undefined) errors.push(`${where}: missing required "${k}"`);
  const { kind } = entry;
  if (entry.kind !== undefined && !KINDS.includes(kind)) errors.push(`${where}.kind: must be one of ${KINDS.join(', ')}`);
  if (entry.name !== undefined && (typeof entry.name !== 'string' || !PATTERNS.name.test(entry.name))) errors.push(`${where}.name: letters, digits, dot, underscore, hyphen`);
  if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') errors.push(`${where}.enabled: must be a boolean`);
  if (entry.notes !== undefined && (typeof entry.notes !== 'string' || entry.notes.length > MAX_NOTES_LENGTH)) errors.push(`${where}.notes: a string of at most ${MAX_NOTES_LENGTH} characters`);
  if (entry.source !== undefined) validateSource(entry.source, kind, where, errors);
  if (entry.scope !== undefined) validateScope(entry.scope, kind, where, errors);

  if (kind === 'mcp') {
    if (entry.mcp === undefined) errors.push(`${where}: an mcp entry needs an "mcp" block`);
    else validateMcp(entry.mcp, where, errors);
  } else if (entry.mcp !== undefined) errors.push(`${where}: only an mcp entry may have an "mcp" block`);
  if (kind === 'plugin') {
    if (entry.plugin === undefined) errors.push(`${where}: a plugin entry needs a "plugin" block`);
    else validatePlugin(entry.plugin, where, errors);
  } else if (entry.plugin !== undefined) errors.push(`${where}: only a plugin entry may have a "plugin" block`);
}

/**
 * Validate one manifest file's parsed contents (the public file or the overlay).
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateManifest(obj) {
  const errors = [];
  if (!isObject(obj)) return { ok: false, errors: ['manifest: must be a JSON object'] };
  checkKeys(obj, TOP_KEYS, 'manifest', errors);
  if (obj.$schema !== undefined && typeof obj.$schema !== 'string') errors.push('$schema: must be a string');
  if (obj.version !== 1) errors.push('version: must be 1');
  if (typeof obj.owner !== 'string' || !PATTERNS.owner.test(obj.owner)) errors.push('owner: required, a GitHub owner name');
  if (!Array.isArray(obj.entries)) {
    errors.push('entries: must be an array');
  } else {
    const seen = new Set();
    obj.entries.forEach((entry, i) => {
      validateEntry(entry, `entries[${i}]`, errors);
      if (isObject(entry) && typeof entry.kind === 'string' && typeof entry.name === 'string') {
        const id = `${entry.kind}:${entry.name}`;
        if (seen.has(id)) errors.push(`entries[${i}]: duplicate ${entry.kind} entry "${entry.name}"`);
        seen.add(id);
      }
    });
  }
  walkStrings(obj, '', (s, where) => {
    const at = where || 'manifest';
    if (HOME_PATH.test(s)) errors.push(`${at}: literal home-directory path; use \${HOME}, \${REPO} or \${PROJECTS_DIR}`);
    const blocked = findBlockedPattern(s);
    if (blocked) errors.push(`${at}: secret-shaped string (blocked pattern ${blocked}); keep secrets out of the manifest`);
  });
  return { ok: errors.length === 0, errors };
}

/**
 * Expand ${REPO}, ${REPO:<name>}, ${HOME} and ${PROJECTS_DIR} in one pass.
 * Fails closed: an unknown or malformed placeholder, or one with no value in
 * `ctx`, throws rather than leaving a literal or an empty string behind.
 * @param {string} str
 * @param {{ repo?: string, repos?: Record<string,string>, home?: string, projectsDir?: string }} ctx
 */
export function expandPlaceholders(str, ctx = {}) {
  let out = '';
  let last = 0;
  for (const p of scanPlaceholders(str)) {
    const problem = placeholderProblem(p);
    if (problem) throw new Error(`${problem} in "${str}"`);
    let value;
    let label;
    if (Object.hasOwn(PLACEHOLDER_SIMPLE, p.inner)) {
      label = p.inner;
      value = ctx[PLACEHOLDER_SIMPLE[p.inner]];
    } else {
      const name = p.inner.slice(5);
      label = `REPO:${name}`;
      value = ctx.repos && Object.hasOwn(ctx.repos, name) ? ctx.repos[name] : undefined;
    }
    if (!isNonEmptyString(value)) throw new Error(`\${${label}} has no value (repo or directory missing)`);
    out += str.slice(last, p.start) + value;
    last = p.end;
  }
  return out + str.slice(last);
}

const SOURCE_ORDER = SOURCE_KEYS;
const MCP_ORDER = MCP_KEYS;

// Known keys first in the given order, then any others alphabetically.
function ordered(obj, order, valueFn = (k, v) => v) {
  if (!isObject(obj)) return obj;
  const keys = [...order.filter(k => Object.hasOwn(obj, k)), ...Object.keys(obj).filter(k => !order.includes(k)).sort()];
  // Null prototype: a plain {} would route an accepted "__proto__" key (a
  // valid env variable name) through the inherited setter and drop it.
  const out = Object.create(null);
  for (const k of keys) out[k] = valueFn(k, obj[k]);
  return out;
}

function canonicalEntry(entry) {
  return ordered(entry, ENTRY_KEYS, (k, v) => {
    if (k === 'source') return ordered(v, SOURCE_ORDER);
    if (k === 'scope' && isObject(v) && Array.isArray(v.repos)) return ordered({ ...v, repos: [...v.repos].sort() }, ['repos']);
    if (k === 'mcp') return ordered(v, MCP_ORDER, (mk, mv) => (mk === 'env' ? ordered(mv, []) : mv));
    if (k === 'plugin') return ordered(v, PLUGIN_KEYS);
    return v;
  });
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The canonical text of a manifest: entries sorted by kind then name, keys in
 * a fixed order, scope repos and env keys sorted (args keep their order), two-
 * space JSON with a trailing newline. The committed file must equal this.
 */
export function canonicalise(manifest) {
  const entries = Array.isArray(manifest.entries)
    ? [...manifest.entries].map(canonicalEntry).sort((a, b) => cmp(String(a.kind), String(b.kind)) || cmp(String(a.name), String(b.name)))
    : manifest.entries;
  return JSON.stringify(ordered({ ...manifest, entries }, TOP_KEYS), null, 2) + '\n';
}

async function readManifestFile(path, label) {
  const raw = await readFile(path, 'utf8');
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} manifest ${path}: invalid JSON (${err.message})`);
  }
  const { ok, errors } = validateManifest(obj);
  if (!ok) {
    const err = new Error(`${label} manifest ${path} is invalid:\n  ${errors.join('\n  ')}`);
    err.errors = errors;
    throw err;
  }
  return obj;
}

function resolveEntries(manifest, origin) {
  return manifest.entries.map(e => ({ ...e, source: { ...e.source, owner: e.source.owner ?? manifest.owner }, origin }));
}

/**
 * Load the public manifest and, when present, the private overlay. A missing
 * overlay file is normal (another machine, or no private entries); a missing
 * or invalid public file, an invalid overlay, or the same (kind, name) in both
 * files is an error. Each returned entry carries `origin` ('public' or
 * 'overlay') and a resolved `source.owner`.
 * @returns {Promise<{ entries: object[], warnings: string[] }>}
 */
export async function loadManifest({ path, overlayPath } = {}) {
  const warnings = [];
  const pub = await readManifestFile(path, 'public');
  const entries = resolveEntries(pub, 'public');
  if (overlayPath) {
    let overlay = null;
    try {
      overlay = await readManifestFile(overlayPath, 'overlay');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (overlay) {
      const publicIds = new Set(entries.map(e => `${e.kind}:${e.name}`));
      const errors = [];
      for (const e of overlay.entries) {
        if (publicIds.has(`${e.kind}:${e.name}`)) errors.push(`duplicate ${e.kind} entry "${e.name}" in both the public manifest and the overlay`);
      }
      if (errors.length > 0) {
        const err = new Error(`duplicate entries across the public manifest and the overlay:\n  ${errors.join('\n  ')}`);
        err.errors = errors;
        throw err;
      }
      entries.push(...resolveEntries(overlay, 'overlay'));
    }
  }
  return { entries, warnings };
}
