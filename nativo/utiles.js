// Órdenes que hace el anfitrión (el intérprete de cada sesión, bash.js): las que todavía no van en la GPU,
// y las opciones de las de la GPU que esta aún no sabe hacer (la shell las manda aquí sola: anfitrion()).
// Cada una es un generador: lee ficheros y ejecuta órdenes pidiéndoselo a la ronda (yield), como bash.js.
//   u: { n, fs, ruta(p), cwd, out(t), err(t), st(n), entrada(), entradaBytes(), *leer(f), *leerBytes(f),
//        *escribir(ruta, texto, mas), *correr(argv), hijos(ruta) }
import { falla, nativoNo, enc, dec, aBytes, aTexto } from './comun.js';
import { awkAnf, sprintf } from './awk.js';
import { TEXTO } from './ord-texto.js';
import { FICHEROS, prohibido } from './ord-ficheros.js';
import { BYTES } from './ord-bytes.js';
import { SISTEMA } from './ord-sistema.js';
import { OPCIONES } from './ord-opciones.js';

// Las que solo hace el anfitrión (las demás van a la GPU salvo que esta diga «todavía no»)
export const SOLO_ANFITRION = new Set(['xargs', 'tee', 'find', 'stat', 'cmp', 'diff', 'comm', 'join',
  'od', 'split']);

// ---------------------------------------------------------------- ayudas
const lineasDe = (t) => { const ls = t.split('\n'); if (ls[ls.length - 1] === '') ls.pop(); return ls; };
const acabaBien = (t) => t === '' || t.endsWith('\n');
const latin1 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };

// Opciones cortas y largas: spec = { letra: 'valor' | true }, largas = { nombre: letra }
function opts(u, args, spec, largas = {}, { numeroSolo = null } = {}) {
  const o = {}, op = [];
  let fin = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (fin || a === '-' || a[0] !== '-' || a.length < 2) { op.push(a); continue; }
    if (a === '--') { fin = true; continue; }
    if (numeroSolo && /^-\d+$/.test(a)) { o[numeroSolo] = a.slice(1); continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('=');
      const nom = i < 0 ? a.slice(2) : a.slice(2, i);
      const c = largas[nom];
      if (!c) falla(`unrecognized option '${a}'`, u.n === 'diff' || u.n === 'cmp' ? 2 : 1);
      if (spec[c] === 'valor') {
        let v = i < 0 ? args[++k] : a.slice(i + 1);
        if (v === undefined) falla(`option '--${nom}' requires an argument`);
        add(o, c, v);
      } else o[c] = true;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (!(c in spec)) falla(`invalid option -- '${c}'`, u.n === 'diff' || u.n === 'cmp' || u.n === 'grep' ? 2 : 1);
      if (spec[c] === 'valor') {
        let v = a.slice(j + 1);
        if (!v) { k++; if (k >= args.length) falla(`option requires an argument -- '${c}'`, u.n === 'grep' ? 2 : 1); v = args[k]; }
        add(o, c, v);
        break;
      }
      o[c] = true;
    }
  }
  return { o, op };
}
// la última vale; todas, en o._c (las que se juntan: grep -e, sort -k…)
function add(o, c, v) { o[c] = v; (o['_' + c] ??= []).push(v); }
const lista = (o, c) => o['_' + c] ?? [];

// Un fichero (o '-') como texto; null si no se puede (el error, como GNU)
function* texto(u, f, { msg = null } = {}) {
  if (f === '-') return u.entrada();
  const nd = u.fs.get(u.ruta(f));
  if (!nd) { u.err(msg ? msg(f, 'No such file or directory') : `${u.n}: ${f}: No such file or directory\n`); return null; }
  if (nd.t === 'd') { u.err(msg ? msg(f, 'Is a directory') : `${u.n}: ${f}: Is a directory\n`); return null; }
  if (nd.t === 'c') { if (nd.dev === 'null') return ''; falla(`${f}: endless input (use head -c N ${f})`); }
  return yield* u.leer(f);
}
function* bytes(u, f, opts2) {
  if (f === '-') return u.entradaBytes();
  const nd = u.fs.get(u.ruta(f));
  if (!nd) { u.err(opts2?.msg ? opts2.msg(f, 'No such file or directory') : `${u.n}: ${f}: No such file or directory\n`); return null; }
  if (nd.t === 'd') { u.err(opts2?.msg ? opts2.msg(f, 'Is a directory') : `${u.n}: ${f}: Is a directory\n`); return null; }
  if (nd.t === 'c') { if (nd.dev === 'null') return new Uint8Array(0); falla(`${f}: endless input (use head -c N ${f})`); }
  return yield* u.leerBytes(f);
}
function entero(u, v, que = 'number') {
  if (!/^[-+]?\d+$/.test(String(v))) falla(`invalid ${que}: '${v}'`);
  return Number(v);
}
function escapesC(s) {
  return s.replace(/\\(n|t|r|\\|0|a|b|f|v)/g, (_, c) => ({ n: '\n', t: '\t', r: '\r', '\\': '\\', 0: '', a: '\x07', b: '\b', f: '\f', v: '\v' }[c]));
}

// ---------------------------------------------------------------- expresiones regulares POSIX → JS
const CLASES = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: ' \\t\\n\\r\\f\\v', blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~', print: ' -~', graph: '!-~', cntrl: '\\x00-\\x1f\\x7f', xdigit: '0-9A-Fa-f' };
const PAL = 'A-Za-z0-9_';
export function posixRe(src, ere) {
  let o = '', i = 0;
  const n = src.length;
  let alInicio = true;   // donde ^ es ancla y * es literal (BRE)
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
          if (!(nom in CLASES)) falla(`Invalid character class name`, 2);
          cl += CLASES[nom];
          j = k + 2;
          continue;
        }
        if (src[j] === '[' && (src[j + 1] === '=' || src[j + 1] === '.')) {
          const fin = src[j + 1] + ']';
          const k = src.indexOf(fin, j + 2);
          if (k > 0) { cl += src.slice(j + 2, k).replace(/[\\\]^-]/g, '\\$&'); j = k + 2; continue; }
        }
        const x = src[j];
        cl += x === '\\' || x === '[' || x === '^' ? '\\' + x : x;
        j++;
      }
      if (j >= n) falla('Unmatched [, [^, [:, [., or [=', 2);
      o += (neg ? '[^' : '[') + cl + ']';
      i = j + 1;
      alInicio = false;
      continue;
    }
    if (c === '\\') {
      const d = src[i + 1];
      i += 2;
      if (d === undefined) falla('Trailing backslash', 2);
      if (!ere && '(){}|+?'.includes(d)) { o += d; alInicio = d === '(' || d === '|'; continue; }
      if (d === '<') { o += `(?<![${PAL}])(?=[${PAL}])`; continue; }
      if (d === '>') { o += `(?<=[${PAL}])(?![${PAL}])`; continue; }
      if (d === '`') { o += '^'; continue; }
      if (d === "'") { o += '$'; continue; }
      if ('bBwWsS'.includes(d) || /[1-9]/.test(d)) { o += '\\' + d; alInicio = false; continue; }
      if (d === 'n') { o += '\\n'; continue; }
      o += /[A-Za-z0-9]/.test(d) ? d : '\\' + d;
      alInicio = false;
      continue;
    }
    if (ere) {
      if (c === '{' && !/^\{\d+(,\d*)?\}/.test(src.slice(i))) { o += '\\{'; i++; continue; }
      if ((c === '*' || c === '+' || c === '?') && alInicio) { o += '\\' + c; i++; continue; }
      o += c === '/' ? '\\/' : c;
      alInicio = c === '(' || c === '|';
      i++;
      continue;
    }
    // BRE
    if (c === '^') { o += alInicio ? '^' : '\\^'; i++; continue; }
    if (c === '$') {
      const fin = i + 1 === n || src.startsWith('\\)', i + 1) || src.startsWith('\\|', i + 1);
      o += fin ? '$' : '\\$'; i++; alInicio = false; continue;
    }
    if (c === '*' && alInicio) { o += '\\*'; i++; alInicio = false; continue; }
    if ('(){}|+?/.'.includes(c)) { o += c === '.' ? '.' : '\\' + c; i++; alInicio = false; continue; }
    o += c;
    alInicio = false;
    i++;
  }
  return o;
}

// ---------------------------------------------------------------- grep
// --color de grep: fuera de los argumentos. pedido: que salgan aunque no vaya a la pantalla
export function colorGrep(args, tty) {
  let cuando = 'auto', cambia = false;
  const r = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { r.push(...args.slice(k)); break; }
    const m = /^--colou?r(?:=(.*))?$/s.exec(a);
    if (!m) { r.push(a); if (/^-[a-zA-Z]*[efmABCdD]$/.test(a) && k + 1 < args.length) r.push(args[++k]); continue; }
    cambia = true;
    const v = m[1] ?? 'auto';
    cuando = ['always', 'yes', 'force'].includes(v) ? 'always' : ['never', 'no', 'none'].includes(v) ? 'never' : ['auto', 'tty', 'if-tty'].includes(v) ? 'auto' : null;
    if (cuando === null) falla("Usage: grep [OPTION]... PATTERNS [FILE]...\nTry 'grep --help' for more information.", 2);
  }
  return { args: cambia ? r : args, color: cuando === 'always' || (cuando === 'auto' && !!tty), pedido: cuando === 'always' };
}
const cGrep = (c, t) => `\x1b[${c}m\x1b[K${t}\x1b[m\x1b[K`;

