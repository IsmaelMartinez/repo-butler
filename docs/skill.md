# Skill: repo-butler

## What it is

Repo Butler is a zero-dependency GitHub Action (Node 24, ES modules) that runs a seven-phase pipeline against a GitHub repository. It observes project health via REST API, generates LLM-assisted assessments, rewrites a living roadmap, proposes GitHub issues, and deploys HTML dashboards to GitHub Pages. Its unique value is the portfolio-wide cross-repo view: it sees which tools are configured where, which repos are out of alignment, and can propose governance corrections across an entire org.

Live reports: `https://ismaelmartinez.github.io/repo-butler/`
Data branch: `repo-butler-data` (orphan branch, JSON snapshots)
Config repo: `IsmaelMartinez/repo-butler`

---

## Seven-Phase Pipeline

Entry point: `src/index.js`. Phase selected via `INPUT_PHASE` env var or `--phase=` CLI arg. Default is `all`.

`OBSERVE` — Calls ~13 GitHub REST endpoints in parallel (`Promise.all`). Produces a `snapshot` object and a `portfolio` classification of all owner repos. No LLM.

`ASSESS` — Diffs current snapshot against previous (from `repo-butler-data` branch). Computes `computeTrends()` direction (`growing`/`shrinking`/`stable`) from up to 12 weekly snapshots. Uses default LLM provider (Gemini Flash).

`UPDATE` — Rewrites `ROADMAP.md` and opens a PR. All LLM-generated content passes through `src/safety.js` validators before publication.

