// art.js — Reginald's comic as pixel art for a terminal Raster.
//
// Pure: no engine, no I/O, so it runs under the mod and under `node --test`
// alike. A panel is painted on a pixel canvas twice as tall as its cell grid
// and each cell becomes an upper-half block whose foreground is the top pixel
// and background the bottom one, which gives square pixels on a terminal.
// Balloon lettering is drawn as real characters into the cells afterwards.
//
// The geometry is fixed so that whether the words fit is known when the tool
// is called, not discovered later at whatever width the terminal has: text
// that does not fit is a problem returned to the model to shorten.
//
// What makes a strip read as a comic rather than a status card is acting, so
// the script can direct it: a mood paints brows, eyes and mouth; a pose moves
// the arms (and hands a prop); fx adds the marks cartoonists draw around a
// head; a shot can cut to a close-up; balloons can shout, think or whisper; a
// panel can carry a sound effect; and the light follows the time of day. The
// household cat wanders through on days the date picks, so no two strips are
// furnished alike even when the news is.

export const PANEL_COLS = 40;
export const PANEL_ROWS = 24;
export const MAX_TITLE_AND_DATE = 74;
export const MAX_STATS = 75;
export const MAX_FOOTNOTE = 160;
export const MAX_SFX = 12;
const W = PANEL_COLS;
const H = PANEL_ROWS * 2;
const FLOOR = H - 5;

// Coorie: peat, heather, moss, whisky, parchment, tartan.
export const PALETTE = {
  ink: 0x2b2420,
  paper: 0xfbf7ec,
  caption: 0xe9d9a6,
  peat: 0x3b2f2a,
  heather: 0x8e6c8a,
  moss: 0x6b7f4e,
  whisky: 0xb07a3a,
  tartan: 0x9b3b33,
  stone: 0x8a8579,
  candle: 0xf2c26b,
  shout: 0xfff4c2,
};

const SPRITE_COLORS = {
  K: 0x1f1c1b, k: 0x4a4440, S: 0xe8c4a0, s: 0xc99f7e, M: 0x8c8c8c, W: 0xf4efe6,
  R: 0x9b3b33, G: 0x3a3836, B: 0x141212, T: 0x8b7a55, t: 0x6e5f41, J: 0x556b3a,
  j: 0x3f5129, O: 0xb06a3a, C: 0xf4efe6, c: 0xd8d0c2, U: 0x5b6b7a, P: 0x2f3b55,
  p: 0x1f2738, Y: 0xd4a640, N: 0x8a5a34, n: 0x6a4a2e, L: 0x2f4a32, l: 0x4f6e52,
  h: 0x2b2420, w: 0x5a5650, r: 0xd98c80, g: 0xb9b6ae, d: 0x7d7a74,
  F: 0xc8742e, f: 0x9a5420, V: 0xf0d8b0, E: 0x6aa84f,
};
const LIP = 0x8a4a3c;
const BLUSH = 0xe39a8a;
const TEAR = 0x9fc3d8;

// Each sprite is drawn without arms; arms are posed. `eyes` are the two eye
// pixels, `brow` the colour of the brows (a row above the eyes), `mouth` the
// pixel a mouth centres on, `shoulder` the row arms hang from, `sleeve` their
// colour, and `item` the prop a staff member holds when simply standing.
const SPRITES = {
  reginald: {
    eyes: [[5, 6], [9, 6]], brow: 0x6f6c66, mouth: [7, 9], shoulder: 12, sleeve: 'K',
    rows: [
      '...............',
      '.....ggggg.....',
      '....gggggdg....',
      '...ggdSSSSgg...',
      '...gSSSSSSSg...',
      '...gSSSSSSSg...',
      '...gSSSSSSSg...',
      '...gSSSsSSSg...',
      '....SMMMMMS....',
      '....SSSSSSS....',
      '.....SSSSS.....',
      '......SsS......',
      '....KRRWRRK....',
      '....KKWWWKK....',
      '....KKWKWKK....',
      '....KKWWWKK....',
      '....KKWKWKK....',
      '....KKWWWKK....',
      '....KKKKKKK....',
      '....KKK.KKK....',
      '....GGG.GGG....',
      '....GGG.GGG....',
      '....GGG.GGG....',
      '...BBBB.BBBB...',
    ],
  },
  gardener: {
    eyes: [[5, 5], [9, 5]], brow: 0x7a4a26, mouth: [7, 8], shoulder: 10, sleeve: 'J', item: 'spray',
    rows: [
      '...............',
      '....TTTTTTT....',
      '....TtTTTTT....',
      '..TTTTTTTTTTT..',
      '....SSSSSSS....',
      '....SSSSSSS....',
      '....SSSsSSS....',
      '....SOOOOOS....',
      '....OOOOOOO....',
      '.....OOOOO.....',
      '....JJWWWJJ....',
      '....JJJWJJJ....',
      '....JjJJJjJ....',
      '....JJJJJJJ....',
      '....JjJJJjJ....',
      '....nnnYnnn....',
      '....ttttttt....',
      '....ttt.ttt....',
      '....ttt.ttt....',
      '....ttt.ttt....',
      '....nnn.nnn....',
      '...nnnn.nnnn...',
    ],
  },
  cook: {
    eyes: [[5, 7], [9, 7]], brow: 0x5a3a26, mouth: [7, 9], shoulder: 11, sleeve: 'C', item: 'spoon',
    rows: [
      '....CCCCCCC....',
      '...CCcCCCcCC...',
      '...CCCCCCCCC...',
      '....CCCCCCC....',
      '....ccccccc....',
      '....SSSSSSS....',
      '....SSSSSSS....',
      '....SSSSSSS....',
      '....rSSsSSr....',
      '.....SSSSS.....',
      '......SSS......',
      '....CCCCCCC....',
      '....CWWWWWC....',
      '....CWWWWWC....',
      '....CWWWWWC....',
      '....CWWWWWC....',
      '....CWWWWWC....',
      '....UUUUUUU....',
      '....UUU.UUU....',
      '....UUU.UUU....',
      '....SSS.SSS....',
      '...BBBB.BBBB...',
    ],
  },
  postmaster: {
    eyes: [[5, 5], [9, 5]], brow: 0x3a2a22, mouth: [7, 8], shoulder: 10, sleeve: 'P', item: 'letter',
    rows: [
      '...............',
      '....PPPPPPP....',
      '....PPPYPPP....',
      '..ppppppppp....',
      '....SSSSSSS....',
      '....SSSSSSS....',
      '....SSSsSSS....',
      '....SSkkkSS....',
      '....SSSSSSS....',
      '.....SSSSS.....',
      '....PPWWWPP....',
      '....PPPWPPP....',
      '....PPYPYPP....',
      '....PPPPPPP....',
      '....PPPYPPP....',
      '....PNNNNNP....',
      '....PNNNNNP....',
      '....PPP.PPP....',
      '....PPP.PPP....',
      '....PPP.PPP....',
      '....PPP.PPP....',
      '...BBBB.BBBB...',
    ],
  },
  'under-butler': {
    eyes: [[5, 5], [9, 5]], brow: 0x2b2420, mouth: [7, 8], shoulder: 10, sleeve: 'K', item: 'ledger',
    rows: [
      '...............',
      '.....hhhhh.....',
      '....hhhhhhh....',
      '....hSSSSSh....',
      '....SSSSSSS....',
      '....SSSSSSS....',
      '....SSSsSSS....',
      '....SSSSSSS....',
      '....SSSSSSS....',
      '.....SSSSS.....',
      '....KKWRWKK....',
      '....KwwwwwK....',
      '....KwkwkwK....',
      '....KwwwwwK....',
      '....KwkwkwK....',
      '....KwwwwwK....',
      '....KKKKKKK....',
      '....KKKKKKK....',
      '....GGG.GGG....',
      '....GGG.GGG....',
      '....GGG.GGG....',
      '...BBBB.BBBB...',
    ],
  },
  // Haggis, the household cat: ginger, unimpressed, and nobody's employee.
  cat: {
    eyes: [[2, 3], [6, 3]], brow: null, mouth: null, shoulder: null, eyeColor: 0x6aa84f,
    rows: [
      '.F.....F...',
      '.FF...FF...',
      '.FfFFFfF...',
      '.FFFFFFF...',
      '.FFFrFFF...',
      '..FVVVF....',
      '.FFVVVFF..F',
      '.FfVVVfF..F',
      'FFFVVVFFFFF',
      'FfFFFFFfFF.',
    ],
  },
};

export const CAST_IDS = Object.keys(SPRITES);
export const MOODS = ['neutral', 'worried', 'observant', 'pleased', 'calm', 'alarmed', 'smug', 'exasperated', 'sleepy', 'triumphant'];
export const POSES = ['stand', 'point', 'wave', 'tray', 'dram', 'teacup', 'facepalm', 'shrug', 'cheer', 'magnify'];
export const FX = ['sweat', 'sparkle', 'exclaim', 'question', 'zzz', 'steam', 'hearts', 'notes', 'gloom'];
export const BALLOON_STYLES = ['say', 'shout', 'think', 'whisper'];
export const SHOTS = ['wide', 'close', 'dramatic'];
export const TIMES = ['morning', 'day', 'evening', 'night'];

// ---- seeded variety -------------------------------------------------------

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- pixel canvas ---------------------------------------------------------

function canvas() {
  return new Uint32Array(W * H);
}

function px(c, x, y, color) {
  x = Math.round(x);
  y = Math.round(y);
  if (x >= 0 && x < W && y >= 0 && y < H) c[y * W + x] = color;
}

