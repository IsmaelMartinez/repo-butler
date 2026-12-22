import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RECORD_STATE_PATH, pathOf } from './record.js';
import { graphql, roleOf, runRecord } from './record-collect.js';
import { HOST, OWNER, closed, fakeGitHub, issue, onGet, onPut, onRecheck, onRepo, pull, release, releaseId, renamed, reopened } from './fixtures/record-github.js';

const wait = async () => {};
const START = '2026-03-01T00:00:00Z';
const started = (repos, through = START) => ({
  schema_version: 'v1', repos: Object.fromEntries(Object.entries(repos).map(([name, r]) => [r.id, { name, through }])),
});
const at = id => ({ id: Number(id), private: false });

const real = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
let logs;
beforeEach(() => {
  logs = [];
  for (const k of ['log', 'warn', 'error']) console[k] = (...a) => logs.push(a.join(' '));
});
afterEach(() => { globalThis.fetch = real.fetch; for (const k of ['log', 'warn', 'error']) console[k] = real[k]; });

function setUp(repos, { through = START, state = started(repos, through) } = {}) {
  const gh = fakeGitHub(repos);
  gh.install();
  if (state) gh.write(RECORD_STATE_PATH, state);
  const context = (o = {}) => ({
    owner: OWNER, repo: HOST, token: 't', store: gh.store(), dryRun: false, ...o,
    portfolio: { repos: Object.entries(repos).map(([name, r]) => ({ ...at(r.id), name })), privateRepos: [], privateReposKnown: true, ...o.portfolio },
  });
  gh.run = o => runRecord(context(o), { wait });
  gh.through = id => gh.read(RECORD_STATE_PATH).repos[id]?.through;
  return gh;
}
const find = (gh, id) => gh.recorded().find(e => e.id === id);
const epoch = ts => Date.parse(ts) / 1000;

