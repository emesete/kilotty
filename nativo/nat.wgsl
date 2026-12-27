// nativo: lo que va alrededor de cada núcleo de resumen.wgsl (cabeceras, relleno, formato de la salida), y
// gzip y base64 -d. Va después de nat-base.wgsl y de resumen.wgsl. Un hilo por trabajo.

// Lo de cada trabajo que dura de una pasada a la siguiente (en jst, que está a cero al empezar)
const N_FASE = 20u;
const N_CTX = 21u;
const N_IN = 22u;
const N_OUT = 23u;
const N_TOT = 24u;
// Errores (el código de salida en jst; shell.js pone el mensaje)
const E_NOGZ = 230u;     // not in gzip format
const E_EOF = 231u;      // unexpected end of file
const E_CRC = 232u;      // invalid compressed data--crc error
const E_FMT = 233u;      // invalid compressed data--format violated
const E_BASURA = 234u;   // decompression OK, trailing garbage ignored
const E_LEN = 235u;      // invalid compressed data--length error
const E_LARGO = 236u;    // no ha acabado en las pasadas que había

fn ent_d(g: u32) -> vec2<u32> {   // entrada: byte, bytes
  let d = job[g * JW];
  if (d == NONE) { return vec2<u32>(0u, 0u); }
  return vec2<u32>(dsc[d * 4u], dsc[d * 4u + 1u]);
}
fn sal_b(g: u32) -> u32 { return dsc[job[g * JW + 1u] * 4u]; }

// ---------------------------------------------------------------- sha1sum, sha224sum, sha384sum, sha512sum
// u.a: 2 sha1, 3 sha224, 5 sha384, 6 sha512. Como md5sum: «resumen  nombre»
const IV224 = array<u32, 8>(0xc1059ed8u, 0x367cd507u, 0x3070dd17u, 0xf70e5939u, 0xffc00b31u, 0x68581511u, 0x64f98fa7u, 0xbefa4fa4u);
// sha512 y sha384: (baja, alta) de cada palabra de 64 bits
const IV512 = array<u32, 16>(0xf3bcc908u, 0x6a09e667u, 0x84caa73bu, 0xbb67ae85u, 0xfe94f82bu, 0x3c6ef372u, 0x5f1d36f1u, 0xa54ff53au,
  0xade682d1u, 0x510e527fu, 0x2b3e6c1fu, 0x9b05688cu, 0xfb41bd6bu, 0x1f83d9abu, 0x137e2179u, 0x5be0cd19u);
const IV384 = array<u32, 16>(0xc1059ed8u, 0xcbbb9d5du, 0x367cd507u, 0x629a292au, 0x3070dd17u, 0x9159015au, 0xf70e5939u, 0x152fecd8u,
  0xffc00b31u, 0x67332667u, 0x68581511u, 0x8eb44a87u, 0x64f98fa7u, 0xdb0c2e0du, 0xbefa4fa4u, 0x47b5481du);
var<private> NB: array<u32, 32>;   // el bloque, en palabras de 32 bits big-endian
fn h_bloque(big: bool, s1: bool) {
  if (big) {
    for (var j = 0u; j < 16u; j++) { W2[j] = vec2<u32>(NB[2u * j + 1u], NB[2u * j]); }
    sha512_bloque();
  } else {
    for (var j = 0u; j < 16u; j++) { W[j] = NB[j]; }
    if (s1) { sha1_bloque(); } else { sha256_bloque(); }
  }
}
@compute @workgroup_size(64)
fn n_hash(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let alg = u.a;
  let e = ent_d(g);
  let off = e.x; let len = e.y;
  let big = alg >= 5u;
  let s1 = alg == 2u;
  if (alg == 2u) { HS[0] = 0x67452301u; HS[1] = 0xefcdab89u; HS[2] = 0x98badcfeu; HS[3] = 0x10325476u; HS[4] = 0xc3d2e1f0u; }
  else if (alg == 3u) { for (var k = 0u; k < 8u; k++) { HS[k] = IV224[k]; } }
  else if (alg == 5u) { for (var k = 0u; k < 16u; k++) { HS[k] = IV384[k]; } }
  else { for (var k = 0u; k < 16u; k++) { HS[k] = IV512[k]; } }
  let bs = select(64u, 128u, big);
  let nw = bs / 4u;
  let nb = len / bs;
  for (var b = 0u; b < nb; b++) {
    for (var k = 0u; k < nw; k++) { NB[k] = bswap(rw(off + b * bs + 4u * k)); }
    h_bloque(big, s1);
  }
  let rem = len - nb * bs;
  for (var k = 0u; k < 32u; k++) { NB[k] = 0u; }
  for (var q = 0u; q < rem; q++) { NB[q >> 2u] |= rb(off + nb * bs + q) << (24u - (q & 3u) * 8u); }
  NB[rem >> 2u] |= 0x80u << (24u - (rem & 3u) * 8u);
  if (rem >= bs - select(8u, 16u, big)) {
    h_bloque(big, s1);
    for (var k = 0u; k < 32u; k++) { NB[k] = 0u; }
  }
  NB[nw - 1u] = len << 3u; NB[nw - 2u] = len >> 29u;
  h_bloque(big, s1);
  var nout = 16u;
  if (alg == 2u) { nout = 5u; } else if (alg == 3u) { nout = 7u; } else if (alg == 5u) { nout = 12u; }
  wb_start(sal_b(g));
  for (var k = 0u; k < nout; k++) {
    let w = select(HS[k], HS[k ^ 1u], big);   // de 64 bits: primero la alta
    hex2(w >> 24u); hex2((w >> 16u) & 0xffu); hex2((w >> 8u) & 0xffu); hex2(w & 0xffu);
  }
  wb_put(32u); wb_put(32u); wb_texto(job[g * JW + 2u]); wb_put(10u);
  out_set(g, wb_end());
}

// ---------------------------------------------------------------- cksum: «crc bytes[ nombre]»
@compute @workgroup_size(64)
fn n_cksum(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let e = ent_d(g);
  crc_tabla(true);
  var c = 0u;
  var i = 0u;
  for (; i + 4u <= e.y; i += 4u) {
    let w = rw(e.x + i);
    c = (c << 8u) ^ TCRC[(c >> 24u) ^ (w & 0xffu)];
    c = (c << 8u) ^ TCRC[(c >> 24u) ^ ((w >> 8u) & 0xffu)];
    c = (c << 8u) ^ TCRC[(c >> 24u) ^ ((w >> 16u) & 0xffu)];
    c = (c << 8u) ^ TCRC[(c >> 24u) ^ (w >> 24u)];
  }
  for (; i < e.y; i++) { c = (c << 8u) ^ TCRC[(c >> 24u) ^ rb(e.x + i)]; }
  for (var n = e.y; n > 0u; n >>= 8u) { c = (c << 8u) ^ TCRC[(c >> 24u) ^ (n & 0xffu)]; }
  let A = job[g * JW + 2u];
  wb_start(sal_b(g));
  wb_num(~c); wb_put(32u); wb_num(e.y);
  if (job[A] > 0u) { wb_put(32u); wb_texto(A); }
  wb_put(10u);
  out_set(g, wb_end());
}

