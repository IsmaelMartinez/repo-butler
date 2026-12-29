# ADR-021: Unattended Model Runs in the Herdr Watch

Date: 2026-12-29

Status: Proposed

The owner has not accepted this record.

## Context

`scripts/herdr.js watch`, which the Herdr plugin and the desktop panel both run, starts `claude -p` on a new alert with nobody watching, under the owner's logins. The run reads text other people write, such as issue and PR comments, so it has to be assumed that the text can try to steer it.

## Decision

The analysis run stays confined as `analyse` in `scripts/herdr.js` sets it up:

- no user, project or local settings (`--setting-sources ""`), so none of the owner's permission grants are inherited;
- one MCP server, repo-butler (`--strict-mcp-config`), and Bash as the only built-in tool (`--tools Bash`);
- `--permission-mode dontAsk`, with an allow-list of six repo-butler read tools and `gh issue view`, `gh pr view`, `gh pr list`, `gh run list` and `gh run view`;
- no saved session, one run at a time, stopped after 10 minutes (9 from the desktop panel).

Its answer becomes the text of a notification. Nothing executes it. `--no-analyse` turns the run off.

Loosening any of this, by adding a tool, a command, an MCP server or a settings source, or by changing the permission mode, is a decision to be recorded here, not a tidy-up. No test holds these flags.

## Consequences

These flags limit what the run can do more than what it can read, so its input is treated as untrusted and its answer as text for the owner, never as an instruction. Narrowing what it may read is open for the owner to decide.
