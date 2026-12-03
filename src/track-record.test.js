import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRACK_RECORD_PATH, MAX_ENTRIES, isValidEntry, mergeEntries, classStreak, summarise,
  butlerActionClass, cloudOutcome, collectCloudOutcomes, readTrackRecord, appendTrackRecord, runTrackRecord,
} from './track-record.js';

// An in-memory data branch. `mode` simulates the three read results that
// readJSONChecked distinguishes.
function memoryStore(initial, { mode = 'ok' } = {}) {
  const files = new Map(initial === undefined ? [] : [[TRACK_RECORD_PATH, initial]]);
  return {
    files,
    writes: 0,
    async readJSONChecked(path) {
      if (mode === 'unreadable') return { data: null, readable: false, reason: 'unreadable' };
      if (!files.has(path)) return { data: null, readable: true, reason: 'absent' };
      return { data: structuredClone(files.get(path)), readable: true };
    },
    async writeJSON(path, value) {
      this.writes += 1;
      files.set(path, structuredClone(value));
    },
  };
}

const entry = (over = {}) => ({ id: 'local:a1', ts: '2026-12-01T00:00:00.000Z', source: 'local', actionClass: 'prune-merged-worktree', outcome: 'accepted-unchanged', ...over });

describe('entries', () => {
  it('accepts a well-formed entry and rejects anything that could leak or mislead', () => {
    assert.equal(isValidEntry(entry()), true);
    assert.equal(isValidEntry(entry({ repo: 'teams-for-linux', item: '3270', actionClass: 'release-reopen-for-ci' })), true);
    for (const bad of [
      entry({ id: 'x' }), entry({ source: 'laptop' }), entry({ ts: 'yesterday' }), entry({ actionClass: 'merge-all' }),
      entry({ outcome: 'approved' }), entry({ repo: 'owner/repo' }), entry({ item: '/home/u/projects/secret' }), entry({ item: 12 }),
      null,
    ]) assert.equal(isValidEntry(bad), false, JSON.stringify(bad));
  });

  it('merges by id with the existing entry winning, sorted and capped', () => {
    const a = entry({ id: 'local:a', ts: '2026-12-02T00:00:00Z' });
    const b = entry({ id: 'local:b', ts: '2026-12-01T00:00:00Z' });
    const { entries, added } = mergeEntries([a], [entry({ id: 'local:a', outcome: 'rejected' }), b, { junk: true }]);
    assert.equal(added, 1);
    assert.deepEqual(entries.map(e => [e.id.split('@')[0], e.outcome]), [['local:b', 'accepted-unchanged'], ['local:a', 'accepted-unchanged']]);
    const many = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => entry({ id: `local:n${i}`, ts: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }));
    const capped = mergeEntries([], many).entries;
    assert.equal(capped.length, MAX_ENTRIES);
    assert.equal(capped[0].id, 'local:n5', 'the oldest go first');
  });

  it('drops fields it does not know', () => {
    const { entries } = mergeEntries([], [{ ...entry(), title: 'leaky', path: '/x' }]);
    assert.deepEqual(Object.keys(entries[0]).sort(), ['actionClass', 'id', 'outcome', 'source', 'ts']);
  });
});

describe('streak and summary', () => {
  const at = (i, outcome, actionClass = 'apply:codeowners') => entry({ id: `cloud:r#${i}`, source: 'cloud', ts: new Date(Date.UTC(2026, 10, 1, i)).toISOString(), outcome, actionClass });

  it('counts unchanged accepts; edits and rejections reset; skips and auto-merges do not judge', () => {
    const list = [at(1, 'accepted-unchanged'), at(2, 'edited'), at(3, 'accepted-unchanged'), at(4, 'auto-merged'), at(5, 'skipped'), at(6, 'accepted-unchanged')];
    // Order of the array must not matter, only time.
    assert.equal(classStreak([...list].reverse(), 'apply:codeowners'), 2);
    assert.equal(classStreak(list, 'apply:other'), 0);
  });

  it('reports readiness only for a class that can graduate', () => {
    const list = [];
    for (let i = 0; i < 8; i++) {
      list.push(at(i, 'accepted-unchanged'));
      list.push(entry({ id: `local:m${i}`, ts: new Date(Date.UTC(2026, 10, 2, i)).toISOString(), actionClass: 'release-merge' }));
    }
    const s = summarise(list);
    assert.equal(s['apply:codeowners'].ready, true);
    assert.equal(s['apply:codeowners'].graduation, 'schedule');
    assert.equal(s['apply:codeowners'].outcomes['accepted-unchanged'], 8);
    assert.equal(s['release-merge'].streak, 8);
    assert.equal(s['release-merge'].ready, false, 'a merge never graduates');
  });
});

