// Órdenes de Linux nativas en la GPU (docs/architecture.md). Cada orden trabaja a la vez para todas las
// sesiones que la piden: un trabajo (job) por sesión y, dentro de cada trabajo, muchos hilos.
//
// Memoria: `mem` es un solo búfer. Los bytes 0..255 valen 0..255 (segmentos de un byte: el '\n', el
// delimitador de cut). El montón (los ficheros) lo reparte el anfitrión, alineado a 16 bytes. Las
// tuberías van aparte (de AR0 a AR1): el sitio de cada salida lo coge la GPU cuando sabe cuánto
// ocupa (out_set), y se vacía en cada ronda. Desde la palabra SCR0 está la memoria de trabajo de cada
// grupo de trabajos: la piden los núcleos con alloc() y se vacía antes de cada grupo.
//
// El anfitrión no sabe cuánto ocupa cada entrada ni cada salida: los núcleos que van por trozos, por
// palabras o por la salida se lanzan con dispatchWorkgroupsIndirect, con los tamaños que deja `pasos`.
//
// Casi todas las salidas se hacen igual: la orden decide trozos de la entrada (segmentos: de dónde y
// cuántos bytes), scanj suma las longitudes y gather copia, un hilo por cada 32 bytes de la salida,
// sin carreras. Así salen cat, grep, sort, uniq, cut, head, tail y tr -d/-s.

override SCR0: u32 = 0u;   // memoria de trabajo: de la palabra SCR0
override SCR1: u32 = 0u;   // a la SCR1
override AR0: u32 = 0u;    // tuberías: del byte AR0
override AR1: u32 = 0u;    // al AR1
override TABW: u32 = 0u;   // palabras de `tab` (las tablas de awk)
const IND_TROZOS: u32 = 2000u;   // en `ind`: cuántos grupos lanzar por trozo de la entrada,
const IND_PALABRAS: u32 = 2001u; // por palabra de la entrada
const IND_SALIDA: u32 = 2002u;   // y por 32 bytes de la salida
const IND_PLANO: u32 = 2003u;    // y por (trabajo, palabra), todo seguido
const CH: u32 = 256u;      // bytes de la entrada por hilo
const JW: u32 = 16u;       // palabras de cada trabajo en `job`
const JS: u32 = 40u;       // palabras del estado de cada trabajo en `jst` (awk: 20 NR, 21 sumas tocadas, 22.. sumas)
const NONE: u32 = 0xffffffffu;
const NLF: u32 = 0x80000000u;   // en el origen de un segmento: le sigue un '\n' que no está en memoria
const BLK: u32 = 1024u;    // elementos que ordena un grupo de hilos en su memoria compartida

// Estado de cada trabajo (jst)
const J_LEN = 0u;     // bytes de la entrada
const J_NCH = 1u;     // trozos de CH bytes
const J_NL = 2u;      // saltos de línea
const J_NLINES = 3u;  // líneas (con la última sin '\n', si la hay)
const J_CNT = 4u;     // por trozo: saltos de línea; luego, la primera línea que acaba en él
const J_LINES = 5u;   // dónde empieza cada línea (y una más: la longitud)
const J_SRC = 6u;     // segmentos: origen (byte, con NLF)
const J_DST = 7u;     // segmentos: longitud; luego, dónde empieza en la salida
const J_NSEG = 8u;
const J_EXTRA = 9u;   // texto propio (números de grep -n, uniq -c) o lo que deja tr
const J_ST = 10u;     // código de salida; 255: sin memoria de trabajo, 254: salida demasiado grande
const J_P = 11u;      // sort: elementos (potencia de 2)
const J_SORT = 12u;   // sort: (clave alta, clave baja, línea) por elemento
const J_RUN = 13u;    // uniq: comienzo de cada tanda de líneas iguales
const J_AUX = 14u;    // uniq: línea en que empieza cada tanda
const J_OFF = 15u;    // byte en que empieza la entrada
const J_NRUN = 16u;
const J_SEGC = 17u;   // sed, awk: segmentos de cada trozo (luego, dónde empiezan)
const J_LIST = 18u;   // sed, awk: la lista de segmentos de cada trozo
const J_RNG = 19u;    // sed, awk: estados de los rangos al empezar cada trozo

struct U { base: u32, n: u32, a: u32, b: u32, c: u32, d: u32, e: u32, f: u32 }
@group(0) @binding(0) var<storage, read_write> mem: array<u32>;
@group(0) @binding(1) var<storage, read> job: array<u32>;
@group(0) @binding(2) var<storage, read_write> jst: array<u32>;
@group(0) @binding(3) var<storage, read_write> ctl: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> dsc: array<u32>;   // por flujo: byte, longitud, capacidad, 1 = sitio en las tuberías
@group(0) @binding(5) var<uniform> u: U;
@group(0) @binding(6) var<storage, read_write> tab: array<atomic<u32>>;   // tablas de awk (ctl[3]: lo ocupado)
@group(1) @binding(0) var<storage, read_write> ind: array<u32>;   // tamaños de los pasos indirectos

// ---------------------------------------------------------------- comunes

fn rb(a: u32) -> u32 { return (mem[a >> 2u] >> ((a & 3u) << 3u)) & 0xffu; }
fn rw(a: u32) -> u32 {   // 4 bytes desde cualquier byte
  let i = a >> 2u;
  let sh = (a & 3u) << 3u;
  if (sh == 0u) { return mem[i]; }
  return (mem[i] >> sh) | (mem[i + 1u] << (32u - sh));
}
fn alloc(w: u32) -> u32 {
  let o = atomicAdd(&ctl[0], w);
  if (o + w > SCR1 - SCR0 || o + w < o) { atomicOr(&ctl[1], 1u); return NONE; }
  return SCR0 + o;
}
fn isws(b: u32) -> bool { return b == 32u || (b >= 9u && b <= 13u); }
fn falla(jb: u32) {   // sin memoria de trabajo: el trabajo no hace nada más
  jst[jb + J_ST] = 255u; jst[jb + J_NCH] = 0u; jst[jb + J_NLINES] = 0u; jst[jb + J_NSEG] = 0u; jst[jb + J_LEN] = 0u;
}
fn out_cap(g: u32) -> u32 { return dsc[job[g * JW + 1u] * 4u + 2u]; }
// La longitud de la salida; si va a las tuberías, coge ahí su sitio. ctl: 5 la salida más larga, 8 lo
// ocupado de las tuberías en esta ronda.
fn out_set(g: u32, n: u32) { out_set_d(g, job[g * JW + 1u], n); }
fn out_set_d(g: u32, o: u32, n: u32) {
  var m = n;
  if ((dsc[o * 4u + 3u] & 1u) != 0u) {
    let a = (m + 15u) & ~15u;
    let off = atomicAdd(&ctl[8], a);
    if (off + a > AR1 - AR0 || off + a < off) {
      atomicOr(&ctl[1], 4u); jst[g * JS + J_ST] = 253u; m = 0u; dsc[o * 4u] = AR0; dsc[o * 4u + 2u] = 0u;
    } else { dsc[o * 4u] = AR0 + off; dsc[o * 4u + 2u] = a; }
    dsc[o * 4u + 3u] = 0u;
  } else if (m > dsc[o * 4u + 2u]) { m = dsc[o * 4u + 2u]; jst[g * JS + J_ST] = 254u; atomicOr(&ctl[1], 2u); }
  dsc[o * 4u + 1u] = m;
  atomicMax(&ctl[5], m);
}

// Escritor de bytes (en palabras enteras: el hilo es dueño de todo lo que escribe)
var<private> wb_a: u32;
var<private> wb_n: u32;
var<private> wb_w: u32;
fn wb_start(byte: u32) { wb_a = byte >> 2u; wb_n = 0u; wb_w = 0u; }
fn wb_put(b: u32) {
  wb_w |= (b & 0xffu) << ((wb_n & 3u) << 3u);
  wb_n += 1u;
  if ((wb_n & 3u) == 0u) { mem[wb_a + (wb_n >> 2u) - 1u] = wb_w; wb_w = 0u; }
}
fn wb_desde(b: u32) { wb_a = b >> 2u; wb_n = b & 3u; wb_w = mem[wb_a] & ((1u << (wb_n * 8u)) - 1u); }
fn wb_end() -> u32 { if ((wb_n & 3u) != 0u) { mem[wb_a + (wb_n >> 2u)] = wb_w; } return wb_n; }
// n bytes desde el byte a, de 4 en 4; si el destino y el origen empiezan en palabra, de 16 en 16
fn wb_copia(a0: u32, n0: u32) {
  var a = a0; var n = n0;
  if (((wb_n | a) & 3u) == 0u) {
    var o = wb_a + (wb_n >> 2u); var i = a >> 2u;
    let k = n >> 4u;
    for (var q = 0u; q < k; q++) {
      let x = vec4<u32>(mem[i], mem[i + 1u], mem[i + 2u], mem[i + 3u]);
      mem[o] = x.x; mem[o + 1u] = x.y; mem[o + 2u] = x.z; mem[o + 3u] = x.w;
      i += 4u; o += 4u;
    }
    wb_n += k << 4u; a += k << 4u; n &= 15u;
  }
  loop {
    if (n == 0u) { break; }
    let k = min(n, 4u);
    let w = rw(a) & (NONE >> (32u - 8u * k));
    let r = wb_n & 3u;
    wb_w |= w << (r << 3u);
    if (r + k >= 4u) { mem[wb_a + (wb_n >> 2u)] = wb_w; wb_w = select(0u, w >> ((32u - (r << 3u)) & 31u), r != 0u); }
    wb_n += k; a += k; n -= k;
  }
}
fn digitos(v: u32) -> u32 { var n = 1u; var x = v; loop { if (x < 10u) { break; } x /= 10u; n += 1u; } return n; }
fn wb_num(v: u32, width: u32) {
  let nd = digitos(v);
  for (var k = nd; k < width; k++) { wb_put(32u); }
  var div = 1u;
  for (var k = 1u; k < nd; k++) { div *= 10u; }
  loop { wb_put(48u + (v / div) % 10u); if (div == 1u) { break; } div /= 10u; }
}
fn wb_texto(A: u32) {   // texto en `job`: longitud y bytes
  let n = job[A];
  for (var k = 0u; k < n; k++) { wb_put((job[A + 1u + (k >> 2u)] >> ((k & 3u) << 3u)) & 0xffu); }
}

// Líneas que acaban en el trozo c (la última sin '\n' va con el último trozo)
fn lrange(g: u32, c: u32) -> vec2<u32> {
  let jb = g * JS;
  let cnt = jst[jb + J_CNT];
  var l1 = jst[jb + J_NLINES];
  if (c + 1u < jst[jb + J_NCH]) { l1 = mem[cnt + c + 1u]; }
  return vec2<u32>(mem[cnt + c], l1);
}

// Contexto de un trabajo con líneas (sort, uniq, grep, cut)
var<private> c_off: u32;
var<private> c_lines: u32;
var<private> c_nl: u32;
var<private> c_rev: bool;
var<private> c_num: bool;
var<private> c_keys: bool;   // sort con claves (-k, -t, -f, -b, -s): args en job[2], rangos en J_RUN
var<private> c_stab: bool;   // sin la última comparación (la línea entera): -s, o -u con claves
var<private> k_A: u32;
var<private> k_R: u32;
fn ctx(g: u32) {
  let jb = g * JS;
  c_off = jst[jb + J_OFF]; c_lines = jst[jb + J_LINES]; c_nl = jst[jb + J_NL];
  let f = job[g * JW + 3u];
  c_rev = (f & 1u) != 0u; c_num = (f & 2u) != 0u;
  c_keys = (f & 8u) != 0u; c_stab = (f & 16u) != 0u;
  k_A = job[g * JW + 2u]; k_R = jst[jb + J_RUN];
}
fn line_s(i: u32) -> u32 { return mem[c_lines + i]; }
fn line_ce(i: u32) -> u32 { let e = mem[c_lines + i + 1u]; return select(e, e - 1u, i < c_nl); }   // sin el '\n'
fn line_unt(i: u32) -> bool { return i >= c_nl; }   // la última, sin '\n'

fn cmp_bytes(ia: u32, ib: u32, desde: u32) -> i32 {
  let sa = line_s(ia); let la = line_ce(ia) - sa;
  let sb = line_s(ib); let lb = line_ce(ib) - sb;
  let m = min(la, lb);
  var q = min(desde, m);
  loop {
    if (q + 4u > m) { break; }
    let x = rw(c_off + sa + q); let y = rw(c_off + sb + q);
    if (x != y) {
      let d = firstTrailingBit(x ^ y) & ~7u;
      return select(1, -1, ((x >> d) & 0xffu) < ((y >> d) & 0xffu));
    }
    q += 4u;
  }
  loop {
    if (q >= m) { break; }
    let bx = rb(c_off + sa + q); let by = rb(c_off + sb + q);
    if (bx != by) { return select(1, -1, bx < by); }
    q += 1u;
  }
  if (la == lb) { return 0; }
  return select(1, -1, la < lb);
}

// ---------------------------------------------------------------- preparar, líneas, sumas

// Un hilo por trabajo. u.a: 0 nada más, 1 cuentas de líneas por trozo, 2 tr (texto y un segmento por trozo)
@compute @workgroup_size(64)
fn prep(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  let d = job[g * JW];
  var len = 0u; var off = 0u;
  if (d != NONE) { off = dsc[d * 4u]; len = dsc[d * 4u + 1u]; }
  let nch = (len + CH - 1u) / CH;
  jst[jb + J_LEN] = len; jst[jb + J_OFF] = off; jst[jb + J_NCH] = nch;
  if (u.a == 1u) {
    let c = alloc(nch + 1u);
    if (c == NONE) { falla(jb); } else { jst[jb + J_CNT] = c; }
  } else if (u.a == 2u) {
    let t = alloc(nch * (CH / 4u) + 1u); let s = alloc(nch + 1u); let ds = alloc(nch + 1u);
    if (t == NONE || s == NONE || ds == NONE) { falla(jb); }
    else { jst[jb + J_EXTRA] = t; jst[jb + J_SRC] = s; jst[jb + J_DST] = ds; jst[jb + J_NSEG] = nch; }
  }
  atomicMax(&ctl[6], jst[jb + J_NCH]);
  atomicMax(&ctl[7], (len + 3u) / 4u);
  let o = job[g * JW + 1u];
  if (o != NONE) { dsc[o * 4u + 1u] = 0u; if (u.f == 1u) { out_set(g, len); } }
}

// Un solo hilo: cuántos grupos lanzar por trozo, por palabra y por 32 bytes de la salida
@compute @workgroup_size(1)
fn pasos() {
  let n = u.n;
  let t = (atomicLoad(&ctl[6]) + 63u) / 64u;
  let w = (atomicLoad(&ctl[7]) + 63u) / 64u;
  let o = (atomicLoad(&ctl[5]) + 2047u) / 2048u;
  ind[IND_TROZOS * 3u] = t; ind[IND_TROZOS * 3u + 1u] = n; ind[IND_TROZOS * 3u + 2u] = 1u;
  ind[IND_PALABRAS * 3u] = w; ind[IND_PALABRAS * 3u + 1u] = n; ind[IND_PALABRAS * 3u + 2u] = 1u;
  ind[IND_SALIDA * 3u] = o; ind[IND_SALIDA * 3u + 1u] = n; ind[IND_SALIDA * 3u + 2u] = 1u;
  // en plano: un hilo por (trabajo, palabra) con todos los trabajos seguidos (gzip -c: por segmento)
  ind[IND_PLANO * 3u] = (n * max(atomicLoad(&ctl[7]), 1u) + 63u) / 64u; ind[IND_PLANO * 3u + 1u] = 1u; ind[IND_PLANO * 3u + 2u] = 1u;
}

// Copiar un flujo entero a otro (de las tuberías a un fichero): un hilo por palabra. En este, seq_gen y urand,
// u.a es la primera palabra: lo que no cabe en un paso va en varios (porPalabraFija, motor.js)
@compute @workgroup_size(64)
fn copiar(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y;
  let d = job[g * JW]; let o = job[g * JW + 1u];
  let w = u.a + id.x;
  if (w * 4u >= dsc[d * 4u + 1u]) { return; }
  mem[(dsc[o * 4u] >> 2u) + w] = mem[(dsc[d * 4u] >> 2u) + w];
}

// Leer muchas salidas pequeñas de una vez: cada pieza (palabra de origen, palabras, palabra de destino, en
// `job` desde u.a) se copia a la memoria de trabajo, todas seguidas; luego el anfitrión lee un solo trozo
@compute @workgroup_size(64)
fn juntar(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.y >= u.n) { return; }
  let q = u.a + (u.base + id.y) * 3u;
  if (id.x >= job[q + 1u]) { return; }
  mem[job[q + 2u] + id.x] = mem[job[q] + id.x];
}

// Leer las salidas en el mismo envío: por salida (en `job` desde u.a, 3 palabras: descriptor, palabra
// de destino, bytes como mucho | 2^31 si se quiere el final), la GPU copia lo que hay, con 3 palabras
// delante: los bytes copiados, dónde empiezan en la primera palabra y la longitud entera
@compute @workgroup_size(64)
fn leer_junto(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.y >= u.n) { return; }
  let q = u.a + (u.base + id.y) * 3u;
  let d = job[q]; let dst = job[q + 1u]; let lw = job[q + 2u];
  let lim = lw & 0x7fffffffu; let cola = (lw >> 31u) != 0u;
  let off = dsc[d * 4u]; let len = dsc[d * 4u + 1u];
  var desde = 0u; var n = len;
  if (n > lim) { if (cola) { desde = len - lim; } n = lim; }
  let a = (off + desde) >> 2u;
  let w = select(0u, ((off + desde + n + 3u) >> 2u) - a, n > 0u);
  if (id.x == 0u) { mem[dst] = n; mem[dst + 1u] = (off + desde) & 3u; mem[dst + 2u] = len; }
  for (var i = id.x; i < w; i += 64u * u.b) { mem[dst + 3u + i] = mem[a + i]; }
}

fn nl_en(w: u32, k: u32) -> u32 {
  let x = w ^ 0x0a0a0a0au;
  var n = 0u;
  for (var b = 0u; b < k; b++) { if (((x >> (b * 8u)) & 0xffu) == 0u) { n += 1u; } }
  return n;
}

// Un hilo por trozo: cuántos '\n'
@compute @workgroup_size(64)
fn nlcount(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  let len = jst[jb + J_LEN]; let off = jst[jb + J_OFF];
  let p0 = c * CH; let p1 = min(len, p0 + CH);
  var n = 0u;
  for (var p = p0; p < p1; p += 4u) { n += nl_en(mem[(off + p) >> 2u], min(4u, p1 - p)); }
  mem[jst[jb + J_CNT] + c] = n;
}

// Un hilo por trozo: dónde empieza cada línea
@compute @workgroup_size(64)
fn lstarts(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  let len = jst[jb + J_LEN]; let off = jst[jb + J_OFF]; let lines = jst[jb + J_LINES];
  let p0 = c * CH; let p1 = min(len, p0 + CH);
  var k = mem[jst[jb + J_CNT] + c] + 1u;
  for (var p = p0; p < p1; p += 4u) {
    let w = mem[(off + p) >> 2u];
    let m = min(4u, p1 - p);
    for (var b = 0u; b < m; b++) {
      if (((w >> (b * 8u)) & 0xffu) == 10u) { mem[lines + k] = p + b + 1u; k += 1u; }
    }
  }
}

// Suma (exclusiva) de una lista de cada trabajo, un grupo de 256 hilos por trabajo.
//   u.a = 0: los '\n' por trozo. Después reserva las líneas, u.b segmentos y u.c palabras de texto por
//            línea, los elementos de sort (u.d = 1) y las marcas de uniq (u.e = 1).
//   u.a = 1: las longitudes de los segmentos: el total es la longitud de la salida.
//   u.a = 2: las marcas de uniq. Después reserva u.b segmentos y u.c palabras por tanda.
//   u.a = 3: la lista de cada trozo que hay en jst[u.b] (segmentos de sed y awk). Después los reserva.
//   u.a = 4: las marcas de nl (J_RUN, una por línea), sin reservar nada.
var<workgroup> wsum: array<u32, 256>;
var<workgroup> w_base: u32;
var<workgroup> w_n: u32;
@compute @workgroup_size(256)
fn scanj(@builtin(local_invocation_index) t: u32, @builtin(workgroup_id) wid: vec3<u32>) {
  let g = u.base + wid.y; let jb = g * JS;
  if (t == 0u) {
    var b = 0u; var n = 0u;
    if (jst[jb + J_ST] < 250u) {
      if (u.a == 0u) { b = jst[jb + J_CNT]; n = jst[jb + J_NCH]; }
      else if (u.a == 1u) { b = jst[jb + J_DST]; n = jst[jb + J_NSEG]; }
      else if (u.a == 3u) { b = jst[jb + u.b]; n = jst[jb + J_NCH] * max(u.c, 1u); }
      else { b = jst[jb + J_RUN]; n = jst[jb + J_NLINES]; }
    }
    w_base = b; w_n = n;
  }
  let base = workgroupUniformLoad(&w_base);
  let n = workgroupUniformLoad(&w_n);
  if (base == 0u) { return; }
  let per = (n + 255u) / 256u;
  let i0 = min(n, t * per); let i1 = min(n, i0 + per);
  var s = 0u;
  for (var i = i0; i < i1; i++) { s += mem[base + i]; }
  wsum[t] = s;
  workgroupBarrier();
  for (var o = 1u; o < 256u; o <<= 1u) {
    var v = 0u;
    if (t >= o) { v = wsum[t - o]; }
    workgroupBarrier();
    wsum[t] += v;
    workgroupBarrier();
  }
  var acc = wsum[t] - s;
  for (var i = i0; i < i1; i++) { let x = mem[base + i]; mem[base + i] = acc; acc += x; }
  if (t != 0u) { return; }
  let total = wsum[255];
  mem[base + n] = total;
  if (u.a == 0u) {
    let len = jst[jb + J_LEN]; let off = jst[jb + J_OFF];
    var nlines = total;
    if (len > 0u && rb(off + len - 1u) != 10u) { nlines += 1u; }
    jst[jb + J_NL] = total; jst[jb + J_NLINES] = nlines;
    let lines = alloc(nlines + 2u);
    let nseg = u.b * nlines;
    let src = alloc(nseg + 1u); let dst = alloc(nseg + 1u);
    var ex = 1u;
    if (u.c > 0u) { ex = alloc(u.c * nlines + 1u); jst[jb + J_EXTRA] = ex; }
    var sb = 1u; var P = 1u;
    if (u.d == 1u) {
      loop { if (P >= nlines) { break; } P <<= 1u; }
      sb = alloc(3u * P);
      jst[jb + J_SORT] = sb; jst[jb + J_P] = P;
    }
    var rn = 1u;
    if (u.e > 0u) { rn = alloc(u.e * nlines + 1u); jst[jb + J_RUN] = rn; }
    if (lines == NONE || src == NONE || dst == NONE || ex == NONE || sb == NONE || rn == NONE) { falla(jb); return; }
    if (u.d == 1u) { atomicMax(&ctl[2], P); }
    jst[jb + J_LINES] = lines; jst[jb + J_SRC] = src; jst[jb + J_DST] = dst; jst[jb + J_NSEG] = nseg;
    mem[lines] = 0u; mem[lines + nlines] = len;
  } else if (u.a == 1u) {
    out_set(g, total);
  } else if (u.a == 4u) {   // solo la suma (nl: las líneas numeradas antes de cada una)
  } else if (u.a == 3u) {   // los segmentos de las listas de cada trozo (seg_compact)
    let src = alloc(total + 1u); let dst = alloc(total + 1u);
    if (src == NONE || dst == NONE) { falla(jb); return; }
    jst[jb + J_SRC] = src; jst[jb + J_DST] = dst; jst[jb + J_NSEG] = total;
  } else {
    let nlines = jst[jb + J_NLINES];
    let aux = alloc(total + 1u);
    let nseg = u.b * total;
    let src = alloc(nseg + 1u); let dst = alloc(nseg + 1u);
    var ex = 1u;
    if (u.c > 0u) { ex = alloc(u.c * total + 1u); jst[jb + J_EXTRA] = ex; }
    if (aux == NONE || src == NONE || dst == NONE || ex == NONE) { falla(jb); return; }
    mem[aux + total] = nlines;
    jst[jb + J_AUX] = aux; jst[jb + J_NRUN] = total;
    jst[jb + J_SRC] = src; jst[jb + J_DST] = dst; jst[jb + J_NSEG] = nseg;
  }
}

// Copia los segmentos a la salida: un hilo por cada 32 bytes
@compute @workgroup_size(64)
fn gather(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS;
  let o = job[g * JW + 1u];
  let olen = dsc[o * 4u + 1u]; let ooff = dsc[o * 4u];
  let p0 = id.x * 32u;
  if (p0 >= olen) { return; }
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST]; let ns = jst[jb + J_NSEG];
  var lo = 0u; var hi = ns;
  loop {
    if (hi - lo <= 1u) { break; }
    let mid = (lo + hi) >> 1u;
    if (mem[dst + mid] <= p0) { lo = mid; } else { hi = mid; }
  }
  var i = lo;
  var ds = mem[dst + i]; var de = mem[dst + i + 1u];
  for (var w = 0u; w < 8u; w++) {
    let p = p0 + w * 4u;
    if (p >= olen) { break; }
    loop { if (de > p) { break; } i += 1u; ds = de; de = mem[dst + i + 1u]; }
    var sv = mem[src + i];
    var word = 0u;
    if (p + 4u <= de - (sv >> 31u)) {
      word = rw((sv & 0x7fffffffu) + (p - ds));
    } else {
      for (var b = 0u; b < 4u; b++) {
        let q = p + b;
        if (q >= olen) { break; }
        loop { if (de > q) { break; } i += 1u; ds = de; de = mem[dst + i + 1u]; sv = mem[src + i]; }
        var x = 10u;
        if (q < de - (sv >> 31u)) { x = rb((sv & 0x7fffffffu) + (q - ds)); }
        word |= x << (b * 8u);
      }
    }
    mem[(ooff >> 2u) + (p >> 2u)] = word;
  }
}

// ---------------------------------------------------------------- cat, head, tail

// Un hilo por trabajo: un segmento por cada flujo de la lista (job args: n, flujos)
@compute @workgroup_size(64)
fn cat_segs(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  let A = job[g * JW + 2u];
  let m = job[A];
  let src = alloc(m + 1u); let dst = alloc(m + 1u);
  if (src == NONE || dst == NONE) { falla(jb); return; }
  let term = (job[g * JW + 3u] & 1u) != 0u;   // sort y cut con varios ficheros: cada uno acaba en '\n'
  var salta = (job[g * JW + 3u] & 2u) != 0u;   // grep -A/-B con varios ficheros: el primer «--» sobra
  for (var i = 0u; i < m; i++) {
    let d = job[A + 1u + i];
    var off = dsc[d * 4u]; var len = dsc[d * 4u + 1u];
    if (salta && len > 0u) { salta = false; if (i > 0u && len >= 3u) { off += 3u; len -= 3u; } }
    if ((job[g * JW + 3u] & 4u) != 0u && len == 0u) { mem[src + i] = off | NLF; mem[dst + i] = 1u; continue; }   // paste -s: un vacío es una línea vacía
    if (term && len > 0u && rb(off + len - 1u) != 10u) { mem[src + i] = off | NLF; mem[dst + i] = len + 1u; }
    else { mem[src + i] = off; mem[dst + i] = len; }
  }
  jst[jb + J_SRC] = src; jst[jb + J_DST] = dst; jst[jb + J_NSEG] = m;
}

