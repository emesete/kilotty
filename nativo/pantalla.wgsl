// La pantalla de cada sesión, en la GPU (pantalla.js): una rejilla de COLS columnas en un anillo de FILAS
// filas, como una terminal (xterm): cursor, salto de línea automático, \r, \b, tabuladores, colores ANSI,
// borrar y mover el cursor. Un hilo por sesión escribe, en orden, lo que le tocó en la ronda.
//
// Celda (u32): el carácter (21 bits) | color de la letra << 21 (5 bits) | del fondo << 26 (5 bits) | negrita << 31.
//   colores: 0 = el de siempre, 1..16 = la paleta 0..15, 17 = el de la letra (para el inverso), 18 = el del fondo.
// Estado (8 u32 por sesión): fila del cursor (absoluta), columna, primera fila de la ventana (absoluta),
//   atributos, banderas (1: salto pendiente, 2: inverso), la fila más alta ya limpia, cambios, dónde acabó el
//   último prompt (fila << 11 | columna << 1 | salto pendiente): ahí empieza la línea que se escribe.
// Entradas (4 u32): sesión, tipo, desde, cuántos. Tipos: 0 bytes de la memoria de nativo (una salida),
//   1 bytes del anfitrión (txt), 2 el prompt (txt; el byte 1 es el número de la sesión), 3 limpiar todo,
//   4 la línea que se está escribiendo (txt; el byte 1 es el cursor): sustituye a lo que haya tras el prompt.
//
// TerminalJS (pantalla.js) hace lo mismo en JavaScript: las pruebas comparan las dos.

override COLS: u32 = 80u;
override FILAS: u32 = 100u;
override VIS: u32 = 24u;
const TOPE: u32 = 65536u;     // de una salida larga, solo el final: lo que cabe en la pantalla
const CORTE_MIN: u32 = 8192u;  // por debajo, se escribe entera

@group(0) @binding(0) var<storage, read> mem: array<u32>;
@group(0) @binding(1) var<storage, read_write> celdas: array<u32>;
@group(0) @binding(2) var<storage, read_write> est: array<u32>;
@group(0) @binding(3) var<storage, read> cola: array<u32>;
@group(0) @binding(4) var<storage, read> act: array<u32>;
@group(0) @binding(5) var<storage, read> txt: array<u32>;
@group(0) @binding(6) var<uniform> U: vec4u;   // x: sesiones con algo que escribir

var<private> S: u32;
var<private> fila: u32;
var<private> col: u32;
var<private> base: u32;
var<private> attr: u32;
var<private> flags: u32;
var<private> alto: u32;
var<private> marca: u32;     // dónde acabó el prompt
var<private> cur: vec3u;     // el cursor de la línea que se escribe: fila, columna, si se ha visto
var<private> esc: u32;       // 0 normal, 1 tras ESC, 2 CSI, 3 OSC, 4 un carácter más
var<private> np: u32;
var<private> P: array<u32, 8>;
var<private> privado: u32;
var<private> need: u32;      // UTF-8: bytes que faltan
var<private> acc: u32;
var<private> fuente: u32;    // 0 mem, 1 txt
var<private> off: u32;

fn celda(f: u32, c: u32) -> u32 { return (S * FILAS + f % FILAS) * COLS + c; }

fn limpiarFila(f: u32) {
  let o = celda(f, 0u);
  for (var c = 0u; c < COLS; c++) { celdas[o + c] = 0u; }
}

// que las filas hasta f estén limpias (las nuevas, al bajar)
fn llegar(f: u32) {
  if (f <= alto) { return; }
  if (f > alto + FILAS) { alto = f - FILAS; }
  while (alto < f) { alto++; limpiarFila(alto); }
}

fn bajar() {
  fila++;
  llegar(fila);
  if (fila >= base + VIS) { base = fila + 1u - VIS; }
}

fn atributos() -> u32 {
  if ((flags & 2u) == 0u) { return attr; }
  var fg = (attr >> 21u) & 31u;
  var bg = (attr >> 26u) & 31u;
  if (fg == 0u) { fg = 17u; }
  if (bg == 0u) { bg = 18u; }
  return (attr & 0x80000000u) | (bg << 21u) | (fg << 26u);
}

