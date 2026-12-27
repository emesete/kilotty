// sed en la GPU: el guion se traduce aquí a una lista de órdenes para el núcleo sed_l (nativo.wgsl), que
// pasa cada línea por ella; un hilo por trozo de la entrada, todas las sesiones a la vez.
//
// Argumentos, desde A: 0 órdenes, 1 banderas (1 -n), 2 rangos con estado, 3 dónde está su lista (desde
// A: rangos, estados al empezar, orden de cada uno), y desde A+4, 12 palabras por orden:
//   0 letra · 1 tipo de la dirección 1 (4 bits) y de la 2 (4 bits), 0x100 negada, 0x200 rango de
//   números, 0x400 rango con estado · 2-3 dirección 1 · 4-5 dirección 2 · 6 número de rango · 7 a dónde
//   saltar (b, t, T, y '{' si no toca) · 8-11 lo de cada orden (s: expresión, reemplazo, banderas
//   (1 g, 2 p, 4 grupos), N; a/i/c: texto; y: tabla)
// Tipos de dirección: 1 línea, 2 la última ($), 3 expresión, 4 primera~paso, 5 cero (0,/re/); en el
// anfitrión, además, 6 addr1,+N y 7 addr1,~N.
//
// Lo que la GPU todavía no hace (n N g G h H x l r R w W e F, -s -z -f -l, s///e/w/M, \L\U, //…) lo hace
// el anfitrión con el mismo analizador (modo anf) y el intérprete de abajo (sedAnf).
import { falla, nativoNo, enc, textoPalabras, aBytes, aTexto } from './comun.js';
import { compilarRE } from './er.js';

const CW = 12;

function errorSed(msg, pos) { falla(`-e expression #1, char ${pos}: ${msg}`, 1); }

