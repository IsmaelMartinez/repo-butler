// Portfolio governance engine — deterministic detection of standards gaps,
// policy drift, and health tier uplift opportunities. No LLM, no API calls.
// Pure functions that receive portfolio data and return governance findings.

import { detectEcosystem } from './safety.js';
import { TEMPLATES } from './apply-templates.js';
import { computeHealthTier, REPO_EXCLUSION_PATTERNS, isReleaseExempt, nextTier, isHighSeverity, isAutofixNotDriven, autofixActive, TIER_RANK, isScannerUnreadable, hasUnreadableScanner, isTierProvisional, observedFailingChecks } from './report-shared.js';
import { createClient } from './github.js';
import { fetchPortfolioDetails } from './report-portfolio-data.js';
import { parseStandardsConfig } from './config.js';
import { auditDependabot } from './dependabot-audit.js';
import { auditButlerPRs } from './butler-pr-audit.js';
import { detectStalledAlertsWithStatus } from './stalled-alert.js';
import { detectSecurityFixState } from './security-pr-stuck.js';
import { releaseCommands } from './release-pending.js';
import { detectReleaseAdvice, adviceCommands, ACTIONABLE, VERDICT_LABEL } from './release-advisor.js';

export { releaseCommands };
import { eligibleRepos, listOpenPRs } from './governance-repos.js';
import { detectTierChanges } from './tier-change.js';
import { buildPortfolioSnapshot, isoWeekKey } from './store.js';
import { stationFor } from './factory.js';
import { runTrackRecord } from './track-record.js';
import { buildWorkOrders, WORK_ORDERS_PATH } from './work-orders.js';
import { detectOwnerMoves } from './owner-move.js';

// Thin orchestration wrapper: enriches portfolio details, runs all detectors,
// runs the dependabot audit, and persists findings to the data branch.
// Idempotent — if context.governanceFindings is already populated this turn
// (e.g. by an earlier phase), skips re-detection.
export async function runGovernance(context) {
  const { owner, token, portfolio, config, store } = context;
  if (!portfolio) return;
  if (context.governanceFindings) {
    console.log(`Governance: ${context.governanceFindings.length} findings already present, skipping detection.`);
    return;
  }

  const gh = createClient(token);

  if (!context.repoDetails) {
    const repoCache = store ? await store.readRepoCache() : null;
    context.repoDetails = await fetchPortfolioDetails(gh, owner, portfolio.repos, { cache: repoCache });
    console.log(`Enriched ${Object.keys(context.repoDetails).length} repos for governance.`);
  }

  const standards = parseStandardsConfig(config);
  const gaps = detectStandardsGaps(standards, portfolio.repos, context.repoDetails);
  const drift = detectPolicyDrift(portfolio.repos, context.repoDetails, config);
  const uplift = generateUpliftProposals(portfolio.repos, context.repoDetails, config);
  const unguarded = detectUnguardedAutoMerge(portfolio.repos, context.repoDetails);

  // G7 Gold ratchet: diff this run's computed tiers (in the same weekly-snapshot
  // shape REPORT later persists) against the PREVIOUS week's portfolio snapshot.
  // beforeWeek keeps the baseline stable across the 4×/day runs — diffing
  // against the current-week file would clear a regression one run after it
  // fired, since REPORT overwrites that file at the end of every pipeline run.
  let regressions = [];
  if (store?.readLatestPortfolioWeekly) {
    const priorPortfolioWeekly = await store.readLatestPortfolioWeekly({ beforeWeek: isoWeekKey(new Date()) });
    const currentWeekly = buildPortfolioSnapshot(portfolio.repos, context.repoDetails, config);
    regressions = detectTierRegressions(currentWeekly, priorPortfolioWeekly);
  }

  // Repos a detector said it could not read, and every eligible repo when a
  // detector failed outright: without this an empty findings list reads as an
  // all-clear (#477). Release advice still given on partial evidence (its alert
  // or issue read failed) is logged there and not counted here.
  const unread = new Set();
  const onUnread = name => unread.add(name);
  const markAllUnread = () => eligibleRepos(portfolio.repos).forEach(r => unread.add(r.name));

  // One open-PR sweep, shared by every PR-reading detector. They all read the
  // identical `/pulls?state=open` list for every eligible repo, so fetching it
  // per detector would multiply that call across the portfolio on every one of
  // the 4 daily runs.
  // Deliberately NOT sourced from context.repoDetails: report-portfolio-data fetches
  // the same list but keeps only its length, and that block sits behind the
  // pushed_at cache — a cache hit would hand a stale PR list to a staleness
  // detector.
  // Wrapped for the same reason both audits below are: this runs BEFORE
  // writeGovernanceFindings, so a throw here (a malformed repo entry, say)
  // would abort the phase and leave the data branch serving the previous run's
  // findings. An empty map degrades to each audit listing its own repos.
  const openPRs = await fetchOpenPRs(gh, owner, portfolio.repos)
    .catch(err => { console.error(`Open-PR sweep failed: ${err.message}`); return {}; });

  // Security-fix PRs that have not landed, and the evidence behind the
  // open-vulnerability "in flight" downgrade. Both run BEFORE
  // detectOpenVulnerabilities because their results are that detector's
  // evidence, passed in as data so it stays pure. The downgrade needs POSITIVE
  // evidence — an open, recent Dependabot PR for every critical/high alert — so
  // a failed read here can only withhold it, never raise a priority above what
  // the un-annotated finding would carry.
  // portfolio.repos only, never privateRepos (see the private-repo section of
  // AGENTS.md and the guard in governance.test.js).
  const evidenceRepos = eligibleRepos(portfolio.repos)
    .filter(r => autofixActive(context.repoDetails?.[r.name]?.autofix) === true
      && isHighSeverity(context.repoDetails?.[r.name]?.vulns))
    .map(r => r.name);
  const fixState = await detectSecurityFixState(gh, owner, portfolio.repos, { openPRs, evidenceRepos })
    .catch(err => {
      console.error(`Stuck security-PR detection failed: ${err.message}`);
      markAllUnread();
      return { findings: [], fixEvidence: {}, unread: [...evidenceRepos] };
    });
  const stuckSecurity = fixState.findings;
  if (fixState.unread.length > 0) {
    console.log(`Security-fix evidence: ${fixState.unread.length} repo(s) unread — no in-flight downgrade for them.`);
  }

  // G13: open Dependabot alerts nobody is driving to resolution. Run here, not
  // with the audits below, because a stalled alert is also evidence that the
  // repo's fix is NOT in flight. Wrapped like the audits and for the identical
  // reason — a throw here would abort runGovernance before
  // writeGovernanceFindings and leave the data branch serving the previous
  // run's findings. Detection only: ADR-014 authorises no write in response to
  // a stalled alert.
  // portfolio.repos only, never privateRepos (see the private-repo section of
  // AGENTS.md and the guard in governance.test.js).
  // A repo G13 could not read has no stalled-alert finding for the wrong
  // reason, so it gets no in-flight downgrade either (stalledUnread below).
  const stalledState = await detectStalledAlertsWithStatus(gh, owner, portfolio.repos, { openPRs })
    .catch(err => {
      console.error(`Stalled-alert detection failed: ${err.message}`);
      markAllUnread();
      return { findings: [], unread: eligibleRepos(portfolio.repos).map(r => r.name) };
    });
  const stalledAlerts = stalledState.findings;
  if (stalledAlerts.length > 0) {
    console.log(`Stalled alerts: ${stalledAlerts.length} repos with unattended Dependabot alerts.`);
  }

  const openVulns = detectOpenVulnerabilities(portfolio.repos, context.repoDetails, {
    stuckSecurityPRs: stuckSecurity,
    fixEvidence: fixState.fixEvidence,
    stalledAlerts,
    stalledUnread: stalledState.unread,
  });

  context.governanceFindings = [...gaps.findings, ...drift, ...uplift, ...openVulns, ...stuckSecurity, ...stalledAlerts, ...regressions, ...unguarded];
  console.log(`Governance: ${context.governanceFindings.length} findings (${gaps.findings.length} gaps, ${drift.length} drift, ${uplift.length} uplift, ${openVulns.length} open-vuln, ${stuckSecurity.length} security-pr-stuck, ${stalledAlerts.length} stalled-alert, ${regressions.length} tier-regression, ${unguarded.length} automerge-unguarded)`);

  // Both audits are wrapped: they own per-repo error handling, but a throw from
  // anything outside that per-repo try (a malformed input, say) would abort
  // runGovernance before writeGovernanceFindings, leaving the data branch
  // serving the PREVIOUS run's findings while the phase reports failure. The
  // phase must degrade to "this detector found nothing", never to stale output.
  const stale = await auditDependabot(gh, owner, portfolio.repos, { openPRs, onUnread })
    .catch(err => { console.error(`Dependabot audit failed: ${err.message}`); markAllUnread(); return []; });
  if (stale.length > 0) {
    context.governanceFindings.push(...stale);
    console.log(`Dependabot audit: ${stale.length} repos with stale PRs.`);
  }

  const butlerPRs = await auditButlerPRs(gh, owner, portfolio.repos, { openPRs, onUnread })
    .catch(err => { console.error(`Butler PR audit failed: ${err.message}`); markAllUnread(); return []; });
  if (butlerPRs.length > 0) {
    context.governanceFindings.push(...butlerPRs);
    console.log(`Butler PR audit: ${butlerPRs.length} repos with stale butler PRs.`);
  }

  // Factory Phase 2: is what has piled up on each open release PR worth
  // shipping yet? The previous run's findings let an unchanged verdict keep
  // its `since` date. Wrapped like the audits above, for the same reason.
  const priorFindings = store?.readGovernanceFindings ? await store.readGovernanceFindings() : null;
  const releases = await detectReleaseAdvice(gh, owner, portfolio.repos, { openPRs, prior: priorFindings, onUnread })
    .catch(err => { console.error(`Release advice failed: ${err.message}`); markAllUnread(); return []; });
  if (releases.length > 0) {
    context.governanceFindings.push(...releases);
    console.log(`Release advice: ${releases.map(f => `${f.repo} ${f.verdict}`).join(', ')}.`);
  }

  // Factory Phase 3 (ADR-016): items whose next move is the owner's. Ships in
  // soak, so its findings are report-only until owner-move.dispatch is true.
  // Wrapped like the audits above, for the same reason.
  // portfolio.repos only, never privateRepos (see the private-repo section of
  // AGENTS.md and the guard in governance.test.js).
  const ownerMoves = await detectOwnerMoves(gh, owner, portfolio.repos, { openPRs, config })
    .catch(err => { console.error(`Owner-move detection failed: ${err.message}`); markAllUnread(); return { findings: [], unread: [] }; });
  if (ownerMoves.findings.length > 0) {
    context.governanceFindings.push(...ownerMoves.findings);
    console.log(`Owner move: ${ownerMoves.findings.reduce((n, f) => n + f.items.length, 0)} item(s) across ${ownerMoves.findings.filter(f => !f.unread).length} repo(s)${ownerMoves.unread.length ? `; ${ownerMoves.unread.length} repo(s) unread` : ''}.`);
  }

  for (const name of [...fixState.unread, ...stalledState.unread, ...ownerMoves.unread]) unread.add(name);
  context.governanceUnread = [...unread];

  // Attach the portable remediation-plan contract (ADR-007) to every finding
  // before persisting, so the MCP tool, dashboard, and apply phase all read the
  // executor hint and change spec.
  context.governanceFindings = attachRemediationPlans(context.governanceFindings);

  // ADR-016: the owner reads causes, not rows. A partition of the findings,
  // so grouping can never hide one.
  context.workOrders = buildWorkOrders(context.governanceFindings);
  console.log(`Work orders: ${context.workOrders.length} from ${context.governanceFindings.length} findings.`);

  if (store) {
    // Read the prior weekly governance snapshot BEFORE writeGovernanceWeekly
    // (below) overwrites this week's file — mirrors store.readLatestPortfolioWeekly's
    // read-before-write ordering, so the count reflects the previous run/week
    // rather than the findings just computed above. Presentation-only trend
    // input for the dashboard's autofix-not-driven nudge (report-portfolio.js
    // buildAutofixNudge) — detection above stays pure per ADR-012.
    const priorWeekly = await store.readLatestGovernanceWeekly();
    context.priorAutofixNotDrivenCount = priorAutofixNotDrivenCount(priorWeekly);
    // Over the same repos detectOpenVulnerabilities reads (#477): a repo whose
    // scanner went unread drops out of that count without anything being fixed,
    // and the MCP trend reads this figure to tell the two apart.
    const unreadSecurity = eligibleRepos(portfolio.repos)
      .filter(r => hasUnreadableScanner(context.repoDetails[r.name])).length;
    await store.writeGovernanceWeekly(context.governanceFindings, { unreadSecurity, unreadRepos: context.governanceUnread });

    // Always persist — even an empty array — so the data branch reflects
    // the current portfolio state. Otherwise stale findings linger after
    // remediation and the dashboard/MCP/apply read out-of-date data.
    await store.writeGovernanceFindings(context.governanceFindings);

    // Written whole every run, even empty, like the findings. A failure is
    // logged and costs only this file: the findings are already written.
    if (store.writeJSON) {
      await store.writeJSON(WORK_ORDERS_PATH, { schema_version: 'v1', generated_at: new Date().toISOString(), orders: context.workOrders, unread_repos: context.governanceUnread })
        .catch(err => console.error(`Work orders not written (${err.status ?? err.name}).`));
    }

    // ADR-016: record how the owner judged the butler's own PRs. After the
    // findings write, and never throwing, so it cannot cost the phase its
    // findings. portfolio.repos only: these names reach a public branch.
    await runTrackRecord({ gh, owner, repos: portfolio.repos, store });
  }
}

