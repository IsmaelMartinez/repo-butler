// Governance apply: opens PRs on target repos to remediate standards-gap findings.
// Manual-dispatch only — never on cron. Reads findings from the data branch,
// validates shape, generates templated config files, and opens PRs.

import { REPO_NAME_PATTERN } from './safety.js';
import { hasActiveCopilotReviewRuleset, getAutomatedSecurityFixesState, fetchGovernanceFiles } from './github.js';
import { TEMPLATES, APPLY_PR_MARKER, DETERMINISTIC_ATTEMPTS, isDeterministicFailure } from './apply-templates.js';
import { isGovernanceDeclined } from './propose.js';
// Re-export for backwards compat with existing onboard.js import.
// Canonical home is safety.js (the security boundary).
export { REPO_NAME_PATTERN };
// Re-exported for lockfile-update.js and the apply tests; canonical home is
// apply-templates.js, which detection code imports instead of this module.
export { APPLY_PR_MARKER, isDeterministicFailure };

// Tool-specific notes appended to the PR body. Used to document manual
// prerequisites the butler cannot perform itself.
const TOOL_PR_NOTES = {
  'dependabot-actions': 'Notes: a language entry (npm, gomod, pip, cargo, maven, or gradle) is included only when its manifest was found at the repo root; otherwise the config covers github-actions only. If your manifests live outside the root, add an entry with the matching `directory`.',
  'dependabot-auto-merge': 'Prerequisites: this workflow only takes effect once **Allow auto-merge** is enabled in repo settings and branch protection requires status checks. The butler does not flip these settings (Phase 2).',
  'release-cadence': 'Notes: the workflow only cuts a release when the latest release is at least 60 days old AND unreleased commits exist; it skips repos with no published release (the first release stays yours), a non-semver latest tag, or a latest tag that is not an ancestor of the default branch — so a release-branch tagging model will skip every run by design. It also only releases from the default branch, so a `workflow_dispatch` against another ref skips. Releases created with `GITHUB_TOKEN` do not trigger other workflows — if this repo publishes artifacts on release, wire that trigger up separately or dispatch the release manually.',
};

// How long a closed-unmerged apply PR suppresses a re-open. Matches PROPOSE's
// includeClosedDays: 30 so the two lanes decline on the same clock.
export const APPLY_DECLINE_COOLDOWN_DAYS = 30;

/**
 * True when `pr` is an apply PR the maintainer closed WITHOUT merging, recently
 * enough to still count as a decline.
 *
 * Merged PRs return false by design — the work landed, so a reappearing gap
 * should be re-applied, not suppressed.
 *
 * An unparseable, missing or FUTURE `closed_at` returns false (not
 * suppressive). A future timestamp matters because the window is measured as
 * `now - closedAt <= cooldown`, and a negative age satisfies that just as well
 * as a recent one — so a skewed clock would mute the standard for the full
 * cooldown, and a far-future value would mute it until the date passed. All
 * three are the same judgement: a timestamp we cannot believe must not be read
 * as a decline. Unlike the fetch failure above there is nothing to be cautious
 * about here — the open-PR check has already run, so the worst case is one
 * duplicate PR attempt against an existing branch rather than a silently
 * disabled standard.
 *
 * `cooldownDays` lets onboard.js apply the same decline rule on its own clock.
 */
export function isRecentlyDeclined(pr, now = Date.now(), cooldownDays = APPLY_DECLINE_COOLDOWN_DAYS) {
  if (!pr || pr.state !== 'closed' || pr.merged_at) return false;
  const closedAt = new Date(pr.closed_at ?? '').getTime();
  if (Number.isNaN(closedAt)) return false;
  const age = now - closedAt;
  return age >= 0 && age <= cooldownDays * 24 * 60 * 60 * 1000;
}

/**
 * Decide whether an apply PR may be opened for (repo, tool), from the branch's
 * PR history and whether the template's file is already there. Read-only, but NOT run in dry-run: applyGovernanceFindings
 * returns before this to preserve dry-run's no-API-calls guarantee, so the
 * dry-run preview is an upper bound on what a live run opens rather than a
 * forecast, and says so.
 *
 * Runs BEFORE capPerTool deliberately. Screening after the cap would let repos
 * that can produce nothing — declined, already-open, unreadable — hold cap slots
 * every run and starve the repos queued behind them for the whole cooldown.
 *
 * `state: 'all'`, not 'open': an open PR is not the only reason to stay away. A
 * PR the maintainer CLOSED without merging is a decline, and re-opening it on
 * the next unattended cron is how an automation earns a mute. PROPOSE has had
 * this since G7 (findDuplicates' 30-day cooldown); apply never did, and the
 * branch name is deterministic per tool, so the signal needs no title matching.
 * As in PROPOSE, a close labelled governance-declined never ages out.
 *
 * A file already at the template's path (or at another path GitHub reads it
 * from) is the owner's: the templates only add, so the pair is skipped.
 *
 * @returns {{eligible: true} | {eligible: false, status: string, reason: string}}
 */
export async function screenApplyTarget(gh, owner, repo, tool) {
  const branchName = `repo-butler/apply-${tool}`;
  let branchPRs;
  try {
    branchPRs = await gh.paginate(`/repos/${owner}/${repo}/pulls`, {
      params: { state: 'all', head: `${owner}:${branchName}`, per_page: 100 },
      max: 100,
    });
  } catch (err) {
    // Fail CLOSED: this read is the only thing carrying the decline signal, so
    // treating an unreadable history as "nothing there" would re-open the very
    // PR the maintainer just closed. Reported as 'error', NOT 'skipped', because
    // a repo silently dropped for an infrastructure reason must not be tallied
    // beside deliberate declines — otherwise a run that is inert because the
    // token lost pull-request read looks exactly like a healthy run with
    // nothing to do.
    console.log(`apply: ${owner}/${repo} PR history unreadable for ${tool}, skipping (fail-closed): ${err.message}`);
    return { eligible: false, status: 'error', reason: 'PR history unreadable' };
  }

  // Anything not DEFINITIVELY closed blocks. The query used to filter
  // `state: 'open'` server-side, so every row returned was open by construction;
  // now that it asks for 'all', the open/closed split is made here, and a
  // missing or unrecognised state must not be read as "no open PR" — that would
  // try to re-open a PR whose branch already exists.
  if (branchPRs.some(pr => pr.state !== 'closed')) {
    console.log(`apply: ${owner}/${repo} already has open PR for ${tool}, skipping`);
    return { eligible: false, status: 'skipped', reason: 'PR already open' };
  }

  // Merged PRs are deliberately NOT suppressive: the work landed, and if the
  // gap has reappeared since, re-applying is the correct response.
  if (branchPRs.some(pr => !pr.merged_at && isGovernanceDeclined(pr.labels))) {
    console.log(`apply: ${owner}/${repo} has a governance-declined PR for ${tool}, skipping`);
    return { eligible: false, status: 'skipped', reason: 'governance-declined' };
  }

  const declined = branchPRs.find(pr => isRecentlyDeclined(pr));
  if (declined) {
    console.log(`apply: ${owner}/${repo} PR #${declined.number} for ${tool} was closed unmerged within ${APPLY_DECLINE_COOLDOWN_DAYS}d, skipping`);
    return { eligible: false, status: 'skipped', reason: 'recently declined' };
  }

  // Lockfile refreshes share this screen and have no template: they edit files
  // that must already exist.
  const template = TEMPLATES[tool];
  if (!template) return { eligible: true };
  // `true` present, `false` absent, `null` unreadable.
  let present = false;
  if (template.presence) {
    present = (await fetchGovernanceFiles(gh, owner, repo))[template.presence];
  } else {
    try {
      await gh.request(`/repos/${owner}/${repo}/contents/${template.path}`);
      present = true;
    } catch (err) {
      // Only a 404 proves the file is absent.
      if (err.status !== 404) present = null;
    }
  }
  if (present === null) {
    // Fail CLOSED.
    console.log(`apply: ${owner}/${repo} unreadable for ${template.path}, skipping ${tool} (fail-closed)`);
    return { eligible: false, status: 'error', reason: 'target file unreadable' };
  }
  if (present) {
    console.log(`apply: ${owner}/${repo} already has ${template.path} or an equivalent, skipping ${tool}`);
    return { eligible: false, status: 'skipped', reason: 'file already exists' };
  }

  return { eligible: true };
}

