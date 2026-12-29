import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectStandardsGaps, detectPolicyDrift, generateUpliftProposals, detectMetricDrift, detectOpenVulnerabilities, detectUnguardedAutoMerge, detectTierRegressions, buildRemediationPlan, attachRemediationPlans, priorAutofixNotDrivenCount, runGovernance } from './governance.js';
import { isoWeekKey } from './store.js';
import { computeHealthTier } from './report-shared.js';
import { TEMPLATES } from './apply-templates.js';

// --- Test helpers ---

function makeRepo(name, overrides = {}) {
  return { name, archived: false, fork: false, default_branch: 'main', language: 'JavaScript', topics: [], pushed_at: new Date().toISOString(), ...overrides };
}

function makeDetails(repos, detailOverrides = {}) {
  const details = {};
  for (const r of repos) {
    details[r.name] = {
      license: 'MIT', ci: 2, communityHealth: 85, vulns: { count: 0, max_severity: null },
      ciPassRate: 0.95, hasIssueTemplate: true, open_issues: 3, commits: 50,
      released_at: new Date().toISOString(),
      ...detailOverrides[r.name],
    };
  }
  return details;
}

// --- detectStandardsGaps ---

describe('detectStandardsGaps', () => {
  it('returns empty findings for empty standards', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos);
    const result = detectStandardsGaps([], repos, details);
    assert.equal(result.findings.length, 0);
    assert.equal(result.summary.total, 0);
  });

  it('detects non-compliant repos for a universal standard', () => {
    const repos = [makeRepo('repo-a'), makeRepo('repo-b'), makeRepo('repo-c')];
    const details = makeDetails(repos, { 'repo-b': { hasIssueTemplate: false } });
    const standards = [{ tool: 'issue-form-templates', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['repo-b']);
    assert.deepEqual(result.findings[0].compliant, ['repo-a', 'repo-c']);
    assert.equal(result.findings[0].type, 'standards-gap');
  });

  it('returns no findings when all repos comply', () => {
    const repos = [makeRepo('repo-a'), makeRepo('repo-b')];
    const details = makeDetails(repos);
    const standards = [{ tool: 'license', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 0);
  });

  it('filters by ecosystem scope', () => {
    const repos = [
      makeRepo('js-app', { language: 'JavaScript', topics: ['nodejs'] }),
      makeRepo('go-svc', { language: 'Go', topics: ['golang'] }),
    ];
    const details = makeDetails(repos, {
      'js-app': { hasIssueTemplate: false },
      'go-svc': { hasIssueTemplate: false },
    });
    // ecosystem-scoped to javascript — only js-app should be checked
    // But detectEcosystem needs 2-of-3 signals: language + topics match for js-app
    const standards = [{ tool: 'issue-form-templates', scope: { type: 'ecosystem', language: 'javascript' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['js-app']);
    // go-svc should not be in the findings at all
    assert.ok(!result.findings[0].nonCompliant.includes('go-svc'));
    assert.ok(!result.findings[0].compliant.includes('go-svc'));
  });

  it('skips excluded repos', () => {
    const repos = [makeRepo('repo-a'), makeRepo('repo-b')];
    const details = makeDetails(repos, { 'repo-b': { hasIssueTemplate: false } });
    const standards = [{ tool: 'issue-form-templates', scope: { type: 'universal' }, exclude: ['repo-b'] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 0); // repo-b excluded, repo-a compliant
  });

  it('skips archived repos', () => {
    const repos = [makeRepo('active'), makeRepo('old', { archived: true })];
    const details = makeDetails(repos, { old: { hasIssueTemplate: false } });
    const standards = [{ tool: 'issue-form-templates', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 0);
  });

  it('skips forked repos', () => {
    const repos = [makeRepo('original'), makeRepo('forked', { fork: true })];
    const details = makeDetails(repos, { forked: { hasIssueTemplate: false } });
    const standards = [{ tool: 'issue-form-templates', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 0);
  });

  it('calculates adoption rate correctly', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d')];
    const details = makeDetails(repos, { c: { hasIssueTemplate: false }, d: { hasIssueTemplate: false } });
    const standards = [{ tool: 'issue-form-templates', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings[0].adoptionRate, 0.5); // 2/4
  });

  it('assigns high priority for <50% adoption', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c')];
    const details = makeDetails(repos, { a: { hasIssueTemplate: false }, b: { hasIssueTemplate: false } });
    const standards = [{ tool: 'issue-form-templates', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings[0].priority, 'high');
  });

  it('assigns low priority for >=80% adoption', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d'), makeRepo('e')];
    const details = makeDetails(repos, { e: { hasIssueTemplate: false } });
    const standards = [{ tool: 'issue-form-templates', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings[0].adoptionRate, 0.8); // 4/5
    assert.equal(result.findings[0].priority, 'low');
  });

  it('skips unknown tool names', () => {
    const repos = [makeRepo('a')];
    const details = makeDetails(repos);
    const standards = [{ tool: 'unknown-tool', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 0);
  });

  it('detects dependabot-actions gaps', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, { b: { vulns: null } });
    const standards = [{ tool: 'dependabot-actions', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
  });

  it('detects code-scanning gaps', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { codeScanning: { count: 0, max_severity: null } },
      b: { codeScanning: null },
    });
    const standards = [{ tool: 'code-scanning', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
  });

  it('detects secret-scanning gaps', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { secretScanning: { count: 0 } },
      b: { secretScanning: null },
    });
    const standards = [{ tool: 'secret-scanning', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
  });

  it('detects dependabot-auto-merge gaps', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { hasAutoMergeWorkflow: true },
      b: { hasAutoMergeWorkflow: false },
    });
    const standards = [{ tool: 'dependabot-auto-merge', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
  });

  it('attaches the allowAutoMerge advisory per non-compliant repo', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { hasAutoMergeWorkflow: true, allowAutoMerge: true },
      b: { hasAutoMergeWorkflow: false, allowAutoMerge: false },
    });
    const standards = [{ tool: 'dependabot-auto-merge', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].repoAutoMerge.b, false);
  });

  it('reports only an explicit hasAutoMergeWorkflow false as non-compliant across the tri-state', () => {
    // dependabot-auto-merge is tri-state for the same reason osv-scanner is, but
    // with a sharper edge: it is BOTH templatable and on the apply-schedule
    // allow-list, so a repo landing in nonCompliant gets a remediation PR opened
    // on an unattended scheduled run. The `!!` coercion this replaced turned
    // every uncertain read into exactly that. `unknown` carries an explicit null
    // (the contents listing failed); `absent` has a populated details entry with
    // no verdict key at all (the repo was looked at, this field was not
    // resolvable) — neither is evidence of absence, and neither may be a PR
    // target.
    const repos = [makeRepo('yes'), makeRepo('no'), makeRepo('unknown'), makeRepo('absent')];
    const details = makeDetails(repos, {
      yes: { hasAutoMergeWorkflow: true },
      no: { hasAutoMergeWorkflow: false },
      unknown: { hasAutoMergeWorkflow: null },
      absent: {},
    });
    const standards = [{ tool: 'dependabot-auto-merge', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].compliant, ['yes']);
    assert.deepEqual(result.findings[0].nonCompliant, ['no']);
    // Both unknowns are excluded from the denominator too: 1/2, not 1/4.
    assert.equal(result.findings[0].adoptionRate, 0.5);
  });

  it('reports only an explicit hasCopilotReview false as non-compliant', () => {
    // code-review-bot routes to a settings WRITE (applyCopilotReviewRulesets),
    // so a repo landing in nonCompliant is a write target. The `!!` this
    // replaced turned an unreadable ruleset scan into exactly that.
    const repos = [makeRepo('yes'), makeRepo('no'), makeRepo('unknown')];
    const details = makeDetails(repos, {
      yes: { hasCopilotReview: true },
      no: { hasCopilotReview: false },
      unknown: { hasCopilotReview: null },
    });
    const standards = [{ tool: 'code-review-bot', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].compliant, ['yes']);
    assert.deepEqual(result.findings[0].nonCompliant, ['no']);
    assert.equal(result.findings[0].adoptionRate, 0.5);
  });

  it('treats an unread ci count as unknown, not as zero CI workflows', () => {
    // `ci` is a COUNT, so the tri-state edge is different from the boolean
    // file-presence standards: `|| 0` silently turned "never read" into the
    // strongest possible claim of non-compliance. The same null also reaches
    // computeHealthTier's gold check, so a repo that simply failed a fetch used
    // to be reported as having no CI at all.
    const repos = [makeRepo('has-ci'), makeRepo('no-ci'), makeRepo('unread')];
    const details = makeDetails(repos, {
      'has-ci': { ci: 3 },
      'no-ci': { ci: 0 },
      unread: { ci: null },
    });
    const standards = [{ tool: 'ci-workflows', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].compliant, ['has-ci']);
    // A real zero is still a real gap — only the unread repo drops out.
    assert.deepEqual(result.findings[0].nonCompliant, ['no-ci']);
    assert.equal(result.findings[0].adoptionRate, 0.5);
  });

  for (const [tool, key] of [['dependabot-actions', 'vulns'], ['code-scanning', 'codeScanning'], ['secret-scanning', 'secretScanning']]) {
    it(`skips a repo whose ${key} read was unreadable instead of reporting a ${tool} gap (#452)`, () => {
      // One 500 on an alerts API is not "scanner off": counting it as a gap
      // makes the repo an apply target on the next scheduled run.
      const repos = [makeRepo('on'), makeRepo('off'), makeRepo('unread')];
      const details = makeDetails(repos, {
        on: { [key]: { count: 0 } },
        off: { [key]: null },
        unread: { [key]: { unreadable: true } },
      });
      const result = detectStandardsGaps([{ tool, scope: { type: 'universal' }, exclude: [] }], repos, details);
      assert.equal(result.findings.length, 1);
      assert.deepEqual(result.findings[0].compliant, ['on']);
      // A definitive not-enabled is still a real gap.
      assert.deepEqual(result.findings[0].nonCompliant, ['off']);
      assert.equal(result.findings[0].adoptionRate, 0.5);
    });
  }

  it('emits no dependabot-auto-merge finding when every applicable repo is unknown', () => {
    // The transient-outage shape. One bad window on the contents API must not
    // produce a portfolio-wide gap finding, because this standard's findings
    // feed the scheduled apply path.
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { hasAutoMergeWorkflow: null },
      b: { hasAutoMergeWorkflow: null },
    });
    const standards = [{ tool: 'dependabot-auto-merge', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 0);
    assert.equal(result.summary.gaps, 0);
  });

  it('detects codeowners gaps', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { hasCodeowners: true },
      b: { hasCodeowners: false },
    });
    const standards = [{ tool: 'codeowners', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
  });

  it('detects security-md gaps', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { hasSecurityPolicy: true },
      b: { hasSecurityPolicy: false },
    });
    const standards = [{ tool: 'security-md', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
  });

  it('skips a repo whose CODEOWNERS or SECURITY.md presence is unknown', () => {
    const repos = [makeRepo('a')];
    const details = makeDetails(repos, { a: { hasCodeowners: null, hasSecurityPolicy: null } });
    const standards = ['codeowners', 'security-md'].map(tool => ({ tool, scope: { type: 'universal' }, exclude: [] }));
    assert.equal(detectStandardsGaps(standards, repos, details).findings.length, 0);
  });

  it('detects release-cadence gaps (missing release automation workflow)', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { hasReleaseWorkflow: true },
      b: { hasReleaseWorkflow: false },
    });
    const standards = [{ tool: 'release-cadence', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
  });

  it('detects osv-scanner gaps (missing the templated scanner workflow)', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { hasOsvScanner: true },
      b: { hasOsvScanner: false },
    });
    const standards = [{ tool: 'osv-scanner', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
  });

  it('treats an absent hasOsvScanner field as unknown, counting it in neither array', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    // 'a' has a details entry but no hasOsvScanner key: the repo was looked at,
    // the workflow listing was not readable. Not evidence of absence.
    const details = makeDetails(repos, { b: { hasOsvScanner: false } });
    const standards = [{ tool: 'osv-scanner', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, []);
  });

  it('emits no osv-scanner finding when no repo has a details entry', () => {
    const repos = [makeRepo('a')];
    const standards = [{ tool: 'osv-scanner', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, {}); // nothing applicable
    assert.equal(result.findings.length, 0);
    assert.equal(result.summary.gaps, 0);
  });

  it('reports only an explicit hasOsvScanner false as non-compliant across the tri-state', () => {
    const repos = [makeRepo('yes'), makeRepo('no'), makeRepo('unknown')];
    const details = makeDetails(repos, {
      yes: { hasOsvScanner: true },
      no: { hasOsvScanner: false },
      unknown: { hasOsvScanner: null },
    });
    const standards = [{ tool: 'osv-scanner', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].compliant, ['yes']);
    assert.deepEqual(result.findings[0].nonCompliant, ['no']);
    // The unknown is excluded from the denominator: 1/2, not 1/3.
    assert.equal(result.findings[0].adoptionRate, 0.5);
  });

  it('emits no finding when every applicable repo is unknown', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, { a: { hasOsvScanner: null }, b: { hasOsvScanner: null } });
    const standards = [{ tool: 'osv-scanner', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 0);
    assert.equal(result.summary.gaps, 0);
  });

  it('warns whenever ANY applicable repo is unknown, without changing finding emission', () => {
    const standards = [{ tool: 'osv-scanner', scope: { type: 'universal' }, exclude: [] }];
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (msg) => { warnings.push(String(msg)); };
    let quiet, mixed;
    try {
      // The shape an all-unknown condition misses: a shared failure leaves one
      // repo unknown while the one that did resolve is compliant, so
      // nonCompliant is empty, no finding is emitted and the dashboard renders
      // nothing — visually identical to full adoption, with nothing in the logs.
      const quietRepos = [makeRepo('resolved'), makeRepo('unreadable')];
      quiet = detectStandardsGaps(standards, quietRepos, makeDetails(quietRepos, {
        resolved: { hasOsvScanner: true },
        unreadable: { hasOsvScanner: null },
      }));
      // And a run that does have a gap still emits it — the warning is additive.
      const mixedRepos = [makeRepo('resolved'), makeRepo('unreadable'), makeRepo('missing')];
      mixed = detectStandardsGaps(standards, mixedRepos, makeDetails(mixedRepos, {
        resolved: { hasOsvScanner: true },
        unreadable: { hasOsvScanner: null },
        missing: { hasOsvScanner: false },
      }));
    } finally {
      console.warn = origWarn;
    }

    assert.equal(warnings.length, 2, 'both runs warn — one unknown repo is enough, all-unknown is not required');
    for (const w of warnings) {
      assert.match(w, /osv-scanner/, 'the warning names the standard');
      assert.match(w, /\b1 of \d+ applicable repo/, 'the warning states the count of unknowns');
    }
    assert.equal(quiet.findings.length, 0, 'unchanged: nothing non-compliant, so no finding');
    assert.equal(mixed.findings.length, 1, 'unchanged: a non-compliant repo still yields a finding');
    assert.deepEqual(mixed.findings[0].nonCompliant, ['missing']);
  });

  it('excludes a repo whose details entry is an empty object from every standard', () => {
    // report.js caches `{ ...(repoDetails?.[name] || {}) }`, so a repo skipped
    // past PORTFOLIO_DETAIL_LIMIT is persisted as an EMPTY object stamped with
    // the current schema version. That entry is defined, so a bare
    // `!== undefined` guard passes it through and every `!!details?.x` detector
    // returns false — reporting it non-compliant on every standard at once and
    // making it a remediation-PR target on all of them, purely because nobody
    // looked at it. Asserted on codeowners deliberately, not osv-scanner: the
    // osv detector's own `?? null` tri-state would mask the regression
    // independently, so an osv-scanner case proves nothing here.
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('empty-cached')];
    const details = makeDetails([repos[0], repos[1]], {
      a: { hasCodeowners: true },
      b: { hasCodeowners: false },
    });
    details['empty-cached'] = {};
    const standards = [{ tool: 'codeowners', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.ok(!result.findings[0].nonCompliant.includes('empty-cached'), 'an empty details object is no data, not a gap');
    assert.ok(!result.findings[0].compliant.includes('empty-cached'));
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
    assert.equal(result.findings[0].adoptionRate, 0.5); // 1/2, the empty entry not in the denominator
  });

  it('excludes a repo with no details entry from every standard, not just osv-scanner', () => {
    // fetchPortfolioDetails stops at PORTFOLIO_DETAIL_LIMIT, so an eligible repo
    // past the cap has no details entry at all. It must not be reported
    // non-compliant on a standard nobody checked it against.
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('unfetched')];
    const details = makeDetails([repos[0], repos[1]], {
      a: { hasCodeowners: true },
      b: { hasCodeowners: false },
    });
    const standards = [{ tool: 'codeowners', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
    assert.ok(!result.findings[0].nonCompliant.includes('unfetched'));
    assert.ok(!result.findings[0].compliant.includes('unfetched'));
    assert.equal(result.findings[0].adoptionRate, 0.5); // 1/2, unfetched not in the denominator
  });

  it('detects code-review-bot gaps (missing Copilot review ruleset)', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos, {
      a: { hasCopilotReview: true },
      b: { hasCopilotReview: false },
    });
    const standards = [{ tool: 'code-review-bot', scope: { type: 'universal' }, exclude: [] }];
    const result = detectStandardsGaps(standards, repos, details);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.findings[0].nonCompliant, ['b']);
    assert.deepEqual(result.findings[0].compliant, ['a']);
  });
});

