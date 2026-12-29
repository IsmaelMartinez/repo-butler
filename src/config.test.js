import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadConfigSync, parseStandardsConfig } from './config.js';

async function withTempYaml(content, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'config-test-'));
  const path = join(dir, 'roadmap.yml');
  await writeFile(path, content);
  try { return await fn(path); } finally { await rm(dir, { recursive: true, force: true }); }
}

describe('parseStandardsConfig', () => {
  it('returns empty array for empty config', () => {
    assert.deepEqual(parseStandardsConfig({}), []);
    assert.deepEqual(parseStandardsConfig({ standards: {} }), []);
  });

  it('parses universal standards', () => {
    const config = { standards: { 'issue-form-templates': 'universal', 'license': 'universal' } };
    const result = parseStandardsConfig(config);
    assert.equal(result.length, 2);
    assert.deepEqual(result[0], { tool: 'issue-form-templates', scope: { type: 'universal' }, exclude: [] });
    assert.deepEqual(result[1], { tool: 'license', scope: { type: 'universal' }, exclude: [] });
  });

  it('parses the dependabot-auto-merge universal standard', () => {
    const config = { standards: { 'dependabot-auto-merge': 'universal' } };
    const result = parseStandardsConfig(config);
    assert.equal(result.length, 1);
    assert.deepEqual(result[0], { tool: 'dependabot-auto-merge', scope: { type: 'universal' }, exclude: [] });
  });

  it('parses the codeowners and security-md universal standards', () => {
    const config = { standards: { 'codeowners': 'universal', 'security-md': 'universal' } };
    const result = parseStandardsConfig(config);
    assert.deepEqual(result, [
      { tool: 'codeowners', scope: { type: 'universal' }, exclude: [] },
      { tool: 'security-md', scope: { type: 'universal' }, exclude: [] },
    ]);
  });

  it('parses ecosystem-scoped standards', () => {
    const config = { standards: { 'renovate-npm': 'javascript', 'golangci-lint': 'go' } };
    const result = parseStandardsConfig(config);
    assert.equal(result.length, 2);
    assert.deepEqual(result[0].scope, { type: 'ecosystem', language: 'javascript' });
    assert.deepEqual(result[1].scope, { type: 'ecosystem', language: 'go' });
  });

  it('parses comma-separated exclusions', () => {
    const config = {
      standards: { 'coderabbit': 'universal' },
      'standards-exclude': { 'coderabbit': 'archived-repo,experimental-fork' },
    };
    const result = parseStandardsConfig(config);
    assert.deepEqual(result[0].exclude, ['archived-repo', 'experimental-fork']);
  });

  it('handles missing standards-exclude gracefully', () => {
    const config = { standards: { 'license': 'universal' } };
    const result = parseStandardsConfig(config);
    assert.deepEqual(result[0].exclude, []);
  });

  it('handles null config', () => {
    assert.deepEqual(parseStandardsConfig(null), []);
  });

  it('handles mixed universal and ecosystem standards', () => {
    const config = {
      standards: {
        'issue-form-templates': 'universal',
        'renovate-npm': 'javascript',
        'license': 'universal',
      },
    };
    const result = parseStandardsConfig(config);
    assert.equal(result.length, 3);
    assert.equal(result[0].scope.type, 'universal');
    assert.equal(result[1].scope.type, 'ecosystem');
    assert.equal(result[2].scope.type, 'universal');
  });
});

