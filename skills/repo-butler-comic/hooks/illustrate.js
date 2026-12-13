// illustrate.js — Reginald's comic as a smooth illustration, for terminals
// that show real images (Ghostty, kitty, iTerm2 3.5+).
//
// Pure: no engine, no I/O. It reads the same script as art.js (the block-pixel
// renderer, kept for terminals without images) and paints each panel as RGBA.
// The household and its rooms are pictures: sprites and backdrops from
// ../assets (drawn by a local image model, indexed in sprite-index.js), which
// the caller reads and hands in as `pictures`. Balloons, captions, sound
// effects, marks and light are painted over them as signed-distance shapes,
// so their edges are anti-aliased; lettering comes from a glyph atlas
// rendered from Inter (font.js). A picture that was not handed in is drawn
// instead, by the shape painters this file started with, in the same place:
// layout never depends on which, so checkStrip needs no pictures. Layout
// problems are reported in art.js's words, so the model meets one vocabulary
// whichever renderer draws.

import { ATLAS, FACES } from './font.js';
import { BALLOON_STYLES, CAST_IDS, CAT_SHAPES, FX, MOODS, POSES, SCENE_IDS, SHOTS, TIMES, catCameo, toPlain } from './art.js';
import { BACKDROPS, CATS, CAT_SIT, SPRITES, STATURE } from './sprite-index.js';

export const PANEL_W = 360;
export const PANEL_H = 432;
const W = PANEL_W;
const H = PANEL_H;
const FLOOR = 398;

// ---- colour ---------------------------------------------------------------

const rgb = (n) => [(n >> 16) & 255, (n >> 8) & 255, n & 255];
function mix(a, b, t) {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  return (Math.round(ar + (((b >> 16) & 255) - ar) * t) << 16) | (Math.round(ag + (((b >> 8) & 255) - ag) * t) << 8) | Math.round(ab + ((b & 255) - ab) * t);
}
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

const INK = 0x2a2230;
const PAPER = 0xfffdf6;

// ---- seeded variety (as art.js, so a date furnishes both alike) -----------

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

// ---- canvas and shapes ----------------------------------------------------

function canvas() {
  return { w: W, h: H, px: new Float32Array(W * H * 3) };
}

// When set, nothing is painted: the layout is worked out for its problems alone.
let dry = false;

function blend(c, i, color, a) {
  if (a <= 0) return;
  const k = i * 3;
  const r = (color >> 16) & 255;
  const g = (color >> 8) & 255;
  const b = color & 255;
  c.px[k] += (r - c.px[k]) * a;
  c.px[k + 1] += (g - c.px[k + 1]) * a;
  c.px[k + 2] += (b - c.px[k + 2]) * a;
}

// Tag a distance function with the box outside which it is positive, so a
// shape only visits the pixels that can be inside it.
const bounded = (f, box) => ((f.box = box), f);

const coverage = (d) => clamp(0.5 - d, 0, 1);

// Paint a shape given by `sdf(x, y)` (signed distance in pixels, negative
// inside) over its bounding box. style: { fill, line, lw, alpha, soft, dash }.
// `fill` may be a colour or a function (x, y) -> colour.
function shape(c, box, sdf, style) {
  if (dry) return;
  const { fill, line, lw = 0, alpha = 1, soft = 0, dash } = style;
  const pad = lw + soft + 2;
  const b = sdf.box;
  const bx0 = b ? Math.max(box[0], b[0]) : box[0];
  const by0 = b ? Math.max(box[1], b[1]) : box[1];
  const bx1 = b ? Math.min(box[2], b[2]) : box[2];
  const by1 = b ? Math.min(box[3], b[3]) : box[3];
  const x0 = Math.max(0, Math.floor(bx0 - pad));
  const y0 = Math.max(0, Math.floor(by0 - pad));
  const x1 = Math.min(c.w - 1, Math.ceil(bx1 + pad));
  const y1 = Math.min(c.h - 1, Math.ceil(by1 + pad));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = sdf(x + 0.5, y + 0.5);
      if (d > pad) continue;
      const i = y * c.w + x;
      if (soft) {
        const a = clamp(0.5 - d / soft, 0, 1);
        blend(c, i, typeof fill === 'function' ? fill(x, y) : fill, a * a * (3 - 2 * a) * alpha);
        continue;
      }
      if (line != null && lw > 0) {
        // the band outside the edge; under a fill the inside is painted over
        // anyway, without one it must stay clear
        let a = fill == null ? coverage(d - lw) - coverage(d) : coverage(d - lw);
        if (dash && d > -0.5) a *= dash(x, y);
        blend(c, i, line, a * alpha);
      }
      if (fill != null) blend(c, i, typeof fill === 'function' ? fill(x, y) : fill, coverage(d) * alpha);
    }
  }
}

// Distance helpers, all in world pixels.
const sdCircle = (cx, cy, r) => bounded((x, y) => Math.sqrt((x - cx) ** 2 + (y - cy) ** 2) - r, [cx - r, cy - r, cx + r, cy + r]);
function sdEllipse(cx, cy, rx, ry) {
  return bounded((x, y) => {
    const px = (x - cx) / rx;
    const py = (y - cy) / ry;
    const k0 = Math.hypot(px, py);
    const k1 = Math.hypot(px / rx, py / ry);
    return k1 === 0 ? -Math.min(rx, ry) : (k0 * (k0 - 1)) / k1;
  }, [cx - rx, cy - ry, cx + rx, cy + ry]);
}
function sdRect(x0, y0, x1, y1, r = 0) {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2 - r;
  const hy = (y1 - y0) / 2 - r;
  return bounded((x, y) => {
    const qx = Math.abs(x - cx) - hx;
    const qy = Math.abs(y - cy) - hy;
    const mx = qx > 0 ? qx : 0;
    const my = qy > 0 ? qy : 0;
    return Math.sqrt(mx * mx + my * my) + Math.min(Math.max(qx, qy), 0) - r;
  }, [x0, y0, x1, y1]);
}
function sdSegment(ax, ay, bx, by, ra, rb = ra) {
  const dx = bx - ax;
  const dy = by - ay;
  const L = dx * dx + dy * dy || 1;
  const m = Math.max(ra, rb);
  return bounded((x, y) => {
    const h = clamp(((x - ax) * dx + (y - ay) * dy) / L, 0, 1);
    return Math.sqrt((x - ax - dx * h) ** 2 + (y - ay - dy * h) ** 2) - (ra + (rb - ra) * h);
  }, [Math.min(ax, bx) - m, Math.min(ay, by) - m, Math.max(ax, bx) + m, Math.max(ay, by) + m]);
}
function sdPolygon(pts) {
  const n = pts.length;
  const P = new Float64Array(n * 2);
  pts.forEach(([x, y], i) => ((P[i * 2] = x), (P[i * 2 + 1] = y)));
  return bounded((x, y) => {
    let d2 = Infinity;
    let s = 1;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = P[j * 2], ay = P[j * 2 + 1];
      const ex = P[i * 2] - ax;
      const ey = P[i * 2 + 1] - ay;
      const wx = x - ax;
      const wy = y - ay;
      let h = (wx * ex + wy * ey) / (ex * ex + ey * ey || 1);
      h = h < 0 ? 0 : h > 1 ? 1 : h;
      const qx = wx - ex * h;
      const qy = wy - ey * h;
      const q = qx * qx + qy * qy;
      if (q < d2) d2 = q;
      const c1 = y >= ay;
      const c2 = y < P[i * 2 + 1];
      const c3 = ex * wy > ey * wx;
      if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) s = -s;
    }
    return s * Math.sqrt(d2);
  }, boxOf(pts));
}
function sdPolyline(pts, r) {
  const segs = [];
  for (let i = 1; i < pts.length; i++) segs.push(sdSegment(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], r));
  return bounded((x, y) => {
    let d = Infinity;
    for (const s of segs) d = Math.min(d, s(x, y));
    return d;
  }, boxOf(pts, r));
}
const union = (...fs) => bounded((x, y) => {
  let d = Infinity;
  for (const f of fs) d = Math.min(d, f(x, y));
  return d;
}, fs.every(f => f.box) ? [Math.min(...fs.map(f => f.box[0])), Math.min(...fs.map(f => f.box[1])), Math.max(...fs.map(f => f.box[2])), Math.max(...fs.map(f => f.box[3]))] : undefined);
const intersect = (a, b) => bounded((x, y) => Math.max(a(x, y), b(x, y)), a.box);
const shifted = (f, dx, dy) => bounded((x, y) => f(x - dx, y - dy), f.box);
// A union that rounds the crease where two shapes meet, by about `k` pixels.
const smin = (a, b, k) => bounded((x, y) => {
  const da = a(x, y);
  const db = b(x, y);
  const h = Math.max(k - Math.abs(da - db), 0) / k;
  return Math.min(da, db) - h * h * k * 0.25;
}, [Math.min(a.box[0], b.box[0]) - k, Math.min(a.box[1], b.box[1]) - k, Math.max(a.box[2], b.box[2]) + k, Math.max(a.box[3], b.box[3]) + k]);
const subtract = (a, b) => bounded((x, y) => Math.max(a(x, y), -b(x, y)), a.box);
// A smooth outline through `pts` (Catmull-Rom), `n` steps a span.
function spline(pts, closed = false, n = 6) {
  const N = pts.length;
  const at = (i) => (closed ? pts[(i + N) % N] : pts[clamp(i, 0, N - 1)]);
  const out = [];
  for (let i = 0; i < (closed ? N : N - 1); i++) {
    const a = at(i - 1), b = at(i), c = at(i + 1), d = at(i + 2);
    for (let k = 0; k < n; k++) {
      const t = k / n;
      const f = (j) => 0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t * t + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t * t * t);
      out.push([f(0), f(1)]);
    }
  }
  if (!closed) out.push(pts[N - 1]);
  return out;
}
const boxOf = (pts, r = 0) => {
  let a = Infinity, b = Infinity, cc = -Infinity, dd = -Infinity;
  for (const [x, y] of pts) a = Math.min(a, x), b = Math.min(b, y), cc = Math.max(cc, x), dd = Math.max(dd, y);
  return [a - r, b - r, cc + r, dd + r];
};
function quad(a, ctrl, b, n = 12) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    out.push([u * u * a[0] + 2 * u * t * ctrl[0] + t * t * b[0], u * u * a[1] + 2 * u * t * ctrl[1] + t * t * b[1]]);
  }
  return out;
}

// A pen draws in a character's own coordinates: origin between the feet, y up
// the page negative, scaled by `s` and mirrored when `flip`.
function pen(c, ox, oy, s, flip) {
  const X = (x) => ox + (flip ? -x : x) * s;
  const Y = (y) => oy + y * s;
  const P = ([x, y]) => [X(x), Y(y)];
  const st = (style) => ({ ...style, lw: (style.lw ?? 0) * Math.max(1, s * 0.85) });
  return {
    s,
    flip,
    X,
    Y,
    circle(x, y, r, style) {
      shape(c, [X(x) - r * s, Y(y) - r * s, X(x) + r * s, Y(y) + r * s], sdCircle(X(x), Y(y), r * s), st(style));
    },
    ellipse(x, y, rx, ry, style) {
      shape(c, [X(x) - rx * s, Y(y) - ry * s, X(x) + rx * s, Y(y) + ry * s], sdEllipse(X(x), Y(y), rx * s, ry * s), st(style));
    },
    rect(x0, y0, x1, y1, r, style) {
      const a = X(x0);
      const b = X(x1);
      shape(c, [Math.min(a, b), Y(y0), Math.max(a, b), Y(y1)], sdRect(Math.min(a, b), Y(y0), Math.max(a, b), Y(y1), r * s), st(style));
    },
    limb(ax, ay, bx, by, ra, rb, style) {
      shape(c, boxOf([P([ax, ay]), P([bx, by])], Math.max(ra, rb) * s), sdSegment(X(ax), Y(ay), X(bx), Y(by), ra * s, rb * s), st(style));
    },
    poly(pts, style) {
      const w = pts.map(P);
      shape(c, boxOf(w), sdPolygon(w), st(style));
    },
    // shapes in the character's coordinates, to combine before painting
    sd: {
      poly: (pts) => sdPolygon(pts.map(P)),
      ellipse: (x, y, rx, ry) => sdEllipse(X(x), Y(y), rx * s, ry * s),
      seg: (ax, ay, bx, by, ra, rb = ra) => sdSegment(X(ax), Y(ay), X(bx), Y(by), ra * s, rb * s),
      rect: (x0, y0, x1, y1) => sdRect(Math.min(X(x0), X(x1)), Y(y0), Math.max(X(x0), X(x1)), Y(y1)),
    },
    fill(sdf, style) {
      shape(c, sdf.box, sdf, st(style));
    },
    line(pts, width, color, alpha = 1) {
      const w = pts.map(P);
      shape(c, boxOf(w, width * s), sdPolyline(w, (width * s) / 2), { fill: color, alpha });
    },
  };
}

// ---- lettering ------------------------------------------------------------

let atlas = null;
function atlasBytes() {
  if (atlas) return atlas;
  const map = new Int16Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < 64; i++) map[alphabet.charCodeAt(i)] = i;
  const s = ATLAS.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const n = (map[s.charCodeAt(i)] << 18) | (map[s.charCodeAt(i + 1)] << 12) | ((map[s.charCodeAt(i + 2)] & 63) << 6) | (map[s.charCodeAt(i + 3)] & 63);
    out[o++] = (n >> 16) & 255;
    if (i + 2 < s.length) out[o++] = (n >> 8) & 255;
    if (i + 3 < s.length) out[o++] = n & 255;
  }
  atlas = out;
  return atlas;
}

export function measure(face, text) {
  const f = FACES[face];
  let w = 0;
  for (const ch of text) w += f.glyphs[ch]?.a ?? 0;
  return w;
}

