// The record's collector: turns what changed on GitHub since the last run into
// events. Runs in the daily pipeline just before UPDATE, and with no position
// (a new repo, or the backfill) reads a repo's whole history the same way, so a
// rebuild and the daily runs derive identical events.
//
// GraphQL, because one query answers for a whole repo what REST needs a
// timeline request per issue for. Item bodies are never requested; release
// notes and ADR files are read and only ids and a cleaned title are kept.

import { createClient } from './github.js';
import { eligibleRepos } from './governance-repos.js';
import { findBlockedPattern, ISSUE_REF_PATTERN_SOURCE } from './safety.js';
import { isRoadmapUpdatePr } from './update.js';
import {
  cleanTitle, epochOf, isoSeconds, makeScrubber, shortHash, slimEvent,
  appendRecord, advanceRecordState, invalidNote, readRecordState, recordKeys, registerRepos, withdrawRepo,
} from './record.js';

// Read a little before the last position: a repo is read over several requests,
// GitHub's lists can lag, and the runner's clock is not GitHub's. What is read
// twice merges to nothing.
const OVERLAP_MS = 60 * 60 * 1000;
// The whole daily pass, whatever the backlog. Repos not reached keep their
// position and are read next time.
const DAILY_BUDGET_MS = 5 * 60 * 1000;
const ADR_DIR = 'docs/decisions';
const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });
// Errors carry a code because only a code or a status may reach a log.
const failure = code => Object.assign(new Error(code), { code });
const unreadable = () => failure('NOT_READABLE');

// --- GraphQL ---

// GitHub answers null for a linked item this token may not see.
const withoutNulls = v => (Array.isArray(v) ? v.filter(x => x !== null).map(withoutNulls)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withoutNulls(x)])) : v);

/**
 * A query function over the shared client. Retries what can pass, stops at
 * `deadline`, and throws rather than return a partial answer: only "no such
 * item" (deleted, transferred, or an issue asked for as a PR) reads as null.
 * GitHub's own error type becomes the code, so a missing permission is named.
 */
export function graphql(gh, { wait = pause, deadline = Infinity, attempts = 3 } = {}) {
  const stats = { requests: 0 };
  async function query(text, variables, { until = deadline } = {}) {
    let last;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await wait(attempt * 2000);
      if (Date.now() > Math.min(deadline, until)) throw failure('OUT_OF_TIME');
      stats.requests += 1;
      try {
        const body = await gh.request('/graphql', { method: 'POST', body: { query: text, variables } });
        const errors = Array.isArray(body?.errors) ? body.errors : [];
        if (body?.data && errors.every(e => e?.type === 'NOT_FOUND')) return withoutNulls(body.data);
        const type = errors.find(e => e?.type !== 'NOT_FOUND')?.type;
        last = failure(/^[A-Z_]{1,40}$/.test(type ?? '') ? `GRAPHQL_${type}` : 'GRAPHQL_ERRORS');
      } catch (err) {
        if (err.status >= 400 && err.status < 500) throw err;
        last = err;
      }
    }
    throw last;
  }
  return { query, stats };
}

const timeline = after => `timelineItems(itemTypes:[CLOSED_EVENT,REOPENED_EVENT,RENAMED_TITLE_EVENT], first:60${after}) { pageInfo { hasNextPage endCursor } nodes { __typename
  ... on ClosedEvent { createdAt stateReason actor { login __typename } closer { __typename ... on PullRequest { number repository { nameWithOwner } } } }
  ... on ReopenedEvent { createdAt actor { login __typename } }
  ... on RenamedTitleEvent { createdAt previousTitle } } }`;
const TIMELINE = timeline('');
const PR_REF = 'number mergedAt closedAt baseRefName repository { nameWithOwner }';
const ISSUE = `number title createdAt updatedAt closedAt stateReason author { login __typename } labels(first:30) { nodes { name } }
  closedByPullRequestsReferences(first:20, includeClosedPrs:true) { nodes { ${PR_REF} } } ${TIMELINE}`;
