// In-memory GitHub for the record's tests: the Contents API behind the real
// client's `request`, and enough GraphQL for record-collect.js. Faults are
// injected per request, so the store and the record run unchanged.

import { createHash } from 'node:crypto';
import { createClient } from '../github.js';
import { createStore } from '../store.js';

const shaOf = s => createHash('sha1').update(`blob ${Buffer.byteLength(s)}\0${s}`).digest('hex');
export const OWNER = 'alice';
export const HOST = 'butler';

const actor = login => ({ login, __typename: login.endsWith('-app') || login === 'dependabot' ? 'Bot' : 'User' });
const nodes = list => ({ nodes: list });
const page = list => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes: list });

export function issue(number, o = {}) {
  const at = o.at ?? '2026-03-01T10:00:00Z';
  return {
    number, title: `Issue ${number}`, createdAt: at, updatedAt: o.updatedAt ?? at, closedAt: null, stateReason: null,
    author: actor(o.author ?? OWNER), labels: nodes((o.labels ?? []).map(name => ({ name }))),
    closedByPullRequestsReferences: nodes(o.answeredBy ?? []), timelineItems: nodes(o.timeline ?? []), ...o.fields,
  };
}
export const closed = (createdAt, o = {}) => ({ __typename: 'ClosedEvent', createdAt, stateReason: 'COMPLETED', actor: actor(o.by ?? OWNER), closer: null, ...o.fields });
export const reopened = createdAt => ({ __typename: 'ReopenedEvent', createdAt, actor: actor(OWNER) });
export const renamed = (createdAt, previousTitle) => ({ __typename: 'RenamedTitleEvent', createdAt, previousTitle });

export function pull(number, o = {}) {
  const mergedAt = o.mergedAt === undefined ? '2026-03-02T10:00:00Z' : o.mergedAt;
  return {
    number, title: `feat: pull ${number}`, updatedAt: o.updatedAt ?? mergedAt ?? '2026-03-02T10:00:00Z', closedAt: mergedAt, mergedAt, state: mergedAt ? 'MERGED' : 'CLOSED',
    baseRefName: 'main', author: actor(o.author ?? OWNER), mergedBy: mergedAt ? actor(OWNER) : null, labels: nodes((o.labels ?? []).map(name => ({ name }))),
    repository: { nameWithOwner: o.home ?? `${OWNER}/app` },
    closingIssuesReferences: nodes((o.closes ?? []).map(n => ({ number: n, repository: { nameWithOwner: o.home ?? `${OWNER}/app` } }))),
    timelineItems: nodes(o.timeline ?? []), ...o.fields,
  };
}
export const release = (tagName, publishedAt, o = {}) => ({ databaseId: Number.parseInt(createHash('sha1').update(tagName).digest('hex').slice(0, 7), 16), tagName, name: tagName, description: '', publishedAt, updatedAt: publishedAt, isDraft: false, author: actor(OWNER), ...o });

/** The event id of a release: its number in GitHub, whatever its tag says. */
export const releaseId = (key, tagName) => `${key}:release-${release(tagName).databaseId}`;

