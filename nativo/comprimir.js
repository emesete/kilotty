// SPDX-License-Identifier: GPL-3.0-or-later
// The deflate part is a JavaScript translation, made in 2026, of deflate.c and trees.c from GNU gzip:
// Copyright (C) 1997-1999, 2006, 2009-2026 Free Software Foundation, Inc.; Copyright (C) 1992-1993 Jean-loup Gailly.
// See LICENSE and CREDITS.md.
//
// Compresores y descompresores en JavaScript, para el anfitrión (ord-bytes.js: gzip con niveles, bzip2, xz,
// lzma, tar z/j/J). Todo trabaja con Uint8Array y es síncrono.
//   - deflate: el de GNU gzip (deflate.c y trees.c) tal cual, para dar los mismos bytes que GNU en todos los
//     niveles (el nivel 6 lo hace también la GPU: nat.wgsl).
//   - inflate: para probar (-t) y listar sin la GPU.
//   - bzip2: descompresor completo; compresor válido (BWT por duplicación de prefijos, MTF, Huffman con
//     varias tablas refinadas como bzip2). No da los mismos bytes que bzip2, pero sí lo mismo al descomprimir.
//   - LZMA, LZMA2, .xz y .lzma: descompresor completo (con filtros delta y BCJ x86); compresor LZMA sencillo
//     (cadenas de hash, voraz con un paso perezoso) en trozos LZMA2.