// Un hilo por trabajo: el trozo que piden head y tail (job: modo en 3, N en 4)
@compute @workgroup_size(64)
fn headtail(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  if (jst[jb + J_ST] >= 250u) { return; }
  let mode = job[g * JW + 3u]; let N = job[g * JW + 4u];
  let len = jst[jb + J_LEN]; let nl = jst[jb + J_NLINES]; let lines = jst[jb + J_LINES];
  var a = 0u; var b = len;
  switch (mode) {
    case 0u: { b = mem[lines + min(N, nl)]; }                        // head -n N
    case 1u: { b = min(N, len); }                                    // head -c N
    case 2u: { a = mem[lines + nl - min(N, nl)]; }                   // tail -n N
    case 3u: { a = len - min(N, len); }                              // tail -c N
    case 4u: { a = mem[lines + min(max(N, 1u) - 1u, nl)]; }          // tail -n +N
    case 5u: { b = mem[lines + nl - min(N, nl)]; }                   // head -n -N
    case 6u: { a = min(max(N, 1u) - 1u, len); }                      // tail -c +N
    case 8u: { let M = job[g * JW + 5u]; a = mem[lines + min(N, nl)]; b = mem[lines + min(N + min(M, nl), nl)]; }   // split -l: M líneas desde la N
    case 9u: { let M = job[g * JW + 5u]; a = min(N, len); b = min(N + min(M, len), len); }                         // split -b: M bytes desde el N
    default: { b = len - min(N, len); }                              // head -c -N
  }
  let src = alloc(1u); let dst = alloc(2u);
  if (src == NONE || dst == NONE) { falla(jb); return; }
  mem[src] = jst[jb + J_OFF] + a; mem[dst] = 0u; mem[dst + 1u] = b - a;
  jst[jb + J_SRC] = src; jst[jb + J_DST] = dst; jst[jb + J_NSEG] = 1u;
  out_set(g, b - a);
}

// ---------------------------------------------------------------- tac, cat -n, rev

// tac: un segmento por línea, al revés (la última sin '\n' sigue sin él y va la primera, como GNU)
@compute @workgroup_size(64)
fn tac_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  ctx(g);
  let r = lrange(g, c);
  let n = jst[jb + J_NLINES];
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST];
  for (var i = r.x; i < r.y; i++) {
    let s = line_s(i); let e = mem[c_lines + i + 1u];
    let k = n - 1u - i;
    mem[src + k] = c_off + s; mem[dst + k] = e - s;
  }
}

// cat -n: el número ("%6d\t") y la línea; dos segmentos por línea, 3 palabras de texto por línea
@compute @workgroup_size(64)
fn catn_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  ctx(g);
  let r = lrange(g, c);
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST]; let ex = jst[jb + J_EXTRA];
  for (var i = r.x; i < r.y; i++) {
    let s = line_s(i); let e = mem[c_lines + i + 1u];
    wb_start((ex + 3u * i) * 4u); wb_num(i + 1u, 6u); wb_put(9u); let nb = wb_end();
    mem[src + 2u * i] = (ex + 3u * i) * 4u; mem[dst + 2u * i] = nb;
    mem[src + 2u * i + 1u] = c_off + s; mem[dst + 2u * i + 1u] = e - s;
  }
}

// rev: cada línea al revés (el '\n' se queda al final). Un hilo por cada 32 bytes de la salida, que
// mide lo mismo que la entrada
@compute @workgroup_size(64)
fn rev_o(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS;
  if (jst[jb + J_ST] >= 250u) { return; }
  let len = jst[jb + J_LEN];
  let p0 = id.x * 32u;
  if (p0 >= len) { return; }
  ctx(g);
  let n = jst[jb + J_NLINES];
  let ooff = dsc[job[g * JW + 1u] * 4u];
  var lo = 0u; var hi = n;
  loop {
    if (hi - lo <= 1u) { break; }
    let mid = (lo + hi) >> 1u;
    if (mem[c_lines + mid] <= p0) { lo = mid; } else { hi = mid; }
  }
  var i = lo;
  var s = line_s(i); var e = line_ce(i); var ee = mem[c_lines + i + 1u];
  for (var w = 0u; w < 8u; w++) {
    let p = p0 + w * 4u;
    if (p >= len) { break; }
    var word = 0u;
    for (var b = 0u; b < 4u; b++) {
      let q = p + b;
      if (q >= len) { break; }
      loop { if (ee > q) { break; } i += 1u; s = ee; ee = mem[c_lines + i + 1u]; e = line_ce(i); }
      var x = 10u;
      if (q < e) { x = rb(c_off + e + s - 1u - q); }
      word |= x << (b * 8u);
    }
    mem[(ooff >> 2u) + (p >> 2u)] = word;
  }
}

// ---------------------------------------------------------------- nl
// args: 0 estilo (0 a, 1 t, 2 n, 3 p), 1 ancho, 2 formato (0 rn, 1 ln, 2 rz), 3 primer número, 4 paso,
// 5 el separador (texto, desde A), 6 la expresión de -bp (desde A), 7 palabras de texto por línea
@compute @workgroup_size(64)
fn nl_flags(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  let A = job[g * JW + 2u]; let est = job[A];
  let r = lrange(g, c);
  let M = jst[jb + J_RUN];
  for (var i = r.x; i < r.y; i++) {
    let s = line_s(i); let ce = line_ce(i);
    var si = false;
    switch (est) {
      case 0u: { si = true; }
      case 1u: { si = ce > s; }
      case 3u: { si = gx_hay(A + job[A + 6u], c_off + s, ce - s); }
      default: { si = false; }
    }
    mem[M + i] = select(0u, 1u, si);
  }
}
@compute @workgroup_size(64)
fn nl_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  let A = job[g * JW + 2u];
  let w = job[A + 1u]; let fmt = job[A + 2u]; let X = job[A + 7u];
  let S = A + job[A + 5u];
  let r = lrange(g, c);
  let M = jst[jb + J_RUN];
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST]; let ex = jst[jb + J_EXTRA];
  for (var i = r.x; i < r.y; i++) {
    let k = mem[M + i];
    wb_start((ex + X * i) * 4u);
    if (mem[M + i + 1u] != k) {
      let v = job[A + 3u] + k * job[A + 4u];
      let nd = digitos(v);
      if (fmt == 2u) { for (var q = nd; q < w; q++) { wb_put(48u); } wb_num(v, 0u); }
      else if (fmt == 1u) { wb_num(v, 0u); for (var q = nd; q < w; q++) { wb_put(32u); } }
      else { wb_num(v, w); }
      wb_texto(S);
    } else {
      for (var q = 0u; q < w + job[S]; q++) { wb_put(32u); }
    }
    let nb = wb_end();
    let s = line_s(i); let unt = line_unt(i);
    mem[src + 2u * i] = (ex + X * i) * 4u; mem[dst + 2u * i] = nb;
    mem[src + 2u * i + 1u] = (c_off + s) | select(0u, NLF, unt);
    mem[dst + 2u * i + 1u] = mem[c_lines + i + 1u] - s + select(0u, 1u, unt);
  }
}

// ---------------------------------------------------------------- fold, paste, column -t

// fold: cada línea partida en trozos de job 3 columnas (job 4: 1 -b, por bytes; 2 -s, por el último blanco).
// Por bytes, como GNU fold con LC_ALL=C (el de uutils contaba caracteres UTF-8): \b resta una, \r vuelve a 0,
// \t salta a la siguiente de 8.
fn fold_col(c: u32, b: u32, pb: bool) -> u32 {
  if (pb) { return c + 1u; }
  if (b == 8u) { return select(0u, c - 1u, c > 0u); }
  if (b == 13u) { return 0u; }
  if (b == 9u) { return c + 8u - (c % 8u); }
  return c + 1u;
}
fn fold_clen(b: u32, pb: bool) -> u32 { return 1u; }   // por bytes, como GNU fold con LC_ALL=C
@compute @workgroup_size(64)
fn fold_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  let W = job[g * JW + 3u]; let fl = job[g * JW + 4u];
  let pb = (fl & 1u) != 0u; let ps = (fl & 2u) != 0u;
  let r = lrange(g, c);
  sl_init(2u * (r.y - r.x) + 4u);
  for (var i = r.x; i < r.y; i++) {
    if (!sl_ok) { break; }
    let s = line_s(i); let ce = line_ce(i); let e = mem[c_lines + i + 1u];
    var p = s; var q = s; var col = 0u; var blanco = NONE;
    loop {
      if (q >= ce || !sl_ok) { break; }
      let b = rb(c_off + q);
      let cl = min(fold_clen(b, pb), ce - q);
      let nc = fold_col(col, b, pb);
      if (nc <= W || q == p) {
        if (b == 32u || b == 9u) { blanco = q; }
        col = nc; q += cl;
        continue;
      }
      if (ps && blanco != NONE) {   // -s: hasta el último blanco, y lo demás sigue en la línea siguiente
        sl_put((c_off + p) | NLF, blanco + 2u - p, i);
        p = blanco + 1u; blanco = NONE; col = 0u;
        var k = p;
        loop {
          if (k >= q) { break; }
          let bb = rb(c_off + k);
          col = fold_col(col, bb, pb);
          if (bb == 32u || bb == 9u) { blanco = k; }
          k += min(fold_clen(bb, pb), q - k);
        }
        continue;
      }
      sl_put((c_off + p) | NLF, q - p + 1u, i);
      p = q; col = 0u; blanco = NONE;
    }
    if (e > p) { sl_put(c_off + p, e - p, i); }
  }
  sl_fin(g, c);
}

// paste: la entrada son los flujos seguidos (cada uno acaba en '\n'). args: ns, los ns flujos, nops, por
// operando (flujo, desde, paso: «-» repetido reparte la entrada), nd, por separador (bytes, hasta 4 en una
// palabra). job 3: 1 -s. u.a: segmentos por línea; u.b: palabras de texto por línea.
fn paste_bases(A: u32, ser: bool, Ls: ptr<function, array<u32, 17>>) {
  let ns = min(job[A], 16u);
  var B = 0u;
  for (var k = 0u; k <= ns; k++) {
    // la primera línea que empieza en B (o después)
    var lo = 0u; var hi = c_nlines;
    loop { if (lo >= hi) { break; } let mid = (lo + hi) / 2u; if (mem[c_lines + mid] < B) { lo = mid + 1u; } else { hi = mid; } }
    (*Ls)[k] = lo;
    if (k == ns) { break; }
    let d = job[A + 1u + k];
    let off = dsc[d * 4u]; let len = dsc[d * 4u + 1u];
    var t = len;
    if (len > 0u && rb(off + len - 1u) != 10u) { t += 1u; }
    if (len == 0u && ser) { t = 1u; }
    B += t;
  }
}
@compute @workgroup_size(64)
fn paste_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  c_nlines = jst[jb + J_NLINES];
  let A = job[g * JW + 2u]; let ser = (job[g * JW + 3u] & 1u) != 0u;
  let ns = min(job[A], 16u); let nops = job[A + 1u + job[A]]; let O = A + 2u + job[A];
  let D = O + 3u * nops; let nd = job[D];
  let K = u.a; let X = u.b;
  let r = lrange(g, c);
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST]; let ex = jst[jb + J_EXTRA];
  var Ls: array<u32, 17>;
  paste_bases(A, ser, &Ls);
  for (var i = r.x; i < r.y; i++) {
    let q = K * i;
    for (var k = 0u; k < K; k++) { mem[src + q + k] = 0u; mem[dst + q + k] = 0u; }
    if (ser) {
      // la línea i es la j-ésima de su flujo: ella y su separador (o '\n' si es la última)
      var sidx = 0u;
      loop { if (sidx + 1u >= ns || Ls[sidx + 1u] > i) { break; } sidx += 1u; }
      let j = i - Ls[sidx]; let nlin = Ls[sidx + 1u] - Ls[sidx];
      let s = line_s(i); let ce = line_ce(i);
      if (j + 1u >= nlin) { mem[src + q] = (c_off + s) | NLF; mem[dst + q] = ce - s + 1u; }
      else {
        mem[src + q] = c_off + s; mem[dst + q] = ce - s;
        if (nd > 0u) {
          let dw = job[D + 1u + 2u * (j % nd)]; let db = job[D + 2u + 2u * (j % nd)];
          wb_start((ex + X * i) * 4u);
          for (var b = 0u; b < dw; b++) { wb_put(db >> (8u * b)); }
          mem[src + q + 1u] = (ex + X * i) * 4u; mem[dst + q + 1u] = wb_end();
        }
      }
      continue;
    }
    // en paralelo: la línea de salida i, si alguno tiene su línea i
    var hay = false;
    for (var k = 0u; k < nops; k++) {
      let sk = job[O + 3u * k]; let ph = job[O + 3u * k + 1u]; let st = job[O + 3u * k + 2u];
      if (Ls[sk] + ph + i * st < Ls[sk + 1u]) { hay = true; }
    }
    if (!hay) { continue; }
    wb_start((ex + X * i) * 4u);
    var pos = 0u;
    for (var k = 0u; k < nops; k++) {
      if (k > 0u && nd > 0u) {
        let dw = job[D + 1u + 2u * ((k - 1u) % nd)]; let db = job[D + 2u + 2u * ((k - 1u) % nd)];
        for (var b = 0u; b < dw; b++) { wb_put(db >> (8u * b)); }
        mem[src + q + 2u * k] = (ex + X * i) * 4u + pos; mem[dst + q + 2u * k] = dw;
        pos += dw;
      }
      let sk = job[O + 3u * k]; let ph = job[O + 3u * k + 1u]; let st = job[O + 3u * k + 2u];
      let li = Ls[sk] + ph + i * st;
      var a = 0u; var n = 0u;
      if (li < Ls[sk + 1u]) { a = c_off + line_s(li); n = line_ce(li) - line_s(li); }
      if (k + 1u == nops) { mem[src + q + 2u * k + 1u] = a | NLF; mem[dst + q + 2u * k + 1u] = n + 1u; }
      else { mem[src + q + 2u * k + 1u] = a; mem[dst + q + 2u * k + 1u] = n; }
    }
    wb_end();
  }
}

// column -t (util-linux): los anchos de cada columna (máximo de todas las líneas, en `tab`; tras ellos, cuántas
// columnas) y luego cada campo con su relleno; todas las filas llevan todas las columnas, y la última no se
// rellena. Las líneas en blanco no salen. args: 0 banderas (1 -s: cada separador parte, sin juntarlos), 1-8
// los separadores (bits), 9 el separador de salida (texto). jst J_AUX: dónde están los anchos en `tab`.
const COLMAX: u32 = 256u;
fn col_sep(A: u32, b: u32) -> bool { return ((job[A + 1u + (b >> 5u)] >> (b & 31u)) & 1u) != 0u; }
fn col_blanca(s: u32, ce: u32) -> bool {
  for (var p = s; p < ce; p++) { let b = rb(c_off + p); if (!(b == 32u || (b >= 9u && b <= 13u))) { return false; } }
  return true;
}
fn col_ancho(a: u32, b: u32) -> u32 {   // caracteres (UTF-8) entre a y b
  var n = 0u;
  for (var p = a; p < b; p++) { if ((rb(c_off + p) & 0xC0u) != 0x80u) { n += 1u; } }
  return n;
}
// El campo k de la línea desde p: (inicio, fin, dónde sigue); inicio = NONE si no hay más
fn col_campo(A: u32, p0: u32, ce: u32, primero: bool) -> vec3<u32> {
  let n = (job[A] & 1u) != 0u;
  var p = p0;
  if (n) {
    if (!primero) { if (p >= ce) { return vec3<u32>(NONE, 0u, 0u); } p += 1u; }   // tras el separador
    var q = p;
    loop { if (q >= ce || col_sep(A, rb(c_off + q))) { break; } q += 1u; }
    return vec3<u32>(p, q, q);
  }
  loop { if (p >= ce || !col_sep(A, rb(c_off + p))) { break; } p += 1u; }
  if (p >= ce) { return vec3<u32>(NONE, 0u, 0u); }
  var q = p;
  loop { if (q >= ce || col_sep(A, rb(c_off + q))) { break; } q += 1u; }
  return vec3<u32>(p, q, q);
}
@compute @workgroup_size(64)
fn col_prep(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  if (jst[jb + J_ST] >= 250u) { return; }
  let o = atomicAdd(&ctl[3], COLMAX + 1u);
  if (o + COLMAX + 1u > TABW || o + COLMAX < o) { atomicOr(&ctl[1], 1u); falla(jb); return; }
  for (var k = 0u; k <= COLMAX; k++) { atomicStore(&tab[o + k], 0u); }
  jst[jb + J_AUX] = o;
}
@compute @workgroup_size(64)
fn col_w(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  let A = job[g * JW + 2u]; let T = jst[jb + J_AUX];
  let r = lrange(g, c);
  for (var i = r.x; i < r.y; i++) {
    let s = line_s(i); let ce = line_ce(i);
    if (col_blanca(s, ce)) { continue; }
    var p = s; var k = 0u;
    loop {
      let f = col_campo(A, p, ce, k == 0u);
      if (f.x == NONE) { break; }
      if (k >= COLMAX) { falla(jb); return; }
      atomicMax(&tab[T + k], col_ancho(f.x, f.y));
      p = f.z; k += 1u;
    }
    atomicMax(&tab[T + COLMAX], k);
  }
}
@compute @workgroup_size(64)
fn col_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  let A = job[g * JW + 2u]; let T = jst[jb + J_AUX];
  let ol = job[A + 9u];
  let r = lrange(g, c);
  sl_init(4u * (r.y - r.x) + 4u);
  for (var i = r.x; i < r.y; i++) {
    if (!sl_ok) { break; }
    let s = line_s(i); let ce = line_ce(i);
    if (col_blanca(s, ce)) { continue; }
    let nc = min(atomicLoad(&tab[T + COLMAX]), COLMAX);
    var f = col_campo(A, s, ce, true);
    for (var k = 0u; k < nc; k++) {
      var a = 0u; var b = 0u;
      if (f.x != NONE) { a = f.x; b = f.y; }
      if (k + 1u == nc) { sl_put((c_off + a) | NLF, b - a + 1u, i); break; }
      if (b > a) { sl_put(c_off + a, b - a, i); }
      let pad = atomicLoad(&tab[T + k]) - col_ancho(a, b);
      let t = xb_res(pad + ol);
      if (t == NONE) { break; }
      wb_start(t);
      for (var x = 0u; x < pad; x++) { wb_put(32u); }
      for (var x = 0u; x < ol; x++) { wb_put(job[A + 10u + (x >> 2u)] >> ((x & 3u) << 3u)); }
      sl_put(t, wb_end(), i);
      if (f.x != NONE) { f = col_campo(A, f.z, ce, false); }
    }
  }
  sl_fin(g, c);
}

// ---------------------------------------------------------------- wc

@compute @workgroup_size(64)
fn wc_count(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  let len = jst[jb + J_LEN]; let off = jst[jb + J_OFF];
  let p0 = c * CH; let p1 = min(len, p0 + CH);
  var prev = true;
  if (p0 > 0u) { prev = isws(rb(off + p0 - 1u)); }
  var nl = 0u; var nw = 0u;
  for (var p = p0; p < p1; p += 4u) {
    let w = mem[(off + p) >> 2u];
    let m = min(4u, p1 - p);
    for (var k = 0u; k < m; k++) {
      let b = (w >> (k * 8u)) & 0xffu;
      if (b == 10u) { nl += 1u; }
      let s = isws(b);
      if (!s && prev) { nw += 1u; }
      prev = s;
    }
  }
  if (nl != 0u) { atomicAdd(&ctl[64u + g * 4u], nl); }
  if (nw != 0u) { atomicAdd(&ctl[65u + g * 4u], nw); }
}

// Un hilo por trabajo. job: 3 qué cuentas (1 líneas, 2 palabras, 4 bytes), 4 ancho (0: 1, 1: 7, 2: las
// cifras de los bytes, 3: las de los bytes del flujo en job 5), args: nombre
@compute @workgroup_size(64)
fn wc_fmt(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  let fl = job[g * JW + 3u]; let wm = job[g * JW + 4u] & 7u; let A = job[g * JW + 2u];
  var v = array<u32, 3>(atomicLoad(&ctl[64u + g * 4u]), atomicLoad(&ctl[65u + g * 4u]), jst[jb + J_LEN]);
  if ((job[g * JW + 4u] & 8u) != 0u) {   // el total de varios: la entrada lleva un '\n' de más tras los que no acaban en él
    let pl = dsc[job[g * JW + 5u] * 4u + 1u];
    v[0] -= v[2] - pl; v[2] = pl;
  }
  var width = 1u;
  if (wm == 1u) { width = 7u; } else if (wm == 2u) { width = digitos(v[2]); }
  else if (wm == 3u) { width = digitos(dsc[job[g * JW + 5u] * 4u + 1u]); }   // varios: los bytes de todos (job 5)
  let o = job[g * JW + 1u];
  wb_start(dsc[o * 4u]);
  var first = true;
  for (var k = 0u; k < 3u; k++) {
    if ((fl & (1u << k)) == 0u) { continue; }
    if (!first) { wb_put(32u); }
    wb_num(v[k], width);
    first = false;
  }
  if (A != 0u && job[A] != 0u) { wb_put(32u); wb_texto(A); }
  wb_put(10u);
  out_set(g, wb_end());
}

// ---------------------------------------------------------------- grep
//
// La expresión llega compilada (nativo.js): hasta 31 piezas, cada una un conjunto de bytes (256 bits)
// y si se repite (*) o es opcional (?). Se sigue con un autómata de estados en un u32: el bit i es
// «llevo las i primeras piezas». args: piezas, banderas (1 ^, 2 $, 4 -v, 8 -c, 16 -n), 9 palabras por pieza.

fn grep_cl(A: u32, n: u32, s0: u32) -> u32 {
  var s = s0;
  for (var i = 0u; i < n; i++) {
    if (((s >> i) & 1u) != 0u && (job[A + 2u + i * 9u + 8u] & 3u) != 0u) { s |= 1u << (i + 1u); }
  }
  return s;
}
fn grep_match(A: u32, s: u32, ce: u32) -> bool {
  let n = job[A]; let fl = job[A + 1u];
  let acc = 1u << n;
  let c0 = grep_cl(A, n, 1u);
  let fin = (fl & 2u) != 0u;
  var st = c0;
  if ((st & acc) != 0u && (!fin || s == ce)) { return true; }
  for (var p = s; p < ce; p++) {
    let ch = rb(c_off + p);
    var nx = 0u;
    var m = st & (acc - 1u);
    loop {
      if (m == 0u) { break; }
      let i = firstTrailingBit(m);
      m &= m - 1u;
      let tb = A + 2u + i * 9u;
      if (((job[tb + (ch >> 5u)] >> (ch & 31u)) & 1u) != 0u) {
        if ((job[tb + 8u] & 1u) != 0u) { nx |= 1u << i; } else { nx |= 1u << (i + 1u); }
      }
    }
    st = grep_cl(A, n, nx);
    if ((fl & 1u) == 0u) { st |= c0; } else if (st == 0u) { return false; }
    if (!fin && (st & acc) != 0u) { return true; }
  }
  return (st & acc) != 0u;
}

// Un hilo por trozo, para las líneas que acaban en él
@compute @workgroup_size(64)
fn grep_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  ctx(g);
  let A = job[g * JW + 2u]; let fl = job[A + 1u];
  let r = lrange(g, c);
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST]; let ex = jst[jb + J_EXTRA];
  var cuenta = 0u;
  for (var i = r.x; i < r.y; i++) {
    let s = line_s(i); let ce = line_ce(i);
    var hay = false;
    if ((fl & 32u) != 0u) { hay = gx_hay(A + 2u, c_off + s, ce - s); } else { hay = grep_match(A, s, ce); }
    let m = hay != ((fl & 4u) != 0u);
    if (m) { cuenta += 1u; }
    if ((fl & 2048u) != 0u) { mem[jst[jb + J_RUN] + i] = select(0u, 1u, m); continue; }   // grep -A/-B/-H: solo las marcas
    if ((fl & 8u) != 0u) { continue; }
    let unt = line_unt(i);
    let sv = (c_off + s) | select(0u, NLF, unt);
    let ln = select(0u, mem[c_lines + i + 1u] - s + select(0u, 1u, unt), m);
    if ((fl & 16u) == 0u) {
      mem[src + i] = sv; mem[dst + i] = ln;
    } else {
      var nb = 0u;
      if (m) { wb_start((ex + 3u * i) * 4u); wb_num(i + 1u, 0u); wb_put(58u); nb = wb_end(); }
      mem[src + 2u * i] = (ex + 3u * i) * 4u; mem[dst + 2u * i] = nb;
      mem[src + 2u * i + 1u] = sv; mem[dst + 2u * i + 1u] = ln;
    }
  }
  if (cuenta != 0u) { atomicAdd(&ctl[64u + g * 4u], cuenta); }
}

// grep -o: cada emparejamiento en su línea (con -n, "N:" delante), en listas por trozo como sed.
// Bandera 64 (-w): el emparejamiento lleva un borde a cada lado, que no se escribe.
// Con colores (bandera 16384) también grep sin -o (con él, 32768): la línea entera. job 5: el flujo con el nombre (0: sin
// él). Dos formas: con --color=always (65536), los escapes de GNU, que están en los bytes 256… (motor.js), en segmentos;
// si va a la pantalla, marcas de un byte (pantalla.wgsl, control) y el texto de cada trozo seguido: mucho menos que leer.
const K_VA = 256u; const K_FIN = 268u; const K_NUM = 292u; const K_NOM = 300u;
var<private> go_gnu: bool;
var<private> gb_on: bool; var<private> gb: u32; var<private> gb_cap: u32; var<private> gb_tam: u32;

fn gb_cierra(i: u32) { if (gb_on) { let n = wb_end(); if (n > 0u) { sl_put(gb * 4u, n, i); } } gb_on = false; }
fn gb_sitio(n: u32, i: u32) {   // que quepan n bytes más
  if (gb_on && wb_n + n <= gb_cap) { return; }
  gb_cierra(i);
  let w = max((n + 3u) / 4u, gb_tam);
  gb = alloc(w);
  if (gb == NONE) { sl_ok = false; return; }
  gb_cap = w * 4u; wb_start(gb * 4u); gb_on = true;
}
fn go_txt(a: u32, n: u32, i: u32) {
  if (n == 0u) { return; }
  if (go_gnu) { sl_put(a, n, i); return; }
  gb_sitio(n + 64u, i);   // y las marcas que vengan detrás
  if (sl_ok) { wb_copia(a, n); }
}
fn go_marca(k: u32, n: u32, m: u32, i: u32) { if (go_gnu) { sl_put(k, n, i); } else if (sl_ok) { wb_put(m); } }
fn go_sep(i: u32) { if (go_gnu) { sl_put(K_FIN, 21u, i); } else if (sl_ok) { wb_put(0x13u); wb_put(58u); wb_put(0x0fu); } }
fn go_antes(g: u32, fl: u32, i: u32) {   // el nombre y el número de línea, delante
  if ((fl & 16384u) != 0u) {
    if (!go_gnu) { gb_sitio(64u, i); }
    let nd = job[g * JW + 5u];
    if (nd != 0u) { go_marca(K_NOM, 8u, 0x12u, i); go_txt(dsc[nd * 4u], dsc[nd * 4u + 1u], i); go_sep(i); }
    if ((fl & 16u) == 0u) { return; }
    go_marca(K_NUM, 8u, 0x11u, i);
    if (go_gnu) {
      let t = xb_res(12u);
      if (t == NONE) { return; }
      wb_start(t); wb_num(i + 1u, 0u); sl_put(t, wb_end(), i);
    } else if (sl_ok) { wb_num(i + 1u, 0u); }
    go_sep(i);
  } else if ((fl & 16u) != 0u) {
    let t = xb_res(12u);
    if (t == NONE) { return; }
    wb_start(t); wb_num(i + 1u, 0u); wb_put(58u);
    sl_put(t, wb_end(), i);
  }
}
fn go_pinta(a: u32, n: u32, i: u32) { go_marca(K_VA, 11u, 0x0eu, i); go_txt(a, n, i); go_marca(K_FIN, 6u, 0x0fu, i); }

