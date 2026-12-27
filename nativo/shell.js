// La shell de las órdenes nativas (docs/architecture.md). Cada sesión tiene sus ficheros, su directorio y su
// pantalla; la línea se entiende aquí (tuberías, redirecciones, ;, &&, ||, comodines, $?) y cada orden
// se convierte en un trabajo de la GPU (motor.js). En cada ronda, cada sesión hace la siguiente tubería
// de su línea, y lo de todas las sesiones sale junto en un solo envío.

import { PantallaGPU } from './pantalla.js';
import { Motor, RECETAS, EN_TUBO, JS, J_ST } from './motor.js';
import { ErrorOrden, falla, nativoNo, enc, dec, textoPalabras, USOS, aBytes, aTexto, byteCar, normal, fechaLocal } from './comun.js';
import { ayuda, ayudaDe, paginaMan, pista } from './manual.js';
import { compilarRE } from './er.js';
import { ordenSed } from './sed.js';
import { ordenAwk } from './awk.js';
import { Shell, analizarScript, correr, correrTrozo, Incompleto, printfShell, directa, directaVale, directaAntes, ponerAnfitrion, Corte, turno, INTERNAS, PROGRAMAS_SHELL } from './bash.js';
import { ceder } from './esperar.js';
import { UTILES, SOLO_ANFITRION, sinSeguir, colorGrep } from './utiles.js';
import { resolverRuta, quitarNodos, moverNodos, prohibido, columnasLs, pintorLs } from './ord-ficheros.js';
import { ficherosSistema } from './ord-sistema.js';

const HOME = '/home/user';
const cacheAst = new Map();   // la misma línea en muchas sesiones: se analiza una vez (el árbol no cambia al ejecutarlo)
const VISTA = 16384;   // bytes de cada salida que se leen para la pantalla
const ENTERO = 0x7fffffff;


// ---------------------------------------------------------------- la línea

function leerVar(s, i) {
  const c = s[i + 1];
  if (c === '?') return { name: '?', end: i + 2 };
  if (c === '{') { const j = s.indexOf('}', i + 2); if (j > 0) return { name: s.slice(i + 2, j), end: j + 1 }; return null; }
  const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i + 1));
  return m ? { name: m[0], end: i + 1 + m[0].length } : null;
}

function trocear(s) {
  const out = [];
  let i = 0;
  const esOp = (c) => ';|&<>'.includes(c);
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '#') break;
    let op = null;
    for (const o of ['2>&1', '2>>', '&&', '||', '>>', '&>', '2>', ';', '|', '>', '<']) if (s.startsWith(o, i)) { op = o; break; }
    if (op) { out.push({ op }); i += op.length; continue; }
    if (c === '&') throw new ErrorOrden("syntax error: '&' (background) is not available here", 2);
    const partes = [];
    let lit = '';
    const vaciar = () => { if (lit) { partes.push({ t: 'l', v: lit }); lit = ''; } };
    while (i < s.length) {
      const ch = s[i];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || esOp(ch)) break;
      if (ch === '\\') { vaciar(); if (i + 1 < s.length) partes.push({ t: 'q', v: s[i + 1] }); i += 2; continue; }
      if (ch === "'") {
        vaciar();
        const j = s.indexOf("'", i + 1);
        if (j < 0) throw new ErrorOrden("unexpected EOF while looking for matching `''", 2);
        partes.push({ t: 'q', v: s.slice(i + 1, j) });
        i = j + 1;
        continue;
      }
      if (ch === '"') {
        vaciar();
        i++;
        let q = '';
        while (i < s.length && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) { q += s[i + 1]; i += 2; continue; }
          if (s[i] === '$') {
            const v = leerVar(s, i);
            if (v) { if (q) partes.push({ t: 'q', v: q }); q = ''; partes.push({ t: 'v', v: v.name }); i = v.end; continue; }
          }
          q += s[i]; i++;
        }
        if (i >= s.length) throw new ErrorOrden('unexpected EOF while looking for matching `"\'', 2);
        i++;
        partes.push({ t: 'q', v: q });
        continue;
      }
      if (ch === '$') {
        const v = leerVar(s, i);
        if (v) { vaciar(); partes.push({ t: 'v', v: v.name }); i = v.end; continue; }
      }
      lit += ch; i++;
    }
    vaciar();
    out.push({ w: partes });
  }
  return out;
}

// Lista de tuberías: [{op (cómo se une con la anterior: ; && ||), cmds: [{palabras, redir}]}]
export function analizar(linea) {
  const toks = trocear(linea);
  const lista = [];
  let op = ';', cmds = [];
  const nuevo = () => ({ palabras: [], redir: [] });
  let cmd = nuevo();
  const vacio = (c) => !c.palabras.length && !c.redir.length;
  const sintaxis = (t) => new ErrorOrden(`syntax error near unexpected token \`${t}'`, 2);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.w) { cmd.palabras.push(t.w); continue; }
    const o = t.op;
    if (['>', '>>', '<', '2>', '2>>', '&>'].includes(o)) {
      const w = toks[k + 1];
      if (!w || !w.w) throw sintaxis(w ? w.op : 'newline');
      cmd.redir.push({ op: o, w: w.w });
      k++;
      continue;
    }
    if (o === '2>&1') { cmd.redir.push({ op: o }); continue; }
    if (vacio(cmd)) throw sintaxis(o);
    cmds.push(cmd);
    cmd = nuevo();
    if (o === '|') continue;
    lista.push({ op, cmds });
    cmds = [];
    op = o;
  }
  if (!vacio(cmd)) cmds.push(cmd);
  else if (cmds.length || op === '&&' || op === '||') throw sintaxis('newline');
  if (cmds.length) lista.push({ op, cmds });
  return lista;
}

const escGlob = (s) => s.replace(/[*?[\]\\]/g, '\\$&');
function globRe(pat) {
  let r = '^';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '\\' && i + 1 < pat.length) { r += pat[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); continue; }
    if (c === '*') r += '[^/]*';
    else if (c === '?') r += '[^/]';
    else if (c === '[') {
      const j = pat.indexOf(']', i + 2);
      if (j < 0) { r += '\\['; continue; }
      let cl = pat.slice(i + 1, j);
      if (cl[0] === '!') cl = '^' + cl.slice(1);
      r += '[' + cl.replace(/\\/g, '\\\\') + ']';
      i = j;
    } else r += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(r + '$');
}

// ---------------------------------------------------------------- opciones

function opciones(args, conValor = '', num = false) {
  const o = {}, op = [];
  let fin = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (fin || a === '-' || a[0] !== '-') { op.push(a); continue; }
    if (a === '--') { fin = true; continue; }
    if (a.startsWith('--')) nativoNo(`option ${a}`);   // las largas, en el anfitrión (utiles.js)
    if (num && /^-\d+$/.test(a)) { o.num = a.slice(1); continue; }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (conValor.includes(c)) {
        let v = a.slice(j + 1);
        if (!v) { k++; if (k >= args.length) falla(`option requires an argument -- '${c}'`, 2); v = args[k]; }
        if (o[c] !== undefined) nativoNo(`repeated -${c}`);   // varias -e: en el anfitrión
        o[c] = v;
        break;
      }
      o[c] = true;
    }
  }
  return { o, op };
}
function soloEstas(o, letras, nombre) {
  for (const k of Object.keys(o)) if (k !== 'num' && !letras.includes(k)) nativoNo(`${nombre} -${k}`);
}
function tamano(v, nombre) {
  const m = /^(\d+)(b|kB|K|KB|k|MB|M|GB|G)?$/.exec(v);
  if (!m) falla(`invalid number of bytes: '${v}'`);
  const f = { b: 512, kB: 1000, K: 1024, k: 1024, KB: 1000, MB: 1e6, M: 2 ** 20, GB: 1e9, G: 2 ** 30 }[m[2]] ?? 1;
  const n = Number(m[1]) * f;
  if (n > ENTERO) nativoNo(`${nombre} with more than 2 GB`);
  return n;
}
const texto = (s) => { const b = aBytes(s); const a = new Uint32Array(1 + Math.ceil(b.length / 4)); a[0] = b.length; new Uint8Array(a.buffer, 4).set(b); return a; };

// ---------------------------------------------------------------- expresiones de grep

