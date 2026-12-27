// La línea que se está escribiendo, como en cualquier terminal (readline): editar en el propio prompt,
// historial, Ctrl+R y Tab. Aquí solo está la línea; quien la dibuja es la pantalla de la GPU (PantallaGPU.linea:
// el texto va detrás del prompt, con el byte 1 donde está el cursor) y quien reparte las teclas, pagina.js.
//
//   const L = new Linea({ completar: (antes) => completar(sesion, antes) });
//   L.poner('ls -l'); L.tecla('C-a'); L.dibujo() → '\x01ls -l'
//   completar(s, 'cat no') → { desde, texto, opciones }

import { INTERNAS } from './bash.js';

const HOME = '/home/user';
const letra = (c) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
const TROZO = 3000;   // de una línea larguísima se dibuja lo de alrededor del cursor

export class Linea {
  constructor({ completar = () => null, cols = 80 } = {}) {
    Object.assign(this, { completar, cols, txt: '', cur: 0, hist: [], h: 0, borrador: '', corte: '', cortando: false, busca: null, aux: '' });
  }
  vaciar() { this.txt = ''; this.cur = 0; this.h = this.hist.length; this.borrador = ''; this.busca = null; this.aux = ''; this.cortando = false; }
  guardar(l) { if (l.trim() && this.hist.at(-1) !== l) this.hist.push(l); this.h = this.hist.length; }

  // texto que llega (tecleado o pegado): sin caracteres de control, salvo el salto de línea y el tabulador
  poner(t) {
    t = t.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    if (!t) return;
    this.aux = ''; this.cortando = false;
    if (this.busca) { this.busca.q += t.replace(/\n/g, ''); this.buscar(this.busca.i, -1); return; }
    this.txt = this.txt.slice(0, this.cur) + t + this.txt.slice(this.cur);
    this.cur += t.length;
  }
  // un carácter a cada lado (sin partir los de fuera del plano básico)
  izq(p) { p--; if (p > 0 && /[\udc00-\udfff]/.test(this.txt[p]) && /[\ud800-\udbff]/.test(this.txt[p - 1])) p--; return Math.max(0, p); }
  der(p) { p++; if (p < this.txt.length && /[\udc00-\udfff]/.test(this.txt[p]) && /[\ud800-\udbff]/.test(this.txt[p - 1])) p++; return Math.min(this.txt.length, p); }
  palIzq(p, es = letra) { while (p > 0 && !es(this.txt[p - 1])) p--; while (p > 0 && es(this.txt[p - 1])) p--; return p; }
  palDer(p) { const n = this.txt.length; while (p < n && !letra(this.txt[p])) p++; while (p < n && letra(this.txt[p])) p++; return p; }
  quitar(a, b, guardar) {   // [a, b); con guardar, para Ctrl+Y (varios cortes seguidos se juntan)
    if (a >= b) return;
    const q = this.txt.slice(a, b);
    if (guardar) { this.corte = !this.sigue ? q : b <= this.cur ? q + this.corte : this.corte + q; this.cortando = true; }
    this.txt = this.txt.slice(0, a) + this.txt.slice(b);
    this.cur = a;
  }
  historia(d) {
    const h = Math.max(0, Math.min(this.hist.length, this.h + d));
    if (h === this.h) return;
    if (this.h === this.hist.length) this.borrador = this.txt;
    this.h = h;
    this.txt = h === this.hist.length ? this.borrador : this.hist[h];
    this.cur = this.txt.length;
  }
  // Ctrl+R: desde la entrada i hacia atrás (d = -1) o hacia delante
  buscar(i, d) {
    const b = this.busca;
    b.falla = false;
    if (!b.q) return;
    for (let k = i; k >= 0 && k < this.hist.length; k += d) {
      const p = this.hist[k].lastIndexOf(b.q);
      if (p < 0) continue;
      b.i = k; this.txt = this.hist[k]; this.cur = p;
      return;
    }
    b.falla = true;
  }

