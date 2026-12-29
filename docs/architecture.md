# How Repo Butler Works

This is the architecture doc — the full picture of how the pieces tie together,
read top to bottom in three layers. First, in plain terms, what the butler does.
Then the seven-phase flow that does it. Then "the magic" — the handful of design
choices that make it cheap, safe, and agent-consumable — followed by a deep dive
into the data branch, the safety boundary, and how to extend it.

## What it does

Repo Butler is a roadmap planner that runs itself. On a schedule it looks at a
whole portfolio of GitHub repositories, scores each one's health, drafts roadmap
updates, finds governance gaps, brainstorms improvements (with an AI council
voting on them), files the good ones as issues, and publishes HTML dashboards to
GitHub Pages. It has zero npm dependencies, runs for free on GitHub Actions and a
free-tier LLM, and exposes everything it knows to other AI agents through an MCP
server. It is also self-dogfooding: this repository uses the butler as its own
planner.

The whole system fits in one picture. Schedules trigger the pipeline; the
pipeline reads and writes a single orphan branch that acts as its database; the
REPORT output is uploaded straight to Pages as a workflow artifact; and external
agents read the branch through MCP. A single safety boundary sits in front of
what gets published to GitHub.

```mermaid
flowchart LR
    subgraph S["Schedules and triggers"]
        D["Daily ×4<br/>+ push"]
        W["Weekly"]
        M["Monitor 6h"]
        A["Apply<br/>(manual + weekly)"]
    end
    P["Seven-phase pipeline<br/>OBSERVE → … → REPORT<br/>+ agent council"]
    DB[("repo-butler-data<br/>orphan branch")]
    SF{{"safety.js<br/>trust boundary"}}
    GH["GitHub writes<br/>issues · roadmap PRs · remediation PRs"]
    PG["GitHub Pages<br/>dashboards + agent-card"]
    MCP["MCP server"]
    AG["AI agents"]

    D --> P
    W --> P
    M --> P
    DB -. "findings" .-> A
    A --> GH
    P <--> DB
    P --> SF --> GH
    P -- "Pages artifact" --> PG
    DB --> MCP --> AG
    PG -. "discovery (agent-card)" .-> AG

    classDef store fill:#eef,stroke:#557;
    classDef gate fill:#fee,stroke:#a55;
    class DB store;
    class SF gate;
```

## The seven-phase flow

The core is a linear pipeline of seven phases, plus a parallel `MONITOR` phase
that runs on its own cadence.

```mermaid
flowchart LR
    O["OBSERVE"] --> AS["ASSESS"] --> U["UPDATE"] --> G["GOVERNANCE"] --> I["IDEATE"] --> PR["PROPOSE"] --> RE["REPORT"]
    MON["MONITOR<br/>(parallel)"]

    classDef llm fill:#fef3c7,stroke:#b8860b;
    classDef det fill:#e0f2e9,stroke:#2e7d52;
    class AS,U,I,MON llm;
    class O,G,PR,RE det;
```