// Los escapes de GNU en el texto de a/i/c, y, y el reemplazo de s: \a \f \n \r \t \v \cX \dNNN \oNNN \xHH.
// j: el carácter tras la barra. Devuelve {c, fin} o null (no es uno de estos).
function escapeTexto(s, j) {
  const c = s[j];
  const simples = { a: '\x07', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  if (c in simples) return { c: simples[c], fin: j + 1 };
  if (c === 'c' && j + 1 < s.length) return { c: String.fromCharCode(s[j + 1].toUpperCase().charCodeAt(0) ^ 0x40), fin: j + 2 };
  const base = { d: [10, /[0-9]/, 3], o: [8, /[0-7]/, 3], x: [16, /[0-9A-Fa-f]/, 2] }[c];
  if (base) {
    let k = j + 1, v = '';
    while (k < s.length && v.length < base[2] && base[1].test(s[k])) v += s[k++];
    if (v) return { c: String.fromCharCode(parseInt(v, base[0]) & 255), fin: k };
  }
  return null;
}

// ---------------------------------------------------------------- el guion
export function analizarSed(guion, { ere, anf = false }) {
  const s = guion;
  const noGpu = (que) => { if (!anf) nativoNo(que); };
  let i = 0;
  const cmds = [];
  const pila = [];
  const etiquetas = new Map();
  const blanco = () => { while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++; };
  const entero = () => { let v = ''; while (i < s.length && s[i] >= '0' && s[i] <= '9') v += s[i++]; return v === '' ? null : +v; };

  // Hasta el delimitador sin escapar; dentro de [..] no cuenta (como GNU)
  function hastaDelim(d, esRE) {
    let r = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '\\' && i + 1 < s.length) {
        const n = s[i + 1];
        if (n === d && d !== '\n') { r += esRE && (ere ? '.*[]^$+?(){}|\\' : '.*[]^$\\').includes(d) ? '\\' + d : d; i += 2; continue; }
        if (n === 'n' && esRE) { r += '\n'; i += 2; continue; }
        r += c + n; i += 2; continue;
      }
      if (c === d) { i++; return r; }
      if (c === '\n' && !esRE) { r += c; i++; continue; }
      if (c === '\n') break;
      if (esRE && c === '[') {   // un corchete entero
        let j = i + 1;
        if (s[j] === '^') j++;
        if (s[j] === ']') j++;
        while (j < s.length && s[j] !== ']') { if (s[j] === '[' && ':.='.includes(s[j + 1])) { const k = s.indexOf(s[j + 1] + ']', j + 2); if (k > 0) { j = k + 2; continue; } } j++; }
        if (j < s.length) { r += s.slice(i, j + 1); i = j + 1; continue; }
      }
      r += c; i++;
    }
    errorSed(`unterminated \`s' command`, i);
  }

  function direccion() {
    blanco();
    const c = s[i];
    if (c >= '0' && c <= '9') {
      const a = entero();
      if (s[i] === '~') { i++; const p = entero() ?? 0; return { t: 4, a, b: p }; }
      return a === 0 ? { t: 5, a: 0 } : { t: 1, a };
    }
    if (c === '$') { i++; return { t: 2 }; }
    if (c === '/' || c === '\\') {
      let d = '/';
      if (c === '\\') { d = s[i + 1]; i += 2; } else i++;
      const re = hastaDelim(d, true);
      let icase = false;
      let multi = false;
      while (s[i] === 'I' || s[i] === 'M') { if (s[i] === 'M') { noGpu('sed /re/M'); multi = true; } else icase = true; i++; }
      if (re === '') noGpu('sed with an empty //');
      return { t: 3, re, icase, multi };
    }
    return null;
  }

  function texto() {   // a, i, c: «a texto», «a\» + líneas, «a\texto»
    blanco();
    if (s[i] === '\\') { i++; if (s[i] === '\n') i++; }   // «a\  texto»: GNU deja los blancos
    let r = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '\\' && i + 1 < s.length) {
        if (s[i + 1] === '\n') { r += '\n'; i += 2; continue; }
        const e = escapeTexto(s, i + 1);
        if (e) { r += e.c; i = e.fin; continue; }
        r += s[i + 1]; i += 2; continue;
      }
      if (c === '\n') break;   // el salto de línea lo quita el bucle de las órdenes
      r += c; i++;
    }
    return r;
  }

  function etiqueta() {
    blanco();
    let r = '';
    while (i < s.length && s[i] !== '\n' && s[i] !== ';') r += s[i++];
    return r.trim();
  }

  // r, R, w, W, s///w, e: el resto de la línea (con ; y } incluidos, como GNU)
  function nombreFichero() {
    blanco();
    let r = '';
    while (i < s.length && s[i] !== '\n') r += s[i++];
    return r;
  }

  while (i < s.length) {
    while (i < s.length && (' \t\n;'.includes(s[i]))) i++;
    if (i >= s.length) break;
    if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    const cmd = { a1: null, a2: null, neg: false };
    cmd.a1 = direccion();
    if (cmd.a1) {
      blanco();
      if (s[i] === ',') {
        i++;
        blanco();
        if (s[i] === '+' || s[i] === '~') {
          noGpu(`sed addr1,${s[i]}N`);
          const t = s[i] === '+' ? 6 : 7;
          i++;
          const v = entero();
          if (v === null) errorSed('expected newer version of sed', i);
          cmd.a2 = { t, a: v };
        } else cmd.a2 = direccion();
        if (!cmd.a2) errorSed('unexpected `,\'', i);
        if (cmd.a2.t === 4 || cmd.a2.t === 5) errorSed('invalid usage of line address 0', i);
      } else if (cmd.a1.t === 5) errorSed('invalid usage of line address 0', i);
    }
    blanco();
    while (s[i] === '!') { cmd.neg = true; i++; blanco(); }
    const op = s[i++];
    if (op === undefined) errorSed('missing command', i);
    cmd.op = op;
    switch (op) {
      case '{': pila.push(cmds.length); break;
      case '}':
        if (cmd.a1) errorSed('} doesn\'t want any addresses', i);
        if (!pila.length) errorSed('unexpected `}\'', i);
        cmds[pila.pop()].fin = cmds.length + 1;
        break;
      case 'p': case 'P': case 'd': case 'D': case '=': case 'z': break;
      case 'q': case 'Q': blanco(); if (s[i] >= '0' && s[i] <= '9') { noGpu(`sed ${op} with an exit status`); cmd.cod = entero(); } break;
      case 'a': case 'i': case 'c': cmd.texto = texto(); break;
      case ':': {
        if (cmd.a1) errorSed(': doesn\'t want any addresses', i);
        const e = etiqueta();
        if (!e) errorSed('":" lacks a label', i);
        etiquetas.set(e, cmds.length);
        continue;
      }
      case 'b': case 't': case 'T': cmd.etiqueta = etiqueta(); break;
      case 's': {
        const d = s[i++];
        if (d === undefined || d === '\n' || d === '\\') errorSed('unterminated `s\' command', i);
        cmd.re = hastaDelim(d, true);
        cmd.repl = hastaDelim(d, false);
        cmd.g = false; cmd.p = false; cmd.n = 1; cmd.icase = false;
        for (;;) {
          const f = s[i];
          if (f === 'g') { cmd.g = true; i++; }
          else if (f === 'p') { cmd.p = true; i++; }
          else if (f === 'i' || f === 'I') { cmd.icase = true; i++; }
          else if (f >= '0' && f <= '9') { cmd.n = entero(); if (!cmd.n) errorSed('number option to `s\' command may not be zero', i); }
          else if (f === 'm' || f === 'M' || f === 'e' || f === 'w') {
            noGpu(`sed s///${f}`);
            i++;
            if (f === 'w') { cmd.w = nombreFichero(); break; }
            if (f === 'e') cmd.e = true; else cmd.multi = true;
          } else break;
        }
        if (cmd.re === '') noGpu('sed with an empty //');
        if (/\\[LUElu]/.test(cmd.repl.replace(/\\\\/g, ''))) noGpu('sed s with \\L/\\U');
        break;
      }
      case 'y': {
        const d = s[i++];
        const des = (t) => {   // \n, \t, \\… (como GNU)
          let r = '';
          for (let k = 0; k < t.length; k++) {
            if (t[k] !== '\\' || k + 1 >= t.length) { r += t[k]; continue; }
            const e = escapeTexto(t, k + 1);
            if (e) { r += e.c; k = e.fin - 1; } else { r += t[k + 1]; k++; }
          }
          return r;
        };
        const a = des(hastaDelim(d, false)), b = des(hastaDelim(d, false));
        // en el anfitrión el guion ya va en latin1 (un carácter por byte)
        const A = anf ? [...a].map((x) => x.charCodeAt(0)) : [...aBytes(a)], B = anf ? [...b].map((x) => x.charCodeAt(0)) : [...aBytes(b)];
        if (A.length !== B.length) errorSed('strings for `y\' command are different lengths', i);
        cmd.mapa = new Uint8Array(256).map((_, k) => k);
        A.forEach((x, k) => { cmd.mapa[x] = B[k]; });
        break;
      }
      case 'n': case 'N': case 'g': case 'G': case 'h': case 'H': case 'x': case 'F':
        noGpu(`sed ${op}`);
        break;
      case 'l': noGpu(`sed ${op}`); blanco(); cmd.ancho = entero(); break;
      case 'r': case 'R': case 'w': case 'W': noGpu(`sed ${op}`); cmd.fichero = nombreFichero(); if (!cmd.fichero) errorSed(`missing filename in r/R/w/W commands`, i); break;
      case 'e': noGpu('sed e'); blanco(); cmd.orden = nombreFichero(); break;
      case 'v': noGpu('sed v'); etiqueta(); break;
      default: errorSed(`unknown command: \`${op}'`, i);
    }
    cmds.push(cmd);
    blanco();
    if (op !== '{' && i < s.length && !'\n;}#'.includes(s[i])) errorSed(`extra characters after command`, i + 1);
  }
  if (pila.length) errorSed('unmatched `{\'', 0);
  for (const c of cmds) {
    if ('btT'.includes(c.op)) {
      if (!c.etiqueta) c.salto = cmds.length;
      else if (!etiquetas.has(c.etiqueta)) falla(`can't find label for jump to \`${c.etiqueta}'`, 1);
      else c.salto = etiquetas.get(c.etiqueta);
    }
  }
  return cmds;
}

