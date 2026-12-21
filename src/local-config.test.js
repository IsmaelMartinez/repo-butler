import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLocalConfig } from './local-config.js';

describe('readLocalConfig', () => {
  let home;
  const env = (extra = {}) => ({ PATH: process.env.PATH, HOME: home, ...extra });
  const config = (text) => writeFileSync(join(home, '.config', 'repo-butler', 'config.sh'), text);
  before(() => { home = mkdtempSync(join(tmpdir(), "rb-config-it's ")); mkdirSync(join(home, '.config', 'repo-butler'), { recursive: true }); });
  after(() => rmSync(home, { recursive: true, force: true }));

  it('defaults when there is no config file', () => {
    const empty = mkdtempSync(join(tmpdir(), 'rb-config-'));
    try {
      assert.deepEqual(readLocalConfig({ env: env({ HOME: empty }) }), {
        projectsDirs: [join(empty, 'projects', 'github'), join(empty, 'projects', 'gitlab')],
        overlayPath: join(empty, '.config', 'repo-butler', 'workstation.json'),
        warnings: [],
      });
    } finally { rmSync(empty, { recursive: true, force: true }); }
  });

  it('reads config.sh, expanding variables and keeping several folders apart', () => {
    config('REPO_BUTLER_PROJECTS_DIRS="$HOME/code\n$HOME/work"\nREPO_BUTLER_WORKSTATION_OVERLAY="$HOME/o.json"\n');
    const c = readLocalConfig({ env: env() });
    assert.deepEqual(c.projectsDirs, [join(home, 'code'), join(home, 'work')]);
    assert.equal(c.overlayPath, join(home, 'o.json'));
  });

  it('lets the environment win over the file, one variable at a time', () => {
    config('REPO_BUTLER_PROJECTS_DIRS=/from/file\nREPO_BUTLER_WORKSTATION_OVERLAY=/file.json\n');
    const c = readLocalConfig({ env: env({ REPO_BUTLER_PROJECTS_DIRS: '/from/env' }) });
    assert.deepEqual(c.projectsDirs, ['/from/env']);
    assert.equal(c.overlayPath, '/file.json');
  });

  it('does not read what config.sh prints as a value', () => {
    config('echo noise\nREPO_BUTLER_PROJECTS_DIRS=/p\n');
    assert.deepEqual(readLocalConfig({ env: env() }).projectsDirs, ['/p']);
  });

  it('warns and falls back when config.sh ends the shell', () => {
    config('exit 3\n');
    const c = readLocalConfig({ env: env() });
    assert.equal(c.warnings.length, 1);
    assert.deepEqual(c.projectsDirs, [join(home, 'projects', 'github'), join(home, 'projects', 'gitlab')]);
  });

  it('warns when config.sh does not parse or cannot be read as a file', () => {
    config('REPO_BUTLER_PROJECTS_DIRS="/never/closed\n');
    assert.equal(readLocalConfig({ env: env() }).warnings.length, 1);
    const odd = mkdtempSync(join(tmpdir(), 'rb-config-'));
    try {
      mkdirSync(join(odd, '.config', 'repo-butler', 'config.sh'), { recursive: true });
      assert.equal(readLocalConfig({ env: env({ HOME: odd }) }).warnings.length, 1);
    } finally { rmSync(odd, { recursive: true, force: true }); }
  });

  it('keeps the values when only the last line of config.sh is false', () => {
    config('REPO_BUTLER_PROJECTS_DIRS=/p\n[ -f /nonexistent ] && X=1\n');
    const c = readLocalConfig({ env: env() });
    assert.deepEqual([c.projectsDirs, c.warnings], [['/p'], []]);
  });

  it('invents no folder when HOME is unset', () => {
    assert.deepEqual(readLocalConfig({ env: { PATH: process.env.PATH } }), { projectsDirs: [], overlayPath: null, warnings: [] });
  });
});
