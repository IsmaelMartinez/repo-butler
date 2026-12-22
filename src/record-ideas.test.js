import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ideaEvents, ideaOutcomes, recordIdeaOutcomes } from './record-ideas.js';
import { RECORD_STATE_PATH, WITHHELD, pathOf } from './record.js';
import { HOST, OWNER, fakeGitHub, onGet, onPut } from './fixtures/record-github.js';

const wait = async () => {};
const now = Date.parse('2026-12-21T06:10:00.500Z');
const env = { GITHUB_RUN_ID: '4242' };
const real = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
let gh;
let logs;
beforeEach(() => {
  gh = fakeGitHub({ [HOST]: { id: 1 }, app: { id: 2 } });
  gh.install();
  gh.write(RECORD_STATE_PATH, { schema_version: 'v1', repos: { 1: { name: HOST, through: null }, 2: { name: 'app', through: null } } });
  logs = [];
  for (const k of ['log', 'warn', 'error']) console[k] = (...a) => logs.push(a.join(' '));
});
afterEach(() => { globalThis.fetch = real.fetch; for (const k of ['log', 'warn', 'error']) console[k] = real[k]; });

const idea = (title, targetRepo = null) => ({ title, targetRepo, body: 'long text that must not be stored', priority: 'high' });
const week = {
  generatedIdeas: ['Dup', 'Filed', 'Bad', 'Later', 'No', 'Capped', 'Lost'].map(t => idea(t)),
  councilResult: { approved: [idea('Dup'), idea('Filed'), idea('Bad'), idea('Capped')], watchlist: [idea('Later')], dismissed: [idea('No')] },
  proposeResult: {
    created: [{ title: 'Filed' }], unsafe: [{ title: 'Bad' }], skippedCapped: [{ title: 'Capped' }],
    skippedDuplicates: [{ title: 'Dup', duplicate: { number: 12 }, repo: HOST, item: 'issue' }],
  },
};
const context = (o = {}) => ({
  owner: OWNER, repo: HOST, store: gh.store(), dryRun: true, ...week, ...o,
  portfolio: { repos: [{ id: 1, name: HOST }, { id: 2, name: 'app' }], privateRepos: [{ id: 3, name: 'secret-thing' }], privateReposKnown: true, ...o.portfolio },
});
const save = o => recordIdeaOutcomes(context(o), { now, env, wait });
const verdicts = () => gh.recorded().filter(e => e.kind !== 'proposed').map(e => [e.title, e.kind, e.reason]).sort();