// ---------------------------------------------------------------- CRC
const CRC32 = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
export function crc32(b, c0 = 0) {
  let c = ~c0;
  for (let i = 0; i < b.length; i++) c = CRC32[(c ^ b[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
// CRC-64 de xz (ECMA-182, reflejado), en dos mitades de 32 bits
const CRC64 = (() => {
  const lo = new Uint32Array(256), hi = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let l = n, h = 0;
    for (let k = 0; k < 8; k++) {
      const b = l & 1;
      l = ((l >>> 1) | ((h & 1) << 31)) >>> 0; h >>>= 1;
      if (b) { l = (l ^ 0xD7870F42) >>> 0; h = (h ^ 0xC96C5795) >>> 0; }
    }
    lo[n] = l; hi[n] = h;
  }
  return { lo, hi };
})();
export function crc64(b) {
  let l = 0xFFFFFFFF, h = 0xFFFFFFFF;
  for (let i = 0; i < b.length; i++) {
    const k = (l ^ b[i]) & 255;
    const nl = ((l >>> 8) | ((h & 255) << 24)) >>> 0, nh = h >>> 8;
    l = (nl ^ CRC64.lo[k]) >>> 0; h = (nh ^ CRC64.hi[k]) >>> 0;
  }
  return [~l >>> 0, ~h >>> 0];
}
// CRC de bzip2 (el de cksum, sin reflejar)
const CRCBZ = (() => { const t = new Int32Array(256); for (let i = 0; i < 256; i++) { let c = i << 24; for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1; t[i] = c; } return t; })();

// Una salida de bytes que crece
class Salida {
  constructor(n = 1024) { this.b = new Uint8Array(Math.max(16, n)); this.n = 0; }
  sitio(k) { if (this.n + k > this.b.length) { const b = new Uint8Array(Math.max(this.b.length * 2, this.n + k)); b.set(this.b.subarray(0, this.n)); this.b = b; } }
  byte(x) { if (this.n >= this.b.length) this.sitio(1); this.b[this.n++] = x; }
  bytes(a) { this.sitio(a.length); this.b.set(a, this.n); this.n += a.length; }
  le32(x) { this.byte(x & 255); this.byte((x >>> 8) & 255); this.byte((x >>> 16) & 255); this.byte((x >>> 24) & 255); }
  fin() { return this.b.slice(0, this.n); }
}
export const juntar = (partes) => {
  const n = partes.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n);
  let k = 0;
  for (const p of partes) { o.set(p, k); k += p.length; }
  return o;
};

// ---------------------------------------------------------------- deflate de GNU gzip
const WSIZE = 32768, WMASK = WSIZE - 1, MIN_MATCH = 3, MAX_MATCH = 258, MIN_LOOKAHEAD = MAX_MATCH + MIN_MATCH + 1;
const MAX_DIST = WSIZE - MIN_LOOKAHEAD, HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1, H_SHIFT = 5;
const TOO_FAR = 4096, LIT_BUFSIZE = 0x8000, DIST_BUFSIZE = LIT_BUFSIZE;
// good_length, max_lazy, nice_length, max_chain (configuration_table de deflate.c)
const CONFIG = [[0, 0, 0, 0], [4, 4, 8, 4], [4, 5, 16, 8], [4, 6, 32, 32], [4, 4, 16, 16], [8, 16, 32, 32], [8, 16, 128, 128],
  [8, 32, 128, 256], [32, 128, 258, 1024], [32, 258, 258, 4096]];
const XL = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const XD = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const XB = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7];
const BL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const L_CODES = 286, D_CODES = 30, BL_CODES = 19, HEAP_SIZE = 2 * L_CODES + 1, MAX_BITS = 15, MAX_BL_BITS = 7, LITERALS = 256, END_BLOCK = 256;
const biReverse = (code, len) => { let r = 0; do { r |= code & 1; code >>= 1; r <<= 1; } while (--len > 0); return r >> 1; };

let TD = null;
function tablasDeflate() {
  if (TD) return TD;
  const baseLength = new Int32Array(29), lengthCode = new Uint8Array(256), baseDist = new Int32Array(30), distCode = new Uint8Array(512);
  let length = 0, code;
  for (code = 0; code < 28; code++) { baseLength[code] = length; for (let n = 0; n < 1 << XL[code]; n++) lengthCode[length++] = code; }
  lengthCode[length - 1] = code;
  let dist = 0;
  for (code = 0; code < 16; code++) { baseDist[code] = dist; for (let n = 0; n < 1 << XD[code]; n++) distCode[dist++] = code; }
  dist >>= 7;
  for (; code < D_CODES; code++) { baseDist[code] = dist << 7; for (let n = 0; n < 1 << (XD[code] - 7); n++) distCode[256 + dist++] = code; }
  const sLen = new Int32Array(L_CODES + 2), sCode = new Int32Array(L_CODES + 2), cuenta = new Int32Array(MAX_BITS + 1);
  let n = 0;
  while (n <= 143) { sLen[n++] = 8; cuenta[8]++; }
  while (n <= 255) { sLen[n++] = 9; cuenta[9]++; }
  while (n <= 279) { sLen[n++] = 7; cuenta[7]++; }
  while (n <= 287) { sLen[n++] = 8; cuenta[8]++; }
  codigos(sLen, sCode, L_CODES + 1, cuenta);
  const sdLen = new Int32Array(D_CODES).fill(5), sdCode = Int32Array.from({ length: D_CODES }, (_, i) => biReverse(i, 5));
  TD = { baseLength, lengthCode, baseDist, distCode, sLen, sCode, sdLen, sdCode };
  return TD;
}
// gen_codes: los códigos canónicos (al revés, como se envían) a partir de las longitudes
function codigos(len, code, maxCode, cuenta) {
  const next = new Int32Array(MAX_BITS + 1);
  let c = 0;
  for (let bits = 1; bits <= MAX_BITS; bits++) next[bits] = c = ((c + cuenta[bits - 1]) << 1) & 0xffff;
  for (let n = 0; n <= maxCode; n++) { const l = len[n]; if (l === 0) continue; code[n] = biReverse(next[l]++, l); }
}

// Los datos comprimidos con deflate (sin cabecera), los mismos bytes que GNU gzip con ese nivel (1…9)
export function deflateGNU(input, level = 6) {
  const T = tablasDeflate();
  const [good, maxLazy, nice, maxChain] = CONFIG[level];
  const win = new Uint8Array(2 * WSIZE), prev = new Uint16Array(WSIZE), head = new Uint16Array(HASH_SIZE);
  let inPos = 0;
  const leer = (off, size) => { const n = Math.min(size, input.length - inPos); win.set(input.subarray(inPos, inPos + n), off); inPos += n; return n; };
  const S = new Salida(input.length + (input.length >> 3) + 64);
  let bb = 0, bv = 0;
  const bits = (value, length) => { bb |= value << bv; bv += length; while (bv >= 8) { S.byte(bb & 255); bb >>>= 8; bv -= 8; } };
  const windup = () => { if (bv > 0) S.byte(bb & 255); bb = 0; bv = 0; };
  // árboles: fc (frecuencia o código) y dl (padre o longitud), como las uniones de trees.c
  const lFc = new Int32Array(HEAP_SIZE), lDl = new Int32Array(HEAP_SIZE);
  const dFc = new Int32Array(2 * D_CODES + 1), dDl = new Int32Array(2 * D_CODES + 1);
  const bFc = new Int32Array(2 * BL_CODES + 1), bDl = new Int32Array(2 * BL_CODES + 1);
  const descL = { fc: lFc, dl: lDl, sLen: T.sLen, extra: XL, base: LITERALS + 1, elems: L_CODES, maxLength: MAX_BITS, maxCode: 0 };
  const descD = { fc: dFc, dl: dDl, sLen: T.sdLen, extra: XD, base: 0, elems: D_CODES, maxLength: MAX_BITS, maxCode: 0 };
  const descB = { fc: bFc, dl: bDl, sLen: null, extra: XB, base: 0, elems: BL_CODES, maxLength: MAX_BL_BITS, maxCode: 0 };
  const heap = new Int32Array(2 * L_CODES + 1), depth = new Int32Array(2 * L_CODES + 1), blCount = new Int32Array(MAX_BITS + 1);
  let heapLen = 0, heapMax = 0, optLen = 0, staticLen = 0;
  const lBuf = new Uint8Array(LIT_BUFSIZE), dBuf = new Uint16Array(DIST_BUFSIZE), flagBuf = new Uint8Array(LIT_BUFSIZE / 8);
  let lastLit = 0, lastDist = 0, lastFlags = 0, flags = 0, flagBit = 1;
  let strstart = 0, blockStart = 0, lookahead = 0, eofile = false, insH = 0, prevLength = 0, matchStart = 0;

  const initBlock = () => {
    lFc.fill(0, 0, L_CODES); dFc.fill(0, 0, D_CODES); bFc.fill(0, 0, BL_CODES);
    lFc[END_BLOCK] = 1; optLen = staticLen = 0; lastLit = lastDist = lastFlags = 0; flags = 0; flagBit = 1;
  };
  const smaller = (fc, n, m) => fc[n] < fc[m] || (fc[n] === fc[m] && depth[n] <= depth[m]);
  const pqdownheap = (fc, k) => {
    const v = heap[k];
    let j = k << 1;
    while (j <= heapLen) {
      if (j < heapLen && smaller(fc, heap[j + 1], heap[j])) j++;
      if (smaller(fc, v, heap[j])) break;
      heap[k] = heap[j]; k = j; j <<= 1;
    }
    heap[k] = v;
  };
  const genBitlen = (d) => {
    const { fc, dl, extra, base, maxCode, maxLength, sLen } = d;
    blCount.fill(0);
    dl[heap[heapMax]] = 0;
    let h, overflow = 0;
    for (h = heapMax + 1; h < HEAP_SIZE; h++) {
      const n = heap[h];
      let b = dl[dl[n]] + 1;
      if (b > maxLength) { b = maxLength; overflow++; }
      dl[n] = b;
      if (n > maxCode) continue;
      blCount[b]++;
      const xbits = n >= base ? extra[n - base] : 0;
      const f = fc[n];
      optLen += f * (b + xbits);
      if (sLen) staticLen += f * (sLen[n] + xbits);
    }
    if (overflow === 0) return;
    do {
      let b = maxLength - 1;
      while (blCount[b] === 0) b--;
      blCount[b]--; blCount[b + 1] += 2; blCount[maxLength]--;
      overflow -= 2;
    } while (overflow > 0);
    for (let b = maxLength; b !== 0; b--) {
      let n = blCount[b];
      while (n !== 0) {
        const m = heap[--h];
        if (m > maxCode) continue;
        if (dl[m] !== b) { optLen += (b - dl[m]) * fc[m]; dl[m] = b; }
        n--;
      }
    }
  };
  const buildTree = (d) => {
    const { fc, dl, sLen, elems } = d;
    let maxCode = -1, node = elems;
    heapLen = 0; heapMax = HEAP_SIZE;
    for (let n = 0; n < elems; n++) {
      if (fc[n] !== 0) { heap[++heapLen] = maxCode = n; depth[n] = 0; } else dl[n] = 0;
    }
    while (heapLen < 2) {
      const nw = heap[++heapLen] = maxCode < 2 ? ++maxCode : 0;
      fc[nw] = 1; depth[nw] = 0; optLen--; if (sLen) staticLen -= sLen[nw];
    }
    d.maxCode = maxCode;
    for (let n = heapLen >> 1; n >= 1; n--) pqdownheap(fc, n);
    do {
      const n = heap[1]; heap[1] = heap[heapLen--]; pqdownheap(fc, 1);
      const m = heap[1];
      heap[--heapMax] = n; heap[--heapMax] = m;
      fc[node] = fc[n] + fc[m];
      depth[node] = (Math.max(depth[n], depth[m]) + 1) & 255;
      dl[n] = dl[m] = node;
      heap[1] = node++;
      pqdownheap(fc, 1);
    } while (heapLen >= 2);
    heap[--heapMax] = heap[1];
    genBitlen(d);
    codigos(dl, fc, maxCode, blCount);
  };
  const scanTree = (dl, maxCode) => {
    let prevlen = -1, nextlen = dl[0], count = 0, maxCount = 7, minCount = 4;
    if (nextlen === 0) { maxCount = 138; minCount = 3; }
    dl[maxCode + 1] = 0xffff;
    for (let n = 0; n <= maxCode; n++) {
      const curlen = nextlen; nextlen = dl[n + 1];
      if (++count < maxCount && curlen === nextlen) continue;
      else if (count < minCount) bFc[curlen] += count;
      else if (curlen !== 0) { if (curlen !== prevlen) bFc[curlen]++; bFc[16]++; }
      else if (count <= 10) bFc[17]++;
      else bFc[18]++;
      count = 0; prevlen = curlen;
      if (nextlen === 0) { maxCount = 138; minCount = 3; } else if (curlen === nextlen) { maxCount = 6; minCount = 3; } else { maxCount = 7; minCount = 4; }
    }
  };
  const sendTree = (dl, maxCode) => {
    let prevlen = -1, nextlen = dl[0], count = 0, maxCount = 7, minCount = 4;
    if (nextlen === 0) { maxCount = 138; minCount = 3; }
    for (let n = 0; n <= maxCode; n++) {
      const curlen = nextlen; nextlen = dl[n + 1];
      if (++count < maxCount && curlen === nextlen) continue;
      else if (count < minCount) { do bits(bFc[curlen], bDl[curlen]); while (--count !== 0); }
      else if (curlen !== 0) {
        if (curlen !== prevlen) { bits(bFc[curlen], bDl[curlen]); count--; }
        bits(bFc[16], bDl[16]); bits(count - 3, 2);
      } else if (count <= 10) { bits(bFc[17], bDl[17]); bits(count - 3, 3); }
      else { bits(bFc[18], bDl[18]); bits(count - 11, 7); }
      count = 0; prevlen = curlen;
      if (nextlen === 0) { maxCount = 138; minCount = 3; } else if (curlen === nextlen) { maxCount = 6; minCount = 3; } else { maxCount = 7; minCount = 4; }
    }
  };
  const buildBlTree = () => {
    scanTree(lDl, descL.maxCode); scanTree(dDl, descD.maxCode);
    buildTree(descB);
    let mb;
    for (mb = BL_CODES - 1; mb >= 3; mb--) if (bDl[BL_ORDER[mb]] !== 0) break;
    optLen += 3 * (mb + 1) + 5 + 5 + 4;
    return mb;
  };
  const dCode = (d) => (d < 256 ? T.distCode[d] : T.distCode[256 + (d >> 7)]);
  const ctTally = (dist, lc) => {
    lBuf[lastLit++] = lc;
    if (dist === 0) lFc[lc]++;
    else {
      dist--;
      lFc[T.lengthCode[lc] + LITERALS + 1]++;
      dFc[dCode(dist)]++;
      dBuf[lastDist++] = dist;
      flags |= flagBit;
    }
    flagBit = (flagBit << 1) & 255;
    if ((lastLit & 7) === 0) { flagBuf[lastFlags++] = flags; flags = 0; flagBit = 1; }
    if (level > 2 && (lastLit & 0xfff) === 0) {
      let outLength = lastLit * 8;
      const inLength = strstart - blockStart;
      for (let dc = 0; dc < D_CODES; dc++) outLength += dFc[dc] * (5 + XD[dc]);
      outLength = Math.floor(outLength / 8);
      if (lastDist < Math.floor(lastLit / 2) && outLength < Math.floor(inLength / 2)) return true;
    }
    return lastLit === LIT_BUFSIZE - 1 || lastDist === DIST_BUFSIZE;
  };
  const compressBlock = (lc_, ll, dc_, dl_) => {
    let lx = 0, dx = 0, fx = 0, flag = 0;
    if (lastLit !== 0) do {
      if ((lx & 7) === 0) flag = flagBuf[fx++];
      let lc = lBuf[lx++];
      if ((flag & 1) === 0) bits(lc_[lc], ll[lc]);
      else {
        let code = T.lengthCode[lc];
        bits(lc_[code + LITERALS + 1], ll[code + LITERALS + 1]);
        let extra = XL[code];
        if (extra !== 0) { lc -= T.baseLength[code]; bits(lc, extra); }
        let dist = dBuf[dx++];
        code = dCode(dist);
        bits(dc_[code], dl_[code]);
        extra = XD[code];
        if (extra !== 0) { dist -= T.baseDist[code]; bits(dist, extra); }
      }
      flag >>= 1;
    } while (lx < lastLit);
    bits(lc_[END_BLOCK], ll[END_BLOCK]);
  };
  const flushBlock = (buf, storedLen, eof) => {
    flagBuf[lastFlags] = flags;
    buildTree(descL); buildTree(descD);
    const maxBlindex = buildBlTree();
    let optLenb = Math.floor((optLen + 3 + 7) / 8);
    const staticLenb = Math.floor((staticLen + 3 + 7) / 8);
    if (staticLenb <= optLenb) optLenb = staticLenb;
    if (storedLen + 4 <= optLenb && buf >= 0) {
      bits(eof, 3);
      windup();
      S.byte(storedLen & 255); S.byte((storedLen >> 8) & 255); S.byte(~storedLen & 255); S.byte((~storedLen >> 8) & 255);
      S.bytes(win.subarray(buf, buf + storedLen));
    } else if (staticLenb === optLenb) {
      bits(2 + eof, 3);
      compressBlock(T.sCode, T.sLen, T.sdCode, T.sdLen);
    } else {
      bits(4 + eof, 3);
      const lcodes = descL.maxCode + 1, dcodes = descD.maxCode + 1, blcodes = maxBlindex + 1;
      bits(lcodes - 257, 5); bits(dcodes - 1, 5); bits(blcodes - 4, 4);
      for (let r = 0; r < blcodes; r++) bits(bDl[BL_ORDER[r]], 3);
      sendTree(lDl, lcodes - 1); sendTree(dDl, dcodes - 1);
      compressBlock(lFc, lDl, dFc, dDl);
    }
    initBlock();
    if (eof) windup();
  };
  const FLUSH = (eof) => flushBlock(blockStart >= 0 ? blockStart : -1, strstart - blockStart, eof);
  const fillWindow = () => {
    let more = 2 * WSIZE - lookahead - strstart;
    if (strstart >= WSIZE + MAX_DIST) {
      win.copyWithin(0, WSIZE, 2 * WSIZE);
      matchStart -= WSIZE; strstart -= WSIZE; blockStart -= WSIZE;
      for (let n = 0; n < HASH_SIZE; n++) { const m = head[n]; head[n] = m >= WSIZE ? m - WSIZE : 0; }
      for (let n = 0; n < WSIZE; n++) { const m = prev[n]; prev[n] = m >= WSIZE ? m - WSIZE : 0; }
      more += WSIZE;
    }
    if (!eofile) {
      const n = leer(strstart + lookahead, more);
      if (n === 0) { eofile = true; win.fill(0, strstart + lookahead, strstart + lookahead + MIN_MATCH - 1); }
      else lookahead += n;
    }
  };
  const longestMatch = (curMatch) => {
    let chain = maxChain;
    let bestLen = prevLength;
    const limit = strstart > MAX_DIST ? strstart - MAX_DIST : 0;
    const strend = strstart + MAX_MATCH;
    let scanEnd1 = win[strstart + bestLen - 1], scanEnd = win[strstart + bestLen];
    if (prevLength >= good) chain >>= 2;
    do {
      let match = curMatch;
      if (win[match + bestLen] !== scanEnd || win[match + bestLen - 1] !== scanEnd1 || win[match] !== win[strstart] || win[match + 1] !== win[strstart + 1]) continue;
      let scan = strstart + 2;
      match += 2;
      // como el bucle de C: de 8 en 8, y solo entonces mira el final
      for (;;) {
        if (win[++scan] !== win[++match]) break; if (win[++scan] !== win[++match]) break;
        if (win[++scan] !== win[++match]) break; if (win[++scan] !== win[++match]) break;
        if (win[++scan] !== win[++match]) break; if (win[++scan] !== win[++match]) break;
        if (win[++scan] !== win[++match]) break; if (win[++scan] !== win[++match]) break;
        if (!(scan < strend)) break;
      }
      const len = MAX_MATCH - (strend - scan);
      if (len > bestLen) {
        matchStart = curMatch;
        bestLen = len;
        if (len >= nice) break;
        scanEnd1 = win[strstart + bestLen - 1];
        scanEnd = win[strstart + bestLen];
      }
    } while ((curMatch = prev[curMatch & WMASK]) > limit && --chain !== 0);
    return bestLen;
  };
  const insert = (s) => {
    insH = ((insH << H_SHIFT) ^ win[s + MIN_MATCH - 1]) & HASH_MASK;
    const h = head[insH];
    prev[s & WMASK] = h;
    head[insH] = s;
    return h;
  };

  // lm_init
  lookahead = leer(0, 2 * WSIZE);
  initBlock();
  if (lookahead === 0) { eofile = true; lookahead = 0; }
  else {
    while (lookahead < MIN_LOOKAHEAD && !eofile) fillWindow();
    insH = 0;
    for (let j = 0; j < MIN_MATCH - 1; j++) insH = ((insH << H_SHIFT) ^ win[j]) & HASH_MASK;
  }
  if (level <= 3) {
    // deflate_fast
    let matchLength = 0;
    prevLength = MIN_MATCH - 1;
    while (lookahead !== 0) {
      const hashHead = insert(strstart);
      if (hashHead !== 0 && strstart - hashHead <= MAX_DIST && strstart <= 2 * WSIZE - MIN_LOOKAHEAD) {
        matchLength = longestMatch(hashHead);
        if (matchLength > lookahead) matchLength = lookahead;
      }
      let flush;
      if (matchLength >= MIN_MATCH) {
        flush = ctTally(strstart - matchStart, matchLength - MIN_MATCH);
        lookahead -= matchLength;
        if (matchLength <= maxLazy) {
          matchLength--;
          do { strstart++; insert(strstart); } while (--matchLength !== 0);
          strstart++;
        } else {
          strstart += matchLength;
          matchLength = 0;
          insH = win[strstart];
          insH = ((insH << H_SHIFT) ^ win[strstart + 1]) & HASH_MASK;
        }
      } else {
        flush = ctTally(0, win[strstart]);
        lookahead--;
        strstart++;
      }
      if (flush) { FLUSH(0); blockStart = strstart; }
      while (lookahead < MIN_LOOKAHEAD && !eofile) fillWindow();
    }
    FLUSH(1);
  } else {
    // deflate (con evaluación perezosa)
    let matchAvailable = false, matchLength = MIN_MATCH - 1;
    while (lookahead !== 0) {
      const hashHead = insert(strstart);
      prevLength = matchLength;
      const prevMatch = matchStart;
      matchLength = MIN_MATCH - 1;
      if (hashHead !== 0 && prevLength < maxLazy && strstart - hashHead <= MAX_DIST && strstart <= 2 * WSIZE - MIN_LOOKAHEAD) {
        matchLength = longestMatch(hashHead);
        if (matchLength > lookahead) matchLength = lookahead;
        if (matchLength === MIN_MATCH && strstart - matchStart > TOO_FAR) matchLength--;
      }
      if (prevLength >= MIN_MATCH && matchLength <= prevLength) {
        const flush = ctTally(strstart - 1 - prevMatch, prevLength - MIN_MATCH);
        lookahead -= prevLength - 1;
        prevLength -= 2;
        do { strstart++; insert(strstart); } while (--prevLength !== 0);
        matchAvailable = false;
        matchLength = MIN_MATCH - 1;
        strstart++;
        if (flush) { FLUSH(0); blockStart = strstart; }
      } else if (matchAvailable) {
        if (ctTally(0, win[strstart - 1])) { FLUSH(0); blockStart = strstart; }
        strstart++;
        lookahead--;
      } else {
        matchAvailable = true;
        strstart++;
        lookahead--;
      }
      while (lookahead < MIN_LOOKAHEAD && !eofile) fillWindow();
    }
    if (matchAvailable) ctTally(0, win[strstart - 1]);
    FLUSH(1);
  }
  return S.fin();
}

// Un .gz como el de GNU gzip: nombre (sin directorio) y fecha (segundos) en la cabecera si se dan
export function gzipGNU(datos, { nivel = 6, nombre = '', mtime = 0 } = {}) {
  const S = new Salida(datos.length / 2 + 64);
  S.bytes([0x1f, 0x8b, 8, nombre ? 8 : 0]);
  S.le32(mtime >>> 0);
  S.byte(nivel === 9 ? 2 : nivel === 1 ? 4 : 0);
  S.byte(3);
  if (nombre) { for (const c of nombre) S.byte(c); S.byte(0); }
  S.bytes(deflateGNU(datos, nivel));
  S.le32(crc32(datos));
  S.le32(datos.length >>> 0);
  return S.fin();
}

// ---------------------------------------------------------------- inflate
class ErrorComp extends Error {}
export { ErrorComp };
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
// tabla de decodificación canónica: cuenta y símbolos por longitud
function huffInflate(lens, n) {
  const count = new Uint16Array(16), sym = new Uint16Array(n), offs = new Uint16Array(16);
  for (let i = 0; i < n; i++) count[lens[i]]++;
  count[0] = 0;
  for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + count[i - 1];
  for (let i = 0; i < n; i++) if (lens[i]) sym[offs[lens[i]]++] = i;
  return { count, sym };
}
// Descomprime deflate desde p; devuelve {out, p: el byte siguiente al final}
export function inflate(b, p = 0, salida = null) {
  const S = salida ?? new Salida(b.length * 4);
  let bitbuf = 0, bitcnt = 0;
  const need = (n) => { while (bitcnt < n) { if (p >= b.length) throw new ErrorComp('unexpected end of file'); bitbuf |= b[p++] << bitcnt; bitcnt += 8; } };
  const bitsI = (n) => { need(n); const v = bitbuf & ((1 << n) - 1); bitbuf >>>= n; bitcnt -= n; return v; };
  const decode = (h) => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bitsI(1);
      const c = h.count[len];
      if (code - c < first) return h.sym[index + (code - first)];
      index += c; first += c; first <<= 1; code <<= 1;
    }
    throw new ErrorComp('invalid compressed data--format violated');
  };
  let fixedL = null, fixedD = null;
  let last;
  do {
    last = bitsI(1);
    const tipo = bitsI(2);
    if (tipo === 0) {
      bitbuf = 0; bitcnt = 0;
      if (p + 4 > b.length) throw new ErrorComp('unexpected end of file');
      const len = b[p] | (b[p + 1] << 8), nlen = b[p + 2] | (b[p + 3] << 8);
      p += 4;
      if (len !== (~nlen & 0xffff)) throw new ErrorComp('invalid compressed data--format violated');
      if (p + len > b.length) throw new ErrorComp('unexpected end of file');
      S.bytes(b.subarray(p, p + len));
      p += len;
      continue;
    }
    let hl, hd;
    if (tipo === 1) {
      if (!fixedL) {
        const l = new Uint8Array(288);
        for (let i = 0; i < 288; i++) l[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
        fixedL = huffInflate(l, 288);
        fixedD = huffInflate(new Uint8Array(30).fill(5), 30);
      }
      hl = fixedL; hd = fixedD;
    } else if (tipo === 2) {
      const nlen = bitsI(5) + 257, ndist = bitsI(5) + 1, ncode = bitsI(4) + 4;
      const lc = new Uint8Array(19);
      for (let i = 0; i < ncode; i++) lc[BL_ORDER[i]] = bitsI(3);
      const hc = huffInflate(lc, 19);
      const lens = new Uint8Array(nlen + ndist);
      for (let i = 0; i < nlen + ndist;) {
        const s = decode(hc);
        if (s < 16) { lens[i++] = s; continue; }
        let rep, v = 0;
        if (s === 16) { if (!i) throw new ErrorComp('invalid compressed data--format violated'); v = lens[i - 1]; rep = 3 + bitsI(2); }
        else if (s === 17) rep = 3 + bitsI(3);
        else rep = 11 + bitsI(7);
        if (i + rep > nlen + ndist) throw new ErrorComp('invalid compressed data--format violated');
        while (rep--) lens[i++] = v;
      }
      hl = huffInflate(lens.subarray(0, nlen), nlen);
      hd = huffInflate(lens.subarray(nlen), ndist);
    } else throw new ErrorComp('invalid compressed data--format violated');
    for (;;) {
      let s = decode(hl);
      if (s < 256) { S.byte(s); continue; }
      if (s === 256) break;
      s -= 257;
      if (s >= 29) throw new ErrorComp('invalid compressed data--format violated');
      const len = LBASE[s] + bitsI(XL[s]);
      const ds = decode(hd);
      if (ds >= 30) throw new ErrorComp('invalid compressed data--format violated');
      const dist = DBASE[ds] + bitsI(XD[ds]);
      if (dist > S.n) throw new ErrorComp('invalid compressed data--format violated');
      S.sitio(len);
      const o = S.b;
      let k = S.n;
      for (let i = 0; i < len; i++, k++) o[k] = o[k - dist];
      S.n = k;
    }
  } while (!last);
  return { out: S, p };
}
// Un .gz entero (varios miembros seguidos): {out, error, aviso, miembros: [{nombre, mtime, crc, isize, desde, hasta}]}
export function gunzipBytes(b) {
  const S = new Salida(b.length * 4);
  const miembros = [];
  let p = 0;
  try {
    while (p < b.length) {
      if (miembros.length && b[p] !== 0x1f) {   // GNU: lo que sigue sin ser gzip se ignora con aviso (y si son ceros, sin aviso)
        let ceros = true;
        for (let i = p; i < b.length; i++) if (b[i]) { ceros = false; break; }
        return { out: S.fin(), miembros, aviso: ceros ? null : 'decompression OK, trailing garbage ignored' };
      }
      if (b.length - p < 2 || b[p] !== 0x1f || b[p + 1] !== 0x8b) {
        if (miembros.length) return { out: S.fin(), miembros, aviso: 'decompression OK, trailing garbage ignored' };
        return { out: S.fin(), miembros, error: 'not in gzip format' };
      }
      if (b.length - p < 10) throw new ErrorComp('unexpected end of file');
      const desde = p;
      if (b[p + 2] !== 8) throw new ErrorComp(`unknown method ${b[p + 2]} -- not supported`);
      const fl = b[p + 3];
      const mtime = (b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24)) >>> 0;
      p += 10;
      if (fl & 4) { const xl = b[p] | (b[p + 1] << 8); p += 2 + xl; }
      let nombre = null;
      if (fl & 8) { const i = b.indexOf(0, p); if (i < 0) throw new ErrorComp('unexpected end of file'); nombre = b.subarray(p, i); p = i + 1; }
      if (fl & 16) { const i = b.indexOf(0, p); if (i < 0) throw new ErrorComp('unexpected end of file'); p = i + 1; }
      if (fl & 2) p += 2;
      if (p > b.length) throw new ErrorComp('unexpected end of file');
      const ini = S.n;
      const r = inflate(b, p, S);
      p = r.p;
      if (p + 8 > b.length) throw new ErrorComp('unexpected end of file');
      const crc = (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
      const isize = (b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24)) >>> 0;
      p += 8;
      if (crc32(S.b.subarray(ini, S.n)) !== crc) throw new ErrorComp('invalid compressed data--crc error');
      if (((S.n - ini) >>> 0) !== isize) throw new ErrorComp('invalid compressed data--length error');
      miembros.push({ nombre, mtime, crc, isize, desde, hasta: p });
    }
  } catch (e) {
    if (!(e instanceof ErrorComp)) throw e;
    return { out: S.fin(), miembros, error: e.message };
  }
  return { out: S.fin(), miembros };
}