// --- detectPolicyDrift ---

describe('detectPolicyDrift', () => {
  it('returns empty for fewer than 3 repos', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const details = makeDetails(repos);
    assert.deepEqual(detectPolicyDrift(repos, details), []);
  });

  it('detects license drift when minority diverges', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d'), makeRepo('e')];
    const details = makeDetails(repos, { e: { license: 'Apache-2.0' } });
    const findings = detectPolicyDrift(repos, details);
    const licenseDrift = findings.filter(f => f.category === 'license');
    assert.equal(licenseDrift.length, 1);
    assert.equal(licenseDrift[0].repo, 'e');
    assert.equal(licenseDrift[0].expected, 'MIT');
    assert.equal(licenseDrift[0].actual, 'Apache-2.0');
  });

  it('does not flag license drift when no clear majority (< 80%)', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d'), makeRepo('e')];
    const details = makeDetails(repos, {
      a: { license: 'MIT' }, b: { license: 'MIT' }, c: { license: 'MIT' },
      d: { license: 'Apache-2.0' }, e: { license: 'ISC' },
    });
    // MIT has 3/5 = 60% — below 80% threshold
    const findings = detectPolicyDrift(repos, details);
    assert.equal(findings.filter(f => f.category === 'license').length, 0);
  });

  it('detects CI pass rate drift', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d')];
    const details = makeDetails(repos, { d: { ciPassRate: 0.5 } });
    // Median of [0.5, 0.95, 0.95, 0.95] sorted = [0.5, 0.95, 0.95, 0.95], median = 0.95
    // 0.95 - 0.5 = 0.45 > 0.2 — flagged
    const findings = detectPolicyDrift(repos, details);
    const ciDrift = findings.filter(f => f.category === 'ci-reliability');
    assert.equal(ciDrift.length, 1);
    assert.equal(ciDrift[0].repo, 'd');
  });

  it('detects community health drift', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d')];
    const details = makeDetails(repos, { d: { communityHealth: 30 } });
    const findings = detectPolicyDrift(repos, details);
    const healthDrift = findings.filter(f => f.category === 'community-health');
    assert.equal(healthDrift.length, 1);
    assert.equal(healthDrift[0].repo, 'd');
  });

  it('skips archived and forked repos', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d', { archived: true })];
    const details = makeDetails(repos, { d: { license: 'Apache-2.0' } });
    const findings = detectPolicyDrift(repos, details);
    // d is archived — only 3 eligible repos, all MIT — no drift
    assert.equal(findings.filter(f => f.category === 'license').length, 0);
  });

  it('respects policy-drift-exempt for license category', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d'), makeRepo('e')];
    const details = makeDetails(repos, { e: { license: 'Apache-2.0' } });
    const config = { 'policy-drift-exempt': { license: 'e' } };
    const findings = detectPolicyDrift(repos, details, config);
    assert.equal(findings.filter(f => f.category === 'license').length, 0);
  });

  it('exempt repos do not skew the majority calculation', () => {
    // 4 MIT + 1 Apache non-exempt = 4/5 = 80% MIT majority (threshold met).
    // 2 GPL exempt — without exemption MIT would be 4/7 = 57% and miss the
    // 80% threshold, so f's drift would NOT be flagged. With exemption it
    // gets correctly surfaced.
    const repos = ['a','b','c','d','e','f','g'].map(n => makeRepo(n));
    const details = makeDetails(repos, {
      e: { license: 'GPL-3.0' },
      f: { license: 'Apache-2.0' },
      g: { license: 'GPL-3.0' },
    });
    const config = { 'policy-drift-exempt': { license: 'e,g' } };
    const findings = detectPolicyDrift(repos, details, config);
    const licenseDrift = findings.filter(f => f.category === 'license');
    assert.equal(licenseDrift.length, 1);
    assert.equal(licenseDrift[0].repo, 'f');
  });

  it('respects policy-drift-exempt for ci-reliability category', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d')];
    const details = makeDetails(repos, { d: { ciPassRate: 0.5 } });
    const config = { 'policy-drift-exempt': { 'ci-reliability': 'd' } };
    const findings = detectPolicyDrift(repos, details, config);
    assert.equal(findings.filter(f => f.category === 'ci-reliability').length, 0);
  });
});

// --- detectMetricDrift ---

describe('detectMetricDrift', () => {
  const fmt = (v, m) => ({ expected: `${m}`, actual: `${v}` });
  const opts = { threshold: 20, category: 'test-metric', format: fmt };

  it('flags repos more than `threshold` below the median', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d')];
    const values = { a: 90, b: 90, c: 90, d: 30 };
    const findings = detectMetricDrift(repos, r => values[r.name], opts);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].repo, 'd');
    assert.equal(findings[0].type, 'policy-drift');
    assert.equal(findings[0].category, 'test-metric');
    assert.equal(findings[0].priority, 'medium');
    assert.equal(findings[0].expected, '90');
    assert.equal(findings[0].actual, '30');
  });

  it('returns no findings when values cluster near the median', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d')];
    const values = { a: 80, b: 82, c: 85, d: 88 };
    const findings = detectMetricDrift(repos, r => values[r.name], opts);
    assert.equal(findings.length, 0);
  });

  it('excludes repos with null values from the median and from flagging', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d')];
    const values = { a: 90, b: 90, c: 90, d: null };
    const findings = detectMetricDrift(repos, r => values[r.name], opts);
    assert.equal(findings.length, 0);
  });

  it('treats threshold as strict (boundary equal is not flagged)', () => {
    const repos = [makeRepo('a'), makeRepo('b'), makeRepo('c'), makeRepo('d')];
    // Median of [90,90,90,70] = 90; deviation = exactly 20 — NOT flagged (>, not >=).
    const values = { a: 90, b: 90, c: 90, d: 70 };
    const findings = detectMetricDrift(repos, r => values[r.name], opts);
    assert.equal(findings.length, 0);
    // Drop d to 69 — deviation 21 — IS flagged.
    const values2 = { ...values, d: 69 };
    const findings2 = detectMetricDrift(repos, r => values2[r.name], opts);
    assert.equal(findings2.length, 1);
    assert.equal(findings2[0].repo, 'd');
  });

  it('returns empty when fewer than 3 repos have values', () => {
    const repos = [makeRepo('a'), makeRepo('b')];
    const values = { a: 90, b: 30 };
    const findings = detectMetricDrift(repos, r => values[r.name], opts);
    assert.equal(findings.length, 0);
  });

  it('returns empty for empty input', () => {
    assert.deepEqual(detectMetricDrift([], () => 1, opts), []);
  });
});

// --- generateUpliftProposals ---

