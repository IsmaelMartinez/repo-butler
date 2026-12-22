import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FIELDS, invalidNote, ID_PATTERN, KINDS, MAX_TITLE, REASONS, RECORD_STATE_PATH, ROLES, WITHHELD,
  advanceRecordState, appendRecord, cleanTitle, isValidEvent, makeScrubber, mergeEvents, pathOf,
  readRecordState, recordKeys, registerRepos, restoreRepo, visibleEvents, withdrawRepo,
} from './record.js';
import { OWNER, fakeGitHub, onGet, onPut } from './fixtures/record-github.js';

const wait = async () => {};
const repos = new Set(['app', 'lib', 'butler']);
const opts = { owner: OWNER, repos, wait };
const event = (n, o = {}) => ({
  id: `app#${n}`, ts: '2026-11-10T10:00:00Z', repo: 'app', kind: 'proposed', title: `Thing ${n}`,
  url: `https://github.com/${OWNER}/app/issues/${n}`, by: 'owner', ...o,
});
const nov = [1, 2, 3].map(n => event(n));
const dec = [4, 5, 6].map(n => event(n, { ts: '2026-12-10T10:00:00Z' }));
const both = [...nov, ...dec];
const idsOf = list => list.map(e => e.id).sort();

const realFetch = globalThis.fetch;
const realLog = console.log;
let gh;
let store;
beforeEach(() => {
  gh = fakeGitHub();
  gh.install();
  store = gh.store();
  console.log = () => {};
});
afterEach(() => { globalThis.fetch = realFetch; console.log = realLog; });

