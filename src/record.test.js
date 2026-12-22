import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FIELDS, ID_PATTERN, KINDS, MAX_TITLE, REASONS, RECORD_STATE_PATH, ROLES, WITHHELD,
  cleanTitle, isValidEvent, makeScrubber, mergeEvents, pathOf, publish,
  readyState, recordKeys, restoreRepo, settleWithdrawals, visibleEvents, withdrawRepo,
} from './record.js';
import { graphql } from './record-collect.js';
import { OWNER, fakeGitHub, onGet, onPut, onRecheck } from './fixtures/record-github.js';

const wait = async () => {};
const listing = () => ({ repos: Object.entries(gh.repos).map(([name, r]) => ({ id: r.id, name })), privateRepos: [], privateReposKnown: true });
const put = (to, extra, o = {}) => publish(to, { query: graphql(gh.client(), { wait }).query, owner: OWNER, portfolio: listing(), extra, wait, ...o });
const entry = (name, through = null) => ({ name, through });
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
  gh = fakeGitHub({ app: { id: 1 }, lib: { id: 2 }, butler: { id: 3 } });
  gh.install();
  gh.write(RECORD_STATE_PATH, { schema_version: 'v1', repos: { 1: entry('app'), 2: entry('lib'), 3: entry('butler') } });
  store = gh.store();
  console.log = () => {};
});
afterEach(() => { globalThis.fetch = realFetch; console.log = realLog; });

