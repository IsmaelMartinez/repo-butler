import { createClient, paginateIssues, getAutomatedSecurityFixesState } from './github.js';
import { isActionableBug, isBlocked, isFeatureIssue, autofixActive, isPublishedRelease, toPortfolioRepo, getAlertSummary, awaitNamed, UNREADABLE_SCANNER, isScannerUnreadable, scannerReadFailure, dependabotReadFailure } from './report-shared.js';

// Thin orchestration wrapper used by the index dispatcher. Runs both the
// per-repo and portfolio observation, threads results onto context, persists
// the snapshot, and loads the weekly history needed by ASSESS.
export async function runObserve(context) {
  const { store } = context;

  const snapshot = await observe(context);
  context.snapshot = snapshot;

  const portfolio = await observePortfolio(context);
  context.portfolio = portfolio;

  context.previousSnapshot = await store.readSnapshot();
  // Only a run that records the diff may advance the snapshot it is computed
  // against. Monday's Weekly Ideate run (observe,ideate,propose) observed
  // #394 first and wrote the snapshot, so the next daily tick's ASSESS saw
  // new_merged_prs: 0 and the PR never reached the roadmap with its real
  // merge record — AGENTS.md's "lost meant lost".
  //
  // When UPDATE is in the run the write is handed to it rather than done
  // here, because "UPDATE is scheduled" is intent and not outcome: it can
  // dry-run, fail to parse, fail validation or throw on the push, each of
  // which would otherwise leave the baseline advanced past work nothing
  // recorded. An explicit observe-only run is the documented way to refresh
  // the baseline by hand (`npm run observe`) and still writes, as does a
  // direct caller with no phase list.
  const phases = Array.isArray(context.phases) ? context.phases : null;
  if (!phases || (phases.length === 1 && phases[0] === 'observe')) {
    await store.writeSnapshot(snapshot);
  } else if (phases.includes('update')) {
    context.pendingSnapshot = snapshot;
    console.log('Snapshot held for UPDATE: the baseline advances once this run records the diff.');
  } else {
    console.log(`Snapshot not persisted: this run (${phases.join(',')}) records nothing, so the diff stays available for the run that will.`);
  }

  context.weeklyHistory = await store.readWeeklyHistory();
  console.log(`Loaded ${context.weeklyHistory.length} weekly snapshots for trends.`);

  console.log('Repo summary:', JSON.stringify(snapshot.summary, null, 2));
  if (portfolio) {
    console.log('Portfolio classification:', JSON.stringify(portfolio.classification, null, 2));
  }

  return { snapshot, portfolio };
}

