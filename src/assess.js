// ASSESS phase: compare current snapshot against previous, identify what changed.
// No LLM needed for the diff itself — the LLM summarises the changes.

import { sanitizeForPrompt, wrapPrompt } from './safety.js';
import { isRoadmapUpdatePr } from './update.js';
import { finiteOr, finiteOrNull, isWeekKey } from './data-trust.js';

// Thin orchestration wrapper used by the index dispatcher. Runs the diff/LLM
// assessment and computes weekly trend direction.
export async function runAssess(context) {
  const { weeklyHistory } = context;

  const assessment = await assess(context);
  context.assessment = assessment;
  if (assessment?.assessment) console.log('Assessment:', assessment.assessment);

  if (weeklyHistory?.length > 0) {
    context.trends = computeTrends(weeklyHistory);
    console.log(`Trend direction: ${context.trends.direction} (${context.trends.weeks.length} weeks)`);
  }

  return assessment;
}

export async function assess(context) {
  const { snapshot, previousSnapshot, provider } = context;

  if (!snapshot) {
    console.log('No current snapshot — run OBSERVE first.');
    return null;
  }

  const diff = computeDiff(snapshot, previousSnapshot);
  console.log('Changes detected:', JSON.stringify(diff.counts, null, 2));

  if (!diff.hasChanges) {
    console.log('No meaningful changes since last run.');
    return { diff, assessment: 'No changes detected since the previous observation.' };
  }

  if (!provider) {
    console.log('No LLM provider configured — returning raw diff only.');
    return { diff, assessment: null };
  }

  const prompt = buildAssessPrompt(snapshot, diff, context.config?.context);
  const assessment = await provider.generate(prompt);

  return { diff, assessment };
}

function computeDiff(current, previous) {
  if (!previous) {
    return {
      hasChanges: true,
      isFirstRun: true,
      counts: {
        open_issues: current.summary.open_issues,
        recently_closed: current.summary.recently_closed,
        recently_merged_prs: current.summary.recently_merged_prs,
      },
      new_issues: current.issues.open,
      closed_issues: current.issues.recently_closed,
      merged_prs: current.pull_requests.recently_merged.filter(p => !isRoadmapUpdatePr(p)),
    };
  }

  const prevOpenNumbers = new Set(previous.issues.open.map(i => i.number));
  const currOpenNumbers = new Set(current.issues.open.map(i => i.number));

  const newIssues = current.issues.open.filter(i => !prevOpenNumbers.has(i.number));
  const resolvedIssues = previous.issues.open.filter(i => !currOpenNumbers.has(i.number));

  const prevMergedNumbers = new Set(previous.pull_requests.recently_merged.map(p => p.number));
  // The butler's own roadmap PRs are not new work: fed back in, each one
  // became the subject of the next roadmap entry (see isRoadmapUpdatePr).
  const newMergedPRs = current.pull_requests.recently_merged
    .filter(p => !prevMergedNumbers.has(p.number) && !isRoadmapUpdatePr(p));

  const prevReleaseTags = new Set(previous.releases.map(r => r.tag));
  const newReleases = current.releases.filter(r => !prevReleaseTags.has(r.tag));

  const labelChanges = diffLabels(
    current.issues.open.flatMap(i => i.labels),
    previous.issues.open.flatMap(i => i.labels),
  );

  const hasChanges = newIssues.length > 0 || resolvedIssues.length > 0
    || newMergedPRs.length > 0 || newReleases.length > 0;

  return {
    hasChanges,
    isFirstRun: false,
    counts: {
      new_issues: newIssues.length,
      resolved_issues: resolvedIssues.length,
      new_merged_prs: newMergedPRs.length,
      new_releases: newReleases.length,
    },
    new_issues: newIssues,
    resolved_issues: resolvedIssues,
    new_merged_prs: newMergedPRs,
    new_releases: newReleases,
    label_changes: labelChanges,
    stale_awaiting_feedback: current.summary.stale_awaiting_feedback,
  };
}