describe('cloud outcomes', () => {
  it('maps branches to classes, excluding roadmap PRs and junk', () => {
    assert.equal(butlerActionClass('repo-butler/apply-codeowners'), 'apply:codeowners');
    assert.equal(butlerActionClass('repo-butler/apply-lockfile-update-docs-site-1a2b3c4d'), 'apply:lockfile-update');
    assert.equal(butlerActionClass('repo-butler/onboard'), 'onboard');
    for (const ref of ['repo-butler/roadmap-update-2026', 'feature/x', 'repo-butler/apply-../x', null]) assert.equal(butlerActionClass(ref), null, String(ref));
  });

  const human = { login: 'IsmaelMartinez', type: 'User' };
  const app = { login: 'repo-butler-app[bot]', type: 'Bot' };
  const commit = (author, parents = 1) => ({ author, parents: Array.from({ length: parents }, () => ({})), commit: { author: { name: author?.login ?? 'someone' } } });

  it('judges a closed butler PR', () => {
    const merged = { state: 'closed', merged_at: '2026-12-01T00:00:00Z', merged_by: human, user: app };
    assert.equal(cloudOutcome({ state: 'closed', merged_at: null }, null), 'rejected');
    assert.equal(cloudOutcome({ ...merged, merged_by: app }, null), 'auto-merged');
    assert.equal(cloudOutcome(merged, [commit(app)]), 'accepted-unchanged');
    assert.equal(cloudOutcome(merged, [commit(app), commit(human, 2)]), 'edited', 'a merge commit may carry a conflict resolution, so it is an edit');
    assert.equal(cloudOutcome(merged, [commit(app), commit(app, 2)]), 'accepted-unchanged', 'the butler\'s own merge commit is not');
    assert.equal(cloudOutcome(merged, [commit(app), commit(human)]), 'edited');
    assert.equal(cloudOutcome(merged, [commit(app), commit(null)]), 'edited', 'an unidentified author resets, the asking direction');
    assert.equal(cloudOutcome(merged, [commit(app), commit({ login: 'other-automation[bot]', type: 'Bot' })]), 'edited', 'another bot is not the butler');
    assert.equal(cloudOutcome(merged, [{ author: null, parents: [{}], commit: { author: { name: 'repo-butler-app[bot]' } } }]), 'edited', 'a self-declared bot name proves nothing');
    assert.equal(cloudOutcome({ ...merged, user: human }, [commit(human)]), 'edited', 'a PR a person opened is not the butler\'s');
    assert.equal(cloudOutcome(merged, null), null, 'no commits read: no verdict yet');
    assert.equal(cloudOutcome({ ...merged, merged_by: null }, [commit(app)]), null);
    assert.equal(cloudOutcome({ state: 'open' }, null), null);
  });

  function fakeGh(byPath) {
    const calls = [];
    return {
      calls,
      async request(path) {
        calls.push(path);
        const v = byPath[path];
        if (v instanceof Error) throw v;
        if (v === undefined) throw Object.assign(new Error('nf'), { status: 404 });
        return structuredClone(v);
      },
    };
  }

  const repos = [{ name: 'pub', private: false, archived: false, fork: false }, { name: 'secret', private: true, archived: false, fork: false }];
  const pr = (number, over = {}) => ({ number, state: 'closed', head: { ref: 'repo-butler/apply-codeowners', repo: { full_name: 'o/pub' } }, closed_at: '2026-12-01T00:00:00Z', merged_at: null, ...over });

  it('derives new outcomes from same-repo butler PRs on public repos only', async () => {
    const gh = fakeGh({
      '/repos/o/pub/pulls': [
        pr(1),
        pr(2, { merged_at: '2026-12-01T00:00:00Z' }),
        pr(3, { head: { ref: 'repo-butler/apply-codeowners', repo: { full_name: 'fork/pub' } } }),
        pr(4, { head: { ref: 'feature/x', repo: { full_name: 'o/pub' } } }),
        pr(5),
      ],
      '/repos/o/pub/pulls/2': { state: 'closed', merged_at: '2026-12-01T00:00:00Z', merged_by: human, user: app },
      '/repos/o/pub/pulls/2/commits': [commit(app)],
      '/repos/o/secret/pulls': [pr(9)],
    });
    const { entries, unread } = await collectCloudOutcomes(gh, 'o', repos, { known: new Set([`cloud:pub#5@${Date.parse('2026-12-01T00:00:00Z') / 1000}`]) });
    assert.deepEqual(entries.map(e => [e.id.split('@')[0], e.outcome, e.repo, e.item]), [['cloud:pub#1', 'rejected', 'pub', '1'], ['cloud:pub#2', 'accepted-unchanged', 'pub', '2']]);
    assert.deepEqual(unread, []);
    assert.ok(!gh.calls.some(c => c.includes('secret')), 'a private repo is never read');
  });

  it('undecidable PRs cost reads, never the slots a newly closed PR needs', async () => {
    // 25 merged PRs whose merger cannot be read come first; a rejection after
    // them must still be recorded.
    const listed = Array.from({ length: 25 }, (_, i) => pr(100 + i, { merged_at: '2026-12-01T00:00:00Z' }));
    const data = { '/repos/o/pub/pulls': [...listed, pr(7)] };
    for (const p of listed) data[`/repos/o/pub/pulls/${p.number}`] = { state: 'closed', merged_at: p.merged_at, merged_by: null };
    const { entries } = await collectCloudOutcomes(fakeGh(data), 'o', repos);
    assert.deepEqual(entries.map(e => [e.id.split('@')[0], e.outcome]), [['cloud:pub#7', 'rejected']]);
  });

  it('once the ledger is full, does not re-derive outcomes older than its oldest entry', async () => {
    const data = { '/repos/o/pub/pulls': [pr(1, { closed_at: '2026-01-01T00:00:00Z' }), pr(2, { closed_at: '2026-12-01T00:00:00Z' })] };
    const { entries } = await collectCloudOutcomes(fakeGh(data), 'o', repos, { notBefore: Date.parse('2026-06-01T00:00:00Z') });
    assert.deepEqual(entries.map(e => e.id.split('@')[0]), ['cloud:pub#2']);
  });

  it('out of detail reads, still records rejections, which need none', async () => {
    const listed = Array.from({ length: 45 }, (_, i) => pr(200 + i, { merged_at: '2026-12-01T00:00:00Z' }));
    const data = { '/repos/o/pub/pulls': [...listed, pr(8)] };
    for (const p of listed) data[`/repos/o/pub/pulls/${p.number}`] = { state: 'closed', merged_at: p.merged_at, merged_by: null };
    const { entries } = await collectCloudOutcomes(fakeGh(data), 'o', repos);
    assert.deepEqual(entries.map(e => [e.id.split('@')[0], e.outcome]), [['cloud:pub#8', 'rejected']]);
  });

  it('records each closure of a reopened PR as its own judgment', async () => {
    const reopened = { '/repos/o/pub/pulls': [pr(3, { closed_at: '2026-12-02T00:00:00Z', merged_at: '2026-12-02T00:00:00Z' })],
      '/repos/o/pub/pulls/3': { state: 'closed', merged_at: '2026-12-02T00:00:00Z', merged_by: human, user: app },
      '/repos/o/pub/pulls/3/commits': [commit(app)] };
    // Its first closure, unmerged, is already on the ledger as a rejection.
    const known = new Set([`cloud:pub#3@${Date.parse('2026-11-20T00:00:00Z') / 1000}`]);
    const { entries } = await collectCloudOutcomes(fakeGh(reopened), 'o', repos, { known });
    assert.deepEqual(entries.map(e => [e.id.split('@')[0], e.outcome]), [['cloud:pub#3', 'accepted-unchanged']]);
    assert.ok(isValidEntry(entries[0]));
  });

  it('reports an unreadable repo and keeps going', async () => {
    const gh = fakeGh({ '/repos/o/pub/pulls': Object.assign(new Error('boom'), { status: 500 }) });
    const res = await collectCloudOutcomes(gh, 'o', repos);
    assert.deepEqual(res, { entries: [], unread: ['pub'] });
  });
});

