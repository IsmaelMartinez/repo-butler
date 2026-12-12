// png.js — reads a PNG into RGBA pixels, with nothing but arithmetic.
//
// A hooks module has no zlib, so the comic's sprites and backdrops (the
// palette PNGs scripts/build-comic-sprites.py writes into ../assets) are
// inflated here. It reads what that script emits and a little more: 8-bit
// grey, RGB, RGBA and palette images with transparency, not interlaced.
// Anything else throws, and the caller falls back to the drawn figures.

function tree(lengths) {
  const count = new Uint16Array(16);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  const offset = new Uint16Array(16);
  for (let i = 1; i < 16; i++) offset[i] = offset[i - 1] + count[i - 1];
  const symbol = new Uint16Array(lengths.length);
  lengths.forEach((l, s) => { if (l) symbol[offset[l]++] = s; });
  return { count, symbol };
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

let fixed;
function fixedTrees() {
  if (!fixed) {
    const lit = new Uint8Array(288);
    lit.fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288);
    fixed = [tree(lit), tree(new Uint8Array(30).fill(5))];
  }
  return fixed;
}

// Inflate a zlib stream of known decoded size.
export function inflate(src, size) {
  const out = new Uint8Array(size);
  let pos = 2; // the zlib header
  let n = 0;
  let hold = 0;
  let held = 0;
  const bits = (need) => {
    while (held < need) {
      if (pos >= src.length) throw new Error('png: data ends early');
      hold |= src[pos++] << held;
      held += 8;
    }
    const v = hold & ((1 << need) - 1);
    hold >>>= need;
    held -= need;
    return v;
  };
  const decode = (t) => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      const c = t.count[len];
      if (code - c < first) return t.symbol[index + (code - first)];
      index += c;
      first = (first + c) << 1;
      code <<= 1;
    }
    throw new Error('png: bad code');
  };
  for (let last = 0; !last;) {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      hold = 0;
      held = 0;
      const len = src[pos] | (src[pos + 1] << 8);
      pos += 4;
      if (n + len > size || pos + len > src.length) throw new Error('png: stored block overruns');
      out.set(src.subarray(pos, pos + len), n);
      n += len;
      pos += len;
      continue;
    }
    if (type === 3) throw new Error('png: bad block');
    let lit;
    let dist;
    if (type === 1) [lit, dist] = fixedTrees();
    else {
      const nlit = bits(5) + 257;
      const ndist = bits(5) + 1;
      const ncode = bits(4) + 4;
      const lengths = new Uint8Array(19);
      for (let i = 0; i < ncode; i++) lengths[CODE_ORDER[i]] = bits(3);
      const codes = tree(lengths);
      const all = new Uint8Array(nlit + ndist);
      for (let i = 0; i < all.length;) {
        const s = decode(codes);
        if (s < 16) all[i++] = s;
        else {
          const prev = s === 16 ? all[i - 1] : 0;
          let rep = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7);
          if (i + rep > all.length) throw new Error('png: bad lengths');
          while (rep--) all[i++] = prev;
        }
      }
      lit = tree(all.subarray(0, nlit));
      dist = tree(all.subarray(nlit));
    }
    for (;;) {
      const s = decode(lit);
      if (s === 256) break;
      if (s < 256) {
        if (n >= size) throw new Error('png: more data than pixels');
        out[n++] = s;
        continue;
      }
      const ls = s - 257;
      if (ls > 28) throw new Error('png: bad symbol');
      const len = LENGTH_BASE[ls] + bits(LENGTH_EXTRA[ls]);
      const ds = decode(dist);
      if (ds > 29) throw new Error('png: bad symbol');
      const from = n - (DIST_BASE[ds] + bits(DIST_EXTRA[ds]));
      if (from < 0 || n + len > size) throw new Error('png: bad distance');
      for (let i = 0; i < len; i++) out[n + i] = out[from + i];
      n += len;
    }
  }
  if (n !== size) throw new Error('png: fewer pixels than the header says');
  // The stream ends with an Adler-32 of what it held. A damaged file can
  // still inflate to the right length, and would be painted as it is.
  if (pos + 4 > src.length) throw new Error('png: data ends early');
  let lo = 1;
  let hi = 0;
  for (let i = 0; i < size;) {
    const end = Math.min(size, i + 3800);
    while (i < end) {
      lo += out[i++];
      hi += lo;
    }
    lo %= 65521;
    hi %= 65521;
  }
  const sum = ((src[pos] << 24) | (src[pos + 1] << 16) | (src[pos + 2] << 8) | src[pos + 3]) >>> 0;
  if (sum !== ((hi << 16) | lo) >>> 0) throw new Error('png: checksum does not match');
  return out;
}

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// A picture larger than this is not one of ours.
const MAX_SIDE = 2048;

// { width, height, rgba } from the bytes of a PNG file.
export function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array) || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('png: not a PNG');
  const u32 = (i) => ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
  let width = 0;
  let height = 0;
  let type = -1;
  let palette;
  let alpha;
  const data = [];
  for (let i = 8; i + 8 <= bytes.length;) {
    const len = u32(i);
    const name = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
    const body = bytes.subarray(i + 8, i + 8 + len);
    if (body.length !== len) throw new Error('png: chunk runs off the end');
    if (name === 'IHDR') {
      width = u32(i + 8);
      height = u32(i + 12);
      type = body[9];
      if (body[8] !== 8 || !(type in CHANNELS) || body[12] !== 0) throw new Error('png: only 8-bit, non-interlaced images are read');
      if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) throw new Error('png: unreasonable size');
    } else if (name === 'PLTE') palette = body;
    else if (name === 'tRNS') alpha = body;
    else if (name === 'IDAT') data.push(body);
    else if (name === 'IEND') break;
    i += 12 + len;
  }
  if (type < 0 || !data.length) throw new Error('png: no image');
  if (type === 3 && !palette) throw new Error('png: no palette');
  const packed = new Uint8Array(data.reduce((n, d) => n + d.length, 0));
  data.reduce((at, d) => (packed.set(d, at), at + d.length), 0);
  const bpp = CHANNELS[type];
  const stride = width * bpp;
  const raw = inflate(packed, (stride + 1) * height);
  const rgba = new Uint8Array(width * height * 4);
  const line = new Uint8Array(stride);
  const above = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const filter = raw[at];
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0;
      const b = above[x];
      const c = x >= bpp ? above[x - bpp] : 0;
      let predict = 0;
      if (filter === 1) predict = a;
      else if (filter === 2) predict = b;
      else if (filter === 3) predict = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predict = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error('png: bad filter');
      line[x] = (raw[at + 1 + x] + predict) & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const s = x * bpp;
      if (type === 3) {
        const p = line[s];
        rgba[o] = palette[p * 3];
        rgba[o + 1] = palette[p * 3 + 1];
        rgba[o + 2] = palette[p * 3 + 2];
        rgba[o + 3] = alpha && p < alpha.length ? alpha[p] : 255;
      } else if (type === 0 || type === 4) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = line[s];
        rgba[o + 3] = type === 4 ? line[s + 1] : 255;
      } else {
        rgba[o] = line[s];
        rgba[o + 1] = line[s + 1];
        rgba[o + 2] = line[s + 2];
        rgba[o + 3] = type === 6 ? line[s + 3] : 255;
      }
    }
    above.set(line);
  }
  return { width, height, rgba };
}
