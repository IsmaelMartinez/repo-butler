import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateFindings, generateTemplate, applyGovernanceFindings, capPerTool, selectNudgeTargets, nudgeStaleDependabotPRs, isDeterministicFailure, isScheduleAllowed, selectCopilotReviewTargets, buildCopilotReviewRuleset, applyCopilotReviewRulesets, findButlerCopilotRuleset, removeCopilotReviewRuleset, COPILOT_RULESET_NAME, selectDependabotSecurityTargets, applyDependabotSecurityUpdates, removeDependabotSecurityUpdates, disableDependabotSecurityUpdates, isAutoMergeAllowed, autoMergeGovernancePRs, appBotLogin, isOpenedByApp, APPLY_PR_MARKER, isRecentlyDeclined, APPLY_DECLINE_COOLDOWN_DAYS, applyEnabledGate, positiveCap } from './apply.js';

describe('isRecentlyDeclined', () => {
  const now = Date.parse('2026-08-13T00:00:00Z');
  const daysAgo = d => new Date(now - d * 24 * 60 * 60 * 1000).toISOString();

  it('treats a recent closed-unmerged PR as a decline', () => {
    assert.equal(isRecentlyDeclined({ state: 'closed', merged_at: null, closed_at: daysAgo(1) }, now), true);
    assert.equal(isRecentlyDeclined({ state: 'closed', merged_at: null, closed_at: daysAgo(APPLY_DECLINE_COOLDOWN_DAYS - 1) }, now), true);
  });

  it('does not suppress once the cooldown has elapsed', () => {
    assert.equal(isRecentlyDeclined({ state: 'closed', merged_at: null, closed_at: daysAgo(APPLY_DECLINE_COOLDOWN_DAYS + 1) }, now), false);
  });

  it('never suppresses on a merged PR — the work landed, a recurrence should re-apply', () => {
    assert.equal(isRecentlyDeclined({ state: 'closed', merged_at: daysAgo(1), closed_at: daysAgo(1) }, now), false);
  });

  it('never suppresses on an open PR — that is the other guard\'s job', () => {
    assert.equal(isRecentlyDeclined({ state: 'open', merged_at: null, closed_at: null }, now), false);
  });

  it('does not let a broken closed_at mute the standard forever', () => {
    assert.equal(isRecentlyDeclined({ state: 'closed', merged_at: null, closed_at: undefined }, now), false);
    assert.equal(isRecentlyDeclined({ state: 'closed', merged_at: null, closed_at: 'not-a-date' }, now), false);
  });

  it('does not treat a future closed_at as a decline', () => {
    // The window is `now - closedAt <= cooldown`, which a NEGATIVE age satisfies
    // just as well as a recent one — so a skewed clock would mute the standard
    // for the full cooldown, and a far-future timestamp until the date passed.
    assert.equal(isRecentlyDeclined({ state: 'closed', merged_at: null, closed_at: daysAgo(-1) }, now), false);
    assert.equal(isRecentlyDeclined({ state: 'closed', merged_at: null, closed_at: daysAgo(-9999) }, now), false);
  });

  it('measures the window against a caller-supplied cooldown', () => {
    const pr = { state: 'closed', merged_at: null, closed_at: daysAgo(10) };
    assert.equal(isRecentlyDeclined(pr, now, 5), false);
    assert.equal(isRecentlyDeclined(pr, now, 15), true);
  });
});

describe('validateFindings', () => {
  it('filters to standards-gap findings with tool and nonCompliant', () => {
    const input = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a'] },
      { type: 'policy-drift', tool: 'x', nonCompliant: ['repo-b'] },
      { type: 'standards-gap', nonCompliant: ['repo-c'] }, // missing tool
      { type: 'standards-gap', tool: 'dependabot-actions' }, // missing nonCompliant
      null,
      'string',
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-d'] },
    ];
    const result = validateFindings(input);
    assert.equal(result.length, 2);
    assert.equal(result[0].tool, 'code-scanning');
    assert.equal(result[1].tool, 'dependabot-actions');
  });

  it('returns empty array for non-array input', () => {
    assert.deepEqual(validateFindings(null), []);
    assert.deepEqual(validateFindings('hello'), []);
    assert.deepEqual(validateFindings({}), []);
  });
});

describe('capPerTool', () => {
  const pairs = (tool, n) => Array.from({ length: n }, (_, i) => ({ repo: `${tool}-${i}`, tool }));

  it('applies the per-tool override when present', () => {
    const kept = capPerTool(pairs('code-scanning', 8), { 'code-scanning': 6 }, 5);
    assert.equal(kept.length, 6);
  });

  it('falls back to the global cap for an unlisted tool', () => {
    const kept = capPerTool(pairs('dependabot-actions', 8), { 'code-scanning': 6 }, 5);
    assert.equal(kept.length, 5);
  });

  it('caps each tool independently and preserves order', () => {
    const mixed = [...pairs('a', 3), ...pairs('b', 3)];
    const kept = capPerTool(mixed, { a: 1, b: 2 }, 5);
    assert.equal(kept.filter(p => p.tool === 'a').length, 1);
    assert.equal(kept.filter(p => p.tool === 'b').length, 2);
    assert.equal(kept[0].repo, 'a-0', 'order preserved');
  });

  it('treats a missing applyCap map as all-global', () => {
    assert.equal(capPerTool(pairs('x', 9), undefined, 4).length, 4);
  });

  it('coerces a stringified numeric cap', () => {
    assert.equal(capPerTool(pairs('code-scanning', 8), { 'code-scanning': '6' }, 5).length, 6);
  });

  it('falls back to the global cap for a malformed cap value', () => {
    assert.equal(capPerTool(pairs('code-scanning', 8), { 'code-scanning': 'invalid' }, 5).length, 5);
    assert.equal(capPerTool(pairs('code-scanning', 8), { 'code-scanning': 0 }, 5).length, 5);
    assert.equal(capPerTool(pairs('code-scanning', 8), { 'code-scanning': -3 }, 5).length, 5);
  });
});

describe('isScheduleAllowed', () => {
  it('promotes a class on boolean true', () => {
    assert.equal(isScheduleAllowed({ 'code-scanning': true }, 'code-scanning'), true);
  });
  it('promotes a class on the string "true" (quoted-YAML tolerance)', () => {
    assert.equal(isScheduleAllowed({ 'code-scanning': 'true' }, 'code-scanning'), true);
  });
  it('does not promote on false, absent, or other truthy values', () => {
    assert.equal(isScheduleAllowed({ 'code-scanning': false }, 'code-scanning'), false);
    assert.equal(isScheduleAllowed({}, 'code-scanning'), false);
    assert.equal(isScheduleAllowed(undefined, 'code-scanning'), false);
    assert.equal(isScheduleAllowed({ 'code-scanning': 1 }, 'code-scanning'), false);
    assert.equal(isScheduleAllowed({ 'code-scanning': 'yes' }, 'code-scanning'), false);
  });
});