const PULL = `number title updatedAt closedAt mergedAt state baseRefName author { login __typename } mergedBy { login __typename } labels(first:30) { nodes { name } }
  closingIssuesReferences(first:20) { nodes { number repository { nameWithOwner } } } ${TIMELINE}`;
const PAGE = 'pageInfo { hasNextPage endCursor }';
const ISSUES = `issues(first:50, after:$issues, filterBy:{since:$since}, orderBy:{field:UPDATED_AT, direction:ASC}) { ${PAGE} nodes { ${ISSUE} } }`;
const PULLS = `pullRequests(first:$pulls, after:$pullsAfter, orderBy:{field:UPDATED_AT, direction:DESC}) { ${PAGE} nodes { ${PULL} } }`;
const RELEASES = `releases(first:100, after:$releases, orderBy:{field:CREATED_AT, direction:DESC}) { ${PAGE} nodes { tagName updatedAt isDraft } }`;
const FIRST_PAGE = `query($o:String!,$r:String!,$since:DateTime,$issues:String,$pulls:Int!,$pullsAfter:String,$releases:String) {
  repository(owner:$o, name:$r) { databaseId isPrivate defaultBranchRef { name } ${ISSUES} ${PULLS} ${RELEASES} } }`;
const NEXT_PAGE = {
  issues: `query($o:String!,$r:String!,$since:DateTime,$issues:String) { repository(owner:$o, name:$r) { ${ISSUES} } }`,
  pullRequests: `query($o:String!,$r:String!,$pulls:Int!,$pullsAfter:String) { repository(owner:$o, name:$r) { ${PULLS} } }`,
  releases: `query($o:String!,$r:String!,$releases:String) { repository(owner:$o, name:$r) { ${RELEASES} } }`,
};

// Many single items in few requests: one alias each, `field(v)` naming it.
async function lookUp(query, base, values, type, field, selection, size) {
  const found = [];
  for (let i = 0; i < values.length; i += size) {
    const part = values.slice(i, i + size);
    const vars = part.map((_, n) => `$v${n}:${type}!`).join(',');
    const aliases = part.map((_, n) => `a${n}: ${field}:$v${n}) { ${selection} }`).join('\n');
    const data = await query(`query($o:String!,$r:String!,${vars}) { repository(owner:$o, name:$r) { ${aliases} } }`,
      { ...base, ...Object.fromEntries(part.map((v, n) => [`v${n}`, v])) });
    if (!data.repository) throw unreadable();
    found.push(...Object.values(data.repository).filter(Boolean));
  }
  return found;
}

/**
 * Everything about one repo that changed since `since` (null: everything), and
 * what those items link to: an issue is in scope because of the pull request
 * that answers it, and a pull request's links can be made from the issue's side.
 */