/**
 * Sweep every governance-eligible repo's open PRs once, so the detectors that
 * need that list can share a single pass. Returns `{ repoName: prs[] }`.
 *
 * Best-effort per repo: a repo whose listing fails is simply absent from the
 * map, and each detector falls back to listing that repo itself — so a
 * transient failure here degrades to the old double-fetch behaviour rather than
 * silently reporting "no open PRs", which a staleness detector would read as
 * "nothing is stale".
 *
 * @param {object} gh — GitHub API client
 * @param {string} owner
 * @param {Array} repos — portfolio repos from observePortfolio()
 * @returns {Promise<Object>} map of repo name to its open PRs
 */
export async function fetchOpenPRs(gh, owner, repos) {
  const eligible = eligibleRepos(repos || []);
  const entries = await Promise.all(eligible.map(async (repo) => {
    try {
      const prs = await listOpenPRs(gh, owner, repo.name);
      return Array.isArray(prs) ? [repo.name, prs] : null;
    } catch (err) {
      // Log it here, or the operator sees only the two downstream symptoms (both
      // audits re-listing the same repo) and never the one cause.
      console.log(`open-PR sweep: skipping ${repo.name} (${err.message?.slice(0, 80)})`);
      return null;
    }
  }));
  return Object.fromEntries(entries.filter(Boolean));
}

/**
 * Count of dependabot-sourced open-vulnerability findings with autofix off in
 * a governance-weekly snapshot (from store.readLatestGovernanceWeekly()).
 * Pure — no I/O — so the trend math is testable without a store/gh fixture.
 * @param {{ findings: Array }|null} priorWeekly
 * @returns {number|null} null when there is no prior snapshot to compare against
 */
export function priorAutofixNotDrivenCount(priorWeekly) {
  return Array.isArray(priorWeekly?.findings)
    ? priorWeekly.findings.filter(isAutofixNotDriven).length
    : null;
}

// Scanner-enablement standards are tri-state too (#452): an unreadable alerts
// read (UNREADABLE_SCANNER) is `null` and skipped, like osv-scanner's unknown.
// Only null — the scanner's own 403/404 "not available" — is a gap; counting a
// single 500 as one made the repo a remediation target, and code-scanning and
// dependabot-actions are on the apply-schedule allow-list.
const scannerEnabled = summary => (isScannerUnreadable(summary) ? null : summary != null);