`GOVERNANCE` — Runs deterministic detectors over the portfolio, producing eleven finding types: standards-gap, policy-drift, tier-uplift proposals, tier-regression (a repo's tier fell since the previous weekly snapshot), open-vulnerability (repos with open critical/high Dependabot/code-scanning alerts, or any secret-scanning hit), stalled-alert (an open Dependabot alert at or above `medium`, older than 14 days, with no Dependabot PR addressing it), security-pr-stuck (an open Dependabot PR fixing a critical/high alert, unmerged past 3 days; its reads are also the evidence without which an open-vulnerability finding is never downgraded as "in flight"; an npm fix counts only when the lockfile at the PR head has every copy of the package patched, and an unreadable lockfile is neither evidence nor a stuck claim), stale-butler-pr (the butler's own unmerged PRs on target repos), automerge-unguarded (Dependabot auto-merge on with no required status check on the default branch), release-advice (one per open release PR: whether what has accumulated since the last release is worth shipping, as a verdict of release-now, good-moment, wait, breaking or quiet judged against the repo's own usual gap between releases, with a drafted note for the release PR that is posted only after the owner approves that exact text), and dependabot-stale PR audits. `tier-regression`, `open-vulnerability`, `stalled-alert`, `security-pr-stuck` and `automerge-unguarded` are per-repo state findings routed to `executor: 'manual'` — never to the templated-PR path or cross-repo PROPOSE. No LLM cost. Findings persist to `snapshots/governance.json` on the data branch and feed both the IDEATE prompt and the `get_governance_findings` MCP tool. Daily pipeline runs it 4×/day.

`IDEATE` — Generates improvement proposals. Uses the deep provider: `providers.deep` if set, otherwise Claude when `CLAUDE_API_KEY` is supplied, otherwise the default provider. This repository's workflows supply no Claude key, so its IDEATE runs on Gemini. Input is snapshot + portfolio context + governance findings. Output: structured specs with `current_state`, `proposed_state`, `affected_files`, `scope`, `signal_rationale`.

`PROPOSE` — Creates GitHub issues from IDEATE output. Applies Jaccard similarity duplicate detection (threshold 0.6, title word comparison normalized to lowercase). Capped at `config.limits.max_issues_per_run` (default 3). Labels: `roadmap-proposal`, `agent-generated`. Unless `config.limits.propose_live` is the boolean true (the default is false) it files nothing and only logs the ideas it would propose.

`REPORT` — Generates per-repo HTML dashboards and a portfolio landing page. Deploys to GitHub Pages as a workflow artifact (the HTML is not stored on the data branch). The cache key is a SHA-256 of `snapshot.summary` plus a daily date-bucket and a hash of the report source files; the daily workflow sets `REPORT_FORCE` on scheduled and push runs, so only a manual dispatch can skip regeneration. Full chart dashboard for repos with 10+ commits; lightweight card for quieter repos. Source: `src/report.js`.

`MONITOR` — Not one of the seven, though it is the last entry in the `all` phase list. It normally runs on its own schedule (`.github/workflows/monitor.yml`, every 6 hours and on issue/PR events) and detects events that landed between pipeline runs — PRs opened, issues filed, CI failures — handing them to the agent council for triage. Source: `src/monitor.js`.

---

## Snapshot Data Model

The `snapshot` object returned by `observe()` in `src/observe.js`:

```js
{
  timestamp: ISO string,
  repository: "owner/repo",
  meta: {
    description, language, stars, forks, watchers,
    open_issues_count, default_branch, license,  // license is SPDX ID string
    topics, created_at, pushed_at, archived
  },
  issues: {
    open: [{ number, title, author, labels, reactions, comments, created_at, updated_at, assignees, milestone }],
    recently_closed: [{ number, title, author, labels, closed_at, created_at }]
  },
  pull_requests: {
    recently_merged: [{ number, title, author, labels, merged_at }]
  },
  labels: [{ name, description, color }],
  milestones: [{ title, state, open_issues, closed_issues, due_on }],
  releases: [{ tag, name, published_at, prerelease, draft }],
  workflows: [{ name, path, state }],
  roadmap: { path, content } | null,
  package: { version, dependencies: string[], devDependencies: string[] } | null,
  community_profile: {
    health_percentage: number,
    files: { readme, license, contributing, code_of_conduct, issue_template, pull_request_template }
    // all boolean fields
  } | null,
  dependabot_alerts: {
    count, critical, high, medium, low, max_severity: string | null
  } | null,  // null means token lacks vulnerability_alerts:read scope
  ci_pass_rate: { pass_rate: 0-1 | null, total_runs, passed, failed },
  summary: { /* see below */ }
}
```

`snapshot.summary` is the key derived object used for caching, reporting, and LLM prompts:

```js
summary: {
  repo: "N stars, M forks",
  open_issues: number,
  blocked_issues: number,
  awaiting_feedback: number,
  recently_closed: number,
  recently_merged_prs: number,
  bot_prs: number,
  human_prs: number,
  unique_contributors: number,
  releases: number,
  latest_release: "tag" | "none",
  top_open_labels: string[],
  high_reaction_issues: string[],
  stale_awaiting_feedback: string[],
  community_health: number | null,
  dependabot_alert_count: number | null,
  dependabot_max_severity: string | null,
  ci_pass_rate: 0-1 | null,
  bus_factor: number | null,
  time_to_close_median: { median_days, sample_size } | null
}
```

### Portfolio observation

`observePortfolio()` returns:

```js
{
  timestamp, owner,
  repos: [{ name, description, language, stars, forks, open_issues, pushed_at, archived, fork, license, has_issues, default_branch, topics }],
  classification: {
    active: string[],           // pushed < 6 months ago, not fork/archived
    maintained: string[],       // 6-12 months
    dormant: string[],          // 1-2 years
    archive_candidates: string[], // 2+ years
    forks: string[],
    archived: string[]
  }
}
```

---

## Health Tier System

Source: `computeHealthTier(r, options)` exported from `src/report-shared.js`.

Input object `r` uses camelCase fields assembled by `fetchPortfolioDetails()` (see field mapping below). Tiers are `'gold'`, `'silver'`, `'bronze'`, or `'none'`, evaluated top-down.

`options.releaseExempt` waives the 90-day release check for a repo listed in `release_exempt` in `.github/roadmap.yml`, resolved with `isReleaseExempt(name, config)`. Every caller must pass it — a caller that omits it silently reports an exempt repo one tier lower than the rest of the pipeline does. Note also that the release and activity checks are measured against `Date.now()`, so recomputing a tier from an *archived* weekly snapshot re-scores it with today's clock rather than reproducing what that week actually was. The stored `computed.tier` in each weekly snapshot is the historical record, and `get_weekly_trend` reads it rather than re-deriving.

**Gold** — all silver checks pass AND all gold checks pass:
- `ci >= 2` (2+ CI workflows; a `null` count fails)
- `open_bugs < 10` when bug counts are available, else `open_issues < 20`
- `released_at` within 90 days, unless `options.releaseExempt`
- `communityHealth >= 80`
- at least one of `vulns`, `codeScanning`, `secretScanning` is a readable summary (a scanner is configured and was read)
- no configured scanner reports a finding: `vulns.max_severity` and `codeScanning.max_severity` are not `'critical'` or `'high'`, and `secretScanning.count` is 0; and none of the three is `{ unreadable: true }`, because a scanner that could not be read is no evidence of a clean one. A repo with an unreadable scanner therefore scores below Gold, and the dashboard, badges and MCP tools show that computed tier. The scanner checks are gold-only, so an unread scanner can only withhold Gold: when it is the only thing between a repo and Gold the tier is provisional (`isTierProvisional`), and governance raises neither a tier regression nor a tier uplift for it. A repo below Gold for any other reason keeps its findings, and an uplift proposal never lists a scanner check that an unread scanner failed (`observedFailingChecks`). The standards detectors for `dependabot-actions`, `code-scanning` and `secret-scanning` skip an unreadable scanner rather than reporting a gap

**Silver** — all silver checks pass (gold may fail):
- `license` is truthy and not `'None'`
- `ci >= 1`
- `communityHealth >= 50`
- `pushed_at` within 180 days

**Bronze** — at least one bronze check passes (silver fails):
- `commits > 0` OR `pushed_at` within 365 days

**None** — none of the above.

Return value: `{ tier: 'gold'|'silver'|'bronze'|'none', checks: [{ name, passed, required_for }] }`.

---

## Field Mapping: snapshot → enriched portfolio object

`fetchPortfolioDetails()` in `src/report-portfolio-data.js` fetches additional data per repo and returns a `details` map keyed by repo name. The field names differ from the snapshot. `contributors` is added after `fetchPortfolioDetails()` returns, during the per-repo loop in `src/report.js`.

| Field on enriched object | Type | Source |
|---|---|---|
| `commits` | number | search/commits count (last 180 days) |
| `weekly` | number[] | `/stats/participation` owner slice (last 26 weeks) |
| `license` | string (SPDX) | repo metadata `.license.spdx_id` |
| `ci` | number\|null | `/actions/workflows` `.total_count`; on a failed read the last known count, else `null` |
| `communityHealth` | number\|null | `community_profile.health_percentage` (maps from snake_case) |
| `vulns` | `{ count, max_severity }`\|`{ unreadable: true }`\|null | `/dependabot/alerts` (null for a 403 without `dependabot.yml` or a 404; `{ unreadable: true }` when the read failed) |
| `ciPassRate` | 0-1\|null | `/actions/runs` success ratio (maps from `ci_pass_rate.pass_rate`) |
| `open_issues` | number | paginated issues filtered `!pull_request` |
| `open_bugs` | number\|null | open issues with a bug label, excluding `blocked` (null if the issue list could not be read) |
| `codeScanning` | `{ count, critical, high, medium, low, max_severity }`\|`{ unreadable: true }`\|null | code scanning alerts (null for a 403/404; `{ unreadable: true }` when the read failed) |
| `secretScanning` | `{ count }`\|`{ unreadable: true }`\|null | secret scanning alerts (null for a 403/404; `{ unreadable: true }` when the read failed) |
| `sbom` | `{ count, packages[] }`\|null | `/dependency-graph/sbom` |
| `released_at` | ISO string\|null | latest release `.published_at` |
| `hasIssueTemplate` | boolean | community profile + `.github/ISSUE_TEMPLATE/` fallback |
| `libyear` | number\|null | computed from `sbom.packages` against the npm/PyPI/crates.io registries (other ecosystems are skipped) |
| `contributors` | number | unique human PR authors (last 90 days) |

`computeHealthTier(r)` reads `pushed_at` from the portfolio repo object (not from `details`), so callers must merge: `{ ...portfolioRepo, ...details[repoName] }`.

---

## Safety Validators

Source: `src/safety.js`. Every phase that writes to GitHub must pass LLM output through these before publishing. All return `{ valid: boolean, errors: string[] }`.

`validateIssueTitle(title)` — checks non-empty string, max 120 chars, no newlines, no blocked patterns (API keys, script injection).

`validateIssueBody(body)` — checks non-empty string, max 8000 chars, URL allowlist (`github.com`, `ismaelmartinez.github.io`), no `@mentions` (except `@repo-butler`, `@dependabot`, `@github-actions`), no blocked patterns.

`validateRoadmap(content)` — checks non-empty string, max 60000 chars, min 100 chars, must contain `#` (markdown heading), URL allowlist (which here also admits `docs.github.com`, `nodejs.org` and `developer.mozilla.org`), no `@mentions`, no blocked patterns.

`validateIdeas(ideas)` — validates an array of idea objects; each idea runs `validateIssueTitle` + `validateIssueBody` + priority check (`'high'|'medium'|'low'`). Returns `{ valid, errors, filtered }` where `filtered` contains only ideas that passed.

`validateProvider(provider)` — async; sends `"Respond with exactly the word OK and nothing else."` to the LLM and checks the response starts with `OK`. The exception to the return shape above: it returns `{ valid, error }` with a single string. Used before running the full pipeline.

---

## Store Interface

Source: `src/store.js`. `createStore(context)` returns:

`readSnapshot()` / `readPreviousSnapshot()` — reads `snapshots/latest.json` or `snapshots/previous.json` from the `repo-butler-data` branch. Returns parsed JSON or null.

`writeSnapshot(snapshot)` — writes to `latest.json`, moves current to `previous.json`, and writes a weekly snapshot at `snapshots/weekly/YYYY-WNN.json`. Prunes old weekly files to keep max 12.

`readWeeklyHistory(weeks?)` — reads up to `weeks` (default 12) weekly snapshots sorted by ISO week key. Returns an array of full snapshot objects, each with `_week: "YYYY-WNN"` added. Nulls are filtered out. Weekly files are sorted alphabetically (ISO week strings sort chronologically), so the array is oldest-first.

`writePortfolioWeekly(portfolio, repoDetails, config)` / `readRepoWeeklyHistory(repoName, weeks?)` — per-repo trend data stored in `snapshots/portfolio-weekly/`, written by the REPORT phase. Each file is `{ schema_version, repos }`, where `repos` maps a repo name to its tier inputs (open issues and bugs, commits, stars, license, community health, CI, security scanners, release and push dates) plus a `computed` block holding the tier, checks and next step as they stood that week. Same 12-week cap applies.

`readLastHash()` / `writeHash(hash)` — reads/writes `snapshots/hash.txt` for REPORT phase cache invalidation. Hash is `computeSnapshotHash`: SHA-256 of `snapshot.summary` plus the date-bucket and template version.

---

## Config Format

File: `.github/roadmap.yml`. Loaded by `src/config.js:loadConfig()`. YAML parser is hand-rolled — supports scalar keys, nested maps, ` #` comments and block scalars (`|` / `>`), but not lists. Defaults in `src/config.js` `DEFAULTS` object. Key fields:

```yaml
providers:
  # LLM for ASSESS/UPDATE (gemini | claude)
  default: gemini
  # LLM for IDEATE (falls back to default)
  deep: claude

limits:
  max_issues_per_run: 3
  # Governance Apply master switch (false halts every apply action)
  apply_enabled: true
  # true lets PROPOSE file issues; false keeps it dry-run
  propose_live: false

observe:
  issues_closed_days: 90
  prs_merged_days: 90
```

---

## How to Run

```bash
export GITHUB_TOKEN=ghp_...
export GEMINI_API_KEY=...      # for assess/update/ideate
export CLAUDE_API_KEY=...      # optional, for deep ideate

npm start                      # all phases
INPUT_DRY_RUN=true npm start   # no issue/PR/roadmap writes; snapshots still persist
INPUT_PHASE=observe npm start  # single phase
```

As a GitHub Action:

```yaml
- uses: IsmaelMartinez/repo-butler@v1
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    gemini-api-key: ${{ secrets.GEMINI_API_KEY }}
    phase: all
    dry-run: false
```

---

## Portfolio Governance Model

Source: `docs/decisions/002-portfolio-governance-boundary.md`

Proposals are categorized as standards propagation (tool in some repos but not all), policy drift detection (repos that diverged from a template), compliance campaigns (new requirement across portfolio), or health tier uplift (concrete steps to reach the next tier). Without an explicit `standards:` section in config, butler infers conservatively — only proposes universal tools (community health files, branch protection, Dependabot for Actions) based on majority adoption. Never auto-infers ecosystem-specific tooling. Archived repos are excluded.

---

## Decision Framework: repo-butler vs triage bot

Source: `docs/decisions/001-repo-butler-vs-triage-bot.md`

Use repo-butler for cross-repo portfolio questions: "Which repos are missing Dependabot?", "Which repos are below Silver tier?", "Create a campaign to propagate CONTRIBUTING.md to all repos."

The triage bot, now retired, covered deep per-repo intelligence: "Is issue #47 a duplicate of #12?", "Summarize the ADR history.", "What issues are waiting longest for a response?"

The boundary was drawn as: "triage bot goes deep on one repo (webhook-driven, vector search, real-time); repo-butler goes broad across the portfolio (REST API, daily cron, zero infrastructure)".

No HTTP integration remains between them. ADR-001 and ADR-002 still specify an `/ingest` and `/report/trends` data flow; that code was removed in PR #252 (2026-05-31) and those sections are superseded — read them for the scope boundary, which still holds, not for the wire protocol, which no longer exists. The triage bot has since been retired (its repository was archived on 2026-11-07), so do not send per-repo questions to it, and the butler has no live cross-repo PROPOSE target.

---

## Key Files

- `src/index.js` — phase routing, context assembly, output
- `src/observe.js` — snapshot shape, `buildSummary()`, `classifyRepos()`, `computeBusFactor()`, `computeTimeToCloseMedian()`
- `src/report-shared.js` — `computeHealthTier()`, constants, shared helpers
- `src/report-portfolio-data.js` — `fetchPortfolioDetails()`, `analyzeDependencyInventory()`
- `src/report-portfolio.js` — `buildCampaignSection()`, `generatePortfolioReport()`
- `src/report-repo.js` — `generateRepoReport()`, per-repo chart data fetchers
- `src/report.js` — entry point, orchestrates portfolio and per-repo report generation
- `src/assess.js` — `computeTrends()`, snapshot diffing
- `src/store.js` — `createStore()`, `readSnapshot()`, `writeSnapshot()`, `readWeeklyHistory()`, `writePortfolioWeekly()`
- `src/safety.js` — `validateIssueTitle()`, `validateIssueBody()`, `validateRoadmap()`, `validateIdeas()`, `validateProvider()`
- `src/config.js` — `loadConfig()`, `DEFAULTS`
- `src/github.js` — `createClient()`, `request()`, `paginate()`, `getFileContent()`, `listDir()`
- `src/providers/gemini.js`, `src/providers/claude.js` — LLM providers, interface: `async generate(prompt)`
- `schemas/v1/` — JSON Schema definitions for all data structures (snapshot, portfolio, config, health tiers)
- `docs/decisions/001-repo-butler-vs-triage-bot.md` — system boundary ADR
- `docs/decisions/002-portfolio-governance-boundary.md` — governance model ADR
- `docs/decisions/003-interoperability-layer.md` — interoperability standards and phasing ADR