describe('what the collector derives', () => {
  it('records an issue, the pull request that answered it and the release that names it', async () => {
    const gh = setUp({ app: {
      id: 1,
      issues: [issue(1, { labels: ['bug'], timeline: [renamed('2026-03-01T12:00:00Z', 'First title'), closed('2026-03-02T10:00:01Z')] })],
      pulls: [pull(2, { closes: [1] })],
      releases: [release('v1.0.0', '2026-03-03T10:00:00Z', { description: `Fixes #2, see https://github.com/${OWNER}/app/pull/2 and #1` })],
    } });
    await gh.run();
    const shipped = `app#2@${epoch('2026-03-02T10:00:00Z')}`;
    assert.deepEqual(gh.ids(), ['app#1', `app#1@${epoch('2026-03-02T10:00:01Z')}`, shipped, releaseId('app', 'v1.0.0')].sort());
    assert.equal(find(gh, 'app#1').title, 'First title');
    assert.deepEqual(find(gh, shipped), {
      id: shipped, ts: '2026-03-02T10:00:00Z', repo: 'app', kind: 'shipped', title: 'feat: pull 2',
      url: `https://github.com/${OWNER}/app/pull/2`, by: 'owner', type: 'feat', answers: ['app#1'],
    });
    assert.deepEqual(find(gh, releaseId('app', 'v1.0.0')).answers, [shipped]);
  });

  it('leaves out dependency bumps, its own roadmap pull requests, side branches and open pull requests', async () => {
    const gh = setUp({ app: { id: 1, pulls: [
      pull(1, { author: 'dependabot' }), pull(2, { fields: { title: 'chore: update roadmap (repo-butler)' } }),
      pull(3, { fields: { baseRefName: 'feature-x' } }), pull(4, { mergedAt: null, fields: { state: 'OPEN' } }), pull(5),
    ] } });
    await gh.run();
    assert.deepEqual(gh.ids(), [`app#5@${epoch('2026-03-02T10:00:00Z')}`]);
  });

  it('keeps a stranger\'s issue only when a pull request answered it or the owner declined it', async () => {
    const day = '2026-03-02T10:00:00Z';
    const link = { number: 9, mergedAt: day, closedAt: day, baseRefName: 'main', repository: { nameWithOwner: `${OWNER}/app` } };
    const by = 'bob';
    const gh = setUp({ app: { id: 1, issues: [
      issue(1, { author: by, timeline: [closed(day)] }),
      issue(2, { author: by, timeline: [closed(day, { fields: { stateReason: 'NOT_PLANNED' } })] }),
      issue(3, { author: by, timeline: [closed(day, { by, fields: { stateReason: 'NOT_PLANNED' } })] }),
      issue(4, { author: by, answeredBy: [link] }), issue(5, { author: by, answeredBy: [{ ...link, mergedAt: null }] }),
      issue(6, { author: by, answeredBy: [{ ...link, baseRefName: 'side' }] }), issue(7, { author: by }),
    ], pulls: [pull(8, { closes: [7] })] } });
    await gh.run();
    assert.deepEqual(gh.ids().filter(id => /^app#\d$/.test(id)), ['app#2', 'app#4', 'app#7']);
    assert.equal(find(gh, 'app#2').by, 'other');
    assert.doesNotMatch(JSON.stringify(gh.recorded()), /bob/);
  });

  it('judges a pull request closed, reopened and merged twice, but its own merge once', async () => {
    const gh = setUp({ app: { id: 1, pulls: [pull(1, { labels: ['governance-declined'], timeline: [
      closed('2026-03-01T10:00:00Z'), reopened('2026-03-01T11:00:00Z'), closed('2026-03-02T10:00:01Z'),
    ] })] } });
    await gh.run();
    assert.deepEqual(gh.recorded().map(e => [e.kind, e.reason]), [['declined', 'unmerged'], ['shipped', undefined]]);
  });

  it('lets governance-declined speak for the last close only, and calls that one declined', async () => {
    const timeline = [closed('2026-03-02T10:00:00Z'), reopened('2026-03-03T10:00:00Z'), closed('2026-03-04T10:00:00Z')];
    const gh = setUp({ app: { id: 1, issues: [issue(1, { labels: ['governance-declined'], timeline })], pulls: [
      pull(2, { mergedAt: null, labels: ['governance-declined'], timeline }),
      // Merged, with no close event of its own recorded.
      pull(3, { mergedAt: '2026-03-05T10:00:00Z', labels: ['governance-declined'], timeline: timeline.slice(0, 2) }),
    ] } });
    await gh.run();
    const verdicts = n => gh.recorded().filter(e => e.id.startsWith(`app#${n}@`) && e.kind !== 'reopened').map(e => [e.kind, e.reason]);
    assert.deepEqual(verdicts(1), [['decided', 'completed'], ['declined', 'governance-declined']]);
    assert.deepEqual(verdicts(2), [['declined', 'unmerged'], ['declined', 'governance-declined']]);
    assert.deepEqual(verdicts(3), [['declined', 'unmerged'], ['shipped', undefined]]);
  });

  it('keeps every release under its number, with a safe address', async () => {
    const day = n => `2026-03-0${n}T10:00:00Z`;
    const gh = setUp({ app: { id: 1, releases: [release('pkg/v1', day(3)), release('pkg-v1', day(4)), release("it's(v1)", day(5)), release('v'.repeat(150), day(6)), release('secret-thing-v1', day(7))] } });
    const res = await gh.run({ portfolio: { privateRepos: [{ id: 9, name: 'secret-thing', private: true }] } });
    assert.deepEqual([res.invalid, res.added, new Set(gh.ids()).size], [[], 5, 5]);
    assert.ok(gh.recorded().some(e => e.url.endsWith('/releases/tag/pkg%2Fv1')));
    const hidden = gh.recorded().find(e => e.ts === day(7));
    assert.deepEqual([hidden.id, hidden.title, hidden.url], [releaseId('app', 'secret-thing-v1'), '[other-repo]-v1', `https://github.com/${OWNER}/app/releases`]);
  });

  it('links a release to what has an event only, and to this repo\'s numbers only', async () => {
    const old = '2026-01-05T10:00:00Z';
    const web = `https://github.com/${OWNER}`;
    const gh = setUp({ 'app.js': { id: 1, pulls: [
      pull(1, { mergedAt: old, author: 'dependabot' }), pull(2, { mergedAt: old, fields: { title: 'chore: update roadmap (repo-butler)' } }),
      ...[3, 4, 5, 6].map(n => pull(n, { mergedAt: old })),
    ], releases: [release('v1', '2026-03-03T10:00:00Z', {
      description: `#1 #2 #3 [#4](${web}/lib/pull/4) [#5](${web}/app.js/issues/5) and ${web}/appxjs/pull/6`,
    })] } });
    await gh.run();
    assert.deepEqual(gh.recorded()[0].answers, [3, 5].map(n => `app.js#${n}@${epoch(old)}`));
  });

  it('counts a merge into a former default branch only in the repo that had it', async () => {
    const develop = { fields: { baseRefName: 'develop' } };
    const gh = setUp({ app: { id: 1, pulls: [pull(1, develop)] }, 'teams-for-linux': { id: 2, pulls: [pull(1, develop)] } });
    await gh.run();
    assert.deepEqual(gh.ids(), [`teams-for-linux#1@${epoch('2026-03-02T10:00:00Z')}`]);
  });

  it('reads every page of an item\'s links and closes before following them', async () => {
    const old = '2026-01-01T10:00:00Z';
    const here = { nameWithOwner: `${OWNER}/app` };
    const more = (item, list, nodes) => {
      item[list].pageInfo = { hasNextPage: true, endCursor: list };
      item.pages = { ...item.pages, [list]: { pageInfo: { hasNextPage: false }, nodes } };
      return item;
    };
    const byPull = n => closed('2026-03-02T10:00:00Z', { fields: { closer: { __typename: 'PullRequest', number: n, repository: here } } });
    const gh = setUp({ app: { id: 1,
      issues: [
        more(more(issue(1), 'timelineItems', [byPull(10)]), 'closedByPullRequestsReferences', [pull(11, { mergedAt: old })]),
        more(issue(2, { author: 'bob', at: old }), 'timelineItems', [closed('2026-01-02T10:00:00Z')]),
      ],
      pulls: [more(pull(10, { mergedAt: old }), 'timelineItems', [closed('2025-12-01T10:00:00Z')]), pull(11, { mergedAt: old }), more(pull(12), 'closingIssuesReferences', [{ number: 2, repository: here }])],
    } });
    assert.deepEqual((await gh.run()).unread, []);
    assert.deepEqual(gh.ids(), ['app#1', `app#1@${epoch('2026-03-02T10:00:00Z')}`, `app#10@${epoch('2025-12-01T10:00:00Z')}`, `app#10@${epoch(old)}`, `app#11@${epoch(old)}`,
      `app#12@${epoch('2026-03-02T10:00:00Z')}`, 'app#2', `app#2@${epoch('2026-01-02T10:00:00Z')}`].sort());
  });

  it('reads past a linked item it may not see, and the rest of a long timeline', async () => {
    const long = issue(1, { answeredBy: [null], timeline: [closed('2026-03-02T10:00:00Z')] });
    long.timelineItems.pageInfo = { hasNextPage: true, endCursor: 'c1' };
    long.pages = {
      c1: { pageInfo: { hasNextPage: true, endCursor: 'c2' }, nodes: [reopened('2026-03-03T10:00:00Z')] },
      c2: { pageInfo: { hasNextPage: false }, nodes: [closed('2026-03-04T10:00:00Z')] },
    };
    const gh = setUp({ app: { id: 1, issues: [long] } });
    assert.deepEqual((await gh.run()).unread, []);
    assert.deepEqual(gh.recorded().map(e => e.kind), ['proposed', 'decided', 'reopened', 'decided']);
  });

  it('records an ADR when it appears and when its status changes, not when its text does', async () => {
    const tree = text => ({ file: { object: { entries: [{ name: '007-things.md', object: { text } }, { name: 'README.md', object: { text: 'x' } }] } } });
    const commit = (committedDate, now, before) => ({ committedDate, ...tree(now), parents: { nodes: before ? [tree(before)] : [] } });
    const [draft, edited, done] = ['Proposed', 'Proposed (soon)', 'Accepted'].map(s => `# ADR-007: things\n\n**Status:** ${s}\n\nTracking issue: #4\n`);
    const gh = setUp({ [HOST]: { id: 1, adrs: [
      commit('2026-03-04T10:00:00Z', done, edited), commit('2026-03-03T10:00:00Z', edited, draft), commit('2026-03-02T10:00:00Z', draft),
    ] } });
    await gh.run();
    assert.deepEqual(gh.recorded().map(e => [e.id, e.kind, e.answers]), [
      [`${HOST}:adr-007`, 'proposed', [`${HOST}#4`]],
      [`${HOST}:adr-007@${epoch('2026-03-04T10:00:00Z')}`, 'decided', [`${HOST}:adr-007`, `${HOST}#4`]],
    ]);
  });

  it('stores roles, and only a real bot is a bot', () => {
    const role = (login, __typename) => roleOf({ login, __typename }, OWNER);
    assert.deepEqual([role(OWNER, 'User'), role('repo-butler-app', 'Bot'), role('repo-butler-app[bot]', 'User'), role('repo-butler-fan', 'User'), role('dependabot', 'Bot'), roleOf(null, OWNER)],
      ['owner', 'butler', 'butler', 'other', 'bot', 'other']);
  });
});

describe('catching up', () => {
  const later = '2026-04-01T10:00:00Z';

  it('reads only what changed since the last run, and a rerun adds nothing', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1), issue(2, { at: '2026-01-01T10:00:00Z' })], pulls: [pull(3), pull(4, { mergedAt: '2026-01-05T10:00:00Z' })] } });
    await gh.run();
    assert.deepEqual(gh.ids(), ['app#1', `app#3@${epoch('2026-03-02T10:00:00Z')}`]);
    assert.equal(gh.through(1), '2026-03-02T10:00:00Z');
    const { commits } = gh.counts;
    const res = await gh.run();
    assert.deepEqual([res.added, res.amended, gh.counts.commits], [0, 0, commits]);
  });

  it('finds everything after missed runs, a reopened item and a link made late', async () => {
    // Issue 9 moves the position well past the pull request's own last change.
    const repo = { id: 1, issues: [issue(1), issue(2, { author: 'bob' }), issue(9, { at: '2026-03-10T10:00:00Z' })], pulls: [pull(3)] };
    const gh = setUp({ app: repo });
    await gh.run();
    assert.ok(!gh.ids().includes('app#2'));
    repo.issues = [
      issue(1, { updatedAt: later, timeline: [closed('2026-03-20T10:00:00Z'), reopened('2026-03-21T10:00:00Z'), closed('2026-03-22T10:00:00Z')] }),
      // Linked from the issue's side a month after the merge: only the issue looks changed.
      issue(2, { author: 'bob', updatedAt: later, answeredBy: [{ ...pull(3) }] }),
    ];
    repo.pulls = [pull(3, { closes: [2] })];
    await gh.run();
    const shipped = `app#3@${epoch('2026-03-02T10:00:00Z')}`;
    assert.deepEqual(gh.ids(), ['app#1', ...['2026-03-20T10:00:00Z', '2026-03-22T10:00:00Z'].map(t => `app#1@${epoch(t)}`), `app#1@${epoch('2026-03-21T10:00:00Z')}r`, 'app#2', 'app#9', shipped].sort());
    assert.deepEqual(find(gh, shipped).answers, ['app#2']);
    assert.equal(gh.through(1), later);
  });

  it('brings in a stranger\'s old issue when a pull request answers it', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1, { author: 'bob', at: '2026-01-01T10:00:00Z' })], pulls: [pull(2, { closes: [1] })] } });
    await gh.run();
    assert.ok(gh.ids().includes('app#1'));
    assert.deepEqual(gh.recorded().find(e => e.kind === 'shipped').answers, ['app#1']);
  });

  it('reads again a little before the position, for changes GitHub listed late', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1, { at: '2026-02-28T23:30:00Z' })] } });
    await gh.run();
    assert.deepEqual(gh.ids(), ['app#1']);
  });

  it('gives incremental runs and a rebuild the same record', async () => {
    const final = {
      issues: [issue(1, { updatedAt: '2026-03-05T10:00:00Z', timeline: [closed('2026-03-02T10:00:01Z', { fields: { closer: { __typename: 'PullRequest', number: 2, repository: { nameWithOwner: `${OWNER}/app` } } } }), reopened('2026-03-05T10:00:00Z')] })],
      pulls: [pull(2)],
      releases: [release('v1', '2026-03-03T10:00:00Z', { description: 'has #2' })],
    };
    const repo = { id: 1, issues: [issue(1)], pulls: [], releases: [] };
    const daily = setUp({ app: repo });
    await daily.run();
    Object.assign(repo, { pulls: final.pulls, issues: [{ ...final.issues[0], updatedAt: '2026-03-02T10:00:01Z', timelineItems: { nodes: final.issues[0].timelineItems.nodes.slice(0, 1) } }] });
    await daily.run();
    Object.assign(repo, final);
    await daily.run();
    const rebuilt = setUp({ app: { id: 1, ...final } }, { state: { schema_version: 'v1', repos: {} } });
    await rebuilt.run();
    assert.equal(rebuilt.recorded().length, 5);
    assert.deepEqual(daily.recorded(), rebuilt.recorded());
  });
});