// Built-in detectors map standard tool names to compliance checks.
// Each detector receives (repo, details) and returns `true` (compliant),
// `false` (non-compliant) or — for the tri-state detectors marked below —
// `null`, meaning presence could not be determined this run. Only `false`
// makes a repo a remediation target; detectStandardsGaps drops `null` repos
// from the adoption figures entirely rather than counting them either way.
const STANDARD_DETECTORS = {
  'issue-form-templates': (_repo, details) => !!details?.hasIssueTemplate,
  // Tri-state, like osv-scanner below: `null` means presence could not be
  // determined this run and detectStandardsGaps skips the repo. The `!!`
  // coercion this replaced turned an unreadable repo into a remediation-PR
  // target — and this class is on the apply-schedule allow-list, so that PR
  // would open on an unattended scheduled run off a single transient API error.
  'dependabot-auto-merge': (_repo, details) => details?.hasAutoMergeWorkflow ?? null,
  'contributing-guide': (_repo, details) => (details?.communityHealth ?? 0) >= 50,
  'license': (_repo, details) => !!(details?.license && details.license !== 'None'),
  'dependabot-actions': (_repo, details) => scannerEnabled(details?.vulns),
  // Tri-state: `ci` is null when the workflow listing has never been read
  // successfully for this repo (report-portfolio-data falls back to the cached count
  // first). `|| 0` would read that as "no CI workflows" and report a gap the
  // repo does not have.
  'ci-workflows': (_repo, details) => (details?.ci == null ? null : details.ci >= 1),
  'code-scanning': (_repo, details) => scannerEnabled(details?.codeScanning),
  'secret-scanning': (_repo, details) => scannerEnabled(details?.secretScanning),
  // Tri-state: null when a directory listing could not be read.
  'codeowners': (_repo, details) => details?.hasCodeowners ?? null,
  'security-md': (_repo, details) => details?.hasSecurityPolicy ?? null,
  // Tri-state: null when the ruleset scan could not complete. The `!!` this
  // replaced turned an unreadable repo into a reported gap, and this standard
  // routes to a settings WRITE (applyCopilotReviewRulesets), so the gap was a
  // write target.
  'code-review-bot': (_repo, details) => details?.hasCopilotReview ?? null,
  // Checks for release automation MACHINERY (any workflow named/pathed
  // "release"), not release recency — recency is the tier-uplift check's job.
  // The two compose: this standard installs the cadence workflow, the workflow
  // keeps the "Release in the last 90 days" gold check passing.
  'release-cadence': (_repo, details) => !!details?.hasReleaseWorkflow,
  // Presence of the TEMPLATED `.github/workflows/osv-scanner.yml`, matched by
  // exact path. Not by display name and not by a substring of either: a name
  // match would be satisfied by any unrelated workflow that merely mentions the
  // scanner, and a substring path match would be satisfied by a repo's own
  // hand-rolled variant that this template — which writes one fixed path —
  // could then never satisfy, leaving the standard permanently non-compliant.
  // Tri-state, unlike every detector above it: `null` means the scanner's
  // presence could not be determined this run, and detectStandardsGaps skips
  // those repos rather than counting them either way. The alternative — the
  // usual `!!` coercion — would turn an unreadable repo into a remediation-PR
  // target, and its mirror (defaulting to true) would be worse still, because
  // this details object is cached under a pushed_at key: one transient failure
  // would record "compliant" and serve it until the repo's next push.
  'osv-scanner': (_repo, details) => details?.hasOsvScanner ?? null,
};

// Minimum adoption rate to infer an implicit universal standard.
const MAJORITY_THRESHOLD = 0.6;

// Proper median: averages the two middle elements for even-length arrays.
function median(sorted) {
  const n = sorted.length;
  if (n === 0) return 0;
  return n % 2 === 0
    ? (sorted[n / 2 - 1] + sorted[n / 2]) / 2
    : sorted[Math.floor(n / 2)];
}

// Defined in the governance-repos.js leaf (the audits cannot import this module);
// re-exported so propose.js's routing gate keeps importing it from here.
export { eligibleRepos };

/**
 * Check if a repo matches an ecosystem-scoped standard.
 */
function repoMatchesScope(repo, scope) {
  if (scope.type === 'universal') return true;
  if (scope.type === 'ecosystem' && scope.language) {
    const ecosystems = detectEcosystem(repo);
    // Match case-insensitively: config uses 'javascript', detectEcosystem returns 'JavaScript'
    const lang = scope.language.toLowerCase();
    for (const eco of ecosystems) {
      if (eco.toLowerCase() === lang) return true;
    }
  }
  return false;
}

/**
 * Assign priority based on adoption rate: lower adoption = higher priority.
 */
function adoptionPriority(rate) {
  if (rate < 0.5) return 'high';
  if (rate < 0.8) return 'medium';
  return 'low';
}

/**
 * Detect which standards each repo complies with and which are missing.
 * @param {Array} standards — parsed standards from parseStandardsConfig()
 * @param {Array} repos — portfolio repos from observePortfolio()
 * @param {Object} details — enriched details from fetchPortfolioDetails()
 * @returns {{ findings: Array, summary: { total: number, gaps: number } }}
 */
// Do we actually have data for this repo? Deliberately not a bare
// `!== undefined`: report.js caches `{ ...(repoDetails?.[name] || {}) }`, so a
// repo skipped past PORTFOLIO_DETAIL_LIMIT is persisted as an EMPTY object
// stamped with the current schema version. That entry is defined, so an
// undefined check passes it through, and every `!!details?.x` detector then
// returns false — reporting the repo non-compliant on every standard at once
// and making it a remediation-PR target on all of them, purely because nobody
// looked at it. An empty details object is no data, whoever wrote it.
function hasRepoDetails(details, name) {
  const d = details?.[name];
  return d != null && typeof d === 'object' && Object.keys(d).length > 0;
}

export function detectStandardsGaps(standards, repos, details) {
  const eligible = eligibleRepos(repos);
  const findings = [];

  for (const standard of standards) {
    const detector = STANDARD_DETECTORS[standard.tool];
    if (!detector) continue; // Unknown tool — skip silently

    // Filter by scope and exclusions, then drop repos we have no data for.
    // fetchPortfolioDetails only fetches the first PORTFOLIO_DETAIL_LIMIT active
    // repos, while this loop iterates the whole eligible list — so a repo past
    // that cap has no `details` entry and every `!!details?.x` detector returns
    // false for it. Without this guard such a repo is reported non-compliant on
    // EVERY standard and becomes a remediation-PR target on all of them, purely
    // because nobody looked at it. Absence of evidence is not evidence of
    // absence, and here the difference is a cross-repo write.
    const applicable = eligible.filter(r =>
      repoMatchesScope(r, standard.scope)
      && !standard.exclude.includes(r.name)
      && hasRepoDetails(details, r.name)
    );

    if (applicable.length === 0) continue;

    // A detector may also return null for "I have details but still cannot
    // tell" (an unreadable API, a truncated listing). That repo is neither
    // compliant nor non-compliant: it is excluded from both arrays and from the
    // adoption denominator, so an unknown never drags the rate down and never
    // manufactures a PR.
    const compliant = [];
    const nonCompliant = [];
    let unknown = 0;
    for (const r of applicable) {
      const verdict = detector(r, details?.[r.name]);
      if (verdict === null) { unknown++; continue; }
      if (verdict) {
        compliant.push(r.name);
      } else {
        nonCompliant.push(r.name);
      }
    }

    // Warn on ANY unknown, not only when every repo is unknown. An earlier
    // version fired only in the all-unknown case and so missed the likelier
    // shape: a shared failure mode leaves most repos unknown while the one or
    // two that did resolve are compliant, so nonCompliant is empty, no finding
    // is emitted, and the dashboard renders nothing — visually identical to full
    // adoption, with nothing in the logs to say otherwise. Any unknown means the
    // adoption figure below is measured over a smaller set than it appears.
    if (unknown > 0) {
      console.warn(`Governance: ${standard.tool} — ${unknown} of ${applicable.length} applicable repo(s) reported unknown and were excluded from the adoption figures.`);
    }
    if (compliant.length === 0 && nonCompliant.length === 0) continue;

    if (nonCompliant.length > 0) {
      const adoptionRate = compliant.length / (compliant.length + nonCompliant.length);
      const repoEcosystems = {};
      const repoAutoMerge = {};
      for (const name of nonCompliant) {
        const repo = applicable.find(r => r.name === name);
        const ecos = repo ? detectEcosystem(repo) : new Set();
        repoEcosystems[name] = ecos.size > 0 ? [...ecos][0] : null;
        repoAutoMerge[name] = details?.[name]?.allowAutoMerge ?? null;
      }
      findings.push({
        type: 'standards-gap',
        tool: standard.tool,
        scope: standard.scope,
        compliant,
        nonCompliant,
        repoEcosystems,
        repoAutoMerge,
        adoptionRate,
        priority: adoptionPriority(adoptionRate),
      });
    }
  }

  return {
    findings,
    summary: { total: standards.length, gaps: findings.length },
  };
}