function get(c, x, y) {
  return c[Math.max(0, Math.min(H - 1, y)) * W + Math.max(0, Math.min(W - 1, x))];
}

function rect(c, x, y, w, h, color) {
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) px(c, x + i, y + j, color);
}

function mix(a, b, t) {
  const ch = (s) => Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

function gradient(c, y0, y1, top, bottom) {
  for (let y = y0; y < y1; y++) rect(c, 0, y, W, 1, mix(top, bottom, (y - y0) / Math.max(1, y1 - y0 - 1)));
}

function gradient2(c, x, y, w, h, top, bottom) {
  for (let j = 0; j < h; j++) rect(c, x, y + j, w, 1, mix(top, bottom, j / Math.max(1, h - 1)));
}

function glow(c, cx, cy, r, color, strength) {
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d < r) c[y * W + x] = mix(c[y * W + x], color, strength * (1 - d / r));
    }
  }
}

function disc(c, cx, cy, r, color) {
  for (let y = Math.floor(cy - r); y <= cy + r; y++) {
    for (let x = Math.floor(cx - r); x <= cx + r; x++) if (Math.hypot(x - cx, y - cy) <= r) px(c, x, y, color);
  }
}

function line(c, x0, y0, x1, y1, color) {
  const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let i = 0; i <= n; i++) px(c, x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n, color);
}

function hills(c, base, amp, phase, color) {
  for (let x = 0; x < W; x++) {
    const top = Math.round(base - amp * (Math.sin(x / 6 + phase) * 0.6 + Math.sin(x / 2.7 + phase * 2) * 0.25 + 0.4));
    for (let y = top; y < H; y++) px(c, x, y, color);
  }
}

function shade(c, x, y, t = 0.45) {
  if (x >= 0 && x < W && y >= 0 && y < H) px(c, x, y, mix(get(c, x, y), 0x000000, t));
}

// ---- skies and light ------------------------------------------------------

const SKIES = {
  morning: { top: 0x9fc0d8, bottom: 0xf6dcb4, far: 0x9a8fb0, sun: [8, 9, 0xf7d88a] },
  day: { top: 0x8db8d8, bottom: 0xe6eef0, far: 0x9a8fb0, sun: [32, 6, 0xf2d27a] },
  evening: { top: 0x5b4a7a, bottom: 0xf0905a, far: 0x6e5a80, sun: [30, 13, 0xf7a85a] },
  night: { top: 0x141a33, bottom: 0x2f3a62, far: 0x2a2a44, moon: [31, 6] },
};

function sky(c, x, y, w, h, time, rand) {
  const s = SKIES[time] ?? SKIES.day;
  gradient2(c, x, y, w, h, s.top, s.bottom);
  if (s.moon) {
    for (let i = 0; i < Math.max(2, Math.floor((w * h) / 120)); i++) px(c, x + Math.floor(rand() * w), y + Math.floor(rand() * h * 0.7), 0xe8e4d0);
  }
}

function skyBody(c, time, cx, cy, scale = 1) {
  const s = SKIES[time] ?? SKIES.day;
  if (s.moon) {
    disc(c, cx, cy, 2.6 * scale, 0xf2ecd2);
    disc(c, cx + 1.2 * scale, cy - 0.8 * scale, 2 * scale, mix(s.top, s.bottom, 0.15));
  } else {
    glow(c, cx, cy, 9 * scale, 0xfff1c0, 0.5);
    disc(c, cx, cy, 2.8 * scale, s.sun[2]);
  }
}

// The whole panel takes the colour of the hour; balloons are painted after,
// so the lettering stays on clean paper.
function tint(c, time) {
  const t = { morning: [0xffd9a0, 0.07], evening: [0xff8a4a, 0.12], night: [0x1c2448, 0.32] }[time];
  if (!t) return;
  for (let i = 0; i < c.length; i++) c[i] = mix(c[i], t[0], t[1]);
}

// ---- scenery pieces -------------------------------------------------------

function floorboards(c, color, lineColor) {
  rect(c, 0, FLOOR, W, H - FLOOR, color);
  for (let x = 0; x < W; x += 7) for (let y = FLOOR; y < H; y++) px(c, x + (y % 2 ? 3 : 0), y, lineColor);
  rect(c, 0, FLOOR, W, 1, mix(color, 0x000000, 0.25));
}

function wainscot(c, wall, panel) {
  rect(c, 0, 0, W, FLOOR, wall);
  rect(c, 0, FLOOR - 9, W, 9, panel);
  rect(c, 0, FLOOR - 10, W, 1, mix(panel, 0xffffff, 0.2));
  for (let x = 2; x < W; x += 8) {
    rect(c, x, FLOOR - 8, 6, 1, mix(panel, 0x000000, 0.2));
    rect(c, x, FLOOR - 8, 1, 7, mix(panel, 0x000000, 0.2));
  }
}

function garden(c, time, rand, { hillNear, grass, overcast = false }) {
  const s = SKIES[time] ?? SKIES.day;
  if (overcast) gradient(c, 0, FLOOR, mix(s.top, 0x9aa3a6, 0.6), mix(s.bottom, 0xc9cbc4, 0.6));
  else {
    sky(c, 0, 0, W, FLOOR, time, rand);
    skyBody(c, time, ...(s.moon ?? s.sun.slice(0, 2)));
  }
  for (let i = 0; i < 2; i++) {
    const cx = 4 + Math.floor(rand() * 30);
    const cy = 3 + Math.floor(rand() * 8);
    const cloud = time === 'night' ? 0x3a4466 : overcast ? 0xa7abad : 0xf7f4ee;
    disc(c, cx, cy, 2, cloud), disc(c, cx + 2.5, cy - 1, 2.4, cloud), disc(c, cx + 5, cy, 1.8, cloud);
  }
  hills(c, FLOOR - 9, 7, 0.4 + rand(), s.far);
  hills(c, FLOOR - 3, 4, 2.1 + rand(), hillNear);
  rect(c, 0, FLOOR, W, H - FLOOR, grass);
  for (let x = 0; x < W; x++) {
    if (x % 3 === 0) px(c, x, FLOOR - 1, grass);
    if ((x * 7) % 5 === 0) px(c, x, FLOOR + 1 + (x % 3), mix(grass, 0x000000, 0.25));
  }
}

function hedge(c, x0) {
  const dark = 0x3f5a2e;
  const light = 0x5e7d43;
  for (let i = 0; i < 4; i++) disc(c, x0 + 3 + i * 3, FLOOR - 6 - (i % 2), 3.6, dark);
  rect(c, x0, FLOOR - 6, 14, 6, dark);
  for (let i = 0; i < 14; i += 3) px(c, x0 + i + 1, FLOOR - 8 + (i % 4), light);
  for (let i = 0; i < 14; i += 4) px(c, x0 + i + 2, FLOOR - 4, light);
}

function flower(c, x, y, petal) {
  rect(c, x, y + 1, 1, FLOOR - y - 1, 0x4f6e3a);
  px(c, x, y, PALETTE.candle);
  px(c, x - 1, y, petal);
  px(c, x + 1, y, petal);
  px(c, x, y - 1, petal);
}

// A framed picture on the wall, chosen by the date: the household's ancestors
// rotate, so the morning room is never quite the same room.
function portrait(c, x, y, rand) {
  rect(c, x - 1, y - 1, 9, 11, PALETTE.whisky);
  rect(c, x, y, 7, 9, 0x2f3d33);
  const kind = Math.floor(rand() * 4);
  if (kind === 0) {
    // a moustachioed ancestor
    disc(c, x + 3, y + 3, 2, 0xe8c4a0);
    rect(c, x + 2, y + 4, 3, 1, 0x6f6c66);
    rect(c, x + 1, y + 6, 5, 3, PALETTE.ink);
    px(c, x + 3, y + 6, 0xf4efe6);
  } else if (kind === 1) {
    // a stag at bay
    rect(c, x + 2, y + 4, 3, 3, 0x8a5a34);
    px(c, x + 1, y + 2, 0x8a5a34), px(c, x + 1, y + 3, 0x8a5a34), px(c, x + 5, y + 2, 0x8a5a34), px(c, x + 5, y + 3, 0x8a5a34);
    rect(c, x, y + 8, 7, 1, 0x556b3a);
  } else if (kind === 2) {
    // a thistle
    rect(c, x + 3, y + 4, 1, 5, 0x556b3a);
    disc(c, x + 3, y + 3, 1.6, PALETTE.heather);
    px(c, x + 2, y + 5, 0x556b3a), px(c, x + 4, y + 6, 0x556b3a);
  } else {
    // the cat, painted by someone who loved it more than painting
    disc(c, x + 3, y + 5, 2.3, 0xc8742e);
    px(c, x + 1, y + 2, 0xc8742e), px(c, x + 5, y + 2, 0xc8742e);
    px(c, x + 2, y + 4, 0x6aa84f), px(c, x + 4, y + 4, 0x6aa84f);
  }
}

function clock(c, x, y, rand) {
  disc(c, x, y, 2.6, PALETTE.whisky);
  disc(c, x, y, 1.9, PALETTE.paper);
  const a = rand() * Math.PI * 2;
  px(c, x, y, PALETTE.ink);
  px(c, x + Math.round(Math.cos(a) * 1.4), y + Math.round(Math.sin(a) * 1.4), PALETTE.ink);
  px(c, x, y - 1, PALETTE.ink);
}