describe('generateTemplate', () => {
  it('generates code-scanning template for JavaScript ecosystem', () => {
    const result = generateTemplate('code-scanning', 'JavaScript');
    assert.equal(result.path, '.github/workflows/codeql-analysis.yml');
    assert.ok(result.content.includes('languages: javascript-typescript'));
    assert.match(result.content, /github\/codeql-action\/init@[0-9a-f]{40} # v4\./);
    assert.match(result.content, /github\/codeql-action\/analyze@[0-9a-f]{40} # v4\./);
  });

  it('generates code-scanning template for Go ecosystem', () => {
    const result = generateTemplate('code-scanning', 'Go');
    assert.equal(result.path, '.github/workflows/codeql-analysis.yml');
    assert.ok(result.content.includes('languages: go'));
  });

  // Each ecosystem maps to its own codeql-action language identifier. Rust and
  // Java previously fell through to javascript-typescript, emitting a JS/TS
  // analysis that scanned no matching source on those repos.
  for (const [eco, lang] of [
    ['TypeScript', 'javascript-typescript'],
    ['Python', 'python'],
    ['Rust', 'rust'],
    ['Java', 'java-kotlin'],
  ]) {
    it(`generates code-scanning template with ${lang} for ${eco}`, () => {
      const result = generateTemplate('code-scanning', eco);
      assert.equal(result.path, '.github/workflows/codeql-analysis.yml');
      assert.ok(result.content.includes(`languages: ${lang}`));
    });
  }

  it('generates code-scanning template with the javascript-typescript fallback for an unmapped ecosystem', () => {
    const result = generateTemplate('code-scanning', 'Cobol');
    assert.ok(result.content.includes('languages: javascript-typescript'));
  });

  it('generates dependabot template for JavaScript', () => {
    const result = generateTemplate('dependabot-actions', 'JavaScript');
    assert.equal(result.path, '.github/dependabot.yml');
    assert.ok(result.content.includes('package-ecosystem: "npm"'));
    assert.ok(result.content.includes('package-ecosystem: "github-actions"'));
    assert.ok(result.content.includes('interval: "weekly"'));
  });

  // Without a root listing, each unambiguous ecosystem falls back to its
  // default manager; with a listing, the manager requires its manifest.
  for (const [eco, manager, manifest] of [
    ['JavaScript', 'npm', 'package.json'],
    ['TypeScript', 'npm', 'package.json'],
    ['Go', 'gomod', 'go.mod'],
    ['Python', 'pip', 'pyproject.toml'],
    ['Rust', 'cargo', 'Cargo.toml'],
  ]) {
    it(`maps ${eco} to ${manager} (fallback and manifest-gated)`, () => {
      for (const rootFiles of [null, ['README.md', manifest]]) {
        const result = generateTemplate('dependabot-actions', eco, undefined, rootFiles);
        assert.ok(result.content.includes(`package-ecosystem: "${manager}"`));
        assert.ok(result.content.includes('package-ecosystem: "github-actions"'));
      }
    });
  }

  it('emits github-actions only when the root listing lacks the manifest', () => {
    const result = generateTemplate('dependabot-actions', 'Python', undefined, ['main.py', 'README.md']);
    assert.equal((result.content.match(/package-ecosystem/g) || []).length, 1);
    assert.ok(result.content.includes('package-ecosystem: "github-actions"'));
  });

  it('resolves Java to maven or gradle from the root listing, never by guess', () => {
    const maven = generateTemplate('dependabot-actions', 'Java', undefined, ['pom.xml']);
    assert.ok(maven.content.includes('package-ecosystem: "maven"'));
    const gradle = generateTemplate('dependabot-actions', 'Java', undefined, ['build.gradle.kts']);
    assert.ok(gradle.content.includes('package-ecosystem: "gradle"'));
    // Ambiguous without a listing — auto-merge eligible class, so no guessing.
    const unknown = generateTemplate('dependabot-actions', 'Java');
    assert.equal((unknown.content.match(/package-ecosystem/g) || []).length, 1);
  });

  it('generates dependabot template for bare (no package manager)', () => {
    const result = generateTemplate('dependabot-actions', '');
    assert.ok(result.content.includes('package-ecosystem: "github-actions"'));
    assert.ok(!result.content.includes('package-ecosystem: "npm"'));
    assert.ok(!result.content.includes('package-ecosystem: "gomod"'));
  });

  it('falls back to github-actions only for unknown or prototype-key ecosystems', () => {
    for (const eco of ['COBOL', 'toString', 'constructor', 'hasOwnProperty']) {
      const result = generateTemplate('dependabot-actions', eco);
      assert.equal((result.content.match(/package-ecosystem/g) || []).length, 1,
        `expected github-actions only for eco='${eco}'`);
      assert.ok(result.content.includes('package-ecosystem: "github-actions"'));
    }
  });

  it('generates a generic issue-form template (ecosystem-agnostic)', () => {
    const result = generateTemplate('issue-form-templates', 'JavaScript');
    assert.equal(result.path, '.github/ISSUE_TEMPLATE/bug_report.yml');
    assert.ok(result.content.includes('name: Bug Report'));
    assert.ok(result.content.includes('type: textarea'));
    // Identical regardless of ecosystem — a generic form, not language-keyed.
    assert.equal(generateTemplate('issue-form-templates', 'Go').content, result.content);
  });

  it('generates a dependabot-auto-merge workflow (ecosystem-agnostic, explicit --squash)', () => {
    const result = generateTemplate('dependabot-auto-merge', 'JavaScript');
    assert.equal(result.path, '.github/workflows/dependabot-auto-merge.yml');
    assert.match(result.content, /dependabot\/fetch-metadata@[0-9a-f]{40} # v3\./);
    assert.ok(result.content.includes("version-update:semver-major"));
    // gh pr merge --auto needs an explicit method: it errors ("you must specify a
    // merge method") on repos with more than one merge method enabled (the default).
    assert.ok(result.content.includes('gh pr merge --auto --squash'));
    // Identical regardless of ecosystem — a single generic workflow.
    assert.equal(generateTemplate('dependabot-auto-merge', 'Go').content, result.content);
  });

  it('generates a CODEOWNERS file routing review to the repo owner', () => {
    const result = generateTemplate('codeowners', 'JavaScript', 'IsmaelMartinez');
    assert.equal(result.path, '.github/CODEOWNERS');
    assert.equal(result.content, '* @IsmaelMartinez\n');
    // Owner is derived from the apply target, not hardcoded.
    assert.equal(generateTemplate('codeowners', 'Go', 'someone-else').content, '* @someone-else\n');
  });

  it('throws when generating CODEOWNERS without an owner (cross-repo write guard)', () => {
    assert.throws(() => generateTemplate('codeowners', 'JavaScript'), /requires an owner/);
  });

  it('generates a generic SECURITY.md policy (ecosystem- and owner-agnostic)', () => {
    const result = generateTemplate('security-md', 'JavaScript', 'IsmaelMartinez');
    assert.equal(result.path, '.github/SECURITY.md');
    assert.ok(result.content.includes('# Security Policy'));
    assert.ok(result.content.includes('Report a vulnerability'));
    // Identical regardless of ecosystem or owner — a generic policy.
    assert.equal(generateTemplate('security-md', 'Go', 'someone-else').content, result.content);
  });

  it('generates a scheduled patch-release workflow (ecosystem-agnostic, fail-safe skips)', () => {
    const result = generateTemplate('release-cadence', 'JavaScript', 'IsmaelMartinez');
    assert.equal(result.path, '.github/workflows/release.yml');
    // Cadence gates: scheduled cron plus manual dispatch, 60-day age threshold.
    assert.ok(result.content.includes("cron: '0 6 1,15 * *'"));
    assert.ok(result.content.includes('workflow_dispatch'));
    assert.ok(result.content.includes('-lt 60'));
    // Fail-safe skips: no first release, incomplete API data, nothing to
    // release, non-semver tag.
    assert.ok(result.content.includes('first release stays a human decision'));
    assert.ok(result.content.includes('Incomplete release data'));
    assert.ok(result.content.includes('nothing to release'));
    assert.ok(result.content.includes('not plain semver'));
    // One combined API call for tag + published_at (review feedback: halves the
    // rate-limit cost and lets the incomplete-data guard above actually fire).
    assert.ok(result.content.includes("--jq '[.tag_name, .published_at] | join(\",\")'"));
    assert.equal((result.content.match(/gh api/g) || []).length, 1);
    // Patch bump forces base 10 so a leading-zero patch (v1.2.08) can't be
    // parsed as octal and crash the arithmetic (review feedback).
    assert.ok(result.content.includes('10#${BASH_REMATCH[4]}'));
    // An unparseable published_at must skip, not go red under set -e.
    assert.ok(result.content.includes('Unparseable release date'));
    // Serialise cron + manual dispatch so overlapping runs can't race the same
    // next tag; never cancel a run mid-release.
    assert.ok(result.content.includes('concurrency:'));
    assert.ok(result.content.includes('cancel-in-progress: false'));
    // The release write itself, with generated notes, pinned to the run's SHA.
    assert.ok(result.content.includes('gh release create "$next" --target "${GITHUB_SHA}" --generate-notes'));
    // Needs only contents:write — no packages/publish scopes.
    assert.ok(result.content.includes('contents: write'));
    // ${{ }} expressions survive JS template-literal escaping intact.
    assert.ok(result.content.includes('GH_TOKEN: ${{ github.token }}'));
    // Identical regardless of ecosystem or owner — reads git history only.
    assert.equal(generateTemplate('release-cadence', 'Go', 'someone-else').content, result.content);
  });

  // #327 findings 1-5, from Copilot review of the 2026-07-13 apply batch.
  it('checks the latest tag is an ancestor of HEAD before counting commits', () => {
    // Finding 1, the only finding whose failure mode is a WRONG RELEASE rather
    // than a skip: a tag cut from a release branch is not reachable from the
    // default branch, so `rev-list --count "$tag..HEAD"` returns a healthy-
    // looking count and the workflow ships unrelated history.
    const c = generateTemplate('release-cadence', 'JavaScript').content;
    assert.ok(c.includes('merge-base --is-ancestor'), 'must verify the tag is an ancestor of HEAD');
    assert.ok(c.indexOf('merge-base --is-ancestor') < c.indexOf('rev-list --count'),
      'the guard must run before the count it protects');
  });

  it('does not discard gh api errors as "no published release"', () => {
    // Finding 2: `2>/dev/null || true` made a 500 indistinguishable from a 404,
    // so a real outage reported itself as "the first release stays a human
    // decision" and was undiagnosable from the log.
    const c = generateTemplate('release-cadence', 'JavaScript').content;
    assert.ok(!c.includes('2>/dev/null || true'), 'gh api stderr must not be discarded');
  });

  it('does not conflate a commit-count failure with zero commits', () => {
    // Finding 3: `|| echo 0` reported a rev-list failure as "nothing to
    // release" — fail-safe, but it names the wrong reason in the log.
    const c = generateTemplate('release-cadence', 'JavaScript').content;
    assert.ok(!c.includes('|| echo 0'), 'a rev-list failure must not read as "no commits"');
  });

  it('requests no scope beyond contents: write', () => {
    // Finding 4 resolved as "do not add". --generate-notes summarises merged
    // PRs, but neither the REST reference nor the release-notes guide documents
    // a pull-requests scope, and the path has never executed on the estate — so
    // the need is unproven. A declared permissions block sets every unlisted
    // scope to none, so granting on a hypothesis widens the token on every repo
    // carrying this template. If a first live run fails on it, add it then.
    // Asserted on the parsed mapping, not a substring: `includes` cannot tell a
    // live grant from one sitting inside a YAML comment.
    const c = generateTemplate('release-cadence', 'JavaScript').content;
    const block = c.match(/^permissions:\n((?:[ \t]+.*\n|[ \t]*#.*\n)*)/m)[1];
    const granted = block.split('\n')
      .map(l => l.replace(/#.*$/, '').trim())
      .filter(Boolean);
    assert.deepEqual(granted, ['contents: write']);
  });

  it('pins actions/checkout to a SHA rather than a floating major tag', () => {
    // Finding 5. The template shipped @v4; a floating major tag drifts between
    // the repos carrying this template and is a supply-chain surface.
    const c = generateTemplate('release-cadence', 'JavaScript').content;
    assert.doesNotMatch(c, /actions\/checkout@v\d/, 'floating major tags drift between repos');
    assert.match(c, /actions\/checkout@[0-9a-f]{40}/);
  });

  it('generates an OSV-Scanner workflow pinned as this repository pins its own', () => {
    const result = generateTemplate('osv-scanner', 'JavaScript', 'IsmaelMartinez');
    assert.equal(result.path, '.github/workflows/osv-scanner.yml');
    // Dependabot bumps the workflow but not this template's string, so hold the two together.
    const pins = (text) => text.match(/osv-scanner-reusable(-pr)?\.yml@[0-9a-f]{40} # v\S+/g);
    const own = readFileSync(new URL('../.github/workflows/osv-scanner.yml', import.meta.url), 'utf8');
    assert.deepEqual(pins(result.content), pins(own));
    // The reusable workflows are pinned to the commit the v2.8.1 TAG points at.
    // Lifting a SHA out of the reusable workflow's own `uses:` lines yields the
    // inner composite-action pin, which is three commits behind the tag — green
    // either way, so only this assertion catches it.
    assert.equal(
      (result.content.match(/@b063649de1d90608953d3544d68935524358a428 # v2\.8\.1/g) || []).length, 2,
      'both reusable workflows must carry the v2.8.1 tag SHA');
    assert.ok(result.content.includes('osv-scanner-reusable-pr.yml@'));
    assert.ok(result.content.includes('osv-scanner-reusable.yml@'));
    assert.ok(result.content.includes("cron: '0 4 * * 1'"));
  });

  it('never uploads SARIF from either OSV-Scanner job (health-tier protection)', () => {
    const result = generateTemplate('osv-scanner', 'JavaScript');
    // computeHealthTier and detectOpenVulnerabilities both read
    // codeScanning.max_severity, whose only current source is CodeQL (SAST).
    // Uploading SCA advisories there would drop repos off Gold with no new
    // vulnerability, so BOTH jobs must opt out — not just the PR one.
    assert.equal((result.content.match(/upload-sarif: false/g) || []).length, 2,
      'both scan-pr and scan-scheduled must set upload-sarif: false');
    assert.ok(!result.content.includes('upload-sarif: true'));
  });

  it('requests security-events: write even with the upload disabled', () => {
    const result = generateTemplate('osv-scanner', 'JavaScript');
    // The called reusable workflows declare security-events: write as a
    // job-level permissions block and GitHub validates the caller's grant
    // BEFORE any step runs. `upload-sarif: false` gates steps, not the job's
    // permission request — granting less fails every run at validation time.
    assert.ok(result.content.includes('security-events: write'));
    assert.ok(result.content.includes('contents: read'));
    assert.ok(result.content.includes('actions: read'));
  });

  it('guards scan-pr against fork pull requests', () => {
    const result = generateTemplate('osv-scanner', 'JavaScript');
    // A fork PR caps GITHUB_TOKEN at read-only regardless of the permissions
    // key, so the static write request fails validation and the job never
    // starts. Without the guard, every external contributor's PR gets a failing
    // check. scan-scheduled needs no such guard (schedule never runs on a fork).
    assert.ok(result.content.includes(
      "github.event.pull_request.head.repo.full_name == github.repository"));
    assert.ok(result.content.includes("github.event_name == 'pull_request' &&"));
    assert.ok(result.content.includes("if: github.event_name == 'schedule'"));
  });

  it('ignores its ecosystem, owner and root-listing arguments', () => {
    // Every neighbouring template branches on ecosystem; this one deliberately
    // does not — OSV-Scanner discovers lockfiles itself and the reusable
    // workflow takes no language input.
    const base = generateTemplate('osv-scanner', 'JavaScript', 'IsmaelMartinez', ['package.json']);
    for (const eco of ['', 'Go', 'Python', 'Rust', 'Java', 'Cobol', 'toString']) {
      const result = generateTemplate('osv-scanner', eco, 'someone-else', null);
      assert.equal(result.content, base.content, `content differed for eco='${eco}'`);
      assert.equal(result.path, base.path);
    }
  });

  it('renders byte-for-byte the golden OSV-Scanner workflow', () => {
    const expected = readFileSync(
      new URL('./__golden__/apply-osv-scanner.yml', import.meta.url).pathname, 'utf8');
    assert.equal(generateTemplate('osv-scanner', 'JavaScript', 'IsmaelMartinez').content, expected);
  });

  it('returns null for unknown tool', () => {
    assert.equal(generateTemplate('secret-scanning', 'JavaScript'), null);
  });

  it('dependabot-actions tool name (governance emits this) resolves a template', () => {
    const result = generateTemplate('dependabot-actions', 'JavaScript');
    assert.notEqual(result, null);
    assert.equal(result.path, '.github/dependabot.yml');
    assert.ok(result.content.includes('package-ecosystem: "npm"'));
  });
});

// Execution-level coverage for the release-cadence workflow script: the string
// assertions above pin the template's shape; these actually RUN the bash logic
// with a stubbed `gh` and a scratch git repo, one test per skip/release branch.
// Linux-only (bash + GNU date), matching the ubuntu-latest runner the workflow
// itself targets.
describe('release-cadence workflow script (execution)', () => {
  if (process.platform !== 'linux') {
    it('requires bash + GNU date (ubuntu-latest, matching the workflow runner)', { skip: true }, () => {});
    return;
  }

  // Pull the `run: |` block scalar out of the generated YAML (content indented
  // 10 spaces under the step). No YAML dependency — the repo is zero-dep.
  const extractRunScript = (content) => {
    const lines = content.split('\n');
    const start = lines.findIndex(l => l.trim() === 'run: |');
    assert.notEqual(start, -1, 'template must contain a run: | block');
    const script = [];
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i] === '') { script.push(''); continue; }
      if (!lines[i].startsWith('          ')) break;
      script.push(lines[i].slice(10));
    }
    return script.join('\n');
  };

  // One shared fixture: a repo whose history is  one ── two(HEAD),  with tags
  //   v1.2.3, v1.2.08, release-2026-01  on "one"  (commits exist since)
  //   v9.9.9                            on "two"  (nothing to release)
  // and a gh stub that answers `gh api …releases/latest` from STUB_TAG/STUB_DATE
  // (empty STUB_TAG = 404) and logs any other call as "GH-CALLED: …".
  const base = mkdtempSync(join(tmpdir(), 'release-cadence-'));
  const bin = join(base, 'bin');
  const repo = join(base, 'repo');
  mkdirSync(bin);
  mkdirSync(repo);
  writeFileSync(join(base, 'script.sh'), extractRunScript(generateTemplate('release-cadence', '', null).content));
  // The stub now separates the two failure shapes the real `gh api` has: a 404
  // (no release published yet) and any other HTTP error. Before #327 the script
  // discarded stderr, so both arrived as an empty string and were reported
  // identically.
  writeFileSync(join(bin, 'gh'), [
    '#!/bin/bash',
    'if [ "$1" = "api" ]; then',
    '  if [ -n "$STUB_FAIL" ]; then',
    '    printf "%b\\n" "${STUB_ERRMSG:-gh: Internal Server Error (HTTP 500)}" >&2',
    '    exit 1',
    '  fi',
    '  if [ -z "$STUB_TAG" ]; then',
    '    echo "gh: Not Found (HTTP 404)" >&2',
    '    exit 1',
    '  fi',
    '  echo "$STUB_TAG,$STUB_DATE"',
    '  exit 0',
    'fi',
    'echo "GH-CALLED: $*"',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'gh'), 0o755);
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git('init', '-q');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  writeFileSync(join(repo, 'f'), 'one');
  git('add', 'f');
  git('commit', '-qm', 'one');
  git('tag', 'v1.2.3');
  git('tag', 'v1.2.08');
  git('tag', 'release-2026-01');
  // A tag cut from a side branch: reachable in the repo, NOT an ancestor of the
  // default branch's HEAD. This is finding 1's shape — `rev-list "$tag..HEAD"`
  // still returns a non-zero count for it.
  git('checkout', '-qb', 'sidebranch');
  writeFileSync(join(repo, 'f'), 'side');
  git('commit', '-aqm', 'side');
  git('tag', 'v2.0.0');
  git('checkout', '-q', '-');
  writeFileSync(join(repo, 'f'), 'two');
  git('commit', '-aqm', 'two');
  git('tag', 'v9.9.9');

  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const runScript = (env) => spawnSync('bash', [join(base, 'script.sh')], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_SHA: 'deadbeef',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF_NAME: 'main',
      DEFAULT_BRANCH: 'main',
      STUB_TAG: '',
      STUB_DATE: '',
      STUB_FAIL: '',
      STUB_ERRMSG: '',
      ...env,
    },
  });

  it('cuts the next patch release when stale with unreleased commits', () => {
    const r = runScript({ STUB_TAG: 'v1.2.3', STUB_DATE: daysAgo(120) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /GH-CALLED: release create v1\.2\.4 --target deadbeef --generate-notes/);
  });

  it('bumps a leading-zero patch in base 10 instead of crashing on octal', () => {
    const r = runScript({ STUB_TAG: 'v1.2.08', STUB_DATE: daysAgo(120) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /GH-CALLED: release create v1\.2\.9 /);
  });

  it('skips when the latest release is fresh', () => {
    const r = runScript({ STUB_TAG: 'v1.2.3', STUB_DATE: daysAgo(10) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cadence healthy, skipping/);
    assert.doesNotMatch(r.stdout, /GH-CALLED/);
  });

  it('skips when there is no published release (gh api 404)', () => {
    const r = runScript({});
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /No published release yet/);
  });

  it('skips on incomplete release data (empty published_at)', () => {
    const r = runScript({ STUB_TAG: 'v1.2.3' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Incomplete release data/);
  });

  it('skips (not fails) on an unparseable published_at', () => {
    const r = runScript({ STUB_TAG: 'v1.2.3', STUB_DATE: 'not-a-date' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Unparseable release date/);
  });

  it('skips a non-semver latest tag rather than guessing a scheme', () => {
    const r = runScript({ STUB_TAG: 'release-2026-01', STUB_DATE: daysAgo(120) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /not plain semver/);
  });

  it('skips when there are no commits since the latest release', () => {
    const r = runScript({ STUB_TAG: 'v9.9.9', STUB_DATE: daysAgo(120) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nothing to release/);
  });

  it('never releases when the latest tag is not an ancestor of HEAD', () => {
    // #327 finding 1. v2.0.0 sits on a side branch, so the commit count against
    // HEAD is non-zero and the tag parses as semver — every other gate passes
    // and the unguarded script cuts v2.0.1 from unrelated history.
    const r = runScript({ STUB_TAG: 'v2.0.0', STUB_DATE: daysAgo(120) });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /GH-CALLED: release create/, 'must not cut a release');
    assert.match(r.stdout, /not an ancestor/);
  });

  it('refuses to release from a ref that is not the default branch', () => {
    // Review finding: the ancestor guard is one-directional. workflow_dispatch
    // lets any writer pick a ref, and a feature branch off the latest tag
    // passes the ancestor check, counts commits and parses semver — so the
    // release gets cut from unmerged work. Verified in review by container.
    const r = runScript({ STUB_TAG: 'v1.2.3', STUB_DATE: daysAgo(120), GITHUB_REF_NAME: 'experiment' });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /GH-CALLED: release create/);
    assert.match(r.stdout, /not the default branch/);
  });

  it('still releases on a schedule, where the payload carries no repository', () => {
    // The schedule event has no webhook payload, so
    // ${{ github.event.repository.default_branch }} is empty on every cron run.
    // Gating the release on it would have skipped forever and silently
    // disabled the standard on every repo carrying it — worse than the
    // wrong-release bug this PR set out to fix. GitHub guarantees a scheduled
    // run is on the default branch (GITHUB_REF is documented as such), so the
    // comparison is neither needed nor possible there.
    const r = runScript({
      GITHUB_EVENT_NAME: 'schedule', DEFAULT_BRANCH: '', GITHUB_REF_NAME: 'main',
      STUB_TAG: 'v1.2.3', STUB_DATE: daysAgo(120),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /GH-CALLED: release create v1\.2\.4 /);
  });

  it('fails closed on a dispatch when the default branch cannot be determined', () => {
    const r = runScript({
      GITHUB_EVENT_NAME: 'workflow_dispatch', DEFAULT_BRANCH: '',
      STUB_TAG: 'v1.2.3', STUB_DATE: daysAgo(120),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /GH-CALLED: release create/);
    assert.match(r.stdout, /could not determine the default branch/i);
  });

  it('does not read a 404 inside an unrelated error as "no release yet"', () => {
    // A substring match on "404" caught request ids and rate-limit bodies, so
    // a 500 re-created exactly the conflation finding 2 set out to remove.
    const r = runScript({ STUB_FAIL: '1', STUB_ERRMSG: 'gh: Server Error: request id 404abc (HTTP 500)' });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /No published release yet/);
    assert.match(r.stdout, /could not read the latest release/i);
  });

  it('names a tag-resolution failure as such, not as a branch topology', () => {
    // merge-base exits 1 for "not an ancestor" but 128 for an unresolvable
    // ref. Reporting both as "not an ancestor" asserts a false cause — the
    // same defect findings 2 and 3 exist to remove.
    const r = runScript({ STUB_TAG: 'v3.3.3', STUB_DATE: daysAgo(120) });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /not an ancestor/);
    assert.match(r.stdout, /could not resolve/i);
    assert.doesNotMatch(r.stdout, /GH-CALLED: release create/);
  });

  it('never lets API error text reach the log as an Actions workflow command', () => {
    // $details is remote text echoed into a public Actions log on every repo
    // carrying this template. A newline followed by ::error:: is interpreted
    // by the runner; AGENTS.md keeps adversary-supplied substrings out of logs.
    const r = runScript({ STUB_FAIL: '1', STUB_ERRMSG: 'boom\\n::error::pwned\\n::add-mask::x' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!/^::/m.test(r.stdout), 'no log line may begin with a workflow command');
    assert.doesNotMatch(r.stdout, /::error::|::add-mask::/);
  });

  it('reports a releases-API error instead of claiming no release exists', () => {
    // #327 finding 2. Still a skip — fail-safe is correct — but a 500 must not
    // be logged as "the first release stays a human decision".
    const r = runScript({ STUB_FAIL: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /No published release yet/);
    assert.match(r.stdout, /could not read the latest release/i);
    assert.match(r.stdout, /HTTP 500/);
    assert.doesNotMatch(r.stdout, /GH-CALLED: release create/);
  });
});

describe('applyGovernanceFindings', () => {
  let calls;
  let mockGh;

  beforeEach(() => {
    calls = [];
    mockGh = {
      request: async (path, opts) => {
        calls.push({ type: 'request', path, opts });
        if (path.includes('/pulls') && opts?.method === 'POST') {
          return { number: 1, html_url: `https://github.com/owner/repo/pull/1` };
        }
        if (path.includes('/repos/') && !path.includes('/git/') && !path.includes('/contents/') && !path.includes('/pulls')) {
          return { default_branch: 'main' };
        }
        if (path.includes('/git/ref/')) {
          return { object: { sha: 'abc123' } };
        }
        if (path.includes('/git/refs') && opts?.method === 'POST') {
          return {};
        }
        if (path.includes('/contents/')) {
          // No template file is on the target yet.
          if (!opts?.method && !path.endsWith('/contents/')) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { sha: 'file123' };
        }
        return {};
      },
      paginate: async (path, opts) => {
        calls.push({ type: 'paginate', path, opts });
        return [];
      },
    };
  });

  const baseFindings = [
    { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
  ];
  const baseConfig = { limits: { apply_enabled: true } };

  // mockGh, except that the named paths answer the file-existence GET.
  const ghWithFiles = answers => ({
    ...mockGh,
    request: async (path, opts) => {
      const answer = !opts?.method && answers[path];
      if (!answer) return mockGh.request(path, opts);
      calls.push({ type: 'request', path, opts });
      return answer();
    },
  });
  const writes = () => calls.filter(c => c.opts?.method && c.opts.method !== 'GET');
  const gap = (tool, ...repos) => [{ type: 'standards-gap', tool, nonCompliant: repos, repoEcosystems: {} }];

  it('skips a repo that already has the template file, without spending a cap slot on it', async () => {
    const gh = ghWithFiles({ '/repos/owner/repo-a/contents/.github/dependabot.yml': () => ({ sha: 'theirs' }) });
    const result = await applyGovernanceFindings(gh, 'owner', gap('dependabot-actions', 'repo-a', 'repo-b'), baseConfig, { dryRun: false, maxPerRun: 1 });
    assert.deepEqual(result.results.map(r => [r.repo, r.status, r.reason]), [['repo-a', 'skipped', 'file already exists'], ['repo-b', 'created', undefined]]);
    assert.deepEqual(result.summary, { created: 1, skipped: 1, errors: 0, fileExists: 1 });
    assert.ok(writes().every(c => !c.path.includes('/repo-a/')), 'nothing is written to a repo that has the file');
  });

  it('skips when the file sits where GitHub also reads it, under any spelling detection accepts', async () => {
    for (const [tool, dir, name] of [
      ['codeowners', '', 'CODEOWNERS'], ['codeowners', 'docs', 'CODEOWNERS'],
      ['security-md', '', 'SECURITY.markdown'], ['security-md', '.github', 'security.md'], ['security-md', 'docs', 'SECURITY.md'],
    ]) {
      const root = '/repos/owner/repo-a/contents';
      const gh = ghWithFiles(dir
        ? { [root]: () => [{ name: dir }], [`${root}/${dir}`]: () => [{ name }] }
        : { [root]: () => [{ name }] });
      const result = await applyGovernanceFindings(gh, 'owner', gap(tool, 'repo-a'), baseConfig, { dryRun: false });
      assert.equal(result.results[0].reason, 'file already exists', `${dir}/${name}`);
    }
    assert.equal(writes().length, 0);
  });

  it('fails closed when a directory GitHub reads the file from cannot be listed', async () => {
    const gh = ghWithFiles({ '/repos/owner/repo-a/contents': () => { throw Object.assign(new Error('boom'), { status: 500 }); } });
    const result = await applyGovernanceFindings(gh, 'owner', gap('security-md', 'repo-a'), baseConfig, { dryRun: false });
    assert.equal(result.results[0].reason, 'target file unreadable');
    assert.equal(writes().length, 0);
  });

  it('fails closed on a listing that is not one, but reads a file named docs as no directory', async () => {
    const root = '/repos/owner/repo-a/contents';
    const run = files => applyGovernanceFindings(ghWithFiles(files), 'owner', gap('security-md', 'repo-a'), baseConfig, { dryRun: false });
    assert.equal((await run({ [root]: () => ({}) })).results[0].reason, 'target file unreadable');
    assert.equal(writes().length, 0);
    assert.equal((await run({ [root]: () => [{ name: 'docs' }], [`${root}/docs`]: () => ({ type: 'file', name: 'docs' }) })).results[0].status, 'created');
  });

  it('fails closed when it cannot tell whether the file exists', async () => {
    const gh = ghWithFiles({ '/repos/owner/repo-a/contents/.github/dependabot.yml': () => { throw Object.assign(new Error('boom'), { status: 500 }); } });
    const result = await applyGovernanceFindings(gh, 'owner', gap('dependabot-actions', 'repo-a'), baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'error');
    assert.equal(result.results[0].reason, 'target file unreadable');
    assert.equal(writes().length, 0);
  });

  it('never re-opens a governance-declined PR, however old the close', async () => {
    mockGh.paginate = async () => [{ number: 3, state: 'closed', merged_at: null, closed_at: '2020-01-01T00:00:00Z', labels: [{ name: 'governance-declined' }] }];
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].reason, 'governance-declined');
    assert.equal(writes().length, 0);
  });

  it('finds a governance-declined PR behind many later ones', async () => {
    const history = Array.from({ length: 40 }, (_, i) => ({ number: 50 - i, state: 'closed', merged_at: '2026-01-01T00:00:00Z', labels: [] }));
    history.push({ number: 3, state: 'closed', merged_at: null, closed_at: '2020-01-01T00:00:00Z', labels: [{ name: 'governance-declined' }] });
    mockGh.paginate = async (_path, { max }) => history.slice(0, max);
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].reason, 'governance-declined');
  });

  it('skips repos with invalid names', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['valid-repo', 'bad repo!', '../evil'], repoEcosystems: { 'valid-repo': 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    // Only valid-repo should have been processed
    const prCalls = calls.filter(c => c.type === 'request' && c.opts?.method === 'POST' && c.path.includes('/pulls'));
    assert.equal(prCalls.length, 1);
    assert.ok(prCalls[0].path.includes('valid-repo'));
  });

  it('dry-run mode makes no API calls', async () => {
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(calls.length, 0);
  });

  it('dry-run fail-closed: empty string is still dry-run', async () => {
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, baseConfig, { dryRun: '' });
    assert.equal(result.status, 'dry-run');
    assert.equal(calls.length, 0);
  });

  it('dry-run fail-closed: undefined is still dry-run', async () => {
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, baseConfig, {});
    assert.equal(result.status, 'dry-run');
    assert.equal(calls.length, 0);
  });

  it('refuses to run when apply_enabled is false', async () => {
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, { limits: { apply_enabled: false } }, { dryRun: false });
    assert.equal(result.status, 'refused');
    assert.equal(calls.length, 0);
  });

  it('refuses to run when config.limits is missing', async () => {
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, {}, { dryRun: false });
    assert.equal(result.status, 'refused');
    assert.equal(calls.length, 0);
  });

  it('treats a dependabot-auto-merge standards-gap as actionable (produces a pair)', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'dependabot-auto-merge', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 1);
    assert.equal(result.pairs[0].repo, 'repo-a');
    assert.equal(result.pairs[0].tool, 'dependabot-auto-merge');
  });

  it('documents the auto-merge prerequisite in the opened PR body', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'dependabot-auto-merge', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    const prCall = calls.find(c => c.type === 'request' && c.opts?.method === 'POST' && c.path.includes('/pulls'));
    assert.ok(prCall, 'a PR should have been opened');
    assert.ok(prCall.opts.body.body.includes('Allow auto-merge'), 'PR body should carry the auto-merge prerequisite note');
    assert.ok(prCall.opts.body.body.includes('Phase 2'), 'PR body should note repo-settings management is deferred');
  });

  it('enforces batch cap', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'], repoEcosystems: { r1: 'JavaScript', r2: 'JavaScript', r3: 'JavaScript', r4: 'JavaScript', r5: 'JavaScript', r6: 'JavaScript', r7: 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: false, maxPerRun: 3 });
    assert.equal(result.status, 'completed');
    const prCalls = calls.filter(c => c.type === 'request' && c.opts?.method === 'POST' && c.path.includes('/pulls'));
    assert.equal(prCalls.length, 3);
  });

  it('honours a per-tool apply-cap override above the global cap', async () => {
    const repos = Array.from({ length: 8 }, (_, i) => `r${i + 1}`);
    const ecos = Object.fromEntries(repos.map(r => [r, 'JavaScript']));
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: repos, repoEcosystems: ecos },
    ];
    const config = { limits: { apply_enabled: true }, 'apply-cap': { 'code-scanning': 7 } };
    // global maxPerRun is 5, but the override lifts code-scanning to 7
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, config, { dryRun: true, maxPerRun: 5 });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 7);
  });

  it('falls back to the global cap for a tool with no override (backstop holds)', async () => {
    const repos = Array.from({ length: 8 }, (_, i) => `r${i + 1}`);
    const ecos = Object.fromEntries(repos.map(r => [r, 'JavaScript']));
    const findings = [
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: repos, repoEcosystems: ecos },
    ];
    // apply-cap only overrides code-scanning; dependabot-actions uses global 5
    const config = { limits: { apply_enabled: true }, 'apply-cap': { 'code-scanning': 7 } };
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, config, { dryRun: true, maxPerRun: 5 });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 5);
  });

  it('caps two tools independently in one run', async () => {
    const csRepos = ['c1', 'c2', 'c3', 'c4'];
    const daRepos = ['d1', 'd2', 'd3', 'd4'];
    const ecos = Object.fromEntries([...csRepos, ...daRepos].map(r => [r, 'JavaScript']));
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: csRepos, repoEcosystems: ecos },
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: daRepos, repoEcosystems: ecos },
    ];
    const config = { limits: { apply_enabled: true }, 'apply-cap': { 'code-scanning': 3, 'dependabot-actions': 2 } };
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, config, { dryRun: true, maxPerRun: 5 });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.filter(p => p.tool === 'code-scanning').length, 3);
    assert.equal(result.pairs.filter(p => p.tool === 'dependabot-actions').length, 2);
  });

  it('default behaviour is unchanged when no apply-cap is configured', async () => {
    const repos = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
    const ecos = Object.fromEntries(repos.map(r => [r, 'JavaScript']));
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: repos, repoEcosystems: ecos },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: true, maxPerRun: 5 });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 5);
  });

  it('treats a 404 root listing as an empty repo — dependabot config gates out the manager', async () => {
    const emptyRepoGh = {
      ...mockGh,
      request: async (path, opts) => {
        // Root listing GET 404s (empty repo root, Contents API behaviour).
        if (path.endsWith('/contents/') && !opts?.method) {
          calls.push({ type: 'request', path, opts });
          throw Object.assign(new Error('GitHub API GET /repos/owner/repo-a/contents/: 404 Not Found'), { status: 404 });
        }
        return mockGh.request(path, opts);
      },
    };
    const findings = [
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(emptyRepoGh, 'owner', findings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    const put = calls.find(c => c.type === 'request' && c.opts?.method === 'PUT' && c.path.includes('dependabot.yml'));
    assert.ok(put, 'dependabot.yml should still be written');
    const content = Buffer.from(put.opts.body.content, 'base64').toString();
    assert.ok(!content.includes('package-ecosystem: "npm"'), '404 root means no manifest — no npm entry');
    assert.ok(content.includes('package-ecosystem: "github-actions"'));
  });

  it('does not read a 500 whose body mentions ": 404" as an empty repo root (#438)', async () => {
    // Only err.status means absence; the message tail is the server's body.
    const flakyGh = {
      ...mockGh,
      request: async (path, opts) => {
        if (path.endsWith('/contents/') && !opts?.method) {
          throw Object.assign(new Error('GitHub API GET /repos/owner/repo-a/contents/: 500 {"message":"upstream said: 404"}'), { status: 500 });
        }
        return mockGh.request(path, opts);
      },
    };
    const findings = [
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
    ];
    await applyGovernanceFindings(flakyGh, 'owner', findings, baseConfig, { dryRun: false });
    const put = calls.find(c => c.type === 'request' && c.opts?.method === 'PUT' && c.path.includes('dependabot.yml'));
    const content = Buffer.from(put.opts.body.content, 'base64').toString();
    assert.ok(content.includes('package-ecosystem: "npm"'), 'unreadable root falls back to the ecosystem default, not "no manifests"');
  });

  it('does not force-reset the branch when a non-422 body mentions ": 422" (#438)', async () => {
    const gh = {
      ...mockGh,
      request: async (path, opts) => {
        if (path.endsWith('/git/refs') && opts?.method === 'POST') {
          calls.push({ type: 'request', path, opts });
          throw Object.assign(new Error('GitHub API POST /repos/owner/repo-a/git/refs: 500 {"message":"upstream said: 422"}'), { status: 500 });
        }
        return mockGh.request(path, opts);
      },
    };
    const result = await applyGovernanceFindings(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'error');
    assert.ok(!calls.some(c => c.opts?.method === 'PATCH'), 'a 500 must never reach the force-reset');
  });

  it('skips repos with existing open PR (dedup)', async () => {
    const deduplicatingGh = {
      ...mockGh,
      paginate: async (path, opts) => {
        calls.push({ type: 'paginate', path, opts });
        // Simulate existing PR for repo-a
        if (path.includes('repo-a')) {
          return [{ number: 42, html_url: 'https://github.com/owner/repo-a/pull/42' }];
        }
        return [];
      },
    };
    const result = await applyGovernanceFindings(deduplicatingGh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.equal(result.results[0].status, 'skipped');
    assert.equal(result.results[0].reason, 'PR already open');
  });

  it('skips a repo whose apply PR was closed unmerged inside the cooldown', async () => {
    const declinedGh = {
      ...mockGh,
      paginate: async (path, opts) => {
        calls.push({ type: 'paginate', path, opts });
        if (path.includes('repo-a')) {
          return [{
            number: 7,
            state: 'closed',
            merged_at: null,
            closed_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
          }];
        }
        return [];
      },
    };
    const result = await applyGovernanceFindings(declinedGh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'skipped');
    assert.equal(result.results[0].reason, 'recently declined');
    // The query must ask for every state — 'open' alone cannot see a decline.
    const prQuery = calls.find(c => c.type === 'paginate' && c.path.includes('repo-a'));
    assert.equal(prQuery.opts.params.state, 'all');
  });

  it('re-applies when the closed PR is older than the cooldown, or was merged', async () => {
    for (const pr of [
      { number: 8, state: 'closed', merged_at: null, closed_at: new Date(Date.now() - (APPLY_DECLINE_COOLDOWN_DAYS + 5) * 24 * 60 * 60 * 1000).toISOString() },
      { number: 9, state: 'closed', merged_at: new Date().toISOString(), closed_at: new Date().toISOString() },
    ]) {
      const gh = {
        ...mockGh,
        paginate: async (path) => (path.includes('repo-a') ? [pr] : []),
      };
      const result = await applyGovernanceFindings(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
      assert.equal(result.results[0].status, 'created', `PR #${pr.number} must not suppress`);
    }
  });

  it('does not let declined repos consume cap slots and starve the repos behind them', async () => {
    // The regression the pre-cap screen exists to prevent: capPerTool used to
    // allocate slots before any PR-history read, so repos whose PRs the
    // maintainer had already closed held every slot each run and the repos
    // queued behind them — which had never been offered anything — got nothing
    // for the whole cooldown.
    const declinedRepos = new Set(['r1', 'r2']);
    const gh = {
      ...mockGh,
      paginate: async (path) => {
        const name = path.match(/\/repos\/owner\/([^/]+)\//)?.[1];
        if (declinedRepos.has(name)) {
          return [{
            number: 1,
            state: 'closed',
            merged_at: null,
            closed_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
          }];
        }
        return [];
      },
    };
    const findings = [{
      type: 'standards-gap',
      tool: 'code-scanning',
      nonCompliant: ['r1', 'r2', 'r3', 'r4'],
      repoEcosystems: { r1: 'JavaScript', r2: 'JavaScript', r3: 'JavaScript', r4: 'JavaScript' },
    }];
    const result = await applyGovernanceFindings(gh, 'owner', findings, baseConfig, { dryRun: false, maxPerRun: 2 });

    // Cap is 2. r1/r2 are declined, so the two slots must go to r3 and r4 —
    // under the old ordering they went to r1/r2 and produced nothing.
    const created = result.results.filter(r => r.status === 'created').map(r => r.repo).sort();
    assert.deepEqual(created, ['r3', 'r4']);
    const declined = result.results.filter(r => r.reason === 'recently declined').map(r => r.repo).sort();
    assert.deepEqual(declined, ['r1', 'r2']);
  });

  it('fails closed when the PR history cannot be read', async () => {
    const brokenGh = {
      ...mockGh,
      paginate: async (path) => {
        if (path.includes('repo-a')) throw Object.assign(new Error('GitHub API GET /pulls: 500'), { status: 500 });
        return [];
      },
    };
    const result = await applyGovernanceFindings(brokenGh, 'owner', baseFindings, baseConfig, { dryRun: false });
    // 'error', not 'skipped': a repo dropped because the PR listing failed must
    // not be tallied beside deliberate declines, or a run that is inert because
    // the token lost pull-request read looks like a healthy run with nothing to
    // do. The run summary counts it under errors.
    assert.equal(result.results[0].status, 'error');
    assert.equal(result.results[0].reason, 'PR history unreadable');
    assert.equal(result.summary.errors, 1);
    assert.equal(result.summary.created, 0);
  });

  it('handles per-repo error without aborting batch', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['fail-repo', 'ok-repo'], repoEcosystems: { 'fail-repo': 'JavaScript', 'ok-repo': 'JavaScript' } },
    ];
    let callCount = 0;
    const errorGh = {
      request: async (path, opts) => {
        calls.push({ type: 'request', path, opts });
        // Fail on the first repo's metadata lookup
        if (path === '/repos/owner/fail-repo' && !opts?.method) {
          throw new Error('403 Forbidden');
        }
        if (path.includes('/pulls') && opts?.method === 'POST') {
          return { number: 1, html_url: 'https://github.com/owner/ok-repo/pull/1' };
        }
        if (path.includes('/repos/') && !path.includes('/git/') && !path.includes('/contents/') && !path.includes('/pulls')) {
          return { default_branch: 'main' };
        }
        if (path.includes('/git/ref/')) {
          return { object: { sha: 'abc123' } };
        }
        if (path.includes('/git/refs') && opts?.method === 'POST') {
          return {};
        }
        if (path.includes('/contents/')) {
          // No template file is on the target yet.
          if (!opts?.method && !path.endsWith('/contents/')) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { sha: 'file123' };
        }
        return {};
      },
      paginate: async (path, opts) => {
        calls.push({ type: 'paginate', path, opts });
        return [];
      },
    };

    const result = await applyGovernanceFindings(errorGh, 'owner', findings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].status, 'error');
    assert.equal(result.results[1].status, 'created');
    assert.deepEqual(result.summary, { created: 1, skipped: 0, errors: 1, fileExists: 0 });
  });

  it('filters findings by tools option', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-b'], repoEcosystems: { 'repo-b': 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: false, tools: ['dependabot-actions'] });
    assert.equal(result.status, 'completed');
    const prCalls = calls.filter(c => c.type === 'request' && c.opts?.method === 'POST' && c.path.includes('/pulls'));
    assert.equal(prCalls.length, 1);
    assert.ok(prCalls[0].path.includes('repo-b'));
  });

  it('treats a dependabot-actions finding as actionable (not filtered out)', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-b'], repoEcosystems: { 'repo-b': 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: true, tools: ['dependabot-actions'] });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 1);
    assert.equal(result.pairs[0].repo, 'repo-b');
    assert.equal(result.pairs[0].tool, 'dependabot-actions');
  });

  it('excludes findings whose remediation.executor is not template', async () => {
    const findings = [
      // templatable tool but explicitly routed to an agent — must NOT be auto-applied
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' }, remediation: { executor: 'agent' } },
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-b'], repoEcosystems: { 'repo-b': 'JavaScript' }, remediation: { executor: 'template' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 1, 'only the template finding is actionable');
    assert.equal(result.pairs[0].repo, 'repo-b');
    assert.equal(result.pairs[0].tool, 'dependabot-actions');
  });

  it('falls back to actionable when a finding has no remediation (pre-contract snapshot)', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 1, 'absent remediation falls back to TEMPLATES-only behaviour');
  });

  it('now actions an issue-form-templates finding routed to template', async () => {
    const findings = [
      { type: 'standards-gap', tool: 'issue-form-templates', nonCompliant: ['repo-c'], remediation: { executor: 'template' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 1, 'issue-form-templates is now an actionable template tool');
    assert.equal(result.pairs[0].tool, 'issue-form-templates');
  });

  // --- Stage 4 (ADR-007): scheduled, no-human path is default-closed ---------

  it('scheduled run with empty apply-schedule opens nothing (default-closed)', async () => {
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, baseConfig, { dryRun: true, scheduled: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 0, 'no class is promoted, so the scheduled gate excludes everything');
  });

  it('scheduled run applies only allow-listed finding classes', async () => {
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'code-scanning': true } };
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-b'], repoEcosystems: { 'repo-b': 'JavaScript' } },
    ];
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, config, { dryRun: true, scheduled: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 1, 'only the promoted class passes the schedule gate');
    assert.equal(result.pairs[0].tool, 'code-scanning');
  });

  it('manual dispatch ignores apply-schedule entirely (regression guard)', async () => {
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'code-scanning': true } };
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
      { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-b'], repoEcosystems: { 'repo-b': 'JavaScript' } },
    ];
    // scheduled omitted → workflow_dispatch path: full actionable set, identical to before stage 4
    const result = await applyGovernanceFindings(mockGh, 'owner', findings, config, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 2);
  });

  it('scheduled path still honours apply_enabled', async () => {
    const config = { limits: { apply_enabled: false }, 'apply-schedule': { 'code-scanning': true } };
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, config, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'refused');
    assert.equal(calls.length, 0);
  });

  it('scheduled path stays dry-run fail-closed even for an allow-listed class', async () => {
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'code-scanning': true } };
    // dryRun omitted → must not act
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, config, { scheduled: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 1, 'the class is allow-listed, so it would be applied');
    assert.equal(calls.length, 0, 'but dry-run fail-closed means no API calls');
  });

  it('scheduled live run opens PRs for an allow-listed class', async () => {
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'code-scanning': true } };
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, config, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'completed');
    assert.equal(result.summary.created, 1);
  });

  it('tolerates a quoted "true" in apply-schedule (stringy YAML)', async () => {
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'code-scanning': 'true' } };
    const result = await applyGovernanceFindings(mockGh, 'owner', baseFindings, config, { dryRun: true, scheduled: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.pairs.length, 1, 'a quoted "true" still promotes the class');
  });
});

