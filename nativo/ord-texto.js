// SPDX-License-Identifier: GPL-3.0-or-later
// Parts of this file are JavaScript translations, made in 2026, of code from GNU coreutils, gnulib and GNU diffutils
// (Copyright (C) 1986-2026 Free Software Foundation, Inc.) or follow util-linux. Each section names its source.
// See LICENSE and CREDITS.md.
//
// Órdenes de texto que hace el anfitrión (fase 3 del plan): expand, unexpand, fmt, pr, csplit, shuf, tsort, look, col, colrm,
// numfmt, factor, expr, yes, diff, diff3, sdiff, cmp, ptx, getopt, pathchk, strings.
// Cada orden es un generador como los de utiles.js: function* (u, args), con u.out/u.err/u.st, y lee y
// escribe ficheros pidiéndoselo a la ronda (yield* bytes(u, f), yield* u.escribir(...)).
// Las ayudas (opts, texto, bytes, entero…) vienen de utiles.js; utiles.js junta este mapa con los suyos.
// Con LC_ALL=C un carácter es un byte: casi todas trabajan sobre «cadenas de bytes» (un carácter JS por byte,
// bin()) y sacan el resultado con sacar(), sin perder bytes que no sean UTF-8.
import { bytes, latin1, posixRe } from './utiles.js';
import { strftime } from './awk.js';
import { falla, aBytes, aTexto, fechaLocal, zonaTexto } from './comun.js';

export const TEXTO = {};

// ---------------------------------------------------------------- ayudas
const bin = (b) => latin1(b);                     // bytes → cadena de bytes
const aBin = (t) => latin1(aBytes(t));             // texto de la shell (un argumento) → cadena de bytes
function deBin(s) { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255; return b; }
const deBinTexto = (s) => aTexto(deBin(s));        // cadena de bytes → texto de la shell
const sacar = (u, s) => { if (s) u.out(deBinTexto(s)); };
const q = (s) => `'${s}'`;
const qs = (s) => `'${s.replace(/'/g, "'\\''")}'`;   // como quotearg de GNU (shell-escape-always), sin los casos raros
const MAX = Number.MAX_SAFE_INTEGER;

// Opciones como getopt_long de GNU: cortas juntas (-abc), con valor pegado o aparte, largas abreviadas si no hay
// duda (--first → --first-only), con «=» o aparte. spec: { clave: true | 'valor' | 'opcional' } (las letras son
// claves de una letra; las que solo son largas, cualquier nombre); largas: { nombre: clave }.
// Devuelve { o, op, orden }: o[clave] = la última (o true), o['_' + clave] = todas; orden = [[clave, valor]…].
// enOrden: las opciones solo antes del primer operando (POSIXLY_CORRECT o «+» en getopt).
function opciones(u, args, spec, largas = {}, { estado = 1, enOrden = false } = {}) {
  const o = {}, op = [], orden = [];
  const poner = (c, v) => { o[c] = v; (o['_' + c] ??= []).push(v); orden.push([c, v]); };
  let fin = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (fin || a === '-' || a[0] !== '-' || a.length < 2) { op.push(a); if (enOrden) fin = true; continue; }
    if (a === '--') { fin = true; continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('=');
      let nom = i < 0 ? a.slice(2) : a.slice(2, i);
      if (!Object.hasOwn(largas, nom)) {
        const cand = Object.keys(largas).filter((x) => x.startsWith(nom));
        if (!cand.length) falla(`unrecognized option '${i < 0 ? a : a.slice(0, i)}'`, estado);
        if (new Set(cand.map((x) => largas[x])).size > 1) falla(`option '${a}' is ambiguous; possibilities:${cand.map((x) => " '--" + x + "'").join('')}`, estado);
        nom = cand[0];
      }
      const c = largas[nom], tipo = spec[c];
      if (tipo === 'valor') {
        const v = i < 0 ? args[++k] : a.slice(i + 1);
        if (v === undefined) falla(`option '--${nom}' requires an argument`, estado);
        poner(c, v);
      } else if (tipo === 'opcional') poner(c, i < 0 ? true : a.slice(i + 1));
      else {
        if (i >= 0) falla(`option '--${nom}' doesn't allow an argument`, estado);
        poner(c, true);
      }
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (!Object.hasOwn(spec, c) || c.length !== 1) falla(`invalid option -- '${c}'`, estado);
      if (spec[c] === 'valor') {
        let v = a.slice(j + 1);
        if (!v) { k++; if (k >= args.length) falla(`option requires an argument -- '${c}'`, estado); v = args[k]; }
        poner(c, v);
        break;
      }
      if (spec[c] === 'opcional') { poner(c, a.length > j + 1 ? a.slice(j + 1) : true); break; }
      poner(c, true);
    }
  }
  return { o, op, orden };
}

// Todos los ficheros (o '-') juntos, como cadena de bytes; los que no se pueden leer dan su error y ok = false
function* leerTodos(u, fs, msg) {
  let s = '', ok = true;
  for (const f of fs) {
    const b = yield* bytes(u, f, msg ? { msg } : undefined);
    if (b === null) { ok = false; continue; }
    s += bin(b);
  }
  return { s, ok };
}

// Un número entero sin signo de una opción (como xstrtoumax): null si no lo es
const natural = (v) => (/^\+?\d+$/.test(String(v).trim()) ? Number(String(v).trim()) : null);

// Cuántas líneas o bytes necesita la orden que viene después en la tubería (yes y shuf -r no acaban nunca: con
// `| head -n N` basta con N líneas). u.siguiente es el argv de esa orden (bash.js); null si no se sabe.
function topeSiguiente(u) {
  const a = u.siguiente;
  if (!a || a[0] !== 'head') return null;
  let n = 10, c = null, ficheros = 0;
  const num = (v) => {
    const m = /^(\d+)([a-zA-Z]*)$/.exec(String(v));
    if (!m) return null;
    const suf = { '': 1, b: 512, kB: 1e3, K: 1024, KiB: 1024, k: 1024, MB: 1e6, M: 2 ** 20, MiB: 2 ** 20, GB: 1e9, G: 2 ** 30, GiB: 2 ** 30 }[m[2]];
    return suf ? Number(m[1]) * suf : null;
  };
  for (let k = 1; k < a.length; k++) {
    const x = a[k];
    let v;
    if (/^-\d+$/.test(x)) { n = Number(x.slice(1)); c = null; continue; }
    if (x === '-n' || x === '--lines') v = ['n', a[++k]];
    else if (x === '-c' || x === '--bytes') v = ['c', a[++k]];
    else if (x.startsWith('--lines=')) v = ['n', x.slice(8)];
    else if (x.startsWith('--bytes=')) v = ['c', x.slice(8)];
    else if (/^-[qvz]*n./.test(x)) v = ['n', x.slice(x.indexOf('n') + 1)];
    else if (/^-[qvz]*c./.test(x)) v = ['c', x.slice(x.indexOf('c') + 1)];
    else if (x[0] === '-' && x !== '-') continue;
    else { if (x !== '-') ficheros++; continue; }
    const m = num(v[1]);
    if (m === null) return null;           // -n -3 (todas menos las últimas) o algo raro: no se sabe
    if (v[0] === 'n') { n = m; c = null; } else c = m;
  }
  if (ficheros) return { lineas: 1 };    // head lee sus ficheros, no la tubería
  return c !== null ? { bytes: c } : { lineas: n };
}
// Lo que saca una orden sin fin cuando no se sabe cuánto hace falta (y lo apunta por la salida de errores)
const TOPE_SIN_FIN = 64 * 1024;

// ---------------------------------------------------------------- expand, unexpand (expand-common.c de coreutils)
class Paradas {
  constructor() { this.lista = []; this.extender = 0; this.incremento = 0; this.tam = 0; }
  leer(s) {
    let hay = false, v = 0, ext = false, inc = false;
    const poner = () => {
      if (ext) { if (this.extender) falla("'/' specifier only allowed with the last value"); this.extender = v; }
      else if (inc) { if (this.incremento) falla("'+' specifier only allowed with the last value"); this.incremento = v; }
      else this.lista.push(v);
    };
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === ',' || c === ' ' || c === '\t') { if (hay) poner(); hay = false; }
      else if (c === '/') { if (hay) falla(`'/' specifier not at start of number: ${q(s.slice(i))}`); ext = true; inc = false; }
      else if (c === '+') { if (hay) falla(`'+' specifier not at start of number: ${q(s.slice(i))}`); inc = true; ext = false; }
      else if (c >= '0' && c <= '9') {
        if (!hay) { v = 0; hay = true; }
        v = v * 10 + (c.charCodeAt(0) - 48);
        if (v > MAX) falla(`tab stop is too large ${q(s.slice(i))}`);
      } else falla(`tab size contains invalid character(s): ${q(s.slice(i))}`);
    }
    if (hay) poner();
  }
  fin() {
    let prev = 0;
    for (const t of this.lista) {
      if (t === 0) falla('tab size cannot be 0');
      if (t <= prev) falla('tab sizes must be ascending');
      prev = t;
    }
    if (this.incremento && this.extender) falla("'/' specifier is mutually exclusive with '+'");
    if (!this.lista.length) this.tam = this.extender || this.incremento || 8;
    else if (this.lista.length === 1 && !this.extender && !this.incremento) this.tam = this.lista[0];
    else this.tam = 0;
  }
  // la parada siguiente a la columna col (st.i: por dónde va en la lista); null si ya no hay más
  sig(col, st) {
    if (this.tam) return col + (this.tam - (col % this.tam));
    for (; st.i < this.lista.length; st.i++) if (col < this.lista[st.i]) return this.lista[st.i];
    if (this.extender) return col + (this.extender - (col % this.extender));
    if (this.incremento) { const fin = this.lista[this.lista.length - 1]; return col + (this.incremento - ((col - fin) % this.incremento)); }
    return null;
  }
}

// Las opciones de expand (-i, -t LISTA, -N…) y unexpand (-a, -t, --first-only, -N, -,)
function tabsOpciones(u, args, des) {
  const P = new Paradas();
  let todo = !des, primera = false, obs = '';
  const ops = [];
  const largas = des ? { all: 'a', 'first-only': 'F', tabs: 't' } : { initial: 'i', tabs: 't' };
  let fin = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (fin || a === '-' || a[0] !== '-') { ops.push(a); continue; }
    if (a === '--') { fin = true; continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('=');
      let nom = i < 0 ? a.slice(2) : a.slice(2, i);
      const cand = Object.keys(largas).filter((x) => x.startsWith(nom));
      if (!Object.hasOwn(largas, nom)) { if (cand.length !== 1) falla(cand.length ? `option '${a}' is ambiguous` : `unrecognized option '${a}'`); nom = cand[0]; }
      const c = largas[nom];
      if (c === 't') { const v = i < 0 ? args[++k] : a.slice(i + 1); if (v === undefined) falla(`option '--tabs' requires an argument`); P.leer(v); if (des) todo = true; }
      else if (i >= 0) falla(`option '--${nom}' doesn't allow an argument`);
      else if (c === 'i') todo = false;
      else if (c === 'a') todo = true;
      else primera = true;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (c === 't') {
        let v = a.slice(j + 1);
        if (!v) { k++; if (k >= args.length) falla(`option requires an argument -- 't'`); v = args[k]; }
        P.leer(v);
        if (des) todo = true;
        break;
      }
      if (!des && c === 'i') { todo = false; continue; }
      if (des && c === 'a') { todo = true; continue; }
      if (c >= '0' && c <= '9' && !des) { P.leer(a.slice(j)); break; }   // -4,8: el resto es una lista
      if (des && ((c >= '0' && c <= '9') || c === ',')) { obs += c; continue; }
      falla(`invalid option -- '${c}'`);
    }
  }
  if (obs) P.leer(obs);
  if (primera) todo = false;
  P.fin();
  return { P, todo, ops: ops.length ? ops : ['-'] };
}

TEXTO.expand = function* (u, args) {
  const { P, todo, ops } = tabsOpciones(u, args, false);
  const { s, ok } = yield* leerTodos(u, ops);
  let out = '', col = 0, conv = true;
  const st = { i: 0 };
  for (let k = 0; k < s.length; k++) {
    let c = s[k];
    if (conv) {
      if (c === '\t') {
        let sig = P.sig(col, st);
        if (sig === null) sig = col + 1;
        out += ' '.repeat(sig - col);
        col = sig;
        continue;
      }
      if (c === '\b') { if (col) col--; if (st.i) st.i--; }
      else col++;
      conv = todo || c === ' ';
    }
    out += c;
    if (c === '\n') { col = 0; st.i = 0; conv = true; }
  }
  sacar(u, out);
  return u.st(ok ? 0 : 1);
};

TEXTO.unexpand = function* (u, args) {
  const { P, todo, ops } = tabsOpciones(u, args, true);
  const { s, ok } = yield* leerTodos(u, ops);
  let out = '';
  let conv, col, st, unoAntes, prevBlanco, pend;
  const nueva = () => { conv = true; col = 0; st = { i: 0 }; unoAntes = false; prevBlanco = true; pend = []; };
  nueva();
  for (let k = 0; k <= s.length; k++) {
    let c = k < s.length ? s[k] : null;        // null: el final (vacía los blancos pendientes)
    if (conv) {
      const blanco = c === ' ' || c === '\t';
      if (blanco) {
        const sig = P.sig(col, st);
        if (sig === null) conv = false;
        else {
          if (c === '\t') { col = sig; if (pend.length) pend[0] = '\t'; }
          else {
            col++;
            if (!(prevBlanco && col === sig)) {
              if (col === sig) unoAntes = true;
              pend.push(c);
              prevBlanco = true;
              continue;
            }
            pend[0] = c = '\t';
          }
          pend.length = unoAntes ? 1 : 0;   // fuera los pendientes, salvo uno justo antes de la parada anterior
        }
      } else if (c === '\b') { if (col) col--; if (st.i) st.i--; }
      else col++;
      if (pend.length) {
        if (pend.length > 1 && unoAntes) pend[0] = '\t';
        out += pend.join('');
        pend = [];
        unoAntes = false;
      }
      prevBlanco = blanco;
      conv = conv && (todo || blanco);
    }
    if (c === null) break;
    out += c;
    if (c === '\n') nueva();
  }
  sacar(u, out);
  return u.st(ok ? 0 : 1);
};

// ---------------------------------------------------------------- fmt (fmt.c de coreutils: el reparto óptimo de Knuth)
TEXTO.fmt = function* (u, args) {
  let a = args;
  let ancho = null;
  if (a.length && /^-\d/.test(a[0])) { ancho = a[0].slice(1); a = a.slice(1); }   // -ANCHO, solo la primera
  const { o, op } = opciones(u, a, { c: true, p: 'valor', s: true, t: true, u: true, w: 'valor', g: 'valor' },
    { 'crown-margin': 'c', prefix: 'p', 'split-only': 's', 'tagged-paragraph': 't', 'uniform-spacing': 'u', width: 'w', goal: 'g' });
  for (const x of a) if (/^-\d/.test(x) && x !== '-') falla(`invalid option -- ${x[1]}; -WIDTH is recognized only when it is the first\noption; use -w N instead`);
  if (o.w !== undefined) ancho = o.w;
  const F = { corona: !!o.c, etiqueta: !!o.t, partir: !!o.s, uniforme: !!o.u, ancho: 75, meta: 0, prefijo: '', prefLead: 0, prefLen: 0, prefFull: 0 };
  if (ancho !== null) {
    const v = natural(ancho);
    if (v === null || v > 2500) falla(`invalid width: ${q(ancho)}`);
    F.ancho = v;
  }
  if (o.g !== undefined) {
    const v = natural(o.g);
    if (v === null || v > F.ancho) falla(`invalid width: ${q(o.g)}`);
    F.meta = v;
    if (ancho === null) F.ancho = v + 10;
  } else F.meta = Math.floor((F.ancho * (2 * (100 - 7) + 1)) / 200);
  if (o.p !== undefined) {
    let p = aBin(o.p);
    let lead = 0;
    while (p[lead] === ' ') lead++;
    p = p.slice(lead);
    F.prefLead = lead;
    F.prefFull = p.length;
    F.prefijo = p.replace(/ +$/, '');
    F.prefLen = F.prefijo.length;
  }
  let ok = true, out = '';
  for (const f of op.length ? op : ['-']) {
    const b = yield* bytes(u, f, { msg: (x, m) => `fmt: cannot open ${q(x)} for reading: ${m}\n` });
    if (b === null) { ok = false; continue; }
    out += formatear(bin(b), F);
  }
  sacar(u, out);
  return u.st(ok ? 0 : 1);
};

// Un fichero entero con fmt; devuelve la salida
function formatear(s, F) {
  const MAXWORDS = 1000, MAXCHARS = 5000, TABW = 8, EOF = null;
  const EQ = (n) => n * n, SHORT = (n) => EQ(n * 10), RAGGED = (n) => SHORT(n) / 2;
  const LINE_COST = EQ(70), WIDOW = (n) => Math.trunc(EQ(200) / (n + 2)), ORPHAN = (n) => Math.trunc(EQ(150) / (n + 2));
  const SENTENCE_BONUS = EQ(50), NOBREAK_COST = EQ(600), PAREN_BONUS = EQ(40), PUNCT_BONUS = EQ(40), LINE_CREDIT = EQ(3);
  const MAXCOST = MAX;
  let pos = 0, out = '';
  const getc = () => (pos < s.length ? s[pos++] : EOF);
  const isspace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\v' || c === '\f' || c === '\r';
  const ispunct = (c) => /[!-/:-@[-`{-~]/.test(c);
  let tabs = false, inCol = 0, outCol = 0, prefixIndent = 0, firstIndent = 0, otherIndent = 0, nextChar = EOF, nextPrefixIndent = 0, lastLineLength = 0;
  // las palabras del párrafo: {text, length, space, paren, period, punct, final, lineLength, bestCost, nextBreak (índice)}
  let words = [], wlen = 0, nchars = 0;   // wlen: word_limit (índice); nchars: lo que ocupan en parabuf
  const nuevaPalabra = () => ({ text: '', length: 0, space: 0, paren: false, period: false, punct: false, final: false, lineLength: 0, bestCost: 0, nextBreak: 0 });
  const putchar = (c) => { out += c; };
  const putSpace = (space) => {
    const meta = outCol + space;
    if (tabs) {
      const tt = Math.floor(meta / TABW) * TABW;
      if (outCol + 1 < tt) while (outCol < tt) { putchar('\t'); outCol = (Math.floor(outCol / TABW) + 1) * TABW; }
    }
    while (outCol < meta) { putchar(' '); outCol++; }
  };
  const getSpace = (c) => {
    for (;;) {
      if (c === ' ') inCol++;
      else if (c === '\t') { tabs = true; inCol = (Math.floor(inCol / TABW) + 1) * TABW; }
      else return c;
      c = getc();
    }
  };
  const getPrefix = () => {
    inCol = 0;
    let c = getSpace(getc());
    if (F.prefLen === 0) nextPrefixIndent = F.prefLead < inCol ? F.prefLead : inCol;
    else {
      nextPrefixIndent = inCol;
      for (const pc of F.prefijo) {
        if (c !== pc) return c;
        inCol++;
        c = getc();
      }
      c = getSpace(c);
    }
    return c;
  };
  const copyRest = (c) => {
    outCol = 0;
    if (inCol > nextPrefixIndent || (c !== '\n' && c !== EOF)) {
      putSpace(nextPrefixIndent);
      for (let i = 0; outCol !== inCol && i < F.prefijo.length; outCol++) putchar(F.prefijo[i++]);
      if (c !== EOF && c !== '\n') putSpace(inCol - outCol);
      if (c === EOF && inCol >= nextPrefixIndent + F.prefLen) putchar('\n');
    }
    while (c !== '\n' && c !== EOF) { putchar(c); c = getc(); }
    return c;
  };
  const samePara = (c) => nextPrefixIndent === prefixIndent && inCol >= nextPrefixIndent + F.prefFull && c !== '\n' && c !== EOF;
  const setOtherIndent = (same) => {
    if (F.partir) otherIndent = firstIndent;
    else if (F.corona) otherIndent = same ? inCol : firstIndent;
    else if (F.etiqueta) {
      if (same && inCol !== firstIndent) otherIndent = inCol;
      else if (otherIndent === firstIndent) otherIndent = firstIndent === 0 ? 3 : 0;
    } else otherIndent = firstIndent;
  };
  const checkPunct = (w) => {
    const t = w.text;
    w.paren = "(['`\"".includes(t[0]);
    w.punct = ispunct(t[t.length - 1]);
    let f = t.length - 1;
    while (f > 0 && ")]'\"".includes(t[f])) f--;
    w.period = '.?!'.includes(t[f]);
  };
  const baseCost = (i) => {
    let cost = LINE_COST;
    const w = words[i];
    if (i > 0) {
      const p = words[i - 1];
      if (p.period) { if (p.final) cost -= SENTENCE_BONUS; else cost += NOBREAK_COST; }
      else if (p.punct) cost -= PUNCT_BONUS;
      else if (i > 1 && words[i - 2].final) cost += WIDOW(p.length);
    }
    if (w.paren) cost -= PAREN_BONUS;
    else if (w.final) cost += ORPHAN(w.length);
    return cost;
  };
  const lineCost = (next, len) => {
    if (next === wlen) return 0;
    let cost = SHORT(F.meta - len);
    if (words[next].nextBreak !== wlen) cost += RAGGED(len - words[next].lineLength);
    return cost;
  };
  const fmtParagraph = () => {
    words[wlen] ??= nuevaPalabra();
    const lim = words[wlen];
    lim.bestCost = 0;
    const saved = lim.length;
    lim.length = F.ancho;
    for (let start = wlen - 1; start >= 0; start--) {
      let best = MAXCOST;
      let len = start === 0 ? firstIndent : otherIndent;
      let w = start;
      len += words[w].length;
      do {
        w++;
        let wcost = lineCost(w, len) + words[w].bestCost;
        if (start === 0 && lastLineLength > 0) wcost += RAGGED(len - lastLineLength);
        if (wcost < best) { best = wcost; words[start].nextBreak = w; words[start].lineLength = len; }
        if (w === wlen) break;
        len += words[w - 1].space + words[w].length;
      } while (len <= F.ancho);   // coreutils 9: una línea puede llegar justo al ancho
      words[start].bestCost = best + baseCost(start);
    }
    lim.length = saved;
  };
  const putLine = (i, indent) => {
    outCol = 0;
    putSpace(prefixIndent);
    out += F.prefijo;
    outCol += F.prefLen;
    putSpace(indent - outCol);
    const fin = words[i].nextBreak - 1;
    for (; i !== fin; i++) { out += words[i].text; outCol += words[i].length; putSpace(words[i].space); }
    out += words[i].text;
    outCol += words[i].length;
    lastLineLength = outCol;
    putchar('\n');
  };
  const putParagraph = (finish) => {
    putLine(0, firstIndent);
    for (let w = words[0].nextBreak; w !== finish; w = words[w].nextBreak) putLine(w, otherIndent);
  };
  const flushParagraph = () => {
    if (wlen === 0) {   // todo es una palabra: fuera tal cual
      const w = words[0];
      out += w.text;
      w.text = '';
      nchars = 0;
      return;
    }
    fmtParagraph();
    let split = wlen, bestBreak = MAXCOST;
    for (let w = words[0].nextBreak; w !== wlen; w = words[w].nextBreak) {
      const d = words[w].bestCost - words[words[w].nextBreak].bestCost;
      if (d < bestBreak) { split = w; bestBreak = d; }
      if (bestBreak <= MAXCOST - LINE_CREDIT) bestBreak += LINE_CREDIT;
    }
    putParagraph(split);
    words = words.slice(split);
    wlen -= split;
    nchars = 0;
    for (let i = 0; i <= wlen && i < words.length; i++) nchars += words[i].text.length;
  };
  const getLine = (c) => {
    do {
      words[wlen] = nuevaPalabra();
      let w = words[wlen];
      let t = '';
      do {
        if (nchars === MAXCHARS) {
          w.text = t;
          setOtherIndent(true);
          flushParagraph();
          w = words[wlen];
          t = w.text;
        }
        t += c;
        nchars++;
        c = getc();
      } while (c !== EOF && !isspace(c));
      w.text = t;
      w.length = t.length;
      inCol += w.length;
      checkPunct(w);
      const start = inCol;
      c = getSpace(c);
      w.space = inCol - start;
      w.final = c === EOF || (w.period && (c === '\n' || w.space > 1));
      if (c === '\n' || c === EOF || F.uniforme) w.space = w.final ? 2 : 1;
      if (wlen === MAXWORDS - 2) { setOtherIndent(true); flushParagraph(); }
      wlen++;
    } while (c !== '\n' && c !== EOF);
    return getPrefix();
  };
  const getParagraph = () => {
    lastLineLength = 0;
    let c = nextChar;
    while (c === '\n' || c === EOF || nextPrefixIndent < F.prefLead || inCol < nextPrefixIndent + F.prefFull) {
      c = copyRest(c);
      if (c === EOF) { nextChar = EOF; return false; }
      putchar('\n');
      c = getPrefix();
    }
    prefixIndent = nextPrefixIndent;
    firstIndent = inCol;
    words = [];
    wlen = 0;
    nchars = 0;
    c = getLine(c);
    setOtherIndent(samePara(c));
    if (F.partir) { /* nada */ }
    else if (F.corona) {
      if (samePara(c)) do c = getLine(c); while (samePara(c) && inCol === otherIndent);
    } else if (F.etiqueta) {
      if (samePara(c) && inCol !== firstIndent) do c = getLine(c); while (samePara(c) && inCol === otherIndent);
    } else while (samePara(c) && inCol === otherIndent) c = getLine(c);
    words[wlen - 1].period = words[wlen - 1].final = true;
    nextChar = c;
    return true;
  };
  nextChar = getPrefix();
  while (getParagraph()) {
    fmtParagraph();
    putParagraph(wlen);
  }
  return out;
}

// ---------------------------------------------------------------- colrm (util-linux)
TEXTO.colrm = function* (u, args) {
  const a = args.filter((x) => x !== '--');
  const num = (v, que) => { if (!/^\d+$/.test(v)) falla(`invalid ${que} argument: ${q(v)}`); return Number(v); };
  const first = a.length > 0 ? num(a[0], 'first') : 0;
  const last = a.length > 1 ? num(a[1], 'second') : Infinity;
  if (a.length > 2) falla('bad usage');
  const s = bin(u.entradaBytes());
  let out = '', k = 0;
  const getc = () => (k < s.length ? s[k++] : null);
  const ancho = (c) => (c >= ' ' && c < '\x7f' ? 1 : 0);
  const malo = () => { sacar(u, out); falla('fgetwc() failed: Invalid or incomplete multibyte or wide character'); };
  // una línea; false al final de la entrada
  const linea = () => {
    let ct = 0, w = 0, c;
    for (;;) {
      c = getc();
      if (c === null) return false;
      if (c >= '\x80') malo();
      if (c === '\t') w = ((ct + 8) & ~7) - ct;
      else if (c === '\b') w = (ct ? ct - 1 : 0) - ct;
      else w = ancho(c);
      ct += w;
      if (c === '\n') { out += c; ct = 0; continue; }
      if (!first || ct < first) { out += c; continue; }
      break;
    }
    for (let i = ct - w + 1; i < first; i++) out += ' ';
    while (ct < last) {
      c = getc();
      if (c === null) return false;
      if (c >= '\x80') malo();
      if (c === '\n') { out += c; return true; }
      if (c === '\t') ct = (ct + 8) & ~7;
      else if (c === '\b') ct = ct ? ct - 1 : 0;
      else ct += ancho(c);
    }
    // las columnas más allá de «last» que se comió el último quedan como espacios (antes del siguiente)
    let relleno = false;
    for (;;) {
      c = getc();
      if (c === null) return false;
      if (c >= '\x80') malo();
      if (!relleno && last < ct) { for (let i = last; i < ct; i++) out += ' '; relleno = true; }
      out += c;
      if (c === '\n') return true;
    }
  };
  while (linea());
  sacar(u, out);
  return u.st(0);
};

// ---------------------------------------------------------------- col (util-linux)
TEXTO.col = function* (u, args) {
  const { o, orden } = opciones(u, args, { b: true, f: true, h: true, x: true, l: 'valor', p: true, H: true, V: true },
    { 'no-backspaces': 'b', fine: 'f', tabs: 'h', spaces: 'x', lines: 'l', pass: 'p', help: 'H', version: 'V' });
  let tabular = true;   // -h y -x: vale la última
  for (const [c] of orden) {
    if (c === 'h') tabular = true;
    if (c === 'x') tabular = false;
  }
  if (o.l !== undefined && natural(o.l) === null) falla(`bad -l argument: ${q(o.l)}`);
  const s = bin(u.entradaBytes());
  // las líneas (en medias líneas: una línea entera son 2), cada una con sus caracteres {col, ch, set}
  const lineas = new Map();
  let cur = 0, col = 0, set = 0, maxL = 0, minL = 0;
  const poner = (ch) => {
    if (!lineas.has(cur)) lineas.set(cur, []);
    lineas.get(cur).push({ col, ch, set });
    col++;
    if (cur > maxL) maxL = cur;
  };
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    switch (c) {
      case '\b': if (col > 0) col--; break;
      case '\r': col = 0; break;
      case '\n': cur += 2; col = 0; break;
      case '\v': cur -= 2; break;                // tabulador vertical: una línea hacia atrás
      case '\x0e': set = 1; break;               // SO
      case '\x0f': set = 0; break;               // SI
      case ' ': col++; break;
      case '\t': col = (col | 7) + 1; break;
      case '\x1b': k++; break;                   // ESC y lo que le sigue: fuera (así lo hace util-linux 2.42)
      default:
        if (c < ' ' || c === '\x7f') { if (o.p) poner(c); break; }
        poner(c);
    }
    if (cur < minL) minL = cur;
    if (cur > maxL && c === '\n') { /* la línea en curso aún vacía */ }
  }
  let out = '', ultSet = 0;
  const PUT = (x) => { out += x; };
  const fin = cur;   // la línea donde se queda el cursor: se escriben las de antes
  let pendientes = 0;   // saltos de línea por escribir
  for (let L = Math.min(minL, 0); L < Math.max(fin, maxL + 1); L++) {
    const cs = lineas.get(L);
    if (L % 2 !== 0 && cs && !o.f) {   // media línea sin -f: a la línea siguiente
      const sig = lineas.get(L + 1) ?? [];
      lineas.set(L + 1, [...cs, ...sig]);
      continue;
    }
    if (L % 2 !== 0 && !cs) continue;
    if (cs && cs.length) {
      for (let i = 0; i < pendientes; i++) PUT('\n');
      pendientes = 0;
      const ord = [...cs].sort((a, b) => a.col - b.col);   // estable: los de una columna, en su orden
      let last = 0;
      for (let i = 0; i < ord.length;) {
        const este = ord[i].col;
        let j = i;
        while (j < ord.length && ord[j].col === este) j++;
        let grupo = ord.slice(i, j);
        if (o.b) grupo = [grupo[grupo.length - 1]];
        if (este > last) {
          let n = este - last;
          if (tabular && n > 1) {
            let nt = Math.floor(((last % 8) + n) / 8);
            if (nt) { n -= nt * 8 - (last % 8); while (nt-- > 0) PUT('\t'); }
          }
          while (n-- > 0) PUT(' ');
          last = este;
        }
        grupo.forEach((x, g) => {
          if (x.set !== ultSet) { PUT(x.set ? '\x0e' : '\x0f'); ultSet = x.set; }
          PUT(x.ch);
          if (g < grupo.length - 1) PUT('\b');
        });
        last++;
        i = j;
      }
    }
    if (L % 2 === 0 || o.f) pendientes += L % 2 === 0 ? 1 : 0;
  }
  if (ultSet) PUT('\x0f');
  if (pendientes && out) for (let i = 0; i < pendientes; i++) PUT('\n');
  else if (pendientes && !out) for (let i = 0; i < pendientes; i++) PUT('\n');
  sacar(u, out);
  return u.st(0);
};