describe('generateUpliftProposals', () => {
  it('generates no proposals for gold repos', () => {
    const repos = [makeRepo('gold-repo')];
    const details = makeDetails(repos);
    const proposals = generateUpliftProposals(repos, details);
    assert.equal(proposals.length, 0);
  });

  it('proposes no uplift for a repo whose tier is provisional on an unreadable scanner (#452)', () => {
    // Otherwise Gold in every respect: the only "failures" are the security
    // checks an unread scanner cannot pass, so the uplift would be a
    // high-priority finding about nothing.
    const repos = [makeRepo('unread')];
    const details = makeDetails(repos, { unread: { secretScanning: { unreadable: true } } });
    assert.deepEqual(generateUpliftProposals(repos, details), []);
  });

  it('never lists the scanner checks an unread scanner failed, so they cannot push a proposal past the cap (#452)', () => {
    // Three observed gold gaps; the two unobserved scanner checks would make it
    // five and drop the proposal at the <=3 cap.
    const old = new Date(Date.now() - 200 * 86400000).toISOString();
    const repos = [makeRepo('gaps')];
    const details = makeDetails(repos, { gaps: { released_at: old, communityHealth: 70, ci: 1, codeScanning: { unreadable: true } } });
    const [p] = generateUpliftProposals(repos, details);
    assert.deepEqual(p?.failingChecks.map(c => c.name), ['Has CI workflows (2+)', 'Release in the last 90 days', 'Community health above 80%']);
  });

  it('still lists a scanner check failed by a read high beside an unread scanner (#452)', () => {
    const old = new Date(Date.now() - 200 * 86400000).toISOString();
    const repos = [makeRepo('high')];
    const details = makeDetails(repos, { high: { released_at: old, vulns: { count: 1, high: 1, max_severity: 'high' }, codeScanning: { unreadable: true } } });
    const [p] = generateUpliftProposals(repos, details);
    assert.deepEqual(p?.failingChecks.map(c => c.name), ['Release in the last 90 days', 'Zero critical/high security findings']);
  });

  it('still proposes the uplift an unread scanner did not cause (#452)', () => {
    // Bronze for want of a licence: the unread scanner withheld nothing here.
    const repos = [makeRepo('unlicensed')];
    const details = makeDetails(repos, { unlicensed: { license: 'None', vulns: { unreadable: true } } });
    const [p] = generateUpliftProposals(repos, details);
    assert.equal(p?.targetTier, 'silver');
    assert.deepEqual(p.failingChecks.map(c => c.name), ['Has a license']);
  });

  it('generates uplift proposal for silver repo close to gold', () => {
    const repos = [makeRepo('silver-repo')];
    // Silver: has license, ci>=1, communityHealth>=50, pushed recently
    // Missing for gold: no release, communityHealth < 80
    const details = makeDetails(repos, {
      'silver-repo': { communityHealth: 60, released_at: null, ci: 1 },
    });
    const proposals = generateUpliftProposals(repos, details);
    assert.ok(proposals.length > 0);
    assert.equal(proposals[0].currentTier, 'silver');
    assert.equal(proposals[0].targetTier, 'gold');
    assert.ok(proposals[0].failingChecks.length > 0);
    assert.equal(proposals[0].priority, 'high');
  });

  it('skips repos with too many failing checks (> 3)', () => {
    const repos = [makeRepo('weak-repo')];
    const details = makeDetails(repos, {
      'weak-repo': { license: 'None', ci: 0, communityHealth: 10, vulns: null, ciPassRate: 0.3 },
    });
    const proposals = generateUpliftProposals(repos, details);
    // This repo likely has many silver checks failing — should not propose
    const silverProposals = proposals.filter(p => p.targetTier === 'silver');
    // If > 3 checks fail, no proposal is generated
    for (const p of silverProposals) {
      assert.ok(p.failingChecks.length <= 3);
    }
  });

  it('proposes bronze-to-silver uplift', () => {
    const repos = [makeRepo('bronze-repo', { pushed_at: new Date(Date.now() - 200 * 86400000).toISOString() })];
    // Bronze: has commits but pushed_at > 180 days. Missing for silver: activity, community health.
    const details = makeDetails(repos, {
      'bronze-repo': { license: 'MIT', ci: 1, communityHealth: 60, commits: 5 },
    });
    const proposals = generateUpliftProposals(repos, details);
    const bronzeProposals = proposals.filter(p => p.currentTier === 'bronze');
    if (bronzeProposals.length > 0) {
      assert.equal(bronzeProposals[0].targetTier, 'silver');
      assert.equal(bronzeProposals[0].priority, 'medium');
    }
  });

  it('skips archived and forked repos', () => {
    const repos = [makeRepo('archived', { archived: true }), makeRepo('forked', { fork: true })];
    const details = makeDetails(repos, {
      archived: { communityHealth: 10 },
      forked: { communityHealth: 10 },
    });
    const proposals = generateUpliftProposals(repos, details);
    assert.equal(proposals.length, 0);
  });

  it('includes failing check details in the proposal', () => {
    const repos = [makeRepo('almost-gold')];
    const details = makeDetails(repos, {
      'almost-gold': { communityHealth: 60 },
    });
    const proposals = generateUpliftProposals(repos, details);
    const p = proposals.find(p => p.repo === 'almost-gold');
    if (p) {
      assert.ok(p.failingChecks.every(c => c.name && c.required_for));
    }
  });
});

// --- Remediation plan contract (ADR-007 Track B stage 1) ---

