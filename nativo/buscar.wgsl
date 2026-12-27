// Buscar un texto en las pantallas de todas las sesiones a la vez, con su historia (buscar.js). Un hilo por fila guardada:
// con 8192 sesiones, 3,3 millones. Donde sale, marca sus celdas (un bit por celda: el muro las pinta) y lo cuenta.
//
// Cada grupo lleva 64 filas y primero las lee seguidas, repartiéndose las celdas: así va 4 veces más rápido que con un hilo
// leyendo cada fila (3070: 22 ms contra 90 para 655 MB). Solo apunta dónde está la primera letra; luego, cada hilo con su
// fila, mira si detrás va el resto.
//
// M: por sesión, dos u32 (cuántas veces sale; la fila absoluta de la última, más 1); detrás, PAL palabras por fila con los
// bits. No cuenta lo que hay detrás de un prompt en su línea: son las órdenes lanzadas, no lo que han escrito. Si contara,
// buscar «error» después de `grep error f` encendería todas.

override COLS: u32 = 80u;
override FILAS: u32 = 100u;
override PAL: u32 = (COLS + 31u) / 32u;

struct Uni {
  n: u32,          // sesiones
  m: u32,          // letras del texto (hasta 64)
  justo: u32,      // 1: distingue mayúsculas
  nada: u32,
  txt: array<vec4u, 16>,
}
@group(0) @binding(0) var<storage, read> celdas: array<u32>;
@group(0) @binding(1) var<storage, read> est: array<u32>;
@group(0) @binding(2) var<uniform> U: Uni;
@group(0) @binding(3) var<storage, read_write> M: array<atomic<u32>>;

var<private> S: u32;

fn cruda(f: u32, c: u32) -> u32 { return celdas[(S * FILAS + f % FILAS) * COLS + c]; }
fn pasar(celda: u32) -> u32 {   // la letra de una celda, como se compara
  let cp = celda & 0x1fffffu;
  if (cp == 0u) { return 0x20u; }
  if (U.justo == 0u && ((cp >= 0x41u && cp <= 0x5au) || (cp >= 0xc0u && cp <= 0xdeu && cp != 0xd7u))) { return cp + 0x20u; }
  return cp;
}
fn busco(k: u32) -> u32 { return U.txt[k >> 2u][k & 3u]; }
// una fila llena sigue en la siguiente: es la misma línea, partida por el borde (como al copiar, en muro.js)
fn sigue(f: u32) -> bool { return (cruda(f, COLS - 1u) & 0x1fffffu) != 0u; }

// la columna de la fila f donde empieza un prompt («user@», en verde y negrita: shell.js), o COLS
fn prompt(f: u32) -> u32 {
  var P = array<u32, 5>(0x75u, 0x73u, 0x65u, 0x72u, 0x40u);
  for (var c = 0u; c + 5u <= COLS; c++) {
    var k = 0u;
    while (k < 5u && cruda(f, c + k) == (P[k] | VERDE)) { k++; }
    if (k == 5u) { return c; }
  }
  return COLS;
}
const VERDE: u32 = (3u << 21u) | 0x80000000u;
// desde qué columna de la fila f lo que hay es una orden: si es larga, el prompt está donde empieza la línea, filas más arriba
fn desdeOrden(f: u32, primera: u32) -> u32 {
  var g = f;
  for (var i = 0u; i < 16u; i++) {
    if (g == primera || !sigue(g - 1u)) { break; }
    g--;
  }
  if (g != f && prompt(g) < COLS) { return 0u; }
  return prompt(f);
}

override CELDAS: u32 = 64u * COLS;
override PALS: u32 = 64u * PAL;
var<workgroup> viva: array<u32, 64>;               // la fila absoluta más 1, o 0 si no hay nada escrito en ella
var<workgroup> alguna: u32;
var<workgroup> cand: array<atomic<u32>, PALS>;     // dónde está la primera letra: un bit por celda

@compute @workgroup_size(64)
fn buscar(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) l: u32) {
  let R = wg.x * 64u;
  S = (R + l) / FILAS;
  let r = (R + l) % FILAS;
  if (S < U.n) {
    let alto = est[S * 8u + 5u];
    let d = (alto % FILAS + FILAS - r) % FILAS;   // cuántas filas por encima de la última
    if (d <= alto) { viva[l] = alto - d + 1u; alguna = 1u; }
  }
  if (workgroupUniformLoad(&alguna) == 0u) { return; }
  let a = busco(0u);
  for (var i = l; i < CELDAS; i += 64u) {
    let fila = i / COLS;
    if (viva[fila] != 0u && pasar(celdas[R * COLS + i]) == a) { atomicOr(&cand[fila * PAL + (i % COLS) / 32u], 1u << ((i % COLS) & 31u)); }
  }
  workgroupBarrier();
  if (viva[l] == 0u) { return; }
  let f = viva[l] - 1u;
  let alto = est[S * 8u + 5u];
  let primera = select(0u, alto + 1u - FILAS, alto >= FILAS);
  let cab = 2u * U.n;
  var tope = COLS + 1u;   // sin mirar aún
  var veces = 0u;
  var libre = 0u;         // hasta aquí llega el último encontrado: el siguiente no se monta en él
  for (var w = 0u; w < PAL; w++) {
    var b = atomicLoad(&cand[l * PAL + w]);
    while (b != 0u) {
      let c = w * 32u + countTrailingZeros(b);
      b &= b - 1u;
      if (c < libre) { continue; }
      var k = 1u;
      while (k < U.m) {
        let q = c + k;
        if (q == COLS && (f == alto || !sigue(f))) { break; }
        if (pasar(cruda(f + q / COLS, q % COLS)) != busco(k)) { break; }
        k++;
      }
      if (k < U.m) { continue; }
      if (tope > COLS) { tope = desdeOrden(f, primera); }
      if (c >= tope) { break; }
      for (var j = 0u; j < U.m; j++) {
        let q = c + j;
        atomicOr(&M[cab + (S * FILAS + (f + q / COLS) % FILAS) * PAL + (q % COLS) / 32u], 1u << ((q % COLS) & 31u));
      }
      veces++;
      libre = c + U.m;
    }
  }
  if (veces > 0u) {
    atomicAdd(&M[2u * S], veces);
    atomicMax(&M[2u * S + 1u], f + 1u);
  }
}
