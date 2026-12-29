import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';

// Deep-frozen: loadConfig and loadConfigSync return this object itself when the
// config file is missing, and deepMerge shares any nested section the file does
// not override, so a mutable export would let one caller change the defaults
// every later load in the process sees. Merging copies, so freezing costs it
// nothing. Mirrored key-for-key by schemas/v1/config.v1.schema.json (schema.test.js).
export const DEFAULTS = deepFreeze({
  roadmap: { path: 'ROADMAP.md', compact_after_days: 60 },
  providers: { default: 'gemini' },
  context: '',
  limits: {
    max_issues_per_run: 3,
    // Per-cross-repo-target ceiling (ADR-011 two-axis cap). Bounds how many
    // issues a single run may file into any ONE other portfolio repo, so a
    // finding naming many repos cannot fan a burst onto one tracker. Applies to
    // cross-repo targets only — the host backlog stays bounded by
    // max_issues_per_run — so it never changes host behaviour. Kept low.
    max_issues_per_target: 1,
    // Two lane-specific switches (#423), read strictly as the boolean true by
    // their gates. apply_enabled: true lets Governance Apply run (apply.js
    // applyEnabledGate); false halts every apply action. propose_live: true lets
    // PROPOSE file issues for real; anything else holds it in dry-run.
    apply_enabled: true,
    propose_live: false,
    labels: {
      proposal: 'roadmap-proposal',
      agent: 'agent-generated',
      // Cross-repo PROPOSE only (ADR-011, G9): a distinct label on issues filed
      // into ANOTHER portfolio repo, so a target maintainer can see at a glance
      // that the issue is bot-authored from cross-repo norms. Never applied to
      // host issues; created on the target only after the routing gates pass.
      portfolioNudge: 'portfolio-nudge',
    },
  },
  observe: {
    issues_closed_days: 90,
    prs_merged_days: 90,
    releases_count: 10,
  },
  standards: {},
  'standards-exclude': {},
  'policy-drift-exempt': {},
  // Per-tool override for the Governance Apply per-run PR cap (ADR-007 stage 3).
  // Maps a templatable tool name to its max PRs per run; tools absent here fall
  // back to the global cap (INPUT_MAX_APPLY_PER_RUN, default 5). Blast-radius
  // sizing only — every other ADR-005 gate stays global.
  'apply-cap': {},
  // Per-finding-class promotion allow-list for the scheduled apply path (ADR-007
  // stage 4). Key-presence allow-list: `tool-name: true` promotes that class onto
  // the no-human scheduled run; absent (the default) keeps it dispatch-only. This
  // is the per-class relaxation of ADR-005 gate 1 — opt-in and reversible. Empty
  // by default, so a scheduled run opens nothing until a class is explicitly added.
  'apply-schedule': {},
  // Per-finding-class auto-merge allow-list (ADR-007 stage 5). Key-presence:
  // `tool-name: true` lets the butler squash-merge its OWN green templated
  // governance-apply PRs for that class — opt-in, never global, bounded to the
  // deterministic template tools. Empty by default (default-closed), so nothing
  // auto-merges until a class is explicitly added in a reviewed config change.
  // Kill switches: empty this, set limits.apply_enabled false, or disable the
  // scheduled workflow.
  'apply-automerge': {},
  // Cross-repo PROPOSE allow-list (ADR-010 / ADR-011). Key-presence map of target
  // repo short-names that may receive cross-repo issues: `repo-name: true` opts a
  // repo in. Empty by default (default-closed), so no proposal is ever routed to
  // another repo until a target is explicitly added. The repo OWNER always comes
  // from context (never config/LLM); only the short-name varies, and it is
  // validated against REPO_NAME_PATTERN by the routing gate before any
  // repo-specific API call.
  'propose-targets': {},
  // Per-finding-class promotion control for cross-repo PROPOSE (ADR-011). Key-
  // presence map of governance finding classes (standards-gap, policy-drift,
  // tier-uplift) that may graduate to cross-repo routing: `class-name: true`. A
  // class crosses only when BOTH its target is on propose-targets AND its class
  // is enabled here, so each graduates independently and reversibly in its own
  // reviewed config change. Empty by default (default-closed).
  'propose-classes': {},
  release_exempt: '',
  // Factory Phase 3 (ADR-016): the owner-move detector. It ships in soak:
  // findings are report-only until `dispatch: true` lets the apply skill hand
  // them to a worker skill. ignore_actors is a comma-separated list of logins
  // to treat as bots (a stale bot that comments as a user, say).
  'owner-move': {
    dispatch: false,
    grace_days: 2,
    high_after_days: 7,
    author_stale_days: 14,
    comment_window_days: 60,
    ignore_actors: '',
    stale_label: 'stale',
  },
  // Factory worker routing (ADR-016): repo short-name -> the skill that drafts
  // its owner-move replies. A repo absent here falls back to pr-maintainer.
  'factory-workers': {},
});