// ---------------------------------------------------------------- bzip2
// Lectura de bits, del más significativo al menos
class BitsMSB {
  constructor(b, p = 0) { this.b = b; this.p = p; this.buf = 0; this.n = 0; }
  bits(k) {
    let v = 0;
    while (k > 0) {
      if (this.n === 0) { if (this.p >= this.b.length) throw new ErrorComp('unexpected end of file'); this.buf = this.b[this.p++]; this.n = 8; }
      const t = Math.min(k, this.n);
      v = v * (1 << t) + ((this.buf >>> (this.n - t)) & ((1 << t) - 1));
      this.n -= t; k -= t;
    }
    return v;
  }
  bit() {
    if (this.n === 0) { if (this.p >= this.b.length) throw new ErrorComp('unexpected end of file'); this.buf = this.b[this.p++]; this.n = 8; }
    return (this.buf >>> --this.n) & 1;
  }
  alinear() { this.n = 0; }
}
// Descomprime un .bz2 (varios flujos seguidos): {out, error, aviso}
export function bunzip2Bytes(b) {
  const S = new Salida(b.length * 6);
  let p = 0, flujos = 0;
  try {
    while (p < b.length) {
      if (b.length - p < 4 || b[p] !== 0x42 || b[p + 1] !== 0x5a || b[p + 2] !== 0x68 || b[p + 3] < 0x31 || b[p + 3] > 0x39) {
        if (flujos) return { out: S.fin(), aviso: 'trailing garbage after EOF ignored' };
        return { out: S.fin(), error: 'not a bzip2 file' };
      }
      const max = (b[p + 3] - 0x30) * 100000;
      const R = new BitsMSB(b, p + 4);
      let combinado = 0;
      const tt = new Uint32Array(max);
      for (;;) {
        const m1 = R.bits(24), m2 = R.bits(24);
        const crcBloque = R.bits(32) >>> 0;
        if (m1 === 0x177245 && m2 === 0x385090) {
          if ((crcBloque >>> 0) !== (combinado >>> 0)) throw new ErrorComp('data integrity (CRC) error in data');
          break;
        }
        if (m1 !== 0x314159 || m2 !== 0x265359) throw new ErrorComp('data integrity error when decompressing');
        if (R.bit()) throw new ErrorComp('randomised blocks (from bzip2 0.9) are not available here');
        const origPtr = R.bits(24);
        // los bytes usados
        const usados = R.bits(16), seq = [];
        for (let i = 0; i < 16; i++) if (usados & (0x8000 >> i)) { const m = R.bits(16); for (let j = 0; j < 16; j++) if (m & (0x8000 >> j)) seq.push(i * 16 + j); }
        if (!seq.length) throw new ErrorComp('data integrity error when decompressing');
        const alfa = seq.length + 2;
        const nGrupos = R.bits(3), nSel = R.bits(15);
        if (nGrupos < 2 || nGrupos > 6 || nSel < 1) throw new ErrorComp('data integrity error when decompressing');
        const mtfG = [0, 1, 2, 3, 4, 5].slice(0, nGrupos), sel = new Uint8Array(nSel);
        for (let i = 0; i < nSel; i++) {
          let j = 0;
          while (R.bit()) { j++; if (j >= nGrupos) throw new ErrorComp('data integrity error when decompressing'); }
          const v = mtfG[j]; mtfG.splice(j, 1); mtfG.unshift(v); sel[i] = v;
        }
        // las tablas: límite, base y permutación por longitud (como bzip2)
        const tablas = [];
        for (let t = 0; t < nGrupos; t++) {
          const len = new Uint8Array(alfa);
          let c = R.bits(5);
          for (let s = 0; s < alfa; s++) {
            for (;;) {
              if (c < 1 || c > 20) throw new ErrorComp('data integrity error when decompressing');
              if (!R.bit()) break;
              c += R.bit() ? -1 : 1;
            }
            len[s] = c;
          }
          let minL = 32, maxL = 0;
          for (const l of len) { if (l > maxL) maxL = l; if (l < minL) minL = l; }
          // códigos canónicos: perm (los símbolos por longitud), lim (el último código de cada longitud) y
          // baseP (código − índice en perm)
          const perm = [], lim = new Int32Array(22), baseP = new Int32Array(22), cnt = new Int32Array(22);
          for (let l = minL; l <= maxL; l++) for (let s = 0; s < alfa; s++) if (len[s] === l) perm.push(s);
          for (const l of len) cnt[l]++;
          let idx = 0, code = 0;
          for (let l = minL; l <= maxL; l++) { baseP[l] = code - idx; lim[l] = code + cnt[l] - 1; idx += cnt[l]; code = (code + cnt[l]) << 1; }
          tablas.push({ minL, maxL, lim, baseP, perm });
        }
        // los símbolos: MTF y carreras de ceros (RUNA, RUNB)
        const mtf = seq.slice();
        const cuenta = new Int32Array(256);
        let n = 0, grupoI = -1, quedan = 0, t = null, run = 0, runPeso = 1;
        const emitirRun = () => {
          if (!run) return;
          const v = mtf[0];
          if (n + run > max) throw new ErrorComp('data integrity error when decompressing');
          cuenta[v] += run;
          for (let i = 0; i < run; i++) tt[n++] = v;
          run = 0; runPeso = 1;
        };
        for (;;) {
          if (quedan === 0) { grupoI++; if (grupoI >= nSel) throw new ErrorComp('data integrity error when decompressing'); t = tablas[sel[grupoI]]; quedan = 50; }
          quedan--;
          let l = t.minL, code = R.bits(l);
          while (code > t.lim[l]) { l++; if (l > t.maxL) throw new ErrorComp('data integrity error when decompressing'); code = (code << 1) | R.bit(); }
          const s = t.perm[code - t.baseP[l]];
          if (s <= 1) { run += runPeso << s; runPeso <<= 1; if (run > max) throw new ErrorComp('data integrity error when decompressing'); continue; }
          emitirRun();
          if (s === alfa - 1) break;
          const k = s - 1, v = mtf[k];
          mtf.splice(k, 1); mtf.unshift(v);
          if (n >= max) throw new ErrorComp('data integrity error when decompressing');
          cuenta[v]++;
          tt[n++] = v;
        }
        if (origPtr >= n && n) throw new ErrorComp('data integrity error when decompressing');
        // BWT inversa
        const inicio = new Int32Array(256);
        for (let i = 0, s = 0; i < 256; i++) { inicio[i] = s; s += cuenta[i]; }
        for (let i = 0; i < n; i++) { const v = tt[i] & 255; tt[inicio[v]++] |= i << 8; }
        // RLE1 inversa y CRC
        let crc = -1, pos = n ? tt[origPtr] >>> 8 : 0, ultimo = -1, iguales = 0;
        S.sitio(n);
        for (let i = 0; i < n; i++) {
          const x = tt[pos]; pos = x >>> 8; const c = x & 255;
          if (iguales === 4) {
            S.sitio(c);
            for (let r = 0; r < c; r++) { S.b[S.n++] = ultimo; crc = (crc << 8) ^ CRCBZ[((crc >>> 24) ^ ultimo) & 255]; }
            iguales = 0; ultimo = -1;
            continue;
          }
          if (c === ultimo) iguales++; else { ultimo = c; iguales = 1; }
          S.byte(c);
          crc = (crc << 8) ^ CRCBZ[((crc >>> 24) ^ c) & 255];
        }
        crc = ~crc >>> 0;
        if (crc !== crcBloque) throw new ErrorComp('data integrity (CRC) error in data');
        combinado = (((combinado << 1) | (combinado >>> 31)) ^ crc) >>> 0;
        tt.fill(0, 0, n);
      }
      p = R.p;
      flujos++;
    }
  } catch (e) {
    if (!(e instanceof ErrorComp)) throw e;
    return { out: S.fin(), error: e.message };
  }
  return { out: S.fin() };
}