function* grep(u, args0) {
  const { args, color } = colorGrep(args0, u.tty);
  const { o, op } = opts(u, args, { E: 1, F: 1, G: 1, P: 1, i: 1, y: 1, v: 1, c: 1, n: 1, o: 1, w: 1, x: 1, l: 1, L: 1, h: 1, H: 1, q: 1, s: 1,
    r: 1, R: 1, b: 1, a: 1, I: 1, z: 1, m: 'valor', A: 'valor', B: 'valor', C: 'valor', e: 'valor', f: 'valor', U: 1,
    T: 1, Z: 1, u: 1, d: 'valor', D: 'valor', K: 'valor', J: 'valor', Q: 'valor', N: 'valor', W: 'valor' },
  { 'extended-regexp': 'E', 'fixed-strings': 'F', 'basic-regexp': 'G', 'perl-regexp': 'P', 'ignore-case': 'i', 'invert-match': 'v', count: 'c',
    'line-number': 'n', 'only-matching': 'o', 'word-regexp': 'w', 'line-regexp': 'x', 'files-with-matches': 'l', 'files-without-match': 'L',
    'no-filename': 'h', 'with-filename': 'H', quiet: 'q', silent: 'q', 'no-messages': 's', recursive: 'r', 'dereference-recursive': 'R',
    'byte-offset': 'b', text: 'a', 'max-count': 'm', 'after-context': 'A', 'before-context': 'B', context: 'C', regexp: 'e', file: 'f',
    binary: 'U', 'initial-tab': 'T', null: 'Z', 'null-data': 'z', 'line-buffered': 'u', directories: 'd', devices: 'D',
    include: 'K', exclude: 'J', 'exclude-dir': 'Q', label: 'N', 'binary-files': 'W' }, { numeroSolo: 'C' });
  // --binary-files (y -a, -I): binary (por defecto), text, without-match
  const binarios = o.a ? 'text' : o.I ? 'without-match' : o.W ?? 'binary';
  if (!['binary', 'text', 'without-match'].includes(binarios)) { u.err('grep: unknown binary-files type\n'); return u.st(2); }
  if (o.d !== undefined && !['read', 'skip', 'recurse'].includes(o.d)) { u.err('grep: invalid argument ‘' + o.d + '’ for ‘--directories’\n'); return u.st(2); }
  if (o.d === 'recurse') o.r = true;
  let pats = [...lista(o, 'e')];
  for (const f of lista(o, 'f')) { const t = yield* texto(u, f); if (t === null) return u.st(2); pats.push(...lineasDe(t)); }
  let ops = op;
  if (!o.e && !o.f) { if (!ops.length) { u.err('Usage: grep [OPTION]... PATTERNS [FILE]...\n'); return u.st(2); } pats = [ops[0]]; ops = ops.slice(1); }
  pats = pats.flatMap((p) => p.split('\n'));
  const ere = o.E || o.P;
  let marcasP = '';
  if (o.P) pats = pats.map((p) => p.replace(/^\(\?([imsx]+)\)/, (_, m) => { marcasP += m.replace(/x/g, ''); return ''; }));
  let fuentes = pats.map((p) => (o.F ? p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') : o.P ? p : posixRe(p, ere)));
  if (o.w) fuentes = fuentes.map((f) => `(?<![${PAL}])(?:${f})(?![${PAL}])`);
  if (o.x) fuentes = fuentes.map((f) => `^(?:${f})$`);
  let re;
  try { re = new RegExp(fuentes.map((f) => `(?:${f})`).join('|'), [...new Set((o.i || o.y ? 'i' : '') + (o.z ? 's' : '') + marcasP)].join('') + 'g'); } catch (e) { u.err(`grep: ${e.message}\n`); return u.st(2); }
  const finL = o.z ? '\0' : '\n';   // -z: los registros acaban en NUL (y el punto casa con el salto de línea)
  const max = o.m !== undefined ? entero(u, o.m, 'max count') : Infinity;
  const ctxA = Number(o.A ?? o.C ?? 0), ctxB = Number(o.B ?? o.C ?? 0);
  const rec = o.r || o.R;
  if (rec && !ops.length) ops = ['.'];
  if (!ops.length) ops = ['-'];
  // los ficheros (con -r, lo que hay dentro de los directorios), con --include, --exclude y --exclude-dir
  const glob = (g) => new RegExp('^' + g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 's');
  const base = (p) => p.replace(/\/+$/, '').split('/').pop();
  const incl = lista(o, 'K').map(glob), excl = lista(o, 'J').map(glob), exdir = lista(o, 'Q').map(glob);
  const vale = (p) => !excl.some((r) => r.test(base(p))) && (!incl.length || incl.some((r) => r.test(base(p))));
  const andar = function* (p) {
    for (const h of u.hijos(u.ruta(p))) {
      const q = (p.endsWith('/') ? p : p + '/') + h.n;
      if (h.nd.t === 'd') { if (!exdir.some((r) => r.test(h.n))) yield* andar(q); } else if (h.nd.t === 'f' && vale(q)) yield q;
    }
  };
  const fichs = [];
  for (const f of ops) {
    const nd = f === '-' ? null : u.fs.get(u.ruta(f));
    if (rec && nd?.t === 'd') { if (!exdir.some((r) => r.test(base(f)))) fichs.push(...andar(f)); }
    else if (f === '-' || vale(f)) fichs.push(f);
  }
  const conNombre = o.H || (!o.h && (fichs.length > 1 || rec));
  let alguno = false, error = false;
  for (const f of fichs) {
    const nd = f === '-' ? null : u.fs.get(u.ruta(f));
    if (nd?.t === 'd') { if (o.d === 'skip') continue; if (!o.s) u.err(`grep: ${f}: Is a directory\n`); error = true; continue; }
    const t = yield* texto(u, f, { msg: (x, m) => (o.s ? '' : `grep: ${x}: ${m}\n`) });
    if (t === null) { error = true; continue; }
    const nom = f === '-' ? o.N ?? '(standard input)' : f;
    // un fichero con NUL es binario (sin -z): no se escriben sus líneas, solo «binary file matches» (o, con -I, no casa)
    const binario = !o.z && binarios !== 'text' && t.includes('\0');
    if (binario && binarios === 'without-match') { if (o.c) u.out((conNombre ? nom + (o.Z ? '\0' : ':') : '') + '0\n'); if (o.L) u.out(nom + (o.Z ? '\0' : '\n')); continue; }
    // -T: los números con el ancho del tamaño del fichero (19 si no se sabe) y un tabulador antes de la línea
    const anchoT = o.T ? (f === '-' ? 19 : String(aBytes(t).length).length) : 0;
    const ls = o.z ? (t === '' ? [] : (t.endsWith('\0') ? t.slice(0, -1) : t).split('\0')) : lineasDe(t);
    let cuenta = 0, ultimaImpresa = -1, despues = 0, salida = '', offs = 0;
    const pref = (i, sep, off) => {
      if (color) sep = cGrep('36', sep);
      const c = (k, t) => (color ? cGrep(k, t) : t);
      const p = (conNombre ? c('35', nom) + (o.Z ? '\0' : sep) : '') + (o.n ? c('32', String(i + 1).padStart(anchoT)) + sep : '') + (o.b ? c('32', String(off).padStart(anchoT)) + sep : '');
      return o.T && p ? p + '\t' : p;
    };
    // lo que encaja, en rojo: en las líneas elegidas o, con -v, en las de alrededor
    const pinta = (l, elegida) => (color && elegida !== !!o.v ? l.replace(re, (m) => (m ? cGrep('01;31', m) : m)) : l);
    const offsets = [];
    for (let i = 0; i < ls.length; i++) { offsets.push(offs); offs += aBytes(ls[i]).length + 1; }
    for (let i = 0; i < ls.length; i++) {
      if (cuenta >= max) {
        if (despues > 0 && !o.c && !o.l && !o.L && !o.q) { salida += pref(i, '-', offsets[i]) + pinta(ls[i], false) + finL; ultimaImpresa = i; despues--; continue; }
        break;
      }
      re.lastIndex = 0;
      const hay = re.test(ls[i]);
      if (hay === !o.v) {
        cuenta++;
        if (o.q || o.l || o.L || o.c) continue;
        // contexto antes
        if (ctxA || ctxB) {
          const desde = Math.max(ultimaImpresa + 1, i - ctxB);
          if (ultimaImpresa >= 0 && desde > ultimaImpresa + 1) salida += (color ? cGrep('36', '--') : '--') + '\n';
          for (let k = desde; k < i; k++) salida += pref(k, '-', offsets[k]) + pinta(ls[k], false) + finL;
        }
        if (o.o) {
          if (!o.v) {
            re.lastIndex = 0;
            let m;
            while ((m = re.exec(ls[i])) !== null) {
              if (m[0] === '') { re.lastIndex++; continue; }
              salida += pref(i, ':', offsets[i] + aBytes(ls[i].slice(0, m.index)).length) + (color ? cGrep('01;31', m[0]) : m[0]) + finL;
            }
          }
        } else salida += pref(i, ':', offsets[i]) + pinta(ls[i], true) + finL;
        ultimaImpresa = i;
        despues = ctxA;
      } else if (despues > 0 && !o.q && !o.l && !o.L && !o.c) {
        salida += pref(i, '-', offsets[i]) + pinta(ls[i], false) + finL;
        ultimaImpresa = i;
        despues--;
      }
    }
    if (cuenta) alguno = true;
    if (o.q) { if (alguno) return u.st(0); continue; }
    const nomC = color ? cGrep('35', nom) : nom;
    if (o.l) { if (cuenta) u.out(nomC + (o.Z ? '\0' : '\n')); continue; }
    if (o.L) { if (!cuenta) u.out(nomC + (o.Z ? '\0' : '\n')); continue; }
    if (o.c) { u.out((conNombre ? nomC + (o.Z ? '\0' : color ? cGrep('36', ':') : ':') : '') + cuenta + '\n'); continue; }
    if (binario) { if (cuenta) u.err(`grep: ${nom}: binary file matches\n`); continue; }
    u.out(salida);
  }
  return u.st(error && !(o.q && alguno) ? 2 : alguno ? 0 : 1);
}

// Lo que hay debajo de un directorio, en orden (como find: el directorio y luego cada hijo)
function* recorrer(u, p, prof = 0) {
  const r = u.ruta(p);
  const nd = u.fs.get(r);
  if (!nd) return;
  yield { p, nd, prof, r };
  if (nd.t !== 'd') return;
  // los enlaces simbólicos de dentro no se siguen (como grep -r de GNU; así no hay bucles)
  for (const h of u.hijos(r)) if (h.nd.t !== 'l') yield* recorrer(u, (p.endsWith('/') ? p : p + '/') + h.n, prof + 1);
}

// ---------------------------------------------------------------- sort
const MESES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function* sort(u, args) {
  const { o, op } = opts(u, args, { b: 1, d: 1, f: 1, g: 1, h: 1, i: 1, M: 1, n: 1, R: 1, r: 1, V: 1, c: 1, C: 1, m: 1, s: 1, u: 1, z: 1,
    k: 'valor', t: 'valor', o: 'valor', S: 'valor', T: 'valor', Q: 'valor', W: 'valor', P: 'valor' },
  { 'ignore-leading-blanks': 'b', 'dictionary-order': 'd', 'ignore-case': 'f', 'general-numeric-sort': 'g', 'human-numeric-sort': 'h',
    'ignore-nonprinting': 'i', 'month-sort': 'M', 'numeric-sort': 'n', reverse: 'r', 'version-sort': 'V', check: 'c', merge: 'm', stable: 's',
    unique: 'u', key: 'k', 'field-separator': 't', output: 'o', 'buffer-size': 'S', 'temporary-directory': 'T', 'zero-terminated': 'z',
    'random-sort': 'R', 'random-source': 'Q', sort: 'W', parallel: 'P' });
  if (o.W !== undefined) {   // --sort=WORD
    const x = { 'general-numeric': 'g', 'human-numeric': 'h', month: 'M', numeric: 'n', random: 'R', version: 'V' }[o.W];
    if (!x) falla(`invalid argument '${o.W}' for '--sort'`, 2);
    o[x] = true;
  }
  // -R: por un resumen de la clave con una sal al azar (las claves iguales quedan juntas, como GNU)
  const sal = (Math.random() * 2 ** 32) >>> 0;
  const resumenR = (x) => { let h = sal ^ 0x811c9dc5; for (let i = 0; i < x.length; i++) { h ^= x.charCodeAt(i); h = Math.imul(h, 16777619); } h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); return (h ^ (h >>> 15)) >>> 0; };
  const sep = o.t;
  if (sep !== undefined && sep.length !== 1) { if (sep === '\\0') nativoNo('sort -t \\0'); falla('multi-character tab ' + `'${sep}'`, 2); }
  const glob = { b: !!o.b, d: !!o.d, f: !!o.f, g: !!o.g, h: !!o.h, i: !!o.i, M: !!o.M, n: !!o.n, r: !!o.r, V: !!o.V, R: !!o.R };
  const claves = lista(o, 'k').map((k) => {
    const m = /^(\d+)(?:\.(\d+))?([bdfghinMrVR]*)(?:,(\d+)(?:\.(\d+))?([bdfghinMrVR]*))?$/.exec(k);
    if (!m) falla(`invalid number at field start: invalid count at start of '${k}'`, 2);
    const fl = (m[3] ?? '') + (m[6] ?? '');
    const c = { f1: Number(m[1]), c1: Number(m[2] ?? 1), f2: m[4] ? Number(m[4]) : Infinity, c2: m[5] ? Number(m[5]) : 0,
      b1: (m[3] ?? '').includes('b'), b2: (m[6] ?? '').includes('b') };
    if (c.f1 === 0) falla(`field number is zero: invalid field specification '${k}'`, 2);
    if (fl.replace(/b/g, '')) for (const x of 'dfghinMrVR') c[x] = fl.includes(x);
    else { Object.assign(c, glob); c.b1 = c.b1 || glob.b; c.b2 = c.b2 || glob.b; }
    return c;
  });
  const z = o.z ? '\0' : '\n';
  let todo = '';
  for (const f of op.length ? op : ['-']) {
    const t = yield* texto(u, f, { msg: (x, m) => `sort: cannot read: ${x}: ${m}\n` });
    if (t === null) return u.st(2);
    todo += t && !t.endsWith(z) ? t + z : t;
  }
  const ls = todo.split(z); ls.pop();
  const blanco = (ch) => ch === ' ' || ch === '\t';
  // dónde empieza y acaba cada campo
  const campos = (l) => {
    const r = [];
    if (sep !== undefined) { let a = 0; for (;;) { const j = l.indexOf(sep, a); if (j < 0) { r.push([a, l.length]); break; } r.push([a, j]); a = j + 1; } return r; }
    let i = 0;
    while (i < l.length) { const a = i; while (i < l.length && blanco(l[i])) i++; while (i < l.length && !blanco(l[i])) i++; r.push([a, i]); }
    return r;
  };
  const trozo = (l, c) => {
    const fs = campos(l);
    let a, b;
    if (c.f1 - 1 >= fs.length) a = l.length;
    else { a = fs[c.f1 - 1][0]; if (c.b1) while (a < fs[c.f1 - 1][1] && blanco(l[a])) a++; a = Math.min(a + c.c1 - 1, fs[c.f1 - 1][1]); }
    if (c.f2 === Infinity || c.f2 - 1 >= fs.length) b = l.length;
    else if (c.c2 === 0) b = fs[c.f2 - 1][1];
    else { let s = fs[c.f2 - 1][0]; if (c.b2) while (s < fs[c.f2 - 1][1] && blanco(l[s])) s++; b = Math.min(s + c.c2, fs[c.f2 - 1][1]); }
    return b > a ? l.slice(a, b) : '';
  };
  const num = (s) => { const m = /^[ \t]*(-?)(\d*)(?:\.(\d*))?/.exec(s); if (!m || (!m[2] && !m[3])) return 0; const v = Number((m[2] || '0') + '.' + (m[3] || '0')); return m[1] ? -v : v; };
  // -g: como strtold (también 0x…, con p); null si no es un número (van primero; luego NaN; luego los números)
  const gen = (s) => {
    const t = s.replace(/^[ \t\n\v\f\r]+/, '');
    let m = /^([-+]?)0[xX]([0-9a-fA-F]+\.?[0-9a-fA-F]*|\.[0-9a-fA-F]+)(?:[pP]([-+]?\d+))?/.exec(t);
    if (m) {
      const [e, f = ''] = m[2].split('.');
      let v = parseInt(e || '0', 16) + (f ? parseInt(f, 16) / 16 ** f.length : 0);
      if (m[3]) v *= 2 ** Number(m[3]);
      return m[1] === '-' ? -v : v;
    }
    m = /^[-+]?(?:\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?|inf(?:inity)?|nan)/i.exec(t);
    return m ? Number(m[0].replace(/inf(inity)?$/i, 'Infinity').replace(/nan$/i, 'NaN')) : null;
  };
  const hum = (s) => { const m = /^[ \t]*(-?\d*\.?\d*)([KMGTPEZY]?)/.exec(s); if (!m) return 0; return Number(m[1] || 0) * 1024 ** ' KMGTPEZY'.indexOf(m[2] || ' '); };
  const mes = (s) => MESES.indexOf(s.trimStart().slice(0, 3).toUpperCase()) + 1;
  const ver = (a, b) => {
    const pa = a.match(/\d+|\D+/g) ?? [], pb = b.match(/\d+|\D+/g) ?? [];
    for (let k = 0; k < Math.min(pa.length, pb.length); k++) {
      const x = pa[k], y = pb[k];
      if (/^\d/.test(x) && /^\d/.test(y)) { const d = BigInt(x) - BigInt(y); if (d) return d < 0n ? -1 : 1; }
      else if (x !== y) return x < y ? -1 : 1;
    }
    return pa.length - pb.length;
  };
  const cmpTexto = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const cmpClave = (a, b, c) => {
    let r;
    if (c.n) r = Math.sign(num(a) - num(b));
    else if (c.g) {
      const x = gen(a), y = gen(b);
      r = x === null ? (y === null ? 0 : -1) : y === null ? 1 : Number.isNaN(x) ? (Number.isNaN(y) ? 0 : -1) : Number.isNaN(y) ? 1 : x < y ? -1 : x > y ? 1 : 0;
    }
    else if (c.h) r = Math.sign(hum(a) - hum(b));
    else if (c.M) r = Math.sign(mes(a) - mes(b));
    else if (c.V) r = Math.sign(ver(a, b));
    else if (c.R) { const x = resumenR(c.f ? a.toUpperCase() : a), y = resumenR(c.f ? b.toUpperCase() : b); r = x < y ? -1 : x > y ? 1 : cmpTexto(a, b); }
    else {
      let x = a, y = b;
      if (c.d) { x = x.replace(/[^A-Za-z0-9 \t]/g, ''); y = y.replace(/[^A-Za-z0-9 \t]/g, ''); }
      if (c.i) { x = x.replace(/[^ -~]/g, ''); y = y.replace(/[^ -~]/g, ''); }
      if (c.f) { x = x.toUpperCase(); y = y.toUpperCase(); }
      r = cmpTexto(x, y);
    }
    return c.r ? -r : r;
  };
  const todasClaves = claves.length ? claves : [{ ...glob, f1: 1, c1: 1, f2: Infinity, c2: 0, b1: glob.b, b2: glob.b, entera: true }];
  const cmpClaves = (a, b) => {
    for (const c of todasClaves) {
      const r = c.entera ? cmpClave(c.b1 ? a.replace(/^[ \t]+/, '') : a, c.b1 ? b.replace(/^[ \t]+/, '') : b, c) : cmpClave(trozo(a, c), trozo(b, c), c);
      if (r) return r;
    }
    return 0;
  };
  const ultima = !o.s && !o.u && (claves.length || Object.values(glob).some(Boolean));
  const cmp = (a, b) => cmpClaves(a, b) || (ultima ? (glob.r ? -cmpTexto(a, b) : cmpTexto(a, b)) : 0);
  if (o.c || o.C) {
    for (let k = 1; k < ls.length; k++) {
      const r = cmp(ls[k - 1], ls[k]);
      if (r > 0 || (o.u && r === 0)) { if (o.c) u.err(`sort: ${op[0] ?? '-'}:${k + 1}: disorder: ${ls[k]}\n`); return u.st(1); }
    }
    return u.st(0);
  }
  ls.sort(cmp);
  let res = ls;
  if (o.u) { res = []; for (const l of ls) if (!res.length || cmpClaves(res[res.length - 1], l) !== 0) res.push(l); }
  const salida = res.length ? res.join(z) + z : '';
  if (o.o) { yield* u.escribir(u.ruta(o.o), salida, false); return u.st(0); }
  u.out(salida);
  return u.st(0);
}

// ---------------------------------------------------------------- cat (las opciones que no hace la GPU)
function* cat(u, args) {
  const { o, op } = opts(u, args, { A: 1, b: 1, e: 1, E: 1, n: 1, s: 1, t: 1, T: 1, u: 1, v: 1 },
    { 'show-all': 'A', 'number-nonblank': 'b', 'show-ends': 'E', number: 'n', 'squeeze-blank': 's', 'show-tabs': 'T', 'show-nonprinting': 'v' });
  const E = o.A || o.e || o.E, T = o.A || o.t || o.T, V = o.A || o.e || o.t || o.v;
  let st = 0, n = 0, vacias = 0, salida = '', todo = '';
  for (const f of op.length ? op : ['-']) {
    const b = yield* bytes(u, f);
    if (b === null) { st = 1; continue; }
    todo += latin1(b);
  }
  const ls = todo.split('\n');
  ls.forEach((l, i) => {
    const ultima = i === ls.length - 1;
    if (ultima && l === '') return;
    if (o.s) { if (l === '') { vacias++; if (vacias > 1) return; } else vacias = 0; }
    let t = '';
    for (const ch of l) {
      let c = ch.charCodeAt(0);
      if (c === 9 && !T) { t += ch; continue; }
      if (V || (c === 9 && T)) {
        if (c >= 128) { t += 'M-'; c -= 128; }
        if (c < 32 || c === 127) { t += '^' + String.fromCharCode(c === 127 ? 63 : c + 64); continue; }
      }
      t += String.fromCharCode(c);
    }
    if ((o.n && !o.b) || (o.b && l !== '')) t = String(++n).padStart(6) + '\t' + t;
    salida += t + (ultima ? '' : (E ? '$' : '') + '\n');
  });
  u.out(aTexto(Uint8Array.from(salida, (c) => c.charCodeAt(0))));
  return u.st(st);
}

// ---------------------------------------------------------------- nl
function* nl(u, args) {
  const { o, op } = opts(u, args, { b: 'valor', h: 'valor', f: 'valor', d: 'valor', i: 'valor', l: 'valor', n: 'valor', p: 1, s: 'valor', v: 'valor', w: 'valor' },
    { 'body-numbering': 'b', 'header-numbering': 'h', 'footer-numbering': 'f', 'section-delimiter': 'd', 'line-increment': 'i', 'join-blank-lines': 'l',
      'number-format': 'n', 'no-renumber': 'p', 'number-separator': 's', 'starting-line-number': 'v', 'number-width': 'w' });
  const uso = (m) => { u.err(`nl: ${m}\nTry 'nl --help' for more information.\n`); return u.st(1); };
  const fmt = o.n ?? 'rn';
  if (!['ln', 'rn', 'rz'].includes(fmt)) return uso(`invalid line numbering format: '${fmt}'`);
  const entero2 = (v, def, que, min) => { if (v === undefined) return def; if (!/^[-+]?\d+$/.test(v) || Number(v) < min) return null; return Number(v); };
  const w = entero2(o.w, 6, 'w', 1), inc = entero2(o.i, 1, 'i', -Infinity), ini = entero2(o.v, 1, 'v', -Infinity), junta = entero2(o.l, 1, 'l', 1);
  if (w === null) return uso(`invalid line number field width: '${o.w}': Numerical result out of range`);
  if (inc === null) return uso(`invalid line number increment: '${o.i}'`);
  if (ini === null) return uso(`invalid starting line number: '${o.v}'`);
  if (junta === null) return uso(`invalid line number of blank lines: '${o.l}'`);
  const sepr = o.s ?? '\t';
  // los estilos: a (todas), t (las que no están vacías), n (ninguna), pRE (las que casan)
  const estilo = (e, que) => {
    if (['a', 't', 'n'].includes(e)) return { e };
    if (e[0] === 'p') { try { return { e: 'p', re: new RegExp(posixRe(e.slice(1), false)) }; } catch { return null; } }
    return null;
  };
  const est = { c: estilo(o.h ?? 'n'), b: estilo(o.b ?? 't'), p: estilo(o.f ?? 'n') };
  for (const [k, n] of [['c', 'header'], ['b', 'body'], ['p', 'footer']]) if (!est[k]) return uso(`invalid ${n} numbering style: '${{ c: o.h, b: o.b, p: o.f }[k]}'`);
  // el delimitador de secciones: dos caracteres (uno solo: el segundo es «:»)
  let d = o.d ?? '\\:';
  if (d.length === 1) d += ':';
  let todo = '', st = 0;
  for (const f of op.length ? op : ['-']) { const t = yield* texto(u, f); if (t === null) { st = 1; continue; } todo += t; }
  let salida = '', n = ini, sec = 'b', blancas = 0;
  for (const l of lineasDe(todo)) {
    const ds = d ? { [d + d + d]: 'c', [d + d]: 'b', [d]: 'p' }[l] : undefined;
    if (ds) { sec = ds; if (!o.p) n = ini; blancas = 0; salida += '\n'; continue; }
    const { e, re } = est[sec];
    let numerar = e === 'a' || (e === 't' && l !== '') || (e === 'p' && re.test(l));
    if (e === 'a' && junta > 1) {   // -l: de cada N vacías seguidas, se numera la N-ésima
      if (l === '') { if (++blancas === junta) blancas = 0; else numerar = false; } else blancas = 0;
    }
    if (numerar) {
      const x = String(n);
      salida += (fmt === 'ln' ? x.padEnd(w) : fmt === 'rz' ? (n < 0 ? '-' + String(-n).padStart(w - 1, '0') : x.padStart(w, '0')) : x.padStart(w)) + sepr + l + '\n';
      n += inc;
    } else salida += ' '.repeat(w + sepr.length) + l + '\n';
  }
  u.out(salida);
  return u.st(st);
}

// ---------------------------------------------------------------- fold
function* fold(u, args) {
  const { o, op } = opts(u, args, { b: 1, s: 1, w: 'valor' }, { bytes: 'b', spaces: 's', width: 'w' }, { numeroSolo: 'w' });
  const w = o.w !== undefined ? entero(u, o.w, 'number of columns') : 80;
  if (w < 1) falla(`invalid number of columns: '${o.w}'`);
  let st = 0, salida = '';
  for (const f of op.length ? op : ['-']) {
    const b = yield* bytes(u, f);
    if (b === null) { st = 1; continue; }
    const t = latin1(b);   // por bytes, como GNU fold con LC_ALL=C (-b solo cambia \b, \r y \t)
    const col = (c, ch) => (o.b ? c + 1 : ch === '\b' ? Math.max(0, c - 1) : ch === '\r' ? 0 : ch === '\t' ? c + 8 - (c % 8) : c + 1);
    let linea = [], c = 0;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === '\n') { salida += linea.join('') + '\n'; linea = []; c = 0; continue; }
      for (;;) {
        const nc = col(c, ch);
        if (nc <= w) { linea.push(ch); c = nc; break; }
        if (o.s) {
          let k = -1;
          for (let j = linea.length - 1; j >= 0; j--) if (linea[j] === ' ' || linea[j] === '\t') { k = j; break; }
          if (k >= 0) {
            salida += linea.slice(0, k + 1).join('') + '\n';
            linea = linea.slice(k + 1);
            c = 0; for (const x of linea) c = col(c, x);
            continue;
          }
        }
        if (!linea.length) { linea.push(ch); c = nc; break; }
        salida += linea.join('') + '\n'; linea = []; c = 0;
      }
    }
    salida += linea.join('');
  }
  u.out(aTexto(Uint8Array.from(salida, (c) => c.charCodeAt(0))));
  return u.st(st);
}

