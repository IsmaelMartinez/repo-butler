# ADR-020: Unknown Is Never Zero

Date: 2026-12-29

Status: Proposed

This records, as one contract, what most of the code already does. Acceptance is the owner's to confirm.

## Context

Many defects here have had one shape: a read that failed, or stopped at a limit, was carried on as an empty list, a total or an all-clear. The rule against it is written per module in `AGENTS.md`, and for single areas in [ADR-016](016-factory-routing-and-track-record.md) and [ADR-018](018-private-data-on-demand-only.md). Nothing states it for the portfolio as a whole, so a new surface has nothing to be checked against.

## Decision

A reading that failed, was not made, was capped or was truncated is reported as unknown. It is never reported as zero, empty, compliant or all clear.

- A reading has three outcomes: a value, a proven absence, or unread. Absence needs proof, such as a 404 or a listing read to its end.
- A capped count is shown as a lower bound ("N+") or left out.
- A surface with an unread input withholds the all-clear and says what it could not read.
- Anything that writes or deletes, and depends on the reading, fails closed: it skips or holds, and says so.
- A consumer carries the unknown through. A `null` that becomes `0` or `[]` on the way breaks the contract, however carefully the fetcher kept it.

### What a degraded run may consume

A baseline, cursor or report hash is what stops the next run doing the work again, so it advances only once the outcome is recorded. A failed provider probe skips the model work and leaves the run red; a roadmap that cannot be read holds the baseline; a monitor cursor does not move without a usable model, or when triage throws; and after a failed probe or phase the report hash is overwritten so that a later run regenerates. The detail and the incidents behind it are in the `index.js`, `update.js` and snapshot notes in [`AGENTS.md`](../../AGENTS.md#architecture), and are not repeated here.

## Known limits

- The governance audits report the repos they could not read only to the portfolio page. The list is not stored, so `get_governance_findings`, the Herdr panel and a briefing can read a failed audit as clean. This is the example of a surface that dropped the unknown: the detector kept it and the consumers after it never received it. A fix is being made on a separate branch and is not part of this record.
- The open-PR triage counts and the median time to close are still computed from samples of 200 (#563).
- `OBSERVE` reads open issues, closed issues and merged PRs with a cap of 200 and stores the counts as plain numbers; only the merged-PR cap is logged.
- A monitor triage answer that cannot be parsed yields no verdicts, and the cursor still advances, so those events are not triaged again.
- Release advice treats unreadable fixed alerts, release-ready issues or packaged directories as none, and the advice does not say so (#569). The loss is a missed "release now" and, for unread issues, a missed reminder that some are still labelled `release ready` after a release.
- The Dependabot rebase nudge fails open on purpose: if it cannot read a PR's comments or CI history it posts its comment, because the worst case is a redundant comment.

## What a new surface must do

1. Say what each input looks like when it is unread, and keep that distinct from empty in whatever it stores or returns, including to the next consumer.
2. Show the unknown to the reader: no total, tick or "none" over an input it did not read in full.
3. Before a write or deletion, require the reading to be present. Fail-open behaviour needs a stated reason and a harmless worst case.
4. Consume a baseline, cursor or cache key only after the result is recorded.
5. Test the failed read and the capped read, not only the empty one.

## Consequences

Every new fetcher and consumer has more states to carry, and a broken credential leaves runs red or work held until someone fixes it. That is the price of a dashboard whose "none" can be believed.