/**
 * Parse the `policy-drift-exempt` config block into per-category Sets of repo names.
 * Input: { license: 'teams-for-linux,bonnie-wee-plot', 'community-health': 'foo' }
 * Output: { license: Set('teams-for-linux','bonnie-wee-plot'), 'community-health': Set('foo') }
 */
function parseExemptions(config) {
  const raw = config?.['policy-drift-exempt'] || {};
  const out = {};
  for (const [category, value] of Object.entries(raw)) {
    out[category] = new Set(String(value).split(',').map(s => s.trim()).filter(Boolean));
  }
  return out;
}

/**
 * Detect repos that diverge from the portfolio majority on key attributes.
 * @param {Array} repos — portfolio repos
 * @param {Object} details — enriched details from fetchPortfolioDetails()
 * @param {Object} [config] — optional config carrying `policy-drift-exempt` whitelists
 * @returns {Array} drift findings
 */
export function detectPolicyDrift(repos, details, config) {
  const eligible = eligibleRepos(repos);
  if (eligible.length < 3) return []; // Too few repos for meaningful drift detection

  const exempt = parseExemptions(config);
  const findings = [];

  // License drift: flag repos that differ from the majority license.
  // Exempt repos do not count toward the majority calculation either, so a
  // single legitimate divergence (e.g. a GPL fork) cannot accidentally
  // re-anchor the majority.
  const licenseExempt = exempt.license || new Set();
  const nonExempt = eligible.filter(r => !licenseExempt.has(r.name));
  const licenseCounts = {};
  for (const r of nonExempt) {
    const lic = details?.[r.name]?.license || 'None';
    licenseCounts[lic] = (licenseCounts[lic] || 0) + 1;
  }
  const majorityLicense = Object.entries(licenseCounts)
    .sort((a, b) => b[1] - a[1])[0] || null;

  if (majorityLicense && nonExempt.length > 0 && majorityLicense[1] / nonExempt.length >= 0.8) {
    for (const r of nonExempt) {
      const lic = details?.[r.name]?.license || 'None';
      if (lic !== majorityLicense[0]) {
        findings.push({
          type: 'policy-drift',
          category: 'license',
          repo: r.name,
          expected: majorityLicense[0],
          actual: lic,
          priority: 'medium',
        });
      }
    }
  }

  // CI pass rate drift: flag repos >20pp below the portfolio median.
  findings.push(...detectMetricDrift(eligible, r => details?.[r.name]?.ciPassRate, {
    threshold: 0.2,
    category: 'ci-reliability',
    format: (rate, med) => ({ expected: `${Math.round(med * 100)}%`, actual: `${Math.round(rate * 100)}%` }),
    exempt: exempt['ci-reliability'],
  }));

  // Community health drift: flag repos >20pp below the portfolio median.
  findings.push(...detectMetricDrift(eligible, r => details?.[r.name]?.communityHealth, {
    threshold: 20,
    category: 'community-health',
    format: (health, med) => ({ expected: `${med}%`, actual: `${health}%` }),
    exempt: exempt['community-health'],
  }));

  return findings;
}

/**
 * Generic median-deviation drift detector.
 * Flags repos whose metric value falls more than `threshold` below the portfolio median.
 *
 * @param {Array} eligibleRepos — already-filtered repos (not archived/fork/excluded)
 * @param {(repo) => (number|null|undefined)} getValue — extracts the metric per repo; return null/undefined to skip
 * @param {{ threshold: number, category: string, format: (value: number, median: number) => { expected: string, actual: string }, exempt?: Set<string> }} opts
 * @returns {Array} drift findings in the same shape as the inline detectors
 */
export function detectMetricDrift(eligibleRepos, getValue, opts) {
  const { threshold, category, format, exempt } = opts;
  const findings = [];

  // Exempt repos are dropped before computing the median, mirroring the
  // license-drift handling above — otherwise an exempt outlier would skew
  // the median and either silence real drift or fabricate it.
  const repoValues = eligibleRepos
    .filter(r => !exempt?.has(r.name))
    .map(r => ({ repo: r, value: getValue(r) }))
    .filter(item => item.value != null);
  if (repoValues.length < 3) return findings;

  const sorted = repoValues.map(item => item.value).sort((a, b) => a - b);
  const med = median(sorted);

  for (const { repo, value } of repoValues) {
    if (med - value > threshold) {
      const { expected, actual } = format(value, med);
      findings.push({
        type: 'policy-drift',
        category,
        repo: repo.name,
        expected,
        actual,
        priority: 'medium',
      });
    }
  }

  return findings;
}

/**
 * Generate concrete uplift proposals for repos that could reach the next tier.
 * Only proposes repos where <= 3 checks fail for the next tier.
 * @param {Array} repos — portfolio repos
 * @param {Object} details — enriched details from fetchPortfolioDetails()
 * @returns {Array} uplift proposals
 */
export function generateUpliftProposals(repos, details, config = null) {
  const eligible = eligibleRepos(repos);
  const proposals = [];

  for (const r of eligible) {
    const d = details?.[r.name] || {};
    const classified = { ...r, ...d };
    const { tier, checks } = computeHealthTier(classified, { releaseExempt: isReleaseExempt(r.name, config) });

    if (tier === 'gold') continue; // Already at top

    // Determine which tier to target and which checks fail for it. Scanner
    // checks an unread scanner failed observed nothing (#452), so they are
    // neither proposed as work nor counted towards the cap below — and a
    // provisional tier, which failed nothing else, gets no proposal at all.
    const targetTier = nextTier(tier);
    const failingChecks = observedFailingChecks(classified, checks).filter(c => c.required_for === targetTier);

    // Only propose when the gap is small enough to be actionable.
    if (failingChecks.length > 0 && failingChecks.length <= 3) {
      proposals.push({
        type: 'tier-uplift',
        repo: r.name,
        currentTier: tier,
        targetTier,
        failingChecks: failingChecks.map(c => ({ name: c.name, required_for: c.required_for })),
        priority: tier === 'silver' ? 'high' : 'medium',
      });
    }
  }

  return proposals;
}

/**
 * Detect repos whose health tier is lower in the current weekly snapshot than
 * in the previous one — the Gold ratchet (G7). The deliberate asymmetry with
 * tier-uplift: uplift fires on opportunity, this fires on loss. A per-repo
 * STATE finding (executor 'manual', like open-vulnerability) — the companion
 * tier-uplift finding already carries the failing checks and the 'agent' route
 * back, so this one stays lean: the loss signal, not a second remediation spec.
 *
 * Pure: both arguments are portfolio-weekly-shaped snapshots
 * ({ repos: { name: { computed: { tier } } } }). runGovernance builds the
 * current side with the same buildPortfolioSnapshot the REPORT phase persists,
 * and reads the prior side from the previous WEEK's file (beforeWeek), so a
 * regression finding persists for the remainder of its week rather than
 * vanishing one run after it fired. The diff itself reuses detectTierChanges —
 * the same core behind the dashboard's "since the last run" strip — filtered
 * to downward moves.
 *
 * @param {{ repos: Object }} currentWeekly — this run's tiers, weekly-snapshot shape
 * @param {{ repos: Object, _week?: string }|null} priorWeekly — the previous week's
 *   snapshot from store.readLatestPortfolioWeekly({ beforeWeek }), or null on first run
 * @returns {Array} tier-regression findings
 */