describe('when something fails', () => {
  const two = () => ({ app: { id: 1, issues: [issue(1)] }, lib: { id: 2, issues: [issue(1)] } });

  for (const [name, fault] of [
    ['a 502 every time', gh => ({ sticky: true, when: onRepo('app'), answer: () => gh.json(502, {}) })],
    ['an answer with errors', gh => ({ sticky: true, when: onRepo('app'), answer: () => gh.json(200, { data: { repository: null }, errors: [{ type: 'INTERNAL' }] }) })],
    ['no permission', gh => ({ when: onRepo('app'), answer: () => gh.json(403, {}) })],
  ]) {
    it(`an unreadable repo (${name}) stops nothing else and keeps its position`, async () => {
      const gh = setUp(two());
      gh.faults.push(fault(gh));
      const res = await gh.run();
      assert.equal(res.unread.length, 1);
      assert.deepEqual(gh.ids(), ['lib#1']);
      assert.deepEqual([gh.through(1), gh.through(2)], [START, '2026-03-01T10:00:00Z']);
      gh.faults.length = 0;
      await gh.run();
      assert.deepEqual(gh.ids(), ['app#1', 'lib#1']);
    });
  }

  it('half an answer is not an answer', async () => {
    const gh = setUp(two());
    const half = { issues: { pageInfo: {}, nodes: [] }, pullRequests: { pageInfo: {}, nodes: [] }, releases: { pageInfo: {}, nodes: [] } };
    gh.faults.push({ sticky: true, when: onRepo('app'), answer: () => gh.json(200, { data: { repository: half }, errors: [{ type: 'INTERNAL' }] }) });
    assert.deepEqual((await gh.run()).unread, ['GRAPHQL_INTERNAL']);
  });

  it('says loudly, with the reason, when the token may not read', async () => {
    const gh = setUp(two());
    gh.faults.push({ sticky: true, when: ({ path }) => path === 'graphql', answer: () => gh.json(200, { data: { repository: null }, errors: [{ type: 'FORBIDDEN', message: 'app secrets' }] }) });
    await gh.run();
    assert.match(logs.join('\n'), /2 of 2 repo\(s\) could not be read \(GRAPHQL_FORBIDDEN x2\)\. Nothing was read at all/);
    assert.doesNotMatch(logs.join('\n'), /app secrets/);
  });

  it('one slow repo does not stop the others, and the oldest position goes first', async () => {
    const repos = { slow: { id: 1, issues: [issue(1)] }, app: { id: 2, issues: [issue(1)] }, lib: { id: 3, issues: [issue(1)] } };
    const gh = setUp(repos);
    const state = gh.read(RECORD_STATE_PATH);
    state.repos[1].through = '2026-02-01T00:00:00Z';
    state.repos[3].through = '2026-02-02T00:00:00Z';
    gh.write(RECORD_STATE_PATH, state);
    const realNow = Date.now;
    let late = 0;
    Date.now = () => realNow() + late;
    try {
      // Every page takes 40 seconds and there is always another one.
      gh.faults.push({ sticky: true, when: onRepo('slow'), answer: async ({ apply }) => {
        late += 40_000;
        const body = await apply().json();
        body.data.repository.issues = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'x' } };
        return gh.json(200, body);
      } });
      assert.deepEqual((await gh.run()).unread, ['OUT_OF_TIME']);
    } finally { Date.now = realNow; }
    assert.deepEqual(gh.ids(), ['app#1', 'lib#1']);
    assert.deepEqual(gh.asked().filter((n, i, all) => all.indexOf(n) === i), ['slow', 'lib', 'app']);
  });

  it('one passing failure is retried', async () => {
    const gh = setUp(two());
    gh.faults.push({ when: onRepo('app'), answer: () => gh.json(502, {}) });
    assert.deepEqual((await gh.run()).unread, []);
  });

  it('a crash between two months, before the position is saved, is finished by the next run', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1), issue(2, { at: '2026-04-01T10:00:00Z' })] } });
    // Nothing after the first month reaches GitHub, as if the process had died there.
    gh.faults.push({ sticky: true, when: ({ method, path }) => method === 'PUT' && path !== `contents/${pathOf('2026-03')}`, answer: () => { throw new Error('killed'); } });
    await gh.run();
    assert.deepEqual([gh.ids(), gh.through(1)], [['app#1'], START]);
    gh.faults.length = 0;
    const res = await gh.run();
    assert.equal(res.added, 1);
    assert.deepEqual([gh.ids(), gh.through(1)], [['app#1', 'app#2'], '2026-04-01T10:00:00Z']);
  });

  it('writes the position after the events', async () => {
    const gh = setUp(two());
    await gh.run();
    const puts = gh.log.filter(l => l.startsWith('PUT'));
    assert.deepEqual(puts, [`PUT contents/${pathOf('2026-03')}`, `PUT contents/${RECORD_STATE_PATH}`]);
  });

  it('a month that cannot be read holds back only the repos with events in it', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] }, lib: { id: 2, issues: [issue(1, { at: '2026-04-01T10:00:00Z' })] } });
    gh.faults.push({ when: onGet(pathOf('2026-03')), answer: () => gh.json(500, {}) });
    const res = await gh.run();
    assert.equal(res.held, 1);
    assert.deepEqual([gh.through(1), gh.through(2)], [START, '2026-04-01T10:00:00Z']);
  });

  it('an unreadable or damaged state file stops the run before any read of a repo', async () => {
    for (const answer of [gh => gh.json(500, {}), gh => gh.json(200, { sha: 'x', encoding: 'base64', content: Buffer.from('[]').toString('base64') })]) {
      const gh = setUp(two());
      gh.faults.push({ when: onGet(RECORD_STATE_PATH), answer: () => answer(gh) });
      assert.equal(await gh.run(), null);
      assert.deepEqual([gh.counts.commits, gh.log.includes('POST graphql')], [0, false]);
      assert.match(logs.at(-1), /state (unreadable|malformed)/);
    }
  });

  it('never throws, whatever it is given', async () => {
    assert.equal(await runRecord({}), null);
    assert.equal(await runRecord({ store: { readJSONForUpdate: () => { throw new Error('boom'); } }, portfolio: { repos: [], privateReposKnown: true } }), null);
    assert.match(logs.at(-1), /^Record failed: Error$/);
  });

  it('stops asking when the time is up', async () => {
    const gh = fakeGitHub();
    gh.install();
    await assert.rejects(graphql(gh.client(), { wait, deadline: 0 }).query('q', {}), { code: 'OUT_OF_TIME' });
    assert.deepEqual(gh.log, []);
  });
});

