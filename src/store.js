// Snapshot persistence via GitHub Contents API on a data branch.
// Stores snapshots as JSON files so the ASSESS phase can diff runs.

import { createClient, getLargeFileContent } from './github.js';
import { createHash } from 'node:crypto';
import { trustedRepoCache, finiteOrNull, isWeekKey } from './data-trust.js';
import { tierStatus, openIssuesOf, isReleaseExempt, nextTier, isCheckRequiredForTier, observedFailingChecks } from './report-shared.js';

const HASH_PATH = 'snapshots/hash.txt';
const GOVERNANCE_PATH = 'snapshots/governance.json';
const REPO_CACHE_PATH = 'snapshots/repo-cache.json';

export function computeSnapshotHash(snapshot) {
  const summary = snapshot?.summary ?? null;
  const dateBucket = snapshot?._dateBucket ?? '';
  const templateVersion = snapshot?._templateVersion ?? '';
  // Absent governance adds nothing, so it never matches an empty result.
  const governance = snapshot?._governance ? JSON.stringify(snapshot._governance) : '';
  const data = JSON.stringify(summary) + dateBucket + templateVersion + governance;
  return createHash('sha256').update(data).digest('hex');
}

const DATA_BRANCH = 'repo-butler-data';
const SNAPSHOT_PATH = 'snapshots/latest.json';
const PREVIOUS_PATH = 'snapshots/previous.json';
const WEEKLY_DIR = 'snapshots/weekly';
const PORTFOLIO_WEEKLY_DIR = 'snapshots/portfolio-weekly';
const GOVERNANCE_WEEKLY_DIR = 'snapshots/governance-weekly';
const MAX_WEEKLY_SNAPSHOTS = 12;

export function enrichPortfolioSummary(summary, repoName, config) {
  const { tier, checks, provisional } = tierStatus(summary, { releaseExempt: isReleaseExempt(repoName, config) });
  const next = nextTier(tier);
  // Only an observed failure is a next step (#477): a check failed because a
  // scanner went unread is not work anyone can do.
  const firstFail = next
    ? observedFailingChecks(summary, checks).find(c => isCheckRequiredForTier(c, next))
    : null;
  return {
    ...summary,
    computed: {
      tier,
      provisional,
      checks: checks.map(c => ({ name: c.name, passed: c.passed, required_for: c.required_for })),
      next_step: firstFail ? firstFail.name : null,
    },
  };
}

export function buildPortfolioSnapshot(repos, repoDetails, config) {
  const summaries = {};
  for (const r of repos) {
    if (r.archived || r.fork) continue;
    const details = repoDetails[r.name];
    const raw = {
      id: r.id ?? null,
      // Tri-state (#531): an unknown count stays null, never the repo's
      // combined issues+PRs count.
      open_issues: openIssuesOf(details, r),
      open_bugs: details?.open_bugs ?? null,
      commits_6mo: details?.commits || 0,
      stars: r.stars || 0,
      license: details?.license ?? null,
      communityHealth: details?.communityHealth ?? null,
      ciPassRate: details?.ciPassRate ?? null,
      vulns: details?.vulns ?? null,
      codeScanning: details?.codeScanning ?? null,
      secretScanning: details?.secretScanning ?? null,
      // `?? null`, not `?? 0`, matching communityHealth/ciPassRate above: `ci`
      // is tri-state and a null means the workflow listing was never read for
      // this repo. Coercing to 0 here makes an unread repo indistinguishable
      // from one with genuinely no CI, and this snapshot is what
      // detectTierRegressions diffs — so the 0 would substantiate a regression
      // finding that nothing actually observed.
      ci: details?.ci ?? null,
      released_at: details?.released_at ?? null,
      pushed_at: r.pushed_at ?? null,
      traffic: details?.traffic ?? null,
    };
    summaries[r.name] = enrichPortfolioSummary(raw, r.name, config);
  }
  return { schema_version: 'v1', repos: summaries };
}