describe('publish', () => {
  it('writes one file per month, and the same events again add nothing and commit nothing', async () => {
    const first = await put(store, both);
    assert.deepEqual([first.added, first.written, first.failed.size], [6, ['2026-11', '2026-12'], 0]);
    assert.deepEqual(gh.ids(), idsOf(both));
    const { commits } = gh.counts;
    const bytes = gh.files.get(pathOf('2026-12'));
    const again = await put(store, [...both].reverse());
    assert.deepEqual([again.added, again.amended, again.written], [0, 0, []]);
    assert.equal(gh.counts.commits, commits);
    assert.equal(gh.files.get(pathOf('2026-12')), bytes);
  });

  it('merges with another writer that lands between the read and the write', async () => {
    await put(store, [dec[0]]);
    gh.faults.push({ when: onPut(pathOf('2026-12')), answer: async () => { await put(gh.store(), [dec[1]]); } });
    const res = await put(store, [dec[2]]);
    assert.equal(res.failed.size, 0);
    assert.deepEqual(gh.ids(), idsOf(dec));
  });

  it('merges when both writers create the same month', async () => {
    gh.faults.push({ when: onPut(pathOf('2026-12')), answer: async () => { await put(gh.store(), [dec[0]]); } });
    await put(store, dec.slice(1));
    assert.deepEqual(gh.ids(), idsOf(dec));
  });

  it('gives up on a conflict that never clears, after a bounded number of tries', async () => {
    await put(store, [dec[0]]);
    gh.log.length = 0;
    gh.faults.push({ sticky: true, when: onPut(pathOf('2026-12')), answer: () => gh.json(409, {}) });
    const res = await put(store, dec);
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
      await put(store, both);
      const bytes = gh.files.get(pathOf('2026-11'));
      gh.faults.push({ when: onGet(pathOf('2026-11')), answer });
      const res = await put(store, [event(7), event(8, { ts: '2026-12-11T10:00:00Z' })]);
      assert.deepEqual([...res.failed], [['2026-11', reason]]);
      assert.equal(gh.files.get(pathOf('2026-11')), bytes);
      assert.deepEqual(gh.ids(), [...idsOf(both), 'app#8']);
    });
  }

  describe('a month over 1 MB', () => {
    beforeEach(() => gh.write(pathOf('2026-12'), { events: [{ id: 'x#1', ts: '2026-12-01T00:00:00Z', pad: 'y'.repeat(1024 * 1024) }] }));

    it('is still read and added to', async () => {
      const res = await put(store, dec);
      assert.equal(res.failed.size, 0);
      assert.deepEqual(gh.ids(), [...idsOf(dec), 'x#1']);
    });

    it('is written only at the version that was read', async () => {
      gh.faults.push({ when: ({ path }) => path.startsWith('git/blobs/'), answer: ({ apply }) => {
        const old = apply();
        gh.write(pathOf('2026-12'), { events: [...gh.read(pathOf('2026-12')).events, dec[0]] });
        return old;
      } });
      await put(store, [dec[1]]);
      assert.deepEqual(gh.ids(), ['app#4', 'app#5', 'x#1']);
    });

    it('is not written when its blob cannot be read', async () => {
      gh.faults.push({ sticky: true, when: ({ path }) => path.startsWith('git/blobs/'), answer: () => gh.json(502, {}) });
      assert.deepEqual([...(await put(store, dec)).failed.values()], ['unreadable']);
      assert.equal(gh.counts.commits, 0);
    });
  });

  it('adds nothing twice when a write lands but its answer is lost', async () => {
    gh.faults.push({ when: onPut(pathOf('2026-12')), answer: ({ apply }) => { apply(); throw new Error('socket closed'); } });
    const res = await put(store, dec);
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
      if (k < 0.3) gh.faults.push({ when: onPut(path), answer: async () => { await put(gh.store(), theirs); } });
      else if (k < 0.5) gh.faults.push({ when: onPut(path), answer: () => { throw new Error('gone'); } });
      else if (k < 0.7) gh.faults.push({ when: onGet(path), answer: () => gh.json(502, {}) });
      else if (k < 0.9) gh.faults.push({ when: onPut(path), answer: ({ apply }) => { apply(); throw new Error('socket closed'); } });
      const before = gh.ids();
      await put(store, mine);
      gh.faults.length = 0;
      const after = gh.ids();
      assert.equal(new Set(after).size, after.length, 'no duplicates');
      assert.ok(before.every(id => after.includes(id)), 'nothing lost');
    }
    await put(store, pool.filter(e => tried.has(e.id)));
    assert.deepEqual(gh.ids(), [...tried].sort());
  });

  it('names an event it cannot store by repo and kind, and keeps the repo where it was', async () => {
    const res = await put(store, [], { results: [{ id: 1, key: 'app', through: '2026-12-01T00:00:00Z', events: [event(1), event(2, { ts: 'soon' })] }] });
    assert.deepEqual([res.added, res.invalid, res.held], [1, ['app proposed'], 1]);
    assert.equal(gh.read(RECORD_STATE_PATH).repos[1].through, null);
  });

  it('never moves a position back, and does not write when nothing moved', async () => {
    const move = through => put(store, [], { results: [{ id: 1, key: 'app', through, events: [] }] });
    await move('2026-12-05T00:00:00Z');
    const { commits } = gh.counts;
    gh.faults.push({ when: onRecheck, answer: () => { throw new Error('not asked'); } });
    await move('2026-11-01T00:00:00Z');
    assert.equal(gh.counts.commits, commits);
    await put(store, [event(1)], { results: [{ id: 1, key: 'app', through: '2026-11-01T00:00:00Z', events: [] }] });
    assert.equal(gh.read(RECORD_STATE_PATH).repos[1].through, '2026-12-05T00:00:00Z');
  });

  it('writes nothing, state included, when GitHub cannot say what is public', async () => {
    gh.faults.push({ when: onRecheck, answer: () => gh.json(403, {}) });
    const res = await put(store, both, { register: [{ id: 4, name: 'web' }], results: [{ id: 2, key: 'lib', through: '2026-12-05T00:00:00Z', events: [] }] });
    assert.deepEqual([gh.counts.commits, res.blocked, res.held], [0, ['403', '403'], 1]);
  });

  it('writes nothing without the whole list of private repos, or before the record is started', async () => {
    assert.deepEqual((await put(store, both, { portfolio: { ...listing(), privateReposKnown: false } })).blocked, ['private repos not all known']);
    gh.files.delete(RECORD_STATE_PATH);
    assert.deepEqual((await put(store, both)).blocked, ['not started']);
    assert.equal(gh.counts.commits, 0);
  });

  it('names no repo that is not public this second: not in events, links, titles, addresses or the state', async () => {
    Object.assign(gh.repos, { 'old-lib': { id: 4, isPrivate: true }, 'web-site': { id: 5 } });
    const own = { id: 'old-lib#1', repo: 'old-lib', url: `https://github.com/${OWNER}/old-lib/issues/1` };
    const res = await put(store, [
      event(1, own), event(2, { title: `Port ${OWNER}/old-lib and old-lib to web-site`, answers: ['old-lib#1', 'app#1'] }), event(3, { id: 'old-lib:idea-1' }),
      event(4, { id: 'app:release-9', url: `https://github.com/${OWNER}/app/releases/tag/v1%2Fold-lib` }), event(5, { url: `https://github.com/${OWNER}/app/blob/main/docs/old-lib.md` }),
    ], { register: [{ id: 4, name: 'old-lib' }, { id: 5, name: 'web-site' }] });
    assert.deepEqual(res.blocked, ['NOT_PUBLIC']);
    assert.doesNotMatch([...gh.files.values()].join(''), /old-lib/);
    assert.deepEqual(gh.recorded().map(e => [e.id, e.title, e.url.split(`${OWNER}/`)[1], e.answers]), [
      ['app#2', `Port ${OWNER}/[other-repo] and [other-repo] to web-site`, 'app/issues/2', ['app#1']],
      ['app#5', 'Thing 5', 'app', undefined], ['app:release-9', 'Thing 4', 'app/releases', undefined],
    ]);
    assert.deepEqual(gh.read(RECORD_STATE_PATH).repos[5], entry('web-site'));
  });

  it('hides the name of a public repo the owner withdrew', async () => {
    gh.repos['old-lib'] = { id: 4 };
    gh.write(RECORD_STATE_PATH, { schema_version: 'v1', repos: { 1: entry('app'), 4: { withdrawn: 'owner' } } });
    await put(store, [event(1, { title: `Like ${OWNER}/old-lib` })], { register: [{ id: 4, name: 'old-lib' }] });
    assert.equal(gh.recorded()[0].title, `Like ${OWNER}/[other-repo]`);
    assert.deepEqual(gh.read(RECORD_STATE_PATH).repos[4], { withdrawn: 'owner' });
  });

  it('is the only code that writes the record: the other modules never touch the store', () => {
    for (const f of ['record-collect.js', 'record-ideas.js', 'record-backfill.js']) {
      assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /writeJSON|putFile/, f);
    }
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
    const ok = e => isValidEvent(e, { owner: OWNER });
    assert.ok(ok(event(1, { type: 'feat!', author: 'bot', reason: 'watch', answers: ['app#2@3'] })));
    for (const bad of [
      { id: 'app' }, { id: 'app#1 x' }, { ts: '2026-11-10' }, { ts: '2026-13-45T99:00:00Z' }, { ts: '../../x' }, { repo: 'a/b' },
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
    const dotted = makeScrubber({ owner: OWNER, publicNames: ['app'], privateNames: ['app.docs'] });
    assert.equal(dotted(`${OWNER}/app.docs and app.docs, not ${OWNER}/app.`), `${OWNER}/[other-repo] and [other-repo], not ${OWNER}/app.`);
    assert.equal(scrub('Add release notes for not-secret-thing-x'), 'Add release notes for not-secret-thing-x');
  });
});