describe('selectNudgeTargets', () => {
  it('picks the single oldest stale PR per repo, most-stale first', () => {
    const findings = [
      { type: 'dependabot-stale', repo: 'repo-a', stalePRs: [{ number: 1, title: 'bump x', age: 40 }, { number: 2, title: 'bump y', age: 70 }] },
      { type: 'dependabot-stale', repo: 'repo-b', stalePRs: [{ number: 3, title: 'bump z', age: 35 }] },
    ];
    const targets = selectNudgeTargets(findings, 5);
    assert.equal(targets.length, 2);
    // repo-a's oldest (70d, #2) comes before repo-b (35d), one per repo
    assert.deepEqual(targets.map(t => `${t.repo}#${t.number}`), ['repo-a#2', 'repo-b#3']);
  });

  it('caps to maxPerRun', () => {
    const findings = Array.from({ length: 8 }, (_, i) => ({
      type: 'dependabot-stale', repo: `repo-${i}`, stalePRs: [{ number: i + 1, title: 't', age: 31 + i }],
    }));
    const targets = selectNudgeTargets(findings, 3);
    assert.equal(targets.length, 3);
    // most-stale first: ages 38, 37, 36 → repo-7, repo-6, repo-5
    assert.deepEqual(targets.map(t => t.repo), ['repo-7', 'repo-6', 'repo-5']);
  });

  it('skips invalid repo names and non-dependabot-stale findings', () => {
    const findings = [
      { type: 'dependabot-stale', repo: '../evil', stalePRs: [{ number: 1, title: 't', age: 99 }] },
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-x'] },
      { type: 'dependabot-stale', repo: 'good-repo', stalePRs: [{ number: 5, title: 't', age: 33 }] },
    ];
    const targets = selectNudgeTargets(findings, 5);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].repo, 'good-repo');
  });

  it('ignores findings with empty or missing stalePRs', () => {
    const findings = [
      { type: 'dependabot-stale', repo: 'repo-a', stalePRs: [] },
      { type: 'dependabot-stale', repo: 'repo-b' },
    ];
    assert.equal(selectNudgeTargets(findings, 5).length, 0);
  });

  it('tolerates null/malformed entries in stalePRs without throwing', () => {
    const findings = [
      { type: 'dependabot-stale', repo: 'repo-a', stalePRs: [null, { title: 'no number', age: 50 }, { number: 9, title: 'ok', age: 40 }] },
      { type: 'dependabot-stale', repo: 'repo-b', stalePRs: [{ number: 2, title: 'bad age', age: 'old' }] },
    ];
    const targets = selectNudgeTargets(findings, 5);
    // repo-a keeps only the well-formed PR (#9); repo-b has no valid PR
    assert.deepEqual(targets.map(t => `${t.repo}#${t.number}`), ['repo-a#9']);
  });
});