export async function observe(context) {
  const { owner, repo, token, config } = context;
  const gh = createClient(token);
  const issuesSince = daysAgo(config.observe?.issues_closed_days || 90);
  const prsSince = daysAgo(config.observe?.prs_merged_days || 90);

  console.log(`Observing ${owner}/${repo}...`);

  const {
    openIssues,
    closedIssues,
    mergedPRs,
    labels,
    milestones,
    releases,
    workflows,
    repoMeta,
    communityProfile,
    dependabotAlerts,
    codeScanningAlerts,
    secretScanningAlerts,
    ciPassRate,
    autofix,
  } = await awaitNamed({
    openIssues: fetchOpenIssues(gh, owner, repo),
    closedIssues: fetchClosedIssues(gh, owner, repo, issuesSince),
    mergedPRs: fetchMergedPRs(gh, owner, repo, prsSince),
    labels: fetchLabels(gh, owner, repo),
    milestones: fetchMilestones(gh, owner, repo),
    releases: fetchReleases(gh, owner, repo, config.observe?.releases_count || 10),
    workflows: fetchWorkflows(gh, owner, repo),
    repoMeta: fetchRepoMeta(gh, owner, repo),
    communityProfile: fetchCommunityProfile(gh, owner, repo),
    dependabotAlerts: fetchDependabotAlerts(gh, owner, repo),
    codeScanningAlerts: fetchCodeScanningAlerts(gh, owner, repo),
    secretScanningAlerts: fetchSecretScanningAlerts(gh, owner, repo),
    ciPassRate: fetchCIPassRate(gh, owner, repo),
    // Dependabot automated security fixes state (ADR-012 Phase 3): { enabled,
    // paused } | null. Gathered here on the OBSERVE→REPORT pipeline path so the
    // per-repo snapshot carries it too (the portfolio-details path fetches it in
    // report-portfolio-data.js). Returns null on any error / missing scope.
    autofix: getAutomatedSecurityFixesState(gh, owner, repo),
  });

  const roadmapPath = config.roadmap?.path || 'ROADMAP.md';
  const roadmapContent = await gh.getFileContent(owner, repo, roadmapPath);

  const packageJson = await gh.getFileContent(owner, repo, 'package.json');
  let packageData = null;
  if (packageJson) {
    try { packageData = JSON.parse(packageJson); } catch { console.warn('Warning: could not parse package.json, file may be malformed.'); }
  }

  const snapshot = {
    timestamp: new Date().toISOString(),
    repository: `${owner}/${repo}`,
    meta: repoMeta,
    issues: {
      open: openIssues,
      recently_closed: closedIssues,
    },
    pull_requests: {
      recently_merged: mergedPRs,
    },
    labels,
    milestones,
    releases,
    workflows,
    roadmap: roadmapContent ? { path: roadmapPath, content: roadmapContent } : null,
    package: packageData ? {
      version: packageData.version,
      dependencies: Object.keys(packageData.dependencies || {}),
      devDependencies: Object.keys(packageData.devDependencies || {}),
    } : null,
    community_profile: communityProfile,
    dependabot_alerts: dependabotAlerts,
    code_scanning_alerts: codeScanningAlerts,
    secret_scanning_alerts: secretScanningAlerts,
    ci_pass_rate: ciPassRate,
    automated_security_fixes: autofix,
    summary: buildSummary({
      openIssues, closedIssues, mergedPRs, releases, repoMeta, labels,
      communityProfile, dependabotAlerts, codeScanningAlerts, secretScanningAlerts, ciPassRate, autofix,
    }),
  };

  return snapshot;
}

