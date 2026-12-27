// Lo que comparten la shell y las órdenes con lenguaje propio (sed, awk)
export class ErrorOrden extends Error {
  constructor(msg, status = 1) { super(msg); this.status = status; }
}
export const falla = (msg, status = 1) => { throw new ErrorOrden(msg, status); };
export const nativoNo = (que) => falla(`${que}: not supported yet`, 2);
export const enc = new TextEncoder();
export const dec = new TextDecoder('utf-8', { ignoreBOM: true });   // ignoreBOM: un EF BB BF es un dato más (GNU no lo quita)

// Texto ↔ bytes sin perder nada (como el surrogateescape de Python): lo que no es UTF-8 válido va, byte a
// byte, como U+DC80..U+DCFF y vuelve tal cual. Así el anfitrión (bash.js, utiles.js) lleva bytes binarios
// en sus cadenas sin estropearlos, y el texto normal sigue siendo texto.
const decF = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export function aTexto(b) {
  if (!b || !b.length) return '';
  try { return decF.decode(b); } catch {}
  let s = '', i = 0, ini = 0;
  const n = b.length;
  const tramo = (fin) => { if (fin > ini) s += decF.decode(b.subarray(ini, fin)); };
  while (i < n) {
    const c = b[i];
    if (c < 0x80) { i++; continue; }
    const len = c >= 0xC2 && c < 0xE0 ? 2 : c >= 0xE0 && c < 0xF0 ? 3 : c >= 0xF0 && c < 0xF5 ? 4 : 0;
    let ok = len > 0 && i + len <= n;
    for (let k = 1; ok && k < len; k++) ok = (b[i + k] & 0xC0) === 0x80;
    if (ok && len === 3) ok = !(c === 0xE0 && b[i + 1] < 0xA0) && !(c === 0xED && b[i + 1] >= 0xA0);
    if (ok && len === 4) ok = !(c === 0xF0 && b[i + 1] < 0x90) && !(c === 0xF4 && b[i + 1] >= 0x90);
    if (ok) { i += len; continue; }
    tramo(i);
    s += String.fromCharCode(0xDC00 + c);
    i++;
    ini = i;
  }
  tramo(n);
  return s;
}
const RARO = /[\uDC80-\uDCFF]/;
// Un byte suelto (\xHH, \NNN de printf, echo -e, $'…'): los de 128 en adelante, como byte crudo
export const byteCar = (v) => String.fromCharCode(v < 128 ? v : 0xDC00 + v);
// Los bytes crudos que juntos son UTF-8 válido vuelven a ser texto (printf '\303\263' es «ó»)
export const normal = (s) => (RARO.test(s) ? aTexto(aBytes(s)) : s);
export function aBytes(s) {
  if (!s) return new Uint8Array(0);
  if (!RARO.test(s)) return enc.encode(s);
  const partes = [];
  let ini = 0, total = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xDC80 || c > 0xDCFF || (i > 0 && s.charCodeAt(i - 1) >= 0xD800 && s.charCodeAt(i - 1) < 0xDC00)) continue;
    if (i > ini) { const e = enc.encode(s.slice(ini, i)); partes.push(e); total += e.length; }
    partes.push(Uint8Array.of(c - 0xDC00)); total++;
    ini = i + 1;
  }
  if (ini < s.length) { const e = enc.encode(s.slice(ini)); partes.push(e); total += e.length; }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of partes) { out.set(p, o); o += p.length; }
  return out;
}

// Texto para los argumentos de un trabajo: longitud y bytes, en palabras
export const textoPalabras = (s) => {
  const b = typeof s === 'string' ? aBytes(s) : s;
  const a = new Uint32Array(1 + Math.ceil(b.length / 4));
  a[0] = b.length;
  new Uint8Array(a.buffer, 4).set(b);
  return a;
};

// Dónde se hizo cada orden (para el marcador): si `lista` es una lista, la shell apunta [orden, dónde] con
// dónde 'gpu' (una receta de la GPU), 'anf' (el anfitrión: utiles.js o la salida calculada en JS) o 'shell'
// (una interna de bash.js)
export const USOS = { lista: null };

// La hora de las sesiones sin TZ: UTC (las pruebas) o, si la página llama a horaLocal(), la de este equipo
export const ZONA = { nombre: null };
export function horaLocal() { ZONA.nombre = Intl.DateTimeFormat().resolvedOptions().timeZone || null; }
// segundos al este de UTC en el instante ms, y una fecha cuyos getUTC… dan la hora de la sesión
export const desfase = (ms) => (ZONA.nombre ? -60 * new Date(ms).getTimezoneOffset() : 0);
export const fechaLocal = (ms) => new Date(ms + 1000 * desfase(ms));
// de la hora de la sesión (en ms, como si fuera UTC) al instante de verdad
export const deLocal = (ms) => (ZONA.nombre ? ms - 1000 * desfase(ms - 1000 * desfase(ms)) : ms);
export function zonaTexto(ms) { const m = desfase(ms) / 60, a = Math.abs(m), p = (x) => String(Math.floor(x)).padStart(2, '0'); return (m < 0 ? '-' : '+') + p(a / 60) + p(a % 60); }