// ---------------------------------------------------------------- look (util-linux)
TEXTO.look = function* (u, args) {
  const { o, op } = opciones(u, args, { a: true, d: true, f: true, t: 'valor', V: true, h: true },
    { alternative: 'a', alphanum: 'd', ignore: 'f', terminate: 't', version: 'V', help: 'h' });
  let fichero = o.a ? '/usr/share/dict/web2' : '/usr/share/dict/words';
  let dflag = !!o.d, fflag = !!o.f;
  let cadena;
  if (op.length === 2) { cadena = op[0]; fichero = op[1]; }
  else if (op.length === 1) { dflag = fflag = true; cadena = op[0]; }
  else falla('bad usage');
  cadena = aBin(cadena);
  if (o.t !== undefined && o.t !== '') { const t = aBin(o.t)[0]; const p = cadena.indexOf(t); if (p >= 0) cadena = cadena.slice(0, p + 1); }
  const b = yield* bytes(u, fichero, { msg: (x, m) => `look: ${x}: ${m}\n` });
  if (b === null) return u.st(1);
  const t = bin(b);
  const alnumBlanco = (c) => /[A-Za-z0-9 \t]/.test(c);
  if (dflag) cadena = [...cadena].filter(alnumBlanco).join('');
  const n = cadena.length;
  const baja = (x) => x.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const cad = fflag ? baja(cadena) : cadena;
  const LESS = -1, EQUAL = 0, GREATER = 1;
  // compara la cadena con la línea que empieza en p (hasta «back»)
  const comparar = (p, back) => {
    let r = '', i = n;
    while (p < back && t[p] !== '\n' && i) {
      if (!dflag || alnumBlanco(t[p])) { r += t[p]; i--; }
      p++;
    }
    const x = fflag ? baja(r) : r;
    for (let k = 0; k < n; k++) {
      const a = k < x.length ? x.charCodeAt(k) : 0, c = cad.charCodeAt(k);
      if (a !== c) return a > c ? LESS : GREATER;
      if (a === 0) break;
    }
    return EQUAL;
  };
  const saltar = (p, back) => { while (p < back && t[p++] !== '\n'); return p; };
  let front = 0, back = t.length;
  let p = saltar(front + Math.floor((back - front) / 2), back);
  while (p < back && back > front) {
    if (comparar(p, back) === GREATER) front = p; else back = p;
    p = saltar(front + Math.floor((back - front) / 2), back);
  }
  back = t.length;
  let hallado = null;
  while (front < back) {
    const r = comparar(front, back);
    if (r === EQUAL) { hallado = front; break; }
    if (r === LESS) break;
    front = saltar(front, back);
  }
  if (hallado === null) return u.st(1);
  let out = '';
  front = hallado;
  while (front < back && comparar(front, back) === EQUAL) {
    const fin = t.indexOf('\n', front);
    const e = fin < 0 ? back : fin + 1;
    out += t.slice(front, e);
    front = e;
  }
  sacar(u, out);
  return u.st(0);
};

// ---------------------------------------------------------------- tsort (el algoritmo T de Knuth, como coreutils)
TEXTO.tsort = function* (u, args) {
  const { op } = opciones(u, args, {}, {});
  if (op.length > 1) falla(`extra operand ${q(op[1])}`);
  const f = op[0] ?? '-';
  const b = yield* bytes(u, f);
  if (b === null) return u.st(1);
  const toks = bin(b).split(/[ \t\n]+/).filter((x) => x !== '');
  if (toks.length % 2) falla(`${f}: input contains an odd number of tokens`);
  const items = new Map();
  const item = (s) => { let it = items.get(s); if (!it) { it = { str: s, count: 0, top: [], qlink: null, hecho: false }; items.set(s, it); } return it; };
  for (let i = 0; i < toks.length; i += 2) {
    const j = item(toks[i]), k = item(toks[i + 1]);
    if (j !== k) { k.count++; j.top.push(k); }   // GNU los pone delante: aquí al final, y se recorren al revés
  }
  // el árbol de GNU se recorre en orden: por bytes
  const orden = [...items.values()].sort((x, y) => (x.str < y.str ? -1 : x.str > y.str ? 1 : 0));
  let n = orden.length, out = '', ok = true;
  while (n > 0) {
    const cola = orden.filter((k) => k.count === 0 && !k.hecho);
    for (let h = 0; h < cola.length; h++) {
      const it = cola[h];
      out += it.str + '\n';
      it.hecho = true;
      n--;
      for (let x = it.top.length - 1; x >= 0; x--) { const s = it.top[x]; if (--s.count === 0) cola.push(s); }
    }
    if (n > 0) {
      u.err(`tsort: ${f}: input contains a loop:\n`);
      ok = false;
      // detect_loop de coreutils: sigue el grafo hacia atrás hasta volver a un elemento visto
      let loop = null;
      const detectar = (k) => {
        if (k.count <= 0) return false;
        if (loop === null) { loop = k; return false; }
        for (let i = k.top.length - 1; i >= 0; i--) {
          if (k.top[i] !== loop) continue;
          if (k.qlink) {
            while (loop) {
              const tmp = loop.qlink;
              u.err(deBinTexto(`tsort: ${loop.str}\n`));
              if (loop === k) { k.top[i].count--; k.top.splice(i, 1); break; }
              loop.qlink = null;
              loop = tmp;
            }
            while (loop) { const tmp = loop.qlink; loop.qlink = null; loop = tmp; }
            return true;
          }
          k.qlink = loop;
          loop = k;
          break;
        }
        return false;
      };
      do { for (const k of orden) if (!k.hecho && detectar(k)) break; } while (loop);
    }
  }
  sacar(u, out);
  return u.st(ok ? 0 : 1);
};

// ---------------------------------------------------------------- yes
TEXTO.yes = function* (u, args) {
  let a = args;
  if (a[0] === '--') a = a.slice(1);
  else for (const x of a) {
    if (x === '--') break;
    if (x.startsWith('-') && x.length > 1) falla(x.startsWith('--') ? `unrecognized option '${x}'` : `invalid option -- '${x[1]}'`);
  }
  const linea = (a.length ? a.join(' ') : 'y') + '\n';
  const tope = topeSiguiente(u);
  let veces;
  if (tope?.lineas !== undefined) veces = Math.max(1, Math.min(tope.lineas, 1 << 24));
  else if (tope?.bytes !== undefined) veces = Math.max(1, Math.ceil(Math.min(tope.bytes, 1 << 28) / linea.length));
  else {
    veces = Math.max(1, Math.floor(TOPE_SIN_FIN / linea.length));
    // fuera de una tubería (yes > f, o la última de la línea) lo dice; dentro, el tope es lo que lee la siguiente
    if (u.siguiente === undefined) u.err(`yes: there is no endless output here: ${veces} lines (use yes | head -n N)\n`);
  }
  u.out(linea.repeat(veces));
  return u.st(0);
};

// ---------------------------------------------------------------- factor (Pollard rho con BigInt)
function esPrimo(n) {
  if (n < 2n) return false;
  for (const p of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n]) { if (n === p) return true; if (n % p === 0n) return false; }
  let d = n - 1n, r = 0;
  while ((d & 1n) === 0n) { d >>= 1n; r++; }
  const pot = (b, e, m) => { let x = 1n; b %= m; while (e > 0n) { if (e & 1n) x = (x * b) % m; b = (b * b) % m; e >>= 1n; } return x; };
  for (const a of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n, 41n]) {
    if (a % n === 0n) continue;   // un testigo múltiplo de n no dice nada (41 es primo: sin esto, rho no acabaría)
    let x = pot(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    let comp = true;
    for (let i = 1; i < r; i++) { x = (x * x) % n; if (x === n - 1n) { comp = false; break; } }
    if (comp) return false;
  }
  return true;
}
function rho(n) {
  if (n % 2n === 0n) return 2n;
  const mcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
  for (let c = 1n; ; c++) {
    let x = 2n, y = 2n, d = 1n;
    const f = (v) => (v * v + c) % n;
    // Brent: de a trozos, multiplicando diferencias
    let q2 = 1n, ys = 2n, r = 1, m = 128;
    do {
      x = y;
      for (let i = 0; i < r; i++) y = f(y);
      let k = 0;
      do {
        ys = y;
        for (let i = 0; i < Math.min(m, r - k); i++) { y = f(y); q2 = (q2 * (x > y ? x - y : y - x)) % n; }
        d = mcd(q2, n);
        k += m;
      } while (k < r && d === 1n);
      r *= 2;
    } while (d === 1n);
    if (d === n) {
      do { ys = f(ys); d = mcd(x > ys ? x - ys : ys - x, n); } while (d === 1n);
    }
    if (d !== n) return d;
  }
}
function factores(n) {
  const r = [];
  for (const p of [2n, 3n, 5n, 7n, 11n, 13n]) while (n % p === 0n) { r.push(p); n /= p; }
  for (let p = 17n; p < 10000n && p * p <= n; p += 2n) while (n % p === 0n) { r.push(p); n /= p; }
  const pila = n > 1n ? [n] : [];
  while (pila.length) {
    const m = pila.pop();
    if (esPrimo(m)) { r.push(m); continue; }
    const d = rho(m);
    pila.push(d, m / d);
  }
  return r.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
TEXTO.factor = function* (u, args) {
  const { o, op } = opciones(u, args, { h: true }, { exponents: 'h' });
  let nums = op, ok = true, out = '';
  if (!nums.length) nums = bin(u.entradaBytes()).split(/[ \t\n\v\f\r]+/).filter((x) => x !== '');
  for (const x of nums) {
    const m = /^[ \t\n\v\f\r]*\+?(\d+)$/.exec(x);
    if (!m) { sacar(u, out); out = ''; u.err(`factor: ${q(x)} is not a valid positive integer\n`); ok = false; continue; }
    const n = BigInt(m[1]);
    let l = `${n}:`;
    const fs = n > 1n ? factores(n) : [];
    if (o.h) {
      for (let i = 0; i < fs.length;) { let j = i; while (j < fs.length && fs[j] === fs[i]) j++; l += ` ${fs[i]}${j - i > 1 ? '^' + (j - i) : ''}`; i = j; }
    } else for (const p of fs) l += ` ${p}`;
    out += l + '\n';
  }
  sacar(u, out);
  return u.st(ok ? 0 : 1);
};

// ---------------------------------------------------------------- expr (expr.c de coreutils, con BigInt)
TEXTO.expr = function* (u, args) {
  let a = args.map(aBin);
  if (a[0] === '--') a = a.slice(1);
  if (!a.length) falla('missing operand', 2);
  let k = 0;
  const err = (m) => falla(m, 2);
  const sig = (s) => { if (k < a.length && a[k] === s) { k++; return true; } return false; };
  const esEntero = (s) => /^-?\d+$/.test(s);
  const str = (v) => (typeof v === 'bigint' ? String(v) : v);
  const nulo = (v) => (typeof v === 'bigint' ? v === 0n : v === '' || /^-?0+$/.test(v));
  const arit = (v) => { if (typeof v === 'bigint') return v; if (esEntero(v)) return BigInt(v); return null; };
  const docolon = (sv, pv) => {
    const s = str(sv), p = str(pv);
    let re;
    try { re = new RegExp(posixRe(p, false), 'ys'); } catch (e) { err(e.message); }
    const nsub = (() => { let n = 0; for (let i = 0; i < p.length - 1; i++) if (p[i] === '\\') { if (p[i + 1] === '(') n++; i++; } return n; })();
    re.lastIndex = 0;
    const m = re.exec(s);
    if (m) return nsub > 0 ? (m[1] ?? '') : BigInt(m[0].length);
    return nsub > 0 ? '' : 0n;
  };
  const getsize = (v) => (v < 0n ? 0 : v >= BigInt(MAX) ? Infinity : Number(v));
  function e0(ev) {
    let l = e1(ev);
    while (sig('|')) {
      const r = e1(ev && nulo(l));
      if (nulo(l)) { l = r; if (nulo(l)) l = 0n; }
    }
    return l;
  }
  function e1(ev) {
    let l = e2(ev);
    while (sig('&')) {
      const r = e2(ev && !nulo(l));
      if (nulo(l) || nulo(r)) l = 0n;
    }
    return l;
  }
  function e2(ev) {
    let l = e3(ev);
    for (;;) {
      let op = null;
      for (const x of ['<', '<=', '=', '==', '!=', '>=', '>']) if (sig(x)) { op = x; break; }
      if (!op) return l;
      const r = e3(ev);
      let val = false;
      if (ev) {
        const ls = str(l), rs = str(r);
        let c;
        if (esEntero(ls) && esEntero(rs)) { const x = BigInt(ls), y = BigInt(rs); c = x < y ? -1 : x > y ? 1 : 0; }
        else c = ls < rs ? -1 : ls > rs ? 1 : 0;
        val = { '<': c < 0, '<=': c <= 0, '=': c === 0, '==': c === 0, '!=': c !== 0, '>=': c >= 0, '>': c > 0 }[op];
      }
      l = val ? 1n : 0n;
    }
  }
  function e3(ev) {
    let l = e4(ev);
    for (;;) {
      let mas;
      if (sig('+')) mas = true; else if (sig('-')) mas = false; else return l;
      const r = e4(ev);
      if (ev) {
        const x = arit(l), y = arit(r);
        if (x === null || y === null) err('non-integer argument');
        l = mas ? x + y : x - y;
      }
    }
  }
  function e4(ev) {
    let l = e5(ev);
    for (;;) {
      let op;
      if (sig('*')) op = '*'; else if (sig('/')) op = '/'; else if (sig('%')) op = '%'; else return l;
      const r = e5(ev);
      if (ev) {
        const x = arit(l), y = arit(r);
        if (x === null || y === null) err('non-integer argument');
        if (op !== '*' && y === 0n) err('division by zero');
        l = op === '*' ? x * y : op === '/' ? x / y : x % y;
      }
    }
  }
  function e5(ev) {
    let l = e6(ev);
    while (sig(':')) {
      const r = e6(ev);
      if (ev) l = docolon(l, r);
    }
    return l;
  }
  function e6(ev) {
    if (sig('+')) { if (k >= a.length) err(`syntax error: missing argument after ${q(a[k - 1])}`); return a[k++]; }
    if (sig('length')) { const r = e6(ev); return BigInt(str(r).length); }
    if (sig('match')) { const l = e6(ev); const r = e6(ev); return ev ? docolon(l, r) : l; }
    if (sig('index')) {
      const l = str(e6(ev)), r = str(e6(ev));
      for (let i = 0; i < l.length; i++) if (r.includes(l[i])) return BigInt(i + 1);
      return 0n;
    }
    if (sig('substr')) {
      const l = str(e6(ev)), i1 = arit(e6(ev)), i2 = arit(e6(ev));
      if (i1 === null || i2 === null) return '';
      const pos = getsize(i1), len = getsize(i2);
      if (l.length < pos || pos === 0 || len === 0 || len === Infinity) return '';
      return l.substr(pos - 1, Math.min(len, l.length - pos + 1));
    }
    return e7(ev);
  }
  function e7(ev) {
    if (k >= a.length) err(`syntax error: missing argument after ${q(a[k - 1])}`);
    if (sig('(')) {
      const v = e0(ev);
      if (sig(')')) return v;
      if (k >= a.length) err(`syntax error: expecting ')' after ${q(a[k - 1])}`);
      err(`syntax error: expecting ')' instead of ${q(a[k])}`);
    }
    if (sig(')')) err("syntax error: unexpected ')'");
    return a[k++];
  }
  const v = e0(true);
  if (k < a.length) err(`syntax error: unexpected argument ${q(a[k])}`);
  sacar(u, str(v) + '\n');
  return u.st(nulo(v) ? 1 : 0);
};

// ---------------------------------------------------------------- pr (pr.c de coreutils)
TEXTO.pr = function* (u, args) {
  const P = {
    columns: 1, explicit: false, across: false, parallel: false, storing: true, balance: false,
    linesPerPage: 66, header: 5, footer: 5, extremities: true, keepFF: false, formFeed: false,
    charsPerLine: 72, margin: 0, truncate: false, join: false, useSep: false, sep: '', colSep: ' ', lineSep: '\t',
    numbered: false, numSep: '\t', numChars: 5, startNum: 1, skipCount: true,
    untabify: false, inTab: '\t', inTabW: 8, tabify: false, outTab: '\t', outTabW: 8,
    esc: false, cntrl: false, double: false, customHeader: null, dateFormat: '%Y-%m-%d %H:%M',
    firstPage: 0, lastPage: Infinity, ignoreFailed: false,
  };
  let oldOptions = false, oldW = false, oldS = false, digitos = '';
  const ficheros = [];
  const numOpc = (v, min, msg) => { const n = /^[-+]?\d+$/.test(String(v).trim()) ? Number(v) : NaN; if (!(n >= min) || n > 2 ** 31 - 1) falla(`${msg}: ${q(v)}`); return n; };
  const opcArg = (arg, c) => {   // -e[CHAR[WIDTH]], -i…, -n…
    if (arg === '') falla(`'-${c}': Invalid argument: ${q(arg)}`);
    let car = null, num = null;
    if (!/^\d/.test(arg)) { car = arg[0]; arg = arg.slice(1); }
    if (arg) { if (!/^\d+$/.test(arg) || Number(arg) <= 0) falla(`'-${c}' extra characters or invalid number in the argument: ${q(arg)}`); num = Number(arg); }
    return [car, num];
  };
  const paginas = (v) => {
    const m = /^(\d+)(?::(\d+))?$/.exec(v);
    if (!m || Number(m[1]) === 0 || (m[2] !== undefined && Number(m[2]) < Number(m[1]))) return false;
    P.firstPage = Number(m[1]);
    if (m[2] !== undefined) P.lastPage = Number(m[2]);
    return true;
  };
  const columnas = (v) => { const n = natural(v); if (n === null || n < 1) falla(`invalid number of columns: ${q(v)}`); P.columns = n; P.explicit = true; };
  const largas = { pages: 'PAGES', columns: 'COLUMNS', across: 'a', 'show-control-chars': 'c', 'double-space': 'd', 'date-format': 'D',
    'expand-tabs': 'e', 'form-feed': 'F', header: 'h', 'output-tabs': 'i', 'join-lines': 'J', length: 'l', merge: 'm', 'number-lines': 'n',
    'first-line-number': 'N', indent: 'o', 'no-file-warnings': 'r', separator: 's', 'sep-string': 'S', 'omit-header': 't',
    'omit-pagination': 'T', 'show-nonprinting': 'v', width: 'w', 'page-width': 'W' };
  const conValor = new Set(['D', 'h', 'l', 'N', 'o', 'w', 'W', 'PAGES', 'COLUMNS']), opcional = new Set(['e', 'i', 'n', 's', 'S']);
  const aplicar = (c, v) => {
    if (c !== 'DIG' && digitos) { columnas(digitos); digitos = ''; }
    switch (c) {
      case 'PAGES': if (!paginas(v)) falla(`invalid page range ${q(v)}`); break;
      case 'COLUMNS': columnas(v); break;
      case 'a': P.across = true; P.storing = false; break;
      case 'b': P.balance = true; break;
      case 'c': P.cntrl = true; break;
      case 'd': P.double = true; break;
      case 'D': P.dateFormat = v; break;
      case 'e': if (v !== true) { const [ch, n] = opcArg(v, 'e'); if (ch !== null) P.inTab = ch; if (n !== null) P.inTabW = n; } P.untabify = true; break;
      case 'f': case 'F': P.formFeed = true; break;
      case 'h': P.customHeader = v; break;
      case 'i': if (v !== true) { const [ch, n] = opcArg(v, 'i'); if (ch !== null) P.outTab = ch; if (n !== null) P.outTabW = n; } P.tabify = true; break;
      case 'J': P.join = true; break;
      case 'l': P.linesPerPage = numOpc(v, 1, "'-l PAGE_LENGTH' invalid number of lines"); break;
      case 'm': P.parallel = true; P.storing = false; break;
      case 'n': P.numbered = true; if (v !== true) { const [ch, n] = opcArg(v, 'n'); if (ch !== null) P.numSep = ch; if (n !== null) P.numChars = n; } break;
      case 'N': P.skipCount = false; P.startNum = numOpc(v, -(2 ** 31), "'-N NUMBER' invalid starting line number"); break;
      case 'o': P.margin = numOpc(v, 0, "'-o MARGIN' invalid line offset"); break;
      case 'r': P.ignoreFailed = true; break;
      case 's': oldOptions = true; oldS = true; if (!P.useSep && v !== true) P.sep = v; break;
      case 'S': oldS = false; P.sep = ''; P.useSep = true; if (v !== true) P.sep = v; break;
      case 't': P.extremities = false; P.keepFF = true; break;
      case 'T': P.extremities = false; P.keepFF = false; break;
      case 'v': P.esc = true; break;
      case 'w': { oldOptions = true; oldW = true; const n = numOpc(v, 1, "'-w PAGE_WIDTH' invalid number of characters"); if (!P.truncate) P.charsPerLine = n; break; }
      case 'W': oldW = false; P.truncate = true; P.charsPerLine = numOpc(v, 1, "'-W PAGE_WIDTH' invalid number of characters"); break;
    }
  };
  let fin = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (fin || a === '-' || a[0] !== '-' || a.length < 2) {
      if (digitos) { columnas(digitos); digitos = ''; }
      if (!fin && P.firstPage === 0 && a[0] === '+' && paginas(a.slice(1))) continue;
      ficheros.push(a);
      continue;
    }
    if (a === '--') { fin = true; continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('=');
      let nom = i < 0 ? a.slice(2) : a.slice(2, i);
      if (!Object.hasOwn(largas, nom)) {
        const cand = Object.keys(largas).filter((x) => x.startsWith(nom));
        if (cand.length !== 1) falla(cand.length ? `option '${a}' is ambiguous` : `unrecognized option '${a}'`);
        nom = cand[0];
      }
      const c = largas[nom];
      if (conValor.has(c)) { const v = i < 0 ? args[++k] : a.slice(i + 1); if (v === undefined) falla(`option '--${nom}' requires an argument`); aplicar(c, v); }
      else if (opcional.has(c)) aplicar(c, i < 0 ? true : a.slice(i + 1));
      else aplicar(c, true);
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (c >= '0' && c <= '9') { digitos += c; continue; }
      if (digitos) { columnas(digitos); digitos = ''; }
      if (conValor.has(c)) { let v = a.slice(j + 1); if (!v) { k++; if (k >= args.length) falla(`option requires an argument -- '${c}'`); v = args[k]; } aplicar(c, v); break; }
      if (opcional.has(c)) { aplicar(c, a.length > j + 1 ? a.slice(j + 1) : true); break; }
      if (!'abcdfFJmrtTv'.includes(c)) falla(`invalid option -- '${c}'`);
      aplicar(c, true);
    }
  }
  if (digitos) columnas(digitos);
  if (P.firstPage === 0) P.firstPage = 1;
  if (P.parallel && P.explicit) falla('cannot specify number of columns when printing in parallel');
  if (P.parallel && P.across) falla('cannot specify both printing across and printing in parallel');
  if (oldOptions) {
    if (oldW) {
      if (P.parallel || P.explicit) { P.truncate = true; if (oldS) P.useSep = true; }
      else P.join = true;
    } else if (!P.useSep && oldS && (P.parallel || P.explicit)) {
      if (!P.truncate) { P.join = true; if (P.sep.length > 0) P.useSep = true; }
      else P.useSep = true;
    }
  }
  // los ficheros, como cadenas de bytes (null: no se pudo abrir)
  const lee = function* (f) {
    const b = yield* bytes(u, f, { msg: (x, m) => (P.ignoreFailed ? '' : `pr: ${x}: ${m}\n`) });
    if (b === null) return null;
    const nd = f === '-' ? null : u.fs.get(u.ruta(f));
    return { s: bin(b), pos: 0, nombre: f, mtime: nd?.mtime ?? null };
  };
  let out = '', fallo = false;
  const ahora = Date.now();
  if (!ficheros.length) out += prFicheros(P, [yield* lee('-')], ahora);
  else if (P.parallel) {
    const fs = [];
    for (const f of ficheros) { const x = yield* lee(f); if (x === null) fallo = true; else fs.push(x); }
    if (fs.length) out += prFicheros(P, fs, ahora);
  } else for (const f of ficheros) {
    const x = yield* lee(f);
    if (x === null) { fallo = true; continue; }
    out += prFicheros(P, [x], ahora);
  }
  sacar(u, out);
  return u.st(fallo ? 1 : 0);
};

