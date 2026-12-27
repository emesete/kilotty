// Órdenes de ficheros que hace el anfitrión (fase 3 del plan): ls, dir, vdir, cp, mv, rm, mkdir, rmdir y touch
// con las opciones que no hace shell.js; ln, link, unlink, readlink, realpath, find, stat, du, df, mktemp,
// install, truncate, dd, chmod, chown, chgrp, mkfifo, shred y file.
// Cada orden es un generador como los de utiles.js: function* (u, args), con u.out/u.err/u.st, y lee y
// escribe ficheros pidiéndoselo a la ronda (yield* bytes(u, f), yield* u.escribir(...)). Lo que mueve
// contenido de la GPU (copiar ficheros, soltar los borrados) lo pide a la shell con u.correr: 'nativo-copiar'
// y 'nativo-quitar' (shell.js), todo en una ronda.
//
// Los nodos de s.fs (Map ruta absoluta → nodo):
//   {t: 'f', d, mtime, x?}   fichero (d: su descriptor en la GPU, 0 si está vacío; x: ejecutable)
//   {t: 'd', mtime}          directorio
//   {t: 'c', dev}            dispositivo (/dev/null, /dev/zero, /dev/urandom)
//   {t: 'l', dest, mtime}    enlace simbólico (dest: el destino tal cual se dio a ln -s)
//   {t: 'h', a}              otro nombre (enlace duro) del fichero de la ruta a: la ruta lo sigue siempre,
//                            así que lo que se escribe por un nombre se lee por el otro
//   {t: 'p', d: 0, mtime}    fifo (mkfifo): se lee vacío
// y, si no son los de siempre: modo (los permisos: 0o644…), uid, gid, atime, ctime, ino.
// Los enlaces se siguen en Sesion.ruta (shell.js) solo en las sesiones que han hecho alguno (s.enlaces).
import { texto, bytes, lineasDe, posixRe } from './utiles.js';
import { falla, aBytes, aTexto, fechaLocal, deLocal, zonaTexto, ZONA } from './comun.js';

export const FICHEROS = {};

const UMASK = 0o022;
const UID = 1000, GID = 1000;
const USUARIOS = new Map([[0, 'root'], [1000, 'user']]);
const GRUPOS = new Map([[0, 'root'], [1000, 'user']]);
const BLK = 4096;            // el bloque del sistema de ficheros de la sesión
const DEV = 42;              // su número de dispositivo (0,42)
const FSTIPO = 'gpufs';
const RDEV = { null: [1, 3], zero: [1, 5], full: [1, 7], random: [1, 8], urandom: [1, 9], tty: [5, 0] };
const VERSION = '9.12';

// ---------------------------------------------------------------- opciones (como getopt_long de GNU)
// cortas: 'aw:' (':' tras la letra: lleva valor); largas: {nombre: [clave, 0 sin valor | 1 con valor | 2 opcional]}.
// Las cortas van juntas (-la) y con el valor pegado o aparte (-w80, -w 80); las largas, con un prefijo que no
// sea ambiguo (--app) y el valor con = o aparte; y todas en cualquier sitio, hasta '--'.
// Devuelve {o: [[clave, valor]…] en orden, op}.
function leer(u, args, cortas, largas = {}, { ayuda = 1, numero = null, hasta = null } = {}) {
  const conValor = new Set(), validas = new Set();
  for (let i = 0; i < cortas.length; i++) {
    if (cortas[i] === ':') continue;
    validas.add(cortas[i]);
    if (cortas[i + 1] === ':') conValor.add(cortas[i]);
  }
  const o = [], op = [];
  const mal = (msg) => falla(`${msg}\nTry '${u.n} --help' for more information.`, ayuda);
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { op.push(...args.slice(k + 1)); break; }
    if (hasta && op.length && hasta(op)) { op.push(...args.slice(k)); break; }
    if (a.startsWith('--')) {
      const i = a.indexOf('=');
      const nom = i < 0 ? a.slice(2) : a.slice(2, i);
      let cand = Object.keys(largas).filter((n) => n.startsWith(nom));
      if (cand.includes(nom)) cand = [nom];
      if (cand.length > 1 && new Set(cand.map((n) => largas[n][0])).size === 1) cand = [cand[0]];
      if (!cand.length) mal(`unrecognized option '${i < 0 ? a : a.slice(0, i)}'`);
      if (cand.length > 1) mal(`option '${i < 0 ? a : a.slice(0, i)}' is ambiguous; possibilities:${cand.map((n) => ` '--${n}'`).join('')}`);
      const [clave, tipo] = largas[cand[0]];
      if (tipo === 0 && i >= 0) mal(`option '--${cand[0]}' doesn't allow an argument`);
      let v = true;
      if (tipo === 1) {
        if (i >= 0) v = a.slice(i + 1);
        else if (k + 1 < args.length) v = args[++k];
        else mal(`option '--${cand[0]}' requires an argument`);
      } else if (tipo === 2 && i >= 0) v = a.slice(i + 1);
      o.push([clave, v]);
      continue;
    }
    if (a[0] !== '-' || a === '-') { op.push(a); continue; }
    if (numero && /^-\d+$/.test(a)) { o.push([numero, a.slice(1)]); continue; }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (!validas.has(c)) mal(`invalid option -- '${c}'`);
      if (conValor.has(c)) {
        let v = a.slice(j + 1);
        if (!v) { if (k + 1 >= args.length) mal(`option requires an argument -- '${c}'`); v = args[++k]; }
        o.push([c, v]);
        break;
      }
      o.push([c, true]);
    }
  }
  return { o, op };
}
const comunes = { help: ['help', 0], version: ['version', 0] };
// --help y --version: si están, la orden acaba aquí (devuelve true)
function ayudaVersion(u, o, uso) {
  for (const [k] of o) {
    if (k === 'help') { u.out(`Usage: ${u.n} ${uso}\n`); u.st(0); return true; }
    if (k === 'version') { u.out(`${u.n} (GNU coreutils) ${VERSION}\n`); u.st(0); return true; }
  }
  return false;
}
const intenta = (u) => `\nTry '${u.n} --help' for more information.`;
// un argumento de una lista cerrada (--sort=time…), con el error de GNU
function deLista(u, opcion, v, validos, estado = 1) {
  const cand = validos.filter((x) => x.startsWith(v));
  if (validos.includes(v)) return v;
  if (cand.length === 1) return cand[0];
  falla(`${cand.length ? 'ambiguous' : 'invalid'} argument '${v}' for '--${opcion}'\nValid arguments are:\n${validos.map((x) => `  - '${x}'`).join('\n')}${intenta(u)}`, estado);
}

// ---------------------------------------------------------------- rutas y enlaces
const BUCLE = '/\u0000/\u0000';   // una ruta que no existe (ni su padre): lo que da un bucle de enlaces
// La ruta absoluta de p, siguiendo los enlaces de cada componente; el último solo si seguir (lstat: no).
// Los enlaces duros (t: 'h') se siguen siempre salvo en el último componente sin seguir.
export function resolverRuta(fs, cwd, p, seguir = true) {
  const pila = (p.startsWith('/') ? p : cwd + '/' + p).split('/').reverse();
  const r = [];
  let saltos = 0;
  while (pila.length) {
    const x = pila.pop();
    if (!x || x === '.') continue;
    if (x === '..') { r.pop(); continue; }
    r.push(x);
    const nd = fs.get('/' + r.join('/'));
    if (!nd || (nd.t !== 'l' && nd.t !== 'h')) continue;
    if (!seguir && !pila.length) break;   // el último, tal cual (una barra al final obliga a seguirlo)
    if (++saltos > 40) return BUCLE;
    r.pop();
    const dest = nd.t === 'h' ? nd.a : nd.dest;
    if (dest.startsWith('/')) r.length = 0;
    const partes = dest.split('/');
    for (let i = partes.length - 1; i >= 0; i--) pila.push(partes[i]);
  }
  return '/' + r.join('/');
}
// el nodo de una ruta para lstat: el enlace simbólico es él mismo; el duro, el fichero al que da nombre
export const nodoL = (fs, r) => { const nd = fs.get(r); return nd?.t === 'h' ? fs.get(nd.a) : nd; };
const canon = (fs, r) => { const nd = fs.get(r); return nd?.t === 'h' ? nd.a : r; };

// Quita las rutas (absolutas, sin seguir enlaces) y lo que haya debajo; soltar(d) suelta cada contenido. Un
// fichero con otros nombres (enlaces duros) no se suelta: pasa a vivir en el primero de ellos.
export function quitarNodos(fs, rutas, soltar, enlaces = true) {
  const fuera = [];
  for (const r of rutas) {
    const pre = r === '/' ? '/' : r + '/';
    if (!fs.has(r)) continue;
    for (const [k, x] of fs) if (k === r || k.startsWith(pre)) fuera.push([k, x]);
  }
  for (const [k] of fuera) fs.delete(k);
  let alias = null;
  if (enlaces) {
    alias = new Map();
    for (const [k, x] of fs) if (x.t === 'h') { if (!alias.has(x.a)) alias.set(x.a, []); alias.get(x.a).push(k); }
  }
  for (const [k, x] of fuera) {
    if (x.t !== 'f') continue;
    const otros = alias?.get(k);
    if (otros?.length) {
      const [nuevo, ...resto] = otros;
      fs.set(nuevo, x);
      for (const o of resto) fs.get(o).a = nuevo;
      continue;
    }
    if (x.d) soltar(x.d);
  }
}
// Cambia de sitio una ruta y lo que tiene debajo (sin soltar nada); los enlaces duros que apuntaban dentro,
// a su sitio nuevo
export function moverNodos(fs, de, a, enlaces = true) {
  if (de === a) return;
  const pre = de + '/';
  const mov = [];
  for (const [k, x] of fs) if (k === de || k.startsWith(pre)) mov.push([k, x]);
  for (const [k] of mov) fs.delete(k);
  for (const [k, x] of mov) fs.set(a + k.slice(de.length), x);
  if (enlaces) for (const x of fs.values()) if (x.t === 'h' && (x.a === de || x.a.startsWith(pre))) x.a = a + x.a.slice(de.length);
}

// Lo de cada orden: rutas con y sin seguir el último enlace, y el nodo
const rutaS = (u, p) => resolverRuta(u.fs, u.cwd, p, true);
const rutaL = (u, p) => resolverRuta(u.fs, u.cwd, p, false);
const padre = (r) => r.slice(0, r.lastIndexOf('/')) || '/';
const base = (p) => { const t = p.replace(/\/+$/, ''); return t === '' ? (p ? '/' : '') : t.slice(t.lastIndexOf('/') + 1); };
const unir = (d, n) => (d.endsWith('/') ? d + n : d + '/' + n);
const marcarEnlaces = (u) => { if (u.ses) u.ses.enlaces = true; };
// los hijos de un directorio (para lstat: los enlaces duros ya son su fichero), en el orden del Map o por nombre
function hijosDe(u, r, ordenados = true) {
  if (ordenados) return u.hijos(r);
  const pre = r === '/' ? '/' : r + '/';
  const out = [];
  for (const [k, nd] of u.fs) if (k !== r && k.startsWith(pre) && !k.slice(pre.length).includes('/')) out.push({ n: k.slice(pre.length), nd: nd.t === 'h' ? u.fs.get(nd.a) ?? nd : nd });
  return out;
}
const vacio = (u, r) => { const pre = r === '/' ? '/' : r + '/'; for (const k of u.fs.keys()) if (k !== r && k.startsWith(pre)) return false; return true; };

// ¿Es del sistema? La sesión no es root: en estas carpetas no crea ni quita nada, ni escribe en lo que ya hay.
// quitar: quitar o cambiar de nombre lo que hay en r (manda su carpeta)
const DE_ROOT = /^\/(?:home|(?:etc|proc|dev|usr|bin)(?:\/.*)?)?$/;
export function prohibido(fs, r, quitar = false) {
  const nd = quitar ? null : fs.get(r);
  if (nd) return nd.t !== 'c' && (nd.sis === true || nd.uid === 0);
  return DE_ROOT.test(r.slice(0, r.lastIndexOf('/')) || '/');
}

// Los nodos del sistema (la raíz, /home, /tmp, /dev y sus dispositivos) son de root; /tmp, 1777
function sistema(u) {
  const fs = u.fs;
  if (fs.get('/')?.uid !== undefined) return;   // ya está
  for (const r of ['/', '/home', '/tmp', '/dev', '/etc', '/proc', '/bin', '/usr', '/usr/bin']) { const nd = fs.get(r); if (nd && nd.uid === undefined) { nd.uid = 0; nd.gid = 0; if (r === '/tmp') nd.modo = 0o1777; } }
  for (const k of Object.keys(RDEV)) { const nd = fs.get('/dev/' + k); if (nd?.t === 'c' && nd.uid === undefined) { nd.uid = 0; nd.gid = 0; } }
}
// test -r, -w, -x, -L, -p, -u, -O… de la shell (bash.js) con los modos y los dueños de aquí
export function pruebaNodo(s, op, f) {
  if (f === '') return false;
  sistema(s);
  if (op === '-L' || op === '-h') return s.fs.get(s.rutaL ? s.rutaL(f) : s.ruta(f))?.t === 'l';
  const nd = nodoL(s.fs, s.ruta(f));
  if (!nd) return false;
  switch (op) {
    case '-r': return puede(nd, 4);
    case '-w': return puede(nd, 2);
    case '-x': return puede(nd, 1);
    case '-b': return nd.t === 'b';
    case '-p': return nd.t === 'p';
    case '-S': return nd.t === 's';
    case '-u': return (modoDe(nd) & 0o4000) !== 0;
    case '-g': return (modoDe(nd) & 0o2000) !== 0;
    case '-k': return (modoDe(nd) & 0o1000) !== 0;
    case '-O': return uidDe(nd) === UID;
    case '-G': return gidDe(nd) === GID;
    case '-N': return mtime(nd) > atime(nd);
  }
  return false;
}

// ---------------------------------------------------------------- lo de cada nodo
let ultimoIno = 1000;
const inodo = (nd) => (nd.ino ??= ++ultimoIno);
function modoDe(nd) {
  if (nd.modo !== undefined) return nd.modo;
  switch (nd.t) {
    case 'd': return 0o755;
    case 'c': return 0o666;
    case 'l': return 0o777;
    case 'p': return 0o644;
    default: return nd.x ? 0o755 : 0o644;
  }
}
function ponerModo(nd, m) {
  nd.modo = m & 0o7777;
  if (nd.t === 'f') nd.x = (m & 0o100) !== 0;
}
const S_IF = { f: 0o100000, d: 0o040000, l: 0o120000, p: 0o010000, c: 0o020000, b: 0o060000, s: 0o140000 };
const LETRA = { f: '-', d: 'd', l: 'l', p: 'p', c: 'c', b: 'b', s: 's' };
function cadenaModo(nd, m = modoDe(nd)) {
  const t = (b, c) => (m & b ? c : '-');
  return (LETRA[nd.t] ?? '?')
    + t(0o400, 'r') + t(0o200, 'w') + (m & 0o4000 ? (m & 0o100 ? 's' : 'S') : t(0o100, 'x'))
    + t(0o40, 'r') + t(0o20, 'w') + (m & 0o2000 ? (m & 0o10 ? 's' : 'S') : t(0o10, 'x'))
    + t(0o4, 'r') + t(0o2, 'w') + (m & 0o1000 ? (m & 0o1 ? 't' : 'T') : t(0o1, 'x'));
}
function tamDe(u, nd) {
  switch (nd.t) {
    case 'f': return u.tam(nd);
    case 'd': return BLK;
    case 'l': return aBytes(nd.dest).length;
    default: return 0;
  }
}
// bloques de 512 bytes que ocupa en el disco (de BLK en BLK)
function bloques(u, nd) {
  if (nd.t === 'f') return Math.ceil(u.tam(nd) / BLK) * (BLK / 512);
  if (nd.t === 'd') return BLK / 512;
  return 0;
}
// los nombres (enlaces) de un nodo: un directorio, 2 y uno por subdirectorio; un fichero, uno por nombre
function enlacesDe(u, r, nd) {
  if (nd.t === 'd') { let n = 2; for (const h of u.hijos(r)) if (h.nd.t === 'd') n++; return n; }
  if (nd.t !== 'f' || !u.ses?.enlaces) return 1;
  if (!u._alias) {   // cuántos nombres más tiene cada fichero (una vez por orden)
    u._alias = new Map();
    for (const x of u.fs.values()) if (x.t === 'h') u._alias.set(x.a, (u._alias.get(x.a) ?? 0) + 1);
  }
  const x = u.fs.get(r);
  return 1 + (u._alias.get(x?.t === 'h' ? x.a : r) ?? 0);
}
const uidDe = (nd) => nd.uid ?? UID;
const gidDe = (nd) => nd.gid ?? GID;
const nomU = (id) => USUARIOS.get(id) ?? String(id);
const nomG = (id) => GRUPOS.get(id) ?? String(id);
const mtime = (nd) => nd.mtime ?? 0;
const atime = (nd) => nd.atime ?? nd.mtime ?? 0;
const ctime = (nd) => nd.ctime ?? nd.mtime ?? 0;
function tipoTexto(u, nd) {
  switch (nd.t) {
    case 'f': return u.tam(nd) ? 'regular file' : 'regular empty file';
    case 'd': return 'directory';
    case 'l': return 'symbolic link';
    case 'p': return 'fifo';
    case 'c': return 'character special file';
    case 'b': return 'block special file';
    case 's': return 'socket';
  }
  return 'weird file';
}
const tocar = (nd, t = Date.now()) => { nd.ctime = t; };
// ¿puede el usuario (uid 1000) leer, escribir o ejecutar el nodo? (bit 4, 2 o 1)
function puede(nd, bit) {
  const m = modoDe(nd);
  if (uidDe(nd) === UID) return (m & (bit << 6)) !== 0;
  if (gidDe(nd) === GID) return (m & (bit << 3)) !== 0;
  return (m & bit) !== 0;
}

// ---------------------------------------------------------------- modos (chmod, mkdir -m, install -m, find -perm)
// El modo nuevo (número) de un nodo con modo m, o null si spec no es un modo. Octal o simbólico
// ([ugoa]*[-+=][rwxXst]*|[ugo]…, separados por comas), como chmod de GNU.
function nuevoModo(spec, m, esDir, umask = UMASK) {
  if (/^[0-7]+$/.test(spec)) {
    if (spec.length > 4 && !/^0+[0-7]{1,4}$/.test(spec)) return null;
    let v = parseInt(spec, 8);
    if (v > 0o7777) return null;
    // a un directorio no se le quitan setuid/setgid con menos de 5 cifras (GNU)
    if (esDir && spec.length < 5) v |= m & 0o6000;
    return v;
  }
  if (spec === '') return null;
  for (const parte of spec.split(',')) {
    const r = /^([ugoa]*)((?:[-+=](?:[rwxXst]*|[ugo]))+)$/.exec(parte);
    if (!r) {
      const r2 = /^([ugoa]*)([-+=])([0-7]+)$/.exec(parte);   // u=7, +644 (octal tras el operador)
      if (!r2) return null;
      const quien = mascara(r2[1]), v = parseInt(r2[3], 8);
      if (v > 0o7777) return null;
      const bits = r2[1] ? v & quien : v;
      if (r2[2] === '+') m |= bits; else if (r2[2] === '-') m &= ~bits; else m = (m & ~quien) | bits;
      continue;
    }
    const sinQuien = !r[1];
    const quien = mascara(r[1]);
    for (const [, op, perms] of r[2].matchAll(/([-+=])([ugo]|[rwxXst]*)/g)) {   // [ugo] antes: «g=u» copia u
      let bits = 0;
      if (/^[ugo]$/.test(perms)) {
        const v = (m >> { u: 6, g: 3, o: 0 }[perms]) & 7;
        bits = v * 0o111;
      } else {
        for (const c of perms) {
          if (c === 'r') bits |= 0o444;
          else if (c === 'w') bits |= 0o222;
          else if (c === 'x') bits |= 0o111;
          else if (c === 'X') { if (esDir || (m & 0o111)) bits |= 0o111; }
          else if (c === 's') bits |= 0o6000;
          else if (c === 't') bits |= 0o1000;
        }
      }
      let afecta = bits & quien;
      if (sinQuien) afecta &= ~umask;
      if (op === '+') m |= afecta;
      else if (op === '-') m &= ~afecta;
      else {
        let borra = quien & (sinQuien ? ~umask : ~0);
        if (esDir) borra &= ~0o6000;   // = no quita setuid/setgid de un directorio
        m = (m & ~borra) | afecta;
      }
    }
  }
  return m & 0o7777;
}
function mascara(q) {
  if (!q || q.includes('a')) return 0o7777;
  let m = 0;
  if (q.includes('u')) m |= 0o4700;
  if (q.includes('g')) m |= 0o2070;
  if (q.includes('o')) m |= 0o1007;
  return m;
}

// ---------------------------------------------------------------- números con sufijo (du -B, truncate -s, dd…)
const POT = { K: 1, k: 1, M: 2, G: 3, T: 4, P: 5, E: 6, Z: 7, Y: 8, R: 9, Q: 10 };
// n con sufijo K, M, G… (1024), KB, MB… (1000), KiB… (1024) y los de extra (b: 512, c: 1, w: 2); null si no vale
function conSufijo(t, extra = { b: 512 }) {
  const m = /^(\d+)([KkMGTPEZYRQ](?:iB|B)?|[a-zA-Z]+)?$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  const s = m[2];
  if (!s) return n;
  if (Object.hasOwn(extra, s)) return n * extra[s];
  if (!(s[0] in POT) || (s.length > 1 && s.slice(1) !== 'B' && s.slice(1) !== 'iB')) return null;
  if (s[0] === 'k' && s.length > 1 && s !== 'kB') return null;
  return n * (s.endsWith('B') && !s.endsWith('iB') ? 1000 : 1024) ** POT[s[0].toUpperCase() === 'K' ? 'K' : s[0]];
}
// --block-size (du, df, ls): {tam, humano (0, 1024 o 1000), sep (con ')} o null
function tamBloque(t) {
  if (t === 'human-readable') return { tam: 1, humano: 1024 };
  if (t === 'si') return { tam: 1, humano: 1000 };
  let sep = false;
  if (t.startsWith("'")) { sep = true; t = t.slice(1); }
  const n = /^\d/.test(t) ? conSufijo(t, {}) : conSufijo('1' + t, {});
  if (!n) return null;
  return { tam: n, humano: 0, sep, conLetra: /[A-Za-z]$/.test(t) && !/^\d+$/.test(t), letra: /^\d/.test(t) ? '' : t };
}
// Tamaños para personas, como human_readable de GNU (redondea hacia arriba): 26, 1.1K, 10K, 1.0M
function humano(n, base = 1024) {
  if (n < base) return String(Math.ceil(n));
  const SUF = base === 1000 ? 'kMGTPEZYRQ' : 'KMGTPEZYRQ';
  let e = 0, d = 1;
  while (n >= d * base && e < SUF.length) { d *= base; e++; }
  const diez = n * 10, q0 = Math.floor(diez / d);
  if (q0 < 100) {
    let q = q0;
    if (q * d < diez) q++;
    if (q < 100) return `${Math.floor(q / 10)}.${q % 10}${SUF[e - 1]}`;
    return `10${SUF[e - 1]}`;
  }
  let q = Math.floor(n / d);
  if (q * d < n) q++;
  if (q >= base && e < SUF.length) return `1.0${SUF[e]}`;
  return `${q}${SUF[e - 1]}`;
}
// un tamaño en bytes en las unidades pedidas ({tam, humano}), redondeando hacia arriba
function enUnidades(bytes, b) {
  if (b.humano) return humano(bytes, b.humano);
  const v = Math.ceil(bytes / b.tam);
  return (b.sep ? v.toLocaleString('en-US') : String(v)) + (b.letra && !/^\d/.test(b.letra) ? b.letra : '');
}

