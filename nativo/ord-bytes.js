// Órdenes de bytes, resúmenes y compresión que hace el anfitrión (fase 3 del plan): b2sum, sum, base32, basenc, hexdump, xxd, file, bzip2, xz, tar, zgrep…
// Cada orden es un generador como los de utiles.js: function* (u, args), con u.out/u.err/u.st, y lee y
// escribe ficheros pidiéndoselo a la ronda (yield* bytes(u, f), yield* u.escribir(...)).
// Las ayudas (opts, texto, bytes, entero…) vienen de utiles.js; utiles.js junta este mapa con los suyos.
//
// Lo que ya hace la GPU (md5sum, sha*sum, cksum, gzip -c, zcat…) sigue allí: aquí llegan solo las opciones
// que la GPU no sabe (-c para comprobar, --tag, -z, gzip de un fichero en su sitio, -k, -l, -t, niveles…),
// y para los resúmenes y la compresión de nivel 6 se le pide a la GPU (una ronda con `yield {cmds…}`).
// La compresión de otros niveles, bzip2 y xz, en JavaScript (comprimir.js).
import { opts, texto, bytes, lineasDe, latin1, UTILES } from './utiles.js';
import { falla, aBytes, aTexto, fechaLocal } from './comun.js';
import { resolverRuta, nodoL } from './ord-ficheros.js';
import { crc32, gzipGNU, gunzipBytes, bzip2Bytes, bunzip2Bytes, xzBytes, unxzBytes, lzmaBytes, unlzmaBytes, juntar } from './comprimir.js';

export const BYTES = {};

// ---------------------------------------------------------------- ayudas
const VACIO = new Uint8Array(0);
const hexDe = (b, mayus = false) => { let s = ''; for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16); return mayus ? s.toUpperCase() : s; };
const deHex = (h) => { const o = new Uint8Array(h.length >> 1); for (let i = 0; i < o.length; i++) o[i] = parseInt(h.substr(2 * i, 2), 16); return o; };
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function b64(b) {
  let s = '';
  for (let i = 0; i < b.length; i += 3) {
    const x = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    s += B64[(x >> 18) & 63] + B64[(x >> 12) & 63] + (i + 1 < b.length ? B64[(x >> 6) & 63] : '=') + (i + 2 < b.length ? B64[x & 63] : '=');
  }
  return s;
}
// Un nombre como lo cita GNU en sus mensajes (quotef: el estilo shell-escape de quotearg)
export function citar(s) {
  if (s === '') return "''";
  if (/^[A-Za-z0-9%+,\-./:@\]_{}~#]+$/.test(s) && !/^[#~]/.test(s)) return s;
  const b = aBytes(s);
  let raro = false;
  for (const x of b) if (x < 32 || x >= 127) { raro = true; break; }
  if (!raro) {
    if (!s.includes("'")) return `'${s}'`;
    if (!/[$`"\\!]/.test(s)) return `"${s}"`;
    return `'${s.replace(/'/g, "'\\''")}'`;
  }
  const C = { 7: 'a', 8: 'b', 9: 't', 10: 'n', 11: 'v', 12: 'f', 13: 'r' };
  let out = '', tramo = '', esc = '';
  for (const x of b) {
    if (x < 32 || x >= 127) {
      if (tramo) { out += `'${tramo}'`; tramo = ''; }
      esc += C[x] ? '\\' + C[x] : '\\' + x.toString(8).padStart(3, '0');
    } else {
      if (esc) { out += `$'${esc}'`; esc = ''; }
      tramo += x === 39 ? "'\\''" : String.fromCharCode(x);
    }
  }
  if (tramo) out += `'${tramo}'`;
  if (esc) out += `$'${esc}'`;
  return out;
}
const nodo = (u, f) => (f === '-' ? null : u.fs.get(u.ruta(f)));
const base = (p) => p.slice(p.lastIndexOf('/') + 1);
// Un número con sufijo (como xstrtoumax de GNU): 0x…, 0…, y b k K m M g G KB MB GB kB…
function numero(v, que, nombre) {
  const m = /^(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9]\d*)(b|[kKmMgGtT]B?|[kKmMgGtT]iB|kB)?$/.exec(v);
  if (!m) falla(`invalid ${que} argument '${v}'`);
  const n = m[1].startsWith('0x') || m[1].startsWith('0X') ? parseInt(m[1], 16) : m[1].length > 1 && m[1][0] === '0' ? parseInt(m[1], 8) : Number(m[1]);
  const s = m[2] ?? '';
  const pot = { k: 1, K: 1, m: 2, M: 2, g: 3, G: 3, t: 4, T: 4 }[s[0]] ?? 0;
  const mult = s === 'b' ? 512 : s.endsWith('B') && !s.endsWith('iB') ? 1000 ** pot : 1024 ** pot;
  void nombre;
  return n * mult;
}
// lee un fichero entero (o la entrada estándar una sola vez, como GNU)
function* leerTodo(u, f, msg) {
  if (f === '-') { if (u._stdin) return VACIO; u._stdin = true; return u.entradaBytes(); }
  return yield* bytes(u, f, msg ? { msg } : undefined);
}
// borrar un fichero de la sesión (con rm, que suelta su sitio en la GPU)
function* borrar(u, ruta) { yield* u.correr(['rm', '-f', ruta]); }
function* escribirB(u, ruta, b) { yield* u.escribir(ruta, aTexto(b), false); }
// ¿Hay sitio para el fichero ruta? (su directorio existe)
const padreExiste = (u, ruta) => { const p = ruta.slice(0, ruta.lastIndexOf('/')) || '/'; return u.fs.get(p)?.t === 'd'; };

// ---------------------------------------------------------------- resúmenes en JavaScript
// (los que no tiene la GPU: blake2b, sha3, sm3, crc32b, sum; y sha256 para comprobar ficheros .xz)
const B2_IV = [0xF3BCC908, 0x6A09E667, 0x84CAA73B, 0xBB67AE85, 0xFE94F82B, 0x3C6EF372, 0x5F1D36F1, 0xA54FF53A,
  0xADE682D1, 0x510E527F, 0x2B3E6C1F, 0x9B05688C, 0xFB41BD6B, 0x1F83D9AB, 0x137E2179, 0x5BE0CD19];
const SIGMA = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4, 7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13, 2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11, 13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5, 10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3].map((x) => x * 2);
export function blake2b(d, outlen = 64) {
  const h = new Uint32Array(B2_IV);
  h[0] ^= 0x01010000 ^ outlen;
  const v = new Uint32Array(32), m = new Uint32Array(32), n = d.length;
  const add = (a, b) => { const o0 = v[a] + v[b]; let o1 = v[a + 1] + v[b + 1]; if (o0 >= 0x100000000) o1++; v[a] = o0; v[a + 1] = o1; };
  const addc = (a, b0, b1) => { const o0 = v[a] + b0; let o1 = v[a + 1] + b1; if (o0 >= 0x100000000) o1++; v[a] = o0; v[a + 1] = o1; };
  const G = (a, b, c, e, ix, iy) => {
    add(a, b); addc(a, m[ix], m[ix + 1]);
    let x0 = v[e] ^ v[a], x1 = v[e + 1] ^ v[a + 1]; v[e] = x1; v[e + 1] = x0;
    add(c, e);
    x0 = v[b] ^ v[c]; x1 = v[b + 1] ^ v[c + 1]; v[b] = (x0 >>> 24) ^ (x1 << 8); v[b + 1] = (x1 >>> 24) ^ (x0 << 8);
    add(a, b); addc(a, m[iy], m[iy + 1]);
    x0 = v[e] ^ v[a]; x1 = v[e + 1] ^ v[a + 1]; v[e] = (x0 >>> 16) ^ (x1 << 16); v[e + 1] = (x1 >>> 16) ^ (x0 << 16);
    add(c, e);
    x0 = v[b] ^ v[c]; x1 = v[b + 1] ^ v[c + 1]; v[b] = (x1 >>> 31) ^ (x0 << 1); v[b + 1] = (x0 >>> 31) ^ (x1 << 1);
  };
  const comprimir = (off, ultimo, cuenta) => {
    for (let i = 0; i < 32; i++) {
      const k = off + 4 * i;
      m[i] = (k < n ? d[k] : 0) | ((k + 1 < n ? d[k + 1] : 0) << 8) | ((k + 2 < n ? d[k + 2] : 0) << 16) | ((k + 3 < n ? d[k + 3] : 0) << 24);
    }
    for (let i = 0; i < 16; i++) { v[i] = h[i]; v[i + 16] = B2_IV[i]; }
    v[24] ^= cuenta % 0x100000000; v[25] ^= Math.floor(cuenta / 0x100000000);
    if (ultimo) { v[28] = ~v[28]; v[29] = ~v[29]; }
    for (let r = 0; r < 12; r++) {
      const s = r * 16;
      G(0, 8, 16, 24, SIGMA[s], SIGMA[s + 1]); G(2, 10, 18, 26, SIGMA[s + 2], SIGMA[s + 3]);
      G(4, 12, 20, 28, SIGMA[s + 4], SIGMA[s + 5]); G(6, 14, 22, 30, SIGMA[s + 6], SIGMA[s + 7]);
      G(0, 10, 20, 30, SIGMA[s + 8], SIGMA[s + 9]); G(2, 12, 22, 24, SIGMA[s + 10], SIGMA[s + 11]);
      G(4, 14, 16, 26, SIGMA[s + 12], SIGMA[s + 13]); G(6, 8, 18, 28, SIGMA[s + 14], SIGMA[s + 15]);
    }
    for (let i = 0; i < 16; i++) h[i] ^= v[i] ^ v[i + 16];
  };
  let off = 0;
  while (n - off > 128) { comprimir(off, false, off + 128); off += 128; }
  comprimir(off, true, n);
  const o = new Uint8Array(outlen);
  for (let i = 0; i < outlen; i++) o[i] = (h[i >> 2] >>> (8 * (i & 3))) & 255;
  return o;
}
// Keccak-f[1600] con los carriles en dos mitades de 32 bits
const KRC = (() => {
  const rc = [];
  let R = 1;
  for (let r = 0; r < 24; r++) {
    let lo = 0, hi = 0;
    for (let j = 0; j < 7; j++) {
      const bit = R & 1;
      R = R & 0x80 ? ((R << 1) ^ 0x71) & 255 : (R << 1) & 255;
      if (bit) { const p = (1 << j) - 1; if (p < 32) lo |= 1 << p; else hi |= 1 << (p - 32); }
    }
    rc.push([lo >>> 0, hi >>> 0]);
  }
  return rc;
})();
function keccakF(s) {
  const C = new Uint32Array(10);
  const rot = (lo, hi, n) => {
    if (n >= 32) { const t = lo; lo = hi; hi = t; n -= 32; }
    if (n === 0) return [lo, hi];
    return [((lo << n) | (hi >>> (32 - n))) >>> 0, ((hi << n) | (lo >>> (32 - n))) >>> 0];
  };
  for (let r = 0; r < 24; r++) {
    for (let x = 0; x < 5; x++) { C[2 * x] = s[2 * x] ^ s[2 * x + 10] ^ s[2 * x + 20] ^ s[2 * x + 30] ^ s[2 * x + 40]; C[2 * x + 1] = s[2 * x + 1] ^ s[2 * x + 11] ^ s[2 * x + 21] ^ s[2 * x + 31] ^ s[2 * x + 41]; }
    for (let x = 0; x < 5; x++) {
      const a = (x + 4) % 5, b = (x + 1) % 5;
      const [rl, rh] = rot(C[2 * b], C[2 * b + 1], 1);
      const dl = C[2 * a] ^ rl, dh = C[2 * a + 1] ^ rh;
      for (let y = 0; y < 5; y++) { s[2 * (x + 5 * y)] ^= dl; s[2 * (x + 5 * y) + 1] ^= dh; }
    }
    let x = 1, y = 0, cl = s[2], ch = s[3];
    for (let t = 0; t < 24; t++) {
      const X = y, Y = (2 * x + 3 * y) % 5, k = 2 * (X + 5 * Y);
      const tl = s[k], th = s[k + 1];
      const [nl, nh] = rot(cl, ch, ((t + 1) * (t + 2) / 2) % 64);
      s[k] = nl; s[k + 1] = nh;
      cl = tl; ch = th; x = X; y = Y;
    }
    for (let y2 = 0; y2 < 5; y2++) {
      for (let x2 = 0; x2 < 5; x2++) { C[2 * x2] = s[2 * (x2 + 5 * y2)]; C[2 * x2 + 1] = s[2 * (x2 + 5 * y2) + 1]; }
      for (let x2 = 0; x2 < 5; x2++) {
        const b = (x2 + 1) % 5, c = (x2 + 2) % 5;
        s[2 * (x2 + 5 * y2)] = C[2 * x2] ^ (~C[2 * b] & C[2 * c]);
        s[2 * (x2 + 5 * y2) + 1] = C[2 * x2 + 1] ^ (~C[2 * b + 1] & C[2 * c + 1]);
      }
    }
    s[0] ^= KRC[r][0]; s[1] ^= KRC[r][1];
  }
}
export function sha3(d, bits) {
  const rate = 200 - 2 * (bits / 8), s = new Uint32Array(50);
  const n = d.length, bloques = Math.floor(n / rate) + 1;
  const bloque = new Uint8Array(rate);
  for (let k = 0; k < bloques; k++) {
    const ini = k * rate;
    if (k < bloques - 1) bloque.set(d.subarray(ini, ini + rate));
    else { bloque.fill(0); bloque.set(d.subarray(ini)); bloque[n - ini] ^= 0x06; bloque[rate - 1] ^= 0x80; }
    for (let i = 0; i < rate; i += 4) s[i >> 2] ^= bloque[i] | (bloque[i + 1] << 8) | (bloque[i + 2] << 16) | (bloque[i + 3] << 24);
    keccakF(s);
  }
  const o = new Uint8Array(bits / 8);
  for (let i = 0; i < o.length; i++) o[i] = (s[i >> 2] >>> (8 * (i & 3))) & 255;
  return o;
}
const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
// relleno de los MD (sha256, sm3): bloques de 64 bytes, longitud en bits al final (big endian)
function rellenoBE(d) {
  const n = d.length, total = Math.ceil((n + 9) / 64) * 64, b = new Uint8Array(total);
  b.set(d); b[n] = 0x80;
  const bitsL = n * 8;
  for (let i = 0; i < 8; i++) b[total - 1 - i] = Math.floor(bitsL / 2 ** (8 * i)) & 255;
  return b;
}
export function sm3(d) {
  const b = rellenoBE(d), W = new Uint32Array(68), W1 = new Uint32Array(64);
  const V = [0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600, 0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e];
  const P0 = (x) => (x ^ rotl(x, 9) ^ rotl(x, 17)) >>> 0, P1 = (x) => (x ^ rotl(x, 15) ^ rotl(x, 23)) >>> 0;
  for (let o = 0; o < b.length; o += 64) {
    for (let j = 0; j < 16; j++) W[j] = ((b[o + 4 * j] << 24) | (b[o + 4 * j + 1] << 16) | (b[o + 4 * j + 2] << 8) | b[o + 4 * j + 3]) >>> 0;
    for (let j = 16; j < 68; j++) W[j] = (P1(W[j - 16] ^ W[j - 9] ^ rotl(W[j - 3], 15)) ^ rotl(W[j - 13], 7) ^ W[j - 6]) >>> 0;
    for (let j = 0; j < 64; j++) W1[j] = W[j] ^ W[j + 4];
    let [A, B, C, D, E, F, G, H] = V;
    for (let j = 0; j < 64; j++) {
      const T = j < 16 ? 0x79cc4519 : 0x7a879d8a;
      const SS1 = rotl((rotl(A, 12) + E + rotl(T, j % 32)) >>> 0, 7);
      const SS2 = (SS1 ^ rotl(A, 12)) >>> 0;
      const FF = j < 16 ? A ^ B ^ C : (A & B) | (A & C) | (B & C);
      const GG = j < 16 ? E ^ F ^ G : (E & F) | (~E & G);
      const TT1 = ((FF >>> 0) + D + SS2 + W1[j]) >>> 0, TT2 = ((GG >>> 0) + H + SS1 + W[j]) >>> 0;
      D = C; C = rotl(B, 9); B = A; A = TT1; H = G; G = rotl(F, 19); F = E; E = P0(TT2);
    }
    const nv = [A, B, C, D, E, F, G, H];
    for (let i = 0; i < 8; i++) V[i] = (V[i] ^ nv[i]) >>> 0;
  }
  const o = new Uint8Array(32);
  for (let i = 0; i < 32; i++) o[i] = (V[i >> 2] >>> (24 - 8 * (i & 3))) & 255;
  return o;
}
const K256 = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
export function sha256(d) {
  const b = rellenoBE(d), W = new Uint32Array(64);
  const V = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
  for (let o = 0; o < b.length; o += 64) {
    for (let j = 0; j < 16; j++) W[j] = (b[o + 4 * j] << 24) | (b[o + 4 * j + 1] << 16) | (b[o + 4 * j + 2] << 8) | b[o + 4 * j + 3];
    for (let j = 16; j < 64; j++) {
      const s0 = rotr(W[j - 15], 7) ^ rotr(W[j - 15], 18) ^ (W[j - 15] >>> 3), s1 = rotr(W[j - 2], 17) ^ rotr(W[j - 2], 19) ^ (W[j - 2] >>> 10);
      W[j] = W[j - 16] + s0 + W[j - 7] + s1;
    }
    let [a, bb, c, dd, e, f, g, h] = V;
    for (let j = 0; j < 64; j++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[j] + W[j]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) >>> 0;
      h = g; g = f; f = e; e = (dd + t1) >>> 0; dd = c; c = bb; bb = a; a = (t1 + t2) >>> 0;
    }
    const nv = [a, bb, c, dd, e, f, g, h];
    for (let i = 0; i < 8; i++) V[i] = (V[i] + nv[i]) >>> 0;
  }
  const o = new Uint8Array(32);
  for (let i = 0; i < 32; i++) o[i] = (V[i >> 2] >>> (24 - 8 * (i & 3))) & 255;
  return o;
}
// sum -r (BSD) y sum -s (System V)
function sumaBSD(d) { let c = 0; for (let i = 0; i < d.length; i++) { c = (c >> 1) + ((c & 1) << 15); c = (c + d[i]) & 0xffff; } return c; }
function sumaSysV(d) { let s = 0; for (let i = 0; i < d.length; i++) s = (s + d[i]) % 0x100000000; const r = (s & 0xffff) + Math.floor(s / 65536); return (r & 0xffff) + (r >>> 16); }