@compute @workgroup_size(64)
fn grepo_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  let A = job[g * JW + 2u]; let fl = job[A + 1u]; let R = A + 2u;
  let color = (fl & 16384u) != 0u;
  let entera = (fl & 49152u) == 16384u;     // la línea entera (con colores)
  go_gnu = (fl & 65536u) != 0u; gb_on = false; gb_tam = 0u;
  let r = lrange(g, c);
  if (color && r.y > r.x) { gb_tam = (min(line_ce(r.y - 1u) - line_s(r.x), 4096u) * 5u / 4u + 128u) / 4u; }
  sl_init(select(2u * (r.y - r.x) + 4u, 2u, color && !go_gnu));
  var cuenta = 0u;
  for (var i = r.x; i < r.y; i++) {
    if (!sl_ok) { break; }
    let s = line_s(i); let n = line_ce(i) - s; let a = c_off + s;
    rx_cen = true; rx_org = a; rx_len = n;
    var p = 0u; var hubo = false;
    var hecho = 1u; var va = vec2u(0u, 0u);   // con colores: hasta dónde está escrita la línea; lo que encaja, sin escribir
    loop {
      if (p > n + 2u || !sl_ok) { break; }
      let m = rx_buscar(R, 0u, n + 2u, p);
      if (m.x == NONE) { break; }
      var ms = m.x; var me = m.y;
      if ((fl & 64u) != 0u) { ms += 1u; me -= 1u; }
      else { ms = max(ms, 1u); me = min(me, n + 1u); }
      if (entera && !hubo) { hubo = true; go_antes(g, fl, i); }
      if (me > ms) {
        hubo = true;
        if (entera) {
          if (va.y == ms && !go_gnu) { va.y = me; }   // lo pegado, de una vez: se ve igual
          else {
            if (va.y > va.x) { go_pinta(a + va.x - 1u, va.y - va.x, i); hecho = va.y; }
            go_txt(a + hecho - 1u, ms - hecho, i);
            va = vec2u(ms, me);
          }
        } else {
          go_antes(g, fl, i);
          if (color) { go_pinta(a + ms - 1u, me - ms, i); if (go_gnu) { sl_put(10u, 1u, i); } else if (sl_ok) { wb_put(10u); } }
          else { sl_put((a + ms - 1u) | NLF, me - ms + 1u, i); }
        }
      }
      var np = m.y;
      if ((fl & 64u) != 0u) { np = m.y - 1u; }   // el borde de detrás puede ser el de delante del siguiente
      if (np <= m.x) { np = m.x + 1u; }
      p = np;
    }
    if (entera && hubo) {
      if (va.y > va.x) { go_pinta(a + va.x - 1u, va.y - va.x, i); hecho = va.y; }
      go_txt(a + hecho - 1u, n + 1u - hecho, i);
      if (go_gnu) { sl_put(10u, 1u, i); } else if (sl_ok) { wb_put(10u); }
    }
    if (hubo) { cuenta += 1u; }
  }
  gb_cierra(r.x);
  if (cuenta != 0u) { atomicAdd(&ctl[64u + g * 4u], cuenta); }
  sl_fin(g, c);
}

@compute @workgroup_size(64)
fn grep_fin(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  let A = job[g * JW + 2u]; let fl = job[A + 1u];
  let n = atomicLoad(&ctl[64u + g * 4u]);
  if (jst[jb + J_ST] < 250u) { jst[jb + J_ST] = select(1u, 0u, n > 0u); }
  let nom = job[g * JW + 4u];   // -c y -l con varios ficheros: el nombre, en los argumentos desde A + nom
  if ((fl & 384u) != 0u) {   // -l (128): el nombre si hay alguna; -L (256): si no hay ninguna
    wb_start(dsc[job[g * JW + 1u] * 4u]);
    if ((n > 0u) == ((fl & 128u) != 0u)) { wb_texto(A + nom); wb_put(10u); }
    out_set(g, wb_end());
  } else if ((fl & 8u) != 0u) {
    wb_start(dsc[job[g * JW + 1u] * 4u]);
    if (nom != 0u) { wb_texto(A + nom); wb_put(58u); }
    wb_num(n, 0u); wb_put(10u);
    out_set(g, wb_end());
  }
}

// grep con contexto (-A, -B, -C) o con el nombre del fichero (-H): las marcas de grep_l ya sumadas
// (J_RUN: cuántas líneas elegidas hay antes de cada una). job 3: líneas después (-A), 4: antes (-B),
// 5: el flujo con el nombre (0 si no va). Cuatro segmentos por línea: «--», el nombre, «N:» o «N-», la línea.
// Bandera 4096: hay contexto (entonces «--» entre grupos que no se tocan).
@compute @workgroup_size(64)
fn grepx_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  let A = job[g * JW + 2u]; let fl = job[A + 1u];
  let ca = job[g * JW + 3u]; let cb = job[g * JW + 4u]; let nd = job[g * JW + 5u];
  let r = lrange(g, c);
  let P = jst[jb + J_RUN]; let n = jst[jb + J_NLINES];
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST]; let ex = jst[jb + J_EXTRA];
  var noff = 0u; var nlen = 0u;
  if (nd != 0u) { noff = dsc[nd * 4u]; nlen = dsc[nd * 4u + 1u]; }
  for (var i = r.x; i < r.y; i++) {
    let esM = mem[P + i + 1u] != mem[P + i];
    let sel = mem[P + min(n, i + cb + 1u)] != mem[P + i - min(i, ca)];
    var sep = false;
    if (sel && (fl & 4096u) != 0u) {
      if (i > 0u && mem[P + min(n, i + cb)] != 0u) {   // hay alguna elegida antes: «--» si la anterior no lo está
        let j = i - 1u;
        sep = mem[P + min(n, j + cb + 1u)] == mem[P + j - min(j, ca)];
      } else { sep = (fl & 8192u) != 0u; }   // la primera de un fichero que no es el primero (cat quita la que sobra)
    }
    let q = 4u * i;
    var l0 = 0u; var l2 = 0u;
    if (sep) { wb_start((ex + q) * 4u); wb_put(45u); wb_put(45u); wb_put(10u); l0 = wb_end(); }
    if (sel && ((fl & 16u) != 0u || nd != 0u)) {
      wb_start((ex + q + 1u) * 4u);
      if (nd != 0u) { wb_put(select(45u, 58u, esM)); }
      if ((fl & 16u) != 0u) { wb_num(i + 1u, 0u); wb_put(select(45u, 58u, esM)); }
      l2 = wb_end();
    }
    mem[src + q] = (ex + q) * 4u; mem[dst + q] = l0;
    mem[src + q + 1u] = noff; mem[dst + q + 1u] = select(0u, nlen, sel);
    mem[src + q + 2u] = (ex + q + 1u) * 4u; mem[dst + q + 2u] = l2;
    let s = line_s(i); let unt = line_unt(i);
    mem[src + q + 3u] = (c_off + s) | select(0u, NLF, unt);
    mem[dst + q + 3u] = select(0u, mem[c_lines + i + 1u] - s + select(0u, 1u, unt), sel);
  }
}

// ---------------------------------------------------------------- sort
//
// Bitónico: cada elemento es (8 primeros bytes de la línea, línea); si empatan se comparan las líneas
// enteras. Hasta BLK elementos se ordenan en la memoria compartida de un grupo; los pasos más largos
// van por la memoria global. Los tamaños de cada paso los pone sort_args en `ind` (los lanza la GPU
// sin preguntar al anfitrión cuántas líneas hay). job 3: 1 -r, 2 -n, 4 -u.

fn key8(s: u32, ce: u32) -> vec2<u32> {
  var k0 = 0u; var k1 = 0u;
  for (var q = 0u; q < 8u; q++) {
    var b = 0u;
    if (s + q < ce) { b = rb(c_off + s + q); }
    if (q < 4u) { k0 |= b << (24u - 8u * q); } else { k1 |= b << (24u - 8u * (q - 4u)); }
  }
  return vec2<u32>(k0, k1);
}
fn keynum(s: u32, ce: u32) -> vec2<u32> {
  var p = s;
  loop { if (p >= ce) { break; } let b = rb(c_off + p); if (b != 32u && b != 9u) { break; } p += 1u; }
  var neg = false;
  if (p < ce && rb(c_off + p) == 45u) { neg = true; p += 1u; }
  var ip = 0u; var big = false;
  loop {
    if (p >= ce) { break; }
    let d = rb(c_off + p) - 48u;
    if (d > 9u) { break; }
    if (ip > 214748363u) { big = true; } else { ip = ip * 10u + d; }
    p += 1u;
  }
  var fr = 0u; var nd = 0u;
  if (p < ce && rb(c_off + p) == 46u) {
    p += 1u;
    loop {
      if (p >= ce) { break; }
      let d = rb(c_off + p) - 48u;
      if (d > 9u) { break; }
      if (nd < 9u) { fr = fr * 10u + d; nd += 1u; }
      p += 1u;
    }
  }
  loop { if (nd >= 9u) { break; } fr *= 10u; nd += 1u; }
  if (big) { ip = 0x7fffffffu; }
  if (neg && (ip != 0u || fr != 0u)) { return vec2<u32>(0x7fffffffu - ip, 999999999u - fr); }
  return vec2<u32>(0x80000000u + ip, fr);
}
// Claves (-k): args 0 cuántas, 1 separador (NONE: blancos), y por clave 6 palabras: campo y carácter
// del principio, campo (NONE: hasta el final) y carácter (0: el campo entero) del final, marcas (1 n,
// 2 r, 4 f, 8 b al principio, 16 b al final). Los rangos de cada línea (4 palabras: dos claves), en J_RUN.
fn sk_bl(p: u32) -> bool { let b = rb(c_off + p); return b == 32u || b == 9u; }
fn sk_campo(s: u32, ce: u32, sep: u32, f: u32) -> vec2<u32> {
  var p = s;
  if (sep != NONE) {
    for (var k = 1u; k < f; k++) {
      loop { if (p >= ce) { return vec2<u32>(ce, ce); } if (rb(c_off + p) == sep) { break; } p += 1u; }
      p += 1u;
    }
    var e = p;
    loop { if (e >= ce || rb(c_off + e) == sep) { break; } e += 1u; }
    return vec2<u32>(p, e);
  }
  for (var k = 1u; k < f; k++) {
    if (p >= ce) { return vec2<u32>(ce, ce); }
    loop { if (p >= ce || !sk_bl(p)) { break; } p += 1u; }
    loop { if (p >= ce || sk_bl(p)) { break; } p += 1u; }
  }
  if (p >= ce) { return vec2<u32>(ce, ce); }
  var e = p;
  loop { if (e >= ce || !sk_bl(e)) { break; } e += 1u; }
  loop { if (e >= ce || sk_bl(e)) { break; } e += 1u; }
  return vec2<u32>(p, e);
}
fn sk_rango(s: u32, ce: u32, k: u32) -> vec2<u32> {
  let sep = job[k_A + 1u]; let K = k_A + 2u + 6u * k;
  let f1 = job[K]; let c1 = job[K + 1u]; let f2 = job[K + 2u]; let c2 = job[K + 3u]; let fl = job[K + 4u];
  let F1 = sk_campo(s, ce, sep, f1);
  var a = F1.x;
  if ((fl & 8u) != 0u) { loop { if (a >= F1.y || !sk_bl(a)) { break; } a += 1u; } }
  a = min(a + c1 - 1u, ce);   // como GNU: el carácter puede pasar del campo, hasta el final de la línea
  var b = ce;
  if (f2 != NONE) {
    let F2 = sk_campo(s, ce, sep, f2);
    if (c2 == 0u) { b = F2.y; }
    else {
      var q = F2.x;
      if ((fl & 16u) != 0u) { loop { if (q >= F2.y || !sk_bl(q)) { break; } q += 1u; } }
      b = min(q + c2, ce);
    }
  }
  if (b < a) { b = a; }
  return vec2<u32>(a, b);
}
fn sk_may(b: u32, f: bool) -> u32 { if (f && b >= 97u && b <= 122u) { return b - 32u; } return b; }
fn key8f(s: u32, ce: u32, f: bool) -> vec2<u32> {
  var k0 = 0u; var k1 = 0u;
  for (var q = 0u; q < 8u; q++) {
    var b = 0u;
    if (s + q < ce) { b = sk_may(rb(c_off + s + q), f); }
    if (q < 4u) { k0 |= b << (24u - 8u * q); } else { k1 |= b << (24u - 8u * (q - 4u)); }
  }
  return vec2<u32>(k0, k1);
}
fn cmp_rng(as_: u32, ae: u32, bs: u32, be: u32, desde: u32, f: bool) -> i32 {
  let la = ae - as_; let lb = be - bs; let n = min(la, lb);
  for (var q = desde; q < n; q++) {
    let x = sk_may(rb(c_off + as_ + q), f); let y = sk_may(rb(c_off + bs + q), f);
    if (x != y) { return select(1, -1, x < y); }
  }
  if (la == lb) { return 0; }
  return select(1, -1, la < lb);
}
// ultimo: con la última comparación (la línea entera, o el orden de entrada con -s / -u)
fn cmp_k(a0: u32, a1: u32, ai: u32, b0: u32, b1: u32, bi: u32, ultimo: bool) -> i32 {
  let nk = job[k_A];
  for (var k = 0u; k < nk; k++) {
    let fl = job[k_A + 2u + 6u * k + 4u];
    let fo = (fl & 4u) != 0u;
    let as_ = mem[k_R + 4u * ai + 2u * k]; let ae = mem[k_R + 4u * ai + 2u * k + 1u];
    let bs = mem[k_R + 4u * bi + 2u * k]; let be = mem[k_R + 4u * bi + 2u * k + 1u];
    var r = 0;
    if ((fl & 1u) != 0u) {
      var x = vec2<u32>(a0, a1); var y = vec2<u32>(b0, b1);
      if (k != 0u) { x = keynum(as_, ae); y = keynum(bs, be); }
      if (x.x != y.x) { r = select(1, -1, x.x < y.x); } else if (x.y != y.y) { r = select(1, -1, x.y < y.y); }
    } else if (k == 0u) {
      if (a0 != b0) { r = select(1, -1, a0 < b0); }
      else if (a1 != b1) { r = select(1, -1, a1 < b1); }
      else { r = cmp_rng(as_, ae, bs, be, 8u, fo); }
    } else { r = cmp_rng(as_, ae, bs, be, 0u, fo); }
    if ((fl & 2u) != 0u) { r = -r; }
    if (r != 0) { return r; }
  }
  if (!ultimo) { return 0; }
  if (c_stab) { if (ai == bi) { return 0; } return select(1, -1, ai < bi); }
  var r = cmp_bytes(ai, bi, 0u);
  if (c_rev) { r = -r; }
  return r;
}
fn cmp_el(a0: u32, a1: u32, ai: u32, b0: u32, b1: u32, bi: u32) -> i32 {
  if (ai == NONE || bi == NONE) {
    if (ai == bi) { return 0; }
    return select(-1, 1, ai == NONE);
  }
  if (c_keys) { return cmp_k(a0, a1, ai, b0, b1, bi, true); }
  var r = 0;
  if (a0 != b0) { r = select(1, -1, a0 < b0); }
  else if (a1 != b1) { r = select(1, -1, a1 < b1); }
  else { r = cmp_bytes(ai, bi, select(8u, 0u, c_num)); }
  if (c_rev) { r = -r; }
  return r;
}

@compute @workgroup_size(64)
fn sort_keys(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  ctx(g);
  let r = lrange(g, c);
  let sb = jst[jb + J_SORT];
  for (var i = r.x; i < r.y; i++) {
    let s = line_s(i); let ce = line_ce(i);
    var k: vec2<u32>;
    if (c_keys) {
      let nk = job[k_A];
      for (var q = 0u; q < nk; q++) { let kr = sk_rango(s, ce, q); mem[k_R + 4u * i + 2u * q] = kr.x; mem[k_R + 4u * i + 2u * q + 1u] = kr.y; }
      let a = mem[k_R + 4u * i]; let b = mem[k_R + 4u * i + 1u];
      let fl = job[k_A + 6u];
      if ((fl & 1u) != 0u) { k = keynum(a, b); } else { k = key8f(a, b, (fl & 4u) != 0u); }
    }
    else if (c_num) { k = keynum(s, ce); } else { k = key8(s, ce); }
    mem[sb + 3u * i] = k.x; mem[sb + 3u * i + 1u] = k.y; mem[sb + 3u * i + 2u] = i;
  }
}

// Un solo hilo: los tamaños de los pasos, en el orden en que los lanza el anfitrión. u.a: la cota de P.
@compute @workgroup_size(1)
fn sort_args() {
  let P = max(atomicLoad(&ctl[2]), 1u);
  let n = u.n;
  var w = 0u;
  ind[0] = max(1u, P / BLK); ind[1] = n; ind[2] = 1u;
  w = 3u;
  for (var k = 2u * BLK; k <= u.a; k <<= 1u) {
    for (var j = k >> 1u; j >= BLK; j >>= 1u) {
      ind[w] = select(0u, (P / 2u + 63u) / 64u, k <= P); ind[w + 1u] = n; ind[w + 2u] = 1u; w += 3u;
    }
    ind[w] = select(0u, P / BLK, k <= P); ind[w + 1u] = n; ind[w + 2u] = 1u; w += 3u;
  }
}

var<workgroup> sk0: array<u32, 1024>;
var<workgroup> sk1: array<u32, 1024>;
var<workgroup> si: array<u32, 1024>;
var<workgroup> w_p: u32;
fn bstep(t: u32, bs: u32, j: u32, k: u32, b0: u32) {
  for (var q = t; q < bs / 2u; q += 256u) {
    let i = 2u * j * (q / j) + (q % j);
    let l = i + j;
    let asc = ((b0 + i) & k) == 0u;
    let c = cmp_el(sk0[i], sk1[i], si[i], sk0[l], sk1[l], si[l]);
    if ((asc && c > 0) || (!asc && c < 0)) {
      let x0 = sk0[i]; let x1 = sk1[i]; let xi = si[i];
      sk0[i] = sk0[l]; sk1[i] = sk1[l]; si[i] = si[l];
      sk0[l] = x0; sk1[l] = x1; si[l] = xi;
    }
  }
}
// u.a = 0: ordena cada bloque entero (los que faltan hasta P son «infinito»); u.a = 1: termina el paso k = u.b
@compute @workgroup_size(256)
fn sort_local(@builtin(local_invocation_index) t: u32, @builtin(workgroup_id) wid: vec3<u32>) {
  let g = u.base + wid.y; let jb = g * JS;
  if (t == 0u) {
    var P = jst[jb + J_P];
    if (jst[jb + J_ST] >= 250u || (u.a == 1u && u.b > P)) { P = 0u; }
    w_p = P;
  }
  let P = workgroupUniformLoad(&w_p);
  let bs = min(P, BLK);
  if (bs == 0u) { return; }
  let b0 = wid.x * bs;
  if (b0 >= P) { return; }
  ctx(g);
  let sb = jst[jb + J_SORT]; let nlines = jst[jb + J_NLINES];
  for (var e = t; e < bs; e += 256u) {
    let gi = b0 + e;
    if (u.a == 0u && gi >= nlines) { sk0[e] = NONE; sk1[e] = NONE; si[e] = NONE; }
    else { sk0[e] = mem[sb + 3u * gi]; sk1[e] = mem[sb + 3u * gi + 1u]; si[e] = mem[sb + 3u * gi + 2u]; }
  }
  workgroupBarrier();
  if (u.a == 1u) {
    for (var j = bs >> 1u; j > 0u; j >>= 1u) { bstep(t, bs, j, u.b, b0); workgroupBarrier(); }
  } else {
    for (var k = 2u; k <= bs; k <<= 1u) {
      for (var j = k >> 1u; j > 0u; j >>= 1u) { bstep(t, bs, j, k, b0); workgroupBarrier(); }
    }
  }
  for (var e = t; e < bs; e += 256u) {
    let gi = b0 + e;
    mem[sb + 3u * gi] = sk0[e]; mem[sb + 3u * gi + 1u] = sk1[e]; mem[sb + 3u * gi + 2u] = si[e];
  }
}

// Un paso largo (k = u.a, j = u.b) por la memoria global: un hilo por pareja
@compute @workgroup_size(64)
fn sort_glob(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS;
  let P = jst[jb + J_P]; let k = u.a; let j = u.b; let q = id.x;
  if (jst[jb + J_ST] >= 250u || k > P || q >= P / 2u) { return; }
  ctx(g);
  let sb = jst[jb + J_SORT];
  let i = 2u * j * (q / j) + (q % j);
  let l = i + j;
  let a = sb + 3u * i; let b = sb + 3u * l;
  let c = cmp_el(mem[a], mem[a + 1u], mem[a + 2u], mem[b], mem[b + 1u], mem[b + 2u]);
  let asc = (i & k) == 0u;
  if ((asc && c > 0) || (!asc && c < 0)) {
    let x0 = mem[a]; let x1 = mem[a + 1u]; let xi = mem[a + 2u];
    mem[a] = mem[b]; mem[a + 1u] = mem[b + 1u]; mem[a + 2u] = mem[b + 2u];
    mem[b] = x0; mem[b + 1u] = x1; mem[b + 2u] = xi;
  }
}

// Un hilo por trozo (las posiciones como si fueran líneas): un segmento por posición
@compute @workgroup_size(64)
fn sort_segs(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  ctx(g);
  let uq = (job[g * JW + 3u] & 4u) != 0u;
  let r = lrange(g, c);
  let sb = jst[jb + J_SORT]; let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST];
  for (var q = r.x; q < r.y; q++) {
    let e = sb + 3u * q;
    let i = mem[e + 2u];
    var keep = true;
    if (uq && q > 0u) {
      if (c_keys) { keep = cmp_k(mem[e - 3u], mem[e - 2u], mem[e - 1u], mem[e], mem[e + 1u], i, false) != 0; }
      else if (c_num) { keep = mem[e] != mem[e - 3u] || mem[e + 1u] != mem[e - 2u]; }
      else { keep = cmp_bytes(mem[e - 1u], i, 0u) != 0; }
    }
    let s = line_s(i); let unt = line_unt(i);
    mem[src + q] = (c_off + s) | select(0u, NLF, unt);
    mem[dst + q] = select(0u, mem[c_lines + i + 1u] - s + select(0u, 1u, unt), keep);
  }
}

// ---------------------------------------------------------------- uniq (job 3: 1 -c, 2 -d, 4 -u)

@compute @workgroup_size(64)
fn uniq_flags(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  ctx(g);
  let r = lrange(g, c);
  let run = jst[jb + J_RUN];
  for (var i = r.x; i < r.y; i++) { mem[run + i] = select(0u, 1u, i == 0u || cmp_bytes(i - 1u, i, 0u) != 0); }
}
@compute @workgroup_size(64)
fn uniq_scatter(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  let r = lrange(g, c);
  let run = jst[jb + J_RUN]; let aux = jst[jb + J_AUX];
  for (var i = r.x; i < r.y; i++) { if (mem[run + i + 1u] != mem[run + i]) { mem[aux + mem[run + i]] = i; } }
}
@compute @workgroup_size(64)
fn uniq_segs(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  ctx(g);
  let fl = job[g * JW + 3u];
  let r = lrange(g, c);
  let run = jst[jb + J_RUN]; let aux = jst[jb + J_AUX];
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST]; let ex = jst[jb + J_EXTRA];
  for (var i = r.x; i < r.y; i++) {
    let k = mem[run + i];
    if (mem[run + i + 1u] == k) { continue; }
    let n = mem[aux + k + 1u] - i;
    let keep = !((fl & 2u) != 0u && n < 2u) && !((fl & 4u) != 0u && n != 1u);
    let s = line_s(i); let unt = line_unt(i);
    let sv = (c_off + s) | select(0u, NLF, unt);
    let ln = select(0u, mem[c_lines + i + 1u] - s + select(0u, 1u, unt), keep);
    if ((fl & 1u) == 0u) {
      mem[src + k] = sv; mem[dst + k] = ln;
    } else {
      var nb = 0u;
      if (keep) { wb_start((ex + 3u * k) * 4u); wb_num(n, 7u); wb_put(32u); nb = wb_end(); }
      mem[src + 2u * k] = (ex + 3u * k) * 4u; mem[dst + 2u * k] = nb;
      mem[src + 2u * k + 1u] = sv; mem[dst + 2u * k + 1u] = ln;
    }
  }
}

// ---------------------------------------------------------------- cut
// args: modo (0 -f, 1 -b/-c), delimitador, -s, R, R parejas (desde, hasta) de 1 en adelante, ordenadas y
// sin solaparse. Por línea, u.b = 2R+1 segmentos (R del que más tenga): los trozos, sus delimitadores y el '\n'.

@compute @workgroup_size(64)
fn cut_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  ctx(g);
  let A = job[g * JW + 2u];
  let mode = job[A]; let dl = job[A + 1u]; let sflag = job[A + 2u]; let R = job[A + 3u];
  let K = u.b;   // 2R+1 del trabajo con más trozos del grupo
  let r = lrange(g, c);
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST];
  for (var i = r.x; i < r.y; i++) {
    let s = line_s(i); let ce = line_ce(i);
    let b0 = i * K;
    for (var k = 0u; k < K; k++) { mem[src + b0 + k] = 0u; mem[dst + b0 + k] = 0u; }
    var k = 0u;
    var printed = false;
    if (mode == 1u) {
      let L = ce - s;
      for (var ri = 0u; ri < R; ri++) {
        let a = job[A + 4u + 2u * ri] - 1u; let b = min(job[A + 5u + 2u * ri], L);
        if (a >= b) { continue; }
        mem[src + b0 + k] = c_off + s + a; mem[dst + b0 + k] = b - a; k += 1u;
      }
    } else {
      var hay = false;
      for (var p = s; p < ce; p++) { if (rb(c_off + p) == dl) { hay = true; break; } }
      if (!hay) {
        if (sflag != 0u) { continue; }
        mem[src + b0] = c_off + s; mem[dst + b0] = ce - s; k = 1u;
      } else {
        var ri = 0u; var f = 1u; var fs = s; var open = false; var rs = 0u;
        for (var p = s; p <= ce; p++) {
          let fin = p == ce;
          var b = 0u;
          if (!fin) { b = rb(c_off + p); }
          if (fin || b == dl) {
            if (ri < R) {
              if (!open && f >= job[A + 4u + 2u * ri]) { open = true; rs = fs; }
              if (open && (f >= job[A + 5u + 2u * ri] || fin)) {
                if (printed) { mem[src + b0 + k] = dl; mem[dst + b0 + k] = 1u; k += 1u; }
                mem[src + b0 + k] = c_off + rs; mem[dst + b0 + k] = p - rs; k += 1u;
                printed = true; open = false; ri += 1u;
              }
            }
            f += 1u; fs = p + 1u;
            if (ri >= R) { break; }
          }
        }
      }
    }
    mem[src + b0 + K - 1u] = 10u; mem[dst + b0 + K - 1u] = 1u;
  }
}

// ---------------------------------------------------------------- tr
// args: 64 palabras con la tabla (un byte por byte), 8 con los que se borran, 8 con los que se aprietan

fn tr_map1(A: u32, b: u32) -> u32 { return (job[A + (b >> 2u)] >> ((b & 3u) << 3u)) & 0xffu; }
fn en_conj(B: u32, b: u32) -> bool { return ((job[B + (b >> 5u)] >> (b & 31u)) & 1u) != 0u; }

// Solo cambiar bytes: un hilo por palabra
@compute @workgroup_size(64)
fn tr_map(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y;
  let d = job[g * JW]; let o = job[g * JW + 1u]; let A = job[g * JW + 2u];
  var len = 0u; var off = 0u;
  if (d != NONE) { off = dsc[d * 4u]; len = dsc[d * 4u + 1u]; }
  let p = id.x * 4u;
  if (p >= len || p >= dsc[o * 4u + 2u]) { return; }
  let x = mem[(off + p) >> 2u];
  var y = 0u;
  for (var k = 0u; k < 4u; k++) { y |= tr_map1(A, (x >> (k * 8u)) & 0xffu) << (k * 8u); }
  mem[(dsc[o * 4u] + p) >> 2u] = y;
}

// Borrar o apretar: un hilo por trozo escribe lo suyo aparte y un segmento
@compute @workgroup_size(64)
fn tr_chunk(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH]) { return; }
  let A = job[g * JW + 2u]; let sq = (job[g * JW + 3u] & 1u) != 0u;
  let len = jst[jb + J_LEN]; let off = jst[jb + J_OFF];
  let p0 = c * CH; let p1 = min(len, p0 + CH);
  var prev = NONE;
  if (sq) {
    var q = p0;
    loop {
      if (q == 0u) { break; }
      q -= 1u;
      let b = rb(off + q);
      if (!en_conj(A + 64u, b)) { prev = tr_map1(A, b); break; }
    }
  }
  let slot = jst[jb + J_EXTRA] + c * (CH / 4u);
  wb_start(slot * 4u);
  for (var p = p0; p < p1; p++) {
    let b = rb(off + p);
    if (en_conj(A + 64u, b)) { continue; }
    let o = tr_map1(A, b);
    if (sq && o == prev && en_conj(A + 72u, o)) { continue; }
    wb_put(o);
    prev = o;
  }
  let n = wb_end();
  mem[jst[jb + J_SRC] + c] = slot * 4u; mem[jst[jb + J_DST] + c] = n;
}

// ---------------------------------------------------------------- seq, /dev/urandom, /dev/zero

