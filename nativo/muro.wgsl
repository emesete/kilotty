// El muro: todas las pantallas (pantalla.wgsl) dibujadas desde la GPU, como un videojuego. Un triángulo
// que cubre el lienzo; cada píxel mira qué sesión, qué celda y qué trozo de letra le toca y lo pinta con
// la textura de letras (muro.js), con sus niveles de detalle. Cada ventana se ve siempre entera, con sus
// COLS × VIS: de lejos es la misma, más pequeña, y al acercarse solo gana detalle.
//
// El mundo se mide en celdas: cada sesión es un recuadro de (COLS + 2) × (VIS + 2): una fila de título
// («nativo-N»), VIS filas de pantalla y un margen.

override COLS: u32 = 80u;
override FILAS: u32 = 100u;
override VIS: u32 = 24u;

struct Uni {
  cam: vec2f,      // la celda del mundo en la esquina de arriba a la izquierda
  zx: f32,         // píxeles por celda, de ancho
  zy: f32,         // y de alto
  n: u32,          // sesiones
  tpr: u32,        // recuadros por fila
  foco: u32,       // la sesión en primer plano (0xffffffff: ninguna)
  atras: u32,      // filas hacia atrás en la de primer plano (la historia)
  atlas: vec2f,    // tamaño de la textura de letras (texeles)
  glifo: vec2f,    // tamaño de una letra en la textura (nivel 0)
  marca: u32,      // la sesión bajo el ratón
  sel0: u32,       // lo seleccionado en la de primer plano: celdas [sel0, sel1), fila absoluta × COLS + columna
  sel1: u32,
  letra: f32,      // píxeles de ancho de la letra más pequeña que se lee: por debajo, algo más de tinta
  asida: u32,      // 1: el ratón está sobre la barra de desplazamiento, o la lleva
  busca: u32,      // 1: hay una búsqueda, y M dice dónde sale
}

@group(0) @binding(0) var<storage, read> celdas: array<u32>;
@group(0) @binding(1) var<storage, read> est: array<u32>;
@group(0) @binding(2) var<uniform> U: Uni;
@group(0) @binding(3) var letras: texture_2d<f32>;
@group(0) @binding(4) var muestreo: sampler;
@group(0) @binding(5) var<storage, read> M: array<u32>;   // lo encontrado (buscar.wgsl): por sesión, cuántas veces y la última fila; detrás, un bit por celda

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}

const EXTRA = array<u32, 16>(0x2026u, 0x2022u, 0x2190u, 0x2191u, 0x2192u, 0x2193u, 0x20acu, 0x2713u,
  0x2717u, 0x2018u, 0x2019u, 0x201cu, 0x201du, 0x2013u, 0x2014u, 0xfffdu);

fn glifo(cp: u32) -> u32 {
  if (cp >= 0x20u && cp < 0x7fu) { return cp - 0x20u; }
  if (cp >= 0xa0u && cp <= 0xffu) { return 95u + cp - 0xa0u; }
  if (cp >= 0x2500u && cp < 0x25a0u) { return 191u + cp - 0x2500u; }
  var ex = EXTRA;
  for (var k = 0u; k < 16u; k++) { if (ex[k] == cp) { return 351u + k; } }
  return 366u;
}

const PALETA = array<vec3f, 16>(
  vec3f(0.10, 0.11, 0.13), vec3f(0.80, 0.26, 0.24), vec3f(0.34, 0.68, 0.30), vec3f(0.80, 0.66, 0.24),
  vec3f(0.28, 0.48, 0.85), vec3f(0.68, 0.38, 0.80), vec3f(0.24, 0.66, 0.72), vec3f(0.78, 0.80, 0.82),
  vec3f(0.42, 0.45, 0.50), vec3f(0.97, 0.45, 0.42), vec3f(0.49, 0.89, 0.45), vec3f(0.95, 0.85, 0.40),
  vec3f(0.45, 0.65, 1.00), vec3f(0.85, 0.55, 0.95), vec3f(0.40, 0.85, 0.90), vec3f(0.97, 0.97, 0.97));
const TINTA = vec3f(0.80, 0.82, 0.85);
const FONDO = vec3f(0.035, 0.04, 0.05);

fn color(c: u32, def: vec3f, negrita: bool) -> vec3f {
  if (c == 0u) { return select(def, vec3f(1.0), negrita && all(def == TINTA)); }
  if (c <= 16u) { var k = c - 1u; if (negrita && k < 8u) { k += 8u; } var pal = PALETA; return pal[k]; }
  if (c == 17u) { return TINTA; }
  return FONDO;
}

// lo que se ve en (cx, cy) de la pantalla de la sesión s: la celda (0 si está en blanco)
fn celdaDe(s: u32, cx: u32, cy: u32) -> u32 {
  let base = est[s * 8u + 2u];
  let alto = est[s * 8u + 5u];
  var b = base;
  if (s == U.foco) { b = base - min(U.atras, base); }
  let f = b + cy;
  if (f > alto || f + FILAS <= alto) { return 0u; }
  return celdas[(s * FILAS + f % FILAS) * COLS + cx];
}