export function detectTierRegressions(currentWeekly, priorWeekly) {
  if (!priorWeekly?.repos || !currentWeekly?.repos) return [];

  const toTiers = (snap) => {
    // Null-prototype map: repo names are external (see tier-change.js).
    const tiers = Object.create(null);
    for (const [name, s] of Object.entries(snap.repos)) {
      // buildPortfolioSnapshot only drops archived/forks, so shadow/test repos
      // are present in weekly snapshots — filter them here to match the
      // eligibleRepos boundary every other detector applies.
      if (REPO_EXCLUSION_PATTERNS.some(p => name.includes(p))) continue;
      // A snapshot whose `ci` is null was scored on incomplete evidence: the
      // workflow listing was never read for that repo, and computeHealthTier's
      // `(r.ci || 0)` reads the unknown as zero, failing both CI checks. That is
      // the right call for AWARDING a tier — gold is not given on no evidence —
      // but it cannot substantiate a REGRESSION, which is a claim that something
      // got worse. Diffing it would turn one failed request into a high-priority
      // finding about a decline nobody observed. Excluded from BOTH sides: as
      // the current side it would manufacture a regression, and as the prior
      // side it would manufacture a recovery that hides a real one.
      // `=== null`, not `== null`: buildPortfolioSnapshot always writes the key,
      // so a persisted unknown is an explicit null. An ABSENT key means a
      // snapshot shape that predates this field, and treating that as unknown
      // would silently switch regression detection off for every archived week.
      if (s?.ci === null) continue;
      // Same for an unread issue listing (#531): with open_bugs unknown the
      // tier scores "Fewer than 20 open issues", and an unknown open_issues
      // fails it. Both are explicit nulls only when the listing failed;
      // older snapshots always wrote a number, so they are unaffected.
      if (s?.open_issues === null && s?.open_bugs === null) continue;
      // Same reasoning for a provisional tier (#452): an unread scanner on an
      // otherwise-Gold repo withheld Gold without anything having got worse.
      // Only that case — a repo that fell for any other reason still reports.
      // Keyed on the explicit marker, which a missing key (an older snapshot)
      // or a null (the scanner's "not available" answer) never is. Residual: a
      // prior week is read as its LAST run left it, so if that run hit an
      // unread scanner the repo is skipped for the whole of this week even if
      // it did regress; there is deliberately no fall-back to an earlier
      // definitive week.
      if (isTierProvisional(s)) continue;
      const t = s?.computed?.tier;
      if (t) tiers[name] = t;
    }
    return tiers;
  };

  const { changes } = detectTierChanges(toTiers(currentWeekly), toTiers(priorWeekly));

  return changes
    .filter(c => (TIER_RANK[c.newTier] ?? 0) < (TIER_RANK[c.previousTier] ?? 0))
    .map(c => ({
      type: 'tier-regression',
      repo: c.repo,
      previousTier: c.previousTier,
      currentTier: c.newTier,
      priorWeek: priorWeekly._week ?? null,
      // Losing gold is losing the portfolio standard — high. A slide further
      // down the ladder matters, but those repos were already below the bar.
      priority: c.previousTier === 'gold' ? 'high' : 'medium',
    }));
}

/**
 * Detect eligible repos carrying open security alerts that the portfolio is not
 * driving to resolution. A per-repo STATE finding (like dependabot-stale), not a
 * cross-repo statistic — so it routes to executor 'manual' and is never wired to
 * the templated-PR path or cross-repo PROPOSE (ADR-002/ADR-011 lane boundary).
 *
 * Fires on the same signals the Gold "Zero critical/high security findings" check
 * uses (report-shared.js), so the finding and the tier drop stay consistent:
 * a critical/high Dependabot OR code-scanning alert, or ANY secret-scanning hit.
 * Repos whose `vulns` is null (scanning off, or the token lacks the alerts scope)
 * or unreadable are skipped for that source rather than flagged — an unknown is
 * not a finding. (The Gold check does fail on unreadable: withholding a tier
 * needs no evidence, asserting an open alert does.)
 *
 * `sources` records which scanner(s) fired so consumers can route remediation:
 * only `dependabot`-sourced findings are fixable by enabling Dependabot security
 * updates (the Phase-2 apply action); code-scanning/secret-scanning need a code
 * change or a secret rotation, which stay manual.
 *
 * @param {Array} repos — portfolio repos from observePortfolio()
 * @param {Object} details — enriched details from fetchPortfolioDetails()
 * @param {{ stuckSecurityPRs?: Array, fixEvidence?: Object, stalledAlerts?: Array, stalledUnread?: string[] }} [options]
 *   This run's evidence about whether a fix is actually landing, all from
 *   security-pr-stuck.js and stalled-alert.js: security-pr-stuck findings,
 *   fixEvidence[repo] = { inFlight, unaddressed, unpatched, unidentified,
 *   unverified } for repos read
 *   completely, stalled-alert findings, and the repos G13 could not read
 *   (whose absence of a stalled-alert finding proves nothing). Without it
 *   nothing is in flight.
 * @returns {Array} open-vulnerability findings
 */
