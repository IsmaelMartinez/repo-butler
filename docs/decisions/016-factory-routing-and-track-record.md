# ADR-016: The Factory — Routing Table, Shared Track Record and Work Orders

Date: 2026-12-02

Status: Accepted

Formalises the "your move" factory of
[`2026-11-06-agentic-factory-design.md`](../superpowers/specs/2026-11-06-agentic-factory-design.md).
That design added detectors, a `worker` field and a dispatch step, and left
three things implicit: where each finding goes, where the evidence for
graduation lives, and whether the owner reads findings or the causes behind
them. This ADR makes each of those explicit and checkable. It authorises no new
write: every station below already exists, with the gates it already has.

Amended: 2026-12-29 — three points.

The owner graduates an unattended class by listing it in `REPO_BUTLER_GRADUATED` in `~/.config/repo-butler/config.sh`; nothing reads `factory.graduated`. Of the two classes in section 2, the apply skill acts only on `prune-merged-worktree`. `release-reopen-for-ci` is in the table with no graduated path in the skill, so it always asks.

The cloud ledger id is `cloud:<repo>#<number>@<closed time in epoch seconds>`: one entry per closure, so a PR closed, reopened and merged is judged twice.

Because a prune may run without a per-item yes, the guarded helper (`pruneWorktree` in `src/local-hygiene.js`) must keep these rules. It never uses `--force`. It refuses the main checkout, a detached HEAD, a branch with an open PR, a moved tip, a failed fetch, an unread status, uncommitted changes, ignored paths outside `node_modules`, `dist`, `build` and `coverage`, a nested checkout, a stash on the branch, a live lock, use in the last 24 hours, and work it cannot show has landed or been pushed. It reads the working tree again immediately before removal, because `git worktree remove` deletes ignored files without refusing, and it deletes the branch only with `update-ref` against the expected tip.

## Context

By 2026-12 the butler had eleven deterministic finding types, five places that
can act on a finding (templated apply PRs, settings writes, the lockfile
refresh, the apply skill's agent path and its command path), a local hygiene
audit, and an approvals record that decides when an action class may run
without asking. Three gaps showed up in the 2026-W49 review.

**The route was implied, not stated.** A finding's route was the agreement of
three things nothing checked against each other: the `executor` that
`buildRemediationPlan` returns, whichever `apply.js` action happens to consume
the type, and prose in `skills/repo-butler-apply/SKILL.md`. A new finding type
could ship with no route at all, and the `executor` hint (`manual` for nine of
eleven types) said nothing about which of them actually had a write path.

**The track record lived on one laptop.** `recordApproval` appended to
`~/.local/state/repo-butler/approvals.jsonl`, so it was per machine, invisible
to the pipeline, MCP and the dashboard, and lost with the machine. Worse, the
cloud half of the factory recorded nothing. ADR-007's promotion ladder ("one
class at a time, on its track record") is what `release-cadence` and
`osv-scanner` were waiting on, and no code measured the record they were
waiting for. Whether the owner merged a `repo-butler/apply-<tool>` PR as opened,
edited it first, or closed it unmerged, the outcome was visible only on GitHub.

**Findings were per repo, causes were not.** In 2026-W49, ten findings came
from four causes. sound3fy had three findings (tier-uplift, tier-regression,
open-vulnerability) from one critical `cross-spawn` alert. The same `minimatch`
advisory stalled in betis-escocia and yourear, with one decision (dismiss it as
dev-only) clearing both. Two release PRs were stuck on the same Actions
approval state. A queue of ten rows for four decisions is the "queue that cries
wolf" the factory design names as an anti-goal.

## Decision

### 1. The routing table is data, in `src/factory.js`

`STATIONS` lists every place that acts, with the gates and ADRs it keeps:
`template-pr`, `settings-write`, `lockfile-refresh`, `agent-pr`,
`owner-command`, `worker-skill`, `local-guarded`, and `report-only` for
"nothing acts here". `ROUTES` gives each finding type its executor, the
stations allowed to act on it, and its lane (`portfolio` for a cross-repo
statistic, `state` for a per-repo state finding).

`stationFor(finding, plan)` chooses the one station for a specific finding,
always one of its route's stations. A conditional station is chosen only on the
finding's own evidence. A stalled alert goes to `lockfile-refresh` only when an
npm alert is classified `reachable-by-update`; an open-vulnerability finding
goes to `settings-write` only when Dependabot's automated fixes are known to be
off, never when unknown or paused (the apply action skips a paused repo); release advice goes to `owner-command` only when the
plan carries commands. Anything short of that evidence is `report-only`.
Routing a finding to a station that would then refuse it is the same false
signal the conditional rules exist to stop.

`attachRemediationPlans` writes the chosen station onto every plan as
`remediation.station`. `buildRemediationPlan` keeps deciding the executor and
the change spec; it does not choose the station.

`src/factory.test.js` holds the table to the code. Every type in the schema's
`type` enum must have a route and vice versa. Every route's executor must be
the one `buildRemediationPlan` returns. The schema's `station` enum must be the
station list. Only `standards-gap` may be in the portfolio lane (the ADR-002 and
ADR-011 boundary). Adding a finding type without a route, or changing a route's
station without changing the table, fails CI.

### 2. Action classes and graduation are in the same table

Each action class has a station and a graduation mode:

- `unattended`: may run without a per-item yes, inside an apply run the owner
  started, once the owner lists it in `factory.graduated`. Only
  `prune-merged-worktree` and `release-reopen-for-ci`, as the factory design
  decided; a test pins the set.
- `schedule`: may be promoted onto `apply-schedule`. These are the
  `apply:<tool>` classes, named after the `repo-butler/apply-<tool>` branch.
  Every lockfile-update directory folds into one `apply:lockfile-update` class,
  so a per-directory branch suffix does not split its record.
- `never`: always asks. Merges, release-note posts, owner-move replies and
  agent PRs are here, and no record changes that.

The streak needed is `GRADUATION_STREAK` (8 consecutive unchanged accepts,
reset by an edit or a rejection), unchanged from the factory design.
Graduation stays the owner's config change: code reports readiness and never
graduates a class itself.

### 3. The track record lives on the data branch

`snapshots/track-record.json` holds one entry per judged action:
`{ id, ts, source, actionClass, findingType?, outcome, repo?, item? }`, where
`source` is `cloud` or `local`. There are two producers.

**Cloud.** Each GOVERNANCE run reads the most recently updated closed PRs on
every eligible repo. It derives an outcome for each butler apply or onboarding
PR it has not recorded yet:

- merged by a person with every commit the butler's: `accepted-unchanged`;
- merged by a person with any commit from someone else: `edited`;
- closed unmerged: `rejected`;
- merged by a bot (the scheduled auto-merge lane): `auto-merged`.

`auto-merged` neither extends nor breaks a streak, because no one judged it.
The id is `cloud:<repo>#<number>`, so re-deriving a PR is idempotent and a lost
write is re-derived on the next run while the PR is still on that first page.
`roadmap-update` PRs are excluded, for the reason `butler-pr-audit.js` gives.

**Local.** `scripts/local-hygiene.js record` appends to a local outbox, then
syncs: it reads the ledger, merges the outbox in by id, writes it back, reads it
again, and drops from the outbox only the ids the re-read shows. A failed or
offline sync leaves the entry in the outbox for the next one, so nothing is lost
and nothing is written twice. The token is the owner's own (`GITHUB_TOKEN`, or
`gh auth token`).

