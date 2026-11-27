// png-squeeze: a lossless PNG optimizer for 1280x720 RGBA screenshots.
// One program answers 8 instances in one run, deterministically, inside a
// fixed work budget (never the wall clock): decode the stored PNG, reduce the
// colour form (palette / grey / RGB / RGBA, with a tRNS key when the alpha
// allows it), pick each row's filter (fixed, minimum-sum, or brute force
// weighed by zlib), then deflate with an optimal-parse encoder (zopfli-style:
// hash-chain LZ77 with a multi-candidate frontier per position, optimal
// parsing with refinement passes, per-block dynamic Huffman) and
// keep whichever of that or zlib level 9 is smaller. Everything runs from
// this one file: Node 22 built-ins only, nothing installed, no network, no
// clock reads, no files outside /input, /output and this program.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC / Adler

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG reading

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any PNG the contest reads (bit depth 8, colour types 0/2/3/4/6) to
// RGBA. The inputs are stored type-6 PNGs, but the decoder is general.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG writing

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- PNG filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed (-128..127), absolute: the
// minimum-sum heuristic's cost (PNG specification section 12.8).
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- Image analysis

// What the image holds: whether every pixel is opaque, whether every pixel
// is grey, and its colours when at most 256 (a colour's key is
// r*2^24 + g*2^16 + b*2^8 + a, exact below 2^32).
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      colours.push({
        rgba: [(key / 16777216) | 0, (key / 65536) & 255, (key / 256) & 255, key & 255],
        word: key,
        count,
      });
    }
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: the transparent ones
// first (by alpha), then by `order` (count or luminance).
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3]);
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- Filter choice

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN = { level: 6, memLevel: 8 };

// The raw data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0 to 4) for
// every row, or 'minsum' (each row the type whose filtered bytes have the
// least signed sum) or 'brute' (each of the five filters compressed by zlib
// after the 32 KiB written before it, the smallest kept). Lower type on a tie.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// The forms an image can be written in, each with the filter choices it is
// screened with: a palette (by count, unfiltered only; by luminance,
// unfiltered, minimum-sum and brute force) when it holds at most 256 colours,
// and grey / RGB / RGBA with a tRNS key when the alpha allows it.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'brute'] });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner for an image: its form, filter choice and filtered
// data, weighed by zlib at level 6 with its PLTE and tRNS chunks; the first
// on a tie.
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}

// ---------------------------------------------------------------- DEFLATE tables

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// The largest length each length code covers: only lengths at a code's top
// (and the run's own longest length) can be optimal for one distance.
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const IS_BOUND = (() => {
  const t = new Uint8Array(259);
  for (const b of LEN_BOUNDS) t[b] = 1;
  return t;
})();

const LEN_CODE_OF_LEN = (() => {
  const t = new Int16Array(259);
  for (let c = 0; c < 29; c++) {
    const top = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
    for (let l = LEN_BASE[c]; l <= top; l++) t[l] = 257 + c;
  }
  return t;
})();

const DIST_CODE_OF_DIST = (() => {
  const t = new Int8Array(32769);
  for (let c = 0; c < 30; c++) {
    const top = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
    for (let d = DIST_BASE[c]; d <= top; d++) t[d] = c;
  }
  return t;
})();

// Fixed-Huffman distance cost (5 bits for the code + its extra bits),
// monotonic in the distance: the dominance order the match frontier uses.
const FIXED_DIST_COST = (() => {
  const t = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) t[d] = 5 + DIST_EXTRA[DIST_CODE_OF_DIST[d]];
  return t;
})();

// How many matches the frontier keeps per position at most.
const MAXCAND = 4;

// Fixed Huffman code lengths (RFC 1951 section 3.2.6).
const FIXED_LITLEN = (() => {
  const t = new Uint8Array(288);
  for (let s = 0; s < 144; s++) t[s] = 8;
  for (let s = 144; s < 256; s++) t[s] = 9;
  for (let s = 256; s < 280; s++) t[s] = 7;
  for (let s = 280; s < 288; s++) t[s] = 8;
  return t;
})();
const FIXED_DIST = new Uint8Array(32).fill(5);