/** `repos`: { name: { id, isPrivate?, issues, pulls, releases, adrs? } } */
export function fakeGitHub(repos = {}) {
  const files = new Map([['init.json', '{}'], ['snapshots/hash.txt', 'x']]);
  const log = [];
  const faults = [];
  const counts = { commits: 0 };
  const asked = [];
  const fake = { files, log, faults, counts, repos };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  fake.json = json;

  function graphql({ query, variables: v }) {
    if (v.n0 !== undefined) {
      // The last look before a write: one alias per repo.
      const found = {};
      for (const [name, n] of Object.entries(v)) {
        if (/^n\d+$/.test(name)) found[`a${name.slice(1)}`] = repos[n] ? { databaseId: repos[n].id, isPrivate: repos[n].isPrivate ?? false } : null;
      }
      return { data: found, ...(Object.values(found).includes(null) ? { errors: [{ type: 'NOT_FOUND' }] } : {}) };
    }
    const repo = repos[v.r];
    if (!repo) return { data: { repository: null }, errors: [{ type: 'NOT_FOUND' }] };
    const all = { issue: repo.issues ?? [], pullRequest: repo.pulls ?? [], release: repo.releases ?? [] };
    if (query.includes('history(')) {
      const commits = (repo.adrs ?? []).filter(c => !v.since || c.committedDate >= v.since);
      return { data: { repository: { defaultBranchRef: { name: 'main', target: { history: page(commits) } } } } };
    }
    if (query.includes('defaultBranchRef')) {
      return { data: { repository: {
        defaultBranchRef: { name: 'main' },
        issues: page(all.issue.filter(i => !v.since || i.updatedAt >= v.since)),
        pullRequests: page([...all.pullRequest].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))),
        releases: page(all.release),
      } } };
    }
    if (v.after !== undefined && v.n !== undefined) {
      const item = [...all.issue, ...all.pullRequest].find(i => i.number === v.n);
      const field = /(\w+)\(number:\$n\)/.exec(query)[1];
      const list = /(timelineItems|closedByPullRequestsReferences|closingIssuesReferences)\(/.exec(query)[1];
      return { data: { repository: { [field]: { [list]: item.pages[v.after] } } } };
    }
    const found = {};
    const errors = [];
    for (const [, alias, field, arg, variable] of query.matchAll(/(a\d+): (\w+)\((\w+):\$(v\d+)\)/g)) {
      found[alias] = all[field].find(x => x[arg] === v[variable]) ?? null;
      if (!found[alias]) errors.push({ type: 'NOT_FOUND' });
    }
    return { data: { repository: found }, ...(errors.length ? { errors } : {}) };
  }

  function route(method, path, body) {
    if (path === 'graphql') return json(200, graphql(body));
    if (path.startsWith('branches/')) return json(200, {});
    if (path.startsWith('git/blobs/')) {
      const text = [...files.values()].find(t => shaOf(t) === path.slice('git/blobs/'.length));
      return text === undefined ? json(404, {}) : json(200, { encoding: 'base64', content: Buffer.from(text).toString('base64') });
    }
    const p = path.replace(/^contents\/?/, '');
    const held = files.get(p);
    if (method === 'GET') {
      if (held !== undefined) {
        const big = Buffer.byteLength(held) > 1024 * 1024;
        return json(200, { sha: shaOf(held), encoding: big ? 'none' : 'base64', content: big ? '' : Buffer.from(held).toString('base64') });
      }
      const names = [...new Set([...files.keys()].filter(k => k.startsWith(`${p}/`)).map(k => k.slice(p.length + 1).split('/')[0]))];
      return names.length ? json(200, names.map(name => ({ name }))) : json(404, {});
    }
    if (held !== undefined && body.sha === undefined) return json(422, {});
    if ((held === undefined ? undefined : shaOf(held)) !== body.sha) return json(409, {});
    files.set(p, Buffer.from(body.content, 'base64').toString());
    counts.commits += 1;
    return json(200, {});
  }

  fake.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const path = decodeURIComponent(new URL(url).pathname.replace(/^\/repos\/[^/]+\/[^/]+\//, '').replace(/^\//, ''));
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push(`${method} ${path}`);
    if (path === 'graphql' && body.variables.r) asked.push(body.variables.r);
    const fault = faults.find(f => f.when({ method, path, body }));
    if (fault) {
      if (!fault.sticky) faults.splice(faults.indexOf(fault), 1);
      const answer = await fault.answer({ apply: () => route(method, path, body) });
      if (answer) return answer;
    }
    return route(method, path, body);
  };
  fake.install = () => { globalThis.fetch = fake.fetch; };
  fake.store = () => createStore({ owner: OWNER, repo: HOST, token: 't' });
  fake.client = () => createClient('t', { redactPaths: true });
  fake.read = path => (files.has(path) ? JSON.parse(files.get(path)) : null);
  fake.write = (path, value) => files.set(path, JSON.stringify(value, null, 2));
  /** Every event on the branch, whatever month it is in. */
  fake.recorded = () => [...files.keys()].filter(k => /record-\d{4}-\d{2}\.json$/.test(k)).sort().flatMap(k => fake.read(k).events);
  /** The repos asked about, one per GraphQL request. */
  fake.asked = () => asked;
  fake.ids = () => fake.recorded().map(e => e.id).sort();
  return fake;
}

export const onPut = path => ({ method, path: p }) => method === 'PUT' && p === `contents/${path}`;
export const onGet = path => ({ method, path: p }) => method === 'GET' && p === `contents/${path}`;
export const onRecheck = ({ path, body }) => path === 'graphql' && body.variables.n0 !== undefined;
export const onRepo = name => ({ path, body }) => path === 'graphql' && body.variables.r === name;