// ---------------------------------------------------------------- paste
function* paste(u, args) {
  const { o, op } = opts(u, args, { d: 'valor', s: 1, z: 1 }, { delimiters: 'd', serial: 's', 'zero-terminated': 'z' });
  const fin = o.z ? '\0' : '\n';
  const regs = (t) => { const r = t.split(fin); if (r[r.length - 1] === '') r.pop(); return r; };
  const ds = [];
  const d0 = o.d ?? '\t';
  for (let i = 0; i < d0.length; i++) {
    if (d0[i] === '\\' && i + 1 < d0.length) { const c = d0[++i]; ds.push({ n: '\n', t: '\t', '\\': '\\', 0: '' }[c] ?? c); }
    else ds.push(d0[i]);
  }
  if (!ds.length) ds.push('');
  const fs = op.length ? op : ['-'];
  const textos = [];
  let entrada = null, st = 0;
  for (const f of fs) {
    if (f === '-') { if (entrada === null) entrada = { ls: regs(u.entrada()), p: 0 }; textos.push(entrada); continue; }
    const t = yield* texto(u, f);
    if (t === null) return u.st(1);
    textos.push({ ls: regs(t), p: 0 });
  }
  let salida = '';
  if (o.s) {
    for (const x of textos) {
      const ls = x === entrada ? x.ls.slice(x.p) : x.ls;
      if (x === entrada) x.p = x.ls.length;
      salida += ls.map((l, i) => (i ? ds[(i - 1) % ds.length] : '') + l).join('') + fin;
    }
  } else {
    for (;;) {
      let alguna = false, linea = '';
      textos.forEach((x, i) => {
        if (i) linea += ds[(i - 1) % ds.length];
        if (x.p < x.ls.length) { linea += x.ls[x.p++]; alguna = true; }
      });
      if (!alguna) break;
      salida += linea + fin;
    }
  }
  u.out(salida);
  return u.st(st);
}