describe('idea outcomes', () => {
  it('saves every generated idea with its last word, in a dry run too, linked to the Actions run', async () => {
    await save();
    assert.equal(gh.recorded().filter(e => e.kind === 'proposed').length, 7);
    assert.deepEqual(verdicts(), [
      ['Bad', 'declined', 'unsafe'], ['Capped', 'decided', 'approved'], ['Dup', 'declined', 'duplicate'],
      ['Filed', 'decided', 'approved'], ['Later', 'decided', 'watch'], ['No', 'declined', 'dismissed'],
    ]);
    const dup = gh.recorded().find(e => e.reason === 'duplicate');
    const [id] = dup.id.split('@');
    assert.deepEqual([dup.answers, dup.url, dup.ts], [[id, `${HOST}#12`], `https://github.com/${OWNER}/${HOST}/actions/runs/4242`, '2026-12-21T06:10:00Z']);
    assert.doesNotMatch(gh.files.get(pathOf('2026-12')), /long text/);
  });

  it('keeps the council\'s verdicts when PROPOSE failed or never ran', () => {
    const outcomes = ideaOutcomes({ ...week, proposeResult: undefined });
    assert.deepEqual(outcomes.map(o => o.outcome), ['approved', 'approved', 'approved', 'watch', 'dismissed', 'approved', null]);
  });

  it('tells two ideas with one title apart by their target, in both results', () => {
    const [a, b, c, d] = ['app', 'lib', 'web', null].map(t => idea('Add CI', t));
    const outcomes = ideaOutcomes({
      generatedIdeas: [a, b, c, d], councilResult: { approved: [a, c, d], watchlist: [], dismissed: [b] },
      proposeResult: { unsafe: [{ title: 'Add CI', targetRepo: 'web' }], skippedDuplicates: [{ title: 'Add CI', targetRepo: null, item: 'pr', duplicate: {} }] },
    });
    assert.deepEqual(outcomes.map(o => o.outcome), ['approved', 'dismissed', 'unsafe', 'duplicate']);
  });

  it('links a duplicate only to an issue: a pull request has no event under its bare number', () => {
    const skippedDuplicates = [{ title: 'Dup', duplicate: { number: 12 }, repo: HOST, item: 'pr' }];
    assert.equal(ideaOutcomes({ generatedIdeas: [idea('Dup')], proposeResult: { skippedDuplicates } })[0].duplicateOf, undefined);
  });

  it('saves the same run once', async () => {
    await save();
    const { commits } = gh.counts;
    assert.equal((await save()).added, 0);
    assert.equal(gh.counts.commits, commits);
  });

  it('files an idea under its target when that is a public portfolio repo, by its recorded name', async () => {
    gh.write(RECORD_STATE_PATH, { schema_version: 'v1', repos: { 1: { name: HOST, through: null }, 2: { name: 'old-app', through: null } } });
    await save({ generatedIdeas: [idea('One', 'app'), idea('Two', 'secret-thing'), idea('Three', 'made-up')] });
    assert.deepEqual(gh.recorded().map(e => [e.title, e.repo]).sort(), [['One', 'old-app'], ['Three', HOST], ['Two', HOST]]);
    assert.doesNotMatch([...gh.files.values()].join(''), /secret-thing|made-up/);
  });

  it('writes nothing when its target, or the host, is no longer public', async () => {
    gh.repos.app.isPrivate = true;
    assert.deepEqual((await save({ generatedIdeas: [idea('One', 'app'), idea('Two like app-x')] })).blocked, ['NOT_PUBLIC']);
    assert.deepEqual(gh.recorded().map(e => e.repo), [HOST]);
    gh.repos[HOST].isPrivate = true;
    await save({ generatedIdeas: [idea('Three')] });
    assert.equal(gh.recorded().length, 1);
  });

  it('does not name a target whose id is not recorded yet: it could not be withdrawn', async () => {
    gh.write(RECORD_STATE_PATH, { schema_version: 'v1', repos: { 1: { name: HOST, through: null } } });
    await save({ generatedIdeas: [idea('One', 'app')] });
    assert.deepEqual(gh.recorded().map(e => e.repo), [HOST]);
  });

  it('saves nothing until the backfill has started the record', async () => {
    gh.files.delete(RECORD_STATE_PATH);
    assert.equal(await save(), null);
    assert.equal(gh.counts.commits, 0);
    assert.match(logs.at(-1), /not started/);
  });

  it('cleans titles like any other model output', async () => {
    await save({ generatedIdeas: [idea(`Rotate ghp_${'a'.repeat(36)}`), idea('Ask @bob to move secret-thing <b>'), idea('x'.repeat(300))] });
    const titles = gh.recorded().map(e => e.title).sort();
    assert.ok(titles.includes(WITHHELD));
    assert.ok(titles.includes('Ask bob to move [other-repo] ‹b›'));
    assert.ok(titles.every(t => t.length <= 120));
    assert.doesNotMatch(logs.join('\n'), /secret-thing|ghp_/);
  });

  it('saves nothing when private repos are not known, or the state cannot be read', async () => {
    assert.equal(await save({ portfolio: { privateReposKnown: false } }), null);
    gh.faults.push({ when: onGet(RECORD_STATE_PATH), answer: () => gh.json(500, {}) });
    assert.equal(await save(), null);
    assert.equal(gh.counts.commits, 0);
    assert.match(logs.at(-1), /state unreadable/);
  });

  it('never throws', async () => {
    assert.equal(await recordIdeaOutcomes({ generatedIdeas: [idea('x')], store: { readJSONForUpdate: () => { throw new Error('boom'); } }, portfolio: { repos: [], privateReposKnown: true } }), null);
    gh.faults.push({ sticky: true, when: onPut(pathOf('2026-12')), answer: () => gh.json(500, {}) });
    assert.equal((await save()).failed.size, 1);
    assert.equal(await recordIdeaOutcomes({}), null);
  });

  it('has an id that depends on the target and the title only', () => {
    const id = o => ideaEvents({ host: HOST, title: 'Do it', ts: now, url: 'u', outcome: null, ...o })[0].id;
    assert.equal(id({}), id({ ts: 0, outcome: 'watch' }));
    assert.notEqual(id({}), id({ targetKey: 'app' }));
    assert.notEqual(id({}), id({ title: 'Do that' }));
  });
});