export function generateTemplate(tool, ecosystem, owner, rootFiles = null) {
  const tmpl = TEMPLATES[tool];
  if (!tmpl) return null;
  return { path: tmpl.path, content: tmpl.content(ecosystem || '', owner, rootFiles) };
}

export function validateFindings(findings) {
  if (!Array.isArray(findings)) {
    console.warn('validateFindings: findings is not an array');
    return [];
  }

  const valid = [];
  for (const f of findings) {
    if (!f || typeof f !== 'object') {
      console.warn('validateFindings: skipping non-object finding');
      continue;
    }
    if (f.type !== 'standards-gap') continue;
    if (!f.tool || typeof f.tool !== 'string') {
      console.warn(`validateFindings: skipping finding with missing/invalid tool`);
      continue;
    }
    if (!Array.isArray(f.nonCompliant)) {
      console.warn(`validateFindings: skipping finding with missing nonCompliant array (tool=${f.tool})`);
      continue;
    }
    valid.push(f);
  }
  return valid;
}

// The ADR-005 master switch for the apply lane only (#423: PROPOSE has its own
// `propose_live`). Fails closed toward REFUSING: only the boolean `true` lets
// apply run; absent, null, a number or any string refuses. The hand-rolled
// YAML parser passes a quoted `"false"` (and `no`, `False`) through as a string,
// which is truthy, so a truthiness test would read the halt switch as go. On
// refusal the log names the received TYPE, never the value, so a quoted
// `"true"` that now stops a scheduled run says why without echoing config.
export function applyEnabledGate(config, label) {
  const value = config?.limits?.apply_enabled;
  if (value === true) return true;
  const kind = value === null ? 'null' : typeof value;
  console.error(`${label}: config.limits.apply_enabled is not the boolean true (received ${kind}) — refusing to run`);
  return false;
}

// Coerce a configured cap to a positive integer, else the fallback — a
// non-numeric YAML typo, null, negative or zero can never silently defer every
// write, nor lift the cap. Pure function.
export function positiveCap(raw, fallback = 5) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// Cap (repo, tool) pairs per tool: each tool keeps at most its own cap, which is
// the `apply-cap` override for that tool when set, else the global default. Order
// is preserved so the kept pairs match the input ordering. Pure function.
export function capPerTool(pairs, applyCap, globalCap) {
  // A malformed per-tool entry falls back to the global cap, so a bad config
  // entry can never silently defer every PR for a tool.
  const globalEffective = positiveCap(globalCap);
  const kept = [];
  const countByTool = {};
  for (const p of pairs) {
    const cap = positiveCap(applyCap?.[p.tool], globalEffective);
    const used = countByTool[p.tool] || 0;
    if (used < cap) {
      kept.push(p);
      countByTool[p.tool] = used + 1;
    }
  }
  return kept;
}

// A finding class is promoted onto the scheduled path when its `apply-schedule`
// value is boolean true. The hand-rolled YAML parser yields a real boolean for an
// unquoted `true`, but tolerate a quoted `'true'` string too — `capPerTool`
// already coerces stringy config values, so a quoting slip should not silently
// fail to promote a class (it errs strict, never loose). Pure function.
export function isScheduleAllowed(scheduleAllow, tool) {
  const v = scheduleAllow?.[tool];
  return v === true || v === 'true';
}

export async function applyGovernanceFindings(gh, owner, findings, config, options = {}) {
  const { dryRun, maxPerRun = 5, tools, scheduled } = options;

  // Require approval gate
  if (!applyEnabledGate(config, 'apply')) {
    return { status: 'refused', reason: 'apply_enabled not set' };
  }

  // Build (repo, tool) pairs from validated findings.
  // The remediation.executor hint (ADR-007) is the authoritative actionability
  // signal: only `template` findings are opened as templated PRs here. A finding
  // with no remediation (a pre-contract snapshot) falls back to the prior
  // TEMPLATES-only behaviour, so this never regresses older data; an explicit
  // `agent`/`manual` executor is excluded even if its tool has a template.
  const validated = validateFindings(findings);
  const actionable = validated.filter(
    f => TEMPLATES[f.tool] && (f.remediation?.executor ?? 'template') === 'template'
  );

  // Stage 4 (ADR-007): the scheduled, no-human-at-dispatch path is default-closed.
  // A finding class runs on it only when explicitly promoted via an
  // `apply-schedule: { <tool>: true }` config entry. This is the per-finding-class
  // relaxation of ADR-005 gate 1 (workflow_dispatch-only) — opt-in and reversible.
  // Manual dispatch (`scheduled` falsy) is byte-identical to before: the full
  // actionable set, ignoring `apply-schedule` entirely.
  const scheduleAllow = config?.['apply-schedule'] || {};
  const scheduleGated = scheduled
    ? actionable.filter(f => isScheduleAllowed(scheduleAllow, f.tool))
    : actionable;
  if (scheduled) {
    const excluded = actionable.length - scheduleGated.length;
    if (excluded > 0) {
      console.log(`apply [scheduled]: ${excluded} actionable finding(s) excluded — tool not on the apply-schedule allow-list`);
    }
  }

  const filtered = tools ? scheduleGated.filter(f => tools.includes(f.tool)) : scheduleGated;
  const pairs = [];
  for (const f of filtered) {
    for (const repo of f.nonCompliant) {
      if (!REPO_NAME_PATTERN.test(repo)) {
        console.warn(`apply: skipping repo with invalid name: ${repo}`);
        continue;
      }
      pairs.push({ repo, tool: f.tool, ecosystem: f.repoEcosystems?.[repo] || null });
    }
  }

  // Per-tool cap (ADR-007 stage 3): each tool's blast radius is bounded
  // independently. A tool's cap is its `apply-cap` config override if present,
  // else the global maxPerRun — so an unlisted tool can never exceed the global
  // default without an explicit, reviewed config entry. This replaces the single
  // global slice; every other ADR-005 gate is unchanged.
  const applyCap = config?.['apply-cap'] || {};

  // Dry-run fail-closed: only literal false disables dry-run.
  //
  // Deliberately returns BEFORE the screen below, because dry-run makes no API
  // calls at all — a property three tests pin, and the cheapest possible way to
  // verify that an ADR-005 gate is inert. The cost is that this preview cannot
  // see which pairs the screen will drop, so it is an upper bound rather than a
  // forecast; the caveat below says so instead of letting the count imply
  // certainty. Making dry-run read (a preview that consults the same evidence
  // as the live run) is a defensible change, but it changes what a governance
  // gate guarantees and belongs in its own reviewed PR, not bundled here.
  if (dryRun !== false) {
    const preview = capPerTool(pairs, applyCap, maxPerRun);
    const previewDeferred = pairs.length - preview.length;
    console.log(`apply [DRY RUN]: up to ${preview.length} (repo, tool) pairs are candidates`);
    for (const p of preview) {
      console.log(`  - ${owner}/${p.repo}: ${p.tool}`);
    }
    if (previewDeferred > 0) {
      console.log(`  ... ${previewDeferred} more deferred to next run (per-tool cap)`);
    }
    console.log('  note: a live run additionally skips pairs with an open PR, a decline inside the '
      + `${APPLY_DECLINE_COOLDOWN_DAYS}d cooldown, a governance-declined close, the file already there, or an unreadable `
      + 'answer — so it may open fewer than this.');
    return { status: 'dry-run', pairs: preview };
  }

  // Screen BEFORE capping. A pair that cannot produce a PR — already open,
  // declined, file already there, something unreadable — must not hold a cap slot, or the
  // repos queued behind it get nothing for the whole cooldown while the summary
  // reports a tidy "0 created, N skipped".
  const screenResults = [];
  const eligible = [];
  for (let i = 0; i < pairs.length; i += SCREEN_BATCH_SIZE) {
    const batch = pairs.slice(i, i + SCREEN_BATCH_SIZE);
    const verdicts = await Promise.all(
      batch.map(p => screenApplyTarget(gh, owner, p.repo, p.tool).catch(err => {
        // Same fail-closed posture as the guard itself.
        console.error(`apply: screen error on ${p.repo}/${p.tool}: ${err.message}`);
        return { eligible: false, status: 'error', reason: 'PR history unreadable' };
      }))
    );
    batch.forEach((p, j) => {
      const v = verdicts[j];
      if (v.eligible) eligible.push(p);
      else screenResults.push({ repo: p.repo, tool: p.tool, status: v.status, reason: v.reason });
    });
  }

  const capped = capPerTool(eligible, applyCap, maxPerRun);
  const deferred = eligible.length - capped.length;

  if (deferred > 0) {
    console.log(`apply: per-tool cap deferred ${deferred} (repo, tool) pair(s) to next run`);
  }

  // Screening verdicts are part of the run's results, not a silent filter.
  const results = [...screenResults];
  const BATCH_SIZE = 3;

  for (let i = 0; i < capped.length; i += BATCH_SIZE) {
    const batch = capped.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(pair => applyToRepo(gh, owner, pair.repo, pair.tool, pair.ecosystem).catch(err => {
        console.error(`apply: error on ${pair.repo}/${pair.tool}: ${err.message}`);
        return { repo: pair.repo, tool: pair.tool, status: 'error', error: err.message };
      }))
    );
    results.push(...batchResults);
  }

  const created = results.filter(r => r.status === 'created').length;
  const skipped = results.filter(r => r.status === 'skipped').length;
  const errors = results.filter(r => r.status === 'error').length;
  // Counted by itself because the summary is what the run notice prints, and
  // this skip recurs until the owner or the finding changes.
  const fileExists = results.filter(r => r.reason === 'file already exists').length;
  console.log(`apply: done — ${created} PRs created, ${skipped} skipped (${fileExists} file already exists), ${errors} errors`);

  return { status: 'completed', results, summary: { created, skipped, errors, fileExists } };
}

