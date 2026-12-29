// Type checks for JSON read back from the repo-butler-data branch.
//
// That branch is unprotected (SECURITY.md) and its files are rendered into the
// public dashboard, so a value read from it is data of unknown type, not the
// number the pipeline wrote. A count that comes back as a string is how markup
// would reach a page, because counts are interpolated without escaping. These
// helpers give every count a number or null at the read boundary; strings are
// left to the render sites, which escape them.

import { REPO_NAME_PATTERN } from './safety.js';

/** `v` when it is a finite number, otherwise null. Numeric strings are not numbers. */
export function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** `v` when it is a finite number, otherwise `fallback`. */
export function finiteOr(v, fallback = 0) {
  return finiteOrNull(v) ?? fallback;
}

const flagOrNull = v => (typeof v === 'boolean' ? v : null);
const stringOrNull = v => (typeof v === 'string' ? v : null);
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// The data branch names its weekly files `2026-W07.json`; the week key becomes
// a chart label, so anything else is not a week.
const WEEK_KEY = /^\d{4}-W\d{2}$/;
export function isWeekKey(v) {
  return typeof v === 'string' && WEEK_KEY.test(v);
}

// GitHub's repository name characters. Names read from the branch reach MCP
// answers, so anything else is dropped.
/** The repo names in `v`, or null (unknown) when it is not a list. */
export function trustedRepoNames(v) {
  if (!Array.isArray(v)) return null;
  return v.filter(n => typeof n === 'string' && n.length <= 100 && n !== '.' && n !== '..' && REPO_NAME_PATTERN.test(n));
}

// Keys that hold a count wherever they appear in a cached object: alert
// summaries, traffic, PR and issue listings, cycle time, libyear, and the
// GitHub repository and issue objects the chart cache stores whole.
const NUMERIC_KEYS = new Set([
  'count', 'critical', 'high', 'medium', 'low', 'uniques', 'total', 'total_count',
  'opened', 'closed', 'number', 'comments', 'age_days', 'stale_days',
  'median_hours', 'p90_hours', 'sample_size', 'health_percentage',
  'total_libyear', 'dependency_count', 'libyear',
  'stargazers_count', 'forks_count', 'subscribers_count', 'watchers_count',
  'open_issues_count', 'open_issues', 'open_bugs', 'open_prs', 'contributors',
]);

// Deepest nesting copied. The cache's own objects are a few levels deep (a
// GitHub issue with its labels and user is the deepest); anything past this is
// not something the pipeline wrote.
const MAX_DEPTH = 12;

/**
 * A copy of a cached JSON value with every NUMERIC_KEYS property forced to a
 * finite number or null. Structure, strings and booleans are kept as they are.
 * Keys that could reach the prototype are dropped.
 */
export function withTrustedNumbers(value, depth = 0) {
  if (depth > MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map(v => withTrustedNumbers(v, depth + 1));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = NUMERIC_KEYS.has(k) ? finiteOrNull(v) : withTrustedNumbers(v, depth + 1);
  }
  return out;
}

// The fields of a cached `details` entry, by type. This is the list
// fetchFreshDetails returns (report-portfolio-data.js) plus `contributors` and
// `contributorsCapped`, which REPORT adds before caching. A key that is not listed is not copied: add
// it here in the change that starts caching it.
const DETAIL_NUMBERS = ['commits', 'ci', 'communityHealth', 'ciPassRate', 'open_issues', 'open_bugs', 'open_prs', 'contributors'];
const DETAIL_FLAGS = [
  'hasIssueTemplate', 'hasAutoMergeWorkflow', 'hasReleaseWorkflow', 'hasOsvScanner', 'allowAutoMerge',
  'hasCodeowners', 'hasSecurityPolicy', 'hasCopilotReview', 'requiresStatusChecks',
  'contributorsCapped', 'openPRsCapped',
];
const DETAIL_STRINGS = ['license', 'released_at'];
const DETAIL_OBJECTS = ['vulns', 'autofix', 'codeScanning', 'secretScanning', 'traffic', 'libyear'];
export const CACHED_DETAIL_KEYS = Object.freeze([...DETAIL_NUMBERS, 'weekly', ...DETAIL_FLAGS, ...DETAIL_STRINGS, ...DETAIL_OBJECTS, 'sbom']);

// The inventory iterates `packages` and calls string methods on their fields.
// Anything that is not a whole SBOM is null (unread, so it is fetched again),
// never an empty or a partial one. `version` and `purl` are never cached, so
// they read as null whatever the branch holds: the package keeps its public
// shape (render-api.d.ts), and libyear asks no registry about a cached row.
function trustedSbom(sbom) {
  if (!isPlainObject(sbom) || !Array.isArray(sbom.packages) || sbom.count !== sbom.packages.length) return null;
  if (!sbom.packages.every(p => isPlainObject(p) && stringOrNull(p.id) && stringOrNull(p.name)
    && (p.license == null || typeof p.license === 'string'))) return null;
  const packages = sbom.packages.map(p => ({
    id: p.id, name: p.name, version: null, purl: null, license: p.license ?? null,
  }));
  return { count: sbom.count, packages };
}