// Bit cost of a match length / a distance under a cost model.
function lenCostTable(litLengths) {
  const t = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const code = LEN_CODE_OF_LEN[l];
    t[l] = litLengths[code] + LEN_EXTRA[code - 257];
  }
  return t;
}
function distCostTable(distLengths) {
  const t = new Float64Array(30);
  for (let c = 0; c < 30; c++) t[c] = distLengths[c] + DIST_EXTRA[c];
  return t;
}

// ---------------------------------------------------------------- LZ77 match search

// For every position, the Pareto frontier of its matches (length 3..258,
// distance 1..32768): up to MAXCAND (length, distance) pairs, packed as
// length | distance << 9 in a flat array — position i's candidates live at
// [i * MAXCAND, i * MAXCAND + MAXCAND), 0 meaning absent. A candidate
// survives iff no other candidate is at least as long at no greater fixed
// distance cost: a shorter match at a much cheaper distance often beats a
// longer match at an expensive one, and the optimal parse can only choose
// among the candidates it is given. The chains are walked in recency order
// and cut short by maxChain and by a match long enough (niceLen) to stop
// looking; a candidate is only measured in full when it could join the
// frontier (the byte past the best length among the frontier's entries at
// no greater cost must match, or it is dominated). A work budget fixed by
// the data's size, never by the clock.
function findMatchesMulti(data, maxChain, niceLen) {
  const n = data.length;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n);
  const cand = new Int32Array(n * MAXCAND);
  const fLen = new Int32Array(MAXCAND);
  const fDist = new Int32Array(MAXCAND);
  const fCost = new Int32Array(MAXCAND);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0xffff;
    const maxPossible = Math.min(258, n - i);
    let fCount = 0;
    let bestLen = 0;
    if (maxPossible >= 3) {
      let c = head[h];
      let count = 0;
      while (c >= 0 && count < maxChain && bestLen < niceLen) {
        const dist = i - c;
        if (dist > 32768) break;
        const cc = FIXED_DIST_COST[dist];
        // Best length among the frontier's entries at no greater cost.
        let B = 0;
        for (let k = 0; k < fCount; k++) {
          if (fCost[k] <= cc && fLen[k] > B) B = fLen[k];
        }
        if (B < maxPossible && data[c + B] === data[i + B]) {
          let len = 0;
          while (len < maxPossible && data[c + len] === data[i + len]) len++;
          if (len >= 3) {
            let dominated = false;
            for (let k = 0; k < fCount; k++) {
              if (fLen[k] >= len && fCost[k] <= cc) {
                dominated = true;
                break;
              }
            }
            if (!dominated) {
              let w = 0;
              for (let k = 0; k < fCount; k++) {
                if (!(len >= fLen[k] && cc <= fCost[k])) {
                  fLen[w] = fLen[k];
                  fDist[w] = fDist[k];
                  fCost[w] = fCost[k];
                  w++;
                }
              }
              fCount = w;
              if (fCount < MAXCAND) {
                fLen[fCount] = len;
                fDist[fCount] = dist;
                fCost[fCount] = cc;
                fCount++;
              } else {
                // Full: keep the longest entries; replace the shortest
                // when the new one is longer than it.
                let mi = 0;
                for (let k = 1; k < fCount; k++) {
                  if (fLen[k] < fLen[mi]) mi = k;
                }
                if (len > fLen[mi]) {
                  fLen[mi] = len;
                  fDist[mi] = dist;
                  fCost[mi] = cc;
                }
              }
              if (len > bestLen) bestLen = len;
            }
          }
        }
        c = prev[c];
        count++;
      }
    }
    const base = i * MAXCAND;
    for (let k = 0; k < fCount; k++) cand[base + k] = fLen[k] | (fDist[k] << 9);
    prev[i] = head[h];
    head[h] = i;
  }
  return cand;
}

