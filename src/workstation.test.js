import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateManifest, loadManifest, expandPlaceholders, canonicalise,
  KINDS, SCOPE_KEYWORDS, MCP_TRANSPORTS, TOP_KEYS, TOP_REQUIRED, ENTRY_KEYS, ENTRY_REQUIRED,
  SOURCE_KEYS, MCP_KEYS, PLUGIN_KEYS, PATTERNS, MAX_NOTES_LENGTH,
} from './workstation.js';
import { findBlockedPattern } from './safety.js';

const MANIFEST_URL = new URL('../config/workstation.json', import.meta.url);
const SCHEMA_URL = new URL('../schemas/v1/workstation-manifest.v1.schema.json', import.meta.url);
const committedRaw = await readFile(MANIFEST_URL, 'utf8');
const committed = JSON.parse(committedRaw);
const schema = JSON.parse(await readFile(SCHEMA_URL, 'utf8'));

function skill(name, extra = {}) {
  return { kind: 'skill', name, source: { repo: 'example-public', path: `skills/${name}` }, scope: 'user', enabled: true, ...extra };
}
function mcp(name, extra = {}) {
  return {
    kind: 'mcp', name, source: { repo: 'example-public' }, scope: 'user', enabled: true,
    mcp: { transport: 'stdio', command: 'node', args: ['${REPO}/src/mcp.js'], env: {} }, ...extra,
  };
}
function plugin(name, extra = {}) {
  return {
    kind: 'plugin', name, source: { repo: 'example-public', path: `plugins/${name}` },
    scope: { repos: ['example-public'] }, enabled: true,
    plugin: { marketplace: 'example-public', marketplaceSource: '${REPO}' }, ...extra,
  };
}
function manifest(entries, extra = {}) {
  return { version: 1, owner: 'example-owner', entries, ...extra };
}
function errorsOf(obj) {
  const res = validateManifest(obj);
  assert.equal(res.ok, false, 'expected the manifest to be rejected');
  return res.errors.join('\n');
}

function allStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(v => allStrings(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) { out.push(k); allStrings(v, out); }
  }
  return out;
}

describe('validateManifest: valid shapes', () => {
  it('accepts one entry of each kind', () => {
    const res = validateManifest(manifest([skill('a'), mcp('b'), plugin('c')]));
    assert.deepEqual(res, { ok: true, errors: [] });
  });

  it('accepts project scope, a source owner, notes, a disabled entry and every placeholder form', () => {
    const res = validateManifest(manifest([
      skill('a', { scope: 'project', source: { repo: 'r', owner: 'someone-else', path: '.' }, enabled: false, notes: 'kept as history' }),
      mcp('b', { mcp: { transport: 'stdio', command: '${HOME}/bin/tool', args: ['${REPO:other-repo}/x', '${PROJECTS_DIR}'], env: { LEVEL: 'debug' } } }),
    ]));
    assert.deepEqual(res, { ok: true, errors: [] });
  });

  it('accepts an empty entries list', () => {
    assert.equal(validateManifest(manifest([])).ok, true);
  });
});