async function applyToRepo(gh, owner, repo, tool, ecosystem) {
  const branchName = `repo-butler/apply-${tool}`;

  const repoMeta = await gh.request(`/repos/${owner}/${repo}`);
  const defaultBranch = repoMeta.default_branch || 'main';

  // Live root listing so the dependabot template only emits a package-ecosystem
  // entry whose manifest actually exists (and resolves Java's maven-vs-gradle).
  // This class is auto-merge eligible (apply-automerge), so a guessed manager
  // could land unattended; gate on evidence at apply time, mirroring the
  // ADR-009 live pre-write check. On failure the template falls back to the
  // ecosystem's unambiguous default.
  let rootFiles = null;
  if (tool === 'dependabot-actions') {
    try {
      const listing = await gh.request(`/repos/${owner}/${repo}/contents/`);
      if (Array.isArray(listing)) rootFiles = listing.map(f => f.name);
    } catch (err) {
      // The Contents API 404s on an empty repo root: that is a real "no
      // manifests exist" answer, so gate every manager out rather than
      // falling back to an ecosystem default. Other errors leave null.
      if (err.status === 404) rootFiles = [];
    }
  }

  const template = generateTemplate(tool, ecosystem, owner, rootFiles);
  if (!template) {
    return { repo, tool, status: 'skipped', reason: 'no template' };
  }

  const ref = await gh.request(`/repos/${owner}/${repo}/git/ref/heads/${defaultBranch}`);

  try {
    await gh.request(`/repos/${owner}/${repo}/git/refs`, {
      method: 'POST',
      body: { ref: `refs/heads/${branchName}`, sha: ref.object.sha },
    });
  } catch (err) {
    // 422 means the ref already exists — update it; rethrow anything else
    if (err.status !== 422) throw err;
    await gh.request(`/repos/${owner}/${repo}/git/refs/heads/${branchName}`, {
      method: 'PATCH',
      body: { sha: ref.object.sha, force: true },
    });
  }

  await gh.request(`/repos/${owner}/${repo}/contents/${template.path}`, {
    method: 'PUT',
    body: {
      message: `chore: add ${tool} configuration`,
      content: Buffer.from(template.content).toString('base64'),
      branch: branchName,
    },
  });

  // Open PR (labels must be added separately — the pulls API ignores them)
  const pr = await gh.request(`/repos/${owner}/${repo}/pulls`, {
    method: 'POST',
    body: {
      title: `chore: add ${tool} configuration`,
      head: branchName,
      base: defaultBranch,
      body: `## Governance: add ${tool}\n\nThis repo was identified as missing ${tool} configuration by the portfolio governance scan.\n\nThis PR adds the standard template. Review and merge when ready.${TOOL_PR_NOTES[tool] ? '\n\n> ' + TOOL_PR_NOTES[tool] : ''}\n\n---\n*${APPLY_PR_MARKER}(https://github.com/IsmaelMartinez/repo-butler)*`,
    },
  });

  // Add label via the issues endpoint (PRs are issues for labelling purposes)
  try {
    await gh.request(`/repos/${owner}/${repo}/issues/${pr.number}/labels`, {
      method: 'POST',
      body: { labels: ['governance-apply'] },
    });
  } catch {
    // Non-fatal: PR is open, label is cosmetic
  }

  console.log(`apply: ${owner}/${repo} — PR created: ${pr.html_url}`);
  return { repo, tool, status: 'created', pr: pr.html_url };
}

// --- Stale Dependabot PR nudge ----------------------------------------------
// A new cross-repo write action that rides the same five ADR-005 gates as the
// templated-PR path above (workflow_dispatch-only, dry-run fail-closed,
// apply_enabled, per-run cap, repo-name validation + dedup). It is a new
// action *type* behind the existing gate stack, not a relaxation of the trust
// model, so no ADR amendment is needed — only relaxing a gate would.
//
// For each `dependabot-stale` finding it nudges the single oldest stale PR per
// repo with one `@dependabot rebase` comment — a sequential canary (one PR per
// repo per run, most-stale first) per the maintainer's "rebase one at a time"
// preference. Rebasing refreshes the PR onto the latest base and re-runs CI,
// surfacing whether the dependency update is actually mergeable. No branch or
// file is written: the specialist tool (Dependabot) executes, the butler only
// orchestrates.
const NUDGE_BODY = '@dependabot rebase';
const NUDGE_DEDUP_DAYS = 7;

// From dependabot-stale findings, pick the single oldest stale PR per repo,
// validate the repo name, sort most-stale first, and cap. Pure function.
export function selectNudgeTargets(findings, maxPerRun = 5) {
  const cap = positiveCap(maxPerRun);
  const targets = [];
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || f.type !== 'dependabot-stale') continue;
    if (!f.repo || !REPO_NAME_PATTERN.test(f.repo)) {
      if (f.repo) console.warn(`nudge: skipping repo with invalid name: ${f.repo}`);
      continue;
    }
    if (!Array.isArray(f.stalePRs)) continue;
    // Findings are read from the persisted data branch, so guard against a
    // malformed entry (null, missing/non-numeric age, non-integer number)
    // before the reduce/sort — a bad element would otherwise throw or corrupt
    // the most-stale ordering with NaN comparisons.
    const validPRs = f.stalePRs.filter(
      pr => pr && Number.isInteger(pr.number) && typeof pr.age === 'number',
    );
    if (validPRs.length === 0) continue;
    const oldest = validPRs.reduce((a, b) => (b.age > a.age ? b : a));
    targets.push({ repo: f.repo, number: oldest.number, title: oldest.title, age: oldest.age });
  }
  targets.sort((a, b) => b.age - a.age);
  return targets.slice(0, cap);
}

// True if the PR already carries an `@dependabot rebase` comment newer than the
// dedup window, so consecutive dispatches do not double-comment. Fails open
// (returns false) if comments cannot be read — better to risk one duplicate
// nudge than to silently never nudge.
async function alreadyNudged(gh, owner, repo, number) {
  let comments;
  try {
    comments = await gh.paginate(`/repos/${owner}/${repo}/issues/${number}/comments`, {
      params: { per_page: 100 },
      max: 100,
    });
  } catch {
    return false;
  }
  const cutoff = Date.now() - NUDGE_DEDUP_DAYS * 86400000;
  return Array.isArray(comments) && comments.some(
    c => c?.body?.trim() === NUDGE_BODY && c?.created_at && new Date(c.created_at).getTime() >= cutoff,
  );
}