// ---------------------------------------------------------------- gunzip -c, zcat, gzip -d -c
// Un inflate propio, un hilo por fichero, en pasadas cortas: cada una da GZ_PASO vueltas como mucho y guarda
// por dónde iba, así ningún paso ocupa la GPU mucho rato, sea del tamaño que sea el fichero (el de busybox,
// bit a bit y de un tirón, iba a ~70 KB/s). Los códigos de Huffman, por comparación con los 15 límites a la
// vez (sin bucle por longitudes) y los símbolos ordenados en memoria compartida; la salida, de 4 en 4 bytes.
//   n_gunzip_prep  memoria, la salida con el tamaño que dice el final del fichero (ISIZE), la tabla del crc
//   n_gunzip       una pasada (motor.js la repite). N_FASE: 1 contando, 2 escribiendo, 3 acabado
// Si no basta con ISIZE (varios miembros, basura al final), cuenta sin escribir y vuelve a empezar.
// Las tablas de RFC 1951 (3.2.5 y 3.2.7): longitudes, distancias y sus bits de más, y el orden de los códigos
const Z_LBASE = array<u32, 29>(3u, 4u, 5u, 6u, 7u, 8u, 9u, 10u, 11u, 13u, 15u, 17u, 19u, 23u, 27u, 31u,
  35u, 43u, 51u, 59u, 67u, 83u, 99u, 115u, 131u, 163u, 195u, 227u, 258u);
const Z_LEXT = array<u32, 29>(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 1u, 1u, 1u, 1u, 2u, 2u, 2u, 2u,
  3u, 3u, 3u, 3u, 4u, 4u, 4u, 4u, 5u, 5u, 5u, 5u, 0u);
const Z_DBASE = array<u32, 30>(1u, 2u, 3u, 4u, 5u, 7u, 9u, 13u, 17u, 25u, 33u, 49u, 65u, 97u, 129u,
  193u, 257u, 385u, 513u, 769u, 1025u, 1537u, 2049u, 3073u, 4097u, 6145u, 8193u, 12289u, 16385u, 24577u);
const Z_DEXT = array<u32, 30>(0u, 0u, 0u, 0u, 1u, 1u, 2u, 2u, 3u, 3u, 4u, 4u, 5u, 5u, 6u, 6u,
  7u, 7u, 8u, 8u, 9u, 9u, 10u, 10u, 11u, 11u, 12u, 12u, 13u, 13u);
const Z_ORDEN = array<u32, 19>(16u, 17u, 18u, 0u, 8u, 7u, 9u, 6u, 10u, 5u, 11u, 4u, 12u, 3u, 13u, 2u, 14u, 1u, 15u);
const GZ_PASO: u32 = 16384u;
const GZ_CX: u32 = 224u;      // palabras del contexto: 16 de estado, 32 de límites, 176 de tablas
const N_TABLA = 28u;          // la tabla del crc (4 × 256 palabras), en el primer trabajo del grupo
const GH_D: u32 = 288u;       // en medias palabras: 0 símbolos de literales, distancias, y lo que se suma
const GH_BL: u32 = 320u;      // al código de cada longitud para dar con su símbolo
const GH_BD: u32 = 336u;
var<workgroup> GZT: array<array<u32, 176>, 32>;
var<private> gH: u32;         // el hilo del grupo
var<private> gI: u32; var<private> gS: u32; var<private> gA: u32; var<private> gB: u32;   // entrada: palabra, bit, y las dos palabras
var<private> gW0: u32;        // la palabra donde empieza la entrada (los bits se cuentan desde ella)
var<private> gFin: u32;       // el bit donde acaba
var<private> gO: u32; var<private> gOP: u32; var<private> gOW: u32;   // salida: byte, escritos, la palabra a medias
var<private> gX: u32; var<private> gY: u32;   // los 8 últimos bytes escritos (el último, el alto de gY)
var<private> gEsc: bool;
var<private> gV: array<u32, 320>;
var<private> gLim: array<u32, 16>;
var<private> gSt: u32;

fn gt(i: u32) -> u32 { return (GZT[gH][i >> 1u] >> ((i & 1u) << 4u)) & 0xffffu; }
fn gt_pon(i: u32, v: u32) {
  let s = (i & 1u) << 4u;
  GZT[gH][i >> 1u] = (GZT[gH][i >> 1u] & ~(0xffffu << s)) | ((v & 0xffffu) << s);
}
fn g_ir(b: u32) { gI = gW0 + (b >> 5u); gS = b & 31u; gA = ram[gI]; gB = ram[gI + 1u]; }
fn g_bit() -> u32 { return ((gI - gW0) << 5u) + gS; }
fn g_ve() -> u32 { return select((gA >> gS) | (gB << ((32u - gS) & 31u)), gA, gS == 0u); }
fn g_salta(n: u32) {   // hasta 32 bits
  gS += n;
  if (gS >= 32u) { gS -= 32u; gI++; gA = gB; gB = ram[gI + 1u]; }
}
fn g_bits(n: u32) -> u32 { let v = g_ve() & ((1u << n) - 1u); g_salta(n); return v; }   // n < 32
fn g_mal(falta: u32) { gSt = select(E_FMT, E_EOF, g_bit() + falta > gFin); }
fn g_largo(v: u32, a: vec4<u32>, b: vec4<u32>, c: vec4<u32>, d: vec4<u32>) -> u32 {
  let V = vec4<u32>(v); let U = vec4<u32>(1u); let Z = vec4<u32>(0u);
  let s = select(Z, U, V >= a) + select(Z, U, V >= b) + select(Z, U, V >= c) + select(Z, U, V >= d);
  return 1u + s.x + s.y + s.z + s.w;
}
// Las tablas de n longitudes (gV desde lb). Como inflate de gzip: -1 si sobran códigos, 1 si faltan
fn g_tabla(lb: u32, n: u32, so: u32, bo: u32) -> i32 {
  var C: array<u32, 16>;
  var P: array<u32, 16>;
  for (var s = 0u; s < n; s++) { C[gV[lb + s]]++; }
  var left = 1i; var code = 0u; var k = 0u;
  for (var l = 1u; l < 16u; l++) {
    left = left * 2i - i32(C[l]);
    if (left < 0i) { return -1i; }
    P[l] = k;
    gt_pon(bo + l, k - code);
    code += C[l];
    gLim[l - 1u] = code << (16u - l);
    code <<= 1u;
    k += C[l];
  }
  gLim[15] = NONE;
  for (var s = 0u; s < n; s++) { let l = gV[lb + s]; if (l != 0u) { gt_pon(so + P[l], s); P[l]++; } }
  return select(1i, 0i, left == 0i || C[0] == n || C[0] + C[1] == n);
}
// La cabecera de un bloque con sus códigos: longitudes en gV; devuelve (literales, distancias), o 0 si está mal
fn g_dinamico() -> vec2<u32> {
  let no = vec2<u32>(0u);
  let nl = g_bits(5u) + 257u; let nd = g_bits(5u) + 1u; let nc = g_bits(4u) + 4u;
  if (nl > 286u || nd > 30u) { g_mal(0u); return no; }
  for (var i = 0u; i < 19u; i++) { gV[i] = 0u; }
  for (var i = 0u; i < nc; i++) { gV[Z_ORDEN[i]] = g_bits(3u); }
  var c0 = 0u;
  for (var i = 0u; i < 19u; i++) { c0 += select(0u, 1u, gV[i] == 0u); }
  if (g_tabla(0u, 19u, GH_D, GH_BD) != 0i || (gLim[14] != 65536u && c0 != 19u)) { g_mal(0u); return no; }
  var i = 0u;
  loop {
    if (i >= nl + nd) { break; }
    let v = reverseBits(g_ve()) >> 16u;
    var l = 1u;
    loop { if (l > 7u || v < gLim[l - 1u]) { break; } l++; }
    if (l > 7u) { g_mal(7u); return no; }
    let s = gt(GH_D + (((v >> (16u - l)) + gt(GH_BD + l)) & 31u));
    g_salta(l);
    if (s < 16u) { gV[i] = s; i++; continue; }
    var x = 0u; var r = 0u;
    if (s == 16u) { if (i == 0u) { g_mal(0u); return no; } x = gV[i - 1u]; r = 3u + g_bits(2u); }
    else if (s == 17u) { r = 3u + g_bits(3u); } else { r = 11u + g_bits(7u); }
    if (i + r > nl + nd) { g_mal(0u); return no; }
    for (var k = 0u; k < r; k++) { gV[i] = x; i++; }
  }
  if (g_bit() > gFin || gV[256] == 0u) { g_mal(0u); return no; }
  return vec2<u32>(nl, nd);
}
// Los k (1–4) bytes de w a la salida
fn g_pon(k: u32, w0: u32) {
  let w = w0 & (NONE >> (32u - 8u * k));
  let a = gO + gOP;
  let s = (a & 3u) << 3u;
  gOW |= w << s;
  if ((a & 3u) + k >= 4u) { ram[a >> 2u] = gOW; gOW = select(0u, w >> ((32u - s) & 31u), s != 0u); }
  if (k == 4u) { gX = gY; gY = w; }
  else { let q = 8u * k; gX = (gX >> q) | (gY << (32u - q)); gY = (gY >> q) | (w << (32u - q)); }
  gOP += k;
}
// La cabecera de un miembro en el byte p de la entrada: (error, byte donde empiezan los datos)
fn g_cabecera(e: vec2<u32>, p: u32) -> vec2<u32> {
  let n = e.y - p;
  if (n == 0u || (n < 2u && rb(e.x + p) == 0x1fu)) { return vec2<u32>(E_EOF, p); }
  if (n < 2u || rb(e.x + p) != 0x1fu || rb(e.x + p + 1u) != 0x8bu) { return vec2<u32>(E_NOGZ, p); }
  if (n < 10u) { return vec2<u32>(E_EOF, p); }
  if (rb(e.x + p + 2u) != 8u) { return vec2<u32>(E_FMT, p); }
  let fl = rb(e.x + p + 3u);
  var q = p + 10u;
  if ((fl & 4u) != 0u) {
    if (q + 2u > e.y) { return vec2<u32>(E_EOF, p); }
    q += 2u + (rb(e.x + q) | (rb(e.x + q + 1u) << 8u));
  }
  if ((fl & 8u) != 0u) { loop { if (q >= e.y) { return vec2<u32>(E_EOF, p); } q++; if (rb(e.x + q - 1u) == 0u) { break; } } }
  if ((fl & 16u) != 0u) { loop { if (q >= e.y) { return vec2<u32>(E_EOF, p); } q++; if (rb(e.x + q - 1u) == 0u) { break; } } }
  if ((fl & 2u) != 0u) { q += 2u; }
  return vec2<u32>(select(0u, E_EOF, q > e.y), q);
}
// Lo que queda después de un miembro: otro miembro (1), nada o ceros (0), o basura (2)
fn despues(e: vec2<u32>, p: u32) -> u32 {
  if (p >= e.y) { return 0u; }
  if (p + 1u < e.y && rb(e.x + p) == 0x1fu && rb(e.x + p + 1u) == 0x8bu) { return 1u; }
  for (var k = p; k < e.y; k++) { if (rb(e.x + k) != 0u) { return 2u; } }
  return 0u;
}