// Pests are bigger than they ought to be, red, and in front of everyone, so
// that a garden beset by them looks beset.
function pest(c, x, y) {
  px(c, x - 1, y, PALETTE.ink);
  rect(c, x, y - 1, 3, 2, 0xc0392b);
  px(c, x + 1, y - 1, PALETTE.ink);
  px(c, x + 3, y, PALETTE.ink);
  px(c, x, y + 1, PALETTE.ink), px(c, x + 2, y + 1, PALETTE.ink);
  px(c, x - 1, y - 2, PALETTE.ink);
}

function gnat(c, x, y) {
  px(c, x, y, PALETTE.ink);
  px(c, x - 1, y - 1, 0xd8dce0), px(c, x + 1, y - 1, 0xd8dce0);
}

// ---- scenes ---------------------------------------------------------------
// Each painter fills the whole canvas and leaves the left of the floor clear
// for the cast; props sit to the right. `o` carries time, rand and count.

const SCENES = {
  'garden-pests'(c, o) {
    garden(c, o.time, o.rand, { hillNear: 0x6f7d5c, grass: 0x5f7a3e, overcast: o.time !== 'night' });
    hedge(c, 24);
    flower(c, 20, FLOOR - 5, PALETTE.heather);
    // a nibbled flower: half its petals gone
    rect(c, 38, FLOOR - 3, 1, 3, 0x4f6e3a);
    px(c, 38, FLOOR - 4, PALETTE.candle), px(c, 37, FLOOR - 4, PALETTE.heather);
  },
  storm(c, o) {
    garden(c, 'night', o.rand, { hillNear: 0x3f5236, grass: 0x40562e, overcast: true });
    gradient(c, 0, FLOOR - 12, 0x2e3540, 0x56606c);
    hedge(c, 24);
    for (let x0 = -H; x0 < W; x0 += 5) {
      for (let y = 0; y < FLOOR; y++) {
        const x = x0 + Math.floor(y / 2);
        if ((y + x0) % 7 < 3 && x >= 0 && x < W) px(c, x, y, mix(get(c, x, y), 0xc8d3dc, 0.45));
      }
    }
    const bolt = [[33, 1], [32, 2], [31, 3], [32, 4], [33, 4], [32, 5], [31, 6], [30, 7], [31, 8], [30, 9]];
    for (const [x, y] of bolt) px(c, x, y, 0xfff3b0), px(c, x + 1, y, 0xffe066);
  },
  'garden-clear'(c, o) {
    garden(c, o.time, o.rand, { hillNear: 0x7a9156, grass: 0x6b8a44 });
    hedge(c, 24);
    const petals = [PALETTE.heather, PALETTE.tartan, 0xf2c26b, 0xffffff];
    flower(c, 21, FLOOR - 5, petals[Math.floor(o.rand() * 4)]);
    flower(c, 38, FLOOR - 3, petals[Math.floor(o.rand() * 4)]);
    flower(c, 35, FLOOR - 6, petals[Math.floor(o.rand() * 4)]);
    // a bee, employed
    px(c, 30, FLOOR - 12, 0xf2c26b), px(c, 31, FLOOR - 12, PALETTE.ink), px(c, 30, FLOOR - 13, 0xffffff);
  },
  kitchen(c, o) {
    rect(c, 0, 0, W, FLOOR, 0xe7dcc3);
    for (let y = 0; y < FLOOR; y += 4) rect(c, 0, y, W, 1, 0xd6c8a8);
    for (let y = 0; y < FLOOR; y++) for (let x = (Math.floor(y / 4) % 2) * 2; x < W; x += 4) px(c, x, y, 0xd6c8a8);
    // copper pans on a rail
    rect(c, 20, 6, 19, 1, 0x4a4440);
    for (const [x, r] of [[23, 2], [28, 2.6], [34, 1.8]]) {
      line(c, x, 7, x, 8, 0x4a4440);
      disc(c, x, 9 + r, r, 0xb06a3a);
      px(c, x - 1, 9 + r - 1, 0xe0a070);
    }
    floorboards(c, 0x8a8579, 0x6e6a62);
    rect(c, 24, FLOOR - 11, 15, 11, 0x2b2724);
    rect(c, 26, FLOOR - 7, 11, 5, 0x3d3833);
    rect(c, 29, FLOOR - 5, 5, 1, PALETTE.stone);
    rect(c, 23, FLOOR - 12, 17, 1, 0x4a4440);
    rect(c, 26, FLOOR - 15, 5, 3, 0xb06a3a);
    rect(c, 33, FLOOR - 14, 4, 2, 0x6a6a6a);
    rect(c, 25, FLOOR - 15, 1, 1, 0x7a4526);
    for (const [x, y, r] of [[28, FLOOR - 19, 2], [30, FLOOR - 23, 2.6], [27, FLOOR - 27, 3]]) disc(c, x, y, r, o.burning ? 0x5a5650 : 0xc6c2ba);
    glow(c, 31, FLOOR - 8, 8, 0xe07a2e, 0.35);
  },
  belowstairs(c) {
    rect(c, 0, 0, W, FLOOR, 0x6e6a62);
    for (let y = 0; y < FLOOR; y += 3) {
      rect(c, 0, y, W, 1, 0x5a5650);
      for (let x = (y / 3) % 2 ? 0 : 3; x < W; x += 6) px(c, x, y + 1, 0x5a5650), px(c, x, y + 2, 0x5a5650);
    }
    // the bell board: one bell for every room that might ring
    rect(c, 3, 3, 16, 5, 0x6a4a2e);
    for (let i = 0; i < 5; i++) disc(c, 5 + i * 3, 5, 1, 0xd4a640);
    floorboards(c, 0x4a4640, 0x3a3631);
    rect(c, 26, FLOOR - 16, 13, 16, 0x6a4a2e);
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 4; i++) {
        disc(c, 28 + i * 3, FLOOR - 14 + j * 4, 1.2, 0x2f4a32);
        px(c, 28 + i * 3, FLOOR - 14 + j * 4, 0x4f6e52);
      }
    }
    rect(c, 25, FLOOR - 19, 15, 1, 0x4a3426);
    rect(c, 36, FLOOR - 22, 1, 3, 0xefe6d2);
    px(c, 36, FLOOR - 23, PALETTE.candle);
    px(c, 36, FLOOR - 24, 0xfff3b0);
    glow(c, 36, FLOOR - 23, 12, PALETTE.candle, 0.45);
  },
  'post-room'(c, o) {
    rect(c, 0, 0, W, FLOOR, 0x8a5a34);
    for (let x = 0; x < W; x += 5) rect(c, x, 0, 1, FLOOR, 0x6a4a2e);
    floorboards(c, 0x6a4a2e, 0x553b25);
    rect(c, 24, 4, 15, 15, 0xe7dcc3);
    for (let j = 0; j < 3; j++) {
      for (let i = 0; i < 3; i++) {
        rect(c, 25 + i * 5, 5 + j * 5, 4, 4, 0x553b25);
        if (o.rand() < 0.7) rect(c, 25 + i * 5, 7 + j * 5, 4, 2, PALETTE.paper), px(c, 27 + i * 5, 7 + j * 5, PALETTE.tartan);
      }
    }
    // the parcel mountain grows with the count
    const stack = Math.max(4, Math.min(9, o.count ?? 5));
    const boxes = [[26, FLOOR - 3, 7, 3], [33, FLOOR - 3, 6, 3], [28, FLOOR - 6, 8, 3], [30, FLOOR - 8, 4, 2], [34, FLOOR - 6, 5, 3], [21, FLOOR - 3, 5, 3], [31, FLOOR - 10, 5, 2], [36, FLOOR - 9, 3, 3], [29, FLOOR - 12, 4, 2]];
    for (const [x, y, w, h] of boxes.slice(0, stack)) {
      rect(c, x, y, w, h, 0xb8915a);
      rect(c, x, y, w, 1, 0xd0aa70);
      rect(c, x + Math.floor(w / 2), y, 1, h, 0x6a4a2e);
    }
  },
  'morning-room'(c, o) {
    rect(c, 0, 0, W, FLOOR, 0xd9cfe0);
    for (let x = 1; x < W; x += 4) rect(c, x, 0, 1, FLOOR, 0xc6b8cf);
    floorboards(c, 0x7a5a3a, 0x5f4429);
    rect(c, 24, 3, 14, 14, PALETTE.paper);
    sky(c, 25, 4, 12, 12, o.time, o.rand);
    skyBody(c, o.time, 28, 7, 0.5);
    for (let x = 25; x < 37; x++) {
      const top = 12 + Math.round(2 * Math.sin(x / 2));
      for (let y = top; y < 16; y++) px(c, x, y, o.time === 'night' ? 0x2c3a2a : 0x7a9156);
    }
    rect(c, 31, 4, 1, 12, PALETTE.paper);
    rect(c, 25, 10, 12, 1, PALETTE.paper);
    for (const x0 of [22, 37]) {
      rect(c, x0, 2, 3, 17, PALETTE.tartan);
      for (let y = 2; y < 19; y += 3) rect(c, x0, y, 3, 1, 0x6e2a24);
      rect(c, x0 + 1, 2, 1, 17, 0x6e2a24);
    }
    portrait(c, 12, 4, o.rand);
    rect(c, 26, FLOOR - 6, 10, 1, 0x6a4a2e);
    rect(c, 27, FLOOR - 5, 1, 5, 0x6a4a2e);
    rect(c, 34, FLOOR - 5, 1, 5, 0x6a4a2e);
    // teapot and cup
    disc(c, 29, FLOOR - 8, 1.6, PALETTE.paper);
    px(c, 31, FLOOR - 9, PALETTE.paper), px(c, 27, FLOOR - 8, PALETTE.paper);
    px(c, 29, FLOOR - 10, PALETTE.heather);
    rect(c, 32, FLOOR - 8, 2, 2, PALETTE.paper);
    px(c, 32, FLOOR - 10, 0xd8d0c2), px(c, 33, FLOOR - 11, 0xd8d0c2);
  },
  fireside(c, o) {
    rect(c, 0, 0, W, FLOOR, PALETTE.peat);
    for (let x = 2; x < W; x += 6) rect(c, x, 0, 1, FLOOR, 0x33281f);
    floorboards(c, 0x4a3426, 0x3a281d);
    rect(c, 6, FLOOR, 30, H - FLOOR, PALETTE.tartan);
    for (let x = 6; x < 36; x += 4) rect(c, x, FLOOR, 1, H - FLOOR, 0x6e2a24);
    portrait(c, 28, 6, o.rand);
    rect(c, 24, FLOOR - 14, 15, 14, PALETTE.stone);
    rect(c, 22, FLOOR - 15, 18, 2, 0x9a958a);
    rect(c, 27, FLOOR - 10, 9, 10, 0x1d1a18);
    for (const [x, y, r, col] of [[31, FLOOR - 3, 3, 0xe07a2e], [30, FLOOR - 4, 2, PALETTE.candle], [33, FLOOR - 3, 2, 0xe07a2e], [31, FLOOR - 5, 1.3, 0xfff3b0]]) disc(c, x, y, r, col);
    // a decanter on the mantel
    rect(c, 24, FLOOR - 18, 2, 3, PALETTE.whisky), px(c, 24, FLOOR - 19, 0xc99a5a);
    glow(c, 31, FLOOR - 4, 22, 0xe07a2e, 0.3);
  },
  study(c, o) {
    rect(c, 0, 0, W, FLOOR, 0x2f3d33);
    rect(c, 22, 3, 17, 17, 0x4a3426);
    const spines = [0x9b3b33, 0x556b3a, 0xb07a3a, 0x2f3b55, 0x8e6c8a];
    for (let j = 0; j < 3; j++) for (let i = 0; i < 15; i++) if (o.rand() < 0.93) rect(c, 23 + i, 4 + j * 5, 1, 4, spines[(i * 3 + j) % spines.length]);
    clock(c, 10, 7, o.rand);
    floorboards(c, 0x3a281d, 0x2b1e15);
    rect(c, 16, FLOOR - 5, 22, 1, 0x6a4a2e);
    rect(c, 17, FLOOR - 4, 1, 4, 0x6a4a2e);
    rect(c, 36, FLOOR - 4, 1, 4, 0x6a4a2e);
    rect(c, 20, FLOOR - 10, 1, 5, 0x9a958a);
    rect(c, 18, FLOOR - 12, 5, 2, 0x2f6a40);
    rect(c, 31, FLOOR - 9, 3, 3, PALETTE.whisky);
    rect(c, 31, FLOOR - 10, 3, 1, 0xc99a5a);
    rect(c, 32, FLOOR - 12, 1, 2, 0xc99a5a);
    px(c, 32, FLOOR - 13, PALETTE.paper);
    glow(c, 20, FLOOR - 8, 14, PALETTE.candle, 0.4);
  },
  cellar(c, o) {
    rect(c, 0, 0, W, FLOOR, 0x3a3430);
    for (let y = 0; y < FLOOR; y += 3) {
      for (let x = (y / 3) % 2 ? 0 : 2; x < W; x += 5) rect(c, x, y, 4, 2, 0x4a423c);
    }
    floorboards(c, 0x2e2824, 0x241f1c);
    // casks on their sides, the end of each a ring
    for (const [x, y] of [[29, FLOOR - 5], [35, FLOOR - 5], [32, FLOOR - 11]]) {
      disc(c, x, y, 3.6, 0x7a4f2e);
      disc(c, x, y, 2.4, 0x9a6a3e);
      px(c, x, y, 0x3a2418);
      for (let a = 0; a < 8; a++) px(c, x + Math.round(Math.cos(a) * 3.6), y + Math.round(Math.sin(a) * 3.6), 0x5a5650);
    }
    // a rack of the good stuff
    rect(c, 3, 5, 14, 9, 0x2a2420);
    for (let j = 0; j < 3; j++) for (let i = 0; i < 4; i++) disc(c, 5 + i * 3, 7 + j * 3, 1, o.rand() < 0.2 ? 0x2a2420 : 0x2f6a40);
    rect(c, 22, 2, 1, 3, 0x6a6a6a);
    disc(c, 22, 6, 1.2, PALETTE.candle);
    glow(c, 22, 6, 16, PALETTE.candle, 0.4);
  },
  hallway(c, o) {
    wainscot(c, 0x7a3b36, 0x5a3424);
    for (let x = 0; x < W; x += 6) for (let y = 1; y < FLOOR - 11; y += 6) px(c, x + 3, y + ((x / 6) % 2) * 3, 0x9b4b44);
    floorboards(c, 0x8a6a42, 0x6e5434);
    for (let x = 0; x < W; x += 4) for (let y = FLOOR; y < H; y++) if ((x / 4 + y) % 2 === 0) px(c, x + 1, y, 0xe7dcc3);
    // a grandfather clock that has seen many deadlines
    rect(c, 30, FLOOR - 28, 7, 28, 0x5a3424);
    rect(c, 29, FLOOR - 29, 9, 2, 0x4a2a1c);
    disc(c, 33.5, FLOOR - 23, 2.4, PALETTE.paper);
    const a = o.rand() * Math.PI * 2;
    line(c, 33.5, FLOOR - 23, 33.5 + Math.cos(a) * 2, FLOOR - 23 + Math.sin(a) * 2, PALETTE.ink);
    line(c, 33.5, FLOOR - 23, 33.5, FLOOR - 25, PALETTE.ink);
    rect(c, 32, FLOOR - 18, 3, 12, 0x2a1810);
    line(c, 33.5, FLOOR - 18, 33.5 + (o.rand() < 0.5 ? -1 : 1), FLOOR - 9, 0xd4a640);
    disc(c, 33.5 + (o.rand() < 0.5 ? -1 : 1), FLOOR - 8, 1.2, 0xd4a640);
    // umbrella stand, with the one umbrella nobody claims
    rect(c, 23, FLOOR - 5, 4, 5, 0x2f3b55);
    line(c, 24, FLOOR - 5, 23, FLOOR - 11, PALETTE.ink);
    px(c, 22, FLOOR - 12, PALETTE.ink), px(c, 22, FLOOR - 11, PALETTE.ink);
    portrait(c, 14, 6, o.rand);
  },
};