describe('ledger on the data branch', () => {
  it('reads absent as empty and unreadable as unreadable', async () => {
    assert.deepEqual(await readTrackRecord(memoryStore()), { entries: [], readable: true, sha: null });
    assert.equal((await readTrackRecord(memoryStore(undefined, { mode: 'unreadable' }))).readable, false);
    assert.equal((await readTrackRecord(null)).readable, false);
  });

  it('never writes over a ledger it could not read', async () => {
    const store = memoryStore({ entries: [entry()] }, { mode: 'unreadable' });
    const res = await appendTrackRecord(store, [entry({ id: 'local:new' })]);
    assert.equal(res.ok, false);
    assert.equal(store.writes, 0);
  });

  it('appends, and writes nothing when there is nothing new', async () => {
    const store = memoryStore({ entries: [entry()] });
    assert.deepEqual(await appendTrackRecord(store, [entry()]), { ok: true, added: 0, total: 1 });
    assert.equal(store.writes, 0);
    const res = await appendTrackRecord(store, [entry({ id: 'local:b', ts: '2026-12-02T00:00:00Z' })]);
    assert.deepEqual(res, { ok: true, added: 1, total: 2 });
    assert.equal(store.files.get(TRACK_RECORD_PATH).schema_version, 'v1');
  });

  it('a conditional write that loses a race re-reads and keeps both writers\' entries', async () => {
    // A versioned store: each write bumps the sha, and a write against a stale
    // sha is refused. The first attempt is raced by another writer.
    let version = 0;
    let doc = { entries: [entry({ id: 'local:base' })] };
    let raced = false;
    const store = {
      async readJSONForUpdate() { return { data: structuredClone(doc), sha: `v${version}`, readable: true }; },
      async writeJSONIfMatch(_path, value, sha) {
        if (!raced) {
          raced = true;
          doc = { entries: [...doc.entries, entry({ id: 'cloud:pub#9', source: 'cloud', ts: '2026-12-01T01:00:00Z' })] };
          version += 1;
        }
        if (sha !== `v${version}`) return { ok: false, conflict: true };
        doc = structuredClone(value);
        version += 1;
        return { ok: true };
      },
    };
    const res = await appendTrackRecord(store, [entry({ id: 'local:mine', ts: '2026-12-01T02:00:00Z' })]);
    assert.equal(res.ok, true);
    assert.deepEqual(doc.entries.map(e => e.id).sort(), ['cloud:pub#9', 'local:base', 'local:mine']);
  });

  it('gives up after repeated conflicts rather than overwriting', async () => {
    const store = {
      async readJSONForUpdate() { return { data: { entries: [] }, sha: 'v0', readable: true }; },
      async writeJSONIfMatch() { return { ok: false, conflict: true }; },
    };
    assert.deepEqual(await appendTrackRecord(store, [entry()]), { ok: false, added: 0, total: 0, reason: 'conflict' });
  });

  it('the pipeline step never throws and skips everything on an unreadable ledger', async () => {
    const store = memoryStore(undefined, { mode: 'unreadable' });
    const gh = { request: async () => { throw new Error('must not be called'); } };
    assert.deepEqual(await runTrackRecord({ gh, owner: 'o', repos: [{ name: 'pub' }], store }), { ok: false });
    const throwing = { readJSONChecked: async () => { throw new Error('x'); } };
    assert.deepEqual(await runTrackRecord({ gh, owner: 'o', repos: [], store: throwing }), { ok: false });
  });
});