// args: primero, paso (i32), piezas, piezas × (número, byte, bytes por número). job 4: bytes en total
fn seq_byte(A: u32, p: u32) -> u32 {
  let np = job[A + 2u];
  var pi = 0u;
  for (var i = 1u; i < np; i++) { if (job[A + 4u + 3u * i] <= p) { pi = i; } else { break; } }
  let k0 = job[A + 3u + 3u * pi]; let o0 = job[A + 4u + 3u * pi]; let L = job[A + 5u + 3u * pi];
  let k = k0 + (p - o0) / L; let pos = (p - o0) % L;
  if (pos == L - 1u) { return 10u; }
  let v = bitcast<i32>(job[A]) + i32(k) * bitcast<i32>(job[A + 1u]);
  let neg = v < 0;
  let a = select(u32(v), u32(-v), neg);
  var pp = pos;
  if (neg) { if (pos == 0u) { return 45u; } pp = pos - 1u; }
  let nd = L - 1u - select(0u, 1u, neg);
  var div = 1u;
  for (var t = 0u; t + 1u + pp < nd; t++) { div *= 10u; }
  return 48u + (a / div) % 10u;
}
@compute @workgroup_size(64)
fn seq_gen(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y;
  let total = job[g * JW + 4u]; let A = job[g * JW + 2u];
  let i = u.a + id.x;
  if (i == 0u) { out_set(g, total); }
  let p0 = i * 4u;
  if (p0 >= total || p0 >= out_cap(g)) { return; }
  var w = 0u;
  for (var b = 0u; b < 4u; b++) { if (p0 + b < total) { w |= seq_byte(A, p0 + b) << (b * 8u); } }
  mem[(dsc[job[g * JW + 1u] * 4u] + p0) >> 2u] = w;
}

fn mezcla(x: u32) -> u32 {
  var z = x;
  z ^= z >> 16u; z *= 0x7feb352du; z ^= z >> 15u; z *= 0x846ca68bu; z ^= z >> 16u;
  return z;
}
// job 3: semilla, 4: bytes, 5: 1 = ceros
@compute @workgroup_size(64)
fn urand(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y;
  let n = job[g * JW + 4u];
  let i = u.a + id.x;
  if (i == 0u) { out_set(g, n); }
  let p = i * 4u;
  if (p >= n || p >= out_cap(g)) { return; }
  var w = 0u;
  if (job[g * JW + 5u] == 0u) { w = mezcla(mezcla(i * 0x9e3779b1u + job[g * JW + 3u]) ^ 0x85ebca6bu); }
  mem[(dsc[job[g * JW + 1u] * 4u] + p) >> 2u] = w;
}

// ---------------------------------------------------------------- md5sum y sha256sum
// Un hilo por fichero. Escribe «resumen  nombre\n» (args: nombre).

// (de resumen.wgsl)
fn md5_bloque(h: vec4<u32>, m: array<u32, 16>) -> vec4<u32> {
  var a = h.x; var b = h.y; var c = h.z; var d = h.w;
  { let t = a + ((b & c) | (~b & d)) + 0xd76aa478u + m[0]; a = b + ((t << 7u) | (t >> 25u)); }
  { let t = d + ((a & b) | (~a & c)) + 0xe8c7b756u + m[1]; d = a + ((t << 12u) | (t >> 20u)); }
  { let t = c + ((d & a) | (~d & b)) + 0x242070dbu + m[2]; c = d + ((t << 17u) | (t >> 15u)); }
  { let t = b + ((c & d) | (~c & a)) + 0xc1bdceeeu + m[3]; b = c + ((t << 22u) | (t >> 10u)); }
  { let t = a + ((b & c) | (~b & d)) + 0xf57c0fafu + m[4]; a = b + ((t << 7u) | (t >> 25u)); }
  { let t = d + ((a & b) | (~a & c)) + 0x4787c62au + m[5]; d = a + ((t << 12u) | (t >> 20u)); }
  { let t = c + ((d & a) | (~d & b)) + 0xa8304613u + m[6]; c = d + ((t << 17u) | (t >> 15u)); }
  { let t = b + ((c & d) | (~c & a)) + 0xfd469501u + m[7]; b = c + ((t << 22u) | (t >> 10u)); }
  { let t = a + ((b & c) | (~b & d)) + 0x698098d8u + m[8]; a = b + ((t << 7u) | (t >> 25u)); }
  { let t = d + ((a & b) | (~a & c)) + 0x8b44f7afu + m[9]; d = a + ((t << 12u) | (t >> 20u)); }
  { let t = c + ((d & a) | (~d & b)) + 0xffff5bb1u + m[10]; c = d + ((t << 17u) | (t >> 15u)); }
  { let t = b + ((c & d) | (~c & a)) + 0x895cd7beu + m[11]; b = c + ((t << 22u) | (t >> 10u)); }
  { let t = a + ((b & c) | (~b & d)) + 0x6b901122u + m[12]; a = b + ((t << 7u) | (t >> 25u)); }
  { let t = d + ((a & b) | (~a & c)) + 0xfd987193u + m[13]; d = a + ((t << 12u) | (t >> 20u)); }
  { let t = c + ((d & a) | (~d & b)) + 0xa679438eu + m[14]; c = d + ((t << 17u) | (t >> 15u)); }
  { let t = b + ((c & d) | (~c & a)) + 0x49b40821u + m[15]; b = c + ((t << 22u) | (t >> 10u)); }
  { let t = a + ((d & b) | (~d & c)) + 0xf61e2562u + m[1]; a = b + ((t << 5u) | (t >> 27u)); }
  { let t = d + ((c & a) | (~c & b)) + 0xc040b340u + m[6]; d = a + ((t << 9u) | (t >> 23u)); }
  { let t = c + ((b & d) | (~b & a)) + 0x265e5a51u + m[11]; c = d + ((t << 14u) | (t >> 18u)); }
  { let t = b + ((a & c) | (~a & d)) + 0xe9b6c7aau + m[0]; b = c + ((t << 20u) | (t >> 12u)); }
  { let t = a + ((d & b) | (~d & c)) + 0xd62f105du + m[5]; a = b + ((t << 5u) | (t >> 27u)); }
  { let t = d + ((c & a) | (~c & b)) + 0x02441453u + m[10]; d = a + ((t << 9u) | (t >> 23u)); }
  { let t = c + ((b & d) | (~b & a)) + 0xd8a1e681u + m[15]; c = d + ((t << 14u) | (t >> 18u)); }
  { let t = b + ((a & c) | (~a & d)) + 0xe7d3fbc8u + m[4]; b = c + ((t << 20u) | (t >> 12u)); }
  { let t = a + ((d & b) | (~d & c)) + 0x21e1cde6u + m[9]; a = b + ((t << 5u) | (t >> 27u)); }
  { let t = d + ((c & a) | (~c & b)) + 0xc33707d6u + m[14]; d = a + ((t << 9u) | (t >> 23u)); }
  { let t = c + ((b & d) | (~b & a)) + 0xf4d50d87u + m[3]; c = d + ((t << 14u) | (t >> 18u)); }
  { let t = b + ((a & c) | (~a & d)) + 0x455a14edu + m[8]; b = c + ((t << 20u) | (t >> 12u)); }
  { let t = a + ((d & b) | (~d & c)) + 0xa9e3e905u + m[13]; a = b + ((t << 5u) | (t >> 27u)); }
  { let t = d + ((c & a) | (~c & b)) + 0xfcefa3f8u + m[2]; d = a + ((t << 9u) | (t >> 23u)); }
  { let t = c + ((b & d) | (~b & a)) + 0x676f02d9u + m[7]; c = d + ((t << 14u) | (t >> 18u)); }
  { let t = b + ((a & c) | (~a & d)) + 0x8d2a4c8au + m[12]; b = c + ((t << 20u) | (t >> 12u)); }
  { let t = a + (b ^ c ^ d) + 0xfffa3942u + m[5]; a = b + ((t << 4u) | (t >> 28u)); }
  { let t = d + (a ^ b ^ c) + 0x8771f681u + m[8]; d = a + ((t << 11u) | (t >> 21u)); }
  { let t = c + (d ^ a ^ b) + 0x6d9d6122u + m[11]; c = d + ((t << 16u) | (t >> 16u)); }
  { let t = b + (c ^ d ^ a) + 0xfde5380cu + m[14]; b = c + ((t << 23u) | (t >> 9u)); }
  { let t = a + (b ^ c ^ d) + 0xa4beea44u + m[1]; a = b + ((t << 4u) | (t >> 28u)); }
  { let t = d + (a ^ b ^ c) + 0x4bdecfa9u + m[4]; d = a + ((t << 11u) | (t >> 21u)); }
  { let t = c + (d ^ a ^ b) + 0xf6bb4b60u + m[7]; c = d + ((t << 16u) | (t >> 16u)); }
  { let t = b + (c ^ d ^ a) + 0xbebfbc70u + m[10]; b = c + ((t << 23u) | (t >> 9u)); }
  { let t = a + (b ^ c ^ d) + 0x289b7ec6u + m[13]; a = b + ((t << 4u) | (t >> 28u)); }
  { let t = d + (a ^ b ^ c) + 0xeaa127fau + m[0]; d = a + ((t << 11u) | (t >> 21u)); }
  { let t = c + (d ^ a ^ b) + 0xd4ef3085u + m[3]; c = d + ((t << 16u) | (t >> 16u)); }
  { let t = b + (c ^ d ^ a) + 0x04881d05u + m[6]; b = c + ((t << 23u) | (t >> 9u)); }
  { let t = a + (b ^ c ^ d) + 0xd9d4d039u + m[9]; a = b + ((t << 4u) | (t >> 28u)); }
  { let t = d + (a ^ b ^ c) + 0xe6db99e5u + m[12]; d = a + ((t << 11u) | (t >> 21u)); }
  { let t = c + (d ^ a ^ b) + 0x1fa27cf8u + m[15]; c = d + ((t << 16u) | (t >> 16u)); }
  { let t = b + (c ^ d ^ a) + 0xc4ac5665u + m[2]; b = c + ((t << 23u) | (t >> 9u)); }
  { let t = a + (c ^ (b | ~d)) + 0xf4292244u + m[0]; a = b + ((t << 6u) | (t >> 26u)); }
  { let t = d + (b ^ (a | ~c)) + 0x432aff97u + m[7]; d = a + ((t << 10u) | (t >> 22u)); }
  { let t = c + (a ^ (d | ~b)) + 0xab9423a7u + m[14]; c = d + ((t << 15u) | (t >> 17u)); }
  { let t = b + (d ^ (c | ~a)) + 0xfc93a039u + m[5]; b = c + ((t << 21u) | (t >> 11u)); }
  { let t = a + (c ^ (b | ~d)) + 0x655b59c3u + m[12]; a = b + ((t << 6u) | (t >> 26u)); }
  { let t = d + (b ^ (a | ~c)) + 0x8f0ccc92u + m[3]; d = a + ((t << 10u) | (t >> 22u)); }
  { let t = c + (a ^ (d | ~b)) + 0xffeff47du + m[10]; c = d + ((t << 15u) | (t >> 17u)); }
  { let t = b + (d ^ (c | ~a)) + 0x85845dd1u + m[1]; b = c + ((t << 21u) | (t >> 11u)); }
  { let t = a + (c ^ (b | ~d)) + 0x6fa87e4fu + m[8]; a = b + ((t << 6u) | (t >> 26u)); }
  { let t = d + (b ^ (a | ~c)) + 0xfe2ce6e0u + m[15]; d = a + ((t << 10u) | (t >> 22u)); }
  { let t = c + (a ^ (d | ~b)) + 0xa3014314u + m[6]; c = d + ((t << 15u) | (t >> 17u)); }
  { let t = b + (d ^ (c | ~a)) + 0x4e0811a1u + m[13]; b = c + ((t << 21u) | (t >> 11u)); }
  { let t = a + (c ^ (b | ~d)) + 0xf7537e82u + m[4]; a = b + ((t << 6u) | (t >> 26u)); }
  { let t = d + (b ^ (a | ~c)) + 0xbd3af235u + m[11]; d = a + ((t << 10u) | (t >> 22u)); }
  { let t = c + (a ^ (d | ~b)) + 0x2ad7d2bbu + m[2]; c = d + ((t << 15u) | (t >> 17u)); }
  { let t = b + (d ^ (c | ~a)) + 0xeb86d391u + m[9]; b = c + ((t << 21u) | (t >> 11u)); }
  return h + vec4<u32>(a, b, c, d);
}
var<private> K256: array<u32, 64> = array<u32, 64>(0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u, 0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u, 0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau, 0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u, 0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u, 0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u, 0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u, 0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u);
var<private> W: array<u32, 80>;
var<private> HS: array<u32, 16>;
fn rotr(x: u32, n: u32) -> u32 { return (x >> n) | (x << (32u - n)); }
fn sha256_bloque() {
  for (var t = 16u; t < 64u; t++) {
    let x = W[t - 15u]; let y = W[t - 2u];
    let s0 = rotr(x, 7u) ^ rotr(x, 18u) ^ (x >> 3u);
    let s1 = rotr(y, 17u) ^ rotr(y, 19u) ^ (y >> 10u);
    W[t] = W[t - 16u] + s0 + W[t - 7u] + s1;
  }
  var a = HS[0]; var b = HS[1]; var c = HS[2]; var d = HS[3];
  var e = HS[4]; var f = HS[5]; var g = HS[6]; var h = HS[7];
  for (var t = 0u; t < 64u; t++) {
    let S1 = rotr(e, 6u) ^ rotr(e, 11u) ^ rotr(e, 25u);
    let ch = (e & f) ^ (~e & g);
    let t1 = h + S1 + ch + K256[t] + W[t];
    let S0 = rotr(a, 2u) ^ rotr(a, 13u) ^ rotr(a, 22u);
    let mj = (a & b) ^ (a & c) ^ (b & c);
    let t2 = S0 + mj;
    h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
  }
  HS[0] += a; HS[1] += b; HS[2] += c; HS[3] += d; HS[4] += e; HS[5] += f; HS[6] += g; HS[7] += h;
}

fn bswap(x: u32) -> u32 { return (x >> 24u) | ((x >> 8u) & 0xff00u) | ((x << 8u) & 0xff0000u) | (x << 24u); }
fn hex2(b: u32) {
  let h = b >> 4u; let l = b & 15u;
  wb_put(select(87u, 48u, h < 10u) + h);
  wb_put(select(87u, 48u, l < 10u) + l);
}

@compute @workgroup_size(64)
fn md5(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let d = job[g * JW];
  var len = 0u; var off = 0u;
  if (d != NONE) { off = dsc[d * 4u]; len = dsc[d * 4u + 1u]; }
  var h = vec4<u32>(0x67452301u, 0xefcdab89u, 0x98badcfeu, 0x10325476u);
  var m: array<u32, 16>;
  let nb = len / 64u;
  let w0 = off >> 2u;
  for (var b = 0u; b < nb; b++) {
    for (var k = 0u; k < 16u; k++) { m[k] = mem[w0 + b * 16u + k]; }
    h = md5_bloque(h, m);
  }
  let rem = len - nb * 64u;
  for (var k = 0u; k < 16u; k++) { m[k] = 0u; }
  for (var q = 0u; q < rem; q++) { m[q >> 2u] |= rb(off + nb * 64u + q) << ((q & 3u) * 8u); }
  m[rem >> 2u] |= 0x80u << ((rem & 3u) * 8u);
  if (rem >= 56u) {
    h = md5_bloque(h, m);
    for (var k = 0u; k < 16u; k++) { m[k] = 0u; }
  }
  m[14] = len << 3u; m[15] = len >> 29u;
  h = md5_bloque(h, m);
  wb_start(dsc[job[g * JW + 1u] * 4u]);
  for (var k = 0u; k < 4u; k++) { for (var b = 0u; b < 4u; b++) { hex2((h[k] >> (b * 8u)) & 0xffu); } }
  wb_put(32u); wb_put(32u); wb_texto(job[g * JW + 2u]); wb_put(10u);
  out_set(g, wb_end());
}

@compute @workgroup_size(64)
fn sha256(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x;
  let d = job[g * JW];
  var len = 0u; var off = 0u;
  if (d != NONE) { off = dsc[d * 4u]; len = dsc[d * 4u + 1u]; }
  HS[0] = 0x6a09e667u; HS[1] = 0xbb67ae85u; HS[2] = 0x3c6ef372u; HS[3] = 0xa54ff53au;
  HS[4] = 0x510e527fu; HS[5] = 0x9b05688cu; HS[6] = 0x1f83d9abu; HS[7] = 0x5be0cd19u;
  let nb = len / 64u;
  let w0 = off >> 2u;
  for (var b = 0u; b < nb; b++) {
    for (var k = 0u; k < 16u; k++) { W[k] = bswap(mem[w0 + b * 16u + k]); }
    sha256_bloque();
  }
  let rem = len - nb * 64u;
  for (var k = 0u; k < 16u; k++) { W[k] = 0u; }
  for (var q = 0u; q < rem; q++) { W[q >> 2u] |= rb(off + nb * 64u + q) << (24u - (q & 3u) * 8u); }
  W[rem >> 2u] |= 0x80u << (24u - (rem & 3u) * 8u);
  if (rem >= 56u) {
    sha256_bloque();
    for (var k = 0u; k < 16u; k++) { W[k] = 0u; }
  }
  W[14] = len >> 29u; W[15] = len << 3u;
  sha256_bloque();
  wb_start(dsc[job[g * JW + 1u] * 4u]);
  for (var k = 0u; k < 8u; k++) { for (var b = 0u; b < 4u; b++) { hex2((HS[k] >> (24u - b * 8u)) & 0xffu); } }
  wb_put(32u); wb_put(32u); wb_texto(job[g * JW + 2u]); wb_put(10u);
  out_set(g, wb_end());
}

// ---------------------------------------------------------------- salidas de tamaño libre (sed, awk)
//
// Cada hilo (un trozo de la entrada) deja sus segmentos (origen, longitud, línea) en una lista propia, en
// bloques que pide a la memoria de trabajo, y escribe sus textos en bloques propios. scanj (modo 3)
// suma cuántos deja cada trozo y seg_compact los pone en orden para gather. ctl[66 + 4g]: la línea en
// que se acaba (q de sed), como NONE - línea (0: no se acaba).

var<private> sl_head: u32;
var<private> sl_blk: u32;     // bloque: [siguiente, n, capacidad, (origen, longitud, línea)...]
var<private> sl_tot: u32;
var<private> sl_ok: bool;
var<private> xb_a: u32;       // bloque de texto: la palabra donde sigue
var<private> xb_left: u32;
var<private> xg: array<vec4<u32>, 8>;   // los últimos textos juntados por awk (CAT, en vm), para alargarlos sin copiarlos
var<private> xg_n: u32;

fn sl_init(cap: u32) {
  sl_tot = 0u; sl_ok = true; xb_a = 0u; xb_left = 0u;
  sl_head = alloc(3u + 3u * cap);
  if (sl_head == NONE) { sl_ok = false; return; }
  mem[sl_head] = 0u; mem[sl_head + 1u] = 0u; mem[sl_head + 2u] = cap;
  sl_blk = sl_head;
}
fn sl_put(src: u32, len: u32, line: u32) {
  if (!sl_ok) { return; }
  var n = mem[sl_blk + 1u];
  let cap = mem[sl_blk + 2u];
  if (n == cap) {
    let nc = min(cap * 2u, 8192u);
    let b = alloc(3u + 3u * nc);
    if (b == NONE) { sl_ok = false; return; }
    mem[b] = 0u; mem[b + 1u] = 0u; mem[b + 2u] = nc;
    mem[sl_blk] = b; sl_blk = b; n = 0u;
  }
  let e = sl_blk + 3u + 3u * n;
  mem[e] = src; mem[e + 1u] = len; mem[e + 2u] = line;
  mem[sl_blk + 1u] = n + 1u;
  sl_tot += 1u;
}
fn sl_quitar_nl() {   // el último segmento, sin su '\n' (la última línea no lo tenía)
  let n = mem[sl_blk + 1u];
  if (!sl_ok || n == 0u) { return; }
  let e = sl_blk + 3u + 3u * (n - 1u);
  if ((mem[e] & NLF) != 0u) { mem[e] &= ~NLF; mem[e + 1u] -= 1u; }
}
// Sitio para n bytes de texto, desde una palabra entera: el byte donde empieza, o NONE
fn xb_res(n: u32) -> u32 {
  let w = (n + 3u) / 4u;
  if (w > xb_left) {
    let tam = max(w, 256u);
    let b = alloc(tam);
    if (b == NONE) { sl_ok = false; return NONE; }
    xb_a = b; xb_left = tam;
  }
  let r = xb_a * 4u;
  xb_a += w; xb_left -= w;
  return r;
}
fn sl_fin(g: u32, c: u32) {
  let jb = g * JS;
  if (!sl_ok) { jst[jb + J_ST] = 255u; return; }
  mem[jst[jb + J_LIST] + c] = sl_head;
  mem[jst[jb + J_SEGC] + c] = sl_tot;
}

// Un hilo por trabajo: las listas por trozo
@compute @workgroup_size(64)
fn sl_prep(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  if (jst[jb + J_ST] >= 250u) { return; }
  let nch = jst[jb + J_NCH];
  let nl = nch * max(u.a, 1u);      // listas: las de los trozos (y, con u.a = 2, las del END de awk)
  let a = alloc(nl + 1u); let b = alloc(nl + 1u); let r = alloc(nch + 1u);
  if (a == NONE || b == NONE || r == NONE) { falla(jb); return; }
  for (var k = nch; k <= nl; k++) { mem[a + k] = 0u; mem[b + k] = 0u; }
  jst[jb + J_SEGC] = a; jst[jb + J_LIST] = b; jst[jb + J_RNG] = r;
}

@compute @workgroup_size(64)
fn seg_compact(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  let nch = jst[jb + J_NCH];
  if (c >= nch || jst[jb + J_ST] >= 250u) { return; }
  let q = atomicLoad(&ctl[66u + g * 4u]);
  let quit = select(NONE, NONE - q, q != 0u);
  let src = jst[jb + J_SRC]; let dst = jst[jb + J_DST];
  for (var cc = c; cc < nch * max(u.a, 1u); cc += nch) {   // u.a = 2: también las listas del END de awk
    var off = mem[jst[jb + J_SEGC] + cc];
    var b = mem[jst[jb + J_LIST] + cc];
    loop {
      if (b == 0u) { break; }
      let n = mem[b + 1u];
      for (var k = 0u; k < n; k++) {
        let e = b + 3u + 3u * k;
        mem[src + off] = mem[e];
        mem[dst + off] = select(0u, mem[e + 1u], mem[e + 2u] <= quit);
        off += 1u;
      }
      b = mem[b];
    }
  }
}

// ---------------------------------------------------------------- expresiones (er.js)
// Autómata de Glushkov con máscaras de 64 bits: el emparejamiento más a la izquierda y más largo.

fn rx_cls(R: u32, p: u32, ch: u32) -> bool {
  return ((job[R + 16u + p * 10u + (ch >> 5u)] >> (ch & 31u)) & 1u) != 0u;
}
fn rx_paso(R: u32, cur: vec2<u32>, ch: u32, primero: bool) -> vec2<u32> {
  var cand = vec2<u32>(job[R + 2u], job[R + 3u]);
  if (!primero) {
    cand = vec2<u32>(0u, 0u);
    for (var h = 0u; h < 2u; h++) {
      var m = cur[h];
      loop {
        if (m == 0u) { break; }
        let p = h * 32u + firstTrailingBit(m);
        m &= m - 1u;
        let f = R + 16u + p * 10u + 8u;
        cand = cand | vec2<u32>(job[f], job[f + 1u]);
      }
    }
  }
  var nx = vec2<u32>(0u, 0u);
  for (var h = 0u; h < 2u; h++) {
    var m = cand[h];
    loop {
      if (m == 0u) { break; }
      let b = firstTrailingBit(m);
      m &= m - 1u;
      if (rx_cls(R, h * 32u + b, ch)) { nx[h] |= 1u << b; }
    }
  }
  return nx;
}
fn rx_ult(R: u32, cur: vec2<u32>) -> bool { return ((cur.x & job[R + 4u]) | (cur.y & job[R + 5u])) != 0u; }
// Con centinelas (grep -w -x, ^ y $ en medio, nl -bp): la línea va entre dos '\n' virtuales y las
// posiciones son de 0 (el primer '\n') a rx_len + 2
var<private> rx_cen: bool;
var<private> rx_org: u32;
var<private> rx_len: u32;
fn rx_b(q: u32) -> u32 {
  if (rx_cen) { if (q == 0u || q == rx_len + 1u) { return 10u; } return rb(rx_org + q - 1u); }
  return rb(q);
}
fn gx_hay(R: u32, a: u32, n: u32) -> bool { rx_cen = true; rx_org = a; rx_len = n; return rx_hay(R, 0u, n + 2u); }

// El final más largo de un emparejamiento que empieza en p (bytes absolutos; la línea es [a0, a1)), o NONE
fn rx_desde(R: u32, a0: u32, a1: u32, p: u32) -> u32 {
  let fl = job[R + 1u];
  if ((fl & 1u) != 0u && p != a0) { return NONE; }
  let fin = (fl & 2u) != 0u;
  var best = NONE;
  if ((fl & 4u) != 0u && (!fin || p == a1)) { best = p; }
  var cur = vec2<u32>(0u, 0u);
  var q = p;
  loop {
    if (q >= a1) { break; }
    cur = rx_paso(R, cur, rx_b(q), q == p);
    if (cur.x == 0u && cur.y == 0u) { break; }
    q += 1u;
    if (rx_ult(R, cur) && (!fin || q == a1)) { best = q; }
  }
  return best;
}
// El primero (más a la izquierda y más largo) desde `desde`: (empieza, acaba) o (NONE, NONE)
fn rx_buscar(R: u32, a0: u32, a1: u32, desde: u32) -> vec2<u32> {
  let fl = job[R + 1u];
  let nul = (fl & 4u) != 0u;
  var p = desde;
  loop {
    if (p > a1) { break; }
    if ((fl & 1u) != 0u && p != a0) { break; }
    var prueba = nul;
    if (!prueba && p < a1) { let ch = rx_b(p); prueba = ((job[R + 8u + (ch >> 5u)] >> (ch & 31u)) & 1u) != 0u; }
    if (prueba) {
      let e = rx_desde(R, a0, a1, p);
      if (e != NONE) { return vec2<u32>(p, e); }
    }
    p += 1u;
  }
  return vec2<u32>(NONE, NONE);
}
// ¿Hay algún emparejamiento en [a0, a1)? (todas las salidas a la vez, como grep)
fn rx_hay(R: u32, a0: u32, a1: u32) -> bool {
  let fl = job[R + 1u];
  let ini = (fl & 1u) != 0u; let fin = (fl & 2u) != 0u;
  if ((fl & 4u) != 0u && (!(ini && fin) || a0 == a1)) { return true; }
  var cur = vec2<u32>(0u, 0u);
  for (var q = a0; q < a1; q++) {
    let ch = rx_b(q);
    var nx = vec2<u32>(0u, 0u);
    if (cur.x != 0u || cur.y != 0u) { nx = rx_paso(R, cur, ch, false); }
    if (!ini || q == a0) {
      if (((job[R + 8u + (ch >> 5u)] >> (ch & 31u)) & 1u) != 0u) { nx = nx | rx_paso(R, cur, ch, true); }
    }
    cur = nx;
    if (rx_ult(R, cur) && (!fin || q + 1u == a1)) { return true; }
    if (ini && cur.x == 0u && cur.y == 0u) { return false; }
  }
  return false;
}

