// Thin wrapper around the GitHub REST API using native fetch.
// Zero dependencies — uses Node 22's built-in fetch.

const API_BASE = 'https://api.github.com';

// Upper bound on one request, headers and body together. fetch has no default
// timeout, so a connection that stalls would otherwise hold the run (and the
// installation token in its environment) until the job is killed. A timeout
// rejects with a status-less error, which callers already treat as an
// unreadable answer rather than a reply.
export const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Replace the repo segment of an API path with a placeholder.
 *
 * `/repos/alice/secret-thing/pulls` -> `/repos/alice/<redacted>/pulls`
 *
 * Needed because repo-butler is itself a PUBLIC repo, so its Actions logs are
 * world-readable. Any log line or error message carrying a private repo's API
 * path discloses that repo's existence and name permanently.
 *
 * @param {string} path
 * @returns {string}
 */
export function redactRepoPath(path) {
  return String(path).replace(/^(\/repos\/[^/]+\/)[^/?#]+/, '$1<redacted>');
}

/**
 * @param {string} token
 * @param {{redactPaths?: boolean, maxRateLimitWaitSec?: number}} [options]
 *   `redactPaths` strips the repo name
 *   from retry logs and thrown error messages, and suppresses the response body
 *   (GitHub error bodies echo the repo path back). Pass it for clients that talk
 *   to PRIVATE repos — see private-watch.js. Public callers should leave it off
 *   so logs stay debuggable; there is no reason to blunt them for the 13 repos
 *   whose names are already public.
 *   `maxRateLimitWaitSec` caps how long one rate-limit wait may be: a wait
 *   longer than it throws instead of sleeping. Unset (the pipeline) keeps the
 *   existing up-to-120s-per-attempt wait. For callers with a request deadline,
 *   such as the on-demand private view (ADR-018).
 */
// One check-runs page, strictly (#510). A page whose `check_runs` is not an
// array, whose `total_count` is not a non-negative integer, or that comes back
// empty before the count is reached is unreadable (null), never a complete
// empty list: coercing either field let a malformed 200 end paging as "no
// check runs", which with green statuses read as green — and prCiGreen is a
// merge guard. Returns { batch, done } otherwise.
export function checkRunsPage(cr, collected) {
  const batch = cr?.check_runs;
  const total = cr?.total_count;
  if (!Array.isArray(batch) || typeof total !== 'number' || !Number.isInteger(total) || total < 0) return null;
  if (collected + batch.length >= total) return { batch, done: true };
  if (batch.length === 0) return null;
  return { batch, done: false };
}

function apiMessage(text) {
  try {
    return JSON.parse(text).message;
  } catch {
    return undefined;
  }
}

export function createClient(token, options = {}) {
  const redactPaths = !!options.redactPaths;
  const maxRateLimitWaitSec = options.maxRateLimitWaitSec ?? Infinity;
  const safePath = p => (redactPaths ? redactRepoPath(p) : p);
  // Errors carry the HTTP status as `err.status` (a number) so callers branch
  // on it rather than on the message, whose tail is the server-controlled
  // response body and can mention any status at all. Only the number is
  // attached — never the path or body — so a redacting client leaks nothing
  // through it that its message does not already withhold.
  // GitHub's own `message` field rides along as `err.apiMessage`, for a caller
  // that must tell one 403 or 404 from another. It can echo a repo path, so it
  // is non-enumerable (printing the error never shows it): compare it, never
  // log it.
  const httpError = (message, status, text) => Object.defineProperty(
    Object.assign(new Error(message), { status }), 'apiMessage', { value: apiMessage(text) },
  );
  const headers = {
    'Accept': 'application/vnd.github+json',
    'Authorization': `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function request(path, { method = 'GET', body, params } = {}) {
    const url = new URL(`${API_BASE}${path}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(url, {
        method,
        headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      // Handle rate limiting (429) and distinguish from permission errors (403).
      if (res.status === 429 || res.status === 403) {
        const remaining = res.headers.get('x-ratelimit-remaining');
        const retryAfter = res.headers.get('retry-after');
        const resetTime = res.headers.get('x-ratelimit-reset');

        // 403: check headers to distinguish permission errors from rate limits.
        // GitHub returns rate-limit headers on ALL responses (even 403 permission
        // errors), so we can't rely on header absence. Instead, check if
        // x-ratelimit-remaining is '0' (actual rate limit) or if retry-after
        // is present (secondary rate limit). Anything else is a permission error.
        if (res.status === 403) {
          const isRateLimit = remaining === '0' || retryAfter;
          if (!isRateLimit) {
            const text = await res.text();
            // 403-permission is the LIKELIEST error against a private repo (a
            // token missing vulnerability_alerts scope, say), so this throw is
            // the one that most needs redacting.
            throw httpError(redactPaths
              ? `GitHub API ${method} ${safePath(path)}: ${res.status}`
              : `GitHub API ${method} ${path}: ${res.status} ${text.slice(0, 200)}`, res.status, text);
          }
        }

        let waitMs;
        if (retryAfter) {
          waitMs = parseInt(retryAfter, 10) * 1000;
        } else if (resetTime) {
          waitMs = Math.max(0, parseInt(resetTime, 10) * 1000 - Date.now()) + 1000;
        } else {
          waitMs = (attempt + 1) * 10000;
        }
        const waitSec = Math.min(Math.ceil(waitMs / 1000), 120);
        // Deliberately no `status`, like the retries-exhausted throw below: a
        // rate limit is not an answer, and callers already read a status-less
        // error as an unreadable result rather than a 403 "not available".
        if (waitSec > maxRateLimitWaitSec) {
          throw new Error(`GitHub API ${method} ${safePath(path)}: rate limited (wait ${waitSec}s exceeds the ${maxRateLimitWaitSec}s cap)`);
        }
        console.log(`Rate limited on ${safePath(path)}, waiting ${waitSec}s (attempt ${attempt + 1}/3)...`);
        await new Promise(r => setTimeout(r, waitSec * 1000));
        continue;
      }

      if (!res.ok) {
        const text = await res.text();
        // The response body is dropped when redacting: GitHub error bodies echo
        // the requested path (and sometimes the repo's full_name) back, so
        // including it would defeat the path redaction above.
        throw httpError(redactPaths
          ? `GitHub API ${method} ${safePath(path)}: ${res.status}`
          : `GitHub API ${method} ${path}: ${res.status} ${text.slice(0, 200)}`, res.status, text);
      }

      // Settings writes such as PUT/DELETE automated-security-fixes and
      // vulnerability-alerts (and DELETE rulesets) answer 204 No Content — an
      // empty body that res.json() would choke on. Return null for those rather
      // than throwing a spurious parse error on a successful write.
      if (res.status === 204) return null;
      return res.json();
    }

    // Deliberately no `status`: this is a rate limit, not an answer, and must
    // not read as the 403 "not available" a caller may treat as a real reply.
    throw new Error(`GitHub API ${method} ${safePath(path)}: rate limited after 3 retries`);
  }

  // List endpoints only: every page must be a top-level JSON array. Endpoints
  // that wrap their items (`{ total_count, workflow_runs }`, `{ check_runs }`,
  // `{ repositories }`, …) are paged by hand at their call sites instead.
  //
  // An EMPTY array is the end of the list. A page that is not an array — on
  // the first page or any later one — THROWS (#501) rather than ending the loop
  // with whatever was collected: a 200 that is not a list used to be
  // indistinguishable from "no more items", so a malformed response read as
  // "no open PRs" to detectors that treat silence as evidence. The error
  // carries `status` (the 200 the server answered with) and
  // `code: 'NON_ARRAY_PAGE'`, so status-only handlers record it as a read
  // failure. Its message names the path (redacted under `redactPaths`) and the
  // page number, never the body.
  // `until(page)` returning true ends the listing after that page, for a caller
  // that only needs a sorted list back to a given point.
  async function paginate(path, { params = {}, max = 500, until } = {}) {
    const results = [];
    let page = 1;
    const perPage = 100;

    while (results.length < max) {
      const data = await request(path, {
        params: { ...params, per_page: perPage, page },
      });

      if (!Array.isArray(data)) {
        throw Object.assign(
          httpError(`GitHub API GET ${safePath(path)}: non-array page (page ${page})`, 200),
          { code: 'NON_ARRAY_PAGE' },
        );
      }
      if (data.length === 0) break;
      results.push(...data);
      if (data.length < perPage || until?.(data)) break;
      page++;
    }

    return results.slice(0, max);
  }

  // Fetch file content from a repo (base64-decoded). Pass { ref } to read
  // from a non-default branch/tag/commit.
  async function getFileContent(owner, repo, filePath, { ref } = {}) {
    try {
      const opts = ref ? { params: { ref } } : undefined;
      const data = await request(`/repos/${owner}/${repo}/contents/${filePath}`, opts);
      if (data.content) {
        return Buffer.from(data.content, 'base64').toString('utf-8');
      }
      return null;
    } catch {
      return null;
    }
  }

  // List directory contents. Pass { ref } to list on a non-default branch.
  async function listDir(owner, repo, dirPath, { ref } = {}) {
    try {
      const opts = ref ? { params: { ref } } : undefined;
      const data = await request(`/repos/${owner}/${repo}/contents/${dirPath}`, opts);
      return Array.isArray(data) ? data.map(f => f.name) : [];
    } catch {
      return [];
    }
  }

  // Create or update a file via the Contents API. Auto-discovers the existing
  // sha (on the target branch) when not supplied. Retries once on 409 conflict
  // — typical when overlapping runs race on the same path.
  // `strict: true` makes the write conditional on `sha` (undefined = the file
  // must not exist yet): a 409 or 422 is thrown with code 'CONFLICT' instead
  // of retried against a fresh sha, so a read-merge-write caller can re-read
  // rather than overwrite a concurrent writer's change.
  async function putFile(owner, repo, filePath, content, { branch, message, sha, strict = false } = {}) {
    const apiPath = `/repos/${owner}/${repo}/contents/${filePath}`;
    const encoded = Buffer.from(content).toString('base64');

    for (let attempt = 0; attempt < 2; attempt++) {
      let resolvedSha = sha;
      if (resolvedSha === undefined && !strict) {
        try {
          const existing = await request(apiPath, branch ? { params: { ref: branch } } : undefined);
          resolvedSha = existing.sha;
        } catch (err) {
          if (err.status === 404) {
            // File doesn't exist — first write.
            resolvedSha = undefined;
          } else {
            throw err;
          }
        }
      }

      try {
        await request(apiPath, {
          method: 'PUT',
          body: {
            message: message ?? `chore: update ${filePath}`,
            content: encoded,
            ...(branch ? { branch } : {}),
            ...(resolvedSha ? { sha: resolvedSha } : {}),
          },
        });
        return;
      } catch (err) {
        // On 409 conflict, retry once with a fresh sha lookup. If the caller
        // passed an explicit sha, the retry must also re-discover (a stale
        // explicit sha is exactly the conflict case worth retrying).
        if (strict && (err.status === 409 || err.status === 422)) {
          throw Object.assign(err, { code: 'CONFLICT' });
        }
        if (attempt === 0 && err.status === 409) {
          sha = undefined;
          continue;
        }
        throw err;
      }
    }
  }

  // Delete a file via the Contents API. Looks up the sha first.
  async function deleteFile(owner, repo, filePath, { branch, message } = {}) {
    const apiPath = `/repos/${owner}/${repo}/contents/${filePath}`;
    const existing = await request(apiPath, branch ? { params: { ref: branch } } : undefined);
    await request(apiPath, {
      method: 'DELETE',
      body: {
        message: message ?? `chore: delete ${filePath}`,
        sha: existing.sha,
        ...(branch ? { branch } : {}),
      },
    });
  }

  // Merge a PR via the REST merge endpoint (ADR-007 stage 5). Defaults to a
  // squash merge so a revert is a single clean commit. Pass `sha` to guard
  // against a head that advanced since CI was checked — GitHub 409s if it moved,
  // which is the safe outcome (the auto-merge run skips and retries next pass).
  // Returns { merged, sha }.
  async function mergePR(owner, repo, number, { method = 'squash', sha } = {}) {
    const body = { merge_method: method };
    if (sha) body.sha = sha;
    const res = await request(`/repos/${owner}/${repo}/pulls/${number}/merge`, { method: 'PUT', body });
    return { merged: res?.merged === true, sha: res?.sha };
  }

  // True only when the commit's CI is fully, verifiably green (ADR-007 stage 5
  // auto-merge precondition). Conservative by construction: any check-run that is
  // not completed-success (neutral/skipped tolerated as non-blocking), any failed
  // or pending combined status, or NO CI signal at all → false. Reads both the
  // check-runs API (GitHub Actions) and the combined commit status (legacy
  // statuses / external bots). Returns false on any error.
  async function prCiGreen(owner, repo, ref) {
    const OK = new Set(['success', 'neutral', 'skipped']);
    try {
      // Fetch ALL check-runs. The endpoint returns an object
      // `{ total_count, check_runs }` (not a top-level array), so `paginate()`
      // can't be used — page manually until `total_count` is collected. A single
      // `per_page: 100` call would miss a failing or pending run beyond the first
      // page on a repo with many checks (matrix builds), letting a not-green PR
      // auto-merge. The page cap (10 → 1000 runs) is a runaway backstop.
      const runs = [];
      let complete = false;
      for (let page = 1; page <= 10; page++) {
        const cr = await request(`/repos/${owner}/${repo}/commits/${ref}/check-runs`, { params: { per_page: 100, page } });
        const pg = checkRunsPage(cr, runs.length);
        if (!pg) break;
        runs.push(...pg.batch);
        if (pg.done) { complete = true; break; }
      }
      // Hit the 10-page cap without collecting every run (>1000 check-runs): the
      // full set is unverifiable, so fail closed rather than risk merging past a
      // hidden failing/pending run beyond the cap.
      if (!complete) return false;
      // No `.catch` here: if the combined-status read fails, let it propagate to
      // the outer catch so the function returns false (fail-closed). Swallowing it
      // would let a green check-runs result merge a PR whose statuses are unknown.
      const st = await request(`/repos/${owner}/${repo}/commits/${ref}/status`);
      const statuses = Array.isArray(st?.statuses) ? st.statuses : [];

      // Missing → not green: never auto-merge a head with no CI signal at all.
      if (runs.length === 0 && statuses.length === 0) return false;

      // Every check-run must be completed-success (neutral/skipped tolerated).
      for (const r of runs) {
        if (r.status !== 'completed' || !OK.has(r.conclusion)) return false;
      }
      // When commit statuses exist, the rolled-up state must be success
      // (failure/error/pending → not green).
      if (statuses.length > 0 && st.state !== 'success') return false;

      return true;
    } catch {
      return false;
    }
  }

  // Report a commit's CI as a four-way state, for REPORTING paths that must tell
  // apart the realities `prCiGreen` deliberately collapses.
  //
  // `prCiGreen` above answers one question — "may this be merged?" — and answers
  // `false` for red CI, pending CI, NO CI AT ALL, and an API error alike. That is
  // correct for authorising an irreversible write, and it must not be loosened.
  // But a reporting caller that reads that boolean as "blocked" mislabels every
  // repo with no CI configured (the portfolio actively tracks a `ci-workflows`
  // standards gap) and every PR whose checks are merely still running.
  //
  // So this is a SEPARATE function, not a refactor of prCiGreen: the merge guard
  // keeps its own conservative code path, and nothing here can pressure it to
  // relax. Reads the same two sources.
  //
  // Returns: 'green'   — every check-run completed OK and any statuses rolled up success
  //          'red'     — at least one check-run or status concluded failure
  //          'pending' — nothing failed, but something is still running/queued
  //          'none'    — no CI signal exists at all for this commit
  //          'unknown' — the state could not be read (error, or paging cap hit)
  async function prCiState(owner, repo, ref) {
    const OK = new Set(['success', 'neutral', 'skipped']);
    try {
      const runs = [];
      let complete = false;
      for (let page = 1; page <= 10; page++) {
        const cr = await request(`/repos/${owner}/${repo}/commits/${ref}/check-runs`, { params: { per_page: 100, page } });
        const pg = checkRunsPage(cr, runs.length);
        if (!pg) break;
        runs.push(...pg.batch);
        if (pg.done) { complete = true; break; }
      }
      // Same runaway backstop as prCiGreen; an incomplete read is 'unknown'
      // rather than a guess in either direction.
      if (!complete) return 'unknown';

      const st = await request(`/repos/${owner}/${repo}/commits/${ref}/status`);
      const statuses = Array.isArray(st?.statuses) ? st.statuses : [];

      if (runs.length === 0 && statuses.length === 0) return 'none';

      // Failure dominates: one red check is the answer regardless of what else
      // is still in flight.
      for (const r of runs) {
        if (r.status === 'completed' && !OK.has(r.conclusion)) return 'red';
      }
      if (statuses.length > 0 && (st.state === 'failure' || st.state === 'error')) return 'red';

      // Nothing red — anything unfinished makes the verdict provisional.
      if (runs.some(r => r.status !== 'completed')) return 'pending';
      if (statuses.length > 0 && st.state === 'pending') return 'pending';

      return 'green';
    } catch {
      return 'unknown';
    }
  }

  // Recent CI history for a PR head branch, newest attempt first, capped at
  // `attempts`. One element is one CI *attempt*: every completed workflow run
  // sharing a head SHA and re-run number, shaped
  // `{ sha, attempt, failing }` where `failing` is the sorted set of run names
  // that concluded failure (empty for a clean attempt). Callers compare
  // consecutive attempts to spot a PR that fails identically every time.
  //
  // Deliberately the OPPOSITE polarity to prCiGreen: that one authorises a merge,
  // so an unreadable signal must fail closed. This one can only ever *suppress* a
  // comment, so an unreadable signal fails OPEN — it returns `[]` ("no signal")
  // and the caller keeps its default behaviour instead of a transient API error
  // silently switching the feature off portfolio-wide.
  async function prCiHistory(owner, repo, branch, { attempts = 3 } = {}) {
    try {
      // Branch-scoped so the history spans previous head SHAs, which the
      // per-commit check-runs endpoint cannot express. `status: completed` drops
      // in-flight runs: a pending run is not yet evidence of anything.
      const res = await request(`/repos/${owner}/${repo}/actions/runs`, {
        params: { branch, status: 'completed', per_page: 100 },
      });
      const runs = Array.isArray(res?.workflow_runs) ? res.workflow_runs : [];
      // Group by head SHA + re-run number: the several workflows triggered for one
      // revision (CI, CodeQL, …) are a single attempt, not several. The API already
      // returns newest-first; sort defensively so the grouping order is not
      // load-bearing on response ordering.
      const byAttempt = new Map();
      const ordered = [...runs].sort(
        (a, b) => (Date.parse(b?.created_at) || 0) - (Date.parse(a?.created_at) || 0),
      );
      for (const r of ordered) {
        if (!r?.head_sha) continue;
        const key = `${r.head_sha}#${Number(r.run_attempt) || 1}`;
        if (!byAttempt.has(key)) {
          byAttempt.set(key, { sha: r.head_sha, attempt: Number(r.run_attempt) || 1, failing: [] });
        }
        if (r.conclusion === 'failure') byAttempt.get(key).failing.push(String(r.name ?? ''));
      }
      return [...byAttempt.values()]
        .slice(0, attempts)
        .map(a => ({ ...a, failing: a.failing.sort() }));
    } catch (err) {
      // Under redactPaths the repo and branch stay out of the line (the branch
      // can name anything); err.message is already path-redacted by request().
      console.log(redactPaths
        ? `prCiHistory: cannot read CI history for <redacted> (${err.message.slice(0, 80)})`
        : `prCiHistory: cannot read CI history for ${owner}/${repo}@${branch} (${err.message.slice(0, 80)})`);
      return [];
    }
  }

  return { request, paginate, getFileContent, listDir, putFile, deleteFile, mergePR, prCiGreen, prCiState, prCiHistory };
}

// True if the repo has an ACTIVE repository ruleset carrying a `copilot_code_review`
// rule (GitHub Copilot automatic code review). The rulesets list omits rule
// bodies, so each active ruleset's detail is fetched and scanned for the rule;
// the list is paginated so a repo with many rulesets cannot hide the match.
// Single source of truth shared by the code-review-bot governance detection
// (report-portfolio-data.js) and the settings-apply idempotency guard (apply.js), so
// both agree on what "Copilot review already enabled" means. Detects repo-level
// rulesets only (org-inherited rulesets are not surfaced).
//
// TRI-STATE: true / false / null, where null means "could not determine".
// `false` used to absorb every failure, which made a transient error state the
// strongest available claim — that the repo has NO code-review bot — to a
// governance detector that then reported a gap, and to an apply guard that
// reads it as permission to write. Only an actually-completed scan may say
// false. See the `ci` tri-state in report-portfolio-data.js for the same rule
// applied to a count.
export async function hasActiveCopilotReviewRuleset(gh, owner, repo) {
  let rulesets;
  try {
    rulesets = await gh.paginate(`/repos/${owner}/${repo}/rulesets`, { max: 200 });
  } catch {
    return null;
  }
  // An unexpected shape is not an absence of rulesets; we simply cannot read it.
  if (!Array.isArray(rulesets)) return null;

  // The scan stays inside a try. Converting this function to tri-state moved
  // the loop out of the original outer try, which quietly made it non-total: a
  // null element in the array (a sparse page, a test double) would throw on
  // `rs.enforcement` and propagate, and BOTH report-portfolio-data call sites sit
  // bare inside a Promise.all with no .catch — so one malformed page would
  // abort the entire REPORT/GOVERNANCE run for every repo instead of degrading
  // one field. It must still degrade to a value; that value is now null.
  try {
    let anyDetailUnread = false;
    for (const rs of rulesets) {
      if (rs?.enforcement !== 'active') continue;
      try {
        const detail = await gh.request(`/repos/${owner}/${repo}/rulesets/${rs.id}`);
        if (detail && Array.isArray(detail.rules) && detail.rules.some(rule => rule.type === 'copilot_code_review')) {
          return true;
        }
      } catch {
        // A single ruleset's detail failing (transient/permissions) must not
        // abort the scan — a later active ruleset may still carry the rule, and
        // finding it is still a definitive `true`. But if the scan ends without
        // one, an unread ruleset is exactly where the rule could have been, so
        // the answer is unknown rather than false.
        anyDetailUnread = true;
      }
    }
    return anyDetailUnread ? null : false;
  } catch {
    return null;
  }
}

// Whether merging into `branch` requires at least one status check (#440), from
// either source GitHub enforces: an active ruleset (`/rules/branches`, which
// already resolves every ruleset applying to the branch) or classic branch
// protection. Both are needed — on 2026-10-07 six of the fourteen portfolio
// repos required their checks through classic protection alone, so a
// ruleset-only read would have reported them unguarded.
//
// TRI-STATE, for the reason hasActiveCopilotReviewRuleset gives: `false` is a
// claim that auto-merge can land a PR before CI, so it needs both reads to
// have completed and found nothing. A ruleset-only branch reports
// `protected: true` with empty contexts, so an empty classic list is a real
// answer; a missing `protection` object is not.
export async function requiresStatusChecks(gh, owner, repo, branch) {
  const nonEmpty = list => Array.isArray(list) && list.length > 0;
  // Encoded: `release/next` resolves either way (verified 2026-10-07), but a
  // `#`, `?` or `%` in a raw name would end or mangle the path.
  const ref = encodeURIComponent(branch);
  const [viaRuleset, viaClassic] = await Promise.all([
    gh.paginate(`/repos/${owner}/${repo}/rules/branches/${ref}`, { max: 200 })
      .then(rules => (Array.isArray(rules)
        ? rules.some(rule => rule?.type === 'required_status_checks'
          && nonEmpty(rule.parameters?.required_status_checks))
        : null))
      .catch(() => null),
    gh.request(`/repos/${owner}/${repo}/branches/${ref}`)
      .then(b => {
        if (b?.protected === false) return false;
        const rsc = b?.protection?.required_status_checks;
        return rsc ? nonEmpty(rsc.contexts) || nonEmpty(rsc.checks) : null;
      })
      .catch(() => null),
  ]);
  if (viaRuleset === true || viaClassic === true) return true;
  return viaRuleset === false && viaClassic === false ? false : null;
}

// Read a repo's automated-security-fixes state (ADR-012). GitHub's
// GET /repos/{owner}/{repo}/automated-security-fixes returns `{ enabled, paused }`.
// Returns those two booleans, or null on any error (feature unavailable, or the
// token lacks `administration: write`). The apply path's idempotency guard uses
// the full pair so it can skip a repo that is enabled OR paused — a paused repo
// is a state a human (or GitHub, on an inactive repo) set deliberately, and the
// flag is un-name-guardable, so re-enabling it would override that decision.
export async function getAutomatedSecurityFixesState(gh, owner, repo) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/automated-security-fixes`);
    if (!data || typeof data !== 'object') return null;
    return { enabled: data.enabled === true, paused: data.paused === true };
  } catch {
    return null;
  }
}

// Read a file, falling back to the blob API when the Contents API declines to
// inline it. That API caps inline content at 1 MB and returns the object with
// `content: ""` and `encoding: "none"` above it, so for a file that can grow
// past that line (real lockfiles, the data branch's repo-cache.json) the plain
// getFileContent null is indistinguishable from absence. Returns null only for
// a genuine 404. A response that is neither inline content nor a blob pointer
// (a directory listing included), or a blob without content, is a malformed or
// partial answer and throws — absence must not be inferred from an API that
// did not say so. Deliberately separate from getFileContent, whose
// null-on-anything contract several callers rely on to fail closed.
export async function getLargeFileContent(gh, owner, repo, filePath, { ref } = {}) {
  let data;
  try {
    data = await gh.request(`/repos/${owner}/${repo}/contents/${filePath}`, ref ? { params: { ref } } : undefined);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
  if (typeof data?.content === 'string' && data.content.length > 0) {
    return Buffer.from(data.content, 'base64').toString('utf-8');
  }
  if (typeof data?.sha !== 'string' || data.sha === '') {
    throw new Error(`contents response for ${filePath} carried neither content nor a blob sha`);
  }
  const blob = await gh.request(`/repos/${owner}/${repo}/git/blobs/${data.sha}`);
  if (typeof blob?.content !== 'string') {
    throw new Error(`blob ${data.sha.slice(0, 8)} for ${filePath} carried no content`);
  }
  return Buffer.from(blob.content, 'base64').toString('utf-8');
}

// Paginate /repos/{owner}/{repo}/issues and filter out PRs (which the GitHub
// issues endpoint includes). Single source of truth for the "real issues only"
// pattern used by observe, propose, and report fetchers.
//
// `params` is forwarded to gh.paginate (e.g. { state: 'open', since, sort }).
// `max` caps the number of items fetched (default 200).
export async function paginateIssues(gh, owner, repo, { params = {}, max = 200 } = {}) {
  const items = await gh.paginate(`/repos/${owner}/${repo}/issues`, { params, max });
  return items.filter(i => !i.pull_request);
}

// CODEOWNERS / SECURITY.md presence across the three GitHub-recognised
// locations (root, .github/, docs/). Fetch root first; descend into .github/ or
// docs/ only when they exist in root and a file is still unfound — so a
// compliant repo costs one call and a missing directory costs none. gh.request
// (not gh.listDir) so the per-repo test mocks, which stub only request, keep
// working. Drives the codeowners + security-md governance standards, and the
// apply screen for the same two templates, so both match the same spellings.
// Tri-state: a file not found while any listing was unreadable is `null`,
// because only a 404, or a path that is no directory, proves there is nothing.
export async function fetchGovernanceFiles(gh, owner, repo) {
  let unread = false;
  const listNames = (path) => gh.request(`/repos/${owner}/${repo}/contents${path ? '/' + path : ''}`)
    .then(d => {
      if (Array.isArray(d)) return d.map(f => String(f.name).toLowerCase());
      // A path that is a file or a link answers with one typed entry, so there
      // is no such directory. Any other shape says nothing.
      if (typeof d?.type !== 'string') unread = true;
      return [];
    })
    .catch(err => {
      if (err?.status !== 404) unread = true;
      return [];
    });
  const hasCodeownersIn = (names) => names.includes('codeowners');
  const hasSecurityIn = (names) => names.includes('security.md') || names.includes('security.markdown');
  const root = await listNames('');
  let hasCodeowners = hasCodeownersIn(root);
  let hasSecurityPolicy = hasSecurityIn(root);
  for (const dir of ['.github', 'docs']) {
    if (hasCodeowners && hasSecurityPolicy) break;
    if (!root.includes(dir)) continue;
    const names = await listNames(dir);
    hasCodeowners ||= hasCodeownersIn(names);
    hasSecurityPolicy ||= hasSecurityIn(names);
  }
  const verdict = found => found || (unread ? null : false);
  return { hasCodeowners: verdict(hasCodeowners), hasSecurityPolicy: verdict(hasSecurityPolicy) };
}