@compute @workgroup_size(64)
fn n_gunzip_prep(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let jb = g * JS;
  if (id.x == 0u) {
    let t = alloc(1024u);
    jst[jb + N_TABLA] = t;
    if (t != NONE) {
      crc_tabla(false);
      for (var i = 0u; i < 256u; i++) {
        var c = TCRC[i];
        ram[t + i] = c;
        for (var k = 1u; k < 4u; k++) { c = TCRC[c & 0xffu] ^ (c >> 8u); ram[t + 256u * k + i] = c; }
      }
    }
  }
  let e = ent_d(g);
  var cap = 0u;
  if (e.y >= 18u) { cap = rw(e.x + e.y - 4u); }
  if (cap > e.y * 1032u + 1024u) { cap = 0u; }   // no puede ser: hay que contar
  let c = alloc(GZ_CX);
  if (c == NONE) { jst[jb + J_ST] = 255u; jst[jb + N_FASE] = 3u; return; }
  jst[jb + N_CTX] = c;
  for (var k = 0u; k < 16u; k++) { ram[c + k] = 0u; }
  ram[c] = (e.x & 3u) * 8u;
  ram[c + 10u] = cap + 264u;
  ram[c + 11u] = 1u;   // la primera vez: con ISIZE
  out_set(g, cap + 264u);
  jst[jb + N_FASE] = select(2u, 3u, jst[jb + J_ST] >= 253u);
}