export const SCENE_IDS = Object.keys(SCENES);

// ---- characters -----------------------------------------------------------

// A character is painted onto its own small canvas with a margin for arms and
// props, then stamped onto the panel, mirrored when it faces left.
const MARGIN_X = 7;
const MARGIN_Y = 9;

function charCanvas(sprite) {
  const w = sprite.rows[0].length + MARGIN_X * 2;
  const h = sprite.rows.length + MARGIN_Y;
  const pix = new Int32Array(w * h).fill(-1);
  const set = (x, y, color) => {
    x = Math.round(x);
    y = Math.round(y);
    if (x >= 0 && x < w && y >= 0 && y < h) pix[y * w + x] = color;
  };
  return { w, h, pix, set, ox: MARGIN_X, oy: MARGIN_Y };
}

// Arm poses for the arm on the character's left of the panel (index 0) and
// right (index 1), as [elbow, hand] offsets from the shoulder pixel. The left
// arm is the right arm mirrored, so only the right is written out.
const ARM = {
  down: [[0, 3], [0, 6]],
  hold: [[0, 3], [1, 5]],
  point: [[2, 0], [5, -2]],
  wave: [[2, -1], [3, -5]],
  tray: [[0, 3], [3, 4]],
  lift: [[1, 3], [1, -1]],
  shrug: [[2, 2], [4, -1]],
  cheer: [[1, -3], [2, -7]],
  magnify: [[2, 2], [3, -1]],
};

const POSE_ARMS = {
  stand: ['down', 'hold'],
  point: ['down', 'point'],
  wave: ['down', 'wave'],
  tray: ['down', 'tray'],
  dram: ['down', 'lift'],
  teacup: ['down', 'lift'],
  facepalm: ['down', 'face'],
  shrug: ['shrug', 'shrug'],
  cheer: ['cheer', 'cheer'],
  magnify: ['down', 'magnify'],
};

function drawArm(cc, sprite, side, kind) {
  const sleeve = SPRITE_COLORS[sprite.sleeve];
  const skin = SPRITE_COLORS.S;
  const width = sprite.rows[0].length;
  const sy = cc.oy + sprite.shoulder;
  // Shoulders sit just outside the 7-pixel torso.
  const sx = cc.ox + (side === 1 ? width - 4 : 3);
  const dir = side === 1 ? 1 : -1;
  let elbow;
  let hand;
  if (kind === 'face') {
    const [[ex, ey]] = sprite.eyes;
    elbow = [sx + 1, sy + 4];
    hand = [cc.ox + ex + 1, cc.oy + ey];
  } else {
    const [[e0, e1], [h0, h1]] = ARM[kind];
    elbow = [sx + dir * e0, sy + e1];
    hand = [sx + dir * h0, sy + h1];
  }
  const thick = (x, y) => {
    cc.set(x, y, sleeve);
    cc.set(x + dir, y, sleeve);
  };
  for (const [[ax, ay], [bx, by]] of [[[sx, sy], elbow], [elbow, hand]]) {
    const n = Math.max(Math.abs(bx - ax), Math.abs(by - ay), 1);
    for (let i = 0; i <= n; i++) thick(ax + ((bx - ax) * i) / n, ay + ((by - ay) * i) / n);
  }
  if (kind === 'face') {
    for (let i = -2; i <= 1; i++) cc.set(hand[0] + i, hand[1], skin), cc.set(hand[0] + i, hand[1] + 1, skin);
  } else {
    cc.set(hand[0], hand[1], skin);
    cc.set(hand[0] + dir, hand[1], skin);
    if (kind === 'point') cc.set(hand[0] + 2 * dir, hand[1] - 1, skin);
    if (kind === 'wave') cc.set(hand[0] + dir, hand[1] - 1, skin), cc.set(hand[0], hand[1] - 1, skin);
  }
  return { hand, dir };
}

