import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileHistory, ideaRows, ownerPortfolio, runBackfill, runRestore, runWithdraw } from './record-backfill.js';
import { RECORD_STATE_PATH, pathOf } from './record.js';
import { HOST, OWNER, fakeGitHub, issue, onGet, onPut, onRepo, pull } from './fixtures/record-github.js';

const wait = async () => {};
const real = { fetch: globalThis.fetch, log: console.log };
let gh;
beforeEach(() => {
  console.log = () => {};
  gh = fakeGitHub({
    app: { id: 1, issues: [issue(1, { at: '2020-05-01T10:00:00Z' }), issue(2)], pulls: [pull(3, { closes: [2] })] },
    [HOST]: { id: 2, issues: [issue(1)] },
  });
  gh.install();
});
afterEach(() => { globalThis.fetch = real.fetch; console.log = real.log; });

const portfolio = { repos: [{ id: 1, name: 'app' }, { id: 2, name: HOST }], privateRepos: [], privateReposKnown: true };
const rows = ideaRows({
  soak: [[{ at: '2026-06-29T07:00:00.1Z', created: [{ title: 'Pin actions', target_repo: 'app' }] }]],
  watchlist: [[{ added_at: '2026-07-06T07:00:00Z', title: 'Watch me', targetRepo: null }]],
  rescued: [{ run: '99', at: '2026-07-13T07:00:00Z', ideas: [{ title: 'Pin actions again', verdict: 'skipped-duplicate', number: 1 }, { title: 'Watch me', verdict: 'watched' }, { title: 'No', verdict: 'dismissed' }] }],
});
const backfill = o => runBackfill({ gh: gh.client(), store: gh.store(), owner: OWNER, host: HOST, portfolio, rows, wait, ...o });

describe('runBackfill', () => {
  it('writes nothing unless told to', async () => {
    const res = await backfill();
    assert.deepEqual([res.applied, res.ideas, res.events.length, res.invalid], [false, 8, 12, []]);
    assert.equal(gh.counts.commits, 0);
  });

  it('reads all of history, and a second run adds nothing', async () => {
    const res = await backfill({ apply: true });
    assert.equal(res.added, 12);
    assert.ok(gh.ids().includes('app#1'));
    assert.deepEqual(Object.keys(gh.read(RECORD_STATE_PATH).repos), ['1', '2']);
    const files = JSON.stringify([...gh.files]);
    for (const fromScratch of [false, true]) {
      const again = await backfill({ apply: true, fromScratch });
      assert.deepEqual([again.added, again.amended], [0, 0]);
    }
    const events = f => JSON.stringify([...JSON.parse(f)].filter(([k]) => k !== RECORD_STATE_PATH));
    assert.equal(events(JSON.stringify([...gh.files])), events(files));
  });

  it('is finished by a second run when the first one died half way', async () => {
    gh.faults.push({ sticky: true, when: ({ method, path }) => method === 'PUT' && path !== `contents/${pathOf('2020-05')}` && !(path === `contents/${RECORD_STATE_PATH}` && !gh.files.has(RECORD_STATE_PATH)), answer: () => { throw new Error('killed'); } });
    const first = await backfill({ apply: true });
    assert.equal(first.added, 1);
    assert.ok(Object.values(gh.read(RECORD_STATE_PATH).repos).every(r => r.through === null));
    gh.faults.length = 0;
    assert.equal((await backfill({ apply: true })).added, 11);
  });

  it('gives a repo it could not read no position, so the next run starts it from the beginning', async () => {
    gh.faults.push({ when: onRepo('app'), answer: () => gh.json(403, {}) });
    const res = await backfill({ apply: true });
    assert.deepEqual(res.unread, ['403']);
    assert.deepEqual(Object.values(gh.read(RECORD_STATE_PATH).repos).map(r => r.through === null), [true, false]);
    assert.ok(!gh.recorded().some(e => e.repo === 'app'), 'nor an idea about it');
    await backfill({ apply: true });
    assert.ok(gh.ids().includes('app#1'));
  });

  it('from scratch, brings back an event that went missing', async () => {
    await backfill({ apply: true });
    gh.files.delete(pathOf('2020-05'));
    assert.equal((await backfill({ apply: true })).added, 0);
    assert.equal((await backfill({ apply: true, fromScratch: true })).added, 1);
  });

  it('stops when the state cannot be read', async () => {
    gh.faults.push({ when: onGet(RECORD_STATE_PATH), answer: () => gh.json(500, {}) });
    await assert.rejects(backfill({ apply: true }), /nothing was read or written/);
    assert.deepEqual(gh.log, [`GET contents/${RECORD_STATE_PATH}`]);
  });

  it('merges with the daily pipeline writing at the same time', async () => {
    gh.faults.push({ when: onPut(pathOf('2026-03')), answer: async () => { await backfill({ apply: true, rows: [] }); } });
    const res = await backfill({ apply: true });
    assert.equal(res.failed.size, 0);
    assert.equal(gh.recorded().length, 12);
  });
});