// ---------------------------------------------------------------- column -t
function* column(u, args) {
  const { o, op } = opts(u, args, { t: 1, s: 'valor', o: 'valor', n: 'valor', x: 1, c: 'valor', e: 1, L: 1, J: 1, R: 'valor', N: 'valor', H: 'valor',
    O: 'valor', l: 'valor', E: 'valor', T: 'valor', W: 'valor', d: 1, m: 1, K: 1, S: 'valor', C: 'valor', r: 'valor', i: 'valor', p: 'valor' },
  { table: 't', separator: 's', 'input-separator': 's', 'output-separator': 'o', 'table-name': 'n', fillrows: 'x', 'output-width': 'c',
    'table-header-repeat': 'e', 'keep-empty-lines': 'L', json: 'J', 'table-right': 'R', 'table-columns': 'N', 'table-hide': 'H',
    'table-order': 'O', 'table-columns-limit': 'l', 'table-noextreme': 'E', 'table-truncate': 'T', 'table-wrap': 'W', 'table-noheadings': 'd',
    'table-maxout': 'm', 'table-header-as-columns': 'K', 'use-spaces': 'S', 'table-column': 'C', tree: 'r', 'tree-id': 'i', 'tree-parent': 'p' });
  let todo = '', st = 0;
  for (const f of op.length ? op : ['-']) { const b = yield* bytes(u, f); if (b === null) { st = 1; continue; } todo += latin1(b); }
  const sal = (x) => u.out(aTexto(Uint8Array.from(x, (c) => c.charCodeAt(0))));
  const ls = lineasDe(todo);
  const tabla = o.t || o.J;
  if (!tabla && (o.N || o.R || o.H || o.O || o.l || o.d || o.K || o.C || o.E || o.T || o.W || o.n)) falla('option --table required for all --table-*');
  if (!tabla) {   // llenar columnas (o filas con -x) hasta el ancho, con tabuladores (o -S espacios)
    const ancho = o.c !== undefined ? Number(o.c) : Number(new Map(u.entorno?.() ?? []).get('COLUMNS')) || (u.tty && u.ses?.cols) || 80;
    const ents = ls.filter((l) => l.trim() !== '');
    if (!ents.length) { u.out(''); return u.st(st); }
    const maxl = Math.max(...ents.map((l) => l.length));
    const S = o.S !== undefined ? Number(o.S) : 0;
    const ml = S ? maxl + S : (maxl + 8) & ~7;
    const ncols = Math.max(1, Math.floor((ancho + S) / ml));
    const hasta = (chcnt, endcol) => {   // de chcnt a endcol: tabuladores (o espacios)
      if (S) return ' '.repeat(Math.max(0, endcol - chcnt));
      let r = '';
      for (let c; (c = (chcnt + 8) & ~7) <= endcol; chcnt = c) r += '\t';
      return r;
    };
    let out = '';
    if (o.x) {
      let chcnt = 0, col = 0, endcol = ml;
      for (let k = 0; k < ents.length; k++) {
        out += ents[k];
        chcnt += ents[k].length;
        if (k === ents.length - 1) break;
        if (++col === ncols) { chcnt = col = 0; endcol = ml; out += '\n'; continue; }
        out += hasta(chcnt, endcol);
        if (S) chcnt = Math.max(chcnt, endcol); else while (((chcnt + 8) & ~7) <= endcol) chcnt = (chcnt + 8) & ~7;
        endcol += ml;
      }
      out += '\n';
    } else {
      const nfilas = Math.ceil(ents.length / ncols);
      for (let r = 0; r < nfilas; r++) {
        let chcnt = 0, endcol = ml;
        for (let base = r; ;) {
          out += ents[base];
          chcnt += ents[base].length;
          if ((base += nfilas) >= ents.length) break;
          out += hasta(chcnt, endcol);
          if (S) chcnt = endcol; else while (((chcnt + 8) & ~7) <= endcol) chcnt = (chcnt + 8) & ~7;
          endcol += ml;
        }
        out += '\n';
      }
    }
    sal(out);
    return u.st(st);
  }
  // tabla
  const lim = o.l !== undefined ? Number(o.l) : 0;
  const partirFila = (l) => {
    const cs = [];
    if (o.s === undefined) {   // blancos, juntos
      const r = /[^ \t]+/g;
      let m;
      while ((m = r.exec(l)) !== null) {
        if (lim && cs.length === lim - 1) { cs.push(l.slice(m.index).replace(/[ \t]+$/, '')); break; }
        cs.push(m[0]);
      }
    } else {                   // cada carácter de -s separa (sin juntarlos)
      let a = '';
      for (let i = 0; i < l.length; i++) {
        if (o.s.includes(l[i]) && !(lim && cs.length === lim - 1)) { cs.push(a); a = ''; } else a += l[i];
      }
      cs.push(a);
    }
    return cs;
  };
  let filas = ls.filter((l) => o.L || l.trim() !== '').map(partirFila);
  let nombres = o.N !== undefined ? o.N.split(',') : null;
  for (const c of lista(o, 'C')) { const m = /(?:^|,)name=([^,]*)/.exec(c); (nombres ??= []).push(m ? m[1] : ''); }
  if (o.K && filas.length) nombres = filas.shift();
  if (o.J && !nombres) falla('option --table-columns or --table-column required for --json');
  if (!filas.length) return u.st(st);   // sin filas, nada (ni la cabecera)
  const nc = Math.max(nombres?.length ?? 0, ...filas.map((f) => f.length), 0);
  filas = filas.map((f) => { const g = f.slice(); while (g.length < nc) g.push(''); return g; });
  const cual = (x) => { const k = /^\d+$/.test(x) ? Number(x) - 1 : (nombres ?? []).findIndex((n) => n.toLowerCase() === x.toLowerCase()); return k; };
  const listaCols = (v) => (v === undefined ? [] : v.split(',').map(cual).filter((k) => k >= 0));
  const ocultas = new Set(listaCols(o.H)), derecha = new Set(listaCols(o.R));
  for (const c of lista(o, 'C')) if (/(?:^|,)right(?:,|$)/.test(c)) derecha.add(lista(o, 'C').indexOf(c));
  let orden = [...listaCols(o.O)];
  for (let k = 0; k < nc; k++) if (!orden.includes(k)) orden.push(k);
  orden = orden.filter((k) => !ocultas.has(k));
  if (o.J) {
    const esc = (x) => x.replace(/[\\"]/g, '\\$&').replace(/[\x00-\x1f]/g, (c) => ({ '\n': '\\n', '\t': '\\t', '\r': '\\r', '\b': '\\b', '\f': '\\f' }[c] ?? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
    const clave = (k) => (nombres[k] ?? '').toLowerCase();
    let out = `{\n   "${esc(o.n ?? 'table')}": [\n`;
    // los objetos van «},{» (como util-linux)
    out += '      ' + filas.map((f) => '{\n' + orden.map((k) => `         "${esc(clave(k))}": ${f[k] === '' ? 'null' : `"${esc(f[k])}"`}`).join(',\n') + '\n      }').join(',');
    out += '\n   ]\n}\n';
    sal(out);
    return u.st(st);
  }
  const todas = nombres && !o.d ? [nombres.map((x) => x ?? ''), ...filas] : filas;
  const anchos = orden.map((k) => Math.max(0, ...todas.map((f) => (f[k] ?? '').length)));
  const osep = o.o ?? '  ';
  let out = '';
  for (const f of todas) {
    out += orden.map((k, i) => {
      const c = f[k] ?? '';
      if (derecha.has(k)) return c.padStart(anchos[i]);
      return i === orden.length - 1 ? c : c.padEnd(anchos[i]);
    }).join(osep) + '\n';
  }
  sal(out);
  return u.st(st);
}

// ---------------------------------------------------------------- xargs
function* xargs(u, args) {
  let k = 0;
  const o = {};
  const conValor = { n: 1, L: 1, I: 1, i: 0, d: 1, E: 1, e: 0, s: 1, P: 1, a: 1 };
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { k++; break; }
    if (a[0] !== '-' || a === '-') break;
    if (a.startsWith('--')) {
      const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
      const L = { 'max-args': 'n', 'max-lines': 'L', replace: 'I', delimiter: 'd', null: '0', 'no-run-if-empty': 'r', verbose: 't', 'max-procs': 'P', 'arg-file': 'a', interactive: 'p', 'exit': 'x' }[m?.[1]];
      if (!L) falla(`unrecognized option '${a}'`);
      o[L] = conValor[L] ? m[2] ?? args[++k] : true;
      continue;
    }
    let j = 1;
    for (; j < a.length; j++) {
      const c = a[j];
      if (c === 'i') { o.I = a.slice(j + 1) || '{}'; break; }
      if (c === 'e') { o.E = a.slice(j + 1); break; }
      if (conValor[c]) { o[c] = a.slice(j + 1) || args[++k]; break; }
      if ('0rtpx'.includes(c)) { o[c] = true; continue; }
      falla(`invalid option -- '${c}'`);
    }
  }
  if (o.p) nativoNo('xargs -p');
  const orden = args.slice(k).length ? args.slice(k) : ['echo'];
  let t = u.entrada();
  if (o.a) { t = yield* texto(u, o.a); if (t === null) return u.st(1); }
  // los argumentos de la entrada
  let items = [];
  if (o.I) items = lineasDe(t).map((l) => l.replace(/^[ \t]+/, '')).filter((l) => l !== '');
  else if (o['0']) { items = t.split('\0'); if (items[items.length - 1] === '') items.pop(); }
  else if (o.d !== undefined) { const d = escapesC(o.d); items = t.split(d); if (items[items.length - 1] === '' || (d !== '\n' && items[items.length - 1] === '\n')) items.pop(); }
  else {
    // blancos, comillas y \ (como xargs)
    const porLinea = [];
    let cur = null, linea = [];
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (c === '\n') { if (cur !== null) { linea.push(cur); cur = null; } if (linea.length) porLinea.push(linea); linea = []; continue; }
      if (c === ' ' || c === '\t') { if (cur !== null) { linea.push(cur); cur = null; } continue; }
      if (c === '"' || c === "'") {
        const j = t.indexOf(c, i + 1);
        const nl = t.indexOf('\n', i + 1);
        if (j < 0 || (nl >= 0 && nl < j)) { u.err(`xargs: unmatched ${c === '"' ? 'double' : 'single'} quote; by default quotes are special to xargs unless you use the -0 option\n`); return u.st(1); }
        cur = (cur ?? '') + t.slice(i + 1, j); i = j; continue;
      }
      if (c === '\\' && i + 1 < t.length) { cur = (cur ?? '') + t[++i]; continue; }
      cur = (cur ?? '') + c;
    }
    if (cur !== null) linea.push(cur);
    if (linea.length) porLinea.push(linea);
    if (o.E !== undefined) { const fl = porLinea.flat(); const j = fl.indexOf(o.E); if (j >= 0) items = fl.slice(0, j); else items = fl; }
    else if (o.L) { items = porLinea; }
    else items = porLinea.flat();
  }
  // las tandas
  const tandas = [];
  if (o.I) for (const it of items) tandas.push(orden.map((a) => a.split(o.I).join(it)));
  else if (o.L) { const n = Number(o.L); for (let i = 0; i < items.length; i += n) tandas.push([...orden, ...items.slice(i, i + n).flat()]); }
  else if (o.n || o.s) {   // -n (argumentos por tanda) y -s (bytes de la línea de órdenes, con un 0 por argumento)
    const n = o.n ? Number(o.n) : Infinity, lim = o.s ? Number(o.s) : Infinity;
    if (o.n && !(n >= 1)) falla(`value ${o.n} for -n option should be >= 1`);
    if (o.s && !(lim >= 1)) falla(`value ${o.s} for -s option should be >= 1`);
    const base = orden.reduce((x, y) => x + aBytes(y).length + 1, 0);
    let cur = [], tam = base;
    for (const it of items) {
      const t2 = aBytes(it).length + 1;
      if (cur.length && (cur.length >= n || tam + t2 > lim)) { tandas.push([...orden, ...cur]); cur = []; tam = base; }
      if (tam + t2 > lim) falla('argument line too long');
      cur.push(it); tam += t2;
    }
    if (cur.length) tandas.push([...orden, ...cur]);
  } else if (items.length) tandas.push([...orden, ...items]);
  if (!tandas.length && !o.r && !o.I) tandas.push([...orden]);
  let st = 0;
  for (const a of tandas) {
    if (o.t) u.err(a.join(' ') + '\n');
    const r = yield* u.correr(a);
    if (r === 255) { u.err(`xargs: ${a[0]}: exited with status 255; aborting\n`); return u.st(124); }
    if (r === 127) return u.st(127);
    if (r === 126) return u.st(126);
    if (r !== 0) st = 123;
    if (o.x && r) break;
  }
  return u.st(st);
}