describe('appendRecord', () => {
  it('writes one file per month, and the same events again add nothing and commit nothing', async () => {
    const first = await appendRecord(store, both, opts);
    assert.deepEqual([first.added, first.written, first.failed.size], [6, ['2026-11', '2026-12'], 0]);
    assert.deepEqual(gh.ids(), idsOf(both));
    const { commits } = gh.counts;
    const bytes = gh.files.get(pathOf('2026-12'));
    const again = await appendRecord(store, [...both].reverse(), opts);
    assert.deepEqual([again.added, again.amended, again.written], [0, 0, []]);
    assert.equal(gh.counts.commits, commits);
    assert.equal(gh.files.get(pathOf('2026-12')), bytes);
  });

  it('merges with another writer that lands between the read and the write', async () => {
    await appendRecord(store, [dec[0]], opts);
    gh.faults.push({ when: onPut(pathOf('2026-12')), answer: async () => { await appendRecord(gh.store(), [dec[1]], opts); } });
    const res = await appendRecord(store, [dec[2]], opts);
    assert.equal(res.failed.size, 0);
    assert.deepEqual(gh.ids(), idsOf(dec));
  });

  it('merges when both writers create the same month', async () => {
    gh.faults.push({ when: onPut(pathOf('2026-12')), answer: async () => { await appendRecord(gh.store(), [dec[0]], opts); } });
    await appendRecord(store, dec.slice(1), opts);
    assert.deepEqual(gh.ids(), idsOf(dec));
  });

  it('gives up on a conflict that never clears, after a bounded number of tries', async () => {
    await appendRecord(store, [dec[0]], opts);
    gh.log.length = 0;
    gh.faults.push({ sticky: true, when: onPut(pathOf('2026-12')), answer: () => gh.json(409, {}) });
    const res = await appendRecord(store, dec, opts);
    assert.deepEqual([...res.failed], [['2026-12', 'conflict']]);
    assert.equal(gh.log.filter(l => l.startsWith('PUT')).length, 5);
    assert.deepEqual(gh.ids(), ['app#4']);
  });

  for (const [name, answer, reason] of [
    ['a 500', () => gh.json(500, {}), 'unreadable'],
    ['a timeout', () => { throw new Error('timeout'); }, 'unreadable'],
    ['a 404 for a file that is listed', () => gh.json(404, {}), 'unreadable'],
    ['half a file', () => gh.json(200, { sha: 'x', encoding: 'base64', content: Buffer.from('{"events":[').toString('base64') }), 'unparseable'],
    ['something else entirely', () => gh.json(200, { sha: 'x', encoding: 'base64', content: Buffer.from('{"events":[null]}').toString('base64') }), 'malformed'],
  ]) {
    it(`never writes a month it could not read (${name}), and still writes the others`, async () => {
      await appendRecord(store, both, opts);
      const bytes = gh.files.get(pathOf('2026-11'));
      gh.faults.push({ when: onGet(pathOf('2026-11')), answer });
      const res = await appendRecord(store, [event(7), event(8, { ts: '2026-12-11T10:00:00Z' })], opts);
      assert.deepEqual([...res.failed], [['2026-11', reason]]);
      assert.equal(gh.files.get(pathOf('2026-11')), bytes);
      assert.deepEqual(gh.ids(), [...idsOf(both), 'app#8']);
    });
  }

  describe('a month over 1 MB', () => {
    beforeEach(() => gh.write(pathOf('2026-12'), { events: [{ id: 'x#1', ts: '2026-12-01T00:00:00Z', pad: 'y'.repeat(1024 * 1024) }] }));

    it('is still read and added to', async () => {
      const res = await appendRecord(store, dec, opts);
      assert.equal(res.failed.size, 0);
      assert.deepEqual(gh.ids(), [...idsOf(dec), 'x#1']);
    });

    it('is written only at the version that was read', async () => {
      gh.faults.push({ when: ({ path }) => path.startsWith('git/blobs/'), answer: ({ apply }) => {
        const old = apply();
        gh.write(pathOf('2026-12'), { events: [...gh.read(pathOf('2026-12')).events, dec[0]] });
        return old;
      } });
      await appendRecord(store, [dec[1]], opts);
      assert.deepEqual(gh.ids(), ['app#4', 'app#5', 'x#1']);
    });

    it('is not written when its blob cannot be read', async () => {
      gh.faults.push({ sticky: true, when: ({ path }) => path.startsWith('git/blobs/'), answer: () => gh.json(502, {}) });
      assert.deepEqual([...(await appendRecord(store, dec, opts)).failed.values()], ['unreadable']);
      assert.equal(gh.counts.commits, 0);
    });
  });

  it('adds nothing twice when a write lands but its answer is lost', async () => {
    gh.faults.push({ when: onPut(pathOf('2026-12')), answer: ({ apply }) => { apply(); throw new Error('socket closed'); } });
    const res = await appendRecord(store, dec, opts);
    assert.equal(res.failed.size, 0);
    assert.equal(gh.counts.commits, 1);
    assert.deepEqual(gh.ids(), idsOf(dec));
  });

  it('keeps every event through many rounds of two writers and random faults', async () => {
    let seed = 42;
    const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const pool = Array.from({ length: 80 }, (_, n) => event(n + 1, { ts: `2026-${n % 2 ? 11 : 12}-10T10:00:00Z` }));
    const tried = new Set();
    for (let round = 0; round < 150; round++) {
      const pick = () => pool.filter(() => random() < 0.05);
      const [mine, theirs] = [pick(), pick()];
      for (const e of [...mine, ...theirs]) tried.add(e.id);
      const path = pathOf(random() < 0.5 ? '2026-11' : '2026-12');
      const k = random();
      if (k < 0.3) gh.faults.push({ when: onPut(path), answer: async () => { await appendRecord(gh.store(), theirs, opts); } });
      else if (k < 0.5) gh.faults.push({ when: onPut(path), answer: () => { throw new Error('gone'); } });
      else if (k < 0.7) gh.faults.push({ when: onGet(path), answer: () => gh.json(502, {}) });
      else if (k < 0.9) gh.faults.push({ when: onPut(path), answer: ({ apply }) => { apply(); throw new Error('socket closed'); } });
      const before = gh.ids();
      await appendRecord(store, mine, opts);
      gh.faults.length = 0;
      const after = gh.ids();
      assert.equal(new Set(after).size, after.length, 'no duplicates');
      assert.ok(before.every(id => after.includes(id)), 'nothing lost');
    }
    await appendRecord(store, pool.filter(e => tried.has(e.id)), opts);
    assert.deepEqual(gh.ids(), [...tried].sort());
  });

  it('refuses an event for a repo outside the public portfolio, and counts it', async () => {
    const res = await appendRecord(store, [event(1, { id: 'hidden#1', repo: 'hidden' })], opts);
    assert.deepEqual([res.added, res.invalid, gh.counts.commits], [0, 1, 0]);
    // Named by kind, but not by a repo that may not be public.
    assert.deepEqual(res.invalidKinds, ['other proposed']);
    assert.equal(invalidNote(await appendRecord(store, [event(1, { url: 'x' })], opts)), ', 1 invalid and left out (app proposed)');
  });
});