The green phases are pure deterministic JavaScript with no LLM calls; the amber
ones call a model. `OBSERVE` gathers project state from the GitHub API — issues,
PRs, releases, labels, workflows, security alerts, roadmap content — and
classifies every portfolio repo by activity level. `ASSESS` diffs the current
snapshot against the previous run, computes weekly trends (growing, shrinking, or
stable), and can summarise the change with Gemini Flash. `UPDATE` generates a
fresh roadmap document and opens a PR for it. `GOVERNANCE` runs deterministic
detectors across the portfolio — standards gaps, policy drift, tier-uplift
opportunities, tier regressions, stale butler PRs, open vulnerabilities, stalled
Dependabot alerts, and stale Dependabot PRs — and persists the findings. `IDEATE`
generates improvement ideas with the deep model, feeding off freshly-detected
governance findings, then convenes the agent council to deliberate. `PROPOSE`
runs the approved ideas through the safety layer and files them as GitHub issues,
capped and labelled, but only when `limits.propose_live` is `true`; while it
is `false` (the default, and this repository's setting) PROPOSE logs what it would
file and creates nothing. `REPORT` builds the HTML dashboards and the A2A AgentCard and hands them to the Pages deploy. `MONITOR` is separate: it
detects events that happen between scheduled runs and feeds them to the council
for triage.

`src/index.js` is a deliberately thin dispatcher. It reads the requested phases
from `INPUT_PHASE` or a `--phase=` argument, builds one shared `context` object,
validates the LLM provider, then loops the selected phases calling each module's
`runX(context)` wrapper. Phases communicate only through `context`, so a
downstream phase sees whatever upstream phases attached to it (the snapshot, the
portfolio classification, the ideas, and so on). Two design choices in the
dispatcher are worth calling out. Each phase runs the right model for its job —
`IDEATE` and `MONITOR` get the deep provider, while `ASSESS` and `UPDATE` use the
default provider (Gemini Flash). The deep provider is `providers.deep` if set,
otherwise Claude when a Claude key is supplied, otherwise the default; this
repository's workflows supply no Claude key, so in practice every phase here runs
on Gemini. And `runPhases` isolates failures per phase: an exception in one phase logs loudly and sets a
non-zero exit code but does not skip the phases after it, so a flaky upstream
step can never silently swallow `REPORT` and turn the Pages deploy into a no-op.

## The magic

Four design choices do most of the heavy lifting. None of them is exotic on its
own; together they are why the butler is cheap to run, safe to point at untrusted
repositories, and usable by other agents.

### Cost choreography: free daily, expensive weekly

The expensive work is LLM inference. The valuable governance signal, though,
costs nothing — detection is pure deterministic JavaScript. So the daily pipeline
runs governance four times a day and `governance.json` always reflects the
current portfolio, while the costly LLM work (the `IDEATE` prompt plus the
five-persona council) fires once a week, as a dry run for deliberation only.

```mermaid
flowchart TB
    subgraph Daily["Daily ×4 — no LLM beyond ASSESS / UPDATE summaries"]
        d1["OBSERVE"] --> d2["ASSESS"] --> d3["UPDATE"] --> d4["GOVERNANCE<br/>deterministic · no LLM"] --> d5["REPORT"]
    end
    subgraph Weekly["Weekly (Mon, dry-run) — the expensive LLM run"]
        w1["OBSERVE"] --> w2["IDEATE<br/>(deep provider)"] --> w3["COUNCIL<br/>5 personas · deliberation only"] --> w4["PROPOSE<br/>dry-run · files no issues"]
    end
    note["GOVERNANCE detection is pure JS, so IDEATE<br/>re-runs it fresh — cheap to repeat, no handoff needed"]
    d4 -.-> note
    w2 -.-> note

    classDef det fill:#e0f2e9,stroke:#2e7d52;
    classDef llm fill:#fef3c7,stroke:#b8860b;
    class d1,d4,d5 det;
    class w2,w3 llm;
    class w4 det;
```

Because detection is cheap, the weekly `IDEATE` re-runs it from scratch rather
than depending on a handoff from the daily run. `runGovernance` carries only an
in-process idempotency guard — it skips re-detection when findings are already on
`context` (for example during an `--phase=all` run where the governance phase ran
before ideate), not by reading the daily `governance.json` back off the branch.
The persisted `governance.json` is consumed by the dashboard, the MCP tools, and
the apply workflow, not by weekly ideation. On top of that, `REPORT` has a
cache: its key is a SHA-256 over the snapshot summary plus a daily date-bucket and
a hash of the report source files, so a changed metric, a new day, or a CSS tweak
each force regeneration. Only a manual dispatch honours it, though. The daily
workflow sets `REPORT_FORCE` on scheduled and push runs so every one of them
redeploys, and the saving meant to matter on those runs is the per-repo
enrichment cache described below.

### The data branch is the database

There is no database and no server. All persistent state lives on a single orphan
branch, `repo-butler-data`. The Git Data API (blobs → trees → commits → ref) is
used once, to create that branch on the first run; after that the pipeline reads
and writes its files through the Contents API. The HTML reports are not stored
there: the same workflow run uploads them to Pages as a build artifact. The MCP
server reads the branch back with `git show`, so most agent queries hit no live
GitHub API at all.

```mermaid
flowchart LR
    subgraph Pipeline["Pipeline phases"]
        wr["OBSERVE / UPDATE / GOVERNANCE /<br/>IDEATE / PROPOSE / MONITOR / REPORT"]
    end
    wr -- "Contents API<br/>(Git Data API only creates the branch)" --> DB[("repo-butler-data<br/>snapshots/")]
    DB -- "git show" --> MCP["MCP server"]
    wr -- "REPORT: Pages artifact" --> PG["Pages dashboards"]
    MCP --> AG["AI agents"]

    classDef store fill:#eef,stroke:#557;
    class DB store;
```

Cache invalidation is part of the contract. The report cache key combines the
snapshot summary, a daily date-bucket, and a hash of the report source files, so
adding a field to the summary, rolling over to a new day, or changing the
presentation all force regeneration. Per-repo enrichment (`repo-cache.json`) is
keyed on `pushed_at` plus `open_issues_count`, so a new commit or issue busts it.
The Dependabot audit deliberately bypasses that cache, because a PR ages without
`pushed_at` changing.

### One trust boundary for everything untrusted

Repository metadata and LLM output are both untrusted input. `src/safety.js` is
the single place either is allowed to cross into an LLM prompt or into anything
published to GitHub. Every phase that writes routes through it — and that includes
composed strings, so `PROPOSE` validates the final assembled issue body, not just
the model's `body` field.

```mermaid
flowchart LR
    repo["Repo metadata"]
    llm["LLM output"]
    SF{{"safety.js"}}
    prompts["LLM prompts"]
    writes["GitHub issues / PRs / Pages"]

    repo --> SF
    llm --> SF
    SF -- "wrapPrompt + sanitizeForPrompt<br/>(BEGIN/END data delimiters)" --> prompts
    SF -- "URL allowlist · @mention block ·<br/>secret/key detect · XSS · length caps" --> writes

    classDef gate fill:#fee,stroke:#a55;
    class SF gate;
```

On the way in, `sanitizeForPrompt` strips injection patterns and `wrapPrompt`
fences external data between explicit "BEGIN/END REPOSITORY DATA" markers with a
defence preamble, so a malicious README cannot smuggle instructions into a prompt.
On the way out, the validators enforce a context-aware URL allowlist, block
`@mentions`, detect API keys and private keys and tokens, prevent XSS, cap
lengths, and sanitise LLM-suggested issue labels. Identifiers that get
interpolated into cross-repo writes are gated by `REPO_NAME_PATTERN` and
`validateGitHubUsername`, and `redactErrorForLog` keeps adversary-supplied
substrings out of the CI logs.

### A council, not a single opinion

Before any idea becomes an issue, five personas deliberate on it — Product,
Development, Stability, Maintainability, and Security. The council (`src/council.js`)
reviews ideated proposals and triages monitor events, bucketing each into
approved, watchlisted, or dismissed. The multi-perspective gate is what keeps the
issue stream low-noise: an idea that only Product likes but Stability and Security
flag does not get filed. The same machinery runs over events the `MONITOR` phase
detects between daily runs, so a new CI failure or a freshly opened PR gets a
considered verdict rather than an immediate alert.

## Workflow choreography

Four scheduled workflows and two dispatch-only ones interleave to keep the
portfolio observed, governed, and remediated.

| Workflow | Trigger | Runs | Produces |
|----------|---------|------|----------|
| `self-test.yml` (daily) | cron 07/11/16/20 UTC + push | observe → assess → update → governance → report, then auto-onboard | snapshot, trends, roadmap PR, `governance.json`, dashboards |
| `weekly-ideate.yml` | cron Mon 06:00 UTC | observe → ideate → propose (dry-run; council deliberates inside ideate) | council verdicts + watchlist + a `snapshots/propose-soak.json` ledger entry (no issues filed here) |
| `monitor.yml` | cron every 6h + issue/PR opened or labelled, PR ready for review | monitor → council triage | `monitor-cursor.json` (read by `get_monitor_events`) |
| `apply-scheduled.yml` | cron Sun 05:00 UTC (live) + manual dispatch (dry-run by default) | read `governance.json` → act only on classes in `apply-schedule`, then auto-merge its own green PRs for classes in `apply-automerge` | up to 5 PRs/run, the Copilot-ruleset settings write, stale-Dependabot nudges |
| `apply.yml` | manual dispatch only | read `governance.json` → open remediation PRs or settings writes for the named `tools` | up to 5 PRs/run on target repos |
| `onboard.yml` | manual dispatch only (`repos` input) | onboard the named repos | onboarding PRs adding the Repo Butler section to `AGENTS.md` (or an existing `CLAUDE.md`) |

The daily/weekly split is the cost choreography from above made concrete: cheap
deterministic governance every few hours, the expensive LLM ideation and council
once a week — and because that weekly run is dry-run by default, it deliberates
without filing issues (`PROPOSE` files issues only on a non-dry-run run with
`propose_live: true`). Governance Apply is the path that opens PRs on other
repositories, and it runs two ways. `apply.yml` is dispatch-only and dry-run by
default, and acts on whatever `tools` the operator names. `apply-scheduled.yml`
runs live every Sunday without a human at dispatch, but only for the finding
classes promoted in the `apply-schedule` allow-list, and it is where the butler
merges its own work: on the real cron it squash-merges its own green templated
PRs for the classes listed in `apply-automerge`, while a hands-on dispatch opens
PRs without merging unless the operator names `tools=automerge`. Both share the ADR-005 gates,
namely `apply_enabled` as master switch, a per-run cap of five, and repo-name
validation, and both skip a repo whose apply PR is open or was closed unmerged
within the cooldown. Onboarding also runs two ways: the daily workflow's live runs
end with an auto-onboard pass over active repos that lack the marker, and
`onboard.yml` onboards the repos named in its `repos` input. There is no
installation webhook. Either way, a closed-unmerged onboarding PR suppresses a
re-open for thirty days. The supporting workflows are routine: `ci.yml` runs the
tests on every push and PR with floors on the test and test-file counts (so a
suite that stops registering fails rather than passing quietly) plus a
secret-leak grep, `codeql.yml` and `osv-scanner.yml` are the code and dependency
scans, `dependabot-auto-merge.yml` merges green non-major dependency bumps, and
`release.yml` cuts a patch release when the last one is sixty days old and
unreleased commits exist.

Alongside the templated-PR path, `apply` carries two **PR-less settings writes** —
a modality with no reviewable diff, so each has its own trust ADR. Enabling the
Copilot review ruleset (ADR-009) was promoted onto the scheduled path via the
`apply-schedule` allow-list on 2026-07-13. Enabling GitHub's Dependabot automated security fixes
(ADR-012) is fenced far tighter: because flipping it on delegates autonomous PR
generation to GitHub (a bump burst outside the per-run cap, on an un-name-guardable
flag), it is **manual-dispatch only and off the `apply-schedule` allow-list by
construction** — `applyDependabotSecurityUpdates` skips unconditionally on a
scheduled run and is never promotable — plus auto-merge-ineligible by construction,
and it skips any repo already enabled *or paused*. It acts only on the
`dependabot`-sourced `open-vulnerability` findings; dispatch it with
`tools=dependabot-security`, dry-run by default.

The reversal shares that fence stack. `disableDependabotSecurityUpdates`
(`tools=dependabot-security-off`) wraps the per-repo `removeDependabotSecurityUpdates`
DELETE over the same target selection (capped before any read, so it takes the first repos
listed) behind the identical gates — manual-dispatch
only, off the scheduled path by construction, dry-run fail-closed, per-run cap,
repo-name validation — and is an *explicit* dispatch only, so it never rides a blank
`tools` run. Reversal is **partial by design**: the DELETE reverts the *setting only*,
never closing any bump PR GitHub already opened, and it leaves vulnerability-alerts
enabled. Detection now consumes the enabled state (ADR-012 Phase 3): a
dependabot-sourced `open-vulnerability` finding carries `autofixEnabled`
(`true`/`false`/`null`), fetched read-only in the OBSERVE/portfolio-details layer and
surfaced on the dashboard and via `get_governance_findings` — the read is inert. The
setting alone is not "remediation in flight": that needs `fixInFlight`, evidence from
`src/security-pr-stuck.js` that an open, recent Dependabot PR definitely fixes every
critical/high alert, and only it downgrades the finding's priority. For npm,
"definitely" includes the lockfile at the PR's head: every copy of the package,
nested duplicates included, must fall outside every vulnerable range the advisory
lists for that package (`lockfileCopiesPatched` in `lockfile-update.js`), and a copy
on the patch's own release line must also be at or above the first patched version.
A copy inside any range refutes the fix (`fixInFlight: false`). An unreadable
lockfile, an absent package, a non-release copy, missing or unparseable advisory
ranges, or ranges and patch floor that disagree leave the match unverified — no
evidence (`fixInFlight: null`, `lockfileUnverified`) and no stuck claim. The write
gate (`computeLockfileGate`) keeps its own `not-patched` rule unchanged.

The first content-transformation write in the apply path is the lockfile refresh
(ADR-015, `src/lockfile-update.js`). It acts on G13 `stalled-alert` findings whose
npm alerts the trimmer classified `reachable-by-update`: re-reads each alert live,
fetches the manifest and lockfile from the alert's directory (blob API above 1 MB),
runs `npm update <pkgs> --package-lock-only --ignore-scripts` in a scratch directory,
and lets a pure gate decide whether npm's output may become a PR — `package.json`
untouched, every changed entry inside the alert packages' dependency closure and
release line, every copy of the alert package at or above its patch. One PR per
(repo, directory), labelled `governance-apply`, body built from the gate's own
table. Dispatch it with `tools=lockfile-update`; it never rides a blank run, and on
the schedule it skips unless `apply-schedule` names it. Its dry-run runs npm and the
gate and prints the diff it would open, writing nothing — the preview is the audit
record. Auto-merge-ineligible by construction.

Note that `apply` lives in the dispatcher's `PHASE_RUNNERS` map but is
intentionally absent from the `PHASES` list, so it never runs as part of
`--phase=all` — it can only be invoked explicitly.

## Deep dive: the data branch

Everything the butler remembers is laid out under two top-level directories on the
`repo-butler-data` branch.

```
repo-butler-data branch:
  snapshots/
    latest.json               ← current snapshot (OBSERVE, or UPDATE once it has recorded the diff)
    previous.json             ← the snapshot latest.json replaced
    weekly/YYYY-Www.json      ← written alongside latest.json (12-week rolling cap)
    portfolio-weekly/…json    ← REPORT writes (per-week portfolio shape + stored tier)
    governance.json           ← GOVERNANCE writes (4×/day, may be an empty array)
    governance-weekly/…json   ← GOVERNANCE writes (per-week findings for trends, and what went unread)
    watchlist.json            ← IDEATE writes (council watch verdicts, max 100)
    propose-soak.json         ← PROPOSE appends (routing records, max 26)
    monitor-cursor.json       ← MONITOR writes (last-seen event marker + counts)
    repo-cache.json           ← REPORT's per-repo enrichment cache
    hash.txt                  ← REPORT cache key (snapshot + date + template hash)
```

The dashboards themselves (`index.html`, `digest.html`, `{repo}.html`, the tier
badges and `.well-known/agent-card.json`) are written to a local `reports/`
directory and uploaded as the Pages artifact; they never touch this branch.

`src/store.js` owns all of this. It creates the orphan branch on first run (the
one place it uses the Git Data API), then reads and writes the files above through
the Contents API helpers (`putFile`/`deleteFile`) on `repo-butler-data`, and
prunes the weekly snapshots to a twelve-week rolling window. Everything goes
through the same custom GitHub client every other module uses.

## Deep dive: the agent surface

Two interfaces let external AI agents work with the butler, and only one is live.

The MCP server (`src/mcp.js`) is a zero-dependency JSON-RPC server over stdio. It
exposes about a dozen tools. Most read the data branch via `git show`, so those
queries cost no GitHub API budget — health tier and checklist, portfolio queries
by tier or language, snapshot diffs and weekly trends, governance findings,
monitor events, the council personas and watchlist, and campaign status. A few
reach the live GitHub API through the `gh` CLI instead: `get_open_governance_prs`
and `list_stale_dependabot_prs` list PRs per repo, and `trigger_refresh`
dispatches the workflow. The readline listener only starts when the file is run
directly, so importing it for tests does not open a server.

Both agent-facing surfaces — the MCP server and the two Claude Code skills in
`skills/` — answer from a working checkout that nothing fetches, so each carries
a staleness reading rather than assuming freshness. They share one probe
(`src/staleness.js`), which resolves the real `origin/main` tip with `ls-remote`
and distinguishes "up to date" from "could not check" from "has not fetched at
all"; collapsing those would let an unpulled checkout report a reassuring zero.
The MCP server wraps it in a per-tool `staleness` envelope, while
`src/skill-staleness.js` and the `scripts/check-skills.js` CLI answer the skills'
version of the question — which checkout the registry symlink actually points
at, which branch it is on, and whether uncommitted edits under `skills/` are
live. Both report; neither fetches on the caller's behalf.

The A2A AgentCard, served at
`ismaelmartinez.github.io/repo-butler/.well-known/agent-card.json`, is
discovery-only. Agents read it to learn what the butler can do, but the live
programmatic interface is the MCP server.

## Deep dive: module boundaries and extending it

`src/index.js` handles only cross-cutting concerns: provider wiring, the
auto-onboard pass at the end of the daily run, and the `GITHUB_OUTPUT` summary.
Each phase module owns its core function plus a `runX` wrapper that handles the
orchestration around it — snapshot persistence, governance detection, council
deliberation, storing results back on `context` for downstream phases. Adding a
phase means writing the module, exporting its `runX`, and registering it in
`PHASE_RUNNERS` — and in `PHASES` too if it should run under `--phase=all`
(`apply` is deliberately kept out of `PHASES` so it never runs under `--phase=all`).

One pass sits deliberately outside all of that. `src/private-watch.js` reads each
private repo's security alerts and delivers acute findings to a tracking issue on
that private repo itself, and it is called from `index.js` after `runPhases`
rather than being a phase. Private repos never enter the shared pipeline, because
repo-butler is itself public and therefore has three world-readable sinks — the
Pages dashboard, the data branch, and the Actions run logs. An earlier attempt to
run them through the governance detectors with per-finding redaction was
abandoned after review found fourteen disclosure paths: `context.repoDetails` and
`context.governanceFindings` are shared across phases in one process and reach
the report, the IDEATE prompt and the PROPOSE soak ledger without passing any
filter. Redaction applied to a shared carrier is a convention, and conventions
lose. A mutation-verified guard in `src/governance.test.js` fails if any detector
call is widened to include private repos.

A few rules keep the boundaries clean. `src/safety.js` is the only file allowed to
interpolate untrusted data into prompts or GitHub-bound output; everything else
routes through it. New GitHub API fetchers go in `observe.js` following the
existing try/catch-and-return-null pattern. New remediation templates for
Governance Apply go in the `TEMPLATES` map in `apply-templates.js`. New MCP tools go in
`mcp.js` next to their data-branch read. And no module constructs its own `fetch`
calls — the custom client in `src/github.js` (`createClient(token)`) is used
everywhere, because it handles rate limiting with exponential backoff on 429/403
and provides `request`, `paginate`, `getFileContent`, `listDir`, `putFile`, and
`deleteFile`. `paginate` throws (`status: 200`, `code: 'NON_ARRAY_PAGE'`) on a page
that is not a JSON array instead of treating it as the end of the list; only an
empty array ends a listing.

## Further reading

- `SECURITY.md` — the trust model: GitHub App token scope, untrusted-data
  boundaries, the data-branch treatment, and the cross-repo write gates.
- `docs/decisions/` — the ADRs behind the bigger choices: the governance phase
  split, the cross-repo write trust model, MCP and slash commands, agents and
  execution, event emission and settings-level writes (ADR-004 to ADR-009);
  cross-repo proposal destinations and portfolio-informed generic proposals
  (ADR-010, ADR-011); the Dependabot security-updates settings write (ADR-012);
  the content-transformation trust model that the trimmer breaks ADR-005's
  fixed-string invariant under (ADR-013); why there is no programmatic
  Dependabot rescan (ADR-014); the lockfile-refresh write (ADR-015); the
  factory's routing and track record (ADR-016); the workstation manifest
  (ADR-017); private data on demand only (ADR-018); the comic's sprite library
  (ADR-019); unknown is never zero (ADR-020); and the unattended model runs in
  the Herdr watch (ADR-021).
- `docs/consumer-guide.md` — the repo-owner's guide to reading a per-repo
  dashboard.