// ---------------------------------------------------------------- a palabras
export function compilarSed(cmds, { ere, n }) {
  const fijo = new Uint32Array(4 + CW * cmds.length);
  const extra = [];   // palabras detrás de las órdenes
  let off = fijo.length;
  const poner = (w) => { const o = off; extra.push(w); off += w.length; return o; };
  const res = (re, icase, grupos = false) => compilarRE(re, { ere, icase, grupos });

  // Rangos con estado: el estado de cada línea depende de las anteriores. Se calcula antes, en paralelo
  // (sed_rng), mirando la línea tal como llega; por eso antes de ellos solo puede haber órdenes que ni
  // cambian la línea ni acaban el ciclo.
  const rangos = [];
  let limpio = true, prof = 0;
  cmds.forEach((c, k) => {
    const conEstado = c.a2 && !(c.a1.t === 1 && (c.a2.t === 1 || c.a2.t === 2));
    if (conEstado) {
      if (!limpio || prof > 0) nativoNo('sed with a /…/ range after commands that change the line');
      c.rango = rangos.length;
      rangos.push(k);
    }
    if (c.op === '{') prof++;
    else if (c.op === '}') prof--;
    else if (!'p=ia'.includes(c.op) && !(c.op === '{')) limpio = false;
  });
  if (rangos.length > 16) nativoNo('sed with so many ranges');

  cmds.forEach((c, k) => {
    const b = 4 + CW * k;
    fijo[b] = c.op === '}' ? 125 : c.op.charCodeAt(0);
    const dir = (d) => {
      if (!d) return [0, 0, 0];
      if (d.t === 3) return [3, poner(res(d.re, d.icase).palabras), 0];
      if (d.t === 4) return [4, d.a, d.b];
      return [d.t, d.a ?? 0, 0];
    };
    const [t1, x1, y1] = dir(c.a1), [t2, x2, y2] = dir(c.a2);
    fijo[b + 1] = t1 | (t2 << 4) | (c.neg ? 0x100 : 0) | (c.a2 ? (c.rango !== undefined ? 0x400 : 0x200) : 0);
    fijo[b + 2] = x1; fijo[b + 3] = y1; fijo[b + 4] = x2; fijo[b + 5] = y2;
    fijo[b + 6] = c.rango ?? 0;
    fijo[b + 7] = c.op === '{' ? c.fin : c.salto ?? 0;
    if (c.op === 's') {
      const partes = reemplazo(c.repl);
      const grupos = partes.some((p) => p.k > 0);
      const r = res(c.re, c.icase, grupos);
      for (const p of partes) if (p.k > r.ngr) falla(`-e expression #1, char 0: invalid reference \\${p.k} on \`s' command's RHS`, 1);
      fijo[b + 8] = poner(r.palabras);
      const w = [partes.length];
      for (const p of partes) {
        if (p.k >= 0) w.push(1, p.k, 0);
        else { w.push(0, 0, 0); p.slot = w.length - 2; }
      }
      const pw = new Uint32Array(w);
      const pOff = poner(pw);
      for (const p of partes) if (p.k < 0) pw[p.slot] = poner(textoPalabras(p.t));
      fijo[b + 9] = pOff;
      fijo[b + 10] = (c.g ? 1 : 0) | (c.p ? 2 : 0) | (grupos ? 4 : 0);
      fijo[b + 11] = c.n;
    } else if ('aic'.includes(c.op)) {
      fijo[b + 8] = poner(textoPalabras(c.texto));
    } else if (c.op === 'y') {
      fijo[b + 8] = poner(new Uint32Array(c.mapa.buffer));
    }
  });
  let init = 0;
  rangos.forEach((k, r) => { if (cmds[k].a1.t === 5) init |= 1 << r; });
  fijo[0] = cmds.length;
  fijo[1] = n ? 1 : 0;
  fijo[2] = rangos.length;
  fijo[3] = poner(new Uint32Array([rangos.length, init, ...rangos]));
  const todo = new Uint32Array(off);
  todo.set(fijo);
  let o = fijo.length;
  for (const w of extra) { todo.set(w, o); o += w.length; }
  return { args: todo, rangos: rangos.length };
}

// El reemplazo de s: trozos de texto y grupos (& es el 0)
function reemplazo(r) {
  const partes = [];
  let t = '';
  const vaciar = () => { if (t) { partes.push({ k: -1, t }); t = ''; } };
  for (let i = 0; i < r.length; i++) {
    const c = r[i];
    if (c === '&') { vaciar(); partes.push({ k: 0 }); continue; }
    if (c === '\\' && i + 1 < r.length) {
      const d = r[++i];
      if (d >= '0' && d <= '9') { vaciar(); partes.push({ k: +d }); continue; }
      if ('LUElu'.includes(d)) nativoNo(`sed s with \\${d}`);
      t += d === 'n' ? '\n' : d === 't' ? '\t' : d === '\n' ? '\n' : d;
      continue;
    }
    t += c;
  }
  vaciar();
  return partes;
}

