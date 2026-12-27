// nativo: la interfaz que usa resumen.wgsl, sobre la memoria de nativo.
//
// resumen.wgsl lee los datos por su dirección y recibe los argumentos en los registros a0..a6. Este fichero da
// esa interfaz (flujo, rd8/rd32/wr8/wr32, ent/sal, arg/argn/xset, pagina) sobre la memoria plana de nativo: una
// «dirección» es un byte de `ram` (el búfer `mem` de nativo). motor.js monta este módulo con nat-base.wgsl,
// resumen.wgsl y nat.wgsl (cabeceras, bucles, formatos), y lo compila aparte.

override SCR0: u32 = 0u;   // memoria de trabajo: de la palabra SCR0
override SCR1: u32 = 0u;   // a la SCR1
override AR0: u32 = 0u;    // tuberías: del byte AR0
override AR1: u32 = 0u;    // al AR1
override TABW: u32 = 0u;
const JW: u32 = 16u;
const JS: u32 = 40u;
const NONE: u32 = 0xffffffffu;
const J_LEN = 0u;
const J_ST = 10u;
const J_AUX = 14u;

struct U { base: u32, n: u32, a: u32, b: u32, c: u32, d: u32, e: u32, f: u32 }
@group(0) @binding(0) var<storage, read_write> ram: array<u32>;
@group(0) @binding(1) var<storage, read> job: array<u32>;
@group(0) @binding(2) var<storage, read_write> jst: array<u32>;
@group(0) @binding(3) var<storage, read_write> ctl: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> dsc: array<u32>;
@group(0) @binding(5) var<uniform> u: U;

// ---------------------------------------------------------------- la interfaz
const BAD: u32 = 0xffffffffu;
const EINVAL: u32 = 0xffffffeau;   // -22
const EFAULT: u32 = 0xfffffff2u;   // -14
const ENOSYS: u32 = 0xffffffdau;   // -38
const NAT_MAX: u32 = 0x10000000u;  // aquí no hay páginas que traducir: sin tope práctico

var<private> FALLO: bool;
var<private> REG: array<vec2<u32>, 8>;   // a0..a7
var<private> fb: array<vec2<u32>, 8>;    // flujos: el byte de `ram` donde empiezan

fn add64(a: vec2<u32>, b: vec2<u32>) -> vec2<u32> {
  let lo = a.x + b.x;
  return vec2<u32>(lo, a.y + b.y + select(0u, 1u, lo < a.x));
}
fn xget(r: u32) -> vec2<u32> { if (r >= 10u && r < 18u) { return REG[r - 10u]; } return vec2<u32>(0u, 0u); }
fn xset(r: u32, v: vec2<u32>) { if (r >= 10u && r < 18u) { REG[r - 10u] = v; } }
fn arg(i: u32) -> vec2<u32> { return REG[i]; }
fn argu(i: u32) -> u32 { return REG[i].x; }
fn argn(i: u32) -> u32 { return select(BAD, REG[i].x, REG[i].y == 0u); }
fn a_set(i: u32, v: u32) { REG[i] = vec2<u32>(v, 0u); }
// Los puntos de entrada nat_* de resumen.wgsl: aquí no hacen nada
fn nat_empieza(gid: u32, fam: u32) -> bool { return false; }
fn nat_fn() -> u32 { return 0u; }
fn nat_empieza_f(gid: u32, f: u32) -> bool { return false; }
fn nat_acaba(res: u32) { }
// Memoria plana: la página vpn empieza en la palabra vpn · 1024
fn pagina(vpn: u32, w: bool) -> u32 { return vpn << 10u; }
fn flujo(s: u32, va: vec2<u32>, len: u32, w: bool) { fb[s] = va; }
fn flujos_listos() -> bool { return !FALLO; }
fn idx(s: u32, off: u32) -> u32 {
  let i = (fb[s].x + off) >> 2u;
  if (i >= arrayLength(&ram)) { FALLO = true; return BAD; }
  return i;
}
fn rd8(s: u32, off: u32) -> u32 {
  let i = idx(s, off);
  if (i == BAD) { return 0u; }
  return (ram[i] >> (((fb[s].x + off) & 3u) * 8u)) & 0xffu;
}
fn rd32(s: u32, off: u32) -> u32 {
  let sh = (fb[s].x + off) & 3u;
  let i = idx(s, off);
  if (i == BAD) { return 0u; }
  if (sh == 0u) { return ram[i]; }
  let j = idx(s, off + 3u);
  if (j == BAD) { return 0u; }
  return (ram[i] >> (sh * 8u)) | (ram[j] << (32u - sh * 8u));
}
fn rd64(s: u32, off: u32) -> vec2<u32> { return vec2<u32>(rd32(s, off), rd32(s, off + 4u)); }
fn wr8(s: u32, off: u32, v: u32) {
  let i = idx(s, off);
  if (i == BAD) { return; }
  let sh = ((fb[s].x + off) & 3u) * 8u;
  ram[i] = (ram[i] & ~(0xffu << sh)) | ((v & 0xffu) << sh);
}
fn wr32(s: u32, off: u32, v: u32) {
  if (((fb[s].x + off) & 3u) != 0u) {
    wr8(s, off, v); wr8(s, off + 1u, v >> 8u); wr8(s, off + 2u, v >> 16u); wr8(s, off + 3u, v >> 24u);
    return;
  }
  let i = idx(s, off);
  if (i != BAD) { ram[i] = v; }
}
fn wr64(s: u32, off: u32, v: vec2<u32>) { wr32(s, off, v.x); wr32(s, off + 4u, v.y); }
fn bswap(x: u32) -> u32 {
  return (x >> 24u) | ((x >> 8u) & 0xff00u) | ((x << 8u) & 0xff0000u) | (x << 24u);
}
var<private> IK: u32;
var<private> IW: u32;
var<private> OP: u32;
var<private> OCAP: u32;
var<private> OW: u32;
var<private> IN: u32;
fn es_empieza(entrada: vec2<u32>, n: u32, salida: vec2<u32>, cap: u32) {
  flujo(1u, entrada, n, false); flujo(2u, salida, cap, true);
  IK = BAD; OP = 0u; OCAP = cap; OW = 0u; IN = n;
}
fn ent(off: u32) -> u32 {
  if (off >= IN) { return 0u; }
  let a = fb[1].x + off;
  let k = a >> 2u;
  if (k != IK) {
    let i = idx(1u, off);
    if (i == BAD) { return 0u; }
    IW = ram[i]; IK = k;
  }
  return (IW >> ((a & 3u) * 8u)) & 0xffu;
}
fn sal(b: u32) {
  let a = fb[2].x + OP;
  let sh = (a & 3u) * 8u;
  if (sh == 0u) { OW = 0u; }
  OW |= (b & 0xffu) << sh;
  OP++;
  if (sh == 24u) {
    if (OP >= 4u) { wr32(2u, OP - 4u, OW); }
    else { for (var j = 0u; j < OP; j++) { wr8(2u, j, OW >> ((4u - OP + j) * 8u)); } }
  }
}
fn sal_fin() {
  let n = (fb[2].x + OP) & 3u;
  let k = min(n, OP);
  for (var j = 0u; j < k; j++) { wr8(2u, OP - k + j, OW >> ((n - k + j) * 8u)); }
}

