// MONITOR phase: continuous event detection for new threats, issues, PRs, and security alerts.
// Compares current state against a stored cursor to find what's new since the last check.
// Designed to run frequently (every 15 min via cron or on webhook events).

import { createClient } from './github.js';
import { triageEvents } from './council.js';
import { isBlocked } from './report-shared.js';

const CURSOR_PATH = 'snapshots/monitor-cursor.json';
// How many ids each known_* list remembers. It must stay above the largest
// listing below (500, paginate's own cap), so that nothing still listed is ever
// dropped.
const MAX_KNOWN = 1000;
// Alerts are read as one page: Dependabot rejects `page`, which paginate uses.
const ALERT_PAGE = 100;

// Thin orchestration wrapper used by the index dispatcher. Runs the monitor
// detection phase and, if events were detected and a provider is configured,
// runs the council triage step. The one place the cursor is saved.
export async function runMonitor(context) {
  const monitorResult = await monitor(context);
  context.monitorEvents = monitorResult.events;

  if (monitorResult.events.length > 0 && context.provider) {
    const triage = await triageEvents(context, monitorResult.events);
    context.triageResult = triage;
    console.log(`Monitor triage: ${triage.actionable.length} actionable, ${triage.watch.length} watching, ${triage.dismissed.length} dismissed.`);
  }

  // The cursor marks events as seen, so it moves only after a model had its
  // chance at them: with no provider, or a triage that threw, it stays put.
  if (context.provider) {
    await saveCursor(context.store, monitorResult.cursor);
  } else {
    console.log('Monitor: no usable model, cursor not advanced.');
  }

  return monitorResult;
}

// Event types the monitor can detect.
export const EVENT_TYPES = {
  NEW_ISSUE: 'new_issue',
  NEW_PR: 'new_pr',
  SECURITY_ALERT: 'security_alert',
  CI_FAILURE: 'ci_failure',
  STALE_ISSUE: 'stale_issue',
  RELEASE: 'release',
  LABEL_CHANGE: 'label_change',
};

// Severity levels for prioritising events.
const SEVERITY = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export async function monitor(context) {
  const { owner, repo, token, store, config } = context;
  const gh = createClient(token);

  console.log(`Monitoring ${owner}/${repo} for new events...`);

  const cursor = await loadCursor(store);
  const now = new Date().toISOString();
  const since = cursor?.timestamp || new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const [issues, prs, security, ci, releases] = await Promise.all([
    detectNewIssues(gh, owner, repo, cursor),
    detectNewPRs(gh, owner, repo, cursor),
    detectSecurityAlerts(gh, owner, repo, cursor),
    detectCIFailures(gh, owner, repo, since),
    detectNewReleases(gh, owner, repo, cursor),
  ]);

  const events = [...issues.events, ...prs.events, ...security.events, ...ci, ...releases.events];

  // Detect stale issues (no API call needed if we have snapshot).
  if (context.snapshot) {
    const stale = detectStaleIssues(context.snapshot, config);
    events.push(...stale);
  }

  events.sort((a, b) => (SEVERITY[b.severity] || 0) - (SEVERITY[a.severity] || 0));

  // Built here, saved by runMonitor.
  const newCursor = buildCursor({ cursor, events, timestamp: now, owner, repo, issues, prs, security, releases });

  console.log(`Detected ${events.length} events (${events.filter(e => SEVERITY[e.severity] >= SEVERITY.high).length} high+ severity).`);

  return { events, cursor: newCursor, since };
}

// --- Detectors ---
// A detector with a known_* list returns its new events and every id it listed,
// new or not, because the cursor has to remember them all. The issue and PR
// detectors also date new items against their last successful listing, and
// return that date as `unreadSince` when this listing fails.

async function detectNewIssues(gh, owner, repo, cursor) {
  const since = cursor?.issues_since || cursor?.timestamp || new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  try {
    const issues = await gh.paginate(`/repos/${owner}/${repo}/issues`, {
      params: { state: 'open', sort: 'created', direction: 'desc', since },
    });

    const knownNumbers = new Set(cursor?.known_issue_numbers || []);
    const listed = issues.filter(i => !i.pull_request);
    // `since` on this endpoint means updated since, so check the creation date too.
    const newIssues = listed.filter(i => !knownNumbers.has(i.number) && i.created_at >= since);

    const events = newIssues.map(i => ({
      type: EVENT_TYPES.NEW_ISSUE,
      severity: classifyIssueSeverity(i),
      title: `New issue #${i.number}: ${i.title}`,
      number: i.number,
      author: i.user?.login,
      labels: i.labels.map(l => l.name),
      reactions: i.reactions?.total_count || 0,
      url: i.html_url,
      created_at: i.created_at,
    }));
    return { events, listed: listed.map(i => i.number) };
  } catch (err) {
    console.warn(`Monitor: failed to detect new issues: ${err.message}`);
    return { events: [], listed: [], unreadSince: since };
  }
}