export function detectOpenVulnerabilities(repos, details, { stuckSecurityPRs = [], fixEvidence = {}, stalledAlerts = [], stalledUnread = [] } = {}) {
  const eligible = eligibleRepos(repos);
  const findings = [];
  const reposOf = (list, type) => new Set((Array.isArray(list) ? list : [])
    .filter(f => f?.type === type)
    .map(f => f.repo));
  const stuckRepos = reposOf(stuckSecurityPRs, 'security-pr-stuck');
  const stalledRepos = reposOf(stalledAlerts, 'stalled-alert');
  const stalledUnreadRepos = new Set(Array.isArray(stalledUnread) ? stalledUnread : []);

  for (const r of eligible) {
    const d = details?.[r.name];
    if (!d) continue;

    const sources = [];
    let critical = 0;
    let high = 0;

    if (isHighSeverity(d.vulns)) {
      sources.push('dependabot');
      critical += d.vulns.critical || 0;
      high += d.vulns.high || 0;
    }
    if (isHighSeverity(d.codeScanning)) {
      sources.push('code-scanning');
      critical += d.codeScanning.critical || 0;
      high += d.codeScanning.high || 0;
    }
    const secretCount = d.secretScanning?.count || 0;
    if (secretCount > 0) sources.push('secret-scanning');

    if (sources.length === 0) continue;

    // A leaked secret or any critical alert is the most urgent state (high
    // priority); a high-but-not-critical alert with no secret leak is medium —
    // mirroring adoptionPriority's high/medium banding so the dashboard's
    // high-priority governance banner is not flooded by every high alert.
    const urgent = critical > 0 || secretCount > 0;
    let priority = urgent ? 'high' : 'medium';

    // Remediation-in-flight annotation (ADR-012 Phase 3). Only meaningful when
    // Dependabot is a source — enabling GitHub's automated security fixes can only
    // resolve dependency bumps, never a code-scanning finding or a leaked secret.
    // The state is fetched in the OBSERVE/portfolio-details layer (detection stays
    // PURE — no gh client here) and threaded into details[repo].autofix as
    // { enabled, paused } | null. autofixEnabled is the derived tri-state:
    //   true  → autofix ON and not paused: GitHub MAY open the bump PRs — whether
    //           it did, and whether they land, is fixInFlight below;
    //   false → autofix OFF or paused: the alerts are not being driven to resolution;
    //   null  → state unreadable/unknown (feature unavailable or missing scope) —
    //           we don't annotate and behave exactly as before.
    const dependabotSourced = sources.includes('dependabot');
    const autofixEnabled = dependabotSourced ? autofixActive(d.autofix) : null;

    // Autofix ON says GitHub MAY open the bump PRs, not that it did or that they
    // will land. "In flight" (fixInFlight, set only when autofixEnabled is true)
    // therefore needs evidence from this run's reads:
    //   true  → every open critical/high alert has a patched version and an
    //           open, recent, same-repo Dependabot PR that definitely fixes it
    //           (exact package, directory and patched version), none is
    //           stuck, and the repo has no stalled alert;
    //   false → read, and that is not so (the motivating repos had no
    //           Dependabot branch at all, or an alert with no patched version);
    //   null  → the evidence could not be read, or the live read found no
    //           alert to verify against — treated like
    //           autofixEnabled === null: no annotation-driven downgrade.
    //
    // Only when the fix is evidenced as in flight AND Dependabot is the ONLY
    // source is a high finding downgraded to medium, so the banner reads "in
    // flight, not unattended". max_severity is NOT touched (the alert is still
    // open, so the health-tier drop stands — "in flight" is a governance
    // annotation, not a tier reprieve). A finding that also carries a
    // code-scanning or secret-scanning source keeps its priority: those need
    // manual work autofix cannot perform. Every non-evidenced path leaves the
    // un-annotated priority, so nothing here can raise one.
    const dependabotOnly = sources.length === 1 && dependabotSourced;
    const fixStuck = dependabotSourced && stuckRepos.has(r.name);
    const alertStalled = dependabotSourced && stalledRepos.has(r.name);
    const evidence = fixEvidence?.[r.name] ?? null;
    // A G13 read failure cannot make a "not in flight" any less so, but it does
    // mean "no stalled alert" was never established — so it turns a would-be
    // true into null (unverifiable), never into a downgrade.
    const stalledUnreadHere = stalledUnreadRepos.has(r.name);
    // A stalled alert or a stuck fix is a definite gap and wins over every
    // unknown: an unverifiable read (an unread repo, a lockfile that could not
    // be checked) must not soften a known "not in flight" into null.
    const evidenced = autofixEnabled !== true ? undefined
      : fixStuck || alertStalled ? false
        : evidence == null || evidence.inFlight === null ? null
          : evidence.inFlight === true;
    const fixInFlight = evidenced === true && stalledUnreadHere ? null : evidenced;
    if (fixInFlight === true && dependabotOnly && priority === 'high') {
      priority = 'medium';
    }

    findings.push({
      type: 'open-vulnerability',
      repo: r.name,
      critical,
      high,
      secretScanning: secretCount,
      sources,
      max_severity: urgent ? 'critical' : 'high',
      priority,
      // Only dependabot-sourced findings carry the annotation — for a
      // code-scanning/secret-only finding the field is irrelevant and omitted.
      ...(dependabotSourced ? { autofixEnabled } : {}),
      // Paused reads as autofixEnabled false, but the dependabot-security
      // action skips a paused repo by design (a deliberate state), so the
      // routing table needs to tell the two apart (ADR-016).
      ...(dependabotSourced && d.autofix?.paused === true ? { autofixPaused: true } : {}),
      ...(fixInFlight !== undefined ? { fixInFlight } : {}),
      // What is missing when the evidence was read and says "not in flight".
      // A stalled alert or stuck fix makes it false even when the evidence was
      // unread or verified nothing, and then there are no counts to report.
      ...(fixInFlight === false && evidence && evidence.liveAlertsMissing !== true ? {
        unaddressedAlerts: evidence.unaddressed ?? 0,
        unpatchedAlerts: evidence.unpatched ?? 0,
        ...(evidence.unidentified ? { unidentifiedAlerts: evidence.unidentified } : {}),
        ...(evidence.unverified ? { unverifiedAlerts: evidence.unverified } : {}),
      } : {}),
      // A fix PR's lockfile could not confirm every copy of the package is
      // patched (security-pr-stuck.js, #500): unverifiable, so null, not false.
      ...(fixInFlight === null && evidence?.unverified > 0 ? { lockfileUnverified: true, unverifiedAlerts: evidence.unverified } : {}),
      // The live read found no critical/high alert while the snapshot reports
      // some: nothing could be verified, so fixInFlight is null, not false.
      ...(fixInFlight === null && evidence?.liveAlertsMissing === true ? { liveAlertsMissing: true } : {}),
      ...(evidenced === true && stalledUnreadHere ? { stalledAlertsUnread: true } : {}),
      // Present only when true: absence means "none seen", which is not the
      // same claim as "the fix is landing".
      ...(fixStuck ? { fixStuck: true } : {}),
      ...(alertStalled ? { alertStalled: true } : {}),
    });
  }

  return findings;
}

/**
 * Detect eligible repos where Dependabot auto-merge can land a PR before CI has
 * run (#440): the auto-merge workflow is installed, the repo allows auto-merge,
 * and the default branch requires no status check. With nothing required,
 * `gh pr merge --auto` merges at once — repo-butler #404 merged 11 s before its
 * OSV scan and 66 s before CodeQL finished (2026-09-26).
 *
 * A per-repo STATE finding, executor 'manual': the fix is a ruleset whose
 * contexts must be chosen per repo (see the remediation plan), so it stays off
 * the templated-PR path and out of cross-repo PROPOSE. Fires only on an
 * explicit `false` from requiresStatusChecks — an unreadable rule set is not
 * evidence that the guard is missing. Priority is never 'high': it is a
 * hygiene gap, not an incident, and must not flip the dashboard to attention.
 *
 * @param {Array} repos — portfolio repos from observePortfolio()
 * @param {Object} details — enriched details from fetchPortfolioDetails()
 * @returns {Array} automerge-unguarded findings
 */
export function detectUnguardedAutoMerge(repos, details) {
  return eligibleRepos(repos)
    .filter(r => {
      const d = details?.[r.name];
      return d?.hasAutoMergeWorkflow === true && d.allowAutoMerge === true && d.requiresStatusChecks === false;
    })
    .map(r => ({ type: 'automerge-unguarded', repo: r.name, priority: 'medium' }));
}

// --- Remediation plan contract (ADR-007, Track B stage 1) ---
//
// Every finding carries a portable remediation plan: an `executor` routing hint
// plus a change spec (target files, intent, rationale, acceptance criteria).
// Deterministic — no LLM, no API calls. Both the local repo-butler-apply skill
// and any future hosted agent consume the same contract, which is what lets
// logic hardened locally lift to a hosted runtime without a rewrite.
//
// `executor` is a hint about which runtime should handle the finding, not a
// guarantee the apply phase can act on it today. Standards tools the butler can
// write as a static file route to `template`; tools needing tailored content
// route to `agent`; everything that needs human judgement routes to `manual`.

// Standards tools the butler can emit as a static templated file: exactly the
// keys of apply-templates.js TEMPLATES, derived rather than copied so a new
// template cannot fall through to 'manual' (a hand-kept copy drifted once, for
// osv-scanner). ci-workflows is deliberately NOT a template: a static CI
// workflow fanned across heterogeneous repos would open red-CI PRs, so it stays
// agent-routed.
const TEMPLATABLE_TOOLS = new Set(Object.keys(TEMPLATES));

// Standards tools that need tailored, per-repo content an agent must reason about.
const AGENT_TOOLS = new Set(['contributing-guide', 'ci-workflows']);

// Standards tools the butler enables via a repository-settings write (a ruleset
// or repo flag) rather than a committed file — there is no PR to template. These
// route through the settings-apply path (apply.js applyCopilotReviewRulesets),
// which rides the same ADR-005 gates as the PR path. See ADR-009 for the PR-less
// write trust model.
const SETTINGS_TOOLS = new Set(['code-review-bot']);

// Known target file(s) per standards tool. An empty array means there is no
// file to write (a repo-settings toggle or a human/legal decision).
const STANDARD_TARGET_FILES = {
  ...Object.fromEntries(Object.entries(TEMPLATES).map(([tool, { path }]) => [tool, [path]])),
  'contributing-guide': ['CONTRIBUTING.md'],
  'ci-workflows': ['.github/workflows/ci.yml'],
  'license': ['LICENSE'],
  'secret-scanning': [],
  // code-review-bot is enabled via a repository ruleset (a copilot_code_review
  // rule), not a committed file, so there is no file to template — it routes to
  // the settings-apply path (ADR-009), not a PR.
  'code-review-bot': [],
};

function standardsExecutor(tool) {
  if (TEMPLATABLE_TOOLS.has(tool)) return 'template';
  if (SETTINGS_TOOLS.has(tool)) return 'settings';
  if (AGENT_TOOLS.has(tool)) return 'agent';
  return 'manual';
}

