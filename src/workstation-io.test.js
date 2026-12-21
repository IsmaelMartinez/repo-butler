// Readings against real files, symlinks and git remotes in a throwaway home.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  parseGitHubSlug, resolveRepoDir, resolveTargetDir, readSkillRegistry, readMcpServers, readInstalledPlugins,
  readProjectDeclarations, inspectWorkstation,
} from './workstation-io.js';

let root;
const put = (path, content = '') => {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content));
  return full;
};
const clone = (path, origin) => {
  const dir = join(root, path);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  if (origin) execFileSync('git', ['-C', dir, 'config', 'remote.origin.url', origin]);
  return dir;
};
before(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'rb-ws-'))); });
after(() => rmSync(root, { recursive: true, force: true }));

describe('parseGitHubSlug', () => {
  it('reads the remote forms git accepts', () => {
    for (const url of ['https://github.com/me/tools.git', 'https://github.com/me/tools/', 'git@github.com:me/tools.git', 'ssh://git@github.com/me/tools', 'git@github-work:me/tools.git', 'git@github.com-work:me/tools.git']) {
      assert.equal(parseGitHubSlug(url), 'me/tools', url);
    }
  });
  it('is null for anything else', () => {
    for (const url of [null, '', '/srv/git/tools.git', 'https://gitlab.com/me/tools.git', 'https://example.com/github.com/me/tools', 'https://github.example/me/tools.git', 'https://github-x/me/tools', 'git@github.example:me/tools.git']) {
      assert.equal(parseGitHubSlug(url), null, String(url));
    }
  });
});

describe('resolveRepoDir', () => {
  it('skips a same-named fork and finds the real checkout in a later folder', () => {
    clone('a/tools', 'https://github.com/someone/tools.git');
    const real = clone('b/tools', 'git@github.com:Me/Tools.git');
    assert.deepEqual(resolveRepoDir('me', 'tools', [join(root, 'a'), join(root, 'b')]), { dir: real });
    assert.deepEqual(resolveRepoDir('me', 'tools', [join(root, 'a')]), { dir: null, reason: 'origin-mismatch' });
  });
  it('does not take a plain folder, or a checkout with no origin, as the repo', () => {
    mkdirSync(join(root, 'c', 'tools'), { recursive: true });
    clone('d/tools');
    assert.deepEqual(resolveRepoDir('me', 'tools', [join(root, 'c'), join(root, 'nowhere')]), { dir: null, reason: 'not-cloned' });
    assert.equal(resolveRepoDir('me', 'tools', [join(root, 'd')]).dir, null);
  });
});

describe('registry readers', () => {
  it('classifies the skill registry, ignoring synced and hidden entries', () => {
    const target = dirname(put('src/one/SKILL.md'));
    put('reg/copied/SKILL.md');
    put('reg/synced/x/SKILL.md');
    put('reg/.hidden/SKILL.md');
    put('reg/README.md');
    symlinkSync(target, join(root, 'reg', 'one'));
    symlinkSync(join(root, 'gone'), join(root, 'reg', 'dead'));
    assert.deepEqual(readSkillRegistry(join(root, 'reg')), { copied: { status: 'copy' }, dead: { status: 'broken' }, one: { status: 'link', target } });
  });

  it('tells nothing there from could not read', () => {
    const none = join(root, 'absent');
    assert.deepEqual(readSkillRegistry(none), {});
    assert.deepEqual(readMcpServers(none), { user: {}, local: {} });
    assert.deepEqual(readInstalledPlugins(none), {});
    const file = put('bad.json', '{ not json');
    assert.equal(readSkillRegistry(file), null);
    assert.equal(readMcpServers(file), null);
    assert.equal(readInstalledPlugins(file), null);
  });

  it('reads user and per-project MCP servers', () => {
    const f = put('claude.json', { mcpServers: { a: { command: 'x' }, odd: 'string' }, projects: { '/nowhere/p': { mcpServers: { b: { command: 'y' } } }, '/nowhere/q': {} } });
    assert.deepEqual(readMcpServers(f), { user: { a: { command: 'x' } }, local: { '/nowhere/p': { b: { command: 'y' } } } });
  });

  it('reads a map of the wrong shape as unread, not empty', () => {
    for (const [i, bad] of [{ mcpServers: [] }, { projects: 'x' }, { projects: { '/p': { mcpServers: [] } } }].entries()) {
      assert.equal(readMcpServers(put(`shape${i}.json`, bad)), null, JSON.stringify(bad));
    }
  });

  it('refuses a plugin registry whose shape it does not know', () => {
    assert.equal(readInstalledPlugins(put('p1.json', { version: 9 })), null);
    assert.equal(readInstalledPlugins(put('p2.json', { plugins: { 'a@b': 'yes' } })), null);
  });

  it('lists what cloned repos declare for themselves', () => {
    put('decl/r1/.mcp.json', { mcpServers: { srv: {} } });
    put('decl/r1/.claude/skills/s1/SKILL.md');
    put('decl/r2/.mcp.json', 'broken');
    put('decl/r2/.claude/skills/empty/notes.md');
    assert.deepEqual(readProjectDeclarations([join(root, 'decl'), join(root, 'absent')]), { mcp: [{ repo: 'r1', name: 'srv' }], skills: [{ repo: 'r1', name: 's1' }] });
  });
});

