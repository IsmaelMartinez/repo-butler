import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeDrift, DRIFT_STATES } from './workstation-drift.js';

const REPO = '/p/tools';
const skill = (extra = {}) => ({ kind: 'skill', name: 'brief', source: { repo: 'tools', owner: 'me', path: 'skills/brief' }, scope: 'user', enabled: true, origin: 'public', ...extra });
const mcp = (extra = {}) => ({ kind: 'mcp', name: 'srv', source: { repo: 'tools', owner: 'me' }, scope: 'user', enabled: true, origin: 'public', mcp: { transport: 'stdio', command: 'node', args: ['${REPO}/mcp.js'], env: {} }, ...extra });
const plugin = (extra = {}) => ({ kind: 'plugin', name: 'mod', source: { repo: 'tools', owner: 'me', path: 'plugins/mod' }, scope: { repos: ['tools'] }, enabled: true, origin: 'public', plugin: { marketplace: 'tools', marketplaceSource: '${REPO}' }, ...extra });

const installed = (extra = {}) => ({
  resolved: { 'me/tools': { dir: REPO, paths: { 'skills/brief': `${REPO}/skills/brief`, 'plugins/mod': `${REPO}/plugins/mod` } } },
  skills: { brief: { status: 'link', target: `${REPO}/skills/brief` } },
  mcpServers: { user: { srv: { type: 'stdio', command: 'node', args: [`${REPO}/mcp.js`], env: {} } }, local: {} },
  plugins: { 'mod@tools': [{ scope: 'local', projectPath: REPO }] },
  ...extra,
});
const ALL = [skill(), mcp(), plugin()];
const states = (entries, extra) => computeDrift({ entries, ...installed(extra) }).findings.map(f => `${f.kind}:${f.name}:${f.state}`);
const only = (entries, extra) => {
  const { findings } = computeDrift({ entries, ...installed(extra) });
  assert.equal(findings.length, 1, JSON.stringify(findings));
  return findings[0];
};
const NONE = { skills: {}, mcpServers: { user: {}, local: {} }, plugins: {} };