// ---------------------------------------------------------------- lo de nativo.wgsl que hace falta
fn alloc(w: u32) -> u32 {
  let o = atomicAdd(&ctl[0], w);
  if (o + w > SCR1 - SCR0 || o + w < o) { atomicOr(&ctl[1], 1u); return NONE; }
  return SCR0 + o;
}
fn falla(jb: u32) { jst[jb + J_ST] = 255u; }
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
// Lo escrito de verdad, si es menos de lo pedido a out_set
fn out_menos(g: u32, n: u32) { let o = job[g * JW + 1u]; dsc[o * 4u + 1u] = min(n, dsc[o * 4u + 1u]); }
fn rb(a: u32) -> u32 { return (ram[a >> 2u] >> ((a & 3u) << 3u)) & 0xffu; }
fn rw(a: u32) -> u32 {
  let i = a >> 2u;
  let sh = (a & 3u) << 3u;
  if (sh == 0u) { return ram[i]; }
  return (ram[i] >> sh) | (ram[i + 1u] << (32u - sh));
}
var<private> wb_a: u32;
var<private> wb_n: u32;
var<private> wb_w: u32;
fn wb_start(byte: u32) { wb_a = byte >> 2u; wb_n = 0u; wb_w = 0u; }
fn wb_put(b: u32) {
  wb_w |= (b & 0xffu) << ((wb_n & 3u) << 3u);
  wb_n += 1u;
  if ((wb_n & 3u) == 0u) { ram[wb_a + (wb_n >> 2u) - 1u] = wb_w; wb_w = 0u; }
}
fn wb_end() -> u32 { if ((wb_n & 3u) != 0u) { ram[wb_a + (wb_n >> 2u)] = wb_w; } return wb_n; }
fn digitos(v: u32) -> u32 { var n = 1u; var x = v; loop { if (x < 10u) { break; } x /= 10u; n += 1u; } return n; }
fn wb_num(v: u32) {
  let nd = digitos(v);
  var div = 1u;
  for (var k = 1u; k < nd; k++) { div *= 10u; }
  loop { wb_put(48u + (v / div) % 10u); if (div == 1u) { break; } div /= 10u; }
}
fn wb_texto(A: u32) {   // texto en `job`: longitud y bytes
  let n = job[A];
  for (var k = 0u; k < n; k++) { wb_put((job[A + 1u + (k >> 2u)] >> ((k & 3u) << 3u)) & 0xffu); }
}
fn hex2(b: u32) {
  let h = b >> 4u; let l = b & 15u;
  wb_put(select(87u, 48u, h < 10u) + h);
  wb_put(select(87u, 48u, l < 10u) + l);
}