const CLASES = {
  alpha: (c) => /[A-Za-z]/.test(c), digit: (c) => /[0-9]/.test(c), alnum: (c) => /[A-Za-z0-9]/.test(c),
  upper: (c) => /[A-Z]/.test(c), lower: (c) => /[a-z]/.test(c), space: (c) => /[ \t\n\r\f\v]/.test(c),
  blank: (c) => c === ' ' || c === '\t', punct: (c) => /[!-/:-@[-`{-~]/.test(c), print: (c) => c >= ' ' && c <= '~',
  graph: (c) => c > ' ' && c <= '~', cntrl: (c) => c < ' ' || c === '\x7f', xdigit: (c) => /[0-9A-Fa-f]/.test(c),
};
function claseBytes(nombre) {
  const f = CLASES[nombre];
  if (!f) falla(`invalid character class`, 2);
  const r = [];
  for (let b = 0; b < 128; b++) if (f(String.fromCharCode(b))) r.push(b);
  return r;
}

function compilarER(pat, { ere = false, fijo = false, icase = false } = {}) {
  const bytes = [...aBytes(pat)];
  const piezas = [];
  let ini = false, fin = false;
  const nueva = (set) => ({ set, star: false, opt: false });
  const uno = (b) => { const s = new Set([b]); return nueva(s); };
  let i = 0;
  if (!fijo && bytes[0] === 94) { ini = true; i = 1; }
  let n = bytes.length;
  if (!fijo && n > i && bytes[n - 1] === 36 && !(n >= 2 && bytes[n - 2] === 92)) { fin = true; n--; }
  while (i < n) {
    const c = bytes[i];
    if (fijo) { piezas.push(uno(c)); i++; continue; }
    if (c === 46) { const s = new Set(); for (let b = 0; b < 256; b++) if (b !== 10) s.add(b); piezas.push(nueva(s)); i++; continue; }
    if (c === 91) {   // [...]
      let j = i + 1;
      let neg = false;
      if (bytes[j] === 94) { neg = true; j++; }
      const s = new Set();
      let primero = true;
      while (j < n && (bytes[j] !== 93 || primero)) {
        primero = false;
        if (bytes[j] === 91 && bytes[j + 1] === 58) {
          const k = pat.indexOf(':]', j + 2);
          if (k < 0) falla('Unmatched [', 2);
          for (const b of claseBytes(String.fromCharCode(...bytes.slice(j + 2, k)))) s.add(b);
          j = k + 2;
          continue;
        }
        const a = bytes[j];
        if (bytes[j + 1] === 45 && j + 2 < n && bytes[j + 2] !== 93) {
          for (let b = a; b <= bytes[j + 2]; b++) s.add(b);
          j += 3;
        } else { s.add(a); j++; }
      }
      if (j >= n) falla('Unmatched [, [^, [:, [., or [=', 2);
      let set = s;
      if (neg) { set = new Set(); for (let b = 0; b < 256; b++) if (!s.has(b) && b !== 10) set.add(b); }
      piezas.push(nueva(set));
      i = j + 1;
      continue;
    }
    if (c === 92 && i + 1 < n) {   // \x
      const d = bytes[i + 1];
      const ch = String.fromCharCode(d);
      if (!ere && (ch === '+' || ch === '?')) {
        if (!piezas.length) { piezas.push(uno(d)); i += 2; continue; }
        const p = piezas[piezas.length - 1];
        if (ch === '?') p.opt = true; else { const q = nueva(p.set); q.star = true; piezas.push(q); }
        i += 2;
        continue;
      }
      if ('(){}|<>b'.includes(ch)) nativoNo(`grep with \\${ch}`);
      if (ch === 'w' || ch === 'W' || ch === 's' || ch === 'S' || ch === 'd') {
        const base = new Set(ch.toLowerCase() === 'w' ? [...claseBytes('alnum'), 95] : ch.toLowerCase() === 's' ? claseBytes('space') : claseBytes('digit'));
        let set = base;
        if (ch === 'W' || ch === 'S') { set = new Set(); for (let b = 0; b < 256; b++) if (!base.has(b)) set.add(b); }
        piezas.push(nueva(set));
        i += 2;
        continue;
      }
      piezas.push(uno(d));
      i += 2;
      continue;
    }
    if (c === 42 && piezas.length && !(i === 0)) { piezas[piezas.length - 1].star = true; i++; continue; }
    if (ere) {
      if ((c === 43 || c === 63) && piezas.length) {
        const p = piezas[piezas.length - 1];
        if (c === 63) p.opt = true; else { const q = nueva(p.set); q.star = true; piezas.push(q); }
        i++;
        continue;
      }
      if (c === 124 || c === 40 || c === 41 || c === 123) nativoNo(`grep -E with '${String.fromCharCode(c)}'`);
    }
    piezas.push(uno(c));
    i++;
  }
  if (piezas.length > 31) nativoNo('grep with such a long expression');
  if (icase) for (const p of piezas) for (const b of [...p.set]) {
    if (b >= 65 && b <= 90) p.set.add(b + 32); else if (b >= 97 && b <= 122) p.set.add(b - 32);
  }
  const args = new Uint32Array(2 + 9 * piezas.length);
  args[0] = piezas.length;
  args[1] = (ini ? 1 : 0) | (fin ? 2 : 0);
  piezas.forEach((p, k) => {
    for (const b of p.set) args[2 + 9 * k + (b >> 5)] |= 1 << (b & 31);
    args[2 + 9 * k + 8] = (p.star ? 1 : 0) | (p.opt ? 2 : 0);
  });
  return args;
}

// ---------------------------------------------------------------- conjuntos de tr

function trConjunto(s) {
  const b = [...aBytes(s)];
  const r = [];
  const esc = (i) => {   // byte de la posición i y dónde sigue
    if (b[i] !== 92 || i + 1 >= b.length) return [b[i], i + 1];
    const c = String.fromCharCode(b[i + 1]);
    const m = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '\\': 92 }[c];
    if (m !== undefined) return [m, i + 2];
    if (/[0-7]/.test(c)) {
      let j = i + 1, v = 0;
      while (j < b.length && j < i + 4 && b[j] >= 48 && b[j] <= 55) { v = v * 8 + b[j] - 48; j++; }
      return [v & 255, j];
    }
    return [b[i + 1], i + 2];
  };
  let i = 0;
  while (i < b.length) {
    if (b[i] === 91 && b[i + 1] === 58) {
      const k = s.indexOf(':]', i + 2);
      if (k > 0) { r.push(...claseBytes(String.fromCharCode(...b.slice(i + 2, k)))); i = k + 2; continue; }
    }
    const [a, j] = esc(i);
    if (b[j] === 45 && j + 1 < b.length) {
      const [z, k] = esc(j + 1);
      if (z < a) falla(`range-endpoints of '${String.fromCharCode(a)}-${String.fromCharCode(z)}' are in reverse collating sequence order`);
      for (let x = a; x <= z; x++) r.push(x);
      i = k;
      continue;
    }
    r.push(a);
    i = j;
  }
  return r;
}

// ---------------------------------------------------------------- seq

function seqPiezas(first, inc, last) {
  if (inc === 0) falla("invalid Zero increment value: '0'");
  const count = inc > 0 ? (last >= first ? Math.floor((last - first) / inc) + 1 : 0)
    : (first >= last ? Math.floor((first - last) / -inc) + 1 : 0);
  const piezas = [];
  let k = 0, off = 0;
  while (k < count) {
    const v = first + k * inc;
    const L = String(v).length + 1;
    const d = String(Math.abs(v)).length;
    let kk;
    if (inc > 0) {
      const T = v >= 0 ? 10 ** d : (d === 1 ? 0 : -(10 ** (d - 1)) + 1);
      kk = Math.ceil((T - first) / inc);
    } else {
      const T = v >= 0 ? (d === 1 ? -1 : 10 ** (d - 1) - 1) : -(10 ** d);
      kk = Math.ceil((first - T) / -inc);
    }
    kk = Math.min(Math.max(kk, k + 1), count);
    piezas.push(k, off, L);
    off += (kk - k) * L;
    k = kk;
  }
  return { piezas, total: off };
}

// ---------------------------------------------------------------- las órdenes
//
// Cada una recibe el contexto (sesión, entrada, errores) y sus argumentos, y devuelve:
//   {host: texto, status}                        lo hace el anfitrión (ls, cd, echo…)
//   {receta, trabajo, cap, pre?, status?}        un trabajo de la GPU que escribe `cap` bytes como mucho
//   {etapas, host}                               etapas de la GPU con sus propias salidas (cp)

function lsTexto(ctx, nombres, largo) {
  const s = ctx.s;
  if (largo) {
    const filas = nombres.map(({ n, nd }) => [nd.t === 'd' ? 'drwxr-xr-x' : nd.t === 'c' ? 'crw-rw-rw-' : '-rw-r--r--', nd.t === 'd' ? 2 : 1,
      nd.t === 'f' ? ctx.m.len(nd.d) : nd.t === 'd' ? 4096 : 0, fecha(nd.mtime), n]);
    const w = Math.max(1, ...filas.map((f) => String(f[2]).length));
    return filas.map((f) => `${f[0]} ${f[1]} user user ${String(f[2]).padStart(w)} ${f[3]} ${f[4]}\n`).join('');
  }
  if (!ctx.tty) return nombres.map(({ n }) => n + '\n').join('');
  // en la terminal, en columnas como GNU ls (ord-ficheros.js)
  const pinta = pintorLs();
  return columnasLs(nombres.map(({ n, nd }) => ({ txt: pinta(n, nd), len: [...n].length })), s.cols, { tab: 0 });
}
const MESES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fecha(t) {
  const d = fechaLocal(t ?? Date.now());
  return `${MESES[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2)} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function variosFicheros(ctx, nombres, nombre) {
   // la entrada de sort/cut with several files: un cat antes
  const ins = [];
  let status = 0;
  for (const f of nombres) {
    const d = ctx.leer(f);
    if (d === null) { status = 2; continue; }
    if (typeof d === 'object') falla(`${f}: endless input (use head -c N ${f})`);
    ins.push(d);
  }
  if (ins.length === 1) return { d: ins[0], status };
  const t = ctx.tubo();
  return { d: t, status, pre: [{ receta: 'cat', trabajos: [{ args: [ins.length, ...ins], ins, out: t, w3: 1 }] }] };
}

function unaEntrada(ctx, ops, nombre) {
  if (ops.length > 1) nativoNo(`${nombre} with several files`);
  if (!ops.length || ops[0] === '-') return ctx.entrada();
  const d = ctx.leer(ops[0]);
  if (d === null) return null;
  if (typeof d === 'object') falla(`${ops[0]}: endless input (use head -c N ${ops[0]})`);
  return d;
}

const ORDENES = {
  cat(ctx, args) {
    const { o, op } = opciones(args);
    for (const k of Object.keys(o)) if (!'AbeEnstTuv'.includes(k)) falla(`invalid option -- '${k}'`);
    soloEstas(o, 'nu', 'cat');
    const ins = [];
    let status = 0;
    for (const f of op.length ? op : ['-']) {
      const d = ctx.leer(f);
      if (d === null) { status = 1; continue; }
      if (typeof d === 'object') { ctx.err(`cat: ${f}: endless input (use head -c N ${f})\n`); status = 1; continue; }
      ins.push(d);
    }
    const cap = ins.reduce((a, d) => a + ctx.m.cap(d), 0);
    if (o.n) {   // cat -n: todo seguido y numerado (como GNU, el número sigue de un fichero al siguiente)
      if (ins.length === 1) return { receta: 'cat-n', trabajo: { in: ins[0] }, cap: 2 * cap + 1024, status };
      const t = ctx.tubo();
      return { receta: 'cat-n', trabajo: { in: t }, cap: 2 * cap + 1024, status, pre: [{ receta: 'cat', trabajos: [{ args: [ins.length, ...ins], ins, out: t }] }] };
    }
    return { receta: 'cat', trabajo: { args: [ins.length, ...ins], ins }, cap, status };
  },

  // tac y rev: cada fichero aparte, y luego todos seguidos
  tac(ctx, args) { return porFichero(ctx, args, 'tac'); },
  rev(ctx, args) { return porFichero(ctx, args, 'rev'); },

  head(ctx, args) { return headTail(ctx, args, false); },
  tail(ctx, args) { return headTail(ctx, args, true); },

  wc(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, 'lwcm', 'wc');
    let fl = (o.l ? 1 : 0) | (o.w ? 2 : 0) | (o.c || o.m ? 4 : 0);
    if (!fl) fl = 7;
    if (op.length > 1) {
      // varios: una línea por fichero y el total (wc de todos seguidos), con el ancho de los bytes de todos
      // (7 si uno es la entrada estándar)
      const fs = [];
      let status = 0, std = false;
      for (const f of op) {
        const d = ctx.leer(f);
        if (d === null) { status = 1; continue; }
        if (typeof d === 'object') falla(`${f}: endless input`);
        if (f === '-') std = true;
        fs.push({ n: f, d });
      }
      if (!fs.length) return { host: `${'0 '.repeat([1, 2, 4].filter((b) => fl & b).length)}total\n`, status };
      // el total: las palabras, de todos seguidos con un '\n' tras los que no lo llevan (t2); las líneas y los
      // bytes, quitando esos '\n' (los de t, seguidos tal cual)
      const t = ctx.tubo(), t2 = ctx.tubo(), ins = fs.map((x) => x.d);
      const pre = [{ receta: 'cat', trabajos: [{ args: [ins.length, ...ins], ins, out: t }, { args: [ins.length, ...ins], ins, out: t2, w3: 1 }] }];
      const trabajos = [], outs = [];
      for (const { n, d } of [...fs, { n: 'total', d: t2 }]) {
        const cap = 96 + aBytes(n).length;
        const out = ctx.temp(cap);
        trabajos.push({ in: d, args: texto(n), w3: fl, w4: (std ? 1 : 3) | (n === 'total' && d === t2 ? 8 : 0), w5: t, out });
        outs.push(out);
      }
      pre.push({ receta: 'wc', trabajos });
      return { receta: 'cat', trabajo: { args: [outs.length, ...outs], ins: outs }, cap: outs.length * 96 + op.join('').length + 16, pre, status };
    }
    const d = unaEntrada(ctx, op, 'wc');
    if (d === null) return { host: '', status: 1 };
    const uno = (fl & (fl - 1)) === 0;
    const wm = uno ? 0 : op.length || ctx.stdinArchivo ? 2 : 1;   // < fichero: el ancho de su tamaño, como con el nombre
    const nombre = op.length && op[0] !== '-' ? op[0] : '';
    return { receta: 'wc', trabajo: { in: d, args: texto(nombre), w3: fl, w4: wm }, cap: 96 + nombre.length * 3 };
  },

  grep(ctx, args0) {
    const { args, color, pedido } = colorGrep(args0, ctx.tty);
    // las opciones: varias -e, -m, -A, -B, -C; lo que no está aquí lo hace el anfitrión (utiles.js)
    const o = {}, op = [], pats = [], val = {};
    let fin = false;
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (fin || a === '-' || a[0] !== '-') { op.push(a); continue; }
      if (a === '--') { fin = true; continue; }
      if (a.startsWith('--')) nativoNo(`option ${a}`);
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if ('emABC'.includes(c)) {
          let v = a.slice(j + 1);
          if (!v) { k++; if (k >= args.length) nativoNo(`grep -${c} without a value`); v = args[k]; }
          if (c === 'e') pats.push(v);
          else { if (!/^\d+$/.test(v)) nativoNo(`grep -${c} ${v}`); val[c] = +v; }
          break;
        }
        if (!'vcniyEFGqswxohlLHrR'.includes(c)) nativoNo(`grep -${c}`);
        o[c] = true;
        if (c === 'H') delete o.h; else if (c === 'h') delete o.H;
        if (c === 'l') delete o.L; else if (c === 'L') delete o.l;
      }
    }
    let ops = op;
    if (!pats.length) { if (!op.length) falla('Usage: grep [OPTION]... PATTERNS [FILE]...', 2); pats.push(op[0]); ops = op.slice(1); }
    const lista = pats.flatMap((x) => x.split('\n'));
    const rec = !!(o.r || o.R);
    const A = val.A ?? val.C, B = val.B ?? val.C, hayCtx = A !== undefined || B !== undefined;
    const lineas = !(o.c || o.q || o.l || o.L);
    if (o.o && o.v) nativoNo('grep -o -v');
    if (val.m !== undefined && (hayCtx || o.o) && lineas) nativoNo('grep -m with context or -o');
    if (hayCtx && o.o && lineas) nativoNo('grep -o with context');
    if (Math.max(A ?? 0, B ?? 0) > 1e6) nativoNo('grep with so much context');
    if (val.m === 0) return { host: '', status: 1 };
    // los ficheros (con -r, lo que hay en los directorios)
    const fs = [];
    let status = 0;
    const s = ctx.s;
    let deDir = false;
    const recorrer = (nombre, ruta) => {
      deDir = true;
      for (const h of s.hijos(ruta)) {
        const n = nombre === '' ? h.n : nombre.endsWith('/') ? nombre + h.n : nombre + '/' + h.n;
        if (h.nd.t === 'd') recorrer(n, ruta === '/' ? '/' + h.n : ruta + '/' + h.n);
        else if (h.nd.t === 'f') fs.push({ n, d: h.nd.d });
      }
    };
    for (const f of ops.length ? ops : [rec ? '' : '-']) {
      if (rec && f !== '-') {
        const ruta = s.ruta(f === '' ? '.' : f), nd = s.fs.get(ruta);
        if (nd?.t === 'd') { recorrer(f, ruta); continue; }
      }
      const d = ctx.leer(f);
      if (d === null) { status = 2; continue; }
      if (typeof d === 'object') falla(`${f}: endless input (use head -c N ${f})`, 2);
      fs.push({ n: f === '-' ? '(standard input)' : f, d });
    }
    const nombres = o.H || (!o.h && (deDir || ops.length > 1));
    if (!fs.length) return { host: '', status: 2 };
    const icase = !!(o.i || o.y);
    // los colores (grep-o los pone en la GPU). Los que la GPU no hace: si se pidieron, en el anfitrión; si no, sin ellos
    let pinta = color && (lineas || o.l || o.L || (o.c && nombres));
    if (pinta && lineas && (hayCtx || o.v)) { if (o.v && !hayCtx && !o.n && !nombres) pinta = false; else if (pedido) nativoNo('grep --color with context or -v'); else pinta = false; }
    if (pinta && o.c) { if (pedido) nativoNo('grep --color -c with the name'); pinta = false; }
    if (!(pinta && lineas) && o.o && lineas && nombres) nativoNo('grep -o with the file name');
    // Lo sencillo, con el autómata de grep; lo demás (|, ( ), {m,n}, -w, -x, -o, \b, varias, los colores), con er.js
    let a = null;
    if (lista.length === 1 && !o.w && !o.x && !o.o && !(pinta && lineas)) {
      try { a = compilarER(lista[0], { ere: !!o.E, fijo: !!o.F, icase }); }
      catch (e) { if (!(e instanceof ErrorOrden) || !/not supported yet/.test(e.message)) throw e; }
    }
    if (!a) {
      const ere = !!(o.E || o.F);
      const esc = (x) => (o.F ? x.replace(/[.[\]()*+?{}|^$\\]/g, '\\$&') : x);
      const src = lista.length === 1 ? esc(lista[0]) : ere ? lista.map((x) => `(${esc(x)})`).join('|') : lista.map((x) => `\\(${x}\\)`).join('\\|');
      const R = compilarRE(src, { ere, icase, centinela: true, palabra: !!o.w && !o.x, linea: !!o.x, bordes: !o.w && !o.x });
      a = new Uint32Array(2 + R.palabras.length);
      if ((o.o || pinta) && lineas && R.bordes === 1) { if (o.o || pedido) nativoNo('grep -o with \\b on one side only'); pinta = false; }
      a[1] = 32 | (((o.o || (pinta && lineas)) && o.w && !o.x) || R.bordes === 2 ? 64 : 0);
      a.set(R.palabras, 2);
    }
    a[1] |= o.v ? 4 : 0;
    const q = !!o.q || (!lineas && !o.c && !o.l && !o.L);
    // Una sola entrada y sin nombres: un trabajo, como siempre
    const conFlag = (f, extra = null) => { const x = new Uint32Array(a.length + (extra ? extra.length : 0)); x.set(a); x[1] |= f; if (extra) x.set(extra, a.length); return x; };
    const cuenta = (d, nom) => {   // -c / -l / -L de un fichero: su texto (con el nombre si va)
      const t = nom === null ? null : texto(pinta ? `\x1b[35m\x1b[K${nom}\x1b[m\x1b[K` : nom);
      const f = o.l ? 136 : o.L ? 264 : 8;
      return { args: conFlag(f, t), w4: t ? a.length : 0, in: d, cap: (nom === null ? 0 : aBytes(nom).length + 1) + 40 };
    };
    if (q) {   // -q: basta saber si alguna línea de algún fichero sale
      // con algún fichero que falta: 0 si sale alguna, 2 si no (como GNU)
      if (fs.length === 1) return { receta: 'grep-c', trabajo: { in: fs[0].d, args: conFlag(8) }, cap: 16, nula: true, status: 0, siFalla: status };
      const t = ctx.tubo(), ins = fs.map((x) => x.d);
      return { receta: 'grep-c', trabajo: { in: t, args: conFlag(8) }, cap: 16, nula: true, status: 0, siFalla: status,
        pre: [{ receta: 'cat', trabajos: [{ args: [ins.length, ...ins], ins, out: t }] }] };
    }
    const pre = [], estado = [];
    // -m N: las N primeras de cada fichero (grep y luego head -n N); con -c, contarlas
    const porFichero = fs.map(({ n, d }, k) => {
      const nom = nombres || o.l || o.L ? n : null;
      if (!lineas) {
        if (val.m === undefined) { const t = cuenta(d, nom); return { receta: 'grep-c', trabajo: t, cap: t.cap }; }
        const t1 = ctx.tubo(), t2 = ctx.tubo();
        const g = { in: d, args: conFlag(0), out: t1 };
        pre.push({ receta: 'grep', trabajos: [g] }, { receta: 'head-n', trabajos: [{ in: t1, w3: 0, w4: val.m, out: t2 }] });
        estado.push(g);
        const c = cuenta(t2, nom);
        c.args = new Uint32Array([0, 8 | (c.args[1] & 384), ...c.args.slice(a.length)]);   // todas las líneas
        if (c.w4) c.w4 = 2;
        return { receta: 'grep-c', trabajo: c, cap: c.cap, sinEstado: true };
      }
      const flujoNom = () => {
        const b = aBytes(nom), w5 = ctx.temp(b.length);
        ctx.m.dsc[w5 * 4 + 1] = b.length;
        if (ctx.L && b.length) ctx.L.escribir(w5, b);
        return w5;
      };
      if (pinta) return { receta: 'grep-o', trabajo: { in: d, args: conFlag(16384 | (o.o ? 32768 : 0) | (pedido ? 65536 : 0) | (o.n ? 16 : 0)), w5: nom === null ? 0 : flujoNom() }, cap: 8 * ctx.m.cap(d) + 1024 };
      if (o.o) return { receta: 'grep-o', trabajo: { in: d, args: conFlag(o.n ? 16 : 0) }, cap: 2 * ctx.m.cap(d) + 1024 };
      if (hayCtx || nom !== null) {
        const w5 = nom === null ? 0 : flujoNom();
        const pref = (nom === null ? 0 : aBytes(nom).length) + 13;
        return { receta: 'grep-x', trabajo: { in: d, args: conFlag(2048 | (o.n ? 16 : 0) | (hayCtx ? 4096 : 0) | (hayCtx && k > 0 ? 8192 : 0)), w3: A ?? 0, w4: B ?? 0, w5 },
          cap: (pref + 4) * ctx.m.cap(d) + 1024 };
      }
      return { receta: o.n ? 'grep-n' : 'grep', trabajo: { in: d, args: conFlag(o.n ? 16 : 0) }, cap: o.n ? 2 * ctx.m.cap(d) + 1024 : ctx.m.cap(d) + 1 };
    });
    // -m con líneas: cada uno, por head -n N
    if (val.m !== undefined && lineas) for (const x of porFichero) {
      const t1 = ctx.tubo();
      const g = { ...x.trabajo, out: t1 };
      pre.push({ receta: x.receta, trabajos: [g] });
      estado.push(g);
      Object.assign(x, { receta: 'head-n', trabajo: { in: t1, w3: 0, w4: val.m }, sinEstado: true });
    }
    if (porFichero.length === 1) {
      const x = porFichero[0];
      return { receta: x.receta, trabajo: x.trabajo, cap: x.cap, pre, status, estado: estado.length ? estado : undefined };
    }
    const outs = [];
    for (const x of porFichero) {
      const out = EN_TUBO.has(x.receta) ? ctx.tubo() : ctx.temp(x.cap);
      const t = { ...x.trabajo, out };
      pre.push({ receta: x.receta, trabajos: [t] });
      if (!x.sinEstado) estado.push(t);
      outs.push(out);
    }
    const cap = porFichero.reduce((s, x) => s + x.cap, 0);
    return { receta: 'cat', trabajo: { args: [outs.length, ...outs], ins: outs, w3: hayCtx && lineas ? 2 : 0 }, cap, pre, status, estado };
  },

  // fold: -w N (o -N), -b, -s; cada fichero aparte
  fold(ctx, args) {
    const a2 = args.map((x) => (/^-\d+$/.test(x) ? '-w' + x.slice(1) : x));
    const { o, op } = opciones(a2, 'w');
    soloEstas(o, 'wbs', 'fold');
    let w = 80;
    if (o.w !== undefined) { if (!/^\d+$/.test(o.w)) falla(`invalid number of columns: '${o.w}'`); w = +o.w; }
    if (w < 1) falla(`invalid number of columns: '${o.w}'`);
    if (w > 1e9) nativoNo('fold that wide');
    const ds = [];
    let status = 0;
    for (const f of op.length ? op : ['-']) {
      const d = ctx.leer(f);
      if (d === null) { status = 1; continue; }
      if (typeof d === 'object') falla(`${f}: endless input`);
      ds.push(d);
    }
    if (!ds.length) return { host: '', status };
    const fl = (o.b ? 1 : 0) | (o.s ? 2 : 0);
    const cap = (d) => 2 * ctx.m.cap(d) + 16;
    if (ds.length === 1) return { receta: 'fold', trabajo: { in: ds[0], w3: w, w4: fl }, cap: cap(ds[0]), status };
    const trabajos = ds.map((d) => ({ in: d, w3: w, w4: fl, out: ctx.tubo() }));
    const outs = trabajos.map((t) => t.out);
    return { receta: 'cat', trabajo: { args: [outs.length, ...outs], ins: outs }, cap: ds.reduce((s, d) => s + cap(d), 0), pre: [{ receta: 'fold', trabajos }], status };
  },

  // paste: -d LISTA, -s; «-» repetido reparte la entrada estándar
  paste(ctx, args) {
    const { o, op } = opciones(args, 'd');
    soloEstas(o, 'ds', 'paste');
    const delims = [];
    const d0 = o.d ?? '\t';
    for (let i = 0; i < d0.length; i++) {
      let c = d0[i];
      if (c === '\\' && i + 1 < d0.length) { const x = d0[++i]; c = { n: '\n', t: '\t', '\\': '\\', 0: '' }[x] ?? x; }
      const b = aBytes(c);
      if (b.length > 4) nativoNo('paste -d with that separator');
      delims.push(b);
    }
    if (!delims.length) delims.push(new Uint8Array(0));
    const fs = op.length ? op : ['-'];
    if (fs.length > 16) nativoNo('paste with so many files');
    const nstd = fs.filter((f) => f === '-').length;
    if (o.s && nstd > 1) nativoNo('paste -s with a repeated "-"');
    const flujos = [], ops = [];
    let std = -1, fase = 0;
    for (const f of fs) {
      if (f === '-') {
        if (std < 0) { std = flujos.length; flujos.push(ctx.entrada()); }
        ops.push(std, fase++, nstd);
        continue;
      }
      const d = ctx.leer(f);
      if (d === null) return { host: '', status: 1 };
      if (typeof d === 'object') falla(`${f}: endless input`);
      ops.push(flujos.length, 0, 1);
      flujos.push(d);
    }
    const t = ctx.tubo();
    const a = [flujos.length, ...flujos, fs.length, ...ops, delims.length];
    for (const b of delims) { let w = 0; b.forEach((x, k) => { w |= x << (8 * k); }); a.push(b.length, w >>> 0); }
    const cap = flujos.reduce((s, d) => s + ctx.m.cap(d), 0);
    return { receta: 'paste', trabajo: { in: t, args: a, w3: o.s ? 1 : 0, ins: [t] }, cap: 2 * cap + 1024,
      pre: [{ receta: 'cat', trabajos: [{ args: [flujos.length, ...flujos], ins: flujos, out: t, w3: o.s ? 5 : 1 }] }] };
  },

  // column -t: -s SEPARADORES (cada uno parte), -o SALIDA; todos los ficheros seguidos
  column(ctx, args) {
    const { o, op } = opciones(args, 'so');
    soloEstas(o, 'tso', 'column');
    if (!o.t) nativoNo('column without -t');
    const seps = aBytes(o.s ?? ' \t');
    if (seps.some((b) => b > 127)) nativoNo('column -s with those separators');
    const v = variosFicheros(ctx, op.length ? op : ['-'], 'column');
    if (v.d === undefined) return { host: '', status: 1 };
    const os = texto(o.o ?? '  ');
    const a = new Uint32Array(9 + os.length);
    a[0] = o.s !== undefined ? 1 : 0;
    for (const b of seps) a[1 + (b >> 5)] |= 1 << (b & 31);
    a.set(os, 9);
    return { receta: 'column', trabajo: { in: v.d, args: a }, cap: 4 * ctx.m.cap(v.d) + 1024, pre: v.pre, status: v.status ? 1 : 0 };
  },

  // nl: -b (a t n pBRE), -w, -s, -v, -i, -n; varios ficheros, seguidos
  nl(ctx, args) {
    const { o, op } = opciones(args, 'bhfdilnsvw');
    soloEstas(o, 'bswvin', 'nl');
    const est = o.b ?? 't';
    let e = { a: 0, t: 1, n: 2 }[est], re = null;
    if (e === undefined) {
      if (est[0] !== 'p') nativoNo(`nl -b ${est}`);
      e = 3;
      re = compilarRE(est.slice(1), { centinela: true }).palabras;
    }
    const nat = (x, def) => { if (x === undefined) return def; if (!/^\d+$/.test(x) || +x > 1e9) nativoNo(`nl with ${x}`); return +x; };
    const w = nat(o.w, 6), ini = nat(o.v, 1), paso = nat(o.i, 1);
    if (w < 1 || w > 64) nativoNo(`nl -w ${o.w}`);
    const fmt = { rn: 0, ln: 1, rz: 2 }[o.n ?? 'rn'];
    if (fmt === undefined) nativoNo(`nl -n ${o.n}`);
    const sep = textoPalabras(o.s ?? '\t');
    if (sep[0] > 64) nativoNo('nl -s that long');
    const v = variosFicheros(ctx, op.length ? op : ['-'], 'nl');
    if (v.d === undefined) return { host: '', status: 1 };
    const X = Math.ceil((Math.max(w, 10) + sep[0]) / 4) + 1;
    const a = new Uint32Array(8 + sep.length + (re ? re.length : 0));
    a.set([e, w, fmt, ini, paso, 8, re ? 8 + sep.length : 0, X]);
    a.set(sep, 8);
    if (re) a.set(re, 8 + sep.length);
    const cap = ctx.m.cap(v.d);
    return { receta: 'nl', trabajo: { in: v.d, args: a }, cap: 2 * cap + 1024, pre: v.pre, status: v.status ? 1 : 0 };
  },

  sort(ctx, args) {
    // las opciones: varias -k; lo que no está aquí lo hace el anfitrión (utiles.js)
    const o = {}, op = [], ks = [];
    let fin = false;
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (fin || a === '-' || a[0] !== '-') { op.push(a); continue; }
      if (a === '--') { fin = true; continue; }
      if (a.startsWith('--')) nativoNo(`option ${a}`);
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if ('ktST'.includes(c)) {
          let v = a.slice(j + 1);
          if (!v) { k++; if (k >= args.length) nativoNo(`sort -${c} without a value`); v = args[k]; }
          if (c === 'k') ks.push(v); else if (c === 't') { if (o.t !== undefined && o.t !== v) nativoNo('different sort -t'); o.t = v; }
          break;
        }
        if (!'rnusfb'.includes(c)) nativoNo(`sort -${c}`);
        o[c] = true;
      }
    }
    const v = variosFicheros(ctx, op.length ? op : ['-'], 'sort');
    if (v.d === undefined) return { host: '', status: 2 };
    const conClaves = ks.length || o.f || o.b || o.s || o.t !== undefined;
    // -nu: GNU deja la primera (por orden de entrada) de las que valen igual (1 y 01); la GPU, la menor en bytes
    if (o.u && o.n && !conClaves) nativoNo('sort -nu');
    if (!conClaves) {
      return { receta: 'sort', trabajo: { in: v.d, w3: (o.r ? 1 : 0) | (o.n ? 2 : 0) | (o.u ? 4 : 0) },
        cap: ctx.m.cap(v.d) + 1, pre: v.pre, status: v.status };
    }
    // Claves: como GNU, una clave sin opciones propias coge las de fuera (n, r, f, b)
    if (o.t !== undefined && aBytes(o.t).length !== 1) nativoNo('sort -t of more than one byte');
    const sep = o.t === undefined ? 0xffffffff : aBytes(o.t)[0];
    const glob = (o.n ? 1 : 0) | (o.r ? 2 : 0) | (o.f ? 4 : 0) | (o.b ? 24 : 0);
    const marcas = (t, fin2) => {
      let f = 0;
      for (const c of t) { if (c === 'n') f |= 1; else if (c === 'r') f |= 2; else if (c === 'f') f |= 4; else if (c === 'b') f |= fin2 ? 16 : 8; else nativoNo(`sort -k with ${c}`); }
      return f;
    };
    const claves = ks.map((k) => {
      const m = /^(\d+)(?:\.(\d+))?([a-zA-Z]*)(?:,(\d+)(?:\.(\d+))?([a-zA-Z]*))?$/.exec(k);
      if (!m || +m[1] < 1 || (m[2] !== undefined && +m[2] < 1) || (m[4] !== undefined && +m[4] < 1)) nativoNo(`sort -k ${k}`);
      let f = marcas(m[3], false) | marcas(m[6] ?? '', true);
      if (!m[3] && !m[6]) f = glob;
      return [+m[1], m[2] ? +m[2] : 1, m[4] ? +m[4] : 0xffffffff, m[5] ? +m[5] : 0, f, 0];
    });
    if (!claves.length) claves.push([1, 1, 0xffffffff, 0, glob, 0]);
    if (claves.length > 2) nativoNo('sort with more than two keys');
    const a = new Uint32Array([claves.length, sep, ...claves.flat()]);
    return { receta: 'sort', trabajo: { in: v.d, args: a, w3: (o.r ? 1 : 0) | (o.u ? 4 : 0) | 8 | (o.s || o.u ? 16 : 0) },
      cap: ctx.m.cap(v.d) + 1, pre: v.pre, status: v.status };
  },

  uniq(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, 'cdu', 'uniq');
    const d = unaEntrada(ctx, op, 'uniq');
    if (d === null) return { host: '', status: 1 };
    const cap = ctx.m.cap(d);
    return { receta: o.c ? 'uniq-c' : 'uniq', trabajo: { in: d, w3: (o.c ? 1 : 0) | (o.d ? 2 : 0) | (o.u ? 4 : 0) },
      cap: o.c ? 2 * cap + 1024 : cap + 1 };
  },

  cut(ctx, args) {
    const { o, op } = opciones(args, 'dfcb');
    soloEstas(o, 'dfcbs', 'cut');
    const lista = o.f ?? o.c ?? o.b;
    if (lista === undefined) falla('you must specify a list of bytes, characters, or fields');
    const rangos = [];
    for (const p of String(lista).split(',')) {
      const m = /^(\d*)(-?)(\d*)$/.exec(p);
      if (!m || (!m[1] && !m[3])) falla(`invalid field range`);
      const a = m[1] ? +m[1] : 1;
      const b = m[2] ? (m[3] ? +m[3] : ENTERO) : a;
      if (a < 1) falla('fields and positions are numbered from 1');
      if (b < a) falla('invalid decreasing range');
      rangos.push([a, b]);
    }
    rangos.sort((x, y) => x[0] - y[0]);
    const unidos = [];
    for (const r of rangos) {
      const u = unidos[unidos.length - 1];
      if (u && r[0] <= u[1] + 1) u[1] = Math.max(u[1], r[1]); else unidos.push([...r]);
    }
    if (unidos.length > 16) nativoNo('cut with so many pieces');
    let dl = 9;
    if (o.d !== undefined) { const b = aBytes(o.d); if (b.length !== 1) falla('the delimiter must be a single character'); dl = b[0]; }
    const v = variosFicheros(ctx, op.length ? op : ['-'], 'cut');
    if (v.d === undefined) return { host: '', status: 1 };
    const a = [o.f !== undefined ? 0 : 1, dl, o.s ? 1 : 0, unidos.length, ...unidos.flat()];
    return { receta: 'cut', trabajo: { in: v.d, args: a }, cap: ctx.m.cap(v.d) + 1, pre: v.pre, status: v.status ? 1 : 0 };
  },

  tr(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, 'cdsC', 'tr');
    // los errores de uso, en el anfitrión (ord-opciones.js): así su mensaje va adonde diga 2>&1
    if (!op.length) nativoNo("missing operand\nTry 'tr --help' for more information.");
    if (op.length > 2) nativoNo(`extra operand '${op[2]}'\nTry 'tr --help' for more information.`);
    if (op.some((x) => /\[(\\?.)\*|\[=/.test(x))) nativoNo('tr with [c*n] or [=c=]');   // en el anfitrión (ord-opciones.js)
    let s1 = trConjunto(op[0]);
    if (o.c || o.C) { const h = new Set(s1); s1 = []; for (let b = 0; b < 256; b++) if (!h.has(b)) s1.push(b); }
    const map = new Uint8Array(256).map((_, i) => i);
    const del = new Uint32Array(8), sq = new Uint32Array(8);
    const poner = (set, b) => { set[b >> 5] |= 1 << (b & 31); };
    if (o.d) {
      if (op.length === 2 && !o.s) nativoNo(`extra operand '${op[1]}'\nOnly one string may be given when deleting without squeezing repeats.\nTry 'tr --help' for more information.`);
      for (const b of s1) poner(del, b);
      if (o.s) { if (op.length < 2) nativoNo(`missing operand after '${op[0]}'\nTwo strings must be given when both deleting and squeezing repeats.\nTry 'tr --help' for more information.`); for (const b of trConjunto(op[1])) poner(sq, b); }
    } else if (op.length === 2) {
      const s2 = trConjunto(op[1]);
      if (!s2.length) nativoNo('when not truncating set1, string2 must be non-empty');
      s1.forEach((b, i) => { map[b] = s2[Math.min(i, s2.length - 1)]; });
      if (o.s) for (const b of s2) poner(sq, b);
    } else if (o.s) {
      for (const b of s1) poner(sq, b);
    } else nativoNo(`missing operand after '${op[0]}'\nTwo strings must be given when translating.\nTry 'tr --help' for more information.`);
    const a = new Uint32Array(80);
    a.set(new Uint32Array(map.buffer));
    a.set(del, 64); a.set(sq, 72);
    const d = ctx.entrada();
    return { receta: o.d || o.s ? 'tr-chunk' : 'tr-map', trabajo: { in: d, args: a, w3: o.s ? 1 : 0 }, cap: ctx.m.cap(d) };
  },

  sed(ctx, args) { return ordenSed(ctx, args, { variosFicheros }); },
  awk(ctx, args) { return ordenAwk(ctx, args, { variosFicheros }); },
  // un bucle de la shell traducido a awk (bucles.js): awk con __nat_terminada() y __nat_irregular()
  'nativo-leer'(ctx, args) { return ordenAwk(ctx, args, { variosFicheros, interno: true }); },

  md5sum(ctx, args) { return resumen(ctx, args, 'md5', 32); },
  sha256sum(ctx, args) { return resumen(ctx, args, 'sha256', 64); },
  // las de nat.wgsl
  sha1sum(ctx, args) { return resumen(ctx, args, 'sha1', 40, 'sha1sum'); },
  sha224sum(ctx, args) { return resumen(ctx, args, 'sha224', 56, 'sha224sum'); },
  sha384sum(ctx, args) { return resumen(ctx, args, 'sha384', 96, 'sha384sum'); },
  sha512sum(ctx, args) { return resumen(ctx, args, 'sha512', 128, 'sha512sum'); },
  cksum(ctx, args) { return resumen(ctx, args, 'cksum', 22, 'cksum'); },
  base64(ctx, args) {
    const { o, op } = opciones(args, 'w');
    soloEstas(o, 'wdi', 'base64');
    if (op.length > 1) falla(`extra operand '${op[1]}'`);
    let w = 76;
    if (o.w !== undefined) { if (!/^\d+$/.test(o.w)) falla(`invalid wrap size: '${o.w}'`); w = Number(o.w); }
    const f = op[0] ?? '-';
    const d = f === '-' ? ctx.entrada() : ctx.leer(f);
    if (d === null) return { host: '', status: 1 };
    if (typeof d === 'object') falla(`${f}: endless input`);
    if (o.d) return { receta: 'base64d', trabajo: { in: d, w3: o.i ? 1 : 0, errs: { 237: ['base64: invalid input\n', 1] } }, cap: 0 };
    return { receta: 'base64', trabajo: { in: d, w3: w }, cap: 0 };
  },
  // los otros nombres de grep y awk (GNU egrep y fgrep avisan por la salida de errores de que están obsoletos)
  egrep(ctx, args) { ctx.err('egrep: warning: egrep is obsolescent; using grep -E\n'); return ORDENES.grep(ctx, ['-E', ...args]); },
  fgrep(ctx, args) { ctx.err('fgrep: warning: fgrep is obsolescent; using grep -F\n'); return ORDENES.grep(ctx, ['-F', ...args]); },
  gawk(ctx, args) { return ORDENES.awk(ctx, args); },
  zcat(ctx, args) { return gunzip(ctx, args, 'zcat'); },
  gunzip(ctx, args) { return gunzip(ctx, args, 'gunzip'); },
  gzip(ctx, args) { return gunzip(ctx, args, 'gzip'); },

  seq(ctx, args) {
    if (args.some((a) => /^-[a-z]/i.test(a))) nativoNo(`seq ${args.find((a) => /^-[a-z]/i.test(a))}`);
    if (!args.length) falla('missing operand');
    if (args.length > 3) falla(`extra operand '${args[3]}'`);
    const ns = args.map((a) => {
      if (!/^[-+]?\d+$/.test(a)) { if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(a)) nativoNo('seq with decimals'); falla(`invalid floating point argument: '${a}'\nTry 'seq --help' for more information.`); }
      const v = Number(a);
      if (Math.abs(v) > ENTERO) nativoNo('seq with such large numbers');
      return v;
    });
    const [first, inc, last] = ns.length === 1 ? [1, 1, ns[0]] : ns.length === 2 ? [ns[0], 1, ns[1]] : ns;
    const { piezas, total } = seqPiezas(first, inc, last);
    if (total > 512 * 2 ** 20) nativoNo('seq of more than 512 MB');
    return { receta: 'seq', trabajo: { args: [first >>> 0, inc >>> 0, piezas.length / 3, ...piezas], w4: total }, cap: total };
  },

  echo(ctx, args) {
    let n = false, e = false, k = 0;
    for (; k < args.length && /^-[neE]+$/.test(args[k]); k++) {
      for (const c of args[k].slice(1)) { if (c === 'n') n = true; else if (c === 'e') e = true; else e = false; }
    }
    let t = args.slice(k).join(' ');
    if (e) {
      let corte = false;
      t = t.replace(/\\(0[0-7]{0,3}|[abcefnrtv\\])/g, (_, c) => {
        if (c === 'c') { corte = true; return '\u0000CORTE'; }
        if (c[0] === '0') return byteCar(parseInt(c.slice(1) || '0', 8) & 255);
        return { a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' }[c];
      });
      if (corte) { t = t.slice(0, t.indexOf('\u0000CORTE')); n = true; }
      t = normal(t);
    }
    return { host: t + (n ? '' : '\n') };
  },

  printf(ctx, args) {
    if (args[0] === '--') args = args.slice(1);
    if (!args.length) falla('usage: printf [-v var] format [arguments]', 2);
    const r = printfShell(args[0], args.slice(1));
    if (r.err) ctx.err(r.err);
    return { host: r.out, status: r.status };
  },

  ls(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, 'aA1d', 'ls');   // -l y las demás, ord-ficheros.js (el anfitrión)
    const s = ctx.s;
    const quien = op.length ? op : ['.'];
    let out = '', status = 0;
    const ficheros = [], dirs = [];
    for (const p of quien) {
      const r = s.ruta(p), nd = s.fs.get(r) ?? s.fs.get(s.rutaL(p));   // un enlace roto sale como fichero
      if (!nd) { ctx.err(`ls: cannot access '${p}': No such file or directory\n`); status = 2; continue; }
      if (nd.t === 'd' && !o.d) dirs.push([p, r]); else ficheros.push({ n: p, nd });
    }
    ficheros.sort((a, b) => (a.n < b.n ? -1 : a.n > b.n ? 1 : 0));   // también lo que se nombra
    dirs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    if (ficheros.length) out += lsTexto(ctx, ficheros, o.l);
    for (const [p, r] of dirs) {
      let hijos = s.hijos(r).filter((x) => o.a || o.A || x.n[0] !== '.');
      if (o.a) hijos = [{ n: '.', nd: s.fs.get(r) }, { n: '..', nd: s.fs.get(r === '/' ? '/' : r.slice(0, r.lastIndexOf('/')) || '/') }, ...hijos];
      if (quien.length > 1) out += (out ? '\n' : '') + p + ':\n';
      if (o.l) out += `total ${hijos.reduce((a, x) => a + (x.nd.t === 'f' ? Math.ceil(ctx.m.len(x.nd.d) / 1024) : x.nd.t === 'd' ? 4 : 0), 0)}\n`;
      out += lsTexto(ctx, hijos, o.l);
    }
    return { host: out, status };
  },

  cd(ctx, args) {
    const s = ctx.s;
    if (args.length > 1) falla('too many arguments');
    const p = args.length ? args[0] : HOME;
    const r = s.ruta(p), nd = s.fs.get(r);
    if (!nd) falla(`${p}: No such file or directory`);
    if (nd.t !== 'd') falla(`${p}: Not a directory`);
    s.cwd = r;
    return { host: '' };
  },
  pwd(ctx) { return { host: ctx.s.cwd + '\n' }; },

  mkdir(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, 'p', 'mkdir');
    if (!op.length) falla("missing operand\nTry 'mkdir --help' for more information.");
    const s = ctx.s;
    let status = 0;
    for (const p of op) {
      const r = s.rutaL(p);   // un enlace (aunque esté roto) ya existe
      if (s.fs.has(r)) { if (!o.p || s.fs.get(s.ruta(p))?.t !== 'd') { ctx.err(`mkdir: cannot create directory '${p}': File exists\n`); status = 1; } continue; }
      const partes = r.split('/').filter(Boolean);
      let falta = null;   // lo primero que habría que crear
      for (let k = 1; k <= partes.length && !falta; k++) { const q = '/' + partes.slice(0, k).join('/'), nd = s.fs.get(q); if (!nd) falta = q; else if (nd.t !== 'd') break; }
      if (falta && (o.p || falta === r) && prohibido(s.fs, falta)) { ctx.err(`mkdir: cannot create directory '${falta === r ? p : falta}': Permission denied\n`); status = 1; continue; }
      let ok = true, noDir = 0;
      for (let k = 1; k < partes.length; k++) {
        const q = '/' + partes.slice(0, k).join('/');
        const nd = s.fs.get(q);
        if (!nd) { if (o.p) s.fs.set(q, { t: 'd', mtime: Date.now() }); else { ok = false; break; } }
        else if (nd.t !== 'd') { ok = false; noDir = k; break; }
      }
      if (!ok) {
        // como GNU: con -p dice el componente que no es un directorio; sin -p, la ruta entera
        let quien = p;
        if (noDir && o.p && !/(^|\/)\.\.?(\/|$)/.test(p)) { const ps = p.replace(/\/+$/, '').split('/'); quien = ps.slice(0, ps.length - (partes.length - noDir)).join('/') || p; }
        ctx.err(`mkdir: cannot create directory '${quien}': ${noDir ? 'Not a directory' : 'No such file or directory'}\n`); status = 1; continue;
      }
      s.fs.set(r, { t: 'd', mtime: Date.now() });
    }
    return { host: '', status };
  },
  rmdir(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, '', 'rmdir');   // -p, -v…: ord-ficheros.js
    if (!op.length) falla("missing operand\nTry 'rmdir --help' for more information.");
    const s = ctx.s;
    let status = 0;
    for (const p of op) {
      const r = s.rutaL(p), nd = s.fs.get(r);
      if (!nd) { ctx.err(`rmdir: failed to remove '${p}': No such file or directory\n`); status = 1; }
      else if (nd.t !== 'd') { ctx.err(`rmdir: failed to remove '${p}': Not a directory\n`); status = 1; }
      else if (prohibido(s.fs, r, true)) { ctx.err(`rmdir: failed to remove '${p}': Permission denied\n`); status = 1; }
      else if (s.hijos(r).length) { ctx.err(`rmdir: failed to remove '${p}': Directory not empty\n`); status = 1; }
      else s.fs.delete(r);
    }
    return { host: '', status };
  },
  rm(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, 'rRf', 'rm');   // -v, -i, -d…: ord-ficheros.js
    const s = ctx.s;
    if (!op.length && !o.f) falla("missing operand\nTry 'rm --help' for more information.");
    let status = 0;
    for (const p of op) {
      const r = s.rutaL(p), nd = s.fs.get(r);   // el enlace, no a lo que apunta
      // «enlace/» a un directorio: como GNU, se borra lo de dentro y el enlace no se puede
      if (s.enlaces && /\/$/.test(p) && s.fs.get(s.rutaL(p.replace(/\/+$/, '')))?.t === 'l') {
        const dentro = nd?.t === 'd' && (o.r || o.R);
        if (dentro) quitarNodos(s.fs, s.hijos(r).map((h) => (r === '/' ? '' : r) + '/' + h.n), (d) => ctx.viejo(d), true);
        ctx.err(`rm: cannot remove '${p}': ${nd?.t === 'd' && !dentro ? 'Is a directory' : 'Not a directory'}\n`); status = 1; continue;
      }
      if (!nd) { if (!o.f) { ctx.err(`rm: cannot remove '${p}': No such file or directory\n`); status = 1; } continue; }
      if (nd.t === 'd' && !(o.r || o.R)) { ctx.err(`rm: cannot remove '${p}': Is a directory\n`); status = 1; continue; }
      if (/(^|\/)\.\.?\/*$/.test(p)) { ctx.err(`rm: refusing to remove '.' or '..' directory: skipping '${p}'\n`); status = 1; continue; }
      if (r === '/' || r === HOME) { ctx.err(`rm: refusing to remove '${p}'\n`); status = 1; continue; }
      if (prohibido(s.fs, r, true)) { ctx.err(`rm: cannot remove '${p}': Permission denied\n`); status = 1; continue; }
      quitarNodos(s.fs, [r], (d) => ctx.viejo(d), s.enlaces);   // un fichero con otros nombres (ln) sigue en ellos
    }
    return { host: '', status };
  },
  touch(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, '', 'touch');   // -d, -r, -c…: ord-ficheros.js
    const s = ctx.s;
    if (!op.length) falla("missing file operand\nTry 'touch --help' for more information.");
    let status = 0;
    for (const p of op) {
      const r = s.ruta(p), nd = s.fs.get(r);
      if (nd && prohibido(s.fs, r)) { ctx.err(`touch: cannot touch '${p}': Permission denied\n`); status = 1; continue; }
      if (nd) { nd.mtime = Date.now(); if (nd.atime !== undefined) nd.atime = nd.ctime = nd.mtime; continue; }
      if (s.fs.get(s.padre(r))?.t !== 'd') { ctx.err(`touch: cannot touch '${p}': No such file or directory\n`); status = 1; continue; }
      if (prohibido(s.fs, r)) { ctx.err(`touch: cannot touch '${p}': Permission denied\n`); status = 1; continue; }
      s.fs.set(r, { t: 'f', d: 0, mtime: Date.now() });
    }
    return { host: '', status };
  },
  mv(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, 'f', 'mv');   // -v, -n, -b…: ord-ficheros.js
    if (op.length < 2) falla((op.length ? `missing destination file operand after '${op[0]}'` : 'missing file operand') + "\nTry 'mv --help' for more information.");
    const s = ctx.s;
    const dest = op[op.length - 1], rd0 = s.ruta(dest), ndd = s.fs.get(rd0);
    const rd = ndd?.t === 'd' ? rd0 : s.rutaL(dest);   // sobre un enlace a un fichero se cambia el enlace
    if (op.length > 2 && ndd?.t !== 'd') falla(`target '${dest}' is not a directory`);
    let status = 0;
    for (const p of op.slice(0, -1)) {
      const r = s.rutaL(p), nd = s.fs.get(r);   // se mueve el enlace, no a lo que apunta
      if (!nd) { ctx.err(`mv: cannot stat '${p}': No such file or directory\n`); status = 1; continue; }
      const nombre = r.slice(r.lastIndexOf('/') + 1);
      const a = ndd?.t === 'd' ? (rd === '/' ? '' : rd) + '/' + nombre : rd;
      const enDest = ndd?.t === 'd' ? dest.replace(/\/*$/, '/') + nombre : dest;   // el destino, como lo escribe GNU
      const viejo = s.fs.get(a);
      if (a === r || (viejo && (viejo.t === 'h' ? viejo.a : a) === (nd.t === 'h' ? nd.a : r))) { ctx.err(`mv: '${p}' and '${enDest}' are the same file\n`); status = 1; continue; }
      if (a.startsWith(r + '/')) { ctx.err(`mv: cannot move '${p}' to a subdirectory of itself, '${enDest}'\n`); status = 1; continue; }
      if (s.fs.get(s.padre(a))?.t !== 'd') { ctx.err(`mv: cannot move '${p}' to '${enDest}': No such file or directory\n`); status = 1; continue; }
      if (prohibido(s.fs, r, true) || prohibido(s.fs, a, true)) { ctx.err(`mv: cannot move '${p}' to '${enDest}': Permission denied\n`); status = 1; continue; }
      if (viejo?.t === 'd' && nd.t !== 'd') { ctx.err(`mv: cannot overwrite directory '${enDest}' with non-directory\n`); status = 1; continue; }
      if (viejo && viejo.t !== 'd' && nd.t === 'd') { ctx.err(`mv: cannot overwrite non-directory '${enDest}' with directory '${p}'\n`); status = 1; continue; }
      if (viejo?.t === 'd' && s.hijos(a).length) { ctx.err(`mv: cannot move '${p}' to '${enDest}': Directory not empty\n`); status = 1; continue; }
      if (viejo) quitarNodos(s.fs, [a], (d) => ctx.viejo(d), s.enlaces);
      moverNodos(s.fs, r, a, s.enlaces);
    }
    return { host: '', status };
  },
  cp(ctx, args) {
    const { o, op } = opciones(args);
    soloEstas(o, 'f', 'cp');
    if (op.length < 2) falla((op.length ? `missing destination file operand after '${op[0]}'` : 'missing file operand') + "\nTry 'cp --help' for more information.");
    const s = ctx.s;
    const dest = op[op.length - 1], rd = s.ruta(dest), ndd = s.fs.get(rd);
    if (op.length > 2 && ndd?.t !== 'd') falla(`target '${dest}' is not a directory`);
    const trabajos = [];
    let status = 0;
    for (const p of op.slice(0, -1)) {
      const r = s.ruta(p), nd = s.fs.get(r);
      if (!nd) { ctx.err(`cp: cannot stat '${p}': No such file or directory\n`); status = 1; continue; }
      if (nd.t === 'd') { ctx.err(`cp: -r not specified; omitting directory '${p}'\n`); status = 1; continue; }
      const a = ndd?.t === 'd' ? (rd === '/' ? '' : rd) + '/' + r.slice(r.lastIndexOf('/') + 1) : rd;
      if (a === r) { ctx.err(`cp: '${p}' and '${dest}' are the same file\n`); status = 1; continue; }
      if (s.fs.get(s.padre(a))?.t !== 'd') { ctx.err(`cp: cannot create regular file '${dest}': No such file or directory\n`); status = 1; continue; }
      if (prohibido(s.fs, a)) { ctx.err(`cp: cannot create regular file '${ndd?.t === 'd' ? dest.replace(/\/*$/, '/') + a.slice(a.lastIndexOf('/') + 1) : dest}': Permission denied\n`); status = 1; continue; }
      const d = nd.t === 'f' ? nd.d : 0;
      const nuevo = ctx.fichero(a);
      trabajos.push({ args: [1, d], ins: [d], out: nuevo });
    }
    return { etapas: trabajos.length ? [{ receta: 'cat', trabajos }] : [], host: '', status };
  },

  // Los trozos de split (los pide utiles.js, que ya sabe cuántos): fichero, l|b, N, nombres. Cada uno, un corte
  // del fichero en la GPU
  'nativo-trozos'(ctx, args) {
    const [f, modo, N, ...nombres] = args;
    const nd = ctx.s.fs.get(ctx.s.ruta(f));
    if (nd?.t !== 'f') falla(`cannot open '${f}' for reading: No such file or directory`);
    const n = +N, d = nd.d;
    const trabajos = nombres.map((x, k) => ({ in: d, w3: modo === 'l' ? 8 : 9, w4: k * n, w5: n, out: ctx.fichero(ctx.s.ruta(x)) }));
    return { etapas: trabajos.length ? [{ receta: modo === 'l' ? 'head-n' : 'head-c', trabajos }] : [], host: '' };
  },
  // Las piden las órdenes de ficheros del anfitrión (ord-ficheros.js: cp, mv, install…). Copias: pares origen,
  // destino (rutas absolutas, ya resueltas), todas en una etapa de la GPU, como cp
  'nativo-copiar'(ctx, args) {
    const s = ctx.s, trabajos = [];
    for (let k = 0; k + 1 < args.length; k += 2) {
      const nd = s.fs.get(args[k]), d = nd?.t === 'f' ? nd.d : 0;
      trabajos.push({ args: [1, d], ins: [d], out: ctx.fichero(args[k + 1]) });
    }
    return { etapas: trabajos.length ? [{ receta: 'cat', trabajos }] : [], host: '' };
  },
  // quitar rutas (absolutas, sin seguir enlaces) y lo que tengan debajo, soltando su contenido
  'nativo-quitar'(ctx, args) {
    quitarNodos(ctx.s.fs, args, (d) => ctx.viejo(d), ctx.s.enlaces);
    return { host: '' };
  },

  clear() { return { host: '', limpiar: true }; },
  true() { return { host: '' }; },
  false() { return { host: '', status: 1 }; },
  exit() { return { host: '' }; },
  // sin opciones, al momento; con opciones, ord-sistema.js (el anfitrión). date siempre allí: el reloj de la
  // sesión (sleep lo adelanta), TZ y el formato de GNU
  whoami(ctx, args) { if (args.length) nativoNo('whoami'); return { host: 'user\n' }; },
  hostname(ctx, args) { if (args.length) nativoNo('hostname'); return { host: `kilotty-${ctx.s.id}\n` }; },
  uname(ctx, args) { if (args.length && !(args.length === 1 && args[0] === '-s')) nativoNo('uname'); return { host: 'Linux\n' }; },
  date() { nativoNo('date'); },
  sleep() { return { host: '' }; },
  history(ctx) { return { host: ctx.s.hist.map((l, i) => `${String(i + 1).padStart(5)}  ${l}\n`).join('') }; },
  help(ctx, args) { return args.length ? ORDENES.man(ctx, args) : { host: ayuda(ctx.tty ? ctx.s.cols : 80, ctx.tty) }; },
  man(ctx, args) {
    const ns = args.filter((a) => a[0] !== '-' && !/^\d$/.test(a));
    if (!ns.length) { ctx.err('What manual page do you want?\nFor example, try \'man grep\'.\n'); return { host: '', status: 1 }; }
    let t = '', status = 0;
    for (const n of ns) {
      const p = paginaMan(n, ctx.tty ? ctx.s.cols : 80, ctx.tty);
      if (p === null) { ctx.err(`No manual entry for ${n}\n`); status = 16; } else t += (t ? '\n' : '') + p;
    }
    return { host: t, status };
  },
};

function headTail(ctx, args, cola) {
  const nombre = cola ? 'tail' : 'head';
  if (cola) args = sinSeguir(args);
  const { o, op } = opciones(args, 'nc', true);
  soloEstas(o, 'nc', nombre);
  let mode, N;
  if (o.c !== undefined) {
    const v = String(o.c);
    if (!cola && v[0] === '-') { mode = 7; N = tamano(v.slice(1), nombre); }
    else if (cola && v[0] === '+') { mode = 6; N = tamano(v.slice(1), nombre); }
    else { mode = cola ? 3 : 1; N = tamano(v.replace(/^[-+]/, ''), nombre); }
  } else {
    const v = String(o.n ?? o.num ?? '10');
    if (!cola && v[0] === '-') { mode = 5; N = tamano(v.slice(1), nombre); }
    else if (cola && v[0] === '+') { mode = 4; N = tamano(v.slice(1), nombre); }
    else { mode = cola ? 2 : 0; N = tamano(v.replace(/^[-+]/, ''), nombre); }
  }
  if (op.length > 1) nativoNo(`${nombre} with several files`);
  if (op.length && op[0] !== '-') {
    const d = ctx.leer(op[0]);
    if (d === null) return { host: '', status: 1 };
    if (typeof d === 'object') {
      if (mode !== 1) falla(`${op[0]}: endless input (use ${nombre} -c N)`);
      return { receta: 'urand', trabajo: { w3: (Math.random() * 2 ** 32) >>> 0, w4: N, w5: d.dev === 'zero' ? 1 : 0 }, cap: N };
    }
    return { receta: mode === 1 || mode === 3 || mode >= 6 ? 'head-c' : 'head-n', trabajo: { in: d, w3: mode, w4: N },
      cap: mode === 1 ? Math.min(N, ctx.m.cap(d)) : ctx.m.cap(d) };
  }
  const d = ctx.entrada();
  return { receta: mode === 1 || mode === 3 || mode >= 6 ? 'head-c' : 'head-n', trabajo: { in: d, w3: mode, w4: N },
    cap: mode === 1 ? Math.min(N, ctx.m.cap(d)) : ctx.m.cap(d) };
}

function porFichero(ctx, args, receta) {
  const { o, op } = opciones(args);
  soloEstas(o, '', receta);
  const ds = [];
  let status = 0;
  for (const f of op.length ? op : ['-']) {
    const d = f === '-' ? ctx.entrada() : ctx.leer(f);
    if (d === null) { status = 1; continue; }
    if (typeof d === 'object') { ctx.err(`${receta}: ${f}: endless input\n`); status = 1; continue; }
    ds.push(d);
  }
  if (!ds.length) return { host: '', status };
  const cap = ds.reduce((a, d) => a + ctx.m.cap(d), 0);
  if (ds.length === 1) return { receta, trabajo: { in: ds[0] }, cap, status };
  const trabajos = ds.map((d) => ({ in: d, out: ctx.tubo() }));
  const outs = trabajos.map((t) => t.out);
  return { receta: 'cat', trabajo: { args: [outs.length, ...outs], ins: outs }, cap, pre: [{ receta, trabajos }], status };
}

function resumen(ctx, args, receta, hex, nombre = receta === 'md5' ? 'md5sum' : 'sha256sum') {
  const { o, op } = opciones(args);
  soloEstas(o, '', nombre);   // -b («hex *nombre»), -c, --tag…: en el anfitrión (ord-bytes.js)
  const fs = op.length ? op : ['-'];
  const trabajos = [];
  let status = 0;
  for (const f of fs) {
    const d = f === '-' ? ctx.entrada() : ctx.leer(f);
    if (d === null) { status = 1; continue; }
    if (typeof d === 'object') { ctx.err(`${nombre}: ${f}: endless input\n`); status = 1; continue; }
    trabajos.push({ in: d, args: texto(receta === 'cksum' && !op.length ? '' : f), cap: hex + 3 + aBytes(f).length });   // «cksum - < a» lleva el nombre «-»
  }
  if (!trabajos.length) return { host: '', status };
  if (trabajos.length === 1) { const t = trabajos[0]; return { receta, trabajo: { in: t.in, args: t.args }, cap: t.cap, status }; }
  for (const t of trabajos) t.out = ctx.temp(t.cap);
  const outs = trabajos.map((t) => t.out);
  return { receta: 'cat', trabajo: { args: [outs.length, ...outs], ins: outs }, cap: trabajos.reduce((a, t) => a + t.cap, 0),
    pre: [{ receta, trabajos }], status };
}

// zcat, gunzip -c, gzip -d -c: el inflate de nat.wgsl (propio), en la GPU. Los errores, como gzip de GNU
const erroresGz = (f) => ({ 230: [`\ngzip: ${f}: not in gzip format\n`, 1], 231: [`\ngzip: ${f}: unexpected end of file\n`, 1],
  232: [`\ngzip: ${f}: invalid compressed data--crc error\n`, 1], 233: [`\ngzip: ${f}: invalid compressed data--format violated\n`, 1],
  234: [`\ngzip: ${f}: decompression OK, trailing garbage ignored\n`, 2], 235: [`\ngzip: ${f}: invalid compressed data--length error\n`, 1],
  236: ['gzip: kilotty: it did not finish\n', 1] });
function gunzip(ctx, args, nombre) {
  const { o, op } = opciones(args);
  if (nombre === 'gzip' && !o.d) return gzipC(ctx, o, op);
  soloEstas(o, 'cd', nombre);   // -f (pasar tal cual lo que no es gzip), -t, -l, -k…: en el anfitrión (ord-bytes.js)
  if (nombre !== 'zcat' && !o.c && op.length && !op.every((f) => f === '-')) nativoNo(`${nombre} without -c (it changes the files)`);
  const fs = op.length ? op : ['-'];
  const trabajos = [];
  let status = 0;
  for (const f of fs) {
    const d = f === '-' ? ctx.entrada() : ctx.leer(f);
    if (d === null) { status = 1; continue; }
    if (typeof d === 'object') { ctx.err(`gzip: ${f}: endless input\n`); status = 1; continue; }
    trabajos.push({ in: d, errs: erroresGz(f === '-' ? 'stdin' : f) });
  }
  if (!trabajos.length) return { host: '', status };
  if (trabajos.length === 1) return { receta: 'gunzip', trabajo: trabajos[0], cap: 0, status };
  for (const t of trabajos) t.out = ctx.tubo();
  const outs = trabajos.map((t) => t.out);
  return { receta: 'cat', trabajo: { args: [outs.length, ...outs], ins: outs }, cap: 0, pre: [{ receta: 'gunzip', trabajos }], status, estado: trabajos };
}
// gzip -c: el deflate en paralelo de nat.wgsl (propio), con la cabecera de GNU (nombre y fecha; -n, sin ellos)
function gzipC(ctx, o, op) {
  soloEstas(o, 'cnf', 'gzip');
  if (!o.c && op.length && !op.every((f) => f === '-')) nativoNo('gzip without -c (it changes the files)');
  const fs = op.length ? op : ['-'];
  const trabajos = [];
  let status = 0;
  for (const f of fs) {
    const d = f === '-' ? ctx.entrada() : ctx.leer(f);
    if (d === null) { status = 1; continue; }
    if (typeof d === 'object') { ctx.err(`gzip: ${f}: endless input\n`); status = 1; continue; }
    const nd = f === '-' ? null : ctx.s.fs.get(ctx.s.ruta(f));
    const nombre = o.n || f === '-' ? '' : f.slice(f.lastIndexOf('/') + 1);
    const mtime = o.n ? 0 : Math.floor((nd?.mtime ?? Date.now()) / 1000);
    trabajos.push({ in: d, args: texto(nombre), w3: mtime >>> 0, errs: erroresGz(f === '-' ? 'stdin' : f) });
  }
  if (!trabajos.length) return { host: '', status };
  if (trabajos.length === 1) return { receta: 'gzip', trabajo: trabajos[0], cap: 0, status };
  for (const t of trabajos) t.out = ctx.tubo();
  const outs = trabajos.map((t) => t.out);
  return { receta: 'cat', trabajo: { args: [outs.length, ...outs], ins: outs }, cap: 0, pre: [{ receta: 'gzip', trabajos }], status, estado: trabajos };
}
// Mensajes y código de salida de las órdenes de nat.wgsl (los trabajos con `errs`): el código, 1 si alguno
// falla, si no 2 si alguno avisa
// Lo que dice cada orden de GNU de un fichero que no está o que es una carpeta
const noAbre = (n, f) => `${n}: cannot open '${f}' for reading: No such file or directory\n`, errLeer = (n, f) => `${n}: error reading '${f}': Is a directory\n`;
const NO_ESTA = { _: (n, f) => `${n}: ${f}: No such file or directory\n`, head: noAbre, tail: noAbre,
  sed: (n, f) => `sed: can't read ${f}: No such file or directory\n`, sort: (n, f) => `sort: cannot read: ${f}: No such file or directory\n`,
  tac: (n, f) => `tac: failed to open '${f}' for reading: No such file or directory\n`, rev: (n, f) => `rev: cannot open ${f}: No such file or directory\n` };
const ES_DIR = { _: (n, f) => `${n}: ${f}: Is a directory\n`, head: errLeer, tail: errLeer, uniq: errLeer,
  sed: (n, f) => `sed: read error on ${f}: Is a directory\n`, sort: (n, f) => `sort: read failed: ${f}: Is a directory\n`,
  tac: (n, f) => `tac: ${f}: read error: Is a directory\n` };
const ERR_NAT = (t, st) => t?.errs?.[st];
// Lo que se hace con los errores que da un trabajo de la GPU (t.ea): nada especial, tirarlos o sacarlos con la salida
const EA_NULA = 1, EA_SALIDA = 2;
// el código de una orden de en medio de una tubería: lo que ya sabía el anfitrión, o el de su trabajo
function codigoDe({ u, h, sf }, stDe) {
  let st = h;
  if (u && !st) { const U = Array.isArray(u) ? u : [u]; st = statusNat(U, stDe) ?? Math.min(...U.map(stDe)); }
  if (st && sf) st = sf;
  return st >= 253 ? 1 : ERR_AWK[st] ? 2 : st;
}
function statusNat(ts, stDe) {
  if (!ts.some((t) => t?.errs)) return null;
  let r = 0;
  for (const t of ts) { const st = stDe(t); const x = ERR_NAT(t, st); const v = x ? x[1] : st ? 1 : 0; if (v === 1) r = 1; else if (v && !r) r = v; }
  return r;
}

// ---------------------------------------------------------------- sesiones

// Los ficheros de una sesión: un Map que avisa de cada cambio (verFS sube con cualquier cambio de cualquier
// sesión), para que las columnas de Nativo.columna (ruta → el descriptor de cada sesión) sepan cuándo rehacerse
let verFS = 0;
class FS extends Map {
  set(k, v) { verFS++; return super.set(k, v); }
  delete(k) { verFS++; return super.delete(k); }
  clear() { verFS++; super.clear(); }
}

// Los colores de la terminal: los del prompt de Debian, y los errores en rojo
const VERDE = '\x1b[01;32m', AZUL = '\x1b[01;34m', ROJO = '\x1b[31m', NORMAL = '\x1b[00m';
export const sinColor = (t) => t.replace(/\x1b\[[\d;]*m|[\x0e\x0f\x11-\x13]/g, '');

class Sesion {
  constructor(id) {
    this.id = id;
    this.cwd = HOME;
    this.status = 0;
    this.items = [];
    this.hist = [];
    this.pantalla = [''];
    this.tty = true;
    this.cols = 80; this.filas = 24;   // el tamaño de su pantalla
    this.mal = false;            // algo ha salido por la salida de errores en esta línea (para el muro)
    this.captura = null;
    this.sh = new Shell(this);   // el lenguaje de la shell (bash.js)
    this.gen = null;             // lo que queda por hacer de la línea
    this.respuesta = undefined;  // lo que dio la última tubería, para el intérprete
    this.pendiente = '';         // una línea sin acabar (if sin fi, comillas…): sigue en la siguiente
    this.enlaces = false;        // hay enlaces (ln, ord-ficheros.js): ruta los sigue
    const D = () => ({ t: 'd', mtime: Date.now() });
    this.fs = new FS([['/', D()], ['/home', D()], [HOME, D()], ['/tmp', D()], ['/dev', D()], ['/etc', D()], ['/proc', D()], ['/bin', D()], ['/usr', D()], ['/usr/bin', D()],
      ['/dev/null', { t: 'c', dev: 'null' }], ['/dev/zero', { t: 'c', dev: 'zero' }], ['/dev/urandom', { t: 'c', dev: 'urandom' }]]);
  }
  prompt() {
    if (this.pendiente) return '> ';
    const c = this.cwd === HOME ? '~' : this.cwd.startsWith(HOME + '/') ? '~' + this.cwd.slice(HOME.length) : this.cwd;
    return `${VERDE}user@kilotty-${this.id}${NORMAL}:${AZUL}${c}${NORMAL}$ `;
  }
  // el prompt para la pantalla de la GPU: el byte 1 es el número de la sesión (lo pone el núcleo)
  plantillaPrompt() {
    if (this.pendiente) return '> ';
    const c = this.cwd === HOME ? '~' : this.cwd.startsWith(HOME + '/') ? '~' + this.cwd.slice(HOME.length) : this.cwd;
    return `${VERDE}user@kilotty-\x01${NORMAL}:${AZUL}${c}${NORMAL}$ `;
  }
  escribir(t) {
    if (!t) return;
    if (this.pg) { this.pg.texto(this.id, t); return; }
    const ls = sinColor(t).split('\n');
    this.pantalla[this.pantalla.length - 1] += ls[0];
    for (let k = 1; k < ls.length; k++) this.pantalla.push(ls[k]);
    for (let k = this.pantalla.length - ls.length; k < this.pantalla.length; k++) {
      if (k >= 0 && this.pantalla[k].length > 2000) this.pantalla[k] = this.pantalla[k].slice(0, 2000) + '…';
    }
    if (this.pantalla.length > 2000) this.pantalla.splice(0, this.pantalla.length - 2000);
    this.cambio = true;
  }
  salida(bytes) {
    if (this.captura) { this.captura.out.push(bytes); return; }
    if (this.pg) { this.pg.bytes(this.id, bytes); return; }
    this.escribir(aTexto(bytes));
  }
  error(t) {
    if (!t) return;
    if (this.captura) { this.captura.err += t; return; }
    this.mal = true;
    // en rojo, sin contar el último salto de línea (el color no pasa a la siguiente)
    this.escribir(t.endsWith('\n') ? `${ROJO}${t.slice(0, -1)}${NORMAL}\n` : `${ROJO}${t}${NORMAL}`);
  }
  // lo que va por la salida de errores sin ser un error (set -x, los trabajos de &)
  nota(t) { if (this.captura) this.captura.err += t; else this.escribir(t); }
  lanzar(linea, ya) {
    if (!this.captura) this.escribir(linea + '\n');   // el prompt ya está en la última línea
    if (ya && !this.pendiente) {   // la misma línea en muchas sesiones, ya analizada y directa
      this.hist.push(linea);
      if (!grandes(ya, this) && directaVale(ya, this.sh)) {
        directaAntes(ya, this.sh);
        for (const it of ya) this.items.push(it);
        return;
      }
    }
    if (linea.trim() && !(ya && !this.pendiente)) this.hist.push(linea);
    const src = this.pendiente + linea;
    let ast;
    try {
      ast = cacheAst.get(src);
      if (!ast) { ast = analizarScript(src); if (cacheAst.size > 512) cacheAst.clear(); cacheAst.set(src, ast); }
      this.pendiente = '';
    }
    catch (e) {
      if (e instanceof Incompleto && !this.captura) { this.pendiente = src + '\n'; return; }
      this.pendiente = '';
      this.error(`bash: ${e instanceof Incompleto ? 'syntax error: unexpected end of file' : e.message}\n`);
      this.status = e.status ?? 2;
      return;
    }
    // Solo órdenes (lo más corriente): directas a la GPU, sin el intérprete
    const d = directa(ast), sh = this.sh;
    if (d && !grandes(d, this) && directaVale(d, sh)) {
      directaAntes(d, sh);
      this.items.push(...d);
      return;
    }
    this.gen = correr(sh, ast);
  }
  // como un bash -c nuevo: sin variables ni funciones, en el directorio de casa (para las pruebas)
  reiniciarShell() { const ext = this.sh.externas; this.sh = new Shell(this); this.sh.externas = ext; this.cwd = HOME; }
  // Ctrl+C: lo que quedaba de la línea se deja, y al intérprete se le lanza dentro un Corte (deja su estado y
  // sus ficheros como toca, por eso puede pedir aún alguna tubería)
  cortar() {
    this.vaciar(); this.despues = null; this.respuesta = undefined; this.pendiente = '';
    this.corte = this.gen !== null;
    this.status = 130;
  }
  vaciar() { for (const it of this.items) for (const d of it.temps ?? []) this.m.soltar(d); this.items = []; }
  ocupada() { return this.items.length > 0 || this.gen !== null; }
  // La siguiente tubería que va a la GPU: lo que quedó de una ronda, o lo que pida el intérprete
  siguiente() {
    while (this.items.length) {
      const it = this.items.shift();
      if (it.op === '&&' && this.status !== 0) continue;
      if (it.op === '||' && this.status === 0) continue;
      // lo traducido que la GPU no pudo hacer igual (bucles.js): con el intérprete; lo de después, al acabar
      if (it.lenta) { this.despues = this.items; this.items = []; this.gen = correrTrozo(this.sh, it.lenta); break; }
      return it;
    }
    if (!this.gen) return null;
    let r;
    try {
      if (this.corte) { this.corte = false; r = this.gen.throw(new Corte()); } else r = this.gen.next(this.respuesta);
    } catch (e) {
      if (e instanceof Corte) { this.gen = null; this.despues = null; this.status = 130; return null; }
      console.error(e);
      this.error(`bash: ${e.message}\n`);
      this.status = 1;
      this.gen = null;
      return null;
    }
    this.respuesta = undefined;
    if (r.done) {
      this.gen = null;
      if (this.despues) { this.items = this.despues; this.despues = null; return this.siguiente(); }
      return null;
    }
    const p = r.value;
    if (p.ceder) { this.cede = true; return null; }   // un bucle largo: que la página respire, y sigue
    return { cmds: p.cmds, capturar: !!p.capturar, entrada: p.entrada ?? null, reanudar: true, recogerErr: !!p.recogerErr, errNulo: !!p.errNulo, estados: p.estados };
  }
  ruta(p) {
    if (this.enlaces) return resolverRuta(this.fs, this.cwd, p, true);   // siguiendo los enlaces (ln)
    const abs = p.startsWith('/') ? p : this.cwd + '/' + p;
    const r = [];
    for (const x of abs.split('/')) {
      if (!x || x === '.') continue;
      if (x === '..') r.pop(); else r.push(x);
    }
    return '/' + r.join('/');
  }
  // la ruta sin seguir el último enlace (el enlace mismo: rm, mv, ls de un enlace roto…)
  rutaL(p) { return this.enlaces ? resolverRuta(this.fs, this.cwd, p, false) : this.ruta(p); }
  padre(r) { return r.slice(0, r.lastIndexOf('/')) || '/'; }
  hijos(r) {
    const pre = r === '/' ? '/' : r + '/';
    const out = [];
    for (const [k, x] of this.fs) {
      const nd = x.t === 'h' ? this.fs.get(x.a) ?? x : x;   // un enlace duro es su fichero
      if (k !== r && k.startsWith(pre) && !k.slice(pre.length).includes('/')) out.push({ n: k.slice(pre.length), nd });
    }
    return out.sort((a, b) => (a.n < b.n ? -1 : a.n > b.n ? 1 : 0));
  }
  variable(n) {
    if (n === '?') return String(this.status);
    return { HOME, USER: 'user', PWD: this.cwd, HOSTNAME: `kilotty-${this.id}`, SHELL: '/bin/bash' }[n] ?? '';
  }
  expandir(partes) {
    let txt = '', pat = '', glob = false;
    partes.forEach((p, k) => {
      let v = p.v;
      if (p.t === 'v') { v = this.variable(p.v); txt += v; pat += escGlob(v); return; }
      if (p.t === 'q') { txt += v; pat += escGlob(v); return; }
      if (k === 0 && (v === '~' || v.startsWith('~/'))) v = HOME + v.slice(1);
      txt += v; pat += v;
      if (/[*?[]/.test(v)) glob = true;
    });
    if (!glob) return [txt];
    const i = pat.lastIndexOf('/');
    const dirPat = i >= 0 ? pat.slice(0, i) : '';
    const namePat = i >= 0 ? pat.slice(i + 1) : pat;
    if (/(^|[^\\])[*?[]/.test(dirPat)) return [txt];
    const dir = dirPat.replace(/\\(.)/g, '$1');
    const r = this.ruta(i >= 0 ? (dir || '/') : '.');
    const re = globRe(namePat);
    const hits = this.hijos(r).filter((x) => re.test(x.n) && (x.n[0] !== '.' || namePat[0] === '.'))
      .map((x) => (i >= 0 ? dir + '/' : '') + x.n);
    return hits.length ? hits : [txt];
  }
}

// ¿Puede la tubería cambiar los ficheros? (redirecciones de salida, cp, mv, rm, sed -i…)
const NO_MUTAN = new Set(['nativo-leer', 'cat', 'tac', 'rev', 'nl', 'fold', 'paste', 'column', 'wc', 'grep', 'egrep', 'fgrep', 'gawk', 'sort', 'uniq', 'cut', 'tr', 'head', 'tail', 'md5sum', 'sha256sum', 'seq', 'awk', 'echo', 'printf',
  'sha1sum', 'sha224sum', 'sha384sum', 'sha512sum', 'cksum', 'base64', 'zcat', 'gunzip', 'gzip',
  'true', 'false', 'pwd', 'ls', 'whoami', 'hostname', 'uname', 'date', 'help', 'man', 'history', 'clear', 'sleep']);
// Las órdenes cuyo plan se puede copiar de una sesión a otra (no miran más que sus ficheros y argumentos)
const REPLICABLES = new Set(['nativo-leer', 'cat', 'tac', 'rev', 'nl', 'fold', 'paste', 'column', 'wc', 'grep', 'egrep', 'fgrep', 'gawk', 'sort', 'uniq', 'cut', 'tr', 'head', 'tail', 'md5sum', 'sha256sum', 'seq', 'sed', 'awk',
  'sha1sum', 'sha224sum', 'sha384sum', 'sha512sum', 'cksum', 'base64', 'zcat', 'gunzip', 'gzip', 'echo', 'printf', 'true', 'false']);
const cacheClave = new WeakMap();
function claveRep(it) {
  if (it.entrada || it.temps) return null;
  let k = cacheClave.get(it);
  if (k !== undefined) return k;
  k = (it.capturar ? 'c' : '-') + (it.reanudar ? 'r' : '-');
  for (const c of it.cmds) {
    if (!c.argv || c.interno || !REPLICABLES.has(c.argv[0]) || (c.argv[0] === 'grep' && c.argv.some((a) => /^-[^-]*[rR]/.test(a))) || (c.redir ?? []).some((r) => r.dest === undefined && r.op !== '2>&1')) { k = null; break; }
    k += (c.nat ? '\u0003' : '\u0001') + c.argv.join('\u0000') + '\u0002' + (c.redir ?? []).map((r) => r.op + '\u0000' + (r.dest ?? '')).join('\u0000');
  }
  if (k !== null && muta(it)) k = null;
  cacheClave.set(it, k);
  return k;
}
// sed solo escribe ficheros con -i o con w/W (en la duda, cualquier w: entonces se planea sesión a sesión)
const sedNoMuta = (argv) => argv.slice(1).every((a) => !/^-[^-]*i|^--in-place/.test(a) && !/[wW]/.test(a));
const muta = (it) => it.cmds.some((c) => !c.argv || !(NO_MUTAN.has(c.argv[0]) || (c.argv[0] === 'sed' && sedNoMuta(c.argv)))
  || c.redir?.some((r) => r.op !== '<' && r.op !== '2>&1'));

// Memoria de trabajo que usa cada orden, en palabras por byte de la entrada (a ojo, con líneas de ~5 bytes)
const W5_FLUJO = new Set(['awk', 'grep-x', 'grep-o', 'wc']);
const W4_FLUJO = new Set(['awk']);   // awk con NR == FNR: el primer fichero
const ARGS_FLUJOS = new Set(['cat', 'paste']);   // args: [n, n flujos, …] (se cambian al copiar el plan)   // job 5 es un flujo (se cambia al copiar el plan)
const NO_CRECEN = new Set(['cat', 'head-n', 'head-c', 'grep', 'sort', 'uniq', 'cut', 'tr-map', 'tr-chunk', 'tac', 'rev']);
// lo que puede crecer la salida (por cada byte de la entrada), para la memoria de las tuberías
const CRECE = { sed: 2, 'grep-n': 2, 'grep-x': 4, fold: 2, paste: 2, column: 4, 'grep-o': 2, 'cat-n': 2, nl: 2, 'awk-seq': 2 };   // nunca escriben más de lo que leen
const TRABAJO = { 'grep-x': 3, fold: 2, paste: 3, column: 3, tac: 0.8, 'cat-n': 1.6, rev: 0.5, nl: 2.4, 'grep-o': (t) => (t.args?.[1] & 65536 ? 5 : t.args?.[1] & 16384 ? 1 : 2.5), 'awk-seq': (t) => t.peso ?? 12, sort: 2, uniq: 1, 'uniq-c': 1.6, grep: 0.8, 'grep-n': 1.6, 'grep-c': 0.5, cut: (t) => 0.7 + 0.4 * (2 * t.args[3] + 1), 'head-n': 0.5, 'tr-chunk': 0.3, sed: 3, awk: 12 };   // awk: varios segmentos por línea y los números que escribe
// Errores de awk en la GPU (en el estado del trabajo)
const ERR_AWK = { 244: 'awk: the table is full\n', 245: 'awk: a number too large or too small to add up in a table\n', 246: 'awk: trying to access out of range field -1\n', 247: 'awk: too many steps on one line (an endless loop?)\n',
  248: 'awk: cmd. line:1: fatal: division by zero attempted\n', 243: 'awk: the GPU cannot keep variables from line to line with more than 65536 lines from a pipe (save them to a file first)\n', 249: 'awk: the GPU version cannot do this yet\n' };

// ---------------------------------------------------------------- el conjunto

// ¿Lo hace el anfitrión (utiles.js)? Las que solo tiene él, y las de la GPU con opciones que esta aún
// no sabe: se prueba a planearlas sin datos y, si dicen «todavía no», van al anfitrión
const cacheAnf = new Map();
const mFalso = new Proxy({}, { get: (_, p) => (p === 'dsc' ? new Uint32Array(64) : () => 0) });
// awk con variables que pasan de una línea a otra: en la GPU un hilo por sesión recorre todas las líneas (~0,7 ms
// por KB; el anfitrión, ~0,03, pero sesión a sesión). Con ficheros de más de SEQ_MAX va el anfitrión, salvo que
// haya muchas sesiones a la vez (SEQ_SES) y el programa sea llano (awk.js): entonces, la GPU hasta SEQ_GPU
const SEQ_MAX = 64 << 10, SEQ_GPU = 4 << 20, SEQ_SES = 32;
// zcat/gunzip: la GPU descomprime cada fichero en un solo hilo, en pasadas cortas (n_gunzip, 1024 como mucho).
// Con más de esto comprimido, el anfitrión (comprimir.js), sesión a sesión. Por una tubería, cuenta lo que
// leen las órdenes de antes en la misma tubería (antes: sus palabras; gzip -c t | gunzip → el tamaño de t).
const GZ_GPU_MAX = 1 << 20;
// s: la sesión, para lo que depende de sus datos (sin ella, solo lo que depende de la orden)
export function anfitrion(argv, s, antes = []) {
  const r = infoAnf(argv);
  if (r === true || r === false) return r;
  if (!s) return false;
  let total = 0;
  const tam = (f) => { const x = s.fs.get(s.ruta(f)); return x?.t === 'f' && x.d ? s.m.len(x.d) : 0; };
  for (const f of r.ficheros) total += tam(f);
  if (r.tubo) for (const f of antes) if (typeof f === 'string' && !f.startsWith('-')) total += tam(f);
  return total > (r.max ?? (r.llano && s.m.corren >= SEQ_SES ? SEQ_GPU : SEQ_MAX));
}
// false (GPU), true (anfitrión) o, si depende del tamaño de los ficheros, {ficheros}
function infoAnf(argv) {
  const n = argv[0];
  if (!Object.hasOwn(UTILES, n)) return false;
  if (SOLO_ANFITRION.has(n) || !Object.hasOwn(ORDENES, n)) return true;
  const k = argv.join('\0');
  let r = cacheAnf.get(k);
  if (r === undefined) {
    r = false;
    const ficheros = [];
    const ctx = { s: null, m: mFalso, L: null, tty: false, stdinArchivo: false, err() {}, entrada: () => 1, leer: (f) => { ficheros.push(f); return 1; }, temp: () => 2,
      tubo: () => 3, fichero: () => 4, viejo() {} };
    try {
      const x = ORDENES[n](ctx, argv.slice(1));
      if (x?.receta === 'awk-seq') r = { ficheros, llano: x.trabajo.llano };
      else if (x?.receta === 'gunzip' || x?.pre?.some((p) => p.receta === 'gunzip')) r = { ficheros, max: GZ_GPU_MAX, tubo: !ficheros.length || argv.slice(1).includes('-') };
    }
    catch (e) { r = e instanceof ErrorOrden && /not supported yet/.test(e.message); }
    if (cacheAnf.size > 4096) cacheAnf.clear();
    cacheAnf.set(k, r);
  }
  return r;
}
// ¿Alguna orden de estas tuberías la hace el anfitrión en esta sesión, por el tamaño de sus ficheros?
function grandes(items, s) {
  // con varias tuberías, las de después pueden leer lo que escriben las de antes (gzip -c t > z; gunzip < z):
  // su tamaño solo se sabe al llegar, así que va el intérprete, que lo mira tubería a tubería
  if (items.length > 1 && items.some((it) => it.cmds.some((c) => c.argv && typeof (c.anf ??= infoAnf(c.argv)) === 'object'))) return true;
  for (const it of items) {
    const antes = [];   // lo que leen las órdenes de antes en la tubería (para gunzip por tubería)
    for (const c of it.cmds) {
      for (const x of c.redir ?? []) if (x.op === '<' && typeof (x.dest ?? x.w) === 'string') antes.push(x.dest ?? x.w);
      if (!c.argv) continue;
      if (c.anf === undefined) c.anf = infoAnf(c.argv);
      if (typeof c.anf === 'object' && anfitrion(c.argv, s, antes)) return true;
      antes.push(...c.argv.slice(1));
    }
  }
  return false;
}
ponerAnfitrion(anfitrion);

// un número pequeño para cada tipo de nodo y dispositivo (las columnas guardan números, no textos); 0: nada
const codigos = new Map();
const codigo = (v) => { if (v === undefined || v === null) return 0; let c = codigos.get(v); if (c === undefined) { c = codigos.size + 1; codigos.set(v, c); } return c; };

// ---------------------------------------------------------------- bloques: la misma tubería en muchas sesiones
// La plantilla (el plan de la primera sesión) y, de cada sesión, solo sus descriptores: una columna por
// cada descriptor del plan (sus ficheros y sus flujos nuevos). Se prepara, se agrupa, se recoge y se
// suelta con bucles sobre esas columnas, sin un plan por sesión.
class Bloque {
  static crear(T, m, nat) {
    const P0 = T.P;
    const cols = new Map();   // descriptor de la plantilla → columna
    const mira = [];
    for (const [ruta, n0] of T.mira) {
      let c = -1;
      if (n0?.t === 'f' && n0.d) { if (!cols.has(n0.d)) cols.set(n0.d, cols.size); c = cols.get(n0.d); }
      // lo que cada sesión tiene en esa ruta, de la columna (sin buscar en su Map): tipo, dispositivo, descriptor
      mira.push({ ruta, n0, c, c0: c >= 0 ? m.cap(n0.d) : 0, col: nat.columna(ruta), t0: n0 ? codigo(n0.t ?? '') : 0, dev0: n0 ? codigo(n0.dev) : 0 });
    }
    const temps = [];
    for (const d0 of P0.temps) {
      if (cols.has(d0)) return null;
      cols.set(d0, cols.size);
      temps.push({ c: cols.get(d0), tubo: m.enTubo(d0), cap0: m.dsc[d0 * 4 + 2], len0: m.dsc[d0 * 4 + 1] });
    }
    const col = (d) => (d !== undefined && d !== null && cols.has(d) ? cols.get(d) : -1);
    const tr = [], dueno = new Map();   // columna de un tubo → el trabajo que lo escribe
    P0.etapas.forEach((et, e) => et.trabajos.forEach((t0) => {
      const x = { e, receta: et.receta, t0, cin: col(t0.in), cout: col(t0.out), cins: t0.ins ? t0.ins.map(col) : null,
        cw5: W5_FLUJO.has(et.receta) && t0.w5 !== undefined ? col(t0.w5) : -1, cw4: W4_FLUJO.has(et.receta) && t0.w4 !== undefined ? col(t0.w4) : -1, catArgs: ARGS_FLUJOS.has(et.receta) && !!t0.args };
      if (x.catArgs) x.cargs = [...t0.args.slice(1)].map((v, i) => (i < t0.args[0] ? col(v) : -1));
      if (x.cout >= 0) dueno.set(x.cout, tr.length);
      tr.push(x);
    }));
    for (const x of tr) {
      x.k = x.receta === 'awk' ? (x.t0.tablas ? 1 : 2) : CRECE[x.receta] ?? 1;
      x.prod = x.cin >= 0 && temps.some((t) => t.c === x.cin && t.tubo) ? dueno.get(x.cin) ?? -1 : -1;
      x.prods = x.cins ? x.cins.map((c) => (c >= 0 && temps.some((t) => t.c === c && t.tubo) ? dueno.get(c) ?? -1 : -1)) : null;
    }
    // seguro: lo que entra nunca crece (como en ronda)
    const tubosCol = new Set(temps.filter((t) => t.tubo).map((t) => t.c));
    const segCol = new Map();
    for (const x of tr) {
      const segD = (c) => c < 0 || !tubosCol.has(c) || segCol.get(c) === true;
      x.seg = x.cins ? x.cins.every(segD) : segD(x.cin);
      if (x.cout >= 0 && tubosCol.has(x.cout)) segCol.set(x.cout, x.seg && NO_CRECEN.has(x.receta));
    }
    const B = new Bloque();
    Object.assign(B, { T, P0, nc: cols.size, mira, temps, tr, term: col(P0.term), ultimo: (Array.isArray(P0.ultimo) ? P0.ultimo : P0.ultimo ? [P0.ultimo] : []).map((u) => tr.findIndex((x) => x.t0 === u)),
      escr: T.escr.map((e) => ({ c: col(e.d), bytes: e.bytes })), ses: [], items: [], n: 0, cap: 0, D: null, trozos: [], sitio: 0, libre: 0 });
    return B;
  }

  // Una sesión más: sus ficheros y sus flujos nuevos. false si no encaja (entonces, como antes)
  poner(s, it, m, L) {
    if (s.cwd !== this.T.cwd || (s.tty && !s.captura) !== this.T.tty) return false;
    if (this.n === this.cap) {
      this.cap = Math.max(64, this.cap * 2);
      const D = new Uint32Array(this.cap * this.nc);
      if (this.D) D.set(this.D);
      this.D = D;
    }
    const o = this.n * this.nc, D = this.D;
    D.fill(0, o, o + this.nc);
    let r = 1;
    const id = s.id;
    for (const x of this.mira) {
      const col = x.col, tk = col.t[id];   // como s.fs.get(x.ruta), de la columna
      if (!x.t0 || !tk) { if (x.t0 !== tk) return false; continue; }
      if (x.t0 !== tk || x.dev0 !== col.dev[id]) return false;
      const dk = col.d[id];
      if (x.c < 0) { if (x.n0.t === 'f' && dk) return false; continue; }
      if (!dk) return false;
      if (D[o + x.c] && D[o + x.c] !== dk) return false;
      D[o + x.c] = dk;
      const ck = m.cap(dk);
      if (ck > x.c0) { if (!x.c0) return false; r = Math.max(r, ck / x.c0); }
    }
    // los flujos nuevos: su sitio, de trozos grandes del bloque (se sueltan todos al acabar la ronda)
    for (let k = 0; k < this.temps.length; k++) {
      const t = this.temps[k];
      let d;
      if (t.tubo) d = m.tubo();
      else {
        const n = t.cap0 ? (Math.ceil(t.cap0 * r) + 15) & ~15 : 0;
        let off = 0;
        if (n) {
          if (this.libre < n) {
            const tam = Math.min(Math.max(n * 256, 1 << 20), Math.max(n, 64 << 20));
            const h = m.monton.pedir(tam);
            if (h < 0) d = null;
            else { this.trozos.push(h); this.sitio = h; this.libre = tam; }
          }
          if (this.libre >= n) { off = this.sitio; this.sitio += n; this.libre -= n; }
        }
        d = n && !off ? null : m.flujoEn(off, t.len0, n);
      }
      if (d === null) { for (let j = 0; j < k; j++) this.soltar(m, D[o + this.temps[j].c], this.temps[j]); return false; }
      D[o + t.c] = d;
    }
    for (const e of this.escr) L.escribir(D[o + e.c], e.bytes);
    this.ses.push(s); this.items.push(it);
    this.n++;
    return true;
  }

  soltar(m, d, t) { if (t.tubo) m.soltarTubo(d); else m.soltarD(d); }
  soltarTodo(m) { for (const h of this.trozos) m.monton.soltar(h); this.trozos = []; }

  // El descriptor de la fila r para un descriptor de la plantilla (columna c; si no tiene, el de la plantilla)
  d(r, c, fijo) { return c >= 0 ? this.D[r * this.nc + c] : fijo; }

  // Lo que entra en cada trabajo (como t.estim) y la cota de sort, fila a fila
  estimar(m) {
    const n = this.n;
    this.E = this.tr.map(() => new Float64Array(n));
    this.tr.forEach((x, j) => {
      const E = this.E[j];
      const est = (c, fijo, prod, r) => {
        if (prod >= 0) return Math.ceil(this.E[prod][r] * this.tr[prod].k) + 4096;
        const d = this.d(r, c, fijo);
        if (!d || d === NONE32) return 0;
        if (m.enTubo(d)) return 256 * 1024;
        return Math.max(m.len(d), m.cap(d));
      };
      for (let r = 0; r < n; r++) {
        if (x.cins) { let e = 0; for (let i = 0; i < x.cins.length; i++) e += est(x.cins[i], x.t0.ins[i], x.prods[i], r); E[r] = e; }
        else E[r] = est(x.cin, x.t0.in, x.prod, r);
      }
    });
  }

  // Las filas r0..r1 del trabajo j, para un grupo (con un trabajo que las representa, para la receta)
  tramo(j, r0, r1, m) {
    const x = this.tr[j];
    const rep = { ...x.t0 };
    let maxE = 0, rMax = r0, capMax = -1;
    for (let r = r0; r < r1; r++) {
      if (this.E[j][r] > maxE) maxE = this.E[j][r];
      if (x.cin >= 0) { const c = m.cap(this.D[r * this.nc + x.cin]); if (c > capMax) { capMax = c; rMax = r; } }
    }
    rep.estim = maxE;
    if (x.receta === 'sort' && x.seg && x.prod >= 0) rep.cota = maxE;
    if (x.cin >= 0) rep.in = this.D[rMax * this.nc + x.cin];
    return { B: this, j, r0, r1, rep };
  }
}
const NONE32 = 0xffffffff;

// Un fichero que se reescribe (>, >>, cp encima…) es el mismo fichero: conserva su modo, dueño e inodo
const heredar = (viejo, nuevo) => {
  if (viejo?.t === 'f') for (const k of ['x', 'modo', 'uid', 'gid', 'ino']) if (viejo[k] !== undefined) nuevo[k] = viejo[k];
  return nuevo;
};
// Los errores de una sesión al acabar su tubería: los que van con la salida (sal: 2>&1 en la última orden) y los demás.
// recogerErr: los demás vuelven al intérprete (r.err: 2> f o 2>&1 de un bucle, una función…); errNulo: se tiran
const repartirErr = (s, it, cap, sal, err) => {
  if (sal) { if (cap) cap.push(aBytes(sal)); else s.salida(aBytes(sal)); }
  if (!err || it.errNulo) return '';
  if (it.recogerErr) return err;
  s.error(err);
  return '';
};

// Los estados del muro: sin usar, en marcha, bien, estado 1 sin ningún mensaje (un grep que no encuentra), con error, cortada
export const EST = { nada: 0, enMarcha: 1, bien: 2, no: 3, error: 4, cortada: 5 };

export class Nativo {
  // pantalla: 'gpu' → la pantalla de cada sesión vive en la GPU (pantalla.js) y no se leen las salidas
  static async crear({ n = 64, memBytes, montonFrac, tuboFrac, esperar, pantalla, filas, cols, vis } = {}) {
    const m = await Motor.crear({ memBytes, montonFrac, tuboFrac, esperar });
    const N = new Nativo();
    N.m = m;
    N.sesiones = Array.from({ length: n }, (_, i) => new Sesion(i));
    m.nses = n;
    N.P = pantalla === 'gpu' ? await PantallaGPU.crear(m, n, { filas, cols, vis }) : null;
    if (N.P) for (const s of N.sesiones) { s.pg = N.P; s.cols = N.P.cols; s.filas = N.P.vis; }
    N.estados = new Uint32Array(n); N.verEstados = 0;   // cómo le fue a cada sesión en su última línea (EST), para el muro
    const externas = new Set([...Object.keys(ORDENES), ...Object.keys(UTILES)]);
    for (const s of N.sesiones) { s.m = m; s.nat = N; s.sh.externas = externas; }
    N.cola = Promise.resolve();
    N.ultima = null;
    N.vista = VISTA;
    N.columnas = new Map();   // de cada salida, lo que se lee para la pantalla de JavaScript (las pruebas de pantalla.js leen todo)
    return N;
  }

  // Lo que hay en una ruta en cada sesión, en columnas (tipo, dispositivo, descriptor): se hace una vez y vale
  // mientras no cambie ningún fichero de ninguna sesión (verFS)
  columna(ruta) {
    let c = this.columnas.get(ruta);
    if (c && c.ver === verFS) return c;
    const n = this.sesiones.length;
    if (!c) { c = { t: new Uint16Array(n), dev: new Uint16Array(n), d: new Uint32Array(n), ver: -1 }; this.columnas.set(ruta, c); }
    if (this.columnas.size > 256) { for (const k of this.columnas.keys()) { if (k !== ruta) { this.columnas.delete(k); break; } } }
    for (const s of this.sesiones) {
      const nd = s.fs.get(ruta), i = s.id;
      if (nd) { c.t[i] = codigo(nd.t ?? ''); c.dev[i] = codigo(nd.dev); c.d[i] = nd.d ?? 0; } else { c.t[i] = 0; c.dev[i] = 0; c.d[i] = 0; }
    }
    c.ver = verFS;
    return c;
  }

  // Otro tamaño de pantalla para todas, en cuanto acabe lo que haya en marcha
  tamano(cols, vis) {
    const p = this.cola.then(async () => {
      if (!this.P || (cols === this.P.cols && vis === this.P.vis)) return;
      const bien = await this.P.cambiar(cols, vis);
      for (const s of this.sesiones) { s.cols = cols; s.filas = vis; if (!bien) this.P.prompt(s.id, s.plantillaPrompt()); }
      this.P.volcar();
    });
    this.cola = p.catch(() => {});
    return p;
  }
  estadoDe(s) { return s.mal || s.status > 1 ? EST.error : s.status ? EST.no : EST.bien; }
  // las que han acabado ya y las que siguen (en una línea larga, el muro lo va contando)
  mirarEstados(ss) {
    const E = this.estados, C = this.comun;
    for (const s of ss) E[s.id] = s.ocupada() ? EST.enMarcha : this.estadoDe(s);
    if (C) for (let i = C.i; i < C.ses.length; i++) E[C.ses[i].id] = EST.enMarcha;
    this.verEstados++;
  }

  // Pone un fichero en cada sesión (bytesDe(id) → Uint8Array), sin pasar por ninguna orden
  async subir(ruta, bytesDe, { sesiones } = {}) {
    await this.cola;
    const m = this.m;
    for (const ses of sesiones ?? this.sesiones) {
      const r = ses.ruta(ruta);
      const viejo = ses.fs.get(r);
      if (viejo?.t === 'f') m.soltar(viejo.d);
      const d = this.contenido(bytesDe(ses.id));
      if (d === null) throw new Error('no memory left on the GPU');
      ses.fs.set(r, { t: 'f', d, mtime: Date.now() });
    }
    await m.device.queue.onSubmittedWorkDone();
  }
  // un descriptor con esos bytes ya escritos, o null si no caben
  contenido(b) {
    const m = this.m, d = m.flujo(b.length);
    if (d === null) return null;
    m.dsc[d * 4 + 1] = b.length;
    const pad = new Uint8Array(Math.ceil(b.length / 4) * 4); pad.set(b);
    if (b.length) m.device.queue.writeBuffer(m.mem, m.dsc[d * 4], pad);
    return d;
  }
  // /etc/os-release, /proc/cpuinfo…: la primera vez que una línea nombra esas carpetas o la raíz (ficherosSistema,
  // ord-sistema.js). No se guardan (sis, guardar.js). Si no caben, no están
  ponerSistema(linea, sesiones) {
    if (typeof linea !== 'string') return;
    linea = linea.replace(/#![^\n]*/g, '');   // el #!/bin/bash de un guion no cuenta
    const raiz = /\s\/(\s|$)/.test(linea);
    // los programas de /bin y /usr/bin: si se nombran o se recorre todo desde la raíz
    if (/\/bin\b|\busr\b/.test(linea) || (raiz && /\b(find|du)\b|\bls\s+-\w*R|\bgrep\s+-\w*r/i.test(linea))) this.ponerProgramas(sesiones);
    if (!raiz && !/\b(etc|proc)\b/.test(linea)) return;
    for (const s of sesiones) {
      if (s.conSistema) continue;
      s.conSistema = true;
      for (const [r, t] of ficherosSistema(s)) {
        if (s.fs.has(r)) continue;
        const d = this.contenido(enc.encode(t));
        if (d === null) return;
        s.fs.set(r, { t: 'f', d, mtime: Date.now(), uid: 0, gid: 0, modo: 0o644, sis: true });
      }
    }
  }

  // Lo que hay en /bin y /usr/bin: vacíos (los programas son la página) y los mismos nodos para todas, que nadie los cambia
  ponerProgramas(sesiones) {
    if (!this.programas) {
      const no = new Set(['exit', 'help', 'history', 'jobs', 'wait', 'logout']);
      const ns = [...new Set([...this.sesiones[0].sh.externas, ...PROGRAMAS_SHELL])].filter((n) => !no.has(n) && !n.startsWith('nativo-')).sort();
      this.programas = ns.flatMap((n) => ['/bin/', '/usr/bin/'].map((c) => [c + n, { t: 'f', d: 0, x: true, modo: 0o755, uid: 0, gid: 0, mtime: Date.now(), sis: true }]));
    }
    for (const s of sesiones) {
      if (s.conProgramas) continue;
      s.conProgramas = true;
      for (const [r, nd] of this.programas) s.fs.set(r, nd);
    }
  }

  // Ejecuta una línea (o una función id → línea) en las sesiones dadas (todas por defecto)
  ejecutar(linea, { sesiones } = {}) {
    const p = this.cola.then(() => { this.ponerSistema(linea, sesiones ?? this.sesiones); return this.ejecutarYa(linea, sesiones ?? this.sesiones); });
    this.cola = p.catch(() => {});
    return p;
  }
  async ejecutarYa(linea, ss) {
    const t0 = performance.now(), g0 = this.m.gpuMs, e0 = this.m.esperaMs;   // desde que llega la línea (lanzarla en cada sesión cuenta)
    // la misma línea en todas: se analiza una vez (si son solo órdenes, cada sesión coge las tuberías)
    let ya = null;
    for (const s of ss) s.mal = false;
    if (typeof linea === 'string' && linea.trim()) {
      try {
        let ast = cacheAst.get(linea);
        if (!ast) { ast = analizarScript(linea); if (cacheAst.size > 512) cacheAst.clear(); cacheAst.set(linea, ast); }
        ya = directa(ast) || null;
      } catch { ya = null; }
    }
    if (typeof linea === 'function') for (const s of ss) s.lanzar(linea(s.id), null);
    else this.lanzarTodas(linea, ya, ss);
    const PR = this.prof, mk = PR ? (k, t) => { PR[k] = (PR[k] ?? 0) + performance.now() - t; } : () => {};
    mk('x_lanzar', t0);
    let rondas = 0, tPausa = performance.now();
    this.enMarcha = ss; this.m.corren = ss.length; this.corte = false; this.cortada = false; this.purgar = false;
    turno.hasta = tPausa + 100;
    for (;;) {
      if (this.corte) this.cortarYa();
      else if (this.purgar) for (const s of ss) s.vaciar();   // cortada a mitad de una ronda: lo que esa ronda dejó para otra
      this.purgar = false;
      const sueltas = this.sesiones.some((s) => s.ocupada());
      if (!sueltas && !this.comun) break;
      await this.ronda(!sueltas);
      rondas++;
      if (performance.now() - tPausa > 100) { if (this.P) this.mirarEstados(ss); await new Promise((r) => setTimeout(r, 0)); tPausa = performance.now(); turno.hasta = tPausa + 100; }   // que la página respire
    }
    this.enMarcha = null; this.corte = false; turno.hasta = Infinity;
    if (this.P && linea.trim?.() !== '') {
      const E = this.estados;
      for (const s of ss) E[s.id] = this.cortada ? EST.cortada : this.estadoDe(s);
      this.verEstados++;
    }
    if (this.cortada) for (const s of ss) { s.status = 130; if (!s.captura) s.escribir('^C\n'); }
    if (this.P) {
      // el prompt de cada una, con su número (lo pone la GPU); y se espera a que la pantalla esté escrita
      const P = this.P, pl = new Map(), t1 = performance.now();
      let cwd0 = null, o0 = null;   // casi siempre el mismo directorio: sin buscarlo
      for (const s of ss) {
        if (s.captura) continue;
        let o;
        if (!s.pendiente && s.cwd === cwd0) o = o0;
        else {
          const k = s.pendiente ? '' : s.cwd;
          o = pl.get(k);
          if (o === undefined) { o = P._txt(s.plantillaPrompt()); pl.set(k, o); }
          if (!s.pendiente) { cwd0 = s.cwd; o0 = o; }
        }
        P._ent(s.id, 2, o[0], o[1]);
      }
      mk('x_prompt', t1);
      const t2 = performance.now();
      this.P.volcar();
      mk('x_volcar', t2);
      const t3 = performance.now();
      await this.P.esperar();
      mk('x_esperar', t3);
    } else for (const s of ss) if (!s.captura) s.escribir(s.prompt());
    this.ultima = { ms: performance.now() - t0, gpuMs: this.m.gpuMs - g0, esperaMs: this.m.esperaMs - e0, rondas, sesiones: ss.length, cortada: this.cortada };
    return this.ultima;
  }

  // Ctrl+C: corta la línea en marcha en todas sus sesiones. Lo que ya está en la GPU acaba (un envío no se
  // puede parar), y no sale nada más. false si no había nada en marcha
  cortar() { if (!this.enMarcha) return false; this.corte = true; return true; }
  cortarYa() { this.corte = false; this.cortada = true; this.comun = null; for (const s of this.enMarcha) s.cortar(); }
  // un bucle largo del intérprete ha cedido: lo escrito, a la pantalla; y la página atiende lo suyo
  async respirar() {
    if (this.P && this.enMarcha) this.mirarEstados(this.enMarcha);
    if (this.P?.ne) { this.P.volcar(); await this.P.esperar(); }   // sin adelantarse a la GPU
    await ceder();
    if (this.corte) { this.cortarYa(); this.purgar = true; }
    turno.hasta = performance.now() + 100;
  }

  // La misma línea en muchas sesiones. Lo corriente (solo órdenes, ya analizadas; nada que dependa del tamaño
  // de los ficheros; sin set -e/-x, alias ni funciones): sin pasar por lanzar, y el eco apuntado una vez
  lanzarTodas(linea, ya, ss) {
    const P = this.P;
    let rapido = !!ya;
    if (rapido) for (const it of ya) for (const c of it.cmds) if (c.argv && typeof (c.anf ??= infoAnf(c.argv)) === 'object') rapido = false;
    if (!rapido) { for (const s of ss) s.lanzar(linea, ya); return; }
    const eco = linea + '\n', oEco = P ? P._txt(eco) : null, asigs = ya.asigs?.size > 0;
    const uno = ya.length === 1 ? ya[0] : null;
    // una sola tubería: va como una cosa con su lista de sesiones (this.comun), no a la cola de cada una
    const comun = uno && !this.comun ? [] : null;
    for (const s of ss) {
      const sh = s.sh;
      if (s.pendiente || !directaVale(ya, sh)) { s.lanzar(linea, ya); continue; }
      if (asigs) directaAntes(ya, sh);
      if (!s.captura) { if (s.pg) P._ent(s.id, 1, oEco[0], oEco[1]); else s.escribir(eco); }
      s.hist.push(linea);
      if (comun) comun.push(s); else if (uno) s.items.push(uno); else for (const it of ya) s.items.push(it);
    }
    if (comun?.length) this.comun = { it: uno, ses: comun, i: 0 };
  }

  // sinSueltas: ninguna sesión tiene nada en su cola (solo this.comun): no hace falta mirarlas una a una
  async ronda(sinSueltas = false) {
    const m = this.m, L = m.lote();
    const planes = [];
    const PR = this.prof, mk = PR ? (k) => { const t = performance.now(); PR[k] = (PR[k] ?? 0) + t - PR._t; PR._t = t; } : () => {};
    if (PR) PR._t = performance.now();
    // Si en la ronda anterior no cupo todo, esta lleva menos sesiones (las demás esperan a la siguiente)
    const tope = this.tope ?? Infinity;
    const plantillas = new Map(), bloques = [];
    let nPlan = 0;
    // La misma tubería en muchas sesiones: se prepara para la primera y las demás la copian, cada una con
    // sus ficheros (plantillas). Si una sesión no encaja (otros ficheros, otro directorio…), la suya aparte.
    const una = (s, it, k) => {
      let p = null;
      if (k !== null && !it.estados) {   // con el código de cada orden (pipefail, PIPESTATUS), una a una
        const T = plantillas.get(k);
        if (T === undefined) { p = this.planearGrabando(s, it, L, plantillas, k); }
        else if (T) {
          if (T.bloque === undefined) { T.bloque = Bloque.crear(T, m, this); if (T.bloque) bloques.push(T.bloque); }
          if (T.bloque && T.bloque.poner(s, it, m, L)) { nPlan++; return; }
          p = this.copiarPlan(T, s, L);
        }
      }
      if (!p) {
        // la foto de los ficheros (por si hay que repetir la ronda): solo si la orden puede cambiarlos
        const foto = muta(it) ? { fs: new FS(s.fs), cwd: s.cwd } : null;
        p = this.planear(s, it, L);
        p.foto = foto;
      }
      p.item = it;
      planes.push(p);
      nPlan++;
    };
    // la línea común (lanzarTodas): su clave una vez, para todas sus sesiones
    const C = this.comun;
    if (C) {
      const k = claveRep(C.it);
      while (C.i < C.ses.length && nPlan < tope) una(C.ses[C.i++], C.it, k);
      if (C.i >= C.ses.length) this.comun = null;
    }
    if (!sinSueltas) for (const s of this.sesiones) {
      if (nPlan >= tope) break;
      let it = s.siguiente();
      while (s.cede) { s.cede = false; await this.respirar(); it = s.siguiente(); }
      if (!it) continue;
      una(s, it, claveRep(it));
    }
    for (const B of bloques) B.G = B.tr.map(() => new Int32Array(B.n));
    mk('a_planes');
    // Cuánto puede ocupar cada tubería: lo que entra en la orden que la escribe (por si crece: ×2 en awk,
    // sed, uniq -c y grep -n). Si no cabe, la GPU lo dice (255) y esas sesiones repiten en otra ronda.
    // Y si es seguro que no pasa de ahí (órdenes que nunca escriben más de lo que leen): entonces el sort
    // de esa tubería ordena para ese tamaño y no para 16 M líneas
    const estTubo = new Map(), seguro = new Set();
    const estD = (d) => (!d || d === 0xffffffff ? 0 : m.enTubo(d) ? estTubo.get(d) ?? 256 * 1024 : Math.max(m.len(d), m.cap(d)));
    const segD = (d) => !d || d === 0xffffffff || !m.enTubo(d) || seguro.has(d);
    // awk con tablas y uniq -c suelen encoger (una línea por clave): como lo que entra, aunque pueda ser más
    for (const p of planes) for (const et of p.etapas) for (const t of et.trabajos) {
      const e = t.ins ? t.ins.reduce((a, d) => a + estD(d), 0) : estD(t.in);
      t.estim = e;
      const k = et.receta === 'awk' ? (t.tablas ? 1 : 2) : CRECE[et.receta] ?? 1;
      const seg = t.ins ? t.ins.every(segD) : segD(t.in);
      if (et.receta === 'sort' && seg && m.enTubo(t.in)) t.cota = e;
      if (t.out && m.enTubo(t.out)) {
        estTubo.set(t.out, Math.ceil(e * k) + 4096);
        if (seg && NO_CRECEN.has(et.receta)) seguro.add(t.out);
      }
    }
    for (const B of bloques) B.estimar(m);
    // Etapa a etapa: los trabajos de todas las sesiones que hacen lo mismo van en un grupo
    const maxE = Math.max(0, ...planes.map((p) => p.etapas.length), ...bloques.map((B) => B.P0.etapas.length));
    for (let e = 0; e < maxE; e++) {
      const porReceta = new Map();
      const de = (r) => { let x = porReceta.get(r); if (!x) { x = { t: [], b: [] }; porReceta.set(r, x); } return x; };
      for (const p of planes) {
        const et = p.etapas[e];
        if (!et) continue;
        de(et.receta).t.push(...et.trabajos);
      }
      for (const B of bloques) B.tr.forEach((x, j) => { if (x.e === e && B.n) de(x.receta).b.push({ B, j }); });
      for (const [r, { t: trabajos, b: deBloques }] of porReceta) {
        // Si no caben todos en la memoria de trabajo, van en varios viajes
        const fr = TRABAJO[r] ?? 0, lim = m.trabajoBytes * 0.8;
        let viaje = [], tramos = [], suma = 0;
        const salir = () => {
          if (viaje.length || tramos.length) {
            if (this.prof) this.prof.viajes = (this.prof.viajes ?? 0) + 1;
            const g = L.grupo(viaje, tramos);
            RECETAS[r](L, g, tramos.length ? [...viaje, ...tramos.map((x) => x.rep)] : viaje);
          }
          viaje = []; tramos = []; suma = 0;
        };
        for (const t of trabajos) {
          const f = typeof fr === 'function' ? fr(t) : fr;
          const est = f * (t.estim ?? (m.enTubo(t.in) ? 256 * 1024 : Math.max(m.len(t.in ?? 0), m.cap(t.in ?? 0)))) * 4;
          if (viaje.length && suma + est > lim) salir();
          viaje.push(t); suma += est;
        }
        for (const { B, j } of deBloques) {
          const f = typeof fr === 'function' ? fr(B.tr[j].t0) : fr, E = B.E[j];
          let r0 = 0;
          for (let r = 0; r < B.n; r++) {
            const est = f * E[r] * 4;
            if ((viaje.length || tramos.length || r > r0) && suma + est > lim) {
              if (r > r0) tramos.push(B.tramo(j, r0, r, m));
              salir();
              r0 = r;
            }
            suma += est;
          }
          if (B.n > r0) tramos.push(B.tramo(j, r0, B.n, m));
        }
        salir();
      }
    }
    mk('b_grupos');
    let res = null;
    // lo que sale por pantalla (o se captura) se lee en el mismo envío, sin esperar otra vez a la GPU
    const junto = [];
    for (const p of planes) {
      p.kj = -1;
      if (!p.term) continue;
      const cola = !(p.s.captura || p.item.capturar);
      if (cola && this.P) continue;   // a la pantalla de la GPU: no se lee
      const lim = cola ? this.vista : m.cap(p.term);
      if (lim <= 65536) { p.kj = junto.length; junto.push({ d: p.term, lim, cola }); }
    }
    for (const B of bloques) {
      B.kj = null;
      if (B.term < 0 || !B.n) continue;
      const cola = !(B.ses[0].captura || B.items[0].capturar);
      B.kj = new Int32Array(B.n).fill(-1);
      if (cola && this.P) continue;
      for (let r = 0; r < B.n; r++) {
        if (cola !== !(B.ses[r].captura || B.items[r].capturar)) continue;
        const d = B.D[r * B.nc + B.term], lim = cola ? this.vista : m.cap(d);
        if (lim <= 65536) { B.kj[r] = junto.length; junto.push({ d, lim, cola }); }
      }
    }
    if (junto.length) L.leerJunto(junto);
    if (L.nj || L.escr.length) res = await L.enviar();
    mk('c_gpu');
    // Lo que no cupo en la GPU (tuberías o memoria de trabajo): se deshace y se repite en otra ronda.
    // Solo si iban varias sesiones; una sola que no cabe es un error de verdad.
    const repetir = new Set();
    if (nPlan > 1) {
      for (const p of planes) for (const et of p.etapas) for (const t of et.trabajos) {
        const st = res.jst[t.g * JS + J_ST];
        if (st === 253 || st === 255) repetir.add(p);
      }
    }
    let nRep = repetir.size;
    if (nPlan > 1) {
      for (const B of bloques) {
        B.rep = new Uint8Array(B.n);
        for (const G of B.G) for (let r = 0; r < B.n; r++) {
          const st = res.jst[G[r] * JS + J_ST];
          if ((st === 253 || st === 255) && !B.rep[r]) { B.rep[r] = 1; nRep++; }
        }
        for (let r = 0; r < B.n; r++) if (B.rep[r]) {
          B.ses[r].items.unshift(B.items[r]);
          for (const t of B.temps) B.soltar(m, B.D[r * B.nc + t.c], t);
        }
      }
    } else for (const B of bloques) B.rep = new Uint8Array(B.n);
    // Lo traducido (bucles.js) que en una sesión encontró datos que la GPU no hace igual que bash (242), o un
    // error del awk interno: esa sesión lo repite con el intérprete, sin que salga nada de esta vez
    const lenta = (st) => st >= 242 && st <= 249, esAwk = (r) => r === 'awk' || r === 'awk-seq';
    const lentas = new Set();
    if (res) {
      for (const p of planes) {
        if (!p.item.alt || repetir.has(p)) continue;
        if (p.etapas.some((et) => esAwk(et.receta) && et.trabajos.some((t) => lenta(res.jst[t.g * JS + J_ST])))) lentas.add(p);
      }
      for (const B of bloques) {
        if (!B.n || !B.items[0].alt) continue;
        B.tr.forEach((x, j) => {
          if (!esAwk(x.receta)) return;
          for (let r = 0; r < B.n; r++) {
            if (B.rep[r] || !lenta(res.jst[B.G[j][r] * JS + J_ST])) continue;
            B.rep[r] = 1;
            B.ses[r].items.unshift({ op: ';', lenta: B.items[r].alt });
            for (const t of B.temps) B.soltar(m, B.D[r * B.nc + t.c], t);
          }
        });
      }
    }
    this.tope = nRep ? Math.max(1, Math.floor(nPlan / 2)) : Infinity;
    for (const p of [...repetir, ...lentas]) {
      const s = p.s;
      if (p.foto) { s.fs = p.foto.fs; s.cwd = p.foto.cwd; verFS++; }
      s.items.unshift(lentas.has(p) ? { op: ';', lenta: p.item.alt } : p.item);
      const delItem = new Set(p.item.temps ?? []);
      const fuera = new Set([...p.temps.filter((d) => !delItem.has(d)), ...p.archivos, ...p.materializar]);
      for (const d of fuera) m.soltar(d);
    }
    mk('d_repetir');
    const hechos = planes.filter((p) => !repetir.has(p) && !lentas.has(p));
    planes.length = 0; planes.push(...hechos);
    const lecturas = [];
    for (const p of planes) {
      const s = p.s;
      let status = p.statusHost;
      // p puede ser la plantilla de otras sesiones: sus errores no se tocan
      let gpuErr = '', awkErr = '', err = p.err, sal = p.errSal;
      for (const et of p.etapas) for (const t of et.trabajos) {
        const st = res.jst[t.g * JS + J_ST];
        if (st === 255) gpuErr = 'kilotty: no working memory left on the GPU\n';
        else if (st === 254) gpuErr = 'kilotty: the output does not fit in the space reserved for it\n';
        else if (st === 253) gpuErr = 'kilotty: no space left for pipes\n';
        else if (t.ea === EA_NULA) continue;
        else if (ERR_AWK[st]) { if (t.ea === EA_SALIDA) sal += ERR_AWK[st]; else awkErr = ERR_AWK[st]; }   // el estado es el de la última orden
        else if (ERR_NAT(t, st)) { if (t.ea === EA_SALIDA) sal += ERR_NAT(t, st)[0]; else err += ERR_NAT(t, st)[0]; }
      }
      err += awkErr;
      if (p.ultimo && !status) {
        const U = Array.isArray(p.ultimo) ? p.ultimo : [p.ultimo];
        status = statusNat(U, (t) => res.jst[t.g * JS + J_ST]) ?? Math.min(...U.map((t) => res.jst[t.g * JS + J_ST]));
      }
      if (status && p.siFalla) status = p.siFalla;
      if (gpuErr) { err += gpuErr; status = status || 1; }
      if (status >= 253) status = 1;
      else if (ERR_AWK[status]) status = 2;   // gawk 5.4: los errores fatales (también dividir entre 0) dan 2
      s.status = status;
      if (p.estados) {
        const ps = [...(p.item.estAntes ?? []), ...p.estados.map((e) => codigoDe(e, (t) => res.jst[t.g * JS + J_ST]))];
        if (!p.fin) ps[ps.length - 1] = status;
        p.estRes = ps;
      }
      if (p.limpiar) { if (this.P) this.P.limpiar(s.id); else { s.pantalla = ['']; s.cambio = true; } }
      const capt = p.item.capturar;
      p.cap = [];
      p.errRes = repartirErr(s, p.item, capt ? p.cap : null, sal, err);
      if (p.texto) { if (capt) p.cap.push(p.texto); else s.salida(p.texto); }
      if (p.term) {
        const b = p.kj >= 0 ? res?.salidas?.[p.kj] : null;
        if (b) lecturas.push({ s, p, b });
        else if (this.P && !(s.captura || capt)) lecturas.push({ s, p, g: m.dsc[p.term * 4], n: m.len(p.term) });
        else {
          const n = m.len(p.term);
          lecturas.push({ s, p, d: p.term, desde: s.captura || capt ? 0 : Math.max(0, n - this.vista), hasta: n });
        }
      }
    }
    const statusDe = (st) => (st >= 253 ? 1 : ERR_AWK[st] ? 2 : st);
    for (const B of bloques) {
      const P0 = B.P0, nt = B.tr.length, G = B.G, jst = res?.jst;   // sin trabajos (echo…), no hubo envío
      // lo de cada trabajo de la plantilla, una vez (no en cada fila)
      const t0s = B.tr.map((x) => x.t0), conErrs = t0s.map((t) => !!t?.errs);
      const U = B.ultimo.map((j) => t0s[j]), uErrs = U.some((t) => t?.errs);
      const directo = !!this.P;   // la salida, a la cola de la pantalla de la GPU, sin objetos por fila
      for (let r = 0; r < B.n; r++) {
        if (B.rep[r]) continue;
        const s = B.ses[r], it = B.items[r];
        let status = P0.statusHost, gpuErr = '', awkErr = '', sal = P0.errSal;
        for (let j = 0; j < nt; j++) {
          const st = jst[G[j][r] * JS + J_ST];
          const ea = t0s[j]?.ea;
          if (conErrs[j]) { const e = ERR_NAT(t0s[j], st); if (e) { if (ea === EA_SALIDA) sal += e[0]; else if (ea !== EA_NULA) gpuErr += e[0]; continue; } }
          if (st < 243) continue;
          if (st === 255) gpuErr = 'kilotty: no working memory left on the GPU\n';
          else if (st === 254) gpuErr = 'kilotty: the output does not fit in the space reserved for it\n';
          else if (st === 253) gpuErr = 'kilotty: no space left for pipes\n';
          else if (ERR_AWK[st]) { if (ea === EA_SALIDA) sal += ERR_AWK[st]; else if (ea !== EA_NULA) awkErr = ERR_AWK[st]; }
        }
        if (B.ultimo.length && !status) {
          status = uErrs ? statusNat(U, (t) => jst[G[t0s.indexOf(t)][r] * JS + J_ST]) : null;
          if (status === null) { status = 255; for (const j of B.ultimo) status = Math.min(status, jst[G[j][r] * JS + J_ST]); }
        }
        if (status && P0.siFalla) status = P0.siFalla;
        if (gpuErr) status = status || 1;
        s.status = statusDe(status);
        const err = P0.err + awkErr + gpuErr;
        const capt = it.capturar;
        if (directo && !capt && !it.reanudar && !s.captura) {
          if (err || sal) repartirErr(s, it, null, sal, err);
          if (P0.texto) s.salida(P0.texto);
          if (B.term >= 0) { const d = B.D[r * B.nc + B.term]; this.P.gpu(s.id, m.dsc[d * 4], m.len(d)); }
          continue;
        }
        const R = capt || it.reanudar ? { item: it, cap: [] } : { item: it, cap: null };
        R.errRes = repartirErr(s, it, capt ? R.cap : null, sal, err);
        if (P0.texto) { if (capt) R.cap.push(P0.texto); else s.salida(P0.texto); }
        if (B.term >= 0) {
          const k = B.kj ? B.kj[r] : -1;
          const b = k >= 0 ? res?.salidas?.[k] : null;
          const d = B.D[r * B.nc + B.term];
          if (b) lecturas.push({ s, p: R, b });
          else if (this.P && !(s.captura || capt)) lecturas.push({ s, p: R, g: m.dsc[d * 4], n: m.len(d) });
          else { const n = m.len(d); lecturas.push({ s, p: R, d, desde: s.captura || capt ? 0 : Math.max(0, n - this.vista), hasta: n }); }
        }
        if (it.reanudar) B.respuestas = (B.respuestas ?? []), B.respuestas.push(R);
        R.s = s;
      }
    }
    mk('e_estados');
    // Los ficheros que escribió una orden de las tuberías: a su sitio en el montón
    const copias = [], sueltos = [];
    for (const p of planes) for (const d of p.materializar) {
      const len = m.len(d), src = m.dsc[d * 4];
      if (!len) { m.dsc.set([0, 0, 0, 0], d * 4); continue; }
      const h = m.monton.pedir(len);
      if (h < 0) { p.s.error('kilotty: no space left for files\n'); p.s.status = 1; m.dsc.set([0, 0, 0, 0], d * 4); continue; }
      const t = m.tubo();
      m.dsc.set([src, len, len, 0], t * 4);
      m.dsc.set([h, len, Math.ceil(len / 16) * 16, 0], d * 4);
      copias.push({ in: t, out: d });
      sueltos.push(t);
    }
    if (copias.length) {
      const L2 = m.lote();
      const g = L2.grupo(copias);
      RECETAS.copiar(L2, g);
      await L2.enviar();
      for (const t of sueltos) { m.dsc.fill(0, t * 4, t * 4 + 4); m.libresD.push(t); }
    }
    // awk con BEGIN/END: lo que dejan se junta con la salida de la GPU y la tubería sigue en otra ronda
    const conTabla = planes.filter((p) => p.fin?.dt && m.len(p.fin.dt));   // las tablas de awk, para END
    const tablas = await m.leer(conTabla.map((p) => ({ d: p.fin.dt, desde: 0, hasta: m.len(p.fin.dt) })));
    conTabla.forEach((p, i) => { p.fin.tabla = tablas[i]; });
    for (const p of planes) if (p.fin) this.continuar(p, res);
    mk('f_copias_fin');
    const leidos = await m.leer(lecturas.filter((x) => !x.b && x.g === undefined && x.hasta > x.desde));
    mk('g_leer');
    let k = 0;
    for (const x of lecturas) {
      if (x.g !== undefined) { this.P.gpu(x.s.id, x.g, x.n); continue; }   // de la memoria a la pantalla, en la GPU
      let b = x.b;
      if (!b) { if (!(x.hasta > x.desde)) continue; b = leidos[k++]; }
      if (!b.length) continue;
      if (x.p.item.capturar) x.p.cap.push(b); else x.s.salida(b);
    }
    // lo que dio cada tubería vuelve al intérprete de su sesión
    for (const p of planes) {
      if (!p.item.reanudar || p.fin) continue;
      const n = p.cap.reduce((a, b) => a + b.length, 0);
      const out = new Uint8Array(n);
      let o = 0;
      for (const b of p.cap) { out.set(b, o); o += b.length; }
      p.s.respuesta = { status: p.s.status, out, err: p.errRes, estados: p.estRes };
    }
    for (const B of bloques) for (const R of B.respuestas ?? []) {
      const n = R.cap.reduce((a, b) => a + b.length, 0);
      const out = new Uint8Array(n);
      let o = 0;
      for (const b of R.cap) { out.set(b, o); o += b.length; }
      R.s.respuesta = { status: R.s.status, out, err: R.errRes };
    }
    for (const B of bloques) {
      for (let r = 0; r < B.n; r++) if (!B.rep[r]) for (const t of B.temps) B.soltar(m, B.D[r * B.nc + t.c], t);
      B.soltarTodo(m);
    }
    for (const p of planes) {
      for (const d of p.archivos) m.recortar(d);
      for (const d of p.temps) m.soltar(d);
      for (const d of p.viejos) m.soltar(d);
    }
    mk('h_soltar');
    // lo de la pantalla, a la GPU (en el orden de la cola, antes de que nada reutilice esa memoria)
    if (this.P) { this.P.volcar(); mk('i_pantalla'); }
  }

  // Tras la ronda: END de awk (con NR y las sumas de la GPU), y el resto de la tubería, para la siguiente
  continuar(p, res) {
    const m = this.m, F = p.fin, b = F.trabajo.g * JS;
    const st = res.jst[b + J_ST];
    const sumas = [];
    for (let k = 0; k < (F.trabajo.nsumas ?? 0); k++) sumas.push(new Float64Array(new Uint32Array([res.jst[b + 22 + 2 * k], res.jst[b + 23 + 2 * k]]).buffer)[0]);
    const fallo = st >= 244 && st <= 255;
    const r = F.fin({ nr: res.jst[b + 20], tocadas: res.jst[b + 21], sumas, tabla: F.tabla ?? null }, { sinEnd: fallo });
    const ins = [], temps = [];
    const poner = (bytes) => {
      if (!bytes?.length) return;
      const d = m.flujo(bytes.length);
      if (d === null) { p.s.error('kilotty: no memory left on the GPU\n'); return; }
      m.dsc[d * 4 + 1] = bytes.length;
      const pad = new Uint8Array(Math.ceil(bytes.length / 4) * 4); pad.set(bytes);
      m.device.queue.writeBuffer(m.mem, m.dsc[d * 4], pad);
      ins.push(d); temps.push(d);
    };
    poner(r.antes);
    ins.push(F.d); temps.push(F.d);
    poner(r.despues);
    let status = r.status ?? F.status;
    if (fallo) status = st >= 253 ? 1 : 2;
    const interno = { receta: 'cat', trabajo: { args: [ins.length, ...ins], ins }, cap: ins.reduce((a, d) => a + m.cap(d), 0), status, err: r.error };
    p.s.items.unshift({ cmds: [{ palabras: [], redir: F.redir, interno }, ...F.resto], temps, capturar: p.item.capturar, reanudar: p.item.reanudar,
      recogerErr: p.item.recogerErr, errNulo: p.item.errNulo, errAntes: p.errRes, estados: p.item.estados, estAntes: p.estRes });
  }

  // La primera sesión de una plantilla: se planea como siempre, apuntando qué ficheros mira (rutas) y qué
  // escribe el anfitrión en la GPU. Si el plan se puede copiar, queda como plantilla de esa tubería.
  planearGrabando(s, item, L, plantillas, k) {
    const real = s.fs, mira = new Map();
    s.fs = new Proxy(real, {
      get(t, prop) {
        if (prop === 'get') return (r) => { const v = t.get(r); mira.set(r, v); return v; };
        if (prop === 'has') return (r) => { const v = t.get(r); mira.set(r, v); return v !== undefined; };
        const v = Reflect.get(t, prop, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const e0 = L.escr.length;
    let P;
    try { P = this.planear(s, item, L); } finally { s.fs = real; }
    P.foto = null;
    const temps = new Set(P.temps);
    const escr = L.escr.slice(e0);
    const ok = !P.fin && !P.materializar.length && !P.archivos.length && !P.viejos.length && !P.limpiar
      && P.etapas.every((et) => et.receta !== 'urand') && escr.every((e) => temps.has(e.d));
    plantillas.set(k, ok ? { P, mira: [...mira], escr, cwd: s.cwd, tty: s.tty && !s.captura } : false);
    return P;
  }

  // Otra sesión con la misma tubería: el plan de la plantilla con sus ficheros y sus propios flujos.
  // null si no encaja (entonces se planea aparte).
  copiarPlan(T, s, L) {
    if (s.cwd !== T.cwd || (s.tty && !s.captura) !== T.tty) return null;
    const m = this.m, mapa = new Map();
    let r = 1;   // cuánto más grandes son sus ficheros (para el sitio de las salidas)
    for (const [ruta, n0] of T.mira) {
      const nk = s.fs.get(ruta);
      if (!n0 || !nk) { if (n0 !== nk) return null; continue; }
      if (n0.t !== nk.t || n0.dev !== nk.dev) return null;
      if (n0.t !== 'f' || !n0.d) { if (n0.t === 'f' && nk.d) return null; continue; }
      if (!nk.d) return null;
      const antes = mapa.get(n0.d);
      if (antes !== undefined && antes !== nk.d) return null;
      mapa.set(n0.d, nk.d);
      const c0 = m.cap(n0.d), ck = m.cap(nk.d);
      if (ck > c0) { if (!c0) return null; r = Math.max(r, ck / c0); }
    }
    const P0 = T.P, temps = [];
    for (const d0 of P0.temps) {
      let d;
      if (m.enTubo(d0)) d = m.tubo();
      else {
        const c0 = m.dsc[d0 * 4 + 2];
        d = m.flujo(c0 ? Math.ceil(c0 * r) : 0);
        if (d !== null) m.dsc[d * 4 + 1] = m.dsc[d0 * 4 + 1];
      }
      if (d === null) { for (const x of temps) m.soltar(x); return null; }
      mapa.set(d0, d);
      temps.push(d);
    }
    for (const e of T.escr) L.escribir(mapa.get(e.d), e.bytes);
    const M = (x) => mapa.get(x) ?? x;
    let ultimo = null;
    const U = Array.isArray(P0.ultimo) ? P0.ultimo : null, ultimos = U ? new Array(U.length) : null;
    const etapas = P0.etapas.map((et) => ({ receta: et.receta, trabajos: et.trabajos.map((t) => {
      const n = { ...t };
      if (t.in !== undefined) n.in = M(t.in);
      if (t.out !== undefined) n.out = M(t.out);
      if (t.ins) n.ins = t.ins.map(M);
      if (ARGS_FLUJOS.has(et.receta) && t.args) n.args = [t.args[0], ...t.args.slice(1, 1 + t.args[0]).map(M), ...t.args.slice(1 + t.args[0])];   // cat, paste: [n, ...entradas, …]
      if (W5_FLUJO.has(et.receta) && t.w5 !== undefined) n.w5 = M(t.w5);
      if (W4_FLUJO.has(et.receta) && t.w4 !== undefined) n.w4 = M(t.w4);
      if (t === P0.ultimo) ultimo = n;
      if (U) { const j = U.indexOf(t); if (j >= 0) ultimos[j] = n; }
      return n;
    }) }));
    return { s, etapas, temps, archivos: [], materializar: [], viejos: [], err: P0.err, errSal: P0.errSal, term: P0.term ? M(P0.term) : null,
      texto: P0.texto, statusHost: P0.statusHost, siFalla: P0.siFalla, ultimo: U ? ultimos : ultimo, limpiar: false, foto: null };
  }

  // Una tubería de una sesión → etapas de la GPU (y lo que hace el anfitrión)
  planear(s, item, L) {
    const m = this.m;
    const P = { s, etapas: [], temps: [], archivos: [], materializar: [], viejos: [], err: item.errAntes ?? '', errSal: '', term: null, texto: null, statusHost: 0, ultimo: null, limpiar: false };
    if (item.estados) P.estados = [];
    let entrada = null;
    if (item.temps) P.temps.push(...item.temps);
    if (item.entrada) {   // la entrada viene del intérprete (<<, <<<, o lo que salió de una orden de la shell)
      const b = item.entrada;
      const d = m.flujo(b.length);
      if (d === null) P.err += 'kilotty: no memory left on the GPU\n';
      else { m.dsc[d * 4 + 1] = b.length; if (b.length) L.escribir(d, b); P.temps.push(d); entrada = d; }
    }
    // un texto del anfitrión en un flujo de la GPU (0 si no cabe)
    const aFlujo = (t, lista) => {
      const b = aBytes(t), d = m.flujo(b.length);
      if (d === null) { P.err += 'kilotty: no memory left on the GPU\n'; return 0; }
      m.dsc[d * 4 + 1] = b.length;
      L.escribir(d, b);
      lista.push(d);
      return d;
    };
    const n = item.cmds.length;
    for (let i = 0; i < n; i++) {
      const c = item.cmds[i], ultimo = i === n - 1, et0 = P.etapas.length;
      let errCmd = '', fallo = false;
      let stdin = entrada, stdinArchivo = false, salidaA = null;
      // Adónde van los errores de la orden, según el orden de las redirecciones: null (los de la tubería), 'sal' (su
      // salida: la tubería, la pantalla o lo que se captura) o como salidaA ({nula}, {ruta, mas})
      let errA = null;
      let argv;
      if (c.argv) argv = c.argv;
      else try { argv = c.palabras.flatMap((w) => s.expandir(w)); } catch (e) { argv = []; }
      for (const r of c.redir) {
        if (r.op === '2>&1') { errA = salidaA ?? 'sal'; continue; }
        const dest = r.dest ?? s.expandir(r.w)[0];
        if (r.op === '<') {
          const nd = s.fs.get(s.ruta(dest));
          if (!nd) { errCmd += `bash: ${dest}: No such file or directory\n`; fallo = true; break; }
          if (nd.t === 'd') { errCmd += `bash: ${dest}: Is a directory\n`; fallo = true; break; }
          stdin = nd.t === 'f' ? nd.d : 0;
          stdinArchivo = nd.t === 'f';
        } else {
          const rr = s.ruta(dest), nd = s.fs.get(rr), soloErr = r.op === '2>' || r.op === '2>>';
          let a;
          if (nd?.t === 'd') { errCmd += `bash: ${dest}: Is a directory\n`; fallo = true; break; }
          if (rr === '/dev/null' || nd?.t === 'c') a = { nula: true };
          else {
            if (s.fs.get(s.padre(rr))?.t !== 'd') { errCmd += `bash: ${dest}: No such file or directory\n`; fallo = true; break; }
            if (prohibido(s.fs, rr)) { errCmd += `bash: ${dest}: Permission denied\n`; fallo = true; break; }
            a = { ruta: rr, mas: r.op === '>>' || r.op === '2>>' || r.op === '&>>' };
            if (soloErr && salidaA?.ruta === rr) a = salidaA;   // > f 2> f, >> f 2>> f: el mismo fichero
            else if (soloErr) {   // se crea o se vacía ya, haya errores o no
              if (!nd || (nd.t === 'f' && !a.mas)) { if (nd?.d) P.viejos.push(nd.d); s.fs.set(rr, heredar(nd, { t: 'f', d: 0, mtime: Date.now() })); }
            } else if (errA?.ruta === rr) errA = a;
          }
          if (soloErr) errA = a;
          else { salidaA = a; if (r.op === '&>' || r.op === '&>>') errA = a; }
        }
      }
      // > fichero: se vacía antes de que la orden lo lea (como en bash)
      let fd = null;
      if (salidaA?.ruta && !salidaA.mas) {
        fd = m.flujo(0);
        if (fd === null) { errCmd += 'kilotty: no streams left\n'; fallo = true; }
        else {
          const viejo = s.fs.get(salidaA.ruta);
          if (viejo?.t === 'f' && viejo.d) P.viejos.push(viejo.d);
          s.fs.set(salidaA.ruta, heredar(viejo, { t: 'f', d: fd, mtime: Date.now() }));
          P.archivos.push(fd);
        }
      }
      let r, hecha = false;   // hecha: la orden existe y no dijo «todavía no» (para USOS)
      if (fallo) r = { host: '', status: 1 };
      else if (c.interno) { r = c.interno; errCmd += r.err ?? ''; }
      else if (!argv.length) r = { host: '' };
      else if (!Object.hasOwn(ORDENES, argv[0]) || (argv[0] === 'nativo-leer' && !c.nat)) {
        const nd = argv[0].includes('/') ? s.fs.get(s.ruta(argv[0])) : null;
        if (nd) { errCmd += `bash: ${argv[0]}: ${nd.t === 'd' ? 'Is a directory' : 'Permission denied'}\n`; r = { host: '', status: 126 }; }
        else {
          errCmd += `bash: ${argv[0]}: ${argv[0].includes('/') ? 'No such file or directory' : 'command not found'}\n`;
          if (s.tty && !s.captura && !item.capturar && !item.recogerErr && !item.errNulo && (!errA || (errA === 'sal' && ultimo))) { const p = pista(argv[0], [...s.sh.externas, ...INTERNAS, ...s.sh.alias.keys(), ...s.sh.funcs.keys()]); if (p) errCmd += `\x1b[00;90m${p}`; }
          r = { host: '', status: 127 };
        }
      }
      else {
        const ctx = {
          s, m, L, stdinArchivo, tty: ultimo && !salidaA && !item.capturar && s.tty && !s.captura,   // capturar: lo recoge el intérprete ($(…), bucles y funciones redirigidos)
          err: (t) => { errCmd += t; },
          entrada: () => stdin ?? 0,
          leer: (f) => {
            if (f === '-') return stdin ?? 0;
            const nd = s.fs.get(s.ruta(f));
            if (!nd) { errCmd += (NO_ESTA[argv[0]] ?? NO_ESTA._)(argv[0], f); return null; }
            if (nd.t === 'd') { errCmd += (ES_DIR[argv[0]] ?? ES_DIR._)(argv[0], f); return null; }
            if (nd.t === 'c') return nd.dev === 'null' ? 0 : { dev: nd.dev };
            return nd.d;
          },
          temp: (cap) => { const d = m.flujo(cap); if (d === null) falla('no memory left on the GPU'); P.temps.push(d); return d; },
          tubo: () => { const d = m.tubo(); if (d === null) falla('no streams left'); P.temps.push(d); return d; },
          fichero: (ruta) => {   // un fichero nuevo que escribe una orden de las tuberías (cp)
            if (prohibido(s.fs, ruta)) falla(`${ruta}: Permission denied`);
            const d = m.tubo();
            if (d === null) falla('no streams left');
            P.materializar.push(d);
            const viejo = s.fs.get(ruta);
            if (viejo?.t === 'f' && viejo.d) P.viejos.push(viejo.d);
            s.fs.set(ruta, heredar(viejo, { t: 'f', d, mtime: Date.now() }));
            return d;
          },
          viejo: (d) => { if (d) P.viejos.push(d); },
        };
        const ay = argv.length === 2 && argv[1].startsWith('--') ? ayudaDe(argv[0], argv[1]) : null;
        try { r = ay !== null ? { host: ay } : ORDENES[argv[0]](ctx, argv.slice(1)); hecha = true; }
        catch (e) {
          if (!(e instanceof ErrorOrden)) console.error(e);
          errCmd += `${argv[0]}: ${e.message}\n`;
          r = { host: '', status: e.status ?? 1 };
        }
      }
      if (USOS.lista && hecha) USOS.lista.push([argv[0], r.receta || r.etapas || r.fin || r.pre ? 'gpu' : 'anf']);
      // Los errores que ya se saben, a su sitio. pre: los que van delante de la salida (a la tubería o al mismo fichero)
      let pre = 0, preTubo = 0;
      const marcar = () => {   // los que dé la GPU (awk, gunzip…): bash.js solo deja llegar aquí lo que se puede marcar
        const ea = errA?.nula ? EA_NULA : errA === 'sal' && ultimo ? EA_SALIDA : 0;
        if (ea) for (const et of P.etapas.slice(et0)) for (const t of et.trabajos) t.ea = ea;
      };
      if (errCmd) {
        if (!errA) P.err += errCmd;
        else if (errA === 'sal') { if (ultimo) P.errSal += errCmd; else preTubo = aFlujo(errCmd, P.temps); }
        else if (errA === salidaA) { if (errA.ruta) pre = aFlujo(errCmd, P.temps); }
        else if (errA.ruta) {
          const viejo = s.fs.get(errA.ruta), vd = viejo?.t === 'f' ? viejo.d : 0;
          const e = aFlujo(errCmd, vd ? P.temps : P.archivos);
          if (e && !vd) s.fs.set(errA.ruta, heredar(viejo, { t: 'f', d: e, mtime: Date.now() }));
          else if (e) {
            const nd = m.tubo();
            if (nd === null) P.err += 'kilotty: no streams left\n';
            else {
              P.etapas.push({ receta: 'cat', trabajos: [{ args: [2, vd, e], ins: [vd, e], out: nd }] });
              s.fs.set(errA.ruta, heredar(viejo, { t: 'f', d: nd, mtime: Date.now() }));
              P.materializar.push(nd);
              P.viejos.push(vd);
            }
          }
        }
      }
      // awk con BEGIN/END: su salida va a un flujo aparte y lo demás, en la ronda siguiente (continuar)
      if (r.fin) {
        if (r.pre) P.etapas.push(...r.pre);
        const d = m.tubo();
        if (d !== null) {
          const trabajo = { ...r.trabajo, out: d };
          P.etapas.push({ receta: r.receta, trabajos: [trabajo] });
          P.materializar.push(d);
          P.fin = { fin: r.fin, trabajo, d, redir: c.redir, resto: item.cmds.slice(i + 1), status: r.status ?? 0 };
          if (trabajo.tuboTabla) {   // la tabla de awk sale aparte (para el END en el anfitrión)
            const dt = m.tubo();
            if (dt === null) { P.err += 'kilotty: no streams left\n'; trabajo.tuboTabla = false; }
            else { trabajo.w5 = dt; P.temps.push(dt); P.fin.dt = dt; }
          }
          marcar();
          break;
        }
        P.err += 'kilotty: no streams left\n';
        r = { host: '', status: 1 };
      }
      if (r.limpiar) P.limpiar = true;
      const destino = salidaA ? (salidaA.nula || r.nula ? 'nula' : 'fichero') : r.nula ? 'nula' : ultimo ? 'term' : 'tubo';
      let out = 0, trabajo = null;
      if (r.etapas) P.etapas.push(...r.etapas);
      if (r.receta) {
        if (r.pre) P.etapas.push(...r.pre);
        let d = null;
        const tubo = EN_TUBO.has(r.receta);
        if (destino === 'fichero' && !salidaA.mas && !pre) {
          if (tubo) { m.dsc[fd * 4 + 3] = 1; P.materializar.push(fd); d = fd; }   // se copia a su sitio después
          else d = m.darSitio(fd, r.cap) ? fd : null;
        } else { d = tubo ? m.tubo() : m.flujo(r.cap); if (d !== null) P.temps.push(d); }
        if (d === null) { P.err += 'kilotty: no memory left on the GPU\n'; r.status = 1; }
        else {
          trabajo = { ...r.trabajo, out: d };
          P.etapas.push({ receta: r.receta, trabajos: [trabajo] });
          out = d;
        }
      } else {
        const bytes = typeof r.host === 'string' ? aBytes(r.host) : (r.host ?? new Uint8Array(0));
        if (destino === 'term') { if (bytes.length) P.texto = bytes; }
        else if (destino !== 'nula' && bytes.length) {
          let d = null;
          if (destino === 'fichero' && !salidaA.mas && !pre) d = m.darSitio(fd, bytes.length) ? fd : null;
          else { d = m.flujo(bytes.length); if (d !== null) P.temps.push(d); }
          if (d === null) { P.err += 'kilotty: no memory left on the GPU\n'; r.status = 1; }
          else { m.dsc[d * 4 + 1] = bytes.length; L.escribir(d, bytes); out = d; }
        }
      }
      marcar();
      // >> fichero: lo que había y lo nuevo (con los errores delante), juntos en un flujo nuevo
      if (salidaA?.ruta && (salidaA.mas || pre)) {
        const viejo = s.fs.get(salidaA.ruta);
        const vd = viejo?.t === 'f' ? viejo.d : 0;
        const nd = m.tubo();
        if (nd === null) { P.err += 'kilotty: no streams left\n'; r.status = 1; }
        else {
          const ins = pre ? [vd, pre, out] : [vd, out];
          P.etapas.push({ receta: 'cat', trabajos: [{ args: [ins.length, ...ins], ins, out: nd }] });
          s.fs.set(salidaA.ruta, heredar(s.fs.get(salidaA.ruta), { t: 'f', d: nd, mtime: Date.now() }));
          P.materializar.push(nd);
          if (vd) P.viejos.push(vd);
        }
      }
      if (destino === 'term' && r.receta && out) P.term = out;
      entrada = destino === 'tubo' ? out : 0;
      if (preTubo) {   // orden 2>&1 | otra: sus errores y su salida, por la tubería
        if (!entrada) entrada = preTubo;
        else {
          const nd = m.tubo();
          if (nd === null) P.err += 'kilotty: no streams left\n';
          else {
            P.etapas.push({ receta: 'cat', trabajos: [{ args: [2, preTubo, entrada], ins: [preTubo, entrada], out: nd }] });
            P.temps.push(nd);
            entrada = nd;
          }
        }
      }
      P.estados?.push({ u: r.estado && trabajo ? r.estado : trabajo, h: r.status ?? 0, sf: r.siFalla ?? 0 });
      if (ultimo) { P.ultimo = r.estado && trabajo ? r.estado : trabajo; P.statusHost = r.status ?? 0; P.siFalla = r.siFalla ?? 0; }
    }
    return P;
  }
}

export { analizar as analizarLinea, compilarER, trConjunto, seqPiezas };