// Los grupos de un emparejamiento que se sabe que va de s a e: vuelta atrás con el programa de er.js.
// rcap[2k], rcap[2k+1]: dónde empieza y acaba el grupo k (0: todo).
var<private> rcap: array<u32, 20>;
var<private> rstk: array<u32, 192>;
fn rx_grupos(R: u32, s: u32, e: u32) -> bool {
  for (var k = 0u; k < 20u; k++) { rcap[k] = NONE; }
  rcap[0] = s; rcap[1] = e;
  let P = R + job[R + 6u];
  if (P == R) { return true; }
  var pc = 0u; var pos = s; var sp = 0u; var pasos = 0u;
  loop {
    pasos += 1u;
    if (pasos > 50000u) { return false; }
    let ins = P + pc * 4u;
    let op = job[ins];
    var mal = false;
    switch (op) {
      case 1u: { if (pos < e && rx_cls(R, job[ins + 1u], rb(pos))) { pos += 1u; pc += 1u; } else { mal = true; } }
      case 2u: {
        let p = job[ins + 1u]; let mn = job[ins + 2u]; let mx = job[ins + 3u];
        var n = 0u;
        loop { if (n >= mx || pos + n >= e || !rx_cls(R, p, rb(pos + n))) { break; } n += 1u; }
        if (n < mn) { mal = true; }
        else {
          if (n > mn) { if (sp + 3u > 192u) { return false; } rstk[sp] = pc | 0x80000000u; rstk[sp + 1u] = pos; rstk[sp + 2u] = n - 1u; sp += 3u; }
          pos += n; pc += 1u;
        }
      }
      case 3u: { if (sp + 3u > 192u) { return false; } rstk[sp] = job[ins + 2u]; rstk[sp + 1u] = pos; rstk[sp + 2u] = 0u; sp += 3u; pc = job[ins + 1u]; }
      case 4u: { pc = job[ins + 1u]; }
      case 5u: {
        let k = job[ins + 1u];
        if (sp + 3u > 192u) { return false; }
        rstk[sp] = 0x40000000u | k; rstk[sp + 1u] = rcap[k]; rstk[sp + 2u] = 0u; sp += 3u;
        rcap[k] = pos; pc += 1u;
      }
      default: { if (pos == e) { return true; } mal = true; }
    }
    if (mal) {
      loop {
        if (sp == 0u) { return false; }
        sp -= 3u;
        let a = rstk[sp]; let b = rstk[sp + 1u]; let c = rstk[sp + 2u];
        if ((a & 0x40000000u) != 0u) { rcap[a & 0xffu] = b; continue; }
        if ((a & 0x80000000u) != 0u) {
          let rpc = a & 0xffffu;
          if (c > job[P + rpc * 4u + 2u]) { rstk[sp + 2u] = c - 1u; sp += 3u; }
          pos = b + c; pc = rpc + 1u;
          break;
        }
        pc = a; pos = b;
        break;
      }
    }
  }
}

// ---------------------------------------------------------------- sed (sed.js)

var<private> ps_a: u32;   // el espacio de trabajo de la línea: bytes absolutos
var<private> ps_n: u32;
var<private> c_nlines: u32;
var<private> sd_fin: bool;   // el rango de la orden acaba en esta línea (para c)

fn sd_dir(A: u32, ty: u32, a: u32, b: u32, i: u32) -> bool {
  let nr = i + 1u;
  switch (ty) {
    case 1u: { return nr == a; }
    case 2u: { return nr == c_nlines; }
    case 3u: { return rx_hay(A + a, ps_a, ps_a + ps_n); }
    case 4u: { if (b == 0u) { return nr == a; } return nr >= a && (nr - a) % b == 0u; }
    case 5u: { return false; }
    default: { return true; }
  }
}
// Un rango con estado en la línea i: (¿dentro?, estado después)
fn sd_rango(A: u32, cmd: u32, i: u32, st: u32) -> vec2<u32> {
  let w1 = job[cmd + 1u];
  let t1 = w1 & 15u; let t2 = (w1 >> 4u) & 15u;
  let nr = i + 1u;
  if (st == 0u) {
    if (!sd_dir(A, t1, job[cmd + 2u], job[cmd + 3u], i)) { return vec2<u32>(0u, 0u); }
    if (t2 == 1u) { return vec2<u32>(1u, select(1u, 0u, job[cmd + 4u] <= nr)); }
    if (t2 == 2u) { return vec2<u32>(1u, select(1u, 0u, nr == c_nlines)); }
    return vec2<u32>(1u, 1u);
  }
  var fin = false;
  if (t2 == 1u) { fin = nr >= job[cmd + 4u]; }
  else { fin = sd_dir(A, t2, job[cmd + 4u], job[cmd + 5u], i); }
  return vec2<u32>(1u, select(1u, 0u, fin));
}

fn sd_texto(T: u32, line: u32) {
  let n = job[T];
  let r = xb_res(n + 1u);
  if (r == NONE) { return; }
  wb_start(r); wb_texto(T); wb_put(10u);
  sl_put(r, wb_end(), line);
}
fn sd_num(v: u32, line: u32) {
  let r = xb_res(12u);
  if (r == NONE) { return; }
  wb_start(r); wb_num(v, 0u); wb_put(10u);
  sl_put(r, wb_end(), line);
}

// El reemplazo de s (partes: texto o grupo): cuántos bytes; si escribe, los pone con wb_put
fn sd_repl(A: u32, RP: u32, escribir: bool) -> u32 {
  let np = job[RP];
  var n = 0u;
  for (var k = 0u; k < np; k++) {
    let t = RP + 1u + 3u * k;
    if (job[t] == 0u) {
      let T = A + job[t + 1u];
      let m = job[T];
      n += m;
      if (escribir) { wb_texto(T); }
    } else {
      let g = job[t + 1u];
      let s = rcap[2u * g]; let e = rcap[2u * g + 1u];
      if (s != NONE && e != NONE && e >= s) {
        n += e - s;
        if (escribir) { for (var p = s; p < e; p++) { wb_put(rb(p)); } }
      }
    }
  }
  return n;
}

// s: ¿cambió? El nuevo espacio de trabajo queda en un bloque de texto (dos vueltas: medir y escribir)
fn sd_s(A: u32, cmd: u32) -> bool {
  let R = A + job[cmd + 8u]; let RP = A + job[cmd + 9u]; let fl = job[cmd + 10u]; let N = max(job[cmd + 11u], 1u);
  let todas = (fl & 1u) != 0u; let grupos = (fl & 4u) != 0u;
  let a0 = ps_a; let a1 = ps_a + ps_n;
  var total = 0u;
  for (var vuelta = 0u; vuelta < 2u; vuelta++) {
    var dst = 0u;
    if (vuelta == 1u) {
      dst = xb_res(total);
      if (dst == NONE) { return false; }
      wb_start(dst);
    }
    var pos = a0; var desde = a0; var k = 0u; var prev = NONE; var n = 0u; var hubo = false;
    loop {
      if (pos > a1) { break; }
      let m = rx_buscar(R, a0, a1, pos);
      if (m.x == NONE) { break; }
      if (m.x == m.y && m.x == prev) {   // vacío justo detrás del anterior: no cuenta
        pos = m.x + 1u;
        continue;
      }
      k += 1u;
      if (k == N || (todas && k > N)) {
        n += m.x - desde;
        if (vuelta == 1u) { for (var p = desde; p < m.x; p++) { wb_put(rb(p)); } }
        if (grupos) { if (!rx_grupos(R, m.x, m.y)) { rcap[0] = m.x; rcap[1] = m.y; for (var z = 2u; z < 20u; z++) { rcap[z] = NONE; } } }
        else { rcap[0] = m.x; rcap[1] = m.y; }
        n += sd_repl(A, RP, vuelta == 1u);
        desde = m.y;
        hubo = true;
      }
      prev = m.y;
      pos = select(m.y, m.x + 1u, m.y == m.x);
      if (!todas && k >= N) { break; }
    }
    if (!hubo) { return false; }
    n += a1 - desde;
    if (vuelta == 1u) {
      for (var p = desde; p < a1; p++) { wb_put(rb(p)); }
      wb_end();
      ps_a = dst; ps_n = n;
    }
    total = n;
  }
  return true;
}

fn sd_y(A: u32, T: u32) {
  let r = xb_res(ps_n);
  if (r == NONE) { return; }
  wb_start(r);
  for (var p = ps_a; p < ps_a + ps_n; p++) { wb_put(tr_map1(T, rb(p))); }
  wb_end();
  ps_a = r;
}

var<private> sd_st: u32;
var<private> sd_ap: array<u32, 8>;

// Una línea, orden a orden
fn sd_linea(g: u32, A: u32, i: u32) {
  let ncmd = job[A]; let fl = job[A + 1u];
  let s = line_s(i);
  ps_a = c_off + s; ps_n = line_ce(i) - s;
  let sin_nl = line_unt(i);
  var tflag = false; var nap = 0u; var borrar = false; var ultps = false; var salir = false;
  var pc = 0u; var pasos = 0u;
  loop {
    if (pc >= ncmd || salir) { break; }
    pasos += 1u;
    if (pasos > 100000u) { break; }
    let cmd = A + 4u + pc * 12u;
    let op = job[cmd]; let w1 = job[cmd + 1u];
    let t1 = w1 & 15u;
    var sel = true;
    sd_fin = true;
    if ((w1 & 0x400u) != 0u) {
      let ri = job[cmd + 6u];
      let v = sd_rango(A, cmd, i, (sd_st >> ri) & 1u);
      sd_st = (sd_st & ~(1u << ri)) | (v.y << ri);
      sel = v.x != 0u; sd_fin = v.y == 0u;
    } else if ((w1 & 0x200u) != 0u) {
      let nr = i + 1u; let a = job[cmd + 2u];
      var b = job[cmd + 4u];
      if (((w1 >> 4u) & 15u) == 2u) { b = c_nlines; }
      let hasta = max(a, b);
      sel = nr >= a && nr <= hasta; sd_fin = nr == hasta;
    } else if (t1 != 0u) {
      sel = sd_dir(A, t1, job[cmd + 2u], job[cmd + 3u], i);
    }
    if ((w1 & 0x100u) != 0u) { sel = !sel; sd_fin = true; }
    if (!sel) {
      if (op == 123u) { pc = job[cmd + 7u]; } else { pc += 1u; }
      continue;
    }
    pc += 1u;
    switch (op) {
      case 112u, 80u: { sl_put(ps_a | NLF, ps_n + 1u, i); ultps = true; }       // p P
      case 100u, 68u: { borrar = true; salir = true; }                          // d D
      case 113u: { atomicMax(&ctl[66u + g * 4u], NONE - i); salir = true; }    // q
      case 81u: { atomicMax(&ctl[66u + g * 4u], NONE - i); borrar = true; nap = 0u; salir = true; }   // Q
      case 61u: { sd_num(i + 1u, i); ultps = false; }                          // =
      case 105u: { sd_texto(A + job[cmd + 8u], i); ultps = false; }            // i
      case 97u: { if (nap < 8u) { sd_ap[nap] = A + job[cmd + 8u]; nap += 1u; } }   // a
      case 99u: { if (sd_fin) { sd_texto(A + job[cmd + 8u], i); ultps = false; } borrar = true; salir = true; }   // c
      case 115u: {                                                              // s
        if (sd_s(A, cmd)) {
          tflag = true;
          if ((job[cmd + 10u] & 2u) != 0u) { sl_put(ps_a | NLF, ps_n + 1u, i); ultps = true; }
        }
      }
      case 121u: { sd_y(A, A + job[cmd + 8u]); }                                // y
      case 122u: { ps_n = 0u; }                                                 // z
      case 98u: { pc = job[cmd + 7u]; }                                         // b
      case 116u: { if (tflag) { tflag = false; pc = job[cmd + 7u]; } }         // t
      case 84u: { if (!tflag) { pc = job[cmd + 7u]; } else { tflag = false; } }   // T
      default: { }                                                              // { }
    }
  }
  if (!borrar && (fl & 1u) == 0u) { sl_put(ps_a | NLF, ps_n + 1u, i); ultps = true; }
  for (var k = 0u; k < nap; k++) { sd_texto(sd_ap[k], i); ultps = false; }
  if (sin_nl && ultps) { sl_quitar_nl(); }
}

// Un hilo por trozo: cómo cambia cada rango con estado a lo largo del trozo, empezando fuera o dentro
@compute @workgroup_size(64)
fn sed_rng(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  c_nlines = jst[jb + J_NLINES];
  let A = job[g * JW + 2u];
  let RL = A + job[A + 3u];
  let nr = job[RL];
  let r = lrange(g, c);
  var f = 0u;
  for (var k = 0u; k < nr; k++) {
    let cmd = A + 4u + job[RL + 2u + k] * 12u;
    var s0 = 0u; var s1 = 1u;
    for (var i = r.x; i < r.y; i++) {
      let s = line_s(i);
      ps_a = c_off + s; ps_n = line_ce(i) - s;
      s0 = sd_rango(A, cmd, i, s0).y;
      if (s1 == s0) { s1 = s0; } else { s1 = sd_rango(A, cmd, i, s1).y; }
    }
    f |= (s0 << (2u * k)) | (s1 << (2u * k + 1u));
  }
  mem[jst[jb + J_RNG] + c] = f;
}

// Funciones de un bit por rango (f(0) en el bit 2k, f(1) en el 2k+1): primero f, luego h
fn rg_comp(f: u32, h: u32, n: u32) -> u32 {
  var o = 0u;
  for (var k = 0u; k < n; k++) {
    let a = (f >> (2u * k)) & 1u; let b = (f >> (2u * k + 1u)) & 1u;
    o |= ((h >> (2u * k + a)) & 1u) << (2u * k);
    o |= ((h >> (2u * k + b)) & 1u) << (2u * k + 1u);
  }
  return o;
}
fn rg_apl(f: u32, s: u32, n: u32) -> u32 {
  var o = 0u;
  for (var k = 0u; k < n; k++) { o |= ((f >> (2u * k + ((s >> k) & 1u))) & 1u) << k; }
  return o;
}
// Un grupo por trabajo: el estado de los rangos al empezar cada trozo (suma de funciones)
var<workgroup> wf: array<u32, 256>;
@compute @workgroup_size(256)
fn rng_scan(@builtin(local_invocation_index) t: u32, @builtin(workgroup_id) wid: vec3<u32>) {
  let g = u.base + wid.y; let jb = g * JS;
  if (t == 0u) {
    var b = 0u; var n = 0u;
    if (jst[jb + J_ST] < 250u) { b = jst[jb + J_RNG]; n = jst[jb + J_NCH]; }
    w_base = b; w_n = n;
  }
  let base = workgroupUniformLoad(&w_base);
  let n = workgroupUniformLoad(&w_n);
  if (base == 0u || n == 0u) { return; }
  let A = job[g * JW + 2u];
  let RL = A + job[A + 3u];
  let nr = job[RL]; let ini = job[RL + 1u];
  let ID = 0xaaaaaaaau;
  let per = (n + 255u) / 256u;
  let i0 = min(n, t * per); let i1 = min(n, i0 + per);
  var f = ID;
  for (var i = i0; i < i1; i++) { f = rg_comp(f, mem[base + i], nr); }
  wf[t] = f;
  workgroupBarrier();
  for (var o = 1u; o < 256u; o <<= 1u) {
    var v = ID;
    if (t >= o) { v = wf[t - o]; }
    workgroupBarrier();
    wf[t] = rg_comp(v, wf[t], nr);
    workgroupBarrier();
  }
  var pre = ID;
  if (t > 0u) { pre = wf[t - 1u]; }
  var st = rg_apl(pre, ini, nr);
  for (var i = i0; i < i1; i++) { let fi = mem[base + i]; mem[base + i] = st; st = rg_apl(fi, st, nr); }
}

// Un hilo por trozo: las líneas que acaban en él, por el guion
@compute @workgroup_size(64)
fn sed_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  ctx(g);
  c_nlines = jst[jb + J_NLINES];
  let A = job[g * JW + 2u];
  let r = lrange(g, c);
  sl_init(2u * (r.y - r.x) + 4u);
  sd_st = 0u;
  if (job[A + 2u] != 0u) { sd_st = mem[jst[jb + J_RNG] + c]; }
  for (var i = r.x; i < r.y; i++) {
    if (!sl_ok) { break; }
    sd_linea(g, A, i);
  }
  sl_fin(g, c);
}

// ---------------------------------------------------------------- double de C, con enteros (awk)
// Los números de awk son double: aquí, vec2<u32>(bits bajos, bits altos) de IEEE 754, y las cuentas se
// hacen con enteros redondeando como el procesador (al más cercano, empates al par): dan lo mismo que gawk.

struct DF { s: u32, e: i32, m: vec2<u32>, k: u32 }   // valor = m · 2^e, m con el bit 63 puesto; k: 0 cero, 1 número, 2 infinito, 3 NaN
struct QR { q: vec2<u32>, r: u32 }
const D_NAN = vec2<u32>(0u, 0x7ff80000u);
const D_CERO = vec2<u32>(0u, 0u);
const D_UNO = vec2<u32>(0u, 0x3ff00000u);
const D_MEDIO = vec2<u32>(0u, 0x3fe00000u);