describe('nudgeStaleDependabotPRs', () => {
  const baseConfig = { limits: { apply_enabled: true } };
  const baseFindings = [
    { type: 'dependabot-stale', repo: 'repo-a', stalePRs: [{ number: 7, title: 'bump lodash', age: 45 }] },
  ];

  // `history` is the prCiHistory() shape (newest CI attempt first) the
  // deterministic-failure guard reads; the default `[]` is "no CI signal", which
  // fails open to a nudge.
  function mkGh(comments = [], { history = [], branch = 'dependabot/npm_and_yarn/lodash-1.0.0' } = {}) {
    const calls = [];
    const gh = {
      request: async (path, opts) => {
        calls.push({ path, opts });
        return /\/pulls\/\d+$/.test(path) ? { head: { ref: branch } } : {};
      },
      paginate: async (path) => { calls.push({ path }); return comments; },
      prCiHistory: async (owner, repo, ref) => { calls.push({ path: `ci-history:${repo}@${ref}` }); return history; },
    };
    return { gh, calls };
  }

  it('refuses to run when apply_enabled is not set', async () => {
    const { gh, calls } = mkGh();
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, { limits: {} }, { dryRun: false });
    assert.equal(result.status, 'refused');
    assert.equal(calls.length, 0);
  });

  it('dry-run makes no API calls and lists targets', async () => {
    const { gh, calls } = mkGh();
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.targets.length, 1);
    assert.equal(calls.length, 0);
  });

  it('dry-run fail-closed: undefined dryRun stays dry-run', async () => {
    const { gh } = mkGh();
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, {});
    assert.equal(result.status, 'dry-run');
  });

  it('posts a single @dependabot rebase comment when live', async () => {
    const { gh, calls } = mkGh();
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.summary, { nudged: 1, skipped: 0, escalated: 0, errors: 0 });
    const posted = calls.find(c => c.opts?.method === 'POST');
    assert.ok(posted.path.includes('/repos/owner/repo-a/issues/7/comments'));
    assert.equal(posted.opts.body.body, '@dependabot rebase');
  });

  it('skips a PR already nudged within the dedup window', async () => {
    const recent = new Date(Date.now() - 2 * 86400000).toISOString();
    const { gh, calls } = mkGh([{ body: '@dependabot rebase', created_at: recent }]);
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'skipped');
    assert.equal(result.results[0].reason, 'recent nudge');
    assert.equal(calls.filter(c => c.opts?.method === 'POST').length, 0);
  });

  it('re-nudges when the prior nudge is older than the dedup window', async () => {
    const old = new Date(Date.now() - 30 * 86400000).toISOString();
    const { gh } = mkGh([{ body: '@dependabot rebase', created_at: old }]);
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'nudged');
  });

  it('records a per-PR error without aborting the run', async () => {
    const calls = [];
    const gh = {
      request: async (path, opts) => { calls.push({ path, opts }); throw new Error('403 Forbidden'); },
      paginate: async () => [],
    };
    const findings = [
      { type: 'dependabot-stale', repo: 'repo-a', stalePRs: [{ number: 7, title: 't', age: 45 }] },
      { type: 'dependabot-stale', repo: 'repo-b', stalePRs: [{ number: 9, title: 't', age: 40 }] },
    ];
    const result = await nudgeStaleDependabotPRs(gh, 'owner', findings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.equal(result.summary.errors, 2);
    assert.equal(result.results.length, 2);
  });

  // --- Stage 4 (ADR-007): the nudge is default-closed on the scheduled path ---

  it('scheduled run skips the nudge when dependabot-rebase is not allow-listed', async () => {
    const { gh, calls } = mkGh();
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'skipped-unscheduled');
    assert.equal(result.targets.length, 0);
    assert.equal(calls.length, 0);
  });

  it('scheduled run nudges when dependabot-rebase is allow-listed', async () => {
    const { gh } = mkGh();
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'dependabot-rebase': true } };
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, config, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.summary, { nudged: 1, skipped: 0, escalated: 0, errors: 0 });
  });

  it('manual dispatch ignores apply-schedule for the nudge (regression guard)', async () => {
    const { gh } = mkGh();
    // scheduled omitted → manual path; apply-schedule must not gate the nudge
    const config = { limits: { apply_enabled: true }, 'apply-schedule': {} };
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, config, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.targets.length, 1);
  });

  it('tolerates a quoted "true" for dependabot-rebase on the scheduled path', async () => {
    const { gh } = mkGh();
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'dependabot-rebase': 'true' } };
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, config, { dryRun: true, scheduled: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.targets.length, 1);
  });

  // --- Deterministic-failure guard: never rebase a PR a rebase cannot fix ---

  const attempt = (sha, jobs = ['CI'], n = 1) => ({ sha, attempt: n, failing: jobs });
  const posts = calls => calls.filter(c => c.opts?.method === 'POST');

  it('escalates instead of nudging when the last 3 attempts failed identically on an unchanged head', async () => {
    const history = [attempt('aaa', ['CI'], 3), attempt('aaa', ['CI'], 2), attempt('aaa', ['CI'], 1)];
    const { gh, calls } = mkGh([], { history });
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'escalated');
    assert.equal(result.results[0].reason, 'deterministic CI failure');
    assert.deepEqual(result.results[0].failing, ['CI']);
    // Same commit re-run: deterministic, but no rebase has been attempted.
    assert.equal(result.results[0].rebased, false);
    assert.deepEqual(result.summary, { nudged: 0, skipped: 0, escalated: 1, errors: 0 });
    assert.equal(posts(calls).length, 0);
  });

  // Inverted from the shipped behaviour (PR #343), which nudged here and so made
  // the guard a no-op in production. A moved head SHA is what a rebase *does*, so
  // an identical failing set across distinct SHAs proves rebasing already failed.
  it('escalates when the head SHA moved between the three identical failures (a rebase already failed)', async () => {
    const history = [attempt('ccc'), attempt('bbb'), attempt('aaa')];
    const { gh, calls } = mkGh([], { history });
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'escalated');
    assert.equal(result.results[0].reason, 'deterministic CI failure');
    assert.equal(result.results[0].rebased, true);
    assert.deepEqual(result.summary, { nudged: 0, skipped: 0, escalated: 1, errors: 0 });
    assert.equal(posts(calls).length, 0);
  });

  // The production regression: bonnie-wee-plot#429, nudged live at 2026-07-26T07:29Z
  // ("1 rebased, 0 skipped, 0 escalated") because the shipped predicate demanded an
  // unchanged head. Real shape — Dependabot rebased the branch six times on
  // 2026-07-20 between 08:09 and 08:33, `CI` failed on every one of the six SHAs
  // while `CodeQL` and `Dependabot auto-merge` passed on every one, so each
  // attempt's failing set is exactly ['CI'].
  it('escalates the real bonnie-wee-plot#429 history (six distinct SHAs, CI red on all)', async () => {
    const history = ['504b0a0f', '98f11007', '5507e492', 'ce89c0f3', '6cef23a5', '3e2fd15e']
      .map(sha => ({ sha, attempt: 1, failing: ['CI'] }));
    const { gh, calls } = mkGh([], { history, branch: 'dependabot/npm_and_yarn/linting-e7dfb5ad69' });
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'escalated');
    assert.equal(result.results[0].rebased, true);
    assert.deepEqual(result.results[0].failing, ['CI']);
    assert.deepEqual(result.summary, { nudged: 0, skipped: 0, escalated: 1, errors: 0 });
    assert.equal(posts(calls).length, 0);
  });

  it('nudges on only two failing attempts (below the 3-attempt evidence bar)', async () => {
    const { gh, calls } = mkGh([], { history: [attempt('aaa', ['CI'], 2), attempt('aaa', ['CI'], 1)] });
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'nudged');
    assert.equal(posts(calls).length, 1);
  });

  it('nudges on mixed pass/fail history — one clean attempt breaks determinism', async () => {
    const history = [attempt('aaa', ['CI'], 3), { sha: 'aaa', attempt: 2, failing: [] }, attempt('aaa', ['CI'], 1)];
    const { gh, calls } = mkGh([], { history });
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'nudged');
    assert.equal(posts(calls).length, 1);
  });

  it('nudges when the failing workflow set differs between attempts (flaky, not deterministic)', async () => {
    const history = [attempt('aaa', ['Lint'], 3), attempt('aaa', ['CI'], 2), attempt('aaa', ['Lint'], 1)];
    const { gh, calls } = mkGh([], { history });
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'nudged');
    assert.equal(posts(calls).length, 1);
  });

  // Fail OPEN on missing evidence: the guard only ever suppresses an action, so no
  // signal must leave the pre-existing behaviour intact rather than let one API
  // failure quietly disable the nudge for the whole portfolio.
  it('nudges when there is no CI signal at all (guard fails open)', async () => {
    const { gh, calls } = mkGh([], { history: [] });
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'nudged');
    assert.equal(posts(calls).length, 1);
  });

  it('nudges when the PR head branch cannot be read (guard fails open)', async () => {
    const calls = [];
    const gh = {
      request: async (path, opts) => {
        calls.push({ path, opts });
        if (/\/pulls\/\d+$/.test(path)) throw Object.assign(new Error('GitHub API GET /pulls/7: 404 not found'), { status: 404 });
        return {};
      },
      paginate: async () => [],
      prCiHistory: async () => { throw new Error('must not be reached without a head branch'); },
    };
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'nudged');
    assert.equal(posts(calls).length, 1);
  });

  it('reads CI history for the PR head branch, after the cheaper dedup check', async () => {
    const recent = new Date(Date.now() - 2 * 86400000).toISOString();
    const { gh, calls } = mkGh([{ body: '@dependabot rebase', created_at: recent }]);
    const result = await nudgeStaleDependabotPRs(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.results[0].status, 'skipped');
    // Already nudged → the guard's PR + history reads never happen.
    assert.equal(calls.some(c => c.path.startsWith('ci-history:')), false);
  });
});

