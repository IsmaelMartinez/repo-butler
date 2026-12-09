# ADR-017: Workstation Manifest — Public File, Private Overlay, CLI-Only Writes

Date: 2026-12-09

Status: Accepted

Tracking issue: #522. This ADR lands with the first of its PRs (schema,
committed manifest and loader); the drift check, installer, registration flow
and MCP tool follow as separate PRs under the same issue.

## Context

The Claude Code skills, MCP servers and plugins on the owner's workstation were
installed by hand or by `scripts/install-skills.sh`, which knows about this
repo's two skills and the comic mod and nothing else. Nothing recorded what was
*meant* to be installed, so nothing could say what had drifted: a skill linked
to a stale checkout, an MCP server registered by hand and forgotten, a skill
whose source repo had been archived. `src/skill-staleness.js` answers the
staleness question for this repo's own skills only.

Three facts shape the design.

**Some sources are private, and this repo is public.** A committed file here is
a permanent disclosure, by the same rule the private-repo monitoring section of
AGENTS.md applies to the dashboard, the data branch and the Actions logs. A
manifest that named every source would publish private repo names.

**Reading Claude Code's state has side effects through the CLI.** `claude mcp
list` starts every configured server, and `claude mcp get` health-checks the
one it names. User-scope servers are recorded in `~/.claude.json` under
`.mcpServers`, and installed plugins in
`~/.claude/plugins/installed_plugins.json`, so reading those files directly is
the side-effect-free way to compare.

**ADR-006 keeps the MCP mutation surface to `trigger_refresh`.** Installing
software on the owner's machine is a far larger mutation than dispatching a
workflow.

## Decision

### 1. One schema, two files

`schemas/v1/workstation-manifest.v1.schema.json` (JSON Schema 2020-12) defines
a manifest: `version: 1`, a default `owner`, and `entries`, each with a `kind`
(`skill`, `mcp`, `plugin`), a `name` unique per kind, a `source` (`repo`,
optional `owner`, and a repo-relative `path` required for skills and plugins),
a `scope`, `enabled`, and for MCP servers an `mcp` block (`stdio` only in v1:
`command`, `args`, `env`) or for plugins a `plugin` block (`marketplace`,
`marketplaceSource`).

- **`config/workstation.json`** is committed and holds public entries only. It
  must equal its canonical form (entries sorted by kind then name, fixed key
  order, two-space JSON), so a hand edit that reorders it fails CI rather than
  producing noisy diffs.
- **The private overlay** is a local file with the same schema, for entries
  whose source repo is private. It is versioned in a private repo (location to
  be confirmed); the tooling reads it from a configurable local path and a
  missing overlay is normal, for example on another machine. Its entries are
  merged after the public ones, and the same `(kind, name)` in both files is an
  error, not an override, so neither file can silently shadow the other.

A private repo name never goes in the committed file. Every string in it must
also pass `src/safety.js`'s secret detectors, and the validator rejects a
literal `/home/` or `/Users/` path in either file: paths are written with the
placeholders `${REPO}` (the entry's source checkout), `${REPO:<name>}`,
`${HOME}` and `${PROJECTS_DIR}`. An unknown or malformed placeholder, or one
with no value at install time, fails closed rather than expanding to an empty
or literal string. Secrets never go in an MCP `env` block; the server reads
them from the environment.

`src/workstation.js` holds the hand-written validator (`validateManifest`), the
loader (`loadManifest({ path, overlayPath })`), `expandPlaceholders` and
`canonicalise`. `src/workstation.test.js` holds the validator's constants to the
schema's enums, required lists and patterns, as `src/factory.test.js` does for
the routing table.

### 2. Scope

- **`user`**: installed for every session.
- **`{ "repos": [...] }`**: MCP servers and plugins only, installed at local
  scope from each named repo's checkout (the comic mod today).
- **`project`**: committed inside a repo (a skill under `.claude/skills/`, a
  server in `.mcp.json`). Inventory only: the tooling reports it and never
  installs it.

Skills are `user` or `project` scope in v1. Per-repo installation of a skill
(a symlink inside a checkout plus a `.git/info/exclude` line) is deferred. The
drift check still detects skills committed inside cloned repos and reports
them as inventory, so they are visible even though the installer does not
manage them.

### 3. Writes go through the `claude` CLI; reads go to the files

The installer registers MCP servers and plugins only through `claude mcp add`,
`claude mcp remove`, `claude plugin marketplace ...` and `claude plugin
install|update`, run with an argument vector and no shell. It never writes
`~/.claude.json` or the plugin registry. It reads `~/.claude.json` and
`installed_plugins.json` directly, read-only, for the comparison. Skills
remain symlinks into a checkout, with `install-skills.sh`'s existing rules
(never overwrite a non-symlink; replace a symlink that points elsewhere and say
so).

`scripts/install-skills.sh` becomes a thin wrapper over the new installer for
this repo's entries. Registering the repo-butler MCP server from it happens
only behind `--with-mcp`, never silently.

When `gh` cannot see a private source repo (another machine, another user,
logged out), the installer skips that entry with a clear `skip` reason instead
of failing the run.

### 4. MCP stays read-only

ADR-006 holds. The drift check may be exposed as one read-only MCP tool;
installing, uninstalling or registering is never an MCP tool. Changes to the
committed manifest go through a pull request like any other change to this
repo, and are never merged by an agent.

### 5. Reporting states the drift check will use

An MCP server declared at user scope and also in a cloned repo's `.mcp.json`
is reported as `shadowed`, at info level, not as a warning: keeping both is a
legitimate choice. "Could not check" is never reported as "checked, fine", the
same rule the MCP staleness envelope follows.

### 6. Owner-specific by design

The committed manifest describes one owner's workstation, so it is not part of
what the Action offers other adopters. This is the owner-specific end of the
reusable-Action-versus-own-portfolio-tool question in #424: the schema and
tooling are generic, the committed file is not, and an adopter would keep their
own manifest in their own repo.

## Consequences

- What the workstation should have is reviewable, versioned data rather than
  shell history, and drift becomes a computable diff.
- Private entries live outside this repo. A machine without the overlay, or
  without access to the private sources, still installs the public entries.
- Two files with one schema means a duplicate across them must be caught at
  load time; the loader does, and the tests pin it.
- Disabled entries stay as history (`delegate-local`, archived 2026-12-09), so
  the record of what was removed and why is in the file rather than in git log
  alone.
- An authenticated view in which the owner sees private entries and others do
  not is a possible future alternative to the overlay; it would be assessed in
  its own issue against the overlay's simplicity.