function deepFreeze(obj) {
  for (const v of Object.values(obj)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(obj);
}

// Parse raw roadmap YAML over the defaults. Shared by both the async and sync
// loaders so neither can drift from the other's defaults; its only side effect
// is the optional `warn` callback (the sync loader passes none, see below).
// Internal: callers pick a loader, not the parse step.
//
// #423 renamed limits.require_approval to apply_enabled / propose_live. The
// check reads the user's parsed file, not the merged result, because after the
// merge DEFAULTS has filled apply_enabled: true and nothing downstream can tell
// a deliberate value from a default — so a `require_approval: false` kill switch
// left in an un-migrated config would silently re-enable apply. Translating the
// old key is not safe either: its `false` also meant "PROPOSE files for real".
// So any presence closes BOTH lanes (apply refused, PROPOSE dry-run) until the
// file is migrated, and doing it here logs one line rather than one per gate.
function parseConfig(raw, warn) {
  let unplaced;
  const parsed = parseSimpleYaml(raw, (line) => { unplaced ??= line; });
  const merged = deepMerge(DEFAULTS, parsed);
  if (parsed.limits && typeof parsed.limits === 'object' && Object.hasOwn(parsed.limits, 'require_approval')) {
    warn?.('config: limits.require_approval was renamed to apply_enabled / propose_live (#423) — refusing apply and holding PROPOSE in dry-run until the config is migrated');
    merged.limits = { ...merged.limits, apply_enabled: false, propose_live: false };
  }
  // An unread line may have been either switch, so both lanes close here too.
  // So does a `limits` that is not a map: the switches are somewhere inside it.
  const flat = typeof merged.limits !== 'object';
  if (unplaced || flat) {
    const what = unplaced ? `line ${unplaced} could not be placed and was not read` : 'limits is not a map';
    warn?.(`config: ${what} — refusing apply and holding PROPOSE in dry-run until it is fixed`);
    merged.limits = { ...(flat ? DEFAULTS.limits : merged.limits), apply_enabled: false, propose_live: false };
  }
  return merged;
}

// The INPUT_DRY_RUN action input, fail-closed: only the literal string 'false'
// goes live; unset, empty, 'FALSE' or anything else is a dry run.
export function parseDryRun(raw) {
  return (raw || 'true') !== 'false';
}

export async function loadConfig(path) {
  if (!existsSync(path)) {
    console.log(`Config not found at ${path}, using defaults.`);
    return DEFAULTS;
  }

  const raw = await readFile(path, 'utf-8');
  return parseConfig(raw, (msg) => console.error(msg));
}

// Synchronous twin of loadConfig, for the MCP server: callTool dispatches
// synchronously, so an async read cannot be threaded through it. Deliberately
// SILENT on a missing/unreadable config — mcp.js writes JSON-RPC frames to
// stdout and has no console calls at all, so a stray log here would corrupt
// the protocol. Falls back to DEFAULTS, which means an unreadable config
// degrades to "no repo is release-exempt" rather than throwing.
export function loadConfigSync(path) {
  try {
    if (!existsSync(path)) return DEFAULTS;
    return parseConfig(readFileSync(path, 'utf-8'));
  } catch {
    return DEFAULTS;
  }
}

// Keys that must never be assigned from parsed YAML — assigning them on a
// plain object pollutes Object.prototype (or rewires the object's prototype
// chain) for the whole process.
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// A block scalar reaches every ASSESS, UPDATE and IDEATE prompt, four times a
// day. `ideate.js` already caps the roadmap it embeds at the same 2000 chars
// for the same reason; before the parser loaded blocks at all this value was
// structurally always empty, so the omission cost nothing.
const MAX_BLOCK_SCALAR_CHARS = 2000;

// Minimal YAML parser — handles scalar keys, nested maps and block scalars.
// Avoids adding a dependency for a config file that's mostly flat.
// Anything it cannot place with certainty is reported to `onUnplaced` by line
// number and not read.
function parseSimpleYaml(text, onUnplaced) {
  const result = {};
  // Keys written with no value that are still open, outermost first. Each takes
  // the deeper-indented keys that follow it, all at the indent of the first one.
  const open = [];
  const lines = text.replace(/^\uFEFF/, '').split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Compute indent from the original line, then trim both sides for matching.
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = trimmed.match(/^(\w[\w.-]*):(.*)/);
    if (!match) {
      // Lists, quoted keys, flow syntax and continuation lines all land here.
      // Only the marker opening a document carries nothing to lose.
      if (!(/^---(\s+#|$)/.test(trimmed) && Object.keys(result).length === 0)) onUnplaced(i + 1);
      continue;
    }

    while (open.length && open.at(-1).indent >= indent) open.pop();
    let parent = indent === 0 ? result : null;
    const section = open.at(-1);
    if (section) {
      // A nested key with no value reads as '' until a child makes it a map.
      if (typeof section.parent[section.key] !== 'object') section.parent[section.key] = {};
      parent = section.parent[section.key];
      section.childIndent ??= indent;
    }

    let [, key, rest] = match;
    // YAML indents with spaces only, lines up siblings and names each once.
    const placed = parent && !/[^ ]/.test(line.slice(0, indent))
      && (!section || indent === section.childIndent) && !Object.hasOwn(parent, key);
    if (!placed) onUnplaced(i + 1);
    // An unplaced or forbidden key still consumes its body and children, into a
    // throwaway.
    if (!placed || FORBIDDEN_KEYS.has(key)) [parent, key] = [{}, 'ignored'];
    const value = stripComment(rest);

    // Block scalar (`key: |` or `key: >`). The value is the indented body that
    // follows, not the marker. Reading the marker as the value mapped
    // `context:` to an empty string, so the committed project context never
    // reached an IDEATE or UPDATE prompt — silently, since the initial
    // scaffold.
    //
    // Consuming the body is the security-relevant half, not a nicety. An
    // unconsumed body's lines are re-matched by the key regex above, so prose
    // reading "secret-scanning: universal" lands in the live `standards:`
    // section and enables a portfolio-wide governance standard. That is why
    // this matches every block form — including a trailing comment and an
    // explicit indentation indicator — rather than only the shapes it can
    // interpret perfectly: a form it declines to match is a form that leaks.
    const block = value.match(/^([|>])(\d*)([-+]?)\s*(?:#.*)?$/);
    if (block) {
      const [, style, widthDigits, chomp] = block;
      const body = [];
      let strip = widthDigits ? indent + Number(widthDigits) : null;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const raw = lines[j].replace(/\r$/, '');
        if (!raw.trim()) { body.push(''); continue; }
        const width = raw.length - raw.trimStart().length;
        if (width <= indent) break;
        // YAML fixes a block's indentation from its first content line; a
        // later line shallower than that ends the block rather than being
        // silently kept with residual indentation.
        if (strip === null) strip = width;
        if (width < strip) break;
        body.push(raw.slice(strip));
      }
      i = j - 1;

      // Every block line is newline-terminated, so the run of trailing blanks
      // is counted correctly for `+`. Joining with '\n' instead loses the last
      // line's terminator and silently under-counts by one.
      const raw = body.length ? `${body.join('\n')}\n` : '';
      const trailing = raw.match(/\n+$/)?.[0] ?? '';
      let core = trailing ? raw.slice(0, -trailing.length) : raw;
      // Folded: a single newline joins lines, a blank line stays a break. Done
      // after the trailing run is split off, or the final line folds into the
      // terminator and leaves a stray space at the end of the scalar.
      if (style === '>') core = core.replace(/([^\n])\n(?!\n)/g, '$1 ');

      let content;
      if (chomp === '-') content = core;                        // strip
      else if (chomp === '+') content = core + trailing;        // keep
      else content = core ? `${core}\n` : '';                   // clip

      parent[key] = content.slice(0, MAX_BLOCK_SCALAR_CHARS);
      continue;
    }

    if (value) {
      parent[key] = parseValue(value);
    } else {
      parent[key] = indent === 0 ? {} : '';
      open.push({ indent, parent, key });
    }
  }

  return result;
}

// A quoted value followed by nothing or a comment. Both quote styles may hold
// their own quote (\" and ''), which must not end the value early.
const QUOTED_VALUE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#|$)/;

// What follows a key's colon, without its comment. As in YAML, a `#` starts one
// only after whitespace and outside quotes.
function stripComment(rest) {
  const value = rest.trim();
  const quoted = value.match(QUOTED_VALUE);
  if (quoted) return quoted[1];
  const at = rest.search(/\s#/);
  return at === -1 ? value : rest.slice(0, at).trim();
}

function parseValue(trimmed) {
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
  // Deliberately no `startsWith('|') → ''` case. Block markers are handled and
  // consumed by parseSimpleYaml; blanking anything else that merely begins
  // with a pipe is what hid the `context:` defect for the life of the repo, by
  // making an unparsed block indistinguishable from a deliberately empty one.
  return trimmed;
}

// Transform flat standards config into structured array for governance.
// Input: { standards: { 'issue-form-templates': 'universal', ... }, 'standards-exclude': { ... } }
// Output: [{ tool, scope: { type, language? }, exclude: string[] }]
export function parseStandardsConfig(config) {
  const standards = config?.standards || {};
  const excludes = config?.['standards-exclude'] || {};

  return Object.entries(standards).map(([tool, scope]) => ({
    tool,
    scope: scope === 'universal'
      ? { type: 'universal' }
      : { type: 'ecosystem', language: String(scope) },
    exclude: excludes[tool]
      ? String(excludes[tool]).split(',').map(s => s.trim()).filter(Boolean)
      : [],
  }));
}

function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])
        && target[key] && typeof target[key] === 'object') {
      result[key] = deepMerge(target[key], source[key]);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}