function wrapText(face, text, width) {
  const words = toPlain(text).split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  for (let word of words) {
    // a word wider than the line is broken where it stops fitting, so a long
    // repository name wraps instead of running off the panel
    while (measure(face, word) > width) {
      let n = 1;
      while (n < word.length - 1 && measure(face, word.slice(0, n + 1)) <= width) n++;
      if (line) lines.push(line), (line = '');
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    const next = line ? `${line} ${word}` : word;
    if (!line || measure(face, next) <= width) line = next;
    else lines.push(line), (line = word);
  }
  if (line) lines.push(line);
  return lines;
}

// Letters `text` with its top-left at (x, y). `outline` dilates each glyph's
// coverage by that many pixels in `outlineColor` beneath the fill.
function letter(c, face, text, x, y, color, { outline = 0, outlineColor = INK } = {}) {
  if (dry) return;
  const f = FACES[face];
  const bytes = atlasBytes();
  const passes = outline ? [[outline, outlineColor], [0, color]] : [[0, color]];
  for (const [grow, col] of passes) {
    let pen = x;
    for (const ch of text) {
      const g = f.glyphs[ch];
      if (!g) continue;
      if (g.w && g.h) {
        const gx = Math.round(pen + g.x);
        const gy = Math.round(y + g.y);
        for (let j = -grow; j < g.h + grow; j++) {
          for (let i = -grow; i < g.w + grow; i++) {
            const tx = gx + i;
            const ty = gy + j;
            if (tx < 0 || ty < 0 || tx >= c.w || ty >= c.h) continue;
            let a = 0;
            if (grow) {
              for (let v = -grow; v <= grow && a < 1; v++) {
                for (let u = -grow; u <= grow; u++) {
                  if (u * u + v * v > grow * grow + 1) continue;
                  const si = i + u;
                  const sj = j + v;
                  if (si >= 0 && sj >= 0 && si < g.w && sj < g.h) a = Math.max(a, bytes[g.o + sj * g.w + si] / 255);
                }
              }
            } else if (i >= 0 && j >= 0 && i < g.w && j < g.h) a = bytes[g.o + j * g.w + i] / 255;
            blend(c, ty * c.w + tx, col, a);
          }
        }
      }
      pen += g.a;
    }
  }
}

// ---- skies and light ------------------------------------------------------

const SKIES = {
  morning: { top: 0x8fb8e0, bottom: 0xfbd9b0, sun: 0xffe2a0, hills: [0xa99cc8, 0x89a880] },
  day: { top: 0x6fa8dc, bottom: 0xd8ecf4, sun: 0xfff1b8, hills: [0x9bb0cc, 0x7fa86a] },
  evening: { top: 0x3b3a78, bottom: 0xf59a6a, sun: 0xffb070, hills: [0x6a5a8a, 0x4f6a52] },
  night: { top: 0x0e1430, bottom: 0x2a3a6a, moon: 0xf4efd8, hills: [0x26304e, 0x223a30] },
};

function skyFill(time, y0, y1) {
  const s = SKIES[time] ?? SKIES.day;
  return (x, y) => mix(s.top, s.bottom, clamp((y - y0) / (y1 - y0), 0, 1));
}

function skyScene(c, time, rand, box, { overcast = false } = {}) {
  const [x0, y0, x1, y1] = box;
  const s = SKIES[time] ?? SKIES.day;
  const fill = overcast ? (x, y) => mix(mix(s.top, 0x8d96a0, 0.65), mix(s.bottom, 0xc6cbc8, 0.6), clamp((y - y0) / (y1 - y0), 0, 1)) : skyFill(time, y0, y1);
  shape(c, box, sdRect(x0, y0, x1, y1), { fill });
  const w = x1 - x0;
  const h = y1 - y0;
  if (s.moon && !overcast) {
    for (let i = 0; i < w * h / 900; i++) {
      const sx = x0 + rand() * w;
      const sy = y0 + rand() * h * 0.6;
      shape(c, [sx - 2, sy - 2, sx + 2, sy + 2], sdCircle(sx, sy, 0.6 + rand() * 0.8), { fill: 0xfff8e0, alpha: 0.5 + rand() * 0.5 });
    }
    const mx = x0 + w * 0.75;
    const my = y0 + h * 0.2;
    shape(c, [mx - 40, my - 40, mx + 40, my + 40], sdCircle(mx, my, 10), { fill: s.moon, soft: 28, alpha: 0.35 });
    shape(c, [mx - 14, my - 14, mx + 14, my + 14], (x, y) => Math.max(sdCircle(mx, my, 11)(x, y), -sdCircle(mx + 5, my - 4, 9)(x, y)), { fill: s.moon });
  } else if (!overcast) {
    const sx = x0 + w * (time === 'morning' ? 0.2 : 0.78);
    const sy = y0 + h * (time === 'evening' ? 0.55 : 0.22);
    shape(c, [sx - 70, sy - 70, sx + 70, sy + 70], sdCircle(sx, sy, 10), { fill: s.sun, soft: 55, alpha: 0.55 });
    shape(c, [sx - 16, sy - 16, sx + 16, sy + 16], sdCircle(sx, sy, 13), { fill: s.sun });
  }
  for (let i = 0; i < 3; i++) {
    const cx = x0 + rand() * w;
    const cy = y0 + 18 + rand() * h * 0.35;
    const col = time === 'night' ? 0x3a4670 : overcast ? 0x9aa2aa : 0xffffff;
    const a = time === 'night' ? 0.5 : 0.85;
    const blob = union(sdCircle(cx, cy, 14), sdCircle(cx + 16, cy - 8, 18), sdCircle(cx + 34, cy, 13), sdRect(cx - 4, cy, cx + 40, cy + 13, 6));
    shape(c, [cx - 20, cy - 30, cx + 60, cy + 20], blob, { fill: col, alpha: a });
  }
}

// A ridge as a height field: each column filled from its crest down, the
// crest's own pixel anti-aliased.
function hills(c, x0, x1, base, amp, phase, color, bottom = H) {
  if (dry) return;
  for (let x = Math.max(0, Math.floor(x0)); x < Math.min(c.w, Math.ceil(x1)); x++) {
    const crest = base - amp * (Math.sin((x + 0.5) / 47 + phase) * 0.6 + Math.sin((x + 0.5) / 19 + phase * 2) * 0.2 + 0.4);
    for (let y = Math.max(0, Math.floor(crest)); y < Math.min(c.h, bottom); y++) blend(c, y * c.w + x, color, clamp(y + 1 - crest, 0, 1));
  }
}

// The light of the hour over the whole panel, and a quiet vignette.
function grade(c, time) {
  if (dry) return;
  const t = { morning: [0xffd8a0, 0.06], evening: [0xff8040, 0.1], night: [0x14204a, 0.3] }[time];
  for (let y = 0; y < c.h; y++) {
    for (let x = 0; x < c.w; x++) {
      const i = y * c.w + x;
      if (t) blend(c, i, t[0], t[1]);
      const dx = (x - c.w / 2) / (c.w * 0.62);
      const dy = (y - c.h * 0.45) / (c.h * 0.62);
      const v = clamp(dx * dx + dy * dy - 0.35, 0, 1);
      if (v) blend(c, i, 0x000000, v * 0.32);
    }
  }
}

// ---- furniture ------------------------------------------------------------

function floor(c, top, color, plank) {
  shape(c, [0, top, W, H], sdRect(0, top, W, H), { fill: (x, y) => mix(color, 0x000000, clamp((y - top) / 120, 0, 0.35)) });
  if (plank) for (let x = -40; x < W + 40; x += 46) shape(c, [x - 30, top, x + 30, H], sdSegment(x, top, x + (x - W / 2) * 0.35, H, 0.6), { fill: plank, alpha: 0.5 });
  shape(c, [0, top - 2, W, top + 2], sdRect(0, top - 1, W, top + 1), { fill: 0x000000, alpha: 0.18 });
}

function frame(c, x, y, w, h, rand) {
  shape(c, [x, y, x + w, y + h], sdRect(x, y, x + w, y + h, 3), { fill: (px, py) => mix(0xd4a04a, 0x8a5a24, (py - y) / h), line: 0x5a3a18, lw: 1.5 });
  shape(c, [x + 6, y + 6, x + w - 6, y + h - 6], sdRect(x + 6, y + 6, x + w - 6, y + h - 6, 1), { fill: (px, py) => mix(0x3d5244, 0x23302a, (py - y) / h) });
  const kind = Math.floor(rand() * 4);
  const cx = x + w / 2;
  const cy = y + h / 2;
  if (kind === 0) {
    shape(c, [x, y, x + w, y + h], sdEllipse(cx, cy - 4, w * 0.18, h * 0.2), { fill: 0xe8c09a });
    shape(c, [x, y, x + w, y + h], sdEllipse(cx, cy + 2, w * 0.16, h * 0.05), { fill: 0x8a8580 });
    shape(c, [x, y, x + w, y + h], sdRect(cx - w * 0.28, cy + h * 0.15, cx + w * 0.28, y + h - 6, 4), { fill: 0x1e1a1c });
  } else if (kind === 1) {
    shape(c, [x, y, x + w, y + h], sdEllipse(cx, cy + 6, w * 0.22, h * 0.13), { fill: 0x8a5a34 });
    shape(c, [x, y, x + w, y + h], sdEllipse(cx + w * 0.12, cy - 4, w * 0.1, h * 0.1), { fill: 0x8a5a34 });
    for (const d of [-1, 1]) shape(c, [x, y, x + w, y + h], sdPolyline([[cx + w * 0.1, cy - 10], [cx + w * 0.1 + d * w * 0.15, cy - h * 0.3], [cx + w * 0.1 + d * w * 0.22, cy - h * 0.25]], 1.2), { fill: 0x6a4424 });
  } else if (kind === 2) {
    shape(c, [x, y, x + w, y + h], sdSegment(cx, cy + h * 0.3, cx, cy - 2, 1.5), { fill: 0x4f6e3a });
    shape(c, [x, y, x + w, y + h], sdCircle(cx, cy - 8, w * 0.14), { fill: 0x8e5c9a });
    shape(c, [x, y, x + w, y + h], sdEllipse(cx, cy + 2, w * 0.12, h * 0.06), { fill: 0x5f8a4a });
  } else {
    shape(c, [x, y, x + w, y + h], sdEllipse(cx, cy + 4, w * 0.22, h * 0.16), { fill: 0xd8843a });
    shape(c, [x, y, x + w, y + h], sdCircle(cx, cy - 6, w * 0.15), { fill: 0xd8843a });
    for (const d of [-1, 1]) shape(c, [x, y, x + w, y + h], sdPolygon([[cx + d * w * 0.05, cy - 12], [cx + d * w * 0.15, cy - 22], [cx + d * w * 0.16, cy - 8]]), { fill: 0xd8843a });
  }
}

function glowAt(c, x, y, r, color, alpha) {
  shape(c, [x - r, y - r, x + r, y + r], sdCircle(x, y, 1), { fill: color, soft: r, alpha });
}

function candle(c, x, y) {
  shape(c, [x - 6, y - 4, x + 6, y + 26], sdRect(x - 4, y, x + 4, y + 26, 2), { fill: 0xf4ecd8 });
  shape(c, [x - 6, y - 16, x + 6, y], union(sdCircle(x, y - 5, 3.5), sdPolygon([[x - 3, y - 6], [x, y - 15], [x + 3, y - 6]])), { fill: 0xffc850 });
  glowAt(c, x, y - 6, 90, 0xffc060, 0.35);
}

function teaSet(c, x, y) {
  shape(c, [x - 20, y - 20, x + 20, y + 4], sdEllipse(x, y - 9, 13, 10), { fill: 0xf6f2ea, line: INK, lw: 1.5 });
  shape(c, [x + 8, y - 20, x + 26, y], sdPolyline([[x + 12, y - 8], [x + 22, y - 16]], 2.4), { fill: 0xf6f2ea });
  shape(c, [x - 6, y - 24, x + 6, y - 16], sdEllipse(x, y - 19, 4, 2.5), { fill: 0x8e6c9a });
  shape(c, [x + 26, y - 10, x + 44, y + 2], sdRect(x + 28, y - 9, x + 40, y, 3), { fill: 0xf6f2ea, line: INK, lw: 1.5 });
}

// ---- scenes ---------------------------------------------------------------

const SCENES = {
  'morning-room'(c, o) {
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: (x, y) => mix(0xe2d6ea, 0xc4b4d4, y / FLOOR) });
    for (let x = 12; x < W; x += 24) shape(c, [x - 4, 0, x + 4, FLOOR], sdRect(x - 3, 0, x + 3, FLOOR), { fill: 0xffffff, alpha: 0.12 });
    shape(c, [0, FLOOR - 70, W, FLOOR], sdRect(0, FLOOR - 70, W, FLOOR), { fill: 0xa88cb8, alpha: 0.55 });
    shape(c, [0, FLOOR - 72, W, FLOOR - 68], sdRect(0, FLOOR - 72, W, FLOOR - 68), { fill: 0xffffff, alpha: 0.5 });
    const wx0 = 214, wy0 = 46, wx1 = 330, wy1 = 196;
    shape(c, [wx0 - 8, wy0 - 8, wx1 + 8, wy1 + 12], sdRect(wx0 - 7, wy0 - 7, wx1 + 7, wy1 + 7, 4), { fill: 0xfbf6ee, line: 0x8a7a90, lw: 1 });
    skyScene(c, o.time, o.rand, [wx0, wy0, wx1, wy1]);
    const hl = (SKIES[o.time] ?? SKIES.day).hills;
    hills(c, wx0, wx1, wy1 - 18, 22, 1.3, hl[0], wy1);
    hills(c, wx0, wx1, wy1 - 4, 14, 3.1, hl[1], wy1);
    shape(c, [wx0, wy0, wx1, wy1], sdRect((wx0 + wx1) / 2 - 2, wy0, (wx0 + wx1) / 2 + 2, wy1), { fill: 0xfbf6ee });
    shape(c, [wx0, wy0, wx1, wy1], sdRect(wx0, (wy0 + wy1) / 2 - 2, wx1, (wy0 + wy1) / 2 + 2), { fill: 0xfbf6ee });
    for (const [a, b] of [[wx0 - 30, wx0 + 6], [wx1 - 6, wx1 + 30]]) {
      shape(c, [a, 30, b, 222], sdRect(a, 30, b, 222, 6), { fill: (x) => mix(0xb2443a, 0x7c2a26, 0.5 + 0.5 * Math.sin((x - a) / 4.5)) });
      for (let y = 46; y < 222; y += 34) shape(c, [a, y, b, y + 3], sdRect(a, y, b, y + 2), { fill: 0xe8c45a, alpha: 0.5 });
    }
    shape(c, [wx0 - 40, 24, wx1 + 40, 34], sdRect(wx0 - 40, 26, wx1 + 40, 31, 2.5), { fill: 0x7a5228 });
    frame(c, 66, 54, 64, 80, o.rand);
    floor(c, FLOOR, 0x8c6440, 0x6e4c2e);
    shape(c, [40, FLOOR + 2, 330, H], sdEllipse(186, FLOOR + 22, 150, 18), { fill: 0x7c3a4a, alpha: 0.85 });
    shape(c, [238, FLOOR - 64, 336, FLOOR + 2], sdRect(240, FLOOR - 62, 334, FLOOR - 54, 3), { fill: 0x6a4424 });
    for (const x of [248, 326]) shape(c, [x - 4, FLOOR - 56, x + 4, FLOOR], sdRect(x - 3, FLOOR - 56, x + 3, FLOOR, 1.5), { fill: 0x5a3a1e });
    teaSet(c, 270, FLOOR - 62);
  },
  hallway(c, o) {
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: (x, y) => mix(0x8a3a3a, 0x5e2424, y / FLOOR) });
    for (let y = 18; y < FLOOR - 90; y += 38) for (let x = (y / 38) % 2 ? 0 : 19; x < W; x += 38) shape(c, [x - 8, y - 10, x + 8, y + 10], sdPolygon([[x, y - 9], [x + 6, y], [x, y + 9], [x - 6, y]]), { fill: 0xd4a04a, alpha: 0.18 });
    shape(c, [0, FLOOR - 86, W, FLOOR], sdRect(0, FLOOR - 86, W, FLOOR), { fill: 0x4a2a1c });
    for (let x = 10; x < W; x += 60) shape(c, [x, FLOOR - 76, x + 48, FLOOR - 10], sdRect(x, FLOOR - 76, x + 48, FLOOR - 10, 3), { fill: null, line: 0x6a4028, lw: 2 });
    frame(c, 40, 44, 70, 88, o.rand);
    // the grandfather clock
    shape(c, [250, 60, 320, FLOOR], sdRect(256, 96, 314, FLOOR, 4), { fill: (x) => mix(0x6a3a1e, 0x4a2612, (x - 256) / 58), line: 0x2a160a, lw: 1.5 });
    shape(c, [244, 50, 326, 120], sdRect(250, 60, 320, 118, 30), { fill: 0x5a3018, line: 0x2a160a, lw: 1.5 });
    shape(c, [258, 66, 312, 116], sdCircle(285, 90, 22), { fill: 0xf6efdc, line: 0xc8a050, lw: 2.5 });
    const a = o.rand() * Math.PI * 2;
    shape(c, [258, 66, 312, 116], sdSegment(285, 90, 285 + Math.cos(a) * 16, 90 + Math.sin(a) * 16, 1.6), { fill: INK });
    shape(c, [258, 66, 312, 116], sdSegment(285, 90, 285, 76, 1.8), { fill: INK });
    shape(c, [268, 140, 302, FLOOR - 30], sdRect(270, 140, 300, FLOOR - 34, 3), { fill: 0x24120a });
    const sway = o.rand() < 0.5 ? -6 : 6;
    shape(c, [266, 140, 306, FLOOR - 30], sdSegment(285, 142, 285 + sway, FLOOR - 64, 1.4), { fill: 0xd4a640 });
    shape(c, [266, 140, 306, FLOOR - 30], sdCircle(285 + sway, FLOOR - 60, 8), { fill: (x, y) => mix(0xf0cc6a, 0xa07a28, (y - FLOOR + 68) / 16) });
    // the unclaimed umbrella
    shape(c, [200, FLOOR - 50, 236, FLOOR], sdRect(204, FLOOR - 44, 232, FLOOR, 4), { fill: 0x2f3b5a });
    shape(c, [196, FLOOR - 100, 236, FLOOR - 40], sdPolyline([[216, FLOOR - 44], [212, FLOOR - 94], [204, FLOOR - 98]], 2), { fill: INK });
    floor(c, FLOOR, 0xe8dcc4, null);
    for (let x = 0; x < W; x += 30) for (let y = FLOOR; y < H; y += 15) if (((x / 30) + Math.round((y - FLOOR) / 15)) % 2) shape(c, [x, y, x + 30, y + 15], sdRect(x, y, x + 30, y + 15), { fill: 0x2a2a30, alpha: 0.85 });
  },
  'garden-pests'(c, o) {
    garden(c, o, { overcast: o.time !== 'night' });
    hedge(c, 210, FLOOR, o.rand, true);
    flower(c, 178, FLOOR - 30, 0x8e6c9a);
    flower(c, 340, FLOOR - 22, 0x8e6c9a, true);
  },
  'garden-clear'(c, o) {
    garden(c, o, {});
    hedge(c, 210, FLOOR, o.rand, false);
    const petals = [0x8e6c9a, 0xd0504a, 0xf2c24b, 0xffffff];
    flower(c, 180, FLOOR - 30, petals[Math.floor(o.rand() * 4)]);
    flower(c, 340, FLOOR - 22, petals[Math.floor(o.rand() * 4)]);
    flower(c, 318, FLOOR - 40, petals[Math.floor(o.rand() * 4)]);
    bee(c, 280, FLOOR - 110);
  },
  storm(c, o) {
    garden(c, { ...o, time: 'night' }, { overcast: true });
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: 0x1a2030, alpha: 0.45 });
    hedge(c, 210, FLOOR, o.rand, true);
    for (let i = 0; i < 90; i++) {
      const x = o.rand() * (W + 80);
      const y = o.rand() * FLOOR;
      shape(c, [x - 20, y - 2, x + 2, y + 24], sdSegment(x, y, x - 10, y + 22, 0.7), { fill: 0xc8d4e4, alpha: 0.5 });
    }
    const bolt = [[268, 10], [246, 70], [262, 70], [238, 140], [282, 58], [264, 58], [286, 10]];
    glowAt(c, 262, 70, 120, 0xfff0a0, 0.35);
    shape(c, boxOf(bolt), sdPolygon(bolt), { fill: 0xfff6c0, line: 0xffd040, lw: 2 });
  },
  kitchen(c, o) {
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: (x, y) => mix(0xf2e8d2, 0xdccaa6, y / FLOOR) });
    for (let y = 0; y < FLOOR; y += 22) shape(c, [0, y - 1, W, y + 1], sdRect(0, y, W, y + 1), { fill: 0xc8b48c, alpha: 0.6 });
    for (let y = 0; y < FLOOR; y += 22) for (let x = (y / 22) % 2 ? 0 : 22; x < W; x += 44) shape(c, [x - 1, y, x + 1, y + 22], sdRect(x, y, x + 1, y + 22), { fill: 0xc8b48c, alpha: 0.6 });
    shape(c, [180, 36, 350, 42], sdRect(180, 38, 350, 41, 1.5), { fill: 0x4a4440 });
    for (const [x, r] of [[204, 16], [252, 22], [306, 14]]) {
      shape(c, [x - 2, 40, x + 2, 52], sdRect(x - 1, 40, x + 1, 52), { fill: 0x4a4440 });
      shape(c, [x - r, 52, x + r, 52 + 2 * r], sdCircle(x, 52 + r, r), { fill: (px, py) => mix(0xe8a068, 0x9a5226, (px - x + r) / (2 * r)), line: 0x6a3418, lw: 1.5 });
    }
    // the range
    shape(c, [200, 260, 352, FLOOR], sdRect(204, 270, 350, FLOOR, 6), { fill: (x, y) => mix(0x3a3634, 0x1e1c1c, (y - 270) / 128), line: 0x121010, lw: 1.5 });
    shape(c, [196, 258, 356, 274], sdRect(198, 260, 354, 272, 3), { fill: 0x5a5450 });
    shape(c, [224, 300, 330, 370], sdRect(226, 304, 328, 366, 8), { fill: 0x141212, line: 0xc8a050, lw: 2 });
    glowAt(c, 277, 340, 70, 0xff7a2a, 0.45);
    shape(c, [216, 226, 270, 262], sdRect(218, 232, 266, 260, 4), { fill: (x) => mix(0xd88a48, 0x9a5226, (x - 218) / 48), line: 0x5a2a10, lw: 1.5 });
    if (o.burning) for (const [x, y, r] of [[240, 210, 14], [252, 184, 18], [238, 152, 22], [256, 116, 26]]) shape(c, [x - r - 10, y - r - 10, x + r + 10, y + r + 10], sdCircle(x, y, r), { fill: 0x5a5650, alpha: 0.55, soft: 6 });
    floor(c, FLOOR, 0x9a948a, 0x7a746a);
  },
  belowstairs(c, o) {
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: 0x6a6560 });
    for (let y = 0; y < FLOOR; y += 26) for (let x = (y / 26) % 2 ? -20 : 0; x < W; x += 40) shape(c, [x, y, x + 40, y + 26], sdRect(x + 2, y + 2, x + 38, y + 24, 5), { fill: mix(0x7a746e, 0x5e5a56, o.rand()) });
    shape(c, [24, 30, 170, 76], sdRect(26, 32, 168, 74, 5), { fill: 0x6a4424, line: 0x3a2412, lw: 1.5 });
    for (let i = 0; i < 5; i++) {
      const x = 46 + i * 26;
      shape(c, [x - 10, 38, x + 10, 70], union(sdEllipse(x, 58, 9, 10), sdRect(x - 9, 58, x + 9, 66)), { fill: (px, py) => mix(0xf4d070, 0xb0862a, (px - x + 9) / 18), line: 0x6a4a12, lw: 1 });
    }
    shape(c, [210, 150, 350, FLOOR], sdRect(214, 160, 346, FLOOR, 4), { fill: 0x6a4424, line: 0x3a2412, lw: 1.5 });
    for (let j = 0; j < 4; j++) {
      shape(c, [214, 0, 346, H], sdRect(216, 214 + j * 46, 344, 218 + j * 46), { fill: 0x3a2412 });
      for (let i = 0; i < 7; i++) if (o.rand() < 0.8) shape(c, [0, 0, W, H], sdRect(222 + i * 17, 180 + j * 46, 234 + i * 17, 214 + j * 46, 2), { fill: [0x2f5a3a, 0x7a2a26, 0x2f3b5a, 0x8a6a2a][(i + j) % 4] });
    }
    candle(c, 300, 116);
    floor(c, FLOOR, 0x4a4640, null);
  },
  'post-room'(c, o) {
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: (x, y) => mix(0x9a6a40, 0x744c2a, y / FLOOR) });
    for (let x = 0; x < W; x += 30) shape(c, [x - 1, 0, x + 1, FLOOR], sdRect(x, 0, x + 1, FLOOR), { fill: 0x5a3a20, alpha: 0.5 });
    shape(c, [196, 30, 352, 200], sdRect(200, 34, 348, 196, 4), { fill: 0xf0e4c8, line: 0x5a3a20, lw: 2 });
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 5; i++) {
        const x = 206 + i * 28;
        const y = 40 + j * 38;
        shape(c, [x, y, x + 26, y + 36], sdRect(x, y, x + 26, y + 34, 2), { fill: 0x6a4424 });
        if (o.rand() < 0.7) {
          shape(c, [x, y, x + 26, y + 36], sdRect(x + 3, y + 16, x + 23, y + 30, 1.5), { fill: 0xfbf6ea });
          shape(c, [x, y, x + 26, y + 36], sdCircle(x + 13, y + 23, 2.5), { fill: 0xb0392b });
        }
      }
    }
    floor(c, FLOOR, 0x6a4428, 0x553620);
    const n = clamp(o.count ?? 5, 4, 9);
    const boxes = [[214, 0, 60, 34], [276, 0, 66, 34], [230, 1, 70, 30], [296, 1, 46, 30], [208, 2, 54, 26], [262, 2, 60, 28], [240, 3, 52, 26], [292, 3, 40, 24], [258, 4, 46, 24]];
    const level = [FLOOR];
    for (const [x, l, w, h] of boxes.slice(0, n)) {
      const base = l === 0 ? FLOOR : level[l];
      const y = base - h;
      level[l + 1] = Math.min(level[l + 1] ?? Infinity, y);
      shape(c, [x, y, x + w, y + h], sdRect(x, y, x + w, y + h, 3), { fill: (px, py) => mix(0xd4a868, 0xa87a3e, (py - y) / h), line: 0x6a4424, lw: 1.5 });
      shape(c, [x, y, x + w, y + h], sdRect(x + w / 2 - 2, y, x + w / 2 + 2, y + h), { fill: 0x8a5a2a, alpha: 0.7 });
    }
  },
  fireside(c, o) {
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: (x, y) => mix(0x4a3428, 0x2e201a, y / FLOOR) });
    for (let x = 20; x < W; x += 56) shape(c, [x, 20, x + 46, FLOOR - 20], sdRect(x, 20, x + 46, FLOOR - 20, 3), { fill: null, line: 0x5e4434, lw: 2 });
    frame(c, 238, 40, 72, 86, o.rand);
    shape(c, [190, 150, 356, FLOOR], sdRect(196, 168, 350, FLOOR), { fill: (x, y) => mix(0xa8a090, 0x7e7668, (y - 168) / 230), line: 0x4a443c, lw: 2 });
    shape(c, [184, 152, 362, 174], sdRect(186, 156, 360, 170, 3), { fill: 0xbab2a2, line: 0x4a443c, lw: 1.5 });
    shape(c, [226, 210, 320, FLOOR], sdRect(228, 214, 318, FLOOR, 30), { fill: 0x161210 });
    glowAt(c, 273, 370, 160, 0xff8a3a, 0.5);
    for (const [dx, h, col] of [[-22, 46, 0xe05a24], [18, 52, 0xe05a24], [-4, 70, 0xf28a2a], [-6, 44, 0xffc850], [8, 32, 0xfff0b0]]) {
      const x = 273 + dx;
      shape(c, [x - 20, FLOOR - h - 4, x + 20, FLOOR], union(sdEllipse(x, FLOOR - 12, 15, 14), sdPolygon([[x - 13, FLOOR - 16], [x + 2, FLOOR - h], [x + 13, FLOOR - 16]])), { fill: col, alpha: 0.95 });
    }
    shape(c, [204, 128, 222, 156], sdRect(206, 132, 220, 156, 4), { fill: 0xc88a3a, line: 0x5a3a18, lw: 1 });
    shape(c, [208, 120, 218, 134], sdRect(210, 122, 216, 134, 1), { fill: 0xd8b07a });
    floor(c, FLOOR, 0x3e2a1e, null);
    shape(c, [20, FLOOR + 2, 350, H], sdEllipse(186, FLOOR + 22, 160, 18), { fill: (x) => mix(0xa83a32, 0x6e2420, 0.5 + 0.5 * Math.sin(x / 9)) });
  },
  study(c, o) {
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: (x, y) => mix(0x34483c, 0x1e2a24, y / FLOOR) });
    shape(c, [170, 20, 352, 250], sdRect(174, 24, 350, 248, 4), { fill: 0x5a3a22, line: 0x2a1a0e, lw: 2 });
    const spines = [0x9b3b33, 0x556b3a, 0xb07a3a, 0x2f3b55, 0x8e6c8a, 0xd8c8a0];
    for (let j = 0; j < 4; j++) {
      shape(c, [174, 0, 350, H], sdRect(176, 76 + j * 56, 348, 80 + j * 56), { fill: 0x2a1a0e });
      let x = 180;
      while (x < 340) {
        const w = 7 + Math.floor(o.rand() * 6);
        const h = 34 + Math.floor(o.rand() * 14);
        if (o.rand() < 0.92) shape(c, [x, 0, x + w, H], sdRect(x, 76 + j * 56 - h, x + w - 1, 76 + j * 56, 1), { fill: spines[Math.floor(o.rand() * spines.length)] });
        x += w;
      }
    }
    shape(c, [52, 48, 112, 108], sdCircle(82, 78, 26), { fill: 0xf6efdc, line: 0xc8a050, lw: 3 });
    const a = o.rand() * Math.PI * 2;
    shape(c, [52, 48, 112, 108], sdSegment(82, 78, 82 + Math.cos(a) * 18, 78 + Math.sin(a) * 18, 1.6), { fill: INK });
    shape(c, [52, 48, 112, 108], sdSegment(82, 78, 82, 62, 2), { fill: INK });
    floor(c, FLOOR, 0x3a281c, 0x2a1c12);
    shape(c, [140, FLOOR - 70, 356, FLOOR], sdRect(146, FLOOR - 66, 352, FLOOR - 54, 3), { fill: 0x6a4424, line: 0x2a1a0e, lw: 1.5 });
    for (const x of [156, 340]) shape(c, [x - 6, FLOOR - 56, x + 6, FLOOR], sdRect(x - 5, FLOOR - 56, x + 5, FLOOR, 2), { fill: 0x4a2e18 });
    shape(c, [176, FLOOR - 110, 216, FLOOR - 64], sdSegment(196, FLOOR - 66, 196, FLOOR - 96, 2), { fill: 0xc8a050 });
    shape(c, [170, FLOOR - 120, 222, FLOOR - 92], sdPolygon([[176, FLOOR - 94], [184, FLOOR - 112], [208, FLOOR - 112], [216, FLOOR - 94]]), { fill: 0x2f7a4a, line: 0x163a24, lw: 1.5 });
    glowAt(c, 196, FLOOR - 80, 110, 0xffd070, 0.35);
    shape(c, [286, FLOOR - 100, 320, FLOOR - 66], sdRect(292, FLOOR - 92, 312, FLOOR - 66, 4), { fill: (x, y) => mix(0xd89a4a, 0x8a5a24, (y - FLOOR + 92) / 26), alpha: 0.9 });
    shape(c, [296, FLOOR - 110, 308, FLOOR - 92], sdRect(298, FLOOR - 104, 306, FLOOR - 92, 1), { fill: 0xd8b07a });
  },
  cellar(c, o) {
    shape(c, [0, 0, W, FLOOR], sdRect(0, 0, W, FLOOR), { fill: 0x2e2622 });
    for (let y = 0; y < FLOOR; y += 18) for (let x = (y / 18) % 2 ? -15 : 0; x < W; x += 30) shape(c, [x, y, x + 30, y + 18], sdRect(x + 1.5, y + 1.5, x + 28.5, y + 16.5, 3), { fill: mix(0x6a3a2a, 0x4a2a20, o.rand()) });
    shape(c, [0, 0, W, FLOOR], (x, y) => -sdEllipse(180, 260, 190, 250)(x, y), { fill: 0x1a1412, alpha: 0.55 });
    for (const [x, y] of [[250, FLOOR - 36], [320, FLOOR - 36], [285, FLOOR - 102]]) {
      shape(c, [x - 40, y - 40, x + 40, y + 40], sdCircle(x, y, 34), { fill: (px, py) => mix(0xb07a46, 0x6a4424, Math.hypot(px - x, py - y) / 34), line: 0x2a1a10, lw: 2 });
      shape(c, [x - 40, y - 40, x + 40, y + 40], (px, py) => Math.abs(sdCircle(x, y, 27)(px, py)) - 2, { fill: 0x3a3634 });
      shape(c, [x - 6, y - 6, x + 6, y + 6], sdCircle(x, y, 4), { fill: 0x2a1a10 });
    }
    shape(c, [20, 40, 160, 160], sdRect(24, 44, 156, 156, 4), { fill: 0x1e1816, line: 0x4a3a2a, lw: 2 });
    for (let j = 0; j < 4; j++) for (let i = 0; i < 5; i++) shape(c, [0, 0, W, H], sdCircle(40 + i * 25, 60 + j * 27, 9), { fill: o.rand() < 0.15 ? 0x1e1816 : 0x2f6a40, line: 0x10201a, lw: 1 });
    candle(c, 200, 40);
    floor(c, FLOOR, 0x2a2420, null);
  },
};