async function detectNewPRs(gh, owner, repo, cursor) {
  const since = cursor?.prs_since || cursor?.timestamp || new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  try {
    const prs = await gh.paginate(`/repos/${owner}/${repo}/pulls`, {
      params: { state: 'open', sort: 'created', direction: 'desc' },
    });

    const knownNumbers = new Set(cursor?.known_pr_numbers || []);
    const newPRs = prs.filter(p => !knownNumbers.has(p.number) && p.created_at >= since);

    const events = newPRs.map(p => ({
      type: EVENT_TYPES.NEW_PR,
      severity: 'info',
      title: `New PR #${p.number}: ${p.title}`,
      number: p.number,
      author: p.user?.login,
      labels: p.labels.map(l => l.name),
      draft: p.draft,
      url: p.html_url,
      created_at: p.created_at,
    }));
    return { events, listed: prs.map(p => p.number) };
  } catch (err) {
    console.warn(`Monitor: failed to detect new PRs: ${err.message}`);
    return { events: [], listed: [], unreadSince: since };
  }
}

// Scanner config for detectSecurityAlerts. Each entry describes one GitHub
// security scanning surface: the API path, the cursor field that holds known
// alert IDs, and how to map an alert into a SECURITY_ALERT event. Adding a new
// scanner is a one-entry change.
export const SCANNERS = [
  {
    source: 'dependabot',
    path: '/repos/{owner}/{repo}/dependabot/alerts',
    knownField: 'known_dependabot_alerts',
    buildEvent: (a) => ({
      severity: a.security_vulnerability?.severity || a.security_advisory?.severity || 'medium',
      title: `Dependabot: ${a.security_advisory?.summary || `Alert #${a.number}`}`,
      package: a.dependency?.package?.name,
    }),
  },
  {
    source: 'code_scanning',
    path: '/repos/{owner}/{repo}/code-scanning/alerts',
    knownField: 'known_code_scanning_alerts',
    buildEvent: (a) => ({
      severity: a.rule?.security_severity_level || 'medium',
      title: `Code scanning: ${a.rule?.description || `Alert #${a.number}`}`,
      rule: a.rule?.id,
    }),
  },
  {
    source: 'secret_scanning',
    path: '/repos/{owner}/{repo}/secret-scanning/alerts',
    knownField: 'known_secret_scanning_alerts',
    buildEvent: (a) => ({
      severity: 'critical',
      title: `Secret exposed: ${a.secret_type_display_name || a.secret_type}`,
    }),
  },
];

async function detectSecurityAlerts(gh, owner, repo, cursor) {
  const events = [];
  // Both keyed by cursor field. A scanner that could not be read has no entry.
  const listed = {};
  // Set when the page was full, so there may be open alerts beyond it.
  const partial = {};

  for (const scanner of SCANNERS) {
    try {
      const path = scanner.path.replace('{owner}', owner).replace('{repo}', repo);
      const data = await gh.request(path, { params: { state: 'open', per_page: ALERT_PAGE } });
      if (!Array.isArray(data)) throw new Error('response was not a list');
      const knownAlerts = new Set(cursor?.[scanner.knownField] || []);

      listed[scanner.knownField] = data.map(a => a.number);
      partial[scanner.knownField] = data.length >= ALERT_PAGE;
      for (const alert of data) {
        if (knownAlerts.has(alert.number)) continue;
        events.push({
          type: EVENT_TYPES.SECURITY_ALERT,
          source: scanner.source,
          number: alert.number,
          url: alert.html_url,
          created_at: alert.created_at,
          ...scanner.buildEvent(alert),
        });
      }
    } catch (err) {
      // Distinguish "scanner not available" (403/404 — token scope or
      // intentionally not enabled) from real failures (5xx, network errors).
      // The first is informational and gets a Note: log; the second deserves
      // a warning so it's visible in monitor logs.
      const msg = err?.message || String(err);
      const label = scanner.source.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());
      if (err?.status === 403 || err?.status === 404) {
        console.log(`Note: ${label} alerts not available for ${owner}/${repo} (${msg})`);
      } else {
        console.warn(`Monitor: failed to detect ${label} alerts for ${owner}/${repo}: ${msg}`);
      }
    }
  }

  return { events, listed, partial };
}