// ---------------------------------------------------------------- tee
function* tee(u, args) {
  const { o, op } = opts(u, args, { a: 1, i: 1, p: 1 }, { append: 'a', 'ignore-interrupts': 'i' });
  const t = u.entrada();
  let st = 0;
  for (const f of op) {
    if (f === '-') { u.out(t); continue; }
    const r = u.ruta(f);
    const nd = u.fs.get(r);
    if (nd?.t === 'd') { u.err(`tee: ${f}: Is a directory\n`); st = 1; continue; }
    if (u.fs.get(r.slice(0, r.lastIndexOf('/')) || '/')?.t !== 'd') { u.err(`tee: ${f}: No such file or directory\n`); st = 1; continue; }
    if (prohibido(u.fs, r)) { u.err(`tee: ${f}: Permission denied\n`); st = 1; continue; }
    yield* u.escribir(r, t, !!o.a);
  }
  u.out(t);
  return u.st(st);
}

// ---------------------------------------------------------------- find
function* find(u, args) {
  let k = 0;
  const caminos = [];
  while (k < args.length && !/^[-!(),]/.test(args[k])) caminos.push(args[k++]);
  if (!caminos.length) caminos.push('.');
  let maxd = Infinity, mind = 0, hayAccion = false;
  const toks = args.slice(k);
  let p = 0;
  const glob = (pat, ci) => new RegExp('^' + pat.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.').replace(/\[!/g, '[^') + '$', ci ? 'is' : 's');
  // expresión: o → y → no → primaria
  const prim = () => {
    const t = toks[p++];
    if (t === undefined) falla('expected an expression', 1);
    if (t === '(') { const e = o_(); if (toks[p++] !== ')') falla("invalid expression; I was expecting to find a ')' somewhere but did not see one."); return e; }
    if (t === '!' || t === '-not') { const e = prim(); return (x) => !e(x); }
    const arg = () => { const v = toks[p++]; if (v === undefined) falla(`missing argument to \`${t}'`); return v; };
    switch (t) {
      case '-name': case '-iname': { const re = glob(arg(), t === '-iname'); return (x) => re.test(x.base); }
      case '-path': case '-ipath': case '-wholename': { const re = glob(arg(), t === '-ipath'); return (x) => re.test(x.p); }
      case '-regex': case '-iregex': { const re = new RegExp('^(?:' + posixRe(arg(), false) + ')$', t === '-iregex' ? 'i' : ''); return (x) => re.test(x.p); }
      case '-type': { const ty = arg(); return (x) => ty.split(',').some((c) => (c === 'f' && x.nd.t === 'f') || (c === 'd' && x.nd.t === 'd') || (c === 'c' && x.nd.t === 'c')); }
      case '-maxdepth': maxd = Number(arg()); return () => true;
      case '-mindepth': mind = Number(arg()); return () => true;
      case '-empty': return (x) => (x.nd.t === 'd' ? u.hijos(x.r).length === 0 : x.nd.t === 'f' && u.tam(x.nd) === 0);
      case '-size': {
        const m = /^([-+]?)(\d+)([bcwkMG]?)$/.exec(arg());
        if (!m) falla('invalid argument to -size');
        const unidad = { b: 512, c: 1, w: 2, k: 1024, M: 2 ** 20, G: 2 ** 30, '': 512 }[m[3]];
        const n = Number(m[2]);
        return (x) => { if (x.nd.t === 'd') return false; const s = Math.ceil(u.tam(x.nd) / unidad); return m[1] === '+' ? s > n : m[1] === '-' ? s < n : s === n; };
      }
      case '-newer': { const r = u.fs.get(u.ruta(arg())); if (!r) falla('cannot stat'); return (x) => (x.nd.mtime ?? 0) > (r.mtime ?? 0); }
      case '-true': return () => true;
      case '-false': return () => false;
      case '-print': hayAccion = true; return (x) => { x.sal.push(x.p + '\n'); return true; };
      case '-print0': hayAccion = true; return (x) => { x.sal.push(x.p + '\0'); return true; };
      case '-printf': {
        hayAccion = true;
        const f = arg();
        return (x) => {
          x.sal.push(f.replace(/%([pfshdPm%])|\\(n|t|\\|0)/g, (m, c, e) => {
            if (e) return { n: '\n', t: '\t', '\\': '\\', 0: '\0' }[e];
            switch (c) {
              case 'p': return x.p; case 'f': return x.base; case 's': return String(x.nd.t === 'd' ? 4096 : u.tam(x.nd));
              case 'h': { const i = x.p.lastIndexOf('/'); return i < 0 ? '.' : x.p.slice(0, i) || '/'; }
              case 'd': return String(x.prof); case 'P': return x.p.slice(x.raiz.length).replace(/^\//, '');
              case 'm': return x.nd.t === 'd' || x.nd.x ? '755' : '644';
              default: return '%';
            }
          }));
          return true;
        };
      }
      case '-delete': hayAccion = true; return (x) => { x.borrar.push(x); return true; };
      case '-prune': return (x) => { x.podar = true; return true; };
      case '-exec': case '-ok': {
        hayAccion = true;
        const cmd = [];
        while (p < toks.length && toks[p] !== ';' && toks[p] !== '+') cmd.push(toks[p++]);
        const mas = toks[p++] === '+';
        if (p > toks.length) falla(`missing argument to \`${t}'`);
        if (mas) return (x) => { x.lote.push({ cmd, p: x.p }); return true; };
        return (x) => { x.ejec.push(cmd.map((a) => a.split('{}').join(x.p))); return true; };
      }
      default: falla(`unknown predicate \`${t}'`);
    }
    return null;
  };
  const y_ = () => {
    let e = prim();
    while (p < toks.length && toks[p] !== ')' && toks[p] !== '-o' && toks[p] !== '-or' && toks[p] !== ',') {
      if (toks[p] === '-a' || toks[p] === '-and') p++;
      const a = e, b = prim();
      e = (x) => a(x) && b(x);
    }
    return e;
  };
  const o_ = () => {
    let e = y_();
    while (p < toks.length && (toks[p] === '-o' || toks[p] === '-or')) { p++; const a = e, b = y_(); e = (x) => a(x) || b(x); }
    while (p < toks.length && toks[p] === ',') { p++; const a = e, b = y_(); e = (x) => { a(x); return b(x); }; }
    return e;
  };
  const expr = toks.length ? o_() : () => true;
  if (p < toks.length) falla(`paths must precede expression: \`${toks[p]}'`);
  let st = 0;
  const lote = [];
  for (const c of caminos) {
    if (!u.fs.get(u.ruta(c))) { u.err(`find: '${c}': No such file or directory\n`); st = 1; continue; }
    const pila = [{ p: c, prof: 0 }];
    const borrar = [];
    while (pila.length) {
      const { p: ruta, prof } = pila.pop();
      const r = u.ruta(ruta);
      const nd = u.fs.get(r);
      const x = { p: ruta, r, nd, prof, raiz: c, base: ruta === '/' ? '/' : ruta.replace(/\/+$/, '').split('/').pop() || ruta, sal: [], ejec: [], lote, borrar, podar: false };
      if (prof >= mind && prof <= maxd) {
        const v = expr(x);
        if (v && !hayAccion) x.sal.push(ruta + '\n');
        if (x.sal.length) u.out(x.sal.join(''));
        for (const a of x.ejec) { const s = yield* u.correr(a); if (s) st = 1; }
      }
      if (nd.t === 'd' && !x.podar && prof < maxd) {
        const hs = u.hijos(r);
        for (let i = hs.length - 1; i >= 0; i--) pila.push({ p: (ruta.endsWith('/') ? ruta : ruta + '/') + hs[i].n, prof: prof + 1 });
      }
    }
    for (const x of borrar.reverse()) { const s = yield* u.correr(['rm', x.nd.t === 'd' ? '-r' : '-f', x.p]); if (s) st = 1; }
  }
  // -exec … {} +: todos de una vez, por orden
  const porOrden = new Map();
  for (const { cmd, p: q } of lote) { const k = cmd.join('\0'); if (!porOrden.has(k)) porOrden.set(k, { cmd, ps: [] }); porOrden.get(k).ps.push(q); }
  for (const { cmd, ps } of porOrden.values()) { const i = cmd.indexOf('{}'); const a = [...cmd.slice(0, i), ...ps, ...cmd.slice(i + 1)]; const s = yield* u.correr(a); if (s) st = 1; }
  return u.st(st);
}

// ---------------------------------------------------------------- stat
function* stat(u, args) {
  const { o, op } = opts(u, args, { c: 'valor', L: 1, f: 1, t: 1, P: 'valor' }, { format: 'c', printf: 'P', dereference: 'L', terse: 't' });
  if (!op.length) { u.err("stat: missing operand\nTry 'stat --help' for more information.\n"); return u.st(1); }
  const fmt = o.c !== undefined ? o.c + '\n' : o.P;
  if (fmt === undefined) nativoNo('stat without -c');
  let st = 0;
  for (const f of op) {
    const r = u.ruta(f);
    const nd = u.fs.get(r);
    if (!nd) { u.err(`stat: cannot statx '${f}': No such file or directory\n`); st = 1; continue; }
    const tam = nd.t === 'd' ? 4096 : nd.t === 'c' ? 0 : u.tam(nd);
    const modo = nd.t === 'd' ? 0o755 : nd.x ? 0o755 : nd.t === 'c' ? 0o666 : 0o644;
    const permisos = (nd.t === 'd' ? 'd' : nd.t === 'c' ? 'c' : '-') + [6, 3, 0].map((s) => ((modo >> s) & 4 ? 'r' : '-') + ((modo >> s) & 2 ? 'w' : '-') + ((modo >> s) & 1 ? 'x' : '-')).join('');
    const t = new Date(nd.mtime ?? Date.now());
    const fecha = () => { const p2 = (x) => String(x).padStart(2, '0'); return `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())} ${p2(t.getHours())}:${p2(t.getMinutes())}:${p2(t.getSeconds())}.${String(t.getMilliseconds()).padStart(3, '0')}000000 +0000`; };
    const tipo = nd.t === 'd' ? 'directory' : nd.t === 'c' ? 'character special file' : tam ? 'regular file' : 'regular empty file';
    let s = fmt.replace(/%([nNsFaAUGugyYxXzZhbBioWwdt%])|\\(n|t|\\)/g, (m, c, e) => {
      if (e) return { n: '\n', t: '\t', '\\': '\\' }[e];
      switch (c) {
        case 'n': return f; case 'N': return `'${f}'`; case 's': return String(tam); case 'F': return tipo;
        case 'a': return modo.toString(8); case 'A': return permisos; case 'U': case 'G': return 'user'; case 'u': case 'g': return '1000';
        case 'y': case 'x': case 'z': case 'w': return fecha(); case 'Y': case 'X': case 'Z': case 'W': return String(Math.floor(t.getTime() / 1000));
        case 'h': return nd.t === 'd' ? '2' : '1'; case 'b': return String(Math.ceil(tam / 512)); case 'B': return '512';
        case 'i': return String(nd.d ?? 0); case 'o': return '4096'; case 'd': return '0'; case 't': return '0';
        default: return '%';
      }
    });
    u.out(s);
  }
  return u.st(st);
}

// cmp y diff (y sdiff, diff3) están en ord-texto.js (TEXTO): el motor de GNU diff entero.

// ---------------------------------------------------------------- comm
function* comm(u, args) {
  const { o, op } = opts(u, args, { 1: 1, 2: 1, 3: 1, z: 1, D: 'valor', K: 1, k: 1, T: 1 },
    { 'output-delimiter': 'D', 'check-order': 'K', 'nocheck-order': 'k', total: 'T', 'zero-terminated': 'z' });
  if (op.length !== 2) { u.err((op.length < 2 ? `comm: missing operand after '${op[0] ?? 'comm'}'` : `comm: extra operand '${op[2]}'`) + "\nTry 'comm --help' for more information.\n"); return u.st(1); }
  const ba = yield* bytes(u, op[0]); if (ba === null) return u.st(1);
  const bb = yield* bytes(u, op[1]); if (bb === null) return u.st(1);
  const fin = o.z ? '\0' : '\n';
  const regs = (t) => { const r = t.split(fin); if (r[r.length - 1] === '') r.pop(); return r; };
  const F = [regs(latin1(ba)), regs(latin1(bb))];
  const d = o.D === undefined ? '\t' : o.D === '' ? '\0' : latin1(aBytes(o.D));
  const pre2 = o['1'] ? '' : d, pre3 = (o['1'] ? '' : d) + (o['2'] ? '' : d);
  // el orden: con --check-order, al primer desorden se acaba; por defecto, un aviso (si hay líneas sin pareja) y 1 al final
  const comprobar = o.K ? 'si' : o.k ? 'no' : 'defecto';
  const p = [0, 0], tot = [0, 0, 0], avisado = [false, false];
  let salida = '', sinPareja = false;
  const sal = () => u.out(aTexto(Uint8Array.from(salida, (c) => c.charCodeAt(0))));
  while (p[0] < F[0].length || p[1] < F[1].length) {
    const x = F[0][p[0]], y = F[1][p[1]];
    const orden = x === undefined ? 1 : y === undefined ? -1 : x < y ? -1 : x > y ? 1 : 0;
    if (orden === 0) { tot[2]++; if (!o['3']) salida += pre3 + x + fin; }
    else {
      sinPareja = true;
      if (orden < 0) { tot[0]++; if (!o['1']) salida += x + fin; } else { tot[1]++; if (!o['2']) salida += pre2 + y + fin; }
    }
    for (const k of [0, 1]) {
      if (k === 0 ? orden > 0 : orden < 0) continue;
      const prev = F[k][p[k]++], cur = F[k][p[k]];
      if (cur !== undefined && comprobar !== 'no' && (comprobar === 'si' || sinPareja) && !avisado[k] && prev > cur) {
        avisado[k] = true;
        if (comprobar === 'si') { sal(); u.err(`comm: file ${k + 1} is not in sorted order\n`); return u.st(1); }
        u.err(`comm: file ${k + 1} is not in sorted order\n`);
      }
    }
  }
  if (o.T) salida += `${tot[0]}${d}${tot[1]}${d}${tot[2]}${d}total${fin}`;
  sal();
  if (avisado[0] || avisado[1]) { u.err('comm: input is not in sorted order\n'); return u.st(1); }
  return u.st(0);
}

// ---------------------------------------------------------------- join
function* join(u, args) {
  const { o, op } = opts(u, args, { a: 'valor', e: 'valor', i: 1, j: 'valor', o: 'valor', t: 'valor', v: 'valor', 1: 'valor', 2: 'valor', K: 1, k: 1, H: 1 },
    { 'ignore-case': 'i', 'check-order': 'K', 'nocheck-order': 'k', header: 'H' });
  if (op.length !== 2) { u.err(op.length < 2 ? `join: missing operand after '${op[0] ?? 'join'}'\n` : `join: extra operand '${op[2]}'\n`); return u.st(1); }
  const ta = yield* texto(u, op[0]); if (ta === null) return u.st(1);
  const tb = yield* texto(u, op[1]); if (tb === null) return u.st(1);
  const t = o.t;
  const partirL = (l) => (t !== undefined ? l.split(t) : l.trim() === '' ? [] : l.trim().split(/[ \t]+/));
  const j1 = Number(o['1'] ?? o.j ?? 1) - 1, j2 = Number(o['2'] ?? o.j ?? 1) - 1;
  const A = lineasDe(ta).map(partirL), B = lineasDe(tb).map(partirL);
  const cl = (f, j) => { const x = f[j] ?? ''; return o.i ? x.toLowerCase() : x; };
  const sep = t ?? ' ';
  const vacio = o.e;
  const aSin = new Set([...lista(o, 'a'), ...lista(o, 'v')].map(Number)), soloV = new Set(lista(o, 'v').map(Number));
  let formato = null;
  if (o.o && o.o !== 'auto') formato = o.o.split(/[ ,]+/).map((x) => (x === '0' ? [0, 0] : x.split('.').map(Number)));
  const auto = o.o === 'auto';
  const n1 = auto ? (A[0]?.length ?? 0) : 0, n2 = auto ? (B[0]?.length ?? 0) : 0;
  const linea = (fa, fb) => {
    if (formato) return formato.map(([f, c]) => { if (f === 0) return (fa ? fa[j1] : fb[j2]) ?? vacio ?? ''; const x = f === 1 ? fa?.[c - 1] : fb?.[c - 1]; return x ?? vacio ?? ''; }).join(sep);
    const k = fa ? fa[j1] : fb[j2];
    const ra = fa ? fa.filter((_, i) => i !== j1) : auto ? Array(Math.max(0, n1 - 1)).fill(vacio ?? '') : [];
    const rb = fb ? fb.filter((_, i) => i !== j2) : auto ? Array(Math.max(0, n2 - 1)).fill(vacio ?? '') : [];
    return [k ?? '', ...ra, ...rb].join(sep);
  };
  let i = 0, j = 0, salida = '';
  while (i < A.length || j < B.length) {
    const ka = i < A.length ? cl(A[i], j1) : null, kb = j < B.length ? cl(B[j], j2) : null;
    if (kb === null || (ka !== null && ka < kb)) { if (aSin.has(1)) salida += linea(A[i], null) + '\n'; i++; continue; }
    if (ka === null || kb < ka) { if (aSin.has(2)) salida += linea(null, B[j]) + '\n'; j++; continue; }
    let i2 = i; while (i2 < A.length && cl(A[i2], j1) === ka) i2++;
    let j2b = j; while (j2b < B.length && cl(B[j2b], j2) === kb) j2b++;
    if (!soloV.size) for (let x = i; x < i2; x++) for (let y = j; y < j2b; y++) salida += linea(A[x], B[y]) + '\n';
    i = i2; j = j2b;
  }
  u.out(salida);
  return u.st(0);
}

// ---------------------------------------------------------------- base64
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function* base64(u, args) {
  const { o, op } = opts(u, args, { d: 1, i: 1, w: 'valor' }, { decode: 'd', 'ignore-garbage': 'i', wrap: 'w' });
  const b = yield* bytes(u, op[0] ?? '-');
  if (b === null) return u.st(1);
  if (o.d) {   // como GNU: ver b64d en nat.wgsl
    const out = [];
    let q = 0, acc = 0, pad = 0, malo = false;
    const medio = () => { if (q >= 2) { const x = acc << (6 * (4 - q)); out.push((x >> 16) & 255); if (q === 3) out.push((x >> 8) & 255); } };
    for (const byte of b) {
      if (byte === 10) continue;
      const c = String.fromCharCode(byte), v = c === '=' ? 64 : B64.indexOf(c);
      if (v < 0) { if (o.i) continue; malo = true; medio(); break; }
      if (v === 64) {
        if (q < 2) { malo = true; break; }
        if (q + ++pad === 4) { medio(); q = acc = pad = 0; }
      } else {
        if (pad) { malo = true; medio(); break; }
        acc = (acc << 6) | v;
        if (++q === 4) { out.push((acc >> 16) & 255, (acc >> 8) & 255, acc & 255); q = acc = 0; }
      }
    }
    if (!malo) { if (pad || q === 1) malo = true; medio(); }
    u.out(aTexto(Uint8Array.from(out)));
    if (malo) { u.err('base64: invalid input\n'); return u.st(1); }
    return u.st(0);
  }
  let s = '';
  for (let i = 0; i < b.length; i += 3) {
    const x = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    s += B64[(x >> 18) & 63] + B64[(x >> 12) & 63] + (i + 1 < b.length ? B64[(x >> 6) & 63] : '=') + (i + 2 < b.length ? B64[x & 63] : '=');
  }
  const w = o.w !== undefined ? Number(o.w) : 76;
  if (w > 0) s = s.replace(new RegExp(`.{1,${w}}`, 'g'), '$&\n'); else if (s) s += '\n';
  u.out(s);
  return u.st(0);
}

// ---------------------------------------------------------------- od
const NOMBRES = ['nul', 'soh', 'stx', 'etx', 'eot', 'enq', 'ack', 'bel', 'bs', 'ht', 'nl', 'vt', 'ff', 'cr', 'so', 'si', 'dle', 'dc1', 'dc2',
  'dc3', 'dc4', 'nak', 'syn', 'etb', 'can', 'em', 'sub', 'esc', 'fs', 'gs', 'rs', 'us', 'sp'];
function* od(u, args) {
  const { o, op } = opts(u, args, { A: 'valor', t: 'valor', N: 'valor', j: 'valor', w: 'valor', v: 1, c: 1, b: 1, d: 1, o: 1, x: 1, s: 1, i: 1, l: 1 },
    { 'address-radix': 'A', format: 't', 'read-bytes': 'N', 'skip-bytes': 'j', width: 'w', 'output-duplicates': 'v' });
  const tipos = [];
  for (const x of lista(o, 't')) for (const m of x.matchAll(/([acdoux])(\d*)/g)) tipos.push({ k: m[1], n: m[1] === 'a' || m[1] === 'c' ? 1 : Number(m[2] || (m[1] === 'd' || m[1] === 'u' || m[1] === 'o' || m[1] === 'x' ? 4 : 1)) });
  if (o.c) tipos.push({ k: 'c', n: 1 });
  if (o.b) tipos.push({ k: 'o', n: 1 });
  if (o.d) tipos.push({ k: 'u', n: 2 });
  if (o.o) tipos.push({ k: 'o', n: 2 });
  if (o.x) tipos.push({ k: 'x', n: 2 });
  if (o.s) tipos.push({ k: 'd', n: 2 });
  if (o.i) tipos.push({ k: 'd', n: 4 });
  if (o.l) tipos.push({ k: 'd', n: 8 });
  if (!tipos.length) tipos.push({ k: 'o', n: 2 });
  let todo = new Uint8Array(0);
  for (const f of op.length ? op : ['-']) {
    const b = yield* bytes(u, f);
    if (b === null) return u.st(1);
    const n = new Uint8Array(todo.length + b.length); n.set(todo); n.set(b, todo.length); todo = n;
  }
  const j0 = o.j ? Number(o.j) : 0;
  let datos = todo.subarray(j0);
  if (o.N) datos = datos.subarray(0, Number(o.N));
  const W = o.w ? Number(o.w) : 16;
  const radix = o.A ?? 'o';
  const dir = (n) => (radix === 'n' ? '' : radix === 'd' ? String(n).padStart(7, '0') : radix === 'x' ? n.toString(16).padStart(6, '0') : n.toString(8).padStart(7, '0'));
  const ancho = (t) => ({ o: [0, 3, 6, 0, 11, 0, 0, 0, 22], x: [0, 2, 4, 0, 8, 0, 0, 0, 16], u: [0, 3, 5, 0, 10, 0, 0, 0, 20], d: [0, 4, 6, 0, 11, 0, 0, 0, 20], c: [0, 3], a: [0, 3] }[t.k][t.n]);
  const campo = (t, b, i) => {
    if (t.k === 'c') {
      const c = b[i];
      const e = { 0: '\\0', 7: '\\a', 8: '\\b', 9: '\\t', 10: '\\n', 11: '\\v', 12: '\\f', 13: '\\r' }[c];
      return e ?? (c >= 32 && c < 127 ? String.fromCharCode(c) : c.toString(8).padStart(3, '0'));
    }
    if (t.k === 'a') { const c = b[i] & 127; return c === 127 ? 'del' : c <= 32 ? NOMBRES[c] : String.fromCharCode(c); }
    let v = 0n;
    for (let k = t.n - 1; k >= 0; k--) v = (v << 8n) | BigInt(b[i + k] ?? 0);
    if (t.k === 'd' && v >= 1n << BigInt(8 * t.n - 1)) v -= 1n << BigInt(8 * t.n);
    const s = t.k === 'o' ? v.toString(8).padStart(ancho(t), '0') : t.k === 'x' ? v.toString(16).padStart(ancho(t), '0') : v.toString();
    return s;
  };
  // cada tipo, con el mismo ancho por byte (como GNU: el ancho del campo, repartido)
  const porByte = Math.max(...tipos.map((t) => (ancho(t) + 1) / t.n));
  let salida = '', antes = null, repetido = false;
  for (let p = 0; p < datos.length; p += W) {
    const fila = datos.subarray(p, p + W);
    const clave = fila.join(',');
    if (!o.v && antes === clave && fila.length === W) { if (!repetido) { salida += '*\n'; repetido = true; } continue; }
    antes = clave; repetido = false;
    tipos.forEach((t, ti) => {
      let l = ti === 0 ? dir(j0 + p) : radix === 'n' ? '' : ' '.repeat(dir(0).length);
      const w = Math.round(porByte * t.n);
      for (let i = 0; i < fila.length; i += t.n) l += campo(t, fila, i).padStart(w);
      salida += l + '\n';
    });
  }
  if (radix !== 'n') salida += dir(j0 + datos.length) + '\n';
  u.out(salida);
  return u.st(0);
}

// ---------------------------------------------------------------- cksum
const CRC = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i << 24; for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1; t[i] = c >>> 0; } return t; })();
function* cksum(u, args) {
  const { op } = opts(u, args, {});
  let st = 0;
  for (const f of op.length ? op : ['-']) {
    const b = yield* bytes(u, f);
    if (b === null) { st = 1; continue; }
    let c = 0;
    for (const x of b) c = ((c << 8) ^ CRC[((c >>> 24) ^ x) & 255]) >>> 0;
    for (let n = b.length; n > 0; n = Math.floor(n / 256)) c = ((c << 8) ^ CRC[((c >>> 24) ^ (n & 255)) & 255]) >>> 0;
    u.out(`${(~c) >>> 0} ${b.length}${f === '-' ? '' : ' ' + f}\n`);
  }
  return u.st(st);
}