function drawItem(cc, item, hand, dir) {
  const [hx, hy] = hand;
  const set = cc.set;
  if (item === 'spray') {
    for (let y = 0; y < 4; y++) set(hx + dir, hy - 1 + y, 0x3f7a3a), set(hx + 2 * dir, hy - 1 + y, 0x3f7a3a);
    set(hx + dir, hy - 2, 0xc0392b), set(hx + 2 * dir, hy - 2, PALETTE.ink);
    set(hx + 3 * dir, hy - 3, 0xd8dce0);
  } else if (item === 'spoon') {
    for (let y = 1; y < 6; y++) set(hx + dir, hy - y, 0x9a6a3e);
    set(hx + dir, hy - 6, 0x9a6a3e), set(hx + 2 * dir, hy - 6, 0x9a6a3e), set(hx + dir, hy - 7, 0x9a6a3e);
  } else if (item === 'letter') {
    for (let x = 0; x < 4; x++) for (let y = 0; y < 3; y++) set(hx + dir * (1 + x), hy - 2 + y, PALETTE.paper);
    set(hx + dir * 2, hy - 1, PALETTE.tartan);
  } else if (item === 'ledger') {
    for (let x = 0; x < 3; x++) for (let y = 0; y < 5; y++) set(hx + dir * (1 + x), hy - 3 + y, 0x2f4a32);
    for (let y = 0; y < 5; y++) set(hx + dir * 3, hy - 3 + y, 0xe7dcc3);
  } else if (item === 'tray') {
    for (let x = -1; x < 7; x++) set(hx + dir * x, hy - 1, 0xc9c6be);
    for (let x = 1; x < 4; x++) for (let y = 2; y < 4; y++) set(hx + dir * x, hy - y, PALETTE.paper);
    set(hx + dir * 4, hy - 3, PALETTE.paper), set(hx + dir * 2, hy - 4, PALETTE.heather);
    set(hx + dir * 5, hy - 2, PALETTE.paper), set(hx + dir * 6, hy - 2, PALETTE.paper);
  } else if (item === 'dram') {
    for (let y = 1; y < 4; y++) set(hx + dir, hy - y, y === 1 ? 0xc7d0d6 : PALETTE.whisky);
    set(hx + dir, hy - 4, 0xe7eef2);
  } else if (item === 'teacup') {
    set(hx + dir, hy - 1, PALETTE.paper), set(hx + 2 * dir, hy - 1, PALETTE.paper), set(hx + 3 * dir, hy - 1, PALETTE.paper);
    set(hx + 2 * dir, hy - 2, PALETTE.paper), set(hx + 3 * dir, hy - 2, PALETTE.paper);
    set(hx + 2 * dir, hy - 4, 0xd8d0c2), set(hx + 3 * dir, hy - 5, 0xd8d0c2);
  } else if (item === 'magnify') {
    const cx = hx + dir * 3;
    const cy = hy - 3;
    for (let a = 0; a < 12; a++) set(cx + Math.round(Math.cos((a / 12) * Math.PI * 2) * 2), cy + Math.round(Math.sin((a / 12) * Math.PI * 2) * 2), 0xd4a640);
    set(cx, cy, 0xcfe6f2), set(cx + 1, cy, 0xcfe6f2), set(cx, cy - 1, 0xffffff);
    set(hx + dir, hy - 1, 0x6a4a2e);
  }
}

function drawFace(cc, sprite, who, mood) {
  const set = (x, y, color) => cc.set(cc.ox + x, cc.oy + y, color);
  const ink = PALETTE.ink;
  const lid = SPRITE_COLORS.s;
  const [[ax, ay], [bx, by]] = sprite.eyes;
  const eyeColor = sprite.eyeColor ?? ink;

  // Eyes.
  for (const [x, y, side] of [[ax, ay, 0], [bx, by, 1]]) {
    if (mood === 'pleased' || mood === 'triumphant') set(x - 1, y, ink), set(x, y - 1, ink), set(x + 1, y, ink);
    else if (mood === 'calm' || mood === 'sleepy') set(x - 1, y, mood === 'sleepy' ? ink : lid), set(x, y, ink), set(x + 1, y, mood === 'sleepy' ? ink : lid);
    else if (mood === 'alarmed') set(x, y - 1, 0xffffff), set(x, y, eyeColor), set(x - 1, y, 0xffffff), set(x - 1, y - 1, 0xffffff);
    else if (mood === 'exasperated') set(x, y, 0xffffff), set(x, y - 1, eyeColor), set(x - 1, y, lid), set(x + 1, y, lid);
    else if (mood === 'smug') set(x, y, eyeColor), set(x - 1, y - 1, lid), set(x, y - 1, lid), set(x + 1, y - 1, lid);
    else if (mood === 'observant' && side === 0 && who !== 'reginald') set(x, y, eyeColor), set(x + 1, y, lid);
    else set(x, y, eyeColor);
  }

  // Brows, a row above the eyes.
  if (sprite.brow != null) {
    const b = sprite.brow;
    const brow = (x, y, kind, side) => {
      const outer = side === 0 ? x - 1 : x + 1;
      if (kind === 'worried') set(outer, y, b), set(x, y - 1, b);
      else if (kind === 'cross') set(outer, y - 1, b), set(x, y, b);
      else if (kind === 'high') set(outer, y - 1, b), set(x, y - 1, b);
      else set(outer, y, b), set(x, y, b);
    };
    const kinds = {
      worried: ['worried', 'worried'],
      alarmed: ['high', 'high'],
      exasperated: ['cross', 'cross'],
      smug: ['flat', 'high'],
      observant: ['flat', 'high'],
      triumphant: ['high', 'high'],
    }[mood] ?? ['flat', 'flat'];
    brow(ax, ay - 1, kinds[0], 0);
    brow(bx, by - 1, kinds[1], 1);
  }

  // Mouth.
  if (sprite.mouth) {
    const [mx, my] = sprite.mouth;
    const m = (dx, dy, color = LIP) => set(mx + dx, my + dy, color);
    if (mood === 'pleased') m(-1, 0), m(0, 0, 0xffffff), m(1, 0), m(-2, -1), m(2, -1);
    else if (mood === 'triumphant') m(-1, 0), m(0, 0, 0x3a1a18), m(1, 0), m(0, 1, 0xd05050), m(-2, -1), m(2, -1);
    else if (mood === 'calm') m(-1, 0), m(0, 0), m(1, 0);
    else if (mood === 'worried') m(-1, 0), m(1, 0), m(0, -1 + (who === 'reginald' ? 1 : 0), who === 'reginald' ? LIP : SPRITE_COLORS.S);
    else if (mood === 'alarmed') m(0, 0, 0x3a1a18), m(0, 1, 0x3a1a18);
    else if (mood === 'smug') m(0, 0), m(1, 0), m(2, -1);
    else if (mood === 'exasperated') m(-1, 0), m(0, 0), m(1, 0), m(2, 0);
    else if (mood === 'sleepy') m(0, 0, 0x3a1a18);
    else m(0, 0), m(1, 0);
  }

  if (mood === 'pleased' || mood === 'triumphant') set(ax - 2, ay + 1, BLUSH), set(bx + 2, by + 1, BLUSH);
  if (mood === 'worried' && who !== 'cat') set(bx + 2, by + 1, TEAR);
  // Reginald, observing, raises a monocle.
  if (who === 'reginald' && mood === 'observant') {
    for (const [dx, dy] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]) set(bx + dx, by + dy, 0xd4a640);
    set(bx, by + 2, 0xd4a640), set(bx + 1, by + 3, 0xd4a640), set(bx + 1, by + 4, 0xd4a640);
  }
}

function paintCharacter(member, sprite) {
  const cc = charCanvas(sprite);
  sprite.rows.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) {
      const color = SPRITE_COLORS[row[i]];
      if (color !== undefined) cc.set(cc.ox + i, cc.oy + j, color);
    }
  });
  const mood = member.mood ?? 'neutral';
  const pose = member.pose ?? 'stand';
  drawFace(cc, sprite, member.who, mood);
  if (sprite.shoulder != null) {
    const [left, right] = POSE_ARMS[pose];
    drawArm(cc, sprite, 0, left);
    const { hand, dir } = drawArm(cc, sprite, 1, right);
    const item = pose === 'stand' ? sprite.item : { tray: 'tray', dram: 'dram', teacup: 'teacup', magnify: 'magnify' }[pose];
    if (item) drawItem(cc, item, hand, dir);
  }
  return cc;
}

function stamp(c, cc, x, y, flip) {
  for (let j = 0; j < cc.h; j++) {
    for (let i = 0; i < cc.w; i++) {
      const color = cc.pix[j * cc.w + i];
      if (color < 0) continue;
      const tx = x - cc.ox + (flip ? cc.w - 1 - i : i);
      const ty = y - cc.oy + j;
      if (tx >= 0 && tx < W && ty >= 0 && ty < H) c[ty * W + tx] = color;
    }
  }
}