describe('detectOpenVulnerabilities', () => {
  it('returns no findings when every repo is clean', () => {
    const repos = [makeRepo('repo-a'), makeRepo('repo-b')];
    const details = makeDetails(repos); // default vulns { count: 0, max_severity: null }
    assert.deepEqual(detectOpenVulnerabilities(repos, details), []);
  });

  it('flags a repo with an open high Dependabot alert as medium priority', () => {
    const repos = [makeRepo('repo-a'), makeRepo('repo-b')];
    const details = makeDetails(repos, {
      'repo-b': { vulns: { count: 1, critical: 0, high: 1, max_severity: 'high' } },
    });
    const findings = detectOpenVulnerabilities(repos, details);
    assert.equal(findings.length, 1);
    const f = findings[0];
    assert.equal(f.type, 'open-vulnerability');
    assert.equal(f.repo, 'repo-b');
    assert.deepEqual(f.sources, ['dependabot']);
    assert.equal(f.high, 1);
    assert.equal(f.critical, 0);
    assert.equal(f.priority, 'medium');
    assert.equal(f.max_severity, 'high');
  });

  it('raises a critical Dependabot alert to high priority', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': { vulns: { count: 2, critical: 1, high: 1, max_severity: 'critical' } },
    });
    const [f] = detectOpenVulnerabilities(repos, details);
    assert.equal(f.priority, 'high');
    assert.equal(f.max_severity, 'critical');
    assert.equal(f.critical, 1);
  });

  it('treats any secret-scanning hit as high priority', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': { vulns: { count: 0, max_severity: null }, secretScanning: { count: 2 } },
    });
    const [f] = detectOpenVulnerabilities(repos, details);
    assert.deepEqual(f.sources, ['secret-scanning']);
    assert.equal(f.secretScanning, 2);
    assert.equal(f.priority, 'high');
  });

  it('aggregates counts and sources across Dependabot and code scanning', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': {
        vulns: { count: 1, critical: 0, high: 1, max_severity: 'high' },
        codeScanning: { count: 2, critical: 1, high: 1, max_severity: 'critical' },
      },
    });
    const [f] = detectOpenVulnerabilities(repos, details);
    assert.deepEqual(f.sources, ['dependabot', 'code-scanning']);
    assert.equal(f.critical, 1);
    assert.equal(f.high, 2);
    assert.equal(f.priority, 'high');
  });

  it('skips repos whose alert data is null (scanning off / token lacks scope) rather than flagging unknowns', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, { 'repo-a': { vulns: null, codeScanning: null, secretScanning: null } });
    assert.deepEqual(detectOpenVulnerabilities(repos, details), []);
  });

  it('ignores medium/low-only alerts (consistent with the Gold security check)', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': { vulns: { count: 3, critical: 0, high: 0, medium: 2, low: 1, max_severity: 'medium' } },
    });
    assert.deepEqual(detectOpenVulnerabilities(repos, details), []);
  });

  it('excludes archived, fork, and test/shadow repos (eligibleRepos)', () => {
    const repos = [
      makeRepo('repo-archived', { archived: true }),
      makeRepo('repo-fork', { fork: true }),
      makeRepo('repo-shadow'),
    ];
    const details = makeDetails(repos, {
      'repo-archived': { vulns: { count: 1, high: 1, max_severity: 'high' } },
      'repo-fork': { vulns: { count: 1, high: 1, max_severity: 'high' } },
      'repo-shadow': { vulns: { count: 1, high: 1, max_severity: 'high' } },
    });
    assert.deepEqual(detectOpenVulnerabilities(repos, details), []);
  });

  it('skips a repo entirely absent from the details map', () => {
    const repos = [makeRepo('repo-a')];
    assert.deepEqual(detectOpenVulnerabilities(repos, {}), []);
  });

  // --- ADR-012 Phase 3: Dependabot autofix "in flight" annotation ---

  it('carries autofixEnabled=true from details.autofix (enabled, not paused) on a dependabot finding', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': { vulns: { count: 1, critical: 0, high: 1, max_severity: 'high' }, autofix: { enabled: true, paused: false } },
    });
    const [f] = detectOpenVulnerabilities(repos, details);
    assert.equal(f.autofixEnabled, true);
  });

  it('carries autofixEnabled=false when autofix is off, and false when paused', () => {
    const repos = [makeRepo('off'), makeRepo('paused')];
    const details = makeDetails(repos, {
      off: { vulns: { count: 1, high: 1, max_severity: 'high' }, autofix: { enabled: false, paused: false } },
      paused: { vulns: { count: 1, high: 1, max_severity: 'high' }, autofix: { enabled: true, paused: true } },
    });
    const findings = detectOpenVulnerabilities(repos, details);
    assert.equal(findings.find(f => f.repo === 'off').autofixEnabled, false);
    assert.equal(findings.find(f => f.repo === 'paused').autofixEnabled, false, 'paused → not actively driving → false');
  });

  it('carries autofixEnabled=null when the autofix state is unreadable/absent', () => {
    const repos = [makeRepo('nullstate'), makeRepo('nofield')];
    const details = makeDetails(repos, {
      nullstate: { vulns: { count: 1, high: 1, max_severity: 'high' }, autofix: null },
      nofield: { vulns: { count: 1, high: 1, max_severity: 'high' } }, // no autofix key at all
    });
    const findings = detectOpenVulnerabilities(repos, details);
    assert.equal(findings.find(f => f.repo === 'nullstate').autofixEnabled, null);
    assert.equal(findings.find(f => f.repo === 'nofield').autofixEnabled, null);
  });

  it('downgrades a dependabot-ONLY critical finding high→medium when autofix is in flight', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': { vulns: { count: 2, critical: 1, high: 1, max_severity: 'critical' }, autofix: { enabled: true, paused: false } },
    });
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: { 'repo-a': { inFlight: true, unaddressed: 0, unpatched: 0 } } });
    assert.equal(f.priority, 'medium', 'evidenced in-flight remediation lowers the banner priority');
    assert.equal(f.fixInFlight, true);
    assert.equal(f.max_severity, 'critical', 'max_severity is NOT touched — the alert is still open');
    assert.equal(f.autofixEnabled, true);
  });

  it('does NOT downgrade when autofix is off (stays high)', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': { vulns: { count: 1, critical: 1, high: 0, max_severity: 'critical' }, autofix: { enabled: false, paused: false } },
    });
    const [f] = detectOpenVulnerabilities(repos, details);
    assert.equal(f.priority, 'high');
  });

  it('does NOT downgrade a multi-source finding even with autofix in flight (code-scanning still needs manual work)', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': {
        vulns: { count: 1, critical: 1, high: 0, max_severity: 'critical' },
        codeScanning: { count: 1, critical: 1, high: 0, max_severity: 'critical' },
        autofix: { enabled: true, paused: false },
      },
    });
    const [f] = detectOpenVulnerabilities(repos, details);
    assert.deepEqual(f.sources, ['dependabot', 'code-scanning']);
    assert.equal(f.priority, 'high', 'a code-scanning source keeps priority — autofix cannot fix it');
  });

  // The blind spot: autofix ON says GitHub OPENS the fix PR, not that it lands.
  // A security-pr-stuck finding for the repo is evidence it is not landing, so
  // the in-flight downgrade must not apply.
  const STUCK = { type: 'security-pr-stuck', repo: 'repo-a', stuckPRs: [{ number: 5, age: 20, state: 'ci-red' }], priority: 'medium' };
  const inFlightCritical = () => {
    const repos = [makeRepo('repo-a')];
    return [repos, makeDetails(repos, {
      'repo-a': { vulns: { count: 2, critical: 1, high: 1, max_severity: 'critical' }, autofix: { enabled: true, paused: false } },
    })];
  };

  const IN_FLIGHT = { 'repo-a': { inFlight: true, unaddressed: 0, unpatched: 0 } };

  it('keeps a dependabot-only finding high when its fix PR is stuck, despite autofix in flight', () => {
    const [repos, details] = inFlightCritical();
    // Even if a plausible grouped PR made the raw evidence say in flight, the
    // stuck strict match wins.
    const [f] = detectOpenVulnerabilities(repos, details, { stuckSecurityPRs: [STUCK], fixEvidence: IN_FLIGHT });
    assert.equal(f.priority, 'high', 'a stuck fix is not remediation in flight');
    assert.equal(f.fixStuck, true);
    assert.equal(f.autofixEnabled, true, 'the setting is still reported as it is');
  });

  it('still downgrades when the only stuck PR belongs to another repo', () => {
    const [repos, details] = inFlightCritical();
    const [f] = detectOpenVulnerabilities(repos, details, { stuckSecurityPRs: [{ ...STUCK, repo: 'other' }], fixEvidence: IN_FLIGHT });
    assert.equal(f.priority, 'medium', 'a fresh (or absent) fix PR leaves the in-flight downgrade in place');
    assert.ok(!('fixStuck' in f), 'absence of a stuck PR is not asserted as a field');
  });

  it('does NOT downgrade on the setting alone: no evidence read means fixInFlight null and priority high', () => {
    const [repos, details] = inFlightCritical();
    const [f] = detectOpenVulnerabilities(repos, details);
    assert.equal(f.priority, 'high', 'autofix ON with no evidence is not in flight');
    assert.equal(f.fixInFlight, null);
    assert.match(buildRemediationPlan(f).rationale, /could not be read/);
  });

  it('does NOT downgrade when the evidence says no Dependabot PR addresses the alerts (the motivating repos)', () => {
    const [repos, details] = inFlightCritical();
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: { 'repo-a': { inFlight: false, unaddressed: 2, unpatched: 1 } } });
    assert.equal(f.priority, 'high');
    assert.equal(f.fixInFlight, false);
    assert.equal(f.unaddressedAlerts, 2);
    assert.equal(f.unpatchedAlerts, 1);
    const { rationale } = buildRemediationPlan(f);
    assert.match(rationale, /no open Dependabot PR addresses 2 alert\(s\)/);
    assert.match(rationale, /1 alert\(s\) have no patched version/);
    assert.doesNotMatch(rationale, /in flight/);
  });

  it('does NOT downgrade a repo carrying a stalled-alert finding, even with in-flight evidence', () => {
    const [repos, details] = inFlightCritical();
    const stalled = { type: 'stalled-alert', repo: 'repo-a', alerts: [], priority: 'medium' };
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: IN_FLIGHT, stalledAlerts: [stalled] });
    assert.equal(f.priority, 'high');
    assert.equal(f.fixInFlight, false);
    assert.equal(f.alertStalled, true);
    assert.match(buildRemediationPlan(f).rationale, /stalled/);
  });

  // A stalled alert or a stuck fix is a definite gap: it must win over an
  // unverified lockfile (#500) or an unread repo, never be softened into null.
  const UNVERIFIED = { 'repo-a': { inFlight: null, unaddressed: 0, unpatched: 0, unidentified: 0, unverified: 1 } };

  it('a stalled-alert finding wins over an unverified lockfile: fixInFlight false, not null', () => {
    const [repos, details] = inFlightCritical();
    const stalled = { type: 'stalled-alert', repo: 'repo-a', alerts: [], priority: 'medium' };
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: UNVERIFIED, stalledAlerts: [stalled] });
    assert.equal(f.fixInFlight, false);
    assert.equal(f.priority, 'high');
    assert.equal(f.alertStalled, true);
    assert.ok(!('lockfileUnverified' in f), 'the null-only annotation does not ride a false');
    assert.equal(f.unverifiedAlerts, 1, 'the unverified count is still reported among the gaps');
    assert.match(buildRemediationPlan(f).rationale, /stalled/);
  });

  it('a stalled-alert or stuck finding wins over unread evidence too, without inventing counts', () => {
    const [repos, details] = inFlightCritical();
    const stalled = { type: 'stalled-alert', repo: 'repo-a', alerts: [], priority: 'medium' };
    const [a] = detectOpenVulnerabilities(repos, details, { stalledAlerts: [stalled] });
    assert.equal(a.fixInFlight, false);
    assert.ok(!('unaddressedAlerts' in a), 'nothing was read, so no counts are claimed');
    const [b] = detectOpenVulnerabilities(repos, details, { stuckSecurityPRs: [STUCK], fixEvidence: UNVERIFIED });
    assert.equal(b.fixInFlight, false);
    assert.equal(b.fixStuck, true);
    const [c] = detectOpenVulnerabilities(repos, details, { stalledAlerts: [stalled], fixEvidence: { 'repo-a': { inFlight: null, liveAlertsMissing: true, unaddressed: 0, unpatched: 0, unidentified: 0, unverified: 0 } } });
    assert.equal(c.fixInFlight, false);
    assert.ok(!('liveAlertsMissing' in c) && !('unaddressedAlerts' in c));
  });

  it('an unverified lockfile alone is null with lockfileUnverified, and never downgrades', () => {
    const [repos, details] = inFlightCritical();
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: UNVERIFIED });
    assert.equal(f.fixInFlight, null);
    assert.equal(f.priority, 'high');
    assert.equal(f.lockfileUnverified, true);
    assert.equal(f.unverifiedAlerts, 1);
  });

  it('a live read with no alert is unverifiable: fixInFlight null, priority high, and the rationale says why', () => {
    const [repos, details] = inFlightCritical();
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: { 'repo-a': { inFlight: null, liveAlertsMissing: true, unaddressed: 0, unpatched: 0, unidentified: 0 } } });
    assert.equal(f.priority, 'high');
    assert.equal(f.fixInFlight, null);
    assert.equal(f.liveAlertsMissing, true);
    const { rationale } = buildRemediationPlan(f);
    assert.match(rationale, /live alerts read returned no critical\/high alert/);
    assert.doesNotMatch(rationale, /no recent Dependabot PR/);
  });

  it('names unidentified alerts in the rationale', () => {
    const [repos, details] = inFlightCritical();
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: { 'repo-a': { inFlight: false, unaddressed: 0, unpatched: 0, unidentified: 1 } } });
    assert.equal(f.unidentifiedAlerts, 1);
    assert.match(buildRemediationPlan(f).rationale, /1 alert\(s\) could not be matched to a package/);
  });

  it('does NOT downgrade a multi-source finding even when the evidence says in flight', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': {
        vulns: { count: 1, critical: 1, high: 0, max_severity: 'critical' },
        codeScanning: { count: 1, critical: 1, high: 0, max_severity: 'critical' },
        autofix: { enabled: true, paused: false },
      },
    });
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: IN_FLIGHT });
    assert.equal(f.fixInFlight, true);
    assert.equal(f.priority, 'high', 'code-scanning still needs manual work autofix cannot do');
  });

  it('never raises a priority: a high-only finding with no evidence stays medium', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': { vulns: { count: 1, critical: 0, high: 1, max_severity: 'high' }, autofix: { enabled: true, paused: false } },
    });
    const [f] = detectOpenVulnerabilities(repos, details, { fixEvidence: { 'repo-a': { inFlight: false, unaddressed: 1, unpatched: 0 } } });
    assert.equal(f.priority, 'medium');
  });

  it('does not mark a code-scanning-only finding fixStuck — a Dependabot PR cannot fix it', () => {
    const repos = [makeRepo('repo-a')];
    const details = makeDetails(repos, {
      'repo-a': { codeScanning: { count: 1, critical: 1, high: 0, max_severity: 'critical' } },
    });
    const [f] = detectOpenVulnerabilities(repos, details, { stuckSecurityPRs: [STUCK] });
    assert.ok(!('fixStuck' in f));
  });

  it('names the stuck fix in the remediation rationale instead of "in flight"', () => {
    const [repos, details] = inFlightCritical();
    const [f] = detectOpenVulnerabilities(repos, details, { stuckSecurityPRs: [STUCK] });
    const plan = buildRemediationPlan(f);
    assert.match(plan.rationale, /stuck/);
    assert.doesNotMatch(plan.rationale, /in flight/);
  });

  it('does not attach autofixEnabled to code-scanning / secret-scanning-only findings', () => {
    const repos = [makeRepo('cs'), makeRepo('secret')];
    const details = makeDetails(repos, {
      cs: { vulns: { count: 0, max_severity: null }, codeScanning: { count: 1, critical: 1, high: 0, max_severity: 'critical' }, autofix: { enabled: true, paused: false } },
      secret: { vulns: { count: 0, max_severity: null }, secretScanning: { count: 1 }, autofix: { enabled: true, paused: false } },
    });
    const findings = detectOpenVulnerabilities(repos, details);
    const cs = findings.find(f => f.repo === 'cs');
    const secret = findings.find(f => f.repo === 'secret');
    assert.ok(!('autofixEnabled' in cs), 'code-scanning-only finding has no autofixEnabled field');
    assert.ok(!('autofixEnabled' in secret), 'secret-scanning-only finding has no autofixEnabled field');
    assert.equal(cs.priority, 'high');
    assert.equal(secret.priority, 'high');
  });

  it('records the in-flight distinction in the remediation rationale', () => {
    const repos = [makeRepo('on'), makeRepo('off')];
    const details = makeDetails(repos, {
      on: { vulns: { count: 1, high: 1, max_severity: 'high' }, autofix: { enabled: true, paused: false } },
      off: { vulns: { count: 1, high: 1, max_severity: 'high' }, autofix: { enabled: false, paused: false } },
    });
    const findings = attachRemediationPlans(detectOpenVulnerabilities(repos, details));
    assert.match(findings.find(f => f.repo === 'on').remediation.rationale, /in flight/i);
    assert.match(findings.find(f => f.repo === 'off').remediation.rationale, /not being driven|OFF/i);
  });
});

describe('buildRemediationPlan', () => {
  // TEMPLATABLE_TOOLS and the templated STANDARD_TARGET_FILES entries are
  // derived from TEMPLATES; a hand-kept copy once dropped osv-scanner and routed
  // it to 'manual', so no PR was ever opened.
  it('routes every apply template to the template executor at its own path', () => {
    for (const [tool, { path }] of Object.entries(TEMPLATES)) {
      const plan = buildRemediationPlan({ type: 'standards-gap', tool, nonCompliant: ['r'] });
      assert.equal(plan.executor, 'template', tool);
      assert.deepEqual(plan.targetFiles, [path], tool);
    }
  });

  it('routes a templatable standards tool to the template executor', () => {
    const plan = buildRemediationPlan({
      type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['repo-a', 'repo-b'], adoptionRate: 0.6,
    });
    assert.equal(plan.executor, 'template');
    assert.deepEqual(plan.targetFiles, ['.github/workflows/codeql-analysis.yml']);
    assert.match(plan.intent, /code-scanning/);
    assert.match(plan.rationale, /60%/);
    assert.ok(plan.acceptanceCriteria.length >= 1);
  });

  it('routes dependabot-actions to template despite the apply.js key alias', () => {
    const plan = buildRemediationPlan({ type: 'standards-gap', tool: 'dependabot-actions', nonCompliant: ['r'] });
    assert.equal(plan.executor, 'template');
    assert.deepEqual(plan.targetFiles, ['.github/dependabot.yml']);
  });

  it('routes issue-form-templates to template (a single generic form satisfies the detector)', () => {
    const plan = buildRemediationPlan({ type: 'standards-gap', tool: 'issue-form-templates', nonCompliant: ['r'], adoptionRate: 0.5 });
    assert.equal(plan.executor, 'template');
    assert.deepEqual(plan.targetFiles, ['.github/ISSUE_TEMPLATE/bug_report.yml']);
  });

  it('routes dependabot-auto-merge to template with the workflow target file', () => {
    const plan = buildRemediationPlan({ type: 'standards-gap', tool: 'dependabot-auto-merge', nonCompliant: ['r'], adoptionRate: 0.5 });
    assert.equal(plan.executor, 'template');
    assert.deepEqual(plan.targetFiles, ['.github/workflows/dependabot-auto-merge.yml']);
  });

  it('routes release-cadence to template with the release workflow target file', () => {
    const plan = buildRemediationPlan({ type: 'standards-gap', tool: 'release-cadence', nonCompliant: ['r'], adoptionRate: 0.4 });
    assert.equal(plan.executor, 'template');
    assert.deepEqual(plan.targetFiles, ['.github/workflows/release.yml']);
  });

  it('routes osv-scanner to template with the scanner workflow target file', () => {
    const plan = buildRemediationPlan({ type: 'standards-gap', tool: 'osv-scanner', nonCompliant: ['r'] });
    assert.equal(plan.executor, 'template');
    assert.deepEqual(plan.targetFiles, ['.github/workflows/osv-scanner.yml']);
  });

  it('routes a content-tailored standards tool to the agent executor', () => {
    const plan = buildRemediationPlan({ type: 'standards-gap', tool: 'contributing-guide', nonCompliant: ['r'] });
    assert.equal(plan.executor, 'agent');
    assert.deepEqual(plan.targetFiles, ['CONTRIBUTING.md']);
  });

  it('keeps ci-workflows agent-routed (a static CI workflow cannot be safely generic)', () => {
    const plan = buildRemediationPlan({ type: 'standards-gap', tool: 'ci-workflows', nonCompliant: ['r'] });
    assert.equal(plan.executor, 'agent');
  });

  it('routes license and secret-scanning gaps to the manual executor', () => {
    assert.equal(buildRemediationPlan({ type: 'standards-gap', tool: 'license', nonCompliant: ['r'] }).executor, 'manual');
    assert.equal(buildRemediationPlan({ type: 'standards-gap', tool: 'secret-scanning', nonCompliant: ['r'] }).executor, 'manual');
  });

  it('routes code-review-bot to the settings executor with no target file (ruleset toggle, not a committed file)', () => {
    const plan = buildRemediationPlan({ type: 'standards-gap', tool: 'code-review-bot', nonCompliant: ['r'], adoptionRate: 0.4 });
    assert.equal(plan.executor, 'settings');
    assert.deepEqual(plan.targetFiles, []);
  });

  it('routes tier-uplift to agent with one acceptance criterion per failing check', () => {
    const plan = buildRemediationPlan({
      type: 'tier-uplift', repo: 'repo-x', currentTier: 'silver', targetTier: 'gold',
      failingChecks: [{ name: 'check-1' }, { name: 'check-2' }],
    });
    assert.equal(plan.executor, 'agent');
    assert.equal(plan.acceptanceCriteria.length, 2);
    assert.match(plan.intent, /silver to gold/);
  });

  it('routes policy-drift to manual, with a LICENSE target only for license drift', () => {
    const license = buildRemediationPlan({ type: 'policy-drift', category: 'license', repo: 'r', expected: 'MIT', actual: 'GPL-3.0' });
    assert.equal(license.executor, 'manual');
    assert.deepEqual(license.targetFiles, ['LICENSE']);
    const ci = buildRemediationPlan({ type: 'policy-drift', category: 'ci-reliability', repo: 'r', expected: '90%', actual: '60%' });
    assert.deepEqual(ci.targetFiles, []);
  });

  it('routes dependabot-stale to manual and reports the oldest PR age', () => {
    const plan = buildRemediationPlan({
      type: 'dependabot-stale', repo: 'r', stalePRs: [{ number: 1, age: 35 }, { number: 2, age: 70 }],
    });
    assert.equal(plan.executor, 'manual');
    assert.match(plan.rationale, /70 days/);
  });

  it('routes open-vulnerability to manual and reports counts + sources', () => {
    const plan = buildRemediationPlan({
      type: 'open-vulnerability', repo: 'r', critical: 2, high: 1, secretScanning: 3, sources: ['dependabot', 'secret-scanning'],
    });
    assert.equal(plan.executor, 'manual');
    assert.deepEqual(plan.targetFiles, []);
    assert.match(plan.rationale, /2 critical/);
    assert.match(plan.rationale, /3 secret-scanning/);
    assert.match(plan.rationale, /dependabot/);
  });

  it('falls back to manual for an unknown finding type', () => {
    const plan = buildRemediationPlan({ type: 'something-new' });
    assert.equal(plan.executor, 'manual');
    assert.deepEqual(plan.acceptanceCriteria, []);
  });
});