function garden(c, o, { overcast }) {
  skyScene(c, o.time, o.rand, [0, 0, W, FLOOR], { overcast });
  const hl = (SKIES[o.time] ?? SKIES.day).hills;
  hills(c, 0, W, FLOOR - 90, 50, 0.4 + o.rand() * 3, mix(hl[0], 0xffffff, overcast ? 0.2 : 0));
  hills(c, 0, W, FLOOR - 30, 30, 2 + o.rand() * 3, hl[1]);
  shape(c, [0, FLOOR - 10, W, H], sdRect(0, FLOOR - 6, W, H), { fill: (x, y) => mix(0x6a9a4a, 0x40662e, (y - FLOOR) / 40) });
  for (let i = 0; i < 70; i++) {
    const x = o.rand() * W;
    const y = FLOOR + o.rand() * 30;
    shape(c, [x - 3, y - 8, x + 3, y + 1], sdSegment(x, y, x + (o.rand() - 0.5) * 4, y - 6, 0.8), { fill: 0x87b860, alpha: 0.7 });
  }
}

function hedge(c, x0, base, rand, nibbled) {
  const blobs = [];
  for (let i = 0; i < 6; i++) blobs.push(sdCircle(x0 + 16 + i * 24, base - 52 - (i % 2) * 10, 26));
  blobs.push(sdRect(x0, base - 52, x0 + 150, base, 6));
  const h = union(...blobs);
  shape(c, [x0 - 30, base - 100, x0 + 180, base], h, { fill: (x, y) => mix(0x5f8f44, 0x2e5226, clamp((y - base + 90) / 90, 0, 1)), line: 0x1e3a18, lw: 1.5 });
  for (let i = 0; i < 26; i++) {
    const x = x0 + 6 + rand() * 140;
    const y = base - 80 + rand() * 70;
    shape(c, [x - 4, y - 4, x + 4, y + 4], sdEllipse(x, y, 3.5, 2.2), { fill: 0x86b860, alpha: 0.6 });
  }
  if (nibbled) for (let i = 0; i < 5; i++) shape(c, [0, 0, W, H], sdCircle(x0 + 20 + rand() * 120, base - 70 + rand() * 40, 3 + rand() * 3), { fill: 0x2a3a20, alpha: 0.7 });
}