export async function fetchChanges(query, { owner, name, id, since }) {
  const base = { o: owner, r: name };
  const vars = { ...base, since, issues: null, pulls: since ? 15 : 50, pullsAfter: null, releases: null };
  const { repository: first } = await query(FIRST_PAGE, vars);
  // Asked again here because the portfolio listing is minutes old by now, and
  // the name may already belong to a different repo.
  if (!first || first.isPrivate !== false || first.databaseId !== id) throw unreadable();

  const recent = n => !since || n.updatedAt >= since;
  const rest = async (field, variable, done = () => false) => {
    const nodes = [...first[field].nodes];
    let page = first[field];
    while (page.pageInfo.hasNextPage && !done(page.nodes)) {
      const data = await query(NEXT_PAGE[field], { ...vars, [variable]: page.pageInfo.endCursor });
      if (!data.repository) throw unreadable();
      page = data.repository[field];
      nodes.push(...page.nodes);
    }
    return nodes;
  };
  const issues = new Map((await rest('issues', 'issues')).map(i => [i.number, i]));
  // Newest change first, so the first page that reaches back to `since` is the last.
  const pulls = new Map((await rest('pullRequests', 'pullsAfter', nodes => !recent(nodes.at(-1))))
    .filter(recent).map(p => [p.number, p]));
  // Daily: the 100 newest releases. A late edit to an older one is not seen.
  const listed = (await rest('releases', 'releases', () => since !== null)).filter(r => !r.isDraft && recent(r));

  const seen = [...issues.values(), ...pulls.values(), ...listed].map(n => n.updatedAt);

  const here = ref => ref.repository.nameWithOwner.toLowerCase() === `${owner}/${name}`.toLowerCase();
  const wantedPulls = new Set([...issues.values()].flatMap(i => [
    ...i.closedByPullRequestsReferences.nodes.filter(p => p.mergedAt && here(p)),
    ...i.timelineItems.nodes.map(t => t.closer).filter(c => c?.__typename === 'PullRequest' && here(c)),
  ].map(p => p.number)).filter(n => !pulls.has(n)));
  for (const p of await lookUp(query, base, [...wantedPulls], 'Int', 'pullRequest(number', PULL, 20)) pulls.set(p.number, p);
  const wantedIssues = new Set([...pulls.values()].filter(p => p.mergedAt)
    .flatMap(p => p.closingIssuesReferences.nodes.filter(here).map(i => i.number)).filter(n => !issues.has(n)));
  for (const i of await lookUp(query, base, [...wantedIssues], 'Int', 'issue(number', ISSUE, 20)) issues.set(i.number, i);

  await completeTimelines(query, base, issues.values(), 'issue');
  await completeTimelines(query, base, pulls.values(), 'pullRequest');

  const releases = await lookUp(query, base, listed.map(r => r.tagName), 'String', 'release(tagName',
    'tagName name description publishedAt author { login __typename }', 25);
  const named = new Set(releases.flatMap(r => namedNumbers(r, owner, name)).filter(n => !pulls.has(n) && !issues.has(n)));
  const refs = await lookUp(query, base, [...named], 'Int', 'pullRequest(number', PR_REF, 50);

  return {
    defaultBranch: first.defaultBranchRef?.name ?? null,
    issues: [...issues.values()], pulls: [...pulls.values()], releases,
    mergedRefs: [...pulls.values(), ...refs],
    here, seen,
  };
}

// The rest of an item's timeline, for the rare one longer than a page.
async function completeTimelines(query, base, items, field) {
  for (const item of items) {
    let page = item.timelineItems.pageInfo;
    while (page?.hasNextPage) {
      const data = await query(`query($o:String!,$r:String!,$n:Int!,$after:String!) { repository(owner:$o, name:$r) { ${field}(number:$n) { ${timeline(', after:$after')} } } }`,
        { ...base, n: item.number, after: page.endCursor });
      const more = data.repository?.[field]?.timelineItems;
      if (!more) throw unreadable();
      item.timelineItems.nodes.push(...more.nodes);
      page = more.pageInfo;
    }
  }
}

function namedNumbers(release, owner, name) {
  const link = `https://github\\.com/${owner}/${name.replace(/\./g, '\\.')}/pull/\\d+`;
  const found = (release.description ?? '').matchAll(new RegExp(`${ISSUE_REF_PATTERN_SOURCE}|${link}`, 'g'));
  return [...new Set([...found].map(m => Number(/\d+$/.exec(m[0])[0])))].filter(n => n > 0 && n < 2 ** 31);
}

// --- Deriving events (pure) ---

const BUTLER_LOGIN = /^repo-butler/;
/** Who, as a role. A login never enters the record. */
export function roleOf(user, owner) {
  if (!user) return 'other';
  if (user.login === owner) return 'owner';
  // A release's author is typed User even for an app; the suffix is one no
  // person's login can have.
  if (user.__typename !== 'Bot' && !user.login.endsWith('[bot]')) return 'other';
  return BUTLER_LOGIN.test(user.login) ? 'butler' : 'bot';
}
const DEPENDENCY_BOTS = new Set(['dependabot', 'renovate']);
const isDependencyBump = p => p.author?.__typename === 'Bot' && DEPENDENCY_BOTS.has(p.author.login);