export function createStore(context) {
  const { owner, repo, token } = context;
  // `context.gh` is an injection seam for tests; production callers omit it.
  const gh = context.gh ?? createClient(token);

  async function ensureDataBranch() {
    try {
      await gh.request(`/repos/${owner}/${repo}/branches/${DATA_BRANCH}`);
    } catch {
      // Branch doesn't exist — create an orphan branch via the Git Data API.
      try {
        const blob = await gh.request(`/repos/${owner}/${repo}/git/blobs`, {
          method: 'POST',
          body: { content: '{}', encoding: 'utf-8' },
        });
        const tree = await gh.request(`/repos/${owner}/${repo}/git/trees`, {
          method: 'POST',
          body: { tree: [{ path: 'init.json', mode: '100644', type: 'blob', sha: blob.sha }] },
        });
        const commit = await gh.request(`/repos/${owner}/${repo}/git/commits`, {
          method: 'POST',
          body: { message: 'chore: initialise repo-butler data branch', tree: tree.sha, parents: [] },
        });
        await gh.request(`/repos/${owner}/${repo}/git/refs`, {
          method: 'POST',
          body: { ref: `refs/heads/${DATA_BRANCH}`, sha: commit.sha },
        });
        console.log(`Created data branch: ${DATA_BRANCH}`);
      } catch (err) {
        // Branch may have been created by a concurrent run — check again.
        try {
          await gh.request(`/repos/${owner}/${repo}/branches/${DATA_BRANCH}`);
        } catch {
          throw err;
        }
      }
    }
  }

  async function readSnapshot() {
    try {
      const content = await readFile(SNAPSHOT_PATH);
      return content ? JSON.parse(content) : null;
    } catch {
      return null;
    }
  }

  async function readPreviousSnapshot() {
    try {
      const content = await readFile(PREVIOUS_PATH);
      return content ? JSON.parse(content) : null;
    } catch {
      return null;
    }
  }

  async function writeSnapshot(snapshot) {
    await ensureDataBranch();

    const currentLatest = await readFile(SNAPSHOT_PATH);
    if (currentLatest) {
      await writeFile(PREVIOUS_PATH, currentLatest);
    }

    await writeFile(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2));
    console.log(`Snapshot saved to ${DATA_BRANCH}:${SNAPSHOT_PATH}`);

    await putWeekly(snapshot);
  }

  // The trend history on its own, leaving the baseline ASSESS diffs against
  // where it is.
  async function writeWeeklySnapshot(snapshot) {
    await ensureDataBranch();
    await putWeekly(snapshot);
  }

  async function putWeekly(snapshot) {
    const weekKey = isoWeekKey(new Date());
    await writeFile(`${WEEKLY_DIR}/${weekKey}.json`, JSON.stringify(snapshot, null, 2));
    console.log(`Weekly snapshot saved as ${weekKey}`);

    await pruneDir(WEEKLY_DIR, MAX_WEEKLY_SNAPSHOTS, 'prune old weekly snapshot');
  }

  // Thin DATA_BRANCH-bound wrappers around the github client helpers. Kept
  // because every store call targets the same branch — inlining the option
  // bag at every site would just be noise.
  const readFile = (path) => gh.getFileContent(owner, repo, path, { ref: DATA_BRANCH });
  const writeFile = (path, content) => gh.putFile(owner, repo, path, content, {
    branch: DATA_BRANCH,
    message: `chore: update ${path}`,
  });
  const listBranchDir = (dirPath) => gh.listDir(owner, repo, dirPath, { ref: DATA_BRANCH });

  async function readWeeklyHistory(weeks = MAX_WEEKLY_SNAPSHOTS) {
    const files = await listBranchDir(WEEKLY_DIR);
    // The file name becomes the week label on a chart, so a name that is not
    // a week key is not read at all.
    const jsonFiles = files.filter(f => f.endsWith('.json') && isWeekKey(f.replace('.json', ''))).sort();
    const selected = jsonFiles.slice(-weeks);

    const results = await Promise.all(
      selected.map(async (file) => {
        const content = await readFile(`${WEEKLY_DIR}/${file}`);
        if (!content) return null;
        try {
          const parsed = JSON.parse(content);
          parsed._week = file.replace('.json', '');
          return parsed;
        } catch {
          return null;
        }
      })
    );
    return results.filter(Boolean);
  }

  // Trim a snapshot directory down to the most-recent `max` JSON files.
  // Sorted lexicographically (filenames are ISO week keys / ISO dates), so
  // slicing off the head removes the oldest. Pruning is best-effort: any
  // delete failure is swallowed so it never blocks the calling write.
  async function pruneDir(dirPath, max, messagePrefix) {
    const files = await listBranchDir(dirPath);
    const jsonFiles = files.filter(f => f.endsWith('.json')).sort();
    if (jsonFiles.length <= max) return;

    const toDelete = jsonFiles.slice(0, jsonFiles.length - max);
    // Sequential — concurrent deletes on the same branch race for the ref
    // update and produce 409 conflicts; deleteFile doesn't retry, so we'd
    // silently fail to prune. Sequential is slow but reliable.
    for (const file of toDelete) {
      try {
        await gh.deleteFile(owner, repo, `${dirPath}/${file}`, {
          branch: DATA_BRANCH,
          message: `chore: ${messagePrefix} ${file}`,
        });
      } catch {
        // pruning is best-effort
      }
    }
  }

  // Store lightweight weekly summaries for each portfolio repo.
  async function writePortfolioWeekly(portfolio, repoDetails, config = {}) {
    if (!portfolio?.repos || !repoDetails) return;

    const weekKey = isoWeekKey(new Date());
    const snapshot = buildPortfolioSnapshot(portfolio.repos, repoDetails, config);

    const path = `${PORTFOLIO_WEEKLY_DIR}/${weekKey}.json`;
    await writeFile(path, JSON.stringify(snapshot, null, 2));
    console.log(`Portfolio weekly snapshot saved as ${weekKey} (${Object.keys(snapshot.repos).length} repos)`);

    await pruneDir(PORTFOLIO_WEEKLY_DIR, MAX_WEEKLY_SNAPSHOTS, 'prune old portfolio snapshot');
  }

  // Read the single most recent portfolio-weekly snapshot (or null if none
  // exist yet). Used by the REPORT phase to diff the current run's tiers and
  // risk against the previous run for the dashboard's "since the last run"
  // delta. Called before writePortfolioWeekly overwrites the current-week file,
  // so the latest file on the branch is genuinely the previous run's state.
  // One list + one read — kept lighter than readRepoWeeklyHistory, which pulls
  // the whole window. Best-effort: any failure (missing dir, parse error)
  // returns null so the dashboard simply renders its first-run calm state.
  // options.beforeWeek: only consider snapshots from weeks strictly before the
  // given isoWeekKey. The governance tier-regression detector uses this to diff
  // against the PREVIOUS week — the current-week file is overwritten up to
  // 4×/day, so diffing against it would clear a regression finding one run
  // after it fired instead of letting it persist for the week.
  async function readLatestPortfolioWeekly(options = {}) {
    try {
      const files = await listBranchDir(PORTFOLIO_WEEKLY_DIR);
      let jsonFiles = files.filter(f => f.endsWith('.json')).sort();
      if (options.beforeWeek) {
        jsonFiles = jsonFiles.filter(f => f.replace('.json', '') < options.beforeWeek);
      }
      if (jsonFiles.length === 0) return null;
      const latest = jsonFiles[jsonFiles.length - 1];
      const content = await readFile(`${PORTFOLIO_WEEKLY_DIR}/${latest}`);
      if (!content) return null;
      const parsed = JSON.parse(content);
      parsed._week = latest.replace('.json', '');
      return parsed;
    } catch {
      return null;
    }
  }

  // Read weekly history for a specific repo from portfolio snapshots.
  // When repoId is provided, falls back to ID-based lookup if the name
  // isn't found — this bridges repo renames across historical snapshots.
  async function readRepoWeeklyHistory(repoName, weeks = MAX_WEEKLY_SNAPSHOTS, repoId = null) {
    const files = await listBranchDir(PORTFOLIO_WEEKLY_DIR);
    // As in readWeeklyHistory: the file name becomes a chart label.
    const jsonFiles = files.filter(f => f.endsWith('.json') && isWeekKey(f.replace('.json', ''))).sort();
    const selected = jsonFiles.slice(-weeks);

    const results = await Promise.all(
      selected.map(async (file) => {
        const content = await readFile(`${PORTFOLIO_WEEKLY_DIR}/${file}`);
        if (!content) return null;
        try {
          const parsed = JSON.parse(content);
          // Support both v1 envelope ({ schema_version, repos }) and legacy flat format.
          const repos = parsed.repos ?? parsed;
          let repoData = repos[repoName];
          if (!repoData && repoId) {
            repoData = Object.values(repos).find(r => r?.id === repoId);
          }
          if (!repoData) return null;
          return {
            _week: file.replace('.json', ''),
            // PR data not available in portfolio snapshots — only open issues tracked.
            // A number or null (unknown): the value is drawn on a chart.
            summary: { open_issues: finiteOrNull(repoData.open_issues) },
          };
        } catch {
          return null;
        }
      })
    );
    return results.filter(Boolean);
  }

  async function readLastHash() {
    const content = await readFile(HASH_PATH);
    return content ? content.trim() : null;
  }

  async function writeHash(hash) {
    await ensureDataBranch();
    await writeFile(HASH_PATH, hash);
  }

  async function writeGovernanceFindings(findings) {
    if (!Array.isArray(findings)) return;
    await ensureDataBranch();
    await writeFile(GOVERNANCE_PATH, JSON.stringify(findings, null, 2));
    console.log(`Governance findings saved (${findings.length} findings).`);
  }

  async function readGovernanceFindings() {
    try {
      const content = await readFile(GOVERNANCE_PATH);
      return content ? JSON.parse(content) : null;
    } catch {
      return null;
    }
  }

  // Store a weekly-bucketed snapshot of governance findings, mirroring
  // writePortfolioWeekly's isoWeekKey bucketing/pruning. Drives the dashboard's
  // autofix-not-driven trend (report-portfolio.js buildAutofixNudge) — separate
  // from GOVERNANCE_PATH, which always holds only the single latest run's
  // findings and has no history to diff against.
  // `unreadSecurity` (#477) is how many eligible repos had a scanner unread
  // this run: such a repo drops out of the open-vulnerability count without
  // anything being fixed, so a trend must know the figure to stay honest.
  // `unreadRepos` names the repos the governance audits could not read this run:
  // their findings may be missing, which is not the same as resolved.
  async function writeGovernanceWeekly(findings, { unreadSecurity, unreadRepos } = {}) {
    if (!Array.isArray(findings)) return;
    await ensureDataBranch();
    const weekKey = isoWeekKey(new Date());
    await writeFile(`${GOVERNANCE_WEEKLY_DIR}/${weekKey}.json`, JSON.stringify({ findings, unreadSecurity, unreadRepos }, null, 2));
    console.log(`Governance weekly snapshot saved as ${weekKey} (${findings.length} findings).`);
    await pruneDir(GOVERNANCE_WEEKLY_DIR, MAX_WEEKLY_SNAPSHOTS, 'prune old governance snapshot');
  }

  // Read the most recent governance-weekly snapshot (or null if none exist
  // yet). Mirrors readLatestPortfolioWeekly — call before writeGovernanceWeekly
  // overwrites the current-week file so the result reflects the prior run's
  // state, not the one just computed. Best-effort: any failure (missing dir,
  // parse error) returns null so the dashboard renders its first-run calm state.
  async function readLatestGovernanceWeekly() {
    try {
      const files = await listBranchDir(GOVERNANCE_WEEKLY_DIR);
      const jsonFiles = files.filter(f => f.endsWith('.json')).sort();
      if (jsonFiles.length === 0) return null;
      const latest = jsonFiles[jsonFiles.length - 1];
      const content = await readFile(`${GOVERNANCE_WEEKLY_DIR}/${latest}`);
      if (!content) return null;
      const parsed = JSON.parse(content);
      parsed._week = latest.replace('.json', '');
      return parsed;
    } catch {
      return null;
    }
  }

  // The one data-branch file that outgrows the Contents API's 1 MB inline
  // ceiling (it was ~2 MB in #449), so it reads through the blob fallback;
  // through readFile it returned null on every run and the cache never hit.
  // Any failure is still a cache miss, never a throw: a miss costs a full
  // refetch, which is the safe direction. It is logged because a silent miss
  // is how #449 went unnoticed.
  async function readRepoCache() {
    try {
      const content = await getLargeFileContent(gh, owner, repo, REPO_CACHE_PATH, { ref: DATA_BRANCH });
      // Type-checked on the way in: the branch is unprotected and these
      // values are rendered into the public dashboard (see data-trust.js).
      return content ? trustedRepoCache(JSON.parse(content)) : null;
    } catch (err) {
      console.warn(`Repo cache unreadable (${err.status ?? err.name}); every repo will be refetched.`);
      return null;
    }
  }

  async function writeRepoCache(cache) {
    await ensureDataBranch();
    await writeFile(REPO_CACHE_PATH, JSON.stringify(cache));
  }

  // Generic JSON helpers for callers that own their own paths (monitor cursor,
  // council watchlist). Returns null on any read failure so callers can treat
  // a missing file as "first run".
  async function readJSON(path) {
    const content = await readFile(path);
    if (!content) return null;
    try {
      return JSON.parse(content);
    } catch {
      return null;
    }
  }

  // As readJSON, but distinguishes "the file is not there" from "we could not
  // read it". readFile collapses absent, 404, 5xx-after-retries, network error
  // and over-1MB into one null. That is fine for a cursor — a lost cursor just
  // re-reads events — but destructive for an accumulating ledger written back
  // whole: an unreadable read looks like an empty one, and the next write
  // replaces the accumulated history with a single run's worth.
  //
  // Absence has to be proven, not assumed. listBranchDir returns [] on error
  // too, so only a NON-EMPTY listing that lacks the file proves the file is
  // absent; an empty listing proves nothing and reports unreadable. Malformed
  // JSON also reports unreadable — a half-written file must not be silently
  // replaced — which stalls the write until a human looks, and says so.
  async function readJSONChecked(path) {
    const content = await readFile(path);
    if (content) {
      try {
        return { data: JSON.parse(content), readable: true };
      } catch {
        return { data: null, readable: false, reason: 'unparseable' };
      }
    }
    // A root-level path has no slash: lastIndexOf returns -1, and slicing on it
    // would ask for a directory named after the path minus its last character.
    const slash = path.lastIndexOf('/');
    const dir = slash === -1 ? '' : path.slice(0, slash);
    const name = slash === -1 ? path : path.slice(slash + 1);
    const listing = await listBranchDir(dir);
    if (listing.length > 0 && !listing.includes(name)) {
      return { data: null, readable: true, reason: 'absent' };
    }
    return { data: null, readable: false, reason: 'unreadable' };
  }

  async function writeJSON(path, value) {
    await ensureDataBranch();
    await writeFile(path, JSON.stringify(value, null, 2));
  }

  // readJSONChecked plus the blob sha the data was read at, for a
  // read-merge-write caller that must not overwrite a concurrent writer
  // (ADR-016's track record has two: the pipeline and the owner's machine).
  // Absence is proven the same way: only a non-empty listing that lacks the
  // file. Content the Contents API will not inline (over 1 MB) is unreadable.
  async function readJSONForUpdate(path) {
    let res;
    try {
      res = await gh.request(`/repos/${owner}/${repo}/contents/${path}`, { params: { ref: DATA_BRANCH } });
    } catch (err) {
      if (err.status !== 404) return { data: null, sha: null, readable: false, reason: 'unreadable' };
      const slash = path.lastIndexOf('/');
      const listing = await listBranchDir(slash === -1 ? '' : path.slice(0, slash));
      const name = slash === -1 ? path : path.slice(slash + 1);
      return listing.length > 0 && !listing.includes(name)
        ? { data: null, sha: null, readable: true, reason: 'absent' }
        : { data: null, sha: null, readable: false, reason: 'unreadable' };
    }
    if (res?.encoding !== 'base64' || typeof res.content !== 'string' || typeof res.sha !== 'string') {
      return { data: null, sha: null, readable: false, reason: 'unreadable' };
    }
    try {
      return { data: JSON.parse(Buffer.from(res.content, 'base64').toString('utf8')), sha: res.sha, readable: true };
    } catch {
      return { data: null, sha: null, readable: false, reason: 'unparseable' };
    }
  }

  // Write only if the file is still at `sha` (null: still absent). Returns
  // { ok: false, conflict: true } when another writer got there first.
  async function writeJSONIfMatch(path, value, sha) {
    await ensureDataBranch();
    try {
      await gh.putFile(owner, repo, path, JSON.stringify(value, null, 2), {
        branch: DATA_BRANCH, message: `chore: update ${path}`, sha: sha ?? undefined, strict: true,
      });
      return { ok: true };
    } catch (err) {
      if (err.code === 'CONFLICT') return { ok: false, conflict: true };
      throw err;
    }
  }

  return {
    readSnapshot, readPreviousSnapshot, writeSnapshot, writeWeeklySnapshot,
    readWeeklyHistory, writePortfolioWeekly, readRepoWeeklyHistory, readLatestPortfolioWeekly,
    readLastHash, writeHash,
    writeGovernanceFindings, readGovernanceFindings,
    writeGovernanceWeekly, readLatestGovernanceWeekly,
    readRepoCache, writeRepoCache,
    readJSON, readJSONChecked, writeJSON, readJSONForUpdate, writeJSONIfMatch,
  };
}

// Return ISO week key as YYYY-WNN (e.g. "2026-W12").
export function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