// ---------------------------------------------------------------- la orden
// ctx: el de la shell. Devuelve lo mismo que las demás órdenes (shell.js).
export function ordenSed(ctx, args, { variosFicheros }) {
  const guiones = [];
  const ficheros = [];
  let n = false, ere = false, inplace = false, fin = false, separar = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (fin || a === '-' || a[0] !== '-') { ficheros.push(a); continue; }
    if (a === '--') { fin = true; continue; }
    if (a === '--quiet' || a === '--silent') { n = true; continue; }
    if (a === '--regexp-extended') { ere = true; continue; }
    if (a.startsWith('--expression=')) { guiones.push(a.slice(13)); continue; }
    if (a === '--in-place') { inplace = true; continue; }
    if (a.startsWith('--')) nativoNo(`sed ${a}`);
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (c === 'n') n = true;
      else if (c === 'E' || c === 'r') ere = true;
      else if (c === 's') separar = true;
      else if (c === 'u') { /* nada */ }
      else if (c === 'i') { if (j + 1 < a.length) nativoNo('sed -i with a suffix'); inplace = true; }
      else if (c === 'e') {
        let v = a.slice(j + 1);
        if (!v) { k++; if (k >= args.length) falla('option requires an argument -- \'e\'', 1); v = args[k]; }
        guiones.push(v);
        break;
      } else if ('fzlb'.includes(c)) nativoNo(`sed -${c}`);
      else falla(`invalid option -- '${c}'`, 1);
    }
  }
  if (!guiones.length) {
    if (!ficheros.length) falla('Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...', 1);
    guiones.push(ficheros.shift());
  }
  if (separar && !inplace && ficheros.length > 1) nativoNo('sed -s');   // $ y los números, por fichero
  let guion = guiones.join('\n');
  if (guion.startsWith('#n\n') || guion === '#n') n = true;
  const cmds = analizarSed(guion, { ere });
  const { args: a, rangos } = compilarSed(cmds, { ere, n });

  if (inplace) {
    if (!ficheros.length) falla('no input files', 1);
    const trabajos = [];
    let status = 0;
    for (const f of ficheros) {
      const d = ctx.leer(f);
      if (d === null) { status = 2; continue; }
      if (typeof d === 'object') { ctx.err(`sed: couldn't edit ${f}: not a regular file\n`); status = 4; continue; }
      trabajos.push({ in: d, args: a, rangos, out: ctx.fichero(ctx.s.ruta(f)) });
    }
    return { etapas: trabajos.length ? [{ receta: 'sed', trabajos }] : [], host: '', status };
  }
  const v = variosFicheros(ctx, ficheros.length ? ficheros : ['-'], 'sed');
  if (v.d === undefined) return { host: '', status: 2 };
  return { receta: 'sed', trabajo: { in: v.d, args: a, rangos }, cap: 0, pre: v.pre, status: v.status };
}

// ---------------------------------------------------------------- sed entero en el anfitrión
// El mismo guion (analizarSed en modo anf) interpretado aquí, línea a línea, para lo que la GPU todavía no
// hace. Todo va en latin1 (un carácter por byte), como GNU sed con LC_ALL=C.
const dec16 = new TextDecoder('utf-16le', { ignoreBOM: true });
const latin1 = (b) => (b.length < 64 ? String.fromCharCode(...b) : dec16.decode(Uint16Array.from(b)));
const deLatin1 = (s) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
const L1 = (s) => latin1(aBytes(s));          // texto de la shell → latin1
const aShell = (s) => aTexto(deLatin1(s));    // latin1 → texto de la shell (los bytes, tal cual)
const mayus = (t) => t.replace(/[a-z]+/g, (x) => x.toUpperCase());   // solo ASCII (LC_ALL=C)
const minus = (t) => t.replace(/[A-Z]+/g, (x) => x.toLowerCase());

// Expresión de sed (BRE o ERE de GNU) → fuente de una RegExp de JS
const CLASES = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: ' \\t\\n\\r\\f\\v', blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~', print: ' -~', graph: '!-~', cntrl: '\\x00-\\x1f\\x7f', xdigit: '0-9A-Fa-f' };
const literal = (c) => (/[\\^$.*+?()[\]{}|/-]/.test(c) ? '\\' + c : c === '\n' ? '\\n' : c);
export function reSed(src, ere) {
  let o = '', i = 0;
  const n = src.length;
  let inicio = true;   // donde * es literal (BRE) y ^ es ancla
  const intervalo = (cuerpo) => { const m = /^(\d*)(,?)(\d*)$/.exec(cuerpo); if (!m) falla('Invalid content of \\{\\}', 1); return '{' + (m[1] || '0') + m[2] + m[3] + '}'; };
  while (i < n) {
    const c = src[i];
    if (c === '[') {
      let j = i + 1, neg = false, cl = '';
      if (src[j] === '^') { neg = true; j++; }
      if (src[j] === ']') { cl += '\\]'; j++; }
      while (j < n && src[j] !== ']') {
        if (src[j] === '[' && src[j + 1] === ':') {
          const k = src.indexOf(':]', j + 2);
          if (k < 0) { cl += '\\['; j++; continue; }
          const nom = src.slice(j + 2, k);
          if (!(nom in CLASES)) falla('Invalid character class name', 1);
          cl += CLASES[nom];
          j = k + 2;
          continue;
        }
        if (src[j] === '[' && (src[j + 1] === '=' || src[j + 1] === '.')) {
          const k = src.indexOf(src[j + 1] + ']', j + 2);
          if (k > 0) { cl += src.slice(j + 2, k).replace(/[\\\]^-]/g, '\\$&'); j = k + 2; continue; }
        }
        if (src[j] === '\\' && j + 1 < n) {   // GNU: \n, \t… dentro de [ ]; si no, la barra es literal
          const e = escapeTexto(src, j + 1);
          if (e) { cl += literal(e.c); j = e.fin; continue; }
          if (src[j + 1] === '\\') { cl += '\\\\'; j += 2; continue; }
          if (src[j + 1] === ']') { cl += '\\\\'; j++; continue; }
        }
        const x = src[j];
        cl += x === '\\' || x === '[' || x === '^' || x === ']' ? '\\' + x : x === '\n' ? '\\n' : x;
        j++;
      }
      if (j >= n) falla('unterminated address regex', 1);
      o += (neg ? '[^' : '[') + cl + ']';
      i = j + 1;
      inicio = false;
      continue;
    }
    if (c === '\\') {
      const d = src[i + 1];
      i += 2;
      if (d === undefined) falla('Trailing backslash', 1);
      if (!ere && d === '(') { o += '('; inicio = true; continue; }
      if (!ere && d === ')') { o += ')'; inicio = false; continue; }
      if (!ere && d === '|') { o += '|'; inicio = true; continue; }
      if (!ere && d === '{') {
        const k = src.indexOf('\\}', i);
        if (k < 0) falla('Unmatched \\{', 1);
        o += inicio ? '\\{' + src.slice(i, k) + '\\}' : intervalo(src.slice(i, k));
        i = k + 2;
        continue;
      }
      if (!ere && (d === '+' || d === '?')) { o += inicio ? '\\' + d : d; continue; }
      inicio = false;
      if (d === '<') { o += '\\b(?=\\w)'; continue; }
      if (d === '>') { o += '\\b(?<=\\w)'; continue; }
      if (d === '`') { o += '(?<![\\s\\S])'; continue; }
      if (d === "'") { o += '(?![\\s\\S])'; continue; }
      if (d === 's') { o += '[ \\t\\n\\r\\f\\v]'; continue; }
      if (d === 'S') { o += '[^ \\t\\n\\r\\f\\v]'; continue; }
      if ('bBwW'.includes(d) || /[1-9]/.test(d)) { o += '\\' + d; continue; }
      const e = escapeTexto(src, i - 1);
      if (e) { o += literal(e.c); i = e.fin; continue; }
      o += literal(d);
      continue;
    }
    if (c === '\n') { o += '\\n'; i++; inicio = false; continue; }
    if (ere) {
      if (c === '(') { o += '('; inicio = true; i++; continue; }
      if (c === '|') { o += '|'; inicio = true; i++; continue; }
      if (c === '^') { o += '^'; inicio = true; i++; continue; }
      if ((c === '*' || c === '+' || c === '?') && inicio) { o += '\\' + c; i++; inicio = false; continue; }
      if (c === '{') {
        const m = /^\{(\d*,?\d*)\}/.exec(src.slice(i));
        if (m && !inicio) { o += intervalo(m[1]); i += m[0].length; continue; }
        o += '\\{'; i++; inicio = false; continue;
      }
      o += c === '/' ? '\\/' : c === '}' ? '\\}' : c;
      inicio = false;
      i++;
      continue;
    }
    // BRE
    if (c === '^') { o += inicio ? '^' : '\\^'; i++; continue; }
    if (c === '$') {
      const fin = i + 1 === n || src.startsWith('\\)', i + 1) || src.startsWith('\\|', i + 1);
      o += fin ? '$' : '\\$'; i++; inicio = false; continue;
    }
    if (c === '*') { o += inicio ? '\\*' : '*'; i++; inicio = false; continue; }
    o += c === '.' ? '.' : literal(c);
    inicio = false;
    i++;
  }
  return o;
}