const COMMIT_TYPE = /^([A-Za-z]{2,12})(?:\([^)]{0,100}\))?(!?):/;
const typeOf = title => { const m = COMMIT_TYPE.exec(title); return m ? m[1].toLowerCase() + m[2] : undefined; };
// The title as it stood at `ts`: the first rename after it still holds the old one.
const titleAt = (item, ts) => item.timelineItems.nodes
  .find(t => t.__typename === 'RenamedTitleEvent' && t.createdAt > ts)?.previousTitle ?? item.title;
const hasLabel = (item, name) => item.labels.nodes.some(l => l.name === name);
// Names the default branches of these repos have had. A merge into anything
// else is a step inside another pull request, not something shipped.
const MAIN_LINES = ['main', 'master', 'develop'];
// A tag as an id: itself where the id's characters allow, otherwise cleaned
// with a hash, so `pkg/v1` and `pkg-v1` stay two releases.
const slug = tag => (/^[A-Za-z0-9._+-]{1,100}$/.test(tag) ? tag : `${tag.replace(/[^A-Za-z0-9._+-]/g, '-').slice(0, 80)}-${shortHash(tag)}`);
const inUrl = tag => encodeURIComponent(tag).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * The events of one repo's items. In scope: what the portfolio proposed,
 * decided and built. Left out: dependency bumps, the butler's own roadmap
 * pull requests, and other people's issues unless a shipped pull request
 * answers one or the owner declined it. `scrub` takes private names out of a tag.
 */