fn poner(cp: u32) {
  if ((flags & 1u) != 0u) { col = 0u; bajar(); flags &= ~1u; }
  celdas[celda(fila, col)] = cp | atributos();
  if (col + 1u >= COLS) { flags |= 1u; } else { col++; }
}

fn borrar(f: u32, c0: u32, c1: u32) {   // [c0, c1) de la fila f
  if (f > alto) { return; }
  let o = celda(f, 0u);
  for (var c = c0; c < c1; c++) { celdas[o + c] = 0u; }
}

fn param(k: u32, def: u32) -> u32 {
  if (k > np || P[k] == 0u) { return def; }
  return P[k];
}

fn sgr() {
  var k = 0u;
  loop {
    if (k > np) { break; }
    let v = P[k];
    if (v == 0u) { attr = 0u; flags &= ~2u; }
    else if (v == 1u) { attr |= 0x80000000u; }
    else if (v == 22u) { attr &= 0x7fffffffu; }
    else if (v == 7u) { flags |= 2u; }
    else if (v == 27u) { flags &= ~2u; }
    else if (v >= 30u && v <= 37u) { attr = (attr & ~(31u << 21u)) | ((v - 29u) << 21u); }
    else if (v == 39u) { attr &= ~(31u << 21u); }
    else if (v >= 40u && v <= 47u) { attr = (attr & ~(31u << 26u)) | ((v - 39u) << 26u); }
    else if (v == 49u) { attr &= ~(31u << 26u); }
    else if (v >= 90u && v <= 97u) { attr = (attr & ~(31u << 21u)) | ((v - 81u) << 21u); }
    else if (v >= 100u && v <= 107u) { attr = (attr & ~(31u << 26u)) | ((v - 91u) << 26u); }
    else if (v == 38u || v == 48u) {
      // 38;5;n y 48;5;n: los 16 primeros, tal cual; los demás, sin color. 38;2;r;g;b: sin color.
      let sh = select(26u, 21u, v == 38u);
      if (k + 2u <= np && P[k + 1u] == 5u) {
        let c = P[k + 2u];
        attr &= ~(31u << sh);
        if (c < 16u) { attr |= (c + 1u) << sh; }
        k += 2u;
      } else if (k + 1u <= np && P[k + 1u] == 2u) { k += 4u; }
    }
    k++;
  }
}

fn csi(f: u32) {
  if (privado != 0u) { return; }
  switch (f) {
    case 0x6du: { sgr(); }   // m
    case 0x4bu: {            // K
      let mo = P[0];
      flags &= ~1u;
      if (mo == 0u) { borrar(fila, col, COLS); } else if (mo == 1u) { borrar(fila, 0u, col + 1u); } else { borrar(fila, 0u, COLS); }
    }
    case 0x4au: {            // J
      let mo = P[0];
      let fin = min(alto, base + VIS - 1u);
      if (mo == 0u) {
        borrar(fila, col, COLS);
        for (var r = fila + 1u; r <= fin; r++) { borrar(r, 0u, COLS); }
      } else if (mo == 1u) {
        for (var r = base; r < fila; r++) { borrar(r, 0u, COLS); }
        borrar(fila, 0u, col + 1u);
      } else if (mo == 2u) {
        for (var r = base; r <= fin; r++) { borrar(r, 0u, COLS); }
      }
    }
    case 0x48u, 0x66u: {     // H f
      fila = base + min(param(0u, 1u), VIS) - 1u; llegar(fila);
      col = min(param(1u, 1u), COLS) - 1u; flags &= ~1u;
    }
    case 0x41u: { let n = param(0u, 1u); fila = select(fila - n, base, fila < base + n); flags &= ~1u; }   // A
    case 0x42u: { fila = min(fila + param(0u, 1u), base + VIS - 1u); llegar(fila); flags &= ~1u; }         // B
    case 0x43u: { col = min(col + param(0u, 1u), COLS - 1u); flags &= ~1u; }                               // C
    case 0x44u: { let n = param(0u, 1u); col = select(col - n, 0u, col < n); flags &= ~1u; }               // D
    case 0x47u: { col = min(param(0u, 1u), COLS) - 1u; flags &= ~1u; }                                     // G
    case 0x64u: { fila = base + min(param(0u, 1u), VIS) - 1u; llegar(fila); flags &= ~1u; }               // d
    default: {}
  }
}