describe('isDeterministicFailure', () => {
  const attempt = (sha, jobs = ['CI'], n = 1) => ({ sha, attempt: n, failing: jobs });

  it('true for three identical failing attempts on one head SHA', () => {
    assert.equal(isDeterministicFailure([attempt('a', ['CI'], 3), attempt('a', ['CI'], 2), attempt('a', ['CI'], 1)]), true);
  });

  // Inverted from PR #343, which returned false here. A moved head is what a
  // rebase produces, so an identical failing set across distinct SHAs is the
  // strongest available proof that another rebase is futile — not a disqualifier.
  it('true when the head SHA moved between the identical failures (rebase already tried)', () => {
    assert.equal(isDeterministicFailure([attempt('c'), attempt('b'), attempt('a')]), true);
  });

  it('true for the real bonnie-wee-plot#429 shape — six distinct SHAs, CI red on all', () => {
    const history = ['504b0a0f', '98f11007', '5507e492', 'ce89c0f3', '6cef23a5', '3e2fd15e']
      .map(sha => ({ sha, attempt: 1, failing: ['CI'] }));
    assert.equal(isDeterministicFailure(history), true);
  });

  it('compares the whole failing workflow set, not just its size', () => {
    const same = [attempt('a', ['CI', 'Lint'], 3), attempt('a', ['CI', 'Lint'], 2), attempt('a', ['CI', 'Lint'], 1)];
    const differing = [attempt('a', ['CI', 'Lint'], 3), attempt('a', ['CI', 'E2E'], 2), attempt('a', ['CI', 'Lint'], 1)];
    assert.equal(isDeterministicFailure(same), true);
    assert.equal(isDeterministicFailure(differing), false);
  });

  // A differing failing set still breaks determinism even across distinct SHAs:
  // that is a flaky suite, not a change CI provably cannot satisfy.
  it('false when the failing workflow set differs across distinct SHAs (flaky, not deterministic)', () => {
    assert.equal(isDeterministicFailure([attempt('c', ['Lint']), attempt('b', ['CI']), attempt('a', ['Lint'])]), false);
  });

  it('false on too few attempts, a clean attempt, or no history', () => {
    assert.equal(isDeterministicFailure([attempt('a', ['CI'], 2), attempt('a', ['CI'], 1)]), false);
    assert.equal(isDeterministicFailure([attempt('c'), attempt('b')]), false);
    assert.equal(isDeterministicFailure([attempt('a', ['CI'], 3), { sha: 'a', attempt: 2, failing: [] }, attempt('a', ['CI'], 1)]), false);
    assert.equal(isDeterministicFailure([attempt('c'), { sha: 'b', attempt: 1, failing: [] }, attempt('a')]), false);
    assert.equal(isDeterministicFailure([]), false);
  });

  it('false for three CLEAN attempts — a green PR is never a deterministic failure', () => {
    const clean = n => ({ sha: 'a', attempt: n, failing: [] });
    assert.equal(isDeterministicFailure([clean(3), clean(2), clean(1)]), false);
    // Green across rebases must stay green now that the SHA is not compared:
    // matching *empty* failing sets are not a matching failure signature.
    const cleanAt = sha => ({ sha, attempt: 1, failing: [] });
    assert.equal(isDeterministicFailure([cleanAt('c'), cleanAt('b'), cleanAt('a')]), false);
  });

  it('tolerates a malformed history without throwing', () => {
    assert.equal(isDeterministicFailure(null), false);
    assert.equal(isDeterministicFailure(undefined), false);
    assert.equal(isDeterministicFailure([null, null, null]), false);
    assert.equal(isDeterministicFailure([attempt('a'), null, attempt('a')]), false);
    assert.equal(isDeterministicFailure([{ sha: 'a' }, { sha: 'a' }, { sha: 'a' }]), false);
  });
});

describe('selectCopilotReviewTargets', () => {
  it('collects non-compliant repos from code-review-bot findings, dedups, ignores other tools', () => {
    const findings = [
      { type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['a', 'b', 'a'] },
      { type: 'standards-gap', tool: 'codeowners', nonCompliant: ['c'] },
      { type: 'dependabot-stale', repo: 'x' },
    ];
    assert.deepEqual(selectCopilotReviewTargets(findings, 5), ['a', 'b']);
  });

  it('drops invalid repo names', () => {
    const findings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['ok', 'bad name!'] }];
    assert.deepEqual(selectCopilotReviewTargets(findings, 5), ['ok']);
  });

  it('caps at maxPerRun', () => {
    const findings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['a', 'b', 'c'] }];
    assert.deepEqual(selectCopilotReviewTargets(findings, 2), ['a', 'b']);
  });

  it('returns [] when there are no code-review-bot findings', () => {
    assert.deepEqual(selectCopilotReviewTargets([{ type: 'standards-gap', tool: 'codeowners', nonCompliant: ['a'] }], 5), []);
  });
});

describe('buildCopilotReviewRuleset', () => {
  it('builds a scope-minimised default-branch ruleset carrying only the copilot rule', () => {
    const rs = buildCopilotReviewRuleset();
    assert.equal(rs.name, COPILOT_RULESET_NAME);
    assert.equal(rs.target, 'branch');
    assert.equal(rs.enforcement, 'active');
    assert.deepEqual(rs.conditions.ref_name.include, ['~DEFAULT_BRANCH']);
    assert.deepEqual(rs.conditions.ref_name.exclude, []);
    assert.equal(rs.rules.length, 1);
    assert.equal(rs.rules[0].type, 'copilot_code_review');
  });
});