// Marks around a head, drawn on the side away from the balloon tail.
function drawFx(c, fx, p) {
  const { head, top, left, right } = p;
  const ink = PALETTE.ink;
  if (fx === 'sweat') {
    px(c, right + 1, top + 3, TEAR), px(c, right + 1, top + 4, TEAR), px(c, right + 2, top + 4, TEAR), px(c, right + 1, top + 5, 0xd6ecf6);
    px(c, left - 1, top + 5, TEAR), px(c, left - 1, top + 6, TEAR);
  } else if (fx === 'sparkle') {
    for (const [x, y] of [[left - 1, top + 1], [right + 1, top + 4], [right - 1, top - 2]]) {
      px(c, x, y, 0xfff3b0), px(c, x - 1, y, 0xf2c26b), px(c, x + 1, y, 0xf2c26b), px(c, x, y - 1, 0xf2c26b), px(c, x, y + 1, 0xf2c26b);
    }
  } else if (fx === 'exclaim') {
    rect(c, right + 1, top - 2, 2, 4, 0xc0392b), rect(c, right + 1, top + 3, 2, 1, 0xc0392b);
  } else if (fx === 'question') {
    const q = ['.##.', '#..#', '...#', '..#.', '..#.', '....', '..#.'];
    q.forEach((row, j) => [...row].forEach((ch, i) => ch === '#' && px(c, right + i - 1, top - 3 + j, 0x2f6aa0)));
  } else if (fx === 'zzz') {
    for (const [x, y, s] of [[right, top + 1, 2], [right + 2, top - 3, 3]]) {
      for (let i = 0; i < s; i++) px(c, x + i, y, ink), px(c, x + i, y + s - 1, ink), px(c, x + s - 1 - i, y + i, ink);
    }
  } else if (fx === 'steam') {
    for (const [x, d] of [[left + 2, -1], [right - 2, 1]]) {
      disc(c, x + d, top - 1, 1.3, 0xe6e2da), disc(c, x + 2 * d, top - 3, 1.6, 0xe6e2da), disc(c, x + 2 * d, top - 6, 1.2, 0xf2efe8);
    }
  } else if (fx === 'hearts') {
    for (const [x, y] of [[right, top], [right + 2, top - 4]]) {
      px(c, x, y, 0xd05050), px(c, x + 2, y, 0xd05050), rect(c, x, y + 1, 3, 1, 0xd05050), px(c, x + 1, y + 2, 0xd05050);
    }
  } else if (fx === 'notes') {
    for (const [x, y] of [[right, top + 1], [right + 3, top - 3]]) {
      px(c, x, y + 2, ink), px(c, x + 1, y + 2, ink), rect(c, x + 1, y - 1, 1, 3, ink), px(c, x + 2, y - 1, ink);
    }
  } else if (fx === 'gloom') {
    const cx = head;
    const cy = Math.max(2, top - 5);
    disc(c, cx - 2, cy, 2, 0x6b7280), disc(c, cx + 1, cy - 1, 2.4, 0x6b7280), disc(c, cx + 3, cy, 1.8, 0x6b7280);
    for (const dx of [-2, 0, 2]) px(c, cx + dx, cy + 3, TEAR), px(c, cx + dx - 1, cy + 5, TEAR);
  }
}

// ---- the cat, uninvited ---------------------------------------------------

// What Haggis may be found doing. He is in every strip exactly once: where
// the script casts him, that is his appearance; otherwise he turns up in one
// panel that has room, busy with one of these, and the date picks which.
export const CAT_ACTS = ['sit', 'sleep', 'stalk', 'groom', 'stretch', 'loaf', 'box', 'yawn', 'walk'];
// The three cats the shape painters know, for each thing he does.
export const CAT_SHAPES = { sit: 'sitting', groom: 'sitting', box: 'sitting', yawn: 'sitting', sleep: 'sleeping', loaf: 'sleeping', stalk: 'stalking', stretch: 'stalking', walk: 'stalking', alarmed: 'stalking' };

// Where the cat wanders in on his own, and what he does there: { panel, act },
// with panel -1 when the script casts him or no panel has room (a close-up
// holds one figure). Both renderers ask here, so they agree.
export function catCameo(spec) {
  const panels = Array.isArray(spec?.panels) ? spec.panels.slice(0, 3) : [];
  if (panels.some(p => Array.isArray(p?.cast) && p.cast.some(m => m?.who === 'cat'))) return { panel: -1 };
  const room = panels.map((_, i) => i).filter(i => panels[i]?.shot !== 'close' && panels[i]?.shot !== 'dramatic');
  if (!room.length) return { panel: -1 };
  const r = rng(hashString(`${toPlain(spec?.date)}|${toPlain(spec?.title)}`));
  return { panel: room[Math.floor(r() * room.length)], act: CAT_ACTS[Math.floor(r() * CAT_ACTS.length)] };
}

function cameoCat(c, act) {
  const action = CAT_SHAPES[act] ?? 'sitting';
  const F = SPRITE_COLORS.F;
  const f = SPRITE_COLORS.f;
  const x = 31;
  const y = FLOOR + 3;
  if (action === 'sleeping') {
    rect(c, x, y - 2, 7, 3, F);
    rect(c, x + 1, y - 3, 5, 1, F);
    px(c, x + 1, y - 2, f), px(c, x + 3, y - 2, f), px(c, x + 5, y - 2, f);
    px(c, x, y - 4, F), px(c, x + 2, y - 4, F);
    px(c, x + 1, y - 2, PALETTE.ink);
    rect(c, x + 6, y, 3, 1, F);
    px(c, x + 3, y - 6, PALETTE.ink), px(c, x + 4, y - 6, PALETTE.ink), px(c, x + 4, y - 7, PALETTE.ink), px(c, x + 3, y - 8, PALETTE.ink), px(c, x + 4, y - 8, PALETTE.ink);
  } else if (action === 'sitting') {
    const sx = 33;
    const sy = y;
    rect(c, sx, sy - 4, 4, 4, F);
    rect(c, sx, sy - 7, 4, 3, F);
    px(c, sx, sy - 8, F), px(c, sx + 3, sy - 8, F);
    px(c, sx + 1, sy - 6, SPRITE_COLORS.E), px(c, sx + 3, sy - 6, SPRITE_COLORS.E);
    rect(c, sx + 4, sy - 1, 2, 1, F), px(c, sx + 5, sy - 2, F), px(c, sx + 5, sy - 3, f);
  } else {
    rect(c, x, y - 2, 7, 2, F);
    rect(c, x - 2, y - 3, 3, 3, F);
    px(c, x - 2, y - 4, F), px(c, x, y - 4, F);
    px(c, x - 2, y - 2, SPRITE_COLORS.E);
    px(c, x + 2, y - 2, f), px(c, x + 4, y - 2, f);
    line(c, x + 7, y - 2, x + 8, y - 6, F);
    px(c, x, y, F), px(c, x + 5, y, F);
  }
}

// ---- lettering ------------------------------------------------------------

// Characters the cells can carry: printable ASCII after folding the
// typographic marks a model reaches for. Anything else is dropped.
export function toPlain(text) {
  return String(text ?? '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/[·•]/g, '*')
    .replace(/\s+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
}

export function wrap(text, width) {
  const out = [];
  let line = '';
  for (let word of toPlain(text).split(' ').filter(Boolean)) {
    while (word.length > width) {
      if (line) out.push(line), (line = '');
      out.push(word.slice(0, width));
      word = word.slice(width);
    }
    if (!line) line = word;
    else if (line.length + 1 + word.length <= width) line += ' ' + word;
    else out.push(line), (line = word);
  }
  if (line) out.push(line);
  return out;
}

// ---- balloons -------------------------------------------------------------

const MAX_BALLOON = 30;

// A balloon is built as a pixel mask (body plus tail), then painted as a drop
// shadow, an outline traced around the mask, and the fill. Every style keeps
// the text rectangle inside the fill, so lettering never sits on the outline.
function balloonMask(b) {
  const mask = new Uint8Array(W * H);
  const on = (x, y) => {
    x = Math.round(x);
    y = Math.round(y);
    if (x >= 0 && x < W && y >= 0 && y < H) mask[y * W + x] = 1;
  };
  const x0 = b.c0 - 1;
  const x1 = b.c1 + 1;
  const y0 = b.r0 * 2 - 1;
  const y1 = b.r1 * 2 + 2;
  const round = b.style === 'think' ? 2 : 1;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = Math.min(x - x0, x1 - x);
      const dy = Math.min(y - y0, y1 - y);
      if (dx + dy >= round) on(x, y);
    }
  }
  if (b.style === 'think') {
    for (let x = x0 + 2; x <= x1 - 2; x += 4) on(x, y0 - 1), on(x + 1, y0 - 1), on(x, y1 + 1), on(x + 1, y1 + 1);
    for (let y = y0 + 2; y <= y1 - 2; y += 3) on(x0 - 1, y), on(x1 + 1, y);
  }
  if (b.style === 'shout') {
    // spikes: a three-pixel base and a point, every five pixels round the edge
    for (let x = x0 + 2; x <= x1 - 2; x += 5) {
      on(x - 1, y0 - 1), on(x, y0 - 1), on(x + 1, y0 - 1), on(x, y0 - 2);
      on(x - 1, y1 + 1), on(x, y1 + 1), on(x + 1, y1 + 1), on(x, y1 + 2);
    }
    for (let y = y0 + 2; y <= y1 - 1; y += 4) {
      on(x0 - 1, y - 1), on(x0 - 1, y), on(x0 - 1, y + 1), on(x0 - 2, y);
      on(x1 + 1, y - 1), on(x1 + 1, y), on(x1 + 1, y + 1), on(x1 + 2, y);
    }
    on(x0 - 1, y0 - 1), on(x0 - 2, y0 - 2), on(x1 + 1, y0 - 1), on(x1 + 2, y0 - 2);
  }
  const tx = b.tx;
  const end = b.who.top - 2;
  const bubbles = [];
  if (b.style === 'think') {
    // a trail of shrinking puffs instead of a tail
    const span = end - (y1 + 2);
    if (span >= 2) bubbles.push([tx, y1 + 3, 1]);
    if (span >= 5) bubbles.push([tx, Math.round((y1 + 3 + end) / 2) + 1, 0]);
  } else {
    for (let y = y1 + 1; y <= end; y++) {
      const k = y - y1 - 1;
      on(tx, y);
      if (k < 2 && end - y >= 1) on(tx + 1, y);
    }
  }
  return { mask, bubbles };
}