// Observe all repos for a given owner (portfolio-level view).
//
// Repo discovery order, from most-to-least privileged:
//   1. /installation/repositories — GitHub App installation tokens. Returns
//      ALL repos (including private) the installation can access. This is
//      the path used by the main workflow (actions/create-github-app-token).
//   2. /user/repos — authenticated-user tokens (PAT). Also includes private.
//   3. /users/{owner}/repos — public-only; used as a last resort when the
//      token is unauthenticated or scoped to a different owner.
//   4. /orgs/{owner}/repos — public-only fallback for org accounts when the
//      user endpoint 404s (owner is an org, not a user).
//
// Private repos are intentionally excluded from the portfolio: reports deploy
// to public GitHub Pages and feed a public dashboard, so surfacing private
// repo names/metadata would be an unintended information leak. The privileged
// discovery endpoints are still used so we see the full accessible set, but
// private repos are filtered out before classification.
export async function observePortfolio(context) {
  const { owner, token } = context;
  const gh = createClient(token);

  console.log(`Observing portfolio for ${owner}...`);

  const installed = await fetchInstallationRepos(gh);
  let repos = installed?.repos ?? null;
  let source = 'installation';

  if (!repos) {
    repos = await fetchUserRepos(gh);
    if (repos) source = 'user';
  }

  if (!repos) {
    source = 'public';
    try {
      repos = await gh.paginate(`/users/${owner}/repos`, {
        params: { sort: 'pushed', direction: 'desc', type: 'owner' },
        max: 200,
      });
    } catch (err) {
      if (err.status !== 404) throw err;
      repos = await gh.paginate(`/orgs/${owner}/repos`, {
        params: { sort: 'pushed', direction: 'desc' },
        max: 200,
      });
    }
  }

  // The installation endpoint may return repos from multiple owners when the
  // App is installed on more than one account — filter to just the requested
  // owner here. Public endpoints are already owner-scoped by URL.
  const owned = repos.filter(r => !r.owner || r.owner.login === owner);

  // Private repos are kept, but held apart from the public portfolio rather
  // than mixed into it.
  //
  // Every pre-existing consumer reads `repos`, and `repos` stays public-only —
  // so the report HTML, the data-branch snapshots, the GITHUB_OUTPUT summary
  // and cross-repo PROPOSE cannot leak a private name even by accident, and
  // needed no changes. The consumers that legitimately require private repos
  // (governance detection and health-tier computation) opt in by reading
  // `privateRepos` explicitly.
  //
  // That inverts the failure mode: the risk is no longer "every writer must
  // remember to filter" but "a writer must deliberately ask for private data".
  // store.writeGovernanceFindings independently refuses private findings at the
  // sink as a second line of defence, and observe.test.js asserts no private
  // name reaches a published artifact.
  //
  // Note repo-butler is itself a PUBLIC repo, so there are three public sinks,
  // not one: GitHub Pages, the repo-butler-data branch, and the Actions logs.
  // Log lines below therefore count private repos and never name them.
  const publicOnly = owned.filter(r => !r.private);
  const privateOnly = owned.filter(r => r.private);

  // Fetch the per-repo languages byte map in batches. Polyglot detection in
  // safety.js prefers this over the dominant `language` field so e.g. a
  // Shell-dominant repo with a real Python module is still detected as Python.
  // Failures fall through to null and detectEcosystem reverts to the dominant
  // language field, preserving the prior behaviour. Batched (not Promise.all
  // over the whole list) so a 100+ portfolio doesn't trip GitHub's secondary
  // abuse limits — same pattern as apply.js's per-repo PR creation.
  const LANGUAGES_BATCH_SIZE = 10;
  const fetchLanguages = async (list) => {
    const maps = [];
    for (let i = 0; i < list.length; i += LANGUAGES_BATCH_SIZE) {
      const batch = list.slice(i, i + LANGUAGES_BATCH_SIZE);
      const results = await Promise.all(batch.map(async r => {
        try {
          return await gh.request(`/repos/${owner}/${r.name}/languages`);
        } catch {
          return null;
        }
      }));
      maps.push(...results);
    }
    return maps;
  };

  const publicLanguages = await fetchLanguages(publicOnly);
  const portfolio = publicOnly.map((r, i) => toPortfolioRepo(r, publicLanguages[i]));

  const privateLanguages = await fetchLanguages(privateOnly);
  const privateRepos = privateOnly.map((r, i) => toPortfolioRepo(r, privateLanguages[i]));

  console.log(`Portfolio source: ${source} — ${portfolio.length} public repos (${privateRepos.length} private, monitored but unpublished).`);

  // Classification feeds the GITHUB_OUTPUT summary, which is a public sink on a
  // public repo — so it is computed from public repos only.
  const classification = classifyRepos(portfolio);

  // Whether `privateRepos` is all of them. The record needs to know: it takes
  // private names out of public titles. Never from the public listing, and
  // otherwise only when GitHub's own count agrees with what was listed.
  const privateReposKnown = source === 'installation' ? installed.complete
    : source === 'user' && await ownsExactly(gh, privateRepos.length);

  return { timestamp: new Date().toISOString(), owner, repos: portfolio, privateRepos, privateReposKnown, classification };
}