// Orden de las rotaciones de un bloque (la BWT): duplicación de prefijos con orden por cubetas, O(n log n)
function ordenRotaciones(blq, n) {
  const sa = new Int32Array(n), rank = new Int32Array(n), tmp = new Int32Array(n), cnt = new Int32Array(Math.max(256, n) + 1);
  for (let i = 0; i < n; i++) cnt[blq[i]]++;
  for (let i = 1; i < 256; i++) cnt[i] += cnt[i - 1];
  for (let i = n - 1; i >= 0; i--) sa[--cnt[blq[i]]] = i;
  rank[sa[0]] = 0;
  let clases = 1;
  for (let i = 1; i < n; i++) { if (blq[sa[i]] !== blq[sa[i - 1]]) clases++; rank[sa[i]] = clases - 1; }
  for (let k = 1; k < n && clases < n; k <<= 1) {
    // ordenar por (rank[i], rank[i+k]): las rotaciones en sa desplazadas k a la izquierda ya están en orden por la 2.ª clave
    for (let i = 0; i < n; i++) { let j = sa[i] - k; if (j < 0) j += n; tmp[i] = j; }
    cnt.fill(0, 0, clases + 1);
    for (let i = 0; i < n; i++) cnt[rank[tmp[i]]]++;
    for (let i = 1; i < clases; i++) cnt[i] += cnt[i - 1];
    for (let i = n - 1; i >= 0; i--) sa[--cnt[rank[tmp[i]]]] = tmp[i];
    tmp[sa[0]] = 0;
    let c = 1;
    for (let i = 1; i < n; i++) {
      const a = sa[i], b = sa[i - 1];
      let a2 = a + k; if (a2 >= n) a2 -= n;
      let b2 = b + k; if (b2 >= n) b2 -= n;
      if (rank[a] !== rank[b] || rank[a2] !== rank[b2]) c++;
      tmp[a] = c - 1;
    }
    rank.set(tmp);
    clases = c;
  }
  return sa;
}
// Longitudes de Huffman limitadas a maxL (como BZ2_hbMakeCodeLengths: si pasa, se aplanan las frecuencias)
function longitudesHuffman(frec, maxL) {
  const n = frec.length, len = new Uint8Array(n);
  let w = Array.from(frec, (f) => (f === 0 ? 1 : f) << 8);
  for (;;) {
    // montículo simple con un array ordenado (alfabetos pequeños: ≤ 258)
    const nodos = [];
    for (let i = 0; i < n; i++) nodos.push({ w: w[i], d: 0, hoja: i, hijos: null });
    let vivos = nodos.slice();
    while (vivos.length > 1) {
      vivos.sort((a, b) => a.w - b.w || a.d - b.d);
      const a = vivos.shift(), b = vivos.shift();
      vivos.push({ w: (a.w & 0xffffff00) + (b.w & 0xffffff00) | (1 + Math.max(a.w & 255, b.w & 255)), d: 0, hoja: -1, hijos: [a, b] });
    }
    let maxv = 0;
    const pila = [[vivos[0], 0]];
    while (pila.length) {
      const [x, d] = pila.pop();
      if (x.hoja >= 0) { len[x.hoja] = Math.max(1, d); if (d > maxv) maxv = d; } else { pila.push([x.hijos[0], d + 1], [x.hijos[1], d + 1]); }
    }
    if (maxv <= maxL) return len;
    w = w.map((x) => ((1 + Math.floor((x >> 8) / 2)) << 8));
  }
}
// Comprime con bzip2 (nivel: tamaño del bloque en 100 KB)
export function bzip2Bytes(datos, nivel = 9) {
  const O = new Salida(datos.length / 3 + 64);
  let buf = 0, nb = 0;
  const bits = (n, v) => {
    // de 16 en 16 como mucho
    while (n > 16) { n -= 16; bits(16, Math.floor(v / 2 ** n) & 0xffff); v %= 2 ** n; }
    buf = (buf * (1 << n)) + v; nb += n;
    while (nb >= 8) { nb -= 8; O.byte(Math.floor(buf / 2 ** nb) & 255); buf %= 2 ** nb; }
  };
  O.bytes([0x42, 0x5a, 0x68, 0x30 + nivel]);
  const maxBloque = nivel * 100000 - 19;
  let p = 0, combinado = 0;
  const blq = new Uint8Array(maxBloque + 8);
  while (p < datos.length) {
    // RLE1, hasta llenar el bloque
    let n = 0, crc = -1;
    while (p < datos.length && n < maxBloque - 5) {
      const c = datos[p];
      let r = 1;
      while (r < 255 && p + r < datos.length && datos[p + r] === c) r++;
      for (let i = 0; i < r; i++) crc = (crc << 8) ^ CRCBZ[((crc >>> 24) ^ c) & 255];
      p += r;
      if (r < 4) { for (let i = 0; i < r; i++) blq[n++] = c; }
      else { blq[n++] = c; blq[n++] = c; blq[n++] = c; blq[n++] = c; blq[n++] = r - 4; }
    }
    crc = ~crc >>> 0;
    combinado = (((combinado << 1) | (combinado >>> 31)) ^ crc) >>> 0;
    // BWT
    const sa = ordenRotaciones(blq, n);
    let origPtr = 0;
    const ultima = new Uint8Array(n);
    for (let i = 0; i < n; i++) { const j = sa[i]; if (j === 0) origPtr = i; ultima[i] = blq[j === 0 ? n - 1 : j - 1]; }
    // MTF y carreras de ceros
    const usado = new Uint8Array(256);
    for (let i = 0; i < n; i++) usado[ultima[i]] = 1;
    const seq = [], idx = new Int32Array(256);
    for (let i = 0; i < 256; i++) if (usado[i]) { idx[i] = seq.length; seq.push(i); }
    const alfa = seq.length + 2, EOB = alfa - 1;
    const sim = new Uint16Array(n + 2);
    let ns = 0, ceros = 0;
    const soltarCeros = () => {
      if (!ceros) return;
      ceros--;
      for (;;) { sim[ns++] = ceros & 1; if (ceros < 2) break; ceros = (ceros - 2) >> 1; }
      ceros = 0;
    };
    const lista = Uint8Array.from(seq, (_, i) => i);   // posición → índice en seq
    for (let i = 0; i < n; i++) {
      const v = idx[ultima[i]];
      if (lista[0] === v) { ceros++; continue; }
      soltarCeros();
      let j = 1, t = lista[0];
      while (lista[j] !== v) { const u = lista[j]; lista[j] = t; t = u; j++; }
      lista[j] = t; lista[0] = v;
      sim[ns++] = j + 1;
    }
    soltarCeros();
    sim[ns++] = EOB;
    // tablas de Huffman (como bzip2: un reparto inicial por frecuencias y 4 vueltas de refinado)
    const nG = ns < 200 ? 2 : ns < 600 ? 3 : ns < 1200 ? 4 : ns < 2400 ? 5 : 6;
    const nSel = Math.ceil(ns / 50);
    const frec = new Int32Array(alfa);
    for (let i = 0; i < ns; i++) frec[sim[i]]++;
    const lens = Array.from({ length: nG }, () => new Uint8Array(alfa).fill(15));
    {
      let resto = ns, gs = 0;
      for (let k = nG; k > 0; k--) {
        const objetivo = resto / k;
        let ge = gs - 1, a = 0;
        while (a < objetivo && ge < alfa - 1) { ge++; a += frec[ge]; }
        if (ge > gs && k !== nG && k !== 1 && ((nG - k) % 2 === 1)) { a -= frec[ge]; ge--; }
        for (let v = 0; v < alfa; v++) lens[k - 1][v] = v >= gs && v <= ge ? 0 : 15;
        gs = ge + 1; resto -= a;
      }
    }
    const sel = new Uint8Array(nSel);
    for (let it = 0; it < 4; it++) {
      const fr = Array.from({ length: nG }, () => new Int32Array(alfa));
      for (let g = 0; g < nSel; g++) {
        const a = g * 50, b = Math.min(ns, a + 50);
        let mejor = 0, coste = Infinity;
        for (let t = 0; t < nG; t++) { let c = 0; for (let i = a; i < b; i++) c += lens[t][sim[i]]; if (c < coste) { coste = c; mejor = t; } }
        sel[g] = mejor;
        for (let i = a; i < b; i++) fr[mejor][sim[i]]++;
      }
      for (let t = 0; t < nG; t++) lens[t] = longitudesHuffman(fr[t], 17);
    }
    const codes = lens.map((len) => {
      const c = new Int32Array(alfa);
      let minL = 32, maxL = 0;
      for (const l of len) { if (l > maxL) maxL = l; if (l < minL) minL = l; }
      let vec = 0;
      for (let l = minL; l <= maxL; l++) { for (let i = 0; i < alfa; i++) if (len[i] === l) c[i] = vec++; vec <<= 1; }
      return c;
    });
    // el bloque
    bits(24, 0x314159); bits(24, 0x265359); bits(32, crc); bits(1, 0); bits(24, origPtr);
    let u16 = 0;
    for (let i = 0; i < 16; i++) { let a = false; for (let j = 0; j < 16; j++) if (usado[i * 16 + j]) a = true; if (a) u16 |= 0x8000 >> i; }
    bits(16, u16);
    for (let i = 0; i < 16; i++) if (u16 & (0x8000 >> i)) { let m = 0; for (let j = 0; j < 16; j++) if (usado[i * 16 + j]) m |= 0x8000 >> j; bits(16, m); }
    bits(3, nG); bits(15, nSel);
    const mtfS = [0, 1, 2, 3, 4, 5].slice(0, nG);
    for (let g = 0; g < nSel; g++) { const j = mtfS.indexOf(sel[g]); for (let k = 0; k < j; k++) bits(1, 1); bits(1, 0); mtfS.splice(j, 1); mtfS.unshift(sel[g]); }
    for (let t = 0; t < nG; t++) {
      let c = lens[t][0];
      bits(5, c);
      for (let s = 0; s < alfa; s++) {
        while (c < lens[t][s]) { bits(2, 2); c++; }
        while (c > lens[t][s]) { bits(2, 3); c--; }
        bits(1, 0);
      }
    }
    for (let i = 0; i < ns; i++) { const t = sel[(i / 50) | 0]; bits(lens[t][sim[i]], codes[t][sim[i]]); }
  }
  bits(24, 0x177245); bits(24, 0x385090); bits(32, combinado);
  if (nb) bits(8 - nb, 0);
  return O.fin();
}