// El reemplazo de s en el anfitrión: texto, grupos (& es el 0) y los cambios de caja \L \U \l \u \E
function reemplazoAnf(r) {
  const partes = [];
  let t = '';
  const vaciar = () => { if (t) { partes.push({ t }); t = ''; } };
  for (let i = 0; i < r.length; i++) {
    const c = r[i];
    if (c === '&') { vaciar(); partes.push({ k: 0 }); continue; }
    if (c === '\\' && i + 1 < r.length) {
      const d = r[i + 1];
      if (d >= '0' && d <= '9') { vaciar(); partes.push({ k: +d }); i++; continue; }
      if ('LUElu'.includes(d)) { vaciar(); partes.push({ caso: d }); i++; continue; }
      if (d === '\n') { t += '\n'; i++; continue; }
      const e = escapeTexto(r, i + 1);
      if (e) { t += e.c; i = e.fin - 1; continue; }
      t += d; i++;
      continue;
    }
    t += c;
  }
  vaciar();
  return partes;
}

const FIN = 0, BORRAR = 1, OTRA = 2, SALIR = 3, SALIR_YA = 4;

class SedAnf {
  constructor(u, cmds, o) {
    Object.assign(this, { u, cmds, o });
    this.sep = o.z ? '\0' : '\n';
    this.PS = ''; this.HS = '';
    this.res = new Map();          // expresiones compiladas
    this.ultimaRE = null;
    this.rangos = new Map();
    this.cola = [];                // a, r, R: al acabar el ciclo
    this.t = false;                // hubo sustitución (para t y T)
    this.salidas = new Map();      // w: fichero → {out, falta}
    this.leidos = new Map();       // r, R: fichero → {texto, p}
    this.main = { out: '', falta: false };
    this.dest = this.main;         // con -i, el fichero que se está editando
    this.cod = 0;
    for (const c of cmds) {
      const f = c.op === 'w' || c.op === 'W' ? c.fichero : c.op === 's' && c.w ? c.w : null;
      if (f && f !== '/dev/stdout' && f !== '/dev/stderr' && !this.salidas.has(f)) this.salidas.set(f, { out: '', falta: false });
    }
  }
  regex(re, icase, multi) {
    if (re === '') { if (!this.ultimaRE) falla('no previous regular expression', 1); return this.ultimaRE; }
    const k = (icase ? 'i' : '') + (multi ? 'm' : '') + '\0' + re;
    let r = this.res.get(k);
    if (!r) {
      try { r = new RegExp(reSed(re, this.o.ere), 'gs' + (icase ? 'i' : '') + (multi ? 'm' : '')); } catch (e) { if (e.status) throw e; falla(`-e expression #1, char 0: ${e.message}`, 1); }
      this.res.set(k, r);
    }
    this.ultimaRE = r;
    return r;
  }
  // salida: lo que falte del salto de la última línea (si no lo llevaba) y luego el texto
  escribir(d, t) {
    if (d === 'err') { this.u.err(aShell(t)); return; }
    if (d.falta) { d.out += this.sep; d.falta = false; }
    d.out += t;
  }
  escribirPS(d, t, entero) {
    if (d === 'err') { this.u.err(aShell(t + this.sep)); return; }
    this.escribir(d, t);
    if (entero) d.out += this.sep; else d.falta = true;
  }
  destino(f) { return f === '/dev/stdout' ? this.dest : f === '/dev/stderr' ? 'err' : this.salidas.get(f); }
  *fichero(f) {   // r y R: el contenido (latin1), o null
    if (this.leidos.has(f)) return this.leidos.get(f);
    let x = null;
    const w = this.salidas.get(f);
    if (w) x = { texto: w.out, p: 0 };
    else if (f === '/dev/stdin' || f === '-') x = { texto: latin1(this.u.entradaBytes()), p: 0 };
    else {
      const nd = this.u.fs.get(this.u.ruta(f));
      if (nd?.t === 'f') x = { texto: latin1(yield* this.u.leerBytes(f)), p: 0 };
    }
    this.leidos.set(f, x);
    return x;
  }
  *shell(orden) {
    if (!this.u.shell) nativoNo('sed e');
    const r = yield* this.u.shell(aShell(orden));
    return L1(r.out);
  }
  volcarCola() {
    for (const x of this.cola) {
      if (x.t !== undefined) this.escribir(this.dest, x.t);
      else if (x.f) { if (x.f.texto) this.escribir(this.dest, x.f.texto); }
    }
    this.cola = [];
  }
  ultima() { return this.r >= this.fin - 1; }
  // la siguiente línea; false si no hay más
  leer() {
    if (this.r + 1 >= this.fin) return false;
    this.volcarCola();
    this.r++;
    const x = this.recs[this.r];
    this.linea++;
    this.entero = x.entero;
    this.t = false;
    return x;
  }
  una(a) {
    switch (a.t) {
      case 1: return this.linea === a.a;
      case 2: return this.ultima();
      case 3: { const re = this.regex(a.re, a.icase, a.multi); re.lastIndex = 0; return re.test(this.PS); }
      case 4: return a.b <= 0 ? this.linea === a.a : this.linea >= a.a && (this.linea - a.a) % a.b === 0;
      default: return false;
    }
  }
  direccion(c, k) {
    if (!c.a1) return !c.neg;
    let r;
    if (!c.a2) r = this.una(c.a1);
    else {
      let st = this.rangos.get(k);
      if (!st) { st = { on: c.a1.t === 5, fin: 0 }; this.rangos.set(k, st); }
      const a2 = c.a2;
      if (!st.on) {
        if (c.a1.t === 5 || !this.una(c.a1)) r = false;
        else {
          r = true;
          if (a2.t === 1) { if (this.linea < a2.a) { st.on = true; st.fin = a2.a; } }
          else if (a2.t === 6) { if (a2.a > 0) { st.on = true; st.fin = this.linea + a2.a; } }
          else if (a2.t === 7) { const f = a2.a > 0 ? Math.ceil(this.linea / a2.a) * a2.a : this.linea; if (f > this.linea) { st.on = true; st.fin = f; } }
          else st.on = true;
        }
      } else if (a2.t === 1 || a2.t === 6 || a2.t === 7) {
        r = this.linea <= st.fin;
        if (this.linea >= st.fin) st.on = false;
      } else { r = true; if (this.una(a2)) st.on = false; }
      c.activo = st.on;
    }
    return r !== c.neg;
  }
  sustituir(c) {
    const re = this.regex(c.re, c.icase, c.multi);
    if (c.partes === undefined) {
      c.partes = reemplazoAnf(c.repl);
      const ngr = new RegExp(re.source + '|').exec('').length - 1;
      for (const p of c.partes) if (p.k > ngr) falla(`-e expression #1, char 0: invalid reference \\${p.k} on \`s' command's RHS`, 1);
    }
    const ps = this.PS;
    let n = 0, pos = 0, copiado = 0, res = '', hecho = false, finAnt = -1;
    while (pos <= ps.length) {
      re.lastIndex = pos;
      const m = re.exec(ps);
      if (!m) break;
      const ini = m.index, fin = ini + m[0].length;
      if (fin === ini && ini === finAnt) { pos = ini + 1; continue; }   // vacía justo tras la anterior: no cuenta
      n++;
      if (n >= c.n) {
        res += ps.slice(copiado, ini) + this.reemplazar(c.partes, m);
        copiado = fin;
        hecho = true;
        if (!c.g) break;
      }
      finAnt = fin;
      pos = fin === ini ? fin + 1 : fin;
    }
    if (!hecho) return false;
    this.PS = res + ps.slice(copiado);
    return true;
  }
  reemplazar(partes, m) {
    let out = '', modo = null, uno = null;
    for (const p of partes) {
      if (p.caso) {
        if (p.caso === 'l' || p.caso === 'u') uno = p.caso;
        else { modo = p.caso === 'E' ? null : p.caso; uno = null; }
        continue;
      }
      let t = p.k !== undefined ? m[p.k] ?? '' : p.t;
      if (!t) continue;
      if (modo === 'U') t = mayus(t); else if (modo === 'L') t = minus(t);
      if (uno) { t = (uno === 'u' ? mayus(t[0]) : minus(t[0])) + t.slice(1); uno = null; }
      out += t;
    }
    return out;
  }
  lista(ancho) {   // l: lo que no se ve, escapado, y cortado a `ancho`
    const W = ancho ?? this.o.l;
    let out = '', col = 0;
    for (let i = 0; i < this.PS.length; i++) {
      const v = this.PS.charCodeAt(i);
      let r;
      if (v === 92) r = '\\\\';
      else if (v >= 32 && v < 127) r = this.PS[i];
      else r = { 7: '\\a', 8: '\\b', 12: '\\f', 10: '\\n', 13: '\\r', 9: '\\t', 11: '\\v' }[v] ?? '\\' + v.toString(8).padStart(3, '0');
      if (W > 0 && col + r.length > W - 1) { out += '\\\n'; col = 0; }
      out += r;
      col += r.length;
    }
    return out + '$\n';
  }
  // Un ciclo: las órdenes sobre PS. Devuelve FIN, BORRAR, OTRA (D: otra vuelta sin leer), SALIR o SALIR_YA.
  *programa() {
    const cmds = this.cmds;
    for (let pc = 0; pc < cmds.length; pc++) {
      const c = cmds[pc];
      if (c.op === '}') continue;
      const ok = this.direccion(c, pc);
      if (c.op === '{') { if (!ok) pc = c.fin - 1; continue; }
      if (!ok) continue;
      switch (c.op) {
        case '=': this.escribir(this.dest, this.linea + '\n'); break;
        case 'a': this.cola.push({ t: c.texto + '\n' }); break;
        case 'i': this.escribir(this.dest, c.texto + '\n'); break;
        case 'c':
          if (!c.a2 || c.neg || !c.activo) this.escribir(this.dest, c.texto + '\n');
          return BORRAR;
        case 'd': return BORRAR;
        case 'D': {
          const k = this.PS.indexOf(this.sep);
          if (k < 0) return BORRAR;
          this.PS = this.PS.slice(k + 1);
          return OTRA;
        }
        case 'p': this.escribirPS(this.dest, this.PS, this.entero); break;
        case 'P': { const k = this.PS.indexOf(this.sep); this.escribirPS(this.dest, k < 0 ? this.PS : this.PS.slice(0, k), k >= 0 || this.entero); break; }
        case 'l': this.escribir(this.dest, this.lista(c.ancho)); break;
        case 'n': {
          if (this.r + 1 >= this.fin) return this.o.posix ? BORRAR : FIN;
          if (!this.o.n) this.escribirPS(this.dest, this.PS, this.entero);
          this.PS = this.leer().t;
          break;
        }
        case 'N': {
          if (this.r + 1 >= this.fin) return this.o.posix ? BORRAR : FIN;
          this.PS += this.sep + this.leer().t;
          break;
        }
        case 'g': this.PS = this.HS; break;
        case 'G': this.PS += this.sep + this.HS; break;
        case 'h': this.HS = this.PS; break;
        case 'H': this.HS += this.sep + this.PS; break;
        case 'x': [this.PS, this.HS] = [this.HS, this.PS]; break;
        case 'z': this.PS = ''; break;
        case 'F': this.escribir(this.dest, this.recs[this.r].f + '\n'); break;
        case 'q': this.cod = c.cod ?? 0; return SALIR;
        case 'Q': this.cod = c.cod ?? 0; return SALIR_YA;
        case 'b': pc = c.salto - 1; break;
        case 't': if (this.t) { this.t = false; pc = c.salto - 1; } break;
        case 'T': if (!this.t) pc = c.salto - 1; else this.t = false; break;
        case 'y': { let r = ''; for (let i = 0; i < this.PS.length; i++) r += String.fromCharCode(c.mapa[this.PS.charCodeAt(i)] ?? this.PS.charCodeAt(i)); this.PS = r; break; }
        case 'r': { const f = yield* this.fichero(c.fichero); if (f) this.cola.push({ f }); break; }
        case 'R': {
          const f = yield* this.fichero(c.fichero);
          if (f && f.p < f.texto.length) {
            let k = f.texto.indexOf('\n', f.p);
            k = k < 0 ? f.texto.length : k + 1;
            const l = f.texto.slice(f.p, k);
            f.p = k;
            this.cola.push({ t: l.endsWith('\n') ? l : l + '\n' });
          }
          break;
        }
        case 'w': { const d = this.destino(c.fichero); this.escribirPS(d, this.PS, this.entero); break; }
        case 'W': { const d = this.destino(c.fichero); const k = this.PS.indexOf(this.sep); this.escribirPS(d, k < 0 ? this.PS : this.PS.slice(0, k), k >= 0 || this.entero); break; }
        case 'e':
          if (c.orden) this.escribir(this.dest, yield* this.shell(c.orden));
          else { const r = yield* this.shell(this.PS); this.PS = r.endsWith('\n') ? r.slice(0, -1) : r; }
          break;
        case 's': {
          if (!this.sustituir(c)) break;
          this.t = true;
          if (c.e) { const r = yield* this.shell(this.PS); this.PS = r.endsWith('\n') ? r.slice(0, -1) : r; }
          if (c.p) this.escribirPS(this.dest, this.PS, this.entero);
          if (c.w) this.escribirPS(this.destino(c.w), this.PS, this.entero);
          break;
        }
        default: break;   // v, #
      }
    }
    return FIN;
  }
  // recs: las líneas {t, entero, f, fi}; grupos: [ini, fin) de cada fichero que va aparte (-s, -i)
  *correr(recs, grupos, alAcabarGrupo) {
    this.recs = recs;
    for (const [ini, fin, fi] of grupos) {
      this.r = ini - 1; this.fin = fin; this.linea = 0;
      if (this.o.i !== null) this.dest = { out: '', falta: false };
      let salir = false;
      while (!salir) {
        const x = this.leer();
        if (!x) break;
        this.PS = x.t;
        for (;;) {
          const r = yield* this.programa();
          if (r === OTRA) continue;
          if (r === FIN || r === SALIR) { if (!this.o.n) this.escribirPS(this.dest, this.PS, this.entero); }
          if (r === SALIR_YA) this.cola = []; else this.volcarCola();
          if (r === SALIR || r === SALIR_YA) salir = true;
          break;
        }
      }
      this.volcarCola();
      if (alAcabarGrupo) yield* alAcabarGrupo(fi, this.dest.out);
      if (salir) return true;
    }
    return false;
  }
}