// /installation/repositories returns `{ total_count, repositories: [...] }`
// instead of a plain array, so the generic paginate() helper can't be used.
// Returns null when the token is not an installation token (404) or lacks
// permission (403/401).
async function fetchInstallationRepos(gh) {
  const results = [];
  const perPage = 100;
  let page = 1;
  let total = null;
  try {
    while (results.length < 500) {
      const data = await gh.request('/installation/repositories', {
        params: { per_page: perPage, page },
      });
      total = data.total_count;
      const batch = data.repositories || [];
      if (batch.length === 0) break;
      results.push(...batch);
      if (batch.length < perPage) break;
      page++;
    }
    return results.length > 0 ? { repos: results, complete: results.length === total } : null;
  } catch (err) {
    if (err.status === 404 || err.status === 403 || err.status === 401) return null;
    throw err;
  }
}

// GitHub withholds the count from a token without the `user` scope; then the
// listing cannot be proven whole and the answer is no.
async function ownsExactly(gh, listed) {
  try {
    return (await gh.request('/user')).owned_private_repos === listed;
  } catch {
    return false;
  }
}

async function fetchUserRepos(gh) {
  try {
    return await gh.paginate('/user/repos', {
      params: { sort: 'pushed', direction: 'desc', affiliation: 'owner', visibility: 'all' },
      max: 500,
    });
  } catch (err) {
    if (err.status === 404 || err.status === 403 || err.status === 401) return null;
    throw err;
  }
}


// --- Data fetchers ---

async function fetchOpenIssues(gh, owner, repo) {
  const issues = await paginateIssues(gh, owner, repo, {
    params: { state: 'open', sort: 'updated', direction: 'desc' },
    max: 200,
  });
  return issues
    .map(i => ({
      number: i.number,
      title: i.title,
      author: i.user?.login,
      labels: i.labels.map(l => l.name),
      reactions: i.reactions?.total_count || 0,
      comments: i.comments,
      created_at: i.created_at,
      updated_at: i.updated_at,
      assignees: i.assignees?.map(a => a.login) || [],
      milestone: i.milestone?.title || null,
    }));
}

async function fetchClosedIssues(gh, owner, repo, since) {
  const issues = await paginateIssues(gh, owner, repo, {
    params: { state: 'closed', since, sort: 'updated', direction: 'desc' },
    max: 200,
  });
  return issues
    .map(i => ({
      number: i.number,
      title: i.title,
      author: i.user?.login,
      labels: i.labels.map(l => l.name),
      closed_at: i.closed_at,
      created_at: i.created_at,
    }));
}

export async function fetchMergedPRs(gh, owner, repo, since) {
  // Paginate the /pulls list endpoint (5000 req/hr) instead of search (30/min).
  // Trade-off: max: 200 caps at 2 pages — repos with >200 closed PRs in the
  // window may under-count vs search. For this portfolio's busiest repos
  // (~20–30 merges / 90d) that's not a concern.
  const pulls = await gh.paginate(`/repos/${owner}/${repo}/pulls`, {
    params: { state: 'closed', sort: 'updated', direction: 'desc' },
    max: 200,
  });

  // Truncation detection: if we hit the page cap AND the oldest item is still
  // newer than the cutoff, the window is under-sampled — log so it's visible
  // in the OBSERVE output. The endpoint sorts by `updated_at` desc, so the last
  // entry has the oldest update timestamp.
  if (pulls.length === 200 && pulls[pulls.length - 1]?.updated_at > since) {
    console.log(`Note: fetchMergedPRs hit the 200-item cap for ${owner}/${repo} with the oldest item still after the cutoff — merged-PR count may be truncated.`);
  }

  // /pulls returns closed PRs (merged + closed-without-merge); filter to
  // merged-and-after-cutoff in JS.
  return pulls
    .filter(pr => pr.merged_at && pr.merged_at > since)
    .map(pr => ({
      number: pr.number,
      title: pr.title,
      author: pr.user?.login,
      labels: pr.labels.map(l => l.name),
      merged_at: pr.merged_at,
    }));
}