@compute @workgroup_size(32)
fn n_gunzip(@builtin(global_invocation_id) id: vec3<u32>, @builtin(local_invocation_index) hilo: u32) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let jb = g * JS;
  if (jst[jb + N_FASE] == 3u) { return; }
  let tc = jst[u.base * JS + N_TABLA];
  if (tc == NONE) { jst[jb + J_ST] = 255u; jst[jb + N_FASE] = 3u; return; }
  let e = ent_d(g);
  let c = jst[jb + N_CTX];
  gH = hilo;
  gEsc = jst[jb + N_FASE] == 2u;
  gW0 = e.x >> 2u;
  let b0 = (e.x & 3u) * 8u;
  gFin = b0 + e.y * 8u;
  gO = sal_b(g);
  g_ir(ram[c]);
  gOP = ram[c + 1u];
  var m0 = ram[c + 2u];        // donde empieza la salida de este miembro
  gX = ram[c + 3u]; gY = ram[c + 4u];
  var rem = ram[c + 5u];       // lo que queda de una copia, y su distancia
  var d = ram[c + 6u];
  var est = ram[c + 7u];       // 0 cabecera de miembro, 1 de bloque, 2 con Huffman, 3 guardado, 4 el final (crc)
  var ultimo = ram[c + 8u];
  var q = ram[c + 9u];         // lo que queda de un bloque guardado
  var cap = ram[c + 10u];
  let primera = ram[c + 11u] != 0u;
  var crc = ram[c + 12u];
  var pc = ram[c + 13u];       // hasta dónde va el crc
  let r0 = (gO + gOP) & 3u;
  gOW = select(0u, gY >> ((32u - 8u * r0) & 31u), r0 != 0u);
  var l0 = vec4<u32>(0u); var l1 = l0; var l2 = l0; var l3 = l0;
  var d0 = l0; var d1 = l0; var d2 = l0; var d3 = l0;
  if (est == 2u) {
    let k = c + 16u;
    l0 = vec4<u32>(ram[k], ram[k + 1u], ram[k + 2u], ram[k + 3u]);
    l1 = vec4<u32>(ram[k + 4u], ram[k + 5u], ram[k + 6u], ram[k + 7u]);
    l2 = vec4<u32>(ram[k + 8u], ram[k + 9u], ram[k + 10u], ram[k + 11u]);
    l3 = vec4<u32>(ram[k + 12u], ram[k + 13u], ram[k + 14u], ram[k + 15u]);
    d0 = vec4<u32>(ram[k + 16u], ram[k + 17u], ram[k + 18u], ram[k + 19u]);
    d1 = vec4<u32>(ram[k + 20u], ram[k + 21u], ram[k + 22u], ram[k + 23u]);
    d2 = vec4<u32>(ram[k + 24u], ram[k + 25u], ram[k + 26u], ram[k + 27u]);
    d3 = vec4<u32>(ram[k + 28u], ram[k + 29u], ram[k + 30u], ram[k + 31u]);
    for (var i = 0u; i < 176u; i++) { GZT[gH][i] = ram[c + 48u + i]; }
  }
  gSt = 0u;
  var fin = false;
  var contar = false;
  var it = 0u;
  loop {
    if (it >= GZ_PASO || fin || gSt != 0u) { break; }
    it++;
    var k = 0u; var w = 0u;
    if (rem == 0u) {
      if (est == 2u) {
        var v = reverseBits(g_ve()) >> 16u;
        var l = g_largo(v, l0, l1, l2, l3);
        if (l > 15u) { g_mal(15u); continue; }
        let s = gt(min(((v >> (16u - l)) + gt(GH_BL + l)) & 0xffffu, 287u));
        g_salta(l);
        if (s < 256u) { k = 1u; w = s; }
        else if (s == 256u) { est = 1u; }
        else {
          let ls = s - 257u;
          if (ls >= 29u) { g_mal(0u); continue; }
          var n = 3u + ls;
          if (ls == 28u) { n = 258u; }
          else if (ls >= 4u) { let x = (ls >> 2u) - 1u; n = 3u + ((4u + (ls & 3u)) << x) + g_bits(x); }
          v = reverseBits(g_ve()) >> 16u;
          l = g_largo(v, d0, d1, d2, d3);
          if (l > 15u) { g_mal(15u); continue; }
          let ds = gt(GH_D + (((v >> (16u - l)) + gt(GH_BD + l)) & 31u));
          g_salta(l);
          if (ds >= 30u) { g_mal(0u); continue; }
          d = 1u + ds;
          if (ds >= 4u) { let x = (ds >> 1u) - 1u; d = 1u + ((2u + (ds & 1u)) << x) + g_bits(x); }
          if (g_bit() > gFin || d > gOP - m0) { g_mal(0u); continue; }
          if (gEsc) { rem = n; } else { gOP += n; }
        }
        if (g_bit() > gFin) { gSt = E_EOF; continue; }
      } else if (est == 3u) {
        let hay = (gFin - g_bit()) >> 3u;
        if (q == 0u) { est = 1u; }
        else if (hay == 0u) { gSt = E_EOF; continue; }
        else if (gEsc) { k = min(min(q, hay), 4u); w = g_ve(); g_salta(8u * k); q -= k; }
        else { let n = min(q, hay); g_ir(g_bit() + 8u * n); gOP += n; q -= n; }
      } else if (est == 1u) {
        if (ultimo != 0u) { est = 4u; g_ir((g_bit() + 7u) & ~7u); pc = m0; crc = NONE; continue; }
        ultimo = g_bits(1u);
        let tipo = g_bits(2u);
        if (g_bit() > gFin) { gSt = E_EOF; continue; }
        if (tipo == 3u) { gSt = E_FMT; continue; }
        if (tipo == 0u) {
          g_ir((g_bit() + 7u) & ~7u);
          let x = g_ve();
          g_salta(32u);
          if (g_bit() > gFin) { gSt = E_EOF; continue; }
          if (((x ^ (x >> 16u)) & 0xffffu) != 0xffffu) { gSt = E_FMT; continue; }
          q = x & 0xffffu;
          est = 3u;
          continue;
        }
        it += 600u;   // hacer las tablas cuesta como unas cuantas vueltas
        var nn = vec2<u32>(288u, 30u);
        if (tipo == 1u) {
          for (var s = 0u; s < 288u; s++) { gV[s] = select(select(select(8u, 9u, s >= 144u), 7u, s >= 256u), 8u, s >= 280u); }
          for (var s = 288u; s < 318u; s++) { gV[s] = 5u; }
        } else { nn = g_dinamico(); if (gSt != 0u) { continue; } }
        if (g_tabla(0u, nn.x, 0u, GH_BL) != 0i) { gSt = E_FMT; continue; }
        l0 = vec4<u32>(gLim[0], gLim[1], gLim[2], gLim[3]); l1 = vec4<u32>(gLim[4], gLim[5], gLim[6], gLim[7]);
        l2 = vec4<u32>(gLim[8], gLim[9], gLim[10], gLim[11]); l3 = vec4<u32>(gLim[12], gLim[13], gLim[14], gLim[15]);
        let r = g_tabla(nn.x, nn.y, GH_D, GH_BD);
        if (r < 0i || (r > 0i && tipo == 2u)) { gSt = E_FMT; continue; }
        d0 = vec4<u32>(gLim[0], gLim[1], gLim[2], gLim[3]); d1 = vec4<u32>(gLim[4], gLim[5], gLim[6], gLim[7]);
        d2 = vec4<u32>(gLim[8], gLim[9], gLim[10], gLim[11]); d3 = vec4<u32>(gLim[12], gLim[13], gLim[14], gLim[15]);
        est = 2u;
      } else if (est == 4u) {
        if (gEsc) {
          if (((gO + gOP) & 3u) != 0u) { ram[(gO + gOP) >> 2u] = gOW; }
          let n = min((gOP - pc) >> 2u, 4096u);
          var a = gO + pc;
          for (var i = 0u; i < n; i++) {
            let x = crc ^ rw(a);
            crc = ram[tc + 768u + (x & 0xffu)] ^ ram[tc + 512u + ((x >> 8u) & 0xffu)] ^ ram[tc + 256u + ((x >> 16u) & 0xffu)] ^ ram[tc + (x >> 24u)];
            a += 4u;
          }
          pc += 4u * n;
          it += n;
          if (gOP - pc >= 4u) { continue; }
          for (; pc < gOP; pc++) { crc = ram[tc + ((crc ^ rb(gO + pc)) & 0xffu)] ^ (crc >> 8u); }
        }
        if (g_bit() + 64u > gFin) { gSt = E_EOF; continue; }
        let c2 = g_ve(); g_salta(32u);
        let isz = g_ve(); g_salta(32u);
        if (gEsc && c2 != ~crc) { gSt = E_CRC; continue; }
        if (gEsc && isz != gOP - m0) { gSt = E_LEN; continue; }
        est = 0u;
        let x = despues(e, (g_bit() - b0) >> 3u);
        if (x == 0u) { fin = true; } else if (x == 2u) { gSt = E_BASURA; }
        continue;
      } else {
        let h = g_cabecera(e, (g_bit() - b0) >> 3u);
        if (h.x != 0u) { gSt = select(h.x, E_BASURA, h.x == E_NOGZ && g_bit() > b0); continue; }
        g_ir(b0 + 8u * h.y);
        m0 = gOP;
        ultimo = 0u;
        est = 1u;
        continue;
      }
    }
    if (rem > 0u) {   // una copia: hasta 4 bytes por vuelta
      k = min(rem, 4u);
      if (d >= 8u) { w = rw(gO + gOP - d); }
      else if (d > 4u) { let x = 8u * (8u - d); w = (gX >> x) | (gY << (32u - x)); }
      else if (d == 4u) { w = gY; }
      else {
        let x = gY >> (8u * (4u - d));
        w = x | (x << (8u * d));
        if (d == 1u) { w |= w << 16u; }
      }
      rem -= k;
    }
    if (k > 0u) {
      if (!gEsc) { gOP += k; continue; }
      if (gOP + k > cap) { contar = true; break; }
      g_pon(k, w);
    }
  }
  if (contar || (!gEsc && (fin || gSt != 0u))) {
    // No cabe en lo reservado: a contar. O ya se ha contado: otra vez, con ese tamaño
    if (contar && !primera) { jst[jb + J_ST] = E_LEN; jst[jb + N_FASE] = 3u; return; }
    if (!contar) { cap = gOP + 264u; }
    let o = job[g * JW + 1u];
    dsc[o * 4u + 1u] = 0u;
    dsc[o * 4u + 3u] = 1u;
    if (!contar) { out_set(g, cap); }
    for (var k = 0u; k < 16u; k++) { ram[c + k] = 0u; }
    ram[c] = b0;
    ram[c + 10u] = cap;
    jst[jb + N_FASE] = select(select(2u, 1u, contar), 3u, jst[jb + J_ST] >= 253u);
    return;
  }
  if (gEsc && ((gO + gOP) & 3u) != 0u) { ram[(gO + gOP) >> 2u] = gOW; }
  if (fin || gSt != 0u) {
    jst[jb + J_ST] = gSt;
    jst[jb + N_FASE] = 3u;
    out_menos(g, gOP);
    return;
  }
  ram[c] = g_bit(); ram[c + 1u] = gOP; ram[c + 2u] = m0; ram[c + 3u] = gX; ram[c + 4u] = gY;
  ram[c + 5u] = rem; ram[c + 6u] = d; ram[c + 7u] = est; ram[c + 8u] = ultimo; ram[c + 9u] = q;
  ram[c + 12u] = crc; ram[c + 13u] = pc;
  if (est == 2u) {
    let k = c + 16u;
    for (var i = 0u; i < 4u; i++) {
      ram[k + i] = l0[i]; ram[k + 4u + i] = l1[i]; ram[k + 8u + i] = l2[i]; ram[k + 12u + i] = l3[i];
      ram[k + 16u + i] = d0[i]; ram[k + 20u + i] = d1[i]; ram[k + 24u + i] = d2[i]; ram[k + 28u + i] = d3[i];
    }
    for (var i = 0u; i < 176u; i++) { ram[c + 48u + i] = GZT[gH][i]; }
  }
}
// El último paso: lo que no ha acabado en las pasadas que había
@compute @workgroup_size(64)
fn n_gunzip_fin(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  if (jst[g * JS + N_FASE] == 3u) { return; }
  jst[g * JS + J_ST] = E_LARGO;
  out_menos(g, 0u);
}