describe('attachRemediationPlans', () => {
  it('adds a remediation plan to every finding without mutating the input', () => {
    const findings = [
      { type: 'standards-gap', tool: 'code-scanning', nonCompliant: ['a'] },
      { type: 'tier-uplift', repo: 'b', currentTier: 'bronze', targetTier: 'silver', failingChecks: [] },
    ];
    const result = attachRemediationPlans(findings);
    assert.equal(result.length, 2);
    assert.ok(result.every(f => f.remediation && f.remediation.executor));
    assert.equal(findings[0].remediation, undefined, 'input findings must not be mutated');
  });

  it('returns an empty array for non-array input', () => {
    assert.deepEqual(attachRemediationPlans(null), []);
  });
});

// --- priorAutofixNotDrivenCount (ADR-012 dashboard trend) ---

describe('priorAutofixNotDrivenCount', () => {
  it('counts dependabot-sourced not-driven findings in a prior weekly snapshot', () => {
    const priorWeekly = {
      _week: '2026-W29',
      findings: [
        { type: 'open-vulnerability', repo: 'a', sources: ['dependabot'], autofixEnabled: false },
        { type: 'open-vulnerability', repo: 'b', sources: ['dependabot'], autofixEnabled: false },
        { type: 'open-vulnerability', repo: 'c', sources: ['dependabot'], autofixEnabled: true },
        { type: 'open-vulnerability', repo: 'd', sources: ['code-scanning'] },
        { type: 'standards-gap', tool: 'license' },
      ],
    };
    assert.equal(priorAutofixNotDrivenCount(priorWeekly), 2);
  });

  it('returns null when there is no prior snapshot', () => {
    assert.equal(priorAutofixNotDrivenCount(null), null);
    assert.equal(priorAutofixNotDrivenCount(undefined), null);
  });

  it('returns null when the prior snapshot has no findings array', () => {
    assert.equal(priorAutofixNotDrivenCount({ _week: '2026-W29' }), null);
  });

  it('returns 0 (not null) when the prior snapshot had findings but none were not-driven', () => {
    const priorWeekly = { findings: [{ type: 'open-vulnerability', repo: 'a', sources: ['dependabot'], autofixEnabled: true }] };
    assert.equal(priorAutofixNotDrivenCount(priorWeekly), 0);
  });
});

// --- runGovernance — autofix-not-driven trend wiring ---

describe('runGovernance — governance-weekly trend persistence', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('reads the prior governance-weekly snapshot before writing this run\'s, and stashes the prior not-driven count on context', async () => {
    // auditDependabot's gh.paginate('/pulls') is the only network call runGovernance
    // makes once context.repoDetails is pre-supplied (skips fetchPortfolioDetails).
    // An empty page ends pagination immediately with no stale Dependabot PRs.
    globalThis.fetch = async () => ({
      ok: true, status: 200, headers: new Map(),
      json: async () => [], text: async () => '[]',
    });

    const repos = [makeRepo('repo-a')];
    const repoDetails = makeDetails(repos, {
      'repo-a': { vulns: { count: 1, critical: 0, high: 1, max_severity: 'high' }, autofix: { enabled: false, paused: false } },
    });

    const priorWeekly = {
      _week: '2026-W29',
      findings: [
        { type: 'open-vulnerability', repo: 'repo-a', sources: ['dependabot'], autofixEnabled: false },
        { type: 'open-vulnerability', repo: 'repo-b', sources: ['dependabot'], autofixEnabled: false },
      ],
    };
    const calls = [];
    const store = {
      readRepoCache: async () => null,
      readLatestGovernanceWeekly: async () => { calls.push('read'); return priorWeekly; },
      writeGovernanceWeekly: async (findings) => { calls.push('writeWeekly'); return findings; },
      writeGovernanceFindings: async (findings) => { calls.push('writeLatest'); return findings; },
    };

    const context = { owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store, repoDetails };
    await runGovernance(context);

    assert.equal(context.priorAutofixNotDrivenCount, 2, 'both prior findings were dependabot-sourced and not-driven');
    assert.deepEqual(calls, ['read', 'writeWeekly', 'writeLatest'], 'reads the prior snapshot before either write, mirroring readLatestPortfolioWeekly ordering');
  });

  it('leaves priorAutofixNotDrivenCount null on the first run (no prior snapshot, no store)', async () => {
    globalThis.fetch = async () => ({
      ok: true, status: 200, headers: new Map(),
      json: async () => [], text: async () => '[]',
    });
    const repos = [makeRepo('repo-a')];
    const repoDetails = makeDetails(repos);
    const context = { owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store: null, repoDetails };

    await runGovernance(context);

    assert.equal(context.priorAutofixNotDrivenCount, undefined, 'no store means no persistence pass runs at all');
  });
});