async function fetchLabels(gh, owner, repo) {
  const labels = await gh.paginate(`/repos/${owner}/${repo}/labels`, { max: 100 });
  return labels.map(l => ({ name: l.name, description: l.description, color: l.color }));
}

async function fetchMilestones(gh, owner, repo) {
  const milestones = await gh.paginate(`/repos/${owner}/${repo}/milestones`, {
    params: { state: 'all' },
    max: 50,
  });
  return milestones.map(m => ({
    title: m.title,
    state: m.state,
    open_issues: m.open_issues,
    closed_issues: m.closed_issues,
    due_on: m.due_on,
  }));
}

async function fetchReleases(gh, owner, repo, count) {
  const releases = await gh.paginate(`/repos/${owner}/${repo}/releases`, { max: count });
  return releases
    .filter(isPublishedRelease)
    .map(r => ({
      tag: r.tag_name,
      name: r.name,
      published_at: r.published_at,
      prerelease: r.prerelease,
    }));
}

async function fetchWorkflows(gh, owner, repo) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/actions/workflows`);
    return (data.workflows || []).map(w => ({
      name: w.name,
      path: w.path,
      state: w.state,
    }));
  } catch {
    return [];
  }
}

async function fetchRepoMeta(gh, owner, repo) {
  const data = await gh.request(`/repos/${owner}/${repo}`);
  return {
    description: data.description,
    language: data.language,
    stars: data.stargazers_count,
    forks: data.forks_count,
    watchers: data.subscribers_count,
    open_issues_count: data.open_issues_count,
    default_branch: data.default_branch,
    license: data.license?.spdx_id || null,
    homepage: data.homepage || null,
    topics: data.topics || [],
    created_at: data.created_at,
    pushed_at: data.pushed_at,
    archived: data.archived,
  };
}

async function fetchCommunityProfile(gh, owner, repo) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/community/profile`);
    // The community profile API doesn't detect YAML form-based issue templates
    // (.yml in .github/ISSUE_TEMPLATE/), only the older .md format. Fall back
    // to checking the directory contents when the API says null.
    let hasIssueTemplate = !!data.files?.issue_template;
    if (!hasIssueTemplate) {
      try {
        const dir = await gh.request(`/repos/${owner}/${repo}/contents/.github/ISSUE_TEMPLATE`);
        hasIssueTemplate = Array.isArray(dir) && dir.length > 0;
      } catch { /* directory doesn't exist */ }
    }
    return {
      health_percentage: data.health_percentage,
      files: {
        readme: !!data.files?.readme,
        license: !!data.files?.license,
        contributing: !!data.files?.contributing,
        code_of_conduct: !!data.files?.code_of_conduct,
        issue_template: hasIssueTemplate,
        pull_request_template: !!data.files?.pull_request_template,
      },
    };
  } catch {
    return null;
  }
}

// The three alert fetchers below are tri-state like report-portfolio-data.js's
// (see UNREADABLE_SCANNER): the snapshot's *_alerts objects score the per-repo
// report's tier, so a failed read must not look like "not available", and a
// non-array body must not look like zero alerts.
export async function fetchDependabotAlerts(gh, owner, repo) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/dependabot/alerts`, {
      params: { state: 'open', per_page: 100 },
    });
    if (!Array.isArray(data)) return UNREADABLE_SCANNER;
    return getAlertSummary(data, a => a.security_vulnerability?.severity || a.security_advisory?.severity);
  } catch (err) {
    if (err.status === 403 || err.status === 404) {
      console.log(`Note: Dependabot alerts not available for ${owner}/${repo} (${err.message})`);
    }
    return dependabotReadFailure(gh, owner, repo, err);
  }
}

export async function fetchCodeScanningAlerts(gh, owner, repo) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/code-scanning/alerts`, {
      params: { state: 'open', per_page: 100 },
    });
    if (!Array.isArray(data)) return UNREADABLE_SCANNER;
    return getAlertSummary(data, a => a.rule?.security_severity_level);
  } catch (err) {
    if (err.status === 403 || err.status === 404) {
      console.log(`Note: Code scanning alerts not available for ${owner}/${repo} (${err.message})`);
    }
    return scannerReadFailure(err);
  }
}