describe('state', () => {
  const state = { schema_version: 'v1', repos: { 1: { name: 'app', through: '2026-12-01T00:00:00Z' } } };

  it('tells never started from unreadable, and a file holding null from no file', async () => {
    gh.files.delete(RECORD_STATE_PATH);
    assert.deepEqual(await readyState(store, listing()), { state: null, problem: 'not started' });
    for (const bad of ['{"repos":{"1":{"name":"a/b","through":null}}}', 'null', '{"repos":{"1":{"withdrawn":"owner","name":"app"}}}']) {
      gh.files.set(RECORD_STATE_PATH, bad);
      assert.deepEqual(await readyState(store, listing()), { problem: 'state malformed' });
    }
  });

  it('does not write over a month that holds null', async () => {
    gh.files.set(pathOf('2026-12'), 'null');
    assert.deepEqual([...(await put(store, dec)).failed.values()], ['malformed']);
    assert.equal(gh.files.get(pathOf('2026-12')), 'null');
  });

  it('keeps the first recorded name through a rename, and refuses a new repo that takes it', () => {
    const { keys, refused } = recordKeys(state, [{ id: 1, name: 'app-two' }, { id: 2, name: 'app' }, { id: 3, name: 'lib' }]);
    assert.deepEqual([...keys], [[1, 'app'], [3, 'lib']]);
    assert.equal(refused, 1);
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
        const taken = visibleEvents(events, { owner: OWNER, state: { repos: { ...marked('private').repos, 9: { name: 'lib', through: null } } }, repos: [app, { ...lib, private: true }, { id: 9, name: 'lib' }] });
    assert.equal(taken.length, 3, 'the name belongs to a public repo now');
  });

  it('hides a name in an address too', () => {
    const tagged = event(3, { id: 'app:release-3', url: `https://github.com/${OWNER}/app/releases/tag/lib-old%2Fv1` });
    const [seen] = visibleEvents([tagged], { owner: OWNER, state, repos: [app, lib, { id: 7, name: 'lib-old', private: true }] });
    assert.equal(seen.url, `https://github.com/${OWNER}/app/releases`);
  });

  it('drops what is not a valid event, and the later of two with one id', () => {
    const extra = [null, { id: 'app#5' }, event(6, { url: 'javascript:alert(1)' }), event(1, { ts: '2026-12-01T00:00:00Z', title: 'Later' })];
    const seen = visibleEvents([...extra, ...events], { owner: OWNER, state, repos: [app, lib] });
    assert.deepEqual(seen.map(e => [e.id, e.title]), [['app#1', 'Thing 1'], ['app#2', 'Port from lib'], ['lib#1', 'Lib thing']]);
  });
});