fn u_add(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> { let lo = a.x + b.x; return vec2<u32>(lo, a.y + b.y + select(0u, 1u, lo < a.x)); }
fn u_sub(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> { return vec2<u32>(a.x - b.x, a.y - b.y - select(0u, 1u, a.x < b.x)); }
fn u_lt(a: vec2<u32>, b: vec2<u32>) -> bool { return a.y < b.y || (a.y == b.y && a.x < b.x); }
fn u_z(a: vec2<u32>) -> bool { return (a.x | a.y) == 0u; }
fn u_shl(a: vec2<u32>, n: u32) -> vec2<u32> {
  if (n == 0u) { return a; }
  if (n >= 64u) { return vec2<u32>(0u, 0u); }
  if (n >= 32u) { return vec2<u32>(0u, a.x << (n - 32u)); }
  return vec2<u32>(a.x << n, (a.y << n) | (a.x >> (32u - n)));
}
fn u_shr(a: vec2<u32>, n: u32) -> vec2<u32> {
  if (n == 0u) { return a; }
  if (n >= 64u) { return vec2<u32>(0u, 0u); }
  if (n >= 32u) { return vec2<u32>(a.y >> (n - 32u), 0u); }
  return vec2<u32>((a.x >> n) | (a.y << (32u - n)), a.y >> n);
}
fn u_shrs(a: vec2<u32>, n: u32) -> vec2<u32> {   // lo que se pierde queda en el bit 0
  var r = u_shr(a, n);
  if (any(u_shl(r, n) != a)) { r.x |= 1u; }
  return r;
}
fn u_clz(a: vec2<u32>) -> u32 { if (a.y != 0u) { return countLeadingZeros(a.y); } return 32u + countLeadingZeros(a.x); }
fn u_mul32(a: u32, b: u32) -> vec2<u32> {
  let a0 = a & 0xffffu; let a1 = a >> 16u; let b0 = b & 0xffffu; let b1 = b >> 16u;
  let p00 = a0 * b0; let p01 = a0 * b1; let p10 = a1 * b0; let p11 = a1 * b1;
  let mid = (p00 >> 16u) + (p01 & 0xffffu) + (p10 & 0xffffu);
  return vec2<u32>((p00 & 0xffffu) | (mid << 16u), p11 + (p01 >> 16u) + (p10 >> 16u) + (mid >> 16u));
}
fn u_mul64(a: vec2<u32>, b: vec2<u32>) -> vec4<u32> {
  let t0 = u_mul32(a.x, b.x); let t1 = u_mul32(a.x, b.y); let t2 = u_mul32(a.y, b.x); let t3 = u_mul32(a.y, b.y);
  var w1 = t0.y; var c = 0u;
  w1 += t1.x; c += select(0u, 1u, w1 < t1.x);
  w1 += t2.x; c += select(0u, 1u, w1 < t2.x);
  var w2 = t3.x + c; var c2 = select(0u, 1u, w2 < c);
  w2 += t1.y; c2 += select(0u, 1u, w2 < t1.y);
  w2 += t2.y; c2 += select(0u, 1u, w2 < t2.y);
  return vec4<u32>(t0.x, w1, w2, t3.y + c2);
}
fn u_mul10(a: vec2<u32>) -> vec2<u32> { return u_add(u_shl(a, 3u), u_shl(a, 1u)); }
fn u_div16(a: vec2<u32>, d: u32) -> QR {   // d ≤ 65536
  var t = a.y >> 16u; let q3 = t / d; var r = t % d;
  t = (r << 16u) | (a.y & 0xffffu); let q2 = t / d; r = t % d;
  t = (r << 16u) | (a.x >> 16u); let q1 = t / d; r = t % d;
  t = (r << 16u) | (a.x & 0xffffu); let q0 = t / d; r = t % d;
  return QR(vec2<u32>((q1 << 16u) | q0, (q3 << 16u) | q2), r);
}

fn d_un(a: vec2<u32>) -> DF {
  let s = a.y >> 31u; let be = (a.y >> 20u) & 0x7ffu;
  let fr = vec2<u32>(a.x, a.y & 0xfffffu);
  if (be == 0x7ffu) { return DF(s, 0, fr, select(2u, 3u, !u_z(fr))); }
  if (be == 0u) {
    if (u_z(fr)) { return DF(s, 0, fr, 0u); }
    let z = u_clz(fr);
    return DF(s, -1074 - i32(z), u_shl(fr, z), 1u);
  }
  return DF(s, i32(be) - 1086, u_shl(vec2<u32>(fr.x, fr.y | 0x100000u), 11u), 1u);
}
fn d_inf(s: u32) -> vec2<u32> { return vec2<u32>(0u, (s << 31u) | 0x7ff00000u); }
// m · 2^e con el signo s, redondeado a double
fn d_pk(s: u32, e: i32, m0: vec2<u32>) -> vec2<u32> {
  if (u_z(m0)) { return vec2<u32>(0u, s << 31u); }
  let z = u_clz(m0);
  var m = u_shl(m0, z);
  var be = e - i32(z) + 1086;
  if (be >= 2047) { return d_inf(s); }
  if (be <= 0) { m = u_shrs(m, u32(1 - be)); be = 0; }
  let rest = m.x & 0x7ffu;
  var q = u_shr(m, 11u);
  if (rest > 0x400u || (rest == 0x400u && (q.x & 1u) != 0u)) { q = u_add(q, vec2<u32>(1u, 0u)); }
  if (be == 0) { return vec2<u32>(q.x, (s << 31u) | q.y); }
  if ((q.y & 0x200000u) != 0u) { q = u_shr(q, 1u); be += 1; if (be >= 2047) { return d_inf(s); } }
  return vec2<u32>(q.x, (s << 31u) | (u32(be) << 20u) | (q.y & 0xfffffu));
}
fn d_u(v: u32) -> vec2<u32> { return d_pk(0u, 0, vec2<u32>(v, 0u)); }
fn d_neg(a: vec2<u32>) -> vec2<u32> { return vec2<u32>(a.x, a.y ^ 0x80000000u); }
fn d_cero(a: vec2<u32>) -> bool { return ((a.y & 0x7fffffffu) | a.x) == 0u; }
fn d_esp(a: vec2<u32>) -> bool { return ((a.y >> 20u) & 0x7ffu) == 0x7ffu; }   // infinito o NaN
fn d_add(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
  let A = d_un(a); let B = d_un(b);
  if (A.k == 3u || B.k == 3u) { return D_NAN; }
  if (A.k == 2u) { if (B.k == 2u && A.s != B.s) { return D_NAN; } return a; }
  if (B.k == 2u) { return b; }
  if (A.k == 0u) { if (B.k == 0u) { return vec2<u32>(0u, (A.s & B.s) << 31u); } return b; }
  if (B.k == 0u) { return a; }
  var X = A; var Y = B;
  if (B.e > A.e || (B.e == A.e && u_lt(A.m, B.m))) { X = B; Y = A; }
  let mx = u_shr(X.m, 1u);
  let my = u_shrs(u_shr(Y.m, 1u), u32(X.e - Y.e));
  if (X.s == Y.s) { return d_pk(X.s, X.e + 1, u_add(mx, my)); }
  let r = u_sub(mx, my);
  if (u_z(r)) { return D_CERO; }
  return d_pk(X.s, X.e + 1, r);
}
// a + b, a · b, a / b, fmod(a, b): una sola función (la máquina de awk la llama desde un solo sitio)
const DA_ADD = 0u;
const DA_MUL = 1u;
const DA_DIV = 2u;
const DA_MOD = 3u;
fn d_arith(op: u32, a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
  let A = d_un(a); let B = d_un(b);
  if (A.k == 3u || B.k == 3u) { return D_NAN; }
  var s = 0u; var e = 0; var m = vec2<u32>(0u, 0u);
  switch (op) {
    case 0u: {
      if (A.k == 2u) { if (B.k == 2u && A.s != B.s) { return D_NAN; } return a; }
      if (B.k == 2u) { return b; }
      if (A.k == 0u) { if (B.k == 0u) { return vec2<u32>(0u, (A.s & B.s) << 31u); } return b; }
      if (B.k == 0u) { return a; }
      var X = A; var Y = B;
      if (B.e > A.e || (B.e == A.e && u_lt(A.m, B.m))) { X = B; Y = A; }
      let mx = u_shr(X.m, 1u);
      let my = u_shrs(u_shr(Y.m, 1u), u32(X.e - Y.e));
      s = X.s; e = X.e + 1;
      if (X.s == Y.s) { m = u_add(mx, my); } else { m = u_sub(mx, my); if (u_z(m)) { return D_CERO; } }
    }
    case 1u: {
      s = A.s ^ B.s;
      if (A.k == 2u || B.k == 2u) { if (A.k == 0u || B.k == 0u) { return D_NAN; } return d_inf(s); }
      if (A.k == 0u || B.k == 0u) { return vec2<u32>(0u, s << 31u); }
      let p = u_mul64(A.m, B.m);
      var hi = vec2<u32>(p.z, p.w); var lo = vec2<u32>(p.x, p.y);
      e = A.e + B.e + 64;
      if ((hi.y >> 31u) == 0u) { hi = u_shl(hi, 1u); hi.x |= lo.y >> 31u; lo = u_shl(lo, 1u); e -= 1; }
      if (!u_z(lo)) { hi.x |= 1u; }
      m = hi;
    }
    case 2u: {
      s = A.s ^ B.s;
      if ((A.k == 2u && B.k == 2u) || (A.k == 0u && B.k == 0u)) { return D_NAN; }
      if (A.k == 2u || B.k == 0u) { return d_inf(s); }
      if (A.k == 0u || B.k == 2u) { return vec2<u32>(0u, s << 31u); }
      var rem = A.m; let d = B.m; var q = vec2<u32>(0u, 0u); var ov = false;
      for (var i = 0u; i < 64u; i++) {
        q = u_shl(q, 1u);
        if (ov || !u_lt(rem, d)) { rem = u_sub(rem, d); q.x |= 1u; }
        ov = (rem.y >> 31u) != 0u;
        rem = u_shl(rem, 1u);
      }
      if (ov || !u_z(rem)) { q.x |= 1u; }
      e = A.e - B.e - 63; m = q;
    }
    default: {
      if (A.k >= 2u || B.k == 0u) { return D_NAN; }
      if (A.k == 0u || B.k == 2u) { return a; }
      var ix = u_shr(A.m, 11u); let iy = u_shr(B.m, 11u);
      let ea = A.e + 11; let eb = B.e + 11;
      if (ea < eb || (ea == eb && u_lt(ix, iy))) { return a; }
      var n = ea - eb;
      loop {
        if (n == 0) { break; }
        if (!u_lt(ix, iy)) { ix = u_sub(ix, iy); }
        ix = u_shl(ix, 1u);
        n -= 1;
      }
      if (!u_lt(ix, iy)) { ix = u_sub(ix, iy); }
      if (u_z(ix)) { return vec2<u32>(0u, A.s << 31u); }
      s = A.s; e = eb; m = ix;
    }
  }
  return d_pk(s, e, m);
}
// -1, 0, 1; 2 si alguno es NaN
fn d_cmp(a: vec2<u32>, b: vec2<u32>) -> i32 {
  if ((d_esp(a) && ((a.y & 0xfffffu) | a.x) != 0u) || (d_esp(b) && ((b.y & 0xfffffu) | b.x) != 0u)) { return 2; }
  if (d_cero(a) && d_cero(b)) { return 0; }
  let sa = a.y >> 31u; let sb = b.y >> 31u;
  if (sa != sb) { return select(1, -1, sa == 1u); }
  let ma = vec2<u32>(a.x, a.y & 0x7fffffffu); let mb = vec2<u32>(b.x, b.y & 0x7fffffffu);
  if (all(ma == mb)) { return 0; }
  var r = select(1, -1, u_lt(ma, mb));
  if (sa == 1u) { r = -r; }
  return r;
}
fn d_trunc(a: vec2<u32>) -> vec2<u32> {
  let be = (a.y >> 20u) & 0x7ffu;
  if (be >= 1075u) { return a; }
  if (be < 1023u) { return vec2<u32>(0u, a.y & 0x80000000u); }
  let mask = u_shl(vec2<u32>(0xffffffffu, 0xffffffffu), 1075u - be);
  return vec2<u32>(a.x & mask.x, a.y & mask.y);
}
fn d_esint(a: vec2<u32>) -> bool { return !d_esp(a) && all(d_trunc(a) == a); }
fn d_toi(a: vec2<u32>) -> i32 {   // truncado, entre ±(2^31 - 1)
  let be = (a.y >> 20u) & 0x7ffu;
  if (be == 0x7ffu && ((a.y & 0xfffffu) | a.x) != 0u) { return 0; }
  if (be < 1023u) { return 0; }
  var v = 0x7fffffffu;
  if (be < 1054u) { v = u_shr(vec2<u32>(a.x, (a.y & 0xfffffu) | 0x100000u), 1075u - be).x; }
  if ((a.y >> 31u) != 0u) { return -i32(v); }
  return i32(v);
}
fn d_rint_i(x: vec2<u32>) -> i32 {   // redondeado al par, entre ±2^30
  let be = (x.y >> 20u) & 0x7ffu;
  let neg = (x.y >> 31u) != 0u;
  if (be == 0x7ffu && ((x.y & 0xfffffu) | x.x) != 0u) { return 0; }
  if (be >= 1053u) { return select(1073741824, -1073741824, neg); }
  if (be < 1022u) { return 0; }
  let m = vec2<u32>(x.x, (x.y & 0xfffffu) | 0x100000u);
  let sh = 1075u - be;
  let ip = u_shr(m, sh);
  let fr = u_sub(m, u_shl(ip, sh));
  let half = u_shl(vec2<u32>(1u, 0u), sh - 1u);
  var r = i32(ip.x);
  if (u_lt(half, fr) || (all(fr == half) && (ip.x & 1u) == 1u)) { r += 1; }
  r = min(r, 1073741824);
  return select(r, -r, neg);
}
fn d_au64(x: vec2<u32>) -> vec2<u32> {   // entero sin signo de 64 bits (los negativos, en complemento a 2)
  let t = d_trunc(x);
  let be = (t.y >> 20u) & 0x7ffu;
  var m = vec2<u32>(0u, 0u);
  if (be >= 1087u) { m = vec2<u32>(0xffffffffu, 0xffffffffu); }
  else if (be >= 1023u) {
    let f = vec2<u32>(t.x, (t.y & 0xfffffu) | 0x100000u);
    if (be >= 1075u) { m = u_shl(f, be - 1075u); } else { m = u_shr(f, 1075u - be); }
  }
  if ((t.y >> 31u) != 0u) { m = u_sub(vec2<u32>(0u, 0u), m); }
  return m;
}
fn u_p5(k: u32) -> vec2<u32> { var r = vec2<u32>(1u, 0u); for (var i = 0u; i < k; i++) { r = u_add(u_shl(r, 2u), r); } return r; }
fn d_p10(k: u32) -> vec2<u32> { return d_pk(0u, i32(k), u_p5(k)); }   // 10^k = 5^k · 2^k: exacto hasta 10^22
var<private> vm_err: u32;

// Texto a número (strtod): exacto con hasta 19 cifras y exponentes de hasta ±22
fn d_leer(a: u32, n: u32) -> vec2<u32> {
  var p = a; let e = a + n;
  loop { if (p >= e || !isws(rb(p))) { break; } p += 1u; }
  var neg = false;
  if (p < e && (rb(p) == 43u || rb(p) == 45u)) { neg = rb(p) == 45u; p += 1u; }
  var m = vec2<u32>(0u, 0u); var nd = 0u; var ex = 0; var hay = false;
  loop {
    if (p >= e) { break; }
    let c = rb(p);
    if (c < 48u || c > 57u) { break; }
    hay = true;
    if (nd < 19u) { if (nd > 0u || c != 48u) { m = u_add(u_mul10(m), vec2<u32>(c - 48u, 0u)); nd += 1u; } } else { ex += 1; }
    p += 1u;
  }
  if (p < e && rb(p) == 46u) {
    p += 1u;
    loop {
      if (p >= e) { break; }
      let c = rb(p);
      if (c < 48u || c > 57u) { break; }
      hay = true;
      if (nd < 19u) { if (nd > 0u || c != 48u) { m = u_add(u_mul10(m), vec2<u32>(c - 48u, 0u)); nd += 1u; } ex -= 1; }
      p += 1u;
    }
  }
  if (!hay) { return D_CERO; }
  if (p < e && (rb(p) | 32u) == 101u) {
    var q = p + 1u; var en = false;
    if (q < e && (rb(q) == 43u || rb(q) == 45u)) { en = rb(q) == 45u; q += 1u; }
    if (q < e && rb(q) >= 48u && rb(q) <= 57u) {
      var v = 0;
      loop { if (q >= e || rb(q) < 48u || rb(q) > 57u) { break; } v = min(v * 10 + i32(rb(q) - 48u), 100000); q += 1u; }
      ex += select(v, -v, en);
    }
  }
  var r = d_pk(0u, 0, m);
  if (!u_z(m)) {
    ex = clamp(ex, -400, 400);
    var k = abs(ex);
    loop { if (k == 0) { break; } let st = min(k, 22); r = d_arith(select(DA_MUL, DA_DIV, ex < 0), r, d_p10(u32(st))); k -= st; }
  }
  if (neg) { r = d_neg(r); }
  return r;
}
// ¿Parece un número? (blancos, signo, cifras con punto, exponente, blancos)
fn parece_num(a: u32, n: u32) -> bool {
  var p = a; let e = a + n;
  loop { if (p >= e || !isws(rb(p))) { break; } p += 1u; }
  if (p < e && (rb(p) == 43u || rb(p) == 45u)) { p += 1u; }
  var hay = false;
  loop { if (p >= e || rb(p) < 48u || rb(p) > 57u) { break; } hay = true; p += 1u; }
  if (p < e && rb(p) == 46u) { p += 1u; loop { if (p >= e || rb(p) < 48u || rb(p) > 57u) { break; } hay = true; p += 1u; } }
  if (!hay) { return false; }
  if (p < e && (rb(p) | 32u) == 101u) {
    var q = p + 1u;
    if (q < e && (rb(q) == 43u || rb(q) == 45u)) { q += 1u; }
    if (q < e && rb(q) >= 48u && rb(q) <= 57u) { loop { if (q >= e || rb(q) < 48u || rb(q) > 57u) { break; } q += 1u; } p = q; }
  }
  loop { if (p >= e || !isws(rb(p))) { break; } p += 1u; }
  return p == e;
}

// Las cifras decimales exactas de un double: dg en base 10000 (la menos significativa primero), con
// dg_f cifras tras el punto. Así se redondea como printf de C.
var<private> dg: array<u32, 48>;
var<private> dg_n: u32;
var<private> dg_f: u32;
var<private> dg_ok: bool;
fn p10s(r: u32) -> u32 { switch (r) { case 0u: { return 1u; } case 1u: { return 10u; } case 2u: { return 100u; } default: { return 1000u; } } }
fn dg_mul(k: u32) {
  var c = 0u;
  for (var i = 0u; i < dg_n; i++) { let v = dg[i] * k + c; dg[i] = v % 10000u; c = v / 10000u; }
  loop { if (c == 0u) { break; } if (dg_n >= 48u) { dg_ok = false; return; } dg[dg_n] = c % 10000u; c = c / 10000u; dg_n += 1u; }
}
fn dg_de(x: vec2<u32>) {   // |x|, finito
  dg_n = 0u; dg_f = 0u; dg_ok = true;
  let be = (x.y >> 20u) & 0x7ffu;
  var m = vec2<u32>(x.x, x.y & 0xfffffu);
  var e = -1074;
  if (be != 0u) { m.y |= 0x100000u; e = i32(be) - 1075; }
  if (u_z(m)) { return; }
  loop { if (e >= 0 || (m.x & 1u) != 0u) { break; } m = u_shr(m, 1u); e += 1; }
  loop { if (u_z(m)) { break; } let q = u_div16(m, 10000u); dg[dg_n] = q.r; m = q.q; dg_n += 1u; }
  if (e > 0) { var k = u32(e); loop { if (k == 0u || !dg_ok) { break; } let s = min(k, 16u); dg_mul(1u << s); k -= s; } }
  else if (e < 0) {
    var k = u32(-e); dg_f = k;
    loop { if (k == 0u || !dg_ok) { break; } let s = min(k, 8u); var f = 1u; for (var i = 0u; i < s; i++) { f *= 5u; } dg_mul(f); k -= s; }
  }
}
fn dg_cif(j: i32) -> u32 {   // la cifra j (0: la de 10^-dg_f)
  if (j < 0) { return 0u; }
  let l = u32(j) / 4u;
  if (l >= dg_n) { return 0u; }
  return (dg[l] / p10s(u32(j) % 4u)) % 10u;
}
fn dg_top() -> i32 {   // la posición de la cifra más alta (0: las unidades); -100000 si es cero
  loop { if (dg_n == 0u || dg[dg_n - 1u] != 0u) { break; } dg_n -= 1u; }
  if (dg_n == 0u) { return -100000; }
  let v = dg[dg_n - 1u];
  let c = select(select(select(1, 2, v >= 10u), 3, v >= 100u), 4, v >= 1000u);
  return i32((dg_n - 1u) * 4u) + c - 1 - i32(dg_f);
}
fn dg_red(p: i32) {   // redondear a múltiplos de 10^p, empates al par
  let j = p + i32(dg_f);
  if (j <= 0) { return; }
  let g = dg_cif(j - 1);
  let jj = u32(j - 1);
  var st = false;
  let lim = min(jj / 4u, dg_n);
  for (var l = 0u; l < lim; l++) { if (dg[l] != 0u) { st = true; break; } }
  if (!st && jj / 4u < dg_n) { if (dg[jj / 4u] % p10s(jj % 4u) != 0u) { st = true; } }
  let up = g > 5u || (g == 5u && (st || (dg_cif(j) & 1u) == 1u));
  let jl = u32(j) / 4u;
  for (var l = 0u; l < min(jl, dg_n); l++) { dg[l] = 0u; }
  if (jl < dg_n) { dg[jl] -= dg[jl] % p10s(u32(j) % 4u); }
  if (up) {
    var l = jl; var add = p10s(u32(j) % 4u);
    loop {
      loop { if (dg_n > l) { break; } if (dg_n >= 48u) { dg_ok = false; return; } dg[dg_n] = 0u; dg_n += 1u; }
      let v = dg[l] + add;
      if (v < 10000u) { dg[l] = v; break; }
      dg[l] = v - 10000u; add = 1u; l += 1u;
    }
  }
}

// ---------------------------------------------------------------- printf (awk)
// Cada trozo (una conversión, o texto del formato) se describe primero en pz_* y lo escribe pf_suelta, en un solo
// sitio: el compilador de D3D12 copia cada función en cada llamada, y con una llamada por carácter (36) printf era
// más de la mitad de lo que tardaban en compilar los núcleos de awk (README, «La primera orden con awk»).
// El formato se recorre dos veces: una cuenta (para saber cuánto sitio pedir) y otra escribe.
var<private> pf_w: bool;
var<private> pf_c: u32;
var<private> pz_sig: u32;        // el signo (0: no hay)
var<private> pz_pre: vec2<u32>;  // delante de los ceros (0x, inf, el carácter de %c): los bytes juntos, y cuántos
var<private> pz_z: i32;          // ceros de la precisión
var<private> pz_a: vec3<i32>;    // lo principal: de dónde (0: dg, 1: ud, 2: memoria), desde y cuántos
var<private> pz_pto: bool;
var<private> pz_d: vec2<i32>;    // decimales (de dg): desde qué cifra y cuántos
var<private> pz_col: vec3<u32>;  // el exponente: hasta 5 bytes, y cuántos
var<private> pz_may: bool;       // cifras hexadecimales en mayúsculas
var<private> pz_ceros: bool;     // el ancho se rellena con ceros
fn pf_suelta(an: i32, izq: bool) {
  let ns = select(0, 1, pz_sig != 0u); let np = select(0, 1, pz_pto);
  let tot = ns + i32(pz_pre.y) + pz_z + pz_a.z + np + pz_d.y + i32(pz_col.z);
  let hueco = max(an - tot, 0);
  pf_c += u32(tot + hueco);
  if (!pf_w) { return; }
  for (var k = 0u; k < 9u; k++) {
    var n = 0; var b = 48u;
    switch (k) {
      case 0u: { b = 32u; if (!izq && !pz_ceros) { n = hueco; } }
      case 1u: { b = pz_sig; n = ns; }
      case 2u: { n = i32(pz_pre.y); }
      case 3u: { n = pz_z; if (!izq && pz_ceros) { n += hueco; } }
      case 4u: { n = pz_a.z; }
      case 5u: { b = 46u; n = np; }
      case 6u: { n = pz_d.y; }
      case 7u: { n = i32(pz_col.z); }
      default: { b = 32u; if (izq) { n = hueco; } }
    }
    for (var q = 0; q < n; q++) {
      if (k == 4u && pz_a.x == 2) { b = rb(u32(pz_a.y + q)); }
      else if (k == 4u && pz_a.x == 1) { let c = ud[u32(pz_a.y - q)]; b = c + select(48u, select(87u, 55u, pz_may), c >= 10u); }
      else if (k == 4u || k == 6u) { b = 48u + dg_cif(select(pz_a.y, pz_d.x, k == 6u) - q); }
      else if (k == 2u || k == 7u) {
        var w = pz_pre.x;
        if (k == 7u) { w = select(pz_col.x, pz_col.y, q >= 4); }
        b = (w >> ((u32(q) & 3u) << 3u)) & 255u;
      }
      wb_put(b);
    }
  }
}
// d, i (ent), e, f, g: qué cifras de dg salen. dg ya tiene las de |x|
fn pf_num(cv: u32, prec: i32, alt: bool, ent: bool) {
  let c = cv | 32u;
  let P = select(prec + 1, max(prec, 1), c == 103u);    // cifras significativas (e, g)
  var t = dg_top();
  let cero = t == -100000;
  var corte = -100000;                                  // redondear a múltiplos de 10^corte (así, nada)
  if (!ent) { if (c == 102u) { corte = -prec; } else if (!cero) { corte = t - P + 1; } }
  dg_red(corte);
  t = dg_top();
  let f = i32(dg_f);
  if (ent) {
    var nd = 0;
    if (t >= 0) { nd = t + 1; } else if (prec != 0) { nd = 1; }
    pz_z = max(prec - nd, 0); pz_a = vec3<i32>(0, nd - 1 + f, nd);
    return;
  }
  if (cero) { t = 0; }
  var expo = c == 101u; var dec = prec;
  if (c == 103u) {
    expo = t < -4 || t >= P;
    dec = select(P - 1 - t, P - 1, expo);
    if (!alt) {
      var lo = select(0, t, expo) - dec + f;
      loop { if (dec <= 0) { break; } if (dg_cif(lo) != 0u) { break; } dec -= 1; lo += 1; }
    }
  }
  pz_pto = dec > 0 || alt;
  let top = select(max(t, 0), t, expo);
  pz_a = vec3<i32>(0, top + f, select(top + 1, 1, expo));
  pz_d = vec2<i32>(select(0, t, expo) - 1 + f, max(dec, 0));
  if (expo) {
    let ax = u32(abs(t));
    let e = select(101u, 69u, cv == 69u || cv == 71u) | (select(43u, 45u, t < 0) << 8u);
    let d1 = 48u + (ax / 10u) % 10u; let d0 = 48u + ax % 10u;
    if (ax >= 100u) { pz_col = vec3<u32>(e | ((48u + ax / 100u) << 16u) | (d1 << 24u), d0, 5u); }
    else { pz_col = vec3<u32>(e | (d1 << 16u) | (d0 << 24u), 0u, 4u); }
  }
}

var<private> ud: array<u32, 24>;
var<private> ud_n: u32;
fn ud_de(v: vec2<u32>, base: u32) {
  ud_n = 0u; var q = v;
  loop { let r = u_div16(q, base); ud[ud_n] = r.r; ud_n += 1u; q = r.q; if (u_z(q) || ud_n >= 24u) { break; } }
}

// La pila de la máquina de awk: (tipo, a, b, 0). Tipos: número (a, b: el double), cadena (a: byte, b:
// longitud), cadena que viene de la entrada y puede ser un número, y sin valor.
const T_NUM = 0u;
const T_STR = 1u;
const T_SNUM = 2u;
const T_UN = 3u;
var<private> stk: array<vec4<u32>, 32>;
var<private> vs: u32;
fn push(v: vec4<u32>) { if (vs >= 32u) { vm_err = 249u; return; } stk[vs] = v; vs += 1u; }
fn pop() -> vec4<u32> { if (vs == 0u) { vm_err = 249u; return vec4<u32>(T_UN, 0u, 0u, 0u); } vs -= 1u; return stk[vs]; }
fn vnum(x: vec2<u32>) -> vec4<u32> { return vec4<u32>(T_NUM, x.x, x.y, 0u); }
fn vbool(b: bool) -> vec4<u32> { return vnum(select(D_CERO, D_UNO, b)); }
fn v_esnum(v: vec4<u32>) -> bool { return v.x == T_NUM || v.x == T_UN || (v.x == T_SNUM && parece_num(v.y, v.z)); }
// Verdad de un valor ya preparado (conv modo 4: las cadenas que parecen números ya son números)
fn v_true(v: vec4<u32>) -> bool {
  if (v.x == T_NUM) { return !d_cero(v.yz); }
  if (v.x == T_UN) { return false; }
  return v.z > 0u;
}

var<private> aw_A: u32;
var<private> aw_MB: u32;
var<private> aw_str: u32;
var<private> aw_num: u32;
var<private> aw_re: u32;
var<private> aw_fs: u32;
var<private> aw_fsa: u32;
var<private> aw_i: u32;
var<private> rec_a: u32;
var<private> rec_n: u32;
var<private> nf_c: u32;
fn kstr(k: u32) -> vec2<u32> { let T = job[aw_str + k]; return vec2<u32>((aw_MB + T + 1u) * 4u, job[aw_A + T]); }

// printf. Los argumentos llegan ya convertidos (vm: conv): los numéricos son T_NUM; los de %s, cadenas.
var<private> pf_base: u32;
var<private> pf_n: u32;
var<private> pf_uno: bool;
var<private> pf_x: vec4<u32>;
fn pf_arg(k: u32) -> vec4<u32> {
  if (pf_uno) { if (k == 0u) { return pf_x; } return vec4<u32>(T_UN, 0u, 0u, 0u); }
  if (k < pf_n) { return stk[pf_base + k]; }
  return vec4<u32>(T_UN, 0u, 0u, 0u);
}
fn pf_conv(cv: u32, fl: u32, pr: i32, izq: bool, v: vec4<u32>) {
  let alt = (fl & 8u) != 0u;
  pz_ceros = (fl & 16u) != 0u && !izq;
  var x = v.yz;
  if (v.x != T_NUM) { x = D_CERO; }
  let esd = cv == 100u || cv == 105u;
  if (esd) { x = d_trunc(x); }
  if (cv == 111u || cv == 120u || cv == 88u || cv == 117u) {
    let u = d_au64(x); let z = u_z(u);
    ud_de(u, select(select(10u, 16u, cv == 120u || cv == 88u), 8u, cv == 111u));
    var nd = i32(ud_n);
    if (z && pr == 0) { nd = 0; }
    if (alt && !z) {
      if (cv == 111u) { if (pr <= nd) { pz_pre = vec2<u32>(48u, 1u); } }
      else if (cv != 117u) { pz_pre = vec2<u32>(48u | (cv << 8u), 2u); }
    }
    pz_may = cv == 88u;
    pz_z = max(pr - nd, 0); pz_a = vec3<i32>(1, nd - 1, nd);
    if (pr >= 0) { pz_ceros = false; }
  } else if (cv == 99u) {
    pz_ceros = false;
    if (v.x == T_NUM) { pz_pre = vec2<u32>(u32(d_toi(x)) & 255u, 1u); }
    else if (v.x != T_UN && v.z > 0u) { pz_pre = vec2<u32>(rb(v.y), 1u); }
  } else if (cv == 115u) {
    pz_ceros = false;
    if (v.x == T_STR || v.x == T_SNUM) { pz_a = vec3<i32>(2, i32(v.y), i32(v.z)); if (pr >= 0) { pz_a.z = min(pz_a.z, pr); } }
  } else {
    // d, i, e, f, g: las cifras exactas (una sola vez), o inf / nan
    let esp = d_esp(x);
    var neg = (x.y >> 31u) != 0u;
    if (esp) {
      let nan = ((x.y & 0xfffffu) | x.x) != 0u;
      pz_pre = vec2<u32>(select(0x666e69u, 0x6e616eu, nan) & select(0xffffffu, 0xdfdfdfu, cv == 69u || cv == 70u || cv == 71u), 3u);
    } else {
      dg_de(vec2<u32>(x.x, x.y & 0x7fffffffu));
      pf_num(cv, select(pr, 6, pr < 0 && !esd), alt, esd);
      if (!dg_ok) { vm_err = 249u; }
      if (esd && d_cero(x)) { neg = false; }
    }
    if (neg) { pz_sig = 45u; } else if ((fl & 2u) != 0u || esp) { pz_sig = 43u; } else if ((fl & 4u) != 0u) { pz_sig = 32u; }   // +inf, -nan (como gawk)
    if (esp || (esd && pr >= 0)) { pz_ceros = false; }
  }
}
struct PS { j: u32, cv: u32, fl: u32, an: i32, pr: i32 }
fn pf_spec(fa: u32, fl: u32, i: u32) -> PS {
  var j = i + 1u; var f = 0u;
  loop {
    if (j >= fl) { break; }
    let c = rb(fa + j);
    if (c == 45u) { f |= 1u; } else if (c == 43u) { f |= 2u; } else if (c == 32u) { f |= 4u; } else if (c == 35u) { f |= 8u; } else if (c == 48u) { f |= 16u; } else { break; }
    j += 1u;
  }
  var an = 0; var pr = -1;
  if (j < fl && rb(fa + j) == 42u) { f |= 32u; j += 1u; }
  else { loop { if (j >= fl) { break; } let c = rb(fa + j); if (c < 48u || c > 57u) { break; } an = min(an * 10 + i32(c - 48u), 100000); j += 1u; } }
  if (j < fl && rb(fa + j) == 46u) {
    j += 1u; pr = 0;
    if (j < fl && rb(fa + j) == 42u) { f |= 64u; j += 1u; }
    else { loop { if (j >= fl) { break; } let c = rb(fa + j); if (c < 48u || c > 57u) { break; } pr = min(pr * 10 + i32(c - 48u), 100000); j += 1u; } }
  }
  loop { if (j >= fl) { break; } let c = rb(fa + j); if (c == 104u || c == 108u || c == 76u || c == 113u || c == 106u || c == 122u || c == 116u) { j += 1u; } else { break; } }
  if (j >= fl) { return PS(fl, 0u, f, an, pr); }
  return PS(j + 1u, rb(fa + j), f, an, pr);
}
fn es_conv(c: u32) -> bool {
  return c == 100u || c == 105u || c == 111u || c == 120u || c == 88u || c == 117u || c == 99u || c == 115u ||
    c == 101u || c == 69u || c == 102u || c == 70u || c == 103u || c == 71u;
}
fn pf_pase(fa: u32, fl: u32, escribir: bool) -> u32 {
  pf_w = escribir; pf_c = 0u;
  var i = 0u; var k = 0u;
  loop {
    if (i >= fl) { break; }
    pz_sig = 0u; pz_pre = vec2<u32>(0u); pz_z = 0; pz_a = vec3<i32>(0); pz_pto = false; pz_d = vec2<i32>(0); pz_col = vec3<u32>(0u); pz_ceros = false;
    var an = 0; var izq = false;
    var j = i + 1u; var t = i;            // texto del formato, tal cual: de t a j
    if (rb(fa + i) != 37u) { loop { if (j >= fl || rb(fa + j) == 37u) { break; } j += 1u; } }
    else if (j < fl && rb(fa + j) == 37u) { t = j; j += 1u; }
    else {
      let s = pf_spec(fa, fl, i);
      j = s.j;
      if (s.cv != 0u) {
        an = s.an; var pr = s.pr; izq = (s.fl & 1u) != 0u;
        if ((s.fl & 32u) != 0u) { an = d_toi(pf_arg(k).yz); k += 1u; if (an < 0) { izq = true; an = -an; } an = min(an, 100000); }
        if ((s.fl & 64u) != 0u) { pr = d_toi(pf_arg(k).yz); k += 1u; if (pr < 0) { pr = -1; } pr = min(pr, 100000); }
        if (es_conv(s.cv)) { pf_conv(s.cv, s.fl, pr, izq, pf_arg(k)); k += 1u; t = NONE; } else { an = 0; }
      }
    }
    if (t != NONE) { pz_a = vec3<i32>(2, i32(fa + t), i32(j - t)); }
    pf_suelta(an, izq);
    i = j;
  }
  return pf_c;
}
// El formato f, a un texto nuevo: (byte, longitud). Una pasada cuenta y otra escribe.
fn formatear(f: vec2<u32>) -> vec2<u32> {
  var r = 0u; var n = 0u;
  for (var pase = 0u; pase < 2u; pase++) {
    if (pase == 1u) {
      if (n == 0u) { break; }
      r = xb_res(n);
      if (r == NONE) { return vec2<u32>(0u, 0u); }
      wb_start(r);
    }
    n = pf_pase(f.x, f.y, pase == 1u);
  }
  if (n > 0u) { wb_end(); }
  return vec2<u32>(r, n);
}

// printf: qué conversión pide cada argumento (se va leyendo el formato, ya cadena, en stk[pf_base - 1])
var<private> pp_i: u32;
var<private> pp_q: array<u32, 3>;
var<private> pp_n: u32;
var<private> pp_k: u32;
fn pp_sig() -> u32 {
  if (pp_k >= pp_n) {
    pp_n = 0u; pp_k = 0u;
    let f = stk[pf_base - 1u];
    let fa = f.y; let fl = f.z;
    loop {
      if (pp_i >= fl) { break; }
      if (rb(fa + pp_i) != 37u) { pp_i += 1u; continue; }
      if (pp_i + 1u < fl && rb(fa + pp_i + 1u) == 37u) { pp_i += 2u; continue; }
      let s = pf_spec(fa, fl, pp_i);
      if (s.cv == 0u) { pp_i = fl; break; }
      pp_i = s.j;
      if ((s.fl & 32u) != 0u) { pp_q[pp_n] = 1u; pp_n += 1u; }
      if ((s.fl & 64u) != 0u) { pp_q[pp_n] = 1u; pp_n += 1u; }
      if (es_conv(s.cv)) { pp_q[pp_n] = select(select(1u, 4u, s.cv == 99u), 2u, s.cv == 115u); pp_n += 1u; }
      if (pp_n > 0u) { break; }
    }
    if (pp_n == 0u) { return 0u; }
  }
  let m = pp_q[min(pp_k, 2u)];
  pp_k += 1u;
  return m;
}

// Convertir un valor de la pila: 1 a número, 2 a texto (CONVFMT), 3 a texto (OFMT), 4 para saber si es
// verdad (las cadenas de la entrada que parecen números pasan a número), 6 printf (el valor es el formato).
// Es el único sitio que lee números de un texto y que escribe números como texto: así la GPU compila
// una sola copia de cada cosa.
fn conv(v: vec4<u32>, m0: u32) -> vec4<u32> {
  var m = m0;
  if (m == 4u) { if (v.x == T_SNUM && parece_num(v.y, v.z)) { m = 1u; } else { return v; } }
  if (m == 0u) { return v; }
  if (m == 1u) {
    if (v.x == T_NUM) { return v; }
    if (v.x == T_UN) { return vnum(D_CERO); }
    return vnum(d_leer(v.y, v.z));
  }
  if (m != 6u) {
    if (v.x == T_STR || v.x == T_SNUM) { return v; }
    if (v.x == T_UN) { return vec4<u32>(T_STR, 0u, 0u, 0u); }
  }
  var f = v.yz;
  pf_uno = m != 6u;
  if (pf_uno) {
    pf_x = v;
    var k = job[aw_A + select(11u, 10u, m == 3u)];
    if (d_esint(v.yz)) { k = job[aw_A + 16u]; }   // los enteros, con todas sus cifras ("%d")
    f = kstr(k);
  }
  let r = formatear(f);
  pf_uno = false;
  return vec4<u32>(T_STR, r.x, r.y, 0u);
}
fn s_cmp(sa: vec2<u32>, sb: vec2<u32>) -> i32 {
  let m = min(sa.y, sb.y);
  for (var q = 0u; q < m; q++) {
    let x = rb(sa.x + q); let y = rb(sb.x + q);
    if (x != y) { return select(1, -1, x < y); }
  }
  if (sa.y == sb.y) { return 0; }
  return select(1, -1, sa.y < sb.y);
}

// ---------------------------------------------------------------- awk (awk.js): campos y máquina de pila
fn aw_ws(b: u32) -> bool { return b == 32u || b == 9u || b == 10u; }
// El campo k (k = NONE: solo contar; queda en nf_c)
fn aw_campo(k: u32) -> vec4<u32> {
  if (k == 0u) { return vec4<u32>(T_SNUM, rec_a, rec_n, 0u); }
  let e = rec_a + rec_n;
  var n = 0u;
  if (aw_fs == 0u) {
    var p = rec_a;
    loop {
      loop { if (p >= e || !aw_ws(rb(p))) { break; } p += 1u; }
      if (p >= e) { break; }
      let s = p;
      loop { if (p >= e || aw_ws(rb(p))) { break; } p += 1u; }
      n += 1u;
      if (n == k) { return vec4<u32>(T_SNUM, s, p - s, 0u); }
    }
  } else if (rec_n > 0u) {
    var s = rec_a; n = 1u;
    if (aw_fs == 1u) {
      for (var p = rec_a; p < e; p++) {
        if (rb(p) == aw_fsa) {
          if (n == k) { return vec4<u32>(T_SNUM, s, p - s, 0u); }
          n += 1u; s = p + 1u;
        }
      }
    } else {
      let R = aw_A + aw_fsa;
      var pos = rec_a;
      loop {
        if (pos > e) { break; }
        let m = rx_buscar(R, rec_a, e, pos);
        if (m.x == NONE) { break; }
        if (m.y == m.x) { pos = m.x + 1u; continue; }
        if (n == k) { return vec4<u32>(T_SNUM, s, m.x - s, 0u); }
        n += 1u; s = m.y; pos = m.y;
      }
    }
    if (n == k) { return vec4<u32>(T_SNUM, s, e - s, 0u); }
  }
  if (k == NONE) { nf_c = n; }
  return vec4<u32>(T_SNUM, 0u, 0u, 0u);   // un campo que no hay: "" (como cadena)
}

var<private> tmp: array<vec4<u32>, 16>;
var<private> sums: array<vec2<u32>, 8>;
var<private> touched: u32;
var<private> vm_ret: bool;
var<private> rst: u32;        // los rangos: bit k, dentro del rango k
var<private> cmp_num: bool;
const VM_FIN = 0u;
const VM_EXIT = 2u;
const VM_RET = 3u;
const VM_ERR = 4u;

// Cuántos pasos de conversión pide la operación op (los valores de arriba de la pila)
fn vm_cuantos(op: u32, x: u32) -> u32 {
  switch (op) {
    case 3u, 15u, 16u, 24u, 27u, 28u, 34u, 35u, 38u, 39u, 40u, 43u, 46u, 49u, 53u, 54u, 56u: { return 1u; }
    case 17u: { return select(1u, 0u, x == 1u); }
    case 9u, 10u, 11u, 12u, 13u, 14u, 18u, 19u, 20u, 21u, 22u, 23u, 37u, 48u, 55u: { return 2u; }
    case 25u, 31u, 36u: { return x; }
    case 32u: { return x + 1u; }
    default: { return 0u; }
  }
}
// Y cuál (j: desde el más hondo)
fn vm_modo(op: u32, x: u32, j: u32) -> u32 {
  switch (op) {
    case 3u, 9u, 10u, 11u, 12u, 13u, 14u, 15u, 17u, 34u, 40u: { return 1u; }
    case 16u, 27u, 28u, 43u, 46u: { return 4u; }
    case 18u, 19u, 20u, 21u, 22u, 23u: { return select(2u, 1u, cmp_num); }
    case 24u, 25u, 35u, 37u, 38u, 39u, 49u, 53u, 54u, 56u: { return 2u; }
    case 55u: { return select(0u, 2u, j == 0u); }
    case 31u: { return 3u; }
    case 36u, 48u: { return select(1u, 2u, j == 0u); }
    case 32u: { if (j == 0u) { return 2u; } if (j == x) { return 6u; } return pp_sig(); }
    default: { return 0u; }
  }
}
// Las cuentas: op 9..14 (+ - * / % ^). Una sola copia de d_arith: x^n entero se hace multiplicando.
fn d_calc(op: u32, a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
  if ((op == 12u || op == 13u) && d_cero(b)) { vm_err = 248u; return D_CERO; }
  var n = 0;
  if (op == 14u) {
    if (!d_esint(b)) { vm_err = 249u; return D_NAN; }
    n = d_toi(b);
    if (n == 0) { return D_UNO; }
  }
  var k = u32(abs(n)); var base = a; var mult = D_UNO; var res = D_CERO;
  var paso = 0u;
  loop {
    var o = DA_MUL; var p = a; var q = b;
    if (op != 14u) {
      if (op == 9u) { o = DA_ADD; } else if (op == 10u) { o = DA_ADD; q = d_neg(b); }
      else if (op == 12u) { o = DA_DIV; } else if (op == 13u) { o = DA_MOD; }
    } else {
      if (paso == 0u) { if (k <= 1u) { paso = 2u; } else if ((k & 1u) == 0u) { paso = 1u; } }
      if (paso == 0u) { p = mult; q = base; }
      else if (paso == 1u) { p = base; q = base; }
      else if (paso == 2u) { p = mult; q = base; }
      else { o = DA_DIV; p = D_UNO; q = res; }
    }
    let r = d_arith(o, p, q);
    if (op != 14u) { return r; }
    if (paso == 0u) { mult = r; paso = 1u; }
    else if (paso == 1u) { base = r; k = k >> 1u; paso = 0u; }
    else if (paso == 2u) { res = r; if (n > 0) { return r; } paso = 3u; }
    else { return r; }
  }
}

fn vm(pc0: u32) -> u32 {
  let C = aw_A + job[aw_A];
  let RL = aw_A + job[aw_A + 3u];
  var pc = pc0; var pasos = 0u;
  var cl_f = 0u; var cl_k = 0u; var cl_pc = 0u;   // dentro de un patrón de rango (1: p1, 2: p2)
  vs = 0u;
  loop {
    pasos += 1u;
    if (pasos > 200000u) { vm_err = 247u; }
    if (vm_err != 0u || !sl_ok) { return VM_ERR; }
    let w = job[C + pc]; let op = w & 255u; let x = w >> 8u;
    pc += 1u;
    // 1) Lo que la operación necesita, convertido en su sitio de la pila
    let nc = vm_cuantos(op, x);
    if (nc > 0u) {
      let ne = select(nc, x, op == 32u);
      if (vs < ne || (op == 32u && x == 0u)) { vm_err = 249u; return VM_ERR; }
      let base = vs - ne;
      if (op >= 18u && op <= 23u) { cmp_num = true; for (var j = 0u; j < 2u; j++) { cmp_num = cmp_num && v_esnum(stk[base + j]); } }
      if (op == 32u) { pf_base = base + 1u; pf_n = x - 1u; pp_i = 0u; pp_n = 0u; pp_k = 0u; }
      for (var j = 0u; j < nc; j++) {
        var i = base + j;
        if (j >= ne) { i = base; }
        stk[i] = conv(stk[i], vm_modo(op, x, j));
        if (vm_err != 0u || !sl_ok) { return VM_ERR; }
      }
    }
    // 2) La operación. Lo que se copia caro (buscar en una tabla, apuntar en ella, las cuentas), en un solo sitio
    var ti = NONE;                                       // a[k]++, k in a, a[k]: el hueco de k en la tabla
    if ((op == 49u && !aw_p1) || op == 53u || op == 54u) {
      if (vs == 0u) { vm_err = 249u; return VM_ERR; }
      ti = tab_buscar(aw_jb, select(x, x & 255u, op == 54u), stk[vs - 1u].yz, 0u);
    }
    var rp_w = 0u; var rp_k = vec2<u32>(0u, 0u); var rp_v = vec2<u32>(0u, 0u); var rp_o = 0u;   // el apunte (0: no hay)
    var ar_op = 0u; var ar_a = D_CERO; var ar_b = D_CERO; var ar_k = NONE;
    switch (op) {
      case 0u, 33u: { return VM_FIN; }                                            // fin, next
      case 1u: { let k = aw_num + 2u * x; push(vec4<u32>(T_NUM, job[k], job[k + 1u], 0u)); }
      case 2u: { let s = kstr(x); push(vec4<u32>(T_STR, s.x, s.y, 0u)); }
      case 3u, 4u, 5u: {                                                          // $e, $k, NF
        var k = x;
        if (op == 3u) { let n = d_toi(pop().yz); if (n < 0) { vm_err = 246u; return VM_ERR; } k = u32(n); }
        if (op == 5u) { k = NONE; }
        var v = vec4<u32>(T_UN, 0u, 0u, 0u);
        if (op != 5u || nf_c == NONE) { v = aw_campo(k); }
        if (op == 5u) { v = vnum(d_u(nf_c)); }
        push(v);
      }
      case 6u: { push(vnum(d_u(aw_i + 1u))); }
      case 7u: { push(tmp[min(x, 15u)]); }
      case 8u: { tmp[min(x, 15u)] = pop(); }
      case 9u, 10u, 11u, 12u, 13u, 14u: { ar_b = pop().yz; ar_a = pop().yz; ar_op = op; }
      case 34u: { let k = min(x, 7u); ar_b = pop().yz; if (!aw_p1) { ar_a = sums[k]; ar_op = 9u; ar_k = k; } }
      case 48u: { let v = pop().yz; let k = pop().yz; if (job[aw_A + 19u] != 0u) { rp_w = 1u | (x << 8u); rp_k = k; rp_v = v; } }   // a[k] += v
      case 49u: {                                                                   // a[k]++ como valor: ¿la primera vez?
        let k = pop().yz;
        if (aw_p1) { rp_w = 2u | (x << 8u); rp_k = k; rp_v = vec2<u32>(aw_i, 0u); push(vnum(D_CERO)); }
        else {
          var primera = false;
          let i = ti;
          if (i != NONE && atomicLoad(&tab[i + 1u]) == NONE - aw_i) { atomicStore(&tab[i + 1u], 1u); primera = true; }
          if (job[aw_A + 19u] != 0u) { rp_w = 1u | (x << 8u); rp_k = k; rp_v = D_UNO; }
          push(vnum(select(D_UNO, D_CERO, primera)));
        }
      }
      case 52u: { push(vnum(d_u(aw_i + 1u - select(0u, aw_fb, aw_i >= aw_fb)))); }   // FNR (dos ficheros)
      case 53u: { vs -= 1u; push(vbool(ti != NONE)); }   // k in a
      case 54u: {                                                                   // a[k] (la tabla del primer fichero)
        vs -= 1u;
        let i = ti;
        var v = vec4<u32>(T_UN, 0u, 0u, 0u);
        if (i != NONE) {
          if ((x >> 8u) == 1u) {
            if (atomicLoad(&tab[i + 1u]) != 0u) { v = vnum(fx_a_d(atomicLoad(&tab[i + 2u]), atomicLoad(&tab[i + 3u]), atomicLoad(&tab[i + 4u]), atomicLoad(&tab[i + 5u]))); }
          } else {
            let t = atomicLoad(&tab[i + 2u]);
            if (t != 0u) { v = vec4<u32>(t - 1u, atomicLoad(&tab[i + 3u]), atomicLoad(&tab[i + 4u]), 0u); }
          }
        }
        push(v);
      }
      case 55u: {                                                                   // a[k] = v (primer fichero)
        let v = pop(); let k = pop().yz;
        aw_nset += 1u;
        rp_w = 3u | (min(v.x, 15u) << 4u) | (x << 8u); rp_k = k; rp_v = v.yz; rp_o = aw_i * 8u + min(aw_nset, 7u);
      }
      case 56u: { rp_w = 4u | (x << 8u); rp_k = pop().yz; }   // a[k] (la crea)
      case 15u: { push(vnum(d_neg(pop().yz))); }
      case 16u: { push(vbool(!v_true(pop()))); }
      case 17u: { if (x == 1u && vs > 0u) { stk[vs - 1u].x = T_SNUM; } }       // (los otros ya son número)
      case 18u, 19u, 20u, 21u, 22u, 23u: {
        let b = pop(); let a = pop();
        var c = 0;
        if (cmp_num) { c = d_cmp(a.yz, b.yz); } else { c = s_cmp(a.yz, b.yz); }
        var r = false;
        switch (op) {
          case 18u: { r = c == -1; }
          case 19u: { r = c == -1 || c == 0; }
          case 20u: { r = c == 1; }
          case 21u: { r = c == 1 || c == 0; }
          case 22u: { r = c == 0; }
          default: { r = c != 0; }
        }
        push(vbool(r));
      }
      case 24u: { let s = pop().yz; let R = aw_A + job[aw_re + x]; push(vbool(rx_hay(R, s.x, s.x + s.y))); }
      case 25u: {                                                                   // juntar x textos
        let base = vs - x;
        var tot = 0u;
        for (var k = 0u; k < x; k++) { tot += stk[base + k].z; }
        // Un texto que crece (s = s x, s = x s) no se copia cada vez: xg guarda los últimos que se han juntado,
        // (dónde empieza, dónde acaba, desde dónde y hasta dónde tiene sitio). Si el primer trozo acaba donde uno
        // de ellos, o el último empieza donde uno, y cabe, se escribe solo lo nuevo. Si no cabe, a otro sitio con
        // el doble de hueco por ese lado
        var r = 0u;
        let s0 = stk[base]; let sz = stk[max(vs, 1u) - 1u];
        var h = 8u; var lado = 0u;                       // el de xg, y por dónde crece (1 detrás, 2 delante)
        if (x >= 2u && tot > 0u) {
          for (var q = 0u; q < 8u; q++) {
            let G = xg[q];
            if (G.y == G.x) { continue; }
            if (s0.z > 0u && s0.y + s0.z == G.y && s0.y >= G.x) { h = q; lado = 1u; break; }
            if (sz.z > 0u && sz.y == G.x && sz.y + sz.z <= G.y) { h = q; lado = 2u; }
          }
        }
        var k0 = 0u; var k1 = x;
        var G = vec4<u32>(0u);
        if (h < 8u) { G = xg[h]; }
        if (lado == 1u && s0.y + tot <= G.w) {
          r = s0.y; G.y = r + tot; k0 = 1u;
          wb_desde(s0.y + s0.z);
        } else if (lado == 2u && G.x - G.z >= tot - sz.z) {
          r = sz.y - (tot - sz.z); G.x = r; k1 = x - 1u;
          wb_desde(r);
        } else if (tot > 0u) {
          let cab = (tot + 3u) & ~3u;
          let hueco = select(0u, max(cab, 64u), lado != 0u);
          let b = xb_res(cab + hueco);
          if (b == NONE) { return VM_ERR; }
          r = select(b, b + hueco, lado == 2u);
          G = vec4<u32>(r, r + tot, b, b + cab + hueco);
          if (h == 8u) {                                 // en el sitio de uno que no crece, si lo hay
            h = xg_n & 7u; xg_n += 1u;
            for (var q = 0u; q < 8u; q++) { let p = (h + q) & 7u; if (xg[p].w - xg[p].z < 64u + xg[p].y - xg[p].x) { h = p; break; } }
          }
          wb_start(r);
        } else { k1 = 0u; }
        for (var k = k0; k < k1; k++) { let s = stk[base + k]; wb_copia(s.y, s.z); }
        if (k1 > 0u) {
          let m = (1u << ((wb_n & 3u) << 3u)) - 1u;      // detrás puede haber ya texto (el que crece por delante)
          if (m != 0u) { let p = wb_a + (wb_n >> 2u); mem[p] = (mem[p] & ~m) | wb_w; }
          xg[h] = G;
        }
        vs = base;
        push(vec4<u32>(T_STR, r, tot, 0u));
      }
      case 26u: { pc = x; }
      case 27u: { if (!v_true(pop())) { pc = x; } }
      case 28u: { if (v_true(pop())) { pc = x; } }
      case 29u: { if (vs > 0u) { push(stk[vs - 1u]); } }
      case 30u: { if (vs > 0u) { vs -= 1u; } }
      case 31u: {                                                                   // print
        let base = vs - x;
        let ofs = kstr(job[aw_A + 8u]); let ors = kstr(job[aw_A + 9u]);
        let nl = (job[aw_A + 15u] & 1u) != 0u;
        for (var k = 0u; k < x; k++) {
          let s = stk[base + k].yz;
          let ult = k + 1u == x;
          var a = s.x; var n = s.y;                     // el valor
          var a2 = ofs.x; var n2 = ofs.y;               // y lo que le sigue
          if (ult) { a2 = ors.x; n2 = ors.y; }
          if (ult && nl) { if (n > 0u) { a = a | NLF; n += 1u; } else { a = 10u; n = 1u; } n2 = 0u; }
          for (var q = 0u; q < 2u; q++) {
            if (n > 0u && !aw_p1) { sl_put(a, n, aw_i); }
            a = a2; n = n2;
          }
        }
        vs = base;
      }
      case 32u: {                                                                   // printf (ya formateado)
        let base = vs - x;
        let s = stk[base];
        if (s.z > 0u && !aw_p1) { sl_put(s.y, s.z, aw_i); }
        vs = base;
      }
      case 35u: { let s = pop(); push(vnum(d_u(s.z))); }
      case 36u: {                                                                   // substr
        var lv = vec4<u32>(T_UN, 0u, 0u, 0u);
        if (x == 3u) { lv = pop(); }
        let mv = pop();
        let s = pop().yz;
        let L = i32(s.y);
        let m = d_rint_i(mv.yz);
        let a = max(m, 1);
        var b = L + 1;
        if (x == 3u) { b = m + d_rint_i(lv.yz); }
        b = min(b, L + 1);
        if (b > a) { push(vec4<u32>(T_STR, s.x + u32(a - 1), u32(b - a), 0u)); } else { push(vec4<u32>(T_STR, 0u, 0u, 0u)); }
      }
      case 37u: {                                                                   // index
        let t = pop().yz; let s = pop().yz;
        var r = select(0u, 1u, t.y == 0u);                // index(s, "") es 1 (gawk)
        if (t.y > 0u && t.y <= s.y) {
          for (var p = 0u; p + t.y <= s.y; p++) {
            var ok = true;
            for (var q = 0u; q < t.y; q++) { if (rb(s.x + p + q) != rb(t.x + q)) { ok = false; break; } }
            if (ok) { r = p + 1u; break; }
          }
        }
        push(vnum(d_u(r)));
      }
      case 38u, 39u: {                                                              // toupper, tolower
        let s = pop().yz;
        var r = 0u;
        if (s.y > 0u) {
          r = xb_res(s.y);
          if (r == NONE) { return VM_ERR; }
          wb_start(r);
          for (var p = 0u; p < s.y; p++) {
            var b = rb(s.x + p);
            if (op == 38u && b >= 97u && b <= 122u) { b -= 32u; }
            if (op == 39u && b >= 65u && b <= 90u) { b += 32u; }
            wb_put(b);
          }
          wb_end();
        }
        push(vec4<u32>(T_STR, r, s.y, 0u));
      }
      case 40u: { push(vnum(d_trunc(pop().yz))); }
      case 41u: {                                                                   // rango x: su patrón
        cl_k = x; cl_pc = pc;
        if (((rst >> x) & 1u) == 0u) { cl_f = 1u; pc = job[RL + 2u + 2u * x]; } else { cl_f = 2u; pc = job[RL + 3u + 2u * x]; }
      }
      case 43u: {                                                                   // fin de un patrón
        let t = v_true(pop());
        if (cl_f == 0u) { vm_ret = t; return VM_RET; }
        if (cl_f == 1u && !t) { cl_f = 0u; pc = cl_pc; push(vbool(false)); }
        else if (cl_f == 1u) { rst |= 1u << cl_k; cl_f = 2u; pc = job[RL + 3u + 2u * cl_k]; }
        else { if (t) { rst &= ~(1u << cl_k); } cl_f = 0u; pc = cl_pc; push(vbool(true)); }
      }
      case 44u: { return VM_EXIT; }
      case 57u: { push(vbool(aw_i != NONE && !line_unt(aw_i))); }                 // ¿la línea acaba en salto? (bucles.js)
      case 58u: { vm_err = 242u; return VM_ERR; }                                 // mejor con el intérprete de la shell (bucles.js)
      case 45u: { push(vec4<u32>(T_SNUM, rec_a, rec_n, 0u)); }
      case 50u: { push(vec4<u32>(T_STR, fk.x, fk.y, 0u)); }                       // END: la clave de for (k in a)
      case 51u: { push(vnum(fv)); }                                               // END: a[k]
      case 46u: { push(vbool(v_true(pop()))); }
      case 47u: { push(vec4<u32>(T_UN, 0u, 0u, 0u)); }
      default: { vm_err = 249u; return VM_ERR; }
    }
    if (rp_w != 0u) { rec_put(rp_w, rp_k, rp_v, rp_o); }
    // 3) Las cuentas
    if (ar_op != 0u) {
      let r = d_calc(ar_op, ar_a, ar_b);
      if (ar_k == NONE) { push(vnum(r)); } else { sums[ar_k] = r; touched |= 1u << ar_k; }
    }
  }
}

fn aw_init(g: u32) {
  let jb = g * JS;
  aw_A = job[g * JW + 2u];
  ctx(g);
  c_nlines = jst[jb + J_NLINES];
  aw_MB = jst[jb + J_SORT];
  aw_num = aw_A + job[aw_A + 1u];
  aw_str = aw_A + job[aw_A + 2u];
  aw_re = aw_A + job[aw_A + 12u];
  aw_fs = job[aw_A + 4u]; aw_fsa = job[aw_A + 5u];
  vm_err = 0u; pf_uno = false; rst = 0u;
  aw_jb = jb; aw_p1 = false; re_head = 0u; re_blk = 0u; re_tot = 0u;
  aw_fase = job[aw_A + 24u] != NONE; aw_fb = select(0u, jst[jb + AWF_B], aw_fase);
  sl_ok = true; xb_left = 0u; xb_a = 0u;
}
fn aw_linea(i: u32) {
  let s = line_s(i);
  rec_a = c_off + s; rec_n = line_ce(i) - s; nf_c = NONE; aw_i = i; aw_nset = 0u;
}
// Un hilo por trabajo: los argumentos, a la memoria (los textos se leen de ahí), y las sumas por trozo
@compute @workgroup_size(64)
fn awk_prep(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  if (jst[jb + J_ST] >= 250u) { return; }
  let A = job[g * JW + 2u];
  let n = job[A + 14u];
  let mb = alloc(n);
  if (mb == NONE) { falla(jb); return; }
  for (var k = 0u; k < n; k++) { mem[mb + k] = job[A + k]; }
  jst[jb + J_SORT] = mb;
  let ns = job[A + 6u];
  if (ns > 0u) {
    let s = alloc(jst[jb + J_NCH] * (2u * ns + 1u) + 1u);
    if (s == NONE) { falla(jb); return; }
    jst[jb + J_RUN] = s;
  }
  if (job[A + 17u] != 0u) {         // tablas: la lista de apuntes de cada trozo
    let h = alloc(jst[jb + J_NCH] + 1u);
    if (h == NONE) { falla(jb); return; }
    jst[jb + J_NRUN] = h;
  }
  if (job[A + 24u] != NONE) {
    // NR == FNR: las líneas del primer fichero (w4) son las que empiezan antes de su final (con el '\n'
    // que el cat añade si le falta). Si está vacío, NR == FNR también en el segundo: todas.
    ctx(g);
    let n = jst[jb + J_NLINES];
    let d = job[g * JW + 4u];
    var fin = 0u;
    if (d != NONE) { let o = dsc[d * 4u]; fin = dsc[d * 4u + 1u]; if (fin > 0u && rb(o + fin - 1u) != 10u) { fin += 1u; } }
    var lo = 0u; var hi = n;
    while (lo < hi) { let m = (lo + hi) / 2u; if (line_s(m) < fin) { lo = m + 1u; } else { hi = m; } }
    jst[jb + AWF_B] = select(lo, n, lo == 0u);
  }
}
const AWF_B = 38u;   // awk (no awk_seq): líneas del primer fichero

// Un hilo por trozo: cómo cambia cada rango (p1, p2) a lo largo del trozo, empezando fuera o dentro
@compute @workgroup_size(64)
fn awk_rng(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  aw_init(g);
  let nr = job[aw_A + 7u];
  let RL = aw_A + job[aw_A + 3u];
  let r = lrange(g, c);
  var f = 0u;
  for (var k = 0u; k < nr; k++) {
    var s = vec2<u32>(0u, 1u);                  // empezando fuera, y dentro
    for (var i = r.x; i < r.y; i++) {
      aw_linea(i);
      let junto = s.x == s.y;                   // si ya van juntos, basta con uno
      for (var q = 0u; q < 2u; q++) {
        if (q == 1u && junto) { s.y = s.x; break; }
        var fase = select(1u, 2u, s[q] == 1u);  // 1: mirar p1; 2: mirar p2
        var nuevo = 0u;
        loop {
          let t = vm(job[RL + 1u + fase + 2u * k]) == VM_RET && vm_ret;
          if (fase == 1u) { if (!t) { nuevo = 0u; break; } fase = 2u; continue; }
          nuevo = select(1u, 0u, t);
          break;
        }
        s[q] = nuevo;
      }
    }
    f |= (s.x << (2u * k)) | (s.y << (2u * k + 1u));
  }
  mem[jst[jb + J_RNG] + c] = f;
}

// Un hilo por trozo: las líneas que acaban en él, por las reglas
@compute @workgroup_size(64)
fn awk_l(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  aw_init(g);
  aw_p1 = u.a == 1u;               // primera pasada (!a[k]++, NR == FNR): solo apuntes, sin salida
  if (aw_p1 && job[aw_A + 17u] == 0u) { return; }   // sin tablas no hace falta
  let r = lrange(g, c);
  let p1 = job[aw_A + 24u];
  if (!aw_p1) { sl_init(2u * (r.y - r.x) + 4u); }
  let ns = job[aw_A + 6u]; let nr = job[aw_A + 7u];
  for (var k = 0u; k < 8u; k++) { sums[k] = D_CERO; }
  touched = 0u;
  if (nr != 0u) { rst = mem[jst[jb + J_RNG] + c]; }
  for (var i = r.x; i < r.y; i++) {
    if (!sl_ok) { break; }
    var pc = 0u;
    if (aw_fase) { if (aw_p1 != (i < aw_fb)) { continue; } if (aw_p1) { pc = p1; } }
    aw_linea(i);
    var res = VM_ERR;
    if (vm_err == 0u) { res = vm(pc); }
    if (aw_p1 && (res == VM_EXIT || vm_err != 0u)) { break; }
    if (res == VM_EXIT) { atomicMax(&ctl[66u + g * 4u], NONE - i); break; }
    if (vm_err != 0u) { atomicMax(&ctl[66u + g * 4u], NONE - i); jst[jb + J_ST] = vm_err; break; }
  }
  if (job[aw_A + 17u] != 0u) { mem[jst[jb + J_NRUN] + c] = re_head; atomicAdd(&ctl[67u + g * 4u], re_tot); }
  if (aw_p1) { if (!sl_ok) { jst[jb + J_ST] = 255u; } return; }
  if (ns > 0u) {
    let S = jst[jb + J_RUN] + c * (2u * ns + 1u);
    for (var k = 0u; k < ns; k++) { mem[S + 2u * k] = sums[k].x; mem[S + 2u * k + 1u] = sums[k].y; }
    mem[S + 2u * ns] = touched;
  }
  sl_fin(g, c);
}

// awk con variables que pasan de una línea a la siguiente: un hilo por trabajo recorre todas sus líneas
// en orden (las variables, en tmp) y hace también el END. Todo va a la lista del trozo 0.
// args 22: el código que pone los valores de BEGIN; 23: el END (NONE: no hay)
// Se lanza u.a veces seguidas y cada vez hace 1/u.a de las líneas (que ningún paso pase de ~0,1 s: Windows
// corta la GPU a los 2 s). Entre una vez y la siguiente, el estado va a la memoria (jst 38: dónde; 39: la
// siguiente línea, NONE al acabar).
const AWS_SITIO = 38u;
const AWS_SIGUE = 39u;
@compute @workgroup_size(64)
fn awk_seq(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  if (jst[jb + J_ST] >= 250u || jst[jb + AWS_SIGUE] == NONE) { return; }
  aw_init(g);
  let n = c_nlines;
  // por una tubería no se sabe el tamaño de antemano: más de esto por paso tardaría demasiado
  if (n > 4096u * max(u.a, 1u)) {
    let nch = max(jst[jb + J_NCH], 1u);
    if (jst[jb + J_NCH] == 0u) { jst[jb + J_NCH] = 1u; atomicMax(&ctl[6], 1u); }
    for (var c = 1u; c < nch; c++) { mem[jst[jb + J_LIST] + c] = 0u; mem[jst[jb + J_SEGC] + c] = 0u; }
    sl_init(4u); sl_fin(g, 0u);
    jst[jb + J_ST] = 243u; jst[jb + AWS_SIGUE] = NONE;
    return;
  }
  var S = jst[jb + AWS_SITIO];
  let i0 = jst[jb + AWS_SIGUE];
  var ult = NONE;
  // fase 0: los valores de BEGIN; 1: las líneas; 2: el END. Las tres llaman a vm() en un solo sitio: el
  // compilador de D3D12 copia la máquina entera en cada llamada (con tres, 52 s; las de una, 12)
  var fase = 1u;
  if (S == 0u) {
    var nch = jst[jb + J_NCH];
    if (nch == 0u) { nch = 1u; jst[jb + J_NCH] = 1u; atomicMax(&ctl[6], 1u); }
    for (var c = 1u; c < nch; c++) { mem[jst[jb + J_LIST] + c] = 0u; mem[jst[jb + J_SEGC] + c] = 0u; }
    sl_init(256u);
    S = alloc(112u);
    if (S == NONE) { falla(jb); return; }
    jst[jb + AWS_SITIO] = S;
    for (var k = 0u; k < 16u; k++) { tmp[k] = vec4<u32>(T_UN, 0u, 0u, 0u); }
    rst = 0u; aw_i = NONE; rec_a = 0u; rec_n = 0u; nf_c = NONE;
    fase = 0u;
  } else {
    for (var k = 0u; k < 16u; k++) { tmp[k] = vec4<u32>(mem[S + 4u * k], mem[S + 4u * k + 1u], mem[S + 4u * k + 2u], mem[S + 4u * k + 3u]); }
    rst = mem[S + 64u]; sl_head = mem[S + 65u]; sl_blk = mem[S + 66u]; sl_tot = mem[S + 67u]; sl_ok = mem[S + 68u] != 0u;
    xb_a = mem[S + 69u]; xb_left = mem[S + 70u]; xg_n = mem[S + 71u]; ult = mem[S + 72u];
    re_head = mem[S + 73u]; re_blk = mem[S + 74u]; re_tot = mem[S + 75u];
    for (var k = 0u; k < 8u; k++) { let p = S + 76u + 4u * k; xg[k] = vec4<u32>(mem[p], mem[p + 1u], mem[p + 2u], mem[p + 3u]); }
  }
  let paso = (n + u.a - 1u) / max(u.a, 1u);
  let i1 = min(n, i0 + paso);
  var fin = false;
  var i = i0;
  loop {
    var pc = 0u;
    if (fase == 0u) { pc = job[aw_A + 22u]; }
    else if (fin || i >= i1 || vm_err != 0u || !sl_ok) {   // no hay más líneas esta vez
      if (i >= n || vm_err != 0u || !sl_ok) { fin = true; }
      if (!fin || vm_err != 0u || !sl_ok || job[aw_A + 23u] == NONE) { break; }
      // el END ve la última línea (si esta vez no se hizo ninguna, se vuelve a ella)
      if (i == i0) { if (ult != NONE) { aw_linea(ult); } else { aw_i = NONE; rec_a = 0u; rec_n = 0u; nf_c = NONE; } }
      fase = 2u;
      pc = job[aw_A + 23u];
    } else { aw_linea(i); ult = i; i += 1u; }
    let res = vm(pc);
    if (fase == 2u) { break; }
    if (fase == 1u && res == VM_EXIT) { fin = true; }
    fase = 1u;
  }
  if (!fin) {
    for (var k = 0u; k < 16u; k++) { let t = tmp[k]; mem[S + 4u * k] = t.x; mem[S + 4u * k + 1u] = t.y; mem[S + 4u * k + 2u] = t.z; mem[S + 4u * k + 3u] = t.w; }
    mem[S + 64u] = rst; mem[S + 65u] = sl_head; mem[S + 66u] = sl_blk; mem[S + 67u] = sl_tot; mem[S + 68u] = select(0u, 1u, sl_ok);
    mem[S + 69u] = xb_a; mem[S + 70u] = xb_left; mem[S + 71u] = xg_n; mem[S + 72u] = ult;
    mem[S + 73u] = re_head; mem[S + 74u] = re_blk; mem[S + 75u] = re_tot;
    for (var k = 0u; k < 8u; k++) { let p = S + 76u + 4u * k; let G = xg[k]; mem[p] = G.x; mem[p + 1u] = G.y; mem[p + 2u] = G.z; mem[p + 3u] = G.w; }
    jst[jb + AWS_SIGUE] = i;
    return;
  }
  if (vm_err != 0u) { jst[jb + J_ST] = vm_err; }
  sl_fin(g, 0u);
  jst[jb + AWS_SIGUE] = NONE;
}

// Un grupo por trabajo: NR y las sumas de los trozos hasta el exit (si lo hubo), en orden
var<workgroup> wsd: array<vec2<u32>, 256>;
var<workgroup> wtc: array<u32, 256>;
@compute @workgroup_size(256)
fn awk_red(@builtin(local_invocation_index) t: u32, @builtin(workgroup_id) wid: vec3<u32>) {
  let g = u.base + wid.y; let jb = g * JS;
  if (t == 0u) {
    var n = 0u; var ns = 0u;
    if (jst[jb + J_ST] < 250u) { n = jst[jb + J_NCH]; ns = job[job[g * JW + 2u] + 6u]; }
    w_n = n; w_base = ns;
  }
  let n = workgroupUniformLoad(&w_n);
  let ns = workgroupUniformLoad(&w_base);
  let q = atomicLoad(&ctl[66u + g * 4u]);
  let quit = select(NONE, NONE - q, q != 0u);
  if (t == 0u) {
    var nr = jst[jb + J_NLINES];
    if (quit != NONE) { nr = min(nr, quit + 1u); }
    jst[jb + 20u] = nr;
  }
  if (ns == 0u) { return; }
  let S = jst[jb + J_RUN]; let paso = 2u * ns + 1u;
  let per = (n + 255u) / 256u;
  let i0 = min(n, t * per); let i1 = min(n, i0 + per);
  var tc = 0u;
  for (var k = 0u; k < ns; k++) {
    var s = D_CERO;
    for (var c = i0; c < i1; c++) {
      if (lrange(g, c).x > quit) { break; }
      let a = S + c * paso;
      s = d_add(s, vec2<u32>(mem[a + 2u * k], mem[a + 2u * k + 1u]));
      if (k == 0u) { tc |= mem[a + 2u * ns]; }
    }
    wsd[t] = s;
    workgroupBarrier();
    if (t == 0u) {
      var r = D_CERO;
      for (var x = 0u; x < 256u; x++) { r = d_add(r, wsd[x]); }
      jst[jb + 22u + 2u * k] = r.x; jst[jb + 23u + 2u * k] = r.y;
    }
    workgroupBarrier();
  }
  wtc[t] = tc;
  workgroupBarrier();
  if (t == 0u) { var m = 0u; for (var x = 0u; x < 256u; x++) { m |= wtc[x]; } jst[jb + 21u] = m; }
}

// ---------------------------------------------------------------- awk: tablas (a[k] += v, c[k]++, !visto[k]++)
// Cada línea deja apuntes (tabla, clave, valor) en una lista de su trozo; awk_tab los mete en una tabla
// hash por trabajo (en `tab`, sin esperas: un hueco se coge con compare-exchange) y suma los valores en
// coma fija de 128 bits (64 de fracción), con sumas atómicas: exacto, salga en el orden que salga.
// !visto[k]++: una primera pasada de awk_l apunta en qué línea sale cada clave por primera vez
// (atomicMax de NONE - línea); en la segunda, esa línea es la primera.
// Hueco (TW palabras): apunte que lo cogió (palabra + 1), NONE - primera línea, suma (4 palabras).
// La tabla empieza pequeña (las claves suelen repetirse); si se llena más de 3/4, la GPU la rehace del
// tamaño de todos los apuntes. Delante, 4 palabras: ocupados, llena, rehacer, pequeña.
const TW = 6u;
var<private> tb_nuevo: bool;   // tab_buscar cogió un hueco
var<private> tb_max: u32 = NONE;   // huecos que mira como mucho (en la pequeña, pocos: si no, está llena)
var<private> aw_p1: bool;      // primera pasada de awk_l (!a[k]++, o las líneas del primer fichero)
var<private> aw_fase: bool;    // NR == FNR {…; next}: la primera pasada llena las tablas con el primer fichero
var<private> aw_fb: u32;       // líneas del primer fichero
var<private> aw_nset: u32;     // a[k] = v en esta línea
var<private> aw_jb: u32;
var<private> re_head: u32;
var<private> re_blk: u32;
var<private> re_tot: u32;
// Un apunte: w0 = clase (1 sumar, 2 primera línea) | tabla << 8; k la clave; v el valor (o la línea)
fn rec_put(w0: u32, k: vec2<u32>, v: vec2<u32>, orden: u32) {
  re_tot += 1u;
  if (aw_p1 && (w0 & 15u) == 1u && !aw_fase) { return; }   // la primera pasada solo cuenta las sumas (con fases, no)
  var n = 0u; var cap = 0u;
  if (re_blk != 0u) { n = mem[re_blk + 1u]; cap = mem[re_blk + 2u]; }
  if (n == cap) {
    let nc = select(min(cap * 2u, 1024u), 16u, cap == 0u);
    let b = alloc(3u + 6u * nc);
    if (b == NONE) { sl_ok = false; return; }
    mem[b] = 0u; mem[b + 1u] = 0u; mem[b + 2u] = nc;
    if (re_blk == 0u) { re_head = b; } else { mem[re_blk] = b; }
    re_blk = b; n = 0u;
  }
  let e = re_blk + 3u + 6u * n;
  mem[e] = w0; mem[e + 1u] = k.x; mem[e + 2u] = k.y; mem[e + 3u] = v.x; mem[e + 4u] = v.y; mem[e + 5u] = orden;
  mem[re_blk + 1u] = n + 1u;
}
fn tab_hash(arr: u32, k: vec2<u32>) -> u32 {
  var h = 2166136261u ^ (arr * 16777619u);
  for (var p = 0u; p < k.y; p++) { h = (h ^ rb(k.x + p)) * 16777619u; }
  return h ^ (h >> 15u);
}
fn tab_igual(r: u32, arr: u32, k: vec2<u32>) -> bool {   // r: el apunte del hueco (palabra + 1)
  let e = r - 1u;
  if ((mem[e] >> 8u) != arr || mem[e + 2u] != k.y) { return false; }
  let a = mem[e + 1u];
  for (var p = 0u; p < k.y; p++) { if (rb(a + p) != rb(k.x + p)) { return false; } }
  return true;
}
// El hueco (palabra en tab) de la clave; si no está y apunte != 0, lo coge para el apunte apunte. NONE: no está
// (o la tabla está llena)
fn tab_buscar(jb: u32, arr: u32, k: vec2<u32>, apunte: u32) -> u32 {
  let cap = jst[jb + J_P]; let base = jst[jb + J_AUX];
  if (cap == 0u) { return NONE; }
  var s = tab_hash(arr, k) % cap;
  for (var p = 0u; p < min(cap, tb_max); p++) {
    let i = base + s * TW;
    var r = atomicLoad(&tab[i]);
    if (r == 0u && apunte != 0u) {
      for (var q = 0u; q < 64u; q++) {
        let x = atomicCompareExchangeWeak(&tab[i], 0u, apunte);
        if (x.exchanged) { tb_nuevo = true; return i; }
        r = x.old_value;
        if (r != 0u) { break; }
      }
    }
    if (r == 0u) { return NONE; }
    if (tab_igual(r, arr, k)) { return i; }
    s += 1u;
    if (s == cap) { s = 0u; }
  }
  return NONE;
}
// Un double en coma fija: 128 bits en complemento a 2, 64 de fracción. false si no cabe exacto.
var<private> fx: array<u32, 4>;
fn d_a_fx(v: vec2<u32>) -> bool {
  fx[0] = 0u; fx[1] = 0u; fx[2] = 0u; fx[3] = 0u;
  let D = d_un(v);
  if (D.k == 0u) { return true; }
  if (D.k >= 2u) { return false; }
  let sh = D.e + 64;            // el valor es m · 2^sh en unidades de 2^-64
  if (sh >= 64 || sh <= -64) { return false; }
  var lo = vec2<u32>(0u, 0u); var hi = vec2<u32>(0u, 0u);
  if (sh >= 0) { let s = u32(sh); lo = u_shl(D.m, s); hi = u_shr(D.m, 64u - s); }
  else {
    let s = u32(-sh);
    lo = u_shr(D.m, s);
    if (any(u_shl(lo, s) != D.m)) { return false; }
  }
  var w = array<u32, 4>(lo.x, lo.y, hi.x, hi.y);
  if (D.s == 1u) {
    var c = 1u;
    for (var k = 0u; k < 4u; k++) { let x = ~w[k]; w[k] = x + c; c = select(0u, 1u, c == 1u && x == 0xffffffffu); }
  }
  fx = w;
  return true;
}
// tab[i..i+3] += fx (128 bits). Cada suma atómica que da la vuelta lleva 1 a la palabra siguiente: el
// total es exacto aunque los hilos se mezclen.
fn tab_sumar(i: u32) {
  var c = 0u;
  for (var k = 0u; k < 4u; k++) {
    let x = fx[k];
    var sale = 0u;
    if (x != 0u) { let o = atomicAdd(&tab[i + k], x); if (o + x < o) { sale += 1u; } }
    if (c != 0u) { let o = atomicAdd(&tab[i + k], c); if (o + c < o) { sale += 1u; } }
    c = sale;
  }
}
fn fx_a_d(w0: u32, w1: u32, w2: u32, w3: u32) -> vec2<u32> {
  var w = array<u32, 4>(w0, w1, w2, w3);
  let neg = (w3 >> 31u) != 0u;
  if (neg) {
    var c = 1u;
    for (var k = 0u; k < 4u; k++) { let x = ~w[k]; w[k] = x + c; c = select(0u, 1u, c == 1u && x == 0xffffffffu); }
  }
  let lo = vec2<u32>(w[0], w[1]); let hi = vec2<u32>(w[2], w[3]);
  let s = select(0u, 1u, neg);
  if (u_z(hi)) {
    if (u_z(lo)) { return D_CERO; }
    return d_pk(s, -64, lo);
  }
  let z = u_clz(hi);
  var m = u_shl(hi, z);
  if (z > 0u) { let t = u_shr(lo, 64u - z); m = vec2<u32>(m.x | t.x, m.y | t.y); }
  if (!u_z(u_shl(lo, z))) { m.x |= 1u; }
  return d_pk(s, -i32(z), m);
}

// Un hilo por trabajo: la tabla, con sitio para todos los apuntes que contó awk_l (y un poco más)
@compute @workgroup_size(64)
fn awk_talloc(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  if (jst[jb + J_ST] >= 250u) { return; }
  let A = job[g * JW + 2u];
  if (job[A + 17u] == 0u) { return; }
  let nrec = atomicLoad(&ctl[67u + g * 4u]);
  let todo = nrec + nrec / 4u + 64u;
  let cap = min(todo, nrec / 8u + 1024u);
  tab_nueva(g, cap, select(0u, 1u, cap < todo), 0u);
}
fn tab_nueva(g: u32, cap: u32, pequena: u32, rehacer: u32) {
  let jb = g * JS;
  let w = cap * TW + 4u;
  let o = atomicAdd(&ctl[3], w);
  if (o + w > TABW || o + w < o) { atomicOr(&ctl[1], 1u); falla(jb); return; }
  atomicStore(&tab[o], 0u); atomicStore(&tab[o + 1u], 0u); atomicStore(&tab[o + 2u], rehacer); atomicStore(&tab[o + 3u], pequena);
  jst[jb + J_P] = cap; jst[jb + J_AUX] = o + 4u;
}
// Un hilo por trabajo: si la tabla pequeña se llenó, otra con sitio para todo (y awk_tab, otra vez)
@compute @workgroup_size(64)
fn awk_tcrece(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  if (jst[jb + J_ST] >= 250u) { return; }
  let A = job[g * JW + 2u];
  if (job[A + 17u] == 0u || jst[jb + J_P] == 0u) { return; }
  let b = jst[jb + J_AUX];
  atomicStore(&tab[b - 2u], 0u);
  if (atomicLoad(&tab[b - 3u]) == 0u) { return; }
  let nrec = atomicLoad(&ctl[67u + g * 4u]);
  tab_nueva(g, nrec + nrec / 4u + 64u, 0u, 1u);
}
// Un hilo por trozo: la tabla a cero (cada uno, su parte)
@compute @workgroup_size(64)
fn awk_tcero(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  let nch = jst[jb + J_NCH];
  if (c >= nch || jst[jb + J_ST] >= 250u) { return; }
  let total = jst[jb + J_P] * TW; let base = jst[jb + J_AUX];
  if (total == 0u || (u.a == 1u && atomicLoad(&tab[base - 2u]) == 0u)) { return; }   // u.a = 1: solo las rehechas
  for (var i = c; i < total; i += nch) { atomicStore(&tab[base + i], 0u); }   // hilos vecinos, palabras vecinas
}
// Un hilo por trozo: sus apuntes, a la tabla (los de las líneas de después de un exit, no)
@compute @workgroup_size(64)
fn awk_tab(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  let A = job[g * JW + 2u];
  if (job[A + 17u] == 0u || jst[jb + J_P] == 0u) { return; }
  let base = jst[jb + J_AUX];
  if (u.a == 1u && atomicLoad(&tab[base - 2u]) == 0u) { return; }   // u.a = 1: solo las rehechas
  let pequena = atomicLoad(&tab[base - 1u]) != 0u;
  if (pequena) { tb_max = 32u; }
  let fase = job[A + 24u] != NONE;
  let tope = jst[jb + J_P] / 4u * 3u;
  let q = atomicLoad(&ctl[66u + g * 4u]);
  let quit = select(NONE, NONE - q, q != 0u);
  if (lrange(g, c).x > quit) { return; }
  var b = mem[jst[jb + J_NRUN] + c];
  loop {
    if (b == 0u) { break; }
    let n = mem[b + 1u];
    for (var k = 0u; k < n; k++) {
      let e = b + 3u + 6u * k;
      let w0 = mem[e];
      if (pequena && (k & 31u) == 0u && atomicLoad(&tab[base - 3u]) != 0u) { return; }   // llena: se rehará (mirarlo siempre atasca)
      tb_nuevo = false;
      let i = tab_buscar(jb, w0 >> 8u, vec2<u32>(mem[e + 1u], mem[e + 2u]), e + 1u);
      if (pequena && (i == NONE || (tb_nuevo && atomicAdd(&tab[base - 4u], 1u) >= tope))) { atomicStore(&tab[base - 3u], 1u); return; }
      if (i == NONE) { jst[jb + J_ST] = 244u; return; }
      let cl = w0 & 15u;
      if (cl == 2u) { atomicMax(&tab[i + 1u], NONE - mem[e + 3u]); }
      else if (cl == 3u) { atomicMax(&tab[i + 1u], mem[e + 5u]); }   // a[k] = v: gana el último (awk_tset)
      else if (cl == 1u) {
        if (!d_a_fx(vec2<u32>(mem[e + 3u], mem[e + 4u]))) { jst[jb + J_ST] = 245u; return; }
        tab_sumar(i + 2u);
        if (fase) { atomicStore(&tab[i + 1u], 1u); }   // tocada (si no, a[k] es "")
      }
    }
    b = mem[b];
  }
}
// Un hilo por trozo: a[k] = v del primer fichero, el valor del último (el que dejó su orden en el hueco)
@compute @workgroup_size(64)
fn awk_tset(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  if (c >= jst[jb + J_NCH] || jst[jb + J_ST] >= 250u) { return; }
  let A = job[g * JW + 2u];
  if (job[A + 24u] == NONE || jst[jb + J_P] == 0u) { return; }
  var b = mem[jst[jb + J_NRUN] + c];
  loop {
    if (b == 0u) { break; }
    let n = mem[b + 1u];
    for (var k = 0u; k < n; k++) {
      let e = b + 3u + 6u * k;
      let w0 = mem[e];
      if ((w0 & 15u) != 3u) { continue; }
      let i = tab_buscar(jb, w0 >> 8u, vec2<u32>(mem[e + 1u], mem[e + 2u]), 0u);
      if (i == NONE || atomicLoad(&tab[i + 1u]) != mem[e + 5u]) { continue; }
      atomicStore(&tab[i + 2u], ((w0 >> 4u) & 15u) + 1u); atomicStore(&tab[i + 3u], mem[e + 3u]); atomicStore(&tab[i + 4u], mem[e + 4u]);
    }
    b = mem[b];
  }
}
// Un grupo por trabajo: la tabla, a su salida (por clave: tabla, longitud, el double, la clave)
@compute @workgroup_size(256)
fn awk_tfin(@builtin(local_invocation_index) t: u32, @builtin(workgroup_id) wid: vec3<u32>) {
  let g = u.base + wid.y; let jb = g * JS;
  if (t == 0u) {
    var n = 0u;
    if (jst[jb + J_ST] < 250u && job[g * JW + 5u] != NONE) { n = jst[jb + J_P]; }
    w_n = n;
  }
  let cap = workgroupUniformLoad(&w_n);
  if (cap == 0u) { return; }
  let base = jst[jb + J_AUX];
  let per = (cap + 255u) / 256u;
  let i0 = min(cap, t * per); let i1 = min(cap, i0 + per);
  var by = 0u;
  for (var s = i0; s < i1; s++) {
    let r = atomicLoad(&tab[base + s * TW]);
    if (r != 0u) { by += 16u + ((mem[r + 1u] + 3u) & ~3u); }
  }
  wtc[t] = by;
  workgroupBarrier();
  if (t == 0u) {
    var acc = 0u;
    for (var x = 0u; x < 256u; x++) { let v = wtc[x]; wtc[x] = acc; acc += v; }
    let o = job[g * JW + 5u];
    out_set_d(g, o, acc);
    w_base = select(dsc[o * 4u], NONE, jst[jb + J_ST] == 253u || acc == 0u);
  }
  let ob = workgroupUniformLoad(&w_base);
  if (ob == NONE) { return; }
  var p = (ob + wtc[t]) / 4u;
  for (var s = i0; s < i1; s++) {
    let i = base + s * TW;
    let r = atomicLoad(&tab[i]);
    if (r == 0u) { continue; }
    let e = r - 1u;
    let ka = mem[e + 1u]; let kl = mem[e + 2u];
    let d = fx_a_d(atomicLoad(&tab[i + 2u]), atomicLoad(&tab[i + 3u]), atomicLoad(&tab[i + 4u]), atomicLoad(&tab[i + 5u]));
    mem[p] = mem[e] >> 8u; mem[p + 1u] = kl; mem[p + 2u] = d.x; mem[p + 3u] = d.y;
    p += 4u;
    let nw = (kl + 3u) / 4u;
    for (var q = 0u; q < nw; q++) {
      var wd = 0u;
      for (var j = 0u; j < 4u; j++) { let bi = q * 4u + j; if (bi < kl) { wd |= rb(ka + bi) << (8u * j); } }
      mem[p + q] = wd;
    }
    p += nw;
  }
}

// ---------------------------------------------------------------- awk: END {for (k in a) …} en la GPU
// Un hilo por trozo de la tabla: por cada clave, el cuerpo del bucle (k: KEY, a[k]: VAL) con la misma
// máquina que las reglas. Su salida va a las listas nch + c, que se cosen detrás de las de las reglas.
var<private> fk: vec2<u32>;
var<private> fv: vec2<u32>;
@compute @workgroup_size(64)
fn awk_fin(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS; let c = id.x;
  let nch = jst[jb + J_NCH];
  if (c >= nch || jst[jb + J_ST] != 0u) { return; }
  let A = job[g * JW + 2u];
  let pc = job[A + 20u];
  if (pc == NONE || job[A + 17u] == 0u) { return; }
  let cap = jst[jb + J_P]; let base = jst[jb + J_AUX];
  let arr = job[A + 21u];
  aw_init(g);
  sl_init(2u * (cap / nch) + 4u);
  rec_a = 0u; rec_n = 0u; nf_c = 0u; aw_i = 0u;
  for (var s = c; s < cap; s += nch) {   // hilos vecinos, huecos vecinos
    let i = base + s * TW;
    let r = atomicLoad(&tab[i]);
    if (r == 0u) { continue; }
    let e = r - 1u;
    if ((mem[e] >> 8u) != arr) { continue; }
    fk = vec2<u32>(mem[e + 1u], mem[e + 2u]);
    fv = fx_a_d(atomicLoad(&tab[i + 2u]), atomicLoad(&tab[i + 3u]), atomicLoad(&tab[i + 4u]), atomicLoad(&tab[i + 5u]));
    if (vm(pc) == VM_ERR) { break; }
  }
  if (vm_err != 0u) { jst[jb + J_ST] = vm_err; }
  if (!sl_ok) { jst[jb + J_ST] = 255u; return; }
  mem[jst[jb + J_LIST] + nch + c] = sl_head;
  mem[jst[jb + J_SEGC] + nch + c] = sl_tot;
}

// ---------------------------------------------------------------- base64 en paralelo
// Antes, un hilo por fichero, en serie (2048 × 20 KB: ~300 ms). Ahora un hilo por cada
// 4 bytes de la salida: cada uno sabe de qué grupo de 3 bytes de la entrada sale cada carácter, y dónde
// van los saltos de línea (cada `col` caracteres, y uno al final; con -w 0, ninguno). Escribe una palabra
// entera: no hay carreras entre hilos.
fn b64e_car(v: u32) -> u32 {
  if (v < 26u) { return 65u + v; }
  if (v < 52u) { return 71u + v; }
  if (v < 62u) { return v - 4u; }
  if (v == 62u) { return 43u; }
  return 47u;
}
@compute @workgroup_size(64)
fn b64e_prep(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u.n) { return; }
  let g = u.base + id.x; let jb = g * JS;
  let d = job[g * JW];
  var len = 0u; var off = 0u;
  if (d != NONE) { off = dsc[d * 4u]; len = dsc[d * 4u + 1u]; }
  let col = job[g * JW + 3u];
  let car = (len + 2u) / 3u * 4u;
  var tot = car;
  if (col > 0u) { tot += (car + col - 1u) / col; }
  jst[jb + J_LEN] = len; jst[jb + J_OFF] = off;
  out_set(g, tot);
  atomicMax(&ctl[7], (tot + 3u) / 4u);
}
@compute @workgroup_size(64)
fn b64e(@builtin(global_invocation_id) id: vec3<u32>) {
  let g = u.base + id.y; let jb = g * JS;
  let st = jst[jb + J_ST];
  if (st != 0u && st != 254u) { return; }
  let o = job[g * JW + 1u];
  let tot = dsc[o * 4u + 1u];
  let w = id.x;
  if (w * 4u >= tot) { return; }
  let off = jst[jb + J_OFF]; let len = jst[jb + J_LEN];
  let col = job[g * JW + 3u];
  let car = (len + 2u) / 3u * 4u;
  var palabra = 0u;
  for (var k = 0u; k < 4u; k++) {
    let p = w * 4u + k;
    if (p >= tot) { break; }
    var c = p;
    var nl = false;
    if (col > 0u) {
      let lin = p / (col + 1u); let dentro = p - lin * (col + 1u);
      c = lin * col + dentro;
      nl = dentro == col || c >= car;
    }
    var b = 10u;
    if (!nl) {
      let i = (c / 4u) * 3u; let q = c % 4u;
      let quedan = len - i;
      let b0 = rb(off + i);
      var b1 = 0u; var b2 = 0u;
      if (quedan > 1u) { b1 = rb(off + i + 1u); }
      if (quedan > 2u) { b2 = rb(off + i + 2u); }
      let v = (((b0 << 16u) | (b1 << 8u) | b2) >> (18u - 6u * q)) & 63u;
      if ((quedan == 1u && q >= 2u) || (quedan == 2u && q == 3u)) { b = 61u; } else { b = b64e_car(v); }
    }
    palabra |= b << (k * 8u);
  }
  mem[(dsc[o * 4u] >> 2u) + w] = palabra;
}