// Uno (o varios en paralelo, -m) con las opciones P; devuelve la salida
function prFicheros(P0, fs, ahora) {
  const P = { ...P0 };
  const EOF = null, ANYWHERE = 0;
  const OPEN = 1, FF_FOUND = 2, ON_HOLD = 3, CLOSED = 4;
  let out = '';
  const putchar = (c) => { out += c; };
  // init_parameters
  let linesPerBody = P.linesPerPage - P.header - P.footer;
  if (linesPerBody <= 0) { P.extremities = false; P.keepFF = true; }
  if (!P.extremities) linesPerBody = P.linesPerPage;
  if (P.double) linesPerBody = Math.floor(linesPerBody / 2);
  let columns = P.columns;
  if (P.parallel) columns = fs.length;
  let storing = P.storing, balance = P.balance;
  if (storing) balance = true;
  let sepStr = P.sep, sepLen = P.sep.length, useSep = P.useSep, truncate = P.truncate, untabify = P.untabify, tabify = P.tabify;
  if (columns > 1) {
    if (!useSep) { sepStr = P.join ? P.lineSep : P.colSep; sepLen = 1; useSep = true; }
    else if (!P.join && sepLen === 1 && sepStr === '\t') sepStr = P.colSep;
    truncate = true;
    if (!(sepLen === 1 && sepStr === '\t')) untabify = true;   // con TAB de separador, los TAB de la entrada se quedan
    tabify = true;
  } else storing = false;
  if (P.join) truncate = false;
  let lineNumber = P.startNum, numberWidth = 0, usedByNumber = 0;
  if (P.numbered) {
    numberWidth = P.numSep === '\t' ? P.numChars + (8 - (P.numChars % 8)) : P.numChars + 1;
    if (P.parallel) usedByNumber = numberWidth;
  }
  const charsPerColumn = Math.floor((P.charsPerLine - usedByNumber - (columns - 1) * sepLen) / columns);
  if (charsPerColumn < 1) falla('page width too narrow');
  // las columnas
  const cols = [];
  for (let i = 0; i < columns; i++) {
    const f = P.parallel ? fs[i] : fs[0];
    cols.push({ f, status: f ? OPEN : CLOSED, linesStored: 0, linesToPrint: 0, startPosition: 0, numbered: false, currentLine: 0, fullPagePrinted: false, store: false });
  }
  let filesReady = P.parallel ? fs.length : 1;
  // la cabecera
  const fecha = (ms) => strftime(P.dateFormat, Math.floor(ms / 1000));
  const unFichero = !P.parallel && fs[0] && fs[0].nombre !== '-';
  const dateText = fecha(unFichero && fs[0].mtime != null ? fs[0].mtime : ahora);
  const fileText = P.customHeader !== null ? aBin(P.customHeader) : unFichero ? aBin(fs[0].nombre) : '';
  const headerAvail = P.charsPerLine - dateText.length - fileText.length;
  // estado de la salida
  let outPos = 0, inPos = 0, spacesNP = 0, paddingNP = 0, sepsNP = 0, padVert = false, alignEmpty = false, emptyLine = true, ffOnly = false;
  let printHeader = false, printFF = false, lastLine = false, pageNumber = 1;
  let buff = '';
  const lineVector = [], endVector = [];
  const getc = (c) => (c.f.pos < c.f.s.length ? c.f.s[c.f.pos++] : EOF);
  const ungetc = (c, ch) => { if (ch !== EOF) c.f.pos--; };
  const posAfterTab = (w, h) => h + (w - (h % w));
  const printWhite = () => {
    let h = outPos;
    const goal = h + spacesNP;
    let hn;
    while (goal - h > 1 && (hn = posAfterTab(P.outTabW, h)) <= goal) { putchar(P.outTab); h = hn; }
    while (++h <= goal) putchar(' ');
    outPos = goal;
    spacesNP = 0;
  };
  const padAcross = (position) => {
    if (tabify) spacesNP = position - outPos;
    else { let h = outPos; while (++h <= position) putchar(' '); outPos = position; }
  };
  const isprint = (c) => c >= ' ' && c < '\x7f';
  const printChar = (c) => {
    if (tabify) {
      if (c === ' ') { spacesNP++; return; }
      if (spacesNP > 0) printWhite();
      if (!isprint(c)) { if (c === '\b') outPos--; } else outPos++;
    }
    putchar(c);
  };
  const charFunc = (col, c) => { if (col.store) buff += c; else printChar(c); };
  const printHeaderF = () => {
    outPos = 0;
    padAcross(P.margin);
    printWhite();
    const pageText = `Page ${pageNumber}`;
    const avail = Math.max(0, headerAvail - pageText.length);
    const lhs = avail >> 1, rhs = avail - lhs;
    out += `\n\n${' '.repeat(P.margin)}${dateText}${' '.repeat(Math.max(1, lhs))}${fileText}${' '.repeat(Math.max(1, rhs))}${pageText}\n\n\n`;
    printHeader = false;
    outPos = 0;
  };
  const printSep = () => {
    if (sepsNP <= 0) { if (spacesNP > 0) printWhite(); return; }
    for (; sepsNP > 0; sepsNP--) {
      for (let i = 0; i < sepLen; i++) {
        const ch = sepStr[i];
        if (ch === ' ') spacesNP++;
        else { if (spacesNP > 0) printWhite(); putchar(ch); outPos++; }
      }
      if (spacesNP > 0) printWhite();
    }
  };
  const addLineNumber = (col) => {
    let s = String(lineNumber).padStart(P.numChars);
    lineNumber++;
    s = s.slice(s.length - P.numChars);
    for (const ch of s) charFunc(col, ch);
    if (columns > 1) {
      if (P.numSep === '\t') for (let i = numberWidth - P.numChars; i > 0; i--) charFunc(col, ' ');
      else charFunc(col, P.numSep);
    } else {
      charFunc(col, P.numSep);
      if (P.numSep === '\t') outPos = posAfterTab(P.outTabW, outPos);
    }
    if (truncate && !P.parallel) inPos += numberWidth;
  };
  const charToClump = (c) => {
    let clump, width;
    const cpc = c === P.inTab ? P.inTabW : 8;
    if (c === P.inTab || c === '\t') {
      width = cpc - (inPos % cpc);
      clump = untabify ? ' '.repeat(width) : c;
    } else if (!isprint(c)) {
      const code = c.charCodeAt(0);
      const oct = '\\' + code.toString(8).padStart(3, '0');
      if (P.esc) { width = 4; clump = oct; }
      else if (P.cntrl) { if (code < 0o200) { width = 2; clump = '^' + String.fromCharCode(code ^ 0o100); } else { width = 4; clump = oct; } }
      else if (c === '\b') { width = -1; clump = c; }
      else { width = 0; clump = c; }
    } else { width = 1; clump = c; }
    if (width < 0 && inPos === 0) { clump = ''; inPos = 0; }
    else if (width < 0 && inPos <= -width) inPos = 0;
    else inPos += width;
    return clump;
  };
  const holdFile = (col) => {
    if (!P.parallel) for (const x of cols) x.status = storing ? FF_FOUND : ON_HOLD;
    else col.status = ON_HOLD;
    col.linesToPrint = 0;
    filesReady--;
  };
  const closeFile = (col) => {
    if (col.status === CLOSED) return;
    if (!P.parallel) for (const x of cols) { x.status = CLOSED; if (x.linesStored === 0) x.linesToPrint = 0; }
    else { col.status = CLOSED; col.linesToPrint = 0; }
    filesReady--;
  };
  const alignColumn = (col) => {
    paddingNP = col.startPosition;
    if (sepLen < paddingNP) { padAcross(paddingNP - sepLen); paddingNP = ANYWHERE; }
    if (useSep) printSep();
    if (col.numbered) addLineNumber(col);
  };
  const readRest = (col) => {
    let c;
    while ((c = getc(col)) !== '\n') {
      if (c === '\f') { if ((c = getc(col)) !== '\n') ungetc(col, c); if (P.keepFF) printFF = true; holdFile(col); break; }
      if (c === EOF) { closeFile(col); break; }
    }
  };
  // read_line: una línea de la columna (a la salida o al almacén); false si hay que tirar el resto (truncada)
  const readLine = (col) => {
    let c = getc(col);
    let lastIn = inPos, clump = '';
    if (c === '\f' && col.fullPagePrinted) if ((c = getc(col)) === '\n') c = getc(col);
    col.fullPagePrinted = false;
    if (c === '\f') {
      if ((c = getc(col)) !== '\n') ungetc(col, c);
      ffOnly = true;
      if (printHeader && !storing) { padVert = true; printHeaderF(); }
      else if (P.keepFF) printFF = true;
      holdFile(col);
      return true;
    }
    if (c === EOF) { closeFile(col); return true; }
    if (c !== '\n') clump = charToClump(c);
    if (truncate && inPos > charsPerColumn) { inPos = lastIn; return false; }
    if (!col.store) {
      padVert = true;
      if (printHeader && !storing) printHeaderF();
      if (P.parallel && alignEmpty) {
        const k = sepsNP;
        sepsNP = 0;
        for (let j = 0; j < k; j++) { alignColumn(cols[j]); sepsNP++; }
        paddingNP = col.startPosition;
        spacesNP = truncate ? charsPerColumn : 0;
        alignEmpty = false;
      }
      if (paddingNP - sepLen > 0) { padAcross(paddingNP - sepLen); paddingNP = ANYWHERE; }
      if (useSep) printSep();
    }
    if (col.numbered) addLineNumber(col);
    emptyLine = false;
    if (c === '\n') return true;
    for (const ch of clump) charFunc(col, ch);
    for (;;) {
      c = getc(col);
      if (c === '\n') return true;
      if (c === '\f') { if ((c = getc(col)) !== '\n') ungetc(col, c); if (P.keepFF) printFF = true; holdFile(col); return true; }
      if (c === EOF) { closeFile(col); return true; }
      lastIn = inPos;
      clump = charToClump(c);
      if (truncate && inPos > charsPerColumn) { inPos = lastIn; return false; }
      for (const ch of clump) charFunc(col, ch);
    }
  };
  const printStored = (col) => {
    const line = col.currentLine++;
    const first = lineVector[line], last = lineVector[line + 1];
    padVert = true;
    if (printHeader) printHeaderF();
    if (col.status === FF_FOUND) {
      for (const x of cols) x.status = ON_HOLD;
      if (cols[0].linesToPrint <= 0) { if (!P.extremities) padVert = false; return true; }
    }
    if (paddingNP - sepLen > 0) { padAcross(paddingNP - sepLen); paddingNP = ANYWHERE; }
    if (useSep) printSep();
    for (let i = first; i < last; i++) printChar(buff[i]);
    if (spacesNP === 0) {
      outPos = col.startPosition + endVector[line];
      if (col.startPosition - sepLen === P.margin) outPos -= sepLen;
    }
    return true;
  };
  // init_funcs
  {
    let h = P.margin, hNext;
    if (!truncate) hNext = ANYWHERE;
    else hNext = P.parallel && P.numbered ? h + charsPerColumn + numberWidth : h + charsPerColumn;
    h += sepLen;
    for (let i = 0; i < columns - 1; i++) {
      const p = cols[i];
      p.store = storing;
      p.numbered = P.numbered && (!P.parallel || i === 0);
      p.startPosition = h;
      if (!truncate) { h = ANYWHERE; hNext = ANYWHERE; }
      else { h = hNext + sepLen; hNext = h + charsPerColumn; }
    }
    const p = cols[columns - 1];
    p.store = storing && balance;
    p.numbered = P.numbered && (!P.parallel || columns === 1);
    p.startPosition = h;
  }
  const colsReady = () => cols.filter((q2) => q2.status === OPEN || q2.status === FF_FOUND || (storing && q2.linesStored > 0 && q2.linesToPrint > 0)).length;
  const storeColumns = () => {
    let line = 0;
    buff = '';
    let buffStart = 0;
    const lastCol = balance ? columns : columns - 1;
    for (let i = 0; i < lastCol; i++) cols[i].linesStored = 0;
    for (let i = 0; i < lastCol && filesReady; i++) {
      const p = cols[i];
      p.currentLine = line;
      for (let j = linesPerBody; j && filesReady; j--) {
        if (p.status === OPEN) {
          inPos = 0;
          const st0 = p.store;
          p.store = true;
          if (!readLine(p)) readRest(p);
          p.store = st0;
          if (p.status === OPEN || buffStart !== buff.length) {
            p.linesStored++;
            lineVector[line] = buffStart;
            endVector[line++] = inPos;
            buffStart = buff.length;
          }
        }
      }
    }
    lineVector[line] = buffStart;
    if (balance) {
      let first = 0;
      for (let i = 0; i < columns; i++) {
        let n = Math.floor(line / columns);
        if (i < line % columns) n++;
        cols[i].linesStored = n;
        cols[i].currentLine = first;
        first += n;
      }
    }
  };
  const initPage = () => {
    if (storing) {
      storeColumns();
      for (let j = 0; j < columns - 1; j++) cols[j].linesToPrint = cols[j].linesStored;
      const p = cols[columns - 1];
      if (balance) p.linesToPrint = p.linesStored;
      else p.linesToPrint = p.status === OPEN ? linesPerBody : 0;
    } else for (const p of cols) p.linesToPrint = p.status !== CLOSED ? linesPerBody : 0;
  };
  const resetStatus = () => {
    for (const p of cols) if (p.status === ON_HOLD) { p.status = OPEN; filesReady++; }
    if (storing) filesReady = cols[0].status === CLOSED ? 0 : 1;
  };
  const skipRead = (p, colNum) => {
    let c = getc(p);
    if (c === '\f' && p.fullPagePrinted) if ((c = getc(p)) === '\n') c = getc(p);
    p.fullPagePrinted = false;
    const singleFF = c === '\f';
    if (lastLine) p.fullPagePrinted = true;
    while (c !== '\n') {
      if (c === '\f') {
        if (lastLine) { if (!P.parallel) for (const x of cols) x.fullPagePrinted = false; else p.fullPagePrinted = false; }
        if ((c = getc(p)) !== '\n') ungetc(p, c);
        holdFile(p);
        break;
      }
      if (c === EOF) { closeFile(p); break; }
      c = getc(p);
    }
    if (P.skipCount && P.numbered) if ((!P.parallel || colNum === 1) && !singleFF) lineNumber++;
  };
  const printPage = () => {
    initPage();
    if (colsReady() === 0) return false;
    if (P.extremities) printHeader = true;
    padVert = false;
    let pv = false;
    let left = linesPerBody * (P.double ? 2 : 1);
    while (left > 0 && colsReady() > 0) {
      outPos = 0; spacesNP = 0; sepsNP = 0; padVert = false; alignEmpty = false; emptyLine = true;
      for (let j = 0; j < columns; j++) {
        const p = cols[j];
        inPos = 0;
        if (p.linesToPrint > 0 || p.status === FF_FOUND) {
          ffOnly = false;
          paddingNP = p.startPosition;
          const r = p.store ? printStored(p) : readLine(p);
          if (!r) readRest(p);
          pv = pv || padVert;
          p.linesToPrint--;
          if (p.linesToPrint <= 0 && colsReady() === 0) break;
          if (P.parallel && p.status !== OPEN) {
            if (emptyLine) alignEmpty = true;
            else if (p.status === CLOSED || (p.status === ON_HOLD && ffOnly)) alignColumn(p);
          }
        } else if (P.parallel) {
          if (emptyLine) alignEmpty = true;
          else alignColumn(p);
        }
        if (useSep) sepsNP++;
      }
      if (padVert) { putchar('\n'); left--; }
      if (colsReady() === 0 && !P.extremities) break;
      if (P.double && pv) { putchar('\n'); left--; }
    }
    if (left === 0) for (const p of cols) if (p.status === OPEN) p.fullPagePrinted = true;
    padVert = pv;
    if (padVert && P.extremities) {
      if (P.formFeed) putchar('\f');
      else out += '\n'.repeat(Math.max(0, left + P.footer));
    } else if (P.keepFF && printFF) { putchar('\f'); printFF = false; }
    if (P.lastPage < ++pageNumber) return false;
    resetStatus();
    return true;
  };
  // print_files
  if (P.firstPage > 1) {
    for (let n = 1; n < P.firstPage; n++) {
      for (let i = 1; i < linesPerBody; i++) for (let j = 0; j < columns; j++) if (cols[j].status === OPEN) skipRead(cols[j], j + 1);
      lastLine = true;
      for (let j = 0; j < columns; j++) if (cols[j].status === OPEN) skipRead(cols[j], j + 1);
      if (storing) for (const p of cols) if (p.status !== CLOSED) p.status = ON_HOLD;
      resetStatus();
      lastLine = false;
      if (filesReady < 1) return out;
    }
    pageNumber = P.firstPage;
  }
  while (printPage());
  return out;
}

