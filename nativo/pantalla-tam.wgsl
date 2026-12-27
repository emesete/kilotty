// Cambiar el tamaño de las pantallas (pantalla.js, cambiar): cada sesión pasa del anillo viejo (C0 × F0) al nuevo
// (COLS × FILAS) volviendo a partir las líneas. Una fila llena hasta el borde sigue en la siguiente (es la misma
// línea). Un hilo por sesión. TerminalJS.cambiar hace lo mismo en JavaScript: las pruebas comparan las dos.

override COLS: u32 = 80u;
override FILAS: u32 = 100u;
override VIS: u32 = 24u;
override C0: u32 = 80u;
override F0: u32 = 100u;
override V0: u32 = 24u;

@group(0) @binding(0) var<storage, read> viejas: array<u32>;
@group(0) @binding(1) var<storage, read> est0: array<u32>;
@group(0) @binding(2) var<storage, read_write> celdas: array<u32>;
@group(0) @binding(3) var<storage, read_write> est: array<u32>;
@group(0) @binding(4) var<uniform> U: vec4u;   // x: sesiones; y: la primera de este envío

var<private> S: u32;
var<private> alto: u32;

fn llegar(f: u32) {
  while (alto < f) {
    alto++;
    if (alto >= FILAS) { let o = (S * FILAS + alto % FILAS) * COLS; for (var c = 0u; c < COLS; c++) { celdas[o + c] = 0u; } }
  }
}

@compute @workgroup_size(64)
fn remodelar(@builtin(global_invocation_id) gid: vec3u) {
  S = gid.x + U.y;
  if (S >= U.x) { return; }
  let so = S * 8u;
  let fila0 = est0[so]; let col0 = est0[so + 1u]; let base0 = est0[so + 2u]; let flags0 = est0[so + 4u]; let alto0 = est0[so + 5u];
  let marca0 = est0[so + 7u];
  let mf = fila0 - ((fila0 - (marca0 >> 11u)) & 0x1fffffu); let mc = (marca0 >> 1u) & 1023u;
  let desde = select(0u, alto0 - F0 + 1u, alto0 >= F0);
  var f = 0u; var c = 0u; alto = 0u;                 // dónde se escribe
  var cur = vec2u(0u, 0u); var mar = vec2u(0u, 0u); var bas = 0u;
  for (var r = desde; r <= alto0; r++) {
    let o = (S * F0 + r % F0) * C0;
    var n = C0;
    loop { if (n == 0u || viejas[o + n - 1u] != 0u) { break; } n--; }
    if (r == base0) { bas = f; }
    // el cursor y el final del prompt pueden estar más allá de lo escrito: la fila llega hasta ellos
    var fin = n;
    if (r == fila0) { fin = max(fin, col0); }
    if (r == mf) { fin = max(fin, mc); }
    for (var k = 0u; k <= fin; k++) {
      if (c == COLS && (k < fin || (r == fila0 && k == col0) || (r == mf && k == mc))) { f++; llegar(f); c = 0u; }
      if (r == fila0 && k == col0) { cur = vec2u(f, c); }
      if (r == mf && k == mc) { mar = vec2u(f, c); }
      if (k < fin) { celdas[(S * FILAS + f % FILAS) * COLS + c] = viejas[o + k]; c++; }
    }
    if (n == C0 && r < alto0) { continue; }          // sigue en la fila de debajo
    if (r < alto0) { f++; llegar(f); c = 0u; }
  }
  // el salto pendiente (la fila justa) se resuelve: el cursor pasa detrás de la última letra
  if ((flags0 & 1u) != 0u) { cur.y++; if (cur.y >= COLS) { cur = vec2u(cur.x + 1u, 0u); llegar(cur.x); } }
  if ((marca0 & 1u) != 0u) { mar.y++; if (mar.y >= COLS) { mar = vec2u(mar.x + 1u, 0u); llegar(mar.x); } }
  // la ventana: donde estaba; si el cursor iba abajo del todo, sigue abajo (y se ve más historia si ahora cabe)
  if (cur.x >= bas + VIS || fila0 + 1u >= base0 + V0) { bas = select(0u, cur.x + 1u - VIS, cur.x + 1u > VIS); }
  est[so] = cur.x; est[so + 1u] = cur.y; est[so + 2u] = bas; est[so + 3u] = est0[so + 3u]; est[so + 4u] = flags0 & ~1u;
  est[so + 5u] = alto; est[so + 6u] = est0[so + 6u] + 1u;
  est[so + 7u] = ((mar.x & 0x1fffffu) << 11u) | (mar.y << 1u);
}