function paintBalloon(c, b) {
  const { mask, bubbles } = balloonMask(b);
  const inMask = (x, y) => x >= 0 && x < W && y >= 0 && y < H && mask[y * W + x] === 1;
  const fill = b.style === 'shout' ? PALETTE.shout : PALETTE.paper;
  const edge = b.style === 'shout' ? 0xb0392b : PALETTE.ink;
  // shadow
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inMask(x - 1, y - 1) && !inMask(x, y)) shade(c, x, y, 0.35);
  // outline
  let n = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (inMask(x, y)) continue;
      if (inMask(x - 1, y) || inMask(x + 1, y) || inMask(x, y - 1) || inMask(x, y + 1)) {
        n++;
        if (b.style === 'whisper' && n % 2 === 0) continue;
        px(c, x, y, edge);
      }
    }
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inMask(x, y)) px(c, x, y, fill);
  for (const [x, y, r] of bubbles) {
    if (r === 0) {
      px(c, x, y, fill);
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) px(c, x + dx, y + dy, edge);
    } else {
      rect(c, x - 1, y - 1, 3, 2, edge);
      rect(c, x, y - 1, 1, 2, fill), rect(c, x - 1, y, 3, 1, fill);
      px(c, x - 2, y, edge), px(c, x + 2, y, edge), rect(c, x - 1, y + 1, 3, 1, edge);
    }
  }
  return { fill, ink: b.style === 'whisper' ? 0x6e6a62 : b.style === 'shout' ? 0x8a1f17 : PALETTE.ink };
}

// A sound effect: a jagged yellow burst with red lettering.
function paintSfx(c, s) {
  const x0 = s.col - 2;
  const x1 = s.col + s.text.length + 1;
  const y0 = s.row * 2 - 2;
  const y1 = s.row * 2 + 3;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) px(c, x, y, 0xf6c445);
  for (let x = x0; x <= x1; x += 2) px(c, x, y0 - 1, 0xf6c445), px(c, x + 1, y1 + 1, 0xf6c445);
  for (let y = y0 + 1; y <= y1; y += 2) px(c, x0 - 1, y, 0xf6c445), px(c, x1 + 1, y - 1, 0xf6c445);
  for (let x = x0 - 1; x <= x1 + 1; x++) {
    for (const y of [y0 - 2, y1 + 2]) if (get(c, x, y + (y < y0 ? 1 : -1)) === 0xf6c445) px(c, x, y, 0xb0392b);
  }
  for (let y = y0 - 1; y <= y1 + 1; y++) {
    for (const x of [x0 - 2, x1 + 2]) if (get(c, x + (x < x0 ? 1 : -1), y) === 0xf6c445) px(c, x, y, 0xb0392b);
  }
}

// ---- panel ----------------------------------------------------------------

// The cast left to right: whoever speaks first stands on the left, as a comic
// is read, so a reply is never squeezed beside the first speaker's tail.
function speakingOrder(panel) {
  const cast = Array.isArray(panel?.cast) ? panel.cast : [];
  const says = Array.isArray(panel?.say) ? panel.say : [];
  const first = (m) => {
    const i = says.findIndex(s => s?.who === m?.who);
    return i === -1 ? says.length : i;
  };
  return cast.map((m, i) => [m, i]).sort((a, b) => first(a[0]) - first(b[0]) || a[1] - b[1]).map(([m]) => m);
}

function enumProblem(label, what, value, allowed) {
  return value === undefined || allowed.includes(value) ? null : `${label} ${what} "${value}" is unknown (use one of ${allowed.join(', ')})`;
}

// Speed lines radiating from a point, at full resolution, in two colours.
function radialBurst(c, cx, cy, a, b) {
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const t = Math.atan2(y - cy, x - cx);
      const k = Math.floor(((t + Math.PI) / (Math.PI * 2)) * 28);
      c[y * W + x] = k % 2 === 0 ? a : mix(b, a, Math.min(0.5, Math.hypot(x - cx, y - cy) / 80));
    }
  }
}

// A close shot is the wide shot with its one cast member centred, cropped to
// head and shoulders and doubled. The figure comes in on its own layer, so
// the background can be softened (close) or replaced by speed lines
// (dramatic) at full resolution rather than as doubled pixels.
function closeUp(c, layer, p, shot) {
  const x0 = p.head - 10;
  const y0 = p.top - 11;
  const src = c.slice();
  const at = (arr, x, y) => arr[Math.max(0, Math.min(H - 1, y0 + (y >> 1))) * W + Math.max(0, Math.min(W - 1, x0 + (x >> 1)))];
  if (shot === 'dramatic') radialBurst(c, 20, 30, 0xfff1d0, 0xd9813a);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const fg = at(layer, x, y);
      if (fg >= 0) c[y * W + x] = fg;
      else if (shot !== 'dramatic') c[y * W + x] = mix(at(src, x, y), 0x8a8579, 0.25);
    }
  }
  return { ...p, head: 20, top: 22, left: 20 - 12, right: 20 + 12 };
}