// ---------------------------------------------------------------- Optimal parsing

// The cheapest token stream over `data` under a cost model (litLengths for
// literals and length codes, distLengths for distance codes), given the
// match frontiers findMatchesMulti found. Tokens come back in typed arrays:
// for each token, isMatch, the literal byte or the match length, and the
// distance. Per candidate only lengths at a length code's top (and the
// candidate's own longest length) are tried, which keeps the search to at
// most 29 lengths per candidate. Returns the total cost too, for testing.
function optimalParseMulti(data, cand, litLengths, distLengths) {
  const n = data.length;
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLengths[s] > 0 ? litLengths[s] : 15;
  const lenCost = lenCostTable(litLengths);
  const distCost = distCostTable(distLengths);
  const costs = new Float64Array(n + 1);
  costs.fill(Infinity);
  costs[0] = 0;
  const choice = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ci = costs[i];
    if (ci === Infinity) continue;
    const lc = ci + litCost[data[i]];
    if (lc < costs[i + 1]) {
      costs[i + 1] = lc;
      choice[i + 1] = 0;
    }
    const base = i * MAXCAND;
    for (let k = 0; k < MAXCAND; k++) {
      const m = cand[base + k];
      if (m === 0) break;
      const len = m & 511;
      const dist = m >>> 9;
      const dc = distCost[DIST_CODE_OF_DIST[dist]];
      for (let b = 0; b < LEN_BOUNDS.length; b++) {
        const L = LEN_BOUNDS[b];
        if (L > len) break;
        const nc = ci + lenCost[L] + dc;
        if (nc < costs[i + L]) {
          costs[i + L] = nc;
          choice[i + L] = L | (dist << 9);
        }
      }
      if (!IS_BOUND[len]) {
        const nc = ci + lenCost[len] + dc;
        if (nc < costs[i + len]) {
          costs[i + len] = nc;
          choice[i + len] = len | (dist << 9);
        }
      }
    }
  }
  let count = 0;
  for (let i = n; i > 0; ) {
    count++;
    i -= choice[i] === 0 ? 1 : choice[i] & 511;
  }
  const isMatch = new Uint8Array(count);
  const lit = new Uint8Array(count);
  const lenA = new Uint16Array(count);
  const distA = new Int32Array(count);
  let i = n;
  let k = count;
  while (i > 0) {
    const c = choice[i];
    k--;
    if (c === 0) {
      lit[k] = data[i - 1];
      i--;
    } else {
      isMatch[k] = 1;
      lenA[k] = c & 511;
      distA[k] = c >>> 9;
      i -= c & 511;
    }
  }
  return { isMatch, lit, len: lenA, dist: distA, count, cost: costs[n] };
}

// ---------------------------------------------------------------- Huffman codes