// ---------------------------------------------------------------- base64 -d (como GNU coreutils 9.12: los '\n' no
// cuentan; el relleno cierra un grupo y puede seguir otro; el último grupo puede ir sin relleno; si algo no
// vale, sale lo descodificado hasta ahí, incluido el grupo a medias de 2 o 3 letras, y el código es 1).
// w3 1: -i (lo que no es del alfabeto, fuera). Dos vueltas: contar y comprobar; luego escribir
const E_B64 = 237u;
fn b64v(c: u32) -> u32 {
  if (c >= 65u && c <= 90u) { return c - 65u; }
  if (c >= 97u && c <= 122u) { return c - 71u; }
  if (c >= 48u && c <= 57u) { return c + 4u; }
  if (c == 43u) { return 62u; }
  if (c == 47u) { return 63u; }
  if (c == 61u) { return 64u; }
  return 99u;
}
var<private> b64_mal: bool;
// Los q (2 o 3) primeros de un grupo a medias: q - 1 bytes
fn b64_medio(acc: u32, q: u32, escribe: bool) -> u32 {
  if (q < 2u) { return 0u; }
  let x = acc << (6u * (4u - q));
  if (escribe) { wb_put(x >> 16u); if (q == 3u) { wb_put(x >> 8u); } }
  return q - 1u;
}
// Devuelve los bytes que salen y deja en b64_mal si la entrada no vale; si escribe, los pone con wb_put
fn b64d(e: vec2<u32>, ign: bool, escribe: bool) -> u32 {
  var q = 0u; var acc = 0u; var pad = 0u; var n = 0u;
  b64_mal = false;
  for (var i = 0u; i < e.y; i++) {
    let c = rb(e.x + i);
    if (c == 10u) { continue; }
    let v = b64v(c);
    if (v == 99u) { if (ign) { continue; } b64_mal = true; return n + b64_medio(acc, q, escribe); }
    if (v == 64u) {
      if (q < 2u) { b64_mal = true; return n; }
      pad++;
      if (q + pad == 4u) { n += b64_medio(acc, q, escribe); q = 0u; acc = 0u; pad = 0u; }
    } else {
      if (pad > 0u) { b64_mal = true; return n + b64_medio(acc, q, escribe); }
      acc = (acc << 6u) | v;
      q++;
      if (q == 4u) {
        if (escribe) { wb_put(acc >> 16u); wb_put(acc >> 8u); wb_put(acc); }
        n += 3u;
        q = 0u; acc = 0u;
      }
    }
  }
  if (pad > 0u || q == 1u) { b64_mal = true; }
  return n + b64_medio(acc, q, escribe);
}
@compute @workgroup_size(64)
fn n_b64d(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let e = ent_d(g);
  let ign = job[g * JW + 3u] != 0u;
  let n = b64d(e, ign, false);
  out_set(g, n);
  if (jst[g * JS + J_ST] != 0u) { return; }
  if (b64_mal) { jst[g * JS + J_ST] = E_B64; }
  wb_start(sal_b(g));
  _ = b64d(e, ign, true);
  _ = wb_end();
}

// ---------------------------------------------------------------- gzip -c en paralelo (deflate propio; un gzip
// válido, con otros bytes que GNU). La cabecera, como GNU: nombre y fecha (args, w3); con -n, sin ellos.
// Cada fichero va en segmentos de 64 KB, uno por bloque deflate con su Huffman. Un bloque que no es el
// último acaba en un bloque guardado vacío (como un sync flush) y 0–3 más, para que el siguiente empiece
// en una palabra entera: cada segmento escribe lo suyo sin tocar lo de los otros.
//   n_gzp_prep   (un hilo por trabajo)     memoria, segmentos
//   n_gzp_lz     (256 hilos por segmento)  coincidencias y elección (en la memoria de trabajo)
//   n_gzp_huf    (un hilo por segmento)    Huffman, tamaño, crc del segmento
//   n_gzp_jun    (un hilo por trabajo)     sitio de cada segmento, la salida, la cabecera, el crc
//   n_gzp_cod    (un hilo por segmento)    los bits (y el último, el final del gzip)
// Memoria de un trabajo (W, en palabras): símbolos (uno por posición como mucho), y por segmento un
// registro de PZ_R palabras: frecuencias (288 + 32), longitudes de los códigos (340), y datos (PZ_M + …).
// Símbolo: < 256 literal; si no, 1<<31 | índice de longitud<<26 | extra<<21 | código de distancia<<16 | extra
const PZ_S = 65536u;
const PZ_R = 1024u;
const PZ_L = 320u;    // longitudes, en el registro
const PZ_M = 1000u;   // datos: +0 símbolos, +1 bytes, +2 crc, +3 dónde empieza, +4 hlit, +5 hdist, +6 hclen, +7 guardados de relleno
const N_SEG = 25u;
const N_CRC = 26u;
const N_HDR = 27u;

fn pz_hdr(g: u32) -> u32 { let nom = job[job[g * JW + 2u]]; return 10u + select(0u, nom + 1u, nom > 0u); }

@compute @workgroup_size(64)
fn n_gzp_prep(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let jb = g * JS;
  let n = ent_d(g).y;
  let ns = max(1u, (n + PZ_S - 1u) / PZ_S);
  let w = alloc(n + ns * PZ_R);
  if (w == NONE) { jst[jb + J_ST] = 255u; return; }
  jst[jb + N_CTX] = w;
  jst[jb + N_SEG] = ns;
  jst[jb + N_HDR] = pz_hdr(g);
  atomicMax(&ctl[6], ns * 64u);
  atomicMax(&ctl[7], ns);
}