// Concurrency for the read-only pre-cap screen. Higher than the write batch
// (3) because these are cheap list calls with no side effects, but still
// bounded so a large portfolio cannot burst the secondary rate limit.
const SCREEN_BATCH_SIZE = 5;

// Resolve the PR's head branch, read its recent CI history and report whether the
// PR is deterministically failing. Fails OPEN (nudges) whenever the evidence is
// missing — unreadable PR, no head branch, or no CI signal at all. The guard
// exists to suppress a provably-useless comment; absent proof it must not
// suppress the nudge, or one 403 would quietly disable the whole feature. The
// polarity matches alreadyNudged() above and is the reverse of the auto-merge
// path's fail-closed prCiGreen, which authorises an irreversible write.
//
// `rebased` distinguishes the two shapes of proof so the operator can tell them
// apart in the log: several distinct head SHAs means a rebase was already tried
// and failed identically (strong), one constant SHA means the same commit was
// merely re-run (weaker, but still deterministic).
async function deterministicFailure(gh, owner, repo, number) {
  let branch;
  try {
    const pr = await gh.request(`/repos/${owner}/${repo}/pulls/${number}`);
    branch = pr?.head?.ref;
  } catch (err) {
    console.log(`nudge: cannot read ${owner}/${repo}#${number} head branch (${err.message.slice(0, 80)}) — nudging anyway`);
    return { deterministic: false, rebased: false, failing: [] };
  }
  if (!branch) return { deterministic: false, rebased: false, failing: [] };
  const history = await gh.prCiHistory(owner, repo, branch, { attempts: DETERMINISTIC_ATTEMPTS });
  const deterministic = isDeterministicFailure(history);
  const shas = new Set(history.slice(0, DETERMINISTIC_ATTEMPTS).map(a => a?.sha));
  return {
    deterministic,
    rebased: deterministic && shas.size > 1,
    failing: history[0]?.failing || [],
  };
}

export async function nudgeStaleDependabotPRs(gh, owner, findings, config, options = {}) {
  const { dryRun, maxPerRun = 5, scheduled } = options;

  // Gate 3: apply_enabled master switch.
  if (!applyEnabledGate(config, 'nudge')) {
    return { status: 'refused', reason: 'apply_enabled not set' };
  }

  // Stage 4 (ADR-007): the nudge is a finding-class action like a templated PR,
  // so the same default-closed rule applies on the no-human scheduled path. It
  // runs on a scheduled dispatch only when promoted via
  // `apply-schedule: { dependabot-rebase: true }`. Manual dispatch is unaffected.
  if (scheduled && !isScheduleAllowed(config?.['apply-schedule'], 'dependabot-rebase')) {
    console.log('nudge [scheduled]: dependabot-rebase not on the apply-schedule allow-list — skipping');
    return { status: 'skipped-unscheduled', targets: [] };
  }

  // Gate 5 (repo-name validation) + gate 4 (per-run cap) applied here.
  const targets = selectNudgeTargets(findings, maxPerRun);

  // Gate 2: dry-run fail-closed — only literal false acts.
  if (dryRun !== false) {
    console.log(`nudge [DRY RUN]: would rebase ${targets.length} stale Dependabot PR(s)`);
    for (const t of targets) {
      console.log(`  - ${owner}/${t.repo}#${t.number} (${t.age}d): ${t.title}`);
    }
    return { status: 'dry-run', targets };
  }

  // Sequential canary: one PR at a time, never a parallel fan-out.
  const results = [];
  for (const t of targets) {
    try {
      if (await alreadyNudged(gh, owner, t.repo, t.number)) {
        console.log(`nudge: ${owner}/${t.repo}#${t.number} already nudged recently, skipping`);
        results.push({ repo: t.repo, number: t.number, status: 'skipped', reason: 'recent nudge' });
        continue;
      }
      // Deterministic-failure guard: checked after the cheaper dedup so an
      // already-nudged PR costs no extra API calls.
      const { deterministic, rebased, failing } = await deterministicFailure(gh, owner, t.repo, t.number);
      if (deterministic) {
        const evidence = rebased
          ? 'across distinct head SHAs — a rebase has already been tried and changed nothing'
          : 'on an unchanged head';
        console.log(`nudge: ${owner}/${t.repo}#${t.number} failed the last ${DETERMINISTIC_ATTEMPTS} CI attempts identically ${evidence} (${failing.join(', ')}) — a rebase cannot fix it; escalating instead of nudging`);
        results.push({
          repo: t.repo,
          number: t.number,
          status: 'escalated',
          reason: 'deterministic CI failure',
          rebased,
          failing,
        });
        continue;
      }
      await gh.request(`/repos/${owner}/${t.repo}/issues/${t.number}/comments`, {
        method: 'POST',
        body: { body: NUDGE_BODY },
      });
      console.log(`nudge: ${owner}/${t.repo}#${t.number} — rebase requested`);
      results.push({ repo: t.repo, number: t.number, status: 'nudged' });
    } catch (err) {
      console.error(`nudge: error on ${t.repo}#${t.number}: ${err.message}`);
      results.push({ repo: t.repo, number: t.number, status: 'error', error: err.message });
    }
  }

  const nudged = results.filter(r => r.status === 'nudged').length;
  const skipped = results.filter(r => r.status === 'skipped').length;
  const escalated = results.filter(r => r.status === 'escalated').length;
  const errors = results.filter(r => r.status === 'error').length;
  console.log(`nudge: done — ${nudged} rebased, ${skipped} skipped, ${escalated} escalated (deterministic failure), ${errors} errors`);
  return { status: 'completed', results, summary: { nudged, skipped, escalated, errors } };
}

// --- Copilot code review enablement (settings write, ADR-009) ----------------
// A PR-less settings write: enabling GitHub Copilot automatic code review is a
// `copilot_code_review` rule inside a repository ruleset, not a committed file,
// so it cannot ride the templated-PR path. This is a new action *type* behind the
// same five ADR-005 gates (apply_enabled, dry-run fail-closed, per-run cap,
// repo-name validation, workflow_dispatch-only) plus the three ADR-009 gates:
// additive/idempotent (one distinctively named ruleset, skip-if-already-enabled
// checked LIVE at apply time), scope-minimised (only the Copilot rule on the
// default branch — never blocks merges or restricts access), and a name-guarded
// revert path (removeCopilotReviewRuleset). Going live additionally requires the
// GitHub App to carry `administration: write` (broader than the PR path's token);
// until then the live write 403s and only the dry-run preview runs. See ADR-009.

export const COPILOT_RULESET_NAME = 'repo-butler/copilot-code-review';

// The most repos one settings-write run will read live while looking for up to
// its cap of repos to write. The read comes first and the cap counts writes, so
// repos that already have the setting cannot hold the cap from those behind them.
const MAX_SETTINGS_READS = 100;

// The exact ruleset payload — additive, scope-minimised to the default branch,
// carrying only the copilot_code_review rule. Pure. `~DEFAULT_BRANCH` is a
// GitHub-defined token (not a literal branch name) that targets each repo's own
// default branch, so the same payload is correct across the portfolio.
export function buildCopilotReviewRuleset() {
  return {
    name: COPILOT_RULESET_NAME,
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    rules: [
      { type: 'copilot_code_review', parameters: { review_on_push: true, review_draft_pull_requests: false } },
    ],
  };
}

// From code-review-bot standards-gap findings, collect the non-compliant repos,
// validate names (gate 5), dedup, and cap. Pure function.
export function selectCopilotReviewTargets(findings, maxPerRun = 5) {
  const cap = positiveCap(maxPerRun);
  const repos = [];
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || f.type !== 'standards-gap' || f.tool !== 'code-review-bot') continue;
    if (!Array.isArray(f.nonCompliant)) continue;
    for (const repo of f.nonCompliant) {
      if (!REPO_NAME_PATTERN.test(repo)) {
        console.warn(`copilot-review: skipping repo with invalid name: ${repo}`);
        continue;
      }
      if (!repos.includes(repo)) repos.push(repo);
    }
  }
  return repos.slice(0, cap);
}