describe('runGovernance — repos it could not read', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  const run = async (status, config = {}) => {
    globalThis.fetch = async (url) => {
      const body = String(url).includes('/actions/runs') ? { total_count: 0, workflow_runs: [] } : [];
      return { ok: status === 200, status, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
    };
    const repos = [makeRepo('repo-a')];
    const context = { owner: 'acme', token: 'tok', portfolio: { repos }, config, store: null, repoDetails: makeDetails(repos) };
    await runGovernance(context);
    return context.governanceUnread;
  };

  it('records a repo whose reads fail, so an empty list is not read as clean', async () => {
    assert.deepEqual(await run(403), ['repo-a']);
  });

  // The three audits own their per-repo errors, so each must hand the name on:
  // here only the release audit has something to read, and it fails.
  it('records a repo only the release audit could not read', async () => {
    const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString();
    const releasePR = {
      number: 7, title: 'chore(main): release 1.1.0', state: 'open', draft: false, created_at: daysAgo(1), updated_at: daysAgo(1),
      user: { login: 'github-actions[bot]', type: 'Bot' }, labels: [{ name: 'autorelease: pending' }],
      head: { ref: 'release-please--branches--main', sha: 'abc', repo: { full_name: 'acme/repo-a' } },
      base: { ref: 'main', repo: { full_name: 'acme/repo-a' } },
    };
    const answer = compareStatus => async (url) => {
      const path = new URL(String(url)).pathname;
      let body = [];
      if (path.endsWith('/actions/runs')) body = { total_count: 0, workflow_runs: [] };
      else if (path.endsWith('/check-runs')) body = { total_count: 0, check_runs: [] };
      else if (path.endsWith('/pulls')) body = [releasePR];
      else if (path.endsWith('/pulls/7')) body = releasePR;
      else if (path.endsWith('/releases')) body = [{ tag_name: 'v1.0.0', draft: false, published_at: daysAgo(3) }];
      else if (path.includes('/compare/')) body = { commits: [] };
      const status = path.includes('/compare/') ? compareStatus : 200;
      return { ok: status === 200, status, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
    };
    const unreadWith = async (compareStatus) => {
      globalThis.fetch = answer(compareStatus);
      const repos = [makeRepo('repo-a')];
      const context = { owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store: null, repoDetails: makeDetails(repos) };
      await runGovernance(context);
      return context.governanceUnread;
    };
    assert.deepEqual(await unreadWith(200), []);
    assert.deepEqual(await unreadWith(404), ['repo-a']);
  });

  it('records every repo when a detector fails outright', async () => {
    const config = { get 'owner-move'() { throw new Error('boom'); } };
    assert.deepEqual(await run(200, config), ['repo-a']);
  });

  it('records nothing when every read answers', async () => {
    assert.deepEqual(await run(200), []);
  });
});

// Regression guard for a real mistake, not a hypothetical one.
//
// An earlier attempt (PR #347, abandoned) fed `[...portfolio.repos,
// ...portfolio.privateRepos]` into these detectors and tagged the resulting
// findings `private: true`. An adversarial review found 14 live disclosure
// paths, because `context.governanceFindings` and `context.repoDetails` are
// shared across phases and reach GitHub Pages, the LLM prompt and the propose
// soak ledger without passing any filter. Worse, `detectStandardsGaps` emits
// ONE finding per standard carrying `nonCompliant`/`compliant` ARRAYS of repo
// names — so a finding "about" a public standard silently contained the private
// name, and per-finding tagging could never have caught it.
//
// The fix was to keep private repos out of governance entirely (they are handled
// by private-watch.js). This test fails if anyone wires them back in.
const UNGUARDED = { hasAutoMergeWorkflow: true, allowAutoMerge: true, requiresStatusChecks: false };
describe('runGovernance — private repos must never enter the governance pipeline', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('produces no finding referencing a private repo, in any field', async () => {
    // Return a long-stale Dependabot PR for every repo, so auditDependabot also
    // produces a finding. With an empty page it emits nothing and this guard
    // would not cover the audit path at all.
    // Two PRs per repo: one Dependabot (feeds auditDependabot) and one on a
    // repo-butler/* branch (feeds auditButlerPRs). Without the second, the
    // butler-PR detector never fires during this guard and its contribution to
    // the findings — including the private repo's name in a `repo` field —
    // would go unchecked as the phase grows.
    const stalePR = [{
      number: 1,
      title: 'chore(deps): bump something',
      user: { login: 'dependabot[bot]' },
      created_at: new Date(Date.now() - 90 * 86400000).toISOString(),
    }, {
      number: 2,
      title: 'chore: add codeowners configuration',
      user: { login: 'repo-butler-app[bot]' },
      created_at: new Date(Date.now() - 90 * 86400000).toISOString(),
      head: { ref: 'repo-butler/apply-codeowners', sha: 'deadbeef' },
      body: '*Opened automatically by [Repo Butler](https://github.com/IsmaelMartinez/repo-butler)*',
      labels: [],
      draft: false,
    }, {
      // A Dependabot security PR fixing the high lodash alert below, so the
      // security-pr-stuck detector fires in this guard too.
      number: 3,
      title: 'Bump lodash from 4.17.20 to 4.17.21',
      user: { login: 'dependabot[bot]' },
      created_at: new Date(Date.now() - 90 * 86400000).toISOString(),
      head: { ref: 'dependabot/npm_and_yarn/lodash-4.17.21', sha: 'cafef00d', repo: { full_name: 'acme/same' } },
      base: { ref: 'main', repo: { full_name: 'acme/same' } },
    }];
    // A stale open Dependabot alert for every repo, so detectStalledAlerts (G13)
    // fires too; with an empty alerts page it emits nothing and a private repo
    // widened into its call would go unnoticed.
    const staleAlert = [{
      number: 1,
      state: 'open',
      created_at: new Date(Date.now() - 40 * 86400000).toISOString(),
      dependency: { package: { ecosystem: 'npm', name: 'left-pad' }, manifest_path: 'package-lock.json' },
      security_vulnerability: { severity: 'medium', first_patched_version: { identifier: '1.3.1' }, vulnerable_version_range: '< 1.3.1' },
      security_advisory: { vulnerabilities: [{ package: { ecosystem: 'npm', name: 'left-pad' }, vulnerable_version_range: '< 1.3.1' }] },
    }, {
      number: 2,
      state: 'open',
      created_at: new Date(Date.now() - 40 * 86400000).toISOString(),
      dependency: { package: { ecosystem: 'npm', name: 'lodash' }, manifest_path: 'package-lock.json' },
      security_vulnerability: { severity: 'high', first_patched_version: { identifier: '4.17.21' }, vulnerable_version_range: '< 4.17.21' },
      security_advisory: { vulnerabilities: [{ package: { ecosystem: 'npm', name: 'lodash' }, vulnerable_version_range: '< 4.17.21' }] },
    }];
    // Every requested URL, so a detector that merely LISTS a private repo's PRs
    // or alerts (fetchOpenPRs, whose map is only read back by public names) is
    // caught even when it never produces a finding.
    const fetched = [];
    globalThis.fetch = async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      fetched.push(u);
      // The security-pr-stuck detector confirms a fix against the lockfile at
      // the PR head (#500); only that read carries a ref, so G13's own
      // ref-less manifest reads still see nothing.
      if (u.includes('/contents/package-lock.json') && u.includes('ref=')) {
        const lock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/lodash': { version: '4.17.21' } } };
        const body = { content: Buffer.from(JSON.stringify(lock)).toString('base64'), encoding: 'base64', sha: 'b1' };
        return { ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
      }
      const body = u.includes('/pulls') ? stalePR : u.includes('/dependabot/alerts') ? staleAlert : [];
      return { ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
    };

    const CANARY = 'ZZLEAKCANARYZZ';
    // Three compliant public repos, so a 3-of-4 majority (>= the 0.6 threshold)
    // exists for detectPolicyDrift to infer an implicit standard from.
    const repos = [makeRepo('repo-a'), makeRepo('repo-b'), makeRepo('repo-c')];
    const privateRepos = [makeRepo(CANARY)];

    // Details ARE supplied for the private repo, and it is made non-compliant on
    // every axis each detector reads — missing license, no CI, no issue template,
    // low community health, AND open high-severity vulns. Any detector that
    // reaches it is then guaranteed to emit its name. Withholding details, or
    // making it compliant, would let this guard pass for the wrong reason —
    // which an earlier version of this test did.
    const repoDetails = makeDetails([...repos, ...privateRepos], {
      [CANARY]: {
        license: null,
        ci: 0,
        communityHealth: 10,
        hasIssueTemplate: false,
        ciPassRate: 0.1,
        vulns: { count: 3, critical: 0, high: 3, max_severity: 'high' },
        ...UNGUARDED,
      },
      // One public repo unguarded too, so the automerge-unguarded detector
      // provably runs in this guard (asserted below).
      'repo-a': UNGUARDED,
    });

    const written = [];
    const store = {
      readRepoCache: async () => null,
      readLatestGovernanceWeekly: async () => null,
      writeGovernanceWeekly: async (f) => { written.push(f); },
      writeGovernanceFindings: async (f) => { written.push(f); },
    };

    // A real standards config, so detectStandardsGaps actually runs. With an
    // empty config no standards are parsed, no findings are produced, and the
    // guard would pass vacuously.
    const config = {
      standards: {
        license: 'universal',
        'ci-workflows': 'universal',
        'issue-form-templates': 'universal',
      },
    };

    const context = {
      owner: 'acme', token: 'tok',
      portfolio: { repos, privateRepos },
      config, store, repoDetails,
    };
    await runGovernance(context);

    // Assert the butler-PR path actually FIRED before asserting it stayed
    // clean. Without this the guard passes just as happily when the detector
    // emits nothing at all — renaming the branch prefix would silently stop
    // covering this path while the canary assertion below still went green,
    // which is the "passes for the wrong reason" failure this file's earlier
    // version already suffered once.
    assert.ok(context.governanceFindings.some(f => f.type === 'stale-butler-pr'),
      'the stale-butler-pr detector must have run for this guard to mean anything');
    assert.ok(context.governanceFindings.some(f => f.type === 'stalled-alert'),
      'the stalled-alert detector must have run for this guard to mean anything');
    assert.ok(context.governanceFindings.some(f => f.type === 'automerge-unguarded'),
      'the automerge-unguarded detector must have run for this guard to mean anything');
    assert.ok(context.governanceFindings.some(f => f.type === 'security-pr-stuck'),
      'the security-pr-stuck detector must have run for this guard to mean anything');
    assert.ok(!fetched.some(u => u.includes(CANARY)),
      `a governance request named the private repo:\n${fetched.filter(u => u.includes(CANARY)).join('\n')}`);

    // Serialised, so the canary is caught wherever it hides — `repo`, a
    // `nonCompliant`/`compliant` array, a remediation plan, a rationale string.
    const serialised = JSON.stringify(context.governanceFindings);
    assert.ok(!serialised.includes(CANARY),
      `private repo name reached context.governanceFindings:\n${serialised}`);

    for (const batch of written) {
      assert.ok(!JSON.stringify(batch).includes(CANARY),
        'private repo name reached a data-branch write');
    }
  });
});

// --- detectTierRegressions (G7 — the Gold ratchet) ---
//
// The mirror image of tier-uplift: uplift fires on opportunity, tier-regression
// fires on loss. Detection is a pure diff of two portfolio-weekly-shaped
// snapshots via the same detectTierChanges core the dashboard's "since the last
// run" strip uses. The real-data case uses the committed W26/W27 snapshots from
// the data branch — the 2026-07 release-drift week, when nine repos crossed the
// 90-day release boundary at once and fell gold→silver. (The plan of record
// originally named the W29/W30 pair with six regressions, but weekly files are
// overwritten intra-week and that pair healed to uplifts-only before this
// landed; W26/W27 is the pair that still carries real regressions.)

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

function weeklySnap(tiers) {
  const repos = {};
  for (const [name, tier] of Object.entries(tiers)) repos[name] = { computed: { tier } };
  return { schema_version: 'v1', repos };
}

describe('detectTierRegressions', () => {
  it('emits exactly one tier-regression finding for a fabricated gold-to-silver pair', () => {
    const prior = { ...weeklySnap({ 'repo-a': 'gold', 'repo-b': 'silver' }), _week: '2026-W26' };
    const current = weeklySnap({ 'repo-a': 'silver', 'repo-b': 'silver' });

    const findings = detectTierRegressions(current, prior);

    assert.deepEqual(findings, [{
      type: 'tier-regression',
      repo: 'repo-a',
      previousTier: 'gold',
      currentTier: 'silver',
      priorWeek: '2026-W26',
      priority: 'high',
    }]);
  });

  it('does not report a regression for a repo whose tier was scored without a ci reading', () => {
    // The false-alarm shape. `ci: null` means the workflow listing was never
    // read, and computeHealthTier's `(r.ci || 0)` then fails both CI checks —
    // correct for withholding gold, but it drops the tier, and diffing that
    // drop would file a HIGH-priority regression from one failed request.
    const prior = { ...weeklySnap({ 'repo-a': 'gold', 'repo-b': 'gold' }), _week: '2026-W26' };
    const current = weeklySnap({ 'repo-a': 'bronze', 'repo-b': 'bronze' });
    current.repos['repo-a'].ci = null;   // unread this run
    current.repos['repo-b'].ci = 4;      // genuinely observed

    const findings = detectTierRegressions(current, prior);

    // Only the evidenced decline is reported.
    assert.deepEqual(findings.map(f => f.repo), ['repo-b']);
  });

  it('does not report a regression for a repo whose issue listing went unread (#531)', () => {
    // open_issues and open_bugs both null: the listing failed, the issue-count
    // check failed for want of evidence, and nothing observed got worse.
    const prior = { ...weeklySnap({ 'repo-a': 'gold', 'repo-b': 'gold', 'repo-c': 'gold' }), _week: '2026-W26' };
    const current = weeklySnap({ 'repo-a': 'silver', 'repo-b': 'silver', 'repo-c': 'silver' });
    Object.assign(current.repos['repo-a'], { open_issues: null, open_bugs: null });  // unread
    Object.assign(current.repos['repo-b'], { open_issues: 45, open_bugs: null });    // observed
    Object.assign(current.repos['repo-c'], { open_issues: null, open_bugs: 12 });    // bugs observed

    assert.deepEqual(detectTierRegressions(current, prior).map(f => f.repo).sort(), ['repo-b', 'repo-c']);
  });

  it('still reports regressions for snapshot shapes with no ci key at all', () => {
    // An ABSENT key is an older snapshot format, not an unknown. Treating it as
    // unknown would switch regression detection off for every archived week.
    const prior = { ...weeklySnap({ 'repo-a': 'gold' }), _week: '2026-W26' };
    const current = weeklySnap({ 'repo-a': 'silver' });
    assert.equal('ci' in current.repos['repo-a'], false);

    assert.deepEqual(detectTierRegressions(current, prior).map(f => f.repo), ['repo-a']);
  });

  // A weekly record scored the way store.js writes it, stored checks included.
  const now = new Date().toISOString();
  const scored = (overrides = {}) => {
    const r = {
      ci: 2, license: 'MIT', open_bugs: 0, communityHealth: 90, released_at: now, pushed_at: now, commits_6mo: 10,
      vulns: { count: 0, max_severity: null }, codeScanning: { count: 0, max_severity: null }, secretScanning: { count: 0 },
      ...overrides,
    };
    const { tier, checks } = computeHealthTier(r);
    return { ...r, computed: { tier, checks } };
  };

  it('does not report a regression to or from a provisional tier (#452)', () => {
    // An unread scanner on an otherwise-Gold repo withholds Gold — right for the
    // tier, but no evidence that anything got worse.
    const prior = { schema_version: 'v1', _week: '2026-W26', repos: {
      'repo-a': scored(),
      'repo-b': scored({ vulns: { unreadable: true } }),   // provisional last week
      'repo-c': scored(),
    } };
    const current = { schema_version: 'v1', repos: {
      'repo-a': scored({ secretScanning: { unreadable: true } }),   // provisional this week
      'repo-b': scored({ license: 'None' }),
      'repo-c': scored({ codeScanning: null, secretScanning: null, vulns: { count: 1, high: 1, max_severity: 'high' } }),
    } };
    assert.equal(current.repos['repo-a'].computed.tier, 'silver');
    assert.deepEqual(detectTierRegressions(current, prior).map(f => f.repo), ['repo-c']);
  });

  it('still reports a drop an unread scanner did not cause (#452)', () => {
    // Silver → Bronze for want of a licence: the unread scanner withheld nothing.
    const prior = { schema_version: 'v1', _week: '2026-W26', repos: { 'repo-a': scored({ ci: 1 }) } };
    const current = { schema_version: 'v1', repos: { 'repo-a': scored({ ci: 1, license: 'None', vulns: { unreadable: true } }) } };
    assert.deepEqual([prior.repos['repo-a'].computed.tier, current.repos['repo-a'].computed.tier], ['silver', 'bronze']);
    assert.deepEqual(detectTierRegressions(current, prior).map(f => f.repo), ['repo-a']);
  });

  it('still reports regressions for snapshot shapes with no scanner keys at all', () => {
    // Keyed on the explicit marker, never on absence: archived weeks predating
    // the marker must keep producing regressions.
    const prior = { ...weeklySnap({ 'repo-a': 'gold' }), _week: '2026-W26' };
    const current = weeklySnap({ 'repo-a': 'silver' });
    for (const k of ['vulns', 'codeScanning', 'secretScanning']) assert.equal(k in current.repos['repo-a'], false);

    assert.deepEqual(detectTierRegressions(current, prior).map(f => f.repo), ['repo-a']);
  });

  it('still reports regressions for an older shape that recorded only some scanner keys', () => {
    // A missing scanner key beside a recorded one must not read as unread: the
    // otherwise-Gold prior week would then look provisional and be skipped.
    const prior = { schema_version: 'v1', _week: '2026-W26', repos: { 'repo-a': scored() } };
    delete prior.repos['repo-a'].codeScanning;
    delete prior.repos['repo-a'].secretScanning;
    const current = { schema_version: 'v1', repos: { 'repo-a': scored({ license: 'None' }) } };
    assert.equal(prior.repos['repo-a'].computed.tier, 'gold');
    assert.deepEqual(detectTierRegressions(current, prior).map(f => f.repo), ['repo-a']);
  });

  it('emits no tier-regression finding for an unchanged pair', () => {
    const tiers = { 'repo-a': 'gold', 'repo-b': 'silver', 'repo-c': 'bronze' };
    assert.deepEqual(detectTierRegressions(weeklySnap(tiers), weeklySnap(tiers)), []);
  });

  it('ignores uplifts — tier-regression fires on loss, never on recovery', () => {
    const prior = weeklySnap({ 'repo-a': 'silver' });
    const current = weeklySnap({ 'repo-a': 'gold' });
    assert.deepEqual(detectTierRegressions(current, prior), []);
  });

  it('emits no tier-regression finding on the first run (no prior weekly snapshot)', () => {
    assert.deepEqual(detectTierRegressions(weeklySnap({ 'repo-a': 'gold' }), null), []);
  });

  it('excludes shadow/test repos from tier-regression findings like every other detector', () => {
    const prior = weeklySnap({ 'real-app': 'gold', 'my-shadow-env': 'gold', 'test-repo-lab': 'gold' });
    const current = weeklySnap({ 'real-app': 'silver', 'my-shadow-env': 'silver', 'test-repo-lab': 'silver' });

    const findings = detectTierRegressions(current, prior);

    assert.deepEqual(findings.map(f => f.repo), ['real-app'],
      'REPO_EXCLUSION_PATTERNS repos never surface governance findings');
  });

  it('grades a tier-regression that did not fall from gold as medium priority', () => {
    const findings = detectTierRegressions(weeklySnap({ 'repo-a': 'bronze' }), weeklySnap({ 'repo-a': 'silver' }));
    assert.equal(findings.length, 1);
    assert.equal(findings[0].priority, 'medium');
    assert.equal(findings[0].priorWeek, null);
  });

  it('reports the nine real gold-to-silver tier-regressions in the W26/W27 release-drift pair', () => {
    const w26 = JSON.parse(readFileSync(join(FIXTURE_DIR, 'portfolio-weekly-2026-W26.json'), 'utf8'));
    const w27 = JSON.parse(readFileSync(join(FIXTURE_DIR, 'portfolio-weekly-2026-W27.json'), 'utf8'));
    w26._week = '2026-W26';

    const findings = detectTierRegressions(w27, w26);

    assert.equal(findings.length, 9, 'the release-drift week regressed exactly nine repos');
    for (const f of findings) {
      assert.equal(f.type, 'tier-regression');
      assert.equal(f.previousTier, 'gold');
      assert.equal(f.currentTier, 'silver');
      assert.equal(f.priority, 'high');
      assert.equal(f.priorWeek, '2026-W26');
    }
    assert.deepEqual(findings.map(f => f.repo).sort(), [
      'ai-model-advisor', 'betis-escocia', 'bonnie-wee-plot',
      'github-issue-triage-bot', 'ismaelmartinez.me.uk', 'repo-butler',
      'teams-for-linux', 'wifisentinel', 'yourear',
    ]);
  });
});

describe('buildRemediationPlan — tier-regression', () => {
  it('maps a tier-regression finding to a manual plan naming the lost tier', () => {
    const plan = buildRemediationPlan({
      type: 'tier-regression', repo: 'repo-a',
      previousTier: 'gold', currentTier: 'silver',
      priorWeek: '2026-W26', priority: 'high',
    });
    assert.equal(plan.executor, 'manual');
    assert.match(plan.intent, /repo-a/);
    assert.match(plan.rationale, /gold/);
    assert.match(plan.rationale, /silver/);
    assert.ok(plan.acceptanceCriteria.length > 0, 'a tier-regression plan states how to verify recovery');
  });
});

describe('runGovernance — tier-regression wiring', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('merges tier-regression findings diffed against the prior-week portfolio snapshot', async () => {
    globalThis.fetch = async () => ({
      ok: true, status: 200, headers: new Map(),
      json: async () => [], text: async () => '[]',
    });

    const repos = [makeRepo('repo-a')];
    // A critical open alert caps repo-a below gold today, whatever the other checks say.
    const repoDetails = makeDetails(repos, {
      'repo-a': { vulns: { count: 1, critical: 1, high: 0, max_severity: 'critical' } },
    });

    const reads = [];
    const store = {
      readRepoCache: async () => null,
      readLatestGovernanceWeekly: async () => null,
      writeGovernanceWeekly: async () => {},
      writeGovernanceFindings: async () => {},
      readLatestPortfolioWeekly: async (opts) => {
        reads.push(opts);
        return { ...weeklySnap({ 'repo-a': 'gold' }), _week: '2026-W26' };
      },
    };

    const context = { owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store, repoDetails };
    await runGovernance(context);

    const regressions = context.governanceFindings.filter(f => f.type === 'tier-regression');
    assert.equal(regressions.length, 1);
    assert.equal(regressions[0].repo, 'repo-a');
    assert.equal(regressions[0].previousTier, 'gold');
    assert.equal(regressions[0].priorWeek, '2026-W26');
    assert.ok(regressions[0].remediation, 'tier-regression findings carry the ADR-007 remediation plan');
    assert.equal(reads.length, 1, 'reads the prior portfolio weekly exactly once');
    assert.equal(reads[0]?.beforeWeek, isoWeekKey(new Date()),
      'diffs against the previous WEEK, not the current-week file an earlier run today already overwrote');
  });
});