// ---------------------------------------------------------------- csplit (csplit.c de coreutils)
TEXTO.csplit = function* (u, args) {
  const { o, op } = opciones(u, args, { b: 'valor', f: 'valor', k: true, sm: true, n: 'valor', s: true, z: true },
    { 'suffix-format': 'b', prefix: 'f', 'keep-files': 'k', 'suppress-matched': 'sm', digits: 'n', quiet: 's', silent: 's', 'elide-empty-files': 'z' });
  o.m = o.sm;   // --suppress-matched solo es larga
  if (op.length < 2) falla(op.length ? `missing operand after ${q(op[0])}` : 'missing operand');
  const prefijo = o.f ?? 'xx';
  let digitos = 2;
  if (o.n !== undefined) { const v = natural(o.n); if (v === null) falla(`invalid number: ${q(o.n)}`); digitos = v; }
  // el formato de los sufijos: %[flags][ancho][.prec](d|i|u|o|x|X)
  let fmt = null;
  if (o.b !== undefined) {
    const m = /^((?:[^%]|%%)*)%([-'0 #+]*)(\d*)(?:\.(\d*))?([diuoxX])((?:[^%]|%%)*)$/.exec(o.b);
    if (!m) falla(`invalid conversion specifier in suffix: ${q(o.b)}`);
    fmt = m;
  }
  const nombre = (k) => {
    if (!fmt) return prefijo + String(k).padStart(digitos, '0');
    const [, pre, fl, ancho, prec, conv, post] = fmt;
    let s = conv === 'o' ? k.toString(8) : conv === 'x' ? k.toString(16) : conv === 'X' ? k.toString(16).toUpperCase() : String(k);
    if (prec !== undefined) s = s.padStart(Number(prec || 0), '0');
    if (fl.includes('#') && conv === 'o' && s[0] !== '0') s = '0' + s;
    if (fl.includes('#') && /[xX]/.test(conv) && k) s = (conv === 'x' ? '0x' : '0X') + s;
    if (fl.includes('+') && /[di]/.test(conv)) s = '+' + s; else if (fl.includes(' ') && /[di]/.test(conv)) s = ' ' + s;
    const w = Number(ancho || 0);
    if (fl.includes('-')) s = s.padEnd(w); else if (fl.includes('0') && prec === undefined) s = s.padStart(w, '0'); else s = s.padStart(w);
    return prefijo + pre.replace(/%%/g, '%') + s + post.replace(/%%/g, '%');
  };
  // los patrones
  const ctl = [];
  for (let i = 1; i < op.length; i++) {
    const a = op[i];
    if (a[0] === '{') {
      if (!ctl.length) falla(`${q(a)}: invalid pattern`);   // GNU: «argument must precede a repeat count»
      const m = /^\{(\*|\d+)\}$/.exec(a);
      if (!m) falla(`${q(a)}: invalid repeat count`);
      const c = ctl[ctl.length - 1];
      if (m[1] === '*') c.siempre = true; else c.repetir = Number(m[1]);
      continue;
    }
    if (a[0] === '/' || a[0] === '%') {
      const d = a[0], fin = a.lastIndexOf(d);
      if (fin <= 0) falla(`${q(a)}: closing delimiter '${d}' missing`);
      const off = a.slice(fin + 1);
      if (off && !/^[-+]?\d+$/.test(off)) falla(`${q(a)}: integer expected after delimiter`);
      let re;
      try { re = new RegExp(posixRe(aBin(a.slice(1, fin)), false), 's'); } catch (e) { falla(`${q(a)}: invalid regular expression: ${e.message}`); }
      ctl.push({ re, ignorar: d === '%', off: off ? Number(off) : 0, repetir: 0, siempre: false, arg: a });
      continue;
    }
    if (!/^\d+$/.test(a)) falla(`${q(a)}: invalid pattern`);
    const n = Number(a);
    if (n === 0) falla(`${a}: line number must be greater than zero`);
    const prev = [...ctl].reverse().find((c) => c.linea !== undefined);
    if (prev && n < prev.linea) falla(`line number ${q(a)} is smaller than preceding line number, ${prev.linea}`);
    if (prev && n === prev.linea) u.err(`csplit: warning: line number ${q(a)} is the same as preceding line number\n`);
    ctl.push({ linea: n, repetir: 0, siempre: false, arg: a });
  }
  const b = yield* bytes(u, op[0], { msg: (x, m) => `csplit: cannot open ${q(x)} for reading: ${m}\n` });
  if (b === null) return u.st(1);
  const s = bin(b);
  const lineas = [];
  for (let i = 0; i < s.length;) { const j = s.indexOf('\n', i); const e = j < 0 ? s.length : j + 1; lineas.push(s.slice(i, e)); i = e; }
  // la partición: los trozos (nombre, texto), como los iría escribiendo csplit
  const trozos = [];
  let primera = 0, actual = 0, abierto = null, error = null;
  const crear = () => { abierto = ''; };
  const cerrar = () => { if (abierto === null) return; trozos.push(abierto); abierto = null; };
  const guardar = (l) => { abierto += l; };
  const fatal = (m) => { error = m; throw error; };
  try {
    for (const c of ctl) {
      const veces = c.siempre ? Infinity : c.repetir + 1;
      for (let r = 0; r < veces; r++) {
        if (c.linea !== undefined) {
          const hasta = c.linea * (r + 1);   // la primera línea del trozo siguiente
          crear();
          // handle_line_error cierra el fichero abierto (y dice su tamaño) antes de borrarlos
          if (primera >= lineas.length && o.m) { cerrar(); fatal(`${q(c.arg)}: line number out of range${r ? ' on repetition ' + r : ''}`); }
          while (primera + 1 < hasta) {
            if (primera >= lineas.length) { cerrar(); fatal(`${q(c.arg)}: line number out of range${r ? ' on repetition ' + r : ''}`); }
            guardar(lineas[primera++]);
          }
          cerrar();
          if (o.m) primera++;
          if (primera >= lineas.length && !o.m) fatal(`${q(c.arg)}: line number out of range${r ? ' on repetition ' + r : ''}`);
          actual = Math.max(actual, primera);
          continue;
        }
        if (!c.ignorar) crear();
        let m = -1;
        for (let k = actual + 1; k <= lineas.length; k++) {
          const l = lineas[k - 1];
          if (c.re.test(l.endsWith('\n') ? l.slice(0, -1) : l)) { m = k; break; }
        }
        if (m < 0) {
          if (c.siempre) {
            if (!c.ignorar) { while (primera < lineas.length) guardar(lineas[primera++]); cerrar(); }
            throw 'fin';
          }
          if (!c.ignorar) { while (primera < lineas.length) guardar(lineas[primera++]); cerrar(); }
          fatal(`${q(c.arg)}: match not found${r ? ' on repetition ' + r : ''}`);
        }
        actual = m;
        const corte = m + c.off;
        if (primera + 1 > corte) { cerrar(); fatal(`${q(c.arg)}: line number out of range`); }
        while (primera + 1 < corte) {
          if (primera >= lineas.length) { cerrar(); fatal(`${q(c.arg)}: line number out of range`); }
          const l = lineas[primera++];
          if (!c.ignorar) guardar(l);
        }
        if (!c.ignorar) cerrar();
        if (c.off > 0) actual = corte;
        if (o.m) { primera++; if (actual < primera) actual = primera; }
      }
    }
    crear();
    while (primera < lineas.length) guardar(lineas[primera++]);
    cerrar();
  } catch (e) {
    if (e !== 'fin' && e !== error) throw e;
  }
  // escribirlos (-z: los vacíos no cuentan), y los tamaños
  const nombres = [];
  let salida = '';
  for (const t of trozos) {
    if (o.z && t === '') continue;
    const nom = nombre(nombres.length);
    nombres.push(nom);
    yield* u.escribir(u.ruta(nom), deBinTexto(t), false);
    if (!o.s) salida += t.length + '\n';
  }
  sacar(u, salida);
  if (error) {
    u.err(`csplit: ${error}\n`);
    if (!o.k && nombres.length) yield* u.correr(['rm', '-f', '--', ...nombres]);
    return u.st(1);
  }
  return u.st(0);
};

// ---------------------------------------------------------------- shuf (con el generador de gnulib: randint y randperm)
TEXTO.shuf = function* (u, args) {
  const { o, op } = opciones(u, args, { e: true, i: 'valor', n: 'valor', o: 'valor', R: 'valor', r: true, z: true },
    { echo: 'e', 'input-range': 'i', 'head-count': 'n', output: 'o', 'random-source': 'R', repeat: 'r', 'zero-terminated': 'z' });
  const fin = o.z ? '\0' : '\n';
  let cabeza = Infinity;
  for (const v of o._n ?? []) { const n = natural(v); if (n === null) falla(`invalid line count: ${q(v)}`); cabeza = Math.min(cabeza, n); }
  if (o.e && o.i !== undefined) falla('cannot combine -e and -i options');
  if ((o._i?.length ?? 0) > 1) falla('multiple -i options specified');
  if (new Set(o._R ?? []).size > 1) falla('multiple random sources specified');
  if ((o._o?.length ?? 0) > 1) falla('multiple output files specified');
  let lo = 0, hi = -1, rango = false;
  if (o.i !== undefined) {
    const m = /^(\d+)-(\d+)$/.exec(o.i);
    if (!m || Number(m[1]) > Number(m[2]) + 1) falla(`invalid input range: ${q(o.i)}`);
    lo = Number(m[1]); hi = Number(m[2]); rango = true;
    if (op.length) falla(`extra operand ${q(op[0])}`);
  } else if (!o.e && op.length > 1) falla(`extra operand ${q(op[1])}`);
  // la fuente de bytes al azar
  let fuente;
  if (o.R !== undefined) {
    const b = yield* bytes(u, o.R, { msg: (x, m) => `shuf: ${x}: ${m}\n` });
    if (b === null) return u.st(1);
    let p = 0;
    fuente = (n) => { if (p + n > b.length) falla(`${o.R}: end of file`); const r = b.subarray(p, p + n); p += n; return r; };
  } else fuente = (n) => crypto.getRandomValues(new Uint8Array(n));
  let num = 0n, mx = 0n;
  const M64 = (1n << 64n) - 1n;
  const genmax = (g) => {
    let randnum = num, randmax = mx;
    const choices = g + 1n;
    for (;;) {
      if (randmax < g) {
        let i = 0, rmax = randmax;
        do { rmax = ((rmax << 8n) & M64) + 255n; i++; } while (rmax < g);
        const buf = fuente(i);
        i = 0;
        do { randnum = ((randnum << 8n) & M64) + BigInt(buf[i]); randmax = ((randmax << 8n) & M64) + 255n; i++; } while (randmax < g);
      }
      if (randmax === g) { num = mx = 0n; return randnum; }
      const exceso = randmax - g, inutiles = exceso % choices, ultima = randmax - inutiles, reducido = randnum % choices;
      if (randnum <= ultima) { num = randnum / choices; mx = exceso / choices; return reducido; }
      randnum = reducido;
      randmax = inutiles - 1n;
    }
  };
  const elegir = (n) => Number(genmax(BigInt(n) - 1n));
  const randperm = (h, n) => {
    if (h === 0) return [];
    if (h === 1) return [elegir(n)];
    const v = new Map();
    const get = (i) => (v.has(i) ? v.get(i) : i);
    const r = [];
    for (let i = 0; i < h; i++) {
      const j = i + elegir(n - i);
      const vi = get(i), vj = get(j);
      v.set(i, vj); v.set(j, vi);
      r.push(vj);
    }
    return r;
  };
  // la entrada
  let lineas = null, n;
  let out = '';
  if (o.e) { lineas = op.map((x) => aBin(x) + fin); n = lineas.length; }
  else if (rango) n = hi - lo + 1;
  else {
    const b = yield* bytes(u, op[0] ?? '-', { msg: (x, m) => `shuf: ${x}: ${m}\n` });
    if (b === null) return u.st(1);
    const s = bin(b);
    lineas = [];
    for (let i = 0; i < s.length;) { const j = s.indexOf(fin, i); if (j < 0) { lineas.push(s.slice(i) + fin); break; } lineas.push(s.slice(i, j + 1)); i = j + 1; }
    n = lineas.length;
    // por una tubería (o '-') GNU usa el muestreo de depósito con -n
    if (!o.r && cabeza !== Infinity && (op[0] ?? '-') === '-' && cabeza > 0) {
      const k = cabeza, dep = lineas.slice(0, k);
      if (lineas.length >= k) for (let idx = k, cuenta = k; ; idx++, cuenta++) {
        const j = elegir(cuenta + 1);
        if (idx >= lineas.length) break;
        if (j < k) dep[j] = lineas[idx];
      }
      lineas = dep;
      n = dep.length;
      for (const x of randperm(n, n)) out += lineas[x];
      if (o.o !== undefined) { yield* u.escribir(u.ruta(o.o), deBinTexto(out), false); return u.st(0); }
      sacar(u, out);
      return u.st(0);
    }
  }
  if (o.r) {
    if (cabeza === 0) { /* nada */ }
    else {
      if (n === 0) falla('no lines to repeat');
      let veces = cabeza;
      if (veces === Infinity) {
        const tope = topeSiguiente(u);
        veces = tope?.lineas ?? (tope?.bytes !== undefined ? tope.bytes : Math.floor(TOPE_SIN_FIN / 2));
        if (!tope && u.siguiente === undefined) u.err(`shuf: there is no endless output here: ${veces} lines (use shuf -r -n N)\n`);
      }
      for (let i = 0; i < veces; i++) { const j = elegir(n); out += rango ? `${lo + j}${fin}` : lineas[j]; }
    }
  } else {
    const h = Math.min(cabeza, n);
    for (const x of randperm(h, n)) out += rango ? `${lo + x}${fin}` : lineas[x];
  }
  if (o.o !== undefined) { yield* u.escribir(u.ruta(o.o), deBinTexto(out), false); return u.st(0); }
  sacar(u, out);
  return u.st(0);
};

// ---------------------------------------------------------------- numfmt (numfmt.c de coreutils)
TEXTO.numfmt = function* (u, args) {
  const { o, op } = opciones(u, args, { d: 'valor', z: true, from: 'valor', 'from-unit': 'valor', to: 'valor', 'to-unit': 'valor', round: 'valor',
    suffix: 'valor', 'unit-separator': 'valor', padding: 'valor', field: 'valor', format: 'valor', header: 'opcional', grouping: true, invalid: 'valor', debug: true },
  { delimiter: 'd', 'zero-terminated': 'z', from: 'from', 'from-unit': 'from-unit', to: 'to', 'to-unit': 'to-unit', round: 'round', suffix: 'suffix',
    'unit-separator': 'unit-separator', padding: 'padding', field: 'field', format: 'format', header: 'header', grouping: 'grouping', invalid: 'invalid', debug: 'debug' });
  const elegir = (v, lista, que) => {
    if (lista.includes(v)) return v;
    const c = lista.filter((x) => x.startsWith(v));
    if (c.length === 1 && v) return c[0];
    falla(`${c.length > 1 ? 'ambiguous' : 'invalid'} argument ${q(v)} for ${q('--' + que)}`);
  };
  const escalaDe = (v, que, conAuto) => elegir(v, conAuto ? ['none', 'auto', 'si', 'iec', 'iec-i'] : ['none', 'si', 'iec', 'iec-i'], que);
  const from = o.from !== undefined ? escalaDe(o.from, 'from', true) : 'none';
  const to = o.to !== undefined ? escalaDe(o.to, 'to', false) : 'none';
  const round = o.round !== undefined ? elegir(o.round, ['up', 'down', 'from-zero', 'towards-zero', 'nearest'], 'round') : 'from-zero';
  const invalid = o.invalid !== undefined ? elegir(o.invalid, ['abort', 'fail', 'warn', 'ignore'], 'invalid') : 'abort';
  const unidad = (v, que) => {
    const m = /^(\d+)([KMGTPEZYRQ]?)(i?)$/.exec(v);
    const s = m && (m[2] ? m[3] ? 1024 : 1024 : 1);   // como xstrtoumax: K = 1024
    if (!m || (m[3] && !m[2])) falla(`invalid unit size: ${q(v)}`);
    const n = Number(m[1]) * (m[2] ? s ** ('KMGTPEZYRQ'.indexOf(m[2]) + 1) : 1);
    if (!(n > 0)) falla(`invalid unit size: ${q(v)}`);
    return n;
  };
  const fromUnit = o['from-unit'] !== undefined ? unidad(o['from-unit']) : 1;
  const toUnit = o['to-unit'] !== undefined ? unidad(o['to-unit']) : 1;
  let padding = 0, alinIzq = false, zeroPad = 0, precUser = -1, prefijo = '', sufijoFmt = '', grouping = !!o.grouping;
  if (o.padding !== undefined) {
    if (!/^[-+]?\d+$/.test(o.padding) || Number(o.padding) === 0) falla(`invalid padding value ${q(o.padding)}`);
    padding = Math.abs(Number(o.padding)); alinIzq = Number(o.padding) < 0;
  }
  if (o.format !== undefined) {
    const f = o.format;
    let i = 0;
    while (!(f[i] === '%' && f[i + 1] !== '%')) { if (i >= f.length) falla(`format ${q(f)} has no % directive`); prefijo += f[i]; i += f[i] === '%' ? 2 : 1; }
    i++;
    let cero = false;
    for (;;) {
      let salto = 0;
      while (f[i] === ' ') { i++; salto++; }
      if (f[i] === "'") { grouping = true; i++; } else if (f[i] === '0') { cero = true; i++; } else if (!salto) break;
    }
    const m = /^-?\d+/.exec(f.slice(i));
    if (m && Number(m[0]) !== 0) {
      const pad = Number(m[0]);
      if (pad < 0) { alinIzq = true; padding = -pad; } else if (cero) zeroPad = pad; else padding = pad;
    }
    if (m) i += m[0].length;
    if (i >= f.length) falla(`format ${q(f)} ends in %`);
    if (f[i] === '.') {
      i++;
      const p = /^\d*/.exec(f.slice(i))[0];
      precUser = Number(p || 0);
      i += p.length;
    }
    if (f[i] !== 'f') falla(`invalid format ${q(f)}, directive must be %[0]['][-][N][.][N]f`);
    i++;
    sufijoFmt = f.slice(i);
    if (/%[^%]/.test(sufijoFmt.replace(/%%/g, ''))) falla(`format ${q(f)} has too many % directives`);
    sufijoFmt = sufijoFmt.replace(/%%/g, '%');
  }
  if (o.format !== undefined && o.grouping) falla('--grouping cannot be combined with --format');
  if (grouping && to !== 'none') falla('grouping cannot be combined with --to');
  let delim = null;
  if (o.d !== undefined) { if (aBin(o.d).length !== 1) falla('the delimiter must be a single character'); delim = aBin(o.d); }
  const autoPad = padding === 0 && delim === null;
  const sufijo = o.suffix !== undefined ? aBin(o.suffix) : null;
  const usep = o['unit-separator'] !== undefined ? aBin(o['unit-separator']) : '';
  let cabecera = 0;
  if (o.header !== undefined) { cabecera = o.header === true ? 1 : natural(o.header); if (!cabecera) falla(`invalid header value ${q(o.header)}`); }
  // los campos
  let campos = [[1, 1]];
  if (o.field !== undefined) {
    if (o.field === '-') campos = [[1, Infinity]];
    else campos = o.field.split(/[ ,]/).map((r) => {
      const m = /^(\d*)(-?)(\d*)$/.exec(r);
      if (!m || (!m[1] && !m[3]) || r === '') falla(`invalid field value ${q(r)}`);
      const a = m[1] ? Number(m[1]) : 1, b = m[2] ? (m[3] ? Number(m[3]) : Infinity) : a;
      if (a === 0 || b === 0) falla('fields are numbered from 1');
      return [a, b];
    });
  }
  const incluido = (k) => campos.some(([a, b]) => k >= a && k <= b);
  const codigo = 2;
  let validos = true;
  const avisar = (m) => {
    if (invalid === 'ignore') return;
    if (invalid === 'abort') { sacarYa(); falla(m, codigo); }
    u.err(`numfmt: ${m}\n`);
  };
  let out = '';
  const sacarYa = () => { sacar(u, out); out = ''; };
  const base = (esc) => (esc === 'iec' || esc === 'iec-i' ? 1024 : 1000);
  const SUF = 'KMGTPEZYRQ';
  const redondear = (v) => {
    const techo = (x) => { const i = Math.trunc(x); return i < x ? i + 1 : i; };
    const suelo = (x) => -techo(-x);
    switch (round) {
      case 'up': return techo(v);
      case 'down': return suelo(v);
      case 'from-zero': return v < 0 ? suelo(v) : techo(v);
      case 'towards-zero': return Math.trunc(v);
      default: return Math.trunc(v < 0 ? v - 0.5 : v + 0.5);
    }
  };
  const fijo = (v, p) => {
    let s = Math.abs(v).toFixed(p);
    if (zeroPad) s = s.padStart(zeroPad - (v < 0 || Object.is(v, -0) ? 1 : 0), '0');
    return (v < 0 ? '-' : '') + s;
  };
  // un número ya leído → su texto
  const humano = (val, prec) => {
    if (to === 'none') {
      let v = val * 10 ** prec;
      v = redondear(v) / 10 ** prec;
      return fijo(v, prec);
    }
    const b = base(to);
    let pot = 0;
    while (Math.abs(val) >= b) { pot++; val /= b; }
    let aj = 0;
    if (precUser !== -1) aj = Math.min(pot * 3, precUser);
    else if (Math.abs(val) < 10) aj = 1;
    val = redondear(val * 10 ** aj) / 10 ** aj;
    if (Math.abs(val) >= b) { val /= b; pot++; }
    const decimal = val !== 0 && Math.abs(val) < 10 && pot > 0;
    const p = precUser === -1 ? (decimal ? 1 : 0) : precUser;
    let s = fijo(val, p);
    if (pot > 0) s += usep + (to === 'si' && pot === 1 ? 'k' : SUF[pot - 1]) + (to === 'iec-i' ? 'i' : '');
    return s;
  };
  // leer un número con su sufijo: [valor, precisión] o null (con el aviso)
  const leer = (t) => {
    const m = /^(-?)(\d*)(\.(\d*))?/.exec(t);
    const ent = m[2], frac = m[4];
    if (!ent && m[3] === undefined) { avisar(`invalid number: ${q(t)}`); return null; }
    if (m[3] !== undefined && (frac === '' || frac === undefined)) { avisar(`invalid number: ${q(t)}`); return null; }
    if (!ent && !frac) { avisar(`invalid number: ${q(t)}`); return null; }
    const dig = (ent.replace(/^0+/, '') + (frac ?? '')).length;
    if (ent.replace(/^0+/, '').length > 27) { avisar(`value too large to be converted: ${q(t)}`); return null; }
    let val = Number(ent || '0') + (frac ? Number('0.' + frac) : 0);
    if (m[1]) val = -val;
    let prec = frac ? frac.length : 0;
    let resto = t.slice(m[0].length);
    void dig;
    if (resto) {
      resto = resto.replace(/^[ \t]+/, '');
      const c = resto[0];
      if (c === undefined || !(SUF.includes(c) || c === 'k')) { avisar(`invalid suffix in input: ${q(t)}`); return null; }
      if (from === 'none') { avisar(`rejecting suffix in input: ${q(t)} (consider using --from)`); return null; }
      const pot = c === 'k' ? 1 : SUF.indexOf(c) + 1;
      let b = base(from);
      resto = resto.slice(1);
      if (from === 'auto' && resto[0] === 'i') { b = 1024; resto = resto.slice(1); }
      else if (from === 'iec-i') {
        if (resto[0] === 'i') resto = resto.slice(1);
        else { avisar(`missing 'i' suffix in input: ${q(t)} (e.g Ki/Mi/Gi)`); return null; }
      }
      if (resto) { avisar(`invalid suffix in input: ${q(t)}`); return null; }
      prec = 0;
      val *= b ** pot;
    }
    return [val, prec];
  };
  const campo = (t, k) => {
    if (!incluido(k)) return t;
    let txt = t;
    if (sufijo && txt.length > sufijo.length && txt.endsWith(sufijo)) txt = txt.slice(0, -sufijo.length);
    let p = 0;
    while (p < txt.length && (txt[p] === ' ' || txt[p] === '\t' || (delim === null && txt[p] === '\n'))) p++;
    let ancho = padding;
    if (autoPad) ancho = p > 0 || k > 1 ? txt.length : 0;
    const r = leer(txt.slice(p));
    if (!r) { validos = false; return t; }
    let [val] = r;
    const prec = precUser === -1 ? r[1] : precUser;
    if (fromUnit !== 1 || toUnit !== 1) val = (val * fromUnit) / toUnit;
    const x = val === 0 ? 0 : Math.floor(Math.log10(Math.abs(val)) + 1e-12);
    if (to === 'none' && Math.max(0, x) + prec > 18) {
      avisar(prec ? `value/precision too large to be printed: '${val.toPrecision(6).replace(/\.?0+e/, 'e')}/${prec}' (consider using --to)` : `value too large to be printed: '${fmtG(val)}' (consider using --to)`);
      validos = false;
      return t;
    }
    if (x > 32) { avisar(`value too large to be printed: '${fmtG(val)}' (cannot handle values > 999Q)`); validos = false; return t; }
    let s = humano(val, prec);
    if (grouping && to === 'none') { /* LC_ALL=C: sin separador de miles */ }
    if (sufijo) s += sufijo;
    if (ancho && s.length < ancho) s = alinIzq ? s.padEnd(ancho) : s.padStart(ancho);
    return prefijo + s + sufijoFmt;
  };
  const fmtG = (v) => { let s = v.toPrecision(6); if (s.includes('e')) { s = s.replace(/\.?0+e/, 'e').replace(/e([+-])(\d)$/, 'e$10$2'); } else if (s.includes('.')) s = s.replace(/\.?0+$/, ''); return s; };
  const linea = (l) => {
    let k = 0, i = 0;
    for (;;) {
      k++;
      let j = i;
      if (delim !== null) { while (j < l.length && l[j] !== delim) j++; }
      else {   // field_sep: blancos y '\n' (con -z puede haberlos dentro del registro); en la salida van como ' '
        const sep = (c) => c === ' ' || c === '\t' || c === '\n';
        while (j < l.length && sep(l[j])) j++;
        while (j < l.length && !sep(l[j])) j++;
      }
      const t = l.slice(i, j);
      out += campo(t, k);
      if (j < l.length) { out += delim ?? ' '; i = j + 1; }
      else break;
    }
  };
  const eol = o.z ? '\0' : '\n';
  if (op.length) {
    if (cabecera) u.err('numfmt: --header ignored with command-line input\n');
    for (const a of op) { linea(aBin(a)); out += eol; }
  } else {
    const s = bin(u.entradaBytes());
    const ls = s.split(eol);
    const ultimaSin = ls[ls.length - 1] !== '';
    if (!ultimaSin) ls.pop();
    ls.forEach((l, i) => {
      if (i < cabecera) out += l;
      else linea(l);
      if (i < ls.length - 1 || !ultimaSin) out += eol;   // sin el delimitador al final, GNU no lo pone
    });
  }
  sacar(u, out);
  return u.st(!validos && (invalid === 'fail' || invalid === 'abort') ? 2 : 0);
};

// ---------------------------------------------------------------- strings (binutils)
TEXTO.strings = function* (u, args) {
  let a = args.map((x) => (/^-\d+$/.test(x) ? '-n' + x.slice(1) : x));
  const { o, op } = opciones(u, a, { a: true, d: true, f: true, n: 'valor', t: 'valor', o: true, e: 'valor', w: true, s: 'valor', T: 'valor', U: 'valor', v: true, V: true, h: true, H: true },
    { all: 'a', data: 'd', 'print-file-name': 'f', bytes: 'n', radix: 't', encoding: 'e', 'include-all-whitespace': 'w', 'output-separator': 's', target: 'T', unicode: 'U', version: 'v', help: 'h' });
  let min = 4;
  if (o.n !== undefined) { const v = natural(o.n); if (!v) falla(`invalid minimum string length ${o.n}`); min = v; }
  let radix = null;
  if (o.o) radix = 'o';
  if (o.t !== undefined) { if (!/^[odx]$/.test(o.t)) falla('invalid radix'); radix = o.t; }
  const enc = o.e ?? 's';
  if (!/^[sSbBlL]$/.test(enc)) falla(`invalid encoding: ${o.e}`);
  const sep = o.s !== undefined ? aBin(o.s) : '\n';
  const grafico = (c) => c === 9 || (c >= 32 && c < 127) || (enc === 'S' && c >= 128) || (o.w && (c === 10 || c === 13 || c === 11 || c === 12));
  const anchoCar = enc === 'b' || enc === 'l' ? 2 : enc === 'B' || enc === 'L' ? 4 : 1;
  const grande = enc === 'b' || enc === 'B';
  let out = '', st = 0;
  for (const f of op.length ? op : ['-']) {
    const b = yield* bytes(u, f, { msg: (x, m) => `strings: '${x}': ${m === 'Is a directory' ? 'Is a directory' : 'No such file'}\n` });
    if (b === null) { st = 1; continue; }
    const leerCar = (i) => {
      if (anchoCar === 1) return b[i];
      let v = 0;
      for (let k = 0; k < anchoCar; k++) v = grande ? v * 256 + b[i + k] : v + b[i + k] * 256 ** k;
      return v;
    };
    for (let i = 0; i + anchoCar <= b.length;) {
      const ini = i;
      let s = '';
      while (i + anchoCar <= b.length) {
        const c = leerCar(i);
        if (c > 255 || !grafico(c)) break;
        s += String.fromCharCode(c);
        i += anchoCar;
      }
      if (s.length >= min) {
        let pre = o.f ? `${aBin(f === '-' ? '{standard input}' : f)}: ` : '';
        if (radix) pre += (radix === 'o' ? ini.toString(8) : radix === 'x' ? ini.toString(16) : String(ini)).padStart(7) + ' ';
        out += pre + s + sep;
      }
      if (i === ini) i += anchoCar;
    }
  }
  sacar(u, out);
  return u.st(st);
};

// ---------------------------------------------------------------- pathchk
TEXTO.pathchk = function* (u, args) {
  const { o, op } = opciones(u, args, { p: true, P: true, portability: true }, { portability: 'portability' });
  if (!op.length) falla('missing operand');
  const basica = o.p || o.portability, extra = o.P || o.portability;
  let ok = true;
  const mal = (m) => { u.err(`pathchk: ${m}\n`); ok = false; };
  for (const f0 of op) {
    const f = aBin(f0);
    if (extra && f.split('/').some((c) => c.startsWith('-'))) { mal(`leading '-' in a component of file name ${q(f0)}`); continue; }
    if ((basica || extra) && f === '') { mal('empty file name'); continue; }
    let existe = false;
    if (basica) {
      const malo = [...f].find((c) => !/[A-Za-z0-9._/-]/.test(c));
      if (malo !== undefined) { mal(`nonportable character ${q(deBinTexto(malo))} in file name ${q(f0)}`); continue; }
    } else {
      if (f === '') { mal(`'': No such file or directory`); continue; }
      // lstat: cada directorio de en medio tiene que serlo
      const partes = f0.split('/');
      let error = null;
      for (let k = 1; k <= partes.length; k++) {
        const pre = partes.slice(0, k).join('/') || '/';
        const nd = u.fs.get(u.ruta(pre));
        if (!nd) break;
        if (k < partes.length && partes.slice(k).some((x) => x !== '') && nd.t !== 'd') { error = 'Not a directory'; break; }
        if (k === partes.length) existe = true;
      }
      if (error) { mal(`${f0}: ${error}`); continue; }
    }
    const maxPath = basica ? 256 : 4096;
    if ((basica || (!existe && f.length >= 256)) && f.length >= maxPath) { mal(`limit ${maxPath - 1} exceeded by length ${f.length} of file name ${q(f0)}`); continue; }
    const maxNom = basica ? 14 : 255;
    const largo = f.split('/').find((c) => c.length > maxNom);
    if ((basica || !existe) && largo !== undefined) { mal(`limit ${maxNom} exceeded by length ${largo.length} of file name component ${q(deBinTexto(largo))}`); continue; }
  }
  return u.st(ok ? 0 : 1);
};

// ---------------------------------------------------------------- getopt (util-linux, con el getopt_long de glibc)
// getopt_long de glibc: permuta (los operandos al final) salvo con «+» al principio; «-» devuelve los operandos en
// orden como opción 1. Devuelve { res: [{op, arg, larga}], resto, errores }
function getoptLong(prog, argv, optstr, largas, soloLargas, err) {
  let modo = 'permutar';
  if (optstr[0] === '+') { modo = 'orden'; optstr = optstr.slice(1); }
  else if (optstr[0] === '-') { modo = 'devolver'; optstr = optstr.slice(1); }
  const silencio = optstr[0] === ':';
  const res = [], operandos = [];
  let errores = 0;
  const corta = (c) => { const i = optstr.indexOf(c); if (c === ':' || c === ';' || i < 0) return null; return optstr[i + 1] === ':' ? (optstr[i + 2] === ':' ? 2 : 1) : 0; };
  let k = 0;
  const largaDe = (cuerpo, conUnGuion) => {
    const i = cuerpo.indexOf('=');
    const nom = i < 0 ? cuerpo : cuerpo.slice(0, i);
    let L = largas.find((x) => x.nombre === nom);
    if (!L) {
      const c = largas.filter((x) => x.nombre.startsWith(nom));
      if (c.length > 1 && !c.every((x) => x.arg === c[0].arg)) {
        if (!silencio) err(`${prog}: option '${conUnGuion ? '-' : '--'}${nom}' is ambiguous; possibilities:${c.map((x) => " '--" + x.nombre + "'").join('')}\n`);
        errores++;
        return 'error';
      }
      L = c[0];
    }
    if (!L) return null;
    let arg = null;
    if (L.arg === 0 && i >= 0) { if (!silencio) err(`${prog}: option '${conUnGuion ? '-' : '--'}${L.nombre}' doesn't allow an argument\n`); errores++; return 'error'; }
    if (L.arg >= 1 && i >= 0) arg = cuerpo.slice(i + 1);
    else if (L.arg === 1) {
      if (k < argv.length) arg = argv[k++];
      else { if (!silencio) err(`${prog}: option '${conUnGuion ? '-' : '--'}${L.nombre}' requires an argument\n`); errores++; return 'error'; }
    }
    res.push({ larga: L.nombre, arg, tieneArg: L.arg > 0 });
    return 'ok';
  };
  while (k < argv.length) {
    const a = argv[k];
    if (a === '--') { k++; operandos.push(...argv.slice(k)); k = argv.length; break; }
    if (a[0] !== '-' || a.length < 2) {
      if (modo === 'orden') { operandos.push(...argv.slice(k)); k = argv.length; break; }
      k++;
      if (modo === 'devolver') res.push({ op: 1, arg: a });
      else operandos.push(a);
      continue;
    }
    k++;
    if (a.startsWith('--')) {
      const r = largaDe(a.slice(2), false);
      if (r === null) { if (!silencio) err(`${prog}: unrecognized option '${a.split('=')[0]}'\n`); errores++; }
      continue;
    }
    if (soloLargas) {
      // -a: «-largo» vale como «--largo» (si no es una corta)
      const cuerpo = a.slice(1);
      const nom = cuerpo.split('=')[0];
      const hay = largas.some((x) => x.nombre === nom || x.nombre.startsWith(nom));
      if (hay && (nom.length > 1 || corta(nom) === null)) {
        const r = largaDe(cuerpo, true);
        if (r !== null) continue;
      }
      if (corta(a[1]) === null && a.length > 2) { if (!silencio) err(`${prog}: unrecognized option '${a}'\n`); errores++; continue; }
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j], t = corta(c);
      if (t === null) { if (!silencio) err(`${prog}: invalid option -- '${c}'\n`); errores++; continue; }
      if (t === 0) { res.push({ op: c }); continue; }
      let arg = a.slice(j + 1);
      if (!arg && t === 1) {
        if (k < argv.length) arg = argv[k++];
        else { if (!silencio) err(`${prog}: option requires an argument -- '${c}'\n`); errores++; break; }
      }
      res.push({ op: c, arg: arg || (t === 2 ? null : arg), conArg: t });
      break;
    }
  }
  return { res, resto: operandos, errores };
}
TEXTO.getopt = function* (u, args) {
  const tcsh = (s) => s === 'tcsh' || s === 'csh';
  let comillas = true, shell = 'bash', nombre = 'getopt', optstr = null, largas = [], soloLargas = false, silErr = false, silSal = false;
  let a = args;
  const cita = (x) => {
    if (!comillas) return ' ' + x;
    let r = " '";
    for (const c of x) {
      if (c === "'") r += "'\\''";
      else if (tcsh(shell) && c === '!') r += "'\\!'";
      else if (tcsh(shell) && c === '\n') r += '\\n';
      else if (tcsh(shell) && /\s/.test(c)) r += "'\\" + c + "'";
      else r += c;
    }
    return r + "'";
  };
  const generar = (argv) => {
    const errs = [];
    const { res, resto, errores } = getoptLong(nombre, argv, optstr, largas, soloLargas, (m) => { if (!silErr) errs.push(m); });
    for (const m of errs) u.err(m);
    let out = '';
    if (!silSal) {
      for (const r of res) {
        if (r.larga) { out += ` --${r.larga}`; if (r.tieneArg) out += cita(r.arg ?? ''); }
        else if (r.op === 1) out += cita(r.arg ?? '');
        else { out += ` -${r.op}`; if (r.conArg) out += cita(r.arg ?? ''); }
      }
      out += ' --';
      for (const x of resto) out += cita(x);
      out += '\n';
    }
    u.out(out);
    return u.st(errores ? 1 : 0);
  };
  if (!a.length) falla('missing optstring argument', 2);
  if (a[0][0] !== '-') {
    comillas = false;
    optstr = a[0].replace(/^[-+]*/, '');
    return generar(a.slice(1));
  }
  const ponerLargas = (s) => {
    for (const x of s.split(/[,\s]+/).filter(Boolean)) {
      const m = /^([^:]+)(:{0,2})$/.exec(x);
      if (!m) continue;
      largas.push({ nombre: m[1], arg: m[2].length });
    }
  };
  let k = 0;
  for (; k < a.length; k++) {
    const x = a[k];
    if (x === '--') { k++; break; }
    if (x[0] !== '-' || x === '-') break;
    const largo = x.startsWith('--');
    if (largo) {
      const i = x.indexOf('=');
      const nom = i < 0 ? x.slice(2) : x.slice(2, i);
      const tabla = { alternative: 'a', help: 'h', longoptions: 'l', name: 'n', options: 'o', quiet: 'q', 'quiet-output': 'Q', shell: 's', test: 'T', unquoted: 'u', version: 'V' };
      const c = Object.keys(tabla).filter((y) => y.startsWith(nom));
      const elegido = tabla[nom] ?? (c.length === 1 ? tabla[c[0]] : null);
      if (!elegido) { u.err(`getopt: unrecognized option '${x}'\n`); return u.st(2); }
      let v = null;
      if ('lnos'.includes(elegido)) { v = i >= 0 ? x.slice(i + 1) : a[++k]; if (v === undefined) { u.err(`getopt: option '--${nom}' requires an argument\n`); return u.st(2); } }
      if (opcGetopt(elegido, v)) return u.st(4);
      continue;
    }
    for (let j = 1; j < x.length; j++) {
      const c = x[j];
      if (!'aolnqQsTuhV'.includes(c)) { u.err(`getopt: invalid option -- '${c}'\n`); return u.st(2); }
      if ('lnos'.includes(c)) {
        let v = x.slice(j + 1);
        if (!v) { v = a[++k]; if (v === undefined) { u.err(`getopt: option requires an argument -- '${c}'\n`); return u.st(2); } }
        opcGetopt(c, v);
        break;
      }
      if (opcGetopt(c, null)) return u.st(4);
    }
  }
  function opcGetopt(c, v) {
    switch (c) {
      case 'a': soloLargas = true; break;
      case 'o': optstr = v; break;
      case 'l': ponerLargas(v); break;
      case 'n': nombre = v; break;
      case 'q': silErr = true; break;
      case 'Q': silSal = true; break;
      case 's': if (!['bash', 'sh', 'tcsh', 'csh'].includes(v)) falla(`unknown shell after -s or --shell argument`, 2); shell = v; break;
      case 'T': return true;
      case 'u': comillas = false; break;
      case 'h': case 'V': break;
    }
    return false;
  }
  if (optstr === null) {
    if (k >= a.length) falla('missing optstring argument', 2);
    optstr = a[k++];
  }
  return generar(a.slice(k));
};

// ---------------------------------------------------------------- el motor de diff (analyze.c y diffseq.h de GNU diff)
// A y B: líneas (cadenas de bytes, sin el '\n'); incA/incB: la última no acaba en '\n'. norm: la forma de comparar.
// Devuelve los cambios [{line0, line1, deleted, inserted}] (desde 0), como build_script de GNU.
function difMotor(A, B, { norm = (x) => x, incA = false, incB = false, horizonte = 0, minimo = false, robusto = true } = {}) {
  const N0 = A.length, N1 = B.length;
  // el principio y el final iguales (find_identical_ends): fuera del análisis, salvo «horizonte» líneas
  const igualCrudo = (i, j) => A[i] === B[j] && (i === N0 - 1 && incA) === (j === N1 - 1 && incB);
  let pre = 0;
  while (pre < N0 && pre < N1 && igualCrudo(pre, pre)) pre++;
  let suf = 0;
  while (suf < N0 - pre && suf < N1 - pre && igualCrudo(N0 - 1 - suf, N1 - 1 - suf)) suf++;
  pre = Math.max(0, pre - horizonte);
  suf = Math.max(0, suf - horizonte);
  const n0 = N0 - pre - suf, n1 = N1 - pre - suf;
  // clases de equivalencia (desde 1); la última incompleta solo es igual a la otra incompleta
  const clases = new Map();
  const clase = (s, inc) => {
    const k = (inc && robusto ? '\u0100' : '') + norm(s);
    let c = clases.get(k);
    if (c === undefined) { c = clases.size + 1; clases.set(k, c); }
    return c;
  };
  const eq0 = new Int32Array(n0), eq1 = new Int32Array(n1);
  for (let i = 0; i < n0; i++) eq0[i] = clase(A[pre + i], incA && pre + i === N0 - 1);
  for (let i = 0; i < n1; i++) eq1[i] = clase(B[pre + i], incB && pre + i === N1 - 1);
  const ch0 = new Uint8Array(n0 + 2), ch1 = new Uint8Array(n1 + 2);   // changed[-1] y changed[n]: 0 (desplazados en 1)
  // discard_confusing_lines
  const cuentas = [new Map(), new Map()];
  for (const x of eq0) cuentas[0].set(x, (cuentas[0].get(x) ?? 0) + 1);
  for (const x of eq1) cuentas[1].set(x, (cuentas[1].get(x) ?? 0) + 1);
  const desc = [new Uint8Array(n0), new Uint8Array(n1)];
  const eqs = [eq0, eq1], lens = [n0, n1];
  for (let f = 0; f < 2; f++) {
    const fin = lens[f], d = desc[f], otras = cuentas[1 - f], eq = eqs[f];
    let many = 5;
    for (let tem = Math.floor(fin / 64); (tem = tem >> 2) > 0;) many *= 2;
    for (let i = 0; i < fin; i++) {
      const nm = otras.get(eq[i]) ?? 0;
      if (nm === 0) d[i] = 1; else if (nm > many) d[i] = 2;
    }
  }
  for (let f = 0; f < 2; f++) {
    const fin = lens[f], d = desc[f];
    for (let i = 0; i < fin; i++) {
      if (d[i] === 2) d[i] = 0;
      else if (d[i] !== 0) {
        let j, prov = 0;
        for (j = i; j < fin; j++) { if (d[j] === 0) break; if (d[j] === 2) prov++; }
        while (j > i && d[j - 1] === 2) { d[--j] = 0; prov--; }
        const length = j - i;
        if (prov * 4 > length) { while (j > i) if (d[--j] === 2) d[j] = 0; }
        else {
          let minimum = 1;
          for (let tem = length >> 2; (tem >>= 2) > 0;) minimum <<= 1;
          minimum++;
          let consec = 0;
          for (j = 0, consec = 0; j < length; j++) {
            if (d[i + j] !== 2) consec = 0;
            else if (minimum === ++consec) j -= consec;
            else if (minimum < consec) d[i + j] = 0;
          }
          for (j = 0, consec = 0; j < length; j++) {
            if (j >= 8 && d[i + j] === 1) break;
            if (d[i + j] === 2) { consec = 0; d[i + j] = 0; }
            else if (d[i + j] === 0) consec = 0;
            else consec++;
            if (consec === 3) break;
          }
          i += length - 1;
          for (j = 0, consec = 0; j < length; j++) {
            if (j >= 8 && d[i - j] === 1) break;
            if (d[i - j] === 2) { consec = 0; d[i - j] = 0; }
            else if (d[i - j] === 0) consec = 0;
            else consec++;
            if (consec === 3) break;
          }
        }
      }
    }
  }
  const und = [[], []], real = [[], []];
  for (let f = 0; f < 2; f++) {
    const ch = f ? ch1 : ch0;
    for (let i = 0; i < lens[f]; i++) {
      if (minimo || desc[f][i] === 0) { und[f].push(eqs[f][i]); real[f].push(i); }
      else ch[i + 1] = 1;
    }
  }
  const xv = und[0], yv = und[1];
  const nx = xv.length, ny = yv.length;
  // compareseq con diag (el punto medio del camino más corto)
  const diags = nx + ny + 3;
  const fd = new Int32Array(2 * diags), bd = new Int32Array(2 * diags), off = ny + 1;
  let tooExpensive = 1;
  for (let dd = diags; dd !== 0; dd >>= 2) tooExpensive <<= 1;
  tooExpensive = Math.max(4096, tooExpensive);
  const diag = (xoff, xlim, yoff, ylim, findMin) => {
    const dmin = xoff - ylim, dmax = xlim - yoff, fmid = xoff - yoff, bmid = xlim - ylim;
    let fmin = fmid, fmax = fmid, bmin = bmid, bmax = bmid;
    const odd = ((fmid - bmid) & 1) !== 0;
    fd[off + fmid] = xoff;
    bd[off + bmid] = xlim;
    for (let c = 1; ; ++c) {
      if (fmin > dmin) fd[off + --fmin - 1] = -1; else ++fmin;
      if (fmax < dmax) fd[off + ++fmax + 1] = -1; else --fmax;
      for (let d = fmax; d >= fmin; d -= 2) {
        const tlo = fd[off + d - 1], thi = fd[off + d + 1];
        const x0 = tlo < thi ? thi : tlo + 1;
        let x = x0, y = x0 - d;
        while (x < xlim && y < ylim && xv[x] === yv[y]) { x++; y++; }
        fd[off + d] = x;
        if (odd && bmin <= d && d <= bmax && bd[off + d] <= x) return { xmid: x, ymid: y, lo: true, hi: true };
      }
      if (bmin > dmin) bd[off + --bmin - 1] = 0x7fffffff; else ++bmin;
      if (bmax < dmax) bd[off + ++bmax + 1] = 0x7fffffff; else --bmax;
      for (let d = bmax; d >= bmin; d -= 2) {
        const tlo = bd[off + d - 1], thi = bd[off + d + 1];
        const x0 = tlo < thi ? tlo : thi - 1;
        let x = x0, y = x0 - d;
        while (xoff < x && yoff < y && xv[x - 1] === yv[y - 1]) { x--; y--; }
        bd[off + d] = x;
        if (!odd && fmin <= d && d <= fmax && x <= fd[off + d]) return { xmid: x, ymid: y, lo: true, hi: true };
      }
      if (findMin) continue;
      if (c >= tooExpensive) {
        let fxybest = -1, fxbest = 0;
        for (let d = fmax; d >= fmin; d -= 2) {
          let x = Math.min(fd[off + d], xlim), y = x - d;
          if (ylim < y) { x = ylim + d; y = ylim; }
          if (fxybest < x + y) { fxybest = x + y; fxbest = x; }
        }
        let bxybest = 0x7fffffff, bxbest = 0;
        for (let d = bmax; d >= bmin; d -= 2) {
          let x = Math.max(xoff, bd[off + d]), y = x - d;
          if (y < yoff) { x = yoff + d; y = yoff; }
          if (x + y < bxybest) { bxybest = x + y; bxbest = x; }
        }
        if (xlim + ylim - bxybest < fxybest - (xoff + yoff)) return { xmid: fxbest, ymid: fxybest - fxbest, lo: true, hi: false };
        return { xmid: bxbest, ymid: bxybest - bxbest, lo: false, hi: true };
      }
    }
  };
  const pila = [[0, nx, 0, ny, minimo]];
  while (pila.length) {
    let [xoff, xlim, yoff, ylim, findMin] = pila.pop();
    while (xoff < xlim && yoff < ylim && xv[xoff] === yv[yoff]) { xoff++; yoff++; }
    while (xoff < xlim && yoff < ylim && xv[xlim - 1] === yv[ylim - 1]) { xlim--; ylim--; }
    if (xoff === xlim) { while (yoff < ylim) ch1[real[1][yoff++] + 1] = 1; continue; }
    if (yoff === ylim) { while (xoff < xlim) ch0[real[0][xoff++] + 1] = 1; continue; }
    const p = diag(xoff, xlim, yoff, ylim, findMin);
    pila.push([p.xmid, xlim, p.ymid, ylim, p.hi], [xoff, p.xmid, yoff, p.ymid, p.lo]);
  }
  // shift_boundaries
  for (let f = 0; f < 2; f++) {
    const ch = f ? ch1 : ch0, otro = f ? ch0 : ch1, eq = eqs[f], iEnd = lens[f];
    const C = (k) => ch[k + 1], O = (k) => otro[k + 1];
    let i = 0, j = 0;
    for (;;) {
      while (i < iEnd && !C(i)) { while (O(j++)); i++; }
      if (i === iEnd) break;
      let start = i, runlength, corresponding;
      while (C(++i));
      while (O(j)) j++;
      do {
        runlength = i - start;
        while (start && eq[start - 1] === eq[i - 1]) {
          ch[--start + 1] = 1;
          ch[--i + 1] = 0;
          while (C(start - 1)) start--;
          while (O(--j));
        }
        corresponding = O(j - 1) ? i : iEnd;
        while (i !== iEnd && eq[start] === eq[i]) {
          ch[start++ + 1] = 0;
          ch[i++ + 1] = 1;
          while (C(i)) i++;
          while (O(++j)) corresponding = i;
        }
      } while (runlength !== i - start);
      while (corresponding < i) {
        ch[--start + 1] = 1;
        ch[--i + 1] = 0;
        while (O(--j));
      }
    }
  }
  // build_script
  const cambios = [];
  let i0 = n0, i1 = n1;
  while (i0 >= 0 || i1 >= 0) {
    if (ch0[i0] | ch1[i1]) {
      const l0 = i0, l1 = i1;
      while (ch0[i0]) --i0;
      while (ch1[i1]) --i1;
      cambios.push({ line0: i0 + pre, line1: i1 + pre, deleted: l0 - i0, inserted: l1 - i1 });
    }
    i0--; i1--;
  }
  return cambios.reverse();
}

// Un fichero para diff: sus líneas (sin '\n'), si la última está incompleta, y si parece binario
function difFichero(s) {
  const L = s.split('\n');
  let inc = true;
  if (L[L.length - 1] === '') { L.pop(); inc = false; }
  if (!L.length) inc = false;
  return { L, inc, binario: s.includes('\0'), s };
}

// ---------------------------------------------------------------- diff
const DIF_LARGAS = { brief: 'q', 'report-identical-files': 's', context: 'C', unified: 'U', ed: 'e', rcs: 'n', 'side-by-side': 'y', width: 'W',
  'left-column': 'left-column', 'suppress-common-lines': 'suppress-common-lines', paginate: 'l', 'expand-tabs': 't', 'initial-tab': 'T',
  tabsize: 'tabsize', 'suppress-blank-empty': 'suppress-blank-empty', 'show-c-function': 'p', 'show-function-line': 'F', label: 'label',
  'ignore-case': 'i', 'ignore-file-name-case': 'ignore-file-name-case', 'no-ignore-file-name-case': 'no-ignore-file-name-case',
  'ignore-tab-expansion': 'E', 'ignore-trailing-space': 'Z', 'ignore-space-change': 'b', 'ignore-all-space': 'w', 'ignore-blank-lines': 'B',
  'ignore-matching-lines': 'I', text: 'a', 'strip-trailing-cr': 'strip-trailing-cr', recursive: 'r', 'new-file': 'N',
  'unidirectional-new-file': 'unidirectional-new-file', exclude: 'x', 'exclude-from': 'X', 'starting-file': 'S', 'from-file': 'from-file',
  'to-file': 'to-file', ifdef: 'D', 'old-group-format': 'old-group-format', 'new-group-format': 'new-group-format',
  'changed-group-format': 'changed-group-format', 'unchanged-group-format': 'unchanged-group-format', 'line-format': 'line-format',
  'old-line-format': 'old-line-format', 'new-line-format': 'new-line-format', 'unchanged-line-format': 'unchanged-line-format',
  normal: 'normal', minimal: 'd', 'horizon-lines': 'horizon-lines', 'speed-large-files': 'H', color: 'color', palette: 'palette',
  'no-dereference': 'no-dereference', 'show-function-line ': 'F', 'sdiff-merge-assist': 'sdiff-merge-assist' };
const DIF_SPEC = { q: true, s: true, c: true, C: 'valor', u: true, U: 'valor', e: true, n: true, y: true, W: 'valor', 'left-column': true,
  'suppress-common-lines': true, l: true, t: true, T: true, tabsize: 'valor', 'suppress-blank-empty': true, p: true, F: 'valor', label: 'valor',
  i: true, 'ignore-file-name-case': true, 'no-ignore-file-name-case': true, E: true, Z: true, b: true, w: true, B: true, I: 'valor', a: true,
  'strip-trailing-cr': true, r: true, N: true, 'unidirectional-new-file': true, x: 'valor', X: 'valor', S: 'valor', 'from-file': 'valor',
  'to-file': 'valor', D: 'valor', 'old-group-format': 'valor', 'new-group-format': 'valor', 'changed-group-format': 'valor',
  'unchanged-group-format': 'valor', 'line-format': 'valor', 'old-line-format': 'valor', 'new-line-format': 'valor',
  'unchanged-line-format': 'valor', normal: true, d: true, 'horizon-lines': 'valor', H: true, color: 'opcional', palette: 'valor',
  'no-dereference': true, 'sdiff-merge-assist': true };
for (let d = 0; d <= 9; d++) DIF_SPEC[String(d)] = true;

TEXTO.diff = function* (u, args) {
  const { o, op, orden } = opciones(u, args, DIF_SPEC, DIF_LARGAS, { estado: 2 });
  // -NUM (obsoleto): el contexto
  let ctxDig = '';
  for (const [c] of orden) if (/^\d$/.test(c)) ctxDig += c;
  // el estilo de salida: dos distintos son un error (specify_style)
  let estilo = null, contexto = 3;
  const poner = (e) => {
    if (estilo !== null && estilo !== e) falla("conflicting output style options\ndiff: Try 'diff --help' for more information.", 2);
    estilo = e;
  };
  for (const [c, v] of orden) {
    if (c === 'c') poner('context');
    else if (c === 'C') { poner('context'); contexto = numDif(v, 'context length'); }
    else if (c === 'u') poner('unified');
    else if (c === 'U') { poner('unified'); contexto = numDif(v, 'context length'); }
    else if (c === 'e') poner('ed');
    else if (c === 'n') poner('rcs');
    else if (c === 'y') poner('sdiff');
    else if (c === 'D') poner('ifdef');
    else if (c === 'normal') poner('normal');
    else if (/-format$/.test(c)) poner('ifdef');
  }
  estilo ??= 'normal';
  if (ctxDig && (estilo === 'context' || estilo === 'unified')) contexto = Number(ctxDig);
  // los formatos de -D y de grupo y de línea: dar dos veces uno con otro valor es un error (specify_value)
  const gf = {}, lf = {};
  const fijar = (t, k, v, opc) => {
    if (t[k] !== undefined && t[k] !== v) falla(`conflicting ${opc} option value '${v}'\ndiff: Try 'diff --help' for more information.`, 2);
    t[k] = v;
  };
  for (const [c, v] of orden) {
    if (c === 'D') {
      fijar(gf, 'unchanged', '%=', '-D');
      fijar(gf, 'old', `#ifndef ${v}\n%<#endif /* ! ${v} */\n`, '-D');
      fijar(gf, 'new', `#ifdef ${v}\n%>#endif /* ${v} */\n`, '-D');
      fijar(gf, 'changed', `#ifndef ${v}\n%<#else /* ${v} */\n%>#endif /* ${v} */\n`, '-D');
    } else if (c === 'line-format') for (const k of ['old', 'new', 'unchanged']) fijar(lf, k, v, '--line-format');
    else if (/^(old|new|changed|unchanged)-group-format$/.test(c)) fijar(gf, c.split('-')[0], v, '--' + c);
    else if (/^(old|new|unchanged)-line-format$/.test(c)) fijar(lf, c.split('-')[0], v, '--' + c);
  }
  if (o.q) estilo = 'brief';
  const etiquetas = o._label ?? [];
  if (etiquetas.length > 2) falla('too many file label options', 2);
  let ops = op;
  if (o['from-file'] !== undefined) ops = op.map((x) => [o['from-file'], x]).flat();
  else if (o['to-file'] !== undefined) ops = op.map((x) => [x, o['to-file']]).flat();
  if (o['from-file'] === undefined && o['to-file'] === undefined) {
    if (op.length < 2) { u.err(`diff: missing operand after '${op[op.length - 1] ?? 'diff'}'\ndiff: Try 'diff --help' for more information.\n`); return u.st(2); }
    if (op.length > 2) { u.err(`diff: extra operand '${op[2]}'\ndiff: Try 'diff --help' for more information.\n`); return u.st(2); }
  }
  const D = {
    o, estilo, contexto, etiquetas, ancho: o.W !== undefined ? numDif(o.W, 'width') : 130, tab: o.tabsize !== undefined ? numDif(o.tabsize, 'tabsize') : 8,
    ignorar: o.I !== undefined ? (o._I ?? []).map((r) => new RegExp(posixRe(aBin(r), false))) : [],
    funcion: o.F !== undefined ? new RegExp(posixRe(aBin(o.F), false)) : o.p ? /^[A-Za-z$_]/ : null,
    textoOpciones: difTextoOpciones(args, DIF_SPEC, DIF_LARGAS), gf, lf,
  };
  let peor = 0;
  for (let k = 0; k + 1 < ops.length; k += 2) {
    const r = yield* difPar(u, D, ops[k], ops[k + 1], true);
    peor = Math.max(peor, r);
  }
  return u.st(peor);
};
function numDif(v, que) { const n = natural(v); if (n === null) falla(`invalid ${que} '${v}'`, 2); return n; }

// La normalización de las líneas según -i -b -w -E -Z
function difNorm(o, tab = 8) {
  const fs = [];
  if (o['strip-trailing-cr']) fs.push((x) => x.replace(/\r$/, ''));
  if (o.w) fs.push((x) => x.replace(/[ \t\v\f\r]+/g, ''));
  else if (o.b) fs.push((x) => x.replace(/[ \t\v\f\r]+$/, '').replace(/[ \t\v\f\r]+/g, ' '));
  else {
    if (o.Z) fs.push((x) => x.replace(/[ \t\v\f\r]+$/, ''));
    if (o.E) fs.push((x) => { let r = '', c = 0; for (const ch of x) { if (ch === '\t') { const n = tab - (c % tab); r += ' '.repeat(n); c += n; } else { r += ch; c++; } } return r; });
  }
  if (o.i) fs.push((x) => x.replace(/[A-Z]/g, (c) => c.toLowerCase()));
  return fs.length ? (x) => fs.reduce((a, f) => f(a), x) : (x) => x;
}

// Compara dos rutas (ficheros o directorios); devuelve el código (0, 1, 2)
function* difPar(u, D, f1, f2, arriba, prefijoCab = null) {
  const o = D.o;
  const nodo = (f) => (f === '-' ? { t: 'f' } : u.fs.get(u.ruta(f)));
  let n1 = nodo(f1), n2 = nodo(f2);
  // -N: los que faltan, vacíos; --unidirectional-new-file: solo el primero
  if (!n1 && !((o.N || o['unidirectional-new-file']) && n2)) { u.err(`diff: ${f1}: No such file or directory\n`); return 2; }
  if (!n2 && !(o.N && n1)) { u.err(`diff: ${f2}: No such file or directory\n`); return 2; }
  if (!n1) n1 = { t: n2.t === 'd' ? 'd' : 'f', falta: true };
  if (!n2) n2 = { t: n1.t === 'd' ? 'd' : 'f', falta: true };
  // un directorio y un fichero: el fichero de igual nombre dentro del directorio
  if (arriba && n1.t === 'd' && n2.t !== 'd') { f1 = f1.replace(/\/+$/, '') + '/' + f2.split('/').pop(); return yield* difPar(u, D, f1, f2, false); }
  if (arriba && n2.t === 'd' && n1.t !== 'd') { f2 = f2.replace(/\/+$/, '') + '/' + f1.split('/').pop(); return yield* difPar(u, D, f1, f2, false); }
  if (n1.t === 'd' && n2.t === 'd') {
    const hijos = (f, n) => (n.falta ? [] : u.hijos(u.ruta(f)).map((h) => h.n));
    const excl = (o._x ?? []).map((p) => globRe(p));
    const nombres = [...new Set([...hijos(f1, n1), ...hijos(f2, n2)])].filter((x) => !excl.some((re) => re.test(x))).sort();
    let st = 0;
    const j = (a, b) => a.replace(/\/+$/, '') + '/' + b;
    for (const x of nombres) {
      if (arriba && o.S !== undefined && x < o.S) continue;
      const a = j(f1, x), b = j(f2, x);
      const na = n1.falta ? null : u.fs.get(u.ruta(a)), nb = n2.falta ? null : u.fs.get(u.ruta(b));
      if (!na || !nb) {
        if ((o.N && true) || (o['unidirectional-new-file'] && !na)) {
          if (o.r || (na ?? nb).t !== 'd') st = Math.max(st, yield* difPar(u, D, a, b, false, true));
          continue;
        }
        sacar(u, `Only in ${aBin(na ? f1 : f2)}: ${aBin(x)}\n`);
        st = Math.max(st, 1);
        continue;
      }
      if (na.t === 'd' && nb.t === 'd') {
        if (o.r) st = Math.max(st, yield* difPar(u, D, a, b, false, true));
        else sacar(u, `Common subdirectories: ${aBin(a)} and ${aBin(b)}\n`);
        continue;
      }
      if (na.t === 'd' || nb.t === 'd') {
        sacar(u, `File ${aBin(a)} is a ${na.t === 'd' ? 'directory' : 'regular file'} while file ${aBin(b)} is a ${nb.t === 'd' ? 'directory' : 'regular file'}\n`);
        st = Math.max(st, 1);
        continue;
      }
      st = Math.max(st, yield* difPar(u, D, a, b, false, true));
    }
    return st;
  }
  const leer = function* (f, n) {
    if (n.falta) return '';
    if (n.t === 'c' && n.dev === 'null') return '';
    const b = yield* bytes(u, f, { msg: (x, m) => `diff: ${x}: ${m}\n` });
    return b === null ? null : bin(b);
  };
  const s1 = yield* leer(f1, n1), s2 = yield* leer(f2, n2);
  if (s1 === null || s2 === null) return 2;
  const cab = prefijoCab ? `diff ${difOpcionesTexto(u, D)}${aBin(f1)} ${aBin(f2)}\n` : '';
  const r = difTextos(u, D, s1, s2, f1, f2, n1, n2, cab);
  return r;
}
function globRe(p) {
  let r = '^';
  for (const c of p) r += c === '*' ? '.*' : c === '?' ? '.' : /[\\^$.|+()[\]{}]/.test(c) ? '\\' + c : c;
  return new RegExp(r + '$');
}
// Las opciones tal como GNU las repite en «diff -r … a b»
function difOpcionesTexto(u, D) {
  return D.textoOpciones;
}
// Las opciones de la línea de órdenes (con sus valores), seguidas de un espacio, como switch_string de GNU
function difTextoOpciones(args, spec, largas) {
  let r = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a[0] !== '-' || a === '-') continue;
    r += a + ' ';
    if (a.startsWith('--')) {
      if (a.includes('=')) continue;
      const nom = Object.keys(largas).find((k) => k === a.slice(2)) ?? Object.keys(largas).find((k) => k.startsWith(a.slice(2)));
      if (nom && spec[largas[nom]] === 'valor' && i + 1 < args.length) r += args[++i] + ' ';
      continue;
    }
    for (let k = 1; k < a.length; k++) {
      if (spec[a[k]] === 'valor') { if (k === a.length - 1 && i + 1 < args.length) r += args[++i] + ' '; break; }
    }
  }
  return r;
}