var<workgroup> PZHT: array<atomic<u32>, 4096>;
var<workgroup> PZLD: array<u32, 256>;
var<workgroup> PZTK: array<u32, 256>;
var<workgroup> PZHH: array<u32, 256>;
var<workgroup> PZFL: array<u32, 288>;
var<workgroup> PZFD: array<u32, 32>;
var<workgroup> PZN: u32;
var<workgroup> PZW: u32;
var<workgroup> PZCAR: u32;
var<workgroup> PZNT: u32;

fn pz_largo(a: u32, b: u32, maxl: u32) -> u32 {
  var k = 0u;
  loop {
    if (k + 4u > maxl) { break; }
    let x = rw(a + k) ^ rw(b + k);
    if (x != 0u) { return k + (countTrailingZeros(x) >> 3u); }
    k += 4u;
  }
  loop { if (k >= maxl || rb(a + k) != rb(b + k)) { break; } k++; }
  return k;
}
fn pz_hash(a: u32) -> u32 { return ((rw(a) & 0xffffffu) * 0x9e3779b1u) >> 20u; }

@compute @workgroup_size(256)
fn n_gzp_lz(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) t: u32) {
  let g = u.base + wid.y;
  let jb = g * JS;
  let sg = wid.x;
  if (t == 0u) {
    var w = NONE;
    if (jst[jb + J_ST] == 0u && sg < jst[jb + N_SEG]) { w = jst[jb + N_CTX]; }
    PZW = w;
    PZN = ent_d(g).y;
    PZCAR = sg * PZ_S; PZNT = 0u;
  }
  for (var k = t; k < 4096u; k += 256u) { atomicStore(&PZHT[k], 0u); }
  for (var k = t; k < 288u; k += 256u) { PZFL[k] = 0u; }
  if (t < 32u) { PZFD[t] = 0u; }
  let w = workgroupUniformLoad(&PZW);
  if (w == NONE) { return; }
  let n = workgroupUniformLoad(&PZN);
  let base = ent_d(g).x;
  let s0 = sg * PZ_S;
  let s1 = min(n, s0 + PZ_S);
  // los 32 KB de antes (del segmento anterior): también se puede apuntar a ellos
  let a0 = select(0u, s0 - 32768u, s0 > 32768u);
  for (var q = a0 + t; q < s0; q += 256u) { if (q + 3u <= n) { atomicMax(&PZHT[pz_hash(base + q)], q + 1u); } }
  workgroupBarrier();
  for (var c = s0; c < s1; c += 256u) {
    let p = c + t;
    var h = NONE;
    if (p + 3u <= s1) { h = pz_hash(base + p); }
    PZHH[t] = h;
    workgroupBarrier();
    var best = 0u;
    var tk = 0u;
    if (p < s1) { tk = rb(base + p); }
    if (h != NONE) {
      let maxl = min(258u, s1 - p);
      var bl = 0u; var bd = 0u;
      let c1 = atomicLoad(&PZHT[h]);
      if (c1 != 0u && p - (c1 - 1u) <= 32768u) {
        let l = pz_largo(base + p, base + c1 - 1u, maxl);
        if (l > bl) { bl = l; bd = p - (c1 - 1u); }
      }
      var vistos = 0u;
      var j = t;
      loop {
        if (j == 0u || vistos >= 2u) { break; }
        j--;
        if (PZHH[j] == h) {
          vistos++;
          let l = pz_largo(base + p, base + c + j, maxl);
          if (l > bl) { bl = l; bd = t - j; }
        }
      }
      if (bl >= 3u) {
        best = (bl << 16u) | bd;
        let ll = bl - 3u;
        var li = ll;
        if (ll == 255u) { li = 28u; } else if (ll >= 8u) { let b = firstLeadingBit(ll); li = 4u * (b - 1u) + ((ll >> (b - 2u)) & 3u); }
        let dd = bd - 1u;
        var di = dd;
        if (dd >= 4u) { let b = firstLeadingBit(dd); di = 2u * b + ((dd >> (b - 1u)) & 1u); }
        tk = 0x80000000u | (li << 26u) | ((bl - Z_LBASE[li]) << 21u) | (di << 16u) | (bd - Z_DBASE[di]);
      }
    }
    PZLD[t] = best;
    PZTK[t] = tk;
    workgroupBarrier();
    if (h != NONE) { atomicMax(&PZHT[h], p + 1u); }
    if (t == 0u) {
      var i = PZCAR;
      var nt = PZNT;
      let fin = min(c + 256u, s1);
      loop {
        if (i >= fin) { break; }
        var l = PZLD[i - c] >> 16u;
        if (l >= 3u && i + 1u < fin && (PZLD[i + 1u - c] >> 16u) > l) { l = 0u; }
        let x = PZTK[i - c];
        if (l >= 3u) {
          ram[w + s0 + nt] = x;
          PZFL[257u + ((x >> 26u) & 31u)] += 1u;
          PZFD[(x >> 16u) & 31u] += 1u;
          i += l;
        } else {
          let b = select(x, rb(base + i), x >= 256u);   // si la coincidencia se descartó, el byte
          ram[w + s0 + nt] = b;
          PZFL[b] += 1u;
          i++;
        }
        nt++;
      }
      PZCAR = i; PZNT = nt;
    }
    workgroupBarrier();
  }
  // las frecuencias y los símbolos, al registro del segmento
  let r = w + n + sg * PZ_R;
  for (var k = t; k < 288u; k += 256u) { ram[r + k] = select(PZFL[k], 1u, k == 256u); }
  if (t < 32u) { ram[r + 288u + t] = PZFD[t]; }
  if (t == 0u) { ram[r + PZ_M] = PZNT; }
}