export async function applyCopilotReviewRulesets(gh, owner, findings, config, options = {}) {
  const { dryRun, maxPerRun = 5, scheduled } = options;

  // Gate 3: apply_enabled master switch.
  if (!applyEnabledGate(config, 'copilot-review')) {
    return { status: 'refused', reason: 'apply_enabled not set' };
  }

  // Stage 4 (ADR-007) / ADR-009: the no-human scheduled path acts only when
  // code-review-bot is on the apply-schedule allow-list (default-closed; promoted
  // 2026-07-13 — see the ADR-009 "Scheduled promotion" note). Manual dispatch is
  // unaffected.
  if (scheduled && !isScheduleAllowed(config?.['apply-schedule'], 'code-review-bot')) {
    console.log('copilot-review [scheduled]: code-review-bot not on the apply-schedule allow-list — skipping');
    return { status: 'skipped-unscheduled', targets: [] };
  }

  // Gate 5 (repo-name validation). Gate 4 (per-run cap) counts the writes below.
  const candidates = selectCopilotReviewTargets(findings, MAX_SETTINGS_READS);
  const cap = positiveCap(maxPerRun);
  const ruleset = buildCopilotReviewRuleset();

  const live = dryRun === false; // Gate 2: dry-run fail-closed — only literal false writes.

  // Sequential canary, one repo at a time — a new write type, so no parallel fan-out.
  // The live read runs in BOTH dry-run and live, so the preview names the repos a
  // live run would write to.
  const results = [];
  let writes = 0; // in a dry run, the repos a live run would write to
  for (const repo of candidates) {
    if (writes >= cap) break;
    try {
      // Idempotency guard, LIVE at apply time (not the stale OBSERVE snapshot):
      // skip if an active Copilot-review ruleset already exists, so re-runs and
      // hand-enabled repos never get a duplicate.
      // Tri-state, and the null case must FAIL CLOSED. `null` is falsy, so a
      // bare truthiness test would treat "could not determine" as "not
      // enabled" and POST a ruleset — potentially a duplicate on a repo that
      // already has one, which is the exact outcome this guard exists to
      // prevent. Only an explicit `false` authorises the write. Same posture as
      // ADR-012's unreadable-state skip.
      const existing = await hasActiveCopilotReviewRuleset(gh, owner, repo);
      if (existing === null) {
        console.log(`copilot-review: ${owner}/${repo} ruleset state unreadable, skipping (fail-closed)`);
        results.push({ repo, status: 'skipped', reason: 'ruleset state unreadable' });
        continue;
      }
      if (existing) {
        console.log(`copilot-review: ${owner}/${repo} already has Copilot review, skipping`);
        results.push({ repo, status: 'skipped', reason: 'already enabled' });
        continue;
      }
      writes++; // a failed write still spends its slot
      if (!live) {
        results.push({ repo, status: 'would-create' });
        continue;
      }
      await gh.request(`/repos/${owner}/${repo}/rulesets`, { method: 'POST', body: ruleset });
      console.log(`copilot-review: ${owner}/${repo} — Copilot review ruleset created`);
      results.push({ repo, status: 'created' });
    } catch (err) {
      console.error(`copilot-review: error on ${repo}: ${err.message}`);
      results.push({ repo, status: 'error', error: err.message });
    }
  }

  const created = results.filter(r => r.status === 'created').length;
  const skipped = results.filter(r => r.status === 'skipped').length;
  const errors = results.filter(r => r.status === 'error').length;
  // `unreadable` is reported SEPARATELY, and the summary is what apply.yml
  // prints as its run notice. Before the fail-closed guard, an installation
  // that could not read /rulesets attempted the POST and surfaced the 403 as
  // errors:N. Now it skips — so without this count, a run where nothing could
  // be read is byte-identical in the notice to a run where every repo was
  // already enabled, and the operator reads success while the standard is
  // never applied and is re-skipped every week.
  const unreadable = results.filter(r => r.reason === 'ruleset state unreadable').length;
  if (unreadable > 0) {
    console.warn(`copilot-review: ${unreadable} repo(s) skipped because their ruleset state could not be read — this run wrote nothing for them and will repeat until the token can read /rulesets.`);
  }

  // Preview the exact payload: the audit record that stands in for a PR diff.
  if (!live) {
    const targets = results.filter(r => r.status === 'would-create').map(r => r.repo);
    console.log(`copilot-review [DRY RUN]: would create the "${COPILOT_RULESET_NAME}" ruleset on ${targets.length} repo(s), skipping ${skipped} (${unreadable} unreadable)`);
    for (const repo of targets) console.log(`  - ${owner}/${repo}`);
    console.log(`  payload: ${JSON.stringify(ruleset)}`);
    return { status: 'dry-run', targets, ruleset, results, summary: { created, skipped, errors, unreadable, wouldCreate: targets.length } };
  }

  console.log(`copilot-review: done — ${created} created, ${skipped} skipped (${unreadable} unreadable), ${errors} errors`);
  return { status: 'completed', results, summary: { created, skipped, errors, unreadable } };
}

// Find the butler's Copilot-review ruleset on a repo by its distinctive name.
// Returns the ruleset id, or null if genuinely ABSENT. Paginated.
//
// THROWS when the list cannot be read, rather than returning null. Collapsing
// "unreadable" into the same null as "absent" made the rollback path report
// `skipped: no butler ruleset` for a repo whose ruleset is still live — an
// operator running the ADR-009 reversal would read a clean skip and believe the
// ruleset was gone. removeCopilotReviewRuleset catches this and records a
// per-repo `error`, which is the honest answer: the rollback did not happen.
export async function findButlerCopilotRuleset(gh, owner, repo) {
  const rulesets = await gh.paginate(`/repos/${owner}/${repo}/rulesets`, { max: 200 });
  if (!Array.isArray(rulesets)) {
    throw new Error(`rulesets listing for ${owner}/${repo} was not an array`);
  }
  const match = rulesets.find(rs => rs?.name === COPILOT_RULESET_NAME);
  return match ? match.id : null;
}

// Reversibility affordance (ADR-009): delete the butler's Copilot-review ruleset
// on a repo. Name-guarded twice — by the find above and by re-asserting the name
// from the ruleset detail at the delete boundary — so it can NEVER remove a
// maintainer's hand-created ruleset (ADR-005: each layer assumes the previous may
// have failed).
export async function removeCopilotReviewRuleset(gh, owner, repo) {
  try {
    const id = await findButlerCopilotRuleset(gh, owner, repo);
    if (id == null) return { repo, status: 'skipped', reason: 'no butler ruleset' };
    const detail = await gh.request(`/repos/${owner}/${repo}/rulesets/${id}`);
    if (detail?.name !== COPILOT_RULESET_NAME) {
      return { repo, status: 'skipped', reason: 'name mismatch — refusing to delete' };
    }
    await gh.request(`/repos/${owner}/${repo}/rulesets/${id}`, { method: 'DELETE' });
    console.log(`copilot-review: ${owner}/${repo} — Copilot review ruleset removed`);
    return { repo, status: 'removed' };
  } catch (err) {
    // Return a structured per-repo error rather than throwing, so a bulk rollback
    // across repos isolates one failure and continues (mirrors the apply path).
    console.error(`copilot-review: error removing ruleset on ${repo}: ${err.message}`);
    return { repo, status: 'error', error: err.message };
  }
}

// --- Dependabot security updates enablement (settings write, ADR-012) --------
// A PR-less settings write like the Copilot ruleset (ADR-009), but it does NOT
// pass ADR-009's benign-worst-case test: enabling GitHub's automated security
// fixes delegates autonomous PR generation to GitHub (a burst outside the per-run
// cap), a bump can break CI, the boolean flag is un-name-guardable, and toggling
// it off does not revert already-opened PRs. So it rides the same gate stack AND
// is fenced tighter (ADR-012): manual-dispatch only and OFF the apply-schedule
// allow-list BY CONSTRUCTION (never allow-listable — unlike the Copilot class),
// auto-merge-ineligible by construction (no TEMPLATES entry, so isAutoMergeAllowed
// is always false), dry-run fail-closed, apply_enabled, per-run cap, repo-name
// validation, and a LIVE idempotency guard that skips a repo enabled OR paused.
// Acts on the `dependabot`-sourced `open-vulnerability` findings only.