describe('applyCopilotReviewRulesets', () => {
  const baseConfig = { limits: { apply_enabled: true } };
  const baseFindings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['repo-a'] }];

  it('refuses to run when apply_enabled is not set', async () => {
    const calls = [];
    const gh = { request: async (p, o) => { calls.push({ p, o }); return {}; }, paginate: async () => [] };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, { limits: {} }, { dryRun: false });
    assert.equal(result.status, 'refused');
    assert.equal(calls.length, 0);
  });

  it('dry-run previews the exact payload and makes no writes', async () => {
    const calls = [];
    const gh = { request: async (p, o) => { calls.push({ p, o }); return {}; }, paginate: async () => [] };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(result.targets.length, 1);
    assert.equal(result.ruleset.rules[0].type, 'copilot_code_review');
    assert.equal(calls.length, 0);
  });

  it('dry-run fail-closed: undefined dryRun stays dry-run', async () => {
    const gh = { request: async () => ({}), paginate: async () => [] };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, baseConfig, {});
    assert.equal(result.status, 'dry-run');
  });

  it('creates the ruleset when live and none exists', async () => {
    const calls = [];
    const gh = {
      paginate: async () => [],
      request: async (path, opts) => { calls.push({ path, method: opts?.method }); return {}; },
    };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.summary, { created: 1, skipped: 0, errors: 0, unreadable: 0 });
    const post = calls.find(c => c.method === 'POST');
    assert.ok(post && post.path === '/repos/owner/repo-a/rulesets', 'POSTs the ruleset to the repo');
  });

  it('skips a repo that already has an active Copilot ruleset (live idempotency, no duplicate)', async () => {
    const posts = [];
    const gh = {
      paginate: async (path) => (path.endsWith('/rulesets') ? [{ id: 9, enforcement: 'active' }] : []),
      request: async (path, opts) => {
        if (opts?.method === 'POST') posts.push(path);
        if (path.match(/\/rulesets\/\d+$/)) return { id: 9, rules: [{ type: 'copilot_code_review' }] };
        return {};
      },
    };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.summary, { created: 0, skipped: 1, errors: 0, unreadable: 0 });
    assert.equal(posts.length, 0, 'must not POST a duplicate ruleset');
  });

  it('fails closed and writes nothing when the ruleset state cannot be read', async () => {
    // The write-consequence case. hasActiveCopilotReviewRuleset is tri-state,
    // and `null` is FALSY — so a bare truthiness guard read "could not
    // determine" as "not enabled" and POSTed, which is how a duplicate ruleset
    // lands on a repo that already had one. Only an explicit false authorises
    // the write.
    const posts = [];
    const gh = {
      paginate: async () => { throw Object.assign(new Error('GitHub API GET /rulesets: 403'), { status: 403 }); },
      request: async (path, opts) => {
        if (opts?.method === 'POST') posts.push(path);
        return {};
      },
    };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.summary, { created: 0, skipped: 1, errors: 0, unreadable: 1 });
    assert.equal(posts.length, 0, 'an unreadable state must never authorise a write');
    assert.equal(result.results[0].reason, 'ruleset state unreadable');
  });

  it('reports unreadable repos separately so an inert run is not a clean success', async () => {
    // apply.yml prints this summary as its run notice. Without the separate
    // count, a run where NOTHING could be read is byte-identical to a run where
    // every repo was already enabled — so the operator reads success while the
    // standard is silently never applied, week after week.
    const gh = {
      paginate: async () => { throw Object.assign(new Error('GitHub API GET /rulesets: 403'), { status: 403 }); },
      request: async () => ({}),
    };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.summary.unreadable, 1);
    assert.notEqual(result.summary.unreadable, 0, 'must not look like a healthy no-op');
  });

  it('caps the writes after the live read, so enabled repos do not hold the cap', async () => {
    const findings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['on1', 'on2', 'off1', 'off2'] }];
    const posts = [];
    const gh = {
      paginate: async (path) => (path.includes('/on') && path.endsWith('/rulesets') ? [{ id: 9, enforcement: 'active' }] : []),
      request: async (path, opts) => {
        if (opts?.method === 'POST') posts.push(path);
        if (path.match(/\/rulesets\/\d+$/)) return { id: 9, rules: [{ type: 'copilot_code_review' }] };
        return {};
      },
    };
    await applyCopilotReviewRulesets(gh, 'owner', findings, baseConfig, { dryRun: false, maxPerRun: 1 });
    assert.deepEqual(posts, ['/repos/owner/off1/rulesets']);
  });

  it('dry-run names the repos a live run writes to, past enabled ones', async () => {
    const findings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['on1', 'off1', 'off2'] }];
    const gh = {
      paginate: async (path) => (path.includes('/on') ? [{ id: 9, enforcement: 'active' }] : []),
      request: async (path, opts) => {
        assert.equal(opts, undefined, 'a dry run must not write');
        return { id: 9, rules: [{ type: 'copilot_code_review' }] };
      },
    };
    const result = await applyCopilotReviewRulesets(gh, 'owner', findings, baseConfig, { dryRun: true, maxPerRun: 1 });
    assert.deepEqual(result.targets, ['off1']);
  });

  it('counts a failed write against the cap', async () => {
    const findings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['a', 'b'] }];
    const gh = { paginate: async () => [], request: async () => { throw new Error('403'); } };
    const result = await applyCopilotReviewRulesets(gh, 'owner', findings, baseConfig, { dryRun: false, maxPerRun: 1 });
    assert.deepEqual(result.summary, { created: 0, skipped: 0, errors: 1, unreadable: 0 });
  });

  it('does not let an unreadable repo spend a slot of the cap', async () => {
    const findings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['bad', 'off1'] }];
    const gh = {
      paginate: async (path) => { if (path.includes('/bad/')) throw new Error('403'); return []; },
      request: async () => ({}),
    };
    const result = await applyCopilotReviewRulesets(gh, 'owner', findings, baseConfig, { dryRun: false, maxPerRun: 1 });
    assert.deepEqual(result.summary, { created: 1, skipped: 1, errors: 0, unreadable: 1 });
  });

  it('bounds the live reads when nothing needs a write', async () => {
    const findings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: Array.from({ length: 101 }, (_, i) => `repo-${i}`) }];
    let reads = 0;
    const gh = {
      paginate: async () => { reads++; return [{ id: 9, enforcement: 'active' }]; },
      request: async () => ({ id: 9, rules: [{ type: 'copilot_code_review' }] }),
    };
    await applyCopilotReviewRulesets(gh, 'owner', findings, baseConfig, { dryRun: false });
    assert.equal(reads, 100);
  });

  it('isolates a per-repo write error and continues to the next repo', async () => {
    const findings = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['repo-a', 'repo-b'] }];
    const gh = {
      paginate: async () => [],
      request: async (path, opts) => {
        if (opts?.method === 'POST' && path.includes('/repo-a/')) throw new Error('403 administration: write required');
        return {};
      },
    };
    const result = await applyCopilotReviewRulesets(gh, 'owner', findings, baseConfig, { dryRun: false });
    assert.deepEqual(result.summary, { created: 1, skipped: 0, errors: 1, unreadable: 0 });
  });

  it('scheduled run skips: code-review-bot is not on the apply-schedule allow-list', async () => {
    const gh = { paginate: async () => [], request: async () => ({}) };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, baseConfig, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'skipped-unscheduled');
  });

  it('scheduled run acts when code-review-bot is allow-listed', async () => {
    const gh = { paginate: async () => [], request: async () => ({}) };
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'code-review-bot': true } };
    const result = await applyCopilotReviewRulesets(gh, 'owner', baseFindings, config, { dryRun: true, scheduled: true });
    assert.equal(result.status, 'dry-run');
  });
});

describe('findButlerCopilotRuleset / removeCopilotReviewRuleset', () => {
  it('finds the butler ruleset id by its distinctive name', async () => {
    const gh = { paginate: async () => [{ id: 3, name: 'other' }, { id: 5, name: COPILOT_RULESET_NAME }], request: async () => ({}) };
    assert.equal(await findButlerCopilotRuleset(gh, 'owner', 'repo-a'), 5);
  });

  it('returns null when no butler ruleset is present', async () => {
    const gh = { paginate: async () => [{ id: 3, name: 'other' }], request: async () => ({}) };
    assert.equal(await findButlerCopilotRuleset(gh, 'owner', 'repo-a'), null);
  });

  it('deletes only the butler-named ruleset', async () => {
    const calls = [];
    const gh = {
      paginate: async () => [{ id: 5, name: COPILOT_RULESET_NAME }],
      request: async (path, opts) => {
        calls.push({ path, method: opts?.method });
        if (path.endsWith('/rulesets/5') && opts?.method !== 'DELETE') return { id: 5, name: COPILOT_RULESET_NAME, rules: [] };
        return {};
      },
    };
    const result = await removeCopilotReviewRuleset(gh, 'owner', 'repo-a');
    assert.equal(result.status, 'removed');
    assert.ok(calls.some(c => c.method === 'DELETE' && c.path === '/repos/owner/repo-a/rulesets/5'));
  });

  it('skips deletion when no butler ruleset is present', async () => {
    const gh = { paginate: async () => [{ id: 5, name: 'someone-elses-ruleset' }], request: async () => ({}) };
    const result = await removeCopilotReviewRuleset(gh, 'owner', 'repo-a');
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no butler ruleset');
  });

  it('reports an error, not a clean skip, when the ruleset list cannot be read', async () => {
    // The rollback path's worst failure: findButlerCopilotRuleset used to
    // collapse "unreadable" into the same null as "absent", so an operator
    // running the ADR-009 reversal on a repo whose ruleset is still LIVE read
    // `skipped: no butler ruleset` and believed it was gone.
    const gh = {
      paginate: async () => { throw Object.assign(new Error('GitHub API GET /rulesets: 403'), { status: 403 }); },
      request: async () => ({}),
    };
    const result = await removeCopilotReviewRuleset(gh, 'owner', 'repo-a');
    assert.equal(result.status, 'error');
    assert.notEqual(result.reason, 'no butler ruleset');
  });

  it('returns a structured error (does not throw) when a delete API call fails', async () => {
    const gh = {
      paginate: async () => [{ id: 5, name: COPILOT_RULESET_NAME }],
      request: async (path, opts) => {
        if (opts?.method === 'DELETE') throw new Error('500 server error');
        if (path.endsWith('/rulesets/5')) return { id: 5, name: COPILOT_RULESET_NAME, rules: [] };
        return {};
      },
    };
    const result = await removeCopilotReviewRuleset(gh, 'owner', 'repo-a');
    assert.equal(result.status, 'error');
    assert.match(result.error, /500/);
  });

  it('refuses to delete when the detail name does not match (defensive double-guard)', async () => {
    const deletes = [];
    const gh = {
      paginate: async () => [{ id: 5, name: COPILOT_RULESET_NAME }],
      request: async (path, opts) => {
        if (opts?.method === 'DELETE') { deletes.push(path); return {}; }
        if (path.endsWith('/rulesets/5')) return { id: 5, name: 'tampered', rules: [] };
        return {};
      },
    };
    const result = await removeCopilotReviewRuleset(gh, 'owner', 'repo-a');
    assert.equal(result.status, 'skipped');
    assert.equal(deletes.length, 0, 'never DELETEs a non-butler-named ruleset');
  });
});

describe('selectDependabotSecurityTargets', () => {
  it('collects repos from dependabot-sourced open-vulnerability findings, dedups', () => {
    const findings = [
      { type: 'open-vulnerability', repo: 'a', sources: ['dependabot'] },
      { type: 'open-vulnerability', repo: 'b', sources: ['dependabot', 'code-scanning'] },
      { type: 'open-vulnerability', repo: 'a', sources: ['dependabot'] },
    ];
    assert.deepEqual(selectDependabotSecurityTargets(findings, 5), ['a', 'b']);
  });

  it('excludes findings not sourced from dependabot (code-scanning / secret-scanning only)', () => {
    const findings = [
      { type: 'open-vulnerability', repo: 'code', sources: ['code-scanning'] },
      { type: 'open-vulnerability', repo: 'secret', sources: ['secret-scanning'] },
      { type: 'open-vulnerability', repo: 'dep', sources: ['dependabot'] },
    ];
    assert.deepEqual(selectDependabotSecurityTargets(findings, 5), ['dep']);
  });

  it('ignores other finding types', () => {
    const findings = [
      { type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['x'] },
      { type: 'dependabot-stale', repo: 'y' },
      { type: 'open-vulnerability', repo: 'z', sources: ['dependabot'] },
    ];
    assert.deepEqual(selectDependabotSecurityTargets(findings, 5), ['z']);
  });

  it('drops invalid repo names', () => {
    const findings = [
      { type: 'open-vulnerability', repo: 'ok', sources: ['dependabot'] },
      { type: 'open-vulnerability', repo: 'bad name!', sources: ['dependabot'] },
    ];
    assert.deepEqual(selectDependabotSecurityTargets(findings, 5), ['ok']);
  });

  it('caps at maxPerRun', () => {
    const findings = [
      { type: 'open-vulnerability', repo: 'a', sources: ['dependabot'] },
      { type: 'open-vulnerability', repo: 'b', sources: ['dependabot'] },
      { type: 'open-vulnerability', repo: 'c', sources: ['dependabot'] },
    ];
    assert.deepEqual(selectDependabotSecurityTargets(findings, 2), ['a', 'b']);
  });

  it('handles missing/malformed sources gracefully', () => {
    const findings = [
      { type: 'open-vulnerability', repo: 'nosrc' },
      { type: 'open-vulnerability', repo: 'nullsrc', sources: null },
      { type: 'open-vulnerability', repo: 'ok', sources: ['dependabot'] },
    ];
    assert.deepEqual(selectDependabotSecurityTargets(findings, 5), ['ok']);
  });
});

describe('applyDependabotSecurityUpdates', () => {
  const baseConfig = { limits: { apply_enabled: true } };
  const baseFindings = [{ type: 'open-vulnerability', repo: 'repo-a', sources: ['dependabot'] }];

  it('refuses to run when apply_enabled is not set', async () => {
    const calls = [];
    const gh = { request: async (p, o) => { calls.push({ p, o }); return {}; } };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, { limits: {} }, { dryRun: false });
    assert.equal(result.status, 'refused');
    assert.equal(calls.length, 0);
  });

  it('dry-run previews the would-enable targets and makes no writes (GET reads only)', async () => {
    const writes = [];
    const gh = {
      request: async (path, opts) => {
        if (opts?.method === 'PUT' || opts?.method === 'DELETE') writes.push(path);
        if (!opts?.method || opts.method === 'GET') return { enabled: false, paused: false };
        return null;
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.deepEqual(result.targets, ['repo-a']);
    assert.equal(writes.length, 0, 'a dry-run performs no PUT/DELETE writes');
  });

  it('dry-run preview skips an already-enabled repo (accurate audit record)', async () => {
    const findings = [
      { type: 'open-vulnerability', repo: 'off', sources: ['dependabot'] },
      { type: 'open-vulnerability', repo: 'on', sources: ['dependabot'] },
    ];
    const gh = {
      request: async (path, opts) => {
        if (!opts?.method || opts.method === 'GET') {
          return { enabled: path.includes('/on/'), paused: false };
        }
        return null;
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun: true });
    assert.deepEqual(result.targets, ['off'], 'preview lists only the repo that would actually be enabled');
    assert.equal(result.summary.skipped, 1);
    assert.equal(result.summary.wouldEnable, 1);
  });

  it('dry-run fail-closed: undefined dryRun stays dry-run', async () => {
    const gh = { request: async (p, o) => ((!o?.method || o.method === 'GET') ? { enabled: false, paused: false } : null) };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, {});
    assert.equal(result.status, 'dry-run');
  });

  it('enables (PUTs alerts then fixes) when live and not already enabled', async () => {
    const calls = [];
    const gh = {
      request: async (path, opts) => {
        calls.push({ path, method: opts?.method });
        // GET state: not enabled, not paused.
        if (!opts?.method || opts.method === 'GET') return { enabled: false, paused: false };
        return null; // 204 writes
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.summary, { enabled: 1, skipped: 0, errors: 0 });
    const puts = calls.filter(c => c.method === 'PUT').map(c => c.path);
    assert.deepEqual(puts, [
      '/repos/owner/repo-a/vulnerability-alerts',
      '/repos/owner/repo-a/automated-security-fixes',
    ], 'PUTs vulnerability-alerts before automated-security-fixes');
  });

  it('idempotency: skips (no PUT) when already enabled', async () => {
    const puts = [];
    const gh = {
      request: async (path, opts) => {
        if (opts?.method === 'PUT') puts.push(path);
        if (!opts?.method || opts.method === 'GET') return { enabled: true, paused: false };
        return null;
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.deepEqual(result.summary, { enabled: 0, skipped: 1, errors: 0 });
    assert.equal(puts.length, 0, 'must not PUT when already enabled');
  });

  it('idempotency: skips (no PUT) when paused — respects a deliberate human/GitHub state', async () => {
    const puts = [];
    const gh = {
      request: async (path, opts) => {
        if (opts?.method === 'PUT') puts.push(path);
        if (!opts?.method || opts.method === 'GET') return { enabled: false, paused: true };
        return null;
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.deepEqual(result.summary, { enabled: 0, skipped: 1, errors: 0 });
    assert.equal(result.results[0].reason, 'paused');
    assert.equal(puts.length, 0, 'must not re-enable a paused repo');
  });

  it('caps the writes after the live read, so enabled repos do not hold the cap', async () => {
    const findings = ['on1', 'on2', 'off1', 'off2', 'off3'].map(repo => ({ type: 'open-vulnerability', repo, sources: ['dependabot'] }));
    for (const dryRun of [true, false]) {
      const reads = [];
      const gh = {
        request: async (path, opts) => {
          if (opts?.method === 'PUT') return null;
          reads.push(path);
          return { enabled: path.includes('/on'), paused: false };
        },
      };
      const result = await applyDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun, maxPerRun: 2 });
      const written = result.results.filter(r => r.status === (dryRun ? 'would-enable' : 'enabled')).map(r => r.repo);
      assert.deepEqual(written, ['off1', 'off2']);
      assert.equal(reads.length, 4, 'stops reading once the cap is used up');
    }
  });

  it('counts a failed write against the cap', async () => {
    const findings = ['a', 'b'].map(repo => ({ type: 'open-vulnerability', repo, sources: ['dependabot'] }));
    const gh = {
      request: async (path, opts) => {
        if (opts?.method === 'PUT') throw new Error('403');
        return { enabled: false, paused: false };
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun: false, maxPerRun: 1 });
    assert.deepEqual(result.summary, { enabled: 0, skipped: 0, errors: 1 });
  });

  it('does not let an unreadable repo spend a slot of the cap', async () => {
    const findings = ['bad', 'off1'].map(repo => ({ type: 'open-vulnerability', repo, sources: ['dependabot'] }));
    const gh = {
      request: async (path, opts) => {
        if (opts?.method === 'PUT') return null;
        if (path.includes('/bad/')) throw new Error('403');
        return { enabled: false, paused: false };
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun: false, maxPerRun: 1 });
    assert.deepEqual(result.summary, { enabled: 1, skipped: 1, errors: 0 });
  });

  it('bounds the live reads when nothing needs a write', async () => {
    const findings = Array.from({ length: 101 }, (_, i) => ({ type: 'open-vulnerability', repo: `repo-${i}`, sources: ['dependabot'] }));
    let reads = 0;
    const gh = { request: async () => { reads++; return { enabled: true, paused: false }; } };
    await applyDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun: false });
    assert.equal(reads, 100);
  });

  it('isolates a per-repo write error and continues to the next repo', async () => {
    const findings = [
      { type: 'open-vulnerability', repo: 'repo-a', sources: ['dependabot'] },
      { type: 'open-vulnerability', repo: 'repo-b', sources: ['dependabot'] },
    ];
    const gh = {
      request: async (path, opts) => {
        if (!opts?.method || opts.method === 'GET') return { enabled: false, paused: false };
        if (opts.method === 'PUT' && path.includes('/repo-a/')) throw new Error('403 administration: write required');
        return null;
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun: false });
    assert.deepEqual(result.summary, { enabled: 1, skipped: 0, errors: 1 });
  });

  it('fails closed (skips, no PUT) when the live state is unreadable', async () => {
    // getAutomatedSecurityFixesState returns null on any GET error (no scope,
    // transient, feature unavailable). We cannot confirm the repo is not paused,
    // so we must never write blind — skip rather than risk overriding a pause.
    const puts = [];
    const gh = {
      request: async (path, opts) => {
        if (opts?.method === 'PUT') { puts.push(path); return null; }
        throw new Error('403 no admin scope'); // GET fails → state null
      },
    };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.deepEqual(result.summary, { enabled: 0, skipped: 1, errors: 0 });
    assert.equal(result.results[0].reason, 'state unreadable');
    assert.equal(puts.length, 0, 'must not PUT when it cannot confirm current state');
  });

  it('scheduled run ALWAYS skips — fenced off the no-human path by construction (ADR-012)', async () => {
    const gh = { request: async () => ({}) };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'skipped-unscheduled');
  });

  it('scheduled run skips even when someone puts it on the apply-schedule allow-list (never allow-listable)', async () => {
    const gh = { request: async () => ({}) };
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'dependabot-security': true } };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', baseFindings, config, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'skipped-unscheduled', 'the allow-list must NOT be able to promote this class');
  });

  it('is auto-merge-ineligible by construction (no TEMPLATES entry)', () => {
    // Even if mistakenly allow-listed for auto-merge, the settings write can never
    // enter the auto-merge path — isAutoMergeAllowed requires a TEMPLATES entry.
    assert.equal(isAutoMergeAllowed({ 'dependabot-security': true }, 'dependabot-security'), false);
  });

  it('flags a stale snapshot in the preview: finding said autofix ON but the live read says OFF (ADR-012 Phase 3)', async () => {
    // The finding's autofixEnabled annotation (OBSERVE snapshot) claims the repo is
    // already enabled, but the live read disagrees — the LIVE read wins the write
    // decision (repo still gets enabled) and the divergence is surfaced.
    const findings = [{ type: 'open-vulnerability', repo: 'repo-a', sources: ['dependabot'], autofixEnabled: true }];
    const gh = { request: async (path, opts) => ((!opts?.method || opts.method === 'GET') ? { enabled: false, paused: false } : null) };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun: true });
    assert.deepEqual(result.targets, ['repo-a'], 'live read wins: repo still previews as would-enable');
    assert.equal(result.results[0].snapshotStale, true, 'the snapshot/live divergence is flagged');
  });

  it('does not flag a stale snapshot when snapshot and live read agree', async () => {
    const findings = [{ type: 'open-vulnerability', repo: 'repo-a', sources: ['dependabot'], autofixEnabled: false }];
    const gh = { request: async (path, opts) => ((!opts?.method || opts.method === 'GET') ? { enabled: false, paused: false } : null) };
    const result = await applyDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun: true });
    assert.ok(!('snapshotStale' in result.results[0]), 'no stale flag when snapshot matches live');
  });
});

