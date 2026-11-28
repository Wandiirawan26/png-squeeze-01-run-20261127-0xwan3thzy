// Own DEFLATE encoder (zopfli-style, written for this entry): lazy LZ77
// matching over hash chains, then dynamic-Huffman blocks (fixed Huffman
// tried per block too, the smaller kept). Deterministic: fixed work budget,
// no clock, no randomness. Returns a full zlib stream, or null on failure
// (the caller then falls back to Node zlib).

// --- DEFLATE tables ---------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Int32Array(259);
{
  // Symbol 284 covers 227..257 (length 258 is symbol 285 alone).
  for (let idx = 0; idx < 28; idx++) {
    const max = idx === 27 ? 257 : LEN_BASE[idx] + (1 << LEN_EXTRA[idx]) - 1;
    for (let l = LEN_BASE[idx]; l <= max; l++) LEN_SYM[l] = idx;
  }
  LEN_SYM[258] = 28;
}
const DIST_SYM = new Int32Array(32769);
{
  for (let idx = 0; idx < 30; idx++) {
    const max = DIST_BASE[idx] + (1 << DIST_EXTRA[idx]) - 1;
    for (let d = DIST_BASE[idx]; d <= max; d++) DIST_SYM[d] = idx;
  }
}

// Fixed Huffman code lengths (for cost estimation and fixed blocks).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

// --- Bit writer -------------------------------------------------------------

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  writeBits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    // Huffman codes are written most-significant-bit first; our codes are
    // stored reversed (LSB-first) by canonicalCode, so write them directly.
    this.writeBits(code, len);
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  result() {
    return new Uint8Array(this.bytes);
  }
}

// --- Huffman codes ----------------------------------------------------------

// Build code lengths from frequencies, capped at maxBits (zlib-style
// overflow fix). Returns Uint8Array lengths.
function buildLengths(counts, maxBits) {
  const n = counts.length;
  const lens = new Uint8Array(n);
  // Heap of [count, symbol] (smallest first). Symbols with count 0 ignored.
  const heap = [];
  for (let i = 0; i < n; i++) if (counts[i] > 0) heap.push([counts[i], i]);
  if (heap.length === 0) return lens;
  if (heap.length === 1) {
    lens[heap[0][1]] = 1;
    return lens;
  }
  heap.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // Merge: keep a sorted list; repeatedly combine the two smallest.
  const nodes = heap.map(([c, s]) => ({ count: c, syms: [s] }));
  while (nodes.length > 1) {
    const a = nodes.shift();
    const b = nodes.shift();
    const m = { count: a.count + b.count, syms: a.syms.concat(b.syms) };
    for (const s of a.syms) lens[s]++;
    for (const s of b.syms) lens[s]++;
    let at = 0;
    while (at < nodes.length && nodes[at].count < m.count) at++;
    nodes.splice(at, 0, m);
  }
  // Overflow fix (zlib gen_bitlen): move leaves down until maxBits holds.
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lens[i] > maxLen) maxLen = lens[i];
  if (maxLen > maxBits) {
    const blCount = new Int32Array(maxLen + 1);
    for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
    blCount[maxBits] = 0;
    let overflow = 0;
    for (let i = 0; i < n; i++) {
      if (lens[i] > maxBits) { lens[i] = maxBits; overflow++; }
    }
    // Recompute counts after clamping.
    blCount.fill(0);
    for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
    let m = maxBits - 1;
    while (overflow > 0) {
      while (blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    // Reassign lengths: shortest codes to the most frequent symbols.
    const order = [];
    for (let i = 0; i < n; i++) if (counts[i] > 0) order.push(i);
    order.sort((a, b) => counts[b] - counts[a] || a - b);
    let idx = 0;
    for (let len = 1; len <= maxBits; len++) {
      for (let k = 0; k < blCount[len]; k++) lens[order[idx++]] = len;
    }
  }
  return lens;
}

// Canonical codes from lengths, stored bit-reversed (LSB-first) for writing.
function canonicalCodes(lens) {
  const n = lens.length;
  const maxLen = Math.max(0, ...lens);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lens[i];
    if (len === 0) continue;
    let c = next[len]++;
    // Reverse `len` bits.
    let r = 0;
    for (let k = 0; k < len; k++) { r = (r << 1) | (c & 1); c >>>= 1; }
    codes[i] = r;
  }
  return codes;
}

// --- Lazy LZ77 --------------------------------------------------------------

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 256;
const GOOD_LEN = 16;
const NICE_LEN = 258;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const WINDOW = 32768;