// Length-limited Huffman code lengths from symbol frequencies (maxBits 15
// for literal/length and distance codes, 7 for the code-length code), by
// zlib's gen_bitlen method: build the tree, count lengths, move the overflow
// down, then give the shortest codes to the most frequent symbols.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const out = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return out;
  if (syms.length === 1) {
    out[syms[0]] = 1;
    return out;
  }
  // A binary heap of tree nodes, ordered by (frequency, creation order).
  const heap = [];
  const heapFreq = [];
  const heapOrder = [];
  let order = 0;
  const left = [];
  const right = [];
  const nodeFreq = [];
  const swap = (a, b) => {
    const t = heap[a];
    heap[a] = heap[b];
    heap[b] = t;
    const tf = heapFreq[a];
    heapFreq[a] = heapFreq[b];
    heapFreq[b] = tf;
    const to = heapOrder[a];
    heapOrder[a] = heapOrder[b];
    heapOrder[b] = to;
  };
  const less = (a, b) => heapFreq[a] < heapFreq[b] || (heapFreq[a] === heapFreq[b] && heapOrder[a] < heapOrder[b]);
  const push = (node, f) => {
    heap.push(node);
    heapFreq.push(f);
    heapOrder.push(order++);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(i, p)) break;
      swap(i, p);
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    const lastFreq = heapFreq.pop();
    const lastOrder = heapOrder.pop();
    if (heap.length > 0) {
      heap[0] = last;
      heapFreq[0] = lastFreq;
      heapOrder[0] = lastOrder;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(l, m)) m = l;
        if (r < heap.length && less(r, m)) m = r;
        if (m === i) break;
        swap(i, m);
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) {
    left.push(-1);
    right.push(-1);
    nodeFreq.push(freq[s]);
    push(left.length - 1, freq[s]);
  }
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    left.push(a);
    right.push(b);
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    push(left.length - 1, nodeFreq[nodeFreq.length - 1]);
  }
  const root = heap[0];
  const depths = new Int16Array(left.length);
  const stack = [root];
  depths[root] = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    const d = depths[node] + 1;
    if (left[node] === -1) {
      // Leaf node `node` is the syms[node]-th symbol: nodes are pushed in
      // syms order, so the node index is not the symbol value.
      out[syms[node]] = d - 1;
    } else {
      depths[left[node]] = d;
      depths[right[node]] = d;
      stack.push(left[node], right[node]);
    }
  }
  // Move the overflow (codes longer than maxBits) down. The clamped lengths
  // oversubscribe the code (Kraft sum over 1) by `excess` units of
  // 2^-maxBits; lengthening one code at length l reduces the sum by
  // 2^-(l+1), so lengthen the longest codes whose step still fits the
  // excess, until it is exactly 0. (Lengthening only the longest keeps the
  // damage on the least frequent symbols; the final assignment below gives
  // the shortest codes to the most frequent symbols either way.)
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    if (out[s] > maxBits) {
      overflow++;
      blCount[maxBits]++;
    } else {
      blCount[out[s]]++;
    }
  }
  if (overflow > 0) {
    let excess = 0;
    for (let b = 1; b <= maxBits; b++) excess += blCount[b] * (1 << (maxBits - b));
    excess -= 1 << maxBits;
    while (excess > 0) {
      let l = maxBits - 1;
      while (l >= 1 && (blCount[l] === 0 || (1 << (maxBits - l - 1)) > excess)) l--;
      if (l < 1) break;
      blCount[l]--;
      blCount[l + 1]++;
      excess -= 1 << (maxBits - l - 1);
    }
    if (excess !== 0) {
      // No lengthening fits the excess: fall back to a balanced complete
      // code, which is always valid (n <= 2^maxBits holds for every
      // alphabet here). Shortest lengths go to the most frequent symbols.
      const n = syms.length;
      let L = 1;
      while ((1 << L) < n) L++;
      if (L > maxBits) L = maxBits;
      const short = (1 << L) - n;
      syms.sort((a, b) => freq[b] - freq[a] || a - b);
      for (let k = 0; k < n; k++) out[syms[k]] = k < short ? L - 1 : L;
      if (L === 1) out[syms[0]] = out[syms[1]] = 1;
      return out;
    }
  }
  // Shortest codes to the most frequent symbols.
  syms.sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let j = 0; j < blCount[bits]; j++) out[syms[k++]] = bits;
  }
  return out;
}

// Canonical Huffman codes from code lengths (RFC 1951 section 3.2.2).
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    if (lengths[s] > 0) codes[s] = nextCode[lengths[s]]++;
  }
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

// ---------------------------------------------------------------- Block encoding