// ---------------------------------------------------------------- md5sum, sha*sum, b2sum, cksum, sum
// alg: md5 sha1 sha224 sha256 sha384 sha512 sha3 blake2b sm3 (resúmenes) y crc crc32b sysv bsd (sumas)
const EN_GPU = { md5: 'md5sum', sha1: 'sha1sum', sha224: 'sha224sum', sha256: 'sha256sum', sha384: 'sha384sum', sha512: 'sha512sum', crc: 'cksum' };
const BITS = { md5: 128, sha1: 160, sha224: 224, sha256: 256, sha384: 384, sha512: 512, sm3: 256, blake2b: 512 };
const SUMAS = new Set(['crc', 'crc32b', 'sysv', 'bsd']);
const etiqueta = (alg, bits) => (alg === 'sha3' ? 'SHA3-' + bits : alg === 'blake2b' ? (bits === 512 ? 'BLAKE2b' : 'BLAKE2b-' + bits) : alg.toUpperCase());
// Lo que hay que resumir: {d} (los bytes, ya en el anfitrión) o {ruta} (un fichero de la sesión, para la GPU)
function* fuente(u, f, msg) {
  if (f === '-') { const d = u._stdin ? VACIO : u.entradaBytes(); u._stdin = true; return { d }; }
  const nd = u.fs.get(u.ruta(f));
  if (!nd) { u.err(msg(f, 'No such file or directory')); return null; }
  if (nd.t === 'd') { u.err(msg(f, 'Is a directory')); return null; }
  if (nd.t === 'c') { if (nd.dev === 'null') return { d: VACIO }; falla(`${f}: endless input`); }
  return { ruta: u.ruta(f) };
}
// El resumen (Uint8Array) o, para las sumas, {v, tam}
function* calcular(u, alg, bits, fu) {
  if (EN_GPU[alg]) {
    const pedido = fu.ruta ? { cmds: [{ argv: [EN_GPU[alg]], redir: [{ op: '<', dest: fu.ruta }] }], capturar: true }
      : { cmds: [{ argv: [EN_GPU[alg]], redir: [] }], capturar: true, entrada: fu.d };
    const r = yield pedido;
    const t = aTexto(r?.out ?? VACIO);
    if (alg === 'crc') { const m = /^(\d+) (\d+)/.exec(t); return { v: Number(m?.[1] ?? 0), tam: Number(m?.[2] ?? 0) }; }
    return deHex(t.slice(0, bits / 4));
  }
  const d = fu.d ?? (yield* u.leerBytes(fu.ruta));
  switch (alg) {
    case 'crc32b': return { v: crc32(d), tam: d.length };
    case 'sysv': return { v: sumaSysV(d), tam: d.length };
    case 'bsd': return { v: sumaBSD(d), tam: d.length };
    case 'blake2b': return blake2b(d, bits / 8);
    case 'sha3': return sha3(d, bits);
    case 'sm3': return sm3(d);
  }
  throw new Error('resumen desconocido: ' + alg);
}
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
function* sumas(u, args, nombre, algFijo) {
  const esCk = nombre === 'cksum', esB2 = nombre === 'b2sum', esSum = nombre === 'sum';
  let o, op;
  if (esSum) {
    ({ o, op } = opts(u, args, { r: 1, s: 1 }, { sysv: 's' }));
  } else {
    const spec = { b: 1, c: 1, t: 1, z: 1, w: 1 };
    const largas = { binary: 'b', check: 'c', text: 't', zero: 'z', warn: 'w', tag: 'T', 'ignore-missing': 'I', quiet: 'Q', status: 'S', strict: 'X' };
    if (esCk || esB2) { spec.l = 'valor'; largas.length = 'l'; }
    if (esCk) { spec.a = 'valor'; Object.assign(largas, { algorithm: 'a', base64: 'B', raw: 'R', untagged: 'U', debug: 'D' }); }
    ({ o, op } = opts(u, args, spec, largas));
  }
  // el algoritmo y la longitud
  let alg = algFijo, bits = BITS[alg] ?? 0;
  if (esSum) alg = o.s ? 'sysv' : 'bsd';
  if (esCk) {
    alg = o.a ?? 'crc';
    const validos = ['sysv', 'bsd', 'crc', 'crc32b', 'md5', 'sha1', 'sha2', 'sha3', 'blake2b', 'sm3', 'sha224', 'sha256', 'sha384', 'sha512'];
    if (!validos.includes(alg)) {
      u.err(`cksum: invalid argument ${citar(alg)} for '--algorithm'\nValid arguments are:\n${validos.slice(0, 10).map((x) => `  - '${x}'\n`).join('')}Try 'cksum --help' for more information.\n`);
      return u.st(1);
    }
    bits = BITS[alg] ?? 0;
  }
  if (o.l !== undefined) {
    if (!['blake2b', 'sha2', 'sha3'].includes(alg)) falla('--length is only supported with --algorithm blake2b, sha2, or sha3');
    const L = /^\d+$/.test(o.l) ? Number(o.l) : NaN;
    if (Number.isNaN(L)) falla(`invalid length: '${o.l}'`);
    if (alg === 'blake2b') {
      if (!(L <= 512)) falla(`invalid length: '${o.l}'\n${nombre}: maximum digest length for 'BLAKE2b' is 512 bits`);
      if (L % 8) falla(`invalid length: '${o.l}'\n${nombre}: length is not a multiple of 8`);
      bits = L || 512;
    } else {
      if (![224, 256, 384, 512].includes(L)) falla(`invalid length: '${o.l}'\n${nombre}: digest length for '${alg.toUpperCase()}' must be 224, 256, 384, or 512`);
      bits = L;
    }
  }
  if ((alg === 'sha2' || alg === 'sha3') && !bits) falla(`--algorithm=${alg} requires specifying --length 224, 256, 384, or 512`);
  if (alg === 'sha2') alg = 'sha' + bits;
  const esSuma = SUMAS.has(alg);
  // opciones que no casan
  if (o.c) {
    if (o.T) { u.err(`${nombre}: the --tag option is meaningless when verifying checksums\nTry '${nombre} --help' for more information.\n`); return u.st(1); }
    if (o.z) { u.err(`${nombre}: the --zero option is not supported when verifying checksums\nTry '${nombre} --help' for more information.\n`); return u.st(1); }
    if (o.b || o.t) { u.err(`${nombre}: the --binary and --text options are meaningless when verifying checksums\nTry '${nombre} --help' for more information.\n`); return u.st(1); }
    if (o.R) { u.err(`${nombre}: the --raw option is not supported when verifying checksums\n`); return u.st(1); }
  } else {
    for (const [k, n] of [['I', 'ignore-missing'], ['S', 'status'], ['Q', 'quiet'], ['X', 'strict'], ['w', 'warn']]) {
      if (o[k]) { u.err(`${nombre}: the --${n} option is meaningful only when verifying checksums\nTry '${nombre} --help' for more information.\n`); return u.st(1); }
    }
  }
  const ops = op.length ? op : ['-'];
  if (o.c) return yield* comprobar(u, nombre, ops, o, esCk && o.a === undefined ? null : alg, bits);
  if (o.R && ops.length > 1) falla('the --raw option is not supported with multiple files');
  const fin = o.z ? '\0' : '\n';
  const conEtiqueta = esCk ? !o.U && !esSuma : !!o.T;
  let st = 0;
  for (const f of ops) {
    const fu = yield* fuente(u, f, (x, m) => `${nombre}: ${citar(x)}: ${m}\n`);
    if (!fu) { st = 1; continue; }
    const r = yield* calcular(u, alg, bits, fu);
    const conNombre = op.length > 0;
    if (esSuma) {
      if (o.R) { const v = r.v >>> 0; u.out(aTexto(alg === 'bsd' || alg === 'sysv' ? Uint8Array.of(v >> 8, v & 255) : Uint8Array.of(v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255))); continue; }
      let l;
      if (alg === 'bsd') l = `${String(r.v).padStart(5, '0')} ${String(Math.ceil(r.tam / 1024)).padStart(5)}`;
      else if (alg === 'sysv') l = `${r.v} ${Math.ceil(r.tam / 512)}`;
      else l = `${r.v >>> 0} ${r.tam}`;
      u.out(l + (conNombre ? ' ' + f : '') + fin);
      continue;
    }
    if (o.R) { u.out(aTexto(r)); continue; }
    const dig = o.B ? b64(r) : hexDe(r);
    let n = f, esc = '';
    if (!o.z && /[\\\n\r]/.test(f)) { esc = '\\'; n = f.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r'); }
    if (conEtiqueta) u.out(`${esc}${etiqueta(alg, bits)} (${n}) = ${dig}${fin}`);
    else u.out(`${esc}${dig} ${o.b ? '*' : ' '}${n}${fin}`);
  }
  return u.st(st);
}
// ¿Es d (texto) un resumen válido de `bits` bits? Devuelve los bytes, o null. En hexadecimal o en base64
function leerResumen(d, bits) {
  const nb = bits / 8;
  if (d.length === nb * 2 && /^[0-9a-fA-F]+$/.test(d)) return deHex(d.toLowerCase());
  if (d.length === Math.ceil(nb / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(d)) {
    const b = [];
    let acc = 0, q = 0;
    for (const c of d) { if (c === '=') break; acc = (acc << 6) | B64.indexOf(c); q += 6; if (q >= 8) { q -= 8; b.push((acc >> q) & 255); } }
    if (b.length === nb) return Uint8Array.from(b);
  }
  return null;
}
const RE_ETIQ = /^(MD5|SHA1|SHA224|SHA256|SHA384|SHA512|SHA3-(?:224|256|384|512)|BLAKE2b(?:-\d+)?|SM3) ?\(/;
const ALG_DE_ETIQ = (e) => {
  if (e.startsWith('SHA3-')) return ['sha3', Number(e.slice(5))];
  if (e.startsWith('BLAKE2b')) return ['blake2b', e.length > 7 ? Number(e.slice(8)) : 512];
  return [e.toLowerCase(), BITS[e.toLowerCase()]];
};
// Una línea de una lista de resúmenes (como split_3 de digest.c): {alg, bits, dig, nombre} o null
function partir(l, algFijo, bitsFijo, nombreOrden, estado) {
  let i = 0;
  while (l[i] === ' ' || l[i] === '\t') i++;
  let esc = false;
  if (l[i] === '\\') { i++; esc = true; }
  const unesc = (s) => {
    if (!esc) return s;
    let r = '';
    for (let k = 0; k < s.length; k++) {
      if (s[k] !== '\\') { r += s[k]; continue; }
      const c = s[++k];
      if (c === '\\') r += '\\'; else if (c === 'n') r += '\n'; else if (c === 'r') r += '\r'; else return null;
    }
    return r;
  };
  const m = RE_ETIQ.exec(l.slice(i));
  if (m) {
    let [alg, bits] = ALG_DE_ETIQ(m[1]);
    if (algFijo && !(alg === algFijo || (algFijo === 'blake2b' && alg === 'blake2b'))) return null;
    if (alg === 'blake2b' && (bits % 8 || bits > 512 || bits === 0)) return null;
    if (algFijo === 'blake2b' && bitsFijo && bitsFijo !== 512 && bits !== bitsFijo) return null;
    const resto = l.slice(i + m[0].length);
    const k = resto.lastIndexOf(')');
    if (k < 0) return null;
    const nombre = unesc(resto.slice(0, k));
    if (nombre === null) return null;
    const mm = /^[ \t]*=[ \t]*(.*)$/.exec(resto.slice(k + 1));
    if (!mm) return null;
    const dig = leerResumen(mm[1], bits);
    if (!dig) return null;
    return { alg, bits, dig, nombre };
  }
  if (!algFijo) return null;   // cksum sin -a: solo las líneas con etiqueta
  let j = i;
  while (j < l.length && l[j] !== ' ' && l[j] !== '\t') j++;
  if (j >= l.length) return null;
  const dtexto = l.slice(i, j);
  let bits = bitsFijo;
  if (algFijo === 'blake2b' && (!bitsFijo || bitsFijo === 512) && nombreOrden !== 'cksum') {
    // b2sum: la longitud sale del resumen
    if (/^[0-9a-fA-F]+$/.test(dtexto) && dtexto.length % 2 === 0 && dtexto.length <= 128) bits = dtexto.length * 4; else return null;
  }
  const dig = leerResumen(dtexto, bits);
  if (!dig) return null;
  j++;
  let nombre;
  if (l.length - j === 1 || (l[j] !== ' ' && l[j] !== '*')) {
    if (estado.inverso === 0) return null;
    estado.inverso = 1;
    nombre = l.slice(j);
  } else {
    if (estado.inverso === 1) nombre = l.slice(j);
    else { estado.inverso = 0; nombre = l.slice(j + 1); }
  }
  nombre = unesc(nombre);
  if (nombre === null || nombre === '') return null;
  return { alg: algFijo, bits, dig, nombre };
}
function* comprobar(u, nombre, listas, o, algFijo, bitsFijo) {
  let st = 0;
  const TAG = { md5sum: 'MD5', sha1sum: 'SHA1', sha224sum: 'SHA224', sha256sum: 'SHA256', sha384sum: 'SHA384', sha512sum: 'SHA512', b2sum: 'BLAKE2b' }[nombre];
  for (const lf of listas) {
    const nombreLista = lf === '-' ? 'standard input' : lf;
    let t;
    if (lf === '-') { t = u._stdin ? '' : u.entrada(); u._stdin = true; }
    else {
      const nd = u.fs.get(u.ruta(lf));
      if (!nd) { u.err(`${nombre}: ${citar(lf)}: No such file or directory\n`); st = 1; continue; }
      if (nd.t === 'd') { u.err(`${nombre}: ${citar(lf)}: Is a directory\n`); st = 1; continue; }
      t = yield* texto(u, lf);
      if (t === null) { st = 1; continue; }
    }
    const ls = t.split('\n');
    if (ls[ls.length - 1] === '') ls.pop();
    let malFormadas = 0, bien = 0, noLeidos = 0, distintos = 0, verificados = 0;
    const estado = { inverso: -1 };
    for (let k = 0; k < ls.length; k++) {
      let l = ls[k];
      if (l.endsWith('\r')) l = l.slice(0, -1);
      if (l[0] === '#') continue;
      const p = partir(l, algFijo, bitsFijo, nombre, estado);
      if (!p) {
        malFormadas++;
        if (o.w) u.err(`${nombre}: ${citar(nombreLista)}: ${k + 1}: improperly formatted ${TAG ? TAG + ' ' : ''}checksum line\n`);
        continue;
      }
      bien++;
      const nd = p.nombre === '-' ? null : u.fs.get(u.ruta(p.nombre));
      if (p.nombre !== '-' && (!nd || nd.t === 'd')) {
        if (!nd && o.I) continue;
        noLeidos++;
        u.err(`${nombre}: ${citar(p.nombre)}: ${nd ? 'Is a directory' : 'No such file or directory'}\n`);
        if (!o.S) u.out(`${citar(p.nombre)}: FAILED open or read\n`);
        continue;
      }
      const fu = yield* fuente(u, p.nombre, (x, m) => `${nombre}: ${citar(x)}: ${m}\n`);
      if (!fu) { noLeidos++; continue; }
      const r = yield* calcular(u, p.alg, p.bits, fu);
      verificados++;
      let igual = r.length === p.dig.length;
      for (let i = 0; igual && i < r.length; i++) if (r[i] !== p.dig[i]) igual = false;
      if (!igual) distintos++;
      if (!o.S && (!igual || !o.Q)) u.out(`${citar(p.nombre)}: ${igual ? 'OK' : 'FAILED'}\n`);
    }
    if (!bien) { u.err(`${nombre}: ${citar(nombreLista)}: no properly formatted checksum lines found\n`); st = 1; continue; }
    if (!o.S) {
      if (malFormadas) u.err(`${nombre}: WARNING: ${plural(malFormadas, 'line is', 'lines are')} improperly formatted\n`);
      if (noLeidos) u.err(`${nombre}: WARNING: ${plural(noLeidos, 'listed file', 'listed files')} could not be read\n`);
      if (distintos) u.err(`${nombre}: WARNING: ${plural(distintos, 'computed checksum', 'computed checksums')} did NOT match\n`);
    }
    if (o.I && !verificados) { u.err(`${nombre}: ${citar(nombreLista)}: no file was verified\n`); st = 1; continue; }
    if (distintos || noLeidos || (o.X && malFormadas)) st = 1;
  }
  return u.st(st);
}
Object.assign(BYTES, {
  md5sum: (u, a) => sumas(u, a, 'md5sum', 'md5'),
  sha1sum: (u, a) => sumas(u, a, 'sha1sum', 'sha1'),
  sha224sum: (u, a) => sumas(u, a, 'sha224sum', 'sha224'),
  sha256sum: (u, a) => sumas(u, a, 'sha256sum', 'sha256'),
  sha384sum: (u, a) => sumas(u, a, 'sha384sum', 'sha384'),
  sha512sum: (u, a) => sumas(u, a, 'sha512sum', 'sha512'),
  b2sum: (u, a) => sumas(u, a, 'b2sum', 'blake2b'),
  cksum: (u, a) => sumas(u, a, 'cksum', null),
  sum: (u, a) => sumas(u, a, 'sum', null),
});

// ---------------------------------------------------------------- base32, basenc
const ALFAS = {
  base64: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',
  base64url: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
  base32: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567',
  base32hex: '0123456789ABCDEFGHIJKLMNOPQRSTUV',
  base16: '0123456789ABCDEF',
  base58: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
  z85: '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#',
};
// codificar: el texto sin partir en líneas, o {error}
function codificar(tipo, b) {
  const A = ALFAS[tipo];
  if (tipo === 'base64' || tipo === 'base64url' || tipo === 'base32' || tipo === 'base32hex') {
    const k = tipo.startsWith('base64') ? 6 : 5, grupo = k === 6 ? 4 : 8;
    let s = '', acc = 0, n = 0;
    for (let i = 0; i < b.length; i++) { acc = ((acc << 8) | b[i]) & 0xffff; n += 8; while (n >= k) { n -= k; s += A[(acc >> n) & ((1 << k) - 1)]; } }
    if (n) s += A[(acc << (k - n)) & ((1 << k) - 1)];
    while (s.length % grupo) s += '=';
    return s;
  }
  if (tipo === 'base16') { let s = ''; for (const x of b) s += A[x >> 4] + A[x & 15]; return s; }
  if (tipo === 'base2msbf' || tipo === 'base2lsbf') {
    let s = '';
    for (const x of b) { const t = x.toString(2).padStart(8, '0'); s += tipo === 'base2msbf' ? t : [...t].reverse().join(''); }
    return s;
  }
  if (tipo === 'z85') {
    if (b.length % 4) return { error: 'invalid input (length must be multiple of 4 characters)' };
    let s = '';
    for (let i = 0; i < b.length; i += 4) {
      let v = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
      let t = '';
      for (let k = 0; k < 5; k++) { t = A[v % 85] + t; v = Math.floor(v / 85); }
      s += t;
    }
    return s;
  }
  if (tipo === 'base58') {
    let ceros = 0;
    while (ceros < b.length && b[ceros] === 0) ceros++;
    let n = 0n;
    for (const x of b) n = n * 256n + BigInt(x);
    let s = '';
    while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
    return '1'.repeat(ceros) + s;
  }
  throw new Error(tipo);
}
// descodificar: {out: Uint8Array, error: bool} (como GNU: lo que se pudo, y luego el error)
function descodificar(tipo, b, ignorar) {
  const A = ALFAS[tipo];
  const out = [];
  if (tipo === 'base64' || tipo === 'base64url' || tipo === 'base32' || tipo === 'base32hex') {
    const k = tipo.startsWith('base64') ? 6 : 5, grupo = k === 6 ? 4 : 8;
    const validos = k === 6 ? [0, 2, 3] : [0, 2, 4, 5, 7];
    const val = new Int16Array(256).fill(-1);
    for (let i = 0; i < A.length; i++) val[A.charCodeAt(i)] = i;
    let acc = 0, n = 0, q = 0, pad = 0;
    const cierre = () => {   // ¿acaba bien el grupo? (sin relleno: longitudes válidas y bits sobrantes a cero)
      if (!validos.includes(q % grupo)) return false;
      return (acc & ((1 << n) - 1)) === 0;
    };
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      if (c === 10) continue;
      if (c === 61) {   // '='
        if (pad === 0) { if (q % grupo === 0 || !cierre()) return { out: Uint8Array.from(out), error: true }; }
        pad++;
        if ((q + pad) % grupo === 0) { q = 0; pad = 0; acc = 0; n = 0; }
        continue;
      }
      const v = val[c];
      if (v < 0 || pad) { if (ignorar && v < 0) continue; return { out: Uint8Array.from(out), error: true }; }
      acc = ((acc << k) | v) & 0xffff; n += k; q++;
      if (n >= 8) { n -= 8; out.push((acc >> n) & 255); }
    }
    if (pad) return { out: Uint8Array.from(out), error: true };
    return { out: Uint8Array.from(out), error: !cierre() };
  }
  if (tipo === 'base16') {
    let h = -1;
    for (const c of b) {
      if (c === 10) continue;
      const v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
      if (v < 0) { if (ignorar) continue; return { out: Uint8Array.from(out), error: true }; }
      if (h < 0) h = v; else { out.push(h * 16 + v); h = -1; }
    }
    return { out: Uint8Array.from(out), error: h >= 0 };
  }
  if (tipo === 'base2msbf' || tipo === 'base2lsbf') {
    let acc = 0, n = 0;
    for (const c of b) {
      if (c === 10) continue;
      if (c !== 48 && c !== 49) { if (ignorar) continue; return { out: Uint8Array.from(out), error: true }; }
      const bit = c - 48;
      acc = tipo === 'base2msbf' ? (acc << 1) | bit : acc | (bit << n);
      if (++n === 8) { out.push(acc & 255); acc = 0; n = 0; }
    }
    return { out: Uint8Array.from(out), error: n !== 0 };
  }
  if (tipo === 'z85') {
    const val = new Int16Array(256).fill(-1);
    for (let i = 0; i < A.length; i++) val[A.charCodeAt(i)] = i;
    const cs = [];
    for (const c of b) { if (c === 10) continue; if (val[c] < 0) { if (ignorar) continue; return { out: VACIO, error: true }; } cs.push(val[c]); }
    if (cs.length % 5) return { out: VACIO, error: true };
    for (let i = 0; i < cs.length; i += 5) {
      let v = 0;
      for (let k = 0; k < 5; k++) v = v * 85 + cs[i + k];
      if (v > 0xFFFFFFFF) return { out: Uint8Array.from(out), error: true };
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
    }
    return { out: Uint8Array.from(out), error: false };
  }
  if (tipo === 'base58') {
    let n = 0n, ceros = 0, inicio = true;
    for (const c of b) {
      if (c === 10) continue;
      const v = A.indexOf(String.fromCharCode(c));
      if (v < 0) { if (ignorar) continue; return { out: VACIO, error: true }; }
      if (inicio && v === 0) { ceros++; continue; }
      inicio = false;
      n = n * 58n + BigInt(v);
    }
    const r = [];
    while (n > 0n) { r.unshift(Number(n % 256n)); n /= 256n; }
    return { out: Uint8Array.from([...new Array(ceros).fill(0), ...r]), error: false };
  }
  throw new Error(tipo);
}
function* basenc(u, args, nombre, tipoFijo) {
  const largas = { decode: 'd', 'ignore-garbage': 'i', wrap: 'w' };
  const tipos = ['base64', 'base64url', 'base58', 'base32', 'base32hex', 'base16', 'base2msbf', 'base2lsbf', 'z85'];
  let tipo = tipoFijo;
  const resto = [];
  for (const a of args) {
    if (!tipoFijo && a.startsWith('--') && tipos.includes(a.slice(2))) { tipo = a.slice(2); continue; }
    resto.push(a);
  }
  const { o, op } = opts(u, resto, { d: 1, i: 1, w: 'valor' }, largas);
  if (!tipo) { u.err('basenc: missing encoding type\nTry \'basenc --help\' for more information.\n'); return u.st(1); }
  if (op.length > 1) { u.err(`${nombre}: extra operand ${citar(op[1])}\nTry '${nombre} --help' for more information.\n`); return u.st(1); }
  let w = 76;
  if (o.w !== undefined) { if (!/^\d+$/.test(o.w)) falla(`invalid wrap size: ${citar(o.w)}`); w = Number(o.w); }
  const f = op[0] ?? '-';
  const b = yield* leerTodo(u, f, (x, m) => `${nombre}: ${citar(x)}: ${m}\n`);
  if (b === null) return u.st(1);
  if (o.d) {
    const r = descodificar(tipo, b, o.i);
    u.out(aTexto(r.out));
    if (r.error) { u.err(`${nombre}: invalid input\n`); return u.st(1); }
    return u.st(0);
  }
  const s = codificar(tipo, b);
  if (typeof s === 'object') { u.err(`${nombre}: ${s.error}\n`); return u.st(1); }
  if (!s) return u.st(0);
  let t = '';
  if (w > 0) for (let i = 0; i < s.length; i += w) t += s.slice(i, i + w) + '\n';
  else t = s;   // -w 0: sin salto al final, como GNU
  u.out(t);
  return u.st(0);
}
Object.assign(BYTES, {
  base32: (u, a) => basenc(u, a, 'base32', 'base32'),
  basenc: (u, a) => basenc(u, a, 'basenc', null),
});

// ---------------------------------------------------------------- od
const NOMBRES = ['nul', 'soh', 'stx', 'etx', 'eot', 'enq', 'ack', 'bel', 'bs', 'ht', 'nl', 'vt', 'ff', 'cr', 'so', 'si', 'dle', 'dc1', 'dc2',
  'dc3', 'dc4', 'nak', 'syn', 'etb', 'can', 'em', 'sub', 'esc', 'fs', 'gs', 'rs', 'us', 'sp'];
const ANCHO_OD = { o: { 1: 3, 2: 6, 4: 11, 8: 22 }, u: { 1: 3, 2: 5, 4: 10, 8: 20 }, d: { 1: 4, 2: 6, 4: 11, 8: 20 }, x: { 1: 2, 2: 4, 4: 8, 8: 16 },
  a: { 1: 3 }, c: { 1: 3 }, f: { 4: 15, 8: 24, 16: 29 } };
// el número más corto que vuelve a dar el mismo valor (ftoastr de gnulib: %.*g con la menor precisión)
function cortoG(x, f32) {
  if (Number.isNaN(x)) return x < 0 || Object.is(x, -NaN) ? '-nan' : 'nan';
  if (!Number.isFinite(x)) return x < 0 ? '-inf' : 'inf';
  for (let p = 1; p <= 17; p++) {
    const s = x.toPrecision(p);
    const v = Number(s);
    if (f32 ? Math.fround(v) === x : v === x) return formatoG(x, p);
  }
  return formatoG(x, 17);
}
// %.{p}g de C
function formatoG(x, p) {
  if (x === 0) return Object.is(x, -0) ? '-0' : '0';
  const e = Math.floor(Math.log10(Math.abs(x)));
  let s = x.toExponential(p - 1);
  let [m, ex] = s.split('e');
  let exp = Number(ex);
  void e;
  if (exp < -4 || exp >= p) {
    if (m.includes('.')) m = m.replace(/\.?0+$/, '');
    return `${m}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  }
  s = x.toFixed(Math.max(0, p - 1 - exp));
  if (s.includes('.')) s = s.replace(/\.?0+$/, '');
  return s;
}
// tipos de -t: [{k, n, z}]
function tiposOd(s) {
  const r = [];
  let i = 0;
  while (i < s.length) {
    const k = s[i++];
    let n;
    if (k === 'a' || k === 'c') n = 1;
    else if ('doux'.includes(k)) {
      const m = /^(\d+|[CSIL])/.exec(s.slice(i));
      if (m) { i += m[0].length; n = { C: 1, S: 2, I: 4, L: 8 }[m[0]] ?? Number(m[0]); } else n = 4;
      if (![1, 2, 4, 8].includes(n)) falla(`invalid type string ${citar(s)};\nthis system doesn't provide a ${n}-byte integral type`);
    } else if (k === 'f') {
      const m = /^(\d+|[FDL])/.exec(s.slice(i));
      if (m) { i += m[0].length; n = { F: 4, D: 8, L: 16 }[m[0]] ?? Number(m[0]); } else n = 8;
      if (![4, 8, 16].includes(n)) falla(`invalid type string ${citar(s)};\nthis system doesn't provide a ${n}-byte floating point type`);
    } else falla(`invalid type string ${citar(s)}`);
    let z = false;
    if (s[i] === 'z') { z = true; i++; }
    r.push({ k, n, z });
  }
  return r;
}
function* od(u, args) {
  const tipos = [];
  let radix = 'o', salto = 0, limite = null, ancho = null, dup = false, cadenas = null, grande = false, tradicional = false;
  const ops = [];
  const LETRAS = { a: 'a', b: 'o1', c: 'c', d: 'u2', f: 'fF', h: 'x2', i: 'dI', l: 'dL', o: 'o2', s: 'd2', x: 'x2', B: 'o2', D: 'u4', e: 'fD', F: 'fD', H: 'x4', I: 'dL', L: 'dL', O: 'o4', X: 'x4' };
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { ops.push(...args.slice(k + 1)); break; }
    if (a === '-' || a[0] !== '-') { ops.push(a); continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('='), nom = i < 0 ? a.slice(2) : a.slice(2, i), val = i < 0 ? null : a.slice(i + 1);
      const sig = () => { if (val !== null) return val; if (k + 1 >= args.length) falla(`option '--${nom}' requires an argument`); return args[++k]; };
      if (nom === 'address-radix') radix = sig();
      else if (nom === 'skip-bytes') salto = numero(sig(), 'skip-bytes');
      else if (nom === 'read-bytes') limite = numero(sig(), 'read-bytes');
      else if (nom === 'format') tipos.push(...tiposOd(sig()));
      else if (nom === 'output-duplicates') dup = true;
      else if (nom === 'width') ancho = val === null ? 32 : numero(val, 'width');
      else if (nom === 'strings') cadenas = val === null ? 3 : numero(val, 'strings');
      else if (nom === 'endian') { const v = sig(); if (v !== 'big' && v !== 'little') falla(`invalid argument ${citar(v)} for '--endian'`); grande = v === 'big'; }
      else if (nom === 'traditional') tradicional = true;
      else falla(`unrecognized option '${a}'`);
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if ('AjNt'.includes(c)) {
        let v = a.slice(j + 1);
        if (!v) { if (k + 1 >= args.length) falla(`option requires an argument -- '${c}'`); v = args[++k]; }
        if (c === 'A') radix = v; else if (c === 'j') salto = numero(v, 'skip-bytes'); else if (c === 'N') limite = numero(v, 'read-bytes'); else tipos.push(...tiposOd(v));
        break;
      }
      if (c === 'w') { const v = a.slice(j + 1); ancho = v ? numero(v, 'width') : 32; break; }
      if (c === 'S') { let v = a.slice(j + 1); if (!v) { if (k + 1 >= args.length) falla("option requires an argument -- 'S'"); v = args[++k]; } cadenas = numero(v, 'strings'); break; }
      if (c === 'v') { dup = true; continue; }
      if (LETRAS[c]) { tipos.push(...tiposOd(LETRAS[c])); continue; }
      falla(`invalid option -- '${c}'`);
    }
  }
  if (!'doxn'.includes(radix) || radix.length !== 1) falla(`invalid output address radix '${radix}'; it must be one character from [doxn]`);
  // od FICHERO +DESPLAZAMIENTO (la sintaxis de siempre)
  const viejo = (s) => {
    const m = /^\+?(0[xX][0-9a-fA-F]+|\d+)(\.)?(b)?$/.exec(s);
    if (!m) return null;
    let n = /^0[xX]/.test(m[1]) ? parseInt(m[1], 16) : m[2] ? Number(m[1]) : parseInt(m[1], 8);
    if (Number.isNaN(n)) return null;
    if (m[3]) n *= 512;
    return n;
  };
  let etiqueta = null;
  if (ops.length === 1 && ops[0][0] === '+' && viejo(ops[0]) !== null) { salto = viejo(ops[0]); ops.length = 0; }
  else if (ops.length === 2 && (tradicional || ops[1][0] === '+' || /^\d/.test(ops[1]))) {
    if (viejo(ops[0]) !== null && viejo(ops[1]) !== null && (ops[0][0] === '+' || tradicional)) { salto = viejo(ops[0]); etiqueta = viejo(ops[1]); ops.length = 0; }
    else if (viejo(ops[1]) !== null) { salto = viejo(ops[1]); ops.length = 1; }
  } else if (ops.length === 3 && tradicional && viejo(ops[1]) !== null && viejo(ops[2]) !== null) { salto = viejo(ops[1]); etiqueta = viejo(ops[2]); ops.length = 1; }
  void etiqueta;
  // los datos (todos los ficheros juntos)
  const partes = [];
  let st = 0;
  for (const f of ops.length ? ops : ['-']) {
    const b = yield* leerTodo(u, f, (x, m) => `od: ${citar(x)}: ${m}\n`);
    if (b === null) { st = 1; continue; }
    partes.push(b);
  }
  const todo = juntar(partes);
  if (salto > todo.length) { u.err('od: cannot skip past end of combined input\n'); return u.st(1); }
  let datos = todo.subarray(salto);
  if (limite !== null) datos = datos.subarray(0, limite);
  const dir = (n) => (radix === 'n' ? '' : radix === 'd' ? String(n).padStart(7, '0') : radix === 'x' ? n.toString(16).padStart(6, '0') : n.toString(8).padStart(7, '0'));
  let salida = '';
  if (cadenas !== null) {
    // -S: cadenas de al menos N caracteres imprimibles acabadas en NUL
    let i = 0;
    while (i < datos.length) {
      let j = i;
      while (j < datos.length && ((datos[j] >= 32 && datos[j] < 127) || (datos[j] >= 8 && datos[j] <= 13 && datos[j] !== 11 && false))) j++;
      if (j < datos.length && datos[j] === 0 && j - i >= cadenas) {
        let s = '';
        for (let k = i; k < j; k++) s += String.fromCharCode(datos[k]);
        salida += (radix === 'n' ? '' : dir(salto + i) + ' ') + s + '\n';
      }
      i = j + 1;
    }
    u.out(salida);
    return u.st(st);
  }
  if (!tipos.length) tipos.push({ k: 'o', n: 2, z: false });
  const mcm = tipos.reduce((a, t) => { const g = (x, y) => (y ? g(y, x % y) : x); return (a * t.n) / g(a, t.n); }, 1);
  let W = ancho ?? Math.max(16, mcm);
  if (W % mcm) W = mcm * Math.max(1, Math.round(W / mcm));
  // anchos y relleno como od.c: width_per_block y pad_width
  let wpb = 0;
  for (const t of tipos) wpb = Math.max(wpb, (ANCHO_OD[t.k][t.n] + 1) * (W / t.n));
  for (const t of tipos) { t.fw = ANCHO_OD[t.k][t.n]; t.campos = W / t.n; t.pad = wpb - t.fw * t.campos; }
  const vista = new DataView(new ArrayBuffer(16));
  const valor = (t, b, i) => {
    if (t.k === 'c') {
      const c = b[i];
      const e = { 0: '\\0', 7: '\\a', 8: '\\b', 9: '\\t', 10: '\\n', 11: '\\v', 12: '\\f', 13: '\\r' }[c];
      return e ?? (c >= 32 && c < 127 ? String.fromCharCode(c) : c.toString(8).padStart(3, '0'));
    }
    if (t.k === 'a') { const c = b[i] & 127; return c === 127 ? 'del' : c <= 32 ? NOMBRES[c] : String.fromCharCode(c); }
    for (let k = 0; k < t.n; k++) vista.setUint8(k, b[i + k] ?? 0);
    const le = !grande;
    if (t.k === 'f') {
      if (t.n === 4) return cortoG(vista.getFloat32(0, le), true);
      if (t.n === 8) return cortoG(vista.getFloat64(0, le), false);
      // long double de x86 (80 bits): a double
      const lo = le ? vista.getBigUint64(0, true) : vista.getBigUint64(8, false);
      const ex = le ? vista.getUint16(8, true) : vista.getUint16(6, false);
      const s = ex & 0x8000 ? -1 : 1, e = ex & 0x7fff;
      if (e === 0x7fff) return (lo << 1n) & 0xffffffffffffffffn ? (s < 0 ? '-nan' : 'nan') : s < 0 ? '-inf' : 'inf';
      return cortoG(s * Number(lo) * 2 ** (e - 16383 - 63), false);
    }
    let v = t.n === 1 ? BigInt(vista.getUint8(0)) : t.n === 2 ? BigInt(vista.getUint16(0, le)) : t.n === 4 ? BigInt(vista.getUint32(0, le)) : vista.getBigUint64(0, le);
    if (t.k === 'd' && v >= 1n << BigInt(8 * t.n - 1)) v -= 1n << BigInt(8 * t.n);
    return t.k === 'o' ? v.toString(8).padStart(t.fw, '0') : t.k === 'x' ? v.toString(16).padStart(t.fw, '0') : v.toString();
  };
  let antes = null, repetido = false;
  for (let p = 0; p < datos.length; p += W) {
    const fila = datos.subarray(p, p + W);
    if (!dup && fila.length === W && antes && antes.length === W && antes.every((x, i) => x === fila[i])) {
      if (!repetido) { salida += '*\n'; repetido = true; }
      continue;
    }
    antes = fila; repetido = false;
    const relleno = new Uint8Array(W); relleno.set(fila);
    tipos.forEach((t, ti) => {
      let l = ti === 0 ? dir(salto + p) : ' '.repeat(dir(0).length);
      const blancos = Math.floor((W - fila.length) / t.n);
      let resto = t.pad;
      for (let i = t.campos; i > blancos; i--) {
        const sig = Math.floor((t.pad * (i - 1)) / t.campos);
        const x = valor(t, relleno, (t.campos - i) * t.n);
        l += x.padStart(resto - sig + t.fw);
        resto = sig;
      }
      if (t.z) {
        l += ' '.repeat(blancos * t.fw + Math.floor((t.pad * blancos) / t.campos)) + '  >';
        for (const c of fila) l += c >= 32 && c < 127 ? String.fromCharCode(c) : '.';
        l += '<';
      }
      salida += l + '\n';
    });
  }
  if (radix !== 'n') salida += dir(salto + datos.length) + '\n';
  u.out(salida);
  return u.st(st);
}
BYTES.od = od;