fn escapar(b: u32) {
  if (esc == 1u) {
    if (b == 0x5bu) { esc = 2u; np = 0u; privado = 0u; for (var k = 0u; k < 8u; k++) { P[k] = 0u; } }
    else if (b == 0x5du) { esc = 3u; }
    else if (b == 0x28u || b == 0x29u || b == 0x23u) { esc = 4u; }
    else { esc = 0u; }
    return;
  }
  if (esc == 2u) {
    if (b >= 0x30u && b <= 0x39u) { P[np] = min(P[np] * 10u + b - 0x30u, 65535u); }
    else if (b == 0x3bu) { if (np < 7u) { np++; } }
    else if (b == 0x3fu || b == 0x3eu || b == 0x3du || b == 0x3cu) { privado = 1u; }
    else if (b >= 0x40u && b <= 0x7eu) { csi(b); esc = 0u; }
    else if (b < 0x20u || b > 0x7eu) { esc = 0u; }
    return;
  }
  if (esc == 3u) {
    if (b == 7u) { esc = 0u; } else if (b == 0x1bu) { esc = 1u; }
    return;
  }
  esc = 0u;   // 4: el carácter de ESC ( B y similares
}

fn control(b: u32) {
  if (b == 10u) { col = 0u; flags &= ~1u; bajar(); }
  else if (b == 13u) { col = 0u; flags &= ~1u; }
  else if (b == 8u) { flags &= ~1u; if (col > 0u) { col--; } }
  else if (b == 9u) { flags &= ~1u; col = min(COLS - 1u, (col / 8u + 1u) * 8u); }
  else if (b == 0x1bu) { esc = 1u; }
  // las marcas de un byte de grep con colores (grepo_l en nativo.wgsl): como \e[m, \e[1;31m, \e[32m, \e[35m y \e[36m
  else if (b == 0x0fu) { attr = 0u; }
  else if (b == 0x0eu) { attr = 0x80000000u | (2u << 21u); }
  else if (b == 0x11u) { attr = 3u << 21u; }
  else if (b == 0x12u) { attr = 6u << 21u; }
  else if (b == 0x13u) { attr = 7u << 21u; }
}

fn cifras(x: u32) {
  var d = 1u;
  while (d <= x / 10u) { d *= 10u; }
  var v = x;
  loop { poner(0x30u + v / d); v %= d; if (d == 1u) { break; } d /= 10u; }
}

// La línea que se escribe (tipo 4): se vuelve a donde acabó el prompt y se borra lo de detrás
fn alPrompt() {
  let f = fila - ((fila - (marca >> 11u)) & 0x1fffffu);
  let c = (marca >> 1u) & 1023u;
  if (alto - f < FILAS) { borrar(f, c + (marca & 1u), COLS); }
  for (var r = max(f + 1u, select(0u, alto - FILAS + 1u, alto >= FILAS)); r <= alto; r++) { limpiarFila(r); }
  fila = f; col = c; flags = (flags & ~1u) | (marca & 1u);
}

