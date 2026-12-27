// Datos de ejemplo para la terminal: access.log (un servidor web) y sales.csv, distintos en cada sesión.
//   const E = ejemplos(n, sitio);  E.log(id), E.sales(id) → Uint8Array
// Para que con miles de sesiones salga al momento, los ficheros se montan con trozos ya escritos: cada tramo de tiempo
// tiene unas cuantas versiones, y cada sesión coge una de cada tramo (las fechas quedan en orden).
//
// PRUEBAS: órdenes listas para probar con ellos (la tarjeta de bienvenida, pagina.js)

export const PRUEBAS = [
  ['Responses by status code', "cut -d' ' -f9 access.log | sort | uniq -c | sort -rn"],
  ['The five busiest IPs', "cut -d' ' -f1 access.log | sort | uniq -c | sort -rn | head -n 5"],
  ['The biggest sales', 'sort -t, -k5 -rn sales.csv | head -n 5'],
  ['Where are the 500 errors?', "grep -c '\" 500 ' access.log"],
];

const VERSIONES = 12, LINEAS = 24;   // de cada tramo, y líneas en cada una
const enc = new TextEncoder();
const dos = (x) => String(x).padStart(2, '0');
function azar(semilla) { let x = semilla >>> 0 || 1; return (n) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; }; }
const una = (r, l) => l[r(l.length)];

const RUTAS = ['/', '/', '/', '/products', '/products/12', '/products/47', '/products/108', '/cart', '/search?q=lamp', '/search?q=table', '/contact', '/login', '/css/style.css', '/js/app.js', '/img/logo.png', '/img/cover.jpg', '/api/prices', '/api/stock', '/favicon.ico', '/admin'];
const AGENTES = ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/143.0', 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1) Safari/605.1', 'Mozilla/5.0 (X11; Linux x86_64) Firefox/146.0', 'Googlebot/2.1', 'curl/8.17.0'];
const MES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PRODUCTOS = [['lamp', 3490], ['table', 18900], ['chair', 5950], ['bookcase', 8900], ['rug', 7425], ['mirror', 4260], ['sofa', 54900], ['cushion', 1295], ['curtain', 2980], ['clock', 3150]];
const CIUDADES = ['London', 'Paris', 'Madrid', 'Berlin', 'Rome', 'Lisbon', 'Dublin', 'Vienna'];

// tramo t, versión v. Las versiones pares no tienen errores 500
function lineasLog(t, v, dia) {
  const r = azar(t * 7919 + v * 104729 + 17), ips = Array.from({ length: 9 }, () => `${una(r, [81, 83, 88, 90, 213])}.${r(256)}.${r(256)}.${1 + r(254)}`);
  let s = '', seg = t * 180;
  for (let i = 0; i < LINEAS; i++) {
    seg += r(7);
    const h = Math.floor(seg / 3600) % 24, ruta = una(r, RUTAS), a = r(100);
    const cod = ruta === '/admin' ? 403 : v % 2 && a < 3 ? 500 : a < 9 ? 404 : a < 17 ? 304 : a < 22 ? 302 : 200;
    s += `${r(4) ? una(r, ips.slice(0, 3)) : una(r, ips)} - - [${dia}:${dos(h)}:${dos(Math.floor(seg / 60) % 60)}:${dos(seg % 60)} +0100] "${r(9) ? 'GET' : 'POST'} ${ruta} HTTP/1.1" ${cod} ${cod === 304 ? 0 : 180 + r(24000)} "-" "${una(r, AGENTES)}"\n`;
  }
  return enc.encode(s);
}
function lineasVentas(t, v) {
  const r = azar(t * 6007 + v * 15485863 + 5);
  let s = '';
  for (let i = 0; i < LINEAS; i++) {
    const d = new Date(Date.UTC(2026, 0, 1 + t % 350)), [p, c] = una(r, PRODUCTOS), n = 1 + r(r(6) ? 4 : 30), x = Math.round(n * c * (90 + r(21)) / 100);
    s += `${d.getUTCFullYear()}-${dos(d.getUTCMonth() + 1)}-${dos(d.getUTCDate())},${una(r, CIUDADES)},${p},${n},${Math.floor(x / 100)}.${dos(x % 100)}\n`;
  }
  return enc.encode(s);
}

function fabrica(lineas, cabecera, bytes) {
  const cab = enc.encode(cabecera), tramos = [], tam = lineas(0, 0).length;
  const N = Math.max(1, Math.min(350, Math.round((bytes - cab.length) / tam)));
  for (let t = 0; t < N; t++) tramos.push(Array.from({ length: VERSIONES }, (_, v) => lineas(t, v)));
  return (id, soloPares) => {
    const r = azar(Math.imul(id + 1, 2654435761)), partes = [cab];
    for (let k = 0; k < 4; k++) r(2);
    for (const t of tramos) { const v = r(VERSIONES); partes.push(t[soloPares ? v & ~1 : v]); }
    const out = new Uint8Array(partes.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of partes) { out.set(p, o); o += p.length; }
    return out;
  };
}

// sitio: bytes que se pueden ocupar entre todas las sesiones
export function ejemplos(n, sitio) {
  const cada = Math.max(3000, Math.min(200000, Math.floor(sitio / n / 2)));
  const h = new Date(), dia = `${dos(h.getDate())}/${MES[h.getMonth()]}/${h.getFullYear()}`;
  const log = fabrica((t, v) => lineasLog(t, v, dia), '', cada), ventas = fabrica(lineasVentas, 'date,city,product,units,amount\n', cada);
  // más o menos una sesión de cada cinco, sin errores 500: para que en el muro se vea la diferencia
  return { log: (id) => log(id, (Math.imul(id + 3, 2654435761) >>> 16) % 5 === 2), sales: (id) => ventas(id + 77, false), cada };
}