// The rationale for an open-vulnerability finding with autofix ON. It says "in
// flight" only on the evidence detectOpenVulnerabilities recorded — the setting
// alone is what used to make every such repo read as handled.
function autofixOnNote(finding) {
  if (finding.fixStuck === true) {
    return ' Dependabot automated security fixes are ON, but a fix PR is open and stuck (see the security-pr-stuck finding).';
  }
  if (finding.fixInFlight === true) {
    return ' Dependabot automated security fixes are ON and an open Dependabot PR addresses every critical/high alert — remediation in flight.';
  }
  if (finding.fixInFlight === false) {
    const gaps = [];
    if (finding.unaddressedAlerts) gaps.push(`no open Dependabot PR addresses ${finding.unaddressedAlerts} alert(s)`);
    if (finding.unpatchedAlerts) gaps.push(`${finding.unpatchedAlerts} alert(s) have no patched version to bump to`);
    if (finding.unidentifiedAlerts) gaps.push(`${finding.unidentifiedAlerts} alert(s) could not be matched to a package`);
    if (finding.unverifiedAlerts) gaps.push(`${finding.unverifiedAlerts} alert(s) have a fix PR whose lockfile could not be verified`);
    if (finding.alertStalled === true) gaps.push('a Dependabot alert here is stalled (see the stalled-alert finding)');
    return ` Dependabot automated security fixes are ON but not landing a fix: ${gaps.join('; ') || 'a fix PR is not evidenced for every alert'}.`;
  }
  if (finding.stalledAlertsUnread === true) {
    return ' Dependabot automated security fixes are ON and fix PRs are open, but the stalled-alert check could not read this repo — unverifiable, not treated as in flight.';
  }
  if (finding.lockfileUnverified === true) {
    return ` Dependabot automated security fixes are ON and fix PRs are open, but the lockfile at a fix PR's head could not be read to confirm every copy of the package is patched (${finding.unverifiedAlerts} alert(s)) — unverifiable, not treated as in flight.`;
  }
  if (finding.liveAlertsMissing === true) {
    return ' Dependabot automated security fixes are ON, but the live alerts read returned no critical/high alert while the snapshot reports some — unverifiable, not treated as in flight.';
  }
  return ' Dependabot automated security fixes are ON, but whether a fix PR is open could not be read — not treated as in flight.';
}

/**
 * Build the deterministic remediation plan for a single finding.
 * @param {object} finding — a governance finding of any type
 * @returns {{ executor: 'template'|'settings'|'agent'|'manual', targetFiles: string[], intent: string, rationale: string, acceptanceCriteria: string[] }}
 */