// --- G13: the stalled-alert detector's wiring into the phase ---
//
// The wiring is the part that has silently failed before: a finding type can be
// detected correctly and still never reach the prompt, the schema or the page.
// These cover the governance end of it — the detector's own behaviour lives in
// stalled-alert.test.js.

describe('runGovernance — stalled-alert wiring', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  // One open Dependabot alert, old enough and severe enough to qualify.
  const staleAlert = [{
    number: 153,
    state: 'open',
    created_at: new Date(Date.now() - 40 * 86400000).toISOString(),
    dependency: {
      package: { ecosystem: 'npm', name: 'http-proxy-middleware' },
      manifest_path: 'docs-site/package-lock.json',
    },
    security_vulnerability: { severity: 'medium', first_patched_version: { identifier: '2.0.10' } },
    security_advisory: { ghsa_id: 'GHSA-64mm-vxmg-q3vj', summary: 'ZZADVISORYTEXTZZ' },
  }];

  function mockFetch() {
    globalThis.fetch = async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      const body = u.includes('/dependabot/alerts') ? staleAlert : [];
      return { ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
    };
  }

  const store = {
    readRepoCache: async () => null,
    readLatestGovernanceWeekly: async () => null,
    writeGovernanceWeekly: async () => {},
    writeGovernanceFindings: async () => {},
  };

  it('merges stalled-alert findings into the phase output with a remediation plan', async () => {
    mockFetch();
    const repos = [makeRepo('repo-a')];
    const context = {
      owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store,
      repoDetails: makeDetails(repos),
    };

    await runGovernance(context);

    const stalled = context.governanceFindings.filter(f => f.type === 'stalled-alert');
    assert.equal(stalled.length, 1);
    assert.equal(stalled[0].repo, 'repo-a');
    assert.equal(stalled[0].alerts[0].number, 153);
    // The contents API is mocked to an array, so getFileContent yields null —
    // exactly the unreadable-input case, which must classify unknown and STILL
    // report the finding.
    assert.equal(stalled[0].alerts[0].classification, 'unknown');
    assert.ok(stalled[0].remediation, 'stalled-alert findings carry the ADR-007 remediation plan');
    assert.equal(stalled[0].remediation.executor, 'manual');
  });

  it('keeps advisory text out of every stalled-alert finding field', async () => {
    mockFetch();
    const repos = [makeRepo('repo-a')];
    const context = {
      owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store,
      repoDetails: makeDetails(repos),
    };

    await runGovernance(context);

    const stalled = context.governanceFindings.filter(f => f.type === 'stalled-alert');
    assert.equal(stalled.length, 1, 'the guard is worthless unless the detector actually fired');
    assert.ok(!JSON.stringify(stalled).includes('ZZADVISORYTEXTZZ'),
      'advisory summaries are attacker-controlled prose and must never enter a finding');
  });

  it('never runs the stalled-alert detector over private repos', async () => {
    mockFetch();
    const CANARY = 'ZZPRIVATECANARYZZ';
    const repos = [makeRepo('repo-a')];
    const privateRepos = [makeRepo(CANARY)];
    const context = {
      owner: 'acme', token: 'tok',
      portfolio: { repos, privateRepos }, config: {}, store,
      repoDetails: makeDetails([...repos, ...privateRepos]),
    };

    await runGovernance(context);

    const stalled = context.governanceFindings.filter(f => f.type === 'stalled-alert');
    assert.equal(stalled.length, 1, 'the detector must have fired for this guard to mean anything');
    assert.ok(!JSON.stringify(context.governanceFindings).includes(CANARY),
      'a private repo name reached the governance findings via the stalled-alert detector');
  });
});

// --- security-pr-stuck wiring: the detector's result is detectOpenVulnerabilities' evidence ---

