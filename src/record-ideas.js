// What became of every idea the council was shown. Before this, only approved
// and watched ideas were kept, so the ones it dismissed, skipped as duplicates
// or dropped for safety left no trace and came back week after week.
//
// Separate from the rest of the record on purpose: #426 may remove IDEATE, and
// this file, its call in index.js and the two result fields it reads go with it.

import {
  cleanTitle, epochOf, isoSeconds, makeScrubber, shortHash, slimEvent,
  appendRecord, invalidNote, readRecordState, recordKeys,
} from './record.js';
import { recordPortfolio } from './record-collect.js';

export const IDEA_OUTCOMES = Object.freeze({
  approved: { kind: 'decided', reason: 'approved' },
  watch: { kind: 'decided', reason: 'watch' },
  dismissed: { kind: 'declined', reason: 'dismissed' },
  duplicate: { kind: 'declined', reason: 'duplicate' },
  unsafe: { kind: 'declined', reason: 'unsafe' },
});

/**
 * The events for one idea: that it was proposed, and what was decided. An idea
 * has no number, so its id is a hash of the watchlist's own key, target repo
 * and title. `host` and `targetKey` are recorded names; `targetKey` is null for
 * an idea about the butler's own repo, or for a target the portfolio does not
 * list, whose name must not be stored.
 */
export function ideaEvents({ host, targetKey = null, title, ts, url, outcome, answers = [], scrub }) {
  const text = scrub(title);
  const id = `${host}:idea-${shortHash(`${targetKey ?? ''}/${text}`)}`;
  const at = isoSeconds(ts);
  const base = { repo: targetKey ?? host, ts: at, title: cleanTitle(text) || '[untitled]', url, by: 'butler' };
  const events = [slimEvent({ ...base, id, kind: 'proposed' })];
  const verdict = IDEA_OUTCOMES[outcome];
  if (verdict) events.push(slimEvent({ ...base, ...verdict, id: `${id}@${epochOf(at)}`, answers: [id, ...answers] }));
  return events;
}

/**
 * The last word on each generated idea: PROPOSE's where it had one, otherwise
 * the council's. Null when nobody judged it (the council's answer skipped it).
 * @returns {{ idea: object, outcome: string|null, duplicateOf?: {repo:string,number:number} }[]}
 */
export function ideaOutcomes({ generatedIdeas = [], councilResult = null, proposeResult = null }) {
  const listed = (list, idea) => (list ?? []).find(i => i.title === idea.title && (i.targetRepo ?? null) === (idea.targetRepo ?? null));
  return generatedIdeas.map(idea => {
    if (listed(proposeResult?.unsafe, idea)) return { idea, outcome: 'unsafe' };
    const duplicate = listed(proposeResult?.skippedDuplicates, idea);
    if (duplicate) {
      const { repo, item, duplicate: match } = duplicate;
      return { idea, outcome: 'duplicate', ...(item === 'issue' ? { duplicateOf: { repo, number: match.number } } : {}) };
    }
    if (listed(proposeResult?.created, idea) || listed(councilResult?.approved, idea)) return { idea, outcome: 'approved' };
    if (listed(councilResult?.watchlist, idea)) return { idea, outcome: 'watch' };
    if (listed(councilResult?.dismissed, idea)) return { idea, outcome: 'dismissed' };
    return { idea, outcome: null };
  });
}

/**
 * Pipeline step, after the last phase. Never throws. Not gated on dryRun: the
 * weekly run that generates ideas is the dry-run one, and like the watchlist
 * this is bookkeeping on the butler's own branch. Titles are model output, so
 * they are cleaned and checked like any other text bound for a public place.
 */
export async function recordIdeaOutcomes(context, { now = Date.now(), env = process.env, wait } = {}) {
  const { owner, repo: host, store, portfolio, generatedIdeas } = context;
  try {
    if (!generatedIdeas?.length || !store?.readJSONForUpdate) return null;
    if (!portfolio?.repos || !portfolio.privateReposKnown) {
      console.warn('Record: ideas not saved, the private repos whose names must stay out are not known.');
      return null;
    }
    const { state, readable, reason } = await readRecordState(store);
    if (!readable) {
      console.warn(`Record: ideas not saved, state ${reason}.`);
      return null;
    }
    if (!state) {
      console.log('Record: not started, ideas not saved.');
      return null;
    }
    const { repos, publicNames, privateRepos } = recordPortfolio(portfolio);
    const { keys } = recordKeys(state, repos);
    // Only a repo the state file ties to its id can be withdrawn if it turns
    // private, so an idea for any other is filed without naming its target.
    const keyOf = name => state.repos[repos.find(r => r.name === name)?.id]?.name ?? null;
    const scrub = makeScrubber({ owner, publicNames, privateNames: privateRepos.map(r => r.name) });
    const run = /^\d+$/.test(env.GITHUB_RUN_ID ?? '') ? `actions/runs/${env.GITHUB_RUN_ID}` : 'actions';
    const url = `https://github.com/${owner}/${host}/${run}`;

    const outcomes = ideaOutcomes(context);
    const events = outcomes.flatMap(({ idea, outcome, duplicateOf }) => {
      const other = duplicateOf && keyOf(duplicateOf.repo);
      return ideaEvents({
        host: keyOf(host) ?? host, targetKey: keyOf(idea.targetRepo), title: idea.title, ts: now, url, outcome, scrub,
        answers: other ? [`${other}#${duplicateOf.number}`] : [],
      });
    });
    const res = await appendRecord(store, events, { owner, repos: new Set(keys.values()), wait });
    console.log(`Record: ${outcomes.length} idea(s) saved with their outcome, ${res.added} new event(s)${invalidNote(res)}.`);
    if (res.failed.size) console.warn(`Record: ideas not saved (${[...res.failed.values()].join(', ')}).`);
    return res;
  } catch (err) {
    console.error(`Record of ideas failed: ${err.status ?? err.name}`);
    return null;
  }
}