export async function fetchSecretScanningAlerts(gh, owner, repo) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/secret-scanning/alerts`, {
      params: { state: 'open', per_page: 100 },
    });
    if (!Array.isArray(data)) return UNREADABLE_SCANNER;
    return { count: data.length };
  } catch (err) {
    if (err.status === 403 || err.status === 404) {
      console.log(`Note: Secret scanning alerts not available for ${owner}/${repo} (${err.message})`);
    }
    return scannerReadFailure(err);
  }
}

async function fetchCIPassRate(gh, owner, repo) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/actions/runs`, {
      params: { status: 'completed', per_page: 100 },
    });
    const runs = data.workflow_runs || [];
    let passed = 0, failed = 0;

    for (const run of runs) {
      if (run.conclusion === 'success') { passed++; }
      else if (run.conclusion === 'failure' || run.conclusion === 'cancelled' || run.conclusion === 'timed_out') { failed++; }
    }

    const total = passed + failed;
    return {
      pass_rate: total > 0 ? passed / total : null,
      total_runs: total,
      passed,
      failed,
    };
  } catch {
    return { pass_rate: null, total_runs: 0, passed: 0, failed: 0 };
  }
}


// --- Analysis helpers ---

function buildSummary({ openIssues, closedIssues, mergedPRs, releases, repoMeta, labels, communityProfile, dependabotAlerts, codeScanningAlerts, secretScanningAlerts, ciPassRate, autofix }) {
  // The prompt-facing counts collapse an unreadable read to null (no count
  // exists); the snapshot's *_alerts objects keep the marker for the tier.
  const readable = s => (isScannerUnreadable(s) ? null : s);
  const [dependabot, codeScanning, secretScanning] = [dependabotAlerts, codeScanningAlerts, secretScanningAlerts].map(readable);
  const labelCounts = {};
  for (const issue of openIssues) {
    for (const label of issue.labels) {
      labelCounts[label] = (labelCounts[label] || 0) + 1;
    }
  }

  const blockedCount = openIssues.filter(i => isBlocked(i.labels)).length;
  const awaitingFeedback = openIssues.filter(i => i.labels.includes('awaiting user feedback'));
  const highReaction = openIssues
    .filter(i => i.reactions >= 2)
    .sort((a, b) => b.reactions - a.reactions);

  const uniqueAuthors = new Set(mergedPRs.map(p => p.author));
  const botPRs = mergedPRs.filter(p =>
    p.author === 'dependabot[bot]' || p.author === 'app/dependabot'
    || p.author === 'github-actions[bot]' || p.author === 'app/github-actions'
  );

  return {
    repo: repoMeta ? `${repoMeta.stars} stars, ${repoMeta.forks} forks` : 'unknown',
    open_issues: openIssues.length,
    open_bugs: openIssues.filter(i => isActionableBug(i.labels)).length,
    open_features: openIssues.filter(i => isFeatureIssue(i.labels)).length,
    blocked_issues: blockedCount,
    awaiting_feedback: awaitingFeedback.length,
    recently_closed: closedIssues.length,
    recently_merged_prs: mergedPRs.length,
    bot_prs: botPRs.length,
    human_prs: mergedPRs.length - botPRs.length,
    unique_contributors: uniqueAuthors.size,
    releases: releases.length,
    latest_release: releases[0]?.tag || 'none',
    top_open_labels: Object.entries(labelCounts)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([name, count]) => `${name} (${count})`),
    high_reaction_issues: highReaction.map(i => `#${i.number}: ${i.title} (${i.reactions})`),
    stale_awaiting_feedback: awaitingFeedback
      .filter(i => daysSince(i.updated_at) > 14)
      .map(i => `#${i.number}: ${i.title} (${daysSince(i.updated_at)}d)`),
    community_health: communityProfile?.health_percentage ?? null,
    dependabot_alert_count: dependabot ? dependabot.count : null,
    dependabot_max_severity: dependabot?.max_severity ?? null,
    code_scanning_alert_count: codeScanning ? codeScanning.count : null,
    code_scanning_max_severity: codeScanning?.max_severity ?? null,
    secret_scanning_alert_count: secretScanning ? secretScanning.count : null,
    // Dependabot automated security fixes (ADR-012 Phase 3), tri-state.
    automated_security_fixes_active: autofixActive(autofix),
    ci_pass_rate: ciPassRate?.pass_rate ?? null,
    bus_factor: computeBusFactor(mergedPRs),
    time_to_close_median: computeTimeToCloseMedian(closedIssues),
  };
}

