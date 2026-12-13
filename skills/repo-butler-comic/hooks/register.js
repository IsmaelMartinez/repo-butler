// repo-butler-comic — draws Reginald's briefing as a comic strip: an
// illustration (illustrate.js) composed from the household's sprites and
// backdrops (../assets) on terminals that show images (Ghostty, kitty), and
// block-pixel art (art.js) everywhere else.
//
// The /repo-butler skill gathers the portfolio data and writes the script (the
// scene, cast, moods and words of three panels); this mod owns the drawing. It
// registers one tool the model calls with that script, refuses a script whose
// words do not fit (so the model shortens them rather than the art clipping),
// and draws the accepted strip in place of the tool's result in the transcript.

import { BALLOON_STYLES, CAST_IDS, FX, MOODS, PANEL_COLS, PANEL_ROWS, PALETTE, POSES, SCENE_IDS, SHOTS, TIMES, paintStrip } from './art.js';
import { PANEL_H, PANEL_W, checkStrip, illustrateStrip, picturesFor } from './illustrate.js';
import { decodePng } from './png.js';

const PLUGIN = 'repo-butler-comic';
const NAME = 'strip';
const TOOL = `mcp__${PLUGIN}__${NAME}`;
const GUTTER = 2;
// Three bordered panels side by side need this many columns; below it they stack.
const WIDE = 3 * (PANEL_COLS + 2) + 2 * GUTTER;

const hex = (n) => '#' + n.toString(16).padStart(6, '0');

const panelSchema = {
  type: 'object',
  properties: {
    scene: { type: 'string', enum: SCENE_IDS },
    caption: { type: 'string', description: 'Optional narration box at the top of the panel.' },
    count: { type: 'integer', minimum: 1, maximum: 9, description: 'garden-pests: how many pests (1-6); post-room: how high the parcels pile (4-9). Shown only where the strip is drawn as pixels; painted backdrops carry their own.' },
    shot: { type: 'string', enum: SHOTS, description: 'wide (default); close: a head-and-shoulders close-up of a single cast member; dramatic: the close-up against speed lines.' },
    time: { type: 'string', enum: TIMES, description: 'Overrides the strip\'s time of day for this panel.' },
    sfx: { type: 'string', description: 'A sound effect of up to 12 characters, painted as a burst (SIZZLE!, *sip*, THUD).' },
    cast: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: {
        type: 'object',
        properties: {
          who: { type: 'string', enum: CAST_IDS },
          mood: { type: 'string', enum: MOODS },
          pose: { type: 'string', enum: POSES, description: 'What the arms do; stand hands each member of staff their prop.' },
          fx: { type: 'string', enum: FX, description: 'A cartoonist\'s mark beside the head.' },
        },
        required: ['who'],
      },
    },
    say: {
      type: 'array',
      maxItems: 2,
      description: 'Balloons in reading order; each speaker must be in this panel\'s cast and gets one balloon.',
      items: {
        type: 'object',
        properties: {
          who: { type: 'string', enum: CAST_IDS },
          text: { type: 'string' },
          style: { type: 'string', enum: BALLOON_STYLES, description: 'say (default), shout, think or whisper.' },
        },
        required: ['who', 'text'],
      },
    },
  },
  required: ['scene', 'cast'],
};

const inputSchema = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    date: { type: 'string' },
    mourning: { type: 'boolean', description: 'Mourning frame, for a genuine breach only.' },
    time: { type: 'string', enum: TIMES, description: 'Time of day: sets the sky and the light in every panel.' },
    footnote: { type: 'string', description: 'Optional small print under the strip (up to 160 characters), for housekeeping such as a stale almanac.' },
    panels: { type: 'array', minItems: 3, maxItems: 3, items: panelSchema },
    stats: { type: 'string', description: 'One line of portfolio figures under the strip.' },
  },
  required: ['title', 'date', 'panels', 'stats'],
};

