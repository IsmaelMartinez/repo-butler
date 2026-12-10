// Guards on the workflow files themselves: every GitHub App token is minted
// with named permissions, the pipeline's token cannot write settings or
// workflow files, and a bump of an action that runs beside that token is not
// auto-merged. These are properties of YAML, not of src/, so nothing else
// would notice them regress.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_DIR = join(ROOT, '.github', 'workflows');
const read = (...p) => readFileSync(join(ROOT, ...p), 'utf8');

// The workflows are plain two-space YAML, so jobs and steps are read by
// indentation rather than with a YAML parser (the project has no dependencies).
function jobsOf(text) {
  const lines = text.split('\n');
  const start = lines.findIndex(l => l === 'jobs:');
  const jobs = [];
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (header) jobs.push({ name: header[1], lines: [] });
    else if (jobs.length > 0) jobs[jobs.length - 1].lines.push(line);
  }
  return jobs;
}

function stepsOf(job) {
  const steps = [];
  for (const line of job.lines) {
    if (/^ {6}- /.test(line)) steps.push([]);
    if (steps.length > 0) steps[steps.length - 1].push(line);
  }
  return steps.map(s => {
    const uses = s.map(l => l.match(/^\s*(?:- )?uses:\s*([^@\s]+)@/)).find(Boolean)?.[1] ?? null;
    const withs = {};
    for (const l of s) {
      const kv = l.match(/^ {10}([A-Za-z0-9_-]+):\s*(.*)$/);
      if (kv) withs[kv[1]] = kv[2].trim();
    }
    return { uses, with: withs };
  });
}

const TOKEN_ACTION = 'actions/create-github-app-token';
const workflows = readdirSync(WORKFLOW_DIR).filter(f => f.endsWith('.yml')).sort()
  .map(file => ({ file, jobs: jobsOf(read('.github', 'workflows', file)).map(j => ({ name: j.name, steps: stepsOf(j) })) }));
const tokenJobs = workflows.flatMap(w => w.jobs
  .filter(j => j.steps.some(s => s.uses === TOKEN_ACTION))
  .map(j => ({ file: w.file, job: j.name, steps: j.steps, token: j.steps.find(s => s.uses === TOKEN_ACTION).with })));
const permissionsOf = token => Object.fromEntries(
  Object.entries(token).filter(([k]) => k.startsWith('permission-')).map(([k, v]) => [k.slice('permission-'.length), v]));

describe('GitHub App tokens are minted with named permissions', () => {
  it('finds the token-minting jobs (the reader works)', () => {
    assert.deepEqual(tokenJobs.map(t => t.file).sort(),
      ['apply-scheduled.yml', 'apply.yml', 'monitor.yml', 'onboard.yml', 'self-test.yml', 'weekly-ideate.yml']);
  });

  it('never mints a token carrying everything the App holds', () => {
    for (const t of tokenJobs) {
      const perms = permissionsOf(t.token);
      assert.ok(Object.keys(perms).length > 0, `${t.file}: the token step names no permission-* input`);
      for (const [name, level] of Object.entries(perms)) {
        assert.match(level, /^(read|write)$/, `${t.file}: permission-${name} is "${level}"`);
      }
    }
  });

  it('gives the pipeline, the monitor and onboarding no way to write settings or workflow files', () => {
    for (const t of tokenJobs.filter(t => !t.file.startsWith('apply'))) {
      const perms = permissionsOf(t.token);
      assert.equal(perms.workflows, undefined, `${t.file}: must not request workflows`);
      assert.notEqual(perms.administration, 'write', `${t.file}: must not request administration: write`);
    }
  });

  it('keeps the settings and workflow writes to the apply workflows', () => {
    for (const t of tokenJobs.filter(t => t.file.startsWith('apply'))) {
      const perms = permissionsOf(t.token);
      assert.equal(perms.administration, 'write', t.file);
      assert.equal(perms.workflows, 'write', t.file);
      assert.equal(perms.contents, 'write', t.file);
      assert.equal(perms['pull-requests'], 'write', t.file);
    }
  });

  it('gives the pipeline what its phases write and read', () => {
    for (const file of ['self-test.yml', 'weekly-ideate.yml']) {
      const perms = permissionsOf(tokenJobs.find(t => t.file === file).token);
      assert.deepEqual(perms, {
        contents: 'write', 'pull-requests': 'write', issues: 'write', administration: 'read',
        'security-events': 'read', 'vulnerability-alerts': 'read', 'secret-scanning-alerts': 'read',
      }, file);
    }
  });

  it('passes the App slug to the apply phase, which needs it to verify a PR author before merging', () => {
    for (const file of ['apply.yml', 'apply-scheduled.yml']) {
      assert.match(read('.github', 'workflows', file), /INPUT_APP_SLUG: \$\{\{ steps\.app-token\.outputs\.app-slug \}\}/, file);
    }
  });
});

describe('Dependabot bumps of actions that run beside the App token', () => {
  const dependabot = read('.github', 'dependabot.yml');
  const autoMerge = read('.github', 'workflows', 'dependabot-auto-merge.yml');
  const held = (autoMerge.match(/held='([^']+)'/)?.[1] ?? '').split(/\s+/).filter(Boolean);
  const excluded = [...dependabot.matchAll(/^ {10}- "([^"]+)"$/gm)].map(m => m[1])
    .filter(n => n.includes('/'));

  it('are held back from auto-merge: every action in a token-minting job is on the list', () => {
    const beside = new Set(tokenJobs.flatMap(t => t.steps.map(s => s.uses).filter(Boolean)));
    assert.ok(beside.has(TOKEN_ACTION));
    for (const action of beside) {
      assert.ok(held.includes(action), `${action} runs in a job that holds the App token but is not held from auto-merge`);
    }
  });

  it('are kept out of the grouped PR by the same list', () => {
    assert.deepEqual([...excluded].sort(), [...held].sort());
  });

  it('auto-merge is an allow-list of minor and patch, not "anything but major"', () => {
    assert.ok(!autoMerge.includes("!= 'version-update:semver-major'"));
    assert.match(autoMerge, /update-type == 'version-update:semver-minor'/);
    assert.match(autoMerge, /update-type == 'version-update:semver-patch'/);
  });

  it('waits out a cooldown of at least a week', () => {
    const days = Number(dependabot.match(/cooldown:\s*\n\s+default-days:\s*(\d+)/)?.[1]);
    assert.ok(days >= 7, `cooldown default-days is ${days}`);
  });
});