describe('runGovernance — security-pr-stuck wiring', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  const highAlert = [{
    number: 4,
    state: 'open',
    created_at: new Date(Date.now() - 20 * 86400000).toISOString(),
    dependency: { package: { ecosystem: 'npm', name: 'lodash' }, manifest_path: 'package-lock.json' },
    security_vulnerability: { severity: 'critical', first_patched_version: { identifier: '4.17.21' }, vulnerable_version_range: '< 4.17.21' },
    security_advisory: { vulnerabilities: [{ package: { ecosystem: 'npm', name: 'lodash' }, vulnerable_version_range: '< 4.17.21' }] },
  }];

  const lockBody = (copies) => {
    const packages = { '': {} };
    for (const [path, version] of Object.entries(copies)) packages[path] = { version };
    return { content: Buffer.from(JSON.stringify({ lockfileVersion: 3, packages })).toString('base64'), encoding: 'base64', sha: 'b1' };
  };
  const PATCHED_LOCK = lockBody({ 'node_modules/lodash': '4.17.21' });

  // `lock` is what the lockfile read at the PR head answers: a contents body,
  // or a number for an error status. Only that read carries a ref.
  function mockFetch(prAgeDays, { lock = PATCHED_LOCK } = {}) {
    const prs = prAgeDays === null ? [] : [{
      number: 12,
      title: 'Bump lodash from 4.17.20 to 4.17.21',
      user: { login: 'dependabot[bot]' },
      created_at: new Date(Date.now() - prAgeDays * 86400000).toISOString(),
      head: { ref: 'dependabot/npm_and_yarn/lodash-4.17.21', sha: 'abc123', repo: { full_name: 'acme/repo-a' } },
      base: { ref: 'main', repo: { full_name: 'acme/repo-a' } },
    }];
    globalThis.fetch = async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/contents/package-lock.json') && u.includes('ref=abc123')) {
        if (typeof lock === 'number') {
          return { ok: false, status: lock, headers: new Map(), json: async () => ({}), text: async () => 'error' };
        }
        return { ok: true, status: 200, headers: new Map(), json: async () => lock, text: async () => JSON.stringify(lock) };
      }
      const body = u.includes('/pulls') ? prs : u.includes('/dependabot/alerts') ? highAlert : [];
      return { ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
    };
  }

  const store = {
    readRepoCache: async () => null,
    readLatestGovernanceWeekly: async () => null,
    writeGovernanceWeekly: async () => {},
    writeGovernanceFindings: async () => {},
  };

  function run() {
    const repos = [makeRepo('repo-a')];
    const context = {
      owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store,
      repoDetails: makeDetails(repos, {
        'repo-a': { vulns: { count: 1, critical: 1, high: 0, max_severity: 'critical' }, autofix: { enabled: true, paused: false } },
      }),
    };
    return runGovernance(context).then(() => context.governanceFindings);
  }

  it('a stuck fix PR keeps the open-vulnerability finding high and is persisted as its own finding', async () => {
    mockFetch(10);
    const findings = await run();
    const vuln = findings.find(f => f.type === 'open-vulnerability');
    const stuck = findings.filter(f => f.type === 'security-pr-stuck');
    assert.equal(stuck.length, 1);
    assert.equal(stuck[0].stuckPRs[0].number, 12);
    assert.equal(stuck[0].remediation.executor, 'manual');
    assert.equal(vuln.priority, 'high', 'autofix ON but the fix is stuck: not in flight');
    assert.equal(vuln.fixStuck, true);
  });

  it('a fresh fix PR leaves the in-flight downgrade in place', async () => {
    mockFetch(1);
    const findings = await run();
    const vuln = findings.find(f => f.type === 'open-vulnerability');
    assert.ok(!findings.some(f => f.type === 'security-pr-stuck'));
    assert.equal(vuln.priority, 'medium');
    assert.equal(vuln.fixInFlight, true);
  });

  it('no Dependabot PR at all: autofix ON is not in flight and the finding stays high', async () => {
    mockFetch(null);
    const findings = await run();
    const vuln = findings.find(f => f.type === 'open-vulnerability');
    assert.equal(vuln.priority, 'high');
    assert.equal(vuln.fixInFlight, false);
    assert.equal(vuln.unaddressedAlerts, 1);
  });

  it('a G13 read failure withholds the downgrade even with a fresh fixing PR', async () => {
    const prs = [{
      number: 12, title: 'Bump lodash from 4.17.20 to 4.17.21', user: { login: 'dependabot[bot]' },
      created_at: new Date(Date.now() - 86400000).toISOString(),
      head: { ref: 'dependabot/npm_and_yarn/lodash-4.17.21', sha: 'abc123', repo: { full_name: 'acme/repo-a' } },
      base: { ref: 'main', repo: { full_name: 'acme/repo-a' } },
    }];
    globalThis.fetch = async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      // The security-fix read filters severity server-side; G13's does not.
      if (u.includes('/dependabot/alerts') && !u.includes('severity=')) {
        return { ok: false, status: 500, headers: new Map(), json: async () => ({}), text: async () => 'boom' };
      }
      if (u.includes('/contents/package-lock.json') && u.includes('ref=')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => PATCHED_LOCK, text: async () => JSON.stringify(PATCHED_LOCK) };
      }
      const body = u.includes('/pulls') ? prs : u.includes('/dependabot/alerts') ? highAlert : [];
      return { ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
    };
    const orig = console.log;
    console.log = () => {};
    let findings;
    try { findings = await run(); } finally { console.log = orig; }
    const vuln = findings.find(f => f.type === 'open-vulnerability');
    assert.equal(vuln.priority, 'high', '"no stalled alert" from a failed read is not evidence');
    assert.equal(vuln.fixInFlight, null);
    assert.equal(vuln.stalledAlertsUnread, true);
    assert.match(buildRemediationPlan(vuln).rationale, /stalled-alert check could not read/);
  });

  it('a fresh PR whose lockfile leaves a nested copy vulnerable is not in flight, and not stuck when old (#500)', async () => {
    const nested = lockBody({ 'node_modules/lodash': '4.17.21', 'node_modules/legacy/node_modules/lodash': '4.17.15' });
    mockFetch(1, { lock: nested });
    let findings = await run();
    let vuln = findings.find(f => f.type === 'open-vulnerability');
    assert.equal(vuln.priority, 'high', 'merging it would not close the alert: no downgrade');
    assert.equal(vuln.fixInFlight, false);
    assert.equal(vuln.unaddressedAlerts, 1);

    mockFetch(10, { lock: nested });
    findings = await run();
    assert.ok(!findings.some(f => f.type === 'security-pr-stuck'), 'a PR that does not fix the alert is not a stuck fix');
    assert.equal(findings.find(f => f.type === 'open-vulnerability').priority, 'high');
  });

  it('an unreadable lockfile at the PR head withholds the downgrade as unverifiable (null) and says why (#500)', async () => {
    mockFetch(1, { lock: 500 });
    const orig = console.log;
    const lines = [];
    console.log = (...a) => { lines.push(a.join(' ')); };
    let findings;
    try { findings = await run(); } finally { console.log = orig; }
    const vuln = findings.find(f => f.type === 'open-vulnerability');
    assert.equal(vuln.priority, 'high');
    assert.equal(vuln.fixInFlight, null);
    assert.equal(vuln.lockfileUnverified, true);
    assert.equal(vuln.unverifiedAlerts, 1);
    assert.match(buildRemediationPlan(vuln).rationale, /lockfile at a fix PR's head could not be read/);
    assert.ok(lines.some(l => l.includes('status 500')), 'the failed read is logged with its status');

    mockFetch(10, { lock: 500 });
    console.log = () => {};
    try { findings = await run(); } finally { console.log = orig; }
    assert.ok(!findings.some(f => f.type === 'security-pr-stuck'), 'no stuck claim without a verified fix');
  });

  it('an unreadable alerts list withholds the downgrade and is logged', async () => {
    const prs = [{
      number: 12, title: 'Bump lodash from 4.17.20 to 4.17.21', user: { login: 'dependabot[bot]' },
      created_at: new Date(Date.now() - 86400000).toISOString(),
      head: { ref: 'dependabot/npm_and_yarn/lodash-4.17.21', sha: 'abc123', repo: { full_name: 'acme/repo-a' } },
      base: { ref: 'main', repo: { full_name: 'acme/repo-a' } },
    }];
    globalThis.fetch = async (url) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/dependabot/alerts')) {
        return { ok: false, status: 404, headers: new Map(), json: async () => ({}), text: async () => 'Not Found' };
      }
      const body = u.includes('/pulls') ? prs : [];
      return { ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
    };
    const lines = [];
    const orig = console.log;
    console.log = (...a) => { lines.push(a.join(' ')); };
    let findings;
    try { findings = await run(); } finally { console.log = orig; }
    const vuln = findings.find(f => f.type === 'open-vulnerability');
    assert.equal(vuln.priority, 'high');
    assert.equal(vuln.fixInFlight, null);
    assert.ok(lines.some(l => l.includes('Security-fix evidence: 1 repo(s) unread')));
  });
});

describe('buildRemediationPlan — stalled-alert', () => {
  const finding = {
    type: 'stalled-alert',
    repo: 'teams-for-linux',
    priority: 'medium',
    alerts: [
      { number: 153, package: 'http-proxy-middleware', ecosystem: 'npm', severity: 'medium', ageDays: 35, classification: 'reachable-by-update', detail: 'every parent range already admits it' },
      { number: 160, package: 'wee-lib', ecosystem: 'npm', severity: 'high', ageDays: 20, classification: 'unknown', detail: 'manifest or lockfile could not be read' },
    ],
  };

  it('routes a stalled-alert finding to executor manual with no target files', () => {
    // A per-repo STATE finding, like open-vulnerability and tier-regression:
    // ADR-014 authorises no write, so it must never acquire a template or
    // settings path, and it stays out of cross-repo PROPOSE.
    const plan = buildRemediationPlan(finding);
    assert.equal(plan.executor, 'manual');
    assert.deepEqual(plan.targetFiles, []);
  });

  it('states the stalled-alert count, the oldest age and the classifications in the rationale', () => {
    const plan = buildRemediationPlan(finding);
    assert.match(plan.rationale, /2/);
    assert.match(plan.rationale, /35/);
    assert.match(plan.rationale, /reachable-by-update/);
    assert.ok(plan.intent.includes('teams-for-linux'));
    assert.ok(plan.acceptanceCriteria.length > 0);
  });
});

// --- #477: the unread count that keeps a vulnerability trend honest ---
//
// An unread scanner drops a repo out of the open-vulnerability count without
// anything being fixed, so the weekly file records how many eligible repos had
// a scanner unread. Archived repos are not governance-eligible and must not
// count, or the figure would disagree with the findings it qualifies.

describe('runGovernance — unread security count', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('passes the number of eligible repos with an unread scanner to the weekly write', async () => {
    globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Map(), json: async () => [], text: async () => '[]' });
    const repos = [makeRepo('unread'), makeRepo('clean'), makeRepo('gone', { archived: true })];
    const weekly = [];
    const store = {
      readRepoCache: async () => null,
      readLatestGovernanceWeekly: async () => null,
      writeGovernanceWeekly: async (_findings, meta) => { weekly.push(meta); },
      writeGovernanceFindings: async () => {},
    };
    const context = {
      owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store,
      repoDetails: makeDetails(repos, {
        unread: { codeScanning: { unreadable: true } },
        gone: { vulns: { unreadable: true } },
      }),
    };

    await runGovernance(context);

    assert.deepEqual(weekly, [{ unreadSecurity: 1, unreadRepos: context.governanceUnread }]);
  });

  it('persists the repos the audits could not read, public ones only', async () => {
    globalThis.fetch = async () => ({ ok: false, status: 500, headers: new Map(), json: async () => ({}), text: async () => '' });
    const repos = [makeRepo('repo-a')];
    const weekly = [];
    const written = {};
    const store = {
      readRepoCache: async () => null,
      readLatestGovernanceWeekly: async () => null,
      writeGovernanceWeekly: async (_findings, meta) => { weekly.push(meta); },
      writeGovernanceFindings: async () => {},
      writeJSON: async (path, value) => { written[path] = value; },
    };
    await runGovernance({ owner: 'acme', token: 'tok', portfolio: { repos }, config: {}, store, repoDetails: makeDetails(repos) });

    assert.deepEqual(weekly[0].unreadRepos, ['repo-a']);
    assert.deepEqual(written['snapshots/work-orders.json'].unread_repos, ['repo-a']);
  });
});

// --- detectUnguardedAutoMerge (#440) ---

describe('detectUnguardedAutoMerge', () => {
  it('flags a repo whose auto-merge can land a PR before CI', () => {
    const repos = [makeRepo('repo-a'), makeRepo('repo-b')];
    const details = makeDetails(repos, { 'repo-a': UNGUARDED, 'repo-b': { ...UNGUARDED, requiresStatusChecks: true } });
    assert.deepEqual(detectUnguardedAutoMerge(repos, details),
      [{ type: 'automerge-unguarded', repo: 'repo-a', priority: 'medium' }]);
  });

  it('stays silent unless every precondition is an explicit true/false', () => {
    // An unreadable rule set (null) is not evidence the guard is missing, and
    // without the workflow or the repo setting nothing auto-merges at all.
    const repos = ['n', 'w', 'a'].map(n => makeRepo(n));
    const details = makeDetails(repos, {
      n: { ...UNGUARDED, requiresStatusChecks: null },
      w: { ...UNGUARDED, hasAutoMergeWorkflow: null },
      a: { ...UNGUARDED, allowAutoMerge: false },
    });
    assert.deepEqual(detectUnguardedAutoMerge(repos, details), []);
  });

  it('skips repos outside the eligible set', () => {
    const repos = [{ ...makeRepo('old'), archived: true }];
    assert.deepEqual(detectUnguardedAutoMerge(repos, makeDetails(repos, { old: UNGUARDED })), []);
  });

  it('routes to a manual remediation plan carrying the ruleset traps', () => {
    const plan = buildRemediationPlan({ type: 'automerge-unguarded', repo: 'repo-a', priority: 'medium' });
    assert.equal(plan.executor, 'manual');
    assert.deepEqual(plan.targetFiles, []);
    assert.match(plan.rationale, /osv-scan/);
    assert.match(plan.rationale, /strict/);
  });
});

describe('buildRemediationPlan — security-pr-stuck guidance', () => {
  const plan = states => buildRemediationPlan({
    type: 'security-pr-stuck', repo: 'repo-a', priority: 'medium',
    stuckPRs: states.map((state, i) => ({ number: i + 1, age: 5, state, majorBump: false })),
  });

  it('says nothing is blocking only when every PR is ready for a merge decision', () => {
    assert.match(plan(['awaiting-human', 'ci-none']).rationale, /Nothing is blocking these/);
  });

  it('does not claim nothing is blocking when another fix is still waiting on CI or unclassified', () => {
    for (const mixed of [['awaiting-human', 'ci-pending'], ['ci-none', 'unknown'], ['awaiting-human', 'unclassified']]) {
      const { rationale } = plan(mixed);
      assert.doesNotMatch(rationale, /Nothing is blocking/, mixed.join('+'));
      assert.match(rationale, /Some are ready for a merge decision/, mixed.join('+'));
    }
  });
});