describe('validateManifest: invalid shapes', () => {
  it('rejects a non-object, a wrong version, a bad owner and unknown top-level keys', () => {
    assert.equal(validateManifest(null).ok, false);
    assert.equal(validateManifest([]).ok, false);
    assert.match(errorsOf(manifest([], { version: 2 })), /version/);
    assert.match(errorsOf(manifest([], { owner: '-bad-' })), /owner/);
    assert.match(errorsOf(manifest([], { extra: true })), /extra/);
    assert.match(errorsOf({ version: 1, entries: [] }), /owner/);
    assert.match(errorsOf({ version: 1, owner: 'o' }), /entries/);
  });

  it('rejects an unknown kind, a missing required field and an unknown entry key', () => {
    assert.match(errorsOf(manifest([skill('a', { kind: 'agent' })])), /kind/);
    const noEnabled = skill('a'); delete noEnabled.enabled;
    assert.match(errorsOf(manifest([noEnabled])), /enabled/);
    const noSource = skill('a'); delete noSource.source;
    assert.match(errorsOf(manifest([noSource])), /source/);
    assert.match(errorsOf(manifest([skill('a', { colour: 'red' })])), /colour/);
    assert.match(errorsOf(manifest([skill('a', { enabled: 'yes' })])), /enabled/);
  });

  it('rejects bad names, repos and paths', () => {
    assert.match(errorsOf(manifest([skill('has space')])), /name/);
    assert.match(errorsOf(manifest([skill('a', { source: { repo: '..', path: 'x' } })])), /repo/);
    assert.match(errorsOf(manifest([skill('a', { source: { repo: 'r', path: '../escape' } })])), /path/);
    assert.match(errorsOf(manifest([skill('a', { source: { repo: 'r', path: 'skills/../../x' } })])), /path/);
    assert.match(errorsOf(manifest([skill('a', { source: { repo: 'r', path: '/abs' } })])), /path/);
    assert.match(errorsOf(manifest([skill('a', { source: { repo: 'r', path: 'x', extra: 1 } })])), /extra/);
    assert.match(errorsOf(manifest([skill('a', { source: { repo: 'r', owner: '-x', path: 'x' } })])), /owner/);
  });

  it('requires source.path for skills and plugins but not for MCP servers', () => {
    assert.match(errorsOf(manifest([skill('a', { source: { repo: 'r' } })])), /path/);
    assert.match(errorsOf(manifest([plugin('a', { source: { repo: 'r' } })])), /path/);
    assert.equal(validateManifest(manifest([mcp('a')])).ok, true);
  });

  it('keeps skills at user or project scope (v1), and checks the repos form', () => {
    assert.match(errorsOf(manifest([skill('a', { scope: { repos: ['r'] } })])), /scope/);
    assert.match(errorsOf(manifest([mcp('a', { scope: 'global' })])), /scope/);
    assert.match(errorsOf(manifest([mcp('a', { scope: { repos: [] } })])), /scope/);
    assert.match(errorsOf(manifest([mcp('a', { scope: { repos: ['r', 'r'] } })])), /scope/);
    assert.match(errorsOf(manifest([mcp('a', { scope: { repos: ['bad name'] } })])), /scope/);
    assert.match(errorsOf(manifest([mcp('a', { scope: { repos: ['r'], extra: 1 } })])), /scope/);
    assert.equal(validateManifest(manifest([mcp('a', { scope: { repos: ['r'] } })])).ok, true);
  });

  it('requires the kind-specific block and forbids the other one', () => {
    const noMcp = mcp('a'); delete noMcp.mcp;
    assert.match(errorsOf(manifest([noMcp])), /mcp/);
    const noPlugin = plugin('a'); delete noPlugin.plugin;
    assert.match(errorsOf(manifest([noPlugin])), /plugin/);
    assert.match(errorsOf(manifest([skill('a', { mcp: mcp('x').mcp })])), /mcp/);
    assert.match(errorsOf(manifest([mcp('a', { plugin: plugin('x').plugin })])), /plugin/);
  });

  it('checks the mcp block: stdio only, a command, string args, safe env keys', () => {
    const with_ = (m) => manifest([mcp('a', { mcp: { ...mcp('a').mcp, ...m } })]);
    assert.match(errorsOf(with_({ transport: 'http' })), /transport/);
    assert.match(errorsOf(with_({ command: '' })), /command/);
    assert.match(errorsOf(with_({ args: [1] })), /args/);
    assert.match(errorsOf(with_({ args: 'x' })), /args/);
    assert.match(errorsOf(with_({ env: { 'BAD-KEY': 'x' } })), /env/);
    assert.match(errorsOf(with_({ env: { OK: 1 } })), /env/);
    assert.match(errorsOf(with_({ url: 'x' })), /url/);
  });

  it('checks the plugin block', () => {
    assert.match(errorsOf(manifest([plugin('a', { plugin: { marketplace: 'm' } })])), /marketplaceSource/);
    assert.match(errorsOf(manifest([plugin('a', { plugin: { marketplace: 'bad name', marketplaceSource: '${REPO}' } })])), /marketplace/);
  });

  it('caps notes', () => {
    assert.match(errorsOf(manifest([skill('a', { notes: 'x'.repeat(MAX_NOTES_LENGTH + 1) })])), /notes/);
    assert.equal(validateManifest(manifest([skill('a', { notes: 'x'.repeat(MAX_NOTES_LENGTH) })])).ok, true);
  });

  it('rejects a duplicate (kind, name) inside one file, but allows one name across kinds', () => {
    assert.match(errorsOf(manifest([skill('a'), skill('a')])), /duplicate/i);
    assert.equal(validateManifest(manifest([skill('a'), mcp('a')])).ok, true);
  });

  it('rejects an unknown or malformed placeholder in an expandable field', () => {
    const args = (a) => manifest([mcp('a', { mcp: { ...mcp('a').mcp, args: a } })]);
    assert.match(errorsOf(args(['${USER}/x'])), /placeholder/);
    assert.match(errorsOf(args(['${REPO:}'])), /placeholder/);
    assert.match(errorsOf(args(['${REPO:bad name}'])), /placeholder/);
    assert.match(errorsOf(args(['${REPO'])), /placeholder/);
    assert.match(errorsOf(manifest([plugin('a', { plugin: { marketplace: 'm', marketplaceSource: '${NOPE}' } })])), /placeholder/);
    assert.match(errorsOf(manifest([mcp('a', { mcp: { ...mcp('a').mcp, command: '${PATH}' } })])), /placeholder/);
    assert.match(errorsOf(manifest([mcp('a', { mcp: { ...mcp('a').mcp, env: { X: '${SECRET}' } } })])), /placeholder/);
  });

  it('rejects a literal /home/ or /Users/ path anywhere in the file', () => {
    assert.match(errorsOf(manifest([mcp('a', { mcp: { ...mcp('a').mcp, args: ['/home/someone/x/src/mcp.js'] } })])), /home/i);
    assert.match(errorsOf(manifest([mcp('a', { mcp: { ...mcp('a').mcp, command: '/Users/someone/bin/node' } })])), /home/i);
    assert.match(errorsOf(manifest([skill('a', { notes: 'lives in /home/someone' })])), /home/i);
  });

  it('rejects a secret-shaped string anywhere in the file (src/safety.js detectors)', () => {
    const token = 'ghp_' + 'a'.repeat(36);
    assert.match(errorsOf(manifest([mcp('a', { mcp: { ...mcp('a').mcp, env: { GH_TOKEN: token } } })])), /secret|blocked/i);
    assert.match(errorsOf(manifest([skill('a', { notes: 'key ' + 'sk-ant-' + 'b'.repeat(24) })])), /secret|blocked/i);
  });
});