describe('computeDrift', () => {
  it('has nothing to say when everything matches', () => {
    const r = computeDrift({ entries: ALL, ...installed() });
    assert.deepEqual(r.findings, []);
    assert.equal(r.current, true);
    assert.equal(r.headline, 'workstation matches the manifest');
  });

  it('reports each kind missing from an empty registry', () => {
    const r = computeDrift({ entries: ALL, ...installed(NONE) });
    assert.deepEqual(r.findings.map(f => f.state), ['missing', 'missing', 'missing']);
    assert.equal(r.current, false);
    assert.equal(r.headline, '3 item(s) differ from the manifest');
  });

  it('reports an unreadable registry as unread, never as missing or fine', () => {
    assert.deepEqual(states(ALL, { skills: null, mcpServers: null, plugins: null }), ['skill:brief:unread', 'mcp:srv:unread', 'plugin:mod:unread']);
  });

  it('separates the ways a skill can be wrong', () => {
    assert.equal(only([skill()], { ...NONE, skills: { brief: { status: 'copy' } } }).state, 'copy');
    assert.equal(only([skill()], { ...NONE, skills: { brief: { status: 'broken' } } }).state, 'broken');
    const f = only([skill()], { ...NONE, skills: { brief: { status: 'link', target: '/elsewhere/brief' } } });
    assert.equal(f.state, 'mismatch');
    assert.match(f.detail, /\/elsewhere\/brief/);
  });

  it('names what differs in an MCP registration without printing values', () => {
    const entry = mcp({ mcp: { transport: 'stdio', command: 'node', args: ['${REPO}/mcp.js'], env: { A: '1' } } });
    const f = only([entry], { ...NONE, mcpServers: { user: { srv: { command: 'bun', args: [], env: { A: '1', TOKEN: 'hunter2' } } }, local: {} } });
    assert.equal(f.state, 'mismatch');
    assert.equal(f.detail, 'registered with a different command, args, env TOKEN (user scope)');
    assert.doesNotMatch(JSON.stringify(f), /hunter2|bun/);
  });

  it('treats an http server under the same name as a mismatch', () => {
    assert.match(only([mcp()], { ...NONE, mcpServers: { user: { srv: { type: 'http', url: 'https://x' } }, local: {} } }).detail, /transport, command, args/);
  });

  it('defaults a registration with no type, args or env', () => {
    const entry = mcp({ mcp: { transport: 'stdio', command: 'srv' } });
    assert.deepEqual(states([entry], { ...NONE, mcpServers: { user: { srv: { command: 'srv' } }, local: {} } }), []);
  });

  it('reports a placeholder it cannot expand as unread', () => {
    const f = only([mcp({ mcp: { transport: 'stdio', command: '${REPO:other}/x' } })], { ...NONE });
    assert.equal(f.state, 'unread');
    assert.match(f.detail, /REPO:other/);
  });

  it('looks for a per-repo MCP server in that repo, not at user scope', () => {
    const entry = mcp({ scope: { repos: ['tools'] } });
    const server = installed().mcpServers.user.srv;
    assert.deepEqual(states([entry], { ...NONE, mcpServers: { user: {}, local: { [REPO]: { srv: server } } } }), []);
    assert.match(only([entry], { ...NONE, mcpServers: { user: { srv: server }, local: {} } }).detail, /not registered \(tools\)/);
  });

  it('wants a per-repo plugin at local scope in that very checkout', () => {
    for (const install of [{ scope: 'local', projectPath: '/p/other' }, { scope: 'user' }]) {
      const f = only([plugin()], { ...NONE, plugins: { 'mod@tools': [install] } });
      assert.equal(f.state, 'missing');
      assert.match(f.detail, /not installed in tools/);
    }
    assert.deepEqual(states([plugin({ scope: 'user' })], { ...NONE, plugins: { 'mod@tools': [{ scope: 'user' }] } }), []);
  });

  it('says when a source is not cloned, and when only a fork of it is', () => {
    assert.match(only([skill()], { ...NONE, resolved: {} }).detail, /tools is not cloned/);
    const f = only([skill()], { ...NONE, resolved: { 'me/tools': { dir: null, reason: 'origin-mismatch' } } });
    assert.equal(f.state, 'source-not-cloned');
    assert.match(f.detail, /different origin/);
  });

  it('says when the source has moved inside its repo', () => {
    assert.equal(only([skill()], { ...NONE, resolved: { 'me/tools': { dir: REPO, paths: { 'skills/brief': null } } } }).state, 'source-path-missing');
  });

  it('is silent about a disabled entry unless it is installed or cannot be checked', () => {
    const off = [skill({ enabled: false })];
    assert.deepEqual(states(off, { ...NONE, resolved: {} }), []);
    assert.deepEqual(states(off, { ...NONE, ...{ skills: installed().skills } }), ['skill:brief:disabled-but-installed']);
    assert.deepEqual(states(off, { ...NONE, skills: null }), ['skill:brief:unread']);
  });

  it('never checks a project-scope entry', () => {
    assert.deepEqual(states([skill({ scope: 'project' })], { ...NONE, resolved: {} }), []);
    const off = [skill({ scope: 'project', enabled: false })];
    assert.deepEqual(states(off, { ...NONE, skills: installed().skills }), ['skill:brief:unmanaged'], 'a user-scope skill of the same name is another skill');
    assert.deepEqual(states(off, { ...NONE, skills: null }), []);
  });

  it('lists what is installed but not in the manifest, without failing the check', () => {
    const r = computeDrift({ entries: [], ...installed({ mcpServers: { user: { a: {} }, local: { '/p/x': { b: {} } } } }) });
    assert.deepEqual(r.findings.map(f => [f.name, f.state, f.origin]), [['brief', 'unmanaged', 'local'], ['a', 'unmanaged', 'local'], ['b', 'unmanaged', 'local'], ['mod@tools', 'unmanaged', 'local']]);
    assert.equal(r.current, true);
    assert.match(r.headline, /^workstation matches the manifest, 4 installed but not in the manifest$/);
  });

  it('notes a server a repo also declares, at info level', () => {
    const r = computeDrift({ entries: [mcp()], ...installed({ skills: {}, plugins: {} }), projectMcp: [{ repo: 'tools', name: 'srv' }, { repo: 'x', name: 'other' }] });
    assert.deepEqual(r.findings.map(f => [f.state, f.level]), [['shadowed', 'info']]);
    assert.equal(r.current, true);
  });

  it('is not current while a source checkout is stale', () => {
    const r = computeDrift({ entries: ALL, ...installed(), checkouts: [{ repo: 'tools', current: false, headline: 'behind' }] });
    assert.equal(r.current, false);
    assert.equal(r.headline, '1 source checkout(s) not current');
  });

  it('marks overlay findings, so a reader knows the name is private', () => {
    assert.equal(only([skill({ origin: 'overlay' })], NONE).origin, 'overlay');
  });

  it('gives every state a known level', () => {
    assert.ok(Object.values(DRIFT_STATES).every(l => l === 'warn' || l === 'info'));
  });
});