// ---- lo encontrado al buscar
override PAL: u32 = (COLS + 31u) / 32u;
const AMBAR = vec3f(0.94, 0.70, 0.16);
fn sale(s: u32) -> bool { return U.busca != 0u && M[2u * s] > 0u; }
fn palabra(s: u32, f: u32, k: u32) -> u32 { return M[2u * U.n + (s * FILAS + f % FILAS) * PAL + k]; }
fn enFila(s: u32, f: u32) -> bool { for (var k = 0u; k < PAL; k++) { if (palabra(s, f, k) != 0u) { return true; } } return false; }

// cuánta tinta tiene la letra cp en el punto (u, v) de su celda (0..1), al tamaño de pantalla de la celda
fn tinta(cp: u32, uv: vec2f, tam: vec2f) -> f32 {
  if (cp <= 0x20u) { return 0.0; }
  let g = glifo(cp);
  let o = vec2f(f32(g % 16u), f32(g / 16u)) * U.glifo;
  let m = 0.5 / U.glifo;
  let p = (o + clamp(uv, m, vec2f(1.0) - m) * U.glifo) / U.atlas;
  let dx = vec2f(U.glifo.x / tam.x / U.atlas.x, 0.0);
  let dy = vec2f(0.0, U.glifo.y / tam.y / U.atlas.y);
  return textureSampleGrad(letras, muestreo, p, dx, dy).r;
}

fn titulo(s: u32, tc: u32) -> u32 {   // «kilotty-N», letra tc
  var pre = array<u32, 8>(0x6bu, 0x69u, 0x6cu, 0x6fu, 0x74u, 0x74u, 0x79u, 0x2du);
  if (tc < 8u) { return pre[tc]; }
  var nd = 1u; var d = 1u;
  while (d <= s / 10u) { d *= 10u; nd++; }
  let k = tc - 8u;
  if (k >= nd) { return 0u; }
  var p = d;
  for (var i = 0u; i < k; i++) { p /= 10u; }
  return 0x30u + (s / p) % 10u;
}

const BARRA = vec3f(0.13, 0.15, 0.18);   // la fila del título

// La barra de desplazamiento de la de primer plano: en la media celda libre de la derecha, y solo si hay algo por
// encima de lo que se ve. l: el punto, en celdas dentro del recuadro. Las cuentas, como en barra() de muro.js
fn desplaza(l: vec2f) -> vec3f {
  let base = est[U.foco * 8u + 2u];
  let alto = est[U.foco * 8u + 5u];
  let arriba = base - min(base, select(0u, alto + 1u - FILAS, alto >= FILAS));   // filas guardadas por encima
  if (arriba == 0u) { return FONDO; }
  let v = f32(VIS);
  let largo = max(1.5, v * v / (v + f32(arriba)));
  let y0 = (v - largo) * f32(arriba - min(U.atras, arriba)) / f32(arriba);
  let y = l.y - 1.0;
  // dónde sale lo buscado: una raya por fila, en toda la historia
  if (sale(U.foco)) {
    let total = f32(arriba) + v;
    let a = u32(y / v * total);
    let b = u32((y + 1.5 / U.zy) / v * total);
    for (var f = a; f <= min(b, a + 15u); f++) { if (base - arriba + f <= alto && enFila(U.foco, base - arriba + f)) { return AMBAR; } }
  }
  if (y >= y0 && y < y0 + largo) { return select(vec3f(0.36, 0.40, 0.46), vec3f(0.62, 0.68, 0.76), U.asida != 0u); }
  return vec3f(0.08, 0.09, 0.11);
}