// Tokenize `data` into parallel arrays:
//   sym: 0..255 literal, or 256+lenSym for a match
//   len: match length (0 for literal)
//   dist: match distance (0 for literal)
//   pos: input position each token starts at (for block splitting)
function tokenize(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const sym = [];
  const lenA = [];
  const distA = [];
  const posA = [];

  const hashAt = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0xffff;

  // Insert each position at most once (the lazy lookahead inserts i+1
  // before the match at i is emitted; inserting it again would point its
  // chain at itself).
  let lastInserted = -1;
  function insertOnce(i) {
    if (i > lastInserted && i + 2 < n) {
      insert(i);
      lastInserted = i;
    }
  }

  function insert(i) {
    const h = hashAt(i);
    prev[i] = head[h];
    head[h] = i;
  }

  function longestMatch(i, maxLen) {
    const h = hashAt(i);
    let cand = prev[i];
    let bestLen = MIN_MATCH - 1;
    let bestDist = 0;
    let chain = MAX_CHAIN;
    const limit = i - WINDOW;
    while (cand >= 0 && cand >= limit && chain-- > 0) {
      // Quick check on the byte past the current best length.
      if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = i - cand;
          if (l >= NICE_LEN) break;
          if (l >= GOOD_LEN) chain >>= 2;
        }
      }
      cand = prev[cand];
    }
    return [bestLen, bestDist];
  }

  let i = 0;
  let curLen = 0;
  let curDist = 0;
  let haveCur = false;
  while (i < n) {
    if (!haveCur) {
      if (i + 2 < n) {
        insertOnce(i);
        const m = longestMatch(i, Math.min(MAX_MATCH, n - i));
        curLen = m[0];
        curDist = m[1];
      } else {
        curLen = 0;
        curDist = 0;
      }
      haveCur = true;
    }
    if (curLen < MIN_MATCH) {
      sym.push(data[i]); lenA.push(0); distA.push(0); posA.push(i);
      i++;
      haveCur = false;
      continue;
    }
    if (curLen >= NICE_LEN) {
      sym.push(257 + LEN_SYM[curLen]); lenA.push(curLen); distA.push(curDist); posA.push(i);
      for (let j = i + 1; j < i + curLen; j++) insertOnce(j);
      i += curLen;
      haveCur = false;
      continue;
    }
    // Lazy: is the match at i+1 longer?
    let nextLen = 0;
    let nextDist = 0;
    if (i + 1 + 2 < n) {
      insertOnce(i + 1);
      const m = longestMatch(i + 1, Math.min(MAX_MATCH, n - (i + 1)));
      nextLen = m[0];
      nextDist = m[1];
    }
    if (nextLen > curLen) {
      sym.push(data[i]); lenA.push(0); distA.push(0); posA.push(i);
      i++;
      curLen = nextLen;
      curDist = nextDist;
      haveCur = true;
      continue;
    }
    sym.push(257 + LEN_SYM[curLen]); lenA.push(curLen); distA.push(curDist); posA.push(i);
    for (let j = i + 1; j < i + curLen; j++) insertOnce(j);
    i += curLen;
    haveCur = false;
  }
  return { sym, lenA, distA, posA };
}