describe('mergeEvents', () => {
  it('leaves a stored event as it is, but adds a late link and a late governance-declined', () => {
    const held = event(9, { id: 'app#9@1', kind: 'declined', reason: 'not-planned', answers: ['app#9'] });
    const again = { ...held, title: 'Rewritten', ts: '2026-11-11T00:00:00Z', kind: 'decided' };
    const done = { ...held, kind: 'decided', reason: 'completed' };
    assert.deepEqual(mergeEvents([done], [{ ...done, kind: 'declined', reason: 'governance-declined' }]).events, [{ ...held, reason: 'governance-declined' }]);
    assert.deepEqual(mergeEvents([held], [again]), { events: [held], added: 0, amended: 0 });
    const late = mergeEvents([held], [{ ...again, reason: 'governance-declined', answers: ['app#10', 'app#2'] }]);
    assert.equal(late.amended, 1);
    assert.deepEqual(late.events, [{ ...held, reason: 'governance-declined', answers: ['app#2', 'app#9', 'app#10'] }]);
  });

  it('never removes a link', () => {
    const held = event(9, { answers: ['app#1'] });
    assert.deepEqual(mergeEvents([held], [event(9)]).events, [held]);
  });

  it('gives the same bytes whatever order events arrive in', () => {
    const one = mergeEvents(mergeEvents([], nov).events, dec).events;
    const other = mergeEvents(mergeEvents([], [...dec].reverse()).events, nov).events;
    assert.equal(JSON.stringify(one), JSON.stringify(other));
  });
});

describe('isValidEvent', () => {
  it('accepts a good event and refuses each bad field', () => {
    const ok = e => isValidEvent(e, { owner: OWNER, repos });
    assert.ok(ok(event(1, { type: 'feat!', author: 'bot', reason: 'watch', answers: ['app#2@3'] })));
    for (const bad of [
      { id: 'app' }, { id: 'app#1 x' }, { ts: '2026-11-10' }, { ts: '2026-13-45T99:00:00Z' }, { ts: '../../x' }, { repo: 'a/b' }, { repo: 'other' },
      { kind: 'mused' }, { title: '' }, { title: 'ping @bob' }, { title: 'x'.repeat(121) }, { url: 'https://evil.example/' },
      { url: 'https://github.com/mallory/app/issues/1' }, { url: `https://github.com/${OWNER}/app/"onclick` }, { by: 'bob' }, { author: 'bob' },
      { type: 'Feat' }, { reason: 'because' }, { answers: 'app#1' }, { answers: ['nope'] }, { body: 'text' },
    ]) assert.equal(ok(event(1, bad)), false, JSON.stringify(bad));
  });

  it('agrees with the schema', () => {
    const { properties: p, required } = JSON.parse(readFileSync(new URL('../schemas/v1/record.v1.schema.json', import.meta.url), 'utf8')).$defs.Event;
    assert.deepEqual(Object.keys(p), [...FIELDS]);
    assert.deepEqual(required, ['id', 'ts', 'repo', 'kind', 'title', 'url']);
    assert.deepEqual([p.kind.enum, p.reason.enum, p.by.enum, p.author.enum], [[...KINDS], [...REASONS], [...ROLES], [...ROLES]]);
    assert.equal(p.id.pattern, ID_PATTERN.source);
    assert.equal(p.title.maxLength, MAX_TITLE);
  });
});