function flower(c, x, y, petal, nibbled = false) {
  shape(c, [x - 3, y, x + 3, FLOOR], sdSegment(x, y, x, FLOOR, 1.5), { fill: 0x4f7a3a });
  shape(c, [x - 10, y + 6, x + 2, y + 16], sdEllipse(x - 5, y + 12, 6, 3), { fill: 0x5f8f44 });
  const n = nibbled ? 3 : 6;
  for (let i = 0; i < n; i++) {
    const a = (i / 6) * Math.PI * 2;
    shape(c, [x - 12, y - 12, x + 12, y + 12], sdCircle(x + Math.cos(a) * 6, y + Math.sin(a) * 6, 4.5), { fill: petal, line: mix(petal, 0x000000, 0.4), lw: 0.8 });
  }
  shape(c, [x - 5, y - 5, x + 5, y + 5], sdCircle(x, y, 3.6), { fill: 0xf2c24b });
}

function bee(c, x, y) {
  shape(c, [x - 12, y - 12, x + 12, y + 12], union(sdEllipse(x - 3, y - 7, 5, 3.5), sdEllipse(x + 3, y - 7, 5, 3.5)), { fill: 0xffffff, alpha: 0.75 });
  shape(c, [x - 10, y - 8, x + 10, y + 8], sdEllipse(x, y, 8, 5.5), { fill: (px) => (Math.floor((px - x + 8) / 3.2) % 2 ? INK : 0xf2c24b), line: INK, lw: 1 });
}

function pest(c, x, y, s = 1) {
  for (const d of [-1, 0, 1]) {
    shape(c, [x - 16 * s, y - 10 * s, x + 16 * s, y + 10 * s], sdPolyline([[x + d * 6 * s, y], [x + d * 9 * s - 7 * s, y + 7 * s]], 1 * s), { fill: INK });
    shape(c, [x - 16 * s, y - 10 * s, x + 16 * s, y + 10 * s], sdPolyline([[x + d * 6 * s, y], [x + d * 9 * s + 7 * s, y + 7 * s]], 1 * s), { fill: INK });
  }
  shape(c, [x - 16 * s, y - 14 * s, x + 20 * s, y + 10 * s], sdCircle(x + 11 * s, y - 2 * s, 5 * s), { fill: INK });
  shape(c, [x - 16 * s, y - 14 * s, x + 16 * s, y + 10 * s], sdEllipse(x, y - 3 * s, 11 * s, 8 * s), { fill: (px, py) => mix(0xff5a4a, 0xa8241c, (py - y + 11 * s) / (16 * s)), line: INK, lw: 1.4 * s });
  shape(c, [x - 2, y - 14 * s, x + 2, y + 6 * s], sdSegment(x, y - 11 * s, x, y + 5 * s, 0.7 * s), { fill: INK });
  for (const [dx, dy] of [[-5, -4], [5, -2], [-3, 2]]) shape(c, [0, 0, W, H], sdCircle(x + dx * s, y + dy * s, 1.8 * s), { fill: INK });
  shape(c, [0, 0, W, H], sdEllipse(x - 4 * s, y - 7 * s, 3 * s, 1.6 * s), { fill: 0xffffff, alpha: 0.6 });
  for (const d of [-1, 1]) shape(c, [0, 0, W, H], sdPolyline([[x + 14 * s, y - 4 * s], [x + 19 * s, y - 9 * s + d * 2 * s]], 0.7 * s), { fill: INK });
}

// ---- the cast -------------------------------------------------------------
//
// Drawn the way a cel is: flat colour, one hard-edged tone of shadow, a band
// of light on the hair, and eyes that carry the acting.

const SKIN = 0xfde3d0;
const SKIN_SHADE = 0xeab59a;
const FACE_LINE = 0x8a4a40;
const LIP = 0x9a4444;
const LASH = 0x241a26;
const dk = (c, t) => mix(c, 0x0a0818, t);
const lt = (c, t) => mix(c, 0xffffff, t);

const PEOPLE = {
  reginald: { outfit: 'tailcoat', coat: 0x23232e, trousers: 0x2b2b38, shoes: 0x101014, hands: 0xf8f6f0, gloves: true, shirt: 0xffffff, vest: 0x6e6e7e, tie: 0xc23a30, hair: 'butler', hairColor: 0xdfe2ec, hairShade: 0xa7adc4, moustache: 0xd0d3de, brow: 0x8f94a8, browW: 1.9, eyes: { iris: 0x4f7fa8, kind: 'sharp' }, face: 'long', mouthY: -161.5, top: -223, height: 1 },
  gardener: { outfit: 'jacket', coat: 0x5f7f46, trousers: 0x7a6242, shoes: 0x3b5a34, boots: true, hands: SKIN, shirt: 0xf0e4c8, hair: 'flatcap', hairColor: 0xd8642c, hairShade: 0xa8431c, beard: 0xd8642c, brow: 0xa8431c, browW: 1.8, eyes: { iris: 0x4f9a48, kind: 'round' }, face: 'round', mouthY: -164, item: 'spray', belt: 0x5a3a1e, top: -225, height: 0.95 },
  cook: { outfit: 'chef', coat: 0xfbfaf6, shade: 0xc9d3e4, trousers: 0x4a5a80, shoes: 0x2a2a30, hands: SKIN, shirt: 0xfbfaf6, hair: 'toque', hairColor: 0x9a623a, hairShade: 0x6e4024, brow: 0x6e4024, eyes: { iris: 0xb8742c, kind: 'round' }, face: 'round', mouthY: -165, item: 'spoon', apron: 0xe4ecf6, cheeks: true, buttons: 0x9aa8bc, top: -249, hat: 28, height: 0.93 },
  postmaster: { outfit: 'uniform', coat: 0x2e3e6c, trousers: 0x253258, shoes: 0x141418, hands: SKIN, shirt: 0xeeeef6, tie: 0x8a2a2a, hair: 'peaked', hairColor: 0x4a3428, hairShade: 0x2c1e18, moustache: 0x4a3428, brow: 0x2c1e18, browW: 1.9, eyes: { iris: 0x8a6a3a, kind: 'sharp' }, face: 'round', mouthY: -163, item: 'letter', buttons: 0xe6ba4c, satchel: 0x8a5428, top: -228, height: 0.97 },
  'under-butler': { outfit: 'suit', coat: 0x2a2a34, trousers: 0x30303c, shoes: 0x111114, hands: SKIN, shirt: 0xffffff, vest: 0x8a8a98, tie: 0x34344a, hair: 'neat', hairColor: 0x34365a, hairShade: 0x1e1f38, brow: 0x1e1f38, eyes: { iris: 0x8a62c8, kind: 'round' }, face: 'round', mouthY: -165, glasses: true, item: 'ledger', top: -226, height: 0.92 },
};

// Arm poses: [elbow, hand] for the arm on the figure's right of the page; the
// other arm mirrors `ARMS[left]`. Upper arm and forearm keep one length each
// (about 26), so an arm bends where an arm bends.
const SHOULDER = [21.5, -141.5];
const ARMS = {
  down: [[25.5, -115], [24.5, -89]],
  hold: [[26.5, -116], [38, -101]],
  point: [[45, -141], [69, -150]],
  wave: [[44, -152], [50, -180]],
  tray: [[27, -116], [51, -121]],
  toast: [[42, -128], [38, -156]],
  sip: [[34, -120], [16, -143]],
  shrug: [[40, -124], [55, -146]],
  cheer: [[38, -166], [44, -194]],
  magnify: [[38, -122], [52, -144]],
  face: [[40, -162], [13, -183]],
};
const POSE_ARMS = {
  stand: ['down', 'hold'], point: ['down', 'point'], wave: ['down', 'wave'], tray: ['down', 'tray'],
  dram: ['down', 'toast'], teacup: ['down', 'sip'], facepalm: ['down', 'face'], shrug: ['shrug', 'shrug'],
  cheer: ['cheer', 'cheer'], magnify: ['down', 'magnify'],
};

// What each arm pose does with its hand.
const GRIPS = {
  down: 'relaxed', hold: 'fist', point: 'point', wave: 'open', tray: 'flat', toast: 'fist', sip: 'fist',
  shrug: 'open', cheer: 'open', magnify: 'fist', face: 'palm',
};

// An arm is one silhouette: the upper arm and forearm melt into each other at
// the elbow, so the sleeve has a single outline and no joint showing. It
// tapers to a cuff, then a hand. Returns where the hand grips, for a prop,
// and `over`, which draws the thumb again in front of whatever it holds.
function drawArm(p, who, side, kind) {
  const [[ex, ey], [hx, hy]] = ARMS[kind];
  const d = side;
  const sx = SHOULDER[0] * d;
  const sy = SHOULDER[1];
  const E = [ex * d, ey];
  const Hd = [hx * d, hy];
  const fx = Hd[0] - E[0];
  const fy = Hd[1] - E[1];
  const fl = Math.sqrt(fx * fx + fy * fy) || 1;
  const ux = fx / fl;
  const uy = fy / fl;
  const shade = who.shade ?? dk(who.coat, 0.5);
  const sleeve = smin(p.sd.seg(sx, sy, E[0], E[1], 7, 6), p.sd.seg(E[0], E[1], Hd[0], Hd[1], 6, 4.8), 3 * p.s);
  p.fill(sleeve, { fill: who.coat, line: INK, lw: 1.4 });
  // one tone of shadow along the side away from the light
  const lit = shifted(sleeve, (p.flip ? -1 : 1) * 2.3 * p.s, -2 * p.s);
  p.fill(subtract(sleeve, lit), { fill: shade, alpha: 0.5 });
  // the shoulder belongs to the coat: no outline where sleeve meets body,
  // only the seam of the armhole
  p.circle(sx - 2.6 * d, sy + 1.6, 5.4, { fill: who.coat });
  p.line(quad([sx - 5.5 * d, sy - 6], [sx - 8.5 * d, sy + 2], [sx - 6 * d, sy + 9]), 0.8, shade, 0.9);
  // a fold inside the elbow
  const bend = (sx - E[0]) * uy - (sy - E[1]) * ux > 0 ? 1 : -1;
  p.line(quad([E[0] + (-uy * 4 * bend), E[1] + ux * 4 * bend], [E[0] + ux * 2, E[1] + uy * 2], [E[0] + ux * 5 - uy * 1.5 * bend, E[1] + uy * 5 + ux * 1.5 * bend]), 0.8, shade, 0.9);
  // the cuff: shirt linen under a coat, a turned-back band otherwise
  const cuff = who.cuff ?? (who.shirt === 0xffffff ? 0xffffff : dk(who.coat, 0.2));
  p.limb(Hd[0] - ux * 3.2, Hd[1] - uy * 3.2, Hd[0], Hd[1], 5.3, 5.1, { fill: cuff, line: INK, lw: 1.1 });
  return drawHand(p, who, Hd[0] + ux * 1.5, Hd[1] + uy * 1.5, ux, uy, GRIPS[kind], d);
}

// A hand from the wrist at (x, y), its forearm running along (ux, uy): one
// silhouette of palm and fingers, then the lines that part the fingers. The
// thumb sits on the side towards the body's front.
function drawHand(p, who, x, y, ux, uy, grip, d) {
  const skin = who.hands;
  const st = { fill: skin, line: INK, lw: 1.1 };
  const crease = who.gloves ? 0xa9adc0 : 0xc98a72;
  // the perpendicular the thumb takes: inward across the body, else upward
  let vx = -uy;
  let vy = ux;
  if (vx * d > 0.2 || (Math.abs(vx) <= 0.2 && vy > 0)) (vx = -vx), (vy = -vy);
  const at = (a, b) => [x + ux * a + vx * b, y + uy * a + vy * b];
  // a direction turned from the forearm towards the thumb side by `ang`
  const reach = ([bx, by], ang, len) => [bx + (ux * Math.cos(ang) + vx * Math.sin(ang)) * len, by + (uy * Math.cos(ang) + vy * Math.sin(ang)) * len];
  const seg = (a, b, ra, rb = ra) => p.sd.seg(a[0], a[1], b[0], b[1], ra, rb);
  const finger = (base, ang, len, r = 1.55) => seg(base, reach(base, ang, len), r, r * 0.82);
  const part = (a, b) => p.line([a, b], 0.7, crease, 0.95);
  const palm = seg(at(1, 0), at(5.5, 0), 4.3, 4.9);
  const thumb = (ang, len) => finger(at(2.5, 3.6), ang, len, 1.9);
  let over;
  if (grip === 'open' || grip === 'palm') {
    const spread = grip === 'palm' ? 0.07 : 0.27;
    const lens = [6.6, 8.4, 9, 8];
    const fingers = [-1.5, -0.5, 0.5, 1.5].map((k, i) => finger(at(7.2, k * 2.45), k * spread, lens[i]));
    p.fill(union(palm, thumb(0.95, 6.8), ...fingers), st);
    if (grip === 'palm') for (const k of [-1, 0, 1]) part(at(8, k * 2.45), at(13.5, k * 2.6));
    p.line([at(3, 2.2), at(6.5, 0.5)], 0.7, crease, 0.8);
  } else if (grip === 'point') {
    p.fill(union(palm, finger(at(6.5, 2.6), 0, 10.5, 1.6), seg(at(7, -3.2), at(8, 0.2), 3), thumb(0.35, 6)), st);
    for (const k of [-2.6, -0.6]) part(at(6.8, k), at(10.4, k + 0.2));
  } else if (grip === 'flat') {
    p.fill(union(palm, seg(at(6, 0), at(14.5, 0), 4.3, 3.3), thumb(0.75, 6.5)), st);
    for (const k of [-1.6, 0.2, 2]) part(at(8, k), at(14.5, k * 0.8));
  } else if (grip === 'fist') {
    p.fill(union(palm, seg(at(7.2, -2.8), at(7.2, 2.8), 3.1)), st);
    for (const k of [-2, 0, 2]) part(at(6.6, k), at(10, k));
    over = () => p.fill(seg(at(3.5, 4.4), at(8.6, 1.6), 1.9, 1.6), st);
    over();
  } else {
    // relaxed: fingers together and a little curled, the thumb lying along them
    p.fill(union(palm, seg(at(6, 0), at(12.6, -0.8), 4.3, 3.1)), st);
    for (const k of [-1.4, 0.6]) part(at(8, k), at(12.8, k * 0.7 - 0.8));
    p.fill(seg(at(2.5, 3.6), at(8.6, 4.4), 1.9, 1.5), st);
  }
  // a glove's seam, so white gloves read as gloves
  if (who.gloves) p.line([at(0.2, -3.8), at(0.2, 3.8)], 0.8, crease, 0.9);
  return { tip: at(6, 0), over };
}