describe('expandPlaceholders', () => {
  const ctx = { repo: '/w/self', repos: { other: '/w/other' }, home: '/h', projectsDir: '/p' };

  it('expands every known form, more than once per string', () => {
    assert.equal(expandPlaceholders('${REPO}/src/mcp.js', ctx), '/w/self/src/mcp.js');
    assert.equal(expandPlaceholders('${REPO:other}/a:${HOME}:${PROJECTS_DIR}', ctx), '/w/other/a:/h:/p');
    assert.equal(expandPlaceholders('${REPO}${REPO}', ctx), '/w/self/w/self');
    assert.equal(expandPlaceholders('plain', ctx), 'plain');
  });

  it('fails closed on an unknown placeholder, a malformed one or a missing value', () => {
    assert.throws(() => expandPlaceholders('${USER}', ctx), /placeholder/);
    assert.throws(() => expandPlaceholders('${REPO', ctx), /placeholder/);
    assert.throws(() => expandPlaceholders('${REPO:missing}', ctx), /missing/);
    assert.throws(() => expandPlaceholders('${REPO}', { ...ctx, repo: undefined }), /REPO/);
    assert.throws(() => expandPlaceholders('${HOME}', { ...ctx, home: '' }), /HOME/);
    assert.throws(() => expandPlaceholders('${PROJECTS_DIR}', {}), /PROJECTS_DIR/);
  });

  it('does not re-expand a value that itself looks like a placeholder', () => {
    assert.equal(expandPlaceholders('${HOME}', { home: '${REPO}' }), '${REPO}');
  });
});