// ---------------------------------------------------------------- LZMA (descompresor)
const LZ_ESTADOS = 12, LZ_POS_SLOTS = 64, LZ_ALIGN = 4, LZ_END_POS = 14, LZ_FULL = 128;
class ModeloLZMA {
  constructor(lc, lp, pb) { this.ajustar(lc, lp, pb); }
  ajustar(lc, lp, pb) {
    this.lc = lc; this.lp = lp; this.pb = pb;
    this.lit = new Uint16Array(0x300 << (lc + lp));
    this.isMatch = new Uint16Array(LZ_ESTADOS << 4); this.isRep = new Uint16Array(LZ_ESTADOS); this.isRepG0 = new Uint16Array(LZ_ESTADOS);
    this.isRepG1 = new Uint16Array(LZ_ESTADOS); this.isRepG2 = new Uint16Array(LZ_ESTADOS); this.isRep0Long = new Uint16Array(LZ_ESTADOS << 4);
    this.posSlot = new Uint16Array(4 << 6); this.posDec = new Uint16Array(1 + LZ_FULL - LZ_END_POS); this.align = new Uint16Array(1 << LZ_ALIGN);
    this.lenD = longitudesLZ(); this.repLenD = longitudesLZ();
    this.reiniciar();
  }
  reiniciar() {
    for (const a of [this.lit, this.isMatch, this.isRep, this.isRepG0, this.isRepG1, this.isRepG2, this.isRep0Long, this.posSlot, this.posDec, this.align,
      this.lenD.choice, this.lenD.low, this.lenD.mid, this.lenD.high, this.repLenD.choice, this.repLenD.low, this.repLenD.mid, this.repLenD.high]) a.fill(1024);
    this.estado = 0; this.reps = [0, 0, 0, 0];
  }
}
const longitudesLZ = () => ({ choice: new Uint16Array(2), low: new Uint16Array(16 << 3), mid: new Uint16Array(16 << 3), high: new Uint16Array(256) });
class DecRango {
  constructor(b, p, fin) {
    this.b = b; this.p = p; this.fin = fin;
    if (b[p] !== 0) throw new ErrorComp('Compressed data is corrupt');
    this.range = 0xFFFFFFFF; this.code = 0; this.p = p + 1;
    for (let i = 1; i < 5; i++) this.code = ((this.code << 8) | this.byte()) >>> 0;
    if (this.code === this.range) throw new ErrorComp('Compressed data is corrupt');
  }
  byte() { if (this.p >= this.fin) throw new ErrorComp('Unexpected end of input'); return this.b[this.p++]; }
  norm() { if (this.range < 0x1000000) { this.range = (this.range << 8) >>> 0; this.code = ((this.code << 8) | this.byte()) >>> 0; } }
  bit(pr, i) {
    const bound = (this.range >>> 11) * pr[i];
    let r;
    if (this.code < bound) { this.range = bound; pr[i] += (2048 - pr[i]) >> 5; r = 0; }
    else { this.range -= bound; this.code -= bound; pr[i] -= pr[i] >> 5; r = 1; }
    this.norm();
    return r;
  }
  directos(n) {
    let r = 0;
    for (; n > 0; n--) {
      this.range >>>= 1;
      const t = this.code >= this.range ? 1 : 0;
      if (t) this.code -= this.range;
      r = ((r << 1) | t) >>> 0;
      this.norm();
    }
    return r;
  }
  arbol(pr, off, niveles) { let m = 1; for (let i = 0; i < niveles; i++) m = (m << 1) | this.bit(pr, off + m); return m - (1 << niveles); }
  arbolInv(pr, off, niveles) { let m = 1, s = 0; for (let i = 0; i < niveles; i++) { const b = this.bit(pr, off + m); m = (m << 1) | b; s |= b << i; } return s; }
}
function decLongitud(rc, L, posState) {
  if (!rc.bit(L.choice, 0)) return rc.arbol(L.low, posState << 3, 3);
  if (!rc.bit(L.choice, 1)) return 8 + rc.arbol(L.mid, posState << 3, 3);
  return 16 + rc.arbol(L.high, 0, 8);
}
// Decodifica LZMA de b[p..fin) sobre la salida S (que hace de diccionario) hasta `limite` bytes de salida
// (o la marca de fin si limite es null). dicIni: dónde empieza el diccionario en S (para las distancias)
function decLZMA(M, rc, S, limite, dicIni, permitirMarca) {
  const lc = M.lc, lpM = (1 << M.lp) - 1, pbM = (1 << M.pb) - 1;
  let st = M.estado, [r0, r1, r2, r3] = M.reps;
  const total = limite === null ? Infinity : S.n + limite;
  while (S.n < total) {
    const pos = S.n - dicIni, posState = pos & pbM;
    if (!rc.bit(M.isMatch, (st << 4) + posState)) {
      const prev = pos > 0 ? S.b[S.n - 1] : 0;
      const base = 0x300 * (((pos & lpM) << lc) + (prev >> (8 - lc)));
      let sym = 1;
      if (st >= 7) {
        if (r0 + 1 > pos) throw new ErrorComp('Compressed data is corrupt');
        let mb = S.b[S.n - r0 - 1];
        do {
          const mbit = (mb >> 7) & 1; mb <<= 1;
          const b = rc.bit(M.lit, base + ((1 + mbit) << 8) + sym);
          sym = (sym << 1) | b;
          if (mbit !== b) break;
        } while (sym < 0x100);
      }
      while (sym < 0x100) sym = (sym << 1) | rc.bit(M.lit, base + sym);
      S.byte(sym & 255);
      st = st < 4 ? 0 : st < 10 ? st - 3 : st - 6;
      continue;
    }
    let len;
    if (rc.bit(M.isRep, st)) {
      if (pos === 0) throw new ErrorComp('Compressed data is corrupt');
      if (!rc.bit(M.isRepG0, st)) {
        if (!rc.bit(M.isRep0Long, (st << 4) + posState)) {
          st = st < 7 ? 9 : 11;
          S.byte(S.b[S.n - r0 - 1]);
          continue;
        }
      } else {
        let d;
        if (!rc.bit(M.isRepG1, st)) { d = r1; } else {
          if (!rc.bit(M.isRepG2, st)) { d = r2; } else { d = r3; r3 = r2; }
          r2 = r1;
        }
        r1 = r0; r0 = d;
      }
      len = decLongitud(rc, M.repLenD, posState);
      st = st < 7 ? 8 : 11;
    } else {
      r3 = r2; r2 = r1; r1 = r0;
      len = decLongitud(rc, M.lenD, posState);
      st = st < 7 ? 7 : 10;
      const lenState = len < 3 ? len : 3;
      const slot = rc.arbol(M.posSlot, lenState << 6, 6);
      if (slot < 4) r0 = slot;
      else {
        const nd = (slot >> 1) - 1;
        let d = ((2 | (slot & 1)) << nd) >>> 0;
        if (slot < LZ_END_POS) d = (d + rc.arbolInv(M.posDec, d - slot, nd)) >>> 0;
        else { d = (d + rc.directos(nd - LZ_ALIGN) * 16) >>> 0; d = (d + rc.arbolInv(M.align, 0, LZ_ALIGN)) >>> 0; }
        r0 = d;
        if (r0 === 0xFFFFFFFF) {
          if (!permitirMarca) throw new ErrorComp('Compressed data is corrupt');
          M.estado = st; M.reps = [r0, r1, r2, r3];
          return true;   // la marca de fin
        }
      }
    }
    len += 2;
    if (r0 >= S.n - dicIni) throw new ErrorComp('Compressed data is corrupt');
    if (S.n + len > total) throw new ErrorComp('Compressed data is corrupt');
    S.sitio(len);
    const o = S.b;
    let k = S.n;
    const d = r0 + 1;
    for (let i = 0; i < len; i++, k++) o[k] = o[k - d];
    S.n = k;
  }
  M.estado = st; M.reps = [r0, r1, r2, r3];
  return false;
}
const propsLZMA = (b) => { if (b >= 225) throw new ErrorComp('Unsupported options'); const lc = b % 9, r = (b / 9) | 0; return [lc, r % 5, (r / 5) | 0]; };
// .lzma (lzma_alone): {out, error}
export function unlzmaBytes(b) {
  const S = new Salida(b.length * 4);
  try {
    if (b.length < 13) throw new ErrorComp('File format not recognized');
    const [lc, lp, pb] = propsLZMA(b[0]);
    let tam = 0, conocido = false;
    for (let i = 12; i >= 5; i--) { if (b[i] !== 0xff) conocido = true; tam = tam * 256 + b[i]; }
    const M = new ModeloLZMA(lc, lp, pb);
    const rc = new DecRango(b, 13, b.length);
    if (conocido) { if (tam > 0) decLZMA(M, rc, S, tam, 0, true); }
    else if (!decLZMA(M, rc, S, null, 0, true)) throw new ErrorComp('Unexpected end of input');
  } catch (e) {
    if (!(e instanceof ErrorComp)) throw e;
    return { out: S.fin(), error: e.message };
  }
  return { out: S.fin() };
}
// LZMA2 de b[p..fin): sobre S; devuelve el byte siguiente
function decLZMA2(b, p, fin, S) {
  const dicIni0 = S.n;
  let M = null, dicIni = dicIni0, necesitaDic = true, necesitaProps = true;
  for (;;) {
    if (p >= fin) throw new ErrorComp('Unexpected end of input');
    const c = b[p++];
    if (c === 0) return p;
    if (c === 1 || c >= 0xE0) { dicIni = S.n; necesitaDic = false; }
    else if (necesitaDic) throw new ErrorComp('Compressed data is corrupt');
    if (c >= 0x80) {
      if (p + 4 > fin) throw new ErrorComp('Unexpected end of input');
      const tamD = ((c & 0x1f) << 16) + (b[p] << 8) + b[p + 1] + 1, tamC = (b[p + 2] << 8) + b[p + 3] + 1;
      p += 4;
      if (c >= 0xC0) {
        const [lc, lp, pb] = propsLZMA(b[p++]);
        if (lc + lp > 4) throw new ErrorComp('Unsupported options');
        if (!M) M = new ModeloLZMA(lc, lp, pb); else { M.ajustar(lc, lp, pb); }
        necesitaProps = false;
      } else if (necesitaProps) throw new ErrorComp('Compressed data is corrupt');
      else if (c >= 0xA0) M.reiniciar();
      const rc = new DecRango(b, p, Math.min(fin, p + tamC));
      decLZMA(M, rc, S, tamD, dicIni, false);
      p += tamC;
    } else if (c === 1 || c === 2) {
      if (p + 2 > fin) throw new ErrorComp('Unexpected end of input');
      const tam = (b[p] << 8) + b[p + 1] + 1;
      p += 2;
      if (p + tam > fin) throw new ErrorComp('Unexpected end of input');
      S.bytes(b.subarray(p, p + tam));
      p += tam;
    } else throw new ErrorComp('Compressed data is corrupt');
  }
}
// Un número de tamaño variable de xz
function vli(b, p) {
  let v = 0, m = 1;
  for (let i = 0; i < 9; i++) {
    if (p >= b.length) throw new ErrorComp('Unexpected end of input');
    const x = b[p++];
    v += (x & 0x7f) * m; m *= 128;
    if (!(x & 0x80)) return [v, p];
  }
  throw new ErrorComp('Compressed data is corrupt');
}
const le32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
// Filtros de antes de LZMA2: delta y BCJ x86 (al descomprimir, se deshacen sobre la salida del bloque)
function deshacerDelta(d, dist) { for (let i = dist; i < d.length; i++) d[i] = (d[i] + d[i - dist]) & 255; }
function deshacerX86(d) {
  // el de xz (simple/x86.c), descodificando, con todo el bloque de una vez (now_pos = 0)
  const PERMITIDO = [true, true, true, false, true, false, false, false];
  const BIT = [0, 1, 2, 2, 3, 3, 3, 3];
  const es = (b) => b === 0 || b === 0xFF;
  let prevMask = 0, prevPos = -5;
  const n = d.length;
  if (n < 5) return;
  let i = 0;
  while (i <= n - 5) {
    if ((d[i] & 0xFE) !== 0xE8) { i++; continue; }
    const off = i - prevPos;
    prevPos = i;
    if (off > 5) prevMask = 0;
    else for (let k = 0; k < off; k++) { prevMask &= 0x77; prevMask <<= 1; }
    let b = d[i + 4];
    if (es(b) && PERMITIDO[(prevMask >>> 1) & 7] && (prevMask >>> 1) < 0x10) {
      let src = ((b << 24) | (d[i + 3] << 16) | (d[i + 2] << 8) | d[i + 1]) >>> 0;
      let dest;
      for (;;) {
        dest = (src - (i + 5)) >>> 0;
        if (prevMask === 0) break;
        const k = BIT[(prevMask >>> 1) & 7];
        b = (dest >>> (24 - k * 8)) & 255;
        if (!es(b)) break;
        src = (dest ^ (2 ** (32 - k * 8) - 1)) >>> 0;
      }
      d[i + 4] = (dest >>> 24) & 1 ? 0xFF : 0;
      d[i + 3] = (dest >>> 16) & 255; d[i + 2] = (dest >>> 8) & 255; d[i + 1] = dest & 255;
      i += 5;
      prevMask = 0;
    } else {
      i++;
      prevMask |= 1;
      if (es(b)) prevMask |= 0x10;
    }
  }
}
// .xz (varios flujos, con relleno entre ellos): {out, error, flujos: [{bloques, check, tamC, tamD}]}
export function unxzBytes(b, { sha256 = null } = {}) {
  const S = new Salida(b.length * 4);
  const flujos = [];
  let p = 0;
  try {
    while (p < b.length) {
      if (flujos.length) {   // relleno de ceros entre flujos (de 4 en 4)
        let q = p;
        while (q < b.length && b[q] === 0) q++;
        if (q === b.length) { if ((q - p) % 4) throw new ErrorComp('Compressed data is corrupt'); break; }
        if ((q - p) % 4) throw new ErrorComp('Compressed data is corrupt');
        p = q;
      }
      if (b.length - p < 12 || b[p] !== 0xFD || b[p + 1] !== 0x37 || b[p + 2] !== 0x7A || b[p + 3] !== 0x58 || b[p + 4] !== 0x5A || b[p + 5] !== 0) {
        throw new ErrorComp(flujos.length ? 'Compressed data is corrupt' : 'File format not recognized');
      }
      if (b[p + 6] !== 0 || (b[p + 7] & 0xF0)) throw new ErrorComp('Unsupported options');
      if (crc32(b.subarray(p + 6, p + 8)) !== le32(b, p + 8)) throw new ErrorComp('Compressed data is corrupt');
      const check = b[p + 7] & 15;
      const tamCheck = check === 0 ? 0 : check <= 3 ? 4 : check <= 6 ? 8 : check <= 9 ? 16 : check <= 12 ? 32 : 64;
      const ini = p;
      p += 12;
      const registros = [];
      // los bloques, hasta el índice
      while (true) {
        if (p >= b.length) throw new ErrorComp('Unexpected end of input');
        if (b[p] === 0) break;
        const tamCab = (b[p] + 1) * 4, ib = p;
        if (p + tamCab > b.length) throw new ErrorComp('Unexpected end of input');
        if (crc32(b.subarray(p, p + tamCab - 4)) !== le32(b, p + tamCab - 4)) throw new ErrorComp('Compressed data is corrupt');
        const fl = b[p + 1];
        let q = p + 2, tamC = null, tamD = null;
        if (fl & 0x3C) throw new ErrorComp('Unsupported options');
        if (fl & 0x40) [tamC, q] = vli(b, q);
        if (fl & 0x80) [tamD, q] = vli(b, q);
        const filtros = [];
        for (let k = 0; k <= (fl & 3); k++) {
          let id, tp;
          [id, q] = vli(b, q); [tp, q] = vli(b, q);
          filtros.push({ id, props: b.subarray(q, q + tp) });
          q += tp;
        }
        p += tamCab;
        const ultimo = filtros[filtros.length - 1];
        if (ultimo.id !== 0x21) throw new ErrorComp('Unsupported filter chain');
        const iniD = S.n;
        const finC = decLZMA2(b, p, b.length, S);
        const compr = finC - p;
        if (tamC !== null && tamC !== compr) throw new ErrorComp('Compressed data is corrupt');
        p = finC;
        // los demás filtros, al revés
        const datosB = S.b.subarray(iniD, S.n);
        for (let k = filtros.length - 2; k >= 0; k--) {
          const f = filtros[k];
          if (f.id === 0x03) deshacerDelta(datosB, f.props[0] + 1);
          else if (f.id === 0x04) { if (f.props.length) throw new ErrorComp('Unsupported options'); deshacerX86(datosB); }
          else throw new ErrorComp('Unsupported filter chain');
        }
        if (tamD !== null && tamD !== datosB.length) throw new ErrorComp('Compressed data is corrupt');
        while ((p - ib) % 4) { if (b[p] !== 0) throw new ErrorComp('Compressed data is corrupt'); p++; }
        if (p + tamCheck > b.length) throw new ErrorComp('Unexpected end of input');
        if (check === 1 && crc32(datosB) !== le32(b, p)) throw new ErrorComp('Compressed data is corrupt');
        if (check === 4) { const [l, h] = crc64(datosB); if (l !== le32(b, p) || h !== le32(b, p + 4)) throw new ErrorComp('Compressed data is corrupt'); }
        if (check === 10 && sha256) { const h = sha256(datosB); for (let i = 0; i < 32; i++) if (h[i] !== b[p + i]) throw new ErrorComp('Compressed data is corrupt'); }
        p += tamCheck;
        registros.push({ unpadded: tamCab + compr + tamCheck, tamD: datosB.length });
      }
      // el índice
      const ii = p;
      p++;
      let nr;
      [nr, p] = vli(b, p);
      if (nr !== registros.length) throw new ErrorComp('Compressed data is corrupt');
      for (let k = 0; k < nr; k++) {
        let u, d;
        [u, p] = vli(b, p); [d, p] = vli(b, p);
        if (u !== registros[k].unpadded || d !== registros[k].tamD) throw new ErrorComp('Compressed data is corrupt');
      }
      while ((p - ii) % 4) { if (b[p] !== 0) throw new ErrorComp('Compressed data is corrupt'); p++; }
      if (p + 4 > b.length) throw new ErrorComp('Unexpected end of input');
      if (crc32(b.subarray(ii, p)) !== le32(b, p)) throw new ErrorComp('Compressed data is corrupt');
      p += 4;
      // el pie
      if (p + 12 > b.length) throw new ErrorComp('Unexpected end of input');
      if (b[p + 10] !== 0x59 || b[p + 11] !== 0x5A) throw new ErrorComp('Compressed data is corrupt');
      if (crc32(b.subarray(p + 4, p + 10)) !== le32(b, p)) throw new ErrorComp('Compressed data is corrupt');
      if ((le32(b, p + 4) + 1) * 4 !== p - ii) throw new ErrorComp('Compressed data is corrupt');
      p += 12;
      flujos.push({ bloques: registros.length, check, tamC: p - ini, tamD: registros.reduce((a, r) => a + r.tamD, 0) });
    }
  } catch (e) {
    if (!(e instanceof ErrorComp)) throw e;
    return { out: S.fin(), error: e.message, flujos };
  }
  return { out: S.fin(), flujos };
}