describe('idea rows', () => {
  it('take each verdict once, from the source that holds it', () => {
    assert.deepEqual(rows.map(r => [r.title, r.outcome, r.run ?? r.file, r.duplicate ?? null]), [
      ['Pin actions', 'approved', 'propose-soak.json', null], ['Watch me', 'watch', 'watchlist.json', null],
      ['No', 'dismissed', '99', null], ['Pin actions again', 'duplicate', '99', 1],
    ]);
  });

  it('skip what is not a verdict', () => {
    assert.deepEqual(ideaRows({
      soak: [[null, { at: 'never', created: [{ title: 'x' }] }]], watchlist: [[null, { added_at: '2026-07-06T07:00:00Z' }]],
      rescued: [{ run: '../x', at: '2026-07-06T07:00:00Z', ideas: [{ title: 'x', verdict: 'dismissed' }] }, { run: '1', at: '2026-07-06T07:00:00Z', ideas: [{ title: 'x', verdict: 'constructor' }] }],
    }), []);
  });

  it('are not lost to a malformed row with the same title', () => {
    const good = { added_at: '2026-07-06T07:00:00Z', title: 'Watch me' };
    assert.equal(ideaRows({ soak: [], watchlist: [[{ ...good, added_at: 'never' }, good]], rescued: [] }).length, 1);
  });

  it('come from every past version of a file, not only the last', () => {
    const dir = mkdtempSync(join(tmpdir(), 'record-'));
    try {
      const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });
      git('init', '-b', 'data');
      mkdirSync(join(dir, 'snapshots'));
      for (const text of ['["first"]', '{"half', '["second"]']) {
        writeFileSync(join(dir, 'snapshots/w.json'), text);
        git('add', '.');
        git('commit', '-m', 'x');
      }
      assert.deepEqual(fileHistory(dir, 'data', 'snapshots/w.json'), [['first'], ['second']]);
      assert.throws(() => fileHistory(dir, 'nowhere', 'snapshots/w.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the owner\'s commands', () => {
  it('refuse a token that is not the owner\'s: it cannot see which repos are private', async () => {
    const client = login => ({ request: async () => ({ login }), paginate: async () => [{ id: 1, name: 'app' }, { id: 2, name: 'secret-thing', private: true }] });
    await assert.rejects(ownerPortfolio(client('mallory'), OWNER), /must belong to alice/);
    const p = await ownerPortfolio(client(OWNER), OWNER);
    assert.deepEqual([p.repos.map(r => r.name), p.privateRepos.map(r => r.name)], [['app'], ['secret-thing']]);
  });

  it('refuse a listing that may lack a private repo', async () => {
    const listing = [{ id: 1, name: 'app' }, { id: 2, name: 'secret-thing', private: true }];
    const known = async (me, scopes, list = listing) => (await ownerPortfolio({ request: async () => ({ login: OWNER, ...me }), paginate: async () => list }, OWNER, { scopes })).privateReposKnown;
    assert.equal(await known({ owned_private_repos: 1 }), true);
    assert.equal(await known({ owned_private_repos: 7 }, 'repo'), false);
    assert.equal(await known({}, 'gist, repo'), true);
    assert.equal(await known({}, 'public_repo'), false);
    assert.equal(await known({}, null), false, 'a fine-grained token');
    assert.equal(await known({}, 'repo', Array.from({ length: 2000 }, (_, i) => ({ id: i, name: `r${i}` }))), false);
    await assert.rejects(backfill({ apply: true, portfolio: { ...portfolio, privateReposKnown: false } }), /private repos not all known; nothing was read or written/);
    assert.deepEqual(gh.log, []);
  });

  it('keep a repo that is still public out until it is restored', async () => {
    await backfill({ apply: true, rows: [] });
    const o = { store: gh.store(), owner: OWNER, name: 'app', portfolio, wait };
    await runWithdraw({ ...o, apply: true });
    await backfill({ apply: true, rows: [] });
    await backfill({ apply: true, rows: [], fromScratch: true });
    assert.deepEqual(gh.ids(), [`${HOST}#1`]);
    await runRestore(o);
    assert.ok(gh.read(RECORD_STATE_PATH).repos[1].withdrawn, 'a dry run changes nothing');
    await runRestore({ ...o, apply: true });
    await backfill({ apply: true, rows: [] });
    assert.equal(gh.ids().length, 4);
    await assert.rejects(runRestore(o), /not withdrawn/);
  });

  it('withdraw nothing, and say so, before there is a record to keep the wish in', async () => {
    await assert.rejects(runWithdraw({ store: gh.store(), owner: OWNER, name: 'app', portfolio, apply: true, wait }), /not started; nothing was changed/);
    assert.equal(gh.counts.commits, 0);
  });

  it('withdraw a repo by its old or its current name, only when told to', async () => {
    await backfill({ apply: true, rows: [] });
    const renamed = { repos: [{ id: 2, name: HOST }], privateRepos: [{ id: 1, name: 'app-two' }], privateReposKnown: true };
    const withdraw = o => runWithdraw({ store: gh.store(), owner: OWNER, name: 'app-two', portfolio: renamed, wait, ...o });
    assert.equal((await withdraw()).removed, 3);
    assert.equal(gh.ids().length, 4);
    await withdraw({ apply: true, name: 'app' });
    assert.deepEqual(gh.ids(), [`${HOST}#1`]);
    assert.deepEqual(gh.read(RECORD_STATE_PATH).repos[1].withdrawn, 'owner');
    await assert.rejects(withdraw({ name: 'nothing' }), /no repo of yours/);
  });
});
