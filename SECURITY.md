# Security Policy

Repo Butler runs as a GitHub Action with cross-repo write capability. This document covers the trust model, the boundaries we enforce, and how to report a vulnerability.

## Reporting a vulnerability

Please report security issues privately via [GitHub Security Advisories](https://github.com/IsmaelMartinez/repo-butler/security/advisories/new) rather than as public issues. Include reproduction steps, the affected commit or version, and the impact you observed. We aim to acknowledge reports within five working days.

Do not open public issues or PRs for security problems. If a vulnerability is already public elsewhere (e.g. an upstream CVE), open a regular issue and link the advisory.

## Threat model

The butler holds three categories of credential at runtime:

GitHub App credentials (`APP_ID`, `APP_PRIVATE_KEY`). The private key is the highest-value secret the project holds: it mints the installation token below, so compromising it grants write access to every repo the App is installed on, for as long as the key is valid. It is stored as a GitHub Actions secret and is never read by application code — only `actions/create-github-app-token@v3` consumes it.

A GitHub App installation token, generated per-run from those credentials and scoped to the App's installations across the portfolio. This token can read and write repos, open PRs and update branches on every repo where the App is installed, within the permissions each workflow requests. It is the most privileged credential in the process and the most attractive runtime target, but it is not stored anywhere and expires with the run.

LLM provider keys (`GEMINI_API_KEY`, `CLAUDE_API_KEY`), used to call hosted LLMs for the ASSESS, UPDATE, IDEATE, and MONITOR phases. Compromise leaks API quota and could be used to exfiltrate prompt content but does not grant access to the portfolio.

`APP_ID`, `APP_PRIVATE_KEY`, `GEMINI_API_KEY` and `CLAUDE_API_KEY` are stored as GitHub Actions secrets; the installation token is not. Workflow files reference them by name and never echo them. The CI workflow runs a secret-leak grep over the code in `src/`, `scripts/` and `skills/` looking for hardcoded credentials — patterns `AIza`, `sk-ant-`, `sk-[a-zA-Z0-9]{40}`, `github_pat_`, classic GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`), AWS access key IDs, Slack tokens, and private-key headers, the last of which covers `APP_PRIVATE_KEY` being pasted into a file. `safety.js` and test files are excluded because they contain detection patterns and fixtures. Runtime output validation in `safety.js` blocks the same families (plus password assignments and script injection) and is applied to all LLM output before it reaches GitHub.

## Trust boundaries

The butler treats two categories of data as untrusted: repo content read via the GitHub API (issue titles, PR descriptions, comments, README content, label names, contributor names) and any external HTTP response — today that means LLM provider replies and the package-registry JSON `libyear.js` reads from npm, PyPI and crates.io. Registry fields reach the world-readable `repo-butler-data` branch and the rendered dashboard, so any new render site for them must escape, as `report-repo.js` does.

`src/safety.js` is the only module allowed to interpolate untrusted data into LLM prompts or GitHub-bound output. Every prompt-building function (`buildIdeatePrompt`, `buildAssessPrompt`, `buildSectionEditPrompt`) wraps external data in `BEGIN/END REPOSITORY DATA` delimiters with a defence preamble against prompt injection. `sanitizeForPrompt()` strips known injection patterns before LLM ingestion.

For LLM output going back to GitHub, `safety.js` enforces a context-aware URL allowlist (core hosts always permitted, docs hosts only in roadmap context), blocks `@mention` patterns, runs API-key detection, applies XSS prevention, and caps lengths. Every phase that writes to GitHub MUST pass output through these validators. The allowlist covers every shape GitHub renders as a link, not only `http(s)://`: a bare `www.` host, a protocol-relative `//host` target and any other `scheme://` are checked or rejected, and a URL that does not parse is rejected rather than skipped. A mention is any `@handle` not preceded by a word character, which is GitHub's own rule, so `(@user)` and `**@user**` are caught; the one exemption is a handle quoted inside a closed inline code span without leading whitespace, such as a scoped package name.

Every job has a `timeout-minutes`, and every GitHub API and LLM request carries its own timeout (`REQUEST_TIMEOUT_MS` in `github.js` and `providers/base.js`), so a stalled connection cannot hold a runner, and the credentials in its environment, for the six-hour default.

Every outbound host is fixed in code: the GitHub API, the configured LLM provider, and the three package registries `libyear.js` queries for dependency freshness (`registry.npmjs.org`, `pypi.org`, `crates.io`). No host is ever taken from repository content, which is what removes the classic SSRF shape. The registry *paths* are still built from target-repo dependency names, so that interpolation — not the host — is where to look when auditing this surface. See the ROADMAP's retired Phase 8 entry for the one integration that did discover a host from repo content, and when it was removed.

Repo names are interpolated into generated YAML files by the `Governance Apply` workflow. To prevent template injection via a malicious repo name, every name is validated against `^[a-zA-Z0-9._-]+$` before any template generation. Names that fail are skipped with a warning.

## The `repo-butler-data` branch

All persistent state — snapshots, governance findings, monitor events, report cache keys — lives on a `repo-butler-data` orphan branch in this repository. It is not protected and not backed up; treat it as a cache that can be regenerated. Because it is unprotected, anything read back from it is untrusted input: check its type (`src/data-trust.js`) or escape it before it is rendered. The MCP server (`src/mcp.js`) reads it via `git show`, never via the GitHub API, so MCP clients have local read access only.

The dashboard is published to GitHub Pages from the `reports/` tree on the data branch. Pages is public — anyone on the internet can read your portfolio's repo names, languages, vulnerability counts, and commit activity. For this reason, `observe.js` deliberately filters out private repos returned by privileged endpoints before classification. If you need to dashboard a private portfolio, deploy a private fork rather than relying on the public Pages output.

## Cross-repo writes

The butler opens PRs on other repos in three places: `onboard.js` (AGENTS.md or CLAUDE.md consumer guide), `apply.js` (governance remediation templates), and the `update.js` roadmap PR (in this repo only). All cross-repo writes are gated:

Governance Apply runs two ways. `apply.yml` is manual-dispatch only and defaults to dry-run (any value other than the literal string `'false'` is treated as dry-run, fail-closed). `apply-scheduled.yml` runs on a weekly cron that writes live, but only for the finding classes allow-listed in `apply-schedule` in `.github/roadmap.yml` (and, on that cron, squash-merges the butler's own green PRs for the classes listed in `apply-automerge`); a manual dispatch of it still defaults to dry-run. Each tool is capped per run at the `max-apply-per-run` input (default 5), which a templated tool's `apply-cap` entry in `.github/roadmap.yml` can override for that tool, and repos are processed in batches of 3 to stay under GitHub's 30-req/min secondary rate limit. Both paths refuse to run unless `config.limits.apply_enabled` is the boolean true. Before opening a PR, apply reads the target branch's PR history (`repo-butler/apply-{tool}`) and skips a repo whose apply PR is still open or was closed unmerged within the cooldown.

Auto-onboard runs at the end of the daily pipeline and only acts on repos where neither `AGENTS.md` nor `CLAUDE.md` carries the `repo-butler` marker — it cannot retarget existing onboarded repos.

## Permissions required

In this repository each workflow mints its own GitHub App token with named permissions, so a job carries only what it uses. `src/workflow-permissions.test.js` checks this.

| Workflow | App token permissions |
|---|---|
| `self-test.yml`, `weekly-ideate.yml` | `contents: write`, `pull-requests: write`, `issues: read`, `administration: read`, `security-events: read`, `vulnerability-alerts: read`, `secret-scanning-alerts: read` |
| `apply.yml`, `apply-scheduled.yml` | `contents: write`, `pull-requests: write`, `workflows: write`, `administration: write`, `vulnerability-alerts: read` |
| `onboard.yml` | `contents: write`, `pull-requests: write` |
| `monitor.yml` (this repository only) | `contents: write`, `issues: read`, `pull-requests: read`, `security-events: read`, `vulnerability-alerts: read`, `secret-scanning-alerts: read` |

The apply token is the widest: it can push workflow files and change repository settings on every repo the App is installed on. The Pages deploy job uses the workflow's own token with `pages: write` and `id-token: write`.

Filing issues (PROPOSE, and the private watch's tracking issue on each private repo) needs `issues: write`, which the workflows here do not request.

This repository's own App holds only `issues: read` ([#428](https://github.com/IsmaelMartinez/repo-butler/issues/428)), so GitHub refuses the private watch's tracking-issue writes. A run with a finding it cannot deliver shows a warning on its summary page, with a count and no repository name.

The default `GITHUB_TOKEN` cannot read Dependabot alerts (lacks `vulnerability_alerts: read`) and cannot list repos across an owner's portfolio. Use a GitHub App token (`actions/create-github-app-token`) for production deployments.

## What we do not protect against

The butler is designed for a single-owner trust model: you, your repos, your tokens. It is not hardened against:

- A malicious maintainer with write access to this repo, who could rewrite `safety.js` or the workflows.
- A malicious upstream LLM provider that returns crafted responses designed to exploit a parser bug.
- A compromised GitHub Actions runner.

If you need stronger isolation, run the Governance Apply workflow in a separate locked-down account.

One partial exception to the first point: `monitor.yml` is the only workflow that both holds the App credentials and runs on `pull_request`. On that event it checks out the default branch rather than the PR, so a branch pushed by a token that cannot edit workflow files does not get its code run with those credentials. The installation token it mints is also the narrowest in the project: scoped to this repository only, with read access to issues, pull requests and the three alert scanners and write access to contents (the data branch), rather than everything the App holds across the portfolio. A PR that changes the workflow file itself is not covered. Moving `APP_ID` and `APP_PRIVATE_KEY` into a GitHub Environment restricted to the default branch would cover it, and is a repository setting rather than something this code can enforce.