describe('starting, dry runs and requests', () => {
  it('does nothing until the backfill has started the record', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } }, { state: null });
    assert.equal(await gh.run(), null);
    assert.deepEqual([gh.counts.commits, gh.log.includes('POST graphql')], [0, false]);
    assert.match(logs.at(-1), /not started/);
  });

  it('reads a repo that is new to the portfolio from the beginning', async () => {
    const gh = setUp({ app: { id: 1 }, lib: { id: 2, issues: [issue(1, { at: '2020-01-01T10:00:00Z' })] } }, { state: started({ app: { id: 1 } }) });
    await gh.run();
    assert.deepEqual(gh.ids(), ['lib#1']);
    assert.ok(gh.through(2) > '2026-01-01');
  });

  it('writes nothing in a dry run', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } });
    const res = await gh.run({ dryRun: true });
    assert.equal(res.events.length, 1);
    assert.equal(gh.counts.commits, 0);
  });

  it('costs a quiet day one request per repo and one for the state', async () => {
    const gh = setUp({ app: { id: 1 }, lib: { id: 2 } });
    await gh.run();
    // The state is read once to start and once more to find nothing moved.
    assert.deepEqual(gh.log, [`GET contents/${RECORD_STATE_PATH}`, 'POST graphql', 'POST graphql', `GET contents/${RECORD_STATE_PATH}`]);
  });
});