class BitWriter {
  constructor(size) {
    this.out = new Uint8Array(size);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  grow() {
    const next = new Uint8Array(this.out.length * 2);
    next.set(this.out);
    this.out = next;
  }
  writeBits(value, len) {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      if (this.pos >= this.out.length) this.grow();
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // A Huffman code, written most-significant bit first as DEFLATE packs it.
  writeCode(code, len) {
    this.writeBits(reverseBits(code, len), len);
  }
  align() {
    if (this.bitCnt > 0) {
      if (this.pos >= this.out.length) this.grow();
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    return this.out.subarray(0, this.pos);
  }
  // Total bits written so far, including a partial byte not yet flushed.
  bits() {
    return this.pos * 8 + this.bitCnt;
  }
  // Append another writer's bits (complete bytes, then its partial byte).
  // DEFLATE is one continuous bit stream: blocks do not start on a byte
  // boundary, so a block must never pad itself out with align().
  append(other) {
    for (let i = 0; i < other.pos; i++) this.writeBits(other.out[i], 8);
    if (other.bitCnt > 0) this.writeBits(other.bitBuf, other.bitCnt);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Frequencies of the literal/length and distance codes a token slice uses.
function tokenFreqs(tok, from, to) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(32);
  for (let k = from; k < to; k++) {
    if (tok.isMatch[k]) {
      litFreq[LEN_CODE_OF_LEN[tok.len[k]]]++;
      distFreq[DIST_CODE_OF_DIST[tok.dist[k]]]++;
    } else {
      litFreq[tok.lit[k]]++;
    }
  }
  litFreq[256]++;
  // A dynamic block needs at least two distance codes with a length, so a
  // slice whose matches all share one distance gets a dummy second code.
  let used = 0;
  let only = -1;
  for (let c = 0; c < 30; c++) {
    if (distFreq[c] > 0) {
      used++;
      only = c;
    }
  }
  if (used === 1) distFreq[only === 0 ? 1 : 0] = 1;
  return { litFreq, distFreq };
}

// Run-length encode code lengths for a dynamic header (symbols 16/17/18).
function rleLengths(lengths, count) {
  const syms = [];
  let i = 0;
  while (i < count) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < count && lengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        syms.push([18, take - 11]);
        run -= take;
      }
      if (run >= 3) {
        syms.push([17, run - 3]);
        run = 0;
      }
      while (run > 0) {
        syms.push([0, 0]);
        run--;
      }
    } else {
      syms.push([v, 0]);
      i++;
      let run = 0;
      while (i + run < count && lengths[i + run] === v) run++;
      // Each 16 repeats the previous length 3 to 6 times; the leftover
      // repeats (< 3) stay for the loop to emit as plain symbols.
      let covered = 0;
      while (run - covered >= 3) {
        const take = Math.min(run - covered, 6);
        syms.push([16, take - 3]);
        covered += take;
      }
      i += covered;
    }
  }
  return syms;
}

// Encode one token slice as a DEFLATE block. `fixed` picks the fixed Huffman
// codes; otherwise a dynamic header is written. Returns the block's
// BitWriter, unaligned: the caller appends blocks into one stream and aligns
// only at the end.
function encodeBlock(tok, from, to, bfinal, fixed) {
  const w = new BitWriter((to - from) * 2 + 4096);
  w.writeBits(bfinal ? 1 : 0, 1);
  if (fixed) {
    w.writeBits(1, 2);
    const litCodes = canonicalCodes(FIXED_LITLEN);
    const distCodes = canonicalCodes(FIXED_DIST);
    for (let k = from; k < to; k++) {
      if (tok.isMatch[k]) {
        const lc = LEN_CODE_OF_LEN[tok.len[k]];
        w.writeCode(litCodes[lc], FIXED_LITLEN[lc]);
        w.writeBits(tok.len[k] - LEN_BASE[lc - 257], LEN_EXTRA[lc - 257]);
        const dc = DIST_CODE_OF_DIST[tok.dist[k]];
        w.writeCode(distCodes[dc], 5);
        w.writeBits(tok.dist[k] - DIST_BASE[dc], DIST_EXTRA[dc]);
      } else {
        const s = tok.lit[k];
        w.writeCode(litCodes[s], FIXED_LITLEN[s]);
      }
    }
    w.writeCode(litCodes[256], FIXED_LITLEN[256]);
    return w;
  }
  const { litFreq, distFreq } = tokenFreqs(tok, from, to);
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  let hlit = 257;
  for (let s = 287; s >= 257; s--) {
    if (litLengths[s] > 0) {
      hlit = s + 1;
      break;
    }
  }
  let hdist = 1;
  for (let s = 31; s >= 1; s--) {
    if (distLengths[s] > 0) {
      hdist = s + 1;
      break;
    }
  }
  const all = new Uint8Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  const rle = rleLengths(all, all.length);
  const clFreq = new Int32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) {
    if (clLengths[CL_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  const clCodes = canonicalCodes(clLengths);
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  w.writeBits(2, 2);
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.writeBits(clLengths[CL_ORDER[i]], 3);
  for (const [s, extra] of rle) {
    w.writeCode(clCodes[s], clLengths[s]);
    if (s === 16) w.writeBits(extra, 2);
    else if (s === 17) w.writeBits(extra, 3);
    else if (s === 18) w.writeBits(extra, 7);
  }
  for (let k = from; k < to; k++) {
    if (tok.isMatch[k]) {
      const lc = LEN_CODE_OF_LEN[tok.len[k]];
      w.writeCode(litCodes[lc], litLengths[lc]);
      w.writeBits(tok.len[k] - LEN_BASE[lc - 257], LEN_EXTRA[lc - 257]);
      const dc = DIST_CODE_OF_DIST[tok.dist[k]];
      w.writeCode(distCodes[dc], distLengths[dc]);
      w.writeBits(tok.dist[k] - DIST_BASE[dc], DIST_EXTRA[dc]);
    } else {
      const s = tok.lit[k];
      w.writeCode(litCodes[s], litLengths[s]);
    }
  }
  w.writeCode(litCodes[256], litLengths[256]);
  return w;
}

// Bit cost of one DEFLATE block over the token slice [from, to): the
// dynamic cost (header + tokens under that slice's own Huffman lengths)
// and the fixed cost, and the smaller of the two. Used to decide where to
// split blocks: a split wins when the two halves together cost fewer bits
// than the whole. Computed arithmetically, without writing bits — it must
// agree with encodeBlock's bit count for the same slice.
function blockCost(tok, from, to) {
  const { litFreq, distFreq } = tokenFreqs(tok, from, to);
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  let hlit = 257;
  for (let s = 287; s >= 257; s--) {
    if (litLengths[s] > 0) {
      hlit = s + 1;
      break;
    }
  }
  let hdist = 1;
  for (let s = 31; s >= 1; s--) {
    if (distLengths[s] > 0) {
      hdist = s + 1;
      break;
    }
  }
  const all = new Uint8Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  const rle = rleLengths(all, all.length);
  const clFreq = new Int32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) {
    if (clLengths[CL_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  // Dynamic header bits: BFINAL+BTYPE (3), HLIT (5), HDIST (5), HCLEN (4),
  // the code-length code's lengths (3 each), and the RLE symbols.
  let dyn = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s] of rle) {
    dyn += clLengths[s];
    if (s === 16) dyn += 2;
    else if (s === 17) dyn += 3;
    else if (s === 18) dyn += 7;
  }
  let fix = 3;
  for (let k = from; k < to; k++) {
    if (tok.isMatch[k]) {
      const lc = LEN_CODE_OF_LEN[tok.len[k]];
      const le = LEN_EXTRA[lc - 257];
      dyn += litLengths[lc] + le;
      fix += FIXED_LITLEN[lc] + le;
      const dc = DIST_CODE_OF_DIST[tok.dist[k]];
      const de = DIST_EXTRA[dc];
      dyn += distLengths[dc] + de;
      fix += 5 + de;
    } else {
      const s = tok.lit[k];
      dyn += litLengths[s];
      fix += FIXED_LITLEN[s];
    }
  }
  dyn += litLengths[256];
  fix += FIXED_LITLEN[256];
  return { dyn, fix, best: dyn < fix ? dyn : fix };
}

// Split a token stream into blocks by cost: within each window of at most
// 8192 tokens, try split points every 128 tokens and split where the two
// halves together cost fewer bits than the whole (recurse at most twice).
// Returns the [from, to) token ranges.
function splitBlocks(tok) {
  const ranges = [];
  const MAXB = 8192;
  const MINB = 128;
  const STEP = 128;
  const splitRange = (from, to, depth) => {
    if (to - from <= MINB || depth >= 2) {
      ranges.push([from, to]);
      return;
    }
    const whole = blockCost(tok, from, to).best;
    let bestSplit = -1;
    let bestCost = whole;
    for (let s = from + STEP; s < to; s += STEP) {
      const c = blockCost(tok, from, s).best + blockCost(tok, s, to).best;
      if (c < bestCost) {
        bestCost = c;
        bestSplit = s;
      }
    }
    if (bestSplit === -1) {
      ranges.push([from, to]);
      return;
    }
    splitRange(from, bestSplit, depth + 1);
    splitRange(bestSplit, to, depth + 1);
  };
  for (let w = 0; w < tok.count; w += MAXB) {
    splitRange(w, Math.min(tok.count, w + MAXB), 0);
  }
  return ranges;
}

// ---------------------------------------------------------------- Optimal deflate

// A whole zlib stream of `data` by optimal parsing: hash-chain LZ77 with a
// multi-candidate frontier per position, a first parse under the fixed
// Huffman costs, then four refinement parses under the dynamic lengths each
// parse's frequencies give, then each block of at most 8,192 tokens written
// with whichever of fixed or dynamic Huffman is smaller. The search effort
// follows the data's size, never the clock.
function deflateOptimal(data) {
  const n = data.length;
  const small = n <= 1000000;
  const maxChain = small ? 512 : n <= 3000000 ? 256 : 128;
  const niceLen = 258;
  const matches = findMatchesMulti(data, maxChain, niceLen);
  let tok = optimalParseMulti(data, matches, FIXED_LITLEN, FIXED_DIST);
  for (let pass = 0; pass < 4; pass++) {
    const { litFreq, distFreq } = tokenFreqs(tok, 0, tok.count);
    const litLengths = huffmanLengths(litFreq, 15);
    const distLengths = huffmanLengths(distFreq, 15);
    tok = optimalParseMulti(data, matches, litLengths, distLengths);
  }
  // One continuous bit stream over the blocks: the token stream is split
  // by cost (splitBlocks), and each block is written with whichever of
  // fixed or dynamic Huffman is smaller (compared in bits, since the
  // stream's partial byte is shared); only the last block is padded out
  // to a byte boundary.
  const stream = new BitWriter(Math.max(4096, n));
  const ranges = splitBlocks(tok);
  for (let r = 0; r < ranges.length; r++) {
    const [from, to] = ranges[r];
    const bfinal = to === tok.count ? 1 : 0;
    const dyn = encodeBlock(tok, from, to, bfinal, false);
    const fix = encodeBlock(tok, from, to, bfinal, true);
    stream.append(dyn.bits() <= fix.bits() ? dyn : fix);
  }
  stream.align();
  const deflate = stream.bytes();
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflate, 2);
  new DataView(out.buffer).setUint32(2 + deflate.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- Entry point

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  let idat = new Uint8Array(z9);
  const opt = deflateOptimal(best.data);
  if (opt.length < idat.length) idat = opt;
  mkdirSync(join(O, id), { recursive: true });
  const outPath = join(O, id, 'image.png');
  writeFileSync(outPath, pngOfForm(image.width, image.height, best.form, idat));
  chmodSync(outPath, 0o644);
}