fn byte(b: u32, tipo: u32) {
  if (esc != 0u) { escapar(b); return; }
  if (need > 0u) {
    if ((b & 0xc0u) == 0x80u) {
      acc = (acc << 6u) | (b & 0x3fu); need--;
      if (need == 0u) { poner(select(acc, 0xfffdu, acc > 0x10ffffu || (acc >= 0xd800u && acc < 0xe000u))); }
      return;
    }
    need = 0u; poner(0xfffdu);
  }
  if (b < 0x20u || b == 0x7fu) {
    if (tipo == 2u && b == 1u) { cifras(S); }
    else if (tipo == 4u && b == 1u) {
      if ((flags & 1u) != 0u) { col = 0u; bajar(); flags &= ~1u; }
      cur = vec3u(fila, col, 1u);
    } else { control(b); }
  }
  else if (b < 0x80u) { poner(b); }
  else if (b >= 0xc2u && b < 0xe0u) { acc = b & 0x1fu; need = 1u; }
  else if (b >= 0xe0u && b < 0xf0u) { acc = b & 0x0fu; need = 2u; }
  else if (b >= 0xf0u && b < 0xf5u) { acc = b & 0x07u; need = 3u; }
  else { poner(0xfffdu); }
}

fn leerB(i: u32) -> u32 {
  let x = off + i;
  var w: u32;
  if (fuente == 0u) { w = mem[x >> 2u]; } else { w = txt[x >> 2u]; }
  return (w >> ((x & 3u) * 8u)) & 0xffu;
}

// De una salida larga, desde la fila FILAS+1 contando por el final (y como mucho TOPE bytes)
fn corte(len: u32) -> u32 {
  if (len <= CORTE_MIN) { return 0u; }
  let lim = select(0u, len - TOPE, len > TOPE);
  var nl = 0u;
  var i = len;
  while (i > lim) {
    i--;
    if (leerB(i) == 10u) { nl++; if (nl == FILAS + 1u) { return i + 1u; } }
  }
  return lim;
}

fn limpiarTodo() {
  for (var r = 0u; r < FILAS; r++) { limpiarFila(r); }
  fila = 0u; col = 0u; base = 0u; alto = 0u; flags = 0u; attr = 0u;
}

@compute @workgroup_size(64)
fn escribir(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  if (k >= U.x) { return; }
  S = act[4u * k];
  let e0 = act[4u * k + 1u];
  let ne = act[4u * k + 2u];
  let so = S * 8u;
  fila = est[so]; col = est[so + 1u]; base = est[so + 2u]; attr = est[so + 3u]; flags = est[so + 4u]; alto = est[so + 5u]; marca = est[so + 7u];
  for (var e = e0; e < e0 + ne; e++) {
    let tipo = cola[4u * e + 1u];
    let len = cola[4u * e + 3u];
    off = cola[4u * e + 2u];
    esc = 0u; need = 0u;
    if (tipo == 3u) { limpiarTodo(); marca = 0u; continue; }
    let a0 = attr;
    let f0 = flags & 2u;
    if (tipo == 4u) { alPrompt(); cur = vec3u(0u); }
    fuente = select(1u, 0u, tipo == 0u);
    var ini = 0u;
    if (tipo != 4u) { ini = corte(len); }
    if (ini > 0u) {   // un salto: lo de antes ya no se vería
      col = 0u; flags &= ~1u; fila += FILAS + 1u; llegar(fila);
      if (fila >= base + VIS) { base = fila + 1u - VIS; }
    }
    var i = ini;
    while (i < len) {
      let x = off + i;
      var w: u32;
      if (fuente == 0u) { w = mem[x >> 2u]; } else { w = txt[x >> 2u]; }
      var s = x & 3u;
      loop {
        if (s >= 4u || i >= len) { break; }
        byte((w >> (s * 8u)) & 0xffu, tipo);
        s++; i++;
      }
    }
    if (need > 0u) { poner(0xfffdu); need = 0u; }
    if (tipo == 2u) { marca = ((fila & 0x1fffffu) << 11u) | (col << 1u) | (flags & 1u); }
    if (tipo == 4u) {
      if (cur.z != 0u) { fila = cur.x; col = cur.y; flags &= ~1u; base = min(base, fila); }
      attr = a0; flags = (flags & ~2u) | f0;
    }
  }
  est[so] = fila; est[so + 1u] = col; est[so + 2u] = base; est[so + 3u] = attr; est[so + 4u] = flags; est[so + 5u] = alto;
  est[so + 6u] = est[so + 6u] + 1u;
  est[so + 7u] = marca;
}