// Huffman con longitud máxima: HF (frecuencias, ns símbolos) → HL. Si pasa de lim, frecuencias a la mitad
var<private> HF: array<u32, 320>;
var<private> HL: array<u32, 320>;
var<private> HN: array<u32, 640>;
var<private> HP: array<u32, 640>;
var<private> HQ: array<u32, 320>;
var<private> HQN: u32;
fn hq_menor(a: u32, b: u32) -> bool { return HN[a] < HN[b] || (HN[a] == HN[b] && a < b); }
fn hq_push(x: u32) {
  var k = HQN;
  HQN++;
  loop {
    if (k == 0u) { break; }
    let pa = (k - 1u) / 2u;
    if (!hq_menor(x, HQ[pa])) { break; }
    HQ[k] = HQ[pa];
    k = pa;
  }
  HQ[k] = x;
}
fn hq_pop() -> u32 {
  let r = HQ[0];
  HQN--;
  let x = HQ[HQN];
  var k = 0u;
  loop {
    var c = 2u * k + 1u;
    if (c >= HQN) { break; }
    if (c + 1u < HQN && hq_menor(HQ[c + 1u], HQ[c])) { c++; }
    if (!hq_menor(HQ[c], x)) { break; }
    HQ[k] = HQ[c];
    k = c;
  }
  HQ[k] = x;
  return r;
}
fn pz_huff(ns: u32, lim: u32) {
  for (var vuelta = 0u; vuelta < 20u; vuelta++) {
    HQN = 0u;
    for (var i = 0u; i < ns; i++) { HL[i] = 0u; HN[i] = HF[i]; if (HF[i] > 0u) { hq_push(i); } }
    if (HQN == 0u) { return; }
    if (HQN == 1u) { HL[HQ[0]] = 1u; return; }
    var k = ns;
    loop {
      if (HQN <= 1u) { break; }
      let a = hq_pop();
      let b = hq_pop();
      HN[k] = HN[a] + HN[b];
      HP[a] = k; HP[b] = k;
      hq_push(k);
      k++;
    }
    let raiz = k - 1u;
    HN[raiz] = 0u;   // de aquí en adelante, en los nodos de dentro, la profundidad
    var j = raiz;
    loop { if (j <= ns) { break; } j--; HN[j] = HN[HP[j]] + 1u; }
    var maxl = 0u;
    for (var i = 0u; i < ns; i++) { if (HF[i] > 0u) { HL[i] = HN[HP[i]] + 1u; maxl = max(maxl, HL[i]); } }
    if (maxl <= lim) { return; }
    for (var i = 0u; i < ns; i++) { if (HF[i] > 0u) { HF[i] = (HF[i] >> 1u) | 1u; } }
  }
}
// Al menos dos símbolos (si no, el árbol no queda completo)
fn pz_dos(ns: u32) {
  var c = 0u; var s = 0u;
  for (var i = 0u; i < ns; i++) { if (HF[i] > 0u) { c++; s = i; } }
  if (c == 0u) { HF[0] = 1u; HF[1] = 1u; } else if (c == 1u) { HF[select(0u, 1u, s == 0u)] = 1u; }
}
// Longitudes en PLN[o..o+ns) → códigos (ya del revés: se escriben del bit bajo al alto) en PCO
var<private> PLN: array<u32, 340>;
var<private> PCO: array<u32, 340>;
fn pz_canon(o: u32, ns: u32) {
  var cnt: array<u32, 16>;
  var nx: array<u32, 16>;
  for (var i = 0u; i < ns; i++) { cnt[PLN[o + i]]++; }
  cnt[0] = 0u;
  var code = 0u;
  for (var b = 1u; b < 16u; b++) { code = (code + cnt[b - 1u]) << 1u; nx[b] = code; }
  for (var i = 0u; i < ns; i++) {
    let l = PLN[o + i];
    if (l > 0u) { PCO[o + i] = reverseBits(nx[l]) >> (32u - l); nx[l]++; }
  }
}
var<private> BWB: u32;
var<private> BWN: u32;
fn pon_bits(v: u32, n: u32) {
  BWB |= v << BWN;
  BWN += n;
  loop { if (BWN < 8u) { break; } wb_put(BWB & 0xffu); BWB >>= 8u; BWN -= 8u; }
}
var<private> CS: array<u32, 320>;
var<private> NCS: u32;
const PZ_D = 288u;   // en PLN/PCO: literales y longitudes 0..285, distancias desde 288, longitudes de códigos desde 320
const PZ_C = 320u;
// Las longitudes del bloque, comprimidas con 16 (repite la anterior), 17 y 18 (ceros), en CS; sus
// frecuencias en HF[0..19)
fn pz_rle(hlit: u32, hdist: u32) {
  for (var k = 0u; k < 19u; k++) { HF[k] = 0u; }
  NCS = 0u;
  let T = hlit + hdist;
  var i = 0u;
  loop {
    if (i >= T) { break; }
    let v = PLN[select(PZ_D + i - hlit, i, i < hlit)];
    var r = 1u;
    loop { if (i + r >= T) { break; } if (PLN[select(PZ_D + i + r - hlit, i + r, i + r < hlit)] != v) { break; } r++; }
    i += r;
    if (v == 0u) {
      loop { if (r < 11u) { break; } let q = min(r, 138u); CS[NCS] = 18u | ((q - 11u) << 8u); NCS++; HF[18]++; r -= q; }
      if (r >= 3u) { CS[NCS] = 17u | ((r - 3u) << 8u); NCS++; HF[17]++; r = 0u; }
    } else {
      CS[NCS] = v; NCS++; HF[v]++; r--;
      loop { if (r < 3u) { break; } let q = min(r, 6u); CS[NCS] = 16u | ((q - 3u) << 8u); NCS++; HF[16]++; r -= q; }
    }
    for (var q = 0u; q < r; q++) { CS[NCS] = v; NCS++; HF[v]++; }
  }
}
fn pz_crc(a: u32, n: u32) -> u32 {
  var c = 0xffffffffu;
  var i = 0u;
  for (; i + 4u <= n; i += 4u) {
    let w = rw(a + i);
    c = TCRC[(c ^ w) & 0xffu] ^ (c >> 8u);
    c = TCRC[(c ^ (w >> 8u)) & 0xffu] ^ (c >> 8u);
    c = TCRC[(c ^ (w >> 16u)) & 0xffu] ^ (c >> 8u);
    c = TCRC[(c ^ (w >> 24u)) & 0xffu] ^ (c >> 8u);
  }
  for (; i < n; i++) { c = TCRC[(c ^ rb(a + i)) & 0xffu] ^ (c >> 8u); }
  return ~c;
}

@compute @workgroup_size(64)
fn n_gzp_huf(@builtin(global_invocation_id) id: vec3<u32>) {
  let S = max(atomicLoad(&ctl[7]), 1u);
  if (id.x >= u.n * S) { return; }
  let g = u.base + id.x / S;
  let jb = g * JS;
  let sg = id.x % S;
  if (jst[jb + J_ST] != 0u || sg >= jst[jb + N_SEG]) { return; }
  let e = ent_d(g);
  let n = e.y;
  let w = jst[jb + N_CTX];
  let r = w + n + sg * PZ_R;
  let s0 = sg * PZ_S;
  let s1 = min(n, s0 + PZ_S);
  let ultimo = sg + 1u == jst[jb + N_SEG];
  crc_tabla(false);
  ram[r + PZ_M + 2u] = pz_crc(e.x + s0, s1 - s0);
  if (n == 0u) { ram[r + PZ_M + 1u] = 2u; return; }   // vacío: un bloque fijo vacío (03 00), como GNU
  for (var k = 0u; k < 286u; k++) { HF[k] = ram[r + k]; }
  pz_huff(286u, 15u);
  for (var k = 0u; k < 286u; k++) { PLN[k] = HL[k]; }
  for (var k = 0u; k < 30u; k++) { HF[k] = ram[r + 288u + k]; }
  pz_dos(30u);
  pz_huff(30u, 15u);
  for (var k = 0u; k < 30u; k++) { PLN[PZ_D + k] = HL[k]; }
  var hlit = 286u; loop { if (hlit <= 257u || PLN[hlit - 1u] != 0u) { break; } hlit--; }
  var hdist = 30u; loop { if (hdist <= 1u || PLN[PZ_D + hdist - 1u] != 0u) { break; } hdist--; }
  pz_rle(hlit, hdist);
  pz_dos(19u);
  pz_huff(19u, 7u);
  for (var k = 0u; k < 19u; k++) { PLN[PZ_C + k] = HL[k]; }
  var hclen = 19u; loop { if (hclen <= 4u || PLN[PZ_C + Z_ORDEN[hclen - 1u]] != 0u) { break; } hclen--; }
  var bits = 3u + 14u + 3u * hclen;
  for (var k = 0u; k < NCS; k++) {
    let s = CS[k] & 0xffu;
    bits += PLN[PZ_C + s] + select(select(select(0u, 7u, s == 18u), 3u, s == 17u), 2u, s == 16u);
  }
  for (var k = 0u; k < 286u; k++) { bits += ram[r + k] * PLN[k]; }
  for (var k = 0u; k < 29u; k++) { bits += ram[r + 257u + k] * Z_LEXT[k]; }
  for (var k = 0u; k < 30u; k++) { bits += ram[r + 288u + k] * (PLN[PZ_D + k] + Z_DEXT[k]); }
  var bytes = (bits + 7u) / 8u;
  var pad = 0u;
  if (!ultimo) {
    // un bloque guardado vacío (3 bits, al byte, 00 00 ff ff) y los que hagan falta para acabar en palabra
    bytes = (bits + 3u + 7u) / 8u + 4u;
    let inicio = select(0u, jst[jb + N_HDR], sg == 0u);
    pad = (4u - ((inicio + bytes) & 3u)) & 3u;
    bytes += 5u * pad;
  }
  for (var k = 0u; k < 340u; k++) { ram[r + PZ_L + k] = select(PLN[k], 0u, k >= 339u); }
  ram[r + PZ_M + 1u] = bytes;
  ram[r + PZ_M + 4u] = hlit; ram[r + PZ_M + 5u] = hdist; ram[r + PZ_M + 6u] = hclen; ram[r + PZ_M + 7u] = pad;
}