// From open-vulnerability findings whose `sources` includes 'dependabot', collect
// the repos, validate names (gate 5), dedup, and cap. Pure function.
// Code-scanning / secret-scanning sources are excluded — enabling Dependabot
// security updates cannot fix those (they need a code change or a secret rotation),
// so only dependabot-sourced findings are actionable here.
export function selectDependabotSecurityTargets(findings, maxPerRun = 5) {
  const cap = positiveCap(maxPerRun);
  const repos = [];
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || f.type !== 'open-vulnerability') continue;
    if (!Array.isArray(f.sources) || !f.sources.includes('dependabot')) continue;
    if (!f.repo || !REPO_NAME_PATTERN.test(f.repo)) {
      if (f.repo) console.warn(`dependabot-security: skipping repo with invalid name: ${f.repo}`);
      continue;
    }
    if (!repos.includes(f.repo)) repos.push(f.repo);
  }
  return repos.slice(0, cap);
}

export async function applyDependabotSecurityUpdates(gh, owner, findings, config, options = {}) {
  const { dryRun, maxPerRun = 5, scheduled } = options;

  // Gate 3: apply_enabled master switch.
  if (!applyEnabledGate(config, 'dependabot-security')) {
    return { status: 'refused', reason: 'apply_enabled not set' };
  }

  // ADR-012 fence: this class delegates autonomous PR generation to GitHub, so it
  // must NEVER run on the no-human scheduled path. Unlike the ADR-009 Copilot
  // class it is not allow-listable — the `apply-schedule` config is ignored here
  // entirely; a scheduled dispatch ALWAYS skips by construction.
  if (scheduled) {
    console.log('dependabot-security [scheduled]: fenced off the no-human path by construction (ADR-012) — skipping');
    return { status: 'skipped-unscheduled', targets: [] };
  }

  // Gate 5 (repo-name validation). Gate 4 (per-run cap) counts the writes below.
  const candidates = selectDependabotSecurityTargets(findings, MAX_SETTINGS_READS);
  const cap = positiveCap(maxPerRun);
  const live = dryRun === false; // Gate 2: dry-run fail-closed — only literal false writes.

  // Snapshot annotation (ADR-012 Phase 3): the finding now carries autofixEnabled,
  // the state governance read at OBSERVE time. We still trust the LIVE read below
  // for the actual write decision (the snapshot can be up to 6h stale), but we note
  // when the two disagree so the dry-run preview flags a stale snapshot rather than
  // silently diverging from the finding the operator is looking at.
  const snapshotAutofix = {};
  for (const f of Array.isArray(findings) ? findings : []) {
    if (f?.type === 'open-vulnerability' && Array.isArray(f.sources) && f.sources.includes('dependabot') && f.repo) {
      snapshotAutofix[f.repo] = f.autofixEnabled ?? null;
    }
  }

  // Sequential canary, one repo at a time — a settings write, so no parallel fan-out.
  // The LIVE idempotency read runs in BOTH dry-run and live so the dry-run preview is
  // an accurate audit record (it stands in for the absent PR diff): it lists the repos
  // that would actually be enabled and reports which are skipped. Reads are inert — a
  // dry-run performs GETs but never a PUT.
  const results = [];
  let writes = 0; // in a dry run, the repos a live run would write to
  for (const repo of candidates) {
    if (writes >= cap) break;
    try {
      // Idempotency + human-intent guard, LIVE at apply time (not the stale OBSERVE
      // snapshot): skip if the feature is already enabled OR paused. Skipping on
      // paused is the ADR-012 answer to the un-name-guardable flag — a paused repo
      // is a deliberate human/GitHub state, and re-enabling would override it.
      const state = await getAutomatedSecurityFixesState(gh, owner, repo);
      // Fail closed on an unreadable state (null = no scope, transient error, or
      // feature unavailable): we cannot confirm the repo is not already enabled or
      // deliberately paused, and the flag is un-name-guardable, so never write
      // blind — skip rather than risk overriding a paused decision (ADR-012).
      if (state === null) {
        console.log(`dependabot-security: ${owner}/${repo} state unreadable, skipping (fail-closed)`);
        results.push({ repo, status: 'skipped', reason: 'state unreadable' });
        continue;
      }
      // Stale-snapshot detection: the finding's autofixEnabled annotation (OBSERVE
      // snapshot) said ON, but the live read says OFF/paused. Note it so the preview
      // and audit log show the divergence; the LIVE read always wins the decision.
      const liveActive = state.enabled === true && state.paused !== true;
      const snapshotStale = snapshotAutofix[repo] === true && !liveActive;
      if (snapshotStale) {
        console.log(`dependabot-security: ${owner}/${repo} — stale snapshot: finding said autofix ON, live read says ${state.paused ? 'paused' : 'OFF'} (trusting live read)`);
      }
      if (state.enabled || state.paused) {
        console.log(`dependabot-security: ${owner}/${repo} already ${state.paused ? 'paused' : 'enabled'}, skipping`);
        results.push({ repo, status: 'skipped', reason: state.paused ? 'paused' : 'already enabled', ...(snapshotStale ? { snapshotStale: true } : {}) });
        continue;
      }
      writes++; // a failed write still spends its slot
      if (!live) {
        results.push({ repo, status: 'would-enable', ...(snapshotStale ? { snapshotStale: true } : {}) });
        continue;
      }
      // vulnerability-alerts is the prerequisite for automated-security-fixes:
      // enable it first (idempotent), then enable the fixes. Both are 204 writes.
      await gh.request(`/repos/${owner}/${repo}/vulnerability-alerts`, { method: 'PUT' });
      await gh.request(`/repos/${owner}/${repo}/automated-security-fixes`, { method: 'PUT' });
      console.log(`dependabot-security: ${owner}/${repo} — Dependabot security updates enabled`);
      results.push({ repo, status: 'enabled' });
    } catch (err) {
      console.error(`dependabot-security: error on ${repo}: ${err.message}`);
      results.push({ repo, status: 'error', error: err.message });
    }
  }

  const skipped = results.filter(r => r.status === 'skipped').length;
  const errors = results.filter(r => r.status === 'error').length;

  if (!live) {
    const wouldEnable = results.filter(r => r.status === 'would-enable').map(r => r.repo);
    console.log(`dependabot-security [DRY RUN]: would enable ${wouldEnable.length} repo(s), skipping ${skipped} (already enabled, paused, or state unreadable)`);
    for (const repo of wouldEnable) console.log(`  - ${owner}/${repo}`);
    // `wouldEnable` drops the repos filtered out by the live idempotency guard
    // (already enabled/paused, or state unreadable), so the returned `targets`
    // reflect exactly what a live run would write.
    return {
      status: 'dry-run',
      targets: wouldEnable,
      results,
      summary: { enabled: 0, skipped, errors, wouldEnable: wouldEnable.length },
    };
  }

  const enabled = results.filter(r => r.status === 'enabled').length;
  console.log(`dependabot-security: done — ${enabled} enabled, ${skipped} skipped, ${errors} errors`);
  return { status: 'completed', results, summary: { enabled, skipped, errors } };
}

// Reversibility affordance (ADR-012): disable Dependabot automated security fixes
// on a repo via DELETE. Partial by design — it reverts the setting, NOT any PR
// GitHub already opened while it was on, and it deliberately leaves
// vulnerability-alerts enabled (read-only surfacing is never harmful). Returns a
// structured per-repo result rather than throwing, so a bulk rollback isolates one
// failure and continues (mirrors removeCopilotReviewRuleset).
export async function removeDependabotSecurityUpdates(gh, owner, repo) {
  try {
    await gh.request(`/repos/${owner}/${repo}/automated-security-fixes`, { method: 'DELETE' });
    console.log(`dependabot-security: ${owner}/${repo} — automated security fixes disabled`);
    return { repo, status: 'removed' };
  } catch (err) {
    console.error(`dependabot-security: error disabling on ${repo}: ${err.message}`);
    return { repo, status: 'error', error: err.message };
  }
}