function drawItem(p, item, [hx, hy], d) {
  if (item === 'spray') {
    p.rect(hx + 3 * d, hy - 22, hx + 15 * d, hy + 5, 3.5, { fill: 0x3f8a4a, line: INK, lw: 1.3 });
    p.rect(hx + 4.5 * d, hy - 14, hx + 13.5 * d, hy - 4, 1, { fill: 0xf4f0dc });
    p.rect(hx + 5.5 * d, hy - 29, hx + 12.5 * d, hy - 21, 2, { fill: 0xc0392b, line: INK, lw: 1.2 });
    p.rect(hx + 12 * d, hy - 28, hx + 17 * d, hy - 25, 1, { fill: 0xc0392b, line: INK, lw: 1 });
    for (let i = 0; i < 5; i++) p.circle(hx + (20 + i * 4) * d, hy - 28 - (i % 2) * 4, 1.3, { fill: 0xffffff, alpha: 0.8 });
  } else if (item === 'spoon') {
    p.limb(hx + 1 * d, hy + 6, hx + 6 * d, hy - 36, 2, 2, { fill: 0xb07a46, line: INK, lw: 1.1 });
    p.ellipse(hx + 7 * d, hy - 43, 5.5, 8, { fill: 0xc88a52, line: INK, lw: 1.3 });
    p.ellipse(hx + 6 * d, hy - 45, 2, 4, { fill: 0xe0aa72, alpha: 0.8 });
  } else if (item === 'letter') {
    p.rect(hx + 2 * d, hy - 17, hx + 28 * d, hy + 1, 1.5, { fill: PAPER, line: INK, lw: 1.3 });
    p.line([[hx + 2 * d, hy - 17], [hx + 15 * d, hy - 7], [hx + 28 * d, hy - 17]], 1, INK, 0.8);
    p.circle(hx + 15 * d, hy - 7, 3, { fill: 0xc0392b, line: 0x7a1f18, lw: 0.6 });
  } else if (item === 'ledger') {
    p.rect(hx + 1 * d, hy - 27, hx + 21 * d, hy + 4, 2, { fill: 0x2f6a48, line: INK, lw: 1.3 });
    p.rect(hx + 17.5 * d, hy - 25.5, hx + 21 * d, hy + 2.5, 1, { fill: 0xf0e8d4 });
    p.rect(hx + 5 * d, hy - 20, hx + 14 * d, hy - 16, 1, { fill: 0xe6ba4c });
    p.line([[hx + 3 * d, hy - 25], [hx + 3 * d, hy + 2]], 1, 0x1f4a32, 0.8);
  } else if (item === 'tray') {
    p.ellipse(hx + 14 * d, hy - 3, 28, 4.5, { fill: (x, y) => mix(0xf0f2f8, 0xa8aebe, clamp((y - p.Y(hy - 7)) / (8 * p.s), 0, 1)), line: INK, lw: 1.3 });
    p.ellipse(hx + 8 * d, hy - 15, 10.5, 9.5, { fill: PAPER, line: INK, lw: 1.3 });
    p.ellipse(hx + 5 * d, hy - 18, 3, 4, { fill: 0xffffff, alpha: 0.9 });
    p.circle(hx + 8 * d, hy - 25.5, 2.6, { fill: 0x8e6c9a, line: INK, lw: 0.8 });
    p.limb(hx + 17 * d, hy - 16, hx + 24 * d, hy - 23, 2, 1.4, { fill: PAPER, line: INK, lw: 1 });
    p.rect(hx + 28 * d, hy - 13, hx + 37 * d, hy - 6, 2, { fill: PAPER, line: INK, lw: 1.1 });
  } else if (item === 'dram') {
    p.rect(hx - 5.5, hy - 24, hx + 5.5, hy - 5, 2, { fill: 0xe6eef4, line: INK, lw: 1.2, alpha: 0.9 });
    p.rect(hx - 4.5, hy - 15, hx + 4.5, hy - 6, 1.5, { fill: (x, y) => mix(0xf0b040, 0xb86a1a, clamp((y - p.Y(hy - 15)) / (9 * p.s), 0, 1)) });
    p.rect(hx - 4, hy - 22, hx - 2.2, hy - 9, 0.8, { fill: 0xffffff, alpha: 0.75 });
  } else if (item === 'teacup') {
    p.ellipse(hx, hy - 4, 12, 2.8, { fill: PAPER, line: INK, lw: 1.1 });
    p.poly([[hx - 8.5, hy - 17], [hx + 8.5, hy - 17], [hx + 5.5, hy - 6], [hx - 5.5, hy - 6]], { fill: PAPER, line: INK, lw: 1.2 });
    p.circle(hx + 10.5 * d, hy - 12.5, 3.2, { fill: null, line: INK, lw: 1.2 });
    p.ellipse(hx, hy - 17, 8.5, 1.9, { fill: 0xb0703a, line: INK, lw: 0.8 });
    p.line([[hx - 6, hy - 10], [hx + 6, hy - 10]], 1.2, 0x4f7fa8, 0.8);
    for (const k of [-3, 3]) p.line(quad([hx + k, hy - 21], [hx + k + 5, hy - 29], [hx + k, hy - 37]), 1.5, 0xffffff, 0.6);
  } else if (item === 'magnify') {
    p.limb(hx, hy, hx + 9 * d, hy - 11, 2.4, 2.4, { fill: 0x6a4424, line: INK, lw: 1 });
    p.circle(hx + 18 * d, hy - 22, 12, { fill: 0xcfe6f2, line: 0xd0a850, lw: 2.6, alpha: 0.8 });
    p.line([[hx + 12 * d, hy - 27], [hx + 18 * d, hy - 31]], 2, 0xffffff, 0.85);
  }
}

// The face's outline: a round skull that narrows to a small chin.
function faceOutline(who) {
  const half = who.face === 'long'
    ? [[0, -214], [14, -211], [23, -201], [25.5, -188], [23, -175], [16.5, -164], [7.5, -157], [0, -155]]
    : [[0, -214], [14, -211], [23, -201], [26, -188], [24.5, -177], [18.5, -166.5], [9, -160], [0, -158]];
  return spline([...half, ...half.slice(1, -1).reverse().map(([x, y]) => [-x, y])], true, 5);
}

// One eye. Open, it is a white, an iris shaded dark above and bright below,
// a pupil and two lights, under a heavy upper lash; moods close or widen it.
function drawEye(p, who, mood, side) {
  const e = who.eyes;
  const sharp = e.kind === 'sharp';
  const ex = 11.5 * side;
  const ey = -181;
  const outer = (dx) => ex + side * dx;
  if (mood === 'pleased' || mood === 'triumphant') {
    p.line(quad([ex - 6.5, ey + 2], [ex, ey - 8.5], [ex + 6.5, ey + 2]), 2.2, LASH);
    if (!sharp) p.limb(outer(6.5), ey + 2, outer(9), ey + 0.6, 0.9, 0.3, { fill: LASH });
    return;
  }
  if (mood === 'calm') {
    p.line(quad([ex - 6.5, ey - 0.5], [ex, ey + 5], [ex + 6.5, ey - 0.5]), 2, LASH);
    if (!sharp) p.limb(outer(6.5), ey - 0.5, outer(9), ey - 2, 0.9, 0.3, { fill: LASH });
    return;
  }
  let rx = sharp ? 6.6 : 6.2;
  let ry = sharp ? 4.6 : 7;
  let ir = sharp ? 4.1 : 4.7;
  let iry = sharp ? 4.5 : 6;
  let lid = { exasperated: 0.42, smug: 0.4, sleepy: 0.64 }[mood] ?? 0;
  if (mood === 'observant' && side === -1 && who.hair !== 'butler') lid = 0.36;
  const shock = mood === 'alarmed';
  if (shock) (rx *= 1.1), (ry *= sharp ? 1.5 : 1.15), (ir *= 0.5), (iry = ir);
  const top = ey - ry;
  const lidY = top + 2 * ry * lid;
  const white = p.sd.ellipse(ex, ey, rx, ry);
  const open = lid ? intersect(white, p.sd.rect(ex - rx - 1, lidY, ex + rx + 1, ey + ry + 1)) : white;
  p.fill(open, { fill: 0xffffff });
  p.fill(intersect(open, p.sd.ellipse(ex, lidY, rx * 1.2, ry * 0.5)), { fill: 0xb4bbd4, alpha: 0.75 });
  const ix = ex + (mood === 'smug' ? 1.8 : 0.6);
  const iy = ey + (shock ? 0 : 0.8);
  const iris = intersect(open, p.sd.ellipse(ix, iy, ir, iry));
  const y0 = p.Y(iy - iry);
  const span = 2 * iry * p.s;
  const deep = dk(e.iris, 0.66);
  const glow = lt(e.iris, 0.28);
  p.fill(intersect(open, p.sd.ellipse(ix, iy, ir + 0.7, iry + 0.7)), { fill: dk(e.iris, 0.78) });
  p.fill(iris, { fill: (x, y) => mix(deep, glow, clamp((y - y0) / span, 0, 1) ** 1.3) });
  if (!shock) {
    p.fill(intersect(iris, p.sd.ellipse(ix, iy - 0.3, ir * 0.42, iry * 0.46)), { fill: 0x15101c });
    p.fill(intersect(iris, p.sd.ellipse(ix, iy + iry * 0.66, ir * 0.7, iry * 0.26)), { fill: lt(e.iris, 0.62), alpha: 0.8 });
  }
  const hr = shock ? 0.9 : ir * 0.34 + 0.25;
  p.fill(intersect(open, p.sd.ellipse(ix - ir * 0.42, iy - iry * 0.44, hr, hr)), { fill: 0xffffff });
  if (!shock) p.fill(intersect(open, p.sd.ellipse(ix + ir * 0.44, iy + iry * 0.36, 0.85, 0.85)), { fill: 0xffffff, alpha: 0.9 });
  if (lid) {
    const tilt = mood === 'smug' ? 1.1 : 0;
    p.limb(outer(-rx - 1), lidY + tilt, outer(rx + 1.4), lidY - tilt, 1.1, 1.3, { fill: LASH });
  } else {
    p.line(quad([ex - rx - 0.9, ey - ry * 0.15], [ex, ey - 1.85 * ry - 0.9], [ex + rx + 0.9, ey - ry * 0.15], 10), sharp ? 2 : 2.3, LASH);
    if (!sharp) p.limb(outer(rx + 0.7), ey - ry * 0.2, outer(rx + 3.2), ey - ry * 0.2 - 2.2, 1, 0.3, { fill: LASH });
  }
  p.line(quad([ex - rx * 0.55, ey + ry * 0.9], [ex, ey + ry + 1], [ex + rx * 0.55, ey + ry * 0.9]), 0.9, LASH, 0.6);
  if (who.face === 'long') {
    // the years: a line under the eye, another at its corner
    p.line([[ex - 4, ey + ry + 2.6], [ex + 3, ey + ry + 3.2]], 0.7, FACE_LINE, 0.45);
    p.line([[outer(rx + 1.6), ey + 0.6], [outer(rx + 4), ey + 2]], 0.7, FACE_LINE, 0.55);
  }
}

function drawBrows(p, who, mood) {
  // how far the inner and outer ends rise, and a lift for one brow alone
  const [inner, outerUp, lift = 0] = {
    worried: [3.5, -1.5], alarmed: [4, 4], exasperated: [-2.5, 0.5], smug: [0, 0, 3.5],
    observant: [0, 0, 4], triumphant: [-2, 2.5], pleased: [1, 1.5], calm: [0, 0.5], sleepy: [1, -1.5],
  }[mood] ?? [0, 0];
  const by = who.eyes.kind === 'sharp' ? -190.5 : -192.5;
  for (const d of [-1, 1]) {
    const up = d === 1 ? lift : 0;
    p.limb(5 * d, by - inner - up, 17.5 * d, by - outerUp - up + 1, who.browW ?? 1.5, 0.7, { fill: who.brow });
  }
}

function drawMouth(p, who, mood) {
  const y = who.mouthY;
  const inside = 0x8a2f2e;
  if (mood === 'pleased') {
    p.poly([[-5.5, y - 1.5], ...quad([5.5, y - 1.5], [0, y + 8.5], [-5.5, y - 1.5], 8).slice(0, -1)], { fill: inside, line: INK, lw: 1 });
    p.ellipse(0, y + 2.2, 2.6, 1.2, { fill: 0xf08a84 });
  } else if (mood === 'triumphant') {
    p.poly([[-7, y - 2], ...quad([7, y - 2], [0, y + 10], [-7, y - 2], 8).slice(0, -1)], { fill: inside, line: INK, lw: 1 });
    p.rect(-5.4, y - 1.6, 5.4, y + 0.2, 0.5, { fill: 0xffffff });
    p.ellipse(0, y + 2.8, 2.8, 1.2, { fill: 0xf08a84 });
  } else if (mood === 'calm') p.line(quad([-4.5, y - 0.5], [0, y + 3], [4.5, y - 0.5]), 1.4, LIP);
  else if (mood === 'worried') p.line([[-5, y + 1], [-2.5, y - 1], [0, y + 1], [2.5, y - 1], [5, y + 0.5]], 1.3, LIP);
  else if (mood === 'alarmed') p.ellipse(0, y + 0.5, 3.4, 4.2, { fill: 0x6a1f22, line: INK, lw: 1 });
  else if (mood === 'smug') p.line(quad([-4.5, y + 0.5], [1.5, y + 2.5], [6.5, y - 2.5]), 1.5, LIP);
  else if (mood === 'exasperated') p.line([[-4.5, y + 0.8], [4.5, y - 0.2]], 1.5, LIP);
  else if (mood === 'sleepy') p.ellipse(0, y + 1, 1.8, 2.2, { fill: 0x6a1f22 });
  else p.line(quad([-3.5, y], [0, y + 1.4], [3.5, y]), 1.4, LIP);
}

// A lock of hair: flat colour, a tone of shadow where `shadeIn` covers it.
function lock(p, pts, who, shadeIn) {
  const sdf = p.sd.poly(pts);
  p.fill(sdf, { fill: who.hairColor, line: INK, lw: 1.3 });
  if (shadeIn) p.fill(intersect(sdf, shadeIn), { fill: who.hairShade, alpha: 0.85 });
  return sdf;
}

// The band of light anime hair carries: a zigzag across the crown.
function shine(p, pts, color = 0xffffff, alpha = 0.85) {
  const zig = pts.flatMap(([x, y], i) => (i % 2 ? [[x, y - 1.6]] : [[x, y + 1.6]]));
  p.line(zig, 2.2, color, alpha);
}

const mirror = (pts) => pts.map(([x, y]) => [-x, y]).reverse();

// Hair behind the face.
function drawHairBack(p, who) {
  if (who.hair === 'butler') {
    lock(p, spline([[-26, -174], [-28.5, -192], [-25, -208], [-14, -218], [0, -221.5], [14, -218], [25, -208], [28.5, -192], [26, -174], [18, -170], [-18, -170]], true, 4), who, p.sd.rect(-32, -190, 32, -160));
  } else if (who.hair === 'neat') {
    lock(p, spline([[-27, -172], [-30, -192], [-26, -210], [-14, -220], [0, -223], [14, -220], [26, -210], [30, -192], [27, -172], [18, -167], [-18, -167]], true, 4), who, p.sd.rect(-32, -192, 32, -160));
  } else if (who.hair === 'flatcap') {
    const tuft = [[-21, -206], [-31, -199], [-27, -195], [-35, -188], [-28, -185], [-34, -177], [-27, -176], [-29, -168], [-22, -172], [-22, -190]];
    lock(p, tuft, who, p.sd.rect(-40, -184, 0, -160));
    lock(p, mirror(tuft), who, p.sd.rect(0, -184, 40, -160));
  } else if (who.hair === 'toque') {
    const side = [[-22, -206], [-29, -196], [-30, -182], [-27, -170], [-23, -163], [-22, -176], [-21, -196]];
    lock(p, side, who, p.sd.rect(-40, -180, 0, -150));
    lock(p, mirror(side), who, p.sd.rect(0, -180, 40, -150));
  } else if (who.hair === 'peaked') {
    const side = [[-22, -208], [-29, -198], [-29.5, -184], [-27, -174], [-23, -171], [-23, -190]];
    lock(p, side, who, p.sd.rect(-40, -186, 0, -160));
    lock(p, mirror(side), who, p.sd.rect(0, -186, 40, -160));
  }
}

// Hair, hats and whiskers in front of the face, and the shadow they cast.
function drawHairFront(p, who, face) {
  const cast = (sdf) => p.fill(intersect(face, sdf), { fill: SKIN_SHADE, alpha: 0.6 });
  if (who.hair === 'butler') {
    const front = [[-26.5, -176], [-28.5, -194], [-24.5, -208.5], [-13, -218], [0, -221.5], [13, -218.5], [24.5, -209], [28.5, -195], [26.5, -176], [24, -186], [22, -197], [16, -205], [8, -208.5], [3, -204.5], [-3, -208.5], [-12, -206], [-19, -199], [-22.5, -190], [-24, -183]];
    cast(p.sd.poly(front.map(([x, y]) => [x, y + 3.5])));
    lock(p, front, who, p.sd.rect(-32, -196, 32, -170));
    for (const [a, b, c2] of [[[-3, -208], [-10, -215], [-21, -208]], [[4, -205.5], [12, -214], [23, -205]], [[-1, -209], [2, -216], [10, -217]]]) p.line(quad(a, b, c2), 0.8, who.hairShade, 0.9);
    // one lock that will not stay swept back
    p.poly([...quad([1.5, -206.5], [9, -205], [10.5, -194], 6), ...quad([10.5, -194], [6.5, -200], [3, -203], 4).slice(1)], { fill: who.hairColor, line: INK, lw: 1 });
    shine(p, [[-17, -211], [-12, -213], [-7, -211.5], [-2, -214], [3, -212.5], [8, -214.5], [13, -212], [18, -209.5]]);
  } else if (who.hair === 'neat') {
    const bangs = [[-29, -174], [-30.5, -196], [-24, -212], [-8, -222.5], [9, -222], [24, -213], [30.5, -197], [29, -174], [26, -189], [22.5, -181], [19, -196], [13, -199.5], [8, -196], [3, -185], [0, -193.5], [-3, -186], [-7, -197], [-13, -199.5], [-18, -196], [-22, -182], [-25.5, -190]];
    cast(p.sd.poly(bangs.map(([x, y]) => [x, y + 3.5])));
    lock(p, bangs, who, p.sd.rect(-34, -197, 34, -170));
    // the cowlick
    p.poly([...quad([-3, -221], [-1, -233], [9, -237], 6), ...quad([9, -237], [4.5, -230], [4, -221], 5).slice(1)], { fill: who.hairColor, line: INK, lw: 1.2 });
    shine(p, [[-19, -208], [-14, -211], [-9, -208.5], [-4, -212], [1, -209.5], [6, -212], [11, -209], [16, -211], [20, -207.5]], 0x8a90d8, 0.9);
  } else if (who.hair === 'toque') {
    const fringe = [[-23.5, -203], [23.5, -203], [23.5, -186], [20, -183], [16.5, -196], [10, -199], [5, -196], [1.5, -187.5], [-1.5, -194.5], [-5.5, -197.5], [-12, -199], [-17, -196], [-20.5, -184], [-23.5, -188]];
    cast(p.sd.poly(fringe.map(([x, y]) => [x, y + 3])));
    lock(p, fringe, who, p.sd.rect(-30, -206, 30, -198));
    shine(p, [[-15, -197.5], [-10, -199], [-5, -197.5], [0, -199], [5, -197.5], [10, -199], [15, -197.5]], lt(who.hairColor, 0.55), 0.8);
  } else if (who.hair === 'flatcap') cast(p.sd.rect(-30, -206, 30, -193.5));
  else if (who.hair === 'peaked') cast(p.sd.rect(-30, -206, 30, -191.5));
}