export function buildRemediationPlan(finding) {
  switch (finding?.type) {
    case 'standards-gap': {
      const repos = finding.nonCompliant || [];
      const pct = Math.round((finding.adoptionRate ?? 0) * 100);
      return {
        executor: standardsExecutor(finding.tool),
        targetFiles: STANDARD_TARGET_FILES[finding.tool] ?? [],
        intent: `Add ${finding.tool} to ${repos.length} non-compliant repo(s)`,
        rationale: `Standards gap: ${finding.tool} adopted by ${pct}% of in-scope repos; missing in ${repos.join(', ') || 'none'}.`,
        acceptanceCriteria: [`Every non-compliant repo passes the ${finding.tool} standard check`],
      };
    }
    case 'tier-uplift': {
      const checks = (finding.failingChecks || []).map(c => c.name);
      return {
        executor: 'agent',
        targetFiles: [],
        intent: `Uplift ${finding.repo} from ${finding.currentTier} to ${finding.targetTier}`,
        rationale: `${checks.length} check(s) block ${finding.targetTier}: ${checks.join(', ') || 'none'}.`,
        acceptanceCriteria: checks.map(name => `Check "${name}" passes`),
      };
    }
    case 'tier-regression': {
      // executor 'manual': the loss is a state to surface, and the companion
      // tier-uplift finding (which fires as soon as the repo sits below gold
      // with ≤3 failing checks) carries the failing checks and the 'agent'
      // route back up — duplicating them here would give one regression two
      // competing remediation specs.
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Restore ${finding.repo} to ${finding.previousTier}`,
        rationale: `Health tier regressed from ${finding.previousTier} to ${finding.currentTier}${finding.priorWeek ? ` since ${finding.priorWeek}` : ''}.`,
        acceptanceCriteria: [`${finding.repo} is back at ${finding.previousTier} in a subsequent weekly snapshot`],
      };
    }
    case 'policy-drift': {
      return {
        executor: 'manual',
        targetFiles: finding.category === 'license' ? ['LICENSE'] : [],
        intent: `Align ${finding.repo} ${finding.category} with the portfolio norm`,
        rationale: `Expected ${finding.expected}, found ${finding.actual}.`,
        acceptanceCriteria: [`${finding.repo} ${finding.category} matches ${finding.expected}`],
      };
    }
    case 'dependabot-stale': {
      const prs = finding.stalePRs || [];
      // reduce, not Math.max(...spread), to avoid a stack overflow on very large arrays.
      const oldest = prs.reduce((max, p) => Math.max(max, p.age || 0), 0);
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Review ${prs.length} stale Dependabot PR(s) in ${finding.repo}`,
        rationale: `${prs.length} Dependabot PR(s) open beyond the staleness threshold (oldest ${oldest} days).`,
        acceptanceCriteria: ['Each stale Dependabot PR is merged or closed'],
      };
    }
    case 'stale-butler-pr': {
      const prs = finding.stalePRs || [];
      const oldest = prs.reduce((max, p) => Math.max(max, p.age || 0), 0);
      const states = [...new Set(prs.map(p => p.state))].sort();
      // executor 'manual', like dependabot-stale and open-vulnerability: this is
      // a per-repo STATE finding, so it must stay off the templated-PR path and
      // out of cross-repo PROPOSE (ADR-002/ADR-011). Note the recursion hazard
      // it would otherwise create — the templated path opens apply PRs, which is
      // exactly what this finding watches.
      const remedy = states.includes('blocked-persistent')
        ? 'A persistent failure will not clear on a rebase — fix the cause or close the PR.'
        : states.includes('awaiting-human') || states.includes('ci-none')
          ? 'Nothing is blocking these — they need a merge decision.'
          : 'Check why CI has not settled.';
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Land or close ${prs.length} stale repo-butler PR(s) in ${finding.repo}`,
        rationale: `${prs.length} butler-opened PR(s) unmerged beyond the staleness threshold (oldest ${oldest} days; state: ${states.join(', ') || 'unknown'}). ${remedy}`,
        acceptanceCriteria: ['Each stale repo-butler PR is merged or closed'],
      };
    }
    case 'stalled-alert': {
      const alerts = finding.alerts || [];
      const oldest = alerts.reduce((max, a) => Math.max(max, a.ageDays || 0), 0);
      const classes = [...new Set(alerts.map(a => a.classification).filter(Boolean))].sort();
      // The classification IS the remedy hint, and each one means something
      // different to the operator: reachable-by-update needs only a lockfile
      // refresh (the live thirty-five-day case), direct-dependency is an
      // ordinary bump, and the rest need a human decision. An `override`
      // classification says a parent-scoped override WOULD clear it — reported,
      // never applied, since ADR-014 authorises no write and the jump to writing
      // one is ADR-013's business.
      const remedy = classes.includes('reachable-by-update')
        ? 'At least one is reachable by a lockfile refresh (npm update --package-lock-only) — no manifest change needed.'
        : classes.includes('direct-dependency')
          ? 'At least one is a direct dependency — bump it normally.'
          : 'These need a human decision about the dependency graph.';
      // executor 'manual', like every other per-repo STATE finding: ADR-014
      // authorises no write at all in response to a stalled alert, so this must
      // never acquire a template/settings path or reach cross-repo PROPOSE.
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Unblock ${alerts.length} stalled Dependabot alert(s) in ${finding.repo}`,
        rationale: `${alerts.length} open alert(s) past the staleness threshold with no Dependabot PR addressing them (oldest ${oldest} days; classified: ${classes.join(', ') || 'unknown'}). ${remedy}`,
        acceptanceCriteria: ['Each stalled alert is resolved, dismissed, or has a Dependabot PR open against it'],
      };
    }
    case 'security-pr-stuck': {
      const prs = finding.stuckPRs || [];
      const oldest = prs.reduce((max, p) => Math.max(max, p.age || 0), 0);
      const states = [...new Set(prs.map(p => p.state))].sort();
      const majors = prs.filter(p => p.majorBump === true).length;
      // The CI state is the remedy hint. 'unknown' is never read as red.
      const remedy = states.includes('ci-red')
        ? 'At least one fix is failing CI — the bump needs a code change before it can land.'
        : majors > 0
          ? 'At least one fix is a major-version bump, which auto-merge will not take — review and merge it by hand.'
          : states.length > 0 && states.every(s => s === 'awaiting-human' || s === 'ci-none')
            ? 'Nothing is blocking these — they need a merge decision.'
            : states.includes('awaiting-human') || states.includes('ci-none')
              ? 'Some are ready for a merge decision; the others are still waiting on CI or could not be classified.'
              : 'Check why CI has not settled.';
      // executor 'manual', like every per-repo STATE finding: landing a security
      // fix is a per-repo merge decision, so this must never acquire a
      // template/settings path or reach cross-repo PROPOSE (ADR-002/ADR-011).
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Land or close ${prs.length} stuck Dependabot security PR(s) in ${finding.repo}`,
        rationale: `${prs.length} Dependabot PR(s) fixing an open critical/high alert unmerged beyond the threshold (oldest ${oldest} days; state: ${states.join(', ') || 'unknown'}${majors ? `; ${majors} major bump(s)` : ''}). ${remedy}`,
        acceptanceCriteria: ['Each stuck security PR is merged or closed, and the alerts it fixes are resolved'],
      };
    }
    case 'automerge-unguarded': {
      // executor 'manual': the required contexts must be picked per repo, and
      // each trap below has bitten a hand-made ruleset (#440).
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Require status checks on ${finding.repo}'s default branch`,
        rationale: 'Dependabot auto-merge is on but the default branch requires no status check, so a bump PR can merge before CI runs. Add a non-strict ruleset requiring checks that report on every PR (never `scan-pr / osv-scan`, which skips fork PRs, nor a matrix context an open PR removes), keep admin PR-bypass for release PRs, and do not make it strict — strict plus auto-merge stalls Dependabot PRs at BEHIND.',
        acceptanceCriteria: [`${finding.repo}'s default branch requires at least one status check`],
      };
    }
    case 'open-vulnerability': {
      const sources = finding.sources || [];
      const secret = finding.secretScanning || 0;
      // ADR-012 Phase 3: reflect whether Dependabot autofix is already driving the
      // dependency-bump remediation, so the operator sees "in flight" vs "not
      // driven" alongside the alert counts. Only set on dependabot-sourced findings.
      const autofixNote = finding.autofixEnabled === true ? autofixOnNote(finding)
        : finding.autofixEnabled === false
          ? ' Dependabot automated security fixes are OFF — not being driven to resolution; the dependabot-security apply action would enable them.'
          : '';
      // executor 'manual': surfacing this is deterministic, but resolving it is
      // per-repo work (a dependency bump, a code fix, a secret rotation) outside
      // the templated-PR lane. The Phase-2 apply action that enables Dependabot
      // security updates consumes dependabot-sourced findings directly, exactly
      // as nudgeStaleDependabotPRs consumes the (also 'manual') dependabot-stale
      // findings — 'manual' keeps it off the generic template PR path and out of
      // cross-repo PROPOSE, not out of every apply action.
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Remediate open security alerts in ${finding.repo}`,
        rationale: `${finding.critical || 0} critical / ${finding.high || 0} high open alert(s)${secret ? ` + ${secret} secret-scanning hit(s)` : ''} from ${sources.join(', ') || 'unknown source'}.${autofixNote}`,
        acceptanceCriteria: ['No open critical/high Dependabot or code-scanning alerts and no open secret-scanning alerts remain'],
      };
    }
    case 'release-advice': {
      // executor 'manual': the verdict is advice, the note is a draft, and the
      // commands are shown to the owner and run only on their say (factory
      // design section 3). Commands exist only for a verdict worth acting on.
      const remedy = {
        'ci-not-triggered': 'No GitHub Actions workflow ran on its head although one is proven to fire on a reopen, so a close and reopen would start CI.',
        'merge-conflict': 'It has merge conflicts, and GitHub runs no pull_request workflow for a conflicted PR; a close and reopen would not start CI.',
        'ci-awaiting-approval': 'Its GitHub Actions runs are waiting for approval in the Actions tab.',
        'awaiting-human': 'CI is green.',
        'ci-none': 'There is no CI signal on its head.',
        'ci-pending': 'CI is still running.',
        'blocked-persistent': 'CI failed identically on the last attempts; a rebase will not clear it.',
        'blocked-transient': 'CI is red.',
      }[finding.state] ?? 'Its CI state could not be established, so no command is offered.';
      const actionable = ACTIONABLE.has(finding.verdict);
      const after = [];
      if (finding.lifecycle?.prerelease) after.push(`${finding.lifecycle.prerelease.tag} has been a pre-release for ${finding.lifecycle.prerelease.days} day(s)`);
      if (finding.lifecycle?.releaseReadyOpen) after.push(`${finding.lifecycle.releaseReadyOpen} issue(s) labelled "release ready" are still open`);
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Release advice for ${finding.repo} ${finding.version ?? `PR #${finding.number}`}: ${VERDICT_LABEL[finding.verdict] ?? finding.verdict}`,
        // The CI footnote is only worth reading when there is a merge to consider.
        rationale: !actionable ? `${finding.reason}${after.length ? ` After the last release: ${after.join('; ')}.` : ''}` : `${finding.reason} Release PR #${finding.number}: ${remedy}${finding.failingWorkflows?.length ? ` Failing workflow run(s): ${finding.failingWorkflows.join(', ')} (a run that fails before any job starts leaves no check on the PR page, so look in the Actions tab).` : ''}${after.length ? ` After the last release: ${after.join('; ')}.` : ''}`,
        acceptanceCriteria: [`The owner has decided on release PR #${finding.number}`],
        commands: adviceCommands(finding),
      };
    }
    case 'owner-move': {
      const items = finding.items || [];
      const stale = finding.authorStale || [];
      const reasons = {};
      for (const i of items) reasons[i.reason] = (reasons[i.reason] || 0) + 1;
      const oldest = items.reduce((max, i) => Math.max(max, i.waitingDays || 0), 0);
      const breakdown = Object.entries(reasons).map(([r, n]) => `${n} ${r}`).join(', ');
      // executor 'manual': the worker skill drafts, the owner sends. Every
      // reply, review, label and nudge stays a per-item yes (factory design
      // anti-goals); the station is report-only while the detector soaks.
      return {
        executor: 'manual',
        targetFiles: [],
        intent: finding.unread
          ? `Check ${finding.repo} by hand: owner moves could not be read`
          : items.length
          ? `Answer ${items.length} item(s) waiting on the owner in ${finding.repo}`
          : `Consider nudging ${stale.length} quiet PR author(s) in ${finding.repo}`,
        rationale: `${finding.unread ? 'Not read in full this run, so nothing is listed; this is not an empty queue.' : items.length ? `${items.length} open item(s) where the next move is the owner's (${breakdown}; oldest ${oldest} days).` : 'Nothing waits on the owner.'}${stale.length ? ` ${stale.length} PR(s) wait on their author, silent for over the author-stale threshold.` : ''}${finding.unreadItems ? ` ${finding.unreadItems} item(s) could not be read and are not listed.` : ''}${finding.soak !== false ? ' Soaking: report-only until owner-move.dispatch is true.' : ''}`,
        acceptanceCriteria: [finding.unread ? 'A later run reads the repo' : 'Each listed item has a reply, review or decision from the owner'],
        ...(typeof finding.worker === 'string' ? { worker: finding.worker } : {}),
      };
    }
    default:
      return {
        executor: 'manual',
        targetFiles: [],
        intent: `Review ${finding?.type ?? 'unknown'} finding`,
        rationale: 'No deterministic remediation mapping for this finding type.',
        acceptanceCriteria: [],
      };
  }
}

/**
 * Attach a remediation plan to every finding. Returns a new array of new
 * objects — the input findings are not mutated.
 * @param {Array} findings
 * @returns {Array} findings with a `remediation` field
 */
export function attachRemediationPlans(findings) {
  if (!Array.isArray(findings)) return [];
  return findings.map(f => {
    const plan = buildRemediationPlan(f);
    // ADR-016: the station is read from the routing table, never decided here.
    return { ...f, remediation: { ...plan, station: stationFor(f, plan) } };
  });
}