// ---------------------------------------------------------------- hexdump, hd
// printf de C para un valor (los de hexdump): flags, ancho, precisión y conversión
function printfC(espec, v) {
  const m = /^%([-+ #0]*)(\d*)(?:\.(\d*))?([diouxXeEfgGcs])$/.exec(espec);
  if (!m) return espec;
  const [, fl, an, pr, cv] = m;
  const izq = fl.includes('-'), cero = fl.includes('0') && !izq, mas = fl.includes('+'), esp = fl.includes(' '), alt = fl.includes('#');
  const ancho = an ? Number(an) : 0;
  let s, signo = '';
  if ('diouxX'.includes(cv)) {
    let n = BigInt(v);
    if ((cv === 'd' || cv === 'i') && n < 0n) { signo = '-'; n = -n; } else if (cv === 'd' || cv === 'i') signo = mas ? '+' : esp ? ' ' : '';
    s = cv === 'o' ? n.toString(8) : cv === 'x' ? n.toString(16) : cv === 'X' ? n.toString(16).toUpperCase() : n.toString();
    if (pr !== undefined) { const p = Number(pr || 0); if (p === 0 && n === 0n) s = ''; s = s.padStart(p, '0'); }
    if (alt && cv === 'o' && s[0] !== '0') s = '0' + s;
    if (alt && (cv === 'x' || cv === 'X') && n !== 0n) signo += cv === 'x' ? '0x' : '0X';
    if (cero && pr === undefined) s = s.padStart(ancho - signo.length, '0');
  } else if ('eEfgG'.includes(cv)) {
    const p = pr === undefined ? 6 : Number(pr || 0);
    const x = Number(v);
    if (x < 0 || Object.is(x, -0)) signo = '-'; else signo = mas ? '+' : esp ? ' ' : '';
    const a = Math.abs(x);
    if (cv === 'f') s = a.toFixed(p);
    else if (cv === 'e' || cv === 'E') { s = a.toExponential(p).replace(/e([+-])(\d)$/, 'e$10$2'); if (cv === 'E') s = s.toUpperCase(); }
    else { s = formatoG(a, p || 1); if (alt === false && false) s = ''; if (cv === 'G') s = s.toUpperCase(); }
    if (cero) s = s.padStart(ancho - signo.length, '0');
  } else if (cv === 'c') s = typeof v === 'string' ? v : String.fromCharCode(v);
  else { s = String(v); if (pr !== undefined) s = s.slice(0, Number(pr || 0)); }
  s = signo + s;
  return izq ? s.padEnd(ancho) : s.padStart(ancho);
}
// Las cadenas de formato de hexdump: [{unidades: [{reps, bcnt, explicito, prs: [{texto, conv, ...}]}]}]
function formatoHex(f) {
  const unidades = [];
  let i = 0;
  const esc = (t) => t.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', 0: '\0', '\\': '\\', '"': '"' }[c] ?? '\\' + c));
  while (i < f.length) {
    while (i < f.length && /\s/.test(f[i])) i++;
    if (i >= f.length) break;
    let reps = 1, bcnt = 0, explicito = false;
    if (/\d/.test(f[i])) { let j = i; while (/\d/.test(f[j])) j++; reps = Number(f.slice(i, j)); explicito = true; i = j; while (/\s/.test(f[i])) i++; }
    if (f[i] === '/') { i++; while (/\s/.test(f[i])) i++; let j = i; while (/\d/.test(f[j])) j++; if (j === i) falla(`bad byte count for conversion character ${f[i] ?? ''}`); bcnt = Number(f.slice(i, j)); i = j; while (/\s/.test(f[i])) i++; }
    if (f[i] !== '"') falla(`bad format {${f}}`);
    let j = i + 1;
    while (j < f.length && f[j] !== '"') { if (f[j] === '\\') j++; j++; }
    if (j >= f.length) falla(`bad format {${f}}`);
    const txt = esc(f.slice(i + 1, j));
    i = j + 1;
    // los trozos: texto + conversión
    const prs = [];
    let k = 0;
    while (k < txt.length) {
      let p = txt.indexOf('%', k);
      while (p >= 0 && txt[p + 1] === '%') p = txt.indexOf('%', p + 2);
      if (p < 0) { prs.push({ tipo: 'texto', fmt: txt.slice(k).replace(/%%/g, '%') }); break; }
      const m = /^%([-+ #0]*)(\d*)(?:\.(\d*))?(_[aA][dox]|_[cpu]|[diouxXeEfgGcs])/.exec(txt.slice(p));
      if (!m) falla(`bad conversion character %${txt[p + 1] ?? ''}`);
      const pre = txt.slice(k, p).replace(/%%/g, '%');
      const cv = m[4];
      let n;
      if (cv[0] === '_') n = cv[1] === 'a' || cv[1] === 'A' ? 0 : 1;
      else if ('diouxX'.includes(cv)) n = bcnt || 4;
      else if ('eEfgG'.includes(cv)) n = bcnt || 8;
      else if (cv === 'c') n = 1;
      else { n = bcnt || (m[3] ? Number(m[3]) : 0); if (!n) falla('%s requires a precision or a byte count'); }
      if ('diouxX'.includes(cv) && ![1, 2, 4, 8].includes(n)) falla(`bad byte count for conversion character ${cv}`);
      if ('eEfgG'.includes(cv) && ![4, 8].includes(n)) falla(`bad byte count for conversion character ${cv}`);
      prs.push({ tipo: cv[0] === '_' ? cv.slice(0, 2) : cv, base: cv[0] === '_' && cv.length > 2 ? cv[2] : null, pre, flags: m[1], ancho: m[2], prec: m[3], n });
      k = p + m[0].length;
    }
    const bytes1 = bcnt || prs.reduce((a, p) => a + (p.n ?? 0), 0);
    unidades.push({ reps, bcnt: bytes1, explicito, prs });
  }
  return unidades;
}
function* hexdump(u, args, canonico) {
  const formatos = [];
  let n = null, s = 0, v = false;
  const ops = [];
  const add = (f) => formatos.push(formatoHex(f));
  // -C: tres formatos (cada uno empieza en el mismo bloque de 16 bytes)
  const C = ['"%08.8_Ax\n"', '"%08.8_ax  " 8/1 "%02x " "  " 8/1 "%02x " ', '"  |" 16/1 "%_p" "|\\n"'];
  if (canonico) C.forEach(add);
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { ops.push(...args.slice(k + 1)); break; }
    if (a === '-' || a[0] !== '-') { ops.push(a); continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('='), nom = i < 0 ? a.slice(2) : a.slice(2, i);
      const sig = () => (i >= 0 ? a.slice(i + 1) : args[++k]);
      if (nom === 'one-byte-octal') a2('b'); else if (nom === 'one-byte-hex') a2('X'); else if (nom === 'one-byte-char') a2('c'); else if (nom === 'canonical') a2('C');
      else if (nom === 'two-bytes-decimal') a2('d'); else if (nom === 'two-bytes-octal') a2('o'); else if (nom === 'two-bytes-hex') a2('x');
      else if (nom === 'format') add(sig()); else if (nom === 'length') n = numero(sig(), 'length'); else if (nom === 'skip') s = numero(sig(), 'skip');
      else if (nom === 'no-squeezing') v = true; else if (nom === 'color') { /* sin color */ }
      else falla(`unrecognized option '${a}'`);
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if ('efns'.includes(c)) {
        let val = a.slice(j + 1);
        if (!val) { if (k + 1 >= args.length) falla(`option requires an argument -- '${c}'`); val = args[++k]; }
        if (c === 'e') add(val);
        else if (c === 'f') { const t = yield* texto(u, val); if (t === null) return u.st(1); for (const l of lineasDe(t)) if (l.trim() && !l.trim().startsWith('#')) add(l); }
        else if (c === 'n') n = numero(val, 'length'); else s = numero(val, 'skip');
        break;
      }
      if ('bcCdoxX'.includes(c)) { a2(c); continue; }
      if (c === 'v') { v = true; continue; }
      if (c === 'L') continue;
      falla(`invalid option -- '${c}'`);
    }
  }
  function a2(c) {
    const F = { b: '16/1 "%03o "', c: '16/1 "%3_c "', d: '8/2 "  %05u "', o: '8/2 " %06o "', x: '8/2 "   %04x "', X: '16/1 "%02x "' };
    if (c === 'C') { C.forEach(add); return; }
    add('"%07.7_Ax\n"');
    add(`"%07.7_ax " ${F[c]} "\\n"`);
  }
  if (!formatos.length) { add('"%07.7_Ax\n"'); add('"%07.7_ax " 8/2 "%04x " "\\n"'); }
  // los datos
  const partes = [];
  let st = 0, algunoBien = false;
  for (const f of ops.length ? ops : ['-']) {
    const b = yield* leerTodo(u, f, (x, m) => `hexdump: ${x}: ${m}\n`);
    if (b === null) { st = 1; continue; }
    algunoBien = true;
    partes.push(b);
  }
  if (!algunoBien && ops.length) { u.err('hexdump: all input file arguments failed\n'); return u.st(1); }
  let datos = juntar(partes);
  datos = datos.subarray(Math.min(s, datos.length));
  if (n !== null) datos = datos.subarray(0, n);
  // el tamaño del bloque y las repeticiones (rewrite() de hexdump)
  let bloque = 0;
  for (const fs of formatos) { fs.bcnt = fs.reduce((a, x) => a + x.reps * x.bcnt, 0); bloque = Math.max(bloque, fs.bcnt); }
  let finU = null;
  for (const fs of formatos) {
    const ult = fs[fs.length - 1];
    if (ult && !ult.explicito && ult.bcnt && fs.bcnt < bloque) ult.reps += Math.floor((bloque - fs.bcnt) / ult.bcnt);
    for (const fu of fs) {
      if (fu.prs.some((p) => p.tipo === '_A')) { fu.ignorar = true; finU = fu; }
      if (fu.reps > 1 && fu.prs.length) {
        const pr = fu.prs[fu.prs.length - 1];
        const t = pr.tipo === 'texto' ? pr.fmt : null;
        if (t && /\s$/.test(t)) pr.sinEspacio = true;
      }
    }
  }
  if (!bloque) { return u.st(st); }
  const fmtVal = (pr, b, p, dir, finD) => {
    const espec = (cv) => `%${pr.flags}${pr.ancho}${pr.prec !== undefined ? '.' + pr.prec : ''}${cv}`;
    if (pr.tipo === '_a' || pr.tipo === '_A') return pr.pre + printfC(espec(pr.base === 'd' ? 'd' : pr.base), dir);
    if (finD !== null && p >= finD) {   // pasado el final: espacios del mismo ancho (bpad)
      return pr.pre + printfC(`%${pr.flags.includes('-') ? '-' : ''}${pr.ancho}${pr.prec !== undefined ? '.' + pr.prec : ''}s`, '');
    }
    const c = b[p];
    if (pr.tipo === '_p') return pr.pre + printfC(espec('c'), c >= 32 && c < 127 ? String.fromCharCode(c) : '.');
    if (pr.tipo === '_c') {
      const e = { 0: '\\0', 8: '\\b', 12: '\\f', 10: '\\n', 13: '\\r', 9: '\\t', 11: '\\v' }[c];
      const t = e ?? (c >= 32 && c < 127 ? String.fromCharCode(c) : c.toString(8).padStart(3, '0'));
      return pr.pre + printfC(espec('s'), t);
    }
    if (pr.tipo === '_u') {
      const t = c <= 32 ? NOMBRES[c] : c === 127 ? 'del' : c < 127 ? String.fromCharCode(c) : c.toString(16).padStart(2, '0');
      return pr.pre + printfC(espec('s'), t);
    }
    const dv = new DataView(b.buffer, b.byteOffset + p, pr.n);
    if (pr.tipo === 'c') return pr.pre + printfC(espec('c'), String.fromCharCode(c));
    if (pr.tipo === 's') { let t = ''; for (let k = 0; k < pr.n && b[p + k]; k++) t += String.fromCharCode(b[p + k]); return pr.pre + printfC(espec('s'), t); }
    if ('eEfgG'.includes(pr.tipo)) return pr.pre + printfC(espec(pr.tipo), pr.n === 4 ? dv.getFloat32(0, true) : dv.getFloat64(0, true));
    const sig = pr.tipo === 'd' || pr.tipo === 'i';
    let x = pr.n === 1 ? (sig ? dv.getInt8(0) : dv.getUint8(0)) : pr.n === 2 ? (sig ? dv.getInt16(0, true) : dv.getUint16(0, true))
      : pr.n === 4 ? (sig ? dv.getInt32(0, true) : dv.getUint32(0, true)) : sig ? dv.getBigInt64(0, true) : dv.getBigUint64(0, true);
    return pr.pre + printfC(espec(pr.tipo), x);
  };
  let salida = '', antes = null, repetido = false, finD = null;
  for (let off = 0; off < datos.length; off += bloque) {
    const fila = datos.subarray(off, off + bloque);
    if (!v && fila.length === bloque && antes && antes.every((x, i) => x === fila[i])) {
      if (!repetido) { salida += '*\n'; repetido = true; }
      continue;
    }
    antes = fila; repetido = false;
    const b = new Uint8Array(bloque + 8); b.set(fila);
    if (fila.length < bloque) finD = fila.length;
    for (const fs of formatos) {
      let p = 0;
      for (const fu of fs) {
        if (fu.ignorar) break;
        for (let cnt = fu.reps; cnt > 0; cnt--) {
          for (const pr of fu.prs) {
            if (pr.tipo === 'texto') { salida += cnt === 1 && pr.sinEspacio ? pr.fmt.slice(0, -1) : pr.fmt; continue; }
            salida += fmtVal(pr, b, p, s + off + p, finD);
            if (fu.bcnt && fu.prs.filter((x) => x.tipo !== 'texto').length === 1 && fu.explicito === false && false) { /* */ }
            p += pr.n;
          }
        }
      }
    }
  }
  if (finU && datos.length) {
    for (const pr of finU.prs) salida += pr.tipo === 'texto' ? pr.fmt : pr.tipo === '_A' ? pr.pre + printfC(`%${pr.flags}${pr.ancho}${pr.prec !== undefined ? '.' + pr.prec : ''}${pr.base === 'd' ? 'd' : pr.base}`, s + datos.length) : '';
  }
  u.out(salida);
  return u.st(st);
}
BYTES.hexdump = (u, a) => hexdump(u, a, false);
BYTES.hd = (u, a) => hexdump(u, a, true);

// ---------------------------------------------------------------- xxd
function* xxd(u, args) {
  let cols = null, grupo = null, modo = 'normal', len = null, seek = 0, seekRel = false, rev = false, mayus = false, capital = false, auto = false;
  let nombreVar = null, despl = 0, decimal = false;
  const ops = [];
  const val = (a, k, pref) => { const v = a.length > pref.length ? a.slice(pref.length) : args[++k[0]]; if (v === undefined) falla(`option requires an argument -- '${pref.replace(/^-+/, '')}'`); return v; };
  for (let i = 0; i < args.length; i++) {
    const a = args[i], k = [i];
    if (a === '--') { ops.push(...args.slice(i + 1)); break; }
    if (a === '-' || a[0] !== '-') { ops.push(a); continue; }
    const b2 = a.replace(/^--?/, '-');
    const es = (corta, larga) => b2 === corta || (larga && b2.length >= 3 && larga.startsWith(b2) && b2 !== '-');
    if (es('-a', '-autoskip')) auto = true;
    else if (es('-b', '-bits')) modo = 'bits';
    else if (es('-C', '-capitalize')) capital = true;
    else if (es('-d')) decimal = true;
    else if (es('-e')) modo = 'le';
    else if (es('-E', '-EBCDIC')) { /* EBCDIC: se ignora */ }
    else if (es('-i', '-include')) modo = 'incluir';
    else if (es('-p', '-postscript') || es('-ps') || es('-plain')) modo = 'plano';
    else if (es('-r', '-revert')) rev = true;
    else if (es('-u', '-uppercase')) mayus = true;
    else if (es('-v', '-version')) { u.out('xxd 2024-01-01 by Juergen Weigert et al.\n'); return u.st(0); }
    else if (/^-c/.test(b2) && (b2 === '-c' || /^-c\d/.test(b2) || '-cols'.startsWith(b2))) { cols = numero(b2 === '-c' || '-cols'.startsWith(b2) ? val('', k, '') : b2.slice(2), 'cols'); i = k[0]; }
    else if (/^-g/.test(b2)) { grupo = numero(/^-g\d/.test(b2) ? b2.slice(2) : val('', k, ''), 'groupsize'); i = k[0]; }
    else if (/^-l/.test(b2)) { len = numero(/^-l\d/.test(b2) ? b2.slice(2) : val('', k, ''), 'len'); i = k[0]; }
    else if (/^-n/.test(b2)) { nombreVar = b2.length > 2 && !'-name'.startsWith(b2) ? b2.slice(2) : val('', k, ''); i = k[0]; }
    else if (/^-o/.test(b2)) { const t = /^-o[-+\d]/.test(b2) ? b2.slice(2) : val('', k, ''); i = k[0]; despl = (t[0] === '-' ? -1 : 1) * numero(t.replace(/^[-+]/, ''), 'offset'); }
    else if (/^-s/.test(b2)) { let t = /^-s[-+\d]/.test(b2) ? b2.slice(2) : val('', k, ''); i = k[0]; seekRel = t[0] === '+'; const neg = t.replace(/^\+/, '')[0] === '-'; t = t.replace(/^\+?-?/, ''); seek = (neg ? -1 : 1) * numero(t, 'seek'); }
    else if (/^-R/.test(b2)) { if (b2 === '-R') { i++; } }
    else { u.err(`xxd: invalid option -- ${a}\n`); return u.st(1); }
  }
  if (ops.length > 2) { u.err('Usage:\n       xxd [options] [infile [outfile]]\n'); return u.st(1); }
  const [fin = '-', fout = null] = ops;
  const datos0 = yield* leerTodo(u, fin, (x, m) => `xxd: ${x}: ${m}\n`);
  if (datos0 === null) return u.st(2);
  let salidaB = null;   // -r: bytes
  let s = '';
  if (rev) {
    const t = latin1(datos0);
    const out = [];
    let pos = 0;
    const put = (p, b) => { while (out.length < p) out.push(0); out[p] = b; };
    if (modo === 'plano') {
      let h = -1;
      for (const c of t) {
        const v = parseInt(c, 16);
        if (Number.isNaN(v)) continue;
        if (h < 0) h = v; else { put(pos++, h * 16 + v); h = -1; }
      }
    } else {
      for (const l of t.split('\n')) {
        const m = /^\s*([0-9a-fA-F]+):/.exec(l);
        if (!m) continue;
        pos = parseInt(m[1], 16) + seek - despl;
        let i = m[0].length, h = -1, esp = 0;
        for (; i < l.length; i++) {
          const c = l[i];
          if (c === ' ') { if (h >= 0) break; if (++esp >= 2 && i > m[0].length + 1) break; continue; }
          const v = parseInt(c, 16);
          if (Number.isNaN(v) || !/[0-9a-fA-F]/.test(c)) break;
          esp = 0;
          if (h < 0) h = v; else { put(pos++, h * 16 + v); h = -1; }
        }
      }
    }
    salidaB = Uint8Array.from(out);
  } else {
    let ini = seek < 0 ? Math.max(0, datos0.length + seek) : seek;
    if (seekRel && fin === '-') ini = seek;
    let d = datos0.subarray(Math.min(ini, datos0.length));
    if (len !== null) d = d.subarray(0, len);
    const H = mayus ? '0123456789ABCDEF' : '0123456789abcdef';
    const hx = (x) => H[x >> 4] + H[x & 15];
    if (modo === 'plano') {
      const c = cols ?? 30;
      let l = '';
      for (let i = 0; i < d.length; i++) { l += hx(d[i]); if (c > 0 && (i + 1) % c === 0) { s += l + '\n'; l = ''; } }
      if (l) s += l + '\n';
    } else if (modo === 'incluir') {
      const c = cols ?? 12;
      let nom = nombreVar ?? (fin === '-' ? null : fin.replace(/[^A-Za-z0-9]/g, '_').replace(/^(\d)/, '__$1'));
      if (nom && capital) nom = nom.toUpperCase();
      if (nom) s += `unsigned char ${nom}[] = {\n`;
      const xs = Array.from(d, (x) => '0x' + hx(x));
      for (let i = 0; i < xs.length; i += c) s += '  ' + xs.slice(i, i + c).join(', ') + (i + c < xs.length ? ',' : '') + '\n';
      if (nom) s += `};\nunsigned int ${nom}_${capital ? 'LEN' : 'len'} = ${d.length};\n`;
    } else {
      const bits = modo === 'bits';
      const c = cols ?? (bits ? 6 : 16);
      let g = grupo ?? (bits ? 1 : modo === 'le' ? 4 : 2);
      if (g <= 0 || g > c) g = c;
      const porByte = bits ? 8 : 2;
      const grplen = g * porByte + 1;
      const colAscii = 12 + Math.floor((grplen * c - 1) / g) - (bits ? 0 : 0);
      // -a: las líneas de ceros seguidas, con «*» (xxdline() de xxd: la primera se ve; si solo se calla una,
      // sale ella en vez de «*»; la última siempre se ve)
      let visto = 0, guardada = '', ultima = '';
      const sacar = (l, nz) => {
        if (!nz && visto === 1) guardada = l;
        if (nz || !visto++) {
          if (nz) {
            if (nz < 0) visto--;
            if (visto === 2) s += guardada;
            if (visto > 2) s += '*\n';
          }
          if (nz >= 0 || visto > 0) s += l;
          if (nz) visto = 0;
        }
      };
      for (let off = 0; off < d.length; off += c) {
        const fila = d.subarray(off, off + c);
        const dirV = off + ini + despl;
        const linea = new Array(colAscii + c).fill(' ');
        const dirS = (decimal ? String(dirV).padStart(8, '0') : dirV.toString(16).padStart(8, '0')) + ':';
        for (let i = 0; i < dirS.length; i++) linea[i] = dirS[i];
        for (let p = 0; p < fila.length; p++) {
          const q = modo === 'le' ? (Math.floor(p / g) * g) + (g - 1 - (p % g)) : p;
          const x = fila[p];
          const t = bits ? x.toString(2).padStart(8, '0') : hx(x);
          const col = 10 + Math.floor((grplen * q) / g) + (bits ? 0 : 0);
          const colB = bits ? 10 + Math.floor(q / g) * grplen + (q % g) * 8 : col;
          for (let k = 0; k < t.length; k++) linea[colB + k] = t[k];
          linea[colAscii + p] = x >= 32 && x < 127 ? String.fromCharCode(x) : '.';
        }
        ultima = linea.slice(0, colAscii + fila.length).join('') + '\n';
        sacar(ultima, fila.length < c || !auto || fila.some((x) => x !== 0) ? 1 : 0);
      }
      if (auto && d.length % c === 0) sacar(ultima, -1);
    }
  }
  const salida = salidaB ? aTexto(salidaB) : s;
  if (fout && fout !== '-') {
    const r = u.ruta(fout);
    if (!padreExiste(u, r)) { u.err(`xxd: ${fout}: No such file or directory\n`); return u.st(3); }
    yield* u.escribir(r, salida, false);
  } else u.out(salida);
  return u.st(0);
}
BYTES.xxd = xxd;

// ---------------------------------------------------------------- gzip, gunzip, zcat (lo que no hace la GPU)
// La GPU sabe zcat (y gunzip -c, gzip -dc) y gzip -c de nivel 6; aquí: gzip y gunzip de ficheros en su
// sitio, -k -f -l -t -v -q -r -S -N -n, niveles 1…9 (deflate de GNU en comprimir.js). Lo pesado se le pide
// a la GPU cuando puede: descomprimir (zcat < f > g) y comprimir con nivel 6 (gzip -c f > f.gz)
const SUF_GZ = ['.gz', '-gz', '.z', '-z', '_z', '.Z'];
// lo que mide la cabecera de un .gz (con el nombre, el comentario y lo extra)
function largoCabGz(b) {
  let p = 10;
  if (b[3] & 4) p += 2 + (b[10] | (b[11] << 8));
  if (b[3] & 8) p = b.indexOf(0, p) + 1;
  if (b[3] & 16) p = b.indexOf(0, p) + 1;
  if (b[3] & 2) p += 2;
  return p;
}
function opcionesGzip(u, args, nombre) {
  const o = { nivel: 6, S: '.gz' };
  const ops = [];
  const LARGAS = { stdout: 'c', 'to-stdout': 'c', decompress: 'd', uncompress: 'd', force: 'f', help: 'h', keep: 'k', list: 'l', license: 'L', 'no-name': 'n', name: 'N',
    quiet: 'q', recursive: 'r', suffix: 'S', test: 't', verbose: 'v', version: 'V', fast: '1', best: '9', rsyncable: '', synchronous: '', ascii: 'a' };
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { ops.push(...args.slice(k + 1)); break; }
    if (a === '-' || a[0] !== '-') { ops.push(a); continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('='), nom = i < 0 ? a.slice(2) : a.slice(2, i);
      const c = LARGAS[nom];
      if (c === undefined) { u.err(`${nombre}: unrecognized option '${a}'\nTry \`${nombre} --help' for more information.\n`); return null; }
      if (c === 'S') { o.S = i < 0 ? args[++k] : a.slice(i + 1); continue; }
      if (/\d/.test(c)) o.nivel = Number(c); else if (c) o[c] = true;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (/[1-9]/.test(c)) { o.nivel = Number(c); continue; }
      if (c === 'S') { o.S = a.slice(j + 1) || args[++k]; break; }
      if (!'acdfhklLnNqrtvV'.includes(c)) { u.err(`${nombre}: invalid option -- '${c}'\nTry \`${nombre} --help' for more information.\n`); return null; }
      o[c] = true;
    }
  }
  if (o.n) o.N = false;
  return { o, ops };
}
// el .gz de unos datos, con el nivel; el de nivel 6, de la GPU
function* comprimirGz(u, datos, { nivel, nombre, mtime }) {
  if (nivel === 6) {
    const r = yield { cmds: [{ argv: ['gzip', '-c', '-n'], redir: [] }], capturar: true, entrada: datos };
    const b = r?.out ?? VACIO;
    // la cabecera de GNU: nombre y fecha
    if (!nombre && !mtime) return b;
    const cab = [0x1f, 0x8b, 8, nombre ? 8 : 0, mtime & 255, (mtime >>> 8) & 255, (mtime >>> 16) & 255, (mtime >>> 24) & 255, b[8], 3];
    return juntar([Uint8Array.from(cab), nombre ? juntar([aBytes(nombre), Uint8Array.of(0)]) : VACIO, b.subarray(10)]);
  }
  return gzipGNU(datos, { nivel, nombre: nombre ? aBytes(nombre) : null, mtime });
}
const GZ_GPU_MAX = 1 << 20;   // comprimido: con más, descomprime el anfitrión (como shell.js)
function* gzipAnf(u, args, nombre) {
  const r0 = opcionesGzip(u, args, nombre);
  if (!r0) return u.st(1);
  const { o, ops } = r0;
  if (o.h) { u.out(`Usage: ${nombre} [OPTION]... [FILE]...\n`); return u.st(0); }
  if (o.V || o.L) { u.out('gzip 1.15\n'); return u.st(0); }
  const descomp = o.d || o.t || nombre !== 'gzip';
  const aSalida = o.c || nombre === 'zcat';
  let st = 0;
  const peor = (x) => { if (x === 1 || (x === 2 && st === 0)) st = x; };
  const msg = (t, x = 1) => { if (!o.q || x === 1) u.err(`gzip: ${t}\n`); peor(x); };
  // los ficheros (con -r, lo que hay dentro de los directorios)
  let fs = ops.length ? ops : ['-'];
  if (o.r) {
    const r = [];
    for (const f of fs) {
      const nd = nodo(u, f);
      if (nd?.t === 'd') { const raiz = u.ruta(f); for (const [k, x] of [...u.fs].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (x.t === 'f' && k.startsWith(raiz + '/')) r.push(f.replace(/\/$/, '') + k.slice(raiz.length)); }
      else r.push(f);
    }
    fs = r;
  }
  // -l: el listado
  if (o.l) {
    let tc = 0, tu = 0, cab = 0, primero = true, n = 0;
    for (const f of fs) {
      const b = yield* leerTodo(u, f, (x, m) => `gzip: ${x}: ${m}\n`);
      if (b === null) { peor(1); continue; }
      if (b.length < 18 || b[0] !== 0x1f || b[1] !== 0x8b) { msg(`${f}: not in gzip format`); continue; }
      const isize = (b[b.length - 4] | (b[b.length - 3] << 8) | (b[b.length - 2] << 16) | (b[b.length - 1] << 24)) >>> 0;
      cab = largoCabGz(b) + 8;
      if (primero) {
        if (o.v) u.out('method  crc     date  time  ');
        if (!o.q) u.out('         compressed        uncompressed  ratio uncompressed_name\n');
        primero = false;
      }
      const nombreSin = f === '-' ? 'stdout' : (() => { const x = SUF_GZ.find((s) => f.endsWith(s)); return x ? f.slice(0, -x.length) : f.endsWith('.tgz') ? f.slice(0, -4) + '.tar' : f; })();
      const ratio = isize ? (100 * (isize - (b.length - cab))) / isize : 0;
      if (o.v) {
        const crc = ((b[b.length - 8] | (b[b.length - 7] << 8) | (b[b.length - 6] << 16) | (b[b.length - 5] << 24)) >>> 0).toString(16).padStart(8, '0');
        const mt = (b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0;
        const fecha = fechaLocal((mt || Math.floor((nodo(u, f)?.mtime ?? Date.now()) / 1000)) * 1000);
        const MES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        u.out(`defla ${crc} ${MES[fecha.getUTCMonth()]} ${String(fecha.getUTCDate()).padStart(2)} ${String(fecha.getUTCHours()).padStart(2, '0')}:${String(fecha.getUTCMinutes()).padStart(2, '0')} `);
      }
      u.out(`${String(b.length).padStart(19)} ${String(isize).padStart(19)} ${ratio.toFixed(1).padStart(5)}% ${nombreSin}\n`);
      tc += b.length; tu += isize; n++;
    }
    if (n > 1 && !o.q) {
      const ratio = tu ? (100 * (tu - (tc - cab))) / tu : 0;
      if (o.v) u.out('                            ');
      u.out(`${String(tc).padStart(19)} ${String(tu).padStart(19)} ${ratio.toFixed(1).padStart(5)}% (totals)\n`);
    }
    return u.st(st);
  }
  for (const f of fs) {
    const nd = nodo(u, f);
    if (f !== '-') {
      if (!nd && descomp && !SUF_GZ.some((s) => f.endsWith(s)) && nodo(u, f + o.S)?.t === 'f') {
        // gunzip x busca x.gz
        yield* unoGz(u, f + o.S, o, descomp, aSalida, msg, peor);
        continue;
      }
      if (!nd) { msg(`${f}: No such file or directory`); continue; }
      if (nd.t === 'd') { msg(`${f} is a directory -- ignored`, 2); continue; }
    }
    yield* unoGz(u, f, o, descomp, aSalida, msg, peor);
  }
  return u.st(st);
}
function* unoGz(u, f, o, descomp, aSalida, msg, peor) {
  const desde = f === '-' ? null : u.ruta(f);
  const nd = desde ? u.fs.get(desde) : null;
  if (descomp) {
    // descomprimir: la GPU (zcat) cuando el fichero está en la GPU; si no, en JS. Los errores, como GNU
    // (con un salto de línea delante); si la GPU falla, JS dice por qué
    const nomE = f === '-' ? 'stdin' : f;
    const fallo = (x) => {
      if (x.error) { u.err(`\ngzip: ${nomE}: ${x.error}\n`); peor(1); }
      else if (x.aviso) { if (!o.q) u.err(`\ngzip: ${nomE}: ${x.aviso}\n`); peor(2); }
    };
    const esGz = (b) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;
    if (o.t) {
      if (desde && nd.t === 'f') {
        const r = yield { cmds: [{ argv: ['zcat'], redir: [{ op: '<', dest: desde }, { op: '>', dest: '/dev/null' }, { op: '2>', dest: '/dev/null' }] }], capturar: false };
        if (r?.status) { const x = gunzipBytes(yield* u.leerBytes(desde)); if (x.error || x.aviso) { fallo(x); return; } }
      } else {
        const x = gunzipBytes(desde ? VACIO : u.entradaBytes());
        if (x.error || x.aviso) { fallo(x); return; }
      }
      if (o.v) u.err(`${f === '-' ? 'stdin' : f}:\t OK\n`);
      return;
    }
    if (aSalida || !desde) {
      if (desde) {
        const b = yield* u.leerBytes(desde);
        if (o.f && !esGz(b)) { u.out(aTexto(b)); return; }   // -f: lo que no es gzip, tal cual
        // grande: aquí (la GPU descomprime cada fichero en un solo hilo; ver GZ_GPU_MAX en shell.js)
        if (b.length > GZ_GPU_MAX) { const x = gunzipBytes(b); u.out(aTexto(x.out)); fallo(x); return; }
        const r = yield { cmds: [{ argv: ['zcat'], redir: [{ op: '<', dest: desde }, { op: '2>', dest: '/dev/null' }] }], capturar: true };
        u.out(aTexto(r?.out ?? VACIO));
        if (r?.status) fallo(gunzipBytes(b));
      } else {
        const b = u.entradaBytes();
        if (o.f && !esGz(b)) { u.out(aTexto(b)); return; }
        const x = gunzipBytes(b);
        u.out(aTexto(x.out));
        fallo(x);
      }
      return;
    }
    // en su sitio: f.gz → f
    let destino = null;
    const suf = [o.S, ...SUF_GZ].find((s) => s && f.length > s.length && f.endsWith(s));
    if (suf) destino = f.slice(0, -suf.length);
    else if (/\.t[ag]z$/.test(f)) destino = f.slice(0, -4) + '.tar';
    if (!destino) { msg(`${f}: unknown suffix -- ignored`, 2); return; }
    let rutaD = u.ruta(destino);
    let mtime = nd.mtime;
    if (o.N) {
      const cab = yield* u.leerBytes(desde);
      if (cab[3] & 8) { let p = 10; if (cab[3] & 4) p += 2 + (cab[10] | (cab[11] << 8)); const z = cab.indexOf(0, p); if (z > p) { const nom = aTexto(cab.subarray(p, z)); rutaD = u.ruta((destino.includes('/') ? destino.slice(0, destino.lastIndexOf('/') + 1) : '') + base(nom)); } }
      const mt = (cab[4] | (cab[5] << 8) | (cab[6] << 16) | (cab[7] << 24)) >>> 0;
      if (mt) mtime = mt * 1000;
    }
    if (u.fs.get(rutaD) && !o.f) { msg(`${destino} already exists;\tnot overwritten`, 2); return; }
    const r = yield { cmds: [{ argv: ['zcat'], redir: [{ op: '<', dest: desde }, { op: '>', dest: rutaD }, { op: '2>', dest: '/dev/null' }] }], capturar: false };
    if (r?.status) {
      const x = gunzipBytes(yield* u.leerBytes(desde));
      if (x.error) { yield* borrar(u, rutaD); fallo(x); return; }
      fallo(x);
    }
    const ndD = u.fs.get(rutaD);
    if (ndD) ndD.mtime = mtime;
    if (o.v) {
      const tc = u.tam(nd), td = ndD ? u.tam(ndD) : 0;
      const hb = largoCabGz(yield* u.leerBytes(desde)) + 8;
      u.err(`${f}:\t${(td ? (100 * (td - (tc - hb))) / td : 0).toFixed(1).padStart(5)}% -- replaced with ${destino}\n`);
    }
    if (!o.k) yield* borrar(u, desde);
    return;
  }
  // comprimir
  if (!aSalida && desde) {
    if ([o.S, ...SUF_GZ].some((s) => f.endsWith(s)) && !o.f) { msg(`${f} already has ${o.S} suffix -- unchanged`, 0); return; }
    const rutaD = desde + o.S;
    if (u.fs.get(rutaD) && !o.f) { msg(`${f}${o.S} already exists;\tnot overwritten`, 2); return; }
    const mtime = o.n ? 0 : Math.floor(nd.mtime / 1000);
    if (o.nivel === 6) {
      // en la GPU, de fichero a fichero
      yield { cmds: [{ argv: ['gzip', '-c', ...(o.n ? ['-n'] : []), desde], redir: [{ op: '>', dest: rutaD }] }], capturar: false };
    } else {
      const d = yield* u.leerBytes(desde);
      yield* escribirB(u, rutaD, gzipGNU(d, { nivel: o.nivel, nombre: o.n ? null : aBytes(base(f)), mtime }));
    }
    const ndD = u.fs.get(rutaD);
    if (ndD) { ndD.mtime = nd.mtime; if (nd.x) ndD.x = nd.x; }
    if (o.v) {
      const ti = u.tam(nd), to = ndD ? u.tam(ndD) : 0;
      const cab = 18 + (o.n ? 0 : aBytes(base(f)).length + 1);
      u.err(`${f}:\t${(ti ? (100 * (ti - (to - cab))) / ti : 0).toFixed(1).padStart(5)}% -- replaced with ${f}${o.S}\n`);
    }
    if (!o.k) yield* borrar(u, desde);
    return;
  }
  // a la salida estándar
  const d = desde ? yield* u.leerBytes(desde) : u.entradaBytes();
  const nombreH = o.n || !desde ? '' : base(f);
  const mtime = o.n || !desde ? 0 : Math.floor(nd.mtime / 1000);
  u.out(aTexto(yield* comprimirGz(u, d, { nivel: o.nivel, nombre: nombreH, mtime })));
}
Object.assign(BYTES, {
  gzip: (u, a) => gzipAnf(u, a, 'gzip'),
  gunzip: (u, a) => gzipAnf(u, a, 'gunzip'),
  zcat: (u, a) => gzipAnf(u, a, 'zcat'),
});

// ---------------------------------------------------------------- bzip2, bunzip2, bzcat
function* bzip2Anf(u, args, nombre) {
  const o = { nivel: 9 };
  const ops = [];
  const LARGAS = { stdout: 'c', decompress: 'd', compress: 'z', keep: 'k', force: 'f', test: 't', quiet: 'q', verbose: 'v', small: 's', help: 'h', license: 'L', version: 'V', fast: '1', best: '9' };
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { ops.push(...args.slice(k + 1)); break; }
    if (a === '-' || a[0] !== '-') { ops.push(a); continue; }
    if (a.startsWith('--')) {
      const c = LARGAS[a.slice(2)];
      if (!c) { u.err(`${nombre}: Bad flag \`${a}'\n`); return u.st(1); }
      if (/\d/.test(c)) o.nivel = Number(c); else o[c] = true;
      continue;
    }
    for (const c of a.slice(1)) {
      if (/[1-9]/.test(c)) { o.nivel = Number(c); continue; }
      if (!'cdzkftqvshLV'.includes(c)) { u.err(`${nombre}: Bad flag \`${a}'\n`); return u.st(1); }
      o[c] = true;
    }
  }
  if (o.h) { u.out(`usage: ${nombre} [flags and input files in any order]\n`); return u.st(0); }
  if (o.V || o.L) { u.err('bzip2, a block-sorting file compressor.  Version 1.0.8, 13-Jul-2019.\n'); return u.st(0); }
  const descomp = (o.d || nombre !== 'bzip2') && !o.z;
  const aSalida = o.c || nombre === 'bzcat';
  let st = 0;
  const peor = (x) => { if (x > st) st = x; };
  for (const f of ops.length ? ops : ['-']) {
    const desde = f === '-' ? null : u.ruta(f);
    const nd = desde ? u.fs.get(desde) : null;
    if (desde && !nd) { u.err(`${nombre}: Can't open input file ${f}: No such file or directory.\n`); peor(1); continue; }
    if (nd?.t === 'd') { u.err(`${nombre}: Input file ${f} is a directory.\n`); peor(1); continue; }
    const datos = desde ? yield* u.leerBytes(desde) : u.entradaBytes();
    if (o.t) {
      const x = bunzip2Bytes(datos);
      if (x.error) { u.err(`${nombre}: ${f === '-' ? '(stdin)' : f}: ${x.error}\n`); peor(2); continue; }
      if (o.v) u.err(`  ${f === '-' ? '(stdin)' : f}: ok\n`);
      continue;
    }
    if (descomp) {
      const x = bunzip2Bytes(datos);
      if (x.error) {
        u.err(x.error === 'not a bzip2 file' ? `${nombre}: ${f === '-' ? '(stdin)' : f} is not a bzip2 file.\n` : `${nombre}: ${f === '-' ? '(stdin)' : f}: ${x.error}\n`);
        peor(2);
        if (aSalida || !desde) u.out(aTexto(x.out));
        continue;
      }
      if (aSalida || !desde) { u.out(aTexto(x.out)); continue; }
      const m = /^(.*)(\.bz2|\.bz|\.tbz2|\.tbz)$/.exec(f);
      const destino = m ? m[1] + (m[2].startsWith('.t') ? '.tar' : '') : f + '.out';
      if (!m) u.err(`${nombre}: Can't guess original name for ${f} -- using ${destino}\n`);
      const rutaD = u.ruta(destino);
      if (u.fs.get(rutaD) && !o.f) { u.err(`${nombre}: Output file ${destino} already exists.\n`); peor(1); continue; }
      yield* escribirB(u, rutaD, x.out);
      const ndD = u.fs.get(rutaD); if (ndD) { ndD.mtime = nd.mtime; if (nd.x) ndD.x = nd.x; }
      if (o.v) u.err(`  ${f}: done\n`);
      if (!o.k) yield* borrar(u, desde);
      continue;
    }
    const c = bzip2Bytes(datos, o.nivel);
    if (aSalida || !desde) { u.out(aTexto(c)); continue; }
    if (/\.(bz2|bz|tbz2|tbz)$/.test(f) && !o.f) { u.err(`${nombre}: Input file ${f} already has .${/\.(\w+)$/.exec(f)[1]} suffix.\n`); peor(1); continue; }
    const rutaD = desde + '.bz2';
    if (u.fs.get(rutaD) && !o.f) { u.err(`${nombre}: Output file ${f}.bz2 already exists.\n`); peor(1); continue; }
    yield* escribirB(u, rutaD, c);
    const ndD = u.fs.get(rutaD); if (ndD) { ndD.mtime = nd.mtime; if (nd.x) ndD.x = nd.x; }
    if (o.v) u.err(`  ${f}: ${(datos.length / Math.max(1, c.length)).toFixed(3)}:1, ${((8 * c.length) / Math.max(1, datos.length)).toFixed(3)} bits/byte, ${(100 * (1 - c.length / Math.max(1, datos.length))).toFixed(2)}% saved, ${datos.length} in, ${c.length} out.\n`);
    if (!o.k) yield* borrar(u, desde);
  }
  return u.st(st);
}
Object.assign(BYTES, {
  bzip2: (u, a) => bzip2Anf(u, a, 'bzip2'),
  bunzip2: (u, a) => bzip2Anf(u, a, 'bunzip2'),
  bzcat: (u, a) => bzip2Anf(u, a, 'bzcat'),
});

// ---------------------------------------------------------------- xz, unxz, xzcat, lzma, unlzma, lzcat
const xzNum = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const xzTam = (n) => (n < 10240 ? `${xzNum(n)} B` : n < 10 * 2 ** 20 ? `${xzNum((n / 1024).toFixed(1))} KiB` : `${xzNum((n / 2 ** 20).toFixed(1))} MiB`);
function* xzAnf(u, args, nombre) {
  const o = { formato: 'auto' };
  if (nombre === 'lzma' || nombre === 'unlzma' || nombre === 'lzcat') o.formato = 'lzma';
  const ops = [];
  const LARGAS = { compress: 'z', decompress: 'd', uncompress: 'd', test: 't', list: 'l', keep: 'k', force: 'f', stdout: 'c', 'to-stdout': 'c', extreme: 'e',
    quiet: 'q', verbose: 'v', 'no-warn': 'Q', help: 'h', 'long-help': 'H', version: 'V', robot: '', 'single-stream': '', 'no-sparse': '', 'ignore-check': '', fast: '0', best: '9' };
  const CONVALOR = { format: 'F', check: 'C', suffix: 'S', threads: 'T', memlimit: 'M', 'memlimit-compress': '', 'memlimit-decompress': '', 'memory': 'M', 'block-size': '', 'block-list': '', files: '', files0: '', lzma1: '', lzma2: '', x86: '', delta: '', filters: '' };
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { ops.push(...args.slice(k + 1)); break; }
    if (a === '-' || a[0] !== '-') { ops.push(a); continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('='), nom = i < 0 ? a.slice(2) : a.slice(2, i);
      if (nom in CONVALOR) {
        const opcional = ['lzma1', 'lzma2', 'x86', 'delta'].includes(nom);
        const v = i >= 0 ? a.slice(i + 1) : opcional ? '' : args[++k];
        const c = CONVALOR[nom];
        if (c === 'F') o.formato = v; else if (c === 'C') o.check = v; else if (c === 'S') o.S = v;
        continue;
      }
      if (!(nom in LARGAS)) { u.err(`${nombre}: unrecognized option '${a}'\n`); return u.st(1); }
      const c = LARGAS[nom];
      if (/\d/.test(c)) o.nivel = Number(c); else if (c) o[c] = true;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (/\d/.test(c)) { o.nivel = Number(c); continue; }
      if ('FCSTM'.includes(c)) { const v = a.slice(j + 1) || args[++k]; if (c === 'F') o.formato = v; else if (c === 'C') o.check = v; else if (c === 'S') o.S = v; break; }
      if (!'zdtlkfceqvQhHV'.includes(c)) { u.err(`${nombre}: invalid option -- '${c}'\n`); return u.st(1); }
      o[c] = true;
    }
  }
  if (o.h || o.H) { u.out(`Usage: ${nombre} [OPTION]... [FILE]...\n`); return u.st(0); }
  if (o.V) { u.out('xz (XZ Utils) 5.6.4\nliblzma 5.6.4\n'); return u.st(0); }
  if (!['auto', 'xz', 'lzma', 'alone', 'raw'].includes(o.formato)) { u.err(`${nombre}: ${o.formato}: Unknown file format type\n`); return u.st(1); }
  if (o.formato === 'alone') o.formato = 'lzma';
  if (o.formato === 'raw') { u.err(`${nombre}: --format=raw: not supported yet\n`); return u.st(1); }
  const descomp = !o.z && (o.d || o.t || o.l || nombre === 'unxz' || nombre === 'xzcat' || nombre === 'unlzma' || nombre === 'lzcat');
  const aSalida = o.c || nombre === 'xzcat' || nombre === 'lzcat';
  const sufijo = o.S ?? (o.formato === 'lzma' ? '.lzma' : '.xz');
  let st = 0;
  const peor = (x) => { if (x === 1 || (x === 2 && st === 0)) st = x; };
  const fs = ops.length ? ops : ['-'];
  const listado = [];
  for (const f of fs) {
    const desde = f === '-' ? null : u.ruta(f);
    const nd = desde ? u.fs.get(desde) : null;
    if (desde && !nd) { u.err(`${nombre}: ${f}: No such file or directory\n`); peor(1); continue; }
    if (nd?.t === 'd') { u.err(`${nombre}: ${f}: Is a directory, skipping\n`); peor(2); continue; }
    if (nd?.t === 'c' && !aSalida) { u.err(`${nombre}: ${f}: Not a regular file, skipping\n`); peor(2); continue; }
    if (o.l && !desde) { u.err(`${nombre}: --list does not support reading from standard input\n`); peor(1); continue; }
    const datos = desde ? (nd.t === 'c' ? VACIO : yield* u.leerBytes(desde)) : u.entradaBytes();
    if (descomp) {
      const esXz = datos.length >= 6 && datos[0] === 0xFD && datos[1] === 0x37 && datos[2] === 0x7A;
      let x;
      if (o.formato === 'xz' || (o.formato === 'auto' && esXz)) x = unxzBytes(datos, { sha256 });
      else if (o.formato === 'lzma' || (o.formato === 'auto' && datos.length >= 13 && datos[0] < 225 && !o.l)) x = unlzmaBytes(datos);
      else x = { out: VACIO, error: 'File format not recognized' };
      if (o.formato === 'lzma' && o.l) x = { out: VACIO, error: 'File format not recognized' };
      if (x.error) {
        u.err(`${nombre}: ${f === '-' ? '(stdin)' : f}: ${x.error}\n`); peor(1);
        if ((aSalida || !desde) && !o.t && !o.l) u.out(aTexto(x.out));
        continue;
      }
      if (o.l) { listado.push({ f, x, tam: datos.length }); continue; }
      if (o.t) continue;
      if (aSalida || !desde) { u.out(aTexto(x.out)); continue; }
      const sufs = o.S ? [o.S] : o.formato === 'lzma' ? ['.lzma', '.tlz'] : ['.xz', '.txz', '.lzma', '.tlz'];
      const s = sufs.find((x2) => f.length > x2.length && f.endsWith(x2));
      if (!s) { u.err(`${nombre}: ${f}: Filename has an unknown suffix, skipping\n`); peor(2); continue; }
      const destino = f.slice(0, -s.length) + (s === '.txz' || s === '.tlz' ? '.tar' : '');
      const rutaD = u.ruta(destino);
      if (u.fs.get(rutaD) && !o.f) { u.err(`${nombre}: ${destino}: File exists\n`); peor(1); continue; }
      yield* escribirB(u, rutaD, x.out);
      const ndD = u.fs.get(rutaD); if (ndD) { ndD.mtime = nd.mtime; if (nd.x) ndD.x = nd.x; }
      if (o.v) u.err(`${nombre}: ${f} (1/1)\n`);
      if (!o.k) yield* borrar(u, desde);
      continue;
    }
    const c = o.formato === 'lzma' ? lzmaBytes(datos) : xzBytes(datos);
    if (aSalida || !desde) { u.out(aTexto(c)); continue; }
    if ((f.endsWith(sufijo) || (!o.S && /\.(xz|txz|lzma|tlz)$/.test(f))) && !o.f) { u.err(`${nombre}: ${f}: File already has \`${sufijo}' suffix, skipping\n`); peor(2); continue; }
    const rutaD = desde + sufijo;
    if (u.fs.get(rutaD) && !o.f) { u.err(`${nombre}: ${f}${sufijo}: File exists\n`); peor(1); continue; }
    yield* escribirB(u, rutaD, c);
    const ndD = u.fs.get(rutaD); if (ndD) { ndD.mtime = nd.mtime; if (nd.x) ndD.x = nd.x; }
    if (!o.k) yield* borrar(u, desde);
  }
  if (listado.length) {
    const chk = (c) => ['None', 'CRC32', 'Unknown-2', 'Unknown-3', 'CRC64', 'Unknown-5', 'Unknown-6', 'Unknown-7', 'Unknown-8', 'Unknown-9', 'SHA-256'][c] ?? `Unknown-${c}`;
    const ratio = (c, d) => (d ? (c / d).toFixed(3) : '---');
    if (!o.v) u.out('Strms  Blocks   Compressed Uncompressed  Ratio  Check   Filename\n');
    let ts = 0, tb = 0, tc = 0, td = 0;
    for (const { f, x, tam } of listado) {
      const s = x.flujos.length, b = x.flujos.reduce((a, y) => a + y.bloques, 0), d = x.out.length;
      const ch = [...new Set(x.flujos.map((y) => chk(y.check)))].join(',');
      ts += s; tb += b; tc += tam; td += d;
      if (o.v) {
        u.out(`${f} (1/${listado.length})\n  Streams:           ${s}\n  Blocks:            ${b}\n  Compressed size:   ${xzTam(tam)}\n  Uncompressed size: ${xzTam(d)}\n  Ratio:             ${ratio(tam, d)}\n  Check:             ${ch}\n  Stream Padding:    0 B\n`);
      } else u.out(`${String(s).padStart(5)} ${String(b).padStart(7)} ${xzTam(tam).padStart(12)} ${xzTam(d).padStart(12)}  ${ratio(tam, d).padStart(5)}  ${ch.padEnd(7)} ${f}\n`);
    }
    const todos = [...new Set(listado.flatMap(({ x }) => x.flujos.map((y) => chk(y.check))))].join(',');
    if (listado.length > 1 && !o.v) u.out(`-------------------------------------------------------------------------------\n${String(ts).padStart(5)} ${String(tb).padStart(7)} ${xzTam(tc).padStart(12)} ${xzTam(td).padStart(12)}  ${ratio(tc, td).padStart(5)}  ${todos.padEnd(7)} ${listado.length} files\n`);
  }
  return u.st(st);
}
for (const n of ['xz', 'unxz', 'xzcat', 'lzma', 'unlzma', 'lzcat']) BYTES[n] = (u, a) => xzAnf(u, a, n);

// ---------------------------------------------------------------- tar
// El formato de GNU tar (cabeceras «ustar  », registros de 10240 bytes, ././@LongLink para los nombres largos)
const oct = (n, ancho) => n.toString(8).padStart(ancho - 1, '0') + '\0';
function cabeceraTar(nombre, { modo, tam, mtime, tipo, enlace = '' }) {
  const h = new Uint8Array(512);
  const pon = (off, s, max) => { const b = typeof s === 'string' ? aBytes(s) : s; h.set(b.subarray(0, max), off); };
  pon(0, nombre, 100);
  pon(100, oct(modo & 0o7777, 8), 8);
  pon(108, oct(1000, 8), 8);
  pon(116, oct(1000, 8), 8);
  pon(124, tam < 8 ** 11 ? oct(tam, 12) : (() => { const b = new Uint8Array(12); b[0] = 0x80; let x = tam; for (let i = 11; i > 0; i--) { b[i] = x % 256; x = Math.floor(x / 256); } return b; })(), 12);
  pon(136, oct(Math.max(0, Math.floor(mtime / 1000)), 12), 12);
  pon(148, '        ', 8);
  h[156] = tipo.charCodeAt(0);
  pon(157, enlace, 100);
  pon(257, 'ustar  \0', 8);
  pon(265, 'user', 32);
  pon(297, 'user', 32);
  let s = 0;
  for (const x of h) s += x;
  pon(148, s.toString(8).padStart(6, '0') + '\0 ', 8);
  return h;
}
function entradaTar(nombre, meta, datos) {
  const partes = [];
  const nb = aBytes(nombre);
  if (nb.length > 100) {
    const largo = juntar([nb, Uint8Array.of(0)]);
    partes.push(cabeceraTar('././@LongLink', { modo: 0o644, tam: largo.length, mtime: 0, tipo: 'L' }), largo, new Uint8Array((512 - (largo.length % 512)) % 512));
  }
  partes.push(cabeceraTar(nb.length > 100 ? nb.subarray(0, 100) : nombre, meta));
  if (datos && datos.length) { partes.push(datos, new Uint8Array((512 - (datos.length % 512)) % 512)); }
  return partes;
}
// Las entradas de un tar: [{nombre, modo, tam, mtime, tipo, enlace, datos}]
function leerTar(b) {
  const r = [];
  let p = 0, largo = null;
  const cad = (off, max) => { let e = off; while (e < off + max && b[e]) e++; return aTexto(b.subarray(off, e)); };
  const num = (off, max) => {
    if (b[off] & 0x80) { let x = 0; for (let i = off + 1; i < off + max; i++) x = x * 256 + b[i]; return x; }
    const s = cad(off, max).trim();
    return s ? parseInt(s, 8) : 0;
  };
  while (p + 512 <= b.length) {
    let vacio = true;
    for (let i = p; i < p + 512; i++) if (b[i]) { vacio = false; break; }
    if (vacio) break;
    let s = 0;
    for (let i = p; i < p + 512; i++) s += i >= p + 148 && i < p + 156 ? 32 : b[i];
    if (s !== num(p + 148, 8)) return { entradas: r, error: r.length ? 'Skipping to next header' : 'This does not look like a tar archive' };
    const tipo = String.fromCharCode(b[p + 156] || 48);
    const tam = num(p + 124, 12);
    let nombre = cad(p, 100);
    const magia = cad(p + 257, 6);
    if (magia === 'ustar' && b[p + 345]) nombre = cad(p + 345, 155) + '/' + nombre;
    const datos = b.subarray(p + 512, p + 512 + tam);
    p += 512 + Math.ceil(tam / 512) * 512;
    if (tipo === 'L') { largo = aTexto(datos.subarray(0, datos.indexOf(0) >= 0 ? datos.indexOf(0) : datos.length)); continue; }
    if (tipo === 'x' || tipo === 'g') continue;
    if (largo !== null) { nombre = largo; largo = null; }
    r.push({ nombre, modo: num(p - 512 - Math.ceil(tam / 512) * 512 + 100, 8), tam, mtime: num(p - 512 - Math.ceil(tam / 512) * 512 + 136, 12) * 1000, tipo, enlace: '', datos,
      usuario: '', grupo: '' });
    const h = p - 512 - Math.ceil(tam / 512) * 512;
    r[r.length - 1].enlace = cad(h + 157, 100);
    r[r.length - 1].usuario = cad(h + 265, 32) || String(num(h + 108, 8));
    r[r.length - 1].grupo = cad(h + 297, 32) || String(num(h + 116, 8));
  }
  return { entradas: r, fin: p };
}
const modoTexto = (tipo, modo) => {
  const t = tipo === '5' ? 'd' : tipo === '2' ? 'l' : tipo === '1' ? 'h' : tipo === '3' ? 'c' : tipo === '4' ? 'b' : tipo === '6' ? 'p' : '-';
  let s = t;   // GNU tar tv: «h» para los enlaces duros
  for (let i = 8; i >= 0; i--) s += (modo >> i) & 1 ? 'rwx'[(8 - i) % 3] : '-';
  return s;
};
const fechaTar = (ms) => { const d = fechaLocal(ms); const z = (x) => String(x).padStart(2, '0'); return `${d.getUTCFullYear()}-${z(d.getUTCMonth() + 1)}-${z(d.getUTCDate())} ${z(d.getUTCHours())}:${z(d.getUTCMinutes())}`; };
const comprimirCon = { z: 'gzip', j: 'bzip2', J: 'xz' };
function* tar(u, args) {
  const o = { C: [], excluir: [], T: [] };
  const ops = [];
  let accion = null;
  const fijar = (a) => { if (accion && accion !== a) falla('You may not specify more than one \'-Acdtrux\', \'--delete\' or  \'--test-label\' option\nTry \'tar --help\' or \'tar --usage\' for more information.', 2); accion = a; };
  const LARGAS = { create: 'c', extract: 'x', get: 'x', list: 't', append: 'r', update: 'u', diff: 'd', compare: 'd', gzip: 'z', gunzip: 'z', ungzip: 'z', bzip2: 'j', xz: 'J',
    verbose: 'v', 'to-stdout': 'O', 'keep-old-files': 'k', 'preserve-permissions': 'p', 'same-permissions': 'p', 'absolute-names': 'P', 'no-recursion': 'nr', 'auto-compress': 'a',
    touch: 'm', dereference: 'h', 'numeric-owner': '', wildcards: 'comodines', 'no-wildcards': '', overwrite: '', 'no-same-owner': '', 'same-owner': '', 'no-same-permissions': '', 'show-transformed-names': '', 'totals': '', 'remove-files': 'rm' };
  const CONVALOR = { file: 'f', directory: 'C', exclude: 'X1', 'files-from': 'T', 'strip-components': 'strip', owner: '', group: '', mode: '', mtime: '', format: '', 'use-compress-program': 'I', sort: '', transform: '', 'blocking-factor': 'b', 'exclude-from': 'X' };
  const conValor = (c, v) => {
    if (c === 'f') o.f = v; else if (c === 'C') o.C.push(v); else if (c === 'X1') o.excluir.push(v); else if (c === 'T') o.T.push(v);
    else if (c === 'strip') o.strip = Number(v); else if (c === 'I') o.I = v; else if (c === 'X') o.X = v;
  };
  let k = 0;
  // el primer argumento puede ir sin guion (tar cvf a.tar …)
  if (args.length && args[0][0] !== '-') {
    const letras = args[0];
    k = 1;
    for (const c of letras) {
      if ('fCTXbI'.includes(c)) { if (k >= args.length) falla(`option requires an argument -- '${c}'`, 2); conValor(c === 'X' ? 'X' : c, args[k++]); continue; }
      if ('cxtrud'.includes(c)) { fijar(c); continue; }
      if ('zjJvOkpPmhaw'.includes(c)) { o[c] = true; continue; }
      falla(`invalid option -- '${c}'\nTry 'tar --help' or 'tar --usage' for more information.`, 2);
    }
  }
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { ops.push(...args.slice(k + 1)); break; }
    if (a === '-' || a[0] !== '-') { ops.push(a); continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('='), nom = i < 0 ? a.slice(2) : a.slice(2, i);
      if (nom in CONVALOR) { conValor(CONVALOR[nom], i >= 0 ? a.slice(i + 1) : args[++k]); continue; }
      if (nom === 'delete') { fijar('delete'); continue; }
      if (!(nom in LARGAS)) falla(`unrecognized option '${a}'\nTry 'tar --help' or 'tar --usage' for more information.`, 2);
      const c = LARGAS[nom];
      if ('cxtrud'.includes(c) && c.length === 1) fijar(c); else if (c) o[c] = true;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if ('fCTXbI'.includes(c)) { const v = a.slice(j + 1) || args[++k]; if (v === undefined) falla(`option requires an argument -- '${c}'`, 2); conValor(c, v); break; }
      if ('cxtrudA'.includes(c)) { fijar(c); continue; }
      if ('zjJvOkpPmhaw'.includes(c)) { o[c] = true; continue; }
      falla(`invalid option -- '${c}'\nTry 'tar --help' or 'tar --usage' for more information.`, 2);
    }
  }
  if (!accion) falla('You must specify one of the \'-Acdtrux\', \'--delete\' or \'--test-label\' options\nTry \'tar --help\' or \'tar --usage\' for more information.', 2);
  const archivo = o.f ?? '-';
  let cwd = u.cwd;
  const rutaEn = (p) => (p.startsWith('/') ? u.ruta(p) : u.ruta((cwd === '/' ? '' : cwd) + '/' + p));
  for (const d of o.C.slice(0, 1)) {
    cwd = rutaEn(d);
    if (u.fs.get(cwd)?.t !== 'd') { u.err(`tar: ${d}: Cannot open: ${u.fs.get(cwd) ? 'Not a directory' : 'No such file or directory'}\ntar: Error is not recoverable: exiting now\n`); return u.st(2); }
  }
  // la compresión: por la opción o, con -a, por el nombre
  let comp = o.z ? 'z' : o.j ? 'j' : o.J ? 'J' : null;
  if (!comp && (o.a || accion === 'c') && o.a) comp = /\.(tgz|gz|taz)$/.test(archivo) ? 'z' : /\.(tbz2?|bz2)$/.test(archivo) ? 'j' : /\.(txz|xz)$/.test(archivo) ? 'J' : null;
  let st = 0;
  // leer el archivo (descomprimido)
  const leerArchivo = function* () {
    let b;
    if (archivo === '-') b = u.entradaBytes();
    else {
      const nd = u.fs.get(u.ruta(archivo));
      if (!nd) { u.err(`tar: ${archivo}: Cannot open: No such file or directory\ntar: Error is not recoverable: exiting now\n`); return null; }
      if (nd.t === 'd') { u.err(`tar: ${archivo}: Cannot read: Is a directory\ntar: Error is not recoverable: exiting now\n`); return null; }
      b = yield* u.leerBytes(u.ruta(archivo));
    }
    // se reconoce lo comprimido aunque no se diga (como GNU tar al leer)
    const tipoC = b[0] === 0x1f && b[1] === 0x8b ? 'z' : b[0] === 0x42 && b[1] === 0x5a && b[2] === 0x68 ? 'j' : b[0] === 0xFD && b[1] === 0x37 && b[2] === 0x7A ? 'J' : null;
    if (tipoC === 'z') {
      const r = yield { cmds: [{ argv: ['zcat'], redir: [{ op: '2>', dest: '/dev/null' }] }], capturar: true, entrada: b };
      if (r?.status) { const x = gunzipBytes(b); if (x.error) { u.err(`gzip: stdin: ${x.error}\ntar: Child returned status 1\ntar: Error is not recoverable: exiting now\n`); return null; } return x.out; }
      return r?.out ?? VACIO;
    }
    if (tipoC === 'j') { const x = bunzip2Bytes(b); if (x.error) { u.err(`bzip2: ${x.error}\ntar: Error is not recoverable: exiting now\n`); return null; } return x.out; }
    if (tipoC === 'J') { const x = unxzBytes(b); if (x.error) { u.err(`xz: (stdin): ${x.error}\ntar: Error is not recoverable: exiting now\n`); return null; } return x.out; }
    if (comp && b.length) { u.err(`${comprimirCon[comp]}: stdin: not in ${comprimirCon[comp]} format\ntar: Child returned status 1\ntar: Error is not recoverable: exiting now\n`); return null; }
    return b;
  };
  const comprimirArchivo = function* (b) {
    if (comp === 'z') return yield* comprimirGz(u, b, { nivel: 6, nombre: '', mtime: 0 });
    if (comp === 'j') return bzip2Bytes(b, 9);
    if (comp === 'J') return xzBytes(b);
    return b;
  };
  const escribirArchivo = function* (b) {
    const c = yield* comprimirArchivo(b);
    if (archivo === '-') { u.out(aTexto(c)); return; }
    const r = u.ruta(archivo);
    if (!padreExiste(u, r)) { u.err(`tar: ${archivo}: Cannot open: No such file or directory\ntar: Error is not recoverable: exiting now\n`); st = 2; return; }
    yield* escribirB(u, r, c);
  };
  const casa = (nombre, pats) => !pats.length || pats.some((p) => { const q = p.replace(/\/+$/, ''); return nombre === q || nombre.replace(/\/$/, '') === q || nombre.startsWith(q + '/') || (o.comodines && globTar(p).test(nombre.replace(/\/$/, ''))); });
  const excluido = (nombre) => o.excluir.some((p) => globTar(p).test(base(nombre.replace(/\/$/, ''))) || globTar(p).test(nombre.replace(/\/$/, '')));
  // los ficheros a guardar: [{nombre, ruta, nd}]
  const recoger = function* () {
    let nombres = [...ops];
    for (const t of o.T) { const x = yield* texto(u, t); if (x === null) return null; nombres.push(...lineasDe(x).filter(Boolean)); }
    const r = [];
    let dirC = cwd;
    for (let i = 0; i < nombres.length; i++) {
      let n = nombres[i];
      // el operando, sin seguir el enlace del último componente (salvo -h), como lstat
      const ruta = resolverRuta(u.fs, dirC, n, !!o.h);
      const nd = nodoL(u.fs, ruta);
      if (!nd) { u.err(`tar: ${n}: Cannot stat: No such file or directory\n`); st = 2; continue; }
      let nom = n.replace(/\/+$/, '') || n;
      if (!o.P && nom.startsWith('/')) { if (!r.avisado) u.err("tar: Removing leading `/' from member names\n"); r.avisado = true; nom = nom.replace(/^\/+/, ''); }
      const meter = (nombre, ruta2, nd2) => {
        if (excluido(nombre)) return;
        r.push({ nombre: nd2.t === 'd' ? nombre + '/' : nombre, ruta: ruta2, nd: nd2 });
        if (nd2.t === 'd' && !o.nr) {
          const hijos = [...u.fs.keys()].filter((k2) => k2.startsWith(ruta2 === '/' ? '/' : ruta2 + '/') && k2 !== ruta2 && !k2.slice(ruta2.length + 1).includes('/')).sort();
          for (const h of hijos) meter(nombre + '/' + h.slice(h.lastIndexOf('/') + 1), h, o.h ? u.fs.get(resolverRuta(u.fs, '/', h)) ?? u.fs.get(h) : u.fs.get(h));
        }
      };
      meter(nom, ruta, nd);
    }
    return r;
  };
  const modoDe = (nd) => nd.modo ?? (nd.t === 'd' ? 0o755 : nd.x ? 0o755 : 0o644);
  const lineaV = (e) => {
    const ug = `${e.usuario || 'user'}/${e.grupo || 'user'}`;
    const tam = String(e.tam);
    const pad = Math.max(1, 19 - ug.length - tam.length);
    return `${modoTexto(e.tipo, e.modo)} ${ug}${' '.repeat(pad)}${tam} ${fechaTar(e.mtime)} ${e.nombre}${e.tipo === '2' ? ' -> ' + e.enlace : e.tipo === '1' ? ' link to ' + e.enlace : ''}\n`;
  };
  const salidaV = archivo === '-' && (accion === 'c' || accion === 'r') ? (t) => u.err(t) : (t) => u.out(t);
  if (accion === 'c' || accion === 'r' || accion === 'u') {
    if (!ops.length && !o.T.length) { u.err("tar: Cowardly refusing to create an empty archive\nTry 'tar --help' or 'tar --usage' for more information.\n"); return u.st(2); }
    let previo = [];
    if (accion !== 'c') {
      if (comp) { u.err('tar: Cannot update compressed archives\nTry \'tar --help\' or \'tar --usage\' for more information.\n'); return u.st(2); }
      if (archivo !== '-' && u.fs.get(u.ruta(archivo))) {
        const b = yield* u.leerBytes(u.ruta(archivo));
        const x = leerTar(b);
        previo = [b.subarray(0, x.fin)];
      }
    }
    const es = yield* recoger();
    if (es === null) return u.st(2);
    const partes = [...previo];
    const guardados = new Map();   // ruta de verdad → nombre en el archivo (para los enlaces duros)
    for (const e of es) {
      if (archivo !== '-' && e.ruta === u.ruta(archivo)) { u.err(`tar: ${e.nombre}: file is the archive; not dumped\n`); continue; }
      if (o.v) salidaV(e.nombre + '\n');
      if (e.nd.t === 'd') partes.push(...entradaTar(e.nombre, { modo: modoDe(e.nd), tam: 0, mtime: e.nd.mtime ?? Date.now(), tipo: '5' }));
      else if (e.nd.t === 'f') {
        const d = yield* u.leerBytes(e.ruta);
        guardados.set(e.ruta, e.nombre);
        partes.push(...entradaTar(e.nombre, { modo: modoDe(e.nd), tam: d.length, mtime: e.nd.mtime ?? Date.now(), tipo: '0' }, d));
      } else if (e.nd.t === 'h') {   // otro nombre de un fichero: un enlace duro si ya está guardado; si no, su contenido
        const f = nodoL(u.fs, e.ruta);
        if (guardados.has(e.nd.a)) partes.push(...entradaTar(e.nombre, { modo: modoDe(f ?? e.nd), tam: 0, mtime: f?.mtime ?? Date.now(), tipo: '1', enlace: guardados.get(e.nd.a) }));
        else {
          const d = yield* u.leerBytes(e.ruta);
          guardados.set(e.nd.a, e.nombre);
          partes.push(...entradaTar(e.nombre, { modo: modoDe(f ?? e.nd), tam: d.length, mtime: f?.mtime ?? Date.now(), tipo: '0' }, d));
        }
      } else if (e.nd.t === 'l') {
        partes.push(...entradaTar(e.nombre, { modo: 0o777, tam: 0, mtime: e.nd.mtime ?? Date.now(), tipo: '2', enlace: e.nd.dest }));
      } else { u.err(`tar: ${e.nombre}: socket ignored\n`); }
    }
    partes.push(new Uint8Array(1024));
    let todo = juntar(partes);
    const rec = 10240;
    if (todo.length % rec) todo = juntar([todo, new Uint8Array(rec - (todo.length % rec))]);
    yield* escribirArchivo(todo);
    if (o.rm && accion === 'c') for (const e of es.slice().reverse()) if (e.nd.t === 'f') yield* borrar(u, e.ruta);
    return u.st(st);
  }
  const b = yield* leerArchivo();
  if (b === null) return u.st(2);
  const x = leerTar(b);
  if (x.error && !x.entradas.length && b.length) { u.err(`tar: ${x.error}\ntar: Exiting with failure status due to previous errors\n`); return u.st(2); }
  const pedidos = ops.map((p) => p.replace(/\/+$/, ''));
  const vistos = new Set();
  const quitar = (nombre) => { if (!o.strip) return nombre; const ps = nombre.split('/'); return ps.length > o.strip ? ps.slice(o.strip).join('/') : null; };
  if (accion === 'delete') {
    if (comp) { u.err('tar: Cannot update compressed archives\n'); return u.st(2); }
    const partes = [];
    for (const e of x.entradas) {
      if (casa(e.nombre, pedidos)) { vistos.add(pedidos.find((p) => casa(e.nombre, [p]))); continue; }
      partes.push(...entradaTar(e.nombre, { modo: e.modo, tam: e.tam, mtime: e.mtime, tipo: e.tipo, enlace: e.enlace }, e.datos));
    }
    partes.push(new Uint8Array(1024));
    let todo = juntar(partes);
    if (todo.length % 10240) todo = juntar([todo, new Uint8Array(10240 - (todo.length % 10240))]);
    yield* escribirArchivo(todo);
  }
  for (const e of x.entradas) {
    if (accion === 'delete') break;
    if (!casa(e.nombre, pedidos) || excluido(e.nombre)) continue;
    for (const p of pedidos) if (casa(e.nombre, [p])) vistos.add(p);
    if (accion === 't') { u.out(o.v ? lineaV(e) : e.nombre + '\n'); continue; }
    if (accion === 'd') {
      const ruta = rutaEn(e.nombre), nd = u.fs.get(ruta);
      if (!nd) { u.out(`${e.nombre}: Warning: Cannot stat: No such file or directory\n`); st = 1; continue; }
      if (e.tipo === '0' || e.tipo === '\0') {
        const d = yield* u.leerBytes(ruta);
        if (d.length !== e.tam) { u.out(`${e.nombre}: Size differs\n`); st = 1; }
        else if (d.some((v, i) => v !== e.datos[i])) { u.out(`${e.nombre}: Contents differ\n`); st = 1; }
      }
      continue;
    }
    // extraer
    if (o.v) u.out(o.v && o.vv ? lineaV(e) : e.nombre + '\n');
    if (o.O) { if (e.tipo === '0' || e.tipo === '7') u.out(aTexto(e.datos)); continue; }
    const nombre = quitar(e.nombre.replace(/^\/+/, ''));
    if (!nombre) continue;
    const ruta = rutaEn(nombre);
    // los directorios de por medio
    const partesR = ruta.split('/').filter(Boolean);
    let acc = '';
    for (let i = 0; i < partesR.length - (e.tipo === '5' ? 0 : 1); i++) {
      acc += '/' + partesR[i];
      const nd = u.fs.get(acc);
      if (!nd) u.fs.set(acc, { t: 'd', mtime: Date.now() });
      else if (nd.t !== 'd') { u.err(`tar: ${nombre}: Cannot open: Not a directory\n`); st = 2; break; }
    }
    if (e.tipo === '5') { const nd = u.fs.get(ruta); if (nd && !o.m) nd.mtime = e.mtime; continue; }
    if (e.tipo === '0' || e.tipo === '7' || e.tipo === '\0') {
      const nd = u.fs.get(ruta);
      if (nd && o.k) { u.err(`tar: ${nombre}: Cannot open: File exists\n`); st = 2; continue; }
      if (nd?.t === 'd') { u.err(`tar: ${nombre}: Cannot open: Is a directory\n`); st = 2; continue; }
      yield* escribirB(u, ruta, e.datos);
      const nd2 = u.fs.get(ruta);
      if (nd2) { if (!o.m) nd2.mtime = e.mtime; nd2.x = (e.modo & 0o100) !== 0; }
      continue;
    }
    if (e.tipo === '2') { yield* u.correr(['ln', '-sfn', e.enlace, ruta]); continue; }   // enlace simbólico
    if (e.tipo === '1') {   // enlace duro: a lo ya sacado
      const ori = quitar(e.enlace.replace(/^\/+/, ''));
      if (ori) yield* u.correr(['ln', '-f', rutaEn(ori), ruta]);
      continue;
    }
  }
  for (const p of pedidos) if (!vistos.has(p)) { u.err(`tar: ${p}: Not found in archive\n`); st = 2; }
  if (st === 2 && pedidos.some((p) => !vistos.has(p))) u.err('tar: Exiting with failure status due to previous errors\n');
  return u.st(st);
}
const globTar = (p) => new RegExp('^' + p.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
BYTES.tar = tar;

// ---------------------------------------------------------------- zgrep, zdiff, zcmp (y sus primos)
// Descomprimido (gzip, bzip2, xz, lzma o tal cual) de un fichero de la sesión: Uint8Array o null
function* descomprimidoDe(u, f, nombre) {
  const nd = nodo(u, f);
  if (f !== '-' && !nd) { u.err(`${nombre}: ${f}: No such file or directory\n`); return null; }
  if (nd?.t === 'd') { u.err(`${nombre}: ${f}: Is a directory\n`); return null; }
  const b = f === '-' ? u.entradaBytes() : yield* u.leerBytes(u.ruta(f));
  if (b[0] === 0x1f && b[1] === 0x8b) {
    const r = yield { cmds: [{ argv: ['zcat'], redir: [{ op: '2>', dest: '/dev/null' }] }], capturar: true, entrada: b };
    if (!r?.status) return r?.out ?? VACIO;
    const x = gunzipBytes(b);
    if (x.error) { u.err(`gzip: ${f}: ${x.error}\n`); return null; }
    return x.out;
  }
  if (b[0] === 0x42 && b[1] === 0x5a && b[2] === 0x68) { const x = bunzip2Bytes(b); if (x.error) { u.err(`bzip2: ${f}: ${x.error}\n`); return null; } return x.out; }
  if (b[0] === 0xFD && b[1] === 0x37 && b[2] === 0x7A) { const x = unxzBytes(b, { sha256 }); if (x.error) { u.err(`xz: ${f}: ${x.error}\n`); return null; } return x.out; }
  return b;
}
// una orden de utiles.js con la entrada estándar dada (y sin poder leerla dos veces)
function* conEntrada(u, orden, args, datos) {
  const t = aTexto(datos);
  const u2 = Object.assign(Object.create(Object.getPrototypeOf(u)), u, { entrada: () => t, entradaBytes: () => datos, n: orden });
  let st = 0;
  u2.st = (x) => { st = x; };
  try { yield* UTILES[orden](u2, args); }
  catch (e) { if (!(e?.status !== undefined && e.message)) throw e; u.err(`${orden}: ${e.message}\n`); st = e.status; }
  return st;
}
function* zgrep(u, args, base0 = 'grep') {
  // las opciones de grep van tal cual; los operandos que quedan son ficheros (comprimidos o no)
  const conValor = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--label']);
  const opciones = [], fichs = [];
  let patron = null, fin = false, hayE = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (fin || a === '-' || a[0] !== '-') { if (patron === null && !hayE) patron = a; else fichs.push(a); continue; }
    if (a === '--') { fin = true; continue; }
    opciones.push(a);
    if (/^-[^-]*[ef]$/.test(a) || a === '--regexp' || a === '--file') hayE = true;
    if (/^--(regexp|file)=/.test(a)) hayE = true;
    if (conValor.has(a) || /^-[^-]*[efmABC]$/.test(a)) opciones.push(args[++k]);
  }
  if (patron === null && !hayE) { u.err(`Usage: z${base0} [OPTION]... [-e] PATTERN [FILE]...\n`); return u.st(2); }
  const pat = patron !== null ? ['-e', patron] : [];
  const lista2 = fichs.length ? fichs : ['-'];
  const conNombre = lista2.length > 1 && !opciones.some((x) => /^-[^-]*h/.test(x) || x === '--no-filename');
  const soloNombres = opciones.some((x) => /^-[^-]*[lL]/.test(x) || x === '--files-with-matches' || x === '--files-without-match');
  let st = 1, hubo = false;
  for (const f of lista2) {
    const d = yield* descomprimidoDe(u, f, `z${base0}`);
    if (d === null) { st = 2; continue; }
    // grep sobre los datos, con el nombre del fichero en vez de «(standard input)»
    let salida = '';
    const u2 = Object.assign(Object.create(Object.getPrototypeOf(u)), u, { out: (t) => { salida += t; } });
    const r = yield* conEntrada(u2, base0 === 'egrep' ? 'egrep' : base0 === 'fgrep' ? 'fgrep' : 'grep', [...opciones, ...(conNombre ? ['-H'] : []), ...pat, '-'], d);
    if (conNombre || soloNombres) salida = salida.replace(/^\(standard input\)/gm, f);
    u.out(salida);
    if (r === 0) { hubo = true; if (st === 1) st = 0; }
    else if (r === 2) st = 2;
  }
  void hubo;
  return u.st(st);
}
function* zdiff(u, args, orden) {
  const opciones = [], fichs = [];
  for (const a of args) { if (a[0] === '-' && a !== '-') opciones.push(a); else fichs.push(a); }
  if (fichs.length < 1 || fichs.length > 2) { u.err(`z${orden}: invalid number of operands; try \`z${orden} --help' for help\n`); return u.st(2); }
  let [f1, f2] = fichs;
  if (f2 === undefined) {
    // z{diff,cmp} f.gz: contra f
    const m = /^(.*)(\.gz|-gz|\.z|-z|_z|\.Z|\.bz2|\.xz|\.lzma)$/.exec(f1);
    if (!m) { u.err(`z${orden}: ${f1}: unknown compressed file extension\n`); return u.st(2); }
    f2 = m[1];
  }
  const d1 = yield* descomprimidoDe(u, f1, `z${orden}`);
  if (d1 === null) return u.st(2);
  const nd2 = nodo(u, f2);
  if (!nd2) { u.err(`${orden}: ${f2}: No such file or directory\n`); return u.st(2); }
  // el primero va por la entrada estándar; el segundo, descomprimido si hace falta, a un temporal
  const comprimido2 = yield* esComprimido(u, f2);
  let segundo = f2, temporal = null;
  if (comprimido2) {
    const d2 = yield* descomprimidoDe(u, f2, `z${orden}`);
    if (d2 === null) return u.st(2);
    temporal = `/tmp/z${orden}.${Math.random().toString(36).slice(2, 10)}`;
    if (!u.fs.get('/tmp')) u.fs.set('/tmp', { t: 'd', mtime: Date.now() });
    yield* escribirB(u, temporal, d2);
    segundo = temporal;
  }
  const st = yield* conEntrada(u, orden, [...opciones, '-', segundo], d1);
  if (temporal) yield* borrar(u, temporal);
  return u.st(st);
}
function* esComprimido(u, f) {
  const nd = nodo(u, f);
  if (!nd || nd.t !== 'f') return false;
  if (!/(\.gz|-gz|\.z|-z|_z|\.Z|\.tgz|\.bz2|\.xz|\.lzma)$/.test(f)) return false;
  const b = yield* u.leerBytes(u.ruta(f));
  return (b[0] === 0x1f && b[1] === 0x8b) || (b[0] === 0x42 && b[1] === 0x5a && b[2] === 0x68) || (b[0] === 0xFD && b[1] === 0x37 && b[2] === 0x7A);
}
Object.assign(BYTES, {
  zgrep: (u, a) => zgrep(u, a, 'grep'), zegrep: (u, a) => zgrep(u, ['-E', ...a], 'grep'), zfgrep: (u, a) => zgrep(u, ['-F', ...a], 'grep'),
  bzgrep: (u, a) => zgrep(u, a, 'grep'), xzgrep: (u, a) => zgrep(u, a, 'grep'),
  zdiff: (u, a) => zdiff(u, a, 'diff'), zcmp: (u, a) => zdiff(u, a, 'cmp'),
  bzdiff: (u, a) => zdiff(u, a, 'diff'), bzcmp: (u, a) => zdiff(u, a, 'cmp'), xzdiff: (u, a) => zdiff(u, a, 'diff'), xzcmp: (u, a) => zdiff(u, a, 'cmp'),
});