**Reading fails closed, and writing is conditional.** An unreadable read is
never treated as an empty one, because the file is accumulated and written
back whole. Two writers share the file, the pipeline and the owner's machine,
so a write is made only against the version that was read
(`store.writeJSONIfMatch`, a strict `putFile` that throws on a stale sha rather
than re-reading it), and a conflict re-reads, merges and tries again, up to
three times. Without that, one writer's entries could be erased by the other
after the outbox had already been emptied. That is the watchlist lesson. `streak`
reads the shared ledger plus any unsynced outbox entries. If the ledger cannot
be read, the class reports `graduated: false`, so an outage can only make the
factory ask more, never less.

**Private repos never reach it.** The data branch is world-readable, and the
local audit walks every checkout, private ones included. A local entry carries
a repo and an item only when the record command can prove the repo public: it
must be a key of the latest weekly portfolio snapshot, which the pipeline builds
from `portfolio.repos` alone and which is already published on the same branch.
An unreadable snapshot proves nothing, so the repo is dropped. A worktree prune carries neither, since its
item is a filesystem path. The streak needs only the class and the outcome.

MCP serves the summary as `get_track_record`. The summary gives each class its
counts, current streak, graduation mode and readiness.

### 4. Work orders are per cause

`src/work-orders.js` partitions each run's findings into work orders. Every
finding belongs to exactly one order, so nothing is hidden by grouping. Three
causes merge findings:

- **One repo, one security cause.** A tier-uplift or tier-regression whose only
  failing gold check is "Zero critical/high security findings" joins that repo's
  open-vulnerability finding, as do its stuck security PRs and its critical or
  high stalled alerts (G13 calls those stalled after 3 days, not 14). Fixing the
  alert fixes all of them.
- **One dependency, many repos.** Stalled-alert entries for the same ecosystem,
  package and classification join across repos. One decision covers them.
- **One release CI state, many repos.** Release advice findings in the same
  blocking CI state (for example `ci-awaiting-approval`) join. The cause is
  usually one setting or token, not each PR.

Every other finding is a single-member order. An order's priority is its
highest member's. Its station comes from the members that are the cause, never
from tier findings that are its consequences: the first of them, by priority,
whose station acts, else `report-only`. Each order names one next action.
Orders are written to `snapshots/work-orders.json` each run, and MCP serves
them as `get_work_orders`. Findings stay the unit of detection and evidence; an
order is the unit the owner reads.

### 5. The owner-move detector ships in soak

Phase 3 of the factory design (`src/owner-move.js`, finding type `owner-move`)
is routed to `worker-skill`, but `stationFor` chooses that station only when the
finding says `soak: false`. While soaking, its priority is capped at medium, so
a report-only list cannot turn the dashboard to "attention". That happens only once the owner sets
`owner-move: dispatch: true` in `.github/roadmap.yml`. Until then its findings
are report-only: they reach the dashboard and MCP, and the owner compares a week
of them against a manual sweep, as the factory design requires.

## Consequences

- A finding type cannot ship without a route, and a route cannot drift from the
  plan builder or the schema without failing CI.
- ADR-007's promotion ladder now has its evidence in one place, readable by MCP,
  and the cloud classes accrue a record without anyone typing anything.
- One more data-branch file is written whole, guarded like the watchlist. It is
  capped at 1,000 entries, oldest first out; a streak needs eight.
- `approvals.jsonl` becomes an outbox. An owner with entries already in it keeps
  them: the next `record` or `sync` uploads them. Before that, entries recorded
  under a private repo name are stripped of the repo, as the rule above says.
- The cloud outcome reads one extra list call per eligible repo per run, plus a
  commit list for each newly closed butler PR. That is well inside the REST
  budget the pipeline uses.
- What is *not* decided here: merging stays per-PR and explicit forever, and no
  class graduates by code.
