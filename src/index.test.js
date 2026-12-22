import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PHASE_RUNNERS, runPhases, parsePhases, validateRepoFormat, getPipelineState } from './index.js';
import { RECORD_STATE_PATH } from './record.js';
import { HOST, OWNER, fakeGitHub, issue } from './fixtures/record-github.js';

describe('parsePhases', () => {
  it('splits a comma list and trims whitespace', () => {
    assert.deepEqual(parsePhases('observe, assess , report'), ['observe', 'assess', 'report']);
  });

  it('throws on unknown phases', () => {
    assert.throws(() => parsePhases('observe,nonsense'), /Unknown phase/);
  });
});

describe('validateRepoFormat', () => {
  it('accepts owner/name', () => {
    assert.doesNotThrow(() => validateRepoFormat('foo/bar'));
  });
  it('rejects bare names', () => {
    assert.throws(() => validateRepoFormat('foo'));
  });
});

describe('runPhases', () => {
  let originalExitCode;
  let originalLog;
  let originalError;

  before(() => {
    originalExitCode = process.exitCode;
    originalLog = console.log;
    originalError = console.error;
    console.log = () => {};
    console.error = () => {};
  });

  after(() => {
    process.exitCode = originalExitCode;
    console.log = originalLog;
    console.error = originalError;
  });

  beforeEach(() => {
    process.exitCode = 0;
  });

  it('runs every phase when none throw', async () => {
    const calls = [];
    const runners = {
      observe: async () => { calls.push('observe'); },
      report: async () => { calls.push('report'); },
    };
    const results = await runPhases(['observe', 'report'], {}, null, null, runners);
    assert.deepEqual(calls, ['observe', 'report']);
    assert.deepEqual(results.map(r => r.status), ['ok', 'ok']);
    assert.equal(process.exitCode, 0);
  });

  it('continues to the next phase when an earlier phase throws', async () => {
    const calls = [];
    const runners = {
      governance: async () => { calls.push('governance'); throw new Error('boom'); },
      report: async () => { calls.push('report'); },
    };
    const results = await runPhases(['governance', 'report'], {}, null, null, runners);
    assert.deepEqual(calls, ['governance', 'report']);
    assert.equal(results[0].status, 'failed');
    assert.equal(results[0].error.message, 'boom');
    assert.equal(results[1].status, 'ok');
  });

  it('sets process.exitCode = 1 when any phase fails', async () => {
    const runners = {
      governance: async () => { throw new Error('boom'); },
      report: async () => {},
    };
    await runPhases(['governance', 'report'], {}, null, null, runners);
    assert.equal(process.exitCode, 1);
  });

  it('records an unknown-phase failure and continues the loop', async () => {
    const calls = [];
    const runners = {
      report: async () => { calls.push('report'); },
    };
    const results = await runPhases(['nonsense', 'report'], {}, null, null, runners);
    assert.equal(results[0].status, 'failed');
    assert.match(results[0].error.message, /Unknown phase/);
    assert.deepEqual(calls, ['report']);
    assert.equal(results[1].status, 'ok');
    assert.equal(process.exitCode, 1);
  });

  it('records duration for each phase', async () => {
    const runners = {
      observe: async () => { await new Promise(r => setTimeout(r, 5)); },
    };
    const results = await runPhases(['observe'], {}, null, null, runners);
    assert.equal(results[0].status, 'ok');
    assert.ok(results[0].durationMs >= 0);
  });

  it('exposes pipeline state for the exit-handler diagnostic', async () => {
    const runners = {
      observe: async () => {
        const mid = getPipelineState();
        assert.equal(mid.activePhase, 'observe');
      },
      report: async () => {},
    };
    await runPhases(['observe', 'report'], {}, null, null, runners);
    const finalState = getPipelineState();
    assert.equal(finalState.activePhase, null);
    assert.deepEqual(finalState.results.map(r => `${r.phase}=${r.status}`), ['observe=ok', 'report=ok']);
  });

  it('exposes the phase list on context so a runner can gate on what will follow it', async () => {
    // runObserve only persists the snapshot when an UPDATE will consume the
    // diff computed against it; it needs to see the whole phase set to know.
    let seen = null;
    const runners = {
      observe: async (ctx) => { seen = ctx.phases; },
      report: async () => {},
    };
    await runPhases(['observe', 'report'], {}, null, null, runners);
    assert.deepEqual(seen, ['observe', 'report']);
  });

  describe('the record', () => {
    const realFetch = globalThis.fetch;
    const realWarn = console.warn;
    before(() => { console.warn = () => {}; });
    after(() => { globalThis.fetch = realFetch; console.warn = realWarn; });
    const setUp = () => {
      const gh = fakeGitHub({ app: { id: 1, issues: [issue(1)] }, [HOST]: { id: 2 } });
      gh.install();
      gh.write(RECORD_STATE_PATH, { schema_version: 'v1', repos: { 1: { name: 'app', through: null }, 2: { name: HOST, through: null } } });
      const portfolio = { repos: [{ id: 1, name: 'app' }, { id: 2, name: HOST }], privateRepos: [], privateReposKnown: true };
      return { gh, context: { owner: OWNER, repo: HOST, token: 't', store: gh.store(), dryRun: false, portfolio } };
    };

    it('is brought up to date before UPDATE runs', async () => {
      const { gh, context } = setUp();
      let atUpdate;
      // UPDATE is the first to look at the snapshot, and stops when there is none.
      Object.defineProperty(context, 'snapshot', { get() { atUpdate ??= gh.ids(); return null; } });
      await runPhases(['update'], context, null, null, { update: PHASE_RUNNERS.update });
      assert.deepEqual(atUpdate, ['app#1']);
    });

    it('cannot fail the UPDATE phase', async () => {
      const { context } = setUp();
      const reads = [];
      const failing = { ...context, store: { readJSONForUpdate: async () => { throw new Error('boom'); } } };
      Object.defineProperty(failing, 'snapshot', { get() { reads.push('update'); return null; } });
      await runPhases(['update'], failing, null, null, { update: PHASE_RUNNERS.update });
      assert.ok(reads.length > 0, 'UPDATE still ran');
    });

    it('saves idea verdicts even when PROPOSE fails', async () => {
      const { gh, context } = setUp();
      const runners = {
        ideate: async ctx => { ctx.generatedIdeas = [{ title: 'An idea' }]; ctx.councilResult = { approved: [{ title: 'An idea' }] }; },
        propose: async () => { throw new Error('boom'); },
      };
      await runPhases(['ideate', 'propose'], context, null, null, runners);
      assert.deepEqual(gh.recorded().map(e => e.reason ?? e.kind).sort(), ['approved', 'proposed']);
    });
  });
});