  // Una tecla con nombre (C- es Ctrl; M- es Alt). false: no es de la línea
  tecla(k) {
    this.sigue = this.cortando; this.cortando = false;
    this.aux = '';
    if (this.busca) {
      const b = this.busca;
      if (k === 'C-r') { this.buscar(b.q ? b.i - 1 : b.i, -1); return true; }
      if (k === 'C-s') { this.buscar(b.i + 1, 1); return true; }
      if (k === 'Backspace' || k === 'C-h') { b.q = b.q.slice(0, -1); this.buscar(this.hist.length - 1, -1); return true; }
      if (k === 'C-g' || k === 'Escape') { this.txt = b.txt; this.cur = b.cur; this.busca = null; return true; }
      if (b.q && !b.falla) this.h = b.i;
      this.busca = null;   // cualquier otra: se queda la encontrada, y la tecla hace lo suyo
      if (k === 'Tab') return true;
    }
    const n = this.txt.length, c = this.cur;
    switch (k) {
      case 'ArrowLeft': case 'C-b': this.cur = this.izq(c); return true;
      case 'ArrowRight': case 'C-f': this.cur = this.der(c); return true;
      case 'C-ArrowLeft': case 'M-ArrowLeft': case 'M-b': this.cur = this.palIzq(c); return true;
      case 'C-ArrowRight': case 'M-ArrowRight': case 'M-f': this.cur = this.palDer(c); return true;
      case 'Home': case 'C-a': this.cur = 0; return true;
      case 'End': case 'C-e': this.cur = n; return true;
      case 'Backspace': case 'C-h': this.quitar(this.izq(c), c); return true;
      case 'Delete': case 'C-d': if (c < n) this.quitar(c, this.der(c)); return true;
      case 'C-k': this.quitar(c, n, true); return true;
      case 'C-u': this.quitar(0, c, true); return true;
      case 'C-w': this.quitar(this.palIzq(c, (x) => !/\s/.test(x)), c, true); return true;
      case 'M-Backspace': case 'C-Backspace': this.quitar(this.palIzq(c), c, true); return true;
      case 'M-d': case 'C-Delete': this.quitar(c, this.palDer(c), true); return true;
      case 'C-y': this.poner(this.corte); return true;
      case 'C-t': if (n > 1 && c > 0) {
        const p = c === n ? c - 1 : c;
        this.txt = this.txt.slice(0, p - 1) + this.txt[p] + this.txt[p - 1] + this.txt.slice(p + 1);
        this.cur = p + 1;
      } return true;
      case 'ArrowUp': case 'C-p': this.historia(-1); return true;
      case 'ArrowDown': case 'C-n': this.historia(1); return true;
      case 'M-<': this.historia(-this.hist.length); return true;
      case 'M->': this.historia(this.hist.length); return true;
      case 'M-.': { const u = this.hist.at(-1)?.trim().split(/\s+/).at(-1); if (u) this.poner(u); return true; }
      case 'C-r': this.busca = { q: '', i: this.hist.length - 1, falla: false, txt: this.txt, cur: c }; return true;
      case 'Tab': this.tab(); return true;
    }
    return false;
  }

  tab() {
    const r = this.completar(this.txt.slice(0, this.cur));
    if (!r) return;
    const antes = this.txt.slice(0, this.cur), nuevo = antes.slice(0, r.desde) + r.texto;
    this.txt = nuevo + this.txt.slice(this.cur);
    this.cur = nuevo.length;
    if (r.opciones.length > 1 && nuevo === antes) this.aux = columnas(r.opciones, this.cols);   // no hay más que añadir: cuáles son
  }

  // lo que va detrás del prompt: la línea con el byte 1 en el cursor y, debajo, la búsqueda o las opciones de Tab
  dibujo() {
    const d = Math.max(0, this.cur - TROZO), h = Math.min(this.txt.length, this.cur + TROZO / 3);
    const debajo = this.debajo();
    return this.txt.slice(d, this.cur) + '\x01' + this.txt.slice(this.cur, h) + (debajo ? `\n\x1b[90m${debajo}\x1b[m` : '');
  }
  debajo() {
    const b = this.busca;
    return b ? `(${b.falla ? 'failed ' : ''}reverse-i-search)\`${b.q}': ` : this.aux;
  }
}

// Las opciones en columnas, como ls; si son muchas, las primeras y cuántas faltan
function columnas(ops, cols, maxFilas = 10) {
  const w = Math.min(cols, Math.max(...ops.map((x) => x.length)) + 2), nc = Math.max(1, Math.floor(cols / w));
  let sobran = 0, v = ops;
  if (Math.ceil(ops.length / nc) > maxFilas) { v = ops.slice(0, nc * maxFilas); sobran = ops.length - v.length; }
  const nf = Math.ceil(v.length / nc), r = [];
  for (let f = 0; f < nf; f++) {
    let t = '';
    for (let c = 0; c < nc; c++) t += (v[c * nf + f] ?? '').padEnd(w);
    r.push(t.trimEnd().slice(0, cols - 1));
  }
  if (sobran) r.push(`… and ${sobran} more`);
  return r.join('\n');
}

// ---------------------------------------------------------------- Tab
const SIGUE_ORDEN = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time', 'sudo', 'nohup', 'exec', 'command', 'builtin', 'env']);