function drawWhiskers(p, who) {
  if (who.beard) {
    const beard = [[-25.5, -187], [-27.5, -177], [-24, -172], [-26, -164], [-19.5, -163], [-19, -155], [-11.5, -156], [-7.5, -149], [0, -153], [7.5, -149], [11.5, -156], [19, -155], [19.5, -163], [26, -164], [24, -172], [27.5, -177], [25.5, -187], [21.5, -177], [14, -170.5], [6.5, -172.5], [0, -170], [-6.5, -172.5], [-14, -170.5], [-21.5, -177]];
    lock(p, beard, { ...who, hairColor: who.beard }, p.sd.rect(-30, -161, 30, -140));
  }
  if (who.moustache && who.hair === 'butler') {
    // a trimmed chevron
    for (const d of [-1, 1]) p.poly([[0, -170], [6.5 * d, -169.5], [12 * d, -164.5], [5.5 * d, -166], [0, -166.2]], { fill: who.moustache, line: INK, lw: 1 });
  } else if (who.moustache) {
    // a handlebar, waxed
    for (const d of [-1, 1]) p.poly(spline([[0, -170], [6 * d, -171.5], [12.5 * d, -168.5], [16.5 * d, -172.5], [15 * d, -166], [8 * d, -165], [0, -166.5]], true, 4), { fill: who.moustache, line: INK, lw: 1 });
    p.line([[-9, -169.5], [-3, -169]], 0.8, lt(who.moustache, 0.35), 0.8);
  }
}

function drawHat(p, who) {
  if (who.hair === 'flatcap') {
    const tweed = 0x8f7a54;
    const crown = p.sd.poly(spline([[-28, -198], [-28, -209], [-17, -220], [0, -224], [17, -221], [28.5, -212], [31, -200], [10, -196.5], [-12, -196]], true, 4));
    p.fill(crown, { fill: tweed, line: INK, lw: 1.4 });
    p.fill(intersect(crown, p.sd.poly([[-34, -230], [-10, -230], [-14, -208], [-6, -190], [-34, -190]])), { fill: dk(tweed, 0.3), alpha: 0.6 });
    for (let k = -4; k <= 4; k++) p.fill(intersect(crown, sdSegment(p.X(k * 8 - 5), p.Y(-196), p.X(k * 8 + 7), p.Y(-224), 0.45 * p.s)), { fill: dk(tweed, 0.35), alpha: 0.45 });
    p.poly([[2, -203], [31, -201.5], [42, -195.5], [35, -192.5], [4, -196]], { fill: dk(tweed, 0.12), line: INK, lw: 1.3 });
    p.line([[8, -200], [34, -197]], 1, lt(tweed, 0.3), 0.7);
    p.ellipse(1, -223.5, 3, 1.6, { fill: dk(tweed, 0.2), line: INK, lw: 0.9 });
  } else if (who.hair === 'toque') {
    const cloth = 0xffffff;
    const shade = 0xcdd6e6;
    const puff = union(p.sd.ellipse(-15, -226, 12.5, 12.5), p.sd.ellipse(0, -234, 15, 15), p.sd.ellipse(15, -226, 12.5, 12.5), p.sd.rect(-21, -226, 21, -208));
    p.fill(puff, { fill: cloth, line: INK, lw: 1.4 });
    p.fill(intersect(puff, p.sd.poly([[-34, -252], [-14, -252], [-10, -232], [-16, -204], [-34, -204]])), { fill: shade, alpha: 0.9 });
    for (const x of [-9, 0, 9]) p.line(quad([x, -212], [x * 1.2, -222], [x * 1.1, -232]), 0.9, shade, 0.9);
    p.rect(-23.5, -213, 23.5, -200.5, 2, { fill: cloth, line: INK, lw: 1.4 });
    p.rect(-22.5, -212, -13, -201.5, 1.5, { fill: shade, alpha: 0.9 });
  } else if (who.hair === 'peaked') {
    const crown = p.sd.poly(spline([[-28.5, -203], [-32, -214], [-21, -224], [0, -227], [21, -224], [32, -214], [28.5, -203]], true, 4));
    p.fill(crown, { fill: who.coat, line: INK, lw: 1.4 });
    p.fill(intersect(crown, p.sd.poly([[-36, -230], [-12, -230], [-16, -200], [-36, -200]])), { fill: dk(who.coat, 0.45), alpha: 0.6 });
    p.line(quad([-18, -221], [0, -225], [18, -221]), 1, lt(who.coat, 0.35), 0.7);
    p.rect(-28, -207, 28, -199.5, 1.5, { fill: dk(who.coat, 0.5), line: INK, lw: 1.2 });
    p.line([[-26, -203.2], [26, -203.2]], 1, who.buttons, 0.9);
    p.poly([[-21, -200.5], [25, -200.5], [35, -195], [29, -192], [-15, -194]], { fill: 0x15151c, line: INK, lw: 1.3 });
    p.line([[-8, -198], [24, -197.5]], 1.1, 0xffffff, 0.45);
    p.circle(0, -213.5, 4.6, { fill: who.buttons, line: 0x8a6a1a, lw: 1 });
    p.circle(-1.2, -214.8, 1.4, { fill: 0xffffff, alpha: 0.7 });
  }
}

function drawHead(p, who, mood) {
  drawHairBack(p, who);
  for (const d of [-1, 1]) {
    p.ellipse(25.5 * d, -183, 4, 6.2, { fill: SKIN, line: INK, lw: 1.2 });
    p.ellipse(25.5 * d, -183, 1.8, 3.4, { fill: SKIN_SHADE });
  }
  const face = p.sd.poly(faceOutline(who));
  p.fill(face, { fill: SKIN, line: INK, lw: 1.4 });
  // one tone of shadow down the far cheek and under the jaw
  p.fill(subtract(face, p.sd.ellipse(-4, -189, 26.5, 30)), { fill: SKIN_SHADE, alpha: 0.7 });
  drawHairFront(p, who, face);
  const happy = mood === 'pleased' || mood === 'triumphant';
  if (who.cheeks || happy) {
    for (const d of [-1, 1]) {
      p.ellipse(16.5 * d, -171.5, 5.5, 3, { fill: 0xff8a80, alpha: 0.4, soft: 3 });
      for (const k of [-1, 0, 1]) p.line([[16.5 * d + k * 2.4 - 0.8, -170], [16.5 * d + k * 2.4 + 0.8, -173]], 0.75, 0xe8604e, 0.75);
    }
  }
  drawWhiskers(p, who);
  for (const d of [-1, 1]) drawEye(p, who, mood, d);
  drawBrows(p, who, mood);
  // a nose is a short stroke and its shadow
  p.line([[1.6, -174], [3, -171.2], [1.2, -170.6]], 0.9, FACE_LINE, 0.85);
  drawMouth(p, who, mood);
  if (who.glasses) {
    for (const d of [-1, 1]) {
      p.circle(11.5 * d, -181, 8.6, { fill: 0xdfeaff, alpha: 0.2 });
      p.circle(11.5 * d, -181, 8.6, { fill: null, line: 0x1c1c2c, lw: 1.5 });
      p.line([[11.5 * d - 5, -183], [11.5 * d - 1, -187.5]], 1.3, 0xffffff, 0.8);
    }
    p.line(quad([-3, -182], [0, -184], [3, -182]), 1.3, 0x1c1c2c);
    for (const d of [-1, 1]) p.line([[20 * d, -182], [25 * d, -183.5]], 1.2, 0x1c1c2c);
  }
  drawHat(p, who);
  // Reginald, observing, raises a monocle.
  if (who.hair === 'butler' && mood === 'observant') {
    p.circle(11.5, -181, 8.4, { fill: 0xdff0ff, alpha: 0.28 });
    p.circle(11.5, -181, 8.4, { fill: null, line: 0xd8ac44, lw: 1.7 });
    p.line([[7, -183], [10.5, -187]], 1.2, 0xffffff, 0.85);
    p.line(quad([19, -177], [27, -164], [20, -146]), 0.9, 0xd8ac44);
  }
}

const TORSO = [[-9, -153], [9, -153], [21, -148.5], [24, -139], [20, -120], [16.5, -102], [18, -90], [-18, -90], [-16.5, -102], [-20, -120], [-24, -139], [-21, -148.5]];

function drawPerson(p, whoId, mood, pose) {
  const who = PEOPLE[whoId];
  const ol = { line: INK, lw: 1.4 };
  const shade = who.shade ?? dk(who.coat, 0.5);
  p.ellipse(0, 1, 34, 6, { fill: 0x000000, alpha: 0.3, soft: 6 });
  // coat tails behind the legs
  if (who.outfit === 'tailcoat') for (const d of [-1, 1]) p.poly([[4 * d, -98], [21 * d, -98], [26 * d, -60], [18 * d, -42], [9 * d, -60]], { fill: dk(who.coat, 0.25), ...ol });
  // legs, creased, and shoes
  for (const d of [-1, 1]) {
    p.limb(8.5 * d, -93, 9 * d, -50, 8.6, 7, { fill: who.trousers, ...ol });
    p.limb(9 * d, -50, 9.5 * d, -11, 7, 5.6, { fill: who.trousers, ...ol });
    p.circle(9 * d, -50, 6.5, { fill: who.trousers });
    p.line([[11 * d, -86], [11.5 * d, -14]], 0.9, lt(who.trousers, 0.25), 0.7);
    p.line([[4.5 * d, -84], [5.5 * d, -16]], 2.2, dk(who.trousers, 0.5), 0.35);
    if (who.boots) {
      p.limb(9.5 * d, -32, 9.5 * d, -9, 7.4, 6.6, { fill: who.shoes, ...ol });
      p.rect(2 * d, -36, 17 * d, -31, 1.5, { fill: lt(who.shoes, 0.18), ...ol, lw: 1.1 });
    }
    p.ellipse(12.5 * d, -4.5, 11.5, 5.2, { fill: who.shoes, ...ol });
    p.ellipse(15.5 * d, -6.5, 4.2, 1.3, { fill: 0xffffff, alpha: 0.4 });
  }
  // neck, in the jaw's shadow
  p.rect(-5.5, -163, 5.5, -146, 2, { fill: SKIN_SHADE, ...ol });
  p.rect(-1, -160, 4.5, -148, 1.5, { fill: SKIN, alpha: 0.8 });
  const torso = p.sd.poly(TORSO);
  p.fill(torso, { fill: who.coat, ...ol });
  const inTorso = (pts, style) => p.fill(intersect(torso, p.sd.poly(pts)), style);
  const shadow = () => inTorso([[-30, -157], [-9, -157], [-12, -122], [-7, -88], [-30, -88]], { fill: shade, alpha: 0.5 });
  if (who.outfit === 'tailcoat' || who.outfit === 'suit') {
    inTorso([[-9.5, -154], [9.5, -154], [11.5, -98], [0, -88], [-11.5, -98]], { fill: who.vest, line: INK, lw: 1.1 });
    p.poly([[-7.5, -153.5], [7.5, -153.5], [0, -126]], { fill: who.shirt, line: INK, lw: 1 });
    shadow();
    for (const y of [-118, -108, -98]) p.circle(0, y, 1.5, { fill: 0xe8dcb4, line: INK, lw: 0.6 });
    for (const d of [-1, 1]) p.poly([[-9 * d, -153.5], [-16 * d, -150.5], [-13 * d, -132], [-3.5 * d, -110], [-8 * d, -134]].map(([x, y]) => [-x, y]), { fill: lt(who.coat, 0.13), line: INK, lw: 1 });
    for (const d of [-1, 1]) p.poly([[7.5 * d, -155.5], [1 * d, -150], [8.5 * d, -146.5]], { fill: 0xffffff, line: INK, lw: 0.9 });
    if (who.outfit === 'tailcoat') {
      for (const d of [-1, 1]) p.poly([[0, -150], [9 * d, -155], [9.5 * d, -145]], { fill: who.tie, line: INK, lw: 1 });
      p.circle(0, -150, 2.4, { fill: dk(who.tie, 0.2), line: INK, lw: 0.9 });
      // a watch chain and a pocket square
      p.line(quad([-9, -106], [-2, -99], [6, -105]), 0.9, 0xe6ba4c);
      p.poly([[12, -134], [18.5, -135.5], [18, -130], [12.5, -129]], { fill: 0xffffff, line: INK, lw: 0.7 });
    } else p.poly([[-2.4, -150.5], [2.4, -150.5], [3.6, -128], [0, -122], [-3.6, -128]], { fill: who.tie, line: INK, lw: 0.9 });
  } else if (who.outfit === 'uniform') {
    p.poly([[-6.5, -153.5], [6.5, -153.5], [0, -140]], { fill: who.shirt, line: INK, lw: 1 });
    p.poly([[-2, -151], [2, -151], [2.6, -143], [0, -140.5], [-2.6, -143]], { fill: who.tie, line: INK, lw: 0.8 });
    shadow();
    for (const d of [-1, 1]) p.poly([[6.5 * d, -155], [1 * d, -150], [8 * d, -146.5]], { fill: lt(who.coat, 0.15), line: INK, lw: 0.9 });
    p.line([[1, -140], [2.5, -92]], 0.9, dk(who.coat, 0.5), 0.9);
    for (const y of [-134, -121, -108]) for (const d of [-1, 1]) {
      p.circle(7.5 * d, y, 2.1, { fill: who.buttons, line: 0x7a5a14, lw: 0.7 });
      p.circle(7.5 * d - 0.6, y - 0.7, 0.7, { fill: 0xffffff, alpha: 0.8 });
    }
    inTorso([[-30, -103], [30, -103], [30, -97], [-30, -97]], { fill: 0x15151c, line: INK, lw: 0.9 });
    p.rect(-3.5, -104, 3.5, -96, 1, { fill: who.buttons, line: 0x7a5a14, lw: 0.8 });
    p.line([[-20, -148], [17, -100]], 4, who.satchel);
    p.line([[-20, -148], [17, -100]], 1, dk(who.satchel, 0.4), 0.6);
    p.rect(8, -104, 31, -82, 3.5, { fill: who.satchel, ...ol });
    p.poly([[8, -104], [31, -104], [31, -95], [19.5, -90], [8, -95]], { fill: lt(who.satchel, 0.12), line: INK, lw: 1 });
    p.circle(19.5, -92, 1.8, { fill: who.buttons, line: INK, lw: 0.6 });
  } else if (who.outfit === 'jacket') {
    inTorso([[-8, -155], [8, -155], [9, -88], [-9, -88]], { fill: who.shirt, line: INK, lw: 1 });
    shadow();
    for (const d of [-1, 1]) {
      p.line([[5 * d, -153], [6.5 * d, -100]], 2, 0x8a4a2a);
      p.poly([[7 * d, -155.5], [1 * d, -149.5], [8.5 * d, -146]], { fill: who.shirt, line: INK, lw: 0.9 });
      p.rect(11 * d, -116, 19 * d, -106, 1.5, { fill: dk(who.coat, 0.15), line: INK, lw: 0.9 });
    }
    for (const y of [-140, -128, -116]) p.circle(0, y, 1.2, { fill: 0xb8a888 });
    inTorso([[-30, -100], [30, -100], [30, -93.5], [-30, -93.5]], { fill: who.belt, line: INK, lw: 0.9 });
    p.rect(-3.5, -101, 3.5, -92.5, 1, { fill: 0xe6ba4c, line: 0x7a5a14, lw: 0.8 });
  } else if (who.outfit === 'chef') {
    shadow();
    p.line([[3, -150], [5, -104]], 0.9, shade, 1);
    for (const y of [-138, -127, -116]) for (const d of [-1, 1]) p.circle(1.5 + 7 * d, y, 1.8, { fill: who.buttons, line: INK, lw: 0.6 });
    // a neckerchief, knotted
    p.poly([[-9.5, -155], [9.5, -155], [5, -148], [0, -145.5], [-5, -148]], { fill: 0xd8443a, line: INK, lw: 1 });
    p.poly([[-1.5, -147], [1.5, -147], [4.5, -138], [0, -140], [-3.5, -138]], { fill: 0xc03a30, line: INK, lw: 0.9 });
    // the apron, tied at the waist
    p.poly([[-17.5, -105], [17.5, -105], [20, -54], [-20, -54]], { fill: who.apron, ...ol, lw: 1.2 });
    p.poly([[-17.5, -105], [-9, -105], [-10, -54], [-20, -54]], { fill: shade, alpha: 0.55 });
    p.rect(-17.5, -106.5, 17.5, -102, 1, { fill: lt(who.apron, 0.5), line: INK, lw: 0.9 });
    p.rect(2, -90, 14, -76, 1.5, { fill: null, line: 0x9aa8bc, lw: 0.9 });
  }
  // light along the near shoulder
  p.line([[10, -151], [20, -147.5], [22.5, -139]], 1, lt(who.coat, 0.4), who.outfit === 'chef' ? 0 : 0.55);
  const [left, right] = POSE_ARMS[pose];
  if (right !== 'face') {
    drawHead(p, who, mood);
    drawArm(p, who, -1, left);
    const hand = drawArm(p, who, 1, right);
    const item = pose === 'stand' ? who.item : { tray: 'tray', dram: 'dram', teacup: 'teacup', magnify: 'magnify' }[pose];
    if (item) drawItem(p, item, hand.tip, 1);
    if (item) hand.over?.();
  } else {
    drawArm(p, who, -1, left);
    drawHead(p, who, mood);
    drawArm(p, who, 1, right);
  }
}