async function detectCIFailures(gh, owner, repo, since) {
  try {
    const data = await gh.request(`/repos/${owner}/${repo}/actions/runs`, {
      params: { status: 'completed', per_page: 20 },
    });
    const runs = data.workflow_runs || [];

    return runs
      .filter(r => r.conclusion === 'failure' && r.updated_at >= since)
      .map(r => ({
        type: EVENT_TYPES.CI_FAILURE,
        severity: 'medium',
        title: `CI failure: ${r.name} on ${r.head_branch}`,
        run_id: r.id,
        workflow: r.name,
        branch: r.head_branch,
        url: r.html_url,
        created_at: r.updated_at,
      }));
  } catch {
    return [];
  }
}

async function detectNewReleases(gh, owner, repo, cursor) {
  try {
    const releases = await gh.paginate(`/repos/${owner}/${repo}/releases`, { max: 5 });
    const knownTags = new Set(cursor?.known_release_tags || []);

    const events = releases
      .filter(r => !knownTags.has(r.tag_name))
      .map(r => ({
        type: EVENT_TYPES.RELEASE,
        severity: 'info',
        title: `New release: ${r.tag_name} ${r.name || ''}`.trim(),
        tag: r.tag_name,
        prerelease: r.prerelease,
        url: r.html_url,
        created_at: r.published_at,
      }));
    return { events, listed: releases.map(r => r.tag_name) };
  } catch {
    return { events: [], listed: [] };
  }
}

function detectStaleIssues(snapshot, config) {
  const staleDays = config?.monitor?.stale_days || 30;
  const now = Date.now();
  const events = [];

  for (const issue of snapshot.issues?.open || []) {
    const updatedAt = new Date(issue.updated_at).getTime();
    const daysSinceUpdate = Math.floor((now - updatedAt) / (1000 * 60 * 60 * 24));

    if (daysSinceUpdate >= staleDays && !isBlocked(issue.labels)) {
      events.push({
        type: EVENT_TYPES.STALE_ISSUE,
        severity: 'low',
        title: `Stale issue #${issue.number}: ${issue.title} (${daysSinceUpdate}d inactive)`,
        number: issue.number,
        days_inactive: daysSinceUpdate,
        labels: issue.labels,
      });
    }
  }

  return events;
}

// --- Severity classification ---

function classifyIssueSeverity(issue) {
  const labels = (issue.labels || []).map(l => (typeof l === 'string' ? l : l.name).toLowerCase());

  if (labels.some(l => l.includes('security') || l.includes('vulnerability'))) return 'critical';
  if (labels.some(l => l.includes('bug') || l.includes('defect'))) return 'high';
  if (labels.some(l => l.includes('breaking'))) return 'high';
  if ((issue.reactions?.total_count || 0) >= 5) return 'medium';
  return 'info';
}

// --- Cursor management ---

export async function loadCursor(store) {
  if (!store?.readJSON) return null;
  return store.readJSON(CURSOR_PATH);
}

// Build a cursor from the current state so next run can diff against it.
function buildCursor({ cursor, events, timestamp, owner, repo, issues, prs, security, releases }) {
  // Issue, PR and release listings only show a recent window, so what they list
  // is added to what is already known. A failed listing adds nothing.
  const remember = (field, listed) =>
    [...new Set([...listed, ...(cursor?.[field] || [])])].slice(0, MAX_KNOWN);
  // An alert listing that is the whole open set replaces the list, so a
  // reopened alert is reported again. A full page may not be the whole set, so
  // it only adds. An unread scanner keeps its list.
  const alerts = (field) => security.partial[field]
    ? remember(field, security.listed[field])
    : security.listed[field] ?? cursor?.[field] ?? [];

  return {
    timestamp,
    repository: `${owner}/${repo}`,
    issues_since: issues.unreadSince ?? timestamp,
    prs_since: prs.unreadSince ?? timestamp,
    known_issue_numbers: remember('known_issue_numbers', issues.listed),
    known_pr_numbers: remember('known_pr_numbers', prs.listed),
    known_dependabot_alerts: alerts('known_dependabot_alerts'),
    known_code_scanning_alerts: alerts('known_code_scanning_alerts'),
    known_secret_scanning_alerts: alerts('known_secret_scanning_alerts'),
    known_release_tags: remember('known_release_tags', releases.listed),
    last_event_count: events.length,
  };
}

export async function saveCursor(store, cursor) {
  if (!store?.writeJSON) return;
  try {
    await store.writeJSON(CURSOR_PATH, cursor);
  } catch (err) {
    console.warn(`Monitor: failed to save cursor: ${err.message}`);
  }
}