// crc32_combine (como zlib): multiplicar módulo el polinomio, y x^(2^k)
fn pz_mult(a: u32, b0: u32) -> u32 {
  var m = 0x80000000u; var p = 0u; var b = b0;
  loop {
    if ((a & m) != 0u) { p ^= b; if ((a & (m - 1u)) == 0u) { break; } }
    m >>= 1u;
    if (m == 0u) { break; }
    b = select(b >> 1u, (b >> 1u) ^ 0xedb88320u, (b & 1u) != 0u);
  }
  return p;
}
fn pz_combina(c1: u32, c2: u32, len2: u32) -> u32 {
  // x^(8·len2) módulo P
  var x2 = 0x40000000u;   // x^1
  var p = 0x80000000u;    // 1
  var n = len2;
  for (var k = 0u; k < 3u; k++) { x2 = pz_mult(x2, x2); }   // x^8
  loop {
    if (n == 0u) { break; }
    if ((n & 1u) != 0u) { p = pz_mult(x2, p); }
    n >>= 1u;
    x2 = pz_mult(x2, x2);
  }
  return pz_mult(p, c1) ^ c2;
}

@compute @workgroup_size(64)
fn n_gzp_jun(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let jb = g * JS;
  if (jst[jb + J_ST] != 0u) { return; }
  let n = ent_d(g).y;
  let w = jst[jb + N_CTX];
  let ns = jst[jb + N_SEG];
  let hdr = jst[jb + N_HDR];
  var o = hdr;
  var crc = 0u;
  for (var s = 0u; s < ns; s++) {
    let r = w + n + s * PZ_R;
    ram[r + PZ_M + 3u] = o;
    o += ram[r + PZ_M + 1u];
    let l = min(n, (s + 1u) * PZ_S) - s * PZ_S;
    crc = select(pz_combina(crc, ram[r + PZ_M + 2u], l), ram[r + PZ_M + 2u], s == 0u);
  }
  jst[jb + N_CRC] = crc;
  out_set(g, o + 8u);
  if (jst[jb + J_ST] != 0u) { return; }
  let A = job[g * JW + 2u];
  let mt = job[g * JW + 3u];
  wb_start(sal_b(g));
  wb_put(0x1fu); wb_put(0x8bu); wb_put(8u); wb_put(select(0u, 8u, job[A] > 0u));
  wb_put(mt); wb_put(mt >> 8u); wb_put(mt >> 16u); wb_put(mt >> 24u); wb_put(0u); wb_put(3u);
  if (job[A] > 0u) { wb_texto(A); wb_put(0u); }
  _ = wb_end();
}

fn wb_desde(b: u32) { wb_a = b >> 2u; wb_n = b & 3u; wb_w = ram[wb_a] & ((1u << (wb_n * 8u)) - 1u); }

@compute @workgroup_size(64)
fn n_gzp_cod(@builtin(global_invocation_id) id: vec3<u32>) {
  let S = max(atomicLoad(&ctl[7]), 1u);
  if (id.x >= u.n * S) { return; }
  let g = u.base + id.x / S;
  let jb = g * JS;
  let sg = id.x % S;
  if (jst[jb + J_ST] != 0u || sg >= jst[jb + N_SEG]) { return; }
  let n = ent_d(g).y;
  let w = jst[jb + N_CTX];
  let r = w + n + sg * PZ_R;
  let s0 = sg * PZ_S;
  let ultimo = sg + 1u == jst[jb + N_SEG];
  wb_desde(sal_b(g) + ram[r + PZ_M + 3u]);
  BWB = 0u; BWN = 0u;
  if (n == 0u) {
    pon_bits(3u, 10u);   // BFINAL, fijo, y el fin de bloque (siete ceros)
  } else {
    let hlit = ram[r + PZ_M + 4u]; let hdist = ram[r + PZ_M + 5u]; let hclen = ram[r + PZ_M + 6u];
    for (var k = 0u; k < 340u; k++) { PLN[k] = ram[r + PZ_L + k]; }
    pz_rle(hlit, hdist);
    pz_canon(0u, 286u); pz_canon(PZ_D, 30u); pz_canon(PZ_C, 19u);
    pon_bits(select(0u, 1u, ultimo), 1u); pon_bits(2u, 2u);
    pon_bits(hlit - 257u, 5u); pon_bits(hdist - 1u, 5u); pon_bits(hclen - 4u, 4u);
    for (var k = 0u; k < hclen; k++) { pon_bits(PLN[PZ_C + Z_ORDEN[k]], 3u); }
    for (var k = 0u; k < NCS; k++) {
      let s = CS[k] & 0xffu;
      pon_bits(PCO[PZ_C + s], PLN[PZ_C + s]);
      if (s == 16u) { pon_bits(CS[k] >> 8u, 2u); } else if (s == 17u) { pon_bits(CS[k] >> 8u, 3u); } else if (s == 18u) { pon_bits(CS[k] >> 8u, 7u); }
    }
    let nt = ram[r + PZ_M];
    for (var j = 0u; j < nt; j++) {
      let x = ram[w + s0 + j];
      if (x < 256u) { pon_bits(PCO[x], PLN[x]); continue; }
      let li = (x >> 26u) & 31u;
      pon_bits(PCO[257u + li], PLN[257u + li]);
      pon_bits((x >> 21u) & 31u, Z_LEXT[li]);
      let di = (x >> 16u) & 31u;
      pon_bits(PCO[PZ_D + di], PLN[PZ_D + di]);
      pon_bits(x & 0x1fffu, Z_DEXT[di]);
    }
    pon_bits(PCO[256], PLN[256]);
    if (!ultimo) {
      pon_bits(0u, 3u);   // guardado, vacío: al byte y 00 00 ff ff
      if (BWN > 0u) { pon_bits(0u, 8u - BWN); }
      wb_put(0u); wb_put(0u); wb_put(0xffu); wb_put(0xffu);
      for (var k = 0u; k < ram[r + PZ_M + 7u]; k++) { wb_put(0u); wb_put(0u); wb_put(0u); wb_put(0xffu); wb_put(0xffu); }
    }
  }
  if (BWN > 0u) { wb_put(BWB); }
  if (ultimo) {
    let c = jst[jb + N_CRC];
    for (var k = 0u; k < 4u; k++) { wb_put(c >> (8u * k)); }
    for (var k = 0u; k < 4u; k++) { wb_put(n >> (8u * k)); }
  }
  _ = wb_end();
}