// The engine's Raster takes row-major little-endian u32 triplets as base64.
function toBase64(words) {
  const bytes = words instanceof Uint8Array ? words : new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Terminals that speak the kitty graphics protocol draw an Image as a picture.
// iTerm2 does too, but only under fullscreen rendering, and tmux only with
// passthrough configured, so both keep the block art unless asked.
// REPO_BUTLER_COMIC=image|pixel overrides the guess either way.
let pictures = false;
async function detectPictures($) {
  const forced = await $.env.get('REPO_BUTLER_COMIC');
  if (forced === 'image') return true;
  if (forced === 'pixel') return false;
  if (await $.env.get('TMUX')) return false;
  const program = ((await $.env.get('TERM_PROGRAM')) ?? '').toLowerCase();
  const term = ((await $.env.get('TERM')) ?? '').toLowerCase();
  return program === 'ghostty' || program === 'kitty' || term.includes('kitty') || term.includes('ghostty') ||
    Boolean(await $.env.get('KITTY_WINDOW_ID'));
}

function fromBase64(base64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// The sprites and backdrops a script draws from, read from the mod's own
// folder and decoded once. One that cannot be read or decoded is left out,
// and illustrate.js draws that figure or room as shapes instead.
const decoded = new Map();
async function loadPictures($, script) {
  const pictures = {};
  await Promise.all(picturesFor(script).map(async (path) => {
    if (!decoded.has(path)) {
      const pic = await $.fs.read(`${$.plugin.root}/${path}`, { as: 'bytes' })
        .then(({ base64 }) => decodePng(fromBase64(base64)))
        .catch(() => null);
      if (pic) decoded.set(path, pic);
    }
    if (decoded.has(path)) pictures[path] = decoded.get(path);
  }));
  return pictures;
}

// A redraw of the same script reuses the painted panels, unless a picture
// was missing: that strip is painted again next time, when it may load.
const drawn = new Map();
async function illustrated($, script) {
  const key = JSON.stringify(script);
  if (drawn.has(key)) return drawn.get(key);
  const pictures = await loadPictures($, script).catch(() => ({}));
  const panels = illustrateStrip(script, pictures).panels.map(p => toBase64(p.rgba));
  if (picturesFor(script).every(path => pictures[path])) {
    if (drawn.size > 8) drawn.delete(drawn.keys().next().value);
    drawn.set(key, panels);
  }
  return panels;
}

function scriptFromOutput(output) {
  try {
    return JSON.parse(typeof output === 'string' ? output : '')?.script ?? null;
  } catch {
    return null;
  }
}

function scriptOf(input) {
  const { title, date, mourning, time, footnote, panels, stats } = input ?? {};
  return { title, date, mourning, time, footnote, panels, stats };
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    const result = await next(e);
    pictures = await detectPictures($).catch(() => false);
    await $.tool.register({
      name: NAME,
      description:
        "Draw Reginald's three-panel repo-butler comic strip in the terminal. Pass the script: " +
        'three panels, each a scene, one or two cast members with moods, poses and fx, an optional caption, ' +
        'shot and sound effect, and up to two balloons (say, shout, think or whisper) in reading order. Keep each ' +
        'balloon to a sentence. If the words do not fit, the call is refused naming the panel; shorten that panel ' +
        'and call again.',
      inputSchema,
    });
    return result;
  });

  on('tool.call', { tool: 'mcp__repo-butler-comic__strip' }, async ($, e) => {
    const script = scriptOf(e);
    // The block art is the tighter fit, so a script it accepts draws on any terminal.
    const problems = [...new Set([...paintStrip(script).problems, ...checkStrip(script)])];
    if (problems.length) return { deny: `The strip does not fit yet:\n- ${problems.join('\n- ')}` };
    // A plugin tool's result must be text. It carries the script so the render
    // hook can draw the strip again when the transcript is redrawn or resumed.
    return { result: JSON.stringify({ drawn: true, note: 'The strip is drawn above; add nothing after it.', script }) };
  }).catch(() => ({ deny: 'The strip could not be drawn; fall back to the ASCII renderer.' }));

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (e.props.tool !== TOOL || e.props.isErrored || e.surface !== 'terminal') return next(e);
    const script = scriptFromOutput(e.props.output);
    if (!script) return next(e);
    const strip = paintStrip(script);
    const { Box, Text, Raster, Image } = $.ui.resolve(e);
    if (pictures && Image) return drawPictures(h, { Box, Text, Image }, strip, script, e, $);
    const wide = (e.viewport?.columns ?? WIDE) >= WIDE;
    const frame = strip.mourning ? hex(PALETTE.tartan) : hex(PALETTE.stone);
    const width = wide ? WIDE : PANEL_COLS + 2;
    // A narrow frame cannot hold title and date (or stats and signature) side
    // by side, so those rows stack with the panels.
    const line = wide ? { width, justifyContent: 'space-between' } : { width, flexDirection: 'column' };
    return h(Box, { flexDirection: 'column', marginTop: 1 },
      h(Box, line,
        h(Text, { bold: true, color: hex(strip.mourning ? PALETTE.tartan : PALETTE.caption) }, strip.title),
        h(Text, { color: hex(PALETTE.caption) }, strip.date)),
      h(Box, { flexDirection: wide ? 'row' : 'column', gap: GUTTER },
        ...strip.panels.map((p, i) =>
          h(Box, { borderStyle: strip.mourning ? 'double' : 'round', borderColor: frame },
            h(Raster, { key: `panel-${i}`, columns: PANEL_COLS, rows: PANEL_ROWS, cells: toBase64(p.cells) })))),
      h(Box, line,
        h(Text, { color: hex(PALETTE.stone) }, strip.stats),
        h(Text, { italic: true, color: hex(PALETTE.caption) }, '-- Reginald')),
      ...(strip.footnote ? [h(Box, { width }, h(Text, { italic: true, dimColor: true, wrap: 'wrap' }, strip.footnote))] : []));
  });
}