// --- Block encoding ---------------------------------------------------------

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const BLOCK_BYTES = 200000;

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Write one block's tokens (token index range [t0, t1)) to `w`.
// `final` marks the last block. Returns nothing; picks fixed vs dynamic
// Huffman by estimated size.
function writeBlock(w, tok, t0, t1, final) {
  const litCount = new Int32Array(288);
  const distCount = new Int32Array(32);
  for (let t = t0; t < t1; t++) {
    litCount[tok.sym[t]]++;
    if (tok.distA[t] > 0) distCount[DIST_SYM[tok.distA[t]]]++;
  }
  litCount[256]++; // end-of-block
  // A Huffman code needs at least two symbols with nonzero length.
  let litSyms = 0;
  for (let i = 0; i < 288; i++) if (litCount[i] > 0) litSyms++;
  if (litSyms === 1) litCount[litCount[256] > 0 ? 0 : 1] = 1;
  let distSyms = 0;
  for (let i = 0; i < 30; i++) if (distCount[i] > 0) distSyms++;
  if (distSyms === 0) distCount[0] = 1;
  else if (distSyms === 1) {
    for (let i = 0; i < 30; i++) if (distCount[i] === 0) { distCount[i] = 1; break; }
  }

  // Fixed-Huffman size estimate.
  let fixedBits = 3;
  for (let t = t0; t < t1; t++) {
    fixedBits += FIXED_LIT_LEN[tok.sym[t]];
    const s = tok.sym[t];
    if (s >= 257) fixedBits += LEN_EXTRA[s - 257];
    if (tok.distA[t] > 0) fixedBits += 5 + DIST_EXTRA[DIST_SYM[tok.distA[t]]];
  }
  fixedBits += 7; // end-of-block

  // Dynamic Huffman.
  const litLen = buildLengths(litCount, 15);
  const distLen = buildLengths(distCount, 15);
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // RLE the code lengths with 16/17/18.
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const clItems = []; // [symbol, extraValue, extraBits]
  {
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      if (v === 0) {
        let left = run;
        while (left >= 11) { const take = Math.min(left, 138); clItems.push([18, take - 11, 7]); left -= take; }
        if (left >= 3) { clItems.push([17, left - 3, 3]); left = 0; }
        while (left > 0) { clItems.push([0, 0, 0]); left--; }
      } else {
        clItems.push([v, 0, 0]);
        let left = run - 1;
        while (left >= 3) { const take = Math.min(left, 6); clItems.push([16, take - 3, 2]); left -= take; }
        while (left > 0) { clItems.push([v, 0, 0]); left--; }
      }
      i += run;
    }
  }
  const clCount = new Int32Array(19);
  for (const [s] of clItems) clCount[s]++;
  let clSyms = 0;
  for (let i = 0; i < 19; i++) if (clCount[i] > 0) clSyms++;
  if (clSyms === 1) clCount[clCount[0] > 0 ? 1 : 0] = 1;
  const clLen = buildLengths(clCount, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  // Safety net: the length-limited Huffman repair above must leave complete
  // codes (Kraft sum 1). If it ever does not, fall back to a fixed block.
  const kraftOk = (lens, maxBits) => {
    let sum = 0;
    for (let i = 0; i < lens.length; i++) if (lens[i] > 0) sum += 1 << (maxBits - lens[i]);
    return sum === 1 << maxBits;
  };
  const dynValid = kraftOk(litLen, 15) && kraftOk(distLen, 15) && kraftOk(clLen, 7);
  let dynBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const [s, , eb] of clItems) dynBits += clLen[s] + eb;
  for (let t = t0; t < t1; t++) {
    dynBits += litLen[tok.sym[t]];
    const s = tok.sym[t];
    if (s >= 257) dynBits += LEN_EXTRA[s - 257];
    if (tok.distA[t] > 0) dynBits += distLen[DIST_SYM[tok.distA[t]]] + DIST_EXTRA[DIST_SYM[tok.distA[t]]];
  }
  dynBits += litLen[256];

  if (!dynValid || fixedBits <= dynBits) {
    w.writeBits(final ? 1 : 0, 1);
    w.writeBits(1, 2); // fixed Huffman
    const litCode = canonicalCodes(FIXED_LIT_LEN);
    const distCode = canonicalCodes(FIXED_DIST_LEN);
    for (let t = t0; t < t1; t++) {
      const s = tok.sym[t];
      w.writeCode(litCode[s], FIXED_LIT_LEN[s]);
      if (s >= 257) w.writeBits(tok.lenA[t] - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      if (tok.distA[t] > 0) {
        const ds = DIST_SYM[tok.distA[t]];
        w.writeCode(distCode[ds], 5);
        w.writeBits(tok.distA[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeCode(litCode[256], 7);
    return;
  }

  w.writeBits(final ? 1 : 0, 1);
  w.writeBits(2, 2); // dynamic Huffman
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.writeBits(clLen[CL_ORDER[i]], 3);
  const clCode = canonicalCodes(clLen);
  for (const [s, extra, eb] of clItems) {
    w.writeCode(clCode[s], clLen[s]);
    if (eb > 0) w.writeBits(extra, eb);
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  for (let t = t0; t < t1; t++) {
    const s = tok.sym[t];
    w.writeCode(litCode[s], litLen[s]);
    if (s >= 257) w.writeBits(tok.lenA[t] - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
    if (tok.distA[t] > 0) {
      const ds = DIST_SYM[tok.distA[t]];
      w.writeCode(distCode[ds], distLen[ds]);
      w.writeBits(tok.distA[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCode[256], litLen[256]);
}

// --- Optimal-parsing LZ77 (zopfli-style DP) ---------------------------------

const GROUP_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const IS_GROUP_MAX = new Uint8Array(259);
for (const g of GROUP_MAX) IS_GROUP_MAX[g] = 1;

// Optimal parse of `data` under the given Huffman code lengths (litLen for
// symbols 0..285, distLen for distances 0..29). Returns tokens in the same
// shape tokenize() does. The DP minimises total bits: at each position it
// considers a literal and, for the longest match found, every length that is
// the largest of its length-symbol group (plus the longest length itself).
function optimalParse(data, litLen, distLen, chainLimit, rowStride = 0) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const cost = new Float64Array(n + 1);
  for (let i = 1; i <= n; i++) cost[i] = Infinity;
  const parLen = new Int32Array(n + 1);
  const parDist = new Int32Array(n + 1);
  // Distances worth testing directly at every position: runs (1..3) and the
  // same column in the previous row (rowStride). Screenshot rows shift by a
  // few columns between rows, so a narrow band around the stride is tested,
  // not just the stride itself. The hash chain often buries these under
  // many same-triple positions. (Wider bands and 2x/3x stride multiples
  // were measured: no better result, up to twice the time.)
  const extraDists = rowStride > 0
    ? (() => {
        const ds = [1, 2, 3];
        const base = rowStride;
        for (let o = -2; o <= 2; o++) ds.push(base + o);
        return ds;
      })()
    : [1, 2, 3];
  const maxExtra = extraDists[extraDists.length - 1];
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    let h = -1;
    if (i + 2 < n) {
      h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0xffff;
      prev[i] = head[h];
      head[h] = i;
    }
    const litC = ci + litLen[data[i]];
    if (litC < cost[i + 1]) { cost[i + 1] = litC; parLen[i + 1] = 0; }
    if (h < 0) continue;
    let cand = prev[i];
    let bestLen = 2;
    let bestDist = 0;
    let chain = chainLimit;
    const maxLen = n - i < MAX_MATCH ? n - i : MAX_MATCH;
    const limit = i - WINDOW;
    // Direct candidates first: they are cheap to test and often the best.
    // All distances are <= maxExtra, so the d > i guard only matters while
    // i < maxExtra (the first few rows); skip it for the bulk of the data.
    for (let k = 0; k < extraDists.length; k++) {
      const d = extraDists[k];
      if (i < maxExtra && d > i) continue;
      const c0 = i - d;
      if (data[c0] !== data[i] || data[c0 + 1] !== data[i + 1] || data[c0 + 2] !== data[i + 2]) continue;
      let l = 3;
      while (l < maxLen && data[c0 + l] === data[i + l]) l++;
      if (l > bestLen) {
        bestLen = l;
        bestDist = d;
        if (l >= MAX_MATCH) break;
      }
    }
    if (bestLen < NICE_LEN) {
      while (cand >= 0 && cand >= limit && chain-- > 0) {
        if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) {
          let l = 0;
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
          if (l > bestLen) {
            bestLen = l;
            bestDist = i - cand;
            if (l >= NICE_LEN) break;
          }
        }
        cand = prev[cand];
      }
    }
    if (bestLen < MIN_MATCH) continue;
    const dsym = DIST_SYM[bestDist];
    const dc = distLen[dsym] + DIST_EXTRA[dsym];
    const base = ci + dc;
    for (let g = 0; g < GROUP_MAX.length; g++) {
      const L = GROUP_MAX[g];
      if (L > bestLen) break;
      const s = LEN_SYM[L];
      const nc = base + litLen[257 + s] + LEN_EXTRA[s];
      if (nc < cost[i + L]) { cost[i + L] = nc; parLen[i + L] = L; parDist[i + L] = bestDist; }
    }
    if (!IS_GROUP_MAX[bestLen]) {
      const s = LEN_SYM[bestLen];
      const nc = base + litLen[257 + s] + LEN_EXTRA[s];
      if (nc < cost[i + bestLen]) { cost[i + bestLen] = nc; parLen[i + bestLen] = bestLen; parDist[i + bestLen] = bestDist; }
    }
  }
  const sym = [];
  const lenA = [];
  const distA = [];
  const posA = [];
  let j = n;
  const rev = [];
  while (j > 0) {
    const L = parLen[j];
    if (L === 0) { rev.push([data[j - 1], 0, 0, j - 1]); j--; }
    else { rev.push([257 + LEN_SYM[L], L, parDist[j], j - L]); j -= L; }
  }
  rev.reverse();
  for (const t of rev) { sym.push(t[0]); lenA.push(t[1]); distA.push(t[2]); posA.push(t[3]); }
  return { sym, lenA, distA, posA };
}

// Code lengths from a token stream (global frequencies), for the DP's cost
// model. Every symbol gets a pseudo-count of 1: a symbol the previous pass
// never used must not cost 0, or the next pass would treat it as free and
// emit it everywhere (and pay full price for it in the real encoding).
function lengthsOf(tok) {
  const litCount = new Int32Array(288);
  const distCount = new Int32Array(32);
  for (let t = 0; t < tok.sym.length; t++) {
    litCount[tok.sym[t]]++;
    if (tok.distA[t] > 0) distCount[DIST_SYM[tok.distA[t]]]++;
  }
  litCount[256]++;
  for (let i = 0; i < 288; i++) litCount[i]++;
  for (let i = 0; i < 30; i++) distCount[i]++;
  return { litLen: buildLengths(litCount, 15), distLen: buildLengths(distCount, 15) };
}

// Encode tokens as one zlib stream (shared with deflateBest).
function zlibOf(tok, data) {
  const w = new BitWriter();
  const n = tok.sym.length;
  let t0 = 0;
  while (t0 < n) {
    let t1 = t0 + 1;
    while (t1 < n && tok.posA[t1] - tok.posA[t0] < BLOCK_BYTES) t1++;
    writeBlock(w, tok, t0, t1, t1 >= n);
    t0 = t1;
  }
  w.align();
  const body = w.result();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const a = adler32(data);
  out[2 + body.length] = (a >>> 24) & 0xff;
  out[3 + body.length] = (a >>> 16) & 0xff;
  out[4 + body.length] = (a >>> 8) & 0xff;
  out[5 + body.length] = a & 0xff;
  return out;
}

// Optimal-parsing deflate: start from a cost model, run DP passes that
// re-estimate costs from each pass's tokens. The caller chooses the first
// cost model and the chain limit from the image (see main.ts): a lazy-parse
// init plus a long chain for few-colour images, whose greedy statistics are
// peaked and whose hash chains are long; a histogram init (accurate literal
// costs, neutral length/distance costs — a lazy init biases the DP toward
// the short matches the greedy parse happens to find) plus a short chain
// for many-colour images. `rowStride` enables direct near-stride distance
// candidates; pass 0 to disable (alpha images: the stride match rarely
// holds because alpha drifts row to row, and the extra candidates mislead
// the DP's cost model).
export function deflateOptimal(data, passes = 2, chainLimit = 32, rowStride = 0, init = 'hist') {
  try {
    if (data.length === 0) return deflateBest(data);
    const chain = chainLimit > 0 ? chainLimit : 32;
    const stride = rowStride;
    const first = init || 'hist';
    let litLen;
    let distLen;
    if (first === 'hist') {
      const counts = new Int32Array(288);
      for (let i = 0; i < data.length; i++) counts[data[i]]++;
      counts[256]++;
      for (let i = 0; i < 288; i++) counts[i]++;
      litLen = buildLengths(counts, 15);
      distLen = FIXED_DIST_LEN;
    } else {
      ({ litLen, distLen } = lengthsOf(tokenize(data)));
    }
    let tok = null;
    for (let p = 0; p < passes; p++) {
      tok = optimalParse(data, litLen, distLen, chain, stride);
      ({ litLen, distLen } = lengthsOf(tok));
    }
    return zlibOf(tok, data);
  } catch {
    return null;
  }
}

// --- Top level --------------------------------------------------------------

// Encode `data` as one zlib stream. Null on any failure.
export function deflateBest(data) {
  try {
    if (data.length === 0) {
      const out = new Uint8Array([0x78, 0xda, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]);
      return out;
    }
    const tok = tokenize(data);
    const w = new BitWriter();
    const n = tok.sym.length;
    let t0 = 0;
    while (t0 < n) {
      // Close the block once it covers BLOCK_BYTES input bytes.
      let t1 = t0 + 1;
      while (t1 < n && tok.posA[t1] - tok.posA[t0] < BLOCK_BYTES) t1++;
      const final = t1 >= n;
      writeBlock(w, tok, t0, t1, final);
      t0 = t1;
    }
    w.align();
    const body = w.result();
    const out = new Uint8Array(2 + body.length + 4);
    out[0] = 0x78;
    out[1] = 0xda;
    out.set(body, 2);
    const a = adler32(data);
    out[2 + body.length] = (a >>> 24) & 0xff;
    out[3 + body.length] = (a >>> 16) & 0xff;
    out[4 + body.length] = (a >>> 8) & 0xff;
    out[5 + body.length] = a & 0xff;
    return out;
  } catch {
    return null;
  }
}