// Haggis. Sits, sleeps or stalks; never employed.
function drawCat(p, mood, action = 'sitting') {
  const F = 0xd8823a;
  const f = 0xa8561e;
  const cream = 0xf6dcb6;
  p.ellipse(0, 1, 30, 5, { fill: 0x000000, alpha: 0.25, soft: 5 });
  if (action === 'sleeping') {
    p.line(quad([26, -6], [40, -2], [30, 4]), 7, F);
    p.ellipse(0, -14, 30, 15, { fill: F, line: INK, lw: 1.5 });
    p.circle(-22, -18, 12, { fill: F, line: INK, lw: 1.5 });
    for (const d of [-1, 1]) p.poly([[-22 + d * 9, -24], [-22 + d * 6, -36], [-22 + d * 1, -28]], { fill: F, line: INK, lw: 1.3 });
    for (const d of [-1, 1]) p.line(quad([-22 + d * 5 - 3, -19], [-22 + d * 5, -16], [-22 + d * 5 + 3, -19]), 1.6, INK);
    for (const x of [-6, 4, 14]) p.line([[x, -28], [x + 3, -18]], 2.5, f, 0.8);
    return;
  }
  if (action === 'stalking') {
    p.line(quad([24, -18], [44, -30], [40, -50]), 7, F);
    p.ellipse(4, -18, 26, 12, { fill: F, line: INK, lw: 1.5 });
    for (const x of [-14, 18]) p.limb(x, -12, x - 2, 0, 4, 4, { fill: F, line: INK, lw: 1.2 });
    p.circle(-26, -20, 12, { fill: F, line: INK, lw: 1.5 });
    for (const d of [-1, 1]) p.poly([[-26 + d * 9, -26], [-26 + d * 7, -40], [-26 + d * 1, -30]], { fill: F, line: INK, lw: 1.3 });
    for (const d of [-1, 1]) p.ellipse(-26 + d * 5, -21, 2.6, 3.4, { fill: 0x7ac050, line: INK, lw: 0.8 });
    for (const x of [-2, 8, 18]) p.line([[x, -29], [x + 2, -20]], 2.5, f, 0.8);
    return;
  }
  p.line(quad([16, -6], [40, -8], [36, -36]), 7, F);
  p.ellipse(0, -24, 20, 24, { fill: F, line: INK, lw: 1.6 });
  p.ellipse(0, -20, 10, 15, { fill: cream });
  for (const d of [-1, 1]) p.ellipse(9 * d, -3, 7, 5, { fill: F, line: INK, lw: 1.2 });
  p.circle(0, -58, 17, { fill: F, line: INK, lw: 1.6 });
  for (const d of [-1, 1]) p.poly([[13 * d, -66], [11 * d, -84], [2 * d, -72]], { fill: F, line: INK, lw: 1.4 });
  for (const d of [-1, 1]) p.poly([[11 * d, -70], [10 * d, -79], [5 * d, -72]], { fill: 0xf0a0a0 });
  for (const x of [-6, 0, 6]) p.line([[x, -74], [x, -68]], 2, f, 0.8);
  for (const d of [-1, 1]) {
    if (mood === 'pleased' || mood === 'calm' || mood === 'sleepy') p.line(quad([6 * d - 4, -58], [6 * d, -62], [6 * d + 4, -58]), 1.8, INK);
    else {
      p.ellipse(6.5 * d, -59, 4.4, mood === 'alarmed' ? 5.6 : 4.8, { fill: (x, y) => mix(0x3f8a3a, 0xb8e070, clamp((y - p.Y(-64)) / (10 * p.s), 0, 1)), line: INK, lw: 1.1 });
      p.ellipse(6.5 * d, -59, 1.2, 3.6, { fill: INK });
      p.circle(6.5 * d - 1.6, -61.2, 1.2, { fill: 0xffffff });
      if (mood === 'smug' || mood === 'exasperated') p.rect(6.5 * d - 5.4, -66, 6.5 * d + 5.4, -60, 1, { fill: F }), p.line([[6.5 * d - 5, -60], [6.5 * d + 5, -60]], 1.3, INK);
    }
  }
  p.poly([[-2.5, -52], [2.5, -52], [0, -49]], { fill: 0xe07a80 });
  for (const d of [-1, 1]) for (const k of [-2, 2]) p.line([[4 * d, -50], [20 * d, -50 + k * 1.5]], 0.8, INK, 0.7);
}

// ---- marks around a head --------------------------------------------------

function drawFx(c, fx, hx, top, s) {
  const r = (n) => n * s;
  const R = hx + r(36);
  const L = hx - r(36);
  if (fx === 'sweat') {
    for (const [x, y, k] of [[R, top + r(26), 1], [L, top + r(40), 0.8]]) shape(c, [x - 12, y - 16, x + 12, y + 12], union(sdCircle(x, y, r(5) * k), sdPolygon([[x - r(4.6) * k, y - r(1)], [x, y - r(13) * k], [x + r(4.6) * k, y - r(1)]])), { fill: 0x8ad0f0, line: 0x2a6a9a, lw: 1.2 });
  } else if (fx === 'sparkle') {
    for (const [x, y, k] of [[L - r(4), top + r(6), 1], [R + r(4), top + r(30), 0.8], [R - r(10), top - r(14), 0.6]]) {
      const a = r(12) * k;
      const b = r(3) * k;
      shape(c, [x - a, y - a, x + a, y + a], sdPolygon([[x, y - a], [x + b, y - b], [x + a, y], [x + b, y + b], [x, y + a], [x - b, y + b], [x - a, y], [x - b, y - b]]), { fill: 0xffe070, line: 0xc89a20, lw: 1 });
    }
  } else if (fx === 'exclaim' || fx === 'question') {
    const ch = fx === 'exclaim' ? '!' : '?';
    letter(c, 'display', ch, R - 4, top - r(8), fx === 'exclaim' ? 0xe0402e : 0x3a7ac8, { outline: 2, outlineColor: 0xffffff });
  } else if (fx === 'zzz') {
    letter(c, 'display', 'Z', R - 4, top - r(4), 0x6a7aa8, { outline: 2, outlineColor: 0xffffff });
    letter(c, 'body', 'z', R + 16, top - r(18), 0x6a7aa8, { outline: 1, outlineColor: 0xffffff });
  } else if (fx === 'steam') {
    for (const d of [-1, 1]) for (const [k, dy, rr] of [[1, -4, 6], [1.4, -18, 8], [1.2, -34, 6]]) {
      const x = hx + d * r(26) * k;
      const y = top + r(dy);
      shape(c, [x - 14, y - 14, x + 14, y + 14], sdCircle(x, y, r(rr)), { fill: 0xf4f2ee, line: 0xb8b4ac, lw: 1 });
    }
  } else if (fx === 'hearts') {
    for (const [x, y, k] of [[R, top + r(10), 1], [R + r(14), top - r(12), 0.7]]) {
      const a = r(6) * k;
      shape(c, [x - 2 * a, y - 2 * a, x + 2 * a, y + 2 * a], union(sdCircle(x - a * 0.7, y, a), sdCircle(x + a * 0.7, y, a), sdPolygon([[x - a * 1.6, y + a * 0.3], [x + a * 1.6, y + a * 0.3], [x, y + a * 2]])), { fill: 0xe8505a, line: 0x9a2a30, lw: 1 });
    }
  } else if (fx === 'notes') {
    for (const [x, y] of [[R, top + r(14)], [R + r(14), top - r(6)]]) {
      shape(c, [x - 10, y - 30, x + 14, y + 8], union(sdEllipse(x, y, r(5), r(3.8)), sdSegment(x + r(4.4), y, x + r(4.4), y - r(20), r(1.2)), sdSegment(x + r(4.4), y - r(20), x + r(11), y - r(14), r(1.4))), { fill: INK });
    }
  } else if (fx === 'gloom') {
    const y = top - r(26);
    shape(c, [hx - r(40), y - r(24), hx + r(40), y + r(14)], union(sdCircle(hx - r(14), y, r(12)), sdCircle(hx + r(2), y - r(8), r(15)), sdCircle(hx + r(18), y, r(11)), sdRect(hx - r(24), y, hx + r(26), y + r(10), r(5))), { fill: 0x6b7286, line: 0x3a3e4e, lw: 1.2 });
    for (const dx of [-14, -2, 10, 20]) shape(c, [0, 0, W, H], sdSegment(hx + r(dx), y + r(16), hx + r(dx - 3), y + r(26), r(1.1)), { fill: 0x7ab8e0 });
  }
}

// ---- balloons -------------------------------------------------------------

const LINE_H = 19;
const PAD_X = 12;
const PAD_Y = 9;

function balloonShapeSdf(b) {
  const { x0, y0, x1, y1, style, tx, ty } = b;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  if (style === 'think') {
    const parts = [sdRect(x0, y0, x1, y1, 16)];
    for (let x = x0 + 14; x <= x1 - 10; x += 22) parts.push(sdCircle(x, y0 + 4, 12), sdCircle(x + 8, y1 - 4, 12));
    for (let y = y0 + 14; y <= y1 - 10; y += 18) parts.push(sdCircle(x0 + 4, y, 11), sdCircle(x1 - 4, y, 11));
    return union(...parts);
  }
  if (style === 'shout') {
    const pts = [];
    const rx = (x1 - x0) / 2 + 16;
    const ry = (y1 - y0) / 2 + 14;
    const n = 26;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const k = i % 2 ? 1 : 0.84;
      pts.push([cx + Math.cos(a) * rx * k * (i % 2 ? 1.06 : 1), cy + Math.sin(a) * ry * k * (i % 2 ? 1.12 : 1)]);
    }
    const body = union(sdPolygon(pts), sdRect(x0 - 2, y0 - 2, x1 + 2, y1 + 2, 6));
    const tail = sdPolygon([[tx - 10, y1 - 4], [tx + 2, y1 - 4], [tx + 8, (y1 + ty) / 2], [tx - 2, (y1 + ty) / 2 + 2], [tx + 2, ty]]);
    return union(body, tail);
  }
  const body = sdRect(x0, y0, x1, y1, 14);
  const bx = clamp(tx, x0 + 16, x1 - 16);
  const tail = sdPolygon(quad([bx - 9, y1 - 6], [bx - 4, (y1 + ty) / 2], [tx, ty], 8).concat(quad([tx, ty], [bx + 6, (y1 + ty) / 2], [bx + 9, y1 - 6], 8).slice(1)));
  return union(body, tail);
}

function paintBalloon(c, b) {
  const sdf = balloonShapeSdf(b);
  const box = [b.x0 - 30, b.y0 - 30, b.x1 + 30, Math.max(b.y1, b.ty) + 8];
  const fill = b.style === 'shout' ? 0xfff6c8 : PAPER;
  const line = b.style === 'shout' ? 0xb0302a : INK;
  shape(c, [box[0] + 4, box[1] + 5, box[2] + 4, box[3] + 5], (x, y) => sdf(x - 3, y - 4), { fill: 0x000000, soft: 5, alpha: 0.22 });
  const dash = b.style === 'whisper' ? (x, y) => (Math.floor((x + y) / 6) % 2 ? 1 : 0.15) : undefined;
  shape(c, box, sdf, { fill, line, lw: 2.2, dash });
  if (b.style === 'think') {
    const dx = b.tx - (b.x0 + b.x1) / 2;
    for (const [t, r] of [[0.35, 6], [0.7, 4]]) {
      const x = clamp(b.tx, b.x0 + 20, b.x1 - 20) * (1 - t) + b.tx * t + dx * 0;
      const y = b.y1 + (b.ty - b.y1) * t + 4;
      shape(c, [x - r - 4, y - r - 4, x + r + 4, y + r + 4], sdCircle(x, y, r), { fill, line, lw: 2 });
    }
  }
  const color = b.style === 'shout' ? 0x9a2420 : b.style === 'whisper' ? 0x6e6a74 : INK;
  b.lines.forEach((l, i) => {
    const w = measure('body', l);
    letter(c, 'body', l, Math.round((b.x0 + b.x1) / 2 - w / 2), b.y0 + PAD_Y + i * LINE_H - 1, color);
  });
}

function paintCaption(c, lines) {
  const w = Math.max(...lines.map(l => measure('caption', l)));
  const x0 = 12;
  const y0 = 12;
  const x1 = x0 + w + 20;
  const y1 = y0 + lines.length * 17 + 12;
  shape(c, [x0 + 3, y0 + 4, x1 + 3, y1 + 4], sdRect(x0 + 3, y0 + 4, x1 + 3, y1 + 4, 4), { fill: 0x000000, soft: 4, alpha: 0.2 });
  shape(c, [x0, y0, x1, y1], sdRect(x0, y0, x1, y1, 4), { fill: 0xf7e6a8, line: INK, lw: 1.8 });
  lines.forEach((l, i) => letter(c, 'caption', l, x0 + 10, y0 + 6 + i * 17, INK));
  return y1;
}

function paintSfx(c, text, cx, cy) {
  const w = measure('display', text);
  const rx = w / 2 + 22;
  const ry = 30;
  const pts = [];
  const n = 22;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + 0.1;
    const k = i % 2 ? 1.18 : 0.86;
    pts.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k]);
  }
  shape(c, boxOf(pts), sdPolygon(pts), { fill: (x, y) => mix(0xffe066, 0xff9a2a, clamp(Math.hypot((x - cx) / rx, (y - cy) / ry), 0, 1)), line: 0xb0302a, lw: 2.2 });
  letter(c, 'display', text, Math.round(cx - w / 2), Math.round(cy - 16), 0xffffff, { outline: 2, outlineColor: 0xa82420 });
  return [cx - rx * 1.2, cy - ry * 1.2, cx + rx * 1.2, cy + ry * 1.2];
}

// ---- pictures -------------------------------------------------------------

// A pose has a sprite of its own; standing, the moods that move more than the
// face have one too, and the rest stand as they are.
const MOOD_SPRITES = { worried: 'worried', alarmed: 'alarmed', smug: 'smug', exasperated: 'exasperated', sleepy: 'sleepy', triumphant: 'cheer' };

function spriteName(who, mood, pose) {
  const name = `${who}-${pose !== 'stand' ? pose : MOOD_SPRITES[mood] ?? 'stand'}`;
  return SPRITES[name] ? name : SPRITES[`${who}-stand`] ? `${who}-stand` : null;
}

const spritePath = (name) => `assets/cast/${name}.png`;
const catPath = (act) => `assets/cat/${act}.png`;
// Cast in a panel, the cat acts his mood; left alone he sits.
const CAT_MOODS = { sleepy: 'sleep', alarmed: 'alarmed', calm: 'loaf', pleased: 'groom' };
const catAct = (mood) => CAT_MOODS[mood] ?? 'sit';
// The pictures drawn in profile face left; the rest face the reader.
const CAT_PROFILES = ['stalk', 'stretch', 'walk', 'alarmed'];
// The drawn cat sits 88 units tall; his sitting picture is CAT_SIT pixels.
const CAT_SCALE = 88 / CAT_SIT;
const backdropPath = (scene) => `assets/bg/${scene}.png`;

