// The pixel-art core (art.js) and the smooth illustration (illustrate.js) live in the repo-butler-comic mod (a plugin can only
// load files from its own folder); its engine-level tests run under
// `claude plugin test skills/repo-butler-comic`. These cover the pure core,
// so CI exercises it without Claude Code.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BALLOON_STYLES, CAST_IDS, CAT_ACTS, CAT_SHAPES, FX, MOODS, PANEL_COLS, PANEL_ROWS, POSES, SCENE_IDS, SHOTS, TIMES, catCameo, paintPanel, paintStrip, toPlain } from '../skills/repo-butler-comic/hooks/art.js';
import * as ascii from './comic.js';
import { readFileSync, readdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { PANEL_H, PANEL_W, checkStrip, illustratePanel, illustrateStrip, measure, picturesFor } from '../skills/repo-butler-comic/hooks/illustrate.js';
import { decodePng, inflate } from '../skills/repo-butler-comic/hooks/png.js';
import { BACKDROPS, CATS, CAT_SIT, SPRITES, SPRITE_KEYS, STATURE } from '../skills/repo-butler-comic/hooks/sprite-index.js';
import { ATLAS, FACES } from '../skills/repo-butler-comic/hooks/font.js';

const panel = (over = {}) => ({
  scene: 'fireside',
  cast: [{ who: 'reginald', mood: 'pleased' }],
  say: [{ who: 'reginald', text: 'All Gold, sir.' }],
  ...over,
});

function cellsOf(p) {
  const out = [];
  for (let i = 0; i < p.cells.length; i += 3) out.push([p.cells[i], p.cells[i + 1], p.cells[i + 2]]);
  return out;
}

function textOf(p) {
  let s = '';
  for (const [ch] of cellsOf(p)) s += ch === 0x2580 ? '#' : String.fromCharCode(ch);
  return s;
}

describe('paintPanel', () => {
  it('fills the fixed grid with half-blocks, blanks and printable lettering only', () => {
    const p = paintPanel(panel());
    assert.deepEqual(p.problems, []);
    assert.equal(p.cells.length, PANEL_COLS * PANEL_ROWS * 3);
    for (const [ch, fg, bg] of cellsOf(p)) {
      assert.ok(ch === 0x2580 || (ch >= 0x20 && ch <= 0x7e), `codepoint ${ch}`);
      assert.ok(fg <= 0xffffff && bg <= 0xffffff);
    }
    assert.match(textOf(p), /All Gold, sir\./);
  });

  it('paints every scene with every cast member and mood without a problem', () => {
    for (const scene of SCENE_IDS) {
      for (const who of CAST_IDS) {
        for (const mood of MOODS) {
          const p = paintPanel(panel({ scene, count: 4, cast: [{ who, mood }], say: [{ who, text: 'Sir.' }] }));
          assert.deepEqual(p.problems, [], `${scene} / ${who} / ${mood}`);
        }
      }
    }
  });

  it('refuses words that do not fit, naming the panel, instead of clipping them', () => {
    const p = paintPanel(panel({ say: [{ who: 'reginald', text: 'Sir, '.repeat(80) }] }), 'panel 2');
    assert.match(p.problems.join('\n'), /^panel 2: the words are \d+ row\(s\) too tall/);
    assert.doesNotMatch(textOf(p), /Sir, Sir/);
  });

  it('draws the mood on the face', () => {
    const calm = paintPanel(panel({ cast: [{ who: 'reginald', mood: 'calm' }], say: [] }));
    const worried = paintPanel(panel({ cast: [{ who: 'reginald', mood: 'worried' }], say: [] }));
    assert.notDeepEqual(calm.cells, worried.cells);
  });

  it('puts whoever speaks first on the left', () => {
    const say = [{ who: 'gardener', text: 'Pests.' }];
    const swapped = paintPanel(panel({ cast: [{ who: 'reginald' }, { who: 'gardener' }], say }));
    const natural = paintPanel(panel({ cast: [{ who: 'gardener' }, { who: 'reginald' }], say }));
    assert.deepEqual(swapped.cells, natural.cells);
  });

  it('refuses a caption too tall for the panel even with no balloons', () => {
    const p = paintPanel(panel({ caption: 'Long caption words here. '.repeat(30), say: [] }), 'panel 3');
    assert.match(p.problems.join('\n'), /^panel 3: the caption is \d+ row\(s\) too tall/);
  });

  it('gives each speaker one balloon per panel', () => {
    const p = paintPanel(panel({ say: [{ who: 'reginald', text: 'A.' }, { who: 'reginald', text: 'B.' }] }), 'panel 1');
    assert.match(p.problems.join('\n'), /panel 1: reginald already has a balloon; each speaker gets one per panel/);
  });

  it('names unknown scenes, cast members and speakers', () => {
    const p = paintPanel({ scene: 'ballroom', cast: [{ who: 'footman' }], say: [{ who: 'cook', text: 'Hi.' }] }, 'panel 1');
    const all = p.problems.join('\n');
    assert.match(all, /panel 1: unknown scene "ballroom"/);
    assert.match(all, /panel 1: unknown cast member "footman"/);
    assert.match(all, /panel 1: "cook" speaks but is not in the cast/);
  });
});

describe('paintStrip', () => {
  it('wants exactly three panels', () => {
    assert.match(paintStrip({ panels: [panel()] }).problems[0], /exactly 3 panels, got 1/);
    assert.deepEqual(paintStrip({ title: 't', date: 'd', stats: 's', panels: [panel(), panel(), panel()] }).problems, []);
  });

  it('holds the frame text to the same limits as the ASCII renderer', async () => {
    const { renderComic } = await import('./comic.js');
    const three = [panel(), panel(), panel()];
    for (const over of [{ stats: 'S'.repeat(76) }, { title: 'T'.repeat(50), date: 'D'.repeat(25) }]) {
      const script = { title: 't', date: 'd', stats: 's', panels: three, ...over };
      assert.notDeepEqual(paintStrip(script).problems, [], JSON.stringify(over));
      assert.notDeepEqual(renderComic(script).problems, [], JSON.stringify(over));
    }
    const fits = { title: 'T'.repeat(50), date: 'D'.repeat(24), stats: 'S'.repeat(75), panels: three };
    assert.deepEqual(paintStrip(fits).problems, []);
    assert.deepEqual(renderComic(fits).problems, []);
  });

  it('folds typographic marks out of the frame text', () => {
    assert.equal(toPlain('Reginald’s “briefing” — done…'), 'Reginald\'s "briefing" - done...');
  });
});

describe('acting', () => {
  const staff = CAST_IDS.filter(who => who !== 'cat');

  it('paints every pose and every fx on every member of staff without a problem', () => {
    for (const who of staff) {
      for (const pose of POSES) {
        for (const fx of FX) {
          const p = paintPanel(panel({ cast: [{ who, mood: 'neutral', pose, fx }], say: [{ who, text: 'Sir.' }] }));
          assert.deepEqual(p.problems, [], `${who} / ${pose} / ${fx}`);
        }
      }
    }
  });

  it('moves the arms with the pose and marks the head with the fx', () => {
    const base = paintPanel(panel({ say: [] }));
    for (const pose of POSES.filter(x => x !== 'stand')) {
      assert.notDeepEqual(paintPanel(panel({ cast: [{ who: 'reginald', pose }], say: [] })).cells, base.cells, pose);
    }
    for (const fx of FX) assert.notDeepEqual(paintPanel(panel({ cast: [{ who: 'reginald', fx }], say: [] })).cells, base.cells, fx);
  });

  it('gives every mood its own face', () => {
    const faces = MOODS.map(mood => Buffer.from(paintPanel(panel({ cast: [{ who: 'reginald', mood }], say: [] })).cells.buffer).toString('base64'));
    assert.equal(new Set(faces).size, MOODS.length);
  });

  it('names an unknown mood, pose, fx, shot, time or balloon style rather than guessing', () => {
    const p = paintPanel(panel({
      shot: 'aerial', time: 'teatime',
      cast: [{ who: 'reginald', mood: 'peckish', pose: 'pirouette', fx: 'confetti' }],
      say: [{ who: 'reginald', text: 'Sir.', style: 'sing' }],
    }), 'panel 2');
    const all = p.problems.join('\n');
    for (const word of ['peckish', 'pirouette', 'confetti', 'aerial', 'teatime', 'sing']) assert.match(all, new RegExp(`panel 2: .*"${word}" is unknown`));
  });

  it('cuts to a close-up of one cast member, and refuses a close-up of two', () => {
    for (const shot of SHOTS) {
      const one = paintPanel(panel({ shot, cast: [{ who: 'postmaster', mood: 'alarmed' }], say: [{ who: 'postmaster', text: 'Letters!', style: 'shout' }] }));
      assert.deepEqual(one.problems, [], shot);
    }
    const two = paintPanel(panel({ shot: 'close', cast: [{ who: 'reginald' }, { who: 'cook' }], say: [] }), 'panel 3');
    assert.match(two.problems.join('\n'), /panel 3: a close shot holds one cast member/);
  });

  it('letters every balloon style, a whisper in grey and a shout in red', () => {
    for (const style of BALLOON_STYLES) {
      const p = paintPanel(panel({ say: [{ who: 'reginald', text: 'Quite so.', style }] }));
      assert.deepEqual(p.problems, [], style);
      assert.match(textOf(p), /Quite so\./);
    }
    const fg = (style) => {
      const p = paintPanel(panel({ say: [{ who: 'reginald', text: 'Q', style }] }));
      return cellsOf(p).find(([ch]) => ch === 0x51)[1];
    };
    assert.notEqual(fg('whisper'), fg('say'));
    assert.notEqual(fg('shout'), fg('say'));
  });

  it('paints a sound effect where it clears the balloons, and refuses one too long', () => {
    const p = paintPanel(panel({ sfx: 'sizzle!', say: [{ who: 'reginald', text: 'The kitchen, sir.' }] }));
    assert.deepEqual(p.problems, []);
    assert.match(textOf(p), /SIZZLE!/);
    assert.match(textOf(p), /The kitchen, sir\./);
    const long = paintPanel(panel({ sfx: 'KABOOMSKILOOSH' }), 'panel 1');
    assert.match(long.problems.join('\n'), /panel 1: the sfx is 14 chars; keep it to 12/);
  });

  it('lights the panel by the time of day', () => {
    const lit = TIMES.map(time => Buffer.from(paintPanel(panel({ scene: 'garden-clear', time, say: [] })).cells.buffer).toString('base64'));
    assert.equal(new Set(lit).size, TIMES.length);
  });

  it('furnishes a strip by its date: the same date draws the same strip, another date may not', () => {
    const strip = (date) => paintStrip({ title: 'The Daily Butler Briefing', date, stats: 's', panels: [panel(), panel({ scene: 'study' }), panel({ scene: 'hallway' })] });
    const same = [strip('Monday 7 December 2026'), strip('Monday 7 December 2026')];
    assert.deepEqual(same[0].panels.map(p => p.cells), same[1].panels.map(p => p.cells));
    const dates = ['1', '2', '3', '4', '5', '6', '7', '8'].map(d => `Tuesday ${d} December 2026`);
    const looks = new Set(dates.map(d => strip(d).panels.map(p => Buffer.from(p.cells.buffer).toString('base64')).join('|')));
    assert.ok(looks.size > 1, 'every date furnished alike');
  });
});

describe('the two renderers', () => {
  it('know the same scenes and the same cast', () => {
    assert.deepEqual([...SCENE_IDS].sort(), [...ascii.SCENE_IDS].sort());
    assert.deepEqual([...CAST_IDS].sort(), [...ascii.CAST_IDS].sort());
  });

  it('both accept a script that uses all the acting, and hold the footnote to the same limit', () => {
    const script = {
      title: 'The Evening Debrief', date: 'Friday 11 December 2026', time: 'night', stats: 's',
      footnote: 'Reginald\'s note: the almanac is a week old.',
      panels: [
        panel({ scene: 'kitchen', sfx: 'SIZZLE!', cast: [{ who: 'cook', mood: 'exasperated', pose: 'shrug', fx: 'steam' }], say: [{ who: 'cook', text: 'Red again.', style: 'shout' }] }),
        panel({ scene: 'cellar', cast: [{ who: 'reginald', mood: 'triumphant', pose: 'dram' }, { who: 'cat', mood: 'smug' }], say: [{ who: 'cat', text: 'Mrrp.', style: 'think' }] }),
        panel({ scene: 'hallway', shot: 'dramatic', cast: [{ who: 'postmaster', mood: 'alarmed' }], say: [{ who: 'postmaster', text: 'Letters!', style: 'whisper' }] }),
      ],
    };
    assert.deepEqual(paintStrip(script).problems, []);
    const drawn = ascii.renderComic(script);
    assert.deepEqual(drawn.problems, []);
    assert.match(drawn.text, /SIZZLE!/);
    assert.match(drawn.text, /almanac is a week old/);
    const tooLong = { ...script, footnote: 'F'.repeat(161) };
    assert.notDeepEqual(paintStrip(tooLong).problems, []);
    assert.notDeepEqual(ascii.renderComic(tooLong).problems, []);
  });
});

describe('illustrate', () => {
  const strip = (panels) => ({ title: 'The Daily Butler Briefing', date: '11 December 2026', panels, stats: '10 repos' });
  const distinct = (rgba) => {
    const seen = new Set();
    for (let i = 0; i < rgba.length; i += 4) seen.add((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]);
    return seen.size;
  };

  it('paints an opaque RGBA panel of the fixed size, every scene in every light', () => {
    for (const scene of SCENE_IDS) {
      for (const time of TIMES) {
        const p = illustratePanel(panel({ scene, time }), scene);
        assert.deepEqual(p.problems, [], `${scene} ${time}`);
        assert.equal(p.width, PANEL_W);
        assert.equal(p.height, PANEL_H);
        assert.equal(p.rgba.length, PANEL_W * PANEL_H * 4);
        for (let i = 3; i < p.rgba.length; i += 4) assert.equal(p.rgba[i], 255);
      }
    }
  });

  it('is anti-aliased: a panel holds far more colours than a palette', () => {
    // the block art draws from a palette of a few dozen; smooth edges and
    // gradients are what the person asked for
    assert.ok(distinct(illustratePanel(panel(), 'p').rgba) > 2000);
  });

  it('draws every cast member, pose and fx, and each changes the picture', () => {
    const base = illustratePanel(panel({ say: [] }), 'p').rgba;
    for (const who of CAST_IDS) {
      const p = illustratePanel(panel({ cast: [{ who, mood: 'neutral' }], say: [] }), who);
      assert.deepEqual(p.problems, []);
      if (who !== 'reginald') assert.notDeepEqual(p.rgba, base, who);
    }
    for (const pose of POSES.filter(x => x !== 'stand')) {
      assert.notDeepEqual(illustratePanel(panel({ cast: [{ who: 'reginald', mood: 'pleased', pose }], say: [] }), pose).rgba, base, pose);
    }
    for (const fx of FX) {
      assert.notDeepEqual(illustratePanel(panel({ cast: [{ who: 'reginald', mood: 'pleased', fx }], say: [] }), fx).rgba, base, fx);
    }
    for (const mood of MOODS.filter(m => m !== 'pleased')) {
      assert.notDeepEqual(illustratePanel(panel({ cast: [{ who: 'reginald', mood }], say: [] }), mood).rgba, base, mood);
    }
  });

  it('redraws the same script identically, and the date reseeds the furniture', () => {
    const one = panel({ scene: 'study' });
    const a = illustrateStrip(strip([one, one, one]));
    const b = illustrateStrip(strip([one, one, one]));
    assert.deepEqual(a.panels[0].rgba, b.panels[0].rgba);
    const c = illustrateStrip({ ...strip([one, one, one]), date: '12 December 2026' });
    assert.notDeepEqual(a.panels[0].rgba, c.panels[0].rgba);
  });

  it('refuses words too tall for the panel, naming it, and an unknown scene by name', () => {
    const long = 'Sir, '.repeat(90);
    assert.match(illustratePanel(panel({ say: [{ who: 'reginald', text: long }] }), 'panel 2').problems.join(), /panel 2: the words are too tall/);
    assert.match(illustratePanel(panel({ scene: 'ballroom' }), 'panel 1').problems.join(), /unknown scene "ballroom"/);
  });

  it('checks a script without painting it, to the same verdict', () => {
    const ok = strip([panel(), panel({ scene: 'kitchen' }), panel({ scene: 'cellar' })]);
    const bad = strip([panel({ say: [{ who: 'reginald', text: 'Sir, '.repeat(90) }] }), panel(), panel()]);
    assert.deepEqual(checkStrip(ok), illustrateStrip(ok).problems);
    assert.deepEqual(checkStrip(bad), illustrateStrip(bad).problems);
    assert.ok(checkStrip(bad).length > 0);
  });

  it('accepts every script the block art accepts, so either renderer draws it', () => {
    const script = strip([
      panel({ scene: 'garden-pests', count: 6, time: 'night', sfx: 'THUD', cast: [{ who: 'gardener', mood: 'alarmed', pose: 'point', fx: 'sweat' }, { who: 'reginald', mood: 'worried' }],
        say: [{ who: 'gardener', text: 'Six beetles in the website bed, sir!', style: 'shout' }, { who: 'reginald', text: 'A dreich morning.' }] }),
      panel({ scene: 'post-room', count: 9, shot: 'dramatic', cast: [{ who: 'postmaster', mood: 'alarmed', fx: 'exclaim' }], say: [{ who: 'postmaster', text: 'Twelve letters!', style: 'shout' }] }),
      panel({ scene: 'cellar', cast: [{ who: 'reginald', mood: 'smug', pose: 'dram' }, { who: 'cat', mood: 'smug' }], say: [{ who: 'reginald', text: 'All Gold.', style: 'whisper' }] }),
    ]);
    assert.deepEqual(paintStrip(script).problems, []);
    assert.deepEqual(illustrateStrip(script).problems, []);
  });

  it('keeps a sound effect off every face', () => {
    // the burst once landed on the under-butler's face in a two-hander
    const two = panel({ scene: 'kitchen', sfx: 'SIZZLE!', cast: [{ who: 'cook', mood: 'worried' }, { who: 'under-butler', mood: 'observant' }],
      say: [{ who: 'cook', text: 'Third red build. I blame the oven.' }, { who: 'under-butler', text: 'The oven passed lint.' }] });
    const without = illustratePanel({ ...two, sfx: undefined }, 'p').rgba;
    const withSfx = illustratePanel(two, 'p').rgba;
    // the under-butler's face, at x 266 with his head top near y 207
    for (let y = 215; y < 270; y++) for (let x = 245; x < 290; x++) {
      const i = (y * PANEL_W + x) * 4;
      assert.equal(withSfx[i], without[i], `face pixel ${x},${y}`);
    }
  });

  it('keeps the block art\'s sound effect off a silent face too', () => {
    const two = panel({ scene: 'kitchen', sfx: 'SIZZLE!', cast: [{ who: 'cook' }, { who: 'under-butler' }], say: [{ who: 'cook', text: 'The kitchen is red again, sir.' }] });
    const drawn = paintPanel(two, 'p');
    assert.deepEqual(drawn.problems, []);
    assert.match(textOf(drawn), /SIZZLE!/);
    const withSfx = cellsOf(drawn);
    const without = cellsOf(paintPanel({ ...two, sfx: undefined }, 'p'));
    // the under-butler stands at columns 22 to 36; his head fills rows 12 to 17
    for (let r = 12; r <= 17; r++) for (let col = 23; col <= 35; col++) assert.deepEqual(withSfx[r * PANEL_COLS + col], without[r * PANEL_COLS + col], `cell ${col},${r}`);
  });

  it('breaks a word wider than its balloon instead of running off the panel', () => {
    const wide = panel({ say: [{ who: 'reginald', text: 'W'.repeat(24) }] });
    const drawn = illustratePanel(wide, 'p');
    const bare = illustratePanel({ ...wide, say: [] }, 'p').rgba;
    // nothing lettered in the last columns before the frame
    for (let y = 14; y < 150; y++) for (let x = PANEL_W - 13; x < PANEL_W - 12; x++) {
      const i = (y * PANEL_W + x) * 4;
      assert.equal(drawn.rgba[i], bare[i], `edge pixel ${x},${y}`);
    }
    assert.notDeepEqual(drawn.rgba, bare);
  });

  it('keeps the cat in the picture in a close-up of the cat', () => {
    const shot = (mood) => illustratePanel(panel({ shot: 'close', cast: [{ who: 'cat', mood }], say: [] }), 'p');
    assert.deepEqual(shot('smug').problems, []);
    assert.notDeepEqual(shot('smug').rgba, shot('alarmed').rgba);
  });

  it('draws the ASCII sound effect over rain instead of dropping it', () => {
    const script = { title: 'T', date: 'D', stats: 's', panels: [
      panel({ scene: 'storm', sfx: 'CRASH!', cast: [{ who: 'gardener' }, { who: 'reginald' }], say: [{ who: 'gardener', text: 'A leak, sir.' }] }), panel(), panel()] };
    const drawn = ascii.renderComic(script);
    assert.deepEqual(drawn.problems, []);
    assert.match(drawn.text, /\* CRASH! \*/);
  });

  it('carries a glyph for every printable character in the lettering faces', () => {
    assert.ok(ATLAS.length > 1000);
    for (const face of ['body', 'caption']) {
      for (let c = 32; c < 127; c++) assert.ok(FACES[face].glyphs[String.fromCharCode(c)], `${face} ${c}`);
    }
    assert.ok(measure('body', 'Reginald') > measure('body', 'R'));
  });
});

// The household's sprites and backdrops: PNG files beside the mod, decoded
// by the mod's own inflater, indexed by a generated module.
describe('pictures', () => {
  const MOD = new URL('../skills/repo-butler-comic/', import.meta.url);
  const read = (path) => decodePng(new Uint8Array(readFileSync(new URL(path, MOD))));
  const load = (spec) => Object.fromEntries(picturesFor(spec).map(path => [path, read(path)]));
  const strip = (panels) => ({ title: 'The Daily Butler Briefing', date: '12 December 2026', panels, stats: '10 repos' });
  const staff = CAST_IDS.filter(who => who !== 'cat');

  it('inflates what zlib deflates, at every level, and refuses damage', () => {
    const data = new Uint8Array(70000);
    for (let i = 0; i < data.length; i++) data[i] = i % 7 === 0 ? (i * 31) & 255 : (i >> 6) & 255;
    for (const level of [0, 1, 6, 9]) {
      assert.deepEqual(inflate(new Uint8Array(deflateSync(data, { level })), data.length), data, `level ${level}`);
    }
    const packed = new Uint8Array(deflateSync(data));
    assert.throws(() => inflate(packed.subarray(0, packed.length >> 1), data.length), /png:/);
    assert.throws(() => inflate(packed, data.length - 1), /png:/);
    assert.throws(() => inflate(packed, data.length + 1), /png:/);
  });

  it('refuses a stream that inflates to the right length with the wrong bytes', () => {
    const data = new Uint8Array(5000).map((_, i) => (i * 13) & 255);
    const packed = new Uint8Array(deflateSync(data, { level: 0 }));
    packed[packed.length >> 1] ^= 1;
    assert.throws(() => inflate(packed, data.length), /png: checksum/);
  });

  it('mirrors the second figure, so a pointing arm reaches inward', () => {
    const spec = strip([0, 1, 2].map(() => ({
      scene: 'kitchen',
      cast: [{ who: 'cook' }, { who: 'reginald', pose: 'point' }],
      say: [{ who: 'cook', text: 'Soup.' }],
    })));
    const pictures = load(spec);
    const path = 'assets/cast/reginald-point.png';
    const { width, height } = pictures[path];
    const blank = { ...pictures, [path]: { width, height, rgba: new Uint8Array(width * height * 4) } };
    const a = illustrateStrip(spec, pictures).panels[0];
    const b = illustrateStrip(spec, blank).panels[0];
    let min = a.width;
    let max = -1;
    for (let k = 0; k < a.rgba.length; k += 4) {
      if (a.rgba[k] === b.rgba[k] && a.rgba[k + 1] === b.rgba[k + 1] && a.rgba[k + 2] === b.rgba[k + 2]) continue;
      const x = (k / 4) % a.width;
      if (x < min) min = x;
      if (x > max) max = x;
    }
    // He stands right of centre; unmirrored, the arm ran off the right edge.
    assert.ok(min < 200, `his arm reaches left to ${min}`);
    assert.ok(max < a.width - 20, `nothing of him at the right edge (${max})`);
  });

  it('refuses bytes that are not a PNG it reads', () => {
    assert.throws(() => decodePng(new Uint8Array(64)), /not a PNG/);
    assert.throws(() => decodePng('assets/bg/study.png'), /not a PNG/);
    const whole = new Uint8Array(readFileSync(new URL('assets/bg/study.png', MOD)));
    assert.throws(() => decodePng(whole.subarray(0, whole.length >> 1)), /png:/);
  });

  it('holds a sprite for every member of staff in every pose, and a backdrop for every scene', () => {
    for (const who of staff) for (const key of SPRITE_KEYS) assert.ok(SPRITES[`${who}-${key}`], `${who}-${key}`);
    for (const pose of POSES) assert.ok(SPRITE_KEYS.includes(pose), pose);
    assert.deepEqual(Object.keys(BACKDROPS).sort(), [...SCENE_IDS].sort());
  });

  it('keeps the files and the index in step', () => {
    const files = (dir) => readdirSync(new URL(`assets/${dir}/`, MOD)).map(f => f.replace(/\.png$/, '')).sort();
    assert.deepEqual(files('cast'), Object.keys(SPRITES).sort());
    assert.deepEqual(files('bg'), Object.keys(BACKDROPS).sort());
    for (const [name, [width, height, centre, crown]] of Object.entries(SPRITES)) {
      const pic = read(`assets/cast/${name}.png`);
      assert.deepEqual([pic.width, pic.height], [width, height], name);
      assert.ok(centre > 0 && centre < width && crown >= 0 && height - crown <= STATURE + 2, name);
      // a cut-out: clear at the corners, solid somewhere
      assert.equal(pic.rgba[3], 0, name);
      assert.ok(pic.rgba.some((v, i) => i % 4 === 3 && v === 255), name);
    }
    for (const [scene, [width, height]] of Object.entries(BACKDROPS)) {
      const pic = read(`assets/bg/${scene}.png`);
      assert.deepEqual([pic.width, pic.height], [width, height], scene);
      assert.ok(width >= PANEL_W && height === PANEL_H, scene);
    }
  });

  it('names the pictures a script draws from, once each, the cat\'s among them', () => {
    const spec = strip([
      panel({ scene: 'kitchen', cast: [{ who: 'cook', mood: 'triumphant' }, { who: 'reginald', pose: 'dram', mood: 'sleepy' }] }),
      panel({ scene: 'kitchen', cast: [{ who: 'cook', pose: 'cheer' }, { who: 'cat' }] }),
      panel({ scene: 'ballroom', cast: [{ who: 'footman' }, { who: 'gardener', mood: 'calm', pose: 'juggle' }] }),
    ]);
    assert.deepEqual(picturesFor(spec).sort(), ['assets/bg/kitchen.png', 'assets/cast/cook-cheer.png', 'assets/cast/gardener-stand.png', 'assets/cast/reginald-dram.png', 'assets/cat/sit.png']);
    assert.deepEqual(picturesFor(null), []);
  });

  it('puts the cat in every strip exactly once, in a panel with room for him', () => {
    const wide = () => panel({ scene: 'study' });
    const close = () => panel({ scene: 'study', shot: 'close' });
    const on = (date, panels) => catCameo({ title: 'The Daily Butler Briefing', date, stats: 's', panels });
    const panels = new Set();
    const acts = new Set();
    for (let d = 1; d <= 120; d++) {
      const { panel: at, act } = on(`day ${d}`, [wide(), wide(), wide()]);
      assert.ok(at >= 0 && at < 3 && CAT_ACTS.includes(act), `day ${d}`);
      panels.add(at);
      acts.add(act);
      // a close-up holds one figure, so he keeps out of it
      assert.equal(on(`day ${d}`, [close(), wide(), panel({ scene: 'study', shot: 'dramatic' })]).panel, 1);
    }
    assert.deepEqual([...panels].sort(), [0, 1, 2]);
    assert.deepEqual([...acts].sort(), [...CAT_ACTS].sort());
    // cast by the script, that is his appearance; nowhere to stand, he stays away
    assert.equal(on('day 1', [wide(), panel({ cast: [{ who: 'reginald' }, { who: 'cat' }] }), wide()]).panel, -1);
    assert.equal(on('day 1', [close(), close(), close()]).panel, -1);
    assert.deepEqual(on('day 1', [wide(), wide(), wide()]), on('day 1', [wide(), wide(), wide()]));
  });

  it('draws the wandering cat in the panel art.js names, in both renderers', () => {
    const spec = strip([panel({ scene: 'study' }), panel({ scene: 'hallway' }), panel({ scene: 'cellar' })]);
    const { panel: at } = catCameo(spec);
    const pictures = load(spec);
    const without = Object.fromEntries(Object.entries(pictures).filter(([path]) => !path.startsWith('assets/cat/')));
    assert.equal(Object.keys(pictures).length, Object.keys(without).length + 1);
    const a = illustrateStrip(spec, pictures);
    const b = illustrateStrip(spec, without);
    assert.deepEqual(a.problems, []);
    a.panels.forEach((p, i) => (i === at ? assert.notDeepEqual : assert.deepEqual)(p.rgba, b.panels[i].rgba, `panel ${i + 1}`));
    // the block art: only his panel differs from the same panel painted alone
    paintStrip(spec).panels.forEach((p, i) =>
      (i === at ? assert.notDeepEqual : assert.deepEqual)(p.cells, paintPanel(spec.panels[i], `panel ${i + 1}`, { seed: `${spec.date}|${spec.title}` }).cells, `panel ${i + 1}`));
  });

  it('holds a picture of the cat for everything he does, and the files match the index', () => {
    for (const act of [...CAT_ACTS, 'alarmed']) {
      assert.ok(CATS[act], act);
      assert.ok(CAT_SHAPES[act], `${act} has a drawn stand-in`);
    }
    assert.deepEqual(readdirSync(new URL('assets/cat/', MOD)).map(f => f.replace(/\.png$/, '')).sort(), Object.keys(CATS).sort());
    for (const [act, [width, height]] of Object.entries(CATS)) {
      const pic = read(`assets/cat/${act}.png`);
      assert.deepEqual([pic.width, pic.height], [width, height], act);
      assert.ok(height <= CAT_SIT + 1 && width < PANEL_W, act);
      assert.equal(pic.rgba[3], 0, act);
      assert.ok(pic.rgba.some((v, i) => i % 4 === 3 && v === 255), act);
    }
    assert.equal(CATS.sit[1], CAT_SIT);
  });

  it('paints the cat cast in a panel by his mood, and draws him when the picture is missing', () => {
    const shot = (mood, pictures) => illustratePanel(panel({ scene: 'cellar', cast: [{ who: 'reginald' }, { who: 'cat', mood }], say: [{ who: 'cat', text: 'Mrrp.', style: 'think' }] }), 'p', { pictures });
    const all = Object.fromEntries(Object.keys(CATS).map(act => [`assets/cat/${act}.png`, read(`assets/cat/${act}.png`)]));
    assert.deepEqual(shot('sleepy', all).problems, []);
    assert.notDeepEqual(shot('sleepy', all).rgba, shot('sleepy').rgba);
    assert.notDeepEqual(shot('sleepy', all).rgba, shot('alarmed', all).rgba);
    assert.notDeepEqual(shot('neutral', all).rgba, shot('pleased', all).rgba);
  });

  it('paints the pictures it is handed and draws the rest, with the same layout either way', () => {
    const spec = strip([
      panel({ scene: 'garden-pests', count: 6, time: 'night', sfx: 'SNIP!', cast: [{ who: 'gardener', mood: 'alarmed', pose: 'point', fx: 'sweat' }, { who: 'reginald', mood: 'worried' }],
        say: [{ who: 'gardener', text: 'Three pests in the website bed!' }, { who: 'reginald', text: 'Dreich.' }] }),
      panel({ scene: 'kitchen', shot: 'dramatic', cast: [{ who: 'cook', mood: 'exasperated' }], say: [{ who: 'cook', text: 'Red again!', style: 'shout' }] }),
      panel({ scene: 'cellar', cast: [{ who: 'reginald', mood: 'smug', pose: 'dram' }, { who: 'cat', mood: 'smug' }], say: [{ who: 'reginald', text: 'All Gold.' }] }),
    ]);
    const pictures = load(spec);
    const drawn = illustrateStrip(spec);
    const painted = illustrateStrip(spec, pictures);
    assert.deepEqual(painted.problems, []);
    assert.deepEqual(drawn.problems, []);
    painted.panels.forEach((p, i) => {
      assert.equal(p.rgba.length, PANEL_W * PANEL_H * 4);
      for (let k = 3; k < p.rgba.length; k += 4) assert.equal(p.rgba[k], 255);
      assert.notDeepEqual(p.rgba, drawn.panels[i].rgba, `panel ${i + 1}`);
    });
    assert.deepEqual(illustrateStrip(spec, pictures).panels[0].rgba, painted.panels[0].rgba);
    // one picture short: that figure is drawn, the room is still painted
    const { 'assets/cast/cook-exasperated.png': _, ...rest } = pictures;
    const partial = illustrateStrip(spec, rest);
    assert.deepEqual(partial.problems, []);
    assert.notDeepEqual(partial.panels[1].rgba, painted.panels[1].rgba);
    assert.notDeepEqual(partial.panels[1].rgba, drawn.panels[1].rgba);
    assert.deepEqual(partial.panels[0].rgba, painted.panels[0].rgba);
  });

  it('ignores a picture that is not the one the index describes', () => {
    const spec = strip([panel({ scene: 'study' }), panel(), panel()]);
    const wrong = { width: 4, height: 4, rgba: new Uint8Array(64).fill(255) };
    const bad = Object.fromEntries(picturesFor(spec).map(path => [path, wrong]));
    assert.deepEqual(illustrateStrip(spec, bad).panels[0].rgba, illustrateStrip(spec).panels[0].rgba);
  });

  it('refuses the same words with pictures as without, so the check needs none', () => {
    const long = strip([panel({ say: [{ who: 'reginald', text: 'Sir, '.repeat(80) }] }), panel(), panel()]);
    assert.deepEqual(illustrateStrip(long, load(long)).problems, checkStrip(long));
    assert.match(checkStrip(long).join(), /panel 1: the words are too tall/);
  });
});