function classifyRepos(repos) {
  const now = Date.now();
  const sixMonths = 180 * 24 * 60 * 60 * 1000;
  const oneYear = 365 * 24 * 60 * 60 * 1000;
  const twoYears = 2 * oneYear;

  return {
    active: repos
      .filter(r => !r.archived && !r.fork && (now - new Date(r.pushed_at).getTime()) < sixMonths)
      .map(r => r.name),
    maintained: repos
      .filter(r => !r.archived && !r.fork
        && (now - new Date(r.pushed_at).getTime()) >= sixMonths
        && (now - new Date(r.pushed_at).getTime()) < oneYear)
      .map(r => r.name),
    dormant: repos
      .filter(r => !r.archived && !r.fork
        && (now - new Date(r.pushed_at).getTime()) >= oneYear
        && (now - new Date(r.pushed_at).getTime()) < twoYears)
      .map(r => r.name),
    archive_candidates: repos
      .filter(r => !r.archived && !r.fork && (now - new Date(r.pushed_at).getTime()) >= twoYears)
      .map(r => r.name),
    forks: repos.filter(r => r.fork).map(r => r.name),
    archived: repos.filter(r => r.archived).map(r => r.name),
  };
}

export function computeBusFactor(mergedPRs) {
  if (!mergedPRs || mergedPRs.length === 0) return null;

  const humanPRs = mergedPRs.filter(pr =>
    pr.author && !pr.author.includes('[bot]') && !pr.author.startsWith('app/')
  );

  if (humanPRs.length === 0) return 0;
  if (humanPRs.length < 5) return null;

  const authorCounts = {};
  for (const pr of humanPRs) {
    authorCounts[pr.author] = (authorCounts[pr.author] || 0) + 1;
  }

  const sorted = Object.values(authorCounts).sort((a, b) => b - a);
  const threshold = humanPRs.length * 0.5;
  let cumulative = 0;

  for (let i = 0; i < sorted.length; i++) {
    cumulative += sorted[i];
    if (cumulative >= threshold) return i + 1;
  }

  return sorted.length;
}

export function computeTimeToCloseMedian(closedIssues) {
  if (!closedIssues || closedIssues.length === 0) return null;

  const durations = closedIssues
    .filter(i => i.created_at && i.closed_at)
    .map(i => (new Date(i.closed_at).getTime() - new Date(i.created_at).getTime()) / (1000 * 60 * 60 * 24));

  if (durations.length === 0) return null;

  durations.sort((a, b) => a - b);
  const mid = Math.floor(durations.length / 2);
  const median = durations.length % 2 === 0
    ? (durations[mid - 1] + durations[mid]) / 2
    : durations[mid];

  return {
    median_days: Math.round(median * 10) / 10,
    sample_size: durations.length,
  };
}

function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().split('T')[0];
}

function daysSince(dateStr) {
  return Math.floor((Date.now() - new Date(dateStr).getTime()) / (1000 * 60 * 60 * 24));
}
