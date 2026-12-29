import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPhases, parsePhases, validateRepoFormat, getPipelineState, reportDeployable, dropReportHash } from './index.js';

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
});

describe('a provider that fails its start-up probe', () => {
  // Every request fails, the probe included, and is named on stderr.
  const stub = 'data:text/javascript,globalThis.fetch = async (url, opts) => { console.error(`FETCH ${opts?.method || "GET"} ${url}`); return new Response("no credit", { status: 402 }); };';

  it('runs what it can, leaves the MONITOR cursor alone and exits 1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'butler-probe-'));
    try {
      const output = join(dir, 'output');
      const run = spawnSync(process.execPath, ['--import', stub, fileURLToPath(new URL('./index.js', import.meta.url))], {
        encoding: 'utf8',
        env: {
          GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'acme/widget', GEMINI_API_KEY: 'k', GITHUB_OUTPUT: output,
          INPUT_PHASE: 'assess,update,governance,monitor', INPUT_CONFIG_PATH: 'no-such-config.yml',
        },
      });
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /Provider validation failed: .*402/);
      assert.match(run.stderr, /Model work is skipped in: assess, update, monitor\./);
      assert.match(run.stderr, /Phase: GOVERNANCE COMPLETE/);
      // The phase list is left as asked, since runObserve reads it to decide
      // whether to write the baseline. MONITOR runs and writes nothing.
      assert.match(run.stderr, /Phase: MONITOR COMPLETE/);
      assert.doesNotMatch(run.stderr, /FETCH (POST|PUT|PATCH) \S*api\.github\.com/);
      assert.match(readFileSync(output, 'utf8'), /^report_ok=false$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('calls a report deployable only when REPORT ran and no phase failed', () => {
    const ok = phase => ({ phase, status: 'ok' });
    assert.equal(reportDeployable([ok('assess'), ok('report')]), true);
    assert.equal(reportDeployable([ok('governance')]), false);
    assert.equal(reportDeployable([ok('governance'), { phase: 'report', status: 'failed' }]), false);
    assert.equal(reportDeployable([{ phase: 'governance', status: 'failed' }, ok('report')]), false);
  });

  // The entry point with every request failing, as above.
  function runEntry(env) {
    return spawnSync(process.execPath, ['--import', stub, fileURLToPath(new URL('./index.js', import.meta.url))], {
      encoding: 'utf8',
      env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'acme/widget', INPUT_CONFIG_PATH: 'no-such-config.yml', ...env },
    });
  }

  it('does not probe a provider that no requested phase uses', () => {
    const run = runEntry({ GEMINI_API_KEY: 'k', CLAUDE_API_KEY: 'k', INPUT_PHASE: 'monitor' });
    assert.doesNotMatch(run.stderr, /generativelanguage|Provider validation failed/);
    assert.equal(run.status, 0, run.stderr);
  });

  it('writes over the report hash after a run whose REPORT failed', () => {
    const run = runEntry({ INPUT_PHASE: 'report' });
    // The store's first write on a branch it cannot read.
    assert.match(run.stderr, /Phase: REPORT FAILED[\s\S]*FETCH POST \S*\/git\/blobs/);
  });

  it('forgets the report hash only for a report not worth keeping', async () => {
    const written = [];
    const store = { writeHash: async (hash) => { written.push(hash); } };
    const ok = phase => ({ phase, status: 'ok' });
    await dropReportHash(store, [ok('assess'), ok('report')], false);
    await dropReportHash(store, [{ phase: 'governance', status: 'failed' }], true);
    assert.deepEqual(written, []);
    await dropReportHash(store, [ok('assess'), ok('report')], true);
    await dropReportHash(store, [ok('report'), { phase: 'monitor', status: 'failed' }], false);
    assert.deepEqual(written, ['incomplete:', 'incomplete:']);
  });

  it('does not stop the daily workflow deploying a finished report', () => {
    const workflow = readFileSync(new URL('../.github/workflows/self-test.yml', import.meta.url), 'utf8');
    const conditions = workflow.split('\n').filter(l => /^\s+if: .*(has-reports|steps\.butler)/.test(l));
    assert.equal(conditions.length, 3);
    for (const line of conditions) assert.match(line, /!cancelled\(\)/);
    // A failed upload leaves no artifact for the deploy job.
    assert.match(workflow, /has-reports: \$\{\{ steps\.upload\.outcome == 'success' \}\}/);
    assert.match(workflow, /id: upload\n/);
    assert.match(workflow, /REPORT_OK: \$\{\{ steps\.butler\.outputs\.report_ok \}\}/);
    assert.match(workflow, /if \[\[ "\$\{REPORT_OK\}" == "true" \]\] && \[ -f reports\/index\.html \]/);
  });
});