// ---------------------------------------------------------------- fechas (TZ=UTC)
const MESES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MESES_L = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DIAS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DIAS_L = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const p2 = (x) => String(x).padStart(2, '0');
const nanos = (ms) => String(Math.round((((ms % 1000) + 1000) % 1000) * 1e6)).padStart(9, '0');
// 2026-12-21 18:32:26.009000000 +0000
function fechaCompleta(ms) {
  const d = fechaLocal(Math.floor(ms / 1000) * 1000);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}.${nanos(ms)} ${zonaTexto(ms)}`;
}
const segundos = (ms) => Math.floor(ms / 1000);
// strftime (lo de date +FORMATO, ls --time-style=+…, find -printf %T…)
function strftime(fmt, ms) {
  const d = fechaLocal(Math.floor(ms / 1000) * 1000);
  const Y = d.getUTCFullYear(), mo = d.getUTCMonth(), D = d.getUTCDate(), h = d.getUTCHours(), mi = d.getUTCMinutes(), s = d.getUTCSeconds(), w = d.getUTCDay();
  const yday = Math.floor((Date.UTC(Y, mo, D) - Date.UTC(Y, 0, 1)) / 864e5);
  const semana = (lunes) => Math.floor((yday + 7 - (lunes ? (w + 6) % 7 : w)) / 7);
  const iso = () => { const t = new Date(Date.UTC(Y, mo, D + 3 - ((w + 6) % 7))); const y = t.getUTCFullYear(); return [y, 1 + Math.floor((t - Date.UTC(y, 0, 1)) / 6048e5)]; };
  return fmt.replace(/%([-_0^#]?)(\d*)([a-zA-Z%+])/g, (m, bandera, ancho, c) => {
    let v;
    let num = true;
    switch (c) {
      case 'a': v = DIAS[w]; num = false; break;
      case 'A': v = DIAS_L[w]; num = false; break;
      case 'b': case 'h': v = MESES[mo]; num = false; break;
      case 'B': v = MESES_L[mo]; num = false; break;
      case 'c': v = `${DIAS[w]} ${MESES[mo]} ${String(D).padStart(2)} ${p2(h)}:${p2(mi)}:${p2(s)} ${Y}`; num = false; break;
      case 'C': v = p2(Math.floor(Y / 100)); break;
      case 'd': v = p2(D); break;
      case 'D': v = `${p2(mo + 1)}/${p2(D)}/${p2(Y % 100)}`; num = false; break;
      case 'e': v = String(D).padStart(2); break;
      case 'F': v = `${Y}-${p2(mo + 1)}-${p2(D)}`; num = false; break;
      case 'g': v = p2(iso()[0] % 100); break;
      case 'G': v = String(iso()[0]); break;
      case 'H': v = p2(h); break;
      case 'I': v = p2(h % 12 || 12); break;
      case 'j': v = String(yday + 1).padStart(3, '0'); break;
      case 'k': v = String(h).padStart(2); break;
      case 'l': v = String(h % 12 || 12).padStart(2); break;
      case 'm': v = p2(mo + 1); break;
      case 'M': v = p2(mi); break;
      case 'n': return '\n';
      case 'N': v = nanos(ms); break;
      case 'p': v = h < 12 ? 'AM' : 'PM'; num = false; break;
      case 'P': v = h < 12 ? 'am' : 'pm'; num = false; break;
      case 'r': v = `${p2(h % 12 || 12)}:${p2(mi)}:${p2(s)} ${h < 12 ? 'AM' : 'PM'}`; num = false; break;
      case 'R': v = `${p2(h)}:${p2(mi)}`; num = false; break;
      case 's': v = String(segundos(ms)); break;
      case 'S': v = p2(s); break;
      case 't': return '\t';
      case 'T': v = `${p2(h)}:${p2(mi)}:${p2(s)}`; num = false; break;
      case 'u': v = String(w || 7); break;
      case 'U': v = p2(semana(false)); break;
      case 'V': v = p2(iso()[1]); break;
      case 'w': v = String(w); break;
      case 'W': v = p2(semana(true)); break;
      case 'x': v = `${p2(mo + 1)}/${p2(D)}/${p2(Y % 100)}`; num = false; break;
      case 'X': v = `${p2(h)}:${p2(mi)}:${p2(s)}`; num = false; break;
      case 'y': v = p2(Y % 100); break;
      case 'Y': v = String(Y); break;
      case 'z': v = zonaTexto(ms); num = false; break;
      case 'Z': v = ZONA.nombre ? zonaTexto(ms) : 'UTC'; num = false; break;
      case '+': v = `${DIAS[w]} ${MESES[mo]} ${String(D).padStart(2)} ${p2(h)}:${p2(mi)}:${p2(s)} UTC ${Y}`; num = false; break;
      case '%': return '%';
      default: return m;
    }
    if (bandera === '-' && num) v = v.replace(/^[0 ]+(?=.)/, '');
    else if (bandera === '_' && num) v = v.replace(/^0+(?=.)/, (z) => ' '.repeat(z.length));
    else if (bandera === '0' && num) v = v.replace(/^ +/, (z) => '0'.repeat(z.length));
    else if (bandera === '^') v = v.toUpperCase();
    else if (bandera === '#') v = v === v.toUpperCase() ? v.toLowerCase() : v.toUpperCase();
    if (ancho) v = v.padStart(Number(ancho), num && bandera !== '_' && bandera !== '-' ? '0' : ' ');
    return v;
  });
}

// Una fecha escrita como la entiende GNU (touch -d, find -newermt): ms, o null si no se entiende. Lo de
// siempre: @segundos, now/today/yesterday/tomorrow, 2020-01-01[ T]00:00[:00[.fracción]], 01/31/2020,
// «Jan 1 2020», «1 Jan 2020», 10:00, la zona (UTC, Z, +0100) y lo relativo (+1 day, 2 hours ago, next week).
function fechaDe(t, ahora = Date.now()) {
  let s = t.trim().toLowerCase();
  if (s.startsWith('@')) { const m = /^@([-+]?\d+(?:\.\d+)?)$/.exec(s); return m ? Number(m[1]) * 1000 : null; }
  const dia0 = fechaLocal(ahora);
  let Y = dia0.getUTCFullYear(), Mo = dia0.getUTCMonth(), D = dia0.getUTCDate(), h = null, mi = 0, se = 0, ms = 0, zona = null;
  let hayFecha = false, hayHora = false, rel = 0, relMes = 0;
  const unidades = { sec: 1e3, second: 1e3, min: 6e4, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, fortnight: 12096e5, month: 'm', year: 'y' };
  const unidad = (w) => { w = w.replace(/s$/, ''); return unidades[w]; };
  const relativo = (n, w) => { const un = unidad(w); if (un === undefined) return false; if (un === 'm') relMes += n; else if (un === 'y') relMes += 12 * n; else rel += n * un; return true; };
  const toks = s.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    let x = toks[i];
    let m;
    if (x === 'now') continue;
    if (x === 'today') { hayFecha = true; continue; }
    if (x === 'yesterday') { rel -= 864e5; continue; }
    if (x === 'tomorrow') { rel += 864e5; continue; }
    if (x === 'utc' || x === 'gmt' || x === 'z' || x === 'utc0') { zona = 0; continue; }
    if (x === 'ago') { rel = -rel; relMes = -relMes; continue; }
    if ((x === 'next' || x === 'last' || x === 'this') && toks[i + 1] && unidad(toks[i + 1]) !== undefined) { relativo(x === 'next' ? 1 : x === 'last' ? -1 : 0, toks[++i]); continue; }
    if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:t(.*))?$/.exec(x))) {
      Y = +m[1]; Mo = +m[2] - 1; D = +m[3]; hayFecha = true;
      if (m[4] !== undefined) { if (m[4]) toks.splice(i + 1, 0, m[4]); }
      continue;
    }
    if ((m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(x))) { Mo = +m[1] - 1; D = +m[2]; if (m[3]) Y = m[3].length === 2 ? 1900 + (+m[3] < 69 ? 100 : 0) + +m[3] : +m[3]; hayFecha = true; continue; }
    if ((m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(z|[-+]\d{2}:?\d{2})?$/.exec(x))) {
      h = +m[1]; mi = +m[2]; se = +(m[3] ?? 0); ms = m[4] ? Number('0.' + m[4]) * 1000 : 0; hayHora = true;
      if (m[5] === 'z') zona = 0;
      else if (m[5]) { const z = m[5].replace(':', ''); zona = (z[0] === '-' ? -1 : 1) * (+z.slice(1, 3) * 60 + +z.slice(3, 5)); }
      if (toks[i + 1] === 'am' || toks[i + 1] === 'pm') { if (toks[++i] === 'pm' && h < 12) h += 12; else if (toks[i] === 'am' && h === 12) h = 0; }
      continue;
    }
    if ((m = /^[-+]\d{2}:?\d{2}$/.exec(x)) && (hayHora || hayFecha)) { const z = x.replace(':', ''); zona = (z[0] === '-' ? -1 : 1) * (+z.slice(1, 3) * 60 + +z.slice(3, 5)); continue; }
    const mes = MESES.findIndex((n) => x.startsWith(n.toLowerCase()) && MESES_L[MESES.indexOf(n)].toLowerCase().startsWith(x));
    if (mes >= 0) {
      Mo = mes; hayFecha = true;
      if (/^\d{1,2}$/.test(toks[i + 1] ?? '')) { D = +toks[++i]; if (/^\d{4}$/.test(toks[i + 1] ?? '')) Y = +toks[++i]; }
      continue;
    }
    if (DIAS_L.some((n) => n.toLowerCase().startsWith(x) && x.length >= 3)) continue;
    if ((m = /^([-+]?\d+)$/.exec(x))) {
      const n = +m[1];
      if (toks[i + 1] && unidad(toks[i + 1]) !== undefined) { relativo(n, toks[++i]); continue; }
      if (/^\d{1,2}$/.test(x) && toks[i + 1] && MESES.some((n2) => toks[i + 1].startsWith(n2.toLowerCase()))) { D = n; continue; }
      if (/^\d{4}$/.test(x) && hayFecha) { Y = n; continue; }
      return null;
    }
    if (unidad(x) !== undefined) { relativo(1, x); continue; }
    return null;
  }
  if (!hayHora && (hayFecha || false)) { h = 0; }
  let base;
  if (h === null) base = Date.UTC(Y, Mo, D) + (dia0.getTime() - Date.UTC(dia0.getUTCFullYear(), dia0.getUTCMonth(), dia0.getUTCDate()));
  else base = Date.UTC(Y, Mo, D, h, mi, se) + ms;
  base = zona === null ? deLocal(base) : base - zona * 6e4;
  if (relMes) { const b = new Date(base); b.setUTCMonth(b.getUTCMonth() + relMes); base = b.getTime(); }
  return base + rel;
}
// touch -t [[CC]YY]MMDDhhmm[.ss]
function fechaT(t) {
  const m = /^(\d{2})?(\d{2})?(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{2}))?$/.exec(t);
  if (!m) return null;
  let Y;
  if (m[1] && m[2]) Y = +(m[1] + m[2]);
  else if (m[1]) Y = +m[1] < 69 ? 2000 + +m[1] : 1900 + +m[1];
  else Y = fechaLocal(Date.now()).getUTCFullYear();
  const mo = +m[3], D = +m[4], h = +m[5], mi = +m[6], s = +(m[7] ?? 0);
  if (mo < 1 || mo > 12 || D < 1 || D > 31 || h > 23 || mi > 59 || s > 60) return null;
  return deLocal(Date.UTC(Y, mo - 1, D, h, mi, s));
}

// ---------------------------------------------------------------- nombres entre comillas
const CTRL = /[\x00-\x1f\x7f\uDC80-\uDCFF]/;
const ESC_C = { '\x07': 'a', '\b': 'b', '\f': 'f', '\n': 'n', '\r': 'r', '\t': 't', '\v': 'v' };
const octal3 = (c) => '\\' + (c.charCodeAt(0) >= 0xDC80 && c.charCodeAt(0) <= 0xDCFF ? c.charCodeAt(0) - 0xDC00 : c.charCodeAt(0)).toString(8).padStart(3, '0');
const escC = (s, comilla) => s.replace(/[\x00-\x1f\x7f\\"\uDC80-\uDCFF ]/g, (c) => {
  if (c === '\\') return '\\\\';
  if (c === '"') return comilla ? '\\"' : '"';
  if (c === ' ') return comilla ? ' ' : '\\ ';
  return ESC_C[c] ? '\\' + ESC_C[c] : octal3(c);
});
const ESPECIAL = /[\t\n !"$&'()*;<>?[\\\]^`{|}]|^[#~]|[=]/;
// como quotearg de GNU: literal, escape (-b), c (-Q), shell, shell-always, shell-escape, shell-escape-always
function citar(s, estilo, ocultarCtrl = false) {
  switch (estilo) {
    case 'literal': case 'locale': return ocultarCtrl ? s.replace(/[\x00-\x1f\x7f\uDC80-\uDCFF]/g, '?') : s;
    case 'escape': return escC(s, false);
    case 'c': return '"' + escC(s, true) + '"';
    default: {
      const siempre = estilo.endsWith('always');
      const escapar = estilo.startsWith('shell-escape');
      if (!siempre && s !== '' && !ESPECIAL.test(s) && !CTRL.test(s)) return s;
      if (CTRL.test(s) && (escapar || !ocultarCtrl)) {
        if (!escapar) return "'" + s.replace(/'/g, "'\\''") + "'";
        // trozos normales entre '…' y los de control como $'\n'
        let out = '', normal = '';
        const cerrar = () => { if (normal) { out += "'" + normal.replace(/'/g, "'\\''") + "'"; normal = ''; } };
        for (const c of s) { if (CTRL.test(c)) { cerrar(); out += "$'" + (ESC_C[c] ? '\\' + ESC_C[c] : octal3(c)) + "'"; } else normal += c; }
        cerrar();
        return out;
      }
      const t = ocultarCtrl ? s.replace(/[\x00-\x1f\x7f\uDC80-\uDCFF]/g, '?') : s;
      if (t.includes("'") && !/[\\"$`!]/.test(t)) return '"' + t + '"';
      return "'" + t.replace(/'/g, "'\\''") + "'";
    }
  }
}
// como quote() de GNU en los mensajes: 'nombre'
const q = (s) => (s.includes("'") ? '"' + s + '"' : "'" + s + "'");

// ---------------------------------------------------------------- comodines (find -name, ls --hide)
const CLASES = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: ' \\t\\n\\r\\f\\v', blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~', print: ' -~', graph: '!-~', cntrl: '\\x00-\\x1f\\x7f', xdigit: '0-9A-Fa-f' };
function globRe(pat, { ci = false, periodo = false } = {}) {
  let r = '';
  const esc = (c) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '\\' && i + 1 < pat.length) { r += esc(pat[++i]); continue; }
    if (c === '*') { r += '.*'; continue; }
    if (c === '?') { r += '.'; continue; }
    if (c === '[') {
      let j = i + 1, neg = false, cl = '';
      if (pat[j] === '!' || pat[j] === '^') { neg = true; j++; }
      if (pat[j] === ']') { cl += '\\]'; j++; }
      while (j < pat.length && pat[j] !== ']') {
        if (pat[j] === '[' && pat[j + 1] === ':') {
          const k = pat.indexOf(':]', j + 2);
          if (k > 0 && CLASES[pat.slice(j + 2, k)]) { cl += CLASES[pat.slice(j + 2, k)]; j = k + 2; continue; }
        }
        if (pat[j] === '\\' && j + 1 < pat.length) { cl += '\\' + pat[j + 1]; j += 2; continue; }
        cl += pat[j] === '^' || pat[j] === '[' ? '\\' + pat[j] : pat[j];
        j++;
      }
      if (j >= pat.length) { r += '\\['; continue; }
      r += (neg ? '[^' : '[') + cl + ']';
      i = j;
      continue;
    }
    r += esc(c);
  }
  return new RegExp('^' + (periodo && pat[0] !== '.' ? '(?!\\.)' : '') + r + '$', ci ? 'is' : 's');
}

// ---------------------------------------------------------------- leer y escribir contenido
// escribe bytes en la ruta (absoluta) y deja al nodo nuevo los permisos, el dueño y el inodo del viejo
function* guardar(u, r, b, viejo = u.fs.get(r)) {
  yield* u.escribir(r, aTexto(b), false);
  const nd = u.fs.get(r);
  if (nd && viejo && nd !== viejo) for (const k of ['modo', 'x', 'uid', 'gid', 'ino']) if (viejo[k] !== undefined) nd[k] = viejo[k];
  return nd;
}
// el contenido de un nodo ya resuelto (fichero, dispositivo o fifo)
function* contenido(u, r, nd, max = Infinity) {
  if (nd.t === 'c') {
    if (nd.dev === 'zero') return new Uint8Array(Math.min(max, 1 << 20));
    if (nd.dev === 'urandom' || nd.dev === 'random') return azar(Math.min(max, 1 << 20));
    return new Uint8Array(0);
  }
  if (nd.t !== 'f' || !u.tam(nd)) return new Uint8Array(0);
  return yield* u.leerBytes(r);
}
function azar(n) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)));
  return b;
}
// copias de contenido en la GPU (pares origen, destino: rutas absolutas), todas en una ronda
function* copiarContenidos(u, pares) {
  if (pares.length) yield* u.correr(['nativo-copiar', ...pares.flat()]);
}
function* quitarRutas(u, rutas) {
  if (rutas.length) yield* u.correr(['nativo-quitar', ...rutas]);
}
// las preguntas (-i): una línea de la entrada estándar; sí si empieza por y o Y
function preguntar(u, texto) {
  u.err(texto);
  u._resp ??= lineasDe(u.entrada());
  const r = u._resp.shift();
  return r !== undefined && /^[yY]/.test(r);
}
// copias de seguridad (--backup, -b): el nombre de la copia de r, o null (none)
function nombreCopia(u, r, control, sufijo) {
  if (control === 'none' || control === 'off') return null;
  const numeradas = () => {
    const d = padre(r), b = base(r);
    let n = 0;
    for (const h of u.hijos(d)) { const m = new RegExp('^' + b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.~(\\d+)~$').exec(h.n); if (m) n = Math.max(n, +m[1]); }
    return n;
  };
  if (control === 'numbered' || control === 't') return `${r}.~${numeradas() + 1}~`;
  if (control === 'existing' || control === 'nil') { const n = numeradas(); return n ? `${r}.~${n + 1}~` : r + sufijo; }
  return r + sufijo;
}
const CONTROLES = ['none', 'off', 'simple', 'never', 'existing', 'nil', 'numbered', 't'];
function controlCopia(u, v) {
  if (v === true) return 'existing';
  return deLista(u, 'backup', v, CONTROLES);
}

// ---------------------------------------------------------------- ls, dir, vdir
// Columnas como GNU ls -C/-x: tantas como quepan en el ancho, cada una tan ancha como su nombre más largo + 2,
// rellenando con tabuladores cada `tab` columnas (0: solo espacios). items: [{txt, len}]
export function columnasLs(items, ancho = 80, { porColumnas = true, tab = 8, fin = '\n' } = {}) {
  const n = items.length;
  if (!n) return '';
  const MIN = 3;
  const maxCols = Math.min(Number.isFinite(ancho) ? Math.max(1, Math.ceil(ancho / MIN)) : n, n);
  const info = [];
  for (let i = 0; i < maxCols; i++) info.push({ ok: true, len: (i + 1) * MIN, col: new Array(i + 1).fill(MIN) });
  for (let f = 0; f < n; f++) {
    const L = items[f].len;
    for (let i = 0; i < maxCols; i++) {
      const c = info[i];
      if (!c.ok) continue;
      const idx = porColumnas ? Math.floor(f / Math.floor((n + i) / (i + 1))) : f % (i + 1);
      const real = L + (idx === i ? 0 : 2);
      if (c.col[idx] < real) { c.len += real - c.col[idx]; c.col[idx] = real; c.ok = c.len <= ancho; }
    }
  }
  let cols = maxCols;
  while (cols > 1 && !info[cols - 1].ok) cols--;
  const col = info[cols - 1].col;
  const sangrar = (desde, hasta) => {
    let s = '';
    while (desde < hasta) {
      if (tab && Math.floor(hasta / tab) > Math.floor((desde + 1) / tab)) { s += '\t'; desde += tab - (desde % tab); }
      else { s += ' '; desde++; }
    }
    return s;
  };
  let out = '';
  if (porColumnas) {
    const filas = Math.ceil(n / cols);
    for (let fila = 0; fila < filas; fila++) {
      let c = 0, f = fila, pos = 0;
      for (;;) {
        const it = items[f], w = col[c++];
        out += it.txt;
        f += filas;
        if (f >= n) break;
        out += sangrar(pos + it.len, pos + w);
        pos += w;
      }
      out += fin;
    }
    return out;
  }
  let pos = 0, w = col[0];
  out += items[0].txt;
  for (let f = 1; f < n; f++) {
    const c = f % cols;
    if (c === 0) { out += fin; pos = 0; }
    else { out += sangrar(pos + items[f - 1].len, pos + w); pos += w; }
    out += items[f].txt;
    w = col[c];
  }
  return out + fin;
}
// ls -m: separados por comas, partiendo las líneas en el ancho
function comas(items, ancho, fin = '\n') {
  let out = '', pos = 0;
  items.forEach((it, i) => {
    if (i) { if (pos + it.len + 2 < ancho) { out += ', '; pos += 2; } else { out += ',' + fin; pos = 0; } }
    out += it.txt;
    pos += it.len;
  });
  return items.length ? out + fin : '';
}
// el orden de versiones (ls -v, sort -V): los números por su valor
function versionCmp(a, b) {
  const re = /(\d+|\D+)/g;
  const A = a.match(re) ?? [], B = b.match(re) ?? [];
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const x = A[i], y = B[i];
    if (x === y) continue;
    if (/^\d/.test(x) && /^\d/.test(y)) { const d = BigInt(x) - BigInt(y); if (d) return d < 0n ? -1 : 1; continue; }
    const tx = x.startsWith('~'), ty = y.startsWith('~');
    if (tx !== ty) return tx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return A.length - B.length;
}
const anchoTexto = (s) => [...s].length;

// Los colores de GNU ls sin LS_COLORS (los de fábrica). null: sin color
export function colorDe(nd) {
  if (!nd) return null;
  const mo = modoDe(nd);
  switch (nd.t) {
    case 'd': return mo & 0o1000 ? (mo & 2 ? '30;42' : '37;44') : mo & 2 ? '34;42' : '01;34';
    case 'l': return '01;36';
    case 'p': return '33';
    case 's': return '01;35';
    case 'c': case 'b': return '01;33';
    case 'f': return mo & 0o4000 ? '37;41' : mo & 0o2000 ? '30;43' : mo & 0o111 ? '01;32' : null;
  }
  return null;
}
// Pinta nombres como ls: el primero con color lleva delante un \e[0m
export function pintorLs() {
  let visto = false;
  return (txt, nd) => {
    const c = colorDe(nd);
    if (!c) return txt;
    const pre = visto ? '' : '\x1b[0m';
    visto = true;
    return `${pre}\x1b[${c}m${txt}\x1b[0m`;
  };
}

const LS_LARGAS = { all: ['a', 0], 'almost-all': ['A', 0], author: ['author', 0], escape: ['b', 0], 'block-size': ['block-size', 1],
  'ignore-backups': ['B', 0], color: ['color', 2], colour: ['color', 2], context: ['Z', 0], directory: ['d', 0], dired: ['D', 0],
  classify: ['F', 2], 'file-type': ['file-type', 0], format: ['format', 1], 'full-time': ['full-time', 0],
  'group-directories-first': ['gdf', 0], 'no-group': ['G', 0], 'human-readable': ['h', 0], si: ['si', 0],
  'dereference-command-line': ['H', 0], 'dereference-command-line-symlink-to-dir': ['dcl', 0], hide: ['hide', 1],
  hyperlink: ['hyperlink', 2], 'indicator-style': ['ind', 1], inode: ['i', 0], ignore: ['I', 1], kibibytes: ['k', 0],
  dereference: ['L', 0], literal: ['N', 0], 'numeric-uid-gid': ['n', 0], 'hide-control-chars': ['q', 0],
  'show-control-chars': ['scc', 0], 'quote-name': ['Q', 0], 'quoting-style': ['qs', 1], reverse: ['r', 0], recursive: ['R', 0],
  size: ['s', 0], sort: ['sort', 1], time: ['time', 1], 'time-style': ['ts', 1], tabsize: ['T', 1], width: ['w', 1], zero: ['zero', 0], ...comunes };
const CUANDO_SI = ['always', 'yes', 'force'], CUANDO_NO = ['never', 'no', 'none'], CUANDO_TTY = ['auto', 'tty', 'if-tty'];

function* ls(u, args, variante = 'ls') {
  const { o, op } = leer(u, args, 'aAbBcCdDfFgGhHiI:klLmnNopqQrRsStT:uUvw:xXZ1', LS_LARGAS, { ayuda: 2 });
  if (ayudaVersion(u, o, '[OPTION]... [FILE]...')) return;
  sistema(u);
  const tty = !!u.tty;
  const c = { fmt: variante === 'dir' ? 'C' : variante === 'vdir' ? 'l' : tty ? 'C' : '1', fmtDado: false, todos: 0, B: false, ocultar: [], ignorar: [],
    d: false, R: false, deref: null, orden: 'name', ordenDado: false, rev: false, tiempo: 'mtime', ind: 'none', i: false, s: false, n: false,
    sinDueno: false, sinGrupo: false, autor: false, bloque: null, humano: 0, cita: variante === 'ls' ? (tty ? 'shell-escape' : 'literal') : 'escape',
    ctrl: tty, ancho: (tty && u.ses?.cols) || 80, tab: 8, color: tty, estilo: null, gdf: false, fin: '\n', Z: false };
  const formato = (f) => { c.fmt = f; c.fmtDado = true; };
  for (const [k, v] of o) {
    switch (k) {
      case 'a': c.todos = 2; break;
      case 'A': c.todos = 1; break;
      case 'author': c.autor = true; break;
      case 'b': c.cita = 'escape'; break;
      case 'B': c.B = true; break;
      case 'c': c.tiempo = 'ctime'; break;
      case 'C': formato('C'); break;
      case 'color':
        if (v === true || CUANDO_SI.includes(v)) c.color = true;
        else if (CUANDO_NO.includes(v)) c.color = false;
        else if (CUANDO_TTY.includes(v)) c.color = tty;
        else deLista(u, 'color', v, [...CUANDO_SI, ...CUANDO_NO, ...CUANDO_TTY]);
        break;
      case 'd': c.d = true; break;
      case 'f': c.todos = 2; c.orden = 'none'; c.ordenDado = true; break;
      case 'F':
        if (v === true || CUANDO_SI.includes(v) || (CUANDO_TTY.includes(v) && tty)) c.ind = 'classify';
        else if (!CUANDO_NO.includes(v) && !CUANDO_TTY.includes(v)) deLista(u, 'classify', v, [...CUANDO_SI, ...CUANDO_NO, ...CUANDO_TTY]);
        break;
      case 'file-type': c.ind = 'file-type'; break;
      case 'format': formato({ long: 'l', verbose: 'l', commas: 'm', horizontal: 'x', across: 'x', vertical: 'C', 'single-column': '1' }[deLista(u, 'format', v, ['verbose', 'long', 'commas', 'horizontal', 'across', 'vertical', 'single-column'])]); break;
      case 'full-time': formato('l'); c.estilo = 'full-iso'; break;
      case 'g': formato('l'); c.sinDueno = true; break;
      case 'G': c.sinGrupo = true; break;
      case 'gdf': c.gdf = true; break;
      case 'h': c.humano = 1024; c.bloque = null; break;   // la última de -h, --si y --block-size manda
      case 'si': c.humano = 1000; c.bloque = null; break;
      case 'H': c.deref = 'H'; break;
      case 'dcl': c.deref = 'dir'; break;
      case 'hide': c.ocultar.push(globRe(v, { periodo: true })); break;
      case 'ind': c.ind = deLista(u, 'indicator-style', v, ['none', 'slash', 'file-type', 'classify']); break;
      case 'i': c.i = true; break;
      case 'I': c.ignorar.push(globRe(v, { periodo: true })); break;
      case 'l': formato('l'); break;
      case 'L': c.deref = 'L'; break;
      case 'm': formato('m'); break;
      case 'n': formato('l'); c.n = true; break;
      case 'N': c.cita = 'literal'; break;
      case 'o': formato('l'); c.sinGrupo = true; break;
      case 'p': c.ind = 'slash'; break;
      case 'q': c.ctrl = true; break;
      case 'scc': c.ctrl = false; break;
      case 'Q': c.cita = 'c'; break;
      case 'qs': c.cita = deLista(u, 'quoting-style', v, ['literal', 'shell', 'shell-always', 'shell-escape', 'shell-escape-always', 'c', 'escape', 'locale', 'clocale']); if (c.cita === 'clocale') c.cita = 'c'; break;
      case 'r': c.rev = true; break;
      case 'R': c.R = true; break;
      case 's': c.s = true; break;
      case 'S': c.orden = 'size'; c.ordenDado = true; break;
      case 'sort': c.orden = deLista(u, 'sort', v, ['none', 'time', 'size', 'extension', 'version', 'width', 'name']); c.ordenDado = true; break;
      case 't': c.orden = 'time'; c.ordenDado = true; break;
      case 'time': c.tiempo = { atime: 'atime', access: 'atime', use: 'atime', ctime: 'ctime', status: 'ctime', mtime: 'mtime', modification: 'mtime', birth: 'btime', creation: 'btime' }[deLista(u, 'time', v, ['atime', 'access', 'use', 'ctime', 'status', 'mtime', 'modification', 'birth', 'creation'])]; break;
      case 'ts': c.estilo = v; break;
      case 'T': if (!/^\d+$/.test(v)) falla(`invalid tab size: ${q(v)}`, 2); c.tab = +v; break;
      case 'u': c.tiempo = 'atime'; break;
      case 'U': c.orden = 'none'; c.ordenDado = true; break;
      case 'v': c.orden = 'version'; c.ordenDado = true; break;
      case 'w': if (!/^\d+$/.test(v)) falla(`invalid line width: ${q(v)}`, 2); c.ancho = +v || Infinity; break;
      case 'x': formato('x'); break;
      case 'X': c.orden = 'extension'; c.ordenDado = true; break;
      case 'Z': c.Z = true; break;
      case 'zero': c.fin = '\0'; c.ctrl = false; if (!c.fmtDado) c.fmt = '1'; break;
      case '1': if (c.fmt !== 'l') c.fmt = '1'; break;
      case 'block-size': { const b = tamBloque(v); if (!b) falla(`invalid --block-size argument ${q(v)}`, 2); c.bloque = b; c.humano = 0; break; }
    }
  }
  if (c.color) c.tab = 0;   // como GNU: con colores, sin tabuladores
  const pinta = c.color ? pintorLs() : (t) => t;
  if (c.tiempo !== 'mtime' && !c.ordenDado && c.fmt !== 'l') c.orden = 'time';
  c.deref ??= c.d || c.ind === 'classify' || c.fmt === 'l' ? 'never' : 'dir';
  const blq = c.bloque ?? (c.humano ? { tam: 1, humano: c.humano } : { tam: 1024, humano: 0 });
  let estilo = c.estilo ?? 'locale';
  if (estilo.startsWith('posix-')) estilo = 'locale';
  if (!['full-iso', 'long-iso', 'iso', 'locale'].includes(estilo) && !estilo.startsWith('+'))
    falla(`invalid argument ${q(c.estilo)} for 'time style'\nValid arguments are:\n  - [posix-]full-iso\n  - [posix-]long-iso\n  - [posix-]iso\n  - [posix-]locale\n  - +FORMAT (e.g., +%H:%M) for a 'date'-style format${intenta(u)}`, 2);
  const ahora = Date.now();
  const fechaTxt = (t) => {
    const reciente = t > ahora - 15778476000 && t <= ahora;
    switch (estilo) {
      case 'full-iso': return fechaCompleta(t);
      case 'long-iso': return strftime('%Y-%m-%d %H:%M', t);
      case 'iso': return reciente ? strftime('%m-%d %H:%M', t) : strftime('%Y-%m-%d ', t);
      case 'locale': return reciente ? strftime('%b %e %H:%M', t) : strftime('%b %e  %Y', t);
      default: { const [viejo, nuevo = viejo] = estilo.slice(1).split('\n'); return strftime(reciente ? nuevo : viejo, t); }
    }
  };
  const tiempoDe = (nd) => (c.tiempo === 'atime' ? atime(nd) : c.tiempo === 'ctime' ? ctime(nd) : c.tiempo === 'btime' ? nd.btime ?? mtime(nd) : mtime(nd));
  const citado = (s) => citar(s, c.cita, c.ctrl);
  const indicador = (nd) => {
    if (c.ind === 'none' || !nd) return '';
    if (nd.t === 'd') return '/';
    if (c.ind === 'slash') return '';
    if (nd.t === 'l') return '@';
    if (nd.t === 'p') return '|';
    if (nd.t === 's') return '=';
    if (c.ind === 'classify' && nd.t === 'f' && (modoDe(nd) & 0o111)) return '*';
    return '';
  };
  // una entrada: su nombre, su nodo (el del enlace o, si se sigue, el de su destino) y lo que se ordena
  const entrada = (nombre, r, linea) => {
    let nd = u.fs.get(r);
    if (!nd) return null;
    let rc = r;
    if (nd.t === 'h') { rc = nd.a; nd = u.fs.get(rc); if (!nd) return null; }
    const e = { nombre, r: rc, nd, enlace: null, objetivo: null };
    if (nd.t === 'l') {
      const rt = resolverRuta(u.fs, padre(rc), nd.dest, true);
      const nt = u.fs.get(rt);
      const seguir = c.deref === 'L' || (linea && (c.deref === 'H' || (c.deref === 'dir' && nt?.t === 'd')));
      if (seguir && nt) { e.nd = nt; e.r = rt; }
      else { e.enlace = nd.dest; e.objetivo = nt ?? null; }
    }
    e.tam = tamDe(u, e.nd);
    e.t = tiempoDe(e.nd);
    e.ancho = anchoTexto(citado(nombre));
    return e;
  };
  const porNombre = (a, b) => (a.nombre < b.nombre ? -1 : a.nombre > b.nombre ? 1 : 0);
  const ext = (n) => { const i = n.lastIndexOf('.'); return i >= 0 ? n.slice(i) : ''; };
  const comparar = {
    name: porNombre, none: null,
    size: (a, b) => b.tam - a.tam || porNombre(a, b),
    time: (a, b) => b.t - a.t || porNombre(a, b),
    extension: (a, b) => { const x = ext(a.nombre), y = ext(b.nombre); return x < y ? -1 : x > y ? 1 : porNombre(a, b); },
    version: (a, b) => versionCmp(a.nombre, b.nombre) || porNombre(a, b),
    width: (a, b) => a.ancho - b.ancho || porNombre(a, b),
  }[c.orden];
  const ordenar = (es) => {
    if (comparar) es.sort(c.rev ? (a, b) => comparar(b, a) : comparar);
    if (c.gdf) { const d = es.filter((e) => e.nd.t === 'd'), f = es.filter((e) => e.nd.t !== 'd'); es.splice(0, es.length, ...d, ...f); }
    return es;
  };
  const bloquesTxt = (e) => enUnidades(bloques(u, e.nd) * 512, blq);
  const tamTxt = (e) => (c.humano ? humano(e.tam, c.humano) : c.bloque ? enUnidades(e.tam, c.bloque) : String(e.tam));
  // con los anchos de todos (los directorios de la línea de órdenes también cuentan, como en GNU)
  const largo = (es, todos = es) => {
    const filas = todos.map((e) => {
      const nd = e.nd;
      const dev = nd.t === 'c' || nd.t === 'b' ? RDEV[nd.dev] ?? [0, 0] : null;
      return {
        ino: String(inodo(nd)), bl: c.s ? bloquesTxt(e) : '', modo: cadenaModo(nd), enl: String(enlacesDe(u, e.r, nd)),
        due: c.n ? String(uidDe(nd)) : nomU(uidDe(nd)), gru: c.n ? String(gidDe(nd)) : nomG(gidDe(nd)),
        tam: dev ? '' : tamTxt(e), dev, fecha: fechaTxt(e.t),
        nom: () => pinta(citado(e.nombre), e.enlace !== null ? { t: 'l' } : nd) + (e.enlace !== null ? ' -> ' + (c.ind === 'file-type' || c.ind === 'classify' ? pinta(citado(e.enlace), e.objetivo) : citado(e.enlace)) + (c.ind === 'slash' ? '' : indicador(e.objetivo)) : indicador(nd)),
      };
    });
    const w = (k) => Math.max(0, ...filas.map((f) => anchoTexto(f[k])));
    const wMaj = Math.max(0, ...filas.filter((f) => f.dev).map((f) => String(f.dev[0]).length));
    const wMin = Math.max(0, ...filas.filter((f) => f.dev).map((f) => String(f.dev[1]).length));
    const wTam = Math.max(w('tam'), wMaj ? wMaj + 2 + wMin : 0);
    const W = { ino: w('ino'), bl: w('bl'), enl: w('enl'), due: w('due'), gru: w('gru') };
    return filas.slice(0, es.length).map((f) => {
      let s = '';
      if (c.i) s += f.ino.padStart(W.ino) + ' ';
      if (c.s) s += f.bl.padStart(W.bl) + ' ';
      s += f.modo + ' ' + f.enl.padStart(W.enl) + ' ';
      if (!c.sinDueno) s += f.due.padEnd(W.due) + ' ';
      if (!c.sinGrupo) s += f.gru.padEnd(W.gru) + ' ';
      if (c.autor) s += f.due.padEnd(W.due) + ' ';
      if (c.Z) s += '? ';
      s += (f.dev ? `${String(f.dev[0]).padStart(wMaj)}, ${String(f.dev[1]).padStart(wMin)}` : f.tam).padStart(wTam) + ' ';
      return s + f.fecha + ' ' + f.nom() + c.fin;
    }).join('');
  };
  const corto = (es) => {
    const inos = c.i ? es.map((e) => String(inodo(e.nd))) : [];
    const bls = c.s ? es.map(bloquesTxt) : [];
    const wI = Math.max(0, ...inos.map((x) => x.length)), wB = Math.max(0, ...bls.map((x) => x.length));
    return es.map((e, k) => {
      let pre = '';
      if (c.i) pre += (c.fmt === 'm' ? inos[k] : inos[k].padStart(wI)) + ' ';
      if (c.s) pre += (c.fmt === 'm' ? bls[k] : bls[k].padStart(wB)) + ' ';
      if (c.Z) pre += '? ';
      const nom = citado(e.nombre), ind = indicador(e.nd);
      return { txt: pre + pinta(nom, e.enlace !== null ? { t: 'l' } : e.nd) + ind, len: anchoTexto(pre + nom + ind) };
    });
  };
  const listar = (es, conTotal, todos = es) => {
    let t = '';
    if (conTotal && (c.fmt === 'l' || c.s)) t += `total ${enUnidades(es.reduce((a, e) => a + bloques(u, e.nd), 0) * 512, blq)}${c.fin}`;
    if (!es.length) return t;
    if (c.fmt === 'l') return t + largo(es, todos);
    const items = corto(es);
    if (c.fmt === '1') return t + items.map((x) => x.txt + c.fin).join('');
    if (c.fmt === 'm') return t + comas(items, c.ancho, c.fin);
    return t + columnasLs(items, c.ancho, { porColumnas: c.fmt === 'C', tab: c.tab, fin: c.fin });
  };
  const mostrar = (n) => {
    if (c.todos === 0 && n[0] === '.') return false;
    if (c.B && n.endsWith('~')) return false;
    if (c.ignorar.some((re) => re.test(n))) return false;
    if (c.todos === 0 && c.ocultar.some((re) => re.test(n))) return false;
    return true;
  };

  let st = 0, out = '', primero = true;
  const ops = op.length ? op : ['.'];
  const fich = [], dirs = [];
  for (const p of ops) {
    const e = entrada(p, rutaL(u, p), true);
    if (!e) { u.err(`${u.n}: cannot access ${q(p)}: No such file or directory\n`); st = 2; continue; }
    if (e.nd.t === 'd' && !c.d) dirs.push(e); else fich.push(e);
  }
  ordenar(fich);
  ordenar(dirs);
  if (fich.length) { out += listar(fich, false, [...fich, ...dirs]); primero = false; }
  const cabecera = ops.length > 1 || c.R;
  const vistos = new Set();
  const listarDir = (e, nombre) => {
    if (c.R) {
      if (vistos.has(e.r)) { u.err(`${u.n}: ${nombre}: not listing already-listed directory\n`); st = Math.max(st, 2); return; }
      vistos.add(e.r);
    }
    const r = e.r;
    let es = hijosDe(u, r, c.orden !== 'none').filter((h) => mostrar(h.n)).map((h) => entrada(h.n, unir(r, h.n), false)).filter(Boolean);
    if (c.todos === 2) es = [entrada('.', r, false), entrada('..', padre(r), false), ...es].filter(Boolean);
    ordenar(es);
    if (cabecera) { if (!primero) out += '\n'; out += citado(nombre) + ':' + c.fin; }
    primero = false;
    out += listar(es, true);
    if (out.length > 1 << 20) { u.out(out); out = ''; }
    if (c.R) for (const x of es) if (x.nd.t === 'd' && x.enlace === null && x.nombre !== '.' && x.nombre !== '..') listarDir(x, unir(nombre, x.nombre));
  };
  for (const e of dirs) listarDir(e, e.nombre);
  u.out(out);
  return u.st(st);
}
FICHEROS.ls = (u, a) => ls(u, a, 'ls');
FICHEROS.dir = (u, a) => ls(u, a, 'dir');
FICHEROS.vdir = (u, a) => ls(u, a, 'vdir');

// ---------------------------------------------------------------- mkdir, rmdir, touch
const ahoraDir = (u, r) => { const nd = u.fs.get(r); if (nd?.t === 'd') nd.mtime = nd.ctime = Date.now(); };
FICHEROS.mkdir = function* (u, args) {
  const { o, op } = leer(u, args, 'm:pvZ', { mode: ['m', 1], parents: ['p', 0], verbose: ['v', 0], context: ['Z', 2], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... DIRECTORY...')) return;
  let modo = null, pp = false, v = false;
  for (const [k, x] of o) { if (k === 'm') modo = x; else if (k === 'p') pp = true; else if (k === 'v') v = true; }
  if (!op.length) falla(`missing operand${intenta(u)}`);
  let m = null;
  if (modo !== null) { m = nuevoModo(modo, 0o777, true, UMASK); if (m === null) falla(`invalid mode ${q(modo)}`); }
  let st = 0;
  const crear = (r, nombre, conModo) => {
    if (prohibido(u.fs, r)) { u.err(`mkdir: cannot create directory ${q(nombre)}: Permission denied\n`); st = 1; return false; }
    const nd = { t: 'd', mtime: Date.now() };
    if (conModo !== null) ponerModo(nd, conModo);
    u.fs.set(r, nd);
    ahoraDir(u, padre(r));
    if (v) u.out(`mkdir: created directory ${q(nombre)}\n`);
  };
  for (const d of op) {
    const rl = rutaL(u, d);
    if (u.fs.has(rl)) {
      if (pp && u.fs.get(rutaS(u, d))?.t === 'd') continue;
      u.err(`mkdir: cannot create directory ${q(d)}: File exists\n`); st = 1; continue;
    }
    if (pp) {
      const partes = d.split('/');
      let pref = d.startsWith('/') ? '/' : '', mal = null;
      for (let i = 0; i < partes.length - 1; i++) {
        if (!partes[i]) continue;
        pref = pref === '' ? partes[i] : unir(pref, partes[i]);
        if (partes[i] === '.' || partes[i] === '..') continue;
        const rp = rutaS(u, pref), np = u.fs.get(rp);
        if (np) { if (np.t !== 'd') { mal = `cannot create directory ${q(d)}: Not a directory`; break; } continue; }
        if (crear(rp, pref, null) === false) { mal = ''; break; }
      }
      if (mal === '') continue;
      if (mal) { u.err(`mkdir: ${mal}\n`); st = 1; continue; }
    }
    const pd = u.fs.get(padre(rl));
    if (!pd || pd.t !== 'd') { u.err(`mkdir: cannot create directory ${q(d)}: ${pd ? 'Not a directory' : 'No such file or directory'}\n`); st = 1; continue; }
    crear(rl, d, m);
  }
  return u.st(st);
};

FICHEROS.rmdir = function* (u, args) {
  const { o, op } = leer(u, args, 'pv', { parents: ['p', 0], verbose: ['v', 0], 'ignore-fail-on-non-empty': ['ign', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... DIRECTORY...')) return;
  const pp = o.some(([k]) => k === 'p'), v = o.some(([k]) => k === 'v'), ign = o.some(([k]) => k === 'ign');
  if (!op.length) falla(`missing operand${intenta(u)}`);
  let st = 0;
  // 1 si lo quitó, 0 si no estaba vacío y se ignora, -1 si falló
  const quitar = (nombre, deP) => {
    if (v) u.out(`rmdir: removing directory, ${q(nombre)}\n`);
    const r = rutaL(u, nombre), nd = u.fs.get(r);
    let mal = null;
    if (!nd) mal = 'No such file or directory';
    else if (nd.t !== 'd') mal = 'Not a directory';
    else if (r === '/') mal = 'Device or resource busy';
    else if (prohibido(u.fs, r, true)) mal = 'Permission denied';
    else if (!vacio(u, r)) { if (ign) return 0; mal = 'Directory not empty'; }
    if (mal) { u.err(`rmdir: failed to remove ${deP ? 'directory ' : ''}${q(nombre)}: ${mal}\n`); return -1; }
    u.fs.delete(r);
    ahoraDir(u, padre(r));
    return 1;
  };
  for (const d of op) {
    const x0 = quitar(d);
    if (x0 < 0) st = 1;
    if (x0 <= 0 || !pp) continue;
    let x = d.replace(/\/+$/, '');
    for (let i = x.lastIndexOf('/'); i > 0; i = x.lastIndexOf('/')) {
      x = x.slice(0, i).replace(/\/+$/, '');
      if (!x) break;
      const y = quitar(x, true);
      if (y < 0) { st = 1; break; }
      if (y === 0) break;
    }
  }
  return u.st(st);
};

FICHEROS.touch = function* (u, args) {
  const { o, op } = leer(u, args, 'acd:fhmr:t:', { 'no-create': ['c', 0], date: ['d', 1], 'no-dereference': ['h', 0], reference: ['r', 1], time: ['time', 1], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... FILE...')) return;
  let a = false, m = false, crear = true, h = false, fecha = null, ref = null;
  for (const [k, v] of o) {
    switch (k) {
      case 'a': a = true; break;
      case 'm': m = true; break;
      case 'c': crear = false; break;
      case 'h': h = true; break;
      case 'd': fecha = fechaDe(v); if (fecha === null) falla(`invalid date format ${q(v)}`); break;
      case 't': fecha = fechaT(v); if (fecha === null) falla(`invalid date format ${q(v)}`); break;
      case 'r': ref = v; break;
      case 'time': if (['access', 'atime', 'use'].includes(deLista(u, 'time', v, ['atime', 'access', 'use', 'mtime', 'modify']))) a = true; else m = true; break;
    }
  }
  if (!a && !m) a = m = true;
  if (!op.length) falla(`missing file operand${intenta(u)}`);
  let ta, tm;
  if (ref !== null) {
    const rn = h ? nodoL(u.fs, rutaL(u, ref)) : u.fs.get(rutaS(u, ref));
    if (!rn) falla(`failed to get attributes of ${q(ref)}: No such file or directory`);
    ta = atime(rn); tm = mtime(rn);
    if (fecha !== null) { const dif = fecha - Date.now(); ta += dif; tm += dif; }
  } else ta = tm = fecha ?? Date.now();
  let st = 0;
  for (const f of op) {
    if (f === '-') continue;
    const r = h ? rutaL(u, f) : rutaS(u, f);
    let nd = h ? nodoL(u.fs, r) : u.fs.get(r);
    if (!nd) {
      if (!crear) continue;
      const pd = u.fs.get(padre(r));
      if (h || !pd || pd.t !== 'd') { u.err(`touch: ${h ? 'setting times of' : 'cannot touch'} ${q(f)}: ${pd && pd.t !== 'd' ? 'Not a directory' : 'No such file or directory'}\n`); st = 1; continue; }
      if (prohibido(u.fs, r)) { u.err(`touch: cannot touch ${q(f)}: Permission denied\n`); st = 1; continue; }
      nd = { t: 'f', d: 0, mtime: Date.now() };
      u.fs.set(r, nd);
      ahoraDir(u, padre(r));
    } else if (prohibido(u.fs, r)) { u.err(`touch: cannot touch ${q(f)}: Permission denied\n`); st = 1; continue; }
    if (m) nd.mtime = tm;
    if (a) nd.atime = ta;
    nd.ctime = Date.now();
  }
  return u.st(st);
};

// ---------------------------------------------------------------- rm
FICHEROS.rm = function* (u, args) {
  const { o, op } = leer(u, args, 'dfiIrRv', { force: ['f', 0], interactive: ['interactive', 2], 'one-file-system': ['x', 0], 'no-preserve-root': ['npr', 0],
    'preserve-root': ['pr', 2], recursive: ['r', 0], dir: ['d', 0], verbose: ['v', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... [FILE]...')) return;
  let f = false, pregunta = 'never', r = false, d = false, v = false, raiz = true;
  for (const [k, x] of o) {
    switch (k) {
      case 'f': f = true; pregunta = 'never'; break;
      case 'i': pregunta = 'always'; f = false; break;
      case 'I': pregunta = 'once'; f = false; break;
      case 'interactive': pregunta = x === true ? 'always' : { never: 'never', no: 'never', none: 'never', once: 'once', always: 'always', yes: 'always' }[deLista(u, 'interactive', x, ['never', 'no', 'none', 'once', 'always', 'yes'])]; if (pregunta !== 'never') f = false; break;
      case 'r': case 'R': r = true; break;
      case 'd': d = true; break;
      case 'v': v = true; break;
      case 'npr': raiz = false; break;
      case 'pr': raiz = true; break;
    }
  }
  if (!op.length) { if (f) return u.st(0); falla(`missing operand${intenta(u)}`); }
  if (pregunta === 'once' && (op.length > 3 || r)
    && !preguntar(u, `rm: remove ${op.length} argument${op.length > 1 ? 's' : ''}${r ? ' recursively' : ''}? `)) return u.st(0);
  let st = 0;
  const quitar = [];
  const quitado = (x) => quitar.some((y) => x === y || x.startsWith(y + '/'));
  const que = (nd) => (nd.t === 'd' ? 'directory' : nd.t === 'f' ? (u.tam(nd) ? 'regular file' : 'regular empty file') : nd.t === 'l' ? 'symbolic link' : nd.t === 'p' ? 'fifo' : 'character special file');
  const HOME = '/home/user';
  // quita lo de debajo y luego el directorio; true si quitó todo
  const recorrerQuitar = (nombre, ruta, soloDentro = false) => {
    if (pregunta === 'always' && !preguntar(u, `rm: descend into directory ${q(nombre)}? `)) return false;
    let todo = true;
    for (const h of u.hijos(ruta)) {
      const n = unir(nombre, h.n), rr = unir(ruta, h.n);
      const nd = nodoL(u.fs, rr);
      if (!nd) continue;
      if (nd.t === 'd') { if (!recorrerQuitar(n, rr)) todo = false; continue; }
      if (pregunta === 'always' && !preguntar(u, `rm: remove ${que(nd)} ${q(n)}? `)) { todo = false; continue; }
      quitar.push(rr);
      if (v) u.out(`removed ${q(n)}\n`);
    }
    if (!todo || soloDentro) return todo;
    if (pregunta === 'always' && !preguntar(u, `rm: remove directory ${q(nombre)}? `)) return false;
    quitar.push(ruta);
    if (v) u.out(`removed directory ${q(nombre)}\n`);
    return true;
  };
  for (const p of op) {
    const b = base(p);
    if (b === '.' || b === '..') { u.err(`rm: refusing to remove '.' or '..' directory: skipping ${q(p)}\n`); st = 1; continue; }
    const rr = rutaL(u, p);
    const nd = quitado(rr) ? undefined : nodoL(u.fs, rr);
    // «enlace/» a un directorio: como GNU, se borra lo de dentro y el enlace no se puede
    if (/\/$/.test(p) && u.fs.get(rutaL(u, p.replace(/\/+$/, '')))?.t === 'l') {
      if (nd?.t === 'd' && r) recorrerQuitar(p, rr, true);
      u.err(`rm: cannot remove ${q(p)}: ${nd?.t === 'd' && !r ? 'Is a directory' : 'Not a directory'}\n`); st = 1; continue;
    }
    if (!nd) { if (!f) { u.err(`rm: cannot remove ${q(p)}: No such file or directory\n`); st = 1; } continue; }
    if (rr !== '/' && rr !== HOME && (nd.t !== 'd' || r) && prohibido(u.fs, rr, true)) { u.err(`rm: cannot remove ${q(p)}: Permission denied\n`); st = 1; continue; }
    if (nd.t === 'd' && u.fs.get(rr)?.t === 'd') {
      if (rr === '/' && raiz && r) { u.err("rm: it is dangerous to operate recursively on '/'\nrm: use --no-preserve-root to override this failsafe\n"); st = 1; continue; }
      if (rr === HOME || rr === '/') { u.err(`rm: refusing to remove ${q(p)}\n`); st = 1; continue; }
      if (!r) {
        if (!d) { u.err(`rm: cannot remove ${q(p)}: Is a directory\n`); st = 1; continue; }
        if (!vacio(u, rr)) { u.err(`rm: cannot remove ${q(p)}: Directory not empty\n`); st = 1; continue; }
        if (pregunta === 'always' && !preguntar(u, `rm: remove directory ${q(p)}? `)) continue;
        quitar.push(rr);
        if (v) u.out(`removed directory ${q(p)}\n`);
        continue;
      }
      if (!recorrerQuitar(p, rr)) { if (pregunta !== 'always') st = 1; }
      continue;
    }
    if (pregunta === 'always' && !preguntar(u, `rm: remove ${que(u.fs.get(rr)?.t === 'h' ? nd : u.fs.get(rr))} ${q(p)}? `)) continue;
    quitar.push(rr);
    if (v) u.out(`removed ${q(p)}\n`);
  }
  for (const x of new Set(quitar.map(padre))) ahoraDir(u, x);
  yield* quitarRutas(u, quitar);
  return u.st(st);
};

// ---------------------------------------------------------------- cp
const CP_LARGAS = { archive: ['a', 0], 'attributes-only': ['attr', 0], backup: ['backup', 2], 'copy-contents': ['cc', 0], 'no-dereference': ['P', 0],
  force: ['f', 0], interactive: ['i', 0], link: ['l', 0], dereference: ['L', 0], 'no-clobber': ['n', 0], preserve: ['preserve', 2],
  'no-preserve': ['nopreserve', 1], parents: ['parents', 0], recursive: ['R', 0], reflink: ['reflink', 2], 'remove-destination': ['rd', 0],
  sparse: ['sparse', 1], 'strip-trailing-slashes': ['sts', 0], 'symbolic-link': ['s', 0], suffix: ['S', 1], 'target-directory': ['t', 1],
  'no-target-directory': ['T', 0], update: ['u', 2], verbose: ['v', 0], 'one-file-system': ['x', 0], context: ['Z', 2], debug: ['debug', 0],
  'keep-directory-symlink': ['kds', 0], ...comunes };
const ATRIBUTOS = ['mode', 'ownership', 'timestamps', 'links', 'context', 'xattr', 'all'];
// el destino de cp/mv/ln/install: [{src, dst (nombre a mostrar)}] y si el destino es un directorio
function destinos(u, op, t, T, nombre) {
  if (t !== null) {
    const nd = u.fs.get(rutaS(u, t));
    if (!nd) falla(`target directory ${q(t)}: No such file or directory`);
    if (nd.t !== 'd') falla(`target ${q(t)} is not a directory`);
    if (!op.length) falla(`missing file operand${intenta(u)}`);
    return op.map((s) => ({ src: s, dst: unir(t, base(s)) }));
  }
  if (!op.length) falla(`missing file operand${intenta(u)}`);
  if (op.length === 1) falla(`missing destination file operand after ${q(op[0])}${intenta(u)}`);
  const dest = op[op.length - 1];
  if (T) {
    if (op.length > 2) falla(`extra operand ${q(op[2])}${intenta(u)}`);
    return [{ src: op[0], dst: dest }];
  }
  const nd = u.fs.get(rutaS(u, dest));
  if (nd?.t === 'd') return op.slice(0, -1).map((s) => ({ src: s, dst: unir(dest, base(s)) }));
  if (op.length > 2) falla(`target ${q(dest)} is not a directory`);
  return [{ src: op[0], dst: dest }];
}

FICHEROS.cp = function* (u, args) {
  const { o, op } = leer(u, args, 'abdfHilLnpPrRsS:t:TuvxZ', CP_LARGAS);
  if (ayudaVersion(u, o, '[OPTION]... [-T] SOURCE DEST')) return;
  const c = { rec: false, deref: null, pres: new Set(), clobber: 'yes', update: null, backup: null, sufijo: '~', link: false, sym: false, attr: false,
    parents: false, t: null, T: false, v: false, rd: false, cc: false, force: false };
  for (const [k, v] of o) {
    switch (k) {
      case 'a': c.rec = true; c.deref = 'P'; for (const x of ['mode', 'ownership', 'timestamps', 'links']) c.pres.add(x); break;
      case 'attr': c.attr = true; break;
      case 'b': c.backup = 'existing'; break;
      case 'backup': c.backup = controlCopia(u, v); break;
      case 'cc': c.cc = true; break;
      case 'd': c.deref = 'P'; c.pres.add('links'); break;
      case 'f': c.clobber = c.clobber === 'no' ? 'no' : 'yes'; c.force = true; break;
      case 'i': c.clobber = 'ask'; break;
      case 'n': c.clobber = 'no'; break;
      case 'H': c.deref = 'H'; break;
      case 'l': c.link = true; break;
      case 'L': c.deref = 'L'; break;
      case 'P': c.deref = 'P'; break;
      case 'p': for (const x of ['mode', 'ownership', 'timestamps']) c.pres.add(x); break;
      case 'preserve': for (const x of (v === true ? 'mode,ownership,timestamps' : v).split(',')) { const a = deLista(u, 'preserve', x, ATRIBUTOS); if (a === 'all') ['mode', 'ownership', 'timestamps', 'links'].forEach((y) => c.pres.add(y)); else c.pres.add(a); } break;
      case 'nopreserve': for (const x of v.split(',')) { const a = deLista(u, 'no-preserve', x, ATRIBUTOS); if (a === 'all') c.pres.clear(); else c.pres.delete(a); } break;
      case 'parents': c.parents = true; break;
      case 'r': case 'R': c.rec = true; break;
      case 'rd': c.rd = true; break;
      case 's': c.sym = true; break;
      case 'S': c.sufijo = v; c.backup ??= 'existing'; break;
      case 't': c.t = v; break;
      case 'T': c.T = true; break;
      case 'u': c.update = v === true ? 'older' : deLista(u, 'update', v, ['all', 'none', 'none-fail', 'older']); break;
      case 'v': c.v = true; break;
    }
  }
  if (c.update === 'none') c.clobber = 'no';
  if (c.deref === null) c.deref = c.rec || c.sym ? 'P' : 'L';
  if (c.parents) {
    const dest = c.t ?? op[op.length - 1];
    if (op.length < (c.t ? 1 : 2)) falla(op.length ? `missing destination file operand after ${q(op[0])}${intenta(u)}` : `missing file operand${intenta(u)}`);
    if (u.fs.get(rutaS(u, dest))?.t !== 'd') falla(`with --parents, the destination must be a directory${intenta(u)}`);
  }
  const lista = c.parents ? (c.t ? op : op.slice(0, -1)).map((s) => ({ src: s, dst: unir(c.t ?? op[op.length - 1], s.replace(/^\/+/, '')) }))
    : destinos(u, op, c.t, c.T);
  let st = 0;
  const pares = [], despues = [], basura = [];
  const ahora = Date.now();
  const mal = (t) => { u.err(`cp: ${t}\n`); st = 1; return false; };
  // los atributos de la copia nueva (después de copiar el contenido, que deja un nodo nuevo)
  const atributos = (sNd, r, viejo) => despues.push(() => {
    const nd = u.fs.get(r);
    if (!nd) return;
    if (viejo) { for (const k of ['modo', 'x', 'uid', 'gid', 'ino']) if (viejo[k] !== undefined) nd[k] = viejo[k]; }
    else if (!c.pres.has('mode')) ponerModo(nd, modoDe(sNd) & ~UMASK & 0o777);
    if (c.pres.has('mode')) ponerModo(nd, modoDe(sNd));
    if (c.pres.has('timestamps')) { nd.mtime = mtime(sNd); nd.atime = atime(sNd); }
    if (c.pres.has('ownership') && uidDe(sNd) === UID) { if (sNd.gid !== undefined) nd.gid = sNd.gid; }
  });
  const copiar = (sNom, sR, dNom, dR, linea) => {
    const sRL = sR;   // el nombre de la fuente
    let sNd = u.fs.get(sR);
    if (!sNd) return mal(`cannot stat ${q(sNom)}: No such file or directory`);
    if (sNd.t === 'h') { sR = sNd.a; sNd = u.fs.get(sR); }
    if (sNd.t === 'l' && (c.deref === 'L' || (c.deref === 'H' && linea))) {
      sR = resolverRuta(u.fs, padre(sR), sNd.dest, true);
      sNd = u.fs.get(sR);
      if (!sNd) return mal(`cannot stat ${q(sNom)}: No such file or directory`);
    }
    const dRL = dR;   // el nombre del destino (si es un enlace duro, dR pasa a ser su fichero)
    let dNd = u.fs.get(dR);
    if (dNd?.t === 'h') { dR = dNd.a; dNd = u.fs.get(dR); }
    // el destino que es un enlace simbólico: se escribe a través de él (salvo que haya que hacer un enlace)
    if (dNd?.t === 'l' && !(sNd.t === 'd') && !c.link && !c.sym && sNd.t !== 'l' && !c.rd) {
      const rt = resolverRuta(u.fs, padre(dR), dNd.dest, true);
      if (!u.fs.has(rt)) return mal(`not writing through dangling symlink ${q(dNom)}`);
      dR = rt; dNd = u.fs.get(rt);
    }
    if (sNd.t === 'd') {
      if (!c.rec) return mal(`-r not specified; omitting directory ${q(sNom)}`);
      if (dR === sR || dR.startsWith(sR + '/')) return mal(`cannot copy a directory, ${q(sNom)}, into itself, ${q(dNom)}`);
      if (dNd && dNd.t === 'l') { const rt = resolverRuta(u.fs, padre(dR), dNd.dest, true); if (u.fs.get(rt)?.t === 'd') { dR = rt; dNd = u.fs.get(rt); } }
      if (dNd && dNd.t !== 'd') return mal(`cannot overwrite non-directory ${q(dNom)} with directory ${q(sNom)}`);
      if (!dNd) {
        const pd = u.fs.get(padre(dR));
        if (!pd || pd.t !== 'd') return mal(`cannot create directory ${q(dNom)}: No such file or directory`);
        if (prohibido(u.fs, dR)) return mal(`cannot create directory ${q(dNom)}: Permission denied`);
        const nd = { t: 'd', mtime: ahora };
        ponerModo(nd, c.pres.has('mode') ? modoDe(sNd) : modoDe(sNd) & ~UMASK);
        u.fs.set(dR, nd);
        if (c.v) u.out(`${q(sNom)} -> ${q(dNom)}\n`);
      }
      const hs = u.hijos(sR).map((h) => h.n);
      let ok = true;
      for (const n of hs) if (!copiar(unir(sNom, n), unir(sR, n), unir(dNom, n), unir(dR, n), false)) ok = false;
      if (c.pres.has('timestamps')) { const r = dR; despues.push(() => { const nd = u.fs.get(r); if (nd) { nd.mtime = mtime(sNd); nd.atime = atime(sNd); } }); }
      return ok;
    }
    let viejo = null, copia = null;
    if (dNd?.t !== 'd' && (dNd || u.fs.has(padre(dR))) && prohibido(u.fs, dR)) return mal(`cannot create regular file ${q(dNom)}: Permission denied`);
    if (dNd) {
      if (c.clobber === 'no' && dNd.t !== 'd') { if (c.update === 'none-fail') return mal(`not replacing ${q(dNom)}`); return true; }
      const conCopia = c.backup && c.backup !== 'none' && c.backup !== 'off';
      // el mismo fichero: con el mismo nombre solo vale -f con copia (la copia sale de la de seguridad); con
      // otro nombre (enlace duro), con copia de seguridad o -f (el contenido ya es el mismo)
      if (dR === sR || (sNd.t !== 'l' && canon(u.fs, dR) === canon(u.fs, sR))) {
        const mismoNombre = dRL === sRL;
        if (mismoNombre ? !(conCopia && c.force) : !(conCopia || c.force)) return mal(`${q(sNom)} and ${q(dNom)} are the same file`);
        if (!conCopia) return true;
      }
      if (dNd.t === 'd') return mal(`cannot overwrite directory ${q(dNom)} with non-directory`);
      if (c.update === 'older' && mtime(dNd) >= mtime(sNd)) return true;
      if (c.update === 'none-fail') return mal(`not replacing ${q(dNom)}`);
      if (c.clobber === 'ask' && !preguntar(u, `cp: overwrite ${q(dNom)}? `)) return true;
      if (conCopia) {
        // la copia de seguridad se lleva el nombre (con su fichero, que puede tener más nombres)
        copia = nombreCopia(u, dRL, c.backup, c.sufijo);
        if (u.fs.has(copia)) basura.push(mover(u, copia));
        moverNodos(u.fs, dRL, copia, true);
        dR = dRL;
        if (!u.fs.has(sR)) sR = canon(u.fs, copia);   // la fuente era ese nombre: se copia de la copia
      } else if (c.link || c.sym || sNd.t !== 'f' || c.rd) basura.push(mover(u, dR));
      else viejo = dNd;
    } else {
      const pd = u.fs.get(padre(dR));
      if (!pd || pd.t !== 'd') return mal(`cannot create regular file ${q(dNom)}: ${pd ? 'Not a directory' : 'No such file or directory'}`);
    }
    const verbo = () => { if (c.v) u.out(`${q(sNom)} -> ${q(dNom)}${copia ? ` (backup: ${q(dNom + copia.slice(dRL.length))})` : ''}\n`); };
    if (c.link) {
      if (sNd.t === 'd') return mal(`cannot create hard link ${q(dNom)} to ${q(sNom)}`);
      u.fs.set(dR, { t: 'h', a: sR });
      marcarEnlaces(u);
    } else if (c.sym) {
      if (!sNom.startsWith('/') && dNom.includes('/') && padre(dR) !== u.cwd) return mal(`${q(dNom)}: can make relative symbolic links only in current directory`);
      u.fs.set(dR, { t: 'l', dest: sNom, mtime: ahora });
      marcarEnlaces(u);
    } else if (sNd.t === 'l') {
      u.fs.set(dR, { t: 'l', dest: sNd.dest, mtime: c.pres.has('timestamps') ? mtime(sNd) : ahora });
      marcarEnlaces(u);
    } else if (sNd.t === 'p' && c.rec && !c.cc) {
      const nd = { t: 'p', d: 0, mtime: ahora };
      ponerModo(nd, modoDe(sNd) & (c.pres.has('mode') ? 0o7777 : ~UMASK));
      u.fs.set(dR, nd);
    } else if (sNd.t === 'c' && c.rec && !c.cc) {
      u.fs.set(dR, { ...sNd, mtime: ahora, ino: undefined });
    } else if (c.attr) {
      if (!dNd) u.fs.set(dR, { t: 'f', d: 0, mtime: ahora });
      atributos(sNd, dR, viejo);
    } else {
      pares.push([sR, dR]);
      atributos(sNd, dR, viejo);
    }
    verbo();
    return true;
  };
  for (const { src, dst } of lista) {
    let s = src, d = dst;
    if (o.some(([k]) => k === 'sts')) s = s.replace(/(.)\/+$/, '$1');
    if (c.parents) {
      // los directorios del camino de la fuente, dentro del destino
      const partes = src.split('/').filter(Boolean);
      let r = rutaS(u, c.t ?? op[op.length - 1]), nom = c.t ?? op[op.length - 1], sr = src.startsWith('/') ? '' : '';
      let ok = true;
      for (let i = 0; i < partes.length - 1; i++) {
        sr = sr === '' && !src.startsWith('/') ? partes[i] : sr + '/' + partes[i];
        r = unir(r, partes[i]); nom = unir(nom, partes[i]);
        const nd = u.fs.get(r);
        if (nd) { if (nd.t !== 'd') { ok = mal(`${q(nom)} exists but is not a directory`); break; } continue; }
        const sn = u.fs.get(rutaS(u, src.startsWith('/') ? '/' + sr : sr));
        const nuevo = { t: 'd', mtime: ahora };
        ponerModo(nuevo, sn && c.pres.has('mode') ? modoDe(sn) : 0o755);
        u.fs.set(r, nuevo);
        if (c.v) u.out(`${src.startsWith('/') ? '/' + sr : sr} -> ${q(nom)}\n`);
      }
      if (!ok) continue;
    }
    const sR = rutaL(u, s);
    if (!u.fs.has(sR)) { mal(`cannot stat ${q(src)}: No such file or directory`); continue; }
    copiar(src, sR, d, rutaL(u, d), true);
  }
  yield* quitarRutas(u, basura);
  yield* copiarContenidos(u, pares);
  for (const f of despues) f();
  return u.st(st);
};
// aparta una ruta a la papelera (se suelta al final con quitarRutas); devuelve su sitio en la papelera
let papelera = 0;
function mover(u, r) {
  const a = `/\u0000papelera/${++papelera}`;
  moverNodos(u.fs, r, a, true);
  return a;
}

// ---------------------------------------------------------------- mv
FICHEROS.mv = function* (u, args) {
  const { o, op } = leer(u, args, 'bfinS:t:TuvZ', { backup: ['backup', 2], force: ['f', 0], interactive: ['i', 0], 'no-clobber': ['n', 0],
    'strip-trailing-slashes': ['sts', 0], suffix: ['S', 1], 'target-directory': ['t', 1], 'no-target-directory': ['T', 0], update: ['u', 2],
    verbose: ['v', 0], context: ['Z', 0], exchange: ['exchange', 0], 'no-copy': ['nocopy', 0], debug: ['debug', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... [-T] SOURCE DEST')) return;
  let clobber = 'yes', update = null, backup = null, sufijo = '~', t = null, T = false, v = false, sts = false, inter = false;
  for (const [k, x] of o) {
    switch (k) {
      case 'f': clobber = 'yes'; break;
      case 'i': clobber = 'ask'; break;
      case 'n': clobber = 'no'; break;
      case 'b': backup = 'existing'; break;
      case 'backup': backup = controlCopia(u, x); break;
      case 'S': sufijo = x; backup ??= 'existing'; break;
      case 't': t = x; break;
      case 'T': T = true; break;
      case 'u': update = x === true ? 'older' : deLista(u, 'update', x, ['all', 'none', 'none-fail', 'older']); break;
      case 'v': v = true; break;
      case 'sts': sts = true; break;
      case 'exchange': inter = true; break;
    }
  }
  if (update === 'none') clobber = 'no';
  const lista = destinos(u, sts ? op.map((s) => s.replace(/(.)\/+$/, '$1')) : op, t, T);
  let st = 0;
  const basura = [];
  const mal = (x) => { u.err(`mv: ${x}\n`); st = 1; };
  for (const { src, dst } of lista) {
    const sR = rutaL(u, src), sNd0 = u.fs.get(sR);
    if (!sNd0) { mal(`cannot stat ${q(src)}: No such file or directory`); continue; }
    const sNd = nodoL(u.fs, sR) ?? sNd0;
    let dR = rutaL(u, dst);
    if (dR === sR) { mal(`${q(src)} and ${q(dst)} are the same file`); continue; }
    if (dR.startsWith(sR + '/')) { mal(`cannot move ${q(src)} to a subdirectory of itself, ${q(dst)}`); continue; }
    const pd = u.fs.get(padre(dR));
    if (!pd || pd.t !== 'd') { mal(`cannot move ${q(src)} to ${q(dst)}: ${pd ? 'Not a directory' : 'No such file or directory'}`); continue; }
    if (prohibido(u.fs, sR, true) || prohibido(u.fs, dR, true)) { mal(`cannot move ${q(src)} to ${q(dst)}: Permission denied`); continue; }
    const dNd = nodoL(u.fs, dR);
    let copia = null;
    if (dNd || u.fs.has(dR)) {
      if (inter) {
        // --exchange: se cambian los dos de sitio
        const a = mover(u, dR);
        moverNodos(u.fs, sR, dR, true);
        moverNodos(u.fs, a, sR, true);
        if (v) u.out(`exchanged ${q(src)} <-> ${q(dst)}\n`);
        continue;
      }
      if (canon(u.fs, dR) === canon(u.fs, sR) && sNd0.t !== 'l') { mal(`${q(src)} and ${q(dst)} are the same file`); continue; }
      if (dNd?.t === 'd') {
        if (sNd.t !== 'd') { mal(`cannot overwrite directory ${q(dst)} with non-directory`); continue; }
        if (!vacio(u, dR)) { mal(`cannot move ${q(src)} to ${q(dst)}: Directory not empty`); continue; }
      } else if (sNd.t === 'd' && sNd0.t === 'd') { mal(`cannot overwrite non-directory ${q(dst)} with directory ${q(src)}`); continue; }
      if (clobber === 'no') { if (update === 'none-fail') mal(`not replacing ${q(dst)}`); continue; }
      if (update === 'older' && dNd && mtime(dNd) >= mtime(sNd)) continue;
      if (update === 'none-fail') { mal(`not replacing ${q(dst)}`); continue; }
      if (clobber === 'ask' && !preguntar(u, `mv: overwrite ${q(dst)}? `)) continue;
      if (backup && backup !== 'none' && backup !== 'off') {
        copia = nombreCopia(u, dR, backup, sufijo);
        if (u.fs.has(copia)) basura.push(mover(u, copia));
        moverNodos(u.fs, dR, copia, true);
      } else basura.push(mover(u, dR));
    }
    moverNodos(u.fs, sR, dR, true);
    ahoraDir(u, padre(sR));
    ahoraDir(u, padre(dR));
    if (v) u.out(`renamed ${q(src)} -> ${q(dst)}${copia ? ` (backup: ${q(dst + copia.slice(dR.length))})` : ''}\n`);
  }
  yield* quitarRutas(u, basura);
  return u.st(st);
};

// ---------------------------------------------------------------- ln, link, unlink
// la ruta relativa de un directorio a una ruta (absolutas)
function relativa(desde, a) {
  const A = desde.split('/').filter(Boolean), B = a.split('/').filter(Boolean);
  let i = 0;
  while (i < A.length && i < B.length && A[i] === B[i]) i++;
  return [...A.slice(i).map(() => '..'), ...B.slice(i)].join('/') || '.';
}
FICHEROS.ln = function* (u, args) {
  const { o, op } = leer(u, args, 'bdFfinLPrsS:t:Tv', { backup: ['backup', 2], directory: ['d', 0], force: ['f', 0], interactive: ['i', 0],
    logical: ['L', 0], 'no-dereference': ['n', 0], physical: ['P', 0], relative: ['r', 0], symbolic: ['s', 0], suffix: ['S', 1],
    'target-directory': ['t', 1], 'no-target-directory': ['T', 0], verbose: ['v', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... [-T] TARGET LINK_NAME')) return;
  let sym = false, force = false, inter = false, logico = false, n = false, rel = false, backup = null, sufijo = '~', t = null, T = false, v = false;
  for (const [k, x] of o) {
    switch (k) {
      case 's': sym = true; break;
      case 'f': force = true; inter = false; break;
      case 'i': inter = true; force = false; break;
      case 'L': logico = true; break;
      case 'P': logico = false; break;
      case 'n': n = true; break;
      case 'r': rel = true; break;
      case 'b': backup = 'existing'; break;
      case 'backup': backup = controlCopia(u, x); break;
      case 'S': sufijo = x; backup ??= 'existing'; break;
      case 't': t = x; break;
      case 'T': T = true; break;
      case 'v': v = true; break;
    }
  }
  if (rel && !sym) falla(`cannot do --relative without --symbolic${intenta(u)}`);
  let lista;
  if (t === null && !T && op.length === 1) lista = [{ src: op[0], dst: base(op[0]) }];
  else if (t === null && !T && op.length === 2 && !n) lista = destinos(u, op, null, false);
  else if (t === null && !T && op.length === 2 && n) {
    const nd = u.fs.get(rutaL(u, op[1]));
    lista = nd?.t === 'd' ? [{ src: op[0], dst: unir(op[1], base(op[0])) }] : [{ src: op[0], dst: op[1] }];
  } else lista = destinos(u, op, t, T);
  let st = 0;
  const basura = [];
  const mal = (x) => { u.err(`ln: ${x}\n`); st = 1; };
  for (const { src, dst } of lista) {
    const lR = rutaL(u, dst);
    let tR = null;
    if (!sym) {
      tR = logico ? rutaS(u, src) : rutaL(u, src);
      const tn = nodoL(u.fs, tR);
      if (!tn) { mal(`failed to access ${q(src)}: No such file or directory`); continue; }
      if (tn.t === 'd') { mal(`${src}: hard link not allowed for directory`); continue; }
      tR = canon(u.fs, tR);
    }
    const ex = u.fs.get(lR);
    if ((!ex || force || backup) && u.fs.has(padre(lR)) && prohibido(u.fs, lR, true)) { mal(`failed to create ${sym ? 'symbolic' : 'hard'} link ${q(dst)}: Permission denied`); continue; }
    let copia = null;
    if (ex) {
      const exN = nodoL(u.fs, lR);
      if (!sym && canon(u.fs, lR) === tR) {
        if (!force || ex.t !== 'h') { mal(`${q(src)} and ${q(dst)} are the same file`); continue; }
      }
      if (!force && !inter && !backup) { mal(`failed to create ${sym ? 'symbolic' : 'hard'} link ${q(dst)}: File exists`); continue; }
      if (inter && !preguntar(u, `ln: replace ${q(dst)}? `)) continue;
      if (exN?.t === 'd' && ex.t === 'd') { mal(`${q(dst)}: cannot overwrite directory`); continue; }
      if (backup && backup !== 'none' && backup !== 'off') {
        copia = nombreCopia(u, lR, backup, sufijo);
        if (u.fs.has(copia)) basura.push(mover(u, copia));
        moverNodos(u.fs, lR, copia, true);
      } else basura.push(mover(u, lR));
    }
    const pd = u.fs.get(padre(lR));
    if (!pd || pd.t !== 'd') { mal(`failed to create ${sym ? 'symbolic' : 'hard'} link ${q(dst)}: ${pd ? 'Not a directory' : 'No such file or directory'}`); continue; }
    if (sym) {
      const dest = rel ? relativa(resolverRuta(u.fs, '/', padre(lR), true), canonica(u.fs, u.cwd, src, 'm')) : src;
      u.fs.set(lR, { t: 'l', dest, mtime: Date.now() });
      if (v) u.out(`${q(dst)} -> ${q(dest)}${copia ? ` (backup: ${q(dst + copia.slice(lR.length))})` : ''}\n`);
    } else {
      u.fs.set(lR, { t: 'h', a: tR });
      const tn = u.fs.get(tR);
      if (tn) tn.ctime = Date.now();
      if (v) u.out(`${q(dst)} => ${q(src)}${copia ? ` (backup: ${q(dst + copia.slice(lR.length))})` : ''}\n`);
    }
    marcarEnlaces(u);
    ahoraDir(u, padre(lR));
  }
  yield* quitarRutas(u, basura);
  return u.st(st);
};
FICHEROS.link = function* (u, args) {
  const { o, op } = leer(u, args, '', comunes);
  if (ayudaVersion(u, o, 'FILE1 FILE2')) return;
  if (op.length < 2) falla(op.length ? `missing operand after ${q(op[0])}${intenta(u)}` : `missing operand${intenta(u)}`);
  if (op.length > 2) falla(`extra operand ${q(op[2])}${intenta(u)}`);
  const [a, b] = op;
  const tR = rutaL(u, a), tn = nodoL(u.fs, tR);
  const lR = rutaL(u, b), pd = u.fs.get(padre(lR));
  let mal = null;
  if (!tn) mal = 'No such file or directory';
  else if (tn.t === 'd') mal = 'Operation not permitted';
  else if (u.fs.has(lR)) mal = 'File exists';
  else if (!pd || pd.t !== 'd') mal = pd ? 'Not a directory' : 'No such file or directory';
  else if (prohibido(u.fs, lR)) mal = 'Permission denied';
  if (mal) falla(`cannot create link ${q(b)} to ${q(a)}: ${mal}`);
  u.fs.set(lR, { t: 'h', a: canon(u.fs, tR) });
  marcarEnlaces(u);
  ahoraDir(u, padre(lR));
  return u.st(0);
};
FICHEROS.unlink = function* (u, args) {
  const { o, op } = leer(u, args, '', comunes);
  if (ayudaVersion(u, o, 'FILE')) return;
  if (!op.length) falla(`missing operand${intenta(u)}`);
  if (op.length > 1) falla(`extra operand ${q(op[1])}${intenta(u)}`);
  const r = rutaL(u, op[0]), nd = nodoL(u.fs, r);
  if (!nd) falla(`cannot unlink ${q(op[0])}: No such file or directory`);
  if (nd.t === 'd' && u.fs.get(r).t === 'd') falla(`cannot unlink ${q(op[0])}: Is a directory`);
  if (prohibido(u.fs, r, true)) falla(`cannot unlink ${q(op[0])}: Permission denied`);
  ahoraDir(u, padre(r));
  yield* quitarRutas(u, [r]);
  return u.st(0);
};

// ---------------------------------------------------------------- readlink, realpath
// La ruta canónica (absoluta, sin enlaces ni . ni ..). modo: 'e' (todo tiene que existir), 'f' (todo menos el
// último) o 'm' (nada). null si no se puede.
function canonica(fs, cwd, p, modo) {
  const pila = (p.startsWith('/') ? p : cwd + '/' + p).split('/').reverse();
  const r = [];
  let saltos = 0;
  while (pila.length) {
    const x = pila.pop();
    if (!x || x === '.') continue;
    if (x === '..') { r.pop(); continue; }
    r.push(x);
    const nd = fs.get('/' + r.join('/'));
    const ultimo = !pila.length;   // con una barra al final, el último tiene que ser un directorio
    if (!nd) {
      if (modo === 'e' || (modo === 'f' && !ultimo)) return null;
      continue;
    }
    if (nd.t === 'l') {   // un enlace duro es un nombre de verdad: no se sigue
      if (++saltos > 40) return null;
      r.pop();
      const dest = nd.dest;
      if (dest.startsWith('/')) r.length = 0;
      const partes = dest.split('/');
      for (let i = partes.length - 1; i >= 0; i--) pila.push(partes[i]);
      continue;
    }
    if (nd.t !== 'd' && !ultimo && modo !== 'm') return null;
  }
  return '/' + r.join('/');
}
FICHEROS.readlink = function* (u, args) {
  const { o, op } = leer(u, args, 'efmnqsvz', { canonicalize: ['f', 0], 'canonicalize-existing': ['e', 0], 'canonicalize-missing': ['m', 0],
    'no-newline': ['n', 0], quiet: ['q', 0], silent: ['q', 0], verbose: ['v', 0], zero: ['z', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... FILE...')) return;
  let modo = null, nl = true, verb = false, fin = '\n';
  for (const [k] of o) {
    if ('efm'.includes(k)) modo = k;
    else if (k === 'n') nl = false;
    else if (k === 'q' || k === 's') verb = false;
    else if (k === 'v') verb = true;
    else if (k === 'z') fin = '\0';
  }
  if (!op.length) falla(`missing operand${intenta(u)}`);
  if (!nl && op.length > 1) { u.err('readlink: ignoring --no-newline with multiple arguments\n'); nl = true; }
  let st = 0, out = '';
  for (const f of op) {
    let r = null, err = 'No such file or directory';
    if (modo) r = canonica(u.fs, u.cwd, f, modo);
    else {
      const nd = u.fs.get(rutaL(u, f));
      if (nd?.t === 'l') r = nd.dest; else if (nd) err = 'Invalid argument';
    }
    if (r === null) { st = 1; if (verb) u.err(`readlink: ${f}: ${err}\n`); continue; }
    out += r + (nl ? fin : '');
  }
  u.out(out);
  return u.st(st);
};
FICHEROS.realpath = function* (u, args) {
  const { o, op } = leer(u, args, 'eEmLPqsz', { 'canonicalize-existing': ['e', 0], canonicalize: ['E', 0], 'canonicalize-missing': ['m', 0], logical: ['L', 0],
    physical: ['P', 0], quiet: ['q', 0], 'relative-to': ['rt', 1], 'relative-base': ['rb', 1], strip: ['s', 0], 'no-symlinks': ['s', 0], zero: ['z', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... FILE...')) return;
  let modo = 'f', logico = false, quieto = false, sin = false, fin = '\n', relTo = null, relBase = null;
  for (const [k, x] of o) {
    switch (k) {
      case 'e': modo = 'e'; break;
      case 'E': modo = 'f'; break;
      case 'm': modo = 'm'; break;
      case 'L': logico = true; break;
      case 'P': logico = false; break;
      case 'q': quieto = true; break;
      case 's': sin = true; break;
      case 'z': fin = '\0'; break;
      case 'rt': relTo = x; break;
      case 'rb': relBase = x; break;
    }
  }
  if (!op.length) falla(`missing operand${intenta(u)}`);
  const lexica = (p) => { const r = []; for (const x of (p.startsWith('/') ? p : u.cwd + '/' + p).split('/')) { if (!x || x === '.') continue; if (x === '..') r.pop(); else r.push(x); } return '/' + r.join('/'); };
  const resolver = (p) => {
    if (sin) {
      const r = lexica(p);
      if (modo === 'e' && !u.fs.has(r)) return null;
      if (modo === 'f' && !u.fs.has(padre(r)) && r !== '/') return null;
      return r;
    }
    return canonica(u.fs, u.cwd, logico ? lexica(p) : p, modo);
  };
  let rt = null, rb = null;
  if (relTo !== null) { rt = resolver(relTo); if (rt === null) falla(`${relTo}: No such file or directory`); }
  if (relBase !== null) { rb = resolver(relBase); if (rb === null) falla(`${relBase}: No such file or directory`); }
  if (rb !== null && rt !== null && !(rt === rb || rt.startsWith(rb === '/' ? '/' : rb + '/'))) { rt = null; rb = null; }
  if (rb !== null && rt === null) rt = rb;
  let st = 0, out = '';
  const debajo = (x, d) => x === d || x.startsWith(d === '/' ? '/' : d + '/');
  for (const f of op) {
    const r = resolver(f);
    if (r === null) { st = 1; if (!quieto) u.err(`realpath: ${f}: No such file or directory\n`); continue; }
    let s = r;
    if (rt !== null && (rb === null || debajo(r, rb))) s = relativa(rt, r);
    out += s + fin;
  }
  u.out(out);
  return u.st(st);
};

// ---------------------------------------------------------------- find
class Salir extends Error {}   // -quit
const byteC = (v) => String.fromCharCode(v < 128 ? v : 0xDC00 + v);
// \n, \t, \0, \NNN… de find -printf y stat --printf; {t, cortar} (\c corta la salida)
function escapes(s, i) {
  const d = s[i + 1];
  const simple = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"' }[d];
  if (simple !== undefined) return { t: simple, n: 2 };
  if (d === 'c') return { t: '', n: 2, cortar: true };
  if (/[0-7]/.test(d ?? '')) { let o = ''; let j = i + 1; while (o.length < 3 && /[0-7]/.test(s[j] ?? '')) o += s[j++]; return { t: byteC(parseInt(o, 8) & 255), n: 1 + o.length }; }
  if (d === 'x' && /[0-9a-fA-F]/.test(s[i + 2] ?? '')) { let h = ''; let j = i + 2; while (h.length < 2 && /[0-9a-fA-F]/.test(s[j] ?? '')) h += s[j++]; return { t: byteC(parseInt(h, 16)), n: 2 + h.length }; }
  return { t: '\\' + (d ?? ''), n: d === undefined ? 1 : 2 };
}
// %[banderas][ancho][.precisión]: v (texto) con el relleno de printf; num: es un número
function rellenar(v, banderas, ancho, prec, num) {
  if (prec !== undefined && !num) v = v.slice(0, prec);
  if (num) {
    if (banderas.includes('+') && !v.startsWith('-')) v = '+' + v;
    else if (banderas.includes(' ') && !v.startsWith('-')) v = ' ' + v;
  }
  const w = Number(ancho || 0);
  if (v.length >= w) return v;
  if (banderas.includes('-')) return v.padEnd(w);
  if (num && banderas.includes('0')) { const s = /^[-+ ]/.test(v) ? v[0] : ''; return s + v.slice(s.length).padStart(w - s.length, '0'); }
  return v.padStart(w);
}
const ctimeTxt = (ms) => strftime('%a %b %e %H:%M:%S', ms) + '.' + nanos(ms) + '0 ' + strftime('%Y', ms);
const TIPO_Y = { f: 'f', d: 'd', l: 'l', p: 'p', c: 'c', b: 'b', s: 's' };

FICHEROS.find = function* (u, args) {
  sistema(u);
  let k = 0, seguir = 'P';
  while (k < args.length) {
    const a = args[k];
    if (/^-[HLP]+$/.test(a)) { seguir = a[a.length - 1]; k++; }
    else if (a === '-D') k += 2;
    else if (/^-O\d*$/.test(a)) k++;
    else if (a === '--') { k++; break; }
    else break;
  }
  const caminos = [];
  while (k < args.length && !((args[k][0] === '-' && args[k].length > 1) || args[k] === '(' || args[k] === '!')) caminos.push(args[k++]);
  if (!caminos.length) caminos.push('.');
  const toks = args.slice(k);
  let p = 0, maxd = Infinity, mind = 0, depth = false, tipoRe = 'emacs', diaInicio = false, hayAccion = false, st = 0;
  const ahora = Date.now();
  const ref = () => (diaInicio ? Math.floor(ahora / 864e5) * 864e5 + 864e5 : ahora);
  let buf = '';
  const flush = () => { if (buf) { u.out(buf); buf = ''; } };
  const ficheros = new Map();   // -fprint…: lo de cada fichero
  const borrar = new Set(), lotes = new Map();
  const P = (f) => function* (x) { return f(x); };
  const numero = (t, v) => {
    const m = /^([-+]?)(\d+)$/.exec(v);
    if (!m) falla(`invalid argument \`${v}' to \`${t}'`);
    const n = Number(m[2]);
    return m[1] === '+' ? (x) => x > n : m[1] === '-' ? (x) => x < n : (x) => x === n;
  };
  const tiempos = { a: atime, m: mtime, c: ctime, B: (nd) => nd.btime ?? mtime(nd) };
  const tipoDe = (nd) => TIPO_Y[nd?.t] ?? 'U';
  const regex = (src, ci) => {
    const ere = ['posix-extended', 'egrep', 'posix-egrep', 'awk', 'gnu-awk', 'posix-awk'].includes(tipoRe);
    let s = src;
    if (tipoRe === 'emacs' || tipoRe === 'findutils-default') {
      // en las de emacs, + y ? sin barra son operadores (en las básicas de POSIX van con barra)
      let t = '', cor = false;
      for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (cor) { t += c; if (c === ']' && s[i - 1] !== '[' && s[i - 1] !== '^') cor = false; continue; }
        if (c === '\\') { t += c + (s[i + 1] ?? ''); i++; continue; }
        if (c === '[') { cor = true; t += c; continue; }
        t += c === '+' || c === '?' ? '\\' + c : c;
      }
      s = t;
    }
    return new RegExp('^(?:' + posixRe(s, ere) + ')$', ci ? 'is' : 's');
  };
  const usuario = (v) => {
    if (/^\d+$/.test(v)) return +v;
    for (const [id, n] of USUARIOS) if (n === v) return id;
    falla(`'${v}' is not the name of a known user`);
  };
  const grupo = (v) => {
    if (/^\d+$/.test(v)) return +v;
    for (const [id, n] of GRUPOS) if (n === v) return id;
    falla(`'${v}' is not the name of an existing group`);
  };
  const nodoRef = (f) => {
    const r = seguir === 'L' ? rutaS(u, f) : rutaS(u, f);
    const nd = u.fs.get(r);
    if (!nd) falla(`${q(f)}: No such file or directory`);
    return nd;
  };
  const lineaLs = (x) => {
    const nd = x.nd;
    const t = mtime(nd);
    const fecha = t > ahora - 15778476000 && t <= ahora ? strftime('%b %e %H:%M', t) : strftime('%b %e  %Y', t);
    return `${String(inodo(nd)).padStart(9)} ${String(Math.ceil(bloques(u, nd) / 2)).padStart(6)} ${cadenaModo(nd)} ${String(enlacesDe(u, x.r, nd)).padStart(3)} ${nomU(uidDe(nd)).padEnd(8)} ${nomG(gidDe(nd)).padEnd(8)} ${String(tamDe(u, nd)).padStart(8)} ${fecha} ${x.p}${nd.t === 'l' ? ' -> ' + nd.dest : ''}\n`;
  };
  const printf = (fmt, x) => {
    let out = '';
    for (let i = 0; i < fmt.length; i++) {
      const c = fmt[i];
      if (c === '\\') { const e = escapes(fmt, i); out += e.t; i += e.n - 1; if (e.cortar) return out; continue; }
      if (c !== '%') { out += c; continue; }
      const m = /^([-+ #0]*)(\d*)(?:\.(\d+))?([ACT][a-zA-Z@+]|[a-zA-Z%])/.exec(fmt.slice(i + 1));
      if (!m) { out += '%'; continue; }
      i += m[0].length;
      const nd = x.nd, d = m[4];
      let v, num = false;
      switch (d[0]) {
        case '%': out += '%'; continue;
        case 'a': v = ctimeTxt(atime(nd)); break;
        case 'c': v = ctimeTxt(ctime(nd)); break;
        case 't': v = ctimeTxt(mtime(nd)); break;
        case 'A': case 'C': case 'T': {
          const ms = (d[0] === 'A' ? atime : d[0] === 'C' ? ctime : mtime)(nd);
          v = d[1] === '@' ? `${segundos(ms)}.${nanos(ms)}0` : d[1] === '+' ? strftime('%Y-%m-%d+%H:%M:%S', ms) + '.' + nanos(ms) + '0' : d[1] === 'S' ? strftime('%S', ms) + '.' + nanos(ms) + '0' : strftime('%' + d[1], ms);
          break;
        }
        case 'b': v = String(bloques(u, nd)); num = true; break;
        case 'k': v = String(Math.ceil(bloques(u, nd) / 2)); num = true; break;
        case 's': v = String(tamDe(u, nd)); num = true; break;
        case 'd': v = String(x.prof); num = true; break;
        case 'D': v = String(DEV); num = true; break;
        case 'f': v = x.base; break;
        case 'F': v = FSTIPO; break;
        case 'g': v = nomG(gidDe(nd)); break;
        case 'G': v = String(gidDe(nd)); num = true; break;
        case 'h': { const t = x.p.replace(/\/+$/, ''); const j = t.lastIndexOf('/'); v = j < 0 ? '.' : t.slice(0, j) || '/'; if (x.p === '/') v = '/'; break; }
        case 'H': v = x.raiz; break;
        case 'i': v = String(inodo(nd)); num = true; break;
        case 'l': v = x.ndL.t === 'l' ? x.ndL.dest : ''; break;
        case 'm': v = (modoDe(nd) & 0o7777).toString(8); if (m[1].includes('#')) v = '0' + v; break;
        case 'M': v = cadenaModo(nd); break;
        case 'n': v = String(enlacesDe(u, x.r, nd)); num = true; break;
        case 'p': v = x.p; break;
        case 'P': v = x.p === x.raiz ? '' : x.p.slice(x.raiz.length).replace(/^\/+/, ''); break;
        case 'S': { const t = tamDe(u, nd); v = t ? String(Number(((bloques(u, nd) * 512) / t).toPrecision(6))) : '1'; break; }
        case 'u': v = nomU(uidDe(nd)); break;
        case 'U': v = String(uidDe(nd)); num = true; break;
        case 'y': v = tipoDe(x.ndL); break;
        case 'Y': { if (x.ndL.t !== 'l') v = tipoDe(x.ndL); else { const nt = u.fs.get(resolverRuta(u.fs, padre(x.rL), x.ndL.dest, true)); v = nt ? tipoDe(nt) : 'N'; } break; }
        case 'Z': v = '?'; break;
        default: out += m[0] ? '%' + m[0] : '%'; continue;
      }
      out += rellenar(v, m[1], m[2], m[3] === undefined ? undefined : Number(m[3]), num);
    }
    return out;
  };
  const escribirEn = (f, t) => { ficheros.set(f, (ficheros.get(f) ?? '') + t); };
  const abrir = (f) => { if (!ficheros.has(f)) ficheros.set(f, ''); return f; };
  const correr = function* (argv, dir) {
    flush();
    const s = u.ses;
    if (dir && s) { const antes = s.cwd; s.cwd = dir; try { return yield* u.correr(argv); } finally { s.cwd = antes; } }
    return yield* u.correr(argv);
  };

  // la expresión: , → -o → -a → ! → primaria
  const prim = () => {
    const t = toks[p++];
    if (t === undefined) falla('expected an expression');
    if (t === '(') {
      const e = coma();
      if (toks[p++] !== ')') falla("invalid expression; I was expecting to find a ')' somewhere but did not see one.");
      return e;
    }
    if (t === '!' || t === '-not') { const e = prim(); return function* (x) { return !(yield* e(x)); }; }
    const arg = () => { const v = toks[p++]; if (v === undefined) falla(`missing argument to \`${t}'`); return v; };
    switch (t) {
      case '-name': case '-iname': { const re = globRe(arg(), { ci: t === '-iname' }); return P((x) => re.test(x.base)); }
      case '-path': case '-ipath': case '-wholename': case '-iwholename': { const re = globRe(arg(), { ci: t[1] === 'i' }); return P((x) => re.test(x.p)); }
      case '-regex': case '-iregex': { const re = regex(arg(), t === '-iregex'); return P((x) => re.test(x.p)); }
      case '-lname': case '-ilname': { const re = globRe(arg(), { ci: t === '-ilname' }); return P((x) => x.ndL.t === 'l' && re.test(x.ndL.dest)); }
      case '-regextype': {
        tipoRe = arg();
        const tipos = ['findutils-default', 'ed', 'emacs', 'gnu-awk', 'grep', 'posix-awk', 'awk', 'posix-basic', 'posix-egrep', 'egrep', 'posix-extended', 'posix-minimal-basic', 'sed'];
        if (!tipos.includes(tipoRe)) falla(`Unknown regular expression type ${q(tipoRe)}; valid types are ${tipos.map(q).join(', ')}.`);
        return P(() => true);
      }
      case '-type': case '-xtype': {
        const v = arg();
        const letras = v.split(',');
        for (const l of letras) if (!/^[fdlpcbsD]$/.test(l)) falla(`Unknown argument to ${t}: ${l}`);
        return P((x) => {
          let nd = t === '-type' ? x.nd : x.ndL;
          if (t === '-xtype') {
            if (seguir === 'L') nd = x.ndL;
            else if (x.ndL.t === 'l') nd = u.fs.get(resolverRuta(u.fs, padre(x.rL), x.ndL.dest, true)) ?? x.ndL;
          }
          return letras.includes(tipoDe(nd));
        });
      }
      case '-maxdepth': case '-mindepth': {
        const v = arg();
        if (!/^\d+$/.test(v)) falla(`Expected a positive decimal integer argument to ${t}, but got ${q(v)}`);
        if (t === '-maxdepth') maxd = +v; else mind = +v;
        return P(() => true);
      }
      case '-depth': case '-d': depth = true; return P(() => true);
      case '-daystart': diaInicio = true; return P(() => true);
      case '-follow': seguir = 'L'; return P(() => true);
      case '-xdev': case '-mount': case '-noleaf': case '-ignore_readdir_race': case '-noignore_readdir_race': case '-warn': case '-nowarn': case '-true': return P(() => true);
      case '-false': return P(() => false);
      case '-empty': return P((x) => (x.nd.t === 'd' ? vacio(u, x.r) : x.nd.t === 'f' && u.tam(x.nd) === 0));
      case '-size': {
        const v = arg();
        const m = /^([-+]?)(\d+)([bcwkMG]?)$/.exec(v);
        if (!m) falla(`invalid -size type ${q(v)}`);
        const unidad = { b: 512, c: 1, w: 2, k: 1024, M: 2 ** 20, G: 2 ** 30, '': 512 }[m[3]];
        const cmp = numero(t, m[1] + m[2]);
        return P((x) => cmp(Math.ceil(tamDe(u, x.nd) / unidad)));
      }
      case '-mtime': case '-atime': case '-ctime': case '-mmin': case '-amin': case '-cmin': {
        const cmp = numero(t, arg());
        const f = tiempos[t[1]], per = t.endsWith('min') ? 6e4 : 864e5;
        return P((x) => cmp(Math.floor((ref() - f(x.nd)) / per)));
      }
      case '-used': { const cmp = numero(t, arg()); return P((x) => cmp(Math.floor((atime(x.nd) - ctime(x.nd)) / 864e5))); }
      case '-newer': case '-anewer': case '-cnewer': { const r = mtime(nodoRef(arg())); const f = tiempos[t === '-newer' ? 'm' : t[1]]; return P((x) => f(x.nd) > r); }
      case '-perm': {
        let v = arg(), modo = '=';
        if (v[0] === '-' || v[0] === '/') { modo = v[0]; v = v.slice(1); }
        const m = nuevoModo(v, 0, false, 0);
        if (m === null) falla(`invalid mode ${q(v)}`);
        return P((x) => { const b = modoDe(x.nd) & 0o7777; return modo === '=' ? b === m : modo === '-' ? (b & m) === m : m === 0 || (b & m) !== 0; });
      }
      case '-user': { const id = usuario(arg()); return P((x) => uidDe(x.nd) === id); }
      case '-group': { const id = grupo(arg()); return P((x) => gidDe(x.nd) === id); }
      case '-uid': { const cmp = numero(t, arg()); return P((x) => cmp(uidDe(x.nd))); }
      case '-gid': { const cmp = numero(t, arg()); return P((x) => cmp(gidDe(x.nd))); }
      case '-nouser': return P((x) => !USUARIOS.has(uidDe(x.nd)));
      case '-nogroup': return P((x) => !GRUPOS.has(gidDe(x.nd)));
      case '-links': { const cmp = numero(t, arg()); return P((x) => cmp(enlacesDe(u, x.r, x.nd))); }
      case '-inum': { const cmp = numero(t, arg()); return P((x) => cmp(inodo(x.nd))); }
      case '-samefile': { const nd = nodoRef(arg()); return P((x) => x.nd === nd); }
      case '-readable': return P((x) => puede(x.nd, 4));
      case '-writable': return P((x) => puede(x.nd, 2));
      case '-executable': return P((x) => puede(x.nd, 1));
      case '-fstype': { const v = arg(); return P(() => v === FSTIPO); }
      case '-context': arg(); return P(() => true);
      case '-print': hayAccion = true; return P((x) => { buf += x.p + '\n'; return true; });
      case '-print0': hayAccion = true; return P((x) => { buf += x.p + '\0'; return true; });
      case '-printf': { hayAccion = true; const f = arg(); return P((x) => { buf += printf(f, x); return true; }); }
      case '-fprint': case '-fprint0': { hayAccion = true; const f = abrir(arg()); const fin = t === '-fprint' ? '\n' : '\0'; return P((x) => { escribirEn(f, x.p + fin); return true; }); }
      case '-fprintf': { hayAccion = true; const f = abrir(arg()); const fmt = arg(); return P((x) => { escribirEn(f, printf(fmt, x)); return true; }); }
      case '-ls': hayAccion = true; return P((x) => { buf += lineaLs(x); return true; });
      case '-fls': { hayAccion = true; const f = abrir(arg()); return P((x) => { escribirEn(f, lineaLs(x)); return true; }); }
      case '-prune': return P((x) => { x.podar = true; return true; });
      case '-quit': return P(() => { throw new Salir(); });
      case '-delete': hayAccion = true; depth = true; return P((x) => {
        if (x.ndL.t === 'd') {
          const pre = x.rL === '/' ? '/' : x.rL + '/';
          for (const kk of u.fs.keys()) if (kk.startsWith(pre) && !kk.slice(pre.length).includes('/') && !borrar.has(kk)) { u.err(`find: cannot delete ${q(x.p)}: Directory not empty\n`); st = 1; return false; }
        }
        borrar.add(x.rL);
        return true;
      });
      case '-exec': case '-execdir': case '-ok': case '-okdir': {
        hayAccion = true;
        const cmd = [];
        let mas = false;
        for (;;) {
          const v = toks[p++];
          if (v === undefined) falla(`missing argument to \`${t}'`);
          if (v === ';') break;
          if (v === '+' && cmd[cmd.length - 1] === '{}' && t.startsWith('-exec')) { mas = true; cmd.pop(); break; }
          cmd.push(v);
        }
        if (!cmd.length) falla(`missing argument to \`${t}'`);
        const enDir = t.endsWith('dir');
        if (mas) return P((x) => {
          const dir = enDir ? padre(x.rL) : null;
          const clave = cmd.join('\0') + '\u0001' + (dir ?? '');
          if (!lotes.has(clave)) lotes.set(clave, { cmd, dir, ps: [] });
          lotes.get(clave).ps.push(enDir ? './' + x.base : x.p);
          return true;
        });
        return function* (x) {
          const nombre = enDir ? './' + x.base : x.p;
          const argv = cmd.map((a) => a.split('{}').join(nombre));
          if (t.startsWith('-ok')) { flush(); if (!preguntar(u, `< ${argv.join(' ')} > ? `)) return false; }
          return (yield* correr(argv, enDir ? padre(x.rL) : null)) === 0;
        };
      }
      default:
        if (t[0] === '-') falla(`unknown predicate \`${t}'`);
        falla(`paths must precede expression: \`${t}'`);
    }
    return null;
  };
  const y_ = () => {
    let e = prim();
    while (p < toks.length && toks[p] !== ')' && toks[p] !== '-o' && toks[p] !== '-or' && toks[p] !== ',') {
      if (toks[p] === '-a' || toks[p] === '-and') p++;
      const a = e, b = prim();
      e = function* (x) { return (yield* a(x)) && (yield* b(x)); };
    }
    return e;
  };
  const o_ = () => {
    let e = y_();
    while (p < toks.length && (toks[p] === '-o' || toks[p] === '-or')) { p++; const a = e, b = y_(); e = function* (x) { return (yield* a(x)) || (yield* b(x)); }; }
    return e;
  };
  const coma = () => {
    let e = o_();
    while (p < toks.length && toks[p] === ',') { p++; const a = e, b = o_(); e = function* (x) { yield* a(x); return yield* b(x); }; }
    return e;
  };
  let expr = toks.length ? coma() : P(() => true);
  if (p < toks.length) falla(toks[p] === ')' ? "invalid expression; you have too many ')'" : `paths must precede expression: \`${toks[p]}'`);
  if (!hayAccion) { const e = expr; expr = function* (x) { if (yield* e(x)) buf += x.p + '\n'; return true; }; }

  const visitar = function* (ruta, rL, prof, raiz, linea, ancestros) {
    let ndL = u.fs.get(rL);
    if (ndL?.t === 'h') ndL = u.fs.get(ndL.a);
    if (!ndL) return;
    let nd = ndL, r = canon(u.fs, rL);
    if (ndL.t === 'l' && (seguir === 'L' || (seguir === 'H' && linea))) {
      const rt = resolverRuta(u.fs, padre(rL), ndL.dest, true);
      const nt = u.fs.get(rt);
      if (nt) { nd = nt; r = rt; }
    }
    const x = { p: ruta, r, rL, nd, ndL, prof, raiz, base: linea ? (ruta === '/' ? '/' : base(ruta) || ruta) : base(ruta), podar: false };
    if (!depth && prof >= mind) yield* expr(x);
    if (nd.t === 'd' && (depth || !x.podar) && prof < maxd) {
      if (ancestros.includes(r)) { u.err(`find: File system loop detected; ${q(ruta)} is part of the same file system loop as ${q(raiz)}.\n`); st = 1; }
      else for (const h of u.hijos(r)) yield* visitar(unir(ruta, h.n), unir(r, h.n), prof + 1, raiz, false, [...ancestros, r]);
    }
    if (depth && prof >= mind) yield* expr(x);
    if (buf.length > 1 << 20) flush();
  };
  try {
    for (const c of caminos) {
      const rL = rutaL(u, c);
      if (!u.fs.has(rL) || (c.endsWith('/') && nodoL(u.fs, rutaS(u, c))?.t !== 'd')) {
        u.err(`find: ${q(c)}: ${u.fs.has(rL) ? 'Not a directory' : 'No such file or directory'}\n`); st = 1; continue;
      }
      yield* visitar(c, c.endsWith('/') && u.fs.get(rL)?.t === 'l' ? rutaS(u, c) : rL, 0, c, true, []);
    }
  } catch (e) { if (!(e instanceof Salir)) throw e; }
  flush();
  for (const { cmd, dir, ps } of lotes.values()) {
    for (let i = 0; i < ps.length; i += 4096) if ((yield* correr([...cmd, ...ps.slice(i, i + 4096)], dir)) !== 0) st = 1;
  }
  for (const [f, t] of ficheros) yield* u.escribir(rutaS(u, f), t, false);
  if (borrar.size) yield* quitarRutas(u, [...borrar]);
  return u.st(st);
};

// ---------------------------------------------------------------- stat
const STAT_FICHERO = '  File: %N\n  Size: %-10s\tBlocks: %-10b IO Block: %-6o %F\nDevice: %Hd,%Ld\tInode: %-11i Links: %h\n'
  + 'Access: (%04a/%10.10A)  Uid: (%5u/%8U)   Gid: (%5g/%8G)\nAccess: %x\nModify: %y\nChange: %z\n Birth: %w\n';
const STAT_DISPOSITIVO = '  File: %N\n  Size: %-10s\tBlocks: %-10b IO Block: %-6o %F\nDevice: %Hd,%Ld\tInode: %-11i Links: %-5h Device type: %Hr,%Lr\n'
  + 'Access: (%04a/%10.10A)  Uid: (%5u/%8U)   Gid: (%5g/%8G)\nAccess: %x\nModify: %y\nChange: %z\n Birth: %w\n';
const STAT_FS = '  File: %N\n    ID: %-8i Namelen: %-7l Type: %T\nBlock size: %-10s Fundamental block size: %S\nBlocks: Total: %-10b Free: %-10f Available: %a\nInodes: Total: %-10c Free: %d\n';
// lo del sistema de ficheros de la sesión: la memoria de la GPU (la de todas las sesiones)
function fsInfo(u) {
  const mon = u.ses?.m?.monton;
  const total = mon?.total ?? 512 * 2 ** 20, usado = mon?.ocupado ?? 0;
  let nodos = 0;
  for (const k of u.fs.keys()) if (k[0] === '/' && !k.startsWith('/dev/')) nodos++;
  const inodos = Math.max(nodos * 2, Math.floor(total / 16384));
  return { bloques: Math.floor(total / BLK), libres: Math.floor((total - usado) / BLK), inodos, inodosLibres: inodos - nodos };
}
FICHEROS.stat = function* (u, args) {
  const { o, op } = leer(u, args, 'c:fLt', { format: ['c', 1], printf: ['printf', 1], dereference: ['L', 0], 'file-system': ['f', 0], terse: ['t', 0], cached: ['cached', 1], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... FILE...')) return;
  sistema(u);
  let fmt = null, deref = false, sfs = false, terse = false, conEscapes = false;
  for (const [k, v] of o) {
    if (k === 'c') { fmt = v + '\n'; conEscapes = false; }
    else if (k === 'printf') { fmt = v; conEscapes = true; }
    else if (k === 'L') deref = true;
    else if (k === 'f') sfs = true;
    else if (k === 't') terse = true;
  }
  if (!op.length) falla(`missing operand${intenta(u)}`);
  let st = 0, out = '';
  const mal = (t) => { if (out) { u.out(out); out = ''; } u.err(t); st = 1; };   // en orden con la salida (2>&1)
  const nombreN = (f, nd) => citar(f, 'shell-escape') + (nd.t === 'l' && !deref ? ' -> ' + citar(nd.dest, 'shell-escape') : '');
  for (const f of op) {
    if (f === '-') { mal(`stat: cannot stat '-': No such file or directory\n`); continue; }
    let r = deref ? rutaS(u, f) : rutaL(u, f);
    let nd = u.fs.get(r);
    if (nd?.t === 'h') { r = nd.a; nd = u.fs.get(r); }
    if (!nd) { mal(`stat: cannot ${sfs ? 'read file system information for' : 'statx'} ${q(f)}: No such file or directory\n`); continue; }
    const esDev = nd.t === 'c' || nd.t === 'b';
    const formato = fmt ?? (sfs ? (terse ? '%n %i %l %t %s %S %b %f %a %c %d\n' : STAT_FS)
      : terse ? '%n %s %b %f %u %g %D %i %h %t %T %X %Y %Z %W %o\n' : esDev ? STAT_DISPOSITIVO : STAT_FICHERO);
    const fi = sfs ? fsInfo(u) : null;
    let s = '';
    for (let i = 0; i < formato.length; i++) {
      const c = formato[i];
      if (c === '\\' && conEscapes) { const e = escapes(formato, i); s += e.t; i += e.n - 1; if (e.cortar) break; continue; }
      if (c !== '%') { s += c; continue; }
      const m = /^([-#+ 0']*)(\d*)(?:\.(\d*))?([HL][dr]|[a-zA-Z%])/.exec(formato.slice(i + 1));
      if (!m) { s += '%'; continue; }
      i += m[0].length;
      const d = m[4];
      const prec = m[3] === undefined ? undefined : m[3] === '' ? 9 : Number(m[3]);
      let v, num = false;
      // los segundos, con tantos decimales como diga la precisión (%.3Y)
      const tiempo = (ms, humano) => {
        if (humano) return fechaCompleta(ms);
        const segs = String(segundos(ms));
        if (!prec) return segs;
        return segs + '.' + nanos(ms).padEnd(prec, '0').slice(0, prec);
      };
      if (sfs) {
        switch (d) {
          case '%': v = '%'; break;
          case 'n': v = f; break;
          case 'N': v = citar(f, 'shell-escape'); break;
          case 'i': v = (0x67707573 * 256 + DEV).toString(16); break;
          case 'l': v = '255'; num = true; break;
          case 't': v = (0x67707573).toString(16); break;
          case 'T': v = FSTIPO; break;
          case 's': case 'S': v = String(BLK); num = true; break;
          case 'b': v = String(fi.bloques); num = true; break;
          case 'f': case 'a': v = String(fi.libres); num = true; break;
          case 'c': v = String(fi.inodos); num = true; break;
          case 'd': v = String(fi.inodosLibres); num = true; break;
          default: v = '?';
        }
      } else {
        switch (d) {
          case '%': v = '%'; break;
          case 'a': v = (modoDe(nd) & 0o7777).toString(8); if (m[1].includes('#')) v = '0' + v; num = true; break;
          case 'A': v = cadenaModo(nd); break;
          case 'b': v = String(bloques(u, nd)); num = true; break;
          case 'B': v = '512'; num = true; break;
          case 'C': v = '?'; break;
          case 'd': v = String(DEV); num = true; break;
          case 'D': v = DEV.toString(16); break;
          case 'Hd': v = '0'; num = true; break;
          case 'Ld': v = String(DEV); num = true; break;
          case 'f': v = ((S_IF[nd.t] ?? 0) | modoDe(nd)).toString(16); break;
          case 'F': v = tipoTexto(u, nd); break;
          case 'g': v = String(gidDe(nd)); num = true; break;
          case 'G': v = nomG(gidDe(nd)); break;
          case 'h': v = String(enlacesDe(u, r, nd)); num = true; break;
          case 'i': v = String(inodo(nd)); num = true; break;
          case 'm': v = '/'; break;
          case 'n': v = f; break;
          case 'N': v = nombreN(f, nd); break;
          case 'o': v = String(BLK); num = true; break;
          case 's': v = String(tamDe(u, nd)); num = true; break;
          case 'r': v = esDev ? String((RDEV[nd.dev]?.[0] ?? 0) * 256 + (RDEV[nd.dev]?.[1] ?? 0)) : '0'; num = true; break;
          case 'R': v = esDev ? ((RDEV[nd.dev]?.[0] ?? 0) * 256 + (RDEV[nd.dev]?.[1] ?? 0)).toString(16) : '0'; break;
          case 'Hr': v = String(esDev ? RDEV[nd.dev]?.[0] ?? 0 : 0); num = true; break;
          case 'Lr': v = String(esDev ? RDEV[nd.dev]?.[1] ?? 0 : 0); num = true; break;
          case 't': v = (esDev ? RDEV[nd.dev]?.[0] ?? 0 : 0).toString(16); break;
          case 'T': v = (esDev ? RDEV[nd.dev]?.[1] ?? 0 : 0).toString(16); break;
          case 'u': v = String(uidDe(nd)); num = true; break;
          case 'U': v = nomU(uidDe(nd)); break;
          case 'w': v = nd.btime !== undefined ? fechaCompleta(nd.btime) : '-'; break;
          case 'W': v = nd.btime !== undefined ? tiempo(nd.btime) : '0'; num = true; break;
          case 'x': v = tiempo(atime(nd), true); break;
          case 'X': v = tiempo(atime(nd)); num = true; break;
          case 'y': v = tiempo(mtime(nd), true); break;
          case 'Y': v = tiempo(mtime(nd)); num = true; break;
          case 'z': v = tiempo(ctime(nd), true); break;
          case 'Z': v = tiempo(ctime(nd)); num = true; break;
          default: v = '?';
        }
      }
      s += rellenar(v, m[1].replace(/'/g, ''), m[2], num ? undefined : prec, num);
    }
    out += s;
  }
  u.out(out);
  return u.st(st);
};

// ---------------------------------------------------------------- du, df
FICHEROS.du = function* (u, args) {
  const { o, op } = leer(u, args, '0abB:cd:DhHklLmPsSt:xX:', { null: ['0', 0], all: ['a', 0], 'apparent-size': ['ap', 0], 'block-size': ['B', 1],
    bytes: ['b', 0], total: ['c', 0], 'max-depth': ['d', 1], 'dereference-args': ['D', 0], 'human-readable': ['h', 0], inodes: ['inodes', 0],
    'count-links': ['l', 0], dereference: ['L', 0], 'no-dereference': ['P', 0], 'separate-dirs': ['S', 0], summarize: ['s', 0], si: ['si', 0],
    threshold: ['t', 1], time: ['time', 2], 'time-style': ['ts', 1], exclude: ['exclude', 1], 'exclude-from': ['X', 1], 'one-file-system': ['x', 0],
    'files0-from': ['f0', 1], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... [FILE]...')) return;
  let todos = false, aparente = false, blq = { tam: 1024, humano: 0 }, total = false, maxd = Infinity, deref = 'P', enlaces = false, separar = false,
    resumen = false, umbral = 0, conTiempo = null, estilo = null, excluir = [], fin = '\n', inodos = false;
  for (const [k, v] of o) {
    switch (k) {
      case '0': fin = '\0'; break;
      case 'a': todos = true; break;
      case 'ap': aparente = true; break;
      case 'B': { const b = tamBloque(v); if (!b) falla(`invalid -B argument ${q(v)}`); blq = b; break; }
      case 'b': aparente = true; blq = { tam: 1, humano: 0 }; break;
      case 'c': total = true; break;
      case 'd': if (!/^\d+$/.test(v)) falla(`invalid maximum depth ${q(v)}`); maxd = +v; break;
      case 'D': case 'H': deref = 'H'; break;
      case 'h': blq = { tam: 1, humano: 1024 }; break;
      case 'si': blq = { tam: 1, humano: 1000 }; break;
      case 'k': blq = { tam: 1024, humano: 0 }; break;
      case 'm': blq = { tam: 2 ** 20, humano: 0 }; break;
      case 'l': enlaces = true; break;
      case 'L': deref = 'L'; break;
      case 'P': deref = 'P'; break;
      case 'S': separar = true; break;
      case 's': resumen = true; break;
      case 't': { const m = /^(-?)(.*)$/.exec(v); const n = conSufijo(m[2], { b: 512 }); if (n === null) falla(`invalid --threshold argument ${q(v)}`); umbral = m[1] ? -n : n; break; }
      case 'time': conTiempo = v === true ? 'mtime' : { atime: 'atime', access: 'atime', use: 'atime', ctime: 'ctime', status: 'ctime', mtime: 'mtime', modification: 'mtime' }[deLista(u, 'time', v, ['atime', 'access', 'use', 'ctime', 'status', 'mtime', 'modification'])]; break;
      case 'ts': estilo = v; break;
      case 'exclude': excluir.push(globRe(v)); break;
      case 'inodes': inodos = true; break;
    }
  }
  if (resumen && todos) falla(`cannot both summarize and show all entries${intenta(u)}`);
  if (resumen && maxd !== Infinity && maxd !== 0) falla(`warning: summarizing conflicts with --max-depth=${maxd}${intenta(u)}`);
  if (resumen) maxd = 0;
  const vistos = new Set();
  let st = 0, out = '';
  // un fichero con varios nombres (ln) cuenta una vez: los demás nombres ni salen (null), salvo con -l
  const conAlias = new Set();   // los ficheros con más de un nombre
  if (u.ses?.enlaces) for (const x of u.fs.values()) if (x.t === 'h') conAlias.add(x.a);
  const tam = (nd, r) => {
    if (!enlaces && nd.t === 'f' && conAlias.has(r)) { if (vistos.has(r)) return null; vistos.add(r); }
    if (inodos) return 1;
    return aparente ? tamDe(u, nd) : bloques(u, nd) * 512;
  };
  const fechaDu = (nd) => {
    const ms = conTiempo === 'atime' ? atime(nd) : conTiempo === 'ctime' ? ctime(nd) : mtime(nd);
    const s = estilo ?? 'long-iso';
    if (s === 'full-iso') return fechaCompleta(ms);
    if (s === 'iso') return strftime('%Y-%m-%d', ms);
    if (s.startsWith('+')) return strftime(s.slice(1), ms);
    return strftime('%Y-%m-%d %H:%M', ms);
  };
  const linea = (n, nombre, nd) => {
    if (umbral > 0 ? n < umbral : umbral < 0 ? n > -umbral : false) return;
    out += (inodos ? String(n) : enUnidades(n, blq)) + '\t' + (conTiempo ? fechaDu(nd) + '\t' : '') + nombre + fin;
  };
  const excluido = (nombre) => excluir.some((re) => re.test(base(nombre)) || re.test(nombre));
  // lo que ocupa nombre (y lo que hay debajo); escribe las líneas en orden (los hijos antes)
  const medir = (nombre, rL, prof, deLinea, ancestros) => {
    let nd = nodoL(u.fs, rL), r = canon(u.fs, rL);
    if (!nd) return 0;
    if (nd.t === 'l' && (deref === 'L' || (deref === 'H' && deLinea))) {
      const rt = resolverRuta(u.fs, padre(rL), nd.dest, true);
      const nt = u.fs.get(rt);
      if (nt) { nd = nt; r = rt; }
    }
    if (nd.t !== 'd') {
      const n = tam(nd, r);
      if (n === null) return 0;
      if ((todos && prof <= maxd) || deLinea) linea(n, nombre, nd);
      return n;
    }
    let propio = tam(nd, r), debajo = 0;
    if (!ancestros.includes(r)) {
      for (const h of u.hijos(r)) {
        const n2 = unir(nombre, h.n);
        if (excluido(n2)) continue;
        const x = medir(n2, unir(r, h.n), prof + 1, false, [...ancestros, r]);
        if (h.nd.t === 'd' && separar) continue;
        debajo += x;
      }
    }
    const n = propio + debajo;
    if (prof <= maxd) linea(n, nombre, nd);
    return separar ? n : n;
  };
  let suma = 0;
  for (const f of op.length ? op : ['.']) {
    const rL = rutaL(u, f);
    if (!u.fs.has(rL)) { if (out) { u.out(out); out = ''; } u.err(`du: cannot access ${q(f)}: No such file or directory\n`); st = 1; continue; }
    suma += medir(f, rL, 0, true, []);
  }
  if (total) out += (inodos ? String(suma) : enUnidades(suma, blq)) + '\ttotal' + fin;
  u.out(out);
  return u.st(st);
};

const DF_CAMPOS = ['source', 'fstype', 'itotal', 'iused', 'iavail', 'ipcent', 'size', 'used', 'avail', 'pcent', 'file', 'target'];
FICHEROS.df = function* (u, args) {
  const { o, op } = leer(u, args, 'aB:hHiklPt:TvxX:', { all: ['a', 0], 'block-size': ['B', 1], 'human-readable': ['h', 0], si: ['H', 0], inodes: ['i', 0],
    local: ['l', 0], 'no-sync': ['ns', 0], sync: ['sync', 0], output: ['output', 2], portability: ['P', 0], 'print-type': ['T', 0], type: ['t', 1],
    'exclude-type': ['x', 1], total: ['total', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... [FILE]...')) return;
  let blq = null, inodos = false, P = false, T = false, salida = null, conTotal = false, tipos = [], fuera = [];
  for (const [k, v] of o) {
    switch (k) {
      case 'B': { const b = tamBloque(v); if (!b) falla(`invalid -B argument ${q(v)}`); blq = b; break; }
      case 'h': blq = { tam: 1, humano: 1024 }; break;
      case 'H': blq = { tam: 1, humano: 1000 }; break;
      case 'k': blq = { tam: 1024, humano: 0 }; break;
      case 'i': inodos = true; break;
      case 'P': P = true; break;
      case 'T': T = true; break;
      case 't': tipos.push(v); break;
      case 'x': fuera.push(v); break;
      case 'total': conTotal = true; break;
      case 'output': {
        if (inodos || T || P) falla(`options OPT and --output are mutually exclusive${intenta(u)}`);
        salida = v === true ? [...DF_CAMPOS] : [];
        if (v !== true) for (const c of v.split(',')) { if (!DF_CAMPOS.includes(c)) falla(`option --output: field ${q(c)} unknown${intenta(u)}`); if (salida.includes(c)) falla(`option --output: field ${q(c)} used more than once${intenta(u)}`); salida.push(c); }
        break;
      }
    }
  }
  blq ??= { tam: 1024, humano: 0 };
  const campos = salida ?? (inodos ? ['source', ...(T ? ['fstype'] : []), 'itotal', 'iused', 'iavail', 'ipcent', 'target']
    : ['source', ...(T ? ['fstype'] : []), 'size', 'used', 'avail', 'pcent', 'target']);
  const etiquetaBloques = () => {
    if (blq.humano) return 'Size';
    if (P && blq.tam === 1024) return '1024-blocks';
    const t = blq.tam;
    const nombre = t % 2 ** 30 === 0 ? `${t / 2 ** 30}G` : t % 2 ** 20 === 0 ? `${t / 2 ** 20}M` : t % 1024 === 0 ? `${t / 1024}K` : t % 1e6 === 0 ? `${t / 1e6}MB` : t % 1000 === 0 ? `${t / 1000}kB` : String(t);
    return `${nombre}-blocks`;
  };
  const CAB = { source: 'Filesystem', fstype: 'Type', itotal: 'Inodes', iused: 'IUsed', iavail: 'IFree', ipcent: 'IUse%', size: etiquetaBloques(),
    used: 'Used', avail: blq.humano ? 'Avail' : 'Available', pcent: P ? 'Capacity' : 'Use%', file: 'File', target: 'Mounted on' };
  const MIN = { source: 14, fstype: 4, itotal: 5, iused: 5, iavail: 5, ipcent: 4, size: 5, used: 5, avail: 5, pcent: 4, file: 4, target: 0 };
  const DCHA = new Set(['itotal', 'iused', 'iavail', 'ipcent', 'size', 'used', 'avail', 'pcent']);
  const fi = fsInfo(u);
  const fila = (fichero) => {
    const tot = fi.bloques * BLK, libre = fi.libres * BLK, usado = tot - libre;
    const iu = fi.inodos - fi.inodosLibres;
    const pc = (a, b) => (a + b ? Math.ceil((a * 100) / (a + b)) + '%' : '-');
    return { source: 'gpu', fstype: FSTIPO, itotal: String(fi.inodos), iused: String(iu), iavail: String(fi.inodosLibres), ipcent: pc(iu, fi.inodosLibres),
      size: enUnidades(tot, blq), used: enUnidades(usado, blq), avail: enUnidades(libre, blq), pcent: pc(usado, libre), file: fichero, target: '/' };
  };
  let st = 0;
  const filas = [];
  if (tipos.length && !tipos.includes(FSTIPO)) { /* ninguno */ }
  else if (fuera.includes(FSTIPO)) { /* ninguno */ }
  else if (!op.length) filas.push(fila('-'));
  else for (const f of op) {
    if (!u.fs.has(rutaS(u, f))) { u.err(`df: ${f}: No such file or directory\n`); st = 1; continue; }
    filas.push(fila(f));
  }
  if (!filas.length) { if (!op.length) { u.err('df: no file systems processed\n'); st = 1; } return u.st(st); }
  if (conTotal) { const t = fila('-'); t.source = 'total'; t.target = '-'; t.file = '-'; filas.push(t); }
  const todas = [CAB, ...filas];
  const ancho = Object.fromEntries(campos.map((c) => [c, Math.max(MIN[c], ...todas.map((f) => anchoTexto(f[c])))]));
  const out = todas.map((f) => campos.map((c, i) => {
    const v = f[c];
    if (i === campos.length - 1 && !DCHA.has(c)) return v;
    return DCHA.has(c) && f !== CAB ? v.padStart(ancho[c]) : DCHA.has(c) ? v.padStart(ancho[c]) : v.padEnd(ancho[c]);
  }).join(' ') + '\n').join('');
  u.out(out);
  return u.st(st);
};

// ---------------------------------------------------------------- mktemp, install, mkfifo
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
FICHEROS.mktemp = function* (u, args) {
  const { o, op } = leer(u, args, 'dp:qtu', { directory: ['d', 0], quiet: ['q', 0], 'dry-run': ['u', 0], suffix: ['suffix', 1], tmpdir: ['p', 2], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... [TEMPLATE]')) return;
  let dirMode = false, quieto = false, seco = false, sufijo = null, tmp = null, t = false;
  for (const [k, v] of o) {
    if (k === 'd') dirMode = true;
    else if (k === 'q') quieto = true;
    else if (k === 'u') seco = true;
    else if (k === 'suffix') sufijo = v;
    else if (k === 'p') tmp = v === true ? '' : v;
    else if (k === 't') t = true;
  }
  if (op.length > 1) falla(`too many templates${intenta(u)}`);
  const entorno = (u.entorno?.() ?? []).find(([n]) => n === 'TMPDIR')?.[1] || '';
  let plantilla = op[0] ?? 'tmp.XXXXXXXXXX';
  if (!op.length || t) tmp ??= '';
  if (sufijo === null) { const m = /X*$/.exec(plantilla); if (!m[0].length) { const i = plantilla.lastIndexOf('X'); if (i >= 0 && op.length) { sufijo = plantilla.slice(i + 1); plantilla = plantilla.slice(0, i + 1); } } }
  else if (!plantilla.endsWith('X')) falla(`with --suffix, template ${q(plantilla)} must end in X`);
  if (sufijo?.includes('/')) falla(`invalid suffix ${q(sufijo)}, contains directory separator`);
  const nX = /X*$/.exec(plantilla)[0].length;
  if (nX < 3) falla(`too few X's in template ${q(plantilla + (sufijo ?? ''))}`);
  let ruta = plantilla;
  if (tmp !== null) {
    if ((t || op.length) && plantilla.includes('/') && tmp !== null && (t || o.some(([k]) => k === 'p'))) falla(`invalid template, ${q(plantilla)}, contains directory separator`);
    const dir = tmp || entorno || '/tmp';
    ruta = unir(dir, plantilla);
  }
  const pre = ruta.slice(0, ruta.length - nX);
  let nombre = null;
  for (let intento = 0; intento < 100; intento++) {
    let x = '';
    const az = azar(nX);
    for (let i = 0; i < nX; i++) x += ALNUM[az[i] % 62];
    const c = pre + x + (sufijo ?? '');
    if (!u.fs.has(rutaL(u, c))) { nombre = c; break; }
  }
  if (nombre === null) falla(`failed to create ${dirMode ? 'directory' : 'file'} via template ${q(ruta)}: File exists`);
  if (!seco) {
    const r = rutaL(u, nombre), pd = u.fs.get(padre(r));
    if (!pd || pd.t !== 'd') { if (!quieto) u.err(`mktemp: failed to create ${dirMode ? 'directory' : 'file'} via template ${q(ruta + (sufijo ?? ''))}: No such file or directory\n`); return u.st(1); }
    const nd = dirMode ? { t: 'd', mtime: Date.now() } : { t: 'f', d: 0, mtime: Date.now() };
    ponerModo(nd, dirMode ? 0o700 : 0o600);
    u.fs.set(r, nd);
    ahoraDir(u, padre(r));
  }
  u.out(nombre + '\n');
  return u.st(0);
};

FICHEROS.mkfifo = function* (u, args) {
  const { o, op } = leer(u, args, 'm:Z', { mode: ['m', 1], context: ['Z', 2], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... NAME...')) return;
  let m = 0o666 & ~UMASK;
  for (const [k, v] of o) if (k === 'm') { m = nuevoModo(v, 0o666, false, UMASK); if (m === null) falla('invalid mode'); }
  if (!op.length) falla(`missing operand${intenta(u)}`);
  let st = 0;
  for (const f of op) {
    const r = rutaL(u, f);
    const pd = u.fs.get(padre(r));
    let mal = null;
    if (u.fs.has(r)) mal = 'File exists';
    else if (!pd || pd.t !== 'd') mal = pd ? 'Not a directory' : 'No such file or directory';
    else if (prohibido(u.fs, r)) mal = 'Permission denied';
    if (mal) { u.err(`mkfifo: cannot create fifo ${q(f)}: ${mal}\n`); st = 1; continue; }
    const nd = { t: 'p', d: 0, mtime: Date.now() };
    ponerModo(nd, m);
    u.fs.set(r, nd);
    ahoraDir(u, padre(r));
  }
  return u.st(st);
};

FICHEROS.install = function* (u, args) {
  const { o, op } = leer(u, args, 'bcCdDg:m:o:psS:t:TvZ', { backup: ['backup', 2], compare: ['C', 0], directory: ['d', 0], group: ['g', 1], mode: ['m', 1],
    owner: ['o', 1], 'preserve-timestamps': ['p', 0], strip: ['s', 0], 'strip-program': ['sp', 1], suffix: ['S', 1], 'target-directory': ['t', 1],
    'no-target-directory': ['T', 0], verbose: ['v', 0], 'preserve-context': ['pc', 0], context: ['Z', 2], debug: ['debug', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... [-T] SOURCE DEST')) return;
  let dirs = false, D = false, modoTxt = null, dueno = null, grupoTxt = null, pres = false, backup = null, sufijo = '~', t = null, T = false, v = false;
  for (const [k, x] of o) {
    switch (k) {
      case 'd': dirs = true; break;
      case 'D': D = true; break;
      case 'm': modoTxt = x; break;
      case 'o': dueno = x; break;
      case 'g': grupoTxt = x; break;
      case 'p': pres = true; break;
      case 'b': backup = 'existing'; break;
      case 'backup': backup = controlCopia(u, x); break;
      case 'S': sufijo = x; backup ??= 'existing'; break;
      case 't': t = x; break;
      case 'T': T = true; break;
      case 'v': v = true; break;
    }
  }
  let modo = 0o755;
  if (modoTxt !== null) { modo = nuevoModo(modoTxt, 0o755, false, 0); if (modo === null) falla(`invalid mode ${q(modoTxt)}`); }
  const uid = dueno === null ? null : /^\d+$/.test(dueno) ? +dueno : [...USUARIOS].find(([, n]) => n === dueno)?.[0];
  if (uid === undefined) falla(`invalid user ${q(dueno)}`);
  const gid = grupoTxt === null ? null : /^\d+$/.test(grupoTxt) ? +grupoTxt : [...GRUPOS].find(([, n]) => n === grupoTxt)?.[0];
  if (gid === undefined) falla(`invalid group ${q(grupoTxt)}`);
  let st = 0;
  const mal = (x) => { u.err(`install: ${x}\n`); st = 1; return false; };
  const propiedad = (nd, nombre) => {
    if ((uid !== null && uid !== uidDe(nd)) || (gid !== null && gid !== gidDe(nd) && gid !== GID)) return mal(`cannot change ownership of ${q(nombre)}: Operation not permitted`);
    if (gid !== null) nd.gid = gid;
    return true;
  };
  // crea los directorios de una ruta (los que falten), con el modo de siempre
  const camino = (nombre, ultimoModo) => {
    const partes = nombre.split('/');
    let pref = nombre.startsWith('/') ? '/' : '';
    for (let i = 0; i < partes.length; i++) {
      if (!partes[i]) continue;
      pref = pref === '' ? partes[i] : unir(pref, partes[i]);
      if (partes[i] === '.' || partes[i] === '..') continue;
      const r = rutaS(u, pref), nd = u.fs.get(r);
      if (nd) { if (nd.t !== 'd') return mal(`cannot create directory ${q(pref)}: File exists`); if (i === partes.length - 1 && ultimoModo !== null) ponerModo(nd, ultimoModo); continue; }
      const nuevo = { t: 'd', mtime: Date.now() };
      ponerModo(nuevo, i === partes.length - 1 && ultimoModo !== null ? ultimoModo : 0o755);
      u.fs.set(r, nuevo);
      if (v) u.out(`install: creating directory ${q(pref)}\n`);
    }
    return true;
  };
  if (dirs) {
    if (!op.length) falla(`missing file operand${intenta(u)}`);
    for (const d of op) {
      if (!camino(d.replace(/\/+$/, '') || '/', modo)) continue;
      const nd = u.fs.get(rutaS(u, d));
      if (nd) propiedad(nd, d);
    }
    return u.st(st);
  }
  if (D) {
    const dest = t ?? op[op.length - 1];
    if (op.length < (t ? 1 : 2)) falla(op.length ? `missing destination file operand after ${q(op[0])}${intenta(u)}` : `missing file operand${intenta(u)}`);
    if (t !== null) camino(t, null);
    else if (op.length === 2 && !dest.endsWith('/')) { const i = dest.replace(/\/+$/, '').lastIndexOf('/'); if (i > 0) camino(dest.slice(0, i), null); }
    else camino(dest, null);
  }
  const lista = destinos(u, op, t, T);
  const pares = [], despues = [], basura = [];
  for (const { src, dst } of lista) {
    const sR = rutaS(u, src), sNd = u.fs.get(sR);
    if (!sNd) { mal(`cannot stat ${q(src)}: No such file or directory`); continue; }
    if (sNd.t === 'd') { mal(`omitting directory ${q(src)}`); continue; }
    let dR = rutaS(u, dst);
    const dNd = u.fs.get(dR);
    if (dNd?.t === 'd') { mal(`cannot overwrite directory ${q(dst)} with non-directory`); continue; }
    if (dNd && canon(u.fs, dR) === canon(u.fs, sR)) { mal(`${q(src)} and ${q(dst)} are the same file`); continue; }
    const pd = u.fs.get(padre(dR));
    if (!pd || pd.t !== 'd') { mal(`cannot create regular file ${q(dst)}: No such file or directory`); continue; }
    let copia = null;
    if (dNd && backup && backup !== 'none' && backup !== 'off') {
      copia = nombreCopia(u, dR, backup, sufijo);
      if (u.fs.has(copia)) basura.push(mover(u, copia));
      moverNodos(u.fs, dR, copia, true);
    } else if (dNd) basura.push(mover(u, dR));
    pares.push([sR, dR]);
    despues.push(() => {
      const nd = u.fs.get(dR);
      if (!nd) return;
      ponerModo(nd, modo);
      if (pres) { nd.mtime = mtime(sNd); nd.atime = atime(sNd); }
      propiedad(nd, dst);
    });
    if (v) u.out(`${q(src)} -> ${q(dst)}${copia ? ` (backup: ${q(dst + copia.slice(dR.length))})` : ''}\n`);
  }
  yield* quitarRutas(u, basura);
  yield* copiarContenidos(u, pares);
  for (const f of despues) f();
  return u.st(st);
};

// ---------------------------------------------------------------- truncate, shred, dd
FICHEROS.truncate = function* (u, args) {
  const { o, op } = leer(u, args, 'cor:s:', { 'no-create': ['c', 0], 'io-blocks': ['o', 0], reference: ['r', 1], size: ['s', 1], ...comunes });
  if (ayudaVersion(u, o, 'OPTION... FILE...')) return;
  let crear = true, bloquesIo = false, ref = null, tam = null;
  for (const [k, v] of o) { if (k === 'c') crear = false; else if (k === 'o') bloquesIo = true; else if (k === 'r') ref = v; else if (k === 's') tam = v; }
  if (tam === null && ref === null) falla(`you must specify either '--size' or '--reference'${intenta(u)}`);
  let mod = '', n = 0;
  if (tam !== null) {
    const m = /^([-+<>/%]?)\s*(.*)$/.exec(tam);
    mod = m[1];
    const v = conSufijo(m[2], {});
    if (v === null) falla(`Invalid number: ${q(tam)}`);
    n = bloquesIo ? v * BLK : v;
    if (['/', '%'].includes(mod) && n === 0) falla('division by zero');
  }
  let base0 = null;
  if (ref !== null) {
    const rn = u.fs.get(rutaS(u, ref));
    if (!rn) falla(`cannot stat ${q(ref)}: No such file or directory`);
    base0 = tamDe(u, rn);
    if (tam === null) mod = '=';
  }
  if (!op.length) falla(`missing file operand${intenta(u)}`);
  let st = 0;
  for (const f of op) {
    const r = rutaS(u, f);
    let nd = u.fs.get(r);
    if (!nd) {
      if (!crear) continue;
      const pd = u.fs.get(padre(r));
      if (!pd || pd.t !== 'd') { u.err(`truncate: cannot open ${q(f)} for writing: ${pd ? 'Not a directory' : 'No such file or directory'}\n`); st = 1; continue; }
    } else if (nd.t === 'd') { u.err(`truncate: cannot open ${q(f)} for writing: Is a directory\n`); st = 1; continue; }
    else if (nd.t !== 'f') continue;
    if (prohibido(u.fs, r)) { u.err(`truncate: cannot open ${q(f)} for writing: Permission denied\n`); st = 1; continue; }
    const actual = nd ? u.tam(nd) : 0;
    const b0 = base0 ?? actual;
    let nuevo;
    switch (mod) {
      case '': nuevo = n; break;
      case '=': nuevo = base0; break;
      case '+': nuevo = b0 + n; break;
      case '-': nuevo = Math.max(0, b0 - n); break;
      case '<': nuevo = Math.min(b0, n); break;
      case '>': nuevo = Math.max(b0, n); break;
      case '/': nuevo = Math.floor(b0 / n) * n; break;
      case '%': nuevo = Math.ceil(b0 / n) * n; break;
    }
    if (ref !== null && tam !== null && mod === '') nuevo = n;
    if (nuevo > 256 * 2 ** 20) falla(`${q(f)}: more than 256 MB is not possible here`);
    if (nd && nuevo === actual) { nd.mtime = nd.ctime = Date.now(); continue; }
    const b = new Uint8Array(nuevo);
    if (nd && actual && nuevo) b.set((yield* contenido(u, r, nd)).subarray(0, Math.min(actual, nuevo)));
    yield* guardar(u, r, b, nd);
  }
  return u.st(st);
};

FICHEROS.shred = function* (u, args) {
  const { o, op } = leer(u, args, 'fn:s:uvxz', { force: ['f', 0], iterations: ['n', 1], 'random-source': ['rs', 1], size: ['s', 1], remove: ['remove', 2],
    verbose: ['v', 0], exact: ['x', 0], zero: ['z', 0], ...comunes });
  if (ayudaVersion(u, o, '[OPTION]... FILE...')) return;
  let n = 3, tam = null, quitar = false, v = false, exacto = false, cero = false;
  for (const [k, x] of o) {
    switch (k) {
      case 'n': if (!/^\d+$/.test(x)) falla(`invalid number of passes: ${q(x)}`); n = +x; break;
      case 's': tam = conSufijo(x, { b: 512, c: 1 }); if (tam === null) falla(`invalid file size: ${q(x)}`); break;
      case 'u': quitar = true; break;
      case 'remove': quitar = true; if (x !== true) deLista(u, 'remove', x, ['unlink', 'wipe', 'wipesync']); break;
      case 'v': v = true; break;
      case 'x': exacto = true; break;
      case 'z': cero = true; break;
    }
  }
  if (!op.length) falla(`missing file operand${intenta(u)}`);
  let st = 0;
  const fuera = [];
  for (const f of op) {
    if (f === '-') continue;
    const r = rutaS(u, f), nd = u.fs.get(r);
    if (!nd) { u.err(`shred: ${f}: failed to open for writing: No such file or directory\n`); st = 1; continue; }
    if (nd.t === 'd') { u.err(`shred: ${f}: failed to open for writing: Is a directory\n`); st = 1; continue; }
    if (prohibido(u.fs, rutaS(u, f))) { u.err(`shred: ${f}: failed to open for writing: Permission denied\n`); st = 1; continue; }
    if (nd.t !== 'f') continue;
    const actual = u.tam(nd);
    let largo = tam ?? (exacto || !actual ? actual : Math.ceil(actual / BLK) * BLK);
    if (largo > 256 * 2 ** 20) falla(`${f}: more than 256 MB is not possible here`);
    const pasadas = n + (cero ? 1 : 0);
    if (v) for (let i = 1; i <= pasadas; i++) u.err(`shred: ${f}: pass ${i}/${pasadas} (${cero && i === pasadas ? '000000' : 'random'})...\n`);
    if (pasadas) {
      let b = cero ? new Uint8Array(largo) : azar(largo);
      if (tam !== null && !cero && largo < actual) { const t = yield* contenido(u, r, nd); const c = t.slice(); c.set(b); b = c; }
      else if (tam !== null && cero && largo < actual) { const t = (yield* contenido(u, r, nd)).slice(); t.fill(0, 0, largo); b = t; }
      yield* guardar(u, r, b, nd);
    }
    if (quitar) {
      if (v) {
        // como GNU: lo renombra a 000…, 00…, 0 (en su directorio) y lo quita
        const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '';
        let t = `shred: ${f}: removing\n`, antes = f;
        for (let l = base(f).length; l >= 1; l--) { const nuevo = dir + '0'.repeat(l); t += `shred: ${antes}: renamed to ${nuevo}\n`; antes = nuevo; }
        u.err(t + `shred: ${f}: removed\n`);
      }
      fuera.push(rutaL(u, f));
    }
  }
  yield* quitarRutas(u, fuera);
  return u.st(st);
};

const DD_CONV = ['ascii', 'ebcdic', 'ibm', 'block', 'unblock', 'lcase', 'ucase', 'sparse', 'swab', 'sync', 'excl', 'nocreat', 'notrunc', 'noerror', 'fdatasync', 'fsync'];
const DD_FLAGS = ['append', 'direct', 'directory', 'dsync', 'sync', 'fullblock', 'nonblock', 'noatime', 'nocache', 'noctty', 'nofollow', 'count_bytes', 'skip_bytes', 'seek_bytes'];
FICHEROS.dd = function* (u, args) {
  if (args[0] === '--help') { u.out('Usage: dd [OPERAND]...\n  or:  dd OPTION\n'); return u.st(0); }
  if (args[0] === '--version') { u.out(`dd (GNU coreutils) ${VERSION}\n`); return u.st(0); }
  const k = {};
  const conv = new Set(), iflag = new Set(), oflag = new Set();
  for (const a of args[0] === '--' ? args.slice(1) : args) {
    const i = a.indexOf('=');
    if (i < 0) falla(`unrecognized operand ${q(a)}${intenta(u)}`);
    const n = a.slice(0, i), v = a.slice(i + 1);
    if (n === 'conv' || n === 'iflag' || n === 'oflag') {
      const lista = n === 'conv' ? DD_CONV : DD_FLAGS, s = n === 'conv' ? conv : n === 'iflag' ? iflag : oflag;
      for (const x of v.split(',')) { if (!lista.includes(x)) falla(`invalid ${n === 'conv' ? 'conversion' : n === 'iflag' ? 'input flag' : 'output flag'}: ${q(x)}${intenta(u)}`); s.add(x); }
      if (n === 'conv') for (const [x, y] of [['ascii', 'ebcdic'], ['ascii', 'ibm'], ['ebcdic', 'ibm'], ['block', 'unblock'], ['lcase', 'ucase'], ['excl', 'nocreat']]) {
        if (s.has(x) && s.has(y)) falla(`cannot combine ${x} and ${y}`);
      }
      continue;
    }
    if (!['if', 'of', 'ibs', 'obs', 'bs', 'cbs', 'skip', 'iseek', 'seek', 'oseek', 'count', 'status'].includes(n)) falla(`unrecognized operand ${q(a)}${intenta(u)}`);
    k[n === 'iseek' ? 'skip' : n === 'oseek' ? 'seek' : n] = v;
  }
  const num = (n, v, minimo = 0) => {
    if (v === undefined) return null;
    let t = 1;
    for (const p of v.split('x')) { const x = conSufijo(p, { c: 1, w: 2, b: 512, B: 1 }); if (x === null) falla(`invalid number: ${q(v)}`); t *= x; }
    if (t < minimo) falla(`invalid number: ${q(v)}`);
    return t;
  };
  const bs = num('bs', k.bs, 1), ibs = bs ?? num('ibs', k.ibs, 1) ?? 512, obs = bs ?? num('obs', k.obs, 1) ?? 512, cbs = num('cbs', k.cbs, 1) ?? 0;
  const skip = num('skip', k.skip) ?? 0, seek = num('seek', k.seek) ?? 0, count = num('count', k.count);
  const status = k.status === undefined ? 'default' : deLista(u, 'status', k.status, ['none', 'noxfer', 'progress']);
  const t0 = performance.now();
  // la entrada
  let entrada;
  const desde = iflag.has('skip_bytes') ? skip : skip * ibs;
  const cuanto = count === null ? null : iflag.has('count_bytes') ? count : count * ibs;
  if (k.if === undefined) entrada = u.entradaBytes();
  else {
    const r = rutaS(u, k.if), nd = u.fs.get(r);
    if (!nd) falla(`failed to open ${q(k.if)}: No such file or directory`);
    if (nd.t === 'd') falla(`error reading ${q(k.if)}: Is a directory`);
    if (nd.t === 'c' && nd.dev !== 'null') {
      if (cuanto === null) falla(`${k.if}: endless input (use count=N)`);
      if (cuanto > 256 * 2 ** 20) falla(`${k.if}: more than 256 MB is not possible here`);
      entrada = nd.dev === 'zero' ? new Uint8Array(desde + cuanto) : azar(desde + cuanto);
    } else entrada = yield* contenido(u, r, nd);
  }
  if (desde > entrada.length && k.if !== undefined) u.err(`dd: ${q(k.if)}: cannot skip to specified offset\n`);
  let datos = entrada.subarray(Math.min(desde, entrada.length));
  if (cuanto !== null) datos = datos.subarray(0, Math.min(cuanto, datos.length));
  // los bloques de entrada y sus conversiones
  const partes = [];
  let enteros = 0, parciales = 0;
  const conBloque = conv.has('block') || conv.has('unblock');
  for (let i = 0; i < datos.length; i += ibs) {
    let b = datos.slice(i, Math.min(datos.length, i + ibs));
    if (b.length === ibs) enteros++; else parciales++;
    if (conv.has('sync') && b.length < ibs) { const c = new Uint8Array(ibs).fill(conBloque ? 32 : 0); c.set(b); b = c; }
    if (conv.has('swab')) for (let j = 0; j + 1 < b.length; j += 2) { const x = b[j]; b[j] = b[j + 1]; b[j + 1] = x; }
    if (conv.has('ucase')) for (let j = 0; j < b.length; j++) { if (b[j] >= 97 && b[j] <= 122) b[j] -= 32; }
    if (conv.has('lcase')) for (let j = 0; j < b.length; j++) { if (b[j] >= 65 && b[j] <= 90) b[j] += 32; }
    partes.push(b);
  }
  let salida = new Uint8Array(partes.reduce((a, b) => a + b.length, 0));
  { let p = 0; for (const b of partes) { salida.set(b, p); p += b.length; } }
  if (conv.has('block') && cbs) {
    // de líneas a registros de cbs bytes, con espacios
    const ls = aTexto(salida).split('\n');
    if (ls[ls.length - 1] === '') ls.pop();
    salida = aBytes(ls.map((l) => l.slice(0, cbs).padEnd(cbs)).join(''));
  } else if (conv.has('unblock') && cbs) {
    let t = '';
    for (let i = 0; i < salida.length; i += cbs) t += aTexto(salida.subarray(i, i + cbs)).replace(/ +$/, '') + '\n';
    salida = aBytes(t);
  }
  // la salida
  const oE = Math.floor(salida.length / obs), oP = salida.length % obs ? 1 : 0;
  if (k.of === undefined) u.out(aTexto(salida));
  else {
    const r = rutaS(u, k.of);
    let nd = u.fs.get(r);
    if (nd && conv.has('excl')) falla(`failed to open ${q(k.of)}: File exists`);
    if (!nd && conv.has('nocreat')) falla(`failed to open ${q(k.of)}: No such file or directory`);
    if (nd?.t === 'd') falla(`failed to open ${q(k.of)}: Is a directory`);
    if (!nd) { const pd = u.fs.get(padre(r)); if (!pd || pd.t !== 'd') falla(`failed to open ${q(k.of)}: No such file or directory`); }
    if (prohibido(u.fs, r)) falla(`failed to open ${q(k.of)}: Permission denied`);
    if (nd?.t !== 'c') {
      const viejo = nd?.t === 'f' && u.tam(nd) ? yield* contenido(u, r, nd) : new Uint8Array(0);
      const pos = oflag.has('append') ? viejo.length : oflag.has('seek_bytes') ? seek : seek * obs;
      const fin = pos + salida.length;
      const largo = conv.has('notrunc') || oflag.has('append') ? Math.max(viejo.length, fin) : fin;
      if (largo > 256 * 2 ** 20) falla(`${k.of}: more than 256 MB is not possible here`);
      const b = new Uint8Array(largo);
      b.set(viejo.subarray(0, Math.min(viejo.length, largo)));
      b.set(salida, pos);
      yield* guardar(u, r, b, nd);
    }
  }
  if (status !== 'none') {
    let t = `${enteros}+${parciales} records in\n${oE}+${oP} records out\n`;
    if (status !== 'noxfer') {
      const s = Math.max((performance.now() - t0) / 1000, 1e-6);
      const n = salida.length;
      const sep = (x) => x.replace(/^([\d.]+)(\D)$/, '$1 $2');
      const legible = n >= 1000 ? ` (${sep(humano(n, 1000))}B, ${sep(humano(n, 1024))}iB)` : '';
      t += `${n} byte${n === 1 ? '' : 's'}${legible} copied, ${s.toPrecision(2)} s, ${sep(humano(Math.round(n / s), 1000))}B/s\n`;
    }
    u.err(t);
  }
  return u.st(0);
};

// ---------------------------------------------------------------- chmod, chown, chgrp
FICHEROS.chmod = function* (u, args) {
  let modo = null, ref = null, R = false, verbo = 0, callar = false, raiz = false;
  const ops = [];
  const largas = { changes: 'c', silent: 'f', quiet: 'f', verbose: 'v', reference: 'ref', recursive: 'R', 'preserve-root': 'pr', 'no-preserve-root': 'npr', help: 'help', version: 'version' };
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { ops.push(...args.slice(k + 1)); break; }
    if (a.startsWith('--')) {
      const i = a.indexOf('=');
      const nom = i < 0 ? a.slice(2) : a.slice(2, i);
      let cand = Object.keys(largas).filter((n) => n.startsWith(nom));
      if (cand.includes(nom)) cand = [nom];
      if (cand.length !== 1) falla(`${cand.length ? 'option' : 'unrecognized option'} '${a}'${cand.length ? ' is ambiguous' : ''}${intenta(u)}`);
      const c = largas[cand[0]];
      if (c === 'ref') { ref = i >= 0 ? a.slice(i + 1) : args[++k]; if (ref === undefined) falla(`option '--reference' requires an argument${intenta(u)}`); }
      else if (c === 'help') { u.out('Usage: chmod [OPTION]... MODE[,MODE]... FILE...\n'); return u.st(0); }
      else if (c === 'version') { u.out(`chmod (GNU coreutils) ${VERSION}\n`); return u.st(0); }
      else if (c === 'c') verbo = 1;
      else if (c === 'v') verbo = 2;
      else if (c === 'f') callar = true;
      else if (c === 'R') R = true;
      else if (c === 'pr') raiz = true;
      else if (c === 'npr') raiz = false;
      continue;
    }
    if (a[0] === '-' && a.length > 1) {
      // -w, -x, -rwx… son modos (como en GNU), no opciones
      if (/^-[rwxXstugoa,+=0-7-]+$/.test(a) && modo === null && ref === null) { modo = a; continue; }
      for (const c of a.slice(1)) {
        if (c === 'R') R = true;
        else if (c === 'c') verbo = 1;
        else if (c === 'v') verbo = 2;
        else if (c === 'f') callar = true;
        else if (c === 'H' || c === 'L' || c === 'P') { /* recorrido: los enlaces no se siguen */ }
        else falla(`invalid option -- '${c}'${intenta(u)}`);
      }
      continue;
    }
    ops.push(a);
  }
  if (modo === null && ref === null) { if (!ops.length) falla(`missing operand${intenta(u)}`); modo = ops.shift(); }
  if (!ops.length) falla(`missing operand after ${q(modo ?? ref)}${intenta(u)}`);
  let refModo = null;
  if (ref !== null) { const rn = u.fs.get(rutaS(u, ref)); if (!rn) falla(`failed to get attributes of ${q(ref)}: No such file or directory`); refModo = modoDe(rn) & 0o7777; }
  else if (nuevoModo(modo, 0, false) === null) falla(`invalid mode: ${q(modo)}${intenta(u)}`);
  let st = 0;
  const oct = (m) => (m & 0o7777).toString(8).padStart(4, '0');
  const aplicar = (nombre, nd) => {
    const viejo = modoDe(nd) & 0o7777;
    const nuevo = refModo ?? nuevoModo(modo, viejo, nd.t === 'd', UMASK);
    if (nd.t !== 'l') { ponerModo(nd, nuevo); nd.ctime = Date.now(); }
    if (verbo === 2 || (verbo === 1 && viejo !== nuevo)) {
      u.out(viejo === nuevo ? `mode of ${q(nombre)} retained as ${oct(viejo)} (${cadenaModo(nd, viejo).slice(1)})\n`
        : `mode of ${q(nombre)} changed from ${oct(viejo)} (${cadenaModo(nd, viejo).slice(1)}) to ${oct(nuevo)} (${cadenaModo(nd, nuevo).slice(1)})\n`);
    }
  };
  const recorrer = (nombre, r) => {
    for (const h of u.hijos(r)) {
      const n = unir(nombre, h.n), rr = unir(r, h.n), nd = nodoL(u.fs, rr);
      if (!nd || nd.t === 'l') { if (nd && verbo === 2) u.out(`neither symbolic link ${q(n)} nor referent has been changed\n`); continue; }
      aplicar(n, nd);
      if (nd.t === 'd') recorrer(n, canon(u.fs, rr));
    }
  };
  for (const f of ops) {
    const r = rutaS(u, f), nd = u.fs.get(r);
    if (!nd) {
      if (!callar) u.err(`chmod: ${u.fs.has(rutaL(u, f)) ? `cannot operate on dangling symlink ${q(f)}` : `cannot access ${q(f)}: No such file or directory`}\n`);
      st = 1; continue;
    }
    if (R && raiz && r === '/') { u.err("chmod: it is dangerous to operate recursively on '/'\nchmod: use --no-preserve-root to override this failsafe\n"); st = 1; continue; }
    sistema(u);
    if (uidDe(nd) !== UID) { if (!callar) u.err(`chmod: changing permissions of ${q(f)}: Operation not permitted\n`); st = 1; continue; }
    aplicar(f, nd);
    if (R && nd.t === 'd') recorrer(f, r);
  }
  return u.st(st);
};

// chown y chgrp: el dueño y el grupo. Sin ser root solo se puede dejar el dueño como está y poner un grupo
// propio (el del usuario)
function* propietario(u, args, esGrupo) {
  const { o, op } = leer(u, args, 'cfhvRHLP', { changes: ['c', 0], silent: ['f', 0], quiet: ['f', 0], verbose: ['v', 0], dereference: ['deref', 0],
    'no-dereference': ['h', 0], from: ['from', 1], reference: ['ref', 1], recursive: ['R', 0], 'preserve-root': ['pr', 0], 'no-preserve-root': ['npr', 0], ...comunes });
  if (ayudaVersion(u, o, esGrupo ? '[OPTION]... GROUP FILE...' : '[OPTION]... [OWNER][:[GROUP]] FILE...')) return;
  let verbo = 0, callar = false, h = false, R = false, desde = null, ref = null, raiz = false;
  for (const [k, v] of o) {
    switch (k) {
      case 'c': verbo = 1; break;
      case 'v': verbo = 2; break;
      case 'f': callar = true; break;
      case 'h': h = true; break;
      case 'deref': h = false; break;
      case 'R': R = true; break;
      case 'from': desde = v; break;
      case 'ref': ref = v; break;
      case 'pr': raiz = true; break;
      case 'npr': raiz = false; break;
    }
  }
  const nombre = esGrupo ? 'chgrp' : 'chown';
  const buscaU = (v) => { if (/^\d+$/.test(v)) return +v; for (const [id, n] of USUARIOS) if (n === v) return id; falla(`invalid user: ${q(v)}`); };
  const buscaG = (v) => { if (/^\d+$/.test(v)) return +v; for (const [id, n] of GRUPOS) if (n === v) return id; falla(`invalid group: ${q(v)}`); };
  let uid = null, gid = null;
  if (ref !== null) {
    const rn = u.fs.get(rutaS(u, ref));
    if (!rn) falla(`failed to get attributes of ${q(ref)}: No such file or directory`);
    gid = gidDe(rn); if (!esGrupo) uid = uidDe(rn);
  } else {
    if (!op.length) falla(`missing operand${intenta(u)}`);
    const spec = op.shift();
    if (esGrupo) { if (spec !== '') gid = buscaG(spec); }
    else {
      const m = /^([^:]*)(?:([:.])(.*))?$/.exec(spec);
      if (m[1] !== '') uid = buscaU(m[1]);
      if (m[2] !== undefined) { if (m[3] !== '') gid = buscaG(m[3]); else if (uid !== null) gid = uid === 0 ? 0 : GID; }
    }
  }
  if (!op.length) falla(`missing operand after ${q(args[args.length - 1])}${intenta(u)}`);
  let fu = null, fg = null;
  if (desde !== null) { const m = /^([^:]*)(?::(.*))?$/.exec(desde); if (m[1]) fu = buscaU(m[1]); if (m[2]) fg = buscaG(m[2]); }
  let st = 0;
  const desc = (nd) => (esGrupo ? nomG(gidDe(nd)) : uid !== null && gid === null ? nomU(uidDe(nd)) : `${nomU(uidDe(nd))}:${nomG(gidDe(nd))}`);
  const aplicar = (n, nd) => {
    if ((fu !== null && uidDe(nd) !== fu) || (fg !== null && gidDe(nd) !== fg)) return;
    const nu = uid ?? uidDe(nd), ng = gid ?? gidDe(nd);
    const antes = desc(nd);
    if (nu !== uidDe(nd) || (ng !== gidDe(nd) && (uidDe(nd) !== UID || ng !== GID))) {
      if (!callar) u.err(`${nombre}: changing ${esGrupo || nu === uidDe(nd) ? 'group' : 'ownership'} of ${q(n)}: Operation not permitted\n`);
      if (verbo === 2) u.out(`failed to change ${esGrupo ? 'group' : 'ownership'} of ${q(n)} from ${antes} to ${esGrupo ? nomG(ng) : uid !== null && gid === null ? nomU(nu) : `${nomU(nu)}:${nomG(ng)}`}\n`);
      st = 1;
      return;
    }
    const cambia = ng !== gidDe(nd);
    if (ng !== GID || nd.gid !== undefined) nd.gid = ng;
    if (cambia) nd.ctime = Date.now();
    const despues = desc(nd);
    if (verbo === 2 || (verbo === 1 && cambia)) {
      u.out(cambia ? `changed ${esGrupo ? 'group' : 'ownership'} of ${q(n)} from ${antes} to ${despues}\n` : `${esGrupo ? 'group' : 'ownership'} of ${q(n)} retained as ${despues}\n`);
    }
  };
  const recorrer = (n0, r) => {
    for (const x of u.hijos(r)) {
      const n = unir(n0, x.n), rr = unir(r, x.n), nd = nodoL(u.fs, rr);
      if (!nd) continue;
      aplicar(n, nd);
      if (nd.t === 'd') recorrer(n, canon(u.fs, rr));
    }
  };
  for (const f of op) {
    const r = h ? rutaL(u, f) : rutaS(u, f);
    const nd = nodoL(u.fs, r);
    if (!nd) { if (!callar) u.err(`${nombre}: cannot access ${q(f)}: No such file or directory\n`); st = 1; continue; }
    if (R && raiz && r === '/') { u.err(`${nombre}: it is dangerous to operate recursively on '/'\n${nombre}: use --no-preserve-root to override this failsafe\n`); st = 1; continue; }
    aplicar(f, nd);
    if (R && nd.t === 'd') recorrer(f, canon(u.fs, r));
  }
  return u.st(st);
}
FICHEROS.chown = (u, a) => propietario(u, a, false);
FICHEROS.chgrp = (u, a) => propietario(u, a, true);

// ---------------------------------------------------------------- file
// Lo que dice libmagic (file 5.4x) de los tipos más comunes: texto (con su codificación, sus finales de
// línea y los guiones con #!), comprimidos, tar, imágenes, PDF y ELF; lo demás es «data».
const ESCRIPTS = { sh: ['POSIX shell script', 'text/x-shellscript'], bash: ['Bourne-Again shell script', 'text/x-shellscript'],
  zsh: ["Paul Falstad's zsh script", 'text/x-shellscript'], python: ['Python script', 'text/x-script.python'],
  awk: ['awk script', 'text/x-awk'], gawk: ['awk script', 'text/x-awk'], perl: ['Perl script text executable', 'text/x-perl', true],
  node: ['Node.js script', 'application/javascript'], ruby: ['Ruby script', 'text/x-ruby'], php: ['PHP script', 'text/x-php'] };
// la clase de cada byte para libmagic: T texto, I ISO-8859, X extendido, F nada de eso
const CLASE_BYTE = (() => {
  const c = new Array(256).fill('F');
  for (const b of [7, 8, 9, 10, 12, 13, 27]) c[b] = 'T';
  for (let b = 32; b < 127; b++) c[b] = 'T';
  for (let b = 128; b < 160; b++) c[b] = 'X';
  for (let b = 160; b < 256; b++) c[b] = 'I';
  return c;
})();
function esUtf8(b, i0) {
  let multi = false;
  for (let i = i0; i < b.length; i++) {
    const c = b[i];
    if (c < 128) { if (CLASE_BYTE[c] !== 'T') return 0; continue; }
    if (c < 0xC2 || c > 0xF4) return 0;
    const n = c < 0xE0 ? 1 : c < 0xF0 ? 2 : 3;
    for (let j = 1; j <= n; j++) if (i + j >= b.length || (b[i + j] & 0xC0) !== 0x80) return 0;
    i += n; multi = true;
  }
  return multi ? 2 : 1;
}
function magia(b, nd, u, r) {
  const n = b.length;
  const asc = (i, s) => { for (let j = 0; j < s.length; j++) if (b[i + j] !== s.charCodeAt(j)) return false; return true; };
  const le16 = (i) => b[i] | (b[i + 1] << 8), le32 = (i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  const be32 = (i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  if (!n) return { d: 'empty', m: 'inode/x-empty', c: 'binary' };
  if (n >= 18 && b[0] === 0x1f && b[1] === 0x8b) {
    let d = 'gzip compressed data', i = 10;
    const fl = b[3];
    if (fl & 4) i += 2 + le16(i);
    if (fl & 8) { let s = ''; while (i < n && b[i]) s += String.fromCharCode(b[i++]); d += `, was "${s}"`; }
    const t = le32(4);
    if (t) d += `, last modified: ${strftime('%a %b %e %H:%M:%S %Y', t * 1000)}`;
    if (b[8] === 2) d += ', max compression'; else if (b[8] === 4) d += ', max speed';
    if (b[9] === 3) d += ', from Unix'; else if (b[9] === 0) d += ', from FAT filesystem (MS-DOS, OS/2, NT)'; else if (b[9] === 11) d += ', from NTFS filesystem (NT)';
    d += `, original size modulo 2^32 ${le32(n - 4)}`;
    return { d, m: 'application/gzip', c: 'binary' };
  }
  if (n >= 4 && asc(0, 'BZh') && b[3] >= 0x31 && b[3] <= 0x39) return { d: `bzip2 compressed data, block size = ${b[3] - 48}00k`, m: 'application/x-bzip2', c: 'binary' };
  if (n >= 8 && asc(0, '\xfd7zXZ\0')) return { d: `XZ compressed data, checksum ${{ 0: 'NONE', 1: 'CRC32', 4: 'CRC64', 10: 'SHA-256' }[b[7] & 15] ?? 'unknown'}`, m: 'application/x-xz', c: 'binary' };
  if (n >= 263 && asc(257, 'ustar  \0')) return { d: 'POSIX tar archive (GNU)', m: 'application/x-tar', c: 'binary' };
  if (n >= 263 && asc(257, 'ustar\0')) return { d: 'POSIX tar archive', m: 'application/x-tar', c: 'binary' };
  if (n >= 29 && asc(0, '\x89PNG\r\n\x1a\n')) {
    const p = b[24], col = { 0: `${p}-bit grayscale`, 2: `${p}-bit/color RGB`, 3: `${p}-bit colormap`, 4: `${p}-bit gray+alpha`, 6: `${p}-bit/color RGBA` }[b[25]] ?? `${p}-bit`;
    return { d: `PNG image data, ${be32(16)} x ${be32(20)}, ${col}, ${b[28] ? 'interlaced' : 'non-interlaced'}`, m: 'image/png', c: 'binary' };
  }
  if (n >= 10 && (asc(0, 'GIF87a') || asc(0, 'GIF89a'))) return { d: `GIF image data, version ${String.fromCharCode(b[3], b[4], b[5])}, ${le16(6)} x ${le16(8)}`, m: 'image/gif', c: 'binary' };
  if (n >= 8 && asc(0, '%PDF-')) { let v = ''; for (let i = 5; i < n && /[\d.]/.test(String.fromCharCode(b[i])); i++) v += String.fromCharCode(b[i]); return { d: `PDF document, version ${v}`, m: 'application/pdf', c: 'binary' }; }
  if (n >= 30 && asc(0, 'PK\x03\x04')) {
    const v = le16(4), met = { 0: 'store', 8: 'deflate', 12: 'bzip2', 14: 'lzma', 93: 'zstd' }[le16(8)];
    return { d: `Zip archive data, at least v${Math.floor(v / 10)}.${v % 10} to extract${met ? `, compression method=${met}` : ''}`, m: 'application/zip', c: 'binary' };
  }
  if (n >= 20 && asc(0, '\x7fELF')) {
    const lsb = b[5] === 1;
    const tipo = lsb ? le16(16) : (b[16] << 8) | b[17];
    const t = { 1: 'relocatable', 2: 'executable', 3: 'shared object', 4: 'core file' }[tipo] ?? 'unknown type';
    return { d: `ELF ${b[4] === 2 ? '64' : '32'}-bit ${lsb ? 'LSB' : 'MSB'} ${t}`, m: { 1: 'application/x-object', 2: 'application/x-executable', 3: 'application/x-sharedlib', 4: 'application/x-coredump' }[tipo] ?? 'application/octet-stream', c: 'binary' };
  }
  if (n === 1) return { d: 'very short file (no magic)', m: 'application/octet-stream', c: 'binary' };
  // texto: la codificación
  let enc = null, cs = null, i0 = 0, utf16 = null;
  if (n >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))) utf16 = b[0] === 0xff ? 'little' : 'big';
  if (utf16) { enc = `Unicode text, UTF-16, ${utf16}-endian`; cs = utf16 === 'little' ? 'utf-16le' : 'utf-16be'; }
  else {
    const bom = n >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
    const u8 = esUtf8(b, bom ? 3 : 0);
    if (u8 === 1 && !bom) { enc = 'ASCII'; cs = 'us-ascii'; }
    else if (u8) { enc = bom ? 'Unicode text, UTF-8 (with BOM)' : 'Unicode text, UTF-8'; cs = 'utf-8'; i0 = bom ? 3 : 0; }
    else {
      let iso = true, ext = true;
      for (let i = 0; i < n; i++) { const c = CLASE_BYTE[b[i]]; if (c === 'F') { iso = ext = false; break; } if (c === 'X') iso = false; }
      if (iso) { enc = 'ISO-8859'; cs = 'iso-8859-1'; } else if (ext) { enc = 'Non-ISO extended-ASCII'; cs = 'unknown-8bit'; }
    }
  }
  if (!enc) return { d: 'data', m: 'application/octet-stream', c: 'binary' };
  // el texto (en UTF-16, sus unidades)
  let t;
  if (utf16) { t = ''; for (let i = 2; i + 1 < n; i += 2) t += String.fromCharCode(utf16 === 'little' ? le16(i) : (b[i] << 8) | b[i + 1]); }
  else t = aTexto(b.subarray(i0));
  let clase = '', mime = 'text/plain', soloClase = false;
  const m = /^#!\s*(\S+)(.*)/.exec(t);
  if (m) {
    // #!/usr/bin/env python3 es «Python script»; con opciones de env (-S python3 -u), «a python3 -u script»
    let prog = m[1].slice(m[1].lastIndexOf('/') + 1), ps = m[2].trim().split(/\s+/).filter(Boolean), conOpciones = false;
    let generico = [m[1], ...ps].join(' ');
    if (prog === 'env') {
      while (ps.length && ps[0].startsWith('-')) { ps.shift(); conOpciones = true; }
      prog = ps[0] ?? 'env';
      generico = ps.join(' ');
    }
    const e = conOpciones ? null : ESCRIPTS[prog] ?? ESCRIPTS[prog.replace(/[\d.]+$/, '')];
    if (e) { clase = e[0]; mime = e[1]; soloClase = !!e[2]; }
    else { clase = `a ${generico} script`; mime = 'text/plain'; }
    if (soloClase) return { d: clase, m: mime, c: cs };
    clase += ', ';
  } else if (/^\s*[[{]/.test(t) && (() => { try { JSON.parse(t); return true; } catch { return false; } })()) return { d: 'JSON text data', m: 'application/json', c: cs };
  else if (/^\s*<\?xml\s+version="1\.0"/.test(t)) { clase = 'XML 1.0 document, '; mime = 'text/xml'; }
  else if (/^\s*<(!doctype html|html|head|body|title)\b/i.test(t)) { clase = 'HTML document, '; mime = 'text/html'; }
  else if (/^#include\s*[<"]/m.test(t)) { clase = 'C source, '; mime = 'text/x-c'; }
  let d = clase + enc + ' text' + (m ? ' executable' : '');
  // los finales de línea, las líneas largas, los escapes
  let crlf = false, cr = false, lf = false, largo = 0, linea = 0, esc = false, bs = false;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c === 10) { lf = true; linea = 0; continue; }
    if (c === 13) { if (t.charCodeAt(i + 1) === 10) { crlf = true; i++; } else if (i + 1 < t.length) cr = true; linea = 0; continue; }
    if (c === 27) esc = true;
    if (c === 8) bs = true;
    if (++linea > largo) largo = linea;
  }
  if (largo > 300) d += `, with very long lines (${largo})`;
  if (!crlf && !cr && !lf) d += ', with no line terminators';
  else if (crlf || cr) d += `, with ${[crlf && 'CRLF', cr && 'CR', lf && 'LF'].filter(Boolean).join(', ')} line terminators`;
  if (esc) d += ', with escape sequences';
  if (bs) d += ', with overstriking';
  return { d, m: mime, c: cs };
}
FICHEROS.file = function* (u, args) {
  const { o, op } = leer(u, args, '0bcdeEf:F:hiklLm:NnP:prsSvzZ', { print0: ['0', 0], brief: ['b', 0], checking: ['c', 0], exclude: ['e', 1], 'exclude-quiet': ['eq', 1],
    'files-from': ['f', 1], separator: ['F', 1], 'no-dereference': ['h', 0], mime: ['i', 0], 'mime-type': ['mt', 0], 'mime-encoding': ['me', 0],
    'keep-going': ['k', 0], list: ['l', 0], dereference: ['L', 0], magic: ['m', 1], 'no-pad': ['N', 0], 'no-buffer': ['n', 0], parameter: ['P', 1],
    'preserve-date': ['p', 0], raw: ['r', 0], 'special-files': ['s', 0], 'no-sandbox': ['S', 0], uncompress: ['z', 0], 'uncompress-noreport': ['Z', 0],
    extension: ['ext', 0], apple: ['apple', 0], help: ['help', 0], version: ['v', 0] });
  if (o.some(([k]) => k === 'help')) { u.out('Usage: file [OPTION...] [FILE...]\nDetermine type of FILEs.\n'); return u.st(0); }
  if (o.some(([k]) => k === 'v')) { u.out('file-5.46\nmagic file from /usr/share/file/misc/magic\n'); return u.st(0); }
  let nul = false, breve = false, sep = ':', seguir = false, mime = null, pad = true, E = false, ext = false;
  const nombres = [...op];
  for (const [k, v] of o) {
    switch (k) {
      case '0': nul = true; break;
      case 'b': breve = true; break;
      case 'F': sep = v; break;
      case 'h': seguir = false; break;
      case 'L': seguir = true; break;
      case 'i': mime = 'ambos'; break;
      case 'mt': mime = 'tipo'; break;
      case 'me': mime = 'cod'; break;
      case 'N': pad = false; break;
      case 'E': E = true; break;
      case 'ext': ext = true; break;
      case 'f': {
        const r = rutaS(u, v), nd = u.fs.get(r);
        const t = v === '-' ? aTexto(u.entradaBytes()) : nd?.t === 'f' ? aTexto(yield* contenido(u, r, nd)) : null;
        if (t === null) { u.err(`file: Cannot open \`${v}' (No such file or directory).\n`); return u.st(1); }
        nombres.push(...lineasDe(t));
        break;
      }
    }
  }
  if (!nombres.length) { u.err('Usage: file [-bcdEhikLlNnprsSvzZ0] [--apple] [--extension] [--mime-encoding]\n            [--mime-type] [-e <testname>] [-F <separator>]  [-f <namefile>]\n            [-m <magicfiles>] [-P <parameter=value>] [--exclude-quiet]\n            <file> ...\n       file -C [-m <magicfiles>]\n       file [--help]\n'); return u.st(1); }
  sistema(u);
  let st = 0;
  const filas = [];
  for (const f of nombres) {
    let x;
    if (f === '-') { const b = u.entradaBytes(); x = magia(b); }
    else {
      const rL = rutaL(u, f);
      let nd = nodoL(u.fs, rL);
      let r = canon(u.fs, rL);
      if (nd?.t === 'l' && seguir) { r = rutaS(u, f); nd = u.fs.get(r); if (!nd) nd = nodoL(u.fs, rL); else if (nd.t === 'h') nd = u.fs.get(nd.a); }
      if (!nd) {
        if (E) { u.err(`${f}: ERROR: cannot stat \`${f}' (No such file or directory)\n`); st = 1; continue; }
        x = { d: `cannot open \`${f}' (No such file or directory)`, m: null, c: null };
      } else if (nd.t === 'd') x = { d: 'directory', m: 'inode/directory', c: 'binary' };
      else if (nd.t === 'l') {
        const existe = u.fs.has(rutaS(u, f));
        x = { d: `${existe ? '' : 'broken '}symbolic link to ${nd.dest}`, m: 'inode/symlink', c: existe ? 'binary' : null };
      } else if (nd.t === 'p') x = { d: 'fifo (named pipe)', m: 'inode/fifo', c: 'binary' };
      else if (nd.t === 'c') { const rd = RDEV[nd.dev] ?? [0, 0]; x = { d: `character special (${rd[0]}/${rd[1]})`, m: 'inode/chardevice', c: 'binary' }; }
      else x = magia(yield* contenido(u, r, nd, 1 << 20), nd, u, r);
    }
    let d = x.d;
    if (ext) d = '???';
    else if (mime && x.m !== null) d = mime === 'tipo' ? x.m : mime === 'cod' ? x.c ?? '' : x.c ? `${x.m}; charset=${x.c}` : x.m;
    filas.push([f, d]);
  }
  const ancho = pad && !nul ? Math.max(...filas.map(([f]) => anchoTexto(f) + sep.length)) : 0;
  let out = '';
  for (const [f, d] of filas) {
    if (breve) { out += d + '\n'; continue; }
    const cab = nul ? f + '\0' + sep : f + sep;
    out += cab + ' '.repeat(Math.max(0, ancho - anchoTexto(f) - sep.length)) + ' ' + d + '\n';
  }
  u.out(out);
  return u.st(st);
};

// ---- fin de file