export function deriveEvents({ owner, name, key, title, scrub = t => t, changes }) {
  const { issues, pulls, releases, mergedRefs, defaultBranch, here } = changes;
  const web = `https://github.com/${owner}/${name}`;
  const role = user => roleOf(user, owner);
  const shippedLine = p => Boolean(p.mergedAt) && (p.baseRefName === defaultBranch || MAIN_LINES.includes(p.baseRefName));
  const closedAt = p => p.closedAt ?? p.mergedAt;
  const shippedId = p => `${key}#${p.number}@${epochOf(closedAt(p))}`;
  const events = [];
  const add = (e, answers = []) => events.push(slimEvent({ ...e, repo: key, title: title(e.title), answers }));

  // Only links GitHub itself recorded. A plain mention is right in about one
  // case in four (7 of a sample of 30), so mentions are not links.
  const answered = new Map(pulls.filter(shippedLine).map(p => [p.number,
    new Set(p.closingIssuesReferences.nodes.filter(here).map(i => i.number))]));
  const inScope = new Set();
  for (const i of issues) {
    for (const t of i.timelineItems.nodes) {
      if (t.closer?.__typename === 'PullRequest' && here(t.closer)) answered.get(t.closer.number)?.add(i.number);
      if (t.__typename === 'ClosedEvent' && t.stateReason === 'NOT_PLANNED' && role(t.actor) === 'owner') inScope.add(i.number);
    }
    if (i.closedByPullRequestsReferences.nodes.some(p => here(p) && shippedLine(p))) inScope.add(i.number);
    if (['owner', 'butler'].includes(role(i.author))) inScope.add(i.number);
  }
  for (const numbers of answered.values()) for (const n of numbers) inScope.add(n);

  const known = new Set(issues.map(i => i.number));
  for (const i of issues) {
    if (!inScope.has(i.number)) continue;
    const id = `${key}#${i.number}`;
    const url = `${web}/issues/${i.number}`;
    add({ id, ts: i.createdAt, kind: 'proposed', title: titleAt(i, i.createdAt), url, by: role(i.author) });
    const turns = i.timelineItems.nodes.filter(t => t.__typename !== 'RenamedTitleEvent');
    // A few old issues are closed with no recorded event; use the issue's own fields.
    if (i.closedAt && !turns.some(t => t.__typename === 'ClosedEvent')) {
      turns.push({ __typename: 'ClosedEvent', createdAt: i.closedAt, stateReason: i.stateReason, actor: null });
    }
    // The label is on the item, so it speaks for its last close only.
    const verdict = hasLabel(i, 'governance-declined') ? turns.findLast(t => t.__typename === 'ClosedEvent') : null;
    for (const t of turns) {
      const at = { id: `${id}@${epochOf(t.createdAt)}`, ts: t.createdAt, title: titleAt(i, t.createdAt), url, by: t.actor ? role(t.actor) : undefined };
      // Closed and reopened within one second must not share an id.
      if (t.__typename === 'ReopenedEvent') { add({ ...at, id: `${at.id}r`, kind: 'reopened' }, [id]); continue; }
      const declined = t === verdict || t.stateReason === 'NOT_PLANNED' || t.stateReason === 'DUPLICATE';
      const reason = t === verdict ? 'governance-declined'
        : t.stateReason === 'DUPLICATE' ? 'duplicate' : declined ? 'not-planned' : 'completed';
      add({ ...at, kind: declined ? 'declined' : 'decided', reason }, [id]);
    }
  }

  for (const p of pulls) {
    if (isDependencyBump(p) || isRoadmapUpdatePr(p)) continue;
    const url = `${web}/pull/${p.number}`;
    const written = by => { const author = role(p.author); return author === by ? undefined : author; };
    // Merged into a side branch, it shipped with the pull request that carried
    // it, and being closed before that was not a verdict on it either.
    if (p.mergedAt && !shippedLine(p)) continue;
    if (p.mergedAt) {
      const by = role(p.mergedBy);
      const was = titleAt(p, closedAt(p));
      add({ id: shippedId(p), ts: closedAt(p), kind: 'shipped', title: was, url, by: p.mergedBy ? by : undefined, author: written(by), type: typeOf(was) },
        [...answered.get(p.number)].filter(n => known.has(n)).map(n => `${key}#${n}`));
    }
    // Closed unmerged, then reopened and merged, it was judged twice. The label
    // speaks for the last close, which for a merged one is the merge.
    const verdict = hasLabel(p, 'governance-declined') && !p.mergedAt ? p.timelineItems.nodes.findLast(t => t.__typename === 'ClosedEvent') : null;
    for (const t of p.timelineItems.nodes) {
      if (t.__typename !== 'ClosedEvent' || (p.mergedAt && t.createdAt >= p.mergedAt)) continue;
      const by = role(t.actor);
      const was = titleAt(p, t.createdAt);
      add({
        id: `${key}#${p.number}@${epochOf(t.createdAt)}`, ts: t.createdAt, kind: 'declined', title: was, url, by, author: written(by), type: typeOf(was),
        reason: t === verdict ? 'governance-declined' : 'unmerged',
      });
    }
  }

  const merged = new Map(mergedRefs.filter(shippedLine).map(p => [p.number, p]));
  for (const r of releases) {
    if (!r.publishedAt) continue;
    const answers = namedNumbers(r, owner, name).map(n => merged.get(n)).filter(p => p && closedAt(p) <= r.publishedAt).map(shippedId);
    const plain = scrub(r.tagName) === r.tagName && !findBlockedPattern(r.tagName);
    add({
      id: `${key}:${plain ? slug(r.tagName) : `release-${epochOf(r.publishedAt)}`}`, ts: r.publishedAt, kind: 'released', title: r.name || r.tagName,
      url: plain ? `${web}/releases/tag/${inUrl(r.tagName)}` : `${web}/releases`, by: role(r.author),
    }, answers);
  }
  // Two events of one kind on one item in the same second share an id; the first stands.
  return [...new Map(events.toReversed().map(e => [e.id, e])).values()].toReversed();
}

// --- ADRs (the butler's own repo only) ---