// ---------------------------------------------------------------- LZMA (compresor sencillo)
class CodRango {
  constructor(O) { this.O = O; this.low = 0; this.range = 0xFFFFFFFF; this.cache = 0; this.cacheSize = 1; }
  shiftLow() {
    const l32 = this.low % 0x100000000;
    if (l32 < 0xFF000000 || this.low >= 0x100000000) {
      const carry = this.low >= 0x100000000 ? 1 : 0;
      let t = this.cache;
      do { this.O.byte((t + carry) & 255); t = 0xFF; } while (--this.cacheSize !== 0);
      this.cache = (l32 >>> 24) & 255;
    }
    this.cacheSize++;
    this.low = (l32 & 0x00FFFFFF) * 256;
  }
  bit(pr, i, b) {
    const bound = (this.range >>> 11) * pr[i];
    if (!b) { this.range = bound; pr[i] += (2048 - pr[i]) >> 5; }
    else { this.low += bound; this.range = (this.range - bound) >>> 0; pr[i] -= pr[i] >> 5; }
    while (this.range < 0x1000000) { this.range = (this.range << 8) >>> 0; this.shiftLow(); }
  }
  directos(v, n) {
    for (let i = n - 1; i >= 0; i--) {
      this.range >>>= 1;
      if ((v >>> i) & 1) this.low += this.range;
      while (this.range < 0x1000000) { this.range = (this.range << 8) >>> 0; this.shiftLow(); }
    }
  }
  arbol(pr, off, niveles, v) { let m = 1; for (let i = niveles - 1; i >= 0; i--) { const b = (v >>> i) & 1; this.bit(pr, off + m, b); m = (m << 1) | b; } }
  arbolInv(pr, off, niveles, v) { let m = 1; for (let i = 0; i < niveles; i++) { const b = (v >>> i) & 1; this.bit(pr, off + m, b); m = (m << 1) | b; } }
  acabar() { for (let i = 0; i < 5; i++) this.shiftLow(); }
}
function codLongitud(rc, L, len, posState) {
  if (len < 8) { rc.bit(L.choice, 0, 0); rc.arbol(L.low, posState << 3, 3, len); }
  else if (len < 16) { rc.bit(L.choice, 0, 1); rc.bit(L.choice, 1, 0); rc.arbol(L.mid, posState << 3, 3, len - 8); }
  else { rc.bit(L.choice, 0, 1); rc.bit(L.choice, 1, 1); rc.arbol(L.high, 0, 8, len - 16); }
}
const DIC_LZMA = 1 << 23;   // el diccionario que se anuncia (8 MiB, como xz -6)
const slotDe = (d) => { if (d < 4) return d; const n = 31 - Math.clz32(d); return (n << 1) | ((d >>> (n - 1)) & 1); };
// El codificador: lc=3, lp=0, pb=2. Cadenas de hash de 3 bytes; en cada posición, la mejor entre las 4
// distancias repetidas y las de la cadena; un paso perezoso
class CodLZMA {
  constructor(datos, cadena = 48) {
    this.d = datos; this.M = new ModeloLZMA(3, 0, 2);
    this.head = new Int32Array(1 << 16).fill(-1); this.prev = new Int32Array(datos.length).fill(-1);
    this.hasta = 0; this.cadena = cadena;
  }
  insertar(hasta) {
    const d = this.d;
    for (; this.hasta < hasta && this.hasta + 2 < d.length; this.hasta++) {
      const i = this.hasta, h = ((d[i] << 8) ^ (d[i + 1] << 4) ^ d[i + 2] ^ (d[i + 1] >> 4) * 0x9E5) & 0xffff;
      this.prev[i] = this.head[h]; this.head[h] = i;
    }
  }
  igualan(a, b, max) { const d = this.d; let n = 0; while (n < max && d[a + n] === d[b + n]) n++; return n; }
  // la mejor coincidencia en i (con el final en fin): {len, dist, rep}
  mejor(i, fin, dicIni) {
    const max = Math.min(273, fin - i);
    let len = 0, dist = 0, rep = -1;
    if (max < 2) return { len: 0 };
    const reps = this.M.reps;
    for (let k = 0; k < 4; k++) {
      const j = i - reps[k] - 1;
      if (j < dicIni) continue;
      const l = this.igualan(j, i, max);
      if (l >= 2 && l > len) { len = l; dist = reps[k]; rep = k; }
    }
    if (len >= max) return { len, dist, rep };
    this.insertar(i + 1);
    let c = this.prev[i], vueltas = this.cadena, mlen = 0, mdist = 0;
    const lim = Math.max(dicIni, i - DIC_LZMA);
    while (c >= lim && vueltas-- > 0) {
      if (this.d[c + mlen] === this.d[i + mlen]) {
        const l = this.igualan(c, i, max);
        if (l > mlen) { mlen = l; mdist = i - c - 1; if (l >= max) break; }
      }
      c = this.prev[c];
    }
    if (mlen === 2 && mdist >= 128) mlen = 0;
    // una repetida vale más que una nueva un poco más larga
    if (mlen >= 2 && !(rep >= 0 && len + 1 >= mlen) && (mlen > len)) return { len: mlen, dist: mdist, rep: -1 };
    return rep >= 0 ? { len, dist, rep } : { len: 0 };
  }
  // codifica d[desde..hasta) (sin pasar de hasta): el diccionario empieza en dicIni
  codificar(rc, desde, hasta, dicIni) {
    const M = this.M, d = this.d;
    let i = desde;
    let sig = null;
    while (i < hasta) {
      const posState = (i - dicIni) & 3;
      let m = sig ?? this.mejor(i, hasta, dicIni);
      sig = null;
      if (m.len >= 2 && m.rep < 0 && m.len < 64 && i + 1 < hasta) {
        // paso perezoso: si en la siguiente hay algo claramente mejor, aquí va un literal
        const m2 = this.mejor(i + 1, hasta, dicIni);
        if (m2.len > m.len + 1 || (m2.len === m.len + 1 && m2.rep >= 0)) { sig = m2; m = { len: 0 }; }
      }
      const st = M.estado;
      if (m.len < 2) {
        const r0 = M.reps[0];
        rc.bit(M.isMatch, (st << 4) + posState, 0);
        const prevB = i > dicIni ? d[i - 1] : 0;
        const base = 0x300 * (prevB >> 5);
        let sym = 1;
        const c = d[i];
        if (st >= 7) {
          let mb = i - r0 - 1 >= dicIni ? d[i - r0 - 1] : 0, iguales = true;
          for (let k = 7; k >= 0; k--) {
            const b = (c >> k) & 1;
            if (iguales) {
              const mbit = (mb >> k) & 1;
              rc.bit(M.lit, base + ((1 + mbit) << 8) + sym, b);
              if (mbit !== b) iguales = false;
            } else rc.bit(M.lit, base + sym, b);
            sym = (sym << 1) | b;
          }
        } else for (let k = 7; k >= 0; k--) { const b = (c >> k) & 1; rc.bit(M.lit, base + sym, b); sym = (sym << 1) | b; }
        M.estado = st < 4 ? 0 : st < 10 ? st - 3 : st - 6;
        i++;
        continue;
      }
      rc.bit(M.isMatch, (st << 4) + posState, 1);
      if (m.rep >= 0) {
        rc.bit(M.isRep, st, 1);
        const R = M.reps;
        if (m.rep === 0) { rc.bit(M.isRepG0, st, 0); rc.bit(M.isRep0Long, (st << 4) + posState, 1); }
        else {
          rc.bit(M.isRepG0, st, 1);
          if (m.rep === 1) rc.bit(M.isRepG1, st, 0);
          else { rc.bit(M.isRepG1, st, 1); rc.bit(M.isRepG2, st, m.rep === 3 ? 1 : 0); }
          const dd = R[m.rep];
          for (let k = m.rep; k > 0; k--) R[k] = R[k - 1];
          R[0] = dd;
        }
        codLongitud(rc, M.repLenD, m.len - 2, posState);
        M.estado = st < 7 ? 8 : 11;
      } else {
        rc.bit(M.isRep, st, 0);
        codLongitud(rc, M.lenD, m.len - 2, posState);
        M.estado = st < 7 ? 7 : 10;
        this.distancia(rc, m.dist, m.len - 2);
        const R = M.reps;
        R[3] = R[2]; R[2] = R[1]; R[1] = R[0]; R[0] = m.dist;
      }
      i += m.len;
    }
    this.insertar(Math.min(hasta, this.d.length));
  }
  distancia(rc, dist, len) {
    const M = this.M;
    const lenState = len < 3 ? len : 3;
    const slot = dist === 0xFFFFFFFF ? 63 : slotDe(dist);
    rc.arbol(M.posSlot, lenState << 6, 6, slot);
    if (slot >= 4) {
      const nd = (slot >> 1) - 1, base = ((2 | (slot & 1)) << nd) >>> 0, red = (dist - base) >>> 0;
      if (slot < LZ_END_POS) rc.arbolInv(M.posDec, base - slot, nd, red);
      else { rc.directos(red >>> LZ_ALIGN, nd - LZ_ALIGN); rc.arbolInv(M.align, 0, LZ_ALIGN, red & 15); }
    }
  }
  marcaFin(rc, i, dicIni) {
    const M = this.M, st = M.estado, posState = (i - dicIni) & 3;
    rc.bit(M.isMatch, (st << 4) + posState, 1);
    rc.bit(M.isRep, st, 0);
    codLongitud(rc, M.lenD, 0, posState);
    M.estado = st < 7 ? 7 : 10;
    this.distancia(rc, 0xFFFFFFFF, 0);
  }
}
// .lzma (lzma_alone) como xz --format=lzma: tamaño desconocido y marca de fin
export function lzmaBytes(datos, { dic = 1 << 23 } = {}) {
  const O = new Salida(datos.length / 2 + 64);
  O.byte(3 + 0 * 9 + 2 * 45); O.le32(dic); for (let i = 0; i < 8; i++) O.byte(0xff);
  const C = new CodLZMA(datos), rc = new CodRango(O);
  C.codificar(rc, 0, datos.length, 0);
  C.marcaFin(rc, datos.length, 0);
  rc.acabar();
  return O.fin();
}
// LZMA2 en trozos de 32 KB (el comprimido nunca pasa de 64 KB), sin reiniciar el estado entre trozos
function lzma2Bytes(datos, O) {
  const C = new CodLZMA(datos);
  const TROZO = 1 << 15;
  for (let i = 0; i < datos.length; i += TROZO) {
    const fin = Math.min(datos.length, i + TROZO);
    const T = new Salida(TROZO + 1024), rc = new CodRango(T);
    C.codificar(rc, i, fin, 0);
    rc.acabar();
    const c = T.fin(), u = fin - i - 1, k = c.length - 1;
    O.byte((i === 0 ? 0xE0 : 0x80) | (u >>> 16)); O.byte((u >>> 8) & 255); O.byte(u & 255); O.byte(k >>> 8); O.byte(k & 255);
    if (i === 0) O.byte(3 + 2 * 45);
    O.bytes(c);
  }
  O.byte(0);
}
const escVli = (O, v) => { while (v >= 0x80) { O.byte((v % 128) | 0x80); v = Math.floor(v / 128); } O.byte(v); };
// .xz con un bloque LZMA2 y comprobación CRC64 (como xz -6, salvo los bytes del LZMA)
export function xzBytes(datos, { dicProp = 22 } = {}) {
  const O = new Salida(datos.length / 2 + 128);
  const cab = [0xFD, 0x37, 0x7A, 0x58, 0x5A, 0, 0, 4];
  O.bytes(cab); O.le32(crc32(Uint8Array.of(0, 4)));
  const registros = [];
  if (datos.length) {
    const bc = Uint8Array.of(2, 0, 0x21, 1, dicProp, 0, 0, 0);
    O.bytes(bc); O.le32(crc32(bc));
    const ini = O.n;
    lzma2Bytes(datos, O);
    const compr = O.n - ini;
    while ((O.n - ini) % 4) O.byte(0);
    const [l, h] = crc64(datos);
    O.le32(l); O.le32(h);
    registros.push([12 + compr + 8, datos.length]);
  }
  const I = new Salida(64);
  I.byte(0); escVli(I, registros.length);
  for (const [u, d] of registros) { escVli(I, u); escVli(I, d); }
  while (I.n % 4) I.byte(0);
  const ind = I.fin();
  O.bytes(ind); O.le32(crc32(ind));
  const pie = new Uint8Array(6);
  const bs = (ind.length + 4) / 4 - 1;
  pie[0] = bs & 255; pie[1] = (bs >>> 8) & 255; pie[2] = (bs >>> 16) & 255; pie[3] = (bs >>> 24) & 255; pie[4] = 0; pie[5] = 4;
  O.le32(crc32(pie)); O.bytes(pie); O.byte(0x59); O.byte(0x5A);
  return O.fin();
}