// sed en el anfitrión: function* (u, args), como las órdenes de utiles.js
export function* sedAnf(u, args) {
  const o = { n: false, ere: false, i: null, s: false, z: false, l: 70, posix: false, sandbox: false };
  const piezas = [];   // los guiones (-e, -f), en orden
  const ficheros = [];
  const LARGAS = ['quiet', 'silent', 'expression', 'file', 'regexp-extended', 'in-place', 'separate', 'null-data', 'zero-terminated',
    'line-length', 'unbuffered', 'binary', 'follow-symlinks', 'posix', 'sandbox', 'debug', 'help', 'version'];
  const conValor = (c, a, j, k) => { let v = a.slice(j + 1); if (!v) { k++; if (k >= args.length) falla(`option requires an argument -- '${c}'`, 1); v = args[k]; } return [v, k]; };
  let fin = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (fin || a === '-' || a[0] !== '-') { ficheros.push(a); continue; }
    if (a === '--') { fin = true; continue; }
    if (a.startsWith('--')) {
      const q = a.indexOf('=');
      const nom0 = q < 0 ? a.slice(2) : a.slice(2, q);
      let val = q < 0 ? null : a.slice(q + 1);
      const cands = LARGAS.filter((x) => x.startsWith(nom0));
      const nom = cands.includes(nom0) ? nom0 : cands.length === 1 ? cands[0] : null;
      if (!nom) falla(`unrecognized option '${a}'`, 1);
      const pide = () => { if (val === null) { k++; if (k >= args.length) falla(`option '--${nom}' requires an argument`, 1); val = args[k]; } return val; };
      switch (nom) {
        case 'quiet': case 'silent': o.n = true; break;
        case 'expression': piezas.push({ t: pide() }); break;
        case 'file': piezas.push({ f: pide() }); break;
        case 'regexp-extended': o.ere = true; break;
        case 'in-place': o.i = val ?? ''; break;
        case 'separate': o.s = true; break;
        case 'null-data': case 'zero-terminated': o.z = true; break;
        case 'line-length': o.l = Number(pide()); break;
        case 'posix': o.posix = true; break;
        case 'sandbox': o.sandbox = true; break;
        case 'help': u.out('Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...\n'); return u.st(0);
        case 'version': u.out('sed (GNU sed) 4.10\n'); return u.st(0);
        default: break;
      }
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (c === 'n') o.n = true;
      else if (c === 'E' || c === 'r') o.ere = true;
      else if (c === 's') o.s = true;
      else if (c === 'z') o.z = true;
      else if (c === 'u' || c === 'b') { /* nada */ }
      else if (c === 'i') { o.i = a.slice(j + 1); break; }
      else if (c === 'e' || c === 'f' || c === 'l') {
        const [v, k2] = conValor(c, a, j, k);
        k = k2;
        if (c === 'e') piezas.push({ t: v }); else if (c === 'f') piezas.push({ f: v });
        else { if (!/^\d+$/.test(v)) falla(`invalid line length: ${v}`, 1); o.l = Number(v); }
        break;
      } else falla(`invalid option -- '${c}'`, 1);
    }
  }
  if (!piezas.length) {
    if (!ficheros.length) { u.err('Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...\n'); return u.st(1); }
    piezas.push({ t: ficheros.shift() });
  }
  const trozos = [];
  for (const p of piezas) {
    let t;
    if (p.t !== undefined) t = L1(p.t);
    else {
      if (p.f === '-') t = latin1(u.entradaBytes());
      else {
        const nd = u.fs.get(u.ruta(p.f));
        if (!nd || nd.t !== 'f') { u.err(`sed: couldn't open file ${p.f}: No such file or directory\n`); return u.st(1); }
        t = latin1(yield* u.leerBytes(p.f));
      }
      if (t.endsWith('\n')) t = t.slice(0, -1);
    }
    trozos.push(t);
  }
  const guion = trozos.join('\n');
  if (guion.startsWith('#n\n') || guion === '#n') o.n = true;
  const cmds = analizarSed(guion, { ere: o.ere, anf: true });
  if (o.sandbox && cmds.some((c) => 'erwRW'.includes(c.op) || c.e || c.w)) falla('-e expression #1, char 0: e/r/w commands disabled in sandbox mode', 1);
  if (o.i !== null) {
    o.s = true;
    if (!ficheros.length) falla('no input files', 1);   // GNU: «sed: no input files», 1... (4 en algunas)
  }
  // la entrada: todas las líneas; con -s/-i, un grupo por fichero
  const sep = o.z ? '\0' : '\n';
  const recs = [], grupos = [];
  let st = 0;
  const lista = ficheros.length ? ficheros : ['-'];
  for (let fi = 0; fi < lista.length; fi++) {
    const f = lista[fi];
    let b;
    if (f === '-' && o.i === null) b = u.entradaBytes();
    else {
      const nd = u.fs.get(u.ruta(f));
      if (!nd) { u.err(`sed: can't read ${f}: No such file or directory\n`); st = 2; continue; }
      if (nd.t === 'd') { u.err(o.i !== null ? `sed: couldn't edit ${f}: not a regular file\n` : `sed: read error on ${f}: Is a directory\n`); st = o.i !== null ? 4 : 2; continue; }
      if (nd.t === 'c') { if (nd.dev === 'null') b = new Uint8Array(0); else falla(`${f}: endless input (use head -c N ${f})`, 4); }
      else b = yield* u.leerBytes(f);
    }
    const t = latin1(b);
    const ini = recs.length;
    if (t.length) {
      const ls = t.split(sep);
      const entero = ls[ls.length - 1] === '';
      if (entero) ls.pop();
      ls.forEach((l, k) => recs.push({ t: l, entero: entero || k < ls.length - 1, f, fi }));
    }
    if (o.s) grupos.push([ini, recs.length, fi]);
  }
  if (!o.s) grupos.push([0, recs.length, -1]);
  const S = new SedAnf(u, cmds, o);
  const editar = o.i !== null ? function* (fi, out) {
    const f = lista[fi];
    if (o.i) {   // la copia: el sufijo, o el nombre con * cambiado por el del fichero
      const base = f.slice(f.lastIndexOf('/') + 1);
      const copia = o.i.includes('*') ? (o.i.includes('/') ? '' : f.slice(0, f.lastIndexOf('/') + 1)) + o.i.replace(/\*/g, base) : f + o.i;
      yield* u.escribir(u.ruta(copia), aShell(latin1(yield* u.leerBytes(f))), false);
    }
    yield* u.escribir(u.ruta(f), aShell(out), false);
  } : null;
  yield* S.correr(recs, grupos, editar);
  if (S.main.out) u.out(aShell(S.main.out));
  for (const [f, d] of S.salidas) yield* u.escribir(u.ruta(f), aShell(d.out), false);
  return u.st(S.cod || st);
}