// Dos textos (cadenas de bytes); escribe la salida y devuelve 0, 1 o 2
function difTextos(u, D, s1, s2, f1, f2, n1, n2, cab = '') {
  const o = D.o;
  const A = difFichero(o['strip-trailing-cr'] ? s1.replace(/\r\n/g, '\n') : s1), B = difFichero(o['strip-trailing-cr'] ? s2.replace(/\r\n/g, '\n') : s2);
  if (s1 === s2 && D.estilo !== 'sdiff' && D.estilo !== 'ifdef') {
    if (o.s) sacar(u, `Files ${aBin(f1)} and ${aBin(f2)} are identical\n`);
    return 0;
  }
  if (!o.a && (A.binario || B.binario)) {
    sacar(u, `Binary files ${aBin(f1)} and ${aBin(f2)} differ\n`);
    return 1;
  }
  const norm = difNorm(o, D.tab);
  const horizonte = D.estilo === 'context' || D.estilo === 'unified' ? D.contexto : 0;
  const cambios = difMotor(A.L, B.L, { norm, incA: A.inc, incB: B.inc, horizonte, minimo: !!o.d, robusto: D.estilo !== 'ed' });
  // los que solo tocan líneas que se ignoran (-B, -I)
  // analyze_hunk: con -B, vacía (o solo blancos si además hay -Z, -b o -w); con -I, si casa alguna
  const blancos = o.B && (o.Z || o.b || o.w);
  const ignorable = (l) => (o.B && (l === '' || (blancos && /^[ \t\n\v\f\r]*$/.test(l)))) || D.ignorar.some((re) => re.test(l));
  for (const c of cambios) {
    c.ignore = (o.B || D.ignorar.length) ? (() => { for (let i = 0; i < c.deleted; i++) if (!ignorable(A.L[c.line0 + i])) return false; for (let i = 0; i < c.inserted; i++) if (!ignorable(B.L[c.line1 + i])) return false; return true; })() : false;
  }
  const reales = cambios.filter((c) => !c.ignore);
  if (!reales.length && D.estilo !== 'sdiff' && D.estilo !== 'ifdef') {
    if (o.s) sacar(u, `Files ${aBin(f1)} and ${aBin(f2)} are identical\n`);
    return 0;
  }
  if (D.estilo === 'brief') { sacar(u, `Files ${aBin(f1)} and ${aBin(f2)} differ\n`); return 1; }
  let out = cab;
  const SIN_NL = '\\ No newline at end of file\n';
  const expandir = (l) => { if (!o.t) return l; let r = '', c = 0; for (const ch of l) { if (ch === '\t') { const n = D.tab - (c % D.tab); r += ' '.repeat(n); c += n; } else { r += ch; c++; } } return r; };
  // print_1_line_nl: la marca y un espacio (un tabulador con -T); en -u la marca va pegada (' ' se cambia por '\t')
  const sbe = !!o['suppress-blank-empty'];
  const linea = (flag, F, i, uni = false) => {
    const l = expandir(F.L[i]), vacia = F.L[i] === '';
    let p;
    if (uni) p = flag === ' ' ? (sbe && vacia ? '' : o.T ? '\t' : ' ') : flag + (o.T && !(sbe && vacia) ? '\t' : '');
    else p = flag + (sbe && vacia ? '' : o.T ? '\t' : ' ');
    return p + l + '\n' + (F.inc && i === F.L.length - 1 ? SIN_NL : '');
  };
  const rango = (a, b, sep = ',') => (a < b ? `${a}${sep}${b}` : `${b}`);   // líneas a..b (desde 1); vacío: la de antes
  if (D.estilo === 'normal') {
    for (const c of reales) {
      const r0 = rango(c.line0 + 1, c.line0 + c.deleted), r1 = rango(c.line1 + 1, c.line1 + c.inserted);
      out += `${r0}${c.deleted && c.inserted ? 'c' : c.deleted ? 'd' : 'a'}${r1}\n`;
      for (let i = 0; i < c.deleted; i++) out += linea('<', A, c.line0 + i);
      if (c.deleted && c.inserted) out += '---\n';
      for (let i = 0; i < c.inserted; i++) out += linea('>', B, c.line1 + i);
    }
  } else if (D.estilo === 'ed' || D.estilo === 'rcs') {
    const lista = D.estilo === 'ed' ? [...reales].reverse() : reales;
    for (const c of lista) {
      const f0 = c.line0 + 1, l0 = c.line0 + c.deleted;
      if (D.estilo === 'ed') {
        out += `${rango(f0, l0)}${c.deleted && c.inserted ? 'c' : c.deleted ? 'd' : 'a'}\n`;
        if (c.inserted) {
          let insertando = true;
          for (let i = 0; i < c.inserted; i++) {
            const l = B.L[c.line1 + i];
            if (!insertando) { out += 'a\n'; insertando = true; }
            if (l === '.') { out += '..\n.\ns/.//\n'; insertando = false; }
            else out += l + '\n';
          }
          if (insertando) out += '.\n';
        }
      } else {
        if (c.deleted) out += `d${f0} ${c.deleted}\n`;
        if (c.inserted) {
          out += `a${l0} ${c.inserted}\n`;
          for (let i = 0; i < c.inserted; i++) out += B.L[c.line1 + i] + (B.inc && c.line1 + i === B.L.length - 1 ? '' : '\n');
        }
      }
    }
  } else if (D.estilo === 'unified' || D.estilo === 'context') {
    const C = D.contexto;
    const fecha = (f, n, uni) => {
      const ms = n?.mtime ?? Date.now();
      if (uni) {
        const t = fechaLocal(ms), p2 = (x) => String(x).padStart(2, '0');
        return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())} ${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}:${p2(t.getUTCSeconds())}.${String(t.getUTCMilliseconds()).padStart(3, '0')}000000 ${zonaTexto(ms)}`;
      }
      return strftime('%a %b %e %H:%M:%S %Y', Math.floor(ms / 1000));
    };
    const uni = D.estilo === 'unified';
    const cabF = (marca, f, n, k) => (D.etiquetas[k] !== undefined ? `${marca} ${aBin(D.etiquetas[k])}\n` : `${marca} ${aBin(f)}\t${fecha(f, n, uni)}\n`);
    out += uni ? cabF('---', f1, n1, 0) + cabF('+++', f2, n2, 1) : cabF('***', f1, n1, 0) + cabF('---', f2, n2, 1);
    // los trozos: cambios a menos de 2C+1 líneas (C si el siguiente se ignora)
    let k = 0;
    while (k < cambios.length) {
      // saltar los ignorables sueltos al principio
      let ini = k;
      let fin = k;
      for (;;) {
        const top0 = cambios[fin].line0 + cambios[fin].deleted;
        const sig = cambios[fin + 1];
        if (!sig) break;
        const umbral = sig.ignore ? C : 2 * C + 1;
        if (sig.line0 - top0 < umbral) fin++; else break;
      }
      k = fin + 1;
      const grupo = cambios.slice(ini, fin + 1);
      if (grupo.every((c) => c.ignore)) continue;
      const a0 = grupo[0].line0, a1 = grupo[0].line1;
      const z0 = grupo[grupo.length - 1].line0 + grupo[grupo.length - 1].deleted, z1 = grupo[grupo.length - 1].line1 + grupo[grupo.length - 1].inserted;
      const first0 = Math.max(0, a0 - C), first1 = Math.max(0, a1 - C);
      const last0 = Math.min(A.L.length, z0 + C), last1 = Math.min(B.L.length, z1 + C);   // exclusivos
      let fn = '';
      if (D.funcion) {
        for (let i = first0 - 1; i >= 0; i--) if (D.funcion.test(A.L[i])) { fn = ' ' + A.L[i].replace(/^[ \t\v\f\r]+/, '').slice(0, 40).replace(/[ \t\v\f\r]+$/, ''); break; }
      }
      if (uni) {
        const ru = (a, n) => (n === 0 ? `${a},0` : n === 1 ? `${a + 1}` : `${a + 1},${n}`);
        out += `@@ -${ru(first0, last0 - first0)} +${ru(first1, last1 - first1)} @@${fn}\n`;
        let i = first0, j = first1;
        for (const c of grupo) {
          while (i < c.line0) { out += linea(' ', A, i++, true); j++; }
          for (let x = 0; x < c.deleted; x++) out += linea('-', A, i++, true);
          for (let x = 0; x < c.inserted; x++) out += linea('+', B, j++, true);
        }
        while (i < last0) { out += linea(' ', A, i++, true); j++; }
      } else {
        const rc = (a, b) => (b - a <= 0 ? `${b}` : b - a === 1 ? `${b}` : `${a + 1},${b}`);
        out += `***************${fn}\n*** ${rc(first0, last0)} ****\n`;
        const viejo = grupo.some((c) => c.deleted), nuevo2 = grupo.some((c) => c.inserted);
        if (viejo) {
          let g = 0;
          for (let i = first0; i < last0; i++) {
            while (g < grupo.length && grupo[g].line0 + grupo[g].deleted <= i) g++;
            const c = grupo[g];
            const pre = c && c.line0 <= i ? (c.inserted > 0 ? '!' : '-') : ' ';
            out += linea(pre, A, i);
          }
        }
        out += `--- ${rc(first1, last1)} ----\n`;
        if (nuevo2) {
          let g = 0;
          for (let j = first1; j < last1; j++) {
            while (g < grupo.length && grupo[g].line1 + grupo[g].inserted <= j) g++;
            const c = grupo[g];
            const pre = c && c.line1 <= j ? (c.deleted > 0 ? '!' : '+') : ' ';
            out += linea(pre, B, j);
          }
        }
      }
    }
  } else if (D.estilo === 'sdiff') {
    out += difLado(D, A, B, cambios.filter((c) => !c.ignore));
  } else if (D.estilo === 'ifdef') {
    out += difIfdef(D, A, B, reales);
  }
  sacar(u, out);
  return reales.length ? 1 : 0;
}

// diff -y (side.c): las dos columnas. difLadoFmt da la función que escribe una línea doble
function difLadoFmt(D) {
  const o = D.o, tab = D.tab, w = D.ancho;
  // diff.c: media línea y medianil (3 como mínimo); sin -t, media línea más medianil en tabuladores enteros
  const t = o.t ? 1 : tab, tg = t + 3;
  const sinAlinear = (w >> 1) + (tg >> 1) + (w & tg & 1);
  const off = sinAlinear - (sinAlinear % t);
  const hw = off <= 3 || w <= off ? 0 : Math.min(off - 3, w - off);
  const c2o = hw ? off : w;
  let out = '';
  const tabFromTo = (from, to) => {
    if (!o.t) for (let tb = from + tab - (from % tab); tb <= to; tb += tab) { out += '\t'; from = tb; }
    while (from++ < to) out += ' ';
    return to;
  };
  const media = (l, indent, bound) => {
    let ip = 0, op = 0;
    for (const c of l) {
      if (c === '\t') {
        const sp = tab - (ip % tab);
        if (ip === op) {
          let ts = op + sp;
          if (o.t) { if (bound < ts) ts = bound; for (; op < ts; op++) out += ' '; }
          else if (ts < bound) { op = ts; out += c; }
        }
        ip += sp;
      } else if (c === '\r') { out += c; tabFromTo(0, indent); ip = op = 0; }
      else if (c === '\b') {
        if (ip !== 0 && --ip < bound) {
          if (op <= ip) for (; op < ip; op++) out += ' ';
          else { op = ip; out += c; }
        }
      } else if (c === '\f' || c === '\v') out += c;
      else {
        const ancho = c >= ' ' && c < '\x7f' ? 1 : 0;
        ip += ancho;
        if (ip <= bound) { op = ip; out += c; }
      }
    }
    return op;
  };
  return (F, i, sep, G, j) => {
    out = '';
    let col = 0, nl = false;
    if (F) { nl = nl || !(F.inc && i === F.L.length - 1); col = media(F.L[i], 0, hw); }
    if (sep !== ' ') {
      col = tabFromTo(col, Math.floor((hw + c2o - 1) / 2)) + 1;
      if (sep === '|' && nl !== !(G.inc && j === G.L.length - 1)) sep = nl ? '/' : '\\';
      out += sep;
    }
    if (G) {
      nl = nl || !(G.inc && j === G.L.length - 1);
      if (G.L[j] !== '') { col = tabFromTo(col, c2o); media(G.L[j], col, hw); }
    }
    if (nl) out += '\n';
    return out;
  };
}
function difLado(D, A, B, cambios) {
  const o = D.o, linea = difLadoFmt(D);
  let out = '';
  const una = (F, i, sep, G, j) => { out += linea(F, i, sep, G, j); };
  let n0 = 0, n1 = 0;
  const comunes = (l0, l1) => {
    let i0 = n0, i1 = n1;
    if (!o['suppress-common-lines'] && (i0 !== l0 || i1 !== l1)) {
      if (o['sdiff-merge-assist']) out += `i${l0 - i0},${l1 - i1}\n`;
      if (!o['left-column']) {
        while (i0 !== l0 && i1 !== l1) una(A, i0++, ' ', B, i1++);
        while (i1 !== l1) una(null, 0, ')', B, i1++);
      }
      while (i0 !== l0) una(A, i0++, '(', null, 0);
    }
    n0 = l0; n1 = l1;
  };
  for (const c of cambios) {
    let first0 = c.line0, last0 = c.line0 + c.deleted - 1, first1 = c.line1, last1 = c.line1 + c.inserted - 1;
    comunes(first0, first1);
    if (o['sdiff-merge-assist']) out += `c${last0 - first0 + 1},${last1 - first1 + 1}\n`;
    let viejo = c.deleted > 0, nuevo = c.inserted > 0;
    if (viejo && nuevo) {
      let i = first0, j = first1;
      for (; i <= last0 && j <= last1; i++, j++) una(A, i, '|', B, j);
      viejo = i <= last0; nuevo = j <= last1;
      n0 = first0 = i; n1 = first1 = j;
    }
    if (nuevo) { for (let j = first1; j <= last1; j++) una(null, 0, '>', B, j); n1 = last1 + 1; }
    if (viejo) { for (let i = first0; i <= last0; i++) una(A, i, '<', null, 0); n0 = last0 + 1; }
  }
  comunes(A.L.length, B.L.length);
  return out;
}

// diff -D y los formatos de grupo y de línea (--old-group-format…, --line-format…)
function difIfdef(D, A, B, cambios) {
  const o = D.o;
  // diff.c: sin --old/--new-group-format valen el de cambiados (si lo hay); sin el de cambiados, viejo + nuevo
  const gf = D.gf ?? {}, lf = D.lf ?? {};
  const G = { old: gf.old ?? gf.changed ?? '%<', new: gf.new ?? gf.changed ?? '%>', unchanged: gf.unchanged ?? '%=' };
  G.changed = gf.changed ?? G.old + G.new;
  const L = { old: lf.old ?? '%l\n', new: lf.new ?? '%l\n', unchanged: lf.unchanged ?? '%l\n' };
  for (const k of ['old', 'new', 'changed', 'unchanged']) G[k] = aBin(G[k]);
  for (const k of ['old', 'new', 'unchanged']) L[k] = aBin(L[k]);
  let out = '';
  const char = (f, i) => {   // %c'X' y %c'\OOO'
    const m = /^c'(\\[0-7]{1,3}|\\.|[^'])'/.exec(f.slice(i));
    if (!m) return null;
    const x = m[1];
    return [x[0] === '\\' ? (/^\\[0-7]/.test(x) ? String.fromCharCode(parseInt(x.slice(1), 8)) : x[1]) : x, m[0].length];
  };
  const linea = (fmt, F, i) => {
    const l = F.L[i], nl = !(F.inc && i === F.L.length - 1);
    for (let k = 0; k < fmt.length; k++) {
      const c = fmt[k];
      if (c !== '%') { out += c; continue; }
      const d = fmt[k + 1];
      if (d === 'l') { out += l; k++; }
      else if (d === 'L') { out += l + (nl ? '\n' : ''); k++; }
      else if (d === '%') { out += '%'; k++; }
      else if (d === 'c') { const r = char(fmt, k + 1); if (r) { out += r[0]; k += r[1]; } else out += c; }
      else { const m = /^([-0-9]*)([doxX])n/.exec(fmt.slice(k + 1)); if (m) { out += numFmt(m, i + 1); k += m[0].length; } else out += c; }
    }
  };
  const numFmt = (m, v) => {
    let s = m[2] === 'o' ? v.toString(8) : m[2] === 'x' ? v.toString(16) : m[2] === 'X' ? v.toString(16).toUpperCase() : String(v);
    const w = Number(m[1].replace(/^-/, '').replace(/^0/, '') || 0);
    if (m[1].startsWith('-')) s = s.padEnd(w); else if (m[1].startsWith('0')) s = s.padStart(w, '0'); else s = s.padStart(w);
    return s;
  };
  const grupo = (fmt, a0, a1, b0, b1) => {   // las líneas [a0, a1) de A y [b0, b1) de B
    for (let k = 0; k < fmt.length; k++) {
      const c = fmt[k];
      if (c !== '%') { out += c; continue; }
      const d = fmt[k + 1];
      if (d === '<') { for (let i = a0; i < a1; i++) linea(L.old, A, i); k++; }
      else if (d === '>') { for (let i = b0; i < b1; i++) linea(L.new, B, i); k++; }
      else if (d === '=') { for (let i = a0; i < a1; i++) linea(L.unchanged, A, i); k++; }
      else if (d === '%') { out += '%'; k++; }
      else if (d === 'c') { const r = char(fmt, k + 1); if (r) { out += r[0]; k += r[1]; } else out += c; }
      else {
        const m = /^([-0-9]*)([doxX])([efln mEFLNM])/.exec(fmt.slice(k + 1));
        if (!m) { out += c; continue; }
        const viejo = m[3] === m[3].toUpperCase();
        const [p, q2] = viejo ? [a0, a1] : [b0, b1];
        const v = { e: p, f: p + 1, l: q2, m: q2 + 1, n: q2 - p }[m[3].toLowerCase()];
        out += numFmt(m, v);
        k += m[0].length;
      }
    }
  };
  let i = 0, j = 0;
  for (const c of cambios) {
    if (c.line0 > i) grupo(G.unchanged, i, c.line0, j, c.line1);
    const fmt = c.deleted && c.inserted ? G.changed : c.deleted ? G.old : G.new;
    grupo(fmt, c.line0, c.line0 + c.deleted, c.line1, c.line1 + c.inserted);
    i = c.line0 + c.deleted; j = c.line1 + c.inserted;
  }
  if (i < A.L.length) grupo(G.unchanged, i, A.L.length, j, B.L.length);
  return out;
}

// ---------------------------------------------------------------- sdiff (sin -o: el diff -y de GNU)
TEXTO.sdiff = function* (u, args) {
  const { o, op } = opciones(u, args, { a: true, b: true, B: true, d: true, E: true, H: true, i: true, I: 'valor', l: true, o: 'valor', s: true, t: true,
    w: 'valor', W: true, Z: true, v: true, tabsize: 'valor', 'strip-trailing-cr': true, 'diff-program': 'valor' },
  { text: 'a', 'ignore-space-change': 'b', 'ignore-blank-lines': 'B', minimal: 'd', 'ignore-tab-expansion': 'E', 'speed-large-files': 'H',
    'ignore-case': 'i', 'ignore-matching-lines': 'I', 'left-column': 'l', output: 'o', 'suppress-common-lines': 's', 'expand-tabs': 't',
    width: 'w', 'ignore-all-space': 'W', 'ignore-trailing-space': 'Z', version: 'v', tabsize: 'tabsize', 'strip-trailing-cr': 'strip-trailing-cr',
    'diff-program': 'diff-program' }, { estado: 2 });
  if (op.length !== 2) {
    u.err((op.length < 2 ? `sdiff: missing operand after '${op[op.length - 1] ?? 'sdiff'}'\n` : `sdiff: extra operand '${op[2]}'\n`) + "sdiff: Try 'sdiff --help' for more information.\n");
    return u.st(2);
  }
  const a = ['-y'];
  if (o.a) a.push('-a'); if (o.b) a.push('-b'); if (o.B) a.push('-B'); if (o.d) a.push('-d'); if (o.E) a.push('-E'); if (o.i) a.push('-i');
  for (const r of o._I ?? []) a.push('-I', r);
  if (o.l) a.push('--left-column'); if (o.t) a.push('-t');
  if (o.w !== undefined) a.push('-W', o.w); if (o.W) a.push('-w'); if (o.Z) a.push('-Z');
  if (o.tabsize !== undefined) a.push('--tabsize', o.tabsize); if (o['strip-trailing-cr']) a.push('--strip-trailing-cr');
  if (o.o === undefined) {
    if (o.s) a.push('--suppress-common-lines');
    return yield* TEXTO.diff(u, [...a, '--', ...op]);
  }
  // -o FICHERO: la mezcla, con las órdenes (l, r, s, v, q…) por la entrada estándar, como hace sdiff con el terminal
  const D = { o: { ...opciones(u, a, DIF_SPEC, DIF_LARGAS, { estado: 2 }).o }, tab: o.tabsize !== undefined ? numDif(o.tabsize, 'tabsize') : 8,
    ancho: o.w !== undefined ? numDif(o.w, 'width') : 130, ignorar: (o._I ?? []).map((r) => new RegExp(posixRe(aBin(r), false))) };
  const leer = function* (f) { const b = yield* bytes(u, f, { msg: (x, m) => `sdiff: ${x}: ${m}\n` }); return b === null ? null : bin(b); };
  const s1 = yield* leer(op[0]); if (s1 === null) return u.st(2);
  const s2 = yield* leer(op[1]); if (s2 === null) return u.st(2);
  const A = difFichero(s1), B = difFichero(s2);
  const norm = difNorm(D.o, D.tab);
  const cambios = difMotor(A.L, B.L, { norm, incA: A.inc, incB: B.inc, minimo: !!o.d });
  const blancos = o.B && (o.Z || o.b || o.W);
  const ignorable = (l) => (o.B && (l === '' || (blancos && /^[ \t\n\v\f\r]*$/.test(l)))) || D.ignorar.some((re) => re.test(l));
  const reales = cambios.filter((c) => {
    if (!o.B && !D.ignorar.length) return true;
    for (let i = 0; i < c.deleted; i++) if (!ignorable(A.L[c.line0 + i])) return true;
    for (let i = 0; i < c.inserted; i++) if (!ignorable(B.L[c.line1 + i])) return true;
    return false;
  });
  const una = difLadoFmt(D);
  const texto = (F, i) => F.L[i] + (F.inc && i === F.L.length - 1 ? '' : '\n');
  const entrada = bin(aBytes(u.entrada()));
  let pos = 0;
  const car = () => (pos < entrada.length ? entrada[pos++] : null);
  const sinBlanco = () => { let c; while ((c = car()) !== null && /[ \t\v\f\r]/.test(c)); return c; };
  const hastaFin = () => { let c; while ((c = car()) !== null && c !== '\n'); };
  const AYUDA = 'ed:\tEdit then use both versions, each decorated with a header.\neb:\tEdit then use both versions.\n' +
    'el or e1:\tEdit then use the left version.\ner or e2:\tEdit then use the right version.\ne:\tDiscard both versions then edit a new one.\n' +
    'l or 1:\tUse the left version.\nr or 2:\tUse the right version.\ns:\tSilently include common lines.\nv:\tVerbosely include common lines.\nq:\tQuit.\n';
  let callar = !!o.s, out = '', fich = '', n0 = 0, n1 = 0, estado = reales.length ? 1 : 0;
  const comunes = (l0, l1) => {
    let i0 = n0, i1 = n1;
    for (let i = n0; i < l0; i++) fich += texto(A, i);
    if (!callar && (i0 !== l0 || i1 !== l1)) {
      if (!o.l) {
        while (i0 !== l0 && i1 !== l1) out += una(A, i0++, ' ', B, i1++);
        while (i1 !== l1) out += una(null, 0, ')', B, i1++);
      }
      while (i0 !== l0) out += una(A, i0++, '(', null, 0);
    }
    n0 = l0; n1 = l1;
  };
  let seguir = true;
  for (const c of reales) {
    comunes(c.line0, c.line1);
    let i = c.line0, j = c.line1;
    const z0 = c.line0 + c.deleted, z1 = c.line1 + c.inserted;
    for (; i < z0 && j < z1; i++, j++) out += una(A, i, '|', B, j);
    for (; j < z1; j++) out += una(null, 0, '>', B, j);
    for (; i < z0; i++) out += una(A, i, '<', null, 0);
    // la orden para este trozo
    let hecho = false;
    while (!hecho) {
      out += '%';
      const c0 = sinBlanco();
      if (c0 === null) { seguir = false; break; }
      if ('12lrsvq'.includes(c0)) {
        if (sinBlanco() !== '\n') { u.err(AYUDA); hastaFin(); continue; }
        if (c0 === '1' || c0 === 'l') { for (let k = c.line0; k < z0; k++) fich += texto(A, k); hecho = true; }
        else if (c0 === '2' || c0 === 'r') { for (let k = c.line1; k < z1; k++) fich += texto(B, k); hecho = true; }
        else if (c0 === 's') callar = true;
        else if (c0 === 'v') callar = false;
        else { seguir = false; break; }
      } else if (c0 === 'e') {
        const c1 = sinBlanco();
        if (c1 !== '\n' && !(c1 !== null && '12bdlr'.includes(c1) && sinBlanco() === '\n')) { u.err(AYUDA); hastaFin(); continue; }
        sacar(u, out);
        u.err("sdiff: subsidiary program 'ed' not found\n");
        yield* u.escribir(o.o, deBinTexto(fich));
        return u.st(2);
      } else {
        if (c0 !== '\n') hastaFin();
        u.err(AYUDA);
      }
    }
    if (!seguir) break;
    n0 = z0; n1 = z1;
  }
  if (seguir) comunes(A.L.length, B.L.length);
  sacar(u, out);
  yield* u.escribir(o.o, deBinTexto(fich));
  return u.st(seguir ? estado : 2);
};

// ---------------------------------------------------------------- cmp
TEXTO.cmp = function* (u, args) {
  const { o, op } = opciones(u, args, { b: true, i: 'valor', l: true, n: 'valor', s: true, v: true },
    { 'print-bytes': 'b', 'ignore-initial': 'i', verbose: 'l', bytes: 'n', quiet: 's', silent: 's', version: 'v' }, { estado: 2 });
  if (o.l && o.s) falla('options -l and -s are incompatible', 2);
  if (!op.length) { u.err("cmp: missing operand after 'cmp'\ncmp: Try 'cmp --help' for more information.\n"); return u.st(2); }
  if (op.length > 4) { u.err(`cmp: invalid --ignore-initial value '${op[4]}'\n`); return u.st(2); }
  const tam = (v) => {
    const m = /^(\d+)(kB|KB|K|k|KiB|MB|M|MiB|GB|G|GiB|TB|T|TiB|b)?$/.exec(v);
    if (!m) return null;
    const mul = { kB: 1e3, KB: 1e3, K: 1024, k: 1024, KiB: 1024, MB: 1e6, M: 2 ** 20, MiB: 2 ** 20, GB: 1e9, G: 2 ** 30, GiB: 2 ** 30, TB: 1e12, T: 2 ** 40, TiB: 2 ** 40, b: 512 }[m[2]] ?? 1;
    return Number(m[1]) * mul;
  };
  let salto = [0, 0];
  if (o.i !== undefined) {
    const p = o.i.split(':');
    const a = tam(p[0]), b = p.length > 1 ? tam(p[1]) : a;
    if (a === null || b === null) falla(`invalid --ignore-initial value '${o.i}'`, 2);
    salto = [a, b];
  }
  if (op[2] !== undefined) { const v = tam(op[2]); if (v === null) falla(`invalid --ignore-initial value '${op[2]}'`, 2); salto[0] = v; }
  if (op[3] !== undefined) { const v = tam(op[3]); if (v === null) falla(`invalid --ignore-initial value '${op[3]}'`, 2); salto[1] = v; }
  let lim = Infinity;
  if (o.n !== undefined) { const v = tam(o.n); if (v === null) falla(`invalid --bytes value '${o.n}'`, 2); lim = v; }
  const [f1, f2 = '-'] = op;
  const msg = (x, m) => (o.s ? '' : `cmp: ${x}: ${m}\n`);
  const a0 = yield* bytes(u, f1, { msg }); if (a0 === null) return u.st(2);
  const b0 = f1 === f2 ? a0 : yield* bytes(u, f2, { msg }); if (b0 === null) return u.st(2);
  const a = a0.subarray(Math.min(salto[0], a0.length)), b = b0.subarray(Math.min(salto[1], b0.length));
  const n = Math.min(a.length, b.length, lim);
  const pc = (x) => { const c = String.fromCharCode(x); if (x >= 128) { const y = x - 128; return 'M-' + (y < 32 ? '^' + String.fromCharCode(y + 64) : y === 127 ? '^?' : String.fromCharCode(y)); } return x < 32 ? '^' + String.fromCharCode(x + 64) : x === 127 ? '^?' : c; };
  let linea = 1, dif = false, out = '';
  // el ancho del número de byte (-l): el menor de lo que queda en los ficheros normales y de -n
  let maxB = lim === Infinity ? 9223372036854775807n : BigInt(lim);
  for (const [f, x] of [[f1, a], [f2, b]]) if (f !== '-' && u.fs.get(u.ruta(f))?.t === 'f' && BigInt(x.length) < maxB) maxB = BigInt(x.length);
  const ancho = String(maxB).length;
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) {
      if (o.s) return u.st(1);
      if (o.l) {
        dif = true;
        out += `${String(i + 1).padStart(ancho)} ${a[i].toString(8).padStart(3)} ${o.b ? pc(a[i]).padEnd(4) + ' ' : ''}${b[i].toString(8).padStart(3)}${o.b ? ' ' + pc(b[i]) : ''}\n`;
        continue;
      }
      out += `${aBin(f1)} ${aBin(f2)} differ: ${o.b ? 'byte' : 'char'} ${i + 1}, line ${linea}${o.b ? ` is ${a[i].toString(8).padStart(3)} ${pc(a[i])} ${b[i].toString(8).padStart(3)} ${pc(b[i])}` : ''}\n`;
      sacar(u, out);
      return u.st(1);
    }
    if (a[i] === 10) linea++;
  }
  sacar(u, out);
  if (a.length !== b.length && n < lim) {
    const corto = qs(a.length < b.length ? f1 : f2);
    const nl = (a.length < b.length ? a : b)[n - 1] === 10;
    if (!o.s) u.err(`cmp: EOF on ${corto} ${n === 0 ? 'which is empty' : `after byte ${n}${o.l ? '' : nl ? `, line ${linea - 1}` : `, in line ${linea}`}`}\n`);
    return u.st(1);
  }
  return u.st(dif ? 1 : 0);
};

// ---------------------------------------------------------------- diff3 (diff3.c de GNU: dos diff contra el común y su mezcla)
TEXTO.diff3 = function* (u, args) {
  const { o, op, orden } = opciones(u, args, { A: true, a: true, E: true, e: true, i: true, L: 'valor', m: true, T: true, x: true, X: true, '3': true, v: true,
    'strip-trailing-cr': true, 'diff-program': 'valor' },
  { 'show-all': 'A', text: 'a', 'show-overlap': 'E', ed: 'e', label: 'L', merge: 'm', 'initial-tab': 'T', overlap_only: 'x', 'overlap-only': 'x',
    'easy-only': '3', version: 'v', 'strip-trailing-cr': 'strip-trailing-cr', 'diff-program': 'diff-program' }, { estado: 2 });
  let incompat = 0, mostrar2 = false, marcar = false, soloSolape = false, soloFacil = false;
  for (const [c] of orden) {
    if (c === 'A') { mostrar2 = true; marcar = true; incompat++; }
    else if (c === 'x') { soloSolape = true; incompat++; }
    else if (c === '3') { soloFacil = true; incompat++; }
    else if (c === 'X') { soloSolape = true; incompat++; }   // diffutils 3.12: -X sale como -x (sin marcas)
    else if (c === 'E') { marcar = true; incompat++; }
    else if (c === 'e') incompat++;
  }
  const mezcla = !!o.m, edscript = incompat > 0 && !mezcla;
  if (!incompat && mezcla) { mostrar2 = true; marcar = true; }
  const etiquetas = o._L ?? [];
  if (etiquetas.length > 3) { u.err("diff3: too many file label options\ndiff3: Try 'diff3 --help' for more information.\n"); return u.st(2); }
  if (incompat > 1 || (o.i && mezcla) || (etiquetas.length && !marcar)) { u.err("diff3: incompatible options\ndiff3: Try 'diff3 --help' for more information.\n"); return u.st(2); }
  if (op.length !== 3) {
    u.err(op.length < 3 ? `diff3: missing operand after '${op[op.length - 1] ?? 'diff3'}'\n` : `diff3: extra operand '${op[3]}'\n`);
    u.err("diff3: Try 'diff3 --help' for more information.\n");
    return u.st(2);
  }
  const nombres = [0, 1, 2].map((k) => (etiquetas[k] !== undefined ? aBin(etiquetas[k]) : aBin(op[k])));
  let comun = 2 - (edscript || mezcla ? 1 : 0);
  if (op[comun] === '-') {
    comun = 3 - comun;
    if (op[0] === '-' || op[comun] === '-') falla("'-' specified for more than one input file", 2);
  }
  const mapa = [0, 3 - comun, comun], inverso = [];
  for (let k = 0; k < 3; k++) inverso[mapa[k]] = k;
  // los tres ficheros, por índice interno (0, 1: los otros; 2: el común)
  const F = [];
  for (let k = 0; k < 3; k++) {
    const b = yield* bytes(u, op[inverso[k]], { msg: (x, m) => `diff3: ${x}: ${m}\n` });
    if (b === null) return u.st(2);
    let s = bin(b);
    if (o['strip-trailing-cr']) s = s.replace(/\r\n/g, '\n');
    F[k] = difFichero(s);
  }
  const texto = (G, i) => G.L[i] + (G.inc && i === G.L.length - 1 ? '' : '\n');
  // los bloques de diff COMÚN OTRO: rangos desde 1, [lo, hi] (hi = lo - 1 si está vacío)
  const hilo = (k) => difMotor(F[2].L, F[k].L, { incA: F[2].inc, incB: F[k].inc, horizonte: 100 })
    .map((c) => ({ c: [c.line0 + 1, c.line0 + c.deleted], x: [c.line1 + 1, c.line1 + c.inserted] }));
  const cur = [hilo(0), hilo(1)].map((h) => ({ h, i: 0 }));
  const bloques = [];
  let ultimo = { r: [[0, 0], [0, 0], [0, 0]] };
  const mapa2 = (b, desde, hasta, n, alto) => n - b[desde][alto ? 1 : 0] + b[hasta][alto ? 1 : 0];
  while (cur[0].i < cur[0].h.length || cur[1].i < cur[1].h.length) {
    const usando = [[], []];
    const base = cur[0].i >= cur[0].h.length ? 1 : cur[1].i >= cur[1].h.length ? 0 : (cur[0].h[cur[0].i].c[0] > cur[1].h[cur[1].i].c[0] ? 1 : 0);
    let alto = base;
    let marca = cur[alto].h[cur[alto].i].c[1];
    usando[alto].push(cur[alto].h[cur[alto].i++]);
    let otro = alto ^ 1;
    while (cur[otro].i < cur[otro].h.length && cur[otro].h[cur[otro].i].c[0] <= marca + 1) {
      const d = cur[otro].h[cur[otro].i++];
      usando[otro].push(d);
      if (marca < d.c[1]) { alto ^= 1; marca = d.c[1]; }
      otro = alto ^ 1;
    }
    const lowc = usando[base][0].c[0], highc = usando[alto][usando[alto].length - 1].c[1];
    const r = [null, null, [lowc, highc]];
    for (let d = 0; d < 2; d++) {
      if (usando[d].length) {
        const p = usando[d][0], q2 = usando[d][usando[d].length - 1];
        r[d] = [lowc - p.c[0] + p.x[0], highc - q2.c[1] + q2.x[1]];
      } else {
        r[d] = [lowc - ultimo.r[2][1] + ultimo.r[d][1], highc - ultimo.r[2][1] + ultimo.r[d][1]];
      }
    }
    const lineas = (k) => { const a = []; for (let i = r[k][0]; i <= r[k][1]; i++) a.push(texto(F[k], i - 1)); return a; };
    const b = { r, lin: [lineas(0), lineas(1), lineas(2)] };
    if (!usando[0].length) b.corr = 2;        // DIFF_2ND (interno: el otro 1)
    else if (!usando[1].length) b.corr = 1;   // DIFF_1ST
    else b.corr = b.lin[0].length === b.lin[1].length && b.lin[0].every((x, i) => x === b.lin[1][i]) ? 3 : 0;   // DIFF_3RD o DIFF_ALL
    bloques.push(b);
    ultimo = b;
  }
  void mapa2;
  const tipo = (b) => (b.corr === 0 ? 0 : 1 + inverso[b.corr - 1]);   // en índices del usuario: 0 todos, 1..3 el distinto
  const N = (b, k) => b.r[k][1] - b.r[k][0] + 1;
  let out = '', conflictos = false;
  if (edscript) {
    const puntos = (b, k) => { let lead = false; for (const l of b.lin[k]) { if (l[0] === '.') { lead = true; out += '.'; } out += l; } return lead; };
    const despuntar = (lead, ini, n) => { out += '.\n'; if (lead) { if (n === 1) out += `${ini}s/^\\.//\n`; else if (n > 1) out += `${ini},${ini + n - 1}s/^\\.//\n`; } };
    for (const b of [...bloques].reverse()) {
      const t = tipo(b);
      let conflicto;
      if (t === 2) { if (!mostrar2) continue; conflicto = true; }
      else if (t === 3) { if (soloSolape) continue; conflicto = false; }
      else if (t === 0) { if (soloFacil) continue; conflicto = marcar; }
      else continue;
      const low0 = b.r[mapa[0]][0], high0 = b.r[mapa[0]][1];
      if (conflicto) {
        conflictos = true;
        out += `${high0}a\n`;
        let lead = false;
        if (t === 0) {
          if (mostrar2) { out += `||||||| ${nombres[1]}\n`; lead = puntos(b, mapa[1]); }
          out += '=======\n';
          lead = puntos(b, mapa[2]) || lead;
        }
        out += `>>>>>>> ${nombres[2]}\n`;
        despuntar(lead, high0 + 2, N(b, mapa[1]) + N(b, mapa[2]) + 1);
        out += `${low0 - 1}a\n<<<<<<< ${t === 0 ? nombres[0] : nombres[1]}\n`;
        lead = false;
        if (t === 2) { lead = puntos(b, mapa[1]); out += '=======\n'; }
        despuntar(lead, low0 + 1, N(b, mapa[1]));
      } else if (N(b, mapa[2]) === 0) {
        out += low0 === high0 ? `${low0}d\n` : `${low0},${high0}d\n`;
      } else {
        out += high0 - low0 === -1 ? `${high0}a\n` : high0 === low0 ? `${high0}c\n` : `${low0},${high0}c\n`;
        despuntar(puntos(b, mapa[2]), low0, N(b, mapa[2]));
      }
    }
    if (o.i) out += 'w\nq\n';
  } else if (mezcla) {
    const F0 = F[mapa[0]];
    let leidas = 0;
    for (const b of bloques) {
      const t = tipo(b);
      let conflicto, fmt2 = '<<<<<<< ';
      if (t === 2) { if (!mostrar2) continue; conflicto = true; }
      else if (t === 3) { if (soloSolape) continue; conflicto = false; }
      else if (t === 0) { if (soloFacil) continue; conflicto = marcar; fmt2 = '||||||| '; }
      else continue;
      for (let i = leidas; i < b.r[mapa[0]][0] - 1; i++) out += texto(F0, i);
      leidas = Math.max(leidas, b.r[mapa[0]][0] - 1);
      if (conflicto) {
        conflictos = true;
        if (t === 0) { out += `<<<<<<< ${nombres[0]}\n`; out += b.lin[mapa[0]].join(''); }
        if (mostrar2) { out += `${fmt2}${nombres[1]}\n`; out += b.lin[mapa[1]].join(''); }
        out += '=======\n';
      }
      out += b.lin[mapa[2]].join('');
      if (conflicto) out += `>>>>>>> ${nombres[2]}\n`;
      leidas += N(b, mapa[0]);
    }
    for (let i = leidas; i < F0.L.length; i++) out += texto(F0, i);
  } else {
    const pre = o.T ? '\t' : '  ';
    const salto = [2, 3, 1];
    for (const b of bloques) {
      let x = '', noImprimir, raro;
      if (b.corr === 0) { noImprimir = 3; raro = 3; }
      else { raro = inverso[b.corr - 1]; x = String(raro + 1); noImprimir = raro === 0 ? 1 : 0; }
      out += `====${x}\n`;
      for (let i = 0; i < 3; i = raro === 1 ? salto[i] : i + 1) {
        const k = mapa[i], lo = b.r[k][0], hi = b.r[k][1];
        out += `${i + 1}:` + (lo - hi === 1 ? `${lo - 1}a\n` : lo === hi ? `${lo}c\n` : `${lo},${hi}c\n`);
        if (i === noImprimir) continue;
        if (lo <= hi) {
          for (const l of b.lin[k]) out += pre + l;
          const ul = b.lin[k][b.lin[k].length - 1];
          if (!ul.endsWith('\n')) out += '\n\\ No newline at end of file\n';
        }
      }
    }
  }
  sacar(u, out);
  return u.st(conflictos ? 1 : 0);
};