// panel: { scene, caption?, count?, shot?, time?, sfx?,
//          cast: [{ who, mood?, pose?, fx? }], say: [{ who, text, style? }] }
// opts: { time, seed, cameo } from the strip.
// Returns { cells: Uint32Array(cols*rows*3), cols, rows, problems }.
export function paintPanel(panel, label = 'panel', opts = {}) {
  const problems = [];
  const c = canvas();
  const painter = SCENES[panel?.scene];
  if (!painter) problems.push(`${label}: unknown scene "${panel?.scene}" (use one of ${SCENE_IDS.join(', ')})`);
  for (const pr of [enumProblem(`${label}:`, 'time', panel?.time, TIMES), enumProblem(`${label}:`, 'shot', panel?.shot, SHOTS)]) if (pr) problems.push(pr);
  const time = TIMES.includes(panel?.time) ? panel.time : TIMES.includes(opts.time) ? opts.time : 'day';
  const shot = SHOTS.includes(panel?.shot) ? panel.shot : 'wide';
  const rand = rng(hashString(`${opts.seed ?? ''}|${label}|${panel?.scene}`));
  (painter ?? SCENES.fireside)(c, { count: Number(panel?.count) || undefined, time, rand, burning: true });

  const cast = speakingOrder(panel);
  if (cast.length < 1 || cast.length > 2) problems.push(`${label}: cast must have 1 or 2 members`);
  if (shot !== 'wide' && cast.length > 1) problems.push(`${label}: a ${shot} shot holds one cast member; drop one or use a wide shot`);
  const placed = [];
  const two = cast.length === 2;
  // In a close shot the figure is stamped on its own layer (-1 is empty).
  const layer = new Int32Array(W * H).fill(-1);
  cast.slice(0, 2).forEach((member, i) => {
    const sprite = SPRITES[member?.who];
    if (!sprite) {
      problems.push(`${label}: unknown cast member "${member?.who}" (use one of ${CAST_IDS.join(', ')})`);
      return;
    }
    for (const [what, v, allowed] of [['mood', member.mood, MOODS], ['pose', member.pose, POSES], ['fx', member.fx, FX]]) {
      const pr = enumProblem(`${label}: ${member.who}'s`, what, v, allowed);
      if (pr) problems.push(pr);
    }
    const clean = {
      who: member.who,
      mood: MOODS.includes(member.mood) ? member.mood : 'neutral',
      pose: POSES.includes(member.pose) ? member.pose : 'stand',
      fx: FX.includes(member.fx) ? member.fx : undefined,
    };
    const width = sprite.rows[0].length;
    const x = shot === 'wide' ? (two ? (i === 0 ? 2 : 22) : 4) : 13;
    const y = H - 2 - sprite.rows.length;
    for (let k = 1; k < width - 1; k++) shade(c, x + k, H - 2, 0.35);
    // The second of two faces the first; a lone figure faces into the room.
    const flip = two && i === 1;
    stamp(shot === 'wide' ? c : layer, paintCharacter(clean, sprite), x, y, flip);
    const p = { who: member.who, head: x + Math.floor(width / 2), top: y, left: x, right: x + width - 1, fx: clean.fx };
    if (clean.fx && shot === 'wide') drawFx(c, clean.fx, p);
    placed.push(p);
  });

  // Pests swarm the foreground, in front of everyone.
  if (panel?.scene === 'garden-pests' && shot === 'wide') {
    const n = Math.max(1, Math.min(6, Number(panel?.count) || 3));
    const spots = [[34, FLOOR + 2], [9, FLOOR + 3], [27, FLOOR + 1], [17, FLOOR + 3], [37, FLOOR - 9], [3, FLOOR + 2]];
    for (let i = 0; i < n; i++) pest(c, ...spots[i]);
    for (let i = 0; i < Math.min(3, n); i++) gnat(c, 30 + Math.floor(rand() * 8), FLOOR - 16 + Math.floor(rand() * 8));
  }
  if (opts.cameo && shot === 'wide' && !placed.some(p => p.who === 'cat')) cameoCat(c, opts.cameo);

  let cells = placed;
  if (shot !== 'wide' && placed.length === 1) {
    cells = [closeUp(c, layer, placed[0], shot)];
    // Marks are drawn after the cut, at their own size, beside the big head.
    if (cells[0].fx) drawFx(c, cells[0].fx, { ...cells[0], top: cells[0].top + 6, left: cells[0].left - 2, right: cells[0].right + 1 });
  }
  tint(c, time);

  const text = [];
  let row = 1;
  const castTop = Math.min(FLOOR, ...cells.map(p => p.top));
  const captionLines = panel?.caption ? wrap(panel.caption, W - 8) : [];
  const captionBottom = (row + captionLines.length) * 2 + 1;
  if (captionLines.length && captionBottom >= castTop - 1) {
    problems.push(`${label}: the caption is ${Math.ceil((captionBottom - castTop + 2) / 2)} row(s) too tall for the panel; shorten it`);
  } else if (captionLines.length) {
    const lines = captionLines;
    const width = Math.max(...lines.map(l => l.length));
    const c0 = 3;
    const y0 = row * 2 - 1;
    const y1 = (row + lines.length) * 2;
    for (let x = c0; x <= c0 + width + 2; x++) shade(c, x, y1 + 2);
    for (let y = y0 + 1; y <= y1 + 1; y++) shade(c, c0 + width + 2, y);
    rect(c, c0 - 2, y0 - 1, width + 4, y1 - y0 + 3, 0x6a4a2e);
    rect(c, c0 - 1, y0, width + 2, y1 - y0 + 1, PALETTE.caption);
    lines.forEach((l, i) => text.push({ row: row + i, col: c0, text: l, bg: PALETTE.caption, fg: PALETTE.ink }));
    row += lines.length + 2;
  }

  // Horizontal pass in reading order: a later balloon sits lower, so it must
  // keep clear of every earlier balloon's tail.
  const blocked = new Set();
  const balloons = [];
  const spoken = new Set();
  for (const say of Array.isArray(panel?.say) ? panel.say : []) {
    const who = cells.find(p => p.who === say?.who);
    if (!who) {
      problems.push(`${label}: "${say?.who}" speaks but is not in the cast`);
      continue;
    }
    if (spoken.has(who.who)) {
      problems.push(`${label}: ${who.who} already has a balloon; each speaker gets one per panel, so join their words`);
      continue;
    }
    spoken.add(who.who);
    const stylePr = enumProblem(`${label}:`, 'balloon style', say.style, BALLOON_STYLES);
    if (stylePr) problems.push(stylePr);
    if (blocked.has(who.head)) {
      problems.push(`${label}: no room for ${say.who}'s balloon beside an earlier tail`);
      continue;
    }
    let lo = who.head;
    let hi = who.head;
    while (lo - 1 >= 3 && !blocked.has(lo - 1)) lo--;
    while (hi + 1 <= W - 5 && !blocked.has(hi + 1)) hi++;
    const lines = wrap(say.text, Math.min(MAX_BALLOON, hi - lo + 1));
    if (!lines.length) continue;
    const width = Math.max(...lines.map(l => l.length));
    const c0 = Math.max(lo, Math.min(who.head - Math.floor(width / 2), hi - width + 1));
    const c1 = c0 + width - 1;
    const tx = Math.max(c0, Math.min(who.head, c1 - 1));
    const under = cells.filter(p => p.right >= c0 - 2 && p.left <= c1 + 3);
    const clearance = Math.min(...under.map(p => p.top), FLOOR);
    balloons.push({ who, lines, c0, c1, tx, style: BALLOON_STYLES.includes(say.style) ? say.style : 'say', maxR1: Math.floor((clearance - 8) / 2) });
    for (let b = tx - 4; b <= tx + 4; b++) blocked.add(b);
  }

  // Vertical pass from the heads upward, so tails stay short and the first
  // balloon read is the highest.
  let below = Infinity;
  for (let k = balloons.length - 1; k >= 0; k--) {
    const b = balloons[k];
    b.r1 = Math.min(b.maxR1, below - 2);
    b.r0 = b.r1 - b.lines.length + 1;
    below = b.r0;
  }
  const first = balloons[0];
  const fits = !(first && first.r0 < row);
  if (!fits) problems.push(`${label}: the words are ${row - first.r0} row(s) too tall for the panel; shorten them`);

  // The sound effect takes the first free spot that clears every balloon.
  const sfxText = panel?.sfx ? toPlain(panel.sfx).toUpperCase() : '';
  let sfx = null;
  if (sfxText.length > MAX_SFX) problems.push(`${label}: the sfx is ${sfxText.length} chars; keep it to ${MAX_SFX}`);
  else if (sfxText && fits) {
    const boxes = balloons.map(b => [b.c0 - 3, b.r0 - 1, b.c1 + 3, b.r1 + 1]);
    const tails = balloons.map(b => [b.tx - 2, b.r1, b.tx + 3, Math.ceil(b.who.top / 2)]);
    if (captionLines.length) boxes.push([0, 0, W, captionLines.length + 1]);
    // Every face in the panel, speaking or not: a burst may cross a coat,
    // never a face. A close-up's face is its middle; its hair may be crossed.
    const faces = cells.map(p => {
      const r = Math.ceil(p.top / 2);
      return shot === 'wide' ? [p.left + 1, r, p.right - 1, r + 5] : [p.left + 5, r + 2, p.right - 5, r + 9];
    });
    const len = sfxText.length;
    const right = W - len - 4;
    const candidates = [[right, 9], [right, 13], [right, 5], [4, 9], [Math.floor((W - len) / 2), 12], [4, 14], [right, 7], [4, 7], [right, 4], [4, 4], [right, 20], [4, 20], [Math.floor((W - len) / 2), 20]];
    for (const [col, r] of candidates) {
      const box = [col - 3, r - 2, col + len + 2, r + 2];
      const hit = [...boxes, ...tails, ...faces].some(o => box[0] <= o[2] && box[2] >= o[0] && box[1] <= o[3] && box[3] >= o[1]);
      if (!hit && r >= row) {
        sfx = { col, row: r, text: sfxText };
        break;
      }
    }
    if (!sfx) problems.push(`${label}: no room for the sfx clear of the balloons and faces; shorten the words or drop it`);
  }
  if (sfx) {
    paintSfx(c, sfx);
    text.push({ row: sfx.row, col: sfx.col, text: sfx.text, bg: 0xf6c445, fg: 0xa0281f });
  }

  if (fits) {
    // Later balloons first, so an earlier one overlaps the next like a chain.
    for (const b of [...balloons].reverse()) {
      const { fill, ink } = paintBalloon(c, b);
      b.lines.forEach((l, i) => text.push({ row: b.r0 + i, col: b.c0, text: l, bg: fill, fg: ink }));
    }
  }

  const out = new Uint32Array(W * PANEL_ROWS * 3);
  for (let r = 0; r < PANEL_ROWS; r++) {
    for (let col = 0; col < W; col++) {
      const top = c[r * 2 * W + col];
      const bottom = c[(r * 2 + 1) * W + col];
      const i = (r * W + col) * 3;
      out[i] = top === bottom ? 0x20 : 0x2580;
      out[i + 1] = top;
      out[i + 2] = bottom;
    }
  }
  for (const t of text) {
    for (let k = 0; k < t.text.length; k++) {
      const i = (t.row * W + t.col + k) * 3;
      out[i] = t.text.charCodeAt(k);
      out[i + 1] = t.fg;
      out[i + 2] = t.bg;
    }
  }
  return { cells: out, cols: W, rows: PANEL_ROWS, problems };
}

// strip: { title, date, mourning?, time?, footnote?, panels: [3], stats }
export function paintStrip(spec) {
  const problems = [];
  const panels = Array.isArray(spec?.panels) ? spec.panels : [];
  if (panels.length !== 3) problems.push(`expected exactly 3 panels, got ${panels.length}`);
  const timePr = enumProblem('strip', 'time', spec?.time, TIMES);
  if (timePr) problems.push(timePr);
  const seed = `${toPlain(spec?.date)}|${toPlain(spec?.title)}`;
  const cameo = catCameo(spec);
  const painted = panels.slice(0, 3).map((p, i) =>
    paintPanel(p, `panel ${i + 1}`, { time: spec?.time, seed, cameo: i === cameo.panel ? cameo.act : undefined }));
  for (const p of painted) problems.push(...p.problems);
  const title = toPlain(spec?.title).toUpperCase();
  const date = toPlain(spec?.date);
  const stats = toPlain(spec?.stats);
  const footnote = toPlain(spec?.footnote);
  // The same limits as the ASCII renderer's frame, so a script either
  // renderer accepts, the other accepts too.
  if (title.length + date.length > MAX_TITLE_AND_DATE) problems.push(`title and date are ${title.length + date.length} chars together; keep them to ${MAX_TITLE_AND_DATE}`);
  if (stats.length > MAX_STATS) problems.push(`stats line is ${stats.length} chars; keep it to ${MAX_STATS}`);
  if (footnote.length > MAX_FOOTNOTE) problems.push(`footnote is ${footnote.length} chars; keep it to ${MAX_FOOTNOTE}`);
  return {
    title,
    date,
    stats,
    footnote,
    mourning: spec?.mourning === true,
    panels: painted,
    problems,
  };
}