// ---------------------------------------------------------------- split
function* split(u, args) {
  // --numeric-suffixes[=DESDE], --hex-suffixes[=DESDE], --filter=ORDEN, --verbose, -u: se miran antes
  let desde = null, filtro = null, verboso = false;
  const mas = [];
  args = args.filter((x) => {
    let m = /^--(numeric|hex)-suffixes(?:=(.*))?$/.exec(x);
    if (m) { mas.push(m[1] === 'hex' ? '-x' : '-d'); if (m[2] !== undefined) { if (!/^\d+$/.test(m[2])) falla(`invalid start value for numerical suffix: '${m[2]}'`); desde = m[2]; } return false; }
    if ((m = /^--filter=(.*)$/s.exec(x))) { filtro = m[1]; return false; }
    if (x === '--verbose') { verboso = true; return false; }
    if (x === '--unbuffered' || x === '-u' || x === '--elide-empty-files') { if (x === '--elide-empty-files') mas.push('-e'); return false; }
    return true;
  });
  args = [...mas, ...args];
  const { o, op } = opts(u, args, { l: 'valor', b: 'valor', C: 'valor', n: 'valor', d: 1, x: 1, a: 'valor', e: 1, t: 'valor', S: 'valor' },
    { lines: 'l', bytes: 'b', 'line-bytes': 'C', number: 'n', 'suffix-length': 'a', 'additional-suffix': 'S', separator: 't' }, { numeroSolo: 'l' });
  if (op.length > 2) falla(`extra operand '${op[2]}'`);
  if ([o.l, o.b, o.C, o.n].filter((x) => x !== undefined).length > 1) falla('cannot split in more than one way');
  const [f = '-', prefijo = 'x'] = op;
  const tam = (v, que) => {
    const m = /^(\d+)(?:([bKMGTPE])(B|iB)?|(kB|KB|MB|GB))?$/.exec(v);
    if (!m) falla(`invalid number of ${que}: '${v}'`);
    const mult = m[4] ? { kB: 1000, KB: 1000, MB: 1e6, GB: 1e9 }[m[4]] : m[2] === 'b' ? 512 : m[2] ? (m[3] === 'B' ? 1000 : 1024) ** ('KMGTPE'.indexOf(m[2]) + 1) : 1;
    const n = Number(m[1]) * mult;
    if (!(n >= 1)) falla(`invalid number of ${que}: '${v}'`);
    return n;
  };
  // -n: N, K/N, l/N, l/K/N, r/N, r/K/N
  let porN = null;
  if (o.n !== undefined) {
    const m = /^(?:([lr])\/)?(?:(\d+)\/)?(\d+)$/.exec(o.n);
    if (!m || +m[3] < 1 || (m[2] !== undefined && (+m[2] < 1 || +m[2] > +m[3]))) falla(`invalid number of chunks: '${o.n}'`);
    porN = { modo: m[1] ?? 'b', k: m[2] !== undefined ? +m[2] : 0, n: +m[3] };
  }
  const letras = o.d ? '0123456789' : o.x ? '0123456789abcdef' : 'abcdefghijklmnopqrstuvwxyz';
  const B = letras.length;
  let a = Number(o.a ?? 2);
  const auto = o.a === undefined && desde === null;   // sin -a, el sufijo se alarga solo (…yz, zaaa…)
  if (porN && porN.n > 1) { let need = 1; while (B ** need < porN.n + (desde ? +desde : 0)) need++; if (o.a !== undefined && need > a) falla('the suffix length needs to be at least ' + need); a = Math.max(a, need); }
  const sufijo = (k) => {
    k += desde ? Number(desde) : 0;
    let L = a, pre = '';
    if (auto && !porN) for (;;) { const n = (B - 1) * B ** (L - 1); if (k < n) break; k -= n; pre += letras[B - 1]; L++; }
    let s = '';
    for (let i = 0; i < L; i++) { s = letras[k % B] + s; k = Math.floor(k / B); }
    if (k) falla('output file suffixes exhausted');
    return pre + s;
  };
  const nombre = (k) => prefijo + sufijo(k) + (o.S ?? '');
  const nd = f === '-' ? null : u.fs.get(u.ruta(f));
  // Un fichero (-l/-b): sin traerlo de la GPU. Se cuentan sus líneas allí (o se mira su tamaño) y los trozos son
  // cortes que hace la GPU
  if (!porN && o.C === undefined && o.t === undefined && filtro === null && !verboso && nd?.t === 'f') {
    let n, total;
    if (o.b) {
      const m = /^(\d+)([bKMG]|KB|MB|GB)?$/.exec(o.b);
      if (!m) falla(`invalid number of bytes: '${o.b}'`);
      n = Number(m[1]) * ({ b: 512, K: 1024, M: 2 ** 20, G: 2 ** 30, KB: 1000, MB: 1e6, GB: 1e9 }[m[2]] ?? 1);
      total = u.tam(nd);
    } else {
      n = Number(o.l ?? 1000);
      if (!(n >= 1)) falla(`invalid number of lines: '${o.l}'`);
      const r = yield { cmds: [{ argv: ['grep', '-c', ''], redir: [{ op: '<', dest: u.ruta(f) }] }], capturar: true };
      total = Number(aTexto(r.out ?? new Uint8Array(0)).trim()) || 0;
    }
    if (!(n >= 1) || n > 2 ** 31) nativoNo('split with that size');
    const nombres = [];
    for (let k = 0; k * n < total; k++) nombres.push(nombre(k));   // vacío: ningún trozo (como GNU split)
    if (nombres.length) yield* u.correr(['nativo-trozos', f, o.b ? 'b' : 'l', String(n), ...nombres]);
    return u.st(0);
  }
  const b = yield* bytes(u, f, { msg: (x, m) => `split: cannot open '${x}' for reading: ${m}\n` });
  if (b === null) return u.st(1);
  const t = latin1(b);
  const sep = o.t === undefined ? '\n' : o.t === '\\0' ? '\0' : o.t;
  if (o.t !== undefined && sep.length !== 1) falla(`multi-character separator '${o.t}'`);
  const registros = () => { const r = []; let a2 = 0; for (let k = t.indexOf(sep); k >= 0; k = t.indexOf(sep, k + 1)) { r.push(t.slice(a2, k + 1)); a2 = k + 1; } if (a2 < t.length) r.push(t.slice(a2)); return r; };
  const trozos = [];   // [nombre (o null: a la salida), texto]
  if (porN) {
    const N = porN.n, tot = t.length, q = Math.floor(tot / N), r = tot % N;
    const ini = (k) => k * q + Math.min(k, r);
    if (porN.modo === 'r') {
      const rs = registros(), cs = Array.from({ length: N }, () => '');
      rs.forEach((x, i) => { cs[i % N] += x; });
      cs.forEach((c, k) => trozos.push([k, c]));
    } else if (porN.modo === 'l') {
      let prev = 0;
      for (let k = 0; k < N; k++) {
        let fin = k === N - 1 ? tot : ini(k + 1);
        if (fin < tot && fin > 0) { const j2 = t.indexOf(sep, fin - 1); fin = j2 < 0 ? tot : j2 + 1; }
        fin = Math.max(fin, prev);
        trozos.push([k, t.slice(prev, fin)]);
        prev = fin;
      }
    } else for (let k = 0; k < N; k++) trozos.push([k, t.slice(ini(k), k === N - 1 ? tot : ini(k + 1))]);
    if (porN.k) { salidaL(u, trozos[porN.k - 1][1]); return u.st(0); }
    if (o.e) for (let k = trozos.length - 1; k >= 0; k--) if (trozos[k][1] === '') trozos.splice(k, 1);
  } else if (o.C !== undefined) {
    const n = tam(o.C, 'bytes');
    let cur = '';
    for (let x of registros()) {
      for (;;) {
        if (cur.length + x.length <= n) { cur += x; break; }
        if (cur.length) { trozos.push(cur); cur = ''; continue; }
        trozos.push(x.slice(0, n)); x = x.slice(n);
        if (!x) break;
      }
    }
    if (cur) trozos.push(cur);
  } else if (o.b !== undefined) {
    const n = tam(o.b, 'bytes');
    for (let i = 0; i < t.length; i += n) trozos.push(t.slice(i, i + n));
  } else {
    const n = o.l !== undefined ? Number(o.l) : 1000;
    if (!(n >= 1) || !/^\d+$/.test(String(o.l ?? 1000))) falla(`invalid number of lines: '${o.l}'`);
    const rs = registros();
    for (let i = 0; i < rs.length; i += n) trozos.push(rs.slice(i, i + n).join(''));
  }
  let k = 0;
  for (const tr of trozos) {
    const [i, c] = Array.isArray(tr) ? tr : [k, tr];
    k++;
    const nom = nombre(i);
    if (verboso) u.out(`creating file '${nom}'\n`);
    if (filtro !== null) {
      if (!u.shell) nativoNo('split --filter');
      const r = yield* u.shell(`export FILE='${nom.replace(/'/g, "'\\''")}'\n${filtro}`, aTexto(Uint8Array.from(c, (x) => x.charCodeAt(0))));
      u.out(r.out);
      continue;
    }
    yield* u.escribir(u.ruta(nom), aTexto(Uint8Array.from(c, (x) => x.charCodeAt(0))), false);
  }
  return u.st(0);
}
const salidaL = (u, s) => u.out(aTexto(Uint8Array.from(s, (c) => c.charCodeAt(0))));