describe('privacy', () => {
  const secret = { id: 7, name: 'secret-thing', private: true };

  it('takes private names out of titles and never logs one', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1, { fields: { title: 'Copy secret-thing here' } })] } });
    await gh.run({ portfolio: { privateRepos: [secret] } });
    assert.equal(gh.recorded()[0].title, 'Copy [other-repo] here');
    assert.doesNotMatch(logs.join('\n'), /secret-thing/);
  });

  it('collects nothing when the token cannot say which repos are private', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } });
    assert.equal(await gh.run({ portfolio: { privateReposKnown: undefined } }), null);
    assert.deepEqual(gh.log, []);
  });

  it('reads nothing from a private repo, a fork or an archive', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } });
    for (const flag of ['private', 'fork', 'archived']) await gh.run({ portfolio: { repos: [{ id: 1, name: 'app', [flag]: true }] } });
    assert.ok(!gh.log.includes('POST graphql'));
  });

  it('stores nothing when a repo turned private, or its name changed hands, after the portfolio was listed', async () => {
    for (const change of [{ isPrivate: true }, { id: 99 }]) {
      const repos = { app: { id: 1, issues: [issue(1)] } };
      const gh = setUp(repos);
      const portfolio = { repos: [{ id: 1, name: 'app', private: false }] };
      Object.assign(repos.app, change);
      assert.deepEqual((await gh.run({ portfolio })).blocked, ['NOT_PUBLIC']);
      assert.deepEqual([gh.ids(), gh.counts.commits], [[], 0]);
      assert.doesNotMatch(logs.join('\n'), /\bapp\b/);
    }
  });

  it('writes nothing of a repo that turned private while it was being read', async () => {
    const repos = { app: { id: 1, issues: [issue(1)] }, lib: { id: 2, issues: [issue(1)] } };
    const gh = setUp(repos);
    gh.faults.push({ when: onRecheck, answer: () => { repos.app.isPrivate = true; } });
    const res = await gh.run();
    assert.deepEqual([res.blocked, res.held], [['NOT_PUBLIC'], 1]);
    assert.deepEqual([gh.ids(), gh.through(1)], [['lib#1'], START]);
    assert.match(logs.join('\n'), /nothing written for 1 repo\(s\) \(NOT_PUBLIC x1\)/);
  });

  it('writes nothing when that last look fails', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } });
    gh.faults.push({ when: onRecheck, answer: () => gh.json(403, {}) });
    assert.deepEqual((await gh.run()).blocked, ['403']);
    assert.deepEqual([gh.counts.commits, gh.through(1)], [0, START]);
  });

  it('gives a new repo its state entry before its first event, so a run that dies can still be withdrawn', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1), issue(2, { at: '2026-04-01T10:00:00Z' })] } }, { state: { schema_version: 'v1', repos: {} } });
    gh.faults.push({ sticky: true, when: onPut(pathOf('2026-04')), answer: () => gh.json(500, {}) });
    await gh.run();
    assert.deepEqual([gh.ids(), gh.read(RECORD_STATE_PATH).repos[1]], [['app#1'], { name: 'app', through: null }]);
    await gh.run({ portfolio: { repos: [], privateRepos: [{ id: 1, name: 'app', private: true }] } });
    assert.deepEqual(gh.ids(), []);
  });

  it('writes no event when that entry cannot be saved', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } }, { state: { schema_version: 'v1', repos: {} } });
    gh.faults.push({ sticky: true, when: onPut(RECORD_STATE_PATH), answer: () => gh.json(500, {}) });
    const res = await gh.run();
    assert.deepEqual([gh.ids(), res.blocked.length], [[], 1]);
  });

  it('writes nothing of a repo the owner withdrew while it was being read', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } });
    gh.faults.push({ when: onRecheck, answer: () => { gh.write(RECORD_STATE_PATH, { schema_version: 'v1', repos: { 1: { withdrawn: 'owner' } } }); } });
    assert.deepEqual((await gh.run()).blocked, ['WITHDRAWN']);
    assert.deepEqual(gh.ids(), []);
  });

  it('records a repo again when GitHub lists it as public again', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } }, { state: { schema_version: 'v1', repos: { 1: { withdrawn: 'private' } } } });
    await gh.run();
    assert.deepEqual([gh.ids(), gh.read(RECORD_STATE_PATH).repos[1].name], [['app#1'], 'app']);
  });

  it('withdraws a repo that turned private from the files, by itself, and forgets its name when that has settled', async () => {
    const repos = { app: { id: 1, issues: [issue(1)] }, lib: { id: 2, issues: [issue(1), issue(2, { fields: { title: `Like ${OWNER}/app` } })] } };
    const gh = setUp(repos);
    await gh.run();
    assert.deepEqual(gh.ids(), ['app#1', 'lib#1', 'lib#2']);
    logs.length = 0;
    const portfolio = { repos: [{ id: 2, name: 'lib' }], privateRepos: [{ id: 1, name: 'app', private: true }] };
    await gh.run({ portfolio, dryRun: true });
    assert.deepEqual(gh.ids(), ['app#1', 'lib#1', 'lib#2']);
    await gh.run({ portfolio });
    assert.deepEqual(gh.ids(), ['lib#1', 'lib#2']);
    const state = gh.read(RECORD_STATE_PATH);
    state.repos[1].since = '2026-01-01T00:00:00Z';
    gh.write(RECORD_STATE_PATH, state);
    await gh.run({ portfolio });
    assert.doesNotMatch([...gh.files.values(), ...logs].join('\n'), /\bapp\b/);
  });

  it('leaves the files alone when a repo is only missing from the portfolio', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] } });
    await gh.run();
    await gh.run({ portfolio: { repos: [] } });
    assert.deepEqual(gh.ids(), ['app#1']);
    assert.match(logs.join('\n'), /1 recorded repo\(s\) are not in this token's listing; hidden/);
  });

  it('follows a rename by id: the recorded name stays the key', async () => {
    const repos = { app: { id: 1, issues: [issue(1)] } };
    const gh = setUp(repos);
    await gh.run();
    gh.repos['app-two'] = { id: 1, issues: [issue(1), issue(2, { at: '2026-03-09T10:00:00Z' })], pulls: [pull(3, { home: `${OWNER}/app-two`, closes: [2] })] };
    delete gh.repos.app;
    await gh.run({ portfolio: { repos: [{ id: 1, name: 'app-two' }] } });
    const shipped = `app#3@${epoch('2026-03-02T10:00:00Z')}`;
    assert.deepEqual(gh.ids(), ['app#1', 'app#2', shipped]);
    assert.deepEqual(find(gh, shipped).answers, ['app#2']);
    assert.equal(gh.read(RECORD_STATE_PATH).repos[1].name, 'app');
  });

  it('refuses a new repo that takes a recorded name, and says so', async () => {
    const gh = setUp({ app: { id: 1 } });
    const res = await gh.run({ portfolio: { repos: [{ id: 5, name: 'app' }] } });
    assert.equal(res.refused, 1);
    assert.match(logs.join('\n'), /1 repo\(s\) refused/);
  });
});

describe('conflict on the state file', () => {
  it('merges with a run that moved another repo', async () => {
    const gh = setUp({ app: { id: 1, issues: [issue(1)] }, lib: { id: 2 } });
    gh.faults.push({ when: onPut(RECORD_STATE_PATH), answer: () => {
      const state = gh.read(RECORD_STATE_PATH);
      state.repos[2].through = '2026-05-01T00:00:00Z';
      gh.write(RECORD_STATE_PATH, state);
    } });
    await gh.run();
    assert.deepEqual([gh.through(1), gh.through(2)], ['2026-03-01T10:00:00Z', '2026-05-01T00:00:00Z']);
  });
});