// Operator entry point for the reversibility affordance (ADR-012). Disables
// Dependabot automated security fixes across the same dependabot-sourced
// open-vulnerability targets the enable path acts on, behind the SAME fences —
// so `tools=dependabot-security-off` is the mirror of `tools=dependabot-security`.
// One difference: it reads no state, so its cap takes the first repos listed. The
// enable path can write past those, and undoing that needs a higher cap.
// It rides the identical gate stack (ADR-012):
//   • apply_enabled master switch (Gate 3),
//   • dry-run fail-closed — only literal `false` performs the DELETE (Gate 2),
//   • manual-dispatch only / OFF the apply-schedule path BY CONSTRUCTION — a
//     scheduled run ALWAYS skips (never allow-listable, exactly like the enable
//     class), so autonomous runs can never toggle an ADR-012 setting,
//   • per-run cap + repo-name validation via selectDependabotSecurityTargets
//     (Gates 4 & 5).
// Reversal is PARTIAL by design: DELETE reverts the *setting* only — it does NOT
// close any bump PR GitHub already opened while autofix was on, and it leaves
// vulnerability-alerts enabled (read-only surfacing is never harmful). Per-repo
// errors are isolated (removeDependabotSecurityUpdates returns a structured result
// rather than throwing), so a bulk rollback continues past one failure.
export async function disableDependabotSecurityUpdates(gh, owner, findings, config, options = {}) {
  const { dryRun, maxPerRun = 5, scheduled } = options;

  // Gate 3: apply_enabled master switch.
  if (!applyEnabledGate(config, 'dependabot-security-off')) {
    return { status: 'refused', reason: 'apply_enabled not set' };
  }

  // ADR-012 fence: reversal of an ADR-012 write inherits the same manual-only
  // fence as the enable path — a scheduled (no-human) run must NEVER toggle this
  // setting in either direction. Skips by construction; not allow-listable.
  if (scheduled) {
    console.log('dependabot-security-off [scheduled]: fenced off the no-human path by construction (ADR-012) — skipping');
    return { status: 'skipped-unscheduled', targets: [] };
  }

  // Gate 5 (repo-name validation) + gate 4 (per-run cap) — same target selection
  // as the enable path, capped before any read.
  const targets = selectDependabotSecurityTargets(findings, maxPerRun);
  const live = dryRun === false; // Gate 2: dry-run fail-closed — only literal false writes.

  if (!live) {
    console.log(`dependabot-security-off [DRY RUN]: would disable automated security fixes on ${targets.length} repo(s)`);
    for (const repo of targets) console.log(`  - ${owner}/${repo}`);
    return {
      status: 'dry-run',
      targets,
      results: targets.map(repo => ({ repo, status: 'would-remove' })),
      summary: { removed: 0, errors: 0, wouldRemove: targets.length },
    };
  }

  // Sequential, one repo at a time — a settings write, so no parallel fan-out.
  const results = [];
  for (const repo of targets) {
    results.push(await removeDependabotSecurityUpdates(gh, owner, repo));
  }

  const removed = results.filter(r => r.status === 'removed').length;
  const errors = results.filter(r => r.status === 'error').length;
  console.log(`dependabot-security-off: done — ${removed} disabled, ${errors} errors`);
  return { status: 'completed', results, summary: { removed, errors } };
}

// --- Selective auto-merge (ADR-007 stage 5) ----------------------------------
// The ONE deliberately-sanctioned autonomous merge in the project: the butler
// squash-merges its OWN templated governance-apply PRs — never human-authored
// PRs, never globally. (Distinct from the maintainer's standing "never merge
// autonomously" rule, which governs the assistant's handling of the maintainer's
// own PRs and is untouched.) It is opt-in per class via the `apply-automerge`
// allow-list (default empty), bounded to the deterministic template tools, and
// fires only when required CI is green. Merge happens in a RECONCILE pass on a
// later run, not at PR-open time: a freshly-opened apply PR has no CI result yet,
// so this finds already-open apply PRs whose CI has since gone green and
// squash-merges them (single clean revert commit). The merge SHA is recorded for
// audit/rollback.
//
// Gate model (ADR-005 + ADR-007 stage 5): apply_enabled=true is the master
// operating switch the whole apply system needs (false makes every apply action
// refuse, auto-merge included — so false is the system-wide kill switch). The
// auto-merge-specific kill switches are emptying the `apply-automerge` allow-list
// and disabling the scheduled workflow. (The key was `require_approval` until
// #423 split it from PROPOSE's `propose_live`; ADR-007's stage-5 wording framed
// that key's true as the kill switch, which is backwards — see the ADR-005
// amendment.)

// A class is auto-merge eligible only when it is BOTH a deterministic template
// tool (a static-file generator in TEMPLATES) AND opt-in via apply-automerge.
// This excludes settings writes (code-review-bot), the nudge (dependabot-rebase),
// and every policy-drift / tier-uplift / agent / manual finding by construction.
// Tolerates a quoted 'true' like isScheduleAllowed. Pure function.
export function isAutoMergeAllowed(automergeAllow, tool) {
  const v = automergeAllow?.[tool];
  return (v === true || v === 'true') && Boolean(TEMPLATES[tool]);
}

// The login GitHub gives a GitHub App's bot user: `<app-slug>[bot]`. Returns
// null for anything that is not a well-formed slug, so a missing or odd value
// can only ever make the author guard below refuse.
export function appBotLogin(slug) {
  return typeof slug === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(slug) ? `${slug}[bot]` : null;
}

// True only when a PR's author is the App's own bot user. `type` is checked as
// well as the login: a person cannot register a login ending in `[bot]`, and
// GitHub sets `type` itself, so neither field can be chosen by whoever opened
// the PR.
export function isOpenedByApp(user, botLogin) {
  return typeof botLogin === 'string' && botLogin.length > 0
    && user?.type === 'Bot' && user?.login === botLogin;
}

// Whether an open apply PR changes exactly what the butler would generate for
// it: one added file, at the template's path, whose content at the PR head is
// byte-for-byte the template the butler generates for this repo right now.
// Anything else — a second file, a modified file, different content, or any
// read that fails — is not the butler's own PR as far as a merge is concerned.
// Returns { ok: true } or { ok: false, reason }. Never throws.
export async function verifyTemplateDiff(gh, owner, repo, tool, { number, headSha, baseRef, ecosystem = null } = {}) {
  try {
    // A second page would mean more than one file; ask for a few so an extra
    // file is seen rather than paged away.
    const files = await gh.paginate(`/repos/${owner}/${repo}/pulls/${number}/files`, { params: { per_page: 10 }, max: 10 });
    if (!Array.isArray(files) || files.length !== 1) {
      return { ok: false, reason: 'diff is not exactly one file' };
    }

    // Same root-listing evidence applyToRepo used to generate the template.
    let rootFiles = null;
    if (tool === 'dependabot-actions') {
      try {
        const listing = await gh.request(`/repos/${owner}/${repo}/contents/`, baseRef ? { params: { ref: baseRef } } : undefined);
        if (Array.isArray(listing)) rootFiles = listing.map(f => f.name);
      } catch (err) {
        if (err.status === 404) rootFiles = [];
      }
    }
    const template = generateTemplate(tool, ecosystem, owner, rootFiles);
    if (!template) return { ok: false, reason: 'no template for this tool' };

    const [file] = files;
    if (file?.filename !== template.path || file?.status !== 'added') {
      return { ok: false, reason: 'diff is not the added template file' };
    }

    const blob = await gh.request(`/repos/${owner}/${repo}/contents/${template.path}`, { params: { ref: headSha } });
    if (typeof blob?.content !== 'string' || blob.encoding !== 'base64') {
      return { ok: false, reason: 'template file content unreadable' };
    }
    const actual = Buffer.from(blob.content, 'base64').toString('utf8');
    if (actual !== template.content) {
      return { ok: false, reason: 'file content is not the generated template' };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'diff unreadable' };
  }
}

