# ADR-020: A Memory for the Butler: Record First, Lookup Second, Lessons Last

Date: 2026-12-22

Status: Accepted for the record. The lookup and its uses are planned, each in its own PR.

## Context

The butler keeps its latest state and twelve weekly snapshots. It keeps almost
nothing about what it proposed, what was decided, or what shipped, so each run
judges as if it were the first. Two results, measured in December 2026:

- **Repeated ideas.** Of 71 ideas from 27 weekly runs, 30 restated an open
  issue. All 30 of those issues were listed in the prompt of the run that
  repeated them, so a longer prompt alone is not the answer.
- **A roadmap out of sync.** Of 134 merged `feat` PRs in this repo, `ROADMAP.md`
  does not mention 47, and it cites a PR number that does not exist.

## Decision

Memory has three layers. Each has to prove useful before the next is built.

1. **Record.** Append-only events (`proposed`, `decided`, `shipped`, `released`,
   `declined`, `reopened`), written by code and never by a model, each with a
   link to its source. A rebuild from GitHub gives the same GitHub events.
2. **Lookup.** Given an idea, finding or question, return the related events to
   whoever is judging: the council, a check after IDEATE, or a session through
   MCP. It informs and never rejects anything by itself.
3. **Lessons.** Summaries drafted by a model and approved by the owner. Not
   started unless the first two earn their keep.

### The record

- One file per month, `snapshots/record-YYYY-MM.json`, and the position of each
  repo in `snapshots/record-state.json`. A single file would already be over the
  1 MB the Contents API returns. Files sit directly in `snapshots/` because
  absence cannot be proved in a folder that does not exist yet.
- Every write is conditional on the version read. Months are written before
  positions, so an interrupted run is read again rather than lost.
- It holds a defined part of history. It leaves out dependency bumps, the
  butler's own roadmap PRs, and issues from other people unless a PR answered
  them or the owner declined them.
- A release is identified by GitHub's number for it, not by its tag, so a tag that
  has to be hidden never changes an id.
- `answers` holds only GitHub's closing references, and for a release the pull
  requests its notes name. In a sample of 30 plain
  mentions, 7 were the thing answered, so mentions are not links.
- The track record (ADR-016) stays a separate file, because it decides what may
  run without asking and must not depend on this one.
- The owner starts it with `scripts/record-backfill.js`. Until then the
  collector does nothing.

### Privacy

The data branch and the Actions logs are public. Only public repos enter the
record. It stores a cleaned title, a role instead of a login, and never a body.

- **One way in.** Everything is written by one function, `publish()`. Just before
  writing it asks GitHub which repos are public and reads which are withdrawn,
  and takes every other name out of titles, links and addresses. If it cannot
  find out, or the list of private repos cannot be shown to be complete, it
  writes nothing and the same changes are read again next time.
- **The way out.** A repo that turns private, or that the owner withdraws, is
  marked first and swept from the files second. A writer looks at the markers
  again after writing and takes out what it added for a repo marked meanwhile.
  The marker keeps the repo's recorded name until a sweep made more than an hour
  later succeeds, in case a writer died before looking. Only the owner can lift
  the owner's own marker.

What this does not cover:

- The branch's git history still holds what was there, that name included.
- A private repo outside the App's installation is unknown to the daily run, so
  its name is masked only after `<owner>/`.
- A public fork or archived repo has no entry to withdraw. If it turns private,
  readers hide its name, but titles stored earlier keep it.
- A repo named with one ordinary word stays in stored titles; readers hide it.

## How the lookup was chosen

The questions came from two sources: a public set of duplicate reports labelled
by maintainers (GitBugs), and this portfolio's own history, labelled blind by two
readers who agreed on 93% of 1,879 candidates. Half was sealed, the comparisons
were written down first, and the engines ran on it once with frozen settings.

Share of related items found in the top five, on the sealed half:

| Engine | Public | Own |
|---|---|---|
| Title similarity, as used today | 30% | 24% |
| Keyword search in plain JavaScript | 56% | 52% |
| SQLite FTS5, built into Node | 57% | 48% |
| Keyword search plus a small embedding model | 62% | 57% |

- A dependency had to gain at least 5 points on both sets. The embedding model
  gained 5.5 and 4.6, for 43 packages and 475 MB, so the zero-dependency rule
  stands and the plain JavaScript search is the choice.
- Blocking repeats automatically failed. At the threshold set in practice, 6% of
  new items were flagged against a limit of 5%, and 37 of 300 repeats were caught.
- Searching titles alone loses 14 points on our own history. The lookup PR must
  decide which text to index without copying other people's words to the branch.

The limits are real: our own set has 115 answerable and 51 new items in the
sealed half, and only 15 of the answerable ones are ideas.

## Consequences

- The roadmap's "Shipped" list can be generated from the record. Hand-written
  notes and "Next Up" stay the owner's.
- About 41 early ideas were never saved and cannot be recovered. From now on the
  outcome of every generated idea is kept.
- Few links are explicit: none of the 134 `feat` PRs formally closes an issue.
  The record often knows what shipped and not why.
- If #426 retires IDEATE, `src/record-ideas.js` goes with it and the rest stays.