describe('canonicalise', () => {
  it('sorts entries by kind then name, orders keys, sorts scope repos, ends with a newline', () => {
    const out = canonicalise(manifest([
      { notes: 'n', enabled: true, scope: 'user', source: { path: 'skills/b', repo: 'r' }, name: 'b', kind: 'skill' },
      skill('a'),
      mcp('z', { mcp: { env: { B: '2', A: '1' }, args: ['2', '1'], command: 'node', transport: 'stdio' } }),
      plugin('p', { scope: { repos: ['y', 'x'] } }),
    ], { $schema: 's' }));
    assert.ok(out.endsWith('}\n'));
    const parsed = JSON.parse(out);
    assert.deepEqual(Object.keys(parsed), ['$schema', 'version', 'owner', 'entries']);
    assert.deepEqual(parsed.entries.map(e => `${e.kind}:${e.name}`), ['mcp:z', 'plugin:p', 'skill:a', 'skill:b']);
    assert.deepEqual(Object.keys(parsed.entries[3]), ['kind', 'name', 'source', 'scope', 'enabled', 'notes']);
    assert.deepEqual(Object.keys(parsed.entries[3].source), ['repo', 'path']);
    assert.deepEqual(Object.keys(parsed.entries[0].mcp), ['transport', 'command', 'args', 'env']);
    assert.deepEqual(Object.keys(parsed.entries[0].mcp.env), ['A', 'B']);
    assert.deepEqual(parsed.entries[0].mcp.args, ['2', '1'], 'argument order is meaningful');
    assert.deepEqual(parsed.entries[1].scope.repos, ['x', 'y']);
  });

  it('keeps an accepted "__proto__" env variable', () => {
    const m = JSON.parse('{"version":1,"owner":"o","entries":[{"kind":"mcp","name":"a","source":{"repo":"r"},"scope":"user","enabled":true,"mcp":{"transport":"stdio","command":"node","env":{"__proto__":"keep-me","A":"1"}}}]}');
    assert.equal(validateManifest(m).ok, true);
    const out = canonicalise(m);
    assert.match(out, /"__proto__": "keep-me"/);
    assert.equal(canonicalise(JSON.parse(out)), out);
  });

  it('is idempotent', () => {
    const once = canonicalise(manifest([mcp('b'), skill('a')]));
    assert.equal(canonicalise(JSON.parse(once)), once);
  });
});

describe('loadManifest', () => {
  let dir;
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'workstation-test-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  async function put(name, obj) {
    const p = join(dir, name);
    await writeFile(p, typeof obj === 'string' ? obj : JSON.stringify(obj));
    return p;
  }

  it('loads the public file alone when the overlay file does not exist', async () => {
    const path = await put('pub1.json', manifest([skill('a')]));
    const res = await loadManifest({ path, overlayPath: join(dir, 'absent.json') });
    assert.equal(res.entries.length, 1);
    assert.equal(res.entries[0].origin, 'public');
    assert.deepEqual(res.warnings, []);
  });

  it('loads the public file alone when no overlay path is given', async () => {
    const path = await put('pub2.json', manifest([skill('a')]));
    const res = await loadManifest({ path });
    assert.equal(res.entries.length, 1);
  });

  it('merges overlay entries after public ones, tagging origin and resolving the source owner', async () => {
    const path = await put('pub3.json', manifest([skill('a')]));
    const overlayPath = await put('ov3.json', manifest([
      skill('example-private-skill', { source: { repo: 'example-private', path: 'skills/x' } }),
      mcp('example-private', { source: { repo: 'example-private', owner: 'another-owner' } }),
    ], { owner: 'overlay-owner' }));
    const res = await loadManifest({ path, overlayPath });
    assert.deepEqual(res.entries.map(e => [e.name, e.origin, e.source.owner]), [
      ['a', 'public', 'example-owner'],
      ['example-private-skill', 'overlay', 'overlay-owner'],
      ['example-private', 'overlay', 'another-owner'],
    ]);
  });

  it('rejects a duplicate (kind, name) across the public file and the overlay', async () => {
    const path = await put('pub4.json', manifest([skill('a'), mcp('b')]));
    const overlayPath = await put('ov4.json', manifest([skill('a', { source: { repo: 'example-private', path: 'skills/a' } })]));
    await assert.rejects(loadManifest({ path, overlayPath }), (err) => {
      assert.match(err.message, /duplicate/i);
      assert.match(err.errors.join('\n'), /skill/);
      return true;
    });
  });

  it('allows the same name under a different kind across files', async () => {
    const path = await put('pub5.json', manifest([skill('a')]));
    const overlayPath = await put('ov5.json', manifest([mcp('a')]));
    const res = await loadManifest({ path, overlayPath });
    assert.equal(res.entries.length, 2);
  });

  it('fails on a missing public file, invalid JSON, or an invalid overlay', async () => {
    await assert.rejects(loadManifest({ path: join(dir, 'nope.json') }));
    const bad = await put('bad.json', '{ not json');
    await assert.rejects(loadManifest({ path: bad }), /JSON/);
    const path = await put('pub6.json', manifest([skill('a')]));
    const overlayPath = await put('ov6.json', manifest([skill('b', { scope: 'nowhere' })]));
    await assert.rejects(loadManifest({ path, overlayPath }), /overlay/i);
    const overlayBad = await put('ov7.json', '[');
    await assert.rejects(loadManifest({ path, overlayPath: overlayBad }), /overlay/i);
  });
});