// The strip as three pictures. A cell is about twice as tall as it is wide;
// where the terminal says its cell size, the boxes keep the panels' aspect.
async function drawPictures(h, { Box, Text, Image }, strip, script, e, $) {
  const cell = (await $.state.get({ plugin: 'engine', key: 'cellPixels' }).catch(() => undefined))?.value;
  const ratio = cell?.width && cell?.height ? cell.width / cell.height : 0.5;
  const viewport = e.viewport?.columns ?? 120;
  const gap = 1;
  const wide = viewport >= 3 * 24 + 2 * gap;
  const columns = Math.max(16, Math.min(40, Math.floor(wide ? (viewport - 2 * gap) / 3 : viewport)));
  const rows = Math.max(8, Math.round(columns * ratio * (PANEL_H / PANEL_W)));
  const width = wide ? 3 * columns + 2 * gap : columns;
  const line = wide ? { width, justifyContent: 'space-between' } : { width, flexDirection: 'column' };
  const panels = await illustrated($, script);
  const alt = (i) => {
    const p = script.panels?.[i] ?? {};
    return [p.caption, ...(p.say ?? []).map(s => `${s.who}: ${s.text}`)].filter(Boolean).join(' / ') || ' ';
  };
  return h(Box, { flexDirection: 'column', marginTop: 1 },
    h(Box, line,
      h(Text, { bold: true, color: hex(strip.mourning ? PALETTE.tartan : PALETTE.caption) }, strip.title),
      h(Text, { color: hex(PALETTE.caption) }, strip.date)),
    h(Box, { flexDirection: wide ? 'row' : 'column', gap },
      ...panels.map((rgba, i) => h(Image, { key: `panel-${i}`, columns, rows, alt: alt(i), source: { rgba, width: PANEL_W, height: PANEL_H } }))),
    h(Box, line,
      h(Text, { color: hex(PALETTE.stone) }, strip.stats),
      h(Text, { italic: true, color: hex(PALETTE.caption) }, '-- Reginald')),
    ...(strip.footnote ? [h(Box, { width }, h(Text, { italic: true, dimColor: true, wrap: 'wrap' }, strip.footnote))] : []));
}