describe('loadConfig', () => {
  it('returns defaults with standards when file does not exist', async () => {
    const config = await loadConfig('/nonexistent/path.yml');
    assert.deepEqual(config.standards, {});
    assert.deepEqual(config['standards-exclude'], {});
  });

  it('a config loaded with no file cannot mutate DEFAULTS', async () => {
    // loadConfig/loadConfigSync hand back DEFAULTS itself when the file is
    // missing, so a caller (or a test) writing into it would change the
    // defaults every later load sees in the same process.
    const config = await loadConfig('/nonexistent/path.yml');
    const sync = loadConfigSync('/nonexistent/path.yml');
    assert.throws(() => { config.limits.apply_enabled = false; }, TypeError);
    assert.throws(() => { sync['apply-automerge']['dependabot-actions'] = true; }, TypeError);
    assert.equal((await loadConfig('/nonexistent/path.yml')).limits.apply_enabled, true);
  });

  it('merging a file over DEFAULTS copies rather than mutates', async () => {
    await withTempYaml('limits:\n  max_issues_per_run: 7\napply-automerge:\n  codeowners: true\n', async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.limits.max_issues_per_run, 7);
      assert.equal(config['apply-automerge'].codeowners, true);
    });
    const fresh = await loadConfig('/nonexistent/path.yml');
    assert.equal(fresh.limits.max_issues_per_run, 3);
    assert.deepEqual(fresh['apply-automerge'], {});
  });

  it('defaults release_exempt to empty string', async () => {
    const config = await loadConfig('/nonexistent/path/roadmap.yml');
    assert.equal(config.release_exempt, '');
  });

  it('parses nested standards block from YAML', async () => {
    const yaml = `repository: owner/repo

standards:
  license: universal
  code-scanning: universal
  renovate-npm: javascript
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.standards['license'], 'universal');
      assert.equal(config.standards['code-scanning'], 'universal');
      assert.equal(config.standards['renovate-npm'], 'javascript');
    });
  });

  it('loads a block scalar instead of discarding it', async () => {
    // The parser matched `context: |` as a key with the value "|" and mapped
    // that to an empty string, so the indented body was dropped and every
    // IDEATE and UPDATE prompt was built with no project context — since the
    // initial scaffold, while the README documented the field as working.
    const yaml = `repository: owner/repo

context: |
  Repo Butler plans its own roadmap.
  It eats its own dog food.

limits:
  max_ideas: 3
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.context, 'Repo Butler plans its own roadmap.\nIt eats its own dog food.\n');
      // The key after the block must still parse — the block must not swallow it.
      assert.equal(config.limits.max_ideas, 3);
      assert.equal(config.repository, 'owner/repo');
    });
  });

  it('keeps blank lines inside a block and strips the trailing ones', async () => {
    const yaml = `context: |
  First paragraph.

  Second paragraph.


next_key: value
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.context, 'First paragraph.\n\nSecond paragraph.\n');
      assert.equal(config.next_key, 'value');
    });
  });

  it('honours the strip chomping indicator', async () => {
    const yaml = `context: |-
  No trailing newline.
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.context, 'No trailing newline.');
    });
  });

  // Prose inside a block must never become configuration. The fixture opens a
  // `standards:` section first so `currentSection` is live — without that the
  // leak path (`result[currentSection][key] = …`) is unreachable and the
  // assertion passes whether or not the body is consumed.
  for (const [label, marker] of [
    ['plain', '|'],
    ['with a trailing comment', '| # why this exists'],
    ['folded', '>'],
    ['folded with chomping', '>-'],
  ]) {
    it(`does not leak block prose into config (${label})`, async () => {
      const yaml = `standards:
  license: universal

context: ${marker}
  Note: this is prose, not a key.
  secret-scanning: universal

repository: owner/repo
`;
      await withTempYaml(yaml, async (path) => {
        const config = await loadConfig(path);
        assert.deepEqual(config.standards, { license: 'universal' },
          'a prose line must not enable a governance standard');
        assert.ok(config.context.includes('Note: this is prose'), 'the body must load');
        assert.equal(config.repository, 'owner/repo');
      });
    });
  }

  it('folds a > block onto one line but keeps paragraph breaks', async () => {
    const yaml = `context: >
  First line
  second line.

  New paragraph.
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.context, 'First line second line.\n\nNew paragraph.\n');
    });
  });

  it('loads a block scalar nested inside a section', async () => {
    const yaml = `limits:
  max_ideas: 3
  note: |
    Nested prose.
    More of it.

repository: owner/repo
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.limits.note, 'Nested prose.\nMore of it.\n');
      assert.equal(config.limits.max_ideas, 3);
      assert.equal(config.repository, 'owner/repo');
    });
  });

  it('keeps a top-level block from stranding the section that follows it', async () => {
    // Both indent-0 forms must treat the current section the same way,
    // otherwise where a stray indented line lands depends on which kind of
    // key preceded it.
    const yaml = `standards:
  license: universal

context: |
  Prose.

limits:
  max_ideas: 4
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.deepEqual(config.standards, { license: 'universal' });
      assert.equal(config.limits.max_ideas, 4);
    });
  });

  it('strips carriage returns from a CRLF block body', async () => {
    const yaml = 'context: |\r\n  Hello\r\n  World\r\n\r\nrepository: owner/repo\r\n';
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.context, 'Hello\nWorld\n');
      assert.equal(config.repository, 'owner/repo');
    });
  });

  it('honours the keep chomping indicator', async () => {
    const yaml = 'context: |+\n  Hi\n\n\nrepository: o/r\n';
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.context, 'Hi\n\n\n');
    });
  });

  it('caps a runaway context so it cannot blow the prompt budget', async () => {
    const yaml = `context: |\n${'  filler line of project context\n'.repeat(400)}`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.ok(config.context.length <= 2000, `context was ${config.context.length} chars`);
    });
  });

  it('loads the real roadmap.yml context, not an empty string', async () => {
    // Guards the actual defect: this repo's own config carries a context block.
    // fileURLToPath, not .pathname — the latter percent-encodes, so a checkout
    // under a directory with a space would silently fall back to DEFAULTS and
    // fail here as "context missing" rather than "path wrong".
    const config = await loadConfig(fileURLToPath(new URL('../.github/roadmap.yml', import.meta.url)));
    assert.ok(config.context.length > 50, 'the committed context block must reach the prompts');
  });

  it('ignores prototype-polluting keys in YAML', async () => {
    const yaml = `repository: owner/repo

__proto__:
  polluted: true

constructor:
  polluted: true
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal({}.polluted, undefined);
      assert.equal(config.polluted, undefined);
      assert.equal(Object.getPrototypeOf(config), Object.prototype);
    });
  });

  it('parses apply-cap block as tool -> integer caps', async () => {
    const yaml = `repository: owner/repo

apply-cap:
  code-scanning: 10
  dependabot-actions: 3
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config['apply-cap']['code-scanning'], 10);
      assert.equal(config['apply-cap']['dependabot-actions'], 3);
      assert.equal(typeof config['apply-cap']['code-scanning'], 'number');
    });
  });

  it('parses apply-schedule block as tool -> boolean allow-list', async () => {
    const yaml = `repository: owner/repo

apply-schedule:
  code-scanning: true
  dependabot-rebase: true
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config['apply-schedule']['code-scanning'], true);
      assert.equal(config['apply-schedule']['dependabot-rebase'], true);
      assert.equal(typeof config['apply-schedule']['code-scanning'], 'boolean');
    });
  });

  it('defaults apply-schedule to an empty object (scheduled path default-closed)', async () => {
    const config = await loadConfig('/nonexistent/path/roadmap.yml');
    assert.deepEqual(config['apply-schedule'], {});
  });

  it('defaults propose-targets and propose-classes to empty objects (cross-repo PROPOSE default-closed)', async () => {
    const config = await loadConfig('/nonexistent/path/roadmap.yml');
    assert.deepEqual(config['propose-targets'], {});
    assert.deepEqual(config['propose-classes'], {});
  });

  it('defaults max_issues_per_target to 1 (per-target cap kept low)', async () => {
    const config = await loadConfig('/nonexistent/path/roadmap.yml');
    assert.equal(config.limits.max_issues_per_target, 1);
  });

  it('parses propose-targets / propose-classes blocks as key-presence allow-lists', async () => {
    const yaml = `repository: owner/repo

propose-targets:
  teams-for-linux: true

propose-classes:
  policy-drift: true
  tier-uplift: true
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config['propose-targets']['teams-for-linux'], true);
      assert.equal(config['propose-classes']['policy-drift'], true);
      assert.equal(config['propose-classes']['tier-uplift'], true);
    });
  });

  it('parses nested observe block from YAML', async () => {
    const yaml = `repository: owner/repo

observe:
  issues_closed_days: 42
  prs_merged_days: 7
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.observe.issues_closed_days, 42);
      assert.equal(config.observe.prs_merged_days, 7);
      // releases_count retained from defaults
      assert.equal(config.observe.releases_count, 10);
    });
  });

  it('drops a comment after a value, and keeps a # that is not one', async () => {
    const yaml = `standards: # section comment
  license: universal # all repos
release_exempt: sound3fy # by design
limits:
  apply_enabled: true # master switch
  max_issues_per_run: 5\t# tab before the hash
owner-move:
  stale_label: 'stale #1' # quoted, then a comment
  ignore_actors: "a \\" #b" # escaped quote
factory-workers:
  one: '#123'
  two: "say # this"
  three: https://example.com/page#part
  four: it's#fine # gone
  five: 'it''s # kept'
  six:#abc
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.deepEqual(config.standards, { license: 'universal' });
      assert.equal(config.release_exempt, 'sound3fy');
      assert.equal(config.limits.apply_enabled, true);
      assert.equal(config.limits.max_issues_per_run, 5);
      assert.equal(config['owner-move'].stale_label, 'stale #1');
      assert.equal(config['owner-move'].ignore_actors, 'a \\" #b');
      assert.deepEqual(config['factory-workers'], {
        one: '#123',
        two: 'say # this',
        three: 'https://example.com/page#part',
        four: "it's#fine",
        five: "it''s # kept",
        six: '#abc',
      });
    });
  });

  it('parses a map nested inside a section, such as limits.labels', async () => {
    const yaml = `limits:
  labels: # names
    proposal: my-label
  max_issues_per_run: 2
owner-move:
  ignore_actors:
  grace_days: 4
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.limits.labels.proposal, 'my-label');
      assert.equal(config.limits.labels.agent, 'agent-generated');
      assert.equal(config.limits.proposal, undefined);
      assert.equal(config.limits.max_issues_per_run, 2);
      assert.equal(config['owner-move'].ignore_actors, '');
      assert.equal(config['owner-move'].grace_days, 4);
    });
  });

  it('keeps the children of a forbidden key out of the enclosing map', async () => {
    const yaml = `standards:
  license: universal
  __proto__:
    polluted: universal
constructor:
  secret-scanning: universal
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.deepEqual(config.standards, { license: 'universal' });
      assert.equal({}.polluted, undefined);
    });
  });

  it('skips comments inside nested blocks', async () => {
    const yaml = `standards:
  # leading comment
  license: universal
  # trailing comment
  code-scanning: universal
`;
    await withTempYaml(yaml, async (path) => {
      const config = await loadConfig(path);
      assert.equal(config.standards['license'], 'universal');
      assert.equal(config.standards['code-scanning'], 'universal');
    });
  });
});

// loadConfigSync exists solely so the MCP server (whose callTool dispatch is
// synchronous) can apply the same release_exempt list as every async caller.
describe('loadConfigSync', () => {
  it('parses release_exempt identically to the async loader', async () => {
    const yaml = 'release_exempt: sound3fy,generator-atlassian-compass-event-catalog\n';
    await withTempYaml(yaml, async (path) => {
      const sync = loadConfigSync(path);
      const async_ = await loadConfig(path);
      assert.equal(sync.release_exempt, 'sound3fy,generator-atlassian-compass-event-catalog');
      assert.deepEqual(sync, async_, 'sync and async loaders must not drift');
    });
  });

  it('falls back to defaults for a missing config instead of throwing', () => {
    const config = loadConfigSync(join(tmpdir(), 'definitely-absent-roadmap.yml'));
    assert.equal(config.release_exempt, '');
    assert.equal(config.limits.apply_enabled, true);
    assert.equal(config.limits.propose_live, false);
  });

  it('falls back to defaults when the path is a directory (unreadable)', () => {
    const config = loadConfigSync(tmpdir());
    assert.equal(config.release_exempt, '');
  });

  // Both fallback branches, not just the missing-path one: the throwing branch
  // is where a diagnostic log is most likely to get added later, and on stdout
  // that would corrupt mcp.js's JSON-RPC frames rather than merely being noisy.
  it('writes nothing to stdout on either fallback — mcp.js speaks JSON-RPC there', () => {
    const original = process.stdout.write;
    let captured = '';
    process.stdout.write = (chunk) => { captured += chunk.toString(); return true; };
    try {
      loadConfigSync(join(tmpdir(), 'definitely-absent-roadmap.yml'));
      loadConfigSync(tmpdir());
    } finally {
      process.stdout.write = original;
    }
    assert.equal(captured, '', 'a stray log here would corrupt the MCP protocol stream');
  });
});

describe('a line the parser cannot place', () => {
  const off = 'apply_enabled: false';
  // Every case asks for both lanes open somewhere, or hides a switch.
  const on = 'limits:\n  apply_enabled: true\n  propose_live: true\n';
  const unplaced = {
    'a line dedented out of its section': `limits:\nmax_issues_per_run: 3\n  ${off}\n`,
    'a wholly indented file': `  limits:\n    ${off}\n`,
    'a dedent to between two levels': `${on}  labels:\n    proposal: x\n   ${off}\n`,
    'a sibling shallower than the first child': `limits:\n    max_issues_per_run: 3\n  ${off}\n`,
    'a key under a scalar': `${on}  max_issues_per_run: 3\n    ${off}\n`,
    'a key under a top-level scalar': `${on}release_exempt: x\n  ${off}\n`,
    'a key dedented out of a block scalar': `${on}  note: |\n      text\n   ${off}\n`,
    'a tab indent': `${on}\t${off}\n`,
    'a tab after spaces': `${on}  \t${off}\n`,
    'a list where a map is expected': `${on}  - ${off}\n`,
    'a list level with its key': `${on}standards:\n- license\n`,
    'a quoted key': `${on}  "${'apply_enabled'}": false\n`,
    'a space before the colon': `${on}  apply_enabled : false\n`,
    'a multi-line flow map': `${on}standards: {\n  }\n`,
    'a continuation line': `${on}context: one\n  two\n`,
    'a repeated key': `${on}  ${off}\n  apply_enabled: true\n`,
    'a repeated section': `limits:\n  ${off}\n${on}`,
    'a later document marker': `${on}---\n`,
  };
  const notAMap = {
    'a flow map for limits': `limits: {${off}}\n`,
    'a scalar for limits': 'limits: off\n',
    'a block scalar for limits': `limits: |\n  ${off}\n`,
  };
  const load = async (path) => {
    const errors = [];
    const original = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try { return { config: await loadConfig(path), errors }; } finally { console.error = original; }
  };
  for (const [cases, warning] of [[unplaced, /line \d+ could not be placed/], [notAMap, /limits is not a map/]]) {
    for (const [name, yaml] of Object.entries(cases)) {
      it(`closes both lanes and warns once for ${name}`, async () => {
        await withTempYaml(yaml, async (path) => {
          const { config, errors } = await load(path);
          assert.equal(config.limits.apply_enabled, false);
          assert.equal(config.limits.propose_live, false);
          assert.equal(config.limits.labels.agent, 'agent-generated');
          assert.equal(errors.length, 1);
          assert.match(errors[0], warning);
          assert.equal(loadConfigSync(path).limits.apply_enabled, false);
          assert.equal(loadConfigSync(path).limits.propose_live, false);
        });
      });
    }
  }

  it('does not read the body of an unplaced block scalar as keys', async () => {
    const yaml = 'standards:\n    license: universal\n  note: |\n    secret-scanning: universal\n';
    await withTempYaml(yaml, async (path) => {
      const { config } = await load(path);
      assert.deepEqual(config.standards, { license: 'universal' });
    });
  });

  it('leaves well-formed files open', async () => {
    const yaml = '\uFEFF--- # start\r\n# c\r\nlimits:\r\n    propose_live: true\r\n\t# tabbed comment\r\n\t\r\n    labels:\r\n     proposal: x\r\nstandards:\r\n  license: universal\r\n';
    for (const text of [yaml, await readFile(new URL('../.github/roadmap.yml', import.meta.url), 'utf-8')]) {
      await withTempYaml(text, async (path) => {
        const { config, errors } = await load(path);
        assert.deepEqual(errors, []);
        assert.equal(config.limits.apply_enabled, true);
      });
    }
  });
});

// #423 renamed limits.require_approval to apply_enabled / propose_live. A config
// that still carries the old key must not be silently ignored: DEFAULTS would
// fill apply_enabled: true, so a documented `require_approval: false` kill
// switch would re-enable apply after the upgrade. Both lanes close instead.
describe('legacy limits.require_approval (#423)', () => {
  const quietErrors = async (fn) => {
    const errors = [];
    const original = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try { return { result: await fn(), errors }; } finally { console.error = original; }
  };

  for (const legacy of ['false', 'true']) {
    it(`require_approval: ${legacy} closes both lanes and logs the rename once`, async () => {
      await withTempYaml(`limits:\n  require_approval: ${legacy}\n`, async (path) => {
        const { result: config, errors } = await quietErrors(() => loadConfig(path));
        assert.equal(config.limits.apply_enabled, false);
        assert.equal(config.limits.propose_live, false);
        assert.equal(errors.length, 1);
        assert.match(errors[0], /require_approval.*renamed.*apply_enabled.*propose_live.*#423/);
      });
    });
  }

  it('overrides an apply_enabled / propose_live written beside the legacy key', async () => {
    await withTempYaml('limits:\n  require_approval: false\n  apply_enabled: true\n  propose_live: true\n', async (path) => {
      const { result: config } = await quietErrors(() => loadConfig(path));
      assert.equal(config.limits.apply_enabled, false);
      assert.equal(config.limits.propose_live, false);
    });
  });

  it('closes both lanes on the sync loader too, without writing to stdout', async () => {
    await withTempYaml('limits:\n  require_approval: false\n', async (path) => {
      const original = process.stdout.write;
      let captured = '';
      process.stdout.write = (chunk) => { captured += chunk.toString(); return true; };
      let config;
      try { config = loadConfigSync(path); } finally { process.stdout.write = original; }
      assert.equal(config.limits.apply_enabled, false);
      assert.equal(config.limits.propose_live, false);
      assert.equal(captured, '');
    });
  });

  it('leaves a config without the legacy key untouched and silent', async () => {
    await withTempYaml('limits:\n  max_issues_per_run: 2\n', async (path) => {
      const { result: config, errors } = await quietErrors(() => loadConfig(path));
      assert.equal(config.limits.apply_enabled, true);
      assert.equal(config.limits.propose_live, false);
      assert.equal(errors.length, 0);
    });
  });
});