describe('inspectWorkstation', () => {
  const skill = { kind: 'skill', name: 'brief', source: { repo: 'kit', owner: 'me', path: 'skills/brief' }, scope: 'user', enabled: true, origin: 'public' };
  const server = { kind: 'mcp', name: 'srv', source: { repo: 'kit', owner: 'me' }, scope: 'user', enabled: true, origin: 'public', mcp: { transport: 'stdio', command: 'node', args: ['${REPO}/mcp.js'] } };
  let kit;
  let asked;
  const inspect = (entries) => inspectWorkstation({
    entries, projectsDirs: [join(root, 'ws')], home: join(root, 'home'),
    inspectCheckout: (dir, opts) => { asked.push([dir, opts.paths, opts.defaultBranch]); return { current: true, headline: 'ok' }; },
  });
  before(() => {
    kit = clone('ws/kit', 'https://github.com/me/kit.git');
    put('ws/kit/skills/brief/SKILL.md');
    execFileSync('git', ['-C', kit, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
    mkdirSync(join(root, 'home', '.claude', 'skills'), { recursive: true });
    symlinkSync(join(kit, 'skills', 'brief'), join(root, 'home', '.claude', 'skills', 'brief'));
    put('home/.claude.json', { mcpServers: { srv: { type: 'stdio', command: 'node', args: [join(kit, 'mcp.js')], env: {} } } });
  });

  it('matches a machine set up as the manifest says, checking each source once', () => {
    asked = [];
    const r = inspect([skill, server]);
    assert.deepEqual(r.findings, []);
    assert.equal(r.current, true);
    assert.deepEqual(asked, [[kit, ['.'], 'trunk']], 'the server can run any file in the repo');
    asked = [];
    inspect([skill]);
    assert.deepEqual(asked, [[kit, ['skills/brief'], 'trunk']]);
  });

  it('expands ${REPO:name} from a checkout of the same owner, whoever else uses it', () => {
    asked = [];
    const data = clone('ws/data', 'https://github.com/me/data.git');
    const entry = { ...server, name: 'named', mcp: { ...server.mcp, args: ['${REPO:data}/x'] } };
    assert.equal(inspect([entry]).findings.find(f => f.name === 'named').state, 'missing', 'expanded, so it could be compared');
    execFileSync('git', ['-C', data, 'config', 'remote.origin.url', 'https://github.com/other/data.git']);
    assert.equal(inspect([entry]).findings.find(f => f.name === 'named').state, 'unread');
  });

  it('finds a per-repo install in a checkout of another owner', () => {
    asked = [];
    const app = clone('ws/app', 'https://github.com/vendor/app.git');
    const entry = { ...server, scope: { repos: ['app'] } };
    const reg = (projects) => put('home/.claude.json', { mcpServers: { srv: { type: 'stdio', command: 'node', args: [join(kit, 'mcp.js')], env: {} } }, projects });
    try {
      assert.equal(inspect([entry]).findings.find(f => f.name === 'srv').state, 'missing');
      reg({ [app]: { mcpServers: { srv: { type: 'stdio', command: 'node', args: [join(kit, 'mcp.js')] } } } });
      assert.deepEqual(inspect([skill, entry]).findings, []);
    } finally { reg({}); }
  });

  it('prefers the source owner for a target, and will not guess between others', () => {
    const dirs = [join(root, 't1'), join(root, 't2')];
    clone('t1/app', 'https://github.com/a/app.git');
    const b = clone('t2/app', 'https://github.com/b/app.git');
    assert.deepEqual(resolveTargetDir('b', 'app', dirs), { dir: b });
    assert.deepEqual(resolveTargetDir('me', 'app', dirs), { dir: null, reason: 'ambiguous' });
    assert.deepEqual(resolveTargetDir('me', 'gone', dirs), { dir: null, reason: 'not-cloned' });
  });

  it('notices when the folder no longer holds a skill', () => {
    asked = [];
    put('ws/kit/skills/hollow/notes.md');
    const hollow = { ...skill, name: 'hollow', source: { ...skill.source, path: 'skills/hollow' } };
    assert.equal(inspect([skill, server, hollow]).findings[0].state, 'source-path-missing');
  });

  it('judges a skill and a server that share a path separately, in either order', () => {
    const at = (e) => ({ ...e, source: { ...e.source, path: '.' } });
    for (const entries of [[at(skill), at(server)], [at(server), at(skill)]]) {
      asked = [];
      assert.deepEqual(inspect(entries).findings.map(f => `${f.name}:${f.state}`), ['brief:source-path-missing']);
    }
  });

  it('does not probe the checkout of a disabled entry', () => {
    asked = [];
    inspect([{ ...skill, enabled: false }]);
    assert.deepEqual(asked, []);
  });
});

describe('scripts/workstation.js', () => {
  const CLI = join(import.meta.dirname, '..', 'scripts', 'workstation.js');
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: join(root, 'empty-home') } });

  it('exits 1 and names the missing sources on a bare machine', () => {
    const r = run('check', '--json');
    assert.equal(r.status, 1, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.findings.every(f => f.state === 'source-not-cloned'));
    assert.match(run('check', '--headline').stdout, /^\d+ item\(s\) differ from the manifest\n$/);
    assert.match(run('check').stdout, /To fix\n {2}mcp repo-butler: source-not-cloned/);
  });

  it('exits 2 with nothing on stdout when it cannot run', () => {
    put('empty-home/.config/repo-butler/workstation.json', '{');
    for (const r of [run(), run('install'), run('check', '--nope'), run('check', '--skills-dir'), run('check', '--json')]) {
      assert.equal(r.status, 2);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /^Error: /);
    }
  });
});