describe('titles', () => {
  it('are inert after cleaning', () => {
    assert.equal(cleanTitle('ping @someone about #12 and GH-9 <img src=x> https://evil.example/x www.evil.example a@b.co'),
      'ping someone about no. 12 and no. 9 ‹img src=x› [link] [link] [email]');
    assert.equal(cleanTitle('a\u202Eb\u200Bc\nd'), 'a b c d');
  });

  it('are withheld whole when they hold a secret', () => {
    assert.equal(cleanTitle(`key ghp_${'a'.repeat(36)}`), WITHHELD);
  });

  it('come out the same when cleaned again, and within the limit', () => {
    for (const raw of ['@@bob hello', '@​@bob', '##12', '🎉'.repeat(200), 'x'.repeat(500), `${'y '.repeat(59)}@@a`, '<<script>', 'a@b@c.de', 'GGH-H-1']) {
      const once = cleanTitle(raw);
      assert.equal(cleanTitle(once), once, raw);
      assert.ok(once.length <= MAX_TITLE, raw);
    }
  });

  it('lose the names of private repos', () => {
    const scrub = makeScrubber({ owner: OWNER, publicNames: ['app', 'app-docs'], privateNames: ['secret-thing', 'notes'] });
    assert.equal(scrub('Move Secret-Thing code to app-docs'), 'Move [other-repo] code to app-docs');
    assert.equal(scrub(`see ${OWNER}/notes, ${OWNER}/unknown and ${OWNER}/app-docs`), `see ${OWNER}/[other-repo], ${OWNER}/[other-repo] and ${OWNER}/app-docs`);
    assert.equal(scrub('secret-thing-v2, secret-thing_old and secret-thing/x'), '[other-repo]-v2, [other-repo]_old and [other-repo]/x');
    const near = makeScrubber({ owner: OWNER, publicNames: ['secret-thing-docs'], privateNames: ['secret-thing'] });
    assert.equal(near('secret-thing-docs, not secret-thing-v2'), 'secret-thing-docs, not [other-repo]-v2');
    assert.equal(scrub('Add release notes for not-secret-thing-x'), 'Add release notes for not-secret-thing-x');
  });
});

describe('state', () => {
  const state = { schema_version: 'v1', repos: { 1: { name: 'app', through: '2026-12-01T00:00:00Z' } } };

  it('tells never started from unreadable', async () => {
    assert.deepEqual(await readRecordState(store), { readable: true, state: null });
    gh.write(RECORD_STATE_PATH, { repos: { 1: { name: 'a/b', through: null } } });
    assert.deepEqual(await readRecordState(store), { readable: false, state: null, reason: 'malformed' });
  });

  it('keeps the first recorded name through a rename, and refuses a new repo that takes it', () => {
    const { keys, refused } = recordKeys(state, [{ id: 1, name: 'app-two' }, { id: 2, name: 'app' }, { id: 3, name: 'lib' }]);
    assert.deepEqual([...keys], [[1, 'app'], [3, 'lib']]);
    assert.equal(refused, 1);
  });

  it('never moves a position back, and does not write when nothing moved', async () => {
    gh.write(RECORD_STATE_PATH, state);
    const move = through => advanceRecordState(store, [{ id: 1, key: 'app', through }], { wait });
    assert.deepEqual(await move('2026-11-01T00:00:00Z'), { ok: true, wrote: false });
    await move('2026-12-05T00:00:00Z');
    assert.equal(gh.read(RECORD_STATE_PATH).repos[1].through, '2026-12-05T00:00:00Z');
  });
});

