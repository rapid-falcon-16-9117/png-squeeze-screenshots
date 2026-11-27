// png-squeeze-screenshots: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. One run answers all 8 instances in /input/<id>/image.png and
// writes /output/<id>/image.png. Node 22, standard library only, no network,
// fully deterministic (no clock, no randomness, no environment-dependent output).
//
// Strategy, per image:
//   1. Decode the stored input PNG (general decoder: any colour type, any filter).
//   2. Analyse it: opaque? grey? at most 256 colours (with counts)? a single
//      fully-transparent key colour (so tRNS can replace an alpha channel)?
//   3. Build every lossless form the image admits, as the kit's scale screen does:
//      palette (type 3, transparent entries first, ordered by count and by
//      luminance), grey / grey+alpha (type 0 / 4), RGB / RGBA (type 2 / 6),
//      with a tRNS key wherever one exists.
//   4. For each form, try filter choices per row: each fixed filter 0-4, the
//      minimum-sum heuristic, and the fewest-distinct-byte-pairs heuristic;
//      then brute-force filter choice (each row weighed by a real deflate of
//      that row after the 32 KiB already written) for the best form. Every
//      candidate is weighed by a real zlib deflate at level 6.
//   5. The best two candidates are re-deflated at level 9, memLevel 9, with
//      the default and the filtered strategy, and the smallest total file
//      (IDAT + PLTE + tRNS chunks) wins. Only IHDR / PLTE / tRNS / IDAT /
//      IEND chunks, bit depth 8, non-interlaced, one zlib stream.
//
// This beats the house baseline (fixed Paeth, RGBA, level 9) mainly through
// colour-type reduction (a palette image is a third of the bytes of RGBA or
// less, grey a quarter) plus per-row filter choice plus level 9.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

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

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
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

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Filter one row (cur, stride samples, bpp bytes per pixel) by `type` into out.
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
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((left + up) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
      out[i] = cur[i] - paeth(left, up, upLeft);
    }
  }
}