export async function autoMergeGovernancePRs(gh, owner, findings, config, options = {}) {
  const { dryRun, maxPerRun = 5, botLogin = null } = options;

  // Master operating gate / system-wide kill switch (see header). Refuse unless
  // apply_enabled is true, exactly like every other apply action.
  if (!applyEnabledGate(config, 'automerge')) {
    return { status: 'refused', reason: 'apply_enabled not set' };
  }

  const automergeAllow = config?.['apply-automerge'] || {};

  // Candidate (repo, tool) pairs from standards-gap findings whose tool is
  // auto-merge eligible (template ∩ allow-list) and whose executor is template.
  // A repo with an open apply PR is still listed nonCompliant until the PR merges
  // (observe detects the file on the default branch, which the PR has not yet
  // landed), so the nonCompliant lists are the correct candidate set.
  const validated = validateFindings(findings);
  const eligible = validated.filter(
    f => isAutoMergeAllowed(automergeAllow, f.tool)
      && (f.remediation?.executor ?? 'template') === 'template'
  );
  const candidates = [];
  for (const f of eligible) {
    for (const repo of f.nonCompliant) {
      if (!REPO_NAME_PATTERN.test(repo)) {
        console.warn(`automerge: skipping repo with invalid name: ${repo}`);
        continue;
      }
      candidates.push({ repo, tool: f.tool, ecosystem: f.repoEcosystems?.[repo] || null });
    }
  }

  // Same per-tool + global blast-radius cap as the open path (ADR-007 stage 3).
  const applyCap = config?.['apply-cap'] || {};
  const capped = capPerTool(candidates, applyCap, maxPerRun);

  if (capped.length === 0) {
    console.log('automerge: nothing eligible (empty apply-automerge allow-list or no candidate findings)');
    return { status: 'completed', results: [], summary: { merged: 0, skipped: 0, errors: 0 } };
  }

  // Without the App's bot login the author guard below cannot be evaluated, so
  // nothing may merge. Said once here rather than once per candidate. The
  // workflows pass it as INPUT_APP_SLUG, from the token step's `app-slug`.
  if (!botLogin) {
    console.warn('automerge: the App bot login is not known (INPUT_APP_SLUG unset or malformed); no PR author can be verified, so nothing will merge.');
  }

  const results = [];
  for (const { repo, tool, ecosystem } of capped) {
    try {
      const branchName = `repo-butler/apply-${tool}`;
      // No `.catch` swallow: a listing failure (rate limit, transient 5xx) must
      // surface as a per-candidate error, not be misread as "no open PR" — it is
      // routed to the catch below and reported, consistent with the other passes.
      const prs = await gh.paginate(`/repos/${owner}/${repo}/pulls`, {
        params: { state: 'open', head: `${owner}:${branchName}`, per_page: 10 },
        max: 10,
      });
      // Re-assert the head branch client-side, not just via the API `head:` filter:
      // this is a merge (write) path, so confirm the PR is actually on the butler's
      // `repo-butler/apply-<tool>` branch before merging, rather than trusting the
      // server-side filter to have returned only matching PRs.
      const pr = Array.isArray(prs) ? prs.find(p => p && p.number && p.head?.ref === branchName) : null;
      if (!pr) {
        results.push({ repo, tool, status: 'skipped', reason: 'no open apply PR' });
        continue;
      }

      // Fetch the PR detail (for the body marker + the mergeable flag). No `.catch`
      // swallow — a fetch failure surfaces as an error via the catch below.
      const detail = await gh.request(`/repos/${owner}/${repo}/pulls/${pr.number}`);
      // Identity guard: merge only the butler's OWN templated apply PR. The branch
      // name is forgeable by anyone with push access, so also require the PR body
      // to carry the butler's marker before this write path touches it.
      if (typeof detail?.body !== 'string' || !detail.body.includes(APPLY_PR_MARKER)) {
        results.push({ repo, tool, number: pr.number, status: 'skipped', reason: 'not a butler apply PR' });
        continue;
      }
      // The marker is plain text and the branch name is a string, so anyone with
      // push access to the target repo can produce both. The two checks below
      // cannot be produced that way. First, the PR was opened by the App's own
      // bot user, and from a branch of the target repo itself.
      if (!isOpenedByApp(detail.user, botLogin)) {
        results.push({ repo, tool, number: pr.number, status: 'skipped', reason: 'not opened by the butler app' });
        continue;
      }
      if (detail.head?.repo?.full_name !== `${owner}/${repo}`) {
        results.push({ repo, tool, number: pr.number, status: 'skipped', reason: 'head branch is not in the target repo' });
        continue;
      }

      // Preconditions: CI verifiably green AND GitHub reports the PR mergeable.
      // `mergeable` can be null while GitHub computes it — treated as not-ready
      // and skipped (not an error); it will be ready on a later reconcile pass.
      const headSha = pr.head?.sha;
      // Second, the head still carries exactly the generated template and
      // nothing else: a commit pushed onto the butler's branch after it opened
      // the PR must not ride the butler's merge. The content is read at
      // `headSha`, the same SHA the merge below is pinned to.
      if (!headSha || detail.head?.sha !== headSha) {
        results.push({ repo, tool, number: pr.number, status: 'skipped', reason: 'head advanced while checking' });
        continue;
      }
      const diff = await verifyTemplateDiff(gh, owner, repo, tool, { number: pr.number, headSha, baseRef: detail.base?.ref, ecosystem });
      if (!diff.ok) {
        results.push({ repo, tool, number: pr.number, status: 'skipped', reason: `not the generated template (${diff.reason})` });
        continue;
      }
      const ciGreen = await gh.prCiGreen(owner, repo, headSha);
      const mergeable = detail.mergeable === true;
      if (!ciGreen || !mergeable) {
        results.push({ repo, tool, number: pr.number, status: 'skipped', reason: !ciGreen ? 'CI not green' : 'not mergeable' });
        continue;
      }

      // Dry-run fail-closed: report the merge set, perform no write.
      if (dryRun !== false) {
        results.push({ repo, tool, number: pr.number, status: 'would-merge', sha: headSha });
        continue;
      }

      let merge;
      try {
        merge = await gh.mergePR(owner, repo, pr.number, { method: 'squash', sha: headSha });
      } catch (err) {
        // A 409 is mergePR's SHA guard firing because the head advanced since CI
        // was checked — not an error, just not-ready. Skip (recording the PR
        // number for auditability) and let the next reconcile pass retry; re-throw
        // anything else to the per-candidate catch below.
        if (err.status === 409) {
          results.push({ repo, tool, number: pr.number, status: 'skipped', reason: 'head advanced since CI (409)' });
          continue;
        }
        throw err;
      }
      if (merge?.merged) {
        console.log(`automerge: ${owner}/${repo}#${pr.number} (${tool}) — squash-merged ${merge.sha}`);
        results.push({ repo, tool, number: pr.number, status: 'merged', mergeSha: merge.sha });
      } else {
        results.push({ repo, tool, number: pr.number, status: 'error', error: 'merge not confirmed' });
      }
    } catch (err) {
      console.error(`automerge: error on ${repo}/${tool}: ${err.message}`);
      results.push({ repo, tool, status: 'error', error: err.message });
    }
  }

  if (dryRun !== false) {
    const wouldMerge = results.filter(r => r.status === 'would-merge');
    console.log(`automerge [DRY RUN]: would squash-merge ${wouldMerge.length} green allow-listed PR(s)`);
    for (const r of wouldMerge) console.log(`  - ${owner}/${r.repo}#${r.number} (${r.tool})`);
    return {
      status: 'dry-run',
      results,
      // Count real errors even in dry-run: a read failure (paginate/detail/CI) is
      // caught above as status:'error' and must surface so the workflow can fail.
      summary: { merged: 0, skipped: results.filter(r => r.status === 'skipped').length, errors: results.filter(r => r.status === 'error').length, wouldMerge: wouldMerge.length },
    };
  }

  const merged = results.filter(r => r.status === 'merged').length;
  const skipped = results.filter(r => r.status === 'skipped').length;
  const errors = results.filter(r => r.status === 'error').length;
  console.log(`automerge: done — ${merged} merged, ${skipped} skipped, ${errors} errors`);
  return { status: 'completed', results, summary: { merged, skipped, errors } };
}