// El color de la ventana s en el punto l (en celdas, dentro de su recuadro). tam: lo que ocupa una celda, en
// píxeles de la muestra; lejos: de 0, si se lee, a 1
fn ventana(s: u32, l: vec2f, tam: vec2f, lejos: f32, marcada: bool) -> vec3f {
  // la fila del título
  if (l.y < 1.0) {
    let barra = BARRA + select(vec3f(0.0), vec3f(0.03, 0.06, 0.12), marcada);
    let cx = l.x - 1.0;
    if (cx < 0.0) { return barra; }
    return mix(barra, vec3f(0.35, 0.65, 1.0), tinta(titulo(s, u32(cx)), vec2f(fract(cx), l.y), tam));
  }
  let cxf = l.x - 1.0;
  let cyf = l.y - 1.0;
  if (s == U.foco && cxf >= f32(COLS) + 0.1 && cyf < f32(VIS)) { return desplaza(l); }
  if (cxf < 0.0 || cxf >= f32(COLS) || cyf >= f32(VIS)) { return FONDO; }
  let cx = u32(cxf);
  let cy = u32(cyf);
  let c = celdaDe(s, cx, cy);
  let cp = c & 0x1fffffu;
  var fg = color((c >> 21u) & 31u, TINTA, (c >> 31u) != 0u);
  var bg = color((c >> 26u) & 31u, FONDO, false);
  // el cursor (en la ventana de abajo, no en la historia)
  let q = s * 8u;
  if ((s != U.foco || U.atras == 0u) && est[q] == est[q + 2u] + cy && min(est[q + 1u], COLS - 1u) == cx) {
    let t = fg; fg = bg; bg = select(t, vec3f(0.55, 0.60, 0.65), cp <= 0x20u);
  }
  if (s == U.foco && U.sel1 > U.sel0) {
    let p = (est[q + 2u] - min(U.atras, est[q + 2u]) + cy) * COLS + cx;
    if (p >= U.sel0 && p < U.sel1) { bg = vec3f(0.17, 0.33, 0.58); fg = vec3f(0.97); }
  }
  if (sale(s)) {
    let f = est[q + 2u] - select(0u, min(U.atras, est[q + 2u]), s == U.foco) + cy;
    if (f <= est[q + 5u] && (palabra(s, f, cx / 32u) & (1u << (cx & 31u))) != 0u) { bg = AMBAR; fg = vec3f(0.05, 0.04, 0.02); }
    // de lejos no se ven las letras: la ventana entera, algo encendida; y si es un puntito, del todo
    else { bg += vec3f(0.16, 0.11, 0.02) * lejos + vec3f(0.55, 0.40, 0.08) * (1.0 - smoothstep(0.03, 0.15, U.zx / U.letra)); }
  }
  // de lejos una letra es casi todo hueco: con algo más de tinta, el texto se sigue viendo
  let a = tinta(cp, vec2f(fract(cxf), fract(cyf)), tam);
  return mix(bg, fg, min(1.0, a * (1.0 + 1.5 * lejos)));
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let NADA = vec4f(0.0, 0.0, 0.0, 1.0);
  let T = vec2f(f32(COLS + 2u), f32(VIS + 2u));
  let zoom = vec2f(U.zx, U.zy);
  let w = U.cam + pos.xy / zoom;
  if (w.x < 0.0 || w.y < 0.0) { return NADA; }
  let tc = u32(floor(w.x / T.x));
  let tr = u32(floor(w.y / T.y));
  if (tc >= U.tpr) { return NADA; }
  let s = tr * U.tpr + tc;
  if (s >= U.n) { return NADA; }
  let l = w - vec2f(f32(tc), f32(tr)) * T;   // dentro del recuadro, en celdas
  let marcada = s == U.marca || s == U.foco;
  let lejos = select(1.0 - smoothstep(0.05, 0.4, U.zx / U.letra), 0.0, s == U.foco);
  // el margen entre ventanas: media celda, negro; de lejos, un píxel CSS gris (y nada si la ventana es un puntito)
  let px = 1.0 / zoom;                       // lo que mide un píxel, en celdas
  let filete = px * max(1.0, round(U.letra / 7.0));   // un píxel CSS: en 8K al 200 %, dos de la pantalla
  let hay = all(T * px / filete * zoom >= vec2f(6.0));
  let m = select(vec2f(0.0), max(vec2f(0.5), 0.5 * filete), hay);
  if (l.x < m.x || l.x >= T.x - m.x || l.y >= T.y - 2.0 * m.y) {
    let b = max(vec2f(0.15), filete);
    let filo = l.x < b.x || l.x >= T.x - b.x || l.y >= T.y - b.y;
    if (filo && !marcada && sale(s)) { return vec4f(AMBAR * 0.75, 1.0); }
    return vec4f(select(vec3f(0.17, 0.19, 0.23) * lejos, vec3f(0.12, 0.25, 0.45) * (1.0 + lejos), marcada && filo), 1.0);
  }
  // cuando en un píxel caben varias celdas, la media de unas cuantas: si no, el texto parpadea al moverse
  let k = clamp(vec2u(ceil(px)), vec2u(1u), vec2u(4u));
  var suma = vec3f(0.0);
  for (var j = 0u; j < k.y; j++) {
    for (var i = 0u; i < k.x; i++) {
      let d = ((vec2f(f32(i), f32(j)) + 0.5) / vec2f(k) - 0.5) * px;
      suma += ventana(s, clamp(l + d, vec2f(0.0), T - 0.001), zoom * vec2f(k), lejos, marcada);
    }
  }
  let r = suma / f32(k.x * k.y) * select(1.0, 0.35, U.busca != 0u && s != U.foco && M[2u * s] == 0u);   // donde no sale, a media luz
  return vec4f(r * select(1.0, 1.0 + 0.5 * lejos, marcada) + select(0.0, 0.08 * lejos, marcada), 1.0);
}