describe('visibleEvents', () => {
  const state = { repos: { 1: { name: 'app', through: null }, 2: { name: 'lib', through: null } } };
  const events = [
    event(1), event(2, { title: 'Port from lib', answers: ['lib#1', 'app#1'] }),
    event(1, { id: 'lib#1', repo: 'lib', title: 'Lib thing', url: `https://github.com/${OWNER}/lib/issues/1` }),
  ];
  const see = (list, now) => visibleEvents(events, { owner: OWNER, state, repos: list, ...now });
  const app = { id: 1, name: 'app' };
  const lib = { id: 2, name: 'lib' };

  it('shows everything while both repos are public', () => {
    assert.deepEqual(see([app, lib]).map(e => e.id), ['app#1', 'app#2', 'lib#1']);
  });

  it('hides a repo that turned private at once: its events, links to it and its name', () => {
    for (const list of [[app], [app, { ...lib, private: true }]]) {
      const seen = see(list);
      assert.deepEqual(seen.map(e => e.id), ['app#1', 'app#2']);
      assert.doesNotMatch(JSON.stringify(seen), /lib/);
      assert.deepEqual(seen[1].answers, ['app#1']);
    }
  });

  it('shows a renamed repo under its new name, and not a stranger that took the old one', () => {
    const seen = see([app, { id: 2, name: 'library' }, { id: 9, name: 'lib' }]);
    const e = seen.find(x => x.id === 'lib#1');
    assert.deepEqual([e.repo, e.url], ['library', `https://github.com/${OWNER}/library/issues/1`]);
    assert.ok(!seen.some(x => x.repo === 'lib'));
  });

  it('keeps a private repo hidden when a new public repo takes its name', () => {
    assert.ok(!see([app, { id: 9, name: 'lib' }]).some(e => e.repo === 'lib'));
  });

  it('hides a withdrawn repo and its name while it is listed, public or not', () => {
    const marked = by => ({ repos: { 1: { name: 'app', through: null }, 2: { withdrawn: by } } });
    const show = (by, repo) => visibleEvents(events, { owner: OWNER, state: marked(by), repos: [app, repo] });
    for (const seen of [show('owner', lib), show('owner', { ...lib, private: true }), show('private', { ...lib, private: true })]) {
      assert.deepEqual(seen.map(e => [e.id, e.title]), [['app#1', 'Thing 1'], ['app#2', 'Port from [other-repo]']]);
    }
    assert.equal(show('private', lib).length, 3, 'public again');
    const taken = visibleEvents(events, { owner: OWNER, state: marked('private'), repos: [app, { ...lib, private: true }, { id: 9, name: 'lib' }] });
    assert.equal(taken.length, 3, 'the name belongs to a public repo now');
  });

  it('drops what is not a valid event, and the later of two with one id', () => {
    const extra = [null, { id: 'app#5' }, event(6, { url: 'javascript:alert(1)' }), event(1, { ts: '2026-12-01T00:00:00Z', title: 'Later' })];
    const seen = visibleEvents([...extra, ...events], { owner: OWNER, state, repos: [app, lib] });
    assert.deepEqual(seen.map(e => [e.id, e.title]), [['app#1', 'Thing 1'], ['app#2', 'Port from lib'], ['lib#1', 'Lib thing']]);
  });
});

