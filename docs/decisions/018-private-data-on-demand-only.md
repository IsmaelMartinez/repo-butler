# ADR-018: Private Data Is Rendered Only on Demand, Behind Owner Auth, Never at Rest

Date: 2026-12-09

Status: Proposed

Tracking issue: #523. This ADR records the boundary before any code lands. The
`render-api` facade, the CSP-friendly page shell and the hosted app follow as
separate PRs under the same issue.

Amended: 2026-12-29 — status note and two further readers.

The status stays Proposed: acceptance is the owner's to confirm. Option A (#529) and the `render-api` facade (#527) are merged. The hosted app is tracked in #523 and was not checked for this note. Section 5 has the app pin a release tag, but no tag contains the facade yet (the latest release, v1.1.3, predates it). Section 1 has `private-watch.js` deliver to the private repo, but this repository's App holds only `issues: read`, so GitHub refuses the write until #428 is settled.

Section 2 names two places for private views. There are two more local readers (#544). Both use the owner's token and refuse to run in CI, and unlike Option A they print to standard output, not to a cache directory:

- `scripts/gold.js <repo>` prints a repo's health and critical and high alerts. The `repo-butler-gold` skill runs it inside an agent session, and may then open PRs on that private repo. The skill keeps the repo's name, its alerts and anything read from it to that conversation and that repo, and forbids merging without the owner naming the PR.
- `scripts/herdr.js private` prints private rows for the desktop panel, which holds them in memory only. They never join `json`, `tokens`, `status` or `watch`.

Through Gold, private alert data therefore enters a model session, and so reaches the model provider. Sections 1 to 4 do not cover that. Whether it is acceptable, and on what terms, is for the owner to decide; this record does not. Unattended model runs are covered by [ADR-021](021-unattended-model-runs-in-herdr.md).

## Context

repo-butler is a public repo, so it has three world-readable sinks: the GitHub
Pages dashboard, the `repo-butler-data` snapshot branch and the Actions run
logs. A private repo name reaching any of them is a permanent disclosure
(AGENTS.md, private-repo monitoring).

PR #347 tried to bring private repos into the governance pipeline and tag the
results `private: true`. An adversarial review found 14 live disclosure paths,
because shared carriers (`context.repoDetails`, `context.governanceFindings`)
reach the dashboard, the IDEATE prompt and the PROPOSE soak ledger without
passing through any filter. The lesson was that **redaction applied to a shared
carrier is a convention, and conventions lose.** The only design that holds is
one where private data never enters a process that can write to a public sink.

The owner still wants to "log in" and see private-repo health. #523 compared
four ways to do it:

- **A. Local-only views.** The owner renders private data on their own machine
  with their own token. Nothing reaches any sink.
- **B. Client-side authenticated dashboard on Pages.** The browser fetches
  private data at view time. It needs either a token pasted into a page that
  loads third-party script, or an OAuth backend anyway, and it means a second
  rendering stack in the browser.
- **C. Private data rendered into a private location** and read by the public
  page. Private Pages needs Enterprise Cloud, the public JS would have to know
  the private location, and it inherits B's token-in-browser risk plus a second
  scheduled pipeline.
- **D. Hosted backend with hand-rolled GitHub OAuth.** Rated XL: sessions,
  allow-list, secrets and hosting all built and maintained here.

The owner then proposed **option E**: D with the hard parts bought rather than
built. Clerk provides sign-in and sessions, Vercel provides hosting (a pattern
the owner already runs elsewhere), and the app lives in its own private repo and
imports repo-butler's renderers. A set of spikes on 2026-12-09 checked that the
renderers import cleanly into a Next.js server route, that a zero-dependency
GitHub App token mint works, which Vercel defaults would persist or expose data,
and how many API calls a view costs. The figures are about 23 calls per repo and
about 7 seconds for a handful of repos. The controls below come from those
spikes.

## Decision

### 1. Nothing private is computed in repo-butler's Actions

No workflow in this repo reads, renders or stores private-repo health data
beyond what `private-watch.js` already does (count, never name, deliver to the
private repo itself). This rule covers every phase, every workflow, and the
`repo-butler-data` branch. A "private" variant of the scheduled pipeline is out
of scope, whatever filtering it promises.

### 2. Private views are rendered on demand, in one of two places

- **Option A, locally:** a script or MCP tool on the owner's machine using the
  owner's own token. Output goes to a user cache directory, never `reports/` or
  the data branch. It refuses to run under `CI` or `GITHUB_ACTIONS`.
- **Option E, hosted:** a separately hosted app in a **private** repo,
  authenticated to the owner alone. It consumes repo-butler as a dependency
  through a pure `render-api` surface (section 5), and has no write path back
  into this repo.

Both may exist. A comes first because it needs no new infrastructure.

### 3. Data is live, per request, and never at rest

The hosted app fetches private data **per request** from the GitHub API, and the
data lives only in that request's memory. An optional in-process memo of at
most 60 seconds is allowed to absorb reloads. Nothing else may hold the data:

- no disk writes, no ISR or static prerender, no Next.js Data Cache, no Vercel
  KV, Blob or Edge Config;
- no log line containing a private repo name, package name or alert detail
  (status codes and counts only, the same rule as `private-watch.js`);
- no third-party telemetry (Sentry, Vercel Analytics or Speed Insights, the
  Vercel Toolbar).

The token is a **GitHub App installation token** for a new App that has
read-only permissions and is installed on the private repos only. It is minted
per request (JWT `iss` = the App's Client ID) and downscoped to read permissions
when it is minted. Only the token itself may be cached, in memory, until it
expires. The permissions are Metadata, Contents, Issues, Pull requests, Actions,
Dependabot alerts, Code scanning alerts and Secret scanning alerts, read-only.
Administration read is optional and only adds traffic. The automated-security-fixes
state (`GET /repos/{owner}/{repo}/automated-security-fixes`) needs Administration
*write* (see `getAutomatedSecurityFixesState` in `src/github.js`), which a read-only
App will never hold, so the private view always renders autofix as unknown (`null`).

### 4. The owner check is in code, at the proxy and at every handler, and fails closed

Clerk's sign-in is not the authorisation decision. A `requireOwner()` check
compares the signed-in Clerk user id **and** the linked GitHub account's numeric
id against `OWNER_CLERK_USER_ID` and `OWNER_GITHUB_ID`. The provider name is
normalised, because Clerk reports both `oauth_github` and `github`. The check
runs in the proxy **and again in every data handler**, so a proxy bypass
(CVE-2025-29927 was one) does not expose data. A missing key or owner id returns
503, never a page: the app fails closed. Clerk runs GitHub-only, in Restricted
(invite-only) sign-up mode.

### 5. `src/render-api.js` is a cross-repo API

The hosted app imports repo-butler as a git dependency pinned to a release tag,
through a `package.json` `exports` entry (`./render`) that points at
`src/render-api.js`. The facade re-exports only side-effect-free pieces: the
client factory, the repo mapper, the portfolio data fetcher and the renderers.
The exports map blocks deep imports into `src/`.

That makes the facade's signatures a contract with another repo. A change to an
exported name, parameter or option default needs a tagged release and a note in
the release, like any other published API. Its tests pin the contract: an import
under Node's permission model, a log-sentinel test with a mutation check, and
byte-equal public output. The public dashboard keeps calling the same functions,
so the hosted view picks up renderer improvements when the pin is bumped.

### 6. Rejected alternatives

| Alternative | Why rejected |
| --- | --- |
| B, client-side dashboard on Pages | Token in the browser next to CDN script, a second rendering stack, and an OAuth backend needed anyway. |
| C, private render location | Private Pages needs Enterprise Cloud; inherits B's token risk; a second scheduled pipeline. |
| D as written (hand-rolled OAuth) | Sessions, allow-list and secret handling built and owned here. E buys them. |
| Clerk Allowlist as the gate | Paid, and matches emails or domains rather than accounts. The in-code id check is the real control. |
| Fine-grained or classic PAT | Long-lived, tied to the owner's whole account, and usually broader than read-only. |
| Reusing repo-butler's existing App | It is write-capable, and #428 shows it cannot read most private repos anyway. |
| Vercel Data Cache, ISR, KV | All are data at rest on a platform outside this repo's rules. |
| Sentry, analytics, Toolbar | Each ships request context, and possibly page content, to a third party. |

### 7. Controls

| Sink or risk | Control |
| --- | --- |
| Vercel runtime and request logs | Retained 1 hour on Hobby (1 day on Pro). Handlers log status only, and the client runs with `redactPaths`. Repo names appear in URL paths (`/dash/<name>.html`) until those become opaque ids, a known gap accepted for now because the logs are private to the owner's account and short-lived. |
| Build output | Vercel exposes env vars at build time, so a page that fetches during build bakes private data into the deployment. Controls: a build-phase guard that refuses to fetch, `force-dynamic` on every route, and a CI assert that the prerender manifest is a subset of `{/, /_global-error, /_not-found}`, plus a sentinel grep of the build output with a mock API up. |
| Preview deployments | Disabled with `git.deploymentEnabled: {"**": false, "main": true}`. `"*"` is not enough, because the glob does not match `/` in branch names. Secrets are scoped to Production. |
| Unauthenticated reach | Vercel "All Deployments" authentication sits in front of Clerk as an extra layer. |
| Caches and proxies | `Cache-Control: private, no-store` on every response. |
| Search engines | `X-Robots-Tag: noindex` and a disallow-all `robots.txt`. |
| Referrer leakage | `Referrer-Policy: no-referrer`, so names in URLs are not sent to other sites. |
| Script injection | Strict nonce-based CSP. Chart.js is pinned with SRI. The page shell must have no inline event handlers. |
| Dependency names to third parties | Libyear is disabled in the hosted view, because it would send private dependency names to public package registries. |
| API fan-out | A concurrency limit on the data fetcher (an unbounded view peaked above 80 in-flight requests) and a cap on rate-limit waits, so a view cannot hang on a 120-second retry. |
| Silent degradation | An auth preflight (`GET /installation/repositories` must succeed) and a high ratio of null fields both render an error, not a page. An invalid token otherwise renders a plausible but mostly empty view. |
| Source disclosure | The app repo is private, so its config, env names and routing are not public. |

## Consequences

- The three public sinks stay untouched. The #347 class of bug cannot recur here,
  because no process that can write to them ever holds private data.
- The hosted app adds one sink outside this repo's rules: the hosting provider's
  logs. It is bounded by the log rule, short retention and owner-only access,
  and is written down here rather than discovered later.
- A cross-repo contract now exists. Renderer refactors in this repo must keep
  `render-api` stable or ship a release, and the hosted app must bump its pin
  deliberately.
- Every view costs live API calls (about 23 per repo), so the view is for
  occasional checks rather than a dashboard left open on auto-refresh. The memo
  and the concurrency limit keep it within rate limits.
- The renderers gain a few options (libyear off, concurrency, rate-limit cap,
  CSP-friendly shell) whose defaults keep the public dashboard's output the same
  byte for byte.

## Verification

- This repo: the existing governance guard in `src/governance.test.js` keeps
  private repos out of the pipeline. The `render-api` PR adds the contract,
  permission-model and log-sentinel tests, each with a mutation check, and a
  test that the public dashboard's output is unchanged.
- Hosted app CI: the prerender-manifest assert and build sentinel grep; vitest
  coverage of the owner-check matrix (signed out, other user, wrong GitHub id,
  missing env → 503, owner → 200) at both proxy and handler.
- First deploy: confirm that preview deployments are not created, responses
  carry the headers above, the CSP reports no violations, an invalid token
  renders an error, and a forced-error run leaves no private name in the
  runtime logs.