// ---------------------------------------------------------------- ptx (ptx.c de coreutils)
// Las expresiones de ptx son de Emacs: \( \) \| agrupan; ( ) | { } son literales; + ? * operan
function emacsRe(s) {
  let r = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '[') {   // la clase, tal cual
      let j = i + 1;
      if (s[j] === '^') j++;
      if (s[j] === ']') j++;
      while (j < s.length && s[j] !== ']') { if (s[j] === '[' && /[:.=]/.test(s[j + 1] ?? '')) { const k = s.indexOf(s[j + 1] + ']', j + 2); j = k < 0 ? j + 1 : k + 2; } else j++; }
      r += s.slice(i, j + 1);
      i = j;
    } else if (c === '\\') {
      const d = s[++i];
      if (d === undefined) r += '\\\\';
      else if (d === '(' || d === ')' || d === '|') r += d;
      else if (d === '{' || d === '}') r += '\\' + d;
      else if (d === '`') r += '^';
      else if (d === "'") r += '$';
      else r += '\\' + d;
    } else if (c === '(' || c === ')' || c === '|' || c === '{' || c === '}') r += '\\' + c;
    else r += c;
  }
  return posixRe(r, true);
}

TEXTO.ptx = function* (u, args) {
  const { o, op } = opciones(u, args, { A: true, F: 'valor', G: true, M: 'valor', O: true, R: true, S: 'valor', T: true, W: 'valor', b: 'valor', i: 'valor',
    f: true, g: 'valor', o: 'valor', t: true, r: true, w: 'valor', format: 'valor' },
  { 'auto-reference': 'A', 'break-file': 'b', 'flag-truncation': 'F', 'ignore-case': 'f', 'gap-size': 'g', 'ignore-file': 'i', 'macro-name': 'M',
    'only-file': 'o', references: 'r', 'right-side-refs': 'R', format: 'format', 'sentence-regexp': 'S', traditional: 'G', 'typeset-mode': 't',
    width: 'w', 'word-regexp': 'W' });
  const desesc = (s) => s.replace(/\\(x[0-9A-Fa-f]{1,3}|0[0-7]{0,3}|[abcfnrtv]|.|$)/gs, (m, e) => {
    if (e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16) & 255);
    if (e[0] === '0') return String.fromCharCode(parseInt(e.slice(1) || '0', 8) & 255);
    return { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '': '' }[e] ?? (e === 'c' ? '\u0000CORTE' : '\\' + e);
  }).replace(/\u0000CORTE[^]*$/, '');
  const gnu = !o.G;
  let formato = o.O ? 'roff' : o.T ? 'tex' : null;
  if (o.format !== undefined) {
    if (o.format === 'roff') formato = 'roff'; else if (o.format === 'tex') formato = 'tex';
    else falla(`invalid argument '${o.format}' for '--format'\nValid arguments are:\n  - 'roff'\n  - 'tex'\nTry 'ptx --help' for more information.`);
  }
  const posit = (v, que) => { const n = natural(v); if (n === null || n <= 0) falla(`invalid ${que}: '${v}'`); return n; };
  let ancho = o.w !== undefined ? posit(o.w, 'line width') : 72;
  const hueco = o.g !== undefined ? posit(o.g, 'gap size') : 3;
  const trunc = o.F !== undefined ? desesc(aBin(o.F)) : '/';
  const macro = o.M !== undefined ? aBin(o.M) : 'xx';
  const autoRef = !!o.A, entRef = !!o.r, refDer = !!o.R;
  // los ficheros de entrada
  let nombres;
  if (!op.length) nombres = [null];
  else if (gnu) nombres = op.map((f) => (f === '' || f === '-' ? null : f));
  else {
    nombres = [op[0] === '' || op[0] === '-' ? null : op[0]];
    if (op.length > 2) { u.err(`ptx: extra operand '${op[2]}'\nTry 'ptx --help' for more information.\n`); return u.st(1); }
  }
  if (!formato) formato = gnu ? 'tonto' : 'roff';
  const pliega = (s) => (o.f ? s.toUpperCase() : s);
  const flags = o.f ? 'i' : '';
  // las expresiones
  let ctxRe = o.S !== undefined ? desesc(aBin(o.S)) : gnu && !entRef ? '[.?!][]"\')}]*\\($\\|\t\\|  \\)[ \t\n]*' : '\n';
  if (ctxRe === '') ctxRe = null;
  const ctxR = ctxRe === null ? null : new RegExp(emacsRe(ctxRe), 'gm' + flags);
  let palR = null, mapa = null;
  if (o.W !== undefined && aBin(o.W) !== '') palR = emacsRe(desesc(aBin(o.W)));
  else if (o.b !== undefined) {
    const b = yield* bytes(u, o.b, { msg: (x, m) => `ptx: ${x}: ${m}\n` });
    if (b === null) return u.st(1);
    mapa = new Uint8Array(256).fill(1);
    for (const x of b) mapa[x] = 0;
    if (!gnu) mapa[32] = mapa[9] = mapa[10] = 0;
  } else {
    mapa = new Uint8Array(256);
    if (gnu) for (let c = 0; c < 256; c++) mapa[c] = /[A-Za-z]/.test(String.fromCharCode(c)) ? 1 : 0;
    else { mapa.fill(1); mapa[32] = mapa[9] = mapa[10] = 0; }
  }
  const pR = palR ? new RegExp(palR, 'g' + flags) : null, pRy = palR ? new RegExp(palR, 'y' + flags) : null;
  const lista = function* (f) {
    const b = yield* bytes(u, f, { msg: (x, m) => `ptx: ${x}: ${m}\n` });
    if (b === null) return null;
    const s = new Set();
    for (const l of bin(b).split('\n')) if (l) s.add(pliega(l));
    return s.size ? s : undefined;
  };
  let ignorar, solo;
  if (o.i !== undefined) { ignorar = yield* lista(o.i); if (ignorar === null) return u.st(1); }
  if (o.o !== undefined) { solo = yield* lista(o.o); if (solo === null) return u.st(1); }
  const blanco = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\v' || c === '\f' || c === '\r';
  // los textos y las apariciones
  const textos = [], lineasFin = [], apar = [];
  let lineas = 0, maxPal = 0, refMax = 0;
  for (let fi = 0; fi < nombres.length; fi++) {
    const b = yield* bytes(u, nombres[fi] ?? '-', { msg: (x, m) => `ptx: ${x}: ${m}\n` });
    if (b === null) return u.st(1);
    const T = bin(b);
    textos.push(T);
    const fin = T.length;
    let lineStart = 0, lineScan = 0, refLen = 0;
    if (entRef) {
      while (lineScan < fin && !blanco(T[lineScan])) lineScan++;
      refLen = lineScan - lineStart;
      while (lineScan < fin && blanco(T[lineScan])) lineScan++;
    }
    let cursor = 0;
    while (cursor < fin) {
      let ctxIni = cursor, sig = fin;
      if (ctxR) {
        ctxR.lastIndex = cursor;
        const m = ctxR.exec(T);
        if (m) {
          if (m[0].length === 0) falla(`error: regular expression has a match of length zero: '${ctxRe}'`);
          sig = m.index + m[0].length;
        }
      }
      let ctxFin = sig;
      while (ctxFin > ctxIni && blanco(T[ctxFin - 1])) ctxFin--;
      // la búsqueda solo ve el contexto (re_search con su final); el trozo, uno por contexto: lineal
      const base = ctxIni, sub = pR ? T.slice(base, ctxFin) : '';
      for (;;) {
        let ws, we;
        if (pR) {
          pR.lastIndex = cursor - base;
          const m = pR.exec(sub);
          if (!m) break;
          ws = base + m.index; we = ws + m[0].length;
        } else {
          let s = cursor;
          while (s < ctxFin && !mapa[T.charCodeAt(s)]) s++;
          if (s === ctxFin) break;
          ws = s;
          while (s < ctxFin && mapa[T.charCodeAt(s)]) s++;
          we = s;
        }
        cursor = ws;
        if (we === ws) { cursor++; continue; }
        const clave = T.slice(ws, we);
        cursor = we;
        if (clave.length > maxPal) maxPal = clave.length;
        if (entRef) {
          while (lineScan < ws) {
            if (T[lineScan] === '\n') {
              lineas++; lineScan++; lineStart = lineScan;
              while (lineScan < fin && !blanco(T[lineScan])) lineScan++;
              refLen = lineScan - lineStart;
            } else lineScan++;
          }
          if (lineScan > ws) continue;
        }
        if (ignorar && ignorar.has(pliega(clave))) continue;
        if (solo && !solo.has(pliega(clave))) continue;
        const a = { fi, ks: ws, ke: we };
        if (autoRef) {
          while (lineScan < ws) {
            if (T[lineScan] === '\n') { lineas++; lineScan++; lineStart = lineScan; while (lineScan < fin && !blanco(T[lineScan])) lineScan++; }
            else lineScan++;
          }
          a.ref = lineas;
        } else if (entRef) {
          a.ref = lineStart;
          if (refLen > refMax) refMax = refLen;
        }
        let ci = ctxIni;
        if (entRef && lineStart === ctxIni) {
          while (ci < ctxFin && !blanco(T[ci])) ci++;
          while (ci < ctxFin && blanco(T[ci])) ci++;
          ctxIni = ci;
        }
        a.left = ctxIni; a.right = ctxFin;
        apar.push(a);
      }
      cursor = sig;
    }
    lineas++;
    lineasFin[fi] = lineas;
  }
  // el orden: la clave (plegada con -f), y luego la posición
  const cmpPal = (x, y) => { const a = pliega(x), b = pliega(y); return a < b ? -1 : a > b ? 1 : 0; };
  apar.sort((p, q) => cmpPal(textos[p.fi].slice(p.ks, p.ke), textos[q.fi].slice(q.ks, q.ke)) || p.fi - q.fi || p.ks - q.ks);
  // los parámetros de salida (fix_output_parameters)
  if (autoRef) {
    for (let fi = 0; fi < nombres.length; fi++) {
      let n = lineasFin[fi] + 1;
      if (fi > 0) n -= lineasFin[fi - 1];
      const w = (':' + n).length + (nombres[fi] ? aBin(nombres[fi]).length : 0);
      if (w > refMax) refMax = w;
    }
  }
  if ((autoRef || entRef) && !refDer) ancho -= refMax + hueco;
  if (ancho < 0) ancho = 0;
  const medio = Math.floor(ancho / 2);
  let antesMax = medio - hueco, despuesMax = medio;
  const tl = trunc ? trunc.length : 0;
  if (gnu) { antesMax -= 2 * tl; if (antesMax < 0) antesMax = 0; despuesMax -= 2 * tl; }
  else despuesMax -= 2 * tl + 1;
  const truncS = trunc || null;
  let out = '';
  const campo = (T, a, b) => {
    let r = '';
    for (let i = a; i < b; i++) {
      const c = T[i];
      if (blanco(c)) r += ' ';
      else if (formato === 'roff' && c === '"') r += '""';
      else if (formato === 'tex' && '$%&#_'.includes(c)) r += '\\' + c;
      else if (formato === 'tex' && (c === '{' || c === '}')) r += `$\\${c}$`;
      else if (formato === 'tex' && c === '\\') r += '\\backslash{}';
      else r += c;
    }
    return r;
  };
  const esp = (n) => (n > 0 ? ' '.repeat(n) : '');
  for (const a of apar) {
    const T = textos[a.fi], fin = T.length;
    const algo = (cur, lim) => {   // SKIP_SOMETHING (re_match hasta lim: lo que pase de lim se corta)
      if (pRy) {
        pRy.lastIndex = cur;
        const m = pRy.exec(T);
        return cur + (m ? Math.max(1, Math.min(m[0].length, lim - cur)) : 1);
      }
      if (mapa[T.charCodeAt(cur)]) { while (cur < lim && mapa[T.charCodeAt(cur)]) cur++; return cur; }
      return cur + 1;
    };
    const atrasBlanco = (c, ini) => { while (c > ini && blanco(T[c - 1])) c--; return c; };
    const alanteBlanco = (c, lim) => { while (c < lim && blanco(T[c])) c++; return c; };
    let kaS = a.ks, kaE = a.ke;
    const izq = a.left, der = a.right;
    let cur = kaE;
    while (cur < der && cur <= kaS + despuesMax) { kaE = cur; cur = algo(cur, der); }
    if (cur <= kaS + despuesMax) kaE = cur;
    let kaT = !!truncS && kaE < der;
    kaE = atrasBlanco(kaE, kaS);
    let campoIzq;
    if (a.ks - izq > medio + maxPal) { campoIzq = algo(kaS - (medio + maxPal), kaS); }
    else campoIzq = izq;
    let bS = campoIzq, bE = atrasBlanco(kaS, campoIzq);
    while (bS + antesMax < bE) bS = algo(bS, bE);
    let bT = false;
    if (truncS) { const c = atrasBlanco(bS, 0); bT = c > izq; }
    bS = alanteBlanco(bS, fin);
    let tS = null, tE = null, tT = false;
    const tMax = antesMax - (bE - bS) - hueco;
    if (tMax > 0) {
      tS = alanteBlanco(kaE, fin);
      tE = tS; cur = tE;
      while (cur < der && cur < tS + tMax) { tE = cur; cur = algo(cur, der); }
      if (cur < tS + tMax) tE = cur;
      if (tE > tS) { kaT = false; tT = !!truncS && tE < der; }
      tE = atrasBlanco(tE, tS);
    }
    let hS = null, hE = null, hT = false;
    const hMax = despuesMax - (kaE - kaS) - hueco;
    if (hMax > 0) {
      hE = atrasBlanco(bS, 0);
      hS = campoIzq;
      while (hS + hMax < hE) hS = algo(hS, hE);
      if (hE > hS) { bT = false; hT = !!truncS && hS > izq; }
      hS = alanteBlanco(hS, hE);
    }
    let ref = '';
    if (autoRef) {
      let n = a.ref + 1;
      if (a.fi > 0) n -= lineasFin[a.fi - 1];
      ref = (nombres[a.fi] ? aBin(nombres[a.fi]) : '') + ':' + n;
    } else if (entRef) {
      let e = a.ref;
      while (e < der && !blanco(T[e])) e++;
      ref = campo(T, a.ref, e);
    }
    const F = (s, e) => (s === null ? '' : campo(T, s, Math.max(s, e)));
    const lt = (s, e) => (s === null ? 0 : Math.max(0, e - s));
    const tr = (b) => (b ? truncS : '');
    const trl = (b) => (b ? tl : 0);
    if (formato === 'roff') {
      out += `.${macro} "${F(tS, tE)}${tr(tT)}" "${tr(bT)}${F(bS, bE)}" "${F(kaS, kaE)}${tr(kaT)}" "${tr(hT)}${F(hS, hE)}"`;
      if (autoRef || entRef) out += ` "${ref}"`;
      out += '\n';
    } else if (formato === 'tex') {
      const kEnd = algo(kaS, kaE);
      out += `\\${macro} {${F(tS, tE)}}{${F(bS, bE)}}{${F(kaS, kEnd)}}{${F(kEnd, kaE)}}{${F(hS, hE)}}`;
      if (autoRef || entRef) out += `{${ref}}`;
      out += '\n';
    } else {
      if (!refDer) {
        if (autoRef) out += ref + ':' + esp(refMax + hueco - ref.length - 1);
        else out += ref + esp(refMax + hueco - ref.length);
      }
      if (lt(tS, tE) > 0) {
        out += F(tS, tE) + tr(tT);
        out += esp(medio - hueco - (bE - bS) - trl(bT) - lt(tS, tE) - trl(tT));
      } else out += esp(medio - hueco - (bE - bS) - trl(bT));   // GNU no recorta: «before» puede quedar en negativo
      out += tr(bT) + F(bS, bE) + esp(hueco) + F(kaS, kaE) + tr(kaT);
      if (lt(hS, hE) > 0) {
        out += esp(medio - lt(kaS, kaE) - trl(kaT) - lt(hS, hE) - trl(hT));
        out += tr(hT) + F(hS, hE);
      } else if ((autoRef || entRef) && refDer) out += esp(medio - lt(kaS, kaE) - trl(kaT));
      if ((autoRef || entRef) && refDer) out += esp(hueco) + ref;
      out += '\n';
    }
  }
  sacar(u, out);
  return u.st(0);
};