describe('withdrawRepo', () => {
  const libEvent = (n, ts) => event(n, { id: `old-lib#${n}`, repo: 'old-lib', ts, url: `https://github.com/${OWNER}/old-lib/issues/${n}` });
  const target = { owner: OWNER, id: 2, key: 'old-lib', names: ['new-lib'], publicNames: ['app', 'butler'], wait };
  beforeEach(async () => {
    await appendRecord(store, [
      ...both, libEvent(1, '2026-11-01T00:00:00Z'), libEvent(2, '2026-12-01T00:00:00Z'),
      event(20, { title: `Move old-lib code to ${OWNER}/app`, answers: ['old-lib#1', 'app#1'] }), event(21, { title: 'Follow new-lib' }),
      { ...libEvent(3, '2026-12-02T00:00:00Z'), id: 'butler:idea-abc' },
    ], { ...opts, repos: new Set([...repos, 'old-lib']) });
    gh.write(RECORD_STATE_PATH, { schema_version: 'v1', repos: { 1: { name: 'app', through: null }, 2: { name: 'old-lib', through: null } } });
  });
  const everything = () => [...gh.files.values()].join('\n');

  it('takes every trace of the repo out of the files, and leaves the rest', async () => {
    const res = await withdrawRepo(store, target);
    assert.deepEqual(res, { ok: true, removed: 3, files: 2 });
    assert.doesNotMatch(everything(), /\blib\b/);
    assert.deepEqual(gh.ids(), [...idsOf(both), 'app#20', 'app#21'].sort());
    const kept = gh.recorded().find(e => e.id === 'app#20');
    assert.deepEqual([kept.title, kept.answers], [`Move [other-repo] code to ${OWNER}/app`, ['app#1']]);
  });

  it('keeps the state entry when a month could not be read, so the next run finishes', async () => {
    gh.faults.push({ when: onGet(pathOf('2026-11')), answer: () => gh.json(500, {}) });
    const res = await withdrawRepo(store, target);
    assert.deepEqual([res.ok, res.reason], [false, 'unreadable']);
    assert.equal(gh.read(RECORD_STATE_PATH).repos[2].name, 'old-lib');
    assert.equal((await withdrawRepo(store, target)).ok, true);
    assert.doesNotMatch(everything(), /\blib\b/);
  });

  it('does nothing when the months cannot be listed', async () => {
    gh.faults.push({ when: onGet('snapshots'), answer: () => gh.json(500, {}) });
    assert.deepEqual(await withdrawRepo(store, target), { ok: false, removed: 0, files: 0, reason: 'unreadable' });
  });

  it('leaves an ordinary word alone in the files, and only takes it out after the owner\'s name', async () => {
    await appendRecord(store, [event(30, { title: 'Fix notes crash' }), event(31, { title: `See ${OWNER}/notes and ${OWNER}/other` })], opts);
    await withdrawRepo(store, { ...target, key: 'notes', names: [] });
    const titles = gh.recorded().filter(e => /^app#3\d/.test(e.id)).map(e => e.title);
    assert.deepEqual(titles, ['Fix notes crash', `See ${OWNER}/[other-repo] and ${OWNER}/other`]);
  });

  it('leaves a marker that names nothing, which only restoreRepo takes away', async () => {
    await withdrawRepo(store, { ...target, by: 'owner' });
    assert.deepEqual(gh.read(RECORD_STATE_PATH).repos[2], { withdrawn: 'owner' });
    const { state } = await readRecordState(store);
    assert.deepEqual([...recordKeys(state, [{ id: 2, name: 'old-lib' }]).keys], []);
    assert.equal((await registerRepos(store, [[2, 'old-lib']], { wait })).held.size, 0);
    await advanceRecordState(store, [{ id: 2, key: 'old-lib', through: '2026-12-05T00:00:00Z' }], { wait });
    assert.deepEqual(gh.read(RECORD_STATE_PATH).repos[2], { withdrawn: 'owner' });
    await restoreRepo(store, '2', { wait });
    assert.equal(gh.read(RECORD_STATE_PATH).repos[2], undefined);
  });

  it('only counts in a dry run', async () => {
    const before = everything();
    assert.deepEqual(await withdrawRepo(store, { ...target, dryRun: true }), { ok: true, removed: 3, files: 2 });
    assert.equal(everything(), before);
  });
});