const ADR_TREE = `file(path:"${ADR_DIR}") { object { ... on Tree { entries { name object { ... on Blob { text } } } } } }`;
const ADR_HISTORY = `query($o:String!,$r:String!,$since:GitTimestamp,$after:String) { repository(owner:$o, name:$r) { defaultBranchRef { name target { ... on Commit {
  history(first:10, after:$after, since:$since, path:"${ADR_DIR}") { ${PAGE} nodes { committedDate ${ADR_TREE} parents(first:1) { nodes { ${ADR_TREE} } } } } } } } } }`;

const adrFiles = commit => new Map((commit?.file?.object?.entries ?? [])
  .filter(e => /^\d{3}-.*\.md$/.test(e.name) && typeof e.object?.text === 'string')
  .map(e => [e.name.slice(0, 3), { path: `${ADR_DIR}/${e.name}`, text: e.object.text }]));
// An ADR that states no status is an accepted one.
const adrStatus = text => /^\*{0,2}Status:?\*{0,2}:?\s*\**([A-Za-z]+)/m.exec(text)?.[1].toLowerCase() ?? 'accepted';

/**
 * One event each time an ADR appears or its Status word changes on the default
 * branch, dated by the commit that did it. This repo squashes; an ADR commit
 * brought in by a merge commit long after it was written can be older than the
 * daily position, and then only a backfill finds it.
 */