function diffLabels(currentLabels, previousLabels) {
  const currCounts = {};
  const prevCounts = {};
  for (const l of currentLabels) currCounts[l] = (currCounts[l] || 0) + 1;
  for (const l of previousLabels) prevCounts[l] = (prevCounts[l] || 0) + 1;

  const changes = {};
  const allLabels = new Set([...Object.keys(currCounts), ...Object.keys(prevCounts)]);
  for (const label of allLabels) {
    const curr = currCounts[label] || 0;
    const prev = prevCounts[label] || 0;
    if (curr !== prev) {
      changes[label] = { was: prev, now: curr };
    }
  }
  return changes;
}

export function computeTrends(weeklySnapshots) {
  if (!weeklySnapshots || weeklySnapshots.length === 0) {
    return { weeks: [], direction: 'stable' };
  }

  // Weekly snapshots are read back from the data branch and these values are
  // drawn on a chart, so each is a number or it is nothing (data-trust.js).
  const weeks = weeklySnapshots.map(s => ({
    week: isWeekKey(s._week) ? s._week : 'unknown',
    // An explicit null (unknown, #531) stays null: the chart shows a gap, not
    // a zero. A missing field keeps reading as 0, as before. A value that is
    // not a number is unknown too.
    open_issues: s.summary?.open_issues == null
      ? (s.summary?.open_issues === null ? null : 0)
      : finiteOrNull(s.summary.open_issues),
    merged_prs: finiteOr(s.summary?.recently_merged_prs, 0),
    releases: finiteOr(Array.isArray(s.releases) ? s.releases.length : s.summary?.releases, 0),
  }));

  if (weeks.length < 2) {
    return { weeks, direction: 'stable' };
  }

  // Direction from the first and last KNOWN counts, so an unread week reads
  // as neither a shrinking nor a growing backlog.
  const known = weeks.map(w => w.open_issues).filter(n => n != null);
  if (known.length < 2) return { weeks, direction: 'stable' };
  const first = known[0];
  const last = known[known.length - 1];
  const direction = last > first ? 'growing' : last < first ? 'shrinking' : 'stable';

  return { weeks, direction };
}

export function buildAssessPrompt(snapshot, diff, projectContext) {
  const items = [
    `Current state: ${snapshot.summary.open_issues} open issues, ${snapshot.summary.recently_merged_prs} merged PRs (${snapshot.summary.recently_closed} issues closed) in the last 90 days.`,
    `Latest release: ${snapshot.summary.latest_release}`,
    '',
  ];

  if (diff.isFirstRun) {
    items.push('This is the first observation — no previous data to compare against.');
    items.push('Provide an initial health assessment based on the current state.');
  } else {
    items.push(`Changes since last run:`);
    items.push(`- ${diff.counts.new_issues} new issues opened`);
    items.push(`- ${diff.counts.resolved_issues} issues resolved`);
    items.push(`- ${diff.counts.new_merged_prs} PRs merged`);
    items.push(`- ${diff.counts.new_releases} new releases`);

    if (diff.new_issues.length > 0) {
      items.push('', 'New issues:');
      for (const i of diff.new_issues.slice(0, 10)) {
        items.push(`  #${i.number}: ${sanitizeForPrompt(i.title)} [${i.labels.join(', ')}]`);
      }
    }

    if (diff.new_merged_prs.length > 0) {
      items.push('', 'Newly merged PRs:');
      for (const p of diff.new_merged_prs.slice(0, 10)) {
        items.push(`  #${p.number}: ${sanitizeForPrompt(p.title)}`);
      }
    }

    if (diff.new_releases.length > 0) {
      items.push('', 'New releases:');
      for (const r of diff.new_releases) {
        items.push(`  ${r.tag} (${r.published_at?.split('T')[0]})`);
      }
    }
  }

  if (diff.stale_awaiting_feedback?.length > 0) {
    items.push('', 'Stale issues awaiting feedback (>14 days):');
    for (const s of diff.stale_awaiting_feedback) {
      items.push(`  ${sanitizeForPrompt(s)}`);
    }
  }

  const outroLines = [
    'Provide a concise assessment (3-5 paragraphs) covering:',
    '1. What themes or patterns emerge from the changes?',
    '2. Are there any concerns (velocity drop, growing backlog, stale issues)?',
    '3. What should the maintainer focus on next?',
  ];

  return wrapPrompt({
    role: `You are a project health analyst. Assess the changes in ${snapshot.repository} since the last observation.`,
    projectContext,
    items,
    outroLines,
    compact: true,
  });
}