/**
 * An allow-listed, type-checked copy of a cached `details` entry. A listed key
 * that is absent stays absent, so "never recorded" still differs from null.
 * A value of the wrong type becomes null (unknown), never a guess.
 */
export function trustedDetails(details) {
  if (!isPlainObject(details)) return {};
  const out = {};
  const has = k => Object.hasOwn(details, k);
  for (const k of DETAIL_NUMBERS) if (has(k)) out[k] = finiteOrNull(details[k]);
  if (has('weekly')) out.weekly = Array.isArray(details.weekly) ? details.weekly.map(n => finiteOr(n, 0)) : [];
  for (const k of DETAIL_FLAGS) if (has(k)) out[k] = flagOrNull(details[k]);
  for (const k of DETAIL_STRINGS) if (has(k)) out[k] = stringOrNull(details[k]);
  for (const k of DETAIL_OBJECTS) {
    if (!has(k)) continue;
    out[k] = isPlainObject(details[k]) ? withTrustedNumbers(details[k]) : null;
  }
  if (has('sbom')) out.sbom = trustedSbom(details.sbom);
  return out;
}

// Upper bound on a cached per-author PR count. REPORT expands each count into
// that many array entries to compute the bus factor, so an absurd one is a
// memory bomb rather than a wrong number. The fresh path counts at most a few
// hundred merged PRs per repo.
const MAX_AUTHOR_COUNT = 10_000;

const listOf = (v, map) => (Array.isArray(v) ? v.filter(isPlainObject).map(map) : []);

/** A type-checked copy of a cached `chartData` entry (see fetchRepoChartData). */
export function trustedChartData(cd) {
  if (!isPlainObject(cd)) return null;
  const objects = v => (Array.isArray(v) ? v.filter(isPlainObject).map(o => withTrustedNumbers(o)) : []);
  return {
    prActivity: listOf(cd.prActivity, m => ({ month: String(m.month ?? ''), count: finiteOr(m.count, 0) })),
    issueActivity: listOf(cd.issueActivity, m => ({ month: String(m.month ?? ''), opened: finiteOr(m.opened, 0), closed: finiteOr(m.closed, 0) })),
    openPRs: objects(cd.openPRs),
    weeklyCommits: Array.isArray(cd.weeklyCommits) ? cd.weeklyCommits.map(n => finiteOr(n, 0)) : [],
    cycleTime: isPlainObject(cd.cycleTime) ? withTrustedNumbers(cd.cycleTime) : null,
    releases: objects(cd.releases),
    openIssues: objects(cd.openIssues),
    openIssueCount: finiteOrNull(cd.openIssueCount),
    closedIssues: objects(cd.closedIssues),
    meta: isPlainObject(cd.meta) ? withTrustedNumbers(cd.meta) : null,
    communityProfile: isPlainObject(cd.communityProfile) ? withTrustedNumbers(cd.communityProfile) : null,
    prAuthors: listOf(cd.prAuthors, a => ({
      ...withTrustedNumbers(a),
      author: String(a.author ?? ''),
      count: Math.min(Math.max(0, Math.trunc(finiteOr(a.count, 0))), MAX_AUTHOR_COUNT),
    })),
    prAuthorsCapped: cd.prAuthorsCapped === true,
    releasesCapped: cd.releasesCapped === true,
    openIssuesCapped: cd.openIssuesCapped === true,
    contributors: finiteOr(cd.contributors, 0),
  };
}

/**
 * A type-checked copy of the repo cache (snapshots/repo-cache.json). Entries
 * that are not objects are dropped, which reads as a cache miss for that repo
 * and costs one refetch. Returns null when the file is not a cache at all.
 */
export function trustedRepoCache(cache) {
  if (!isPlainObject(cache) || !isPlainObject(cache.repos)) return null;
  const repos = {};
  for (const [name, entry] of Object.entries(cache.repos)) {
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    if (!isPlainObject(entry)) continue;
    // A key the entry does not carry stays absent; one of the wrong type
    // becomes null. Either way the cache-hit test fails closed (a refetch).
    const out = {};
    if (Object.hasOwn(entry, 'schemaVersion')) out.schemaVersion = finiteOrNull(entry.schemaVersion);
    if (Object.hasOwn(entry, 'id')) out.id = finiteOrNull(entry.id);
    if (Object.hasOwn(entry, 'pushed_at')) out.pushed_at = stringOrNull(entry.pushed_at);
    if (Object.hasOwn(entry, 'open_issues_count')) out.open_issues_count = finiteOrNull(entry.open_issues_count);
    if (Object.hasOwn(entry, 'details')) out.details = trustedDetails(entry.details);
    const chartData = trustedChartData(entry.chartData);
    if (chartData) out.chartData = chartData;
    repos[name] = out;
  }
  return { ...cache, repos };
}