describe('withdrawing', () => {
  const HOUR = 60 * 60 * 1000;
  const lib = (n, ts, o = {}) => event(n, { id: `old-lib#${n}`, repo: 'old-lib', ts, url: `https://github.com/${OWNER}/old-lib/issues/${n}`, ...o });
  const all = o => ({ owner: OWNER, id: 4, by: 'private', repos: [...listing().repos.filter(r => r.id !== 4), { id: 4, name: 'new-lib', private: true }], wait, ...o });
  const withdraw = o => withdrawRepo(store, all(o));
  const everything = () => [...gh.files.values()].join('\n');
  const held = () => gh.read(RECORD_STATE_PATH).repos[4];
  beforeEach(async () => {
    gh.repos['new-lib'] = { id: 4 };
    const state = gh.read(RECORD_STATE_PATH);
    state.repos[4] = entry('old-lib');
    gh.write(RECORD_STATE_PATH, state);
    await put(store, [
      ...both, lib(1, '2026-11-01T00:00:00Z'), lib(2, '2026-12-01T00:00:00Z'), lib(3, '2026-12-02T00:00:00Z', { id: 'butler:idea-abc' }),
      event(20, { title: `Move new-lib code to ${OWNER}/app`, answers: ['old-lib#1', 'app#1'] }), event(21, { title: 'Fix new crash' }),
      event(22, { id: 'app:release-2', url: `https://github.com/${OWNER}/app/releases/tag/new-lib-v1` }),
    ]);
  });

  it('takes every trace of the repo out of the files, leaves the rest, and lastly forgets its name', async () => {
    const now = Date.now();
    assert.deepEqual(await withdraw({ now }), { ok: true, removed: 3, files: 2 });
    assert.deepEqual(gh.ids(), [...idsOf(both), 'app#20', 'app#21', 'app:release-2'].sort());
    const kept = gh.recorded().find(e => e.id === 'app#20');
    assert.deepEqual([kept.title, kept.answers], [`Move [other-repo] code to ${OWNER}/app`, ['app#1']]);
    assert.equal(gh.recorded().find(e => e.id === 'app:release-2').url, `https://github.com/${OWNER}/app/releases`);
    assert.equal(held().name, 'old-lib', 'a writer may still be in flight');
    await withdraw({ now: now + 2 * HOUR });
    assert.deepEqual(held(), { withdrawn: 'private' });
    assert.doesNotMatch(everything(), /old-lib|new-lib/);
  });

  it('is marked before anything is taken out, and finished by a later run when a month could not be read', async () => {
    gh.faults.push({ when: onGet(pathOf('2026-11')), answer: () => { assert.equal(held().withdrawn, 'private'); return gh.json(500, {}); } });
    const now = Date.now();
    const res = await withdraw({ now });
    assert.deepEqual([res.ok, res.reason, held().name], [false, 'unreadable', 'old-lib']);
    const portfolio = { repos: listing().repos.filter(r => r.id !== 4), privateRepos: [{ id: 4, name: 'new-lib' }], privateReposKnown: true };
    const [done] = await settleWithdrawals(store, { owner: OWNER, state: gh.read(RECORD_STATE_PATH), portfolio, now: now + 2 * HOUR, wait });
    assert.equal(done.ok, true);
    assert.doesNotMatch(everything(), /old-lib|new-lib/);
  });

  it('keeps the name while a month cannot be read or listed, however late', async () => {
    const now = Date.now();
    await withdraw({ now });
    for (const path of [pathOf('2026-11'), 'snapshots']) {
      gh.faults.push({ when: onGet(path), answer: () => gh.json(500, {}) });
      assert.equal((await withdraw({ now: now + 2 * HOUR })).reason, 'unreadable');
      assert.equal(held().name, 'old-lib');
    }
  });

  it('never replaces the owner\'s marker with an automatic one, even mid-way, but the other way round', async () => {
    const now = Date.now();
    gh.faults.push({ when: onGet(pathOf('2026-11')), answer: async () => { await withdraw({ by: 'owner', now }); } });
    await withdraw({ now });
    assert.equal(held().withdrawn, 'owner');
    await withdraw({ now: now + 2 * HOUR });
    assert.deepEqual(held(), { withdrawn: 'owner' });
  });

  it('touches no month when the marker cannot be saved', async () => {
    gh.faults.push({ sticky: true, when: onPut(RECORD_STATE_PATH), answer: () => gh.json(500, {}) });
    assert.equal((await withdraw()).ok, false);
    assert.ok(gh.ids().includes('old-lib#1'));
  });

  it('lets nothing new in while a repo is being taken out, though GitHub still says public', async () => {
    await withdraw();
    const state = gh.read(RECORD_STATE_PATH);
    assert.deepEqual([...recordKeys(state, [{ id: 4, name: 'new-lib' }]).keys], []);
    const res = await put(store, [lib(60, '2026-12-20T00:00:00Z'), event(61, { title: 'After old-lib' })]);
    assert.deepEqual([res.blocked.length, res.events.map(e => e.title)], [1, ['After [other-repo]']]);
  });

  it('leaves the entry alone when the repo is restored during the last sweep', async () => {
    const now = Date.now();
    await withdraw({ by: 'owner', now });
    gh.faults.push({ when: onGet(pathOf('2026-11')), answer: async () => { await restoreRepo(store, '4', { wait }); } });
    await withdraw({ by: 'owner', now: now + 2 * HOUR });
    assert.deepEqual(held(), entry('old-lib'));
  });

  it('puts no name in the state for a repo that was never recorded', async () => {
    await withdraw({ id: 9, by: 'owner', repos: [...listing().repos, { id: 9, name: 'secret-thing', private: true }] });
    assert.deepEqual(gh.read(RECORD_STATE_PATH).repos[9], { withdrawn: 'owner' });
  });

  it('leaves an ordinary word alone in the files, and only takes it out after the owner\'s name', async () => {
    gh.repos.notes = { id: 5 };
    await put(store, [event(30, { title: 'Fix notes crash' }), event(31, { title: `See ${OWNER}/notes and ${OWNER}/lib` })]);
    // lib is missing from this listing: that alone must not cost it its name.
    await withdraw({ id: 5, repos: listing().repos.filter(x => x.name !== 'lib') });
    await put(store, [event(32, { title: 'More notes' })]);
    const titles = gh.recorded().filter(e => /^app#3\d/.test(e.id)).map(e => e.title);
    assert.deepEqual(titles, ['Fix notes crash', `See ${OWNER}/[other-repo] and ${OWNER}/lib`, 'More notes']);
  });

  it('is undone only by restoreRepo, which leaves an unfinished one findable', async () => {
    const now = Date.now();
    await withdraw({ by: 'owner', now });
    await restoreRepo(store, '4', { wait });
    assert.deepEqual(held(), entry('old-lib'));
    await withdraw({ by: 'owner', now });
    await withdraw({ by: 'owner', now: now + 2 * HOUR });
    assert.deepEqual([...recordKeys(gh.read(RECORD_STATE_PATH), [{ id: 4, name: 'new-lib' }]).keys], []);
    await restoreRepo(store, '4', { wait });
    assert.equal(held(), undefined);
  });

  it('only counts in a dry run', async () => {
    const before = everything();
    assert.deepEqual(await withdraw({ dryRun: true }), { ok: true, removed: 3, files: 2 });
    assert.equal(everything(), before);
  });

  it('is respected by a writer already past the gate, whose events landed after the sweep', async () => {
    gh.repos['new-lib'] = { id: 4 };
    gh.faults.push({ when: onPut(pathOf('2026-12')), answer: async ({ apply }) => {
      // The sweep runs now, and sees a December without these events.
      await withdraw({ by: 'owner' });
      return undefined;
    } });
    await put(store, [lib(50, '2026-12-20T00:00:00Z'), event(51, { ts: '2026-12-20T00:00:00Z', title: 'After new-lib' })],
      { results: [{ id: 4, key: 'old-lib', through: '2026-12-20T00:00:00Z', events: [] }] });
    assert.equal(held().withdrawn, 'owner', 'moving the position must not undo the marker');
    assert.deepEqual(gh.ids().filter(id => id.startsWith('old-lib')), []);
    assert.equal(gh.recorded().find(e => e.id === 'app#51').title, 'After [other-repo]');
  });

  it('leaves no name outside the live allowlist, whatever turns private, is withdrawn, fails or interleaves', async () => {
    const NAMES = ['alpha-one', 'beta-two', 'gamma.three', 'delta_four'];
    let seed = 7;
    const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const pick = list => list[Math.floor(random() * list.length)];
    let caught = 0;
    for (let game = 0; game < 60; game++) {
      gh = fakeGitHub(Object.fromEntries(NAMES.map((n, i) => [n, { id: i + 1 }])));
      gh.install();
      const at = gh.store();
      let now = Date.now();
      const owned = new Set();
      const listed = () => {
        const rows = Object.entries(gh.repos).map(([name, r]) => ({ id: r.id, name, private: !!r.isPrivate }));
        return { repos: rows.filter(r => !r.private), privateRepos: rows.filter(r => r.private), privateReposKnown: true };
      };
      const run = async () => {
        const portfolio = listed();
        const ready = await readyState(at, portfolio);
        if (ready.state) await settleWithdrawals(at, { owner: OWNER, state: ready.state, portfolio, now, wait });
        const { keys } = recordKeys(ready.state, portfolio.repos);
        const results = portfolio.repos.filter(r => keys.has(r.id)).map(r => {
          const key = keys.get(r.id);
          const n = Math.floor(random() * 40) + 1;
          const other = pick(NAMES);
          const ts = `2026-${pick(['10', '11'])}-10T10:00:00Z`;
          return { id: r.id, key, through: new Date(now).toISOString().replace(/\.\d+Z/, 'Z'), events: [event(n, {
            id: `${key}#${n}`, repo: key, ts, title: `From ${other} and ${OWNER}/${pick(NAMES)}`, answers: [`${key}#1`, `${other}#2`],
            url: `https://github.com/${OWNER}/${r.name}/releases/tag/${encodeURIComponent(`${pick(NAMES)}/v${n}`)}`,
          })] };
        });
        await publish(at, { query: graphql(gh.client(), { wait }).query, owner: OWNER, portfolio, results, register: portfolio.repos, start: true, wait });
      };
      const flip = () => { const r = gh.repos[pick(NAMES)]; r.isPrivate = !r.isPrivate; };
      const takeOut = async () => {
        const name = pick(NAMES);
        const { id } = gh.repos[name];
        const res = await withdrawRepo(at, { owner: OWNER, id, by: 'owner', repos: [...listed().repos, ...listed().privateRepos], now, wait });
        if (gh.read(RECORD_STATE_PATH)?.repos[id]?.withdrawn === 'owner') owned.add(name);
        return res;
      };
      await run();
      for (let step = 0; step < 6; step++) {
        let hits = Math.floor(random() * 12);
        // A writer dies at a random request in one round of four, and nothing after it gets through.
        let left = random() < 0.25 ? Math.floor(random() * 14) : Infinity;
        const { fetch } = gh;
        // Something happens at a random request, in the middle of whatever is running.
        const act = pick([flip, flip, takeOut, run, () => gh.json(500, {}), () => { throw new Error('gone'); }]);
        gh.faults.push({ when: () => hits-- === 0, answer: async ({ apply }) => {
          if (random() < 0.2) { apply(); throw new Error('answer lost'); }
          // A writer may die soon after, but never what happened beside it.
          const writer = globalThis.fetch;
          globalThis.fetch = fetch;
          const answer = await act();
          globalThis.fetch = writer;
          if (random() < 0.5) left = Math.floor(random() * 5);
          return answer instanceof Response ? answer : undefined;
        } });
        globalThis.fetch = (...a) => { if (left-- <= 0) throw new Error('killed'); return fetch(...a); };
        if (random() < 0.4) await Promise.all([run(), run()].map(p => p.catch(() => {})));
        else await run().catch(() => {});
        globalThis.fetch = fetch;
        gh.faults.length = 0;
        now += random() * HOUR;
      }
      // Quiet runs, more than an hour later: what was left half done is finished.
      for (let quiet = 0; quiet < 3; quiet++) { now += 2 * HOUR; await run(); }
      const text = everything();
      for (const name of NAMES) {
        if (!gh.repos[name].isPrivate && !owned.has(name)) continue;
        caught += 1;
        assert.ok(!text.includes(name) && !text.includes(encodeURIComponent(name)), `game ${game}: ${name} is still in the files`);
      }
    }
    assert.ok(caught > 60, `only ${caught} hidden names were looked for`);
  });
});