export async function adrEvents(query, { owner, name, key, title, since }) {
  const events = [];
  const seen = [];
  let after = null;
  do {
    const data = await query(ADR_HISTORY, { o: owner, r: name, since, after });
    const branch = data.repository?.defaultBranchRef;
    const history = branch?.target?.history;
    if (!history) throw unreadable();
    for (const c of history.nodes) {
      const ts = isoSeconds(c.committedDate);
      seen.push(ts);
      const before = adrFiles(c.parents.nodes[0]);
      for (const [number, { path, text }] of adrFiles(c)) {
        const old = before.get(number);
        const status = adrStatus(text);
        if (old && adrStatus(old.text) === status) continue;
        const id = `${key}:adr-${number}`;
        const kind = status === 'proposed' ? 'proposed' : status === 'rejected' ? 'declined' : 'decided';
        const tracked = /Tracking issue: #(\d+)/.exec(text);
        events.push(slimEvent({
          id: old ? `${id}@${epochOf(ts)}` : id, ts, repo: key, kind, title: title(/^# (.+)$/m.exec(text)?.[1] ?? path),
          url: `https://github.com/${owner}/${name}/blob/${branch.name}/${path}`, by: 'owner', reason: kind === 'decided' ? 'accepted' : undefined,
          answers: [...(old ? [id] : []), ...(tracked ? [`${key}#${tracked[1]}`] : [])],
        }));
      }
    }
    after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
  } while (after);
  return { events, seen };
}

// --- One pass over the portfolio ---

/**
 * Derive events for each repo. One repo that cannot be read costs only itself:
 * it yields nothing and is counted, so its position stays where it was. The
 * oldest position is read first, and no repo may use more than half of the time
 * left before `deadline`, so a slow one cannot starve the rest on every run.
 * @returns {Promise<{ results: {id:number,key:string,events:object[],through:string}[], unread: string[], refused: number }>}
 *   `unread` holds one status or error code per repo that could not be read.
 */
export async function collectRecord(query, { owner, host, repos, state, publicNames, privateNames, deadline = Infinity, now = () => Date.now() }) {
  const { keys, refused } = recordKeys(state, repos);
  const scrub = makeScrubber({ owner, publicNames, privateNames });
  const title = text => cleanTitle(scrub(text)) || '[untitled]';
  const results = [];
  const unread = [];
  const positionOf = r => state?.repos?.[r.id]?.through ?? null;
  const oldestFirst = [...repos].sort((a, b) => Date.parse(positionOf(a) ?? 0) - Date.parse(positionOf(b) ?? 0));
  for (const { id, name } of oldestFirst) {
    const key = keys.get(id);
    if (!key) continue;
    const position = positionOf({ id });
    const until = Date.now() + (deadline - Date.now()) / 2;
    const ask = (text, variables) => query(text, variables, { until });
    const since = position && isoSeconds(Date.parse(position) - OVERLAP_MS);
    const started = isoSeconds(now());
    try {
      const changes = await fetchChanges(ask, { owner, name, id, since });
      const events = deriveEvents({ owner, name, key, title, scrub, changes });
      const { seen } = changes;
      if (name === host) {
        const adrs = await adrEvents(ask, { owner, name, key, title, since });
        events.push(...adrs.events);
        seen.push(...adrs.seen);
      }
      // The latest change seen, so a quiet repo does not cost a write. Never
      // later than the start: something may have changed behind the read.
      const latest = position ? [position, ...seen].reduce((a, b) => (a > b ? a : b)) : started;
      results.push({ id, key, events, through: latest < started ? latest : started });
    } catch (err) {
      // Counted, not named: a repo that turned private a moment ago ends here.
      unread.push(codeOf(err));
    }
  }
  return { results, unread, refused };
}

/** The portfolio as the record needs it, from what OBSERVE found. */
export function recordPortfolio(portfolio) {
  return {
    repos: eligibleRepos(portfolio.repos),
    publicNames: portfolio.repos.filter(r => !r.private).map(r => r.name),
    privateRepos: portfolio.privateRepos ?? [],
  };
}

// The ids of these repos that are public this second, under the same name.
async function publicNow(query, owner, repos) {
  const names = repos.map((_, n) => `$n${n}:String!`).join(',');
  const aliases = repos.map((_, n) => `a${n}: repository(owner:$o, name:$n${n}) { databaseId isPrivate }`).join('\n');
  const data = await query(`query($o:String!,${names}) { ${aliases} }`, { o: owner, ...Object.fromEntries(repos.map((r, n) => [`n${n}`, r.name])) });
  return new Set(repos.filter((r, n) => data[`a${n}`]?.isPrivate === false && data[`a${n}`].databaseId === r.id).map(r => r.id));
}

/**
 * Write what was collected, then move the position of every repo whose events
 * all landed. In that order: a run that dies in between is read again. Before
 * anything of a repo is written it is checked once more to be public, since
 * collecting takes minutes, and given its state entry, without which it could
 * never be withdrawn.
 * `repos`: id and current name; `keys`: id to the name it is recorded under.
 * @returns {Promise<object>} appendRecord's result, plus `held`: repos to read
 *   again; `blocked`: why nothing of some repos was written, one code each.
 */
export async function saveCollected(store, { query, owner, repos, keys, results, extra = [], ...options }) {
  const events = [...results.flatMap(r => r.events), ...extra];
  const named = new Set(events.map(e => e.repo));
  const writing = repos.filter(r => named.has(keys.get(r.id)));
  let allowed = new Set();
  const blocked = [];
  if (writing.length) {
    try {
      const open = await publicNow(query, owner, writing);
      const reg = await registerRepos(store, writing.filter(r => open.has(r.id)).map(r => [r.id, keys.get(r.id)]), options);
      allowed = reg.held;
      for (const r of writing) if (!allowed.has(keys.get(r.id))) blocked.push(!open.has(r.id) ? 'NOT_PUBLIC' : reg.ok ? 'WITHDRAWN' : `STATE_${reg.reason}`);
    } catch (err) {
      blocked.push(...writing.map(() => codeOf(err)));
    }
  }
  const appended = await appendRecord(store, events.filter(e => allowed.has(e.repo)), { owner, repos: allowed, ...options });
  const landed = results.filter(r => r.events.every(e => allowed.has(e.repo) && !appended.failed.has(e.ts.slice(0, 7))));
  const state = await advanceRecordState(store, landed, options);
  return { ...appended, held: results.length - landed.length, blocked, stateSaved: state.ok };
}

const codeOf = err => String(err.status ?? err.code ?? err.name);
/** `403 x2, OUT_OF_TIME x1`: what stopped repos, for a public log. */
export const tally = codes => [...new Set(codes)].map(c => `${c} x${codes.filter(x => x === c).length}`).join(', ');

/**
 * Pipeline step, before UPDATE. Never throws, and logs counts only: a failure
 * here must cost the phase it runs in nothing. Does nothing until the backfill
 * has started the record, which is the owner's decision.
 */
export async function runRecord(context, { wait } = {}) {
  const { owner, repo: host, token, store, portfolio, dryRun } = context;
  try {
    if (!store?.readJSONForUpdate || !portfolio?.repos) return null;
    if (!portfolio.privateReposKnown) {
      console.log('Record: this token cannot list private repos, so titles cannot be checked for their names; skipped.');
      return null;
    }
    const { readable, state, reason } = await readRecordState(store);
    if (!readable) {
      console.warn(`Record: state ${reason}; nothing read or written this run.`);
      return null;
    }
    if (!state) {
      console.log('Record: not started (scripts/record-backfill.js starts it).');
      return null;
    }
    const { repos, publicNames, privateRepos } = recordPortfolio(portfolio);

    for (const r of privateRepos.filter(p => state.repos[p.id]?.name)) {
      const res = await withdrawRepo(store, { owner, id: r.id, key: state.repos[r.id].name, names: [r.name], publicNames, dryRun, wait });
      console.log(`Record: a repo is no longer public; ${res.removed} event(s) ${dryRun ? 'would be ' : ''}withdrawn from ${res.files} file(s)${res.ok ? '' : `, unfinished (${res.reason})`}.`);
    }

    const listed = new Set([...portfolio.repos, ...privateRepos].map(r => String(r.id)));
    const missing = Object.keys(state.repos).filter(id => state.repos[id].name && !listed.has(id)).length;
    // Absence is no proof of being private, so nothing is withdrawn for it.
    if (missing) console.warn(`Record: ${missing} recorded repo(s) are not in this token's listing; hidden from readers, kept in the files.`);

    const gh = context.gh ?? createClient(token, { redactPaths: true, maxRateLimitWaitSec: 30 });
    const deadline = Date.now() + DAILY_BUDGET_MS;
    const { query, stats } = graphql(gh, { wait, deadline });
    const { results, unread, refused } = await collectRecord(query, { owner, host, repos, state, publicNames, privateNames: privateRepos.map(r => r.name), deadline });
    const problems = `${unread.length ? `, ${unread.length} repo(s) unread` : ''}${refused ? `, ${refused} repo(s) refused (name already recorded for another)` : ''}`;
    if (unread.length) {
      console.warn(`Record: ${unread.length} of ${results.length + unread.length} repo(s) could not be read (${tally(unread)}).${results.length ? '' : ' Nothing was read at all: check what this token may read.'}`);
    }
    if (dryRun) {
      console.log(`Record: dry run, ${results.reduce((n, r) => n + r.events.length, 0)} event(s) derived from ${results.length} repo(s) in ${stats.requests} request(s)${problems}.`);
      return { results, unread, refused, requests: stats.requests };
    }
    // Writing gets its own few minutes: what was read should not be thrown away.
    const saved = await saveCollected(store, { query: graphql(gh, { wait }).query, owner, repos, keys: recordKeys(state, repos).keys, results, wait });
    console.log(`Record: ${saved.added} new event(s), ${saved.amended} amended, from ${results.length} repo(s) in ${stats.requests} request(s)${problems}${invalidNote(saved)}.`);
    if (saved.failed.size) console.warn(`Record: ${saved.failed.size} month(s) not written (${[...new Set(saved.failed.values())].join(', ')}); ${saved.held} repo(s) will be read again.`);
    if (saved.blocked.length) console.warn(`Record: nothing written for ${saved.blocked.length} repo(s) (${tally(saved.blocked)}).`);
    if (!saved.stateSaved) console.warn('Record: position not saved; the next run reads the same changes again.');
    return { ...saved, unread, refused, requests: stats.requests };
  } catch (err) {
    console.error(`Record failed: ${err.status ?? err.name}`);
    return null;
  }
}