describe('committed config/workstation.json', () => {
  it('passes the validator', () => {
    assert.deepEqual(validateManifest(committed), { ok: true, errors: [] });
  });

  it('is byte-identical to its canonical form', () => {
    assert.equal(committedRaw, canonicalise(committed));
  });

  it('points at the schema', () => {
    assert.equal(committed.$schema, '../schemas/v1/workstation-manifest.v1.schema.json');
  });

  it('holds no literal home-directory path', () => {
    assert.doesNotMatch(committedRaw, /\/home\/|\/Users\//);
  });

  it('holds no secret-shaped string (every key and value through the safety.js detectors)', () => {
    const strings = allStrings(committed);
    assert.ok(strings.length > 20, 'the walk reached the entries');
    for (const s of strings) assert.equal(findBlockedPattern(s), null, `blocked pattern in ${JSON.stringify(s)}`);
  });

  it('holds the initial public entries', () => {
    const ids = committed.entries.map(e => `${e.kind}:${e.name}:${e.enabled}`);
    assert.deepEqual(ids, [
      'mcp:repo-butler:true',
      'plugin:repo-butler-comic:true',
      'skill:delegate-local:false',
      'skill:repo-butler:true',
      'skill:repo-butler-apply:true',
      'skill:repo-butler-gold:true',
    ]);
  });
});

describe('schema and validator agree', () => {
  const entry = schema.$defs.Entry;

  it('top-level keys and required list', () => {
    assert.deepEqual(Object.keys(schema.properties).sort(), [...TOP_KEYS].sort());
    assert.deepEqual([...schema.required].sort(), [...TOP_REQUIRED].sort());
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.version.const, 1);
  });

  it('entry keys, required list and kind enum', () => {
    assert.deepEqual(Object.keys(entry.properties).sort(), [...ENTRY_KEYS].sort());
    assert.deepEqual([...entry.required].sort(), [...ENTRY_REQUIRED].sort());
    assert.deepEqual([...entry.properties.kind.enum].sort(), [...KINDS].sort());
    assert.equal(entry.additionalProperties, false);
    assert.equal(entry.properties.notes.maxLength, MAX_NOTES_LENGTH);
  });

  it('nested block keys', () => {
    assert.deepEqual(Object.keys(schema.$defs.Source.properties).sort(), [...SOURCE_KEYS].sort());
    assert.deepEqual(Object.keys(schema.$defs.Mcp.properties).sort(), [...MCP_KEYS].sort());
    assert.deepEqual(Object.keys(schema.$defs.Plugin.properties).sort(), [...PLUGIN_KEYS].sort());
    assert.deepEqual([...schema.$defs.Mcp.properties.transport.enum].sort(), [...MCP_TRANSPORTS].sort());
  });

  it('scope keywords', () => {
    const keywordBranch = schema.$defs.Scope.oneOf.find(b => b.type === 'string');
    assert.deepEqual([...keywordBranch.enum].sort(), [...SCOPE_KEYWORDS].sort());
  });

  it('patterns', () => {
    assert.equal(entry.properties.name.pattern, PATTERNS.name.source);
    assert.equal(schema.$defs.Source.properties.repo.pattern, PATTERNS.repo.source);
    assert.equal(schema.$defs.Source.properties.path.pattern, PATTERNS.path.source);
    assert.equal(schema.$defs.Source.properties.owner.pattern, PATTERNS.owner.source);
    assert.equal(schema.properties.owner.pattern, PATTERNS.owner.source);
    assert.equal(schema.$defs.Mcp.properties.env.propertyNames.pattern, PATTERNS.envKey.source);
    assert.equal(schema.$defs.Plugin.properties.marketplace.pattern, PATTERNS.name.source);
  });
});