// Undo one filtered row in place: raw holds the filter byte then the row.
function unfilterRow(type, raw, prev, bpp) {
  const n = raw.length - 1;
  const row = raw.subarray(1);
  if (type === 0) return;
  if (type === 1) {
    for (let i = 0; i < n; i++) row[i] = (row[i] + (i >= bpp ? row[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    if (prev !== null) for (let i = 0; i < n; i++) row[i] = (row[i] + prev[i]) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      row[i] = (row[i] + ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
      row[i] = (row[i] + paeth(left, up, upLeft)) & 0xff;
    }
  }
}

// Decode any bit-depth-8, non-interlaced PNG of the accepted colour types to
// RGBA. Returns { rgba, width, height }.
function decodePng(bytes) {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  let bitDepth = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colourType in CHANNELS)) {
    throw new Error('unsupported PNG (bit depth / colour type / interlace)');
  }
  const ch = CHANNELS[colourType];
  const total = idat.reduce((a, b) => a + b.length, 0);
  const stream = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    stream.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(stream);
  const stride = width * ch;
  const samples = new Uint8Array(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const type = raw[rowStart];
    const row = raw.subarray(rowStart, rowStart + stride + 1);
    unfilterRow(type, row, prev, ch);
    samples.set(row.subarray(1), y * stride);
    prev = samples.subarray(y * stride, (y + 1) * stride);
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (plte === null) throw new Error('palette PNG without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = plte[idx];
      rgba[d + 1] = plte[idx + 1];
      rgba[d + 2] = plte[idx + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

// What the image holds: whether every pixel is opaque, whether every pixel
// is grey, and its colours when there are at most 256 of them.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // A colour as [r, g, b, a] whatever the platform's byte order: read back
  // from the bytes, never from the word.
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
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

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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
// first (by alpha), then by `order` ('count' or 'luminance').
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
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The forms the image admits: each {colourType, bpp, samples, plte, trns}.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// The minimum-sum heuristic's cost: the sum of the absolute values of the
// filtered row's bytes, each read as signed.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Screen one form: build the filtered data for every filter choice in a
// single pass over the rows. Each row's five trial filters are computed once
// and shared by all the choices, which is what makes this affordable: the
// fixed choices (every row one filter), the minimum-sum heuristic, the
// fewest-distinct-pairs heuristic and the brute-force choice (each row
// weighed by a real level-4 deflate of that row after the 32 KiB already
// written) all read the same five trial rows. Every candidate is weighed by
// a real zlib deflate at level 6 and returned as {form, data, bytes, choice}.
// The buffers this builds are byte-identical to filtering each choice
// separately; sharing the trials only removes repeated work.
function screenForm(form, width, height) {
  const stride = width * form.bpp;
  const isPalette = form.colourType === 3;
  const fixed = isPalette ? [0] : [0, 1, 2, 3, 4];
  const names = [...fixed.map(String), 'minsum', 'pairs', 'brute'];
  const bufs = names.map(() => new Uint8Array(height * (stride + 1)));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const chunks = chunkBytes(form);
  for (let y = 0; y < height; y++) {
    const cur = form.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : form.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, form.bpp, trial[t].subarray(1));
    for (let i = 0; i < fixed.length; i++) bufs[i].set(trial[fixed[i]], at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      const cost = signedSum(trial[t].subarray(1));
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    bufs[fixed.length].set(trial[type], at);
    type = 0;
    best = Infinity;
    for (let t = 0; t < 5; t++) {
      const cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    bufs[fixed.length + 1].set(trial[type], at);
    const bruteBuf = bufs[fixed.length + 2];
    const before = bruteBuf.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    type = 0;
    best = Infinity;
    for (let t = 0; t < 5; t++) {
      const cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    bruteBuf.set(trial[type], at);
  }
  return names.map((name, i) => {
    const data = bufs[i];
    const zlib = deflateSync(data, SCREEN);
    const choice = name === 'minsum' || name === 'pairs' || name === 'brute' ? name : Number(name);
    return { form, data, bytes: zlib.length + chunks, choice };
  });
}

// The bytes a form's PLTE and tRNS chunks take in its file.
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------- encoding
// The PNG of an image of `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Squeeze one image: screen every form and filter choice at level 6 (each
// form's choices share one pass over the rows), then re-deflate the best
// candidates at level 9 and keep the smallest file.
function squeeze(rgba, width, height) {
  const candidates = [];
  for (const form of formsOf(rgba)) candidates.push(...screenForm(form, width, height));
  // Final: two stages. Stage A weighs every plausible finalist at level 7,
  // default strategy, memLevel 8: the three best by level 6, plus the brute
  // and minimum-sum candidates when they are not already among them (a
  // candidate that looks second-best at level 6 can still win at level 9
  // under another strategy, so neither is dropped on its level-6 bytes).
  // Level 7 ranks candidates almost as level 9 does and costs a third of
  // it, so it is the ranking pass. Stage B tries the two best of stage A
  // at level 9, default and filtered strategies, memLevel 8 (the filtered
  // strategy wins outright on the rich and alpha screenshots, and memLevel
  // 8's smaller hash table beats memLevel 9 on essentially every one of
  // these images, so memLevel 9 is not tried at all). The smallest total
  // file (IDAT + PLTE + tRNS + the 57 bytes of signature, IHDR and IEND
  // chunks) wins.
  const pool = [];
  const seen = new Set();
  const add = (c) => {
    if (c !== undefined && !seen.has(c.data)) {
      seen.add(c.data);
      pool.push(c);
    }
  };
  candidates.sort((a, b) => a.bytes - b.bytes);
  for (const c of candidates.slice(0, 3)) add(c);
  add(candidates.find((c) => c.choice === 'brute'));
  add(candidates.find((c) => c.choice === 'minsum'));
  const staged = pool.slice(0, 4).map((c) => {
    const zlib = deflateSync(c.data, { level: 7, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
    return { form: c.form, data: c.data, bytes: zlib.length + chunkBytes(c.form) + 57 };
  });
  staged.sort((a, b) => a.bytes - b.bytes);
  let bestPng = null;
  let bestTotal = Infinity;
  const keep = (form, data, zlib) => {
    const total = zlib.length + chunkBytes(form) + 57;
    if (total < bestTotal) {
      bestTotal = total;
      bestPng = pngOfForm(width, height, form, new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length));
    }
  };
  for (const c of staged.slice(0, 2)) {
    keep(c.form, c.data, deflateSync(c.data, { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }));
    keep(c.form, c.data, deflateSync(c.data, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }));
  }
  return bestPng;
}

// ---------------------------------------------------------------- main
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) {
    throw new Error(`${id}/image.png: ${image.width}x${image.height}, not ${WIDTH}x${HEIGHT}`);
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