describe('removeDependabotSecurityUpdates', () => {
  it('DELETEs automated-security-fixes and reports removed', async () => {
    const calls = [];
    const gh = { request: async (path, opts) => { calls.push({ path, method: opts?.method }); return null; } };
    const result = await removeDependabotSecurityUpdates(gh, 'owner', 'repo-a');
    assert.equal(result.status, 'removed');
    assert.ok(calls.some(c => c.method === 'DELETE' && c.path === '/repos/owner/repo-a/automated-security-fixes'));
  });

  it('returns a structured error (does not throw) when the DELETE fails', async () => {
    const gh = { request: async () => { throw new Error('500 server error'); } };
    const result = await removeDependabotSecurityUpdates(gh, 'owner', 'repo-a');
    assert.equal(result.status, 'error');
    assert.match(result.error, /500/);
  });
});

describe('disableDependabotSecurityUpdates (dependabot-security-off reversibility dispatch)', () => {
  const baseConfig = { limits: { apply_enabled: true } };
  const baseFindings = [
    { type: 'open-vulnerability', repo: 'repo-a', sources: ['dependabot'] },
    { type: 'open-vulnerability', repo: 'repo-b', sources: ['dependabot'] },
  ];

  it('refuses to run when apply_enabled is not set (Gate 3)', async () => {
    const calls = [];
    const gh = { request: async (p, o) => { calls.push({ p, o }); return null; } };
    const result = await disableDependabotSecurityUpdates(gh, 'owner', baseFindings, { limits: {} }, { dryRun: false });
    assert.equal(result.status, 'refused');
    assert.equal(calls.length, 0, 'no DELETE when refused');
  });

  it('dry-run previews the would-remove targets and makes no DELETE (Gate 2 fail-closed)', async () => {
    const writes = [];
    const gh = { request: async (path, opts) => { if (opts?.method === 'DELETE') writes.push(path); return null; } };
    const result = await disableDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.deepEqual(result.targets, ['repo-a', 'repo-b']);
    assert.equal(result.summary.wouldRemove, 2);
    assert.equal(writes.length, 0, 'a dry-run performs no DELETE');
  });

  it('undefined dryRun stays dry-run (fail-closed)', async () => {
    const writes = [];
    const gh = { request: async (path, opts) => { if (opts?.method === 'DELETE') writes.push(path); return null; } };
    const result = await disableDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, {});
    assert.equal(result.status, 'dry-run');
    assert.equal(writes.length, 0);
  });

  it('DELETEs automated-security-fixes on every target when live', async () => {
    const deletes = [];
    const gh = { request: async (path, opts) => { if (opts?.method === 'DELETE') deletes.push(path); return null; } };
    const result = await disableDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.summary, { removed: 2, errors: 0 });
    assert.deepEqual(deletes, [
      '/repos/owner/repo-a/automated-security-fixes',
      '/repos/owner/repo-b/automated-security-fixes',
    ]);
  });

  it('isolates a per-repo DELETE error and continues to the next repo', async () => {
    const gh = {
      request: async (path, opts) => {
        if (opts?.method === 'DELETE' && path.includes('/repo-a/')) throw new Error('403 administration: write required');
        return null;
      },
    };
    const result = await disableDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: false });
    assert.deepEqual(result.summary, { removed: 1, errors: 1 });
  });

  it('scheduled run ALWAYS skips — fenced off the no-human path by construction (ADR-012)', async () => {
    const gh = { request: async () => { throw new Error('should never be called'); } };
    const result = await disableDependabotSecurityUpdates(gh, 'owner', baseFindings, baseConfig, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'skipped-unscheduled');
  });

  it('scheduled run skips even when someone allow-lists it (never allow-listable — the reversal inherits the enable fence)', async () => {
    const gh = { request: async () => { throw new Error('should never be called'); } };
    const config = { limits: { apply_enabled: true }, 'apply-schedule': { 'dependabot-security-off': true } };
    const result = await disableDependabotSecurityUpdates(gh, 'owner', baseFindings, config, { dryRun: false, scheduled: true });
    assert.equal(result.status, 'skipped-unscheduled');
  });

  it('is auto-merge-ineligible by construction (no TEMPLATES entry)', () => {
    assert.equal(isAutoMergeAllowed({ 'dependabot-security-off': true }, 'dependabot-security-off'), false);
  });

  it('honours the per-run cap and repo-name validation via the shared target selection', async () => {
    const gh = { request: async () => null };
    const findings = [
      { type: 'open-vulnerability', repo: 'valid-a', sources: ['dependabot'] },
      { type: 'open-vulnerability', repo: 'bad name!', sources: ['dependabot'] }, // invalid → dropped
      { type: 'open-vulnerability', repo: 'valid-b', sources: ['dependabot'] },
      { type: 'open-vulnerability', repo: 'valid-c', sources: ['dependabot'] },
    ];
    const result = await disableDependabotSecurityUpdates(gh, 'owner', findings, baseConfig, { dryRun: true, maxPerRun: 2 });
    assert.deepEqual(result.targets, ['valid-a', 'valid-b'], 'invalid name dropped, capped at 2');
  });
});

describe('isAutoMergeAllowed', () => {
  it('true only when the tool is BOTH allow-listed AND a deterministic template tool', () => {
    assert.equal(isAutoMergeAllowed({ 'dependabot-actions': true }, 'dependabot-actions'), true);
    assert.equal(isAutoMergeAllowed({ 'dependabot-actions': 'true' }, 'dependabot-actions'), true, 'tolerates quoted true');
    assert.equal(isAutoMergeAllowed({ 'code-scanning': true }, 'dependabot-actions'), false, 'not in allow-list');
    assert.equal(isAutoMergeAllowed({ 'dependabot-actions': false }, 'dependabot-actions'), false);
    assert.equal(isAutoMergeAllowed({}, 'dependabot-actions'), false);
    assert.equal(isAutoMergeAllowed(undefined, 'dependabot-actions'), false);
  });

  it('excludes non-template classes even when explicitly allow-listed', () => {
    // settings write — no file PR exists to merge
    assert.equal(isAutoMergeAllowed({ 'code-review-bot': true }, 'code-review-bot'), false);
    // the stale-PR nudge — not a templated PR
    assert.equal(isAutoMergeAllowed({ 'dependabot-rebase': true }, 'dependabot-rebase'), false);
    // an arbitrary unknown tool
    assert.equal(isAutoMergeAllowed({ 'made-up': true }, 'made-up'), false);
  });

  it('leaves osv-scanner default-closed despite it having a template', () => {
    // The class ships manual-dispatch-only and earns promotion later on the
    // usual ADR-007 per-class track record; the empty allow-list is what keeps
    // it off the auto-merge path, so pin that rather than assume it.
    assert.equal(isAutoMergeAllowed({}, 'osv-scanner'), false);
    assert.equal(isAutoMergeAllowed(undefined, 'osv-scanner'), false);
    assert.equal(isAutoMergeAllowed({ 'osv-scanner': false }, 'osv-scanner'), false);
  });
});