// ---------------------------------------------------------------- wc (varios ficheros, -L)
function* wc(u, args) {
  const { o, op } = opts(u, args, { c: 1, m: 1, l: 1, L: 1, w: 1, T: 'valor' }, { bytes: 'c', chars: 'm', lines: 'l', 'max-line-length': 'L', words: 'w', total: 'T' });
  const tot = o.T ?? 'auto';
  if (!['auto', 'always', 'only', 'never'].includes(tot)) {
    u.err(`wc: invalid argument '${tot}' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n`);
    return u.st(1);
  }
  const que = ['l', 'w', 'm', 'c', 'L'].filter((k) => o[k]);
  if (!que.length) que.push('l', 'w', 'c');
  const fs = op.length ? op : ['-'];
  const filas = [], total = { l: 0, w: 0, m: 0, c: 0, L: 0 };
  let st = 0, soloFich = true, sumaTam = 0;
  for (const f of fs) {
    const b = yield* bytes(u, f);
    if (b === null) { st = 1; continue; }
    if (f === '-') soloFich = false; else sumaTam += b.length;
    const t = latin1(b);
    const r = { l: 0, w: 0, m: b.length, c: b.length, L: 0 };   // -m: con LC_ALL=C, un carácter es un byte
    let dentro = false, col = 0;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      // -L: con LC_ALL=C, lo que no se imprime no ocupa; \r y \f vuelven al principio
      if (ch === '\n' || ch === '\r' || ch === '\f') { if (ch === '\n') r.l++; r.L = Math.max(r.L, col); col = 0; }
      else if (ch === '\t') col += 8 - (col % 8); else if (ch >= ' ' && ch <= '~') col++;
      const bl = ch === ' ' || (ch >= '\t' && ch <= '\r');
      if (!bl && !dentro) r.w++;
      dentro = !bl;
    }
    r.L = Math.max(r.L, col);
    for (const k of Object.keys(total)) total[k] = k === 'L' ? Math.max(total.L, r.L) : total[k] + r[k];
    filas.push({ r, n: f === '-' ? '' : f });
  }
  if (tot === 'only') { u.out(que.map((k) => String(total[k])).join(' ') + '\n'); return u.st(st); }
  if ((fs.length > 1 && tot === 'auto') || tot === 'always') filas.push({ r: total, n: 'total' });
  const ancho = que.length === 1 && fs.length === 1 && tot !== 'always' ? 1 : soloFich ? Math.max(1, String(sumaTam).length) : 7;
  u.out(filas.map(({ r, n }) => que.map((k) => String(r[k]).padStart(ancho)).join(' ') + (n ? ' ' + n : '')).join('\n') + (filas.length ? '\n' : ''));
  return u.st(st);
}

// ---------------------------------------------------------------- seq (-w -s -f y decimales)
function* seq(u, args) {
  let k = 0, sep = '\n', fmt = null, w = false;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { k++; break; }
    if (!/^-[a-zA-Z]/.test(a)) break;
    if (a === '-w' || a === '--equal-width') w = true;
    else if (a.startsWith('-s')) sep = a.length > 2 ? a.slice(2) : args[++k];
    else if (a.startsWith('--separator=')) sep = a.slice(12);
    else if (a.startsWith('-f')) fmt = a.length > 2 ? a.slice(2) : args[++k];
    else if (a.startsWith('--format=')) fmt = a.slice(9);
    else falla(`invalid option -- '${a[1]}'`);
  }
  const ns = args.slice(k);
  if (!ns.length) falla('missing operand');
  if (ns.length > 3) falla(`extra operand '${ns[3]}'`);
  for (const x of ns) if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(x)) falla(`invalid floating point argument: '${x}'`);
  const [a, inc, b] = ns.length === 1 ? ['1', '1', ns[0]] : ns.length === 2 ? [ns[0], '1', ns[1]] : ns;
  const dec2 = (s) => (/e/i.test(s) ? 0 : (s.split('.')[1] ?? '').length);
  const prec = Math.max(dec2(a), dec2(inc), ns.length === 3 || true ? 0 : 0);
  const A = Number(a), I = Number(inc), B = Number(b);
  if (I === 0) falla(`invalid Zero increment value: '${inc}'`);
  const p = Math.max(dec2(a), dec2(inc));
  let f = fmt;
  const fmtNum = (x) => (f ? sprintf(f, [x]) : x.toFixed(p));
  const out = [];
  for (let i = 0; ; i++) {
    const x = A + i * I;
    if (I > 0 ? x > B + 1e-12 * Math.abs(B) : x < B - 1e-12 * Math.abs(B)) break;
    out.push(fmtNum(x));
    if (out.length > 5e6) nativoNo('such a long seq on the CPU');
  }
  if (w && !fmt) {
    const ancho = Math.max(...[A, B].map((x) => x.toFixed(Math.max(p, dec2(b))).length), ...out.map((s) => s.length));
    for (let i = 0; i < out.length; i++) out[i] = out[i][0] === '-' ? '-' + out[i].slice(1).padStart(ancho - 1, '0') : out[i].padStart(ancho, '0');
  }
  void prec;
  u.out(out.length ? out.join(sep) + '\n' : '');
  return u.st(0);
}