// The picture files a script draws from, as paths inside the mod's folder.
// The caller reads and decodes them (png.js) and passes them back keyed by
// these paths; any it leaves out is drawn as shapes instead.
export function picturesFor(spec) {
  const paths = new Set();
  for (const panel of Array.isArray(spec?.panels) ? spec.panels.slice(0, 3) : []) {
    if (BACKDROPS[panel?.scene]) paths.add(backdropPath(panel.scene));
    for (const m of Array.isArray(panel?.cast) ? panel.cast : []) {
      if (m?.who === 'cat') {
        paths.add(catPath(catAct(m.mood)));
        continue;
      }
      const name = spriteName(m?.who, MOODS.includes(m?.mood) ? m.mood : 'neutral', POSES.includes(m?.pose) ? m.pose : 'stand');
      if (name) paths.add(spritePath(name));
    }
  }
  const cameo = catCameo(spec);
  if (cameo.panel >= 0) paths.add(catPath(cameo.act));
  return [...paths].filter(path => !path.startsWith('assets/cat/') || CATS[path.slice(11, -4)]);
}

// A picture is used only when it is the one the index describes.
function picture(pictures, path, [width, height]) {
  const pic = pictures?.[path];
  return pic && pic.width === width && pic.height === height && pic.rgba?.length === width * height * 4 ? pic : null;
}

// A backdrop is wider than a panel, so each panel shows its own stretch of the room.
function paintBackdrop(c, pic, pan) {
  if (dry) return;
  const x0 = Math.round(clamp(pan, 0, 1) * Math.max(0, pic.width - W));
  for (let y = 0; y < H; y++) {
    const sy = Math.min(y, pic.height - 1);
    for (let x = 0; x < W; x++) {
      const k = (sy * pic.width + Math.min(x0 + x, pic.width - 1)) * 4;
      const i = (y * W + x) * 3;
      c.px[i] = pic.rgba[k];
      c.px[i + 1] = pic.rgba[k + 1];
      c.px[i + 2] = pic.rgba[k + 2];
    }
  }
}

// Paint a sprite at `scale`, its centre line on `x` and its crown on `top`,
// mirrored when `flip` is set so the figure faces the other way.
function paintSprite(c, pic, [width, , centre, crown], x, top, scale, flip) {
  if (dry) return;
  const left = x - (flip ? width - centre : centre) * scale;
  const up = top - crown * scale;
  const { width: sw, height: sh, rgba } = pic;
  const x0 = Math.max(0, Math.floor(left));
  const x1 = Math.min(W, Math.ceil(left + sw * scale));
  const y0 = Math.max(0, Math.floor(up));
  const y1 = Math.min(H, Math.ceil(up + sh * scale));
  for (let y = y0; y < y1; y++) {
    const fy = (y + 0.5 - up) / scale - 0.5;
    const ya = Math.floor(fy);
    const ty = fy - ya;
    for (let px = x0; px < x1; px++) {
      const across = (px + 0.5 - left) / scale - 0.5;
      const fx = flip ? sw - 1 - across : across;
      const xa = Math.floor(fx);
      const tx = fx - xa;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let j = 0; j < 2; j++) {
        const sy = ya + j;
        if (sy < 0 || sy >= sh) continue;
        for (let i = 0; i < 2; i++) {
          const sx = xa + i;
          if (sx < 0 || sx >= sw) continue;
          const k = (sy * sw + sx) * 4;
          const wgt = (i ? tx : 1 - tx) * (j ? ty : 1 - ty) * rgba[k + 3] / 255;
          r += rgba[k] * wgt;
          g += rgba[k + 1] * wgt;
          b += rgba[k + 2] * wgt;
          a += wgt;
        }
      }
      if (a <= 0.004) continue;
      const o = (y * W + px) * 3;
      c.px[o] = r + c.px[o] * (1 - a);
      c.px[o + 1] = g + c.px[o + 1] * (1 - a);
      c.px[o + 2] = b + c.px[o + 2] * (1 - a);
    }
  }
}

// Paint the cat's picture with his paws on `base` and his middle on `x`, the
// size the drawn cat would be at `s`. A profile always faces into the panel.
// False when the picture was not handed in, and the caller draws him instead.
function paintCat(c, pictures, act, x, base, s) {
  const pic = CATS[act] && picture(pictures, catPath(act), CATS[act]);
  if (!pic) return false;
  const [width, height] = CATS[act];
  const scale = s * CAT_SCALE;
  pen(c, x, base, s, false).ellipse(0, 0, width * CAT_SCALE * 0.46, 5, { fill: 0x000000, alpha: 0.28, soft: 5 });
  paintSprite(c, pic, [width, height, width / 2, 0], x, base + 3 * s - height * scale, scale, CAT_PROFILES.includes(act) && x < W / 2);
  return true;
}

// ---- panel ----------------------------------------------------------------

function speakingOrder(panel) {
  const cast = Array.isArray(panel?.cast) ? panel.cast : [];
  const says = Array.isArray(panel?.say) ? panel.say : [];
  const first = (m) => {
    const i = says.findIndex(s => s?.who === m?.who);
    return i === -1 ? says.length : i;
  };
  return cast.map((m, i) => [m, i]).sort((a, b) => first(a[0]) - first(b[0]) || a[1] - b[1]).map(([m]) => m);
}


// People stand close to the reader, cut off above the knee by the panel's
// edge: the size that lets a face act. Heads top out on one line, a shorter
// person's a little lower, so the balloons above keep the room they had.
const STAGE = 1.5;
// Where a head of full height tops out, and the room a tall hat takes above it.
const HEAD_LINE = FLOOR + 6 - 214;

export function illustratePanel(panel, label = 'panel', opts = {}) {
  const problems = [];
  const c = canvas();
  const painter = SCENES[panel?.scene];
  if (!painter) problems.push(`${label}: unknown scene "${panel?.scene}" (use one of ${SCENE_IDS.join(', ')})`);
  const time = TIMES.includes(panel?.time) ? panel.time : TIMES.includes(opts.time) ? opts.time : 'day';
  const shot = SHOTS.includes(panel?.shot) ? panel.shot : 'wide';
  const rand = rng(hashString(`${opts.seed ?? ''}|${label}|${panel?.scene}`));
  const backdrop = painter && BACKDROPS[panel.scene] ? picture(opts.pictures, backdropPath(panel.scene), BACKDROPS[panel.scene]) : null;
  if (backdrop) paintBackdrop(c, backdrop, rng(hashString(`${opts.seed ?? ''}|${label}|${panel.scene}|pan`))());
  else (painter ?? SCENES.fireside)(c, { count: Number(panel?.count) || undefined, time, rand, burning: true });

  const cast = speakingOrder(panel).filter(m => CAST_IDS.includes(m?.who)).slice(0, 2);
  const two = cast.length === 2;
  const closeUp = shot !== 'wide' && cast.length === 1;
  if (closeUp && shot === 'dramatic') {
    // speed lines from the face, over the room
    const cx = W / 2;
    const cy = 250;
    shape(c, [0, 0, W, H], (x, y) => {
      const a = Math.atan2(y - cy, x - cx);
      return (Math.floor(((a + Math.PI) / (Math.PI * 2)) * 36) % 2 ? -1 : 1) * 2;
    }, { fill: (x, y) => mix(0xfff1d0, 0xe08a3a, clamp(Math.hypot(x - cx, y - cy) / 300, 0, 1)) });
    shape(c, [0, 0, W, H], sdCircle(cx, cy, 120), { fill: 0xfff6e0, soft: 80, alpha: 0.7 });
  } else if (closeUp) {
    shape(c, [0, 0, W, H], sdRect(0, 0, W, H), { fill: 0xf4ece0, alpha: 0.35 });
  }
  const placed = [];
  cast.forEach((m, i) => {
    const mood = MOODS.includes(m.mood) ? m.mood : 'neutral';
    const pose = POSES.includes(m.pose) ? m.pose : 'stand';
    const s = m.who === 'cat' ? (closeUp ? 2.3 : 1.4) : (closeUp ? 2.6 : STAGE) * PEOPLE[m.who].height;
    const x = closeUp ? W / 2 : two ? (i === 0 ? 94 : 266) : 124;
    const base = m.who === 'cat' ? (closeUp ? 250 + 45 * s : FLOOR + 6) : closeUp ? 262 + 186 * s : HEAD_LINE + 214 * (1 - PEOPLE[m.who].height) - (PEOPLE[m.who].hat ?? 0) - PEOPLE[m.who].top * s;
    const flip = two && i === 1;
    const p = pen(c, x, base, s, flip);
    let top;
    if (m.who === 'cat') {
      // His head is where the index says that picture's is, handed in or
      // not, and the drawn stand-in takes the same shape (curled up, on all
      // fours, sitting), so the balloon's tail finds him either way.
      const act = catAct(mood);
      if (!paintCat(c, opts.pictures, act, x, base, s)) drawCat(p, mood, CAT_SHAPES[act] ?? 'sitting');
      top = base - (CATS[act]?.[1] ?? CAT_SIT) * CAT_SCALE * s;
    } else {
      top = base + PEOPLE[m.who].top * s;
      const name = spriteName(m.who, mood, pose);
      const sprite = name && picture(opts.pictures, spritePath(name), SPRITES[name]);
      // The sprite stands where the drawn figure would: same crown, same
      // centre line, the same height from crown to sole.
      if (sprite) paintSprite(c, sprite, SPRITES[name], x, top, (closeUp ? 2.6 : STAGE) * -PEOPLE.reginald.top / STATURE, flip);
      else drawPerson(p, m.who, mood, pose);
    }
    placed.push({ who: m.who, x, top: Math.max(top, 6), s, fx: FX.includes(m.fx) ? m.fx : undefined });
  });

  // The painted garden is already overrun; the drawn one gets its pests here.
  if (panel?.scene === 'garden-pests' && !closeUp && !backdrop) {
    const n = clamp(Number(panel?.count) || 3, 1, 6);
    const spots = [[320, FLOOR + 14], [40, FLOOR + 22], [200, FLOOR + 10], [150, FLOOR + 26], [300, FLOOR - 70], [250, FLOOR - 92]];
    for (let i = 0; i < n; i++) pest(c, spots[i][0], spots[i][1], 1.1);
  }
  if (opts.cameo && !closeUp && !cast.some(m => m.who === 'cat')) {
    // In the foreground, clear of whoever is standing there.
    const cx = two ? 180 : 290;
    const asleep = opts.cameo === 'sleep';
    // Drawn, he keeps the picture's place and size.
    if (!paintCat(c, opts.pictures, opts.cameo, cx, FLOOR + 16, 1.3)) {
      const action = CAT_SHAPES[opts.cameo] ?? 'sitting';
      drawCat(pen(c, cx, FLOOR + 16, 1.3, false), action === 'sleeping' ? 'sleepy' : 'smug', action);
    }
    if (asleep) letter(c, 'body', 'z', cx + 34, FLOOR - 50, 0x6a7aa8, { outline: 1, outlineColor: 0xffffff });
  }
  for (const p of placed) if (p.fx) drawFx(c, p.fx, p.x, p.top, closeUp ? 1.7 : 1.25);
  grade(c, time);

  // words
  let top = 12;
  if (panel?.caption) {
    const lines = wrapText('caption', panel.caption, W - 48);
    top = paintCaption(c, lines) + 10;
  }
  const says = (Array.isArray(panel?.say) ? panel.say : []).filter(s => placed.some(p => p.who === s?.who));
  const balloons = says.map((s, i) => {
    const sp = placed.find(p => p.who === s.who);
    const maxW = says.length === 2 ? 196 : 260;
    const lines = wrapText('body', s.text, maxW - 2 * PAD_X);
    const w = Math.max(...lines.map(l => measure('body', l)), 30) + 2 * PAD_X;
    const h = lines.length * LINE_H + 2 * PAD_Y - 2;
    const style = BALLOON_STYLES.includes(s.style) ? s.style : 'say';
    const margin = style === 'shout' ? 26 : 14;
    const cx = says.length === 2 ? (i === 0 ? Math.min(sp.x + 40, margin + w / 2 + 4) : Math.max(sp.x - 40, W - margin - w / 2 - 4)) : clamp(sp.x + 40, margin + w / 2, W - margin - w / 2);
    return { lines, w, h, style, cx, sp };
  });
  let y = top + (balloons[0]?.style === 'shout' ? 14 : 2);
  for (const b of balloons) {
    b.x0 = Math.round(b.cx - b.w / 2);
    b.x1 = Math.round(b.cx + b.w / 2);
    b.y0 = y;
    b.y1 = y + b.h;
    b.tx = b.sp.x + (b.sp.x < W / 2 ? 6 : -6);
    b.ty = b.sp.top - 6;
    y = b.y1 + (b.style === 'shout' ? 24 : 12);
  }
  const lowest = balloons.at(-1);
  if (lowest && lowest.y1 + 18 > lowest.ty) problems.push(`${label}: the words are too tall for the panel; shorten them`);
  else for (const b of [...balloons].reverse()) paintBalloon(c, b);

  const sfx = panel?.sfx ? toPlain(panel.sfx).toUpperCase() : '';
  if (sfx) {
    const w = measure('display', sfx);
    // Keep clear of the balloons and of every face in the panel; where nothing
    // is clear, cover as little face as possible, then as little balloon.
    const faces = placed.map(p => [p.x - 40 * p.s, p.top, p.x + 40 * p.s, p.top + 84 * p.s]);
    const words = balloons.map(b => [b.x0 - 10, b.y0 - 10, b.x1 + 10, b.y1 + 10]);
    const hx = w / 2 + 26;
    const overlap = ([x, yy], boxes) => boxes.reduce((sum, o) =>
      sum + Math.max(0, Math.min(x + hx, o[2]) - Math.max(x - hx, o[0])) * Math.max(0, Math.min(yy + 32, o[3]) - Math.max(yy - 32, o[1])), 0);
    const spots = [[W - hx - 12, 230], [hx + 12, 240], [W - hx - 12, 310], [hx + 12, 320], [W / 2, 340], [W / 2, 250], [W - hx - 12, 360], [hx + 12, 370]];
    const spot = spots.map(sp => ({ sp, f: overlap(sp, faces), b: overlap(sp, words) })).sort((a, b) => a.f - b.f || a.b - b.b)[0].sp;
    paintSfx(c, sfx, spot[0], spot[1]);
  }

  // the panel's own ink frame
  if (!dry) {
    const outer = sdRect(2, 2, W - 2, H - 2, 6);
    const ring = sdRect(3.5, 3.5, W - 3.5, H - 3.5, 6);
    const edge = opts.mourning ? 0x2a1a2a : INK;
    for (let y = 0; y < H; y++) {
      const band = y < 12 || y >= H - 12;
      for (let x = 0; x < W; x += band || x >= 12 && x < W - 12 ? 1 : 1) {
        if (!band && x >= 12 && x < W - 12) { x = W - 13; continue; }
        const i = y * W + x;
        blend(c, i, PAPER, coverage(-outer(x + 0.5, y + 0.5)));
        blend(c, i, edge, coverage(Math.abs(ring(x + 0.5, y + 0.5)) - 1.5));
      }
    }
  }

  const rgba = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = clamp(Math.round(c.px[i * 3]), 0, 255);
    rgba[i * 4 + 1] = clamp(Math.round(c.px[i * 3 + 1]), 0, 255);
    rgba[i * 4 + 2] = clamp(Math.round(c.px[i * 3 + 2]), 0, 255);
    rgba[i * 4 + 3] = 255;
  }
  return { width: W, height: H, rgba, problems };
}

// Haggis wanders into one panel of every strip that does not cast him; art.js
// picks the panel and what he is doing there, so both renderers agree.
export function illustrateStrip(spec, pictures) {
  const panels = Array.isArray(spec?.panels) ? spec.panels.slice(0, 3) : [];
  const seed = `${toPlain(spec?.date)}|${toPlain(spec?.title)}`;
  const cameo = catCameo(spec);
  const painted = panels.map((p, i) => illustratePanel(p, `panel ${i + 1}`, { time: spec?.time, seed, mourning: spec?.mourning === true, cameo: i === cameo.panel ? cameo.act : undefined, pictures }));
  return { panels: painted, problems: painted.flatMap(p => p.problems) };
}

// The problems a script would meet, without painting a pixel.
export function checkStrip(spec) {
  dry = true;
  try {
    return illustrateStrip(spec).problems;
  } finally {
    dry = false;
  }
}