describe('autoMergeGovernancePRs', () => {
  const cfg = (automerge = {}) => ({ limits: { apply_enabled: true }, 'apply-automerge': automerge });
  const findings = [
    { type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-a'] },
    { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-b'] },
  ];

  const BOT = 'repo-butler-app[bot]';
  const ROOT = [{ name: 'package.json' }, { name: 'README.md' }];
  // What the butler generates for (tool) on a repo whose root is ROOT — the
  // content a genuine apply PR carries.
  const templateFor = tool => generateTemplate(tool, null, 'owner', ROOT.map(f => f.name));

  // Mock client: `open` maps "<repo>:<tool>" → array of open apply PRs.
  // `detailBody` is the PR-detail body returned by request(); defaults to a string
  // carrying the butler marker so the identity guard passes for legit PRs.
  // By default every PR is a genuine one: opened by the App's bot from a branch
  // of the target repo, changing exactly the generated template file. `user`,
  // `headRepo`, `files`, `fileContent` and `detailSha` each break one of those.
  function mkGh({
    open = {}, green = true, mergeable = true, mergeConfirmed = true,
    detailBody = `templated apply PR\n*${APPLY_PR_MARKER}(...)*`, merges = [],
    user = { login: BOT, type: 'Bot' }, headRepo = null, files = null, fileContent = null, detailSha = null,
    filesError = false, calls = [],
  } = {}) {
    const find = (repo, number) => {
      for (const [key, prs] of Object.entries(open)) {
        const [r, tool] = key.split(':');
        const pr = r === repo ? prs.find(p => p.number === number) : null;
        if (pr) return { pr, tool };
      }
      return null;
    };
    return {
      paginate: async (path, opts) => {
        calls.push(path);
        const filesOf = path.match(/\/repos\/[^/]+\/([^/]+)\/pulls\/(\d+)\/files$/);
        if (filesOf) {
          if (filesError) throw Object.assign(new Error('GitHub API GET files: 500'), { status: 500 });
          if (files) return files;
          const hit = find(filesOf[1], Number(filesOf[2]));
          return [{ filename: templateFor(hit.tool).path, status: 'added' }];
        }
        const head = opts?.params?.head || '';
        const tool = (head.match(/repo-butler\/apply-(.+)$/) || [])[1] || null;
        const repo = (path.match(/\/repos\/[^/]+\/([^/]+)\/pulls/) || [])[1] || null;
        const prs = open[`${repo}:${tool}`] || [];
        // Mirror GitHub: returned PRs carry head.ref = the queried branch unless
        // the fixture sets its own ref (used to exercise the branch-ref guard).
        return prs.map(p => ({ ...p, head: { ...(p.head || {}), ref: p.head?.ref ?? `repo-butler/apply-${tool}` } }));
      },
      request: async (path, opts) => {
        calls.push(path);
        const detailOf = path.match(/\/repos\/[^/]+\/([^/]+)\/pulls\/(\d+)$/);
        if (detailOf) {
          const hit = find(detailOf[1], Number(detailOf[2]));
          return {
            mergeable, body: detailBody, user,
            head: { sha: detailSha ?? hit?.pr.head?.sha, repo: { full_name: headRepo ?? `owner/${detailOf[1]}` } },
            base: { ref: 'main' },
          };
        }
        const contentsOf = path.match(/\/repos\/[^/]+\/([^/]+)\/contents\/(.*)$/);
        if (contentsOf && contentsOf[2] === '') return ROOT;
        if (contentsOf) {
          // The file as it stands at the PR head the caller asked for.
          const entry = Object.entries(open).find(([key, prs]) => key.startsWith(`${contentsOf[1]}:`) && prs.some(p => p.head?.sha === opts?.params?.ref));
          const tool = entry ? entry[0].split(':')[1] : null;
          const text = fileContent ?? (tool ? templateFor(tool).content : '');
          return { encoding: 'base64', content: Buffer.from(text).toString('base64') };
        }
        throw new Error(`unexpected request ${path}`);
      },
      prCiGreen: async () => green,
      mergePR: async (owner, repo, number, mopts) => {
        merges.push({ repo, number, ...mopts });
        return { merged: mergeConfirmed, sha: mergeConfirmed ? 'sha-merged' : undefined };
      },
    };
  }

  it('empty apply-automerge → no merges (default-closed)', async () => {
    const merges = [];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({}), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.merged, 0);
    assert.equal(merges.length, 0);
  });

  it('merges only the allow-listed template class; leaves other apply PRs untouched', async () => {
    const merges = [];
    const gh = mkGh({
      open: {
        'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }],
        'repo-b:code-scanning': [{ number: 9, head: { sha: 'h9' } }],
      },
      merges,
    });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.merged, 1);
    assert.equal(merges.length, 1);
    assert.equal(merges[0].repo, 'repo-a');
    assert.equal(merges[0].number, 7);
    assert.equal(merges[0].method, 'squash');
    assert.ok(!merges.some(m => m.number === 9), 'code-scanning PR is not allow-listed and must be left open');
  });

  it('records the merge SHA in the result', async () => {
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] } });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    const merged = r.results.find(x => x.status === 'merged');
    assert.equal(merged.mergeSha, 'sha-merged');
    assert.equal(merged.number, 7);
  });

  it('skips (does not merge) a PR whose CI is not green', async () => {
    const merges = [];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, green: false, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.merged, 0);
    assert.equal(merges.length, 0);
    assert.equal(r.results[0].status, 'skipped');
    assert.match(r.results[0].reason, /CI not green/);
  });

  it('skips a PR GitHub reports as not mergeable', async () => {
    const merges = [];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, mergeable: false, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(merges.length, 0);
    assert.match(r.results[0].reason, /not mergeable/);
  });

  it('skips when there is no open apply PR for an allow-listed class', async () => {
    const gh = mkGh({ open: {} });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.merged, 0);
    assert.equal(r.results[0].status, 'skipped');
    assert.match(r.results[0].reason, /no open apply PR/);
  });

  it('never eligible: an agent-executor finding for a template tool', async () => {
    const merges = [];
    const agentFindings = [{ type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['repo-a'], remediation: { executor: 'agent' } }];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', agentFindings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.merged, 0);
    assert.equal(merges.length, 0);
  });

  it('never eligible: a non-template tool even if allow-listed', async () => {
    const merges = [];
    const nonTmpl = [{ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['repo-a'] }];
    const gh = mkGh({ open: { 'repo-a:code-review-bot': [{ number: 7, head: { sha: 'h7' } }] }, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', nonTmpl, cfg({ 'code-review-bot': true }), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.merged, 0);
    assert.equal(merges.length, 0);
  });

  it('refuses when apply_enabled is not true (system-wide kill switch)', async () => {
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] } });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, { limits: { apply_enabled: false }, 'apply-automerge': { 'dependabot-actions': true } }, { botLogin: BOT, dryRun: false });
    assert.equal(r.status, 'refused');
  });

  it('dry-run fail-closed: reports the would-merge set, performs no merge', async () => {
    const merges = [];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: true });
    assert.equal(r.status, 'dry-run');
    assert.equal(merges.length, 0);
    assert.equal(r.summary.wouldMerge, 1);
    assert.equal(r.results.find(x => x.status === 'would-merge').number, 7);
  });

  it('dry-run is fail-closed for a non-false value (empty string)', async () => {
    const merges = [];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: '' });
    assert.equal(r.status, 'dry-run');
    assert.equal(merges.length, 0);
  });

  it('caps merges per tool via apply-cap / global cap', async () => {
    const merges = [];
    const manyFindings = [{ type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['r1', 'r2', 'r3'] }];
    const open = {
      'r1:dependabot-actions': [{ number: 1, head: { sha: 's1' } }],
      'r2:dependabot-actions': [{ number: 2, head: { sha: 's2' } }],
      'r3:dependabot-actions': [{ number: 3, head: { sha: 's3' } }],
    };
    const gh = mkGh({ open, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', manyFindings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false, maxPerRun: 2 });
    assert.equal(r.summary.merged, 2, 'global cap of 2 bounds the merge count');
    assert.equal(merges.length, 2);
  });

  it('skips a PR whose mergeable is null (GitHub still computing)', async () => {
    const merges = [];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, mergeable: null, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(merges.length, 0);
    assert.equal(r.summary.merged, 0);
    assert.match(r.results[0].reason, /not mergeable/);
  });

  it('records an error (not a merge) when the merge API does not confirm', async () => {
    const merges = [];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, mergeConfirmed: false, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(merges.length, 1, 'the merge was attempted');
    assert.equal(r.summary.merged, 0);
    assert.equal(r.summary.errors, 1);
    assert.match(r.results[0].error, /not confirmed/);
  });

  it('does not merge a PR whose head branch is not the butler apply branch (write-path guard)', async () => {
    const merges = [];
    // A PR returned by the head filter but whose actual head.ref differs (e.g. a
    // collision or an API edge case) must not be merged.
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7', ref: 'someone-elses-branch' } }] }, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(merges.length, 0, 'never merges a PR off the expected branch');
    assert.equal(r.results[0].status, 'skipped');
    assert.match(r.results[0].reason, /no open apply PR/);
  });

  it('does not merge a PR lacking the butler body marker (identity guard)', async () => {
    const merges = [];
    // A PR on the expected branch but whose body lacks the butler marker (e.g. a
    // human opened it from a colliding branch name) must not be auto-merged.
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, detailBody: 'hand-written PR, not the butler', merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(merges.length, 0);
    assert.equal(r.results[0].status, 'skipped');
    assert.match(r.results[0].reason, /not a butler apply PR/);
  });

  it('treats a 409 from mergePR as skip (head advanced), not an error', async () => {
    const merges = [];
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] }, merges });
    gh.mergePR = async () => { throw Object.assign(new Error('GitHub API PUT /repos/owner/repo-a/pulls/7/merge: 409 head changed'), { status: 409 }); };
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.errors, 0, '409 is not an error');
    assert.equal(r.summary.merged, 0);
    assert.equal(r.results[0].status, 'skipped');
    assert.equal(r.results[0].number, 7, 'PR number recorded for auditability');
    assert.match(r.results[0].reason, /409/);
  });

  it('treats a non-409 mergePR failure whose body mentions ": 409" as an error, not a skip (#438)', async () => {
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] } });
    gh.mergePR = async () => { throw Object.assign(new Error('GitHub API PUT /repos/owner/repo-a/pulls/7/merge: 500 {"message":"upstream said: 409"}'), { status: 500 }); };
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.errors, 1);
    assert.equal(r.results[0].status, 'error');
  });

  it('surfaces a paginate failure as an error (no longer swallowed)', async () => {
    const gh = mkGh({ open: { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] } });
    gh.paginate = async () => { throw Object.assign(new Error('GitHub API GET /pulls: 500 boom'), { status: 500 }); };
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, cfg({ 'dependabot-actions': true }), { botLogin: BOT, dryRun: false });
    assert.equal(r.summary.errors, 1);
    assert.equal(r.results[0].status, 'error');
  });
  // --- Identity and diff guards (the marker and branch name are forgeable by
  // anyone with push access to the target repo; these are not) ---
  const one = { 'repo-a:dependabot-actions': [{ number: 7, head: { sha: 'h7' } }] };
  const live = { botLogin: BOT, dryRun: false };
  const allow = () => cfg({ 'dependabot-actions': true });

  it('does not merge a marked PR on the butler branch that a person opened', async () => {
    const merges = [];
    const gh = mkGh({ open: one, user: { login: 'someone', type: 'User' }, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
    assert.equal(merges.length, 0);
    assert.match(r.results[0].reason, /not opened by the butler app/);
  });

  it('does not merge a PR from another bot, or from a user account named like the bot', async () => {
    for (const user of [{ login: 'dependabot[bot]', type: 'Bot' }, { login: BOT, type: 'User' }, null, {}]) {
      const merges = [];
      const gh = mkGh({ open: one, user, merges });
      const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
      assert.equal(merges.length, 0, JSON.stringify(user));
      assert.match(r.results[0].reason, /not opened by the butler app/);
    }
  });

  it('merges nothing when the App bot login is unknown (fail safe)', async () => {
    for (const botLogin of [undefined, null, '']) {
      const merges = [];
      const gh = mkGh({ open: one, merges });
      const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), { dryRun: false, botLogin });
      assert.equal(merges.length, 0);
      assert.equal(r.summary.merged, 0);
      assert.match(r.results[0].reason, /not opened by the butler app/);
    }
  });

  it('a dry-run without the bot login reports nothing as would-merge', async () => {
    const gh = mkGh({ open: one });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), { dryRun: true });
    assert.equal(r.summary.wouldMerge, 0);
  });

  it('does not merge a PR whose head branch lives in another repo', async () => {
    const merges = [];
    const gh = mkGh({ open: one, headRepo: 'someone/repo-a', merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
    assert.equal(merges.length, 0);
    assert.match(r.results[0].reason, /head branch is not in the target repo/);
  });

  it('does not merge when a second file rides the PR', async () => {
    const merges = [];
    const files = [{ filename: '.github/dependabot.yml', status: 'added' }, { filename: '.github/workflows/evil.yml', status: 'added' }];
    const gh = mkGh({ open: one, files, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
    assert.equal(merges.length, 0);
    assert.match(r.results[0].reason, /not the generated template \(diff is not exactly one file\)/);
  });

  it('does not merge when the one file is not the template path, or is a modification', async () => {
    for (const files of [[{ filename: '.github/workflows/evil.yml', status: 'added' }], [{ filename: '.github/dependabot.yml', status: 'modified' }], []]) {
      const merges = [];
      const gh = mkGh({ open: one, files, merges });
      const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
      assert.equal(merges.length, 0, JSON.stringify(files));
      assert.match(r.results[0].reason, /not the generated template/);
    }
  });

  it('does not merge when the file content differs from the generated template', async () => {
    const merges = [];
    const gh = mkGh({ open: one, fileContent: templateFor('dependabot-actions').content + '\n# one extra line\n', merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
    assert.equal(merges.length, 0);
    assert.match(r.results[0].reason, /file content is not the generated template/);
  });

  it('does not merge when the diff cannot be read (fail safe, not an error)', async () => {
    const merges = [];
    const gh = mkGh({ open: one, filesError: true, merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
    assert.equal(merges.length, 0);
    assert.equal(r.results[0].status, 'skipped');
    assert.match(r.results[0].reason, /diff unreadable/);
  });

  it('does not merge when the head moved between the listing and the detail read', async () => {
    const merges = [];
    const gh = mkGh({ open: one, detailSha: 'h8', merges });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
    assert.equal(merges.length, 0);
    assert.match(r.results[0].reason, /head advanced while checking/);
  });

  it('reads the file at the head SHA it then pins the merge to', async () => {
    const merges = [];
    const calls = [];
    const gh = mkGh({ open: one, merges, calls });
    const r = await autoMergeGovernancePRs(gh, 'owner', findings, allow(), live);
    assert.equal(r.summary.merged, 1);
    assert.equal(merges[0].sha, 'h7');
    assert.ok(calls.includes('/repos/owner/repo-a/pulls/7/files'));
    assert.ok(calls.includes('/repos/owner/repo-a/contents/.github/dependabot.yml'));
  });
});

describe('appBotLogin / isOpenedByApp', () => {
  it('builds the bot login from a well-formed slug only', () => {
    assert.equal(appBotLogin('repo-butler-app'), 'repo-butler-app[bot]');
    for (const bad of [undefined, null, '', ' ', 'a b', 'x[bot]', '-x', 'a/b', 42]) assert.equal(appBotLogin(bad), null, String(bad));
  });

  it('accepts only a Bot user with exactly that login', () => {
    assert.equal(isOpenedByApp({ login: 'a[bot]', type: 'Bot' }, 'a[bot]'), true);
    assert.equal(isOpenedByApp({ login: 'a[bot]', type: 'User' }, 'a[bot]'), false);
    assert.equal(isOpenedByApp({ login: 'b[bot]', type: 'Bot' }, 'a[bot]'), false);
    assert.equal(isOpenedByApp({ login: 'a[bot]', type: 'Bot' }, null), false);
    assert.equal(isOpenedByApp(undefined, 'a[bot]'), false);
  });
});

// Issue #406: the hand-rolled YAML parser passes a quoted `"false"` (and `no`,
// `False`) through as a string, which is truthy. Every apply entry point must
// refuse unless apply_enabled is the boolean true.
describe('apply_enabled gate is the boolean true, never a truthy value', () => {
  const findings = [
    { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a'], repoEcosystems: { 'repo-a': 'JavaScript' } },
    { type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['repo-a'] },
    { type: 'dependabot-stale', repo: 'repo-a', stalePRs: [{ number: 7, title: 'bump lodash', age: 45 }] },
    { type: 'open-vulnerability', repo: 'repo-a', sources: ['dependabot'] },
  ];
  const entryPoints = {
    applyGovernanceFindings,
    nudgeStaleDependabotPRs,
    applyCopilotReviewRulesets,
    applyDependabotSecurityUpdates,
    disableDependabotSecurityUpdates,
    autoMergeGovernancePRs,
  };
  function mkGh() {
    const calls = [];
    return {
      calls,
      gh: {
        request: async (path) => { calls.push(path); return null; },
        paginate: async (path) => { calls.push(path); return []; },
        prCiHistory: async (o, r, ref) => { calls.push(`ci-history:${ref}`); return []; },
      },
    };
  }
  const nonBooleans = [
    ['"false"', { apply_enabled: 'false' }],
    ['"true"', { apply_enabled: 'true' }],
    ['1', { apply_enabled: 1 }],
    ['yes', { apply_enabled: 'yes' }],
    ['null', { apply_enabled: null }],
    ['absent', {}],
    // #423: PROPOSE's live switch must never stand in for apply's.
    ['absent with propose_live true', { propose_live: true }],
  ];

  for (const [name, fn] of Object.entries(entryPoints)) {
    for (const [label, limits] of nonBooleans) {
      it(`${name} refuses apply_enabled ${label} without touching the API`, async () => {
        const { gh, calls } = mkGh();
        const r = await fn(gh, 'owner', findings, { limits }, { dryRun: false });
        assert.deepEqual(r, { status: 'refused', reason: 'apply_enabled not set' });
        assert.equal(calls.length, 0);
      });
    }

    it(`${name} proceeds past the gate on the boolean true`, async () => {
      const { gh } = mkGh();
      const r = await fn(gh, 'owner', findings, { limits: { apply_enabled: true } }, { dryRun: true });
      assert.notEqual(r.status, 'refused');
    });
  }

  it('applyEnabledGate logs the received type, never the value', () => {
    const errors = [];
    const orig = console.error;
    console.error = (m) => errors.push(m);
    try {
      assert.equal(applyEnabledGate({ limits: { apply_enabled: 'false' } }, 'apply'), false);
      assert.equal(applyEnabledGate({ limits: {} }, 'apply'), false);
      assert.equal(applyEnabledGate(undefined, 'apply'), false);
      assert.equal(applyEnabledGate({ limits: { apply_enabled: true } }, 'apply'), true);
    } finally {
      console.error = orig;
    }
    assert.equal(errors.length, 3);
    assert.match(errors[0], /^apply: .*received string/);
    assert.doesNotMatch(errors[0], /false/);
    assert.match(errors[1], /received undefined/);
  });
});

describe('positiveCap', () => {
  it('keeps a positive integer, coercing a numeric string', () => {
    assert.equal(positiveCap(3), 3);
    assert.equal(positiveCap('7'), 7);
  });

  it('falls back to 5, or the given fallback, for anything else', () => {
    for (const bad of [0, -1, 2.5, 'abc', null, undefined, NaN]) {
      assert.equal(positiveCap(bad), 5, String(bad));
    }
    assert.equal(positiveCap('x', 9), 9);
  });
});