// ---------------------------------------------------------------- head y tail (varios ficheros)
// tail -f: los ficheros son de cada sesión y nadie más escribe en ellos mientras corre una orden, así que seguir
// un fichero es sacar el final y acabar. Quita -f, -F, --follow, --retry, -s N y --pid; lo demás, tal cual
export function sinSeguir(args) {
  const r = [];
  let sigue = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { r.push(...args.slice(k)); break; }
    if (/^--(follow(=(name|descriptor))?|retry|(pid|sleep-interval|max-unchanged-stats)=\d+(\.\d+)?)$/.test(a)) { sigue = true; continue; }
    if (/^--(pid|sleep-interval|max-unchanged-stats)$/.test(a) && k + 1 < args.length) { k++; continue; }
    if (!/^-[^-]/.test(a) || !/[fFs]/.test(a)) { r.push(a); if (/^-[a-zA-Z]*[nc]$/.test(a) && k + 1 < args.length) r.push(args[++k]); continue; }
    let q = '-', j = 1, valor = null;
    for (; j < a.length; j++) {
      const c = a[j];
      if (c === 'f' || c === 'F') { sigue = true; continue; }
      if (c === 's') { if (j + 1 >= a.length) k++; break; }
      q += c;
      if (c === 'n' || c === 'c') { const v = a.slice(j + 1); if (v) q += v; else valor = args[++k]; break; }
    }
    if (q !== '-') r.push(q);
    if (valor !== null && valor !== undefined) r.push(valor);
  }
  return sigue ? r : args;
}
function* cabeza(u, args, cola) {
  if (cola) args = sinSeguir(args);
  const { o, op } = opts(u, args, { n: 'valor', c: 'valor', q: 1, v: 1, z: 1 }, { lines: 'n', bytes: 'c', quiet: 'q', silent: 'q', verbose: 'v', 'zero-terminated': 'z' }, { numeroSolo: 'n' });
  const fs = op.length ? op : ['-'];
  const fin = o.z ? '\0' : '\n';
  // N con sufijo (b, K, KB, KiB, M…), como GNU
  const cuanto = (v, que) => {
    const m = /^(\d+)(?:(b)|([KMGTPEZYRQ])(iB|B)?|(kB))?$/.exec(v);
    if (!m) falla(`invalid number of ${que}: '${v}'`);
    const mult = m[2] ? 512 : m[5] ? 1000 : m[3] ? (m[4] === 'B' ? 1000 : 1024) ** ('KMGTPEZYRQ'.indexOf(m[3]) + 1) : 1;
    return Number(m[1]) * mult;
  };
  let st = 0, primero = true;
  const conNombre = o.v || (fs.length > 1 && !o.q);
  for (const f of fs) {
    const b = yield* bytes(u, f, { msg: (x, m) => `${u.n}: cannot open '${x}' for reading: ${m}\n` });
    if (b === null) { st = 1; continue; }
    if (conNombre) { u.out((primero ? '' : '\n') + `==> ${f === '-' ? 'standard input' : f} <==\n`); }
    primero = false;
    let trozo;
    if (o.c !== undefined) {
      const v = String(o.c), n = cuanto(v.replace(/^[-+]/, ''), 'bytes');
      if (!cola) trozo = v[0] === '-' ? b.subarray(0, Math.max(0, b.length - n)) : b.subarray(0, n);
      else trozo = v[0] === '+' ? b.subarray(Math.max(0, n - 1)) : b.subarray(Math.max(0, b.length - n));
    } else {
      const v = String(o.n ?? '10'), n = cuanto(v.replace(/^[-+]/, ''), 'lines');
      const t = latin1(b);
      const ini = [0];
      for (let i = 0; i < t.length; i++) if (t[i] === fin && i + 1 < t.length) ini.push(i + 1);
      const nl = t.length ? ini.length : 0;
      const pos = (k) => (k >= nl ? t.length : ini[k]);
      if (!cola) trozo = b.subarray(0, v[0] === '-' ? pos(Math.max(0, nl - n)) : pos(n));
      else trozo = b.subarray(v[0] === '+' ? pos(Math.max(0, n - 1)) : pos(Math.max(0, nl - n)));
    }
    u.out(aTexto(trozo));
  }
  return u.st(st);
}

// ---------------------------------------------------------------- uniq (las opciones que no hace la GPU)
function* uniq(u, args) {
  // --all-repeated[=MÉTODO] y --group[=MÉTODO] llevan el valor opcional: se miran antes
  let D = null, grupo = null;
  args = args.filter((a) => {
    let m = /^--all-repeated(?:=(.*))?$/.exec(a);
    if (m) { D = m[1] ?? 'none'; if (!['none', 'prepend', 'separate'].includes(D)) falla(`invalid argument '${D}' for '--all-repeated'`); return false; }
    m = /^--group(?:=(.*))?$/.exec(a);
    if (m) { grupo = m[1] ?? 'separate'; if (!['separate', 'prepend', 'append', 'both'].includes(grupo)) falla(`invalid argument '${grupo}' for '--group'`); return false; }
    return true;
  });
  const { o, op } = opts(u, args, { c: 1, d: 1, D: 1, u: 1, i: 1, f: 'valor', s: 'valor', w: 'valor', z: 1 },
    { count: 'c', repeated: 'd', unique: 'u', 'ignore-case': 'i', 'skip-fields': 'f', 'skip-chars': 's', 'check-chars': 'w', 'zero-terminated': 'z' }, { numeroSolo: 'f' });
  if (o.D && D === null) D = 'none';
  const uso = (m) => { u.err(`uniq: ${m}\nTry 'uniq --help' for more information.\n`); return u.st(1); };
  if (grupo !== null && (o.c || o.d || o.u || D !== null)) return uso('--group is mutually exclusive with -c/-d/-D/-u');
  if (o.c && D !== null) return uso('printing all duplicated lines and repeat counts is meaningless');
  if (op.length > 2) falla(`extra operand '${op[2]}'`);
  for (const [c, q] of [['f', 'number of fields to skip'], ['s', 'number of bytes to skip'], ['w', 'number of bytes to compare']]) if (o[c] !== undefined && !/^\d+$/.test(o[c])) falla(`${o[c]}: invalid ${q}`);
  const b = yield* bytes(u, op[0] ?? '-');
  if (b === null) return u.st(1);
  const t = latin1(b);   // por bytes (LC_ALL=C)
  const fin = o.z ? '\0' : '\n';
  const ls = t.split(fin);
  if (ls[ls.length - 1] === '') ls.pop();
  const clave = (l) => {
    let x = l;
    if (o.f) { const n = Number(o.f); const m = new RegExp(`^(?:[ \\t]*[^ \\t]+){0,${n}}`).exec(x); x = x.slice(m[0].length); }
    if (o.s) x = x.slice(Number(o.s));
    if (o.w !== undefined) x = x.slice(0, Number(o.w));
    return o.i ? x.replace(/[A-Z]+/g, (y) => y.toLowerCase()) : x;
  };
  // qué se escribe de cada grupo (como GNU: únicas, la primera de las repetidas, las demás repetidas)
  const unicas = !o.d && D === null, primera = !o.u, demas = D !== null;
  let salida = '', grupos = 0;
  for (let i = 0; i < ls.length;) {
    let j = i + 1;
    const k = clave(ls[i]);
    while (j < ls.length && clave(ls[j]) === k) j++;
    const n = j - i;
    if (grupo !== null) {
      if (grupos ? true : grupo === 'prepend' || grupo === 'both') salida += fin;
      for (let x = i; x < j; x++) salida += ls[x] + fin;
      grupos++;
    } else if (n === 1) { if (unicas) salida += (o.c ? String(n).padStart(7) + ' ' : '') + ls[i] + fin; }
    else {
      const algo = primera || demas;
      if (algo && D !== null && (D === 'prepend' || (D === 'separate' && grupos))) salida += fin;
      if (primera) salida += (o.c ? String(n).padStart(7) + ' ' : '') + ls[i] + fin;
      if (demas) for (let x = i + 1; x < j; x++) salida += ls[x] + fin;
      if (algo) grupos++;
    }
    i = j;
  }
  if (grupo !== null && grupos && (grupo === 'append' || grupo === 'both')) salida += fin;
  const res = aTexto(Uint8Array.from(salida, (c) => c.charCodeAt(0)));
  if (op[1] && op[1] !== '-') { yield* u.escribir(u.ruta(op[1]), res, false); return u.st(0); }
  u.out(res);
  return u.st(0);
}

// ---------------------------------------------------------------- cut (las opciones que no hace la GPU)
function* cut(u, args) {
  const { o, op } = opts(u, args, { b: 'valor', c: 'valor', f: 'valor', d: 'valor', s: 1, n: 1, z: 1, K: 1, O: 'valor' },
    { bytes: 'b', characters: 'c', fields: 'f', delimiter: 'd', 'only-delimited': 's', complement: 'K', 'output-delimiter': 'O', 'zero-terminated': 'z' });
  const uso = (m) => { u.err(`cut: ${m}\nTry 'cut --help' for more information.\n`); return u.st(1); };
  const cuales = ['b', 'c', 'f'].filter((c) => o[c] !== undefined);
  if (cuales.length > 1) return uso('only one list may be specified');
  if (!cuales.length) return uso('you must specify a list of bytes, characters, or fields');
  const campos = o.f !== undefined;
  if (o.d !== undefined && !campos) return uso('an input delimiter makes sense\n\tonly when operating on fields');
  if (o.s && !campos) return uso('suppressing non-delimited lines makes sense\n\tonly when operating on fields');
  const d = latin1(aBytes(o.d ?? '\t'));
  if (d.length !== 1) return uso('the delimiter must be a single character');
  // los rangos, ordenados; los que se solapan, juntos (los contiguos no: --output-delimiter va entre ellos)
  let rangos = [];
  for (const r of o[cuales[0]].split(/[ ,]/)) {
    const m = /^(\d*)(-?)(\d*)$/.exec(r);
    if (!m || (!m[1] && !m[3])) return uso(campos ? `invalid field range` : 'invalid byte or character range');
    const a = m[1] ? Number(m[1]) : 1, b = m[2] ? (m[3] ? Number(m[3]) : Infinity) : a;
    if (a < 1 || b < 1) return uso(campos ? 'fields are numbered from 1' : 'byte/character positions are numbered from 1');
    if (b < a) return uso('invalid decreasing range');
    rangos.push([a, b]);
  }
  rangos.sort((x, y) => x[0] - y[0]);
  const unidos = [];
  for (const r of rangos) { const w = unidos[unidos.length - 1]; if (w && r[0] <= w[1]) w[1] = Math.max(w[1], r[1]); else unidos.push([...r]); }
  rangos = unidos;
  if (o.K) {   // --complement: los huecos
    const h = [];
    let p = 1;
    for (const [a, b] of rangos) { if (a > p) h.push([p, a - 1]); p = b + 1; }
    if (p < Infinity) h.push([p, Infinity]);
    rangos = h;
  }
  const fin = o.z ? '\0' : '\n';
  let st = 0, salida = '';
  for (const f of op.length ? op : ['-']) {
    const b = yield* bytes(u, f);
    if (b === null) { st = 1; continue; }
    const t = latin1(b);
    const regs = t.split(fin);
    if (regs[regs.length - 1] === '') regs.pop();
    for (const l of regs) {
      if (campos) {
        if (!l.includes(d)) { if (!o.s) salida += l + fin; continue; }
        const cs = l.split(d), sel = [];
        for (const [a, b2] of rangos) for (let k = a; k <= Math.min(b2, cs.length); k++) sel.push(cs[k - 1]);
        salida += sel.join(o.O !== undefined ? latin1(aBytes(o.O)) : d) + fin;
      } else {
        let r = '', algo = false;
        for (const [a, b2] of rangos) {
          if (a > l.length) break;
          if (algo && o.O !== undefined) r += latin1(aBytes(o.O));
          r += l.slice(a - 1, Math.min(b2, l.length));
          algo = true;
        }
        salida += r + fin;
      }
    }
  }
  u.out(aTexto(Uint8Array.from(salida, (c) => c.charCodeAt(0))));
  return u.st(st);
}

// ---------------------------------------------------------------- awk (lo que la GPU todavía no hace)
function* awk(u, args) {
  return yield* awkAnf(u, args);   // awk.js: el programa entero, con getline, print > fichero, system…
}

export const UTILES = { grep, sort, cat, nl, fold, paste, column, xargs, tee, find, stat, comm, join, base64, od, cksum, split, wc, seq,
  head: (u, a) => cabeza(u, a, false), tail: (u, a) => cabeza(u, a, true), uniq, cut, awk, ...TEXTO, ...FICHEROS, ...BYTES, ...SISTEMA,
  egrep: (u, a) => grep(u, ['-E', ...a]), fgrep: (u, a) => grep(u, ['-F', ...a]), gawk: (u, a) => awk(u, a), ...OPCIONES };
// Las ayudas, para los módulos de órdenes (ord-*.js)
export { opts, texto, bytes, entero, lineasDe, latin1, lista, escapesC, acabaBien };