// La última palabra de lo escrito: dónde empieza, su valor sin comillas, la comilla abierta y si ahí va una orden
export function ultimaPalabra(t) {
  let ini = 0, val = '', q = '', hay = false, comillas = false, orden = true, redir = false, primera = '';
  const cerrar = () => {
    if (!hay) return;
    if (redir) redir = false;
    else if (orden && !/^\w+\+?=/.test(val) && !SIGUE_ORDEN.has(val)) { orden = false; primera = val; }
    val = ''; hay = false; comillas = false;
  };
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q === "'") { if (c === "'") q = ''; else val += c; continue; }
    if (q === '"') {
      if (c === '"') q = '';
      else if (c === '\\' && '"\\$`'.includes(t[i + 1] ?? 'x')) val += t[++i];
      else val += c;
      continue;
    }
    if (/\s/.test(c)) { cerrar(); if (c === '\n') orden = true; ini = i + 1; continue; }
    if ('|&;()`'.includes(c)) { cerrar(); if (!(c === '&' && /[<>]/.test(t[i - 1] ?? ''))) { orden = true; redir = false; } ini = i + 1; continue; }
    if (c === '<' || c === '>') { if (/^\d+$/.test(val)) { val = ''; hay = false; } cerrar(); redir = true; ini = i + 1; continue; }
    if (!hay) { hay = true; ini = i; }
    if (c === "'" || c === '"') { q = c; comillas = true; } else if (c === '\\') { if (i + 1 < t.length) val += t[++i]; } else val += c;
  }
  if (!hay) ini = t.length;
  return { ini, val, q, comillas, orden: orden && !redir, primera };
}

const escapar = (x) => x.replace(/[\s'"\\$`|&;()<>*?[\]{}!#~]/g, '\\$&');
const enComillas = (x, q) => (q === '"' ? x.replace(/["\\$`]/g, '\\$&') : x);
function comun(xs) {
  let p = xs[0];
  for (const x of xs) { let k = 0; while (k < p.length && p[k] === x[k]) k++; p = p.slice(0, k); }
  return p;
}

// Lo que puede seguir a `antes` (la línea hasta el cursor) en la sesión s, o null si no hay nada
//   { desde, texto, opciones }: la línea queda como antes.slice(0, desde) + texto
export function completar(s, antes) {
  const P = ultimaPalabra(antes), sh = s.sh;
  // una variable: $HO, ${HO
  const v = P.q !== "'" && /\$(\{?)(\w*)$/.exec(antes);
  if (v && v.index >= P.ini) {
    const ns = new Set([...sh.globales.keys(), 'PWD', 'RANDOM', 'SECONDS'].filter((x) => x.startsWith(v[2])));
    if (!ns.size) return null;
    const xs = [...ns].sort(), uno = xs.length === 1;
    return { desde: v.index, texto: '$' + v[1] + comun(xs) + (uno && v[1] ? '}' : ''), opciones: xs };
  }
  // una orden
  if (P.orden && !P.val.includes('/')) {
    const xs = [...new Set([...INTERNAS, ...(sh.externas ?? []), ...sh.alias.keys(), ...sh.funcs.keys()])].filter((x) => x.startsWith(P.val)).sort();
    if (!xs.length) return null;
    return { desde: P.ini, texto: xs.length === 1 ? xs[0] + ' ' : P.val ? comun(xs) : '', opciones: xs };
  }
  // un fichero (las carpetas, con / detrás)
  const b = P.val.lastIndexOf('/') + 1, dir = P.val.slice(0, b), pre = P.val.slice(b);
  const casa = dir.startsWith('~/') && !P.q ? HOME + dir.slice(1) : dir;
  const r = s.ruta(casa || '.');
  const esDir = (h) => (h.nd.t === 'l' ? s.fs.get(s.ruta((casa || './') + h.n))?.t : h.nd.t) === 'd';
  const hs = s.hijos(r).filter((h) => h.n && h.n.startsWith(pre) && (h.n[0] !== '.' || pre[0] === '.'))
    .map((h) => ({ n: h.n, d: esDir(h) })).filter((h) => h.d || !['cd', 'rmdir', 'pushd'].includes(P.primera));
  if (!hs.length) return null;
  const uno = hs.length === 1, nombre = comun(hs.map((h) => h.n)), opciones = hs.map((h) => h.n + (h.d ? '/' : ''));
  const fin = uno ? (hs[0].d ? '/' : (P.q || '') + ' ') : '';
  if (P.q) {   // dentro de unas comillas abiertas: se sigue en ellas
    const crudo = antes.slice(P.ini), k = crudo.lastIndexOf('/') + 1 || crudo.lastIndexOf(P.q) + 1;
    return { desde: P.ini + k, texto: enComillas(nombre, P.q) + fin, opciones };
  }
  if (P.comillas) return { desde: P.ini, texto: (dir.startsWith('~/') ? '~/' + escapar(dir.slice(2)) : escapar(dir)) + escapar(nombre) + fin, opciones };
  const crudo = antes.slice(P.ini);
  return { desde: P.ini + crudo.lastIndexOf('/') + 1, texto: escapar(nombre) + fin, opciones };
}
