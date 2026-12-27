// Órdenes del entorno de la sesión y de procesos que hace el anfitrión (fase 3 del plan): date, id, groups,
// uname, nproc, tty, uptime, users, who, hostid, kill, ps, timeout, nohup, nice, pgrep, pkill, less, more…
// Cada orden es un generador como los de utiles.js: function* (u, args), con u.out/u.err/u.st.
// Las ayudas (opts, texto, bytes, entero…) vienen de utiles.js; utiles.js junta este mapa con los suyos.
//
// La sesión es su propio equipo: el usuario «usuario» (uid y gid 1000) conectado en su terminal (pts/0), el
// equipo nativo-ID (10.0.x.y) con un procesador, la hora en UTC (salvo TZ), arrancado al cargar la página.
// Los procesos (init, la shell y sus trabajos de `&`) y el reloj de la sesión los lleva bash.js, y llegan aquí
// en u.proc (apiProcesos en bash.js): sleep adelanta el reloj en vez de esperar de verdad, y kill, wait,
// timeout… mandan y esperan a los trabajos con él.
import { texto, posixRe } from './utiles.js';
import { falla, ZONA } from './comun.js';
import { nombreGPU } from './tarjeta.js';

export const SISTEMA = {};

// ---------------------------------------------------------------- ayudas
// Opciones como getopt_long de GNU: cortas juntas (-abc), con valor (-n5, -n 5), largas con un prefijo que no
// sea ambiguo (--pres, --signal=KILL, --signal KILL), «--» acaba. spec: clave → true | 'valor' | 'opcional';
// largas: nombre → clave. permutar: las opciones pueden ir tras los operandos (lo normal en GNU); sin permutar
// acaban en el primer operando (timeout, nice, env…). st: el código de los errores de uso.
// Devuelve {o, op}; o._orden: las claves en el orden en que salieron; o._c: todos los valores de c.
function getopt(u, args, spec, largas = {}, { st = 1, permutar = true } = {}) {
  const o = { _orden: [] }, op = [];
  const mal = (m) => falla(`${m}\nTry '${u.n} --help' for more information.`, st);
  const poner = (c, v) => { o[c] = v; (o['_' + c] ??= []).push(v); o._orden.push(c); };
  let k = 0;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { k++; break; }
    if (a[0] !== '-' || a.length < 2) { if (!permutar) break; op.push(a); continue; }
    if (a.startsWith('--')) {
      const i = a.indexOf('=');
      const nom = i < 0 ? a.slice(2) : a.slice(2, i);
      const cand = Object.keys(largas).filter((x) => x.startsWith(nom));
      const larga = cand.includes(nom) ? nom : cand.length === 1 || (cand.length && cand.every((x) => largas[x] === largas[cand[0]])) ? cand[0] : null;
      if (larga === null) mal(cand.length > 1 ? `option '${a}' is ambiguous` : `unrecognized option '${a}'`);
      const c = largas[larga], tipo = spec[c];
      if (tipo === 'valor') {
        const v = i >= 0 ? a.slice(i + 1) : args[++k];
        if (v === undefined) mal(`option '--${larga}' requires an argument`);
        poner(c, v);
      } else if (tipo === 'opcional') poner(c, i >= 0 ? a.slice(i + 1) : null);
      else { if (i >= 0) mal(`option '--${larga}' doesn't allow an argument`); poner(c, true); }
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j], tipo = c.length === 1 ? spec[c] : undefined;
      if (tipo === undefined) mal(`invalid option -- '${c}'`);
      if (tipo === 'valor' || tipo === 'opcional') {
        let v = a.slice(j + 1);
        if (!v) { if (tipo === 'opcional') v = null; else { if (++k >= args.length) mal(`option requires an argument -- '${c}'`); v = args[k]; } }
        poner(c, v);
        break;
      }
      poner(c, true);
    }
  }
  for (; k < args.length; k++) op.push(args[k]);
  return { o, op };
}
// --help y --version: lo justo (true si era una de las dos)
function ayudaVersion(u, o, uso) {
  if (o.help) { u.out(`Usage: ${uso}\n`); u.st(0); return true; }
  if (o.version) { u.out(`${u.n} (GNU coreutils) 9.12\n`); u.st(0); return true; }
  return false;
}
const extra = (n, x) => falla(`extra operand '${x}'\nTry '${n} --help' for more information.`);
const p2 = (x) => String(x).padStart(2, '0');

// El equipo de la sesión
const USUARIOS = { user: { uid: 1000, gid: 1000, grupos: [[1000, 'user']], casa: '/home/user' },
  root: { uid: 0, gid: 0, grupos: [[0, 'root']], casa: '/root' }, nobody: { uid: 65534, gid: 65534, grupos: [[65534, 'nobody']], casa: '/' } };
const usuarioDe = (x) => USUARIOS[x] ? [x, USUARIOS[x]] : Object.entries(USUARIOS).find(([, v]) => /^\d+$/.test(x) && v.uid === Number(x)) ?? null;
const ip = (id) => `10.0.${((id + 2) >> 8) & 255}.${(id + 2) & 255}`;
const NUCLEO = { s: 'Linux', r: '6.12.0-kilotty', v: '#1 SMP PREEMPT_DYNAMIC WebGPU', m: 'x86_64', p: 'unknown', i: 'unknown', o: 'GNU/Linux' };

// ---------------------------------------------------------------- señales (las de Linux en x86-64)
const SEN = ['EXIT', 'HUP', 'INT', 'QUIT', 'ILL', 'TRAP', 'ABRT', 'BUS', 'FPE', 'KILL', 'USR1', 'SEGV', 'USR2', 'PIPE', 'ALRM', 'TERM',
  'STKFLT', 'CHLD', 'CONT', 'STOP', 'TSTP', 'TTIN', 'TTOU', 'URG', 'XCPU', 'XFSZ', 'VTALRM', 'PROF', 'WINCH', 'IO', 'PWR', 'SYS'];
export function nombreSenal(n) {
  if (n >= 0 && n <= 31) return SEN[n];
  if (n === 34) return 'RTMIN';
  if (n > 34 && n < 50) return `RTMIN+${n - 34}`;
  if (n >= 50 && n < 64) return `RTMAX-${64 - n}`;
  if (n === 64) return 'RTMAX';
  return null;
}
// Una señal por nombre (TERM, SIGTERM, term) o número; null si no existe
export function numSenal(t) {
  t = String(t);
  if (/^\d+$/.test(t)) { const n = Number(t); return nombreSenal(n) !== null ? n : null; }
  let x = t.toUpperCase();
  if (x.startsWith('SIG')) x = x.slice(3);
  const i = SEN.indexOf(x);
  if (i >= 0) return i;
  const otro = { IOT: 6, POLL: 29, CLD: 17 }[x];
  if (otro !== undefined) return otro;
  let m = /^RTMIN(?:\+(\d+))?$/.exec(x);
  if (m) { const n = 34 + Number(m[1] ?? 0); return n <= 64 ? n : null; }
  m = /^RTMAX(?:-(\d+))?$/.exec(x);
  if (m) { const n = 64 - Number(m[1] ?? 0); return n >= 34 ? n : null; }
  return null;
}
// Lo que hace una señal a un proceso que no la atiende
export function efectoSenal(n) {
  if (n === 0 || n === 17 || n === 23 || n === 28) return 'nada';
  if (n === 18) return 'seguir';
  if (n >= 19 && n <= 22) return 'parar';
  return 'matar';
}
const DESC = { 1: 'Hangup', 2: 'Interrupt', 3: 'Quit', 4: 'Illegal instruction', 5: 'Trace/breakpoint trap', 6: 'Aborted', 7: 'Bus error',
  8: 'Floating point exception', 9: 'Killed', 10: 'User defined signal 1', 11: 'Segmentation fault', 12: 'User defined signal 2', 13: 'Broken pipe',
  14: 'Alarm clock', 15: 'Terminated', 16: 'Stack fault', 24: 'CPU time limit exceeded', 25: 'File size limit exceeded', 26: 'Virtual timer expired',
  27: 'Profiling timer expired', 29: 'I/O possible', 30: 'Power failure', 31: 'Bad system call' };
export const descSenal = (n) => DESC[n] ?? `Real-time signal ${n - 34}`;
// kill -l: cinco por línea, como bash
function listaSenales() {
  const xs = [];
  for (let n = 1; n <= 64; n++) if (nombreSenal(n) && n !== 32 && n !== 33) xs.push(`${String(n).padStart(2)}) SIG${nombreSenal(n)}`);
  let o = '';
  xs.forEach((x, i) => { o += x + ((i + 1) % 5 === 0 ? '\n' : '\t'); });
  return xs.length % 5 ? o + '\n' : o;
}

// Una duración de sleep y timeout: un número de coma flotante de C (también 0x1p-3, inf) con s, m, h o d.
// En segundos, o null si no vale
export function duracion(t) {
  const m = /^\s*\+?((?:inf(?:inity)?|0x(?:[0-9a-f]+\.?[0-9a-f]*|\.[0-9a-f]+)(?:p[+-]?\d+)?|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?))(?=[smhd]?$)/i.exec(t);
  if (!m) return null;
  const x = m[1].toLowerCase();
  const suf = t.slice(m[0].length);
  if (!/^[smhd]?$/.test(suf)) return null;
  let v;
  if (x.startsWith('inf')) v = Infinity;
  else if (x.startsWith('0x')) {
    const h = /^0x([0-9a-f]*)\.?([0-9a-f]*)(?:p([+-]?\d+))?$/.exec(x);
    v = (parseInt(h[1] || '0', 16) + (h[2] ? parseInt(h[2], 16) / 16 ** h[2].length : 0)) * 2 ** Number(h[3] ?? 0);
  } else v = Number(x);
  return v * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[suf];
}

// ---------------------------------------------------------------- el tiempo: zonas, formato y fechas de GNU
const DIAS_C = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DIAS_L = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MESES_C = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MESES_L = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const bisiesto = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const diasMes = (y, m) => [31, bisiesto(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
// segundos «locales» desde 1970 de una fecha y hora (normaliza como mktime: el 31 de febrero es en marzo)
function segundosDe(Y, m, d, H = 0, M = 0, S = 0) {
  const D = new Date(0);
  D.setUTCFullYear(Y, m - 1, d);
  D.setUTCHours(H, M, S, 0);
  return D.getTime() / 1000;
}
// las partes de una hora «local» (segundos desde 1970, ya con el desfase de la zona)
function partes(t) {
  const D = new Date(t * 1000);
  const Y = D.getUTCFullYear();
  return { Y, m: D.getUTCMonth() + 1, d: D.getUTCDate(), H: D.getUTCHours(), M: D.getUTCMinutes(), S: D.getUTCSeconds(), w: D.getUTCDay(),
    j: Math.floor((t - segundosDe(Y, 1, 1)) / 86400) + 1 };
}
function semanaISO(p) {
  const jueves = p.j - ((p.w + 6) % 7) + 3;
  if (jueves < 1) { const G = p.Y - 1; return { G, V: Math.floor((jueves + (bisiesto(G) ? 366 : 365) - 1) / 7) + 1 }; }
  if (jueves > (bisiesto(p.Y) ? 366 : 365)) return { G: p.Y + 1, V: 1 };
  return { G: p.Y, V: Math.floor((jueves - 1) / 7) + 1 };
}

// Zonas horarias (TZ). zona.en(t) → {off: segundos al este, abbr} en el instante t (segundos desde 1970)
const UTC = { en: () => ({ off: 0, abbr: 'UTC' }) };
// abreviaturas de tzdata que Intl no da (da «GMT+1»): por zona, desfase → nombre
const CET = { 3600: 'CET', 7200: 'CEST' }, EET = { 7200: 'EET', 10800: 'EEST' };
const ABREV = { 'Europe/London': { 0: 'GMT', 3600: 'BST' }, 'Europe/Dublin': { 0: 'GMT', 3600: 'IST' }, 'Europe/Lisbon': { 0: 'WET', 3600: 'WEST' },
  'Atlantic/Canary': { 0: 'WET', 3600: 'WEST' }, 'Europe/Moscow': { 10800: 'MSK' }, 'Asia/Kolkata': { 19800: 'IST' }, 'Asia/Calcutta': { 19800: 'IST' },
  'Asia/Tokyo': { 32400: 'JST' }, 'Asia/Seoul': { 32400: 'KST' }, 'Asia/Shanghai': { 28800: 'CST' }, 'Asia/Hong_Kong': { 28800: 'HKT' },
  'Asia/Jerusalem': { 7200: 'IST', 10800: 'IDT' }, 'Africa/Johannesburg': { 7200: 'SAST' }, 'Australia/Sydney': { 36000: 'AEST', 39600: 'AEDT' },
  'Australia/Melbourne': { 36000: 'AEST', 39600: 'AEDT' }, 'Australia/Brisbane': { 36000: 'AEST' }, 'Australia/Perth': { 28800: 'AWST' },
  'Pacific/Auckland': { 43200: 'NZST', 46800: 'NZDT' } };
for (const c of ['Madrid', 'Paris', 'Berlin', 'Rome', 'Amsterdam', 'Brussels', 'Vienna', 'Zurich', 'Stockholm', 'Oslo', 'Copenhagen', 'Warsaw', 'Prague',
  'Budapest', 'Belgrade', 'Luxembourg', 'Monaco', 'Andorra', 'Malta', 'Bratislava', 'Ljubljana', 'Zagreb', 'Sarajevo', 'Skopje', 'Tirane', 'Gibraltar'])
  ABREV['Europe/' + c] = CET;
ABREV['Africa/Ceuta'] = CET;
for (const c of ['Athens', 'Helsinki', 'Kiev', 'Kyiv', 'Bucharest', 'Sofia', 'Riga', 'Tallinn', 'Vilnius', 'Chisinau']) ABREV['Europe/' + c] = EET;
const numerica = (off) => { const s = off < 0 ? '-' : '+', a = Math.abs(off); return s + p2(Math.floor(a / 3600)) + (a % 3600 ? p2(Math.floor(a % 3600 / 60)) : ''); };
function zonaDe(tz) {
  if (tz === undefined) { if (!ZONA.nombre) return UTC; tz = ZONA.nombre; }   // sin TZ: UTC o, en la terminal, la de este equipo
  const s = tz.startsWith(':') ? tz.slice(1) : tz;
  if (s === '' || /^(Etc\/)?(UTC|UCT|Universal|Zulu)$/.test(s)) return UTC;
  if (/^(Etc\/)?(GMT|Greenwich)([+-]?0)?$/.test(s)) return { en: () => ({ off: 0, abbr: 'GMT' }) };
  const p = zonaPosix(s);
  if (p) return p;
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: s, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric',
      minute: 'numeric', second: 'numeric', timeZoneName: 'short' });
    const tabla = ABREV[s];
    return { en(t) {
      const ps = {};
      for (const x of f.formatToParts(new Date(Math.floor(t) * 1000))) ps[x.type] = x.value;
      const off = Math.round(segundosDe(+ps.year, +ps.month, +ps.day, +ps.hour % 24, +ps.minute, +ps.second) - Math.floor(t));
      const n = ps.timeZoneName ?? '';
      return { off, abbr: tabla?.[off] ?? (/^(GMT|UTC)([+-]|$)/.test(n) ? (off === 0 ? 'GMT' : numerica(off)) : n) };
    } };
  } catch { /* no es una zona de Intl */ }
  return { en: () => ({ off: 0, abbr: s }) };   // como glibc: una zona que no existe es UTC con ese nombre
}
// TZ de POSIX: NOMBRE desfase [NOMBRE2 [desfase2] [,regla,regla]] (EST5EDT, UTC+3, <+03>-3…)
function zonaPosix(s) {
  const N = '(<[^>]+>|[A-Za-z]{3,})', D = '([+-]?\\d{1,2}(?::\\d{1,2}(?::\\d{1,2})?)?)';
  const m = new RegExp(`^${N}${D}(?:${N}${D}?(?:,([^,]+),([^,]+))?)?$`).exec(s);
  if (!m) return null;
  const nom = (x) => x.replace(/^<|>$/g, '');
  const seg = (x) => { const g = x[0] === '-' ? -1 : 1; const [h, mi = 0, se = 0] = x.replace(/^[+-]/, '').split(':').map(Number); return g * (h * 3600 + mi * 60 + se); };
  const std = -seg(m[2]);
  if (!m[3]) return { en: () => ({ off: std, abbr: nom(m[1]) }) };
  const dst = m[4] ? -seg(m[4]) : std + 3600;
  const r1 = regla(m[5] ?? 'M3.2.0'), r2 = regla(m[6] ?? 'M11.1.0');
  if (!r1 || !r2) return null;
  return { en(t) {
    const Y = partes(t + std).Y;
    const ini = r1(Y) - std, fin = r2(Y) - dst;
    const verano = ini < fin ? t >= ini && t < fin : t >= ini || t < fin;
    return verano ? { off: dst, abbr: nom(m[3]) } : { off: std, abbr: nom(m[1]) };
  } };
}
// una regla de cambio de hora de POSIX (Mm.s.d, Jn, n, con /hora): el año → segundos «locales» del cambio
function regla(r) {
  const [dia, hora = '2'] = r.split('/');
  const hs = hora.split(':').map(Number);
  const h = (hs[0] ?? 0) * 3600 + (hs[1] ?? 0) * 60 + (hs[2] ?? 0);
  let m;
  if ((m = /^M(\d+)\.(\d)\.(\d)$/.exec(dia))) {
    const [mes, sem, d] = [+m[1], +m[2], +m[3]];
    return (Y) => {
      const w1 = new Date(segundosDe(Y, mes, 1) * 1000).getUTCDay();
      let dd = 1 + ((d - w1 + 7) % 7) + 7 * (sem - 1);
      while (dd > diasMes(Y, mes)) dd -= 7;
      return segundosDe(Y, mes, dd) + h;
    };
  }
  if ((m = /^J(\d+)$/.exec(dia))) return (Y) => segundosDe(Y, 1, 1) + (+m[1] - 1 + (bisiesto(Y) && +m[1] >= 60 ? 1 : 0)) * 86400 + h;
  if ((m = /^(\d+)$/.exec(dia))) return (Y) => segundosDe(Y, 1, 1) + +m[1] * 86400 + h;
  return null;
}

// strftime de GNU (date +FORMATO): todas las conversiones de la localización C, con las banderas - _ 0 ^ #, el
// ancho, E y O (sin efecto en C), %N con ancho y %:z %::z %:::z
function formatoFecha(fmt, s, ns, z) {
  const p = partes(s + z.off);
  let o = '';
  for (let i = 0; i < fmt.length; i++) {
    if (fmt[i] !== '%') { o += fmt[i]; continue; }
    let j = i + 1, fl = '', an = '', dos = 0;
    while (j < fmt.length && '-_0^#'.includes(fmt[j])) fl += fmt[j++];
    while (j < fmt.length && fmt[j] >= '0' && fmt[j] <= '9') an += fmt[j++];
    while (fmt[j] === 'E' || fmt[j] === 'O') j++;
    while (fmt[j] === ':') { dos++; j++; }
    if (j >= fmt.length) { o += fmt.slice(i); break; }
    const r = conversion(fmt[j], dos, p, s, ns, z, an);
    if (r === null) { o += fmt.slice(i, j + 1); i = j; continue; }
    i = j;
    o += rellenar(r, fl, an);
  }
  return o;
}
function conversion(k, dos, p, s, ns, z, an) {
  const num = (n, w = 2, c = '0') => ({ n, w, c });
  const sub = (f) => ({ t: formatoFecha(f, s, ns, z) });
  if (dos && k !== 'z') return null;
  switch (k) {
    case 'a': return { t: DIAS_C[p.w], swap: 'u' };
    case 'A': return { t: DIAS_L[p.w], swap: 'u' };
    case 'b': case 'h': return { t: MESES_C[p.m - 1], swap: 'u' };
    case 'B': return { t: MESES_L[p.m - 1], swap: 'u' };
    case 'c': return sub('%a %b %e %H:%M:%S %Y');
    case 'C': return num(Math.floor(p.Y / 100));
    case 'd': return num(p.d);
    case 'D': case 'x': return sub('%m/%d/%y');
    case 'e': return num(p.d, 2, ' ');
    case 'F': return sub('%Y-%m-%d');
    case 'g': return num(((semanaISO(p).G % 100) + 100) % 100);
    case 'G': return num(semanaISO(p).G, 1);
    case 'H': return num(p.H);
    case 'I': return num(p.H % 12 || 12);
    case 'j': return num(p.j, 3);
    case 'k': return num(p.H, 2, ' ');
    case 'l': return num(p.H % 12 || 12, 2, ' ');
    case 'm': return num(p.m);
    case 'M': return num(p.M);
    case 'n': return { t: '\n' };
    case 't': return { t: '\t' };
    case 'N': { const d = an ? Number(an) : 9; const t = String(ns).padStart(9, '0'); return { t: d <= 9 ? t.slice(0, d) : t.padEnd(d, '0'), crudo: true }; }
    case 'p': return { t: p.H < 12 ? 'AM' : 'PM', swap: 'l' };
    case 'P': return { t: p.H < 12 ? 'am' : 'pm' };
    case 'q': return num(Math.floor((p.m - 1) / 3) + 1, 1);
    case 'r': return sub('%I:%M:%S %p');
    case 'R': return sub('%H:%M');
    case 's': return num(s, 1);
    case 'S': return num(p.S);
    case 'T': case 'X': return sub('%H:%M:%S');
    case 'u': return num(((p.w + 6) % 7) + 1, 1);
    case 'U': return num(Math.floor((p.j - 1 + 7 - p.w) / 7));
    case 'V': return num(semanaISO(p).V);
    case 'w': return num(p.w, 1);
    case 'W': return num(Math.floor((p.j - 1 + 7 - ((p.w + 6) % 7)) / 7));
    case 'y': return num(((p.Y % 100) + 100) % 100);
    case 'Y': return num(p.Y, 1);
    case 'z': {
      if (dos > 3) return null;
      const g = z.off < 0 ? '-' : '+', a = Math.abs(z.off), h = Math.floor(a / 3600), mi = Math.floor((a % 3600) / 60), se = a % 60;
      let t = g + p2(h);
      if (dos === 0) t += p2(mi);
      else if (dos === 1) t += ':' + p2(mi);
      else if (dos === 2) t += ':' + p2(mi) + ':' + p2(se);
      else t += (mi || se ? ':' + p2(mi) : '') + (se ? ':' + p2(se) : '');
      return { t, crudo: true };
    }
    case 'Z': return { t: z.abbr, swap: 'l' };
    case '%': return { t: '%', crudo: true };
  }
  return null;
}
function rellenar(r, fl, an) {
  if (r.crudo) return r.t;
  const pad = fl.includes('-') ? '' : fl.includes('_') ? ' ' : fl.includes('0') ? '0' : r.c ?? ' ';
  if (r.t !== undefined) {
    let t = r.t;
    if (fl.includes('^')) t = t.toUpperCase();
    else if (fl.includes('#')) t = r.swap === 'l' ? t.toLowerCase() : r.swap === 'u' ? t.toUpperCase() : t;
    return pad && an ? t.padStart(Number(an), pad) : t;
  }
  const neg = r.n < 0;
  const t = String(Math.abs(r.n));
  const w = an ? Number(an) : r.w;
  return pad ? (neg ? '-' + t.padStart(w - 1, pad) : t.padStart(w, pad)) : (neg ? '-' : '') + t;
}

// date -d: lo más común de las fechas de GNU (parse-datetime): @N, fechas ISO 8601, MM/DD/AAAA, con nombre de
// mes (21 Dec 2026, December 21, 2026), horas con am/pm y zona (Z, UTC, EST, +02:00), días de la semana
// (monday, next friday, last sunday), «N unidades» con ago, next/last/this, yesterday/today/tomorrow/now.
// ahora: {s, ns}; zona: la de TZ. Devuelve {s, ns} o null si no la entiende
const MESES_N = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DIAS_N = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const mesDe = (w) => (w === 'sept' ? 9 : MESES_N.findIndex((x) => w === x || (w.length === 3 && x.startsWith(w))) + 1);
const diaDe = (w) => ({ tues: 2, wednes: 3, thur: 4, thurs: 4 })[w] ?? DIAS_N.findIndex((x) => w === x || (w.length === 3 && x.startsWith(w)));
const ORDINALES = { last: -1, this: 0, next: 1, first: 1, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12 };
const UNIDADES = { year: ['Y', 1], month: ['m', 1], fortnight: ['d', 14], week: ['d', 7], day: ['d', 1], hour: ['S', 3600], minute: ['S', 60], min: ['S', 60],
  second: ['S', 1], sec: ['S', 1] };
const unidadDe = (w) => UNIDADES[w] ?? (w.endsWith('s') ? UNIDADES[w.slice(0, -1)] : undefined) ?? null;
const ZONAS = { utc: 0, ut: 0, gmt: 0, z: 0, wet: 0, west: 1, bst: 1, cet: 1, met: 1, mewt: 1, cest: 2, mest: 2, mesz: 2, eet: 2, eest: 3, msk: 3, ist: 5.5,
  jst: 9, kst: 9, hkt: 8, sgt: 8, awst: 8, acst: 9.5, aest: 10, aedt: 11, nzst: 12, nzdt: 13, est: -5, edt: -4, cst: -6, cdt: -5, mst: -7, mdt: -6,
  pst: -8, pdt: -7, akst: -9, akdt: -8, hst: -10, ast: -4, adt: -3, nst: -3.5, ndt: -2.5, brt: -3, art: -3, sast: 2, wat: 1, cat: 2, eat: 3 };
function fichas(t) {
  const f = [];
  let i = 0;
  while (i < t.length) {
    const r = t.slice(i);
    let m;
    if ((m = /^[\s,]+/.exec(r))) { i += m[0].length; continue; }
    if ((m = /^(\d{4,})-(\d{1,2})-(\d{1,2})(?:t(?=\d))?/.exec(r))) f.push({ t: 'iso', Y: +m[1], m: +m[2], d: +m[3] });
    else if ((m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:[.,](\d+))?)?/.exec(r))) f.push({ t: 'hora', H: +m[1], M: +m[2], S: +(m[3] ?? 0), ns: m[4] ? Number((m[4] + '00000000').slice(0, 9)) : 0 });
    else if ((m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d+))?/.exec(r))) f.push({ t: 'barra', m: +m[1], d: +m[2], Y: m[3] });
    else if ((m = /^([+-])\s*(\d+)(?::(\d\d))?/.exec(r))) f.push({ t: 'snum', v: (m[1] === '-' ? -1 : 1) * Number(m[2]), g: m[1] === '-' ? -1 : 1, dig: m[2], min: m[3] });
    else if ((m = /^\d+/.exec(r))) f.push({ t: 'num', v: Number(m[0]), dig: m[0] });
    else if ((m = /^([a-z]+)\.?/.exec(r))) f.push({ t: 'pal', w: m[1] });
    else return null;
    i += m[0].length;
  }
  return f;
}
// +hh, +hhmm, +hh:mm → segundos al este (como time_zone_hhmm de GNU: +130 es 1:30; hasta ±24 horas)
function desfaseNum(x) {
  const v = Number(x.dig);
  const min = x.min !== undefined ? v * 60 + Number(x.min) : x.dig.length <= 2 ? v * 60 : Math.floor(v / 100) * 60 + (v % 100);
  return min <= 24 * 60 ? x.g * min * 60 : null;
}
function leerFecha(txt, ahora, zona) {
  const ep = /^\s*@([+-]?)(\d+)(?:[.,](\d+))?\s*$/.exec(txt);
  if (ep) {
    let s = Number(ep[2]), ns = ep[3] ? Number((ep[3] + '00000000').slice(0, 9)) : 0;
    if (ep[1] === '-') { s = -s; if (ns) { s--; ns = 1e9 - ns; } }
    return { s, ns };
  }
  const f = fichas(txt.toLowerCase().replace(/\b([ap])\.m\b\.?/g, '$1m'));
  if (!f) return null;
  let fecha = null, hora = null, zon = null, dia = null, ultimo = null;
  const rel = { Y: 0, m: 0, d: 0, S: 0 };
  const relativo = (v, [c, mult]) => { rel[c] += v * mult; ultimo = [c, v * mult]; };
  const ago = () => { if (!ultimo) return false; rel[ultimo[0]] -= 2 * ultimo[1]; ultimo = null; return true; };
  const esUnidad = (x) => x?.t === 'pal' && unidadDe(x.w);
  const meridiano = (h, w) => { if (h.H < 1 || h.H > 12) return false; h.H = (h.H % 12) + (w === 'pm' ? 12 : 0); return true; };
  const hhmm = (x) => (x.dig.length <= 2 ? { H: x.v, M: 0, S: 0, ns: 0 } : { H: Math.floor(x.v / 100), M: x.v % 100, S: 0, ns: 0 });
  for (let k = 0; k < f.length; k++) {
    const x = f[k], y = f[k + 1];
    if (x.t === 'iso' || x.t === 'barra') {
      if (fecha) return null;
      fecha = { Y: x.t === 'iso' ? x.Y : x.Y === undefined ? null : x.Y.length <= 2 ? (+x.Y < 69 ? 2000 : 1900) + +x.Y : +x.Y, m: x.m, d: x.d };
      continue;
    }
    if (x.t === 'hora') {
      if (hora) return null;
      hora = { H: x.H, M: x.M, S: x.S, ns: x.ns };
      if (y?.t === 'pal' && (y.w === 'am' || y.w === 'pm')) { if (!meridiano(hora, y.w)) return null; k++; }
      // tras la hora (sin am/pm), un número con signo es la zona, como en GNU: «10:00 +1 hour» es +01 y «hour»
      else if (f[k + 1]?.t === 'snum') { zon = desfaseNum(f[k + 1]); if (zon === null) return null; k++; }
      continue;
    }
    if (x.t === 'num' || x.t === 'snum') {
      if (esUnidad(y)) {
        relativo(x.v, unidadDe(y.w));
        k++;
        if (f[k + 1]?.t === 'pal' && f[k + 1].w === 'ago') { ago(); k++; }
        continue;
      }
      if (x.t === 'snum') { zon = desfaseNum(x); if (zon === null) return null; continue; }
      if (y?.t === 'pal' && (y.w === 'am' || y.w === 'pm')) {
        if (hora || x.dig.length > 2) return null;
        hora = { H: x.v, M: 0, S: 0, ns: 0 };
        if (!meridiano(hora, y.w)) return null;
        k++;
        continue;
      }
      if (y?.t === 'pal' && mesDe(y.w) && x.dig.length <= 2) {
        if (fecha) return null;
        fecha = { Y: null, m: mesDe(y.w), d: x.v };
        k++;
        if (f[k + 1]?.t === 'num' && f[k + 1].dig.length >= 3) { fecha.Y = f[k + 1].v; k++; }
        continue;
      }
      if (y?.t === 'pal' && diaDe(y.w) >= 0) { if (dia) return null; dia = { n: diaDe(y.w), ord: x.v }; k++; continue; }
      const L = x.dig.length;
      if (fecha && fecha.Y === null && (hora || L >= 3)) { fecha.Y = x.v; continue; }
      if (fecha && !hora && L <= 4) { hora = hhmm(x); continue; }
      if (!fecha && L > 4) { fecha = { Y: Number(x.dig.slice(0, -4)), m: Number(x.dig.slice(-4, -2)), d: Number(x.dig.slice(-2)) }; continue; }
      if (!hora && L <= 4) { hora = hhmm(x); continue; }
      return null;
    }
    // palabras
    const w = x.w;
    const mes = mesDe(w);
    if (mes) {
      if (fecha) return null;
      fecha = { Y: null, m: mes, d: 1 };
      if (y?.t === 'num' && y.dig.length <= 2) {
        fecha.d = y.v;
        k++;
        if (f[k + 1]?.t === 'num' && f[k + 1].dig.length >= 3 && f[k + 2]?.t !== 'pal') { fecha.Y = f[k + 1].v; k++; }
        else if (f[k + 1]?.t === 'num' && f[k + 1].dig.length >= 3 && !esUnidad(f[k + 2])) { fecha.Y = f[k + 1].v; k++; }
      } else return null;
      continue;
    }
    const d = diaDe(w);
    if (d >= 0) { if (dia) return null; dia = { n: d, ord: 0 }; continue; }
    if (w in ORDINALES) {
      const v = ORDINALES[w];
      if (esUnidad(y)) { relativo(v, unidadDe(y.w)); k++; if (f[k + 1]?.t === 'pal' && f[k + 1].w === 'ago') { ago(); k++; } continue; }
      if (y?.t === 'pal' && diaDe(y.w) >= 0) { if (dia) return null; dia = { n: diaDe(y.w), ord: v }; k++; continue; }
      return null;
    }
    const un = unidadDe(w);
    if (un) { relativo(1, un); if (y?.t === 'pal' && y.w === 'ago') { ago(); k++; } continue; }
    if (w === 'ago') { if (!ago()) return null; continue; }
    if (w === 'now' || w === 'today') continue;
    if (w === 'yesterday') { rel.d -= 1; continue; }
    if (w === 'tomorrow') { rel.d += 1; continue; }
    if (w in ZONAS) {
      zon = ZONAS[w] * 3600;
      if (y?.t === 'snum' && !esUnidad(f[k + 2])) { const o = desfaseNum(y); if (o === null) return null; zon += o; k++; }
      if (f[k + 1]?.t === 'pal' && f[k + 1].w === 'dst') { zon += 3600; k++; }
      continue;
    }
    return null;
  }
  if (fecha && (fecha.m < 1 || fecha.m > 12 || fecha.d < 1 || fecha.d > diasMes(fecha.Y ?? 2000, fecha.m))) return null;
  if (hora && (hora.H > 24 || hora.M > 59 || hora.S > 60 || (hora.H === 24 && (hora.M || hora.S)))) return null;
  const p = partes(ahora.s + (zon ?? zona.en(ahora.s).off));
  let Y = fecha?.Y ?? p.Y, mo = fecha?.m ?? p.m, d = fecha?.d ?? p.d;
  let H = p.H, M = p.M, S = p.S, ns = ahora.ns;
  if (hora) ({ H, M, S, ns } = hora);
  else if (fecha || dia) H = M = S = ns = 0;
  if (dia && !fecha) {
    const w = new Date(segundosDe(Y, mo, d) * 1000).getUTCDay();
    d += ((dia.n - w + 7) % 7) + 7 * (dia.ord - (dia.ord > 0 && w !== dia.n ? 1 : 0));
  }
  const local = segundosDe(Y + rel.Y, mo + rel.m, d + rel.d, H, M, S);
  let s;
  if (zon !== null) s = local - zon;
  else { const o1 = zona.en(local).off; s = local - o1; const o2 = zona.en(s).off; if (o2 !== o1) s = local - o2; }
  return { s: s + rel.S, ns };
}

const ISO = { date: '%Y-%m-%d', hours: '%Y-%m-%dT%H%:z', minutes: '%Y-%m-%dT%H:%M%:z', seconds: '%Y-%m-%dT%H:%M:%S%:z', ns: '%Y-%m-%dT%H:%M:%S,%N%:z' };
const RFC3339 = { date: '%Y-%m-%d', seconds: '%Y-%m-%d %H:%M:%S%:z', ns: '%Y-%m-%d %H:%M:%S.%N%:z' };
// un argumento de una lista (como argmatch de GNU: vale un prefijo sin ambigüedad)
function argmatch(u, v, lista, opcion) {
  const c = lista.filter((x) => x.startsWith(v));
  if (c.includes(v)) return v;
  if (c.length === 1) return c[0];
  falla(`${c.length ? 'ambiguous' : 'invalid'} argument '${v}' for '${opcion}'\nValid arguments are:\n${lista.map((x) => `  - '${x}'`).join('\n')}\nTry '${u.n} --help' for more information.`);
}

SISTEMA.date = function* (u, args) {
  const P = u.proc;
  const { o, op } = getopt(u, args, { d: 'valor', f: 'valor', I: 'opcional', r: 'valor', R: true, s: 'valor', u: true, rfc3339: 'valor', debug: true,
    resolution: true, help: true, version: true },
  { date: 'd', file: 'f', 'iso-8601': 'I', reference: 'r', 'rfc-email': 'R', 'rfc-822': 'R', 'rfc-2822': 'R', 'rfc-3339': 'rfc3339', set: 's', utc: 'u',
    universal: 'u', uct: 'u', debug: 'debug', resolution: 'resolution', help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'date [OPTION]... [+FORMAT]')) return;
  // el formato: el último de -I, -R, --rfc-3339; +FORMATO no puede ir con ellos
  let fmt = null;
  for (const c of o._orden) {
    if (c === 'R') fmt = '%a, %d %b %Y %H:%M:%S %z';
    else if (c === 'I') { const v = o._I.shift(); fmt = ISO[v === null || v === undefined ? 'date' : argmatch(u, v, ['hours', 'minutes', 'date', 'seconds', 'ns'], '--iso-8601')]; }
    else if (c === 'rfc3339') fmt = RFC3339[argmatch(u, o._rfc3339.shift(), ['date', 'seconds', 'ns'], '--rfc-3339')];
  }
  if (o.resolution) { u.out('0.000000001\n'); return u.st(0); }
  let fijar = o.s ?? null;
  if (op.length) {
    if (op[0].startsWith('+')) {
      if (op.length > 1) extra('date', op[1]);
      if (fmt !== null) falla('multiple output formats specified');
      fmt = op[0].slice(1);
    } else if (o.d !== undefined || o.f !== undefined || o.r !== undefined || o.s !== undefined) {
      falla(`the argument '${op[0]}' lacks a leading '+';\nwhen using an option to specify date(s), any non-option\nargument must be a format string beginning with '+'\nTry 'date --help' for more information.`);
    } else {
      if (op.length > 2 || (op.length === 2 && !op[1].startsWith('+'))) extra('date', op[op.length > 2 ? 2 : 1]);
      if (op.length === 2) fmt = op[1].slice(1);
      // MMDDhhmm[[CC]YY][.ss]: poner el reloj
      const m = /^(\d\d)(\d\d)(\d\d)(\d\d)((?:\d\d)?\d\d)?(?:\.(\d\d))?$/.exec(op[0]);
      if (!m) falla(`invalid date '${op[0]}'`);
      fijar = m[5] ? `${m[5].length === 2 ? (+m[5] < 69 ? 2000 : 1900) + +m[5] : m[5]}-${m[1]}-${m[2]} ${m[3]}:${m[4]}:${m[6] ?? '00'}`
        : `${m[1]}/${m[2]} ${m[3]}:${m[4]}:${m[6] ?? '00'}`;
    }
  }
  fmt ??= '%a %b %e %H:%M:%S %Z %Y';
  const zona = o.u ? UTC : zonaDe(P.entorno().find(([k]) => k === 'TZ')?.[1]);
  const ms = P.reloj();
  const ahora = { s: Math.floor(ms / 1000), ns: Math.round((ms % 1000) * 1e6) };
  const escribir = (t) => u.out(formatoFecha(fmt, t.s, t.ns, zona.en(t.s)) + '\n');
  if (fijar !== null) {
    const t = leerFecha(fijar, ahora, zona);
    if (!t) falla(`invalid date '${fijar}'`);
    u.err('date: cannot set date: Operation not permitted\n');   // la sesión no es root
    escribir(t);
    return u.st(1);
  }
  if (o.f !== undefined) {
    const t = yield* texto(u, o.f);
    if (t === null) return u.st(1);
    let st = 0;
    for (const l of t === '' ? [] : t.split('\n').slice(0, t.endsWith('\n') ? -1 : undefined)) {
      const x = leerFecha(l, ahora, zona);
      if (!x) { u.err(`date: invalid date '${l}'\n`); st = 1; continue; }
      escribir(x);
    }
    return u.st(st);
  }
  let t = ahora;
  if (o.r !== undefined) {
    const nd = u.fs.get(u.ruta(o.r));
    if (!nd) falla(`${o.r}: No such file or directory`);
    const m = nd.mtime ?? P.arranque();
    t = { s: Math.floor(m / 1000), ns: Math.round((m % 1000) * 1e6) };
  }
  if (o.d !== undefined) {
    const x = leerFecha(o.d, t, zona);
    if (!x) falla(`invalid date '${o.d}'`);
    t = x;
  }
  escribir(t);
  u.st(0);
};

// ---------------------------------------------------------------- el equipo y el usuario
// Los ficheros que mucha gente mira para saber dónde está. Cada sesión los tiene desde que una línea los nombra
// (Nativo.ponerSistema, shell.js): así no ocupan nada si nadie los pide
const NOMBRE = 'Kilotty';
const deTarjeta = (m) => (m.nombre ??= nombreGPU(m.info));
export function ficherosSistema(s) {
  return [
    ['/etc/os-release', `PRETTY_NAME="${NOMBRE}"\nNAME="${NOMBRE}"\nID=kilotty\nVERSION_ID="${NUCLEO.r.split('-')[0]}"\n`],
    ['/etc/hostname', `kilotty-${s.id}\n`],
    ['/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nuser:x:1000:1000::/home/user:/bin/bash\n'],
    ['/proc/version', `Linux version ${NUCLEO.r} ${NUCLEO.v}\n`],
    ['/proc/cpuinfo', `processor\t: 0\nmodel name\t: ${deTarjeta(s.m)}\ncpu cores\t: 1\nflags\t\t: webgpu\n`],
  ];
}

// La tarjeta de presentación, con el gato. Con la salida en la terminal, en colores
const GATO = ['    /\\________/\\', '   (  o      o  )', '   (  =  ww  =  )', '  /  >_  >_  >_  \\', ' |   >_  >_  >_   |', ' |   >_  >_  >_   |', '  \\______________/', '     U        U'];
const fmtMem = (b) => (b >= 1000 * 2 ** 20 ? `${(b / 2 ** 30).toFixed(1)} GB` : `${Math.round(b / 2 ** 20)} MB`);
SISTEMA.neofetch = function* (u, args) {
  const { o, op } = getopt(u, args, { help: true, version: true }, { help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'neofetch')) return;
  if (op.length) extra('neofetch', op[0]);
  const c = (k, t) => (u.tty ? `\x1b[${k}m${t}\x1b[00m` : t), m = u.ses.m, seg = Math.max(0, (u.proc.reloj() - u.proc.arranque()) / 1000);
  const quien = `user@kilotty-${u.proc.id}`, n = m.nses ?? 1;
  const datos = [c('01;32', quien), '-'.repeat(quien.length),
    ...[['OS', NOMBRE], ['Kernel', NUCLEO.r], ['Uptime', `${Math.floor(seg / 60)} min`], ['Shell', 'bash'], ['GPU', deTarjeta(m)],
      ['Shells', n === 1 ? '1' : `${n} on this GPU`], ['Files', `${fmtMem(m.monton.ocupado)} / ${fmtMem(m.monton.total)}`]].map(([k, v]) => `${c('01;34', k)}: ${v}`)];
  let t = '';
  for (let i = 0; i < Math.max(GATO.length, datos.length); i++) t += (`${(GATO[i] ?? '').padEnd(23).replace(/>_/g, () => c('32', '>_'))}${datos[i] ?? ''}`).trimEnd() + '\n';
  u.out(t);
  u.st(0);
};

SISTEMA.uname = function* (u, args) {
  const { o, op } = getopt(u, args, { a: true, s: true, n: true, r: true, v: true, m: true, p: true, i: true, o: true, help: true, version: true },
    { all: 'a', 'kernel-name': 's', sysname: 's', nodename: 'n', 'kernel-release': 'r', release: 'r', 'kernel-version': 'v', machine: 'm',
      processor: 'p', 'hardware-platform': 'i', 'operating-system': 'o', help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'uname [OPTION]...')) return;
  if (op.length) extra('uname', op[0]);
  const v = { ...NUCLEO, n: `kilotty-${u.proc.id}` };
  const algo = 'snrvmpio'.split('').some((c) => o[c]);
  const sal = [];
  for (const c of 'snrvmpio') {
    if (o[c] || (o.a && !((c === 'p' || c === 'i') && v[c] === 'unknown')) || (!algo && !o.a && c === 's')) sal.push(v[c]);
  }
  u.out(sal.join(' ') + '\n');
  u.st(0);
};

SISTEMA.hostname = function* (u, args) {
  const { o, op } = getopt(u, args, { s: true, f: true, d: true, i: true, I: true, a: true, A: true, y: true, b: true, F: 'valor', h: true, V: true },
    { short: 's', fqdn: 'f', long: 'f', domain: 'd', 'ip-address': 'i', 'all-ip-addresses': 'I', alias: 'a', 'all-fqdns': 'A', yp: 'y', nis: 'y',
      boot: 'b', file: 'F', help: 'h', version: 'V' });
  if (o.h) { u.out('Usage: hostname [-b] {hostname|-F file}         set host name (from file)\n'); return u.st(0); }
  if (o.V) { u.out('hostname 3.25\n'); return u.st(0); }
  const nom = `kilotty-${u.proc.id}`;
  if (op.length || o.F !== undefined) falla('you must be root to change the host name');
  if (o.y) falla('Local domain name not set');
  if (o.d || o.a) { u.out('\n'); return u.st(0); }
  if (o.i) { u.out(ip(u.proc.id) + '\n'); return u.st(0); }
  if (o.I) { u.out(ip(u.proc.id) + ' \n'); return u.st(0); }
  u.out(nom + '\n');
  u.st(0);
};

SISTEMA.whoami = function* (u, args) {
  const { o, op } = getopt(u, args, { help: true, version: true }, { help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'whoami [OPTION]...')) return;
  if (op.length) extra('whoami', op[0]);
  u.out('user\n');
  u.st(0);
};

SISTEMA.logname = function* (u, args) {
  const { o, op } = getopt(u, args, { help: true, version: true }, { help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'logname [OPTION]')) return;
  if (op.length) extra('logname', op[0]);
  u.out('user\n');
  u.st(0);
};

SISTEMA.id = function* (u, args) {
  const { o, op } = getopt(u, args, { a: true, Z: true, g: true, G: true, n: true, r: true, u: true, z: true, help: true, version: true },
    { context: 'Z', group: 'g', groups: 'G', name: 'n', real: 'r', user: 'u', zero: 'z', help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'id [OPTION]... [USER]...')) return;
  if (o.Z) falla('--context (-Z) works only on an SELinux-enabled kernel');
  const solo = ['u', 'g', 'G'].filter((c) => o[c]);
  if (solo.length > 1) falla('cannot print "only" of more than one choice');
  if (!solo.length && (o.n || o.r)) falla('printing only names or real IDs requires -u, -g, or -G');
  if (!solo.length && o.z) falla('option --zero not permitted in default format');
  const quienes = op.length ? op : ['user'];
  const fin = o.z ? '\0' : '\n';
  let st = 0;
  for (const q of quienes) {
    const e = usuarioDe(q);
    if (!e) { u.err(`id: '${q}': no such user\n`); st = 1; continue; }
    const [nom, x] = e;
    const gnom = x.grupos[0][1];
    if (o.u) u.out((o.n ? nom : x.uid) + fin);
    else if (o.g) u.out((o.n ? gnom : x.gid) + fin);
    else if (o.G) u.out(x.grupos.map(([g, n]) => (o.n ? n : g)).join(o.z ? '\0' : ' ') + (o.z ? '\0' : '\n'));
    else u.out(`uid=${x.uid}(${nom}) gid=${x.gid}(${gnom}) groups=${x.grupos.map(([g, n]) => `${g}(${n})`).join(',')}\n`);
  }
  u.st(st);
};

SISTEMA.groups = function* (u, args) {
  const { o, op } = getopt(u, args, { help: true, version: true }, { help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'groups [OPTION]... [USERNAME]...')) return;
  if (!op.length) { u.out(USUARIOS.user.grupos.map(([, n]) => n).join(' ') + '\n'); return u.st(0); }
  let st = 0;
  for (const q of op) {
    const e = USUARIOS[q] ? [q, USUARIOS[q]] : null;
    if (!e) { u.err(`groups: '${q}': no such user\n`); st = 1; continue; }
    u.out(`${q} : ${e[1].grupos.map(([, n]) => n).join(' ')}\n`);
  }
  u.st(st);
};

// la sesión tiene un procesador (cada sesión es un hilo de la GPU); OMP_NUM_THREADS manda, como en GNU
SISTEMA.nproc = function* (u, args) {
  const { o, op } = getopt(u, args, { all: true, ignore: 'valor', help: true, version: true }, { all: 'all', ignore: 'ignore', help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'nproc [OPTION]...')) return;
  if (op.length) extra('nproc', op[0]);
  let ign = 0;
  if (o.ignore !== undefined) { if (!/^\s*\+?\d+$/.test(o.ignore)) falla(`invalid number: '${o.ignore}'`); ign = Number(o.ignore); }
  let n = 1;
  if (!o.all) {
    const ent = new Map(u.proc.entorno());
    const omp = /^\s*(\d+)/.exec(ent.get('OMP_NUM_THREADS') ?? '');
    if (omp && +omp[1] > 0) n = +omp[1];
    const lim = /^\s*(\d+)\s*$/.exec(ent.get('OMP_THREAD_LIMIT') ?? '');
    if (lim && +lim[1] > 0) n = Math.min(n, +lim[1]);
  }
  u.out(Math.max(1, n - ign) + '\n');
  u.st(0);
};

SISTEMA.tty = function* (u, args) {
  const { o, op } = getopt(u, args, { s: true, help: true, version: true }, { silent: 's', quiet: 's', help: 'help', version: 'version' }, { st: 2 });
  if (ayudaVersion(u, o, 'tty [OPTION]...')) return;
  if (op.length) falla(`extra operand '${op[0]}'\nTry 'tty --help' for more information.`, 2);
  const si = u.proc.tty.entrada;
  if (!o.s) u.out(si ? '/dev/pts/0\n' : 'not a tty\n');
  u.st(si ? 0 : 1);
};

// hostid: el de glibc, sacado de la dirección del equipo (10.0.x.y)
SISTEMA.hostid = function* (u, args) {
  const { o, op } = getopt(u, args, { help: true, version: true }, { help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'hostid [OPTION]')) return;
  if (op.length) extra('hostid', op[0]);
  const [a, b, c, d] = ip(u.proc.id).split('.').map(Number);
  u.out([b, a, d, c].map((x) => x.toString(16).padStart(2, '0')).join('') + '\n');
  u.st(0);
};

// cuánto lleva encendido el equipo de la sesión (desde que se cargó la página, en el reloj de la sesión)
const USO_UPTIME = '\nUsage:\n uptime [options]\n\nOptions:\n -c, --container show container uptime\n -p, --pretty   show uptime in pretty format\n' +
  ' -r, --raw      show uptime values in raw format\n -s, --since    system up since\n\n -h, --help     display this help and exit\n' +
  ' -V, --version  output version information and exit\n\nFor more details see uptime(1).\n';
SISTEMA.uptime = function* (u, args) {
  // como procps: -s escribe en cuanto aparece; si no, -r gana a -p
  let o, op;
  try { ({ o, op } = getopt(u, args, { c: true, p: true, r: true, s: true, h: true, V: true }, { container: 'c', pretty: 'p', raw: 'r', since: 's', help: 'h', version: 'V' })); }
  catch (e) { u.err(`uptime: ${String(e.message).split('\n')[0]}\n${USO_UPTIME}`); return u.st(1); }
  if (o.h) { u.out(USO_UPTIME); return u.st(0); }
  if (o.V) { u.out('uptime from procps-ng 4.0.8\n'); return u.st(0); }
  if (op.length) { u.err(USO_UPTIME); return u.st(1); }
  const P = u.proc, ahora = P.reloj(), arr = P.arranque();
  const zona = zonaDe(P.entorno().find(([k]) => k === 'TZ')?.[1]);
  const t = Math.floor(arr / 1000);
  if (o.s) { u.out(formatoFecha('%Y-%m-%d %H:%M:%S', t, 0, zona.en(t)) + '\n'); return u.st(0); }
  const seg = Math.max(0, (ahora - arr) / 1000), e = Math.floor(seg);
  if (o.r) { u.out(`${Math.floor(ahora / 1000)} ${seg.toFixed(6)} 1 0.00 0.00 0.00\n`); return u.st(0); }
  const dias = Math.floor(e / 86400), h = Math.floor((e % 86400) / 3600), m = Math.floor((e % 3600) / 60);
  if (o.p) {
    const cuenta = [[Math.floor(e / 315360000), 'decade'], [Math.floor(e / 31536000) % 10, 'year'], [Math.floor(e / 604800) % 52, 'week'], [dias % 7, 'day'], [h, 'hour']];
    const partes = cuenta.filter(([n]) => n).map(([n, x]) => `${n} ${x}${n > 1 ? 's' : ''}`);
    partes.push(`${m} minute${m > 1 ? 's' : ''}`);
    u.out('up ' + partes.join(', ') + '\n');
    return u.st(0);
  }
  const s = Math.floor(ahora / 1000);
  let up = dias ? `${dias} day${dias === 1 ? '' : 's'}, ` : '';
  up += h ? `${String(h).padStart(2)}:${p2(m)}` : `${m} min`;
  u.out(` ${formatoFecha('%H:%M:%S', s, 0, zona.en(s))} up ${up},  1 user,  load average: 0.00, 0.00, 0.00\n`);
  u.st(0);
};

// quién está conectado: el usuario en la terminal de la sesión (pts/0), desde que arrancó el equipo
SISTEMA.users = function* (u, args) {
  const { o, op } = getopt(u, args, { help: true, version: true }, { help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'users [OPTION]... [FILE]')) return;
  if (op.length > 1) extra('users', op[1]);
  u.out('user\n');
  u.st(0);
};

SISTEMA.who = function* (u, args) {
  const { o, op } = getopt(u, args, { a: true, b: true, d: true, H: true, l: true, m: true, p: true, q: true, r: true, s: true, t: true, T: true, w: true, u: true,
    help: true, version: true, lookup: true, ips: true },
  { all: 'a', boot: 'b', dead: 'd', heading: 'H', login: 'l', process: 'p', count: 'q', runlevel: 'r', short: 's', time: 't', mesg: 'T', message: 'T',
    writable: 'T', users: 'u', lookup: 'lookup', ips: 'ips', help: 'help', version: 'version' });
  if (ayudaVersion(u, o, 'who [OPTION]... [ FILE | ARG1 ARG2 ]')) return;
  const P = u.proc;
  const zona = zonaDe(P.entorno().find(([k]) => k === 'TZ')?.[1]);
  const t0 = Math.floor(P.arranque() / 1000);
  const cuando = formatoFecha('%b %e %H:%M', t0, 0, zona.en(t0));
  const soloYo = o.m || op.length === 2;
  if (op.length > 2) extra('who', op[2]);
  if (o.q) { u.out('user\n# users=1\n'); return u.st(0); }
  const todo = o.a;
  const mesg = o.T || o.w || todo;
  const usuarios = o.u || todo;
  const linea = (nombre, estado, lin, tiempo, inactivo, pid, coment) => {
    let l = nombre.padEnd(8) + (mesg ? ' ' + estado : '') + ' ' + lin.padEnd(12) + ' ' + tiempo.padEnd(12);
    if (usuarios) l += ' ' + inactivo.padEnd(6) + ' ' + pid.padStart(10);
    l += ' ' + coment;
    return l.replace(/ +$/, '') + '\n';
  };
  if (o.H) u.out(linea('NAME', ' ', 'LINE', 'TIME', 'IDLE', 'PID', 'COMMENT'));
  if (o.b || todo) u.out(linea('', ' ', 'system boot', cuando, '', '', ''));
  const normal = !(o.b || o.d || o.l || o.p || o.r || o.t) || todo || o.u || o.T || o.w || o.s || o.H;
  if (normal && (!soloYo || P.tty.entrada)) u.out(linea('user', '+', 'pts/0', cuando, '.', String(P.shell), ''));
  u.st(0);
};

// w: la cabecera de uptime y la única sesión de este equipo
SISTEMA.w = function* (u, args) {
  const { o, op } = getopt(u, args, { h: true, s: true, f: true, i: true, o: true, u: true, p: true, help: true, V: true },
    { 'no-header': 'h', short: 's', from: 'f', 'ip-addr': 'i', 'old-style': 'o', 'no-current': 'u', pids: 'p', help: 'help', version: 'V' });
  if (o.help) { u.out('Usage: w [OPTION]... [USER]\n'); return u.st(0); }
  if (o.V) { u.out('w from procps-ng 4.0.8\n'); return u.st(0); }
  const P = u.proc, zona = zonaDe(P.entorno().find(([k]) => k === 'TZ')?.[1]), t0 = Math.floor(P.arranque() / 1000);
  if (!o.h) { yield* SISTEMA.uptime(u, []); u.out(o.s ? 'USER     TTY      FROM              IDLE  WHAT\n' : 'USER     TTY      FROM             LOGIN@   IDLE   JCPU   PCPU  WHAT\n'); }
  if (!op.length || op[0] === 'user') u.out(`${'user'.padEnd(8)} pts/0    -                ${o.s ? '' : formatoFecha('%H:%M', t0, 0, zona.en(t0)) + '    '}0.00s  ${o.s ? '' : '0.00s  0.00s  '}w\n`);
  u.st(0);
};

// cal: el calendario, como el de util-linux (el juliano hasta el 2 de septiembre de 1752, y el día 14 detrás)
const MESES_CAL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const centro = (t, n) => { const a = Math.ceil((n - t.length) / 2); return ' '.repeat(Math.max(0, a)) + t + ' '.repeat(Math.max(0, n - a - t.length)); };
function mesCal(y, m, lunes, hoy, conAno) {
  const jul = y < 1752 || (y === 1752 && m < 9), bis = y <= 1752 ? y % 4 === 0 : (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const n = m === 2 ? (bis ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
  // el día de la semana del 1 (0: domingo), por el número de día juliano; septiembre de 1752 empezó en martes
  const a = Math.floor((14 - m) / 12), yy = y + 4800 - a, mm = m + 12 * a - 3;
  const j = 1 + Math.floor((153 * mm + 2) / 5) + 365 * yy + Math.floor(yy / 4) + (jul || (y === 1752 && m === 9) ? -32083 : -Math.floor(yy / 100) + Math.floor(yy / 400) - 32045);
  let k = ((j + 1) % 7 - (lunes ? 1 : 0) + 7) % 7;
  const ls = [centro(MESES_CAL[m - 1] + (conAno ? ` ${y}` : ''), 20), lunes ? 'Mo Tu We Th Fr Sa Su' : 'Su Mo Tu We Th Fr Sa'];
  let l = '   '.repeat(k);
  for (let d = 1; d <= n; d++) {
    if (y === 1752 && m === 9 && d === 3) d = 14;
    const t = String(d).padStart(2);
    l += (hoy && hoy[0] === y && hoy[1] === m && hoy[2] === d ? `\x1b[7m${t}\x1b[0m` : t) + (k === 6 ? '' : ' ');
    if (++k === 7) { ls.push(l); l = ''; k = 0; }
  }
  if (l) ls.push(l + '   '.repeat(7 - k).slice(1));
  while (ls.length < 8) ls.push(' '.repeat(20));
  return ls;
}
SISTEMA.cal = function* (u, args) {
  const { o, op } = getopt(u, args, { 1: true, 3: true, n: 'valor', s: true, m: true, y: true, Y: true, h: true, V: true },
    { one: '1', three: '3', months: 'n', sunday: 's', monday: 'm', year: 'y', twelve: 'Y', help: 'h', version: 'V' });
  if (o.h) { u.out('Usage: cal [OPTION]... [[[DAY] MONTH] YEAR]\n'); return u.st(0); }
  if (o.V) { u.out('cal from util-linux 2.41\n'); return u.st(0); }
  if (op.length > 3) falla('bad usage');
  const P = u.proc, s = Math.floor(P.reloj() / 1000), zona = zonaDe(P.entorno().find(([k]) => k === 'TZ')?.[1]);
  let hoy = formatoFecha('%Y %m %d', s, 0, zona.en(s)).split(' ').map(Number), [y, m] = hoy, entero = !!o.y;
  const num = (t, que, a, b) => { if (!/^\d+$/.test(t) || +t < a || +t > b) falla(que); return +t; };
  const mes = (t) => { const i = t.length > 2 ? MESES_CAL.findIndex((x) => x.toLowerCase().startsWith(t.toLowerCase())) : -1; return i >= 0 ? i + 1 : null; };
  if (op.length === 1) { const x = mes(op[0]); if (x) m = x; else { y = num(op[0], `illegal year value: use 1-9999`, 1, 9999); entero = true; } }
  if (op.length > 1) {
    y = num(op[op.length - 1], 'illegal year value: use 1-9999', 1, 9999);
    const t = op[op.length - 2]; m = mes(t) ?? num(t, 'illegal month value: use 1-12', 1, 12);
    if (op.length === 3) hoy = [y, m, num(op[0], 'illegal day value: use 1-31', 1, 31)];
  }
  if (!u.tty) hoy = null;
  const lunes = !!o.m && !o.s;
  let n = o.n !== undefined ? num(o.n, `invalid month argument: '${o.n}'`, 1, 1200) : o[3] ? 3 : o.Y ? 12 : 1, k0 = y * 12 + m - 1;
  if (entero) { n = 12; k0 = y * 12; } else if (o[3] && o.n === undefined) k0--;
  const sep = entero ? 3 : 2;
  let t = entero ? centro(String(y), 66).trimEnd() + '\n\n' : '';
  for (let i = 0; i < n; i += 3) {
    const fila = [];
    for (let k = k0 + i; k < k0 + Math.min(n, i + 3); k++) if (k >= 12) fila.push(mesCal(Math.floor(k / 12), k % 12 + 1, lunes, hoy, !entero));
    if (!fila.length) continue;
    let ls = fila[0].map((_, r) => fila.map((c) => c[r]).join(' '.repeat(sep)).trimEnd());
    while (n <= 3 && !ls[ls.length - 1]) ls.pop();
    t += ls.join('\n') + '\n';
  }
  u.out(t);
  u.st(0);
};

// ---------------------------------------------------------------- procesos
// Los procesos de la sesión, para ps, pgrep y pkill: init, la shell, sus trabajos vivos y la orden misma
function procesos(P, propio) {
  const tty = P.interactiva ? 'pts/0' : '?';
  const ahora = P.reloj();
  const xs = [{ pid: 1, ppid: 0, pgid: 1, sid: 1, comm: 'init', args: '/sbin/init', uid: 0, user: 'root', est: 'Ss', nice: 0, inicio: P.arranque(), tty: '?' },
    { pid: P.shell, ppid: 1, pgid: P.shell, sid: P.shell, comm: 'bash', args: 'bash', uid: 1000, user: 'user', est: 'Ss', nice: P.yo === P.shell ? P.nice : 0, inicio: P.arranque(), tty }];
  for (const j of P.trabajos()) {
    if (j.estado === 'hecho') continue;
    xs.push({ pid: j.pid, ppid: j.padre, pgid: P.interactiva ? j.pid : P.shell, sid: P.shell, comm: j.comm.slice(0, 15), args: j.cmd || j.comm, uid: 1000, user: 'user',
      est: j.estado === 'parado' ? 'T' : j.pid === P.yo || j.despierta <= ahora ? 'R' : 'S', nice: j.pid === P.yo ? P.nice : j.nice, inicio: j.inicio, tty });
  }
  // dentro de ( … ) o $(…): ese subshell también es un proceso (bash)
  if (P.yo !== P.shell && !xs.some((x) => x.pid === P.yo)) {
    xs.push({ pid: P.yo, ppid: P.dueno !== P.yo ? P.dueno : P.shell, pgid: P.shell, sid: P.shell, comm: 'bash', args: 'bash', uid: 1000, user: 'user', est: 'S',
      nice: P.nice, inicio: ahora, tty });
  }
  if (propio) xs.push({ pid: propio.pid, ppid: P.yo, pgid: P.interactiva ? propio.pid : P.shell, sid: P.shell, comm: propio.comm, args: propio.args, uid: 1000,
    user: 'user', est: 'R' + (P.interactiva ? '+' : ''), nice: P.nice, inicio: ahora, tty, propio: true });
  for (const x of xs) if (x.nice > 0) x.est += 'N'; else if (x.nice < 0) x.est += '<';
  return xs.sort((a, b) => a.pid - b.pid);
}
const MEM = { init: [22100, 13056], bash: [8648, 5120], sleep: [5616, 1920], ps: [10184, 4480] };
// Las columnas de ps (procps-ng): cabecera, ancho, derecha, valor
function columnasPs(P) {
  const ahora = P.reloj();
  const zona = zonaDe(P.entorno().find(([k]) => k === 'TZ')?.[1]);
  const hora = (ms, bsd) => {
    const s = Math.floor(ms / 1000), z = zona.en(s);
    if (ahora - ms < 86400e3) return formatoFecha('%H:%M', s, 0, z);
    if (ahora - ms < 365 * 86400e3) return formatoFecha(bsd ? '%b%d' : '%b%d', s, 0, z);
    return formatoFecha('%Y', s, 0, z);
  };
  const etime = (ms) => {
    const s = Math.max(0, Math.floor((ahora - ms) / 1000));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return (d ? d + '-' : '') + (d || h ? p2(h) + ':' : '') + p2(m) + ':' + p2(s % 60);
  };
  const C = (h, w, der, f) => ({ h, w, der, f });
  const pid = C('PID', 7, true, (x) => x.pid), user = C('USER', 8, false, (x) => x.user), tt = C('TT', 8, false, (x) => x.tty);
  const args = C('COMMAND', 0, false, (x) => x.args), comm = C('COMMAND', 15, false, (x) => x.comm);
  const t = {
    pid, tgid: pid, ppid: C('PPID', 7, true, (x) => x.ppid), pgid: C('PGID', 7, true, (x) => x.pgid), pgrp: C('PGRP', 7, true, (x) => x.pgid),
    sid: C('SID', 7, true, (x) => x.sid), sess: C('SESS', 7, true, (x) => x.sid), session: C('SESS', 7, true, (x) => x.sid),
    tty: tt, tt, tname: C('TTY', 8, false, (x) => x.tty),
    time: C('TIME', 8, true, () => '00:00:00'), cputime: C('TIME', 8, true, () => '00:00:00'), bsdtime: C('TIME', 6, true, () => '0:00'),
    etime: C('ELAPSED', 11, true, (x) => etime(x.inicio)), etimes: C('ELAPSED', 7, true, (x) => Math.floor((ahora - x.inicio) / 1000)),
    comm, ucomm: comm, ucmd: comm, fname: C('COMMAND', 8, false, (x) => x.comm.slice(0, 8)),
    args, cmd: C('CMD', 0, false, (x) => x.args), command: args,
    user, euser: user, ruser: C('RUSER', 8, false, (x) => x.user), uname: user, fuser: user, suser: user,
    uid: C('UID', 5, true, (x) => x.uid), euid: C('EUID', 5, true, (x) => x.uid), ruid: C('RUID', 5, true, (x) => x.uid),
    gid: C('GID', 5, true, (x) => x.uid), egid: C('EGID', 5, true, (x) => x.uid), group: C('GROUP', 8, false, (x) => x.user), egroup: C('EGROUP', 8, false, (x) => x.user),
    stat: C('STAT', 4, false, (x) => x.est), s: C('S', 1, false, (x) => x.est[0]), state: C('S', 1, false, (x) => x.est[0]),
    ni: C('NI', 3, true, (x) => x.nice), nice: C('NI', 3, true, (x) => x.nice), pri: C('PRI', 3, true, (x) => 80 + x.nice), c: C('C', 2, true, () => 0),
    pcpu: C('%CPU', 4, true, () => '0.0'), '%cpu': C('%CPU', 4, true, () => '0.0'), pmem: C('%MEM', 4, true, () => '0.0'), '%mem': C('%MEM', 4, true, () => '0.0'),
    vsz: C('VSZ', 6, true, (x) => (MEM[x.comm] ?? [7004, 2944])[0]), vsize: C('VSZ', 6, true, (x) => (MEM[x.comm] ?? [7004, 2944])[0]),
    rss: C('RSS', 5, true, (x) => (MEM[x.comm] ?? [7004, 2944])[1]), rssize: C('RSS', 5, true, (x) => (MEM[x.comm] ?? [7004, 2944])[1]),
    rsz: C('RSZ', 5, true, (x) => (MEM[x.comm] ?? [7004, 2944])[1]), sz: C('SZ', 5, true, (x) => Math.round((MEM[x.comm] ?? [7004])[0] / 4)),
    start: C('STARTED', 8, true, (x) => hora(x.inicio, true)), start_time: C('START', 5, true, (x) => hora(x.inicio)), stime: C('STIME', 5, false, (x) => hora(x.inicio)),
    bsdstart: C('START', 6, true, (x) => hora(x.inicio, true)), lstart: C('STARTED', 24, false, (x) => { const s = Math.floor(x.inicio / 1000); return formatoFecha('%a %b %e %H:%M:%S %Y', s, 0, zona.en(s)); }),
    f: C('F', 1, true, () => (0)), flags: C('F', 1, true, () => 0), wchan: C('WCHAN', 6, false, (x) => (x.est[0] === 'R' ? '-' : 'do_wai')), addr: C('ADDR', 4, false, () => '-'),
    psr: C('PSR', 3, true, () => 0), nlwp: C('NLWP', 4, true, () => 1), lwp: pid, thcount: C('THCNT', 5, true, () => 1),
  };
  return t;
}
const FORMATOS_PS = { normal: ['pid', 'tname', 'time', 'comm=CMD'], f: ['user=UID', 'pid', 'ppid', 'c', 'stime', 'tname', 'time', 'cmd'],
  F: ['user=UID', 'pid', 'ppid', 'c', 'sz', 'rss', 'psr', 'stime', 'tname', 'time', 'cmd'],
  l: ['f', 's', 'uid', 'pid', 'ppid', 'c', 'pri', 'ni', 'addr', 'sz', 'wchan', 'tname', 'time', 'comm=CMD'], j: ['pid', 'pgid', 'sid', 'tname', 'time', 'comm=CMD'],
  u: ['user', 'pid', '%cpu', '%mem', 'vsz', 'rss', 'tname', 'stat', 'start_time', 'bsdtime', 'args'], bsd: ['pid', 'tname', 'stat', 'bsdtime', 'args'],
  v: ['pid', 'tname', 'stat', 'bsdtime', 'args'], jbsd: ['ppid', 'pid', 'pgid', 'sid', 'tname', 'stat', 'uid', 'time', 'args'] };
// una lista de -o: columnas separadas por comas o espacios; «columna=cabecera» se lleva el resto de la palabra
function listaO(v) {
  const r = [];
  let s = v.replace(/^[,\s]+/, '');
  while (s) {
    const i = s.search(/[=,\s]/);
    if (i < 0 || s[i] === '=') { r.push(s); break; }
    r.push(s.slice(0, i));
    s = s.slice(i + 1).replace(/^[,\s]+/, '');
  }
  return r;
}

SISTEMA.ps = function* (u, args) {
  const P = u.proc;
  const sel = [];   // funciones que eligen procesos (se suman)
  let todos = false, formato = null, cols = [], cabecera = true, bsd = false, conTty = null, negar = false, orden = null;
  const listaDe = (v) => v.split(/[,\s]+/).filter(Boolean);
  const mal = (m) => { u.err(`error: ${m}\n\nUsage:\n ps [options]\n\n Try 'ps --help <simple|list|output|threads|misc|all>'\n  or 'ps --help <s|l|o|t|m|a>'\n for additional help text.\n\nFor more details see ps(1).\n`); u.st(1); };
  for (let k = 0; k < args.length; k++) {
    let a = args[k];
    const valor = (resto) => { if (resto) return resto; if (k + 1 >= args.length) return null; return args[++k]; };
    if (a.startsWith('--')) {
      const i = a.indexOf('=');
      const nom = i < 0 ? a.slice(2) : a.slice(2, i);
      const v = () => (i >= 0 ? a.slice(i + 1) : args[++k]);
      if (nom === 'pid') { const l = listaDe(v() ?? ''); sel.push((x) => l.includes(String(x.pid))); }
      else if (nom === 'ppid') { const l = listaDe(v() ?? ''); sel.push((x) => l.includes(String(x.ppid))); }
      else if (nom === 'user' || nom === 'User') { const l = listaDe(v() ?? ''); sel.push((x) => l.includes(x.user) || l.includes(String(x.uid))); }
      else if (nom === 'group' || nom === 'Group') { const l = listaDe(v() ?? ''); sel.push((x) => l.includes(x.user) || l.includes(String(x.uid))); }
      else if (nom === 'sid') { const l = listaDe(v() ?? ''); sel.push((x) => l.includes(String(x.sid))); }
      else if (nom === 'tty') { const l = listaDe(v() ?? ''); sel.push((x) => l.includes(x.tty) || l.includes('/dev/' + x.tty)); }
      else if (nom === 'format') cols.push(...listaO(v() ?? ''));
      else if (nom === 'no-headers' || nom === 'no-heading') cabecera = false;
      else if (nom === 'headers') cabecera = true;
      else if (nom === 'deselect') negar = true;
      else if (nom === 'sort') orden = v();
      else if (['forest', 'cols', 'columns', 'width', 'lines', 'rows', 'cumulative', 'context', 'info'].includes(nom)) { if (i < 0 && ['cols', 'columns', 'width', 'lines', 'rows'].includes(nom)) k++; }
      else if (nom === 'help') { u.out('\nUsage:\n ps [options]\n'); return u.st(0); }
      else if (nom === 'version') { u.out('ps from procps-ng 4.0.5\n'); return u.st(0); }
      else return mal('unknown gnu long option');
      continue;
    }
    const corto = a[0] === '-';
    if (corto) a = a.slice(1); else bsd = true;
    for (let j = 0; j < a.length; j++) {
      const c = a[j], resto = a.slice(j + 1);
      if (corto) {
        if (c === 'e' || c === 'A') todos = true;
        else if (c === 'a') sel.push((x) => x.tty !== '?' && x.pid !== x.sid);
        else if (c === 'd') sel.push((x) => x.pid !== x.sid);
        else if (c === 'N') negar = true;
        else if (c === 'f') formato = formato === 'l' ? 'l' : 'f';
        else if (c === 'F') formato = 'F';
        else if (c === 'l') formato = 'l';
        else if (c === 'j') formato = 'j';
        else if (c === 'H' || c === 'w' || c === 'L' || c === 'T' || c === 'y' || c === 'c' || c === 'M' || c === 'Z') { if (c === 'T') sel.push((x) => x.tty === (P.interactiva ? 'pts/0' : '?')); }
        else if ('pqCuUgGst'.includes(c) || c === 'o' || c === 'O') {
          const v = valor(resto);
          if (v === null) return mal('list of process IDs must follow -' + c);
          const l = listaDe(v);
          if (c === 'p' || c === 'q') sel.push((x) => l.includes(String(x.pid)));
          else if (c === 'C') sel.push((x) => l.includes(x.comm));
          else if (c === 'u' || c === 'U') sel.push((x) => l.includes(x.user) || l.includes(String(x.uid)));
          else if (c === 'g' || c === 'G') sel.push((x) => l.includes(x.user) || l.includes(String(x.uid)));
          else if (c === 's') sel.push((x) => l.includes(String(x.sid)));
          else if (c === 't') sel.push((x) => l.includes(x.tty) || l.includes('/dev/' + x.tty));
          else if (c === 'o') cols.push(...listaO(v));
          else cols.push('pid', ...listaO(v), 'tname', 'time', 'comm=CMD');
          break;
        } else return mal('unsupported SysV option');
      } else {
        if (c === 'a') sel.push((x) => x.tty !== '?');
        else if (c === 'x') { conTty = false; sel.push((x) => x.uid === 1000); }
        else if (c === 'u') formato = 'u';
        else if (c === 'j') formato = 'jbsd';
        else if (c === 'v') formato = 'v';
        else if (c === 'l') formato = 'l';
        else if (c === 'h') cabecera = false;
        else if (c === 'f' || c === 'w' || c === 'e' || c === 'c' || c === 'S' || c === 'r' || c === 'n') { /* sin efecto aquí */ }
        else if (c === 'p' || c === 'U' || c === 't' || c === 'o' || c === 'O') {
          const v = valor(resto);
          if (v === null) return mal('list of process IDs must follow ' + c);
          const l = listaDe(v);
          if (c === 'p') sel.push((x) => l.includes(String(x.pid)));
          else if (c === 'U') sel.push((x) => l.includes(x.user) || l.includes(String(x.uid)));
          else if (c === 't') sel.push((x) => l.includes(x.tty));
          else cols.push(...listaO(v));
          break;
        } else if (c === 'A') todos = true;
        else return mal('unsupported option (BSD syntax)');
      }
    }
  }
  void conTty;
  // a y x juntos: todos
  const propio = { pid: P.nuevoPid(), comm: 'ps', args: ['ps', ...args].join(' ') };
  let xs = procesos(P, propio);
  if (!todos) xs = sel.length ? xs.filter((x) => sel.some((f) => f(x))) : xs.filter((x) => x.uid === 1000);
  if (bsd && args.some((a) => !a.startsWith('-') && a.includes('a')) && args.some((a) => !a.startsWith('-') && a.includes('x'))) xs = procesos(P, propio);
  if (negar) { const ys = new Set(xs); xs = procesos(P, propio).filter((x) => !ys.has(x)); }
  if (orden) {
    const ks = listaDe(orden).map((k) => ({ g: k[0] === '-' ? -1 : 1, k: k.replace(/^[+-]/, '') }));
    const T0 = columnasPs(P);
    xs.sort((a, b) => { for (const { g, k } of ks) { const c = T0[k]; if (!c) continue; const va = c.f(a), vb = c.f(b); if (va < vb) return -g; if (va > vb) return g; } return 0; });
  }
  const T = columnasPs(P);
  const spec = cols.length ? cols : FORMATOS_PS[formato ?? (bsd ? 'bsd' : 'normal')];
  const defs = [];
  for (const s of spec) {
    const i = s.indexOf('=');
    const nom = i < 0 ? s : s.slice(0, i);
    const c = T[nom.toLowerCase()] ?? T[nom];
    if (!c) { u.err(`error: unknown user-defined format specifier "${nom}"\n\nUsage:\n ps [options]\n`); return u.st(1); }
    let h = c.h;
    if (i >= 0) { h = s.slice(i + 1); }
    defs.push({ ...c, h, w: Math.max(c.w, h.length) });
  }
  // con -o y todas las cabeceras vacías («pid=»), no hay línea de cabecera
  if (cols.length && defs.every((d) => d.h === '')) cabecera = false;
  const fila = (vals) => {
    let l = '';
    vals.forEach((v, i) => {
      const d = defs[i], ult = i === defs.length - 1;
      const t = String(v);
      l += (i ? ' ' : '') + (d.der ? t.padStart(d.w) : ult ? t : t.padEnd(d.w));
    });
    return l.replace(/ +$/, '') + '\n';
  };
  if (cabecera) u.out(fila(defs.map((d) => d.h)));
  for (const x of xs) u.out(fila(defs.map((d) => d.f(x))));
  u.st(xs.length ? 0 : 1);
};

// pgrep y pkill: los procesos cuyo nombre (o línea entera, con -f) casa con una expresión extendida
function* buscarProcesos(u, args, matar) {
  const P = u.proc;
  let sig = 15;
  const a2 = [];
  for (const a of args) {
    if (matar && /^-[A-Za-z0-9+-]+$/.test(a) && a !== '-f' && numSenal(a.slice(1)) !== null && !/^-[a-z]$/.test(a)) { sig = numSenal(a.slice(1)); continue; }
    a2.push(a);
  }
  let o, op;
  try {
    ({ o, op } = getopt(u, a2, { l: true, a: true, c: true, d: 'valor', f: true, i: true, n: true, o: true, v: true, w: true, x: true, e: true, P: 'valor', u: 'valor', U: 'valor',
      g: 'valor', G: 'valor', s: 'valor', t: 'valor', q: true, F: 'valor', signal: 'valor', h: true, V: true, r: 'valor', A: true },
    { 'list-name': 'l', 'list-full': 'a', count: 'c', delimiter: 'd', full: 'f', 'ignore-case': 'i', newest: 'n', oldest: 'o', inverse: 'v', lightweight: 'w',
      exact: 'x', echo: 'e', parent: 'P', euid: 'u', uid: 'U', pgroup: 'g', group: 'G', session: 's', terminal: 't', quiet: 'q', pidfile: 'F', signal: 'signal',
      help: 'h', version: 'V', runstates: 'r', 'ignore-ancestors': 'A' }, { st: 2 }));
  } catch (e) { e.message = e.message.replace(/\nTry .*/, `\n\nUsage:\n ${u.n} [options] <pattern>\n\nFor more details see ${u.n}(1).`); throw e; }
  if (o.h) { u.out(`\nUsage:\n ${u.n} [options] <pattern>\n`); return u.st(0); }
  if (o.V) { u.out(`${u.n} from procps-ng 4.0.5\n`); return u.st(0); }
  if (o.signal !== undefined) { sig = numSenal(o.signal); if (sig === null) { u.err(`${u.n}: Unknown signal "${o.signal}".\n`); return u.st(2); } }
  if (op.length > 1) { u.err(`${u.n}: only one pattern can be provided\nTry \`${u.n} --help' for more information.\n`); return u.st(2); }
  const criterios = ['P', 'u', 'U', 'g', 'G', 's', 't'].some((c) => o[c] !== undefined);
  if (!op.length && !criterios) { u.err(`${u.n}: no matching criteria specified\nTry \`${u.n} --help' for more information.\n`); return u.st(2); }
  let re = null;
  if (op.length) {
    try { re = new RegExp(o.x ? `^(?:${posixRe(op[0], true)})$` : posixRe(op[0], true), o.i ? 'i' : ''); }
    catch { u.err(`${u.n}: regex error\n`); return u.st(2); }
  }
  const lista = (v) => v.split(',').filter(Boolean);
  let xs = procesos(P, { pid: P.nuevoPid(), comm: u.n, args: [u.n, ...args].join(' ') }).filter((x) => !x.propio);   // pgrep no se ve a sí mismo; a la shell, sí
  xs = xs.filter((x) => {
    let ok = !re || re.test(o.f ? x.args : x.comm);
    if (o.P !== undefined) ok &&= lista(o.P).includes(String(x.ppid));
    if (o.u !== undefined) ok &&= lista(o.u).some((v) => v === x.user || v === String(x.uid));
    if (o.U !== undefined) ok &&= lista(o.U).some((v) => v === x.user || v === String(x.uid));
    if (o.s !== undefined) ok &&= lista(o.s).some((v) => Number(v || P.shell) === x.sid);
    if (o.g !== undefined) ok &&= lista(o.g).some((v) => Number(v || P.shell) === x.pgid);
    if (o.t !== undefined) ok &&= lista(o.t).some((v) => v === x.tty || v === '/dev/' + x.tty);
    return o.v ? !ok : ok;
  });
  if (o.n && xs.length) xs = [xs.reduce((a, b) => (b.inicio >= a.inicio ? b : a))];
  if (o.o && xs.length) xs = [xs.reduce((a, b) => (b.inicio < a.inicio ? b : a))];
  if (matar) {
    let hechos = 0;
    for (const x of xs) {
      const r = yield* P.senal(x.pid, sig);
      if (r === 'ok') { hechos++; if (o.e) u.out(`${x.comm} killed (pid ${x.pid})\n`); }
      else if (r === 'permiso') u.err(`pkill: killing pid ${x.pid} failed: Operation not permitted\n`);
    }
    if (o.c) u.out(hechos + '\n');
    return u.st(hechos ? 0 : 1);
  }
  if (o.c) u.out(xs.length + '\n');
  else if (!o.q) {
    const sep = o.d ?? '\n';
    const t = xs.map((x) => (o.a ? `${x.pid} ${x.args}` : o.l ? `${x.pid} ${x.comm}` : String(x.pid)));
    if (t.length) u.out(t.join(sep) + '\n');
  }
  u.st(xs.length ? 0 : 1);
}
SISTEMA.pgrep = function* (u, args) { yield* buscarProcesos(u, args, false); };
SISTEMA.pkill = function* (u, args) { yield* buscarProcesos(u, args, true); };

// Los trabajos de la shell (para kill %n, wait, jobs, disown, fg, bg): los que se ven, por número; el actual
// (+) es el último lanzado, el anterior (-) el de antes
const visibles = (P) => P.trabajos().filter((j) => j.visible && (j.padre === P.yo || j.padre === P.dueno)).sort((a, b) => a.n - b.n);
function marcas(P) {
  const vs = visibles(P);
  const por = [...vs].sort((a, b) => (a.estado === 'parado') - (b.estado === 'parado') || a.pid - b.pid);
  return { vs, actual: por[por.length - 1] ?? null, anterior: por[por.length - 2] ?? null };
}
// %n, %+, %%, %-, %texto, %?texto → el trabajo, o {error}
function trabajoDe(P, spec) {
  const { vs, actual, anterior } = marcas(P);
  const t = spec.slice(1);
  let j;
  if (t === '' || t === '+' || t === '%') j = actual;
  else if (t === '-') j = anterior;
  else if (/^\d+$/.test(t)) j = vs.find((x) => x.n === Number(t));
  else {
    const xs = vs.filter((x) => (t[0] === '?' ? x.cmd.includes(t.slice(1)) : x.cmd.startsWith(t)));
    if (xs.length > 1) return { error: `${spec}: ambiguous job spec` };
    j = xs[0];
  }
  return j ? { j } : { error: `${spec}: no such job` };
}
const estadoTrabajo = (j) => (j.estado === 'listo' ? 'Running' : j.estado === 'parado' ? 'Stopped' : j.senal ? descSenal(j.senal) : j.st ? `Exit ${j.st}` : 'Done');

SISTEMA.kill = function* (u, args) {
  const P = u.proc;
  const uso = () => { u.err('kill: usage: kill [-s sigspec | -n signum | -sigspec] pid | jobspec ... or kill -l [sigspec]\n'); u.st(2); };
  if (!args.length) return uso();
  let sig = 15, k = 0;
  const a0 = args[0];
  if (a0 === '-l' || a0 === '-L') {
    const resto = args.slice(1);
    if (!resto.length) { u.out(listaSenales()); return u.st(0); }
    let st = 0;
    for (const x of resto) {
      if (/^\d+$/.test(x)) {
        let n = Number(x);
        if (n > 128) n -= 128;
        const nom = nombreSenal(n);
        if (nom === null) { u.err(`bash: kill: ${x}: invalid signal specification\n`); st = 1; } else u.out(nom + '\n');
      } else {
        const n = numSenal(x);
        if (n === null) { u.err(`bash: kill: ${x}: invalid signal specification\n`); st = 1; } else u.out(n + '\n');
      }
    }
    return u.st(st);
  }
  if (a0 === '-s' || a0 === '-n') {
    if (args.length < 2) return uso();
    sig = numSenal(args[1]);
    if (sig === null) { u.err(`bash: kill: ${args[1]}: invalid signal specification\n`); return u.st(1); }
    k = 2;
  } else if (a0.length > 1 && a0[0] === '-' && a0 !== '--') {
    sig = numSenal(a0.slice(1));
    if (sig === null) { u.err(`bash: kill: ${a0.slice(1)}: invalid signal specification\n`); return u.st(1); }
    k = 1;
  }
  if (args[k] === '--') k++;
  const objetivos = args.slice(k);
  if (!objetivos.length) return uso();
  let st = 0;
  for (const t of objetivos) {
    let pids;
    if (t.startsWith('%')) {
      const r = trabajoDe(P, t);
      if (r.error) { u.err(`bash: kill: ${r.error}\n`); st = 1; continue; }
      pids = [r.j.pid];
    } else if (/^-?\d+$/.test(t)) {
      const n = Number(t);
      // 0 y -N: el grupo de procesos (la shell y sus trabajos, el de la shell); -1: todos los que se puede
      if (n === 0 || n === -P.shell || n === -1) pids = [...P.trabajos().filter((j) => j.estado !== 'hecho').map((j) => j.pid), P.shell];
      else if (n < 0) { u.err(`bash: kill: (${t}) - No such process\n`); st = 1; continue; }
      else pids = [n];
    } else { u.err(`bash: kill: \`${t}': not a pid or valid job spec\n`); st = 1; continue; }
    for (const pid of pids) {
      const r = yield* P.senal(pid, sig);
      if (r === 'no') { u.err(`bash: kill: (${pid}) - No such process\n`); st = 1; }
      else if (r === 'permiso') { u.err(`bash: kill: (${pid}) - Operation not permitted\n`); st = 1; }
    }
  }
  u.st(st);
};

SISTEMA.wait = function* (u, args) {
  const P = u.proc;
  let n = false, varp = null, k = 0;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { k++; break; }
    if (!/^-./.test(a)) break;
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (c === 'n') n = true;
      else if (c === 'f') { /* sin control de trabajos: lo mismo */ }
      else if (c === 'p') { varp = a.slice(j + 1) || args[++k]; if (varp === undefined) { u.err('bash: wait: -p: option requires an argument\n'); return u.st(2); } break; }
      else { u.err(`bash: wait: -${c}: invalid option\nwait: usage: wait [-fn] [-p var] [id ...]\n`); return u.st(2); }
    }
  }
  const hijos = P.trabajos().filter((j) => j.padre === P.yo);
  const ids = args.slice(k);
  const elegidos = [];
  let st = 0;
  for (const t of ids) {
    if (t.startsWith('%')) {
      const r = trabajoDe(P, t);
      if (r.error) { u.err(`bash: wait: ${r.error}\n`); st = 127; continue; }
      elegidos.push(r.j);
    } else if (/^\d+$/.test(t)) {
      const j = hijos.find((x) => x.pid === Number(t));
      if (!j) { u.err(`bash: wait: pid ${t} is not a child of this shell\n`); st = 127; continue; }
      elegidos.push(j);
    } else { u.err(`bash: wait: \`${t}': not a pid or valid job spec\n`); st = 1; }
  }
  if (n) {
    const cand = (ids.length ? elegidos : hijos).filter((j) => !j.esperado);
    if (!cand.length) return u.st(ids.length ? st || 127 : 127);
    yield* P.esperar(cand, true);
    const j = cand.find((x) => x.estado === 'hecho');
    if (!j) return u.st(127);
    j.esperado = true; j.visible = false;
    if (varp) P.ponerVar(varp, String(j.pid));
    return u.st(j.st);
  }
  if (!ids.length) {
    const vivos = hijos.filter((j) => j.estado !== 'hecho');
    yield* P.esperar(vivos, false);
    for (const j of hijos) if (j.estado === 'hecho') { j.esperado = true; j.visible = false; }
    return u.st(0);
  }
  for (const j of elegidos) {
    yield* P.esperar([j], false);
    st = j.estado === 'hecho' ? j.st : 127;
    j.esperado = true; j.visible = false;
    if (varp) P.ponerVar(varp, String(j.pid));
  }
  u.st(st);
};

SISTEMA.jobs = function* (u, args) {
  const P = u.proc;
  let l = false, p = false, r = false, s = false, nuevos = false, k = 0;
  for (; k < args.length && /^-./.test(args[k]); k++) {
    if (args[k] === '--') { k++; break; }
    for (const c of args[k].slice(1)) {
      if (c === 'l') l = true; else if (c === 'p') p = true; else if (c === 'r') r = true; else if (c === 's') s = true; else if (c === 'n') nuevos = true;
      else if (c === 'x') { u.err('bash: jobs: -x: not supported yet\n'); return u.st(2); }
      else { u.err(`bash: jobs: -${c}: invalid option\njobs: usage: jobs [-lnprs] [jobspec ...] or jobs -x command [args]\n`); return u.st(2); }
    }
  }
  const { vs, actual, anterior } = marcas(P);
  let lista = vs, st = 0;
  if (k < args.length) {
    lista = [];
    for (const t of args.slice(k)) {
      const x = trabajoDe(P, t.startsWith('%') ? t : '%' + t);
      if (x.error) { u.err(`bash: jobs: ${x.error}\n`); st = 1; continue; }
      lista.push(x.j);
    }
  }
  for (const j of lista) {
    if (r && j.estado !== 'listo') continue;
    if (s && j.estado !== 'parado') continue;
    if (nuevos && j.estado !== 'hecho') continue;
    if (p) { u.out(j.pid + '\n'); continue; }
    const m = j === actual ? '+' : j === anterior ? '-' : ' ';
    const cmd = j.cmd + (j.estado === 'listo' ? ' &' : '');
    u.out(l ? `[${j.n}]${m} ${j.pid} ${estadoTrabajo(j).padEnd(27)}${cmd}\n` : `[${j.n}]${m}  ${estadoTrabajo(j).padEnd(27)}${cmd}\n`);
  }
  for (const j of lista) if (j.estado === 'hecho') j.visible = false;
  u.st(st);
};

SISTEMA.disown = function* (u, args) {
  const P = u.proc;
  let a = false, r = false, h = false;
  const ids = [];
  for (const x of args) {
    if (/^-[ahr]+$/.test(x)) { a ||= x.includes('a'); r ||= x.includes('r'); h ||= x.includes('h'); continue; }
    ids.push(x);
  }
  let js = [], st = 0;
  if (a || (r && !ids.length)) js = visibles(P).filter((j) => !r || j.estado === 'listo');
  else if (!ids.length) { const { actual } = marcas(P); if (!actual) { u.err('bash: disown: current: no such job\n'); return u.st(1); } js = [actual]; }
  for (const t of ids) {
    const x = /^\d+$/.test(t) ? (P.trabajos().find((j) => j.pid === Number(t) && j.visible) ? { j: P.trabajos().find((j) => j.pid === Number(t)) } : { error: `${t}: no such job` }) : trabajoDe(P, t);
    if (x.error) { u.err(`bash: disown: ${x.error}\n`); st = 1; continue; }
    js.push(x.j);
  }
  if (!h) for (const j of js) j.visible = false;
  u.st(st);
};

// fg y bg: solo con control de trabajos (la terminal); fg espera al trabajo, bg sigue a uno parado
function* primerPlano(u, args, fg) {
  const P = u.proc;
  if (!P.interactiva) { u.err(`bash: ${u.n}: no job control\n`); return u.st(1); }
  const x = args.length ? trabajoDe(P, args[0].startsWith('%') ? args[0] : '%' + args[0]) : marcas(P).actual ? { j: marcas(P).actual } : { error: 'current: no such job' };
  if (x.error) { u.err(`bash: ${u.n}: ${x.error}\n`); return u.st(1); }
  const j = x.j;
  if (j.estado === 'parado') yield* P.senal(j.pid, 18);
  if (!fg) {
    if (j.estado === 'hecho') { u.err(`bash: bg: job has terminated\n`); return u.st(1); }
    u.out(`[${j.n}]${j === marcas(P).actual ? '+' : ' '} ${j.cmd} &\n`);
    return u.st(0);
  }
  u.out(j.cmd + '\n');
  yield* P.esperar([j], false);
  j.esperado = true; j.visible = false;
  u.st(j.estado === 'hecho' ? j.st : 0);
}
SISTEMA.fg = function* (u, args) { yield* primerPlano(u, args, true); };
SISTEMA.bg = function* (u, args) { yield* primerPlano(u, args, false); };

SISTEMA.sleep = function* (u, args) {
  const ops = [];
  let fin = false;
  for (const a of args) {
    if (!fin && a === '--') { fin = true; continue; }
    if (!fin && /^--./.test(a)) {
      if ('--help'.startsWith(a)) { u.out('Usage: sleep NUMBER[SUFFIX]...\n  or:  sleep OPTION\n'); return u.st(0); }
      if ('--version'.startsWith(a)) { u.out('sleep (GNU coreutils) 9.12\n'); return u.st(0); }
      u.err(`sleep: unrecognized option '${a}'\nTry 'sleep --help' for more information.\n`);
      return u.st(1);
    }
    if (!fin && a.length > 1 && a[0] === '-') { u.err(`sleep: invalid option -- '${a[1]}'\nTry 'sleep --help' for more information.\n`); return u.st(1); }
    ops.push(a);
  }
  if (!ops.length) { u.err("sleep: missing operand\nTry 'sleep --help' for more information.\n"); return u.st(1); }
  let total = 0, mal = false;
  for (const a of ops) {
    const d = duracion(a);
    if (d === null || Number.isNaN(d) || d < 0) { u.err(`sleep: invalid time interval '${a}'\n`); mal = true; } else total += d;
  }
  if (mal) { u.err("Try 'sleep --help' for more information.\n"); return u.st(1); }
  yield* u.proc.dormir(total * 1000);
  u.st(0);
};

// Lo que pasa al lanzar una orden aparte (timeout, nohup, nice, env): 127 si no existe, 126 si no se puede
function noEjecutada(u, r, cmd, msg) {
  if (r.falta) { u.err(`${u.n}: ${msg(cmd, 'No such file or directory')}\n`); u.st(127); return true; }
  if (r.permiso) { u.err(`${u.n}: ${msg(cmd, 'Permission denied')}\n`); u.st(126); return true; }
  return false;
}

SISTEMA.timeout = function* (u, args) {
  const P = u.proc;
  const { o, op } = getopt(u, args, { s: 'valor', k: 'valor', v: true, f: true, p: true, help: true, version: true },
    { signal: 's', 'kill-after': 'k', verbose: 'v', foreground: 'f', 'preserve-status': 'p', help: 'help', version: 'version' }, { st: 125, permutar: false });
  if (ayudaVersion(u, o, 'timeout [OPTION] DURATION COMMAND [ARG]...')) return;
  let sig = 15;
  if (o.s !== undefined) { sig = numSenal(o.s); if (sig === null) falla(`'${o.s}': invalid signal\nTry 'timeout --help' for more information.`, 125); }
  if (o.k !== undefined && duracion(o.k) === null) falla(`invalid time interval '${o.k}'\nTry 'timeout --help' for more information.`, 125);
  if (op.length < 2) { u.err("Try 'timeout --help' for more information.\n"); return u.st(125); }
  const d = duracion(op[0]);
  if (d === null || Number.isNaN(d) || d < 0) falla(`invalid time interval '${op[0]}'\nTry 'timeout --help' for more information.`, 125);
  const cmd = op.slice(1);
  const efecto = efectoSenal(sig);
  // las señales que no matan no cortan la orden: acaba sola y, si se pasó del tiempo, es como si venciera
  const corta = d > 0 && d < Infinity && (efecto === 'matar');
  const t0 = P.reloj();
  const r = yield* P.ejecutar(cmd, corta ? { plazo: d * 1000, senal: sig } : {});
  if (noEjecutada(u, r, cmd[0], (c, m) => `failed to run command '${c}': ${m}`)) return;
  const vencio = r.plazo || (!corta && d > 0 && P.reloj() - t0 >= d * 1000);
  if (!vencio) return u.st(r.st);
  if (o.v) u.err(`timeout: sending signal ${nombreSenal(sig)} to command '${cmd[0]}'\n`);
  if (o.p) return u.st(r.plazo ? 128 + sig : r.st);
  u.st(sig === 9 && r.plazo ? 137 : 124);
};

SISTEMA.nohup = function* (u, args) {
  const P = u.proc;
  const { o, op } = getopt(u, args, { help: true, version: true }, { help: 'help', version: 'version' }, { st: 125, permutar: false });
  if (ayudaVersion(u, o, 'nohup COMMAND [ARG]...')) return;
  if (!op.length) falla("missing operand\nTry 'nohup --help' for more information.", 125);
  const tty = P.tty;
  // la salida a la terminal va a nohup.out; la entrada de la terminal, ignorada; los errores a la terminal, con la salida
  const aFichero = tty.salida;
  if (aFichero) u.err(`nohup: ${tty.entrada ? 'ignoring input and ' : ''}appending output to 'nohup.out'\n`);
  else if (tty.entrada) u.err(`nohup: ignoring input${tty.error ? ' and redirecting stderr to stdout' : ''}\n`);
  const r = yield* P.ejecutar(op, { capturar: aFichero, errAOut: aFichero && tty.error, sinEntrada: tty.entrada });
  if (noEjecutada(u, r, op[0], (c, m) => `failed to run command '${c}': ${m}`)) return;
  if (aFichero && r.out) yield* u.escribir(u.ruta('nohup.out'), r.out, true);
  u.st(r.st);
};

SISTEMA.nice = function* (u, args) {
  const P = u.proc;
  let adj = null, k = 0;
  const mal = (m) => falla(`${m}\nTry 'nice --help' for more information.`, 125);
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { k++; break; }
    if (/^-[-+]?\d+$/.test(a)) { adj = a.slice(1); continue; }
    if (a === '-n') { if (k + 1 >= args.length) mal("option requires an argument -- 'n'"); adj = args[++k]; continue; }
    if (a.startsWith('-n') && !a.startsWith('--')) { adj = a.slice(2); continue; }
    if (/^--a(d(j(u(s(t(m(e(n(t)?)?)?)?)?)?)?)?)?(=|$)/.test(a)) { const i = a.indexOf('='); adj = i >= 0 ? a.slice(i + 1) : args[++k]; if (adj === undefined) mal("option '--adjustment' requires an argument"); continue; }
    if (/^--h(e(lp?)?)?$/.test(a)) { u.out('Usage: nice [OPTION] [COMMAND [ARG]...]\n'); return u.st(0); }
    if (/^--v(e(r(s(i(on?)?)?)?)?)?$/.test(a)) { u.out('nice (GNU coreutils) 9.12\n'); return u.st(0); }
    if (a.startsWith('--')) mal(`unrecognized option '${a}'`);
    if (a.length > 1 && a[0] === '-') mal(`invalid option -- '${a[1]}'`);
    break;
  }
  if (adj !== null && !/^\s*[-+]?\d+$/.test(adj)) falla(`invalid adjustment '${adj}'`, 125);
  const actual = P.nice;
  if (k >= args.length) {
    if (adj !== null) mal('a command must be given with an adjustment');
    u.out(actual + '\n');
    return u.st(0);
  }
  let nuevo = Math.max(-20, Math.min(19, actual + (adj === null ? 10 : Number(adj))));
  if (nuevo < actual) { u.err('nice: cannot set niceness: Permission denied\n'); nuevo = actual; }   // la sesión no es root
  const r = yield* P.ejecutar(args.slice(k), { nice: nuevo });
  if (noEjecutada(u, r, args[k], (c, m) => `'${c}': ${m}`)) return;
  u.st(r.st);
};

// env: la orden con otro entorno (-i, -u, NOMBRE=valor, -C, -S); sin orden, el entorno
SISTEMA.env = function* (u, args) {
  const P = u.proc;
  let o, op;
  ({ o, op } = getopt(u, args, { i: true, '0': true, u: 'valor', C: 'valor', S: 'valor', v: true, block: 'opcional', defsig: 'opcional', ignsig: 'opcional',
    listsig: true, help: true, version: true },
  { 'ignore-environment': 'i', null: '0', unset: 'u', chdir: 'C', 'split-string': 'S', debug: 'v', 'block-signal': 'block', 'default-signal': 'defsig',
    'ignore-signal': 'ignsig', 'list-signal-handling': 'listsig', help: 'help', version: 'version' }, { st: 125, permutar: false }));
  if (ayudaVersion(u, o, 'env [OPTION]... [-] [NAME=VALUE]... [COMMAND [ARG]...]')) return;
  // -S: la cadena, partida en palabras (con comillas y \), va delante de lo demás y se vuelve a mirar
  const depura = [];   // lo de -v, en el orden de GNU
  if (o.S !== undefined) {
    const partes = partirS(o.S);
    if (partes === null) falla(`no terminating quote in -S string`, 125);
    depura.push(`split -S:  '${o.S}'`, ...partes.map((x, i) => `${i ? '     &' : ' into:'}     '${x}'`));
    const resto = getopt(u, [...partes, ...op], { i: true, '0': true, u: 'valor', C: 'valor', v: true }, { 'ignore-environment': 'i', null: '0', unset: 'u', chdir: 'C', debug: 'v' }, { st: 125, permutar: false });
    for (const k of resto.o._orden) { if (k === 'u') (o._u ??= []).push(resto.o.u); else o[k] = resto.o[k]; }
    op = resto.op;
  }
  if (op[0] === '-') { o.i = true; op = op.slice(1); }
  const v = (t) => { if (o.v) u.err(t + '\n'); };
  if (o.v) for (const t of depura) v(t);
  let ent = o.i ? [] : P.entorno().map(([k, x]) => [k, x]);
  if (o.i) v('clearing environment');
  for (const n of o._u ?? []) {
    if (n === '' || n.includes('=')) falla(`cannot unset '${n}': Invalid argument`, 125);
    v(`unsetting: '${n}'`);
    ent = ent.filter(([k]) => k !== n);
  }
  let k = 0;
  for (; k < op.length && op[k].includes('='); k++) {
    const i = op[k].indexOf('=');
    const n = op[k].slice(0, i), x = op[k].slice(i + 1);
    v(`setting:   '${op[k]}'`);
    const e = ent.find(([kk]) => kk === n);
    if (e) e[1] = x; else ent.push([n, x]);
  }
  const cmd = op.slice(k);
  if (!cmd.length) {
    if (o.C !== undefined) falla("must specify command with --chdir (-C)\nTry 'env --help' for more information.", 125);
    for (const [n, x] of ent) u.out(`${n}=${x}${o[0] ? '\0' : '\n'}`);
    return u.st(0);
  }
  if (o[0]) falla("cannot specify --null (-0) with command\nTry 'env --help' for more information.", 125);
  let cwd = null;
  if (o.C !== undefined) {
    const nd = u.fs.get(u.ruta(o.C));
    if (nd?.t !== 'd') falla(`cannot change directory to '${o.C}': ${nd ? 'Not a directory' : 'No such file or directory'}`, 125);
    cwd = u.ruta(o.C);
    v(`change dir: '${o.C}'`);
  }
  v(`executing: '${cmd[0]}'`);
  cmd.forEach((x, i) => v(`   arg[${i}]= '${x}'`));
  const r = yield* P.ejecutar(cmd, { entorno: ent, cwd });
  if (noEjecutada(u, r, cmd[0], (c, m) => `'${c}': ${m}`)) return;
  u.st(r.st);
};
// las palabras de env -S: espacios, comillas simples y dobles, \ (y \_ es un espacio), \c acaba
function partirS(s) {
  const out = [];
  let w = null, i = 0;
  const pon = (c) => { w = (w ?? '') + c; };
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\n') { if (w !== null) out.push(w); w = null; i++; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); if (j < 0) return null; pon(s.slice(i + 1, j)); i = j + 1; continue; }
    if (c === '"') {
      let j = i + 1, t = '';
      for (; j < s.length && s[j] !== '"'; j++) { if (s[j] === '\\' && j + 1 < s.length) { j++; t += { n: '\n', t: '\t', _: ' ' }[s[j]] ?? s[j]; } else t += s[j]; }
      if (j >= s.length) return null;
      pon(t); i = j + 1; continue;
    }
    if (c === '\\' && i + 1 < s.length) { const d = s[i + 1]; if (d === 'c') break; pon({ n: '\n', t: '\t', _: ' ' }[d] ?? d); i += 2; continue; }
    pon(c); i++;
  }
  if (w !== null) out.push(w);
  return out;
}

SISTEMA.printenv = function* (u, args) {
  const { o, op } = getopt(u, args, { '0': true, help: true, version: true }, { null: '0', help: 'help', version: 'version' }, { st: 2 });
  if (ayudaVersion(u, o, 'printenv [OPTION]... [VARIABLE]...')) return;
  const ent = u.proc.entorno(), fin = o[0] ? '\0' : '\n';
  if (!op.length) { for (const [k, v] of ent) u.out(`${k}=${v}${fin}`); return u.st(0); }
  let st = 0;
  for (const x of op) {
    const e = x.includes('=') ? null : ent.find(([k]) => k === x);
    if (e) u.out(e[1] + fin); else st = 1;
  }
  u.st(st);
};

// ---------------------------------------------------------------- less y more
// Sin una terminal que pagine (la de la sesión no lo hace todavía), las dos sacan el texto como cat: less tal
// cual, more con una cabecera por fichero (como util-linux cuando la salida no es una terminal)
// las opciones largas de less (vale una abreviatura sin ambigüedad); una que no existe se avisa y se sigue
const LARGAS_LESS = ('help version quit-at-eof QUIT-AT-EOF quit-if-one-screen no-init chop-long-lines RAW-CONTROL-CHARS raw-control-chars LINE-NUMBERS ' +
  'line-numbers ignore-case IGNORE-CASE squeeze-blank-lines tabs window shift prompt pattern tag log-file LOG-FILE lesskey-file lesskey-src ' +
  'lesskey-content buffers auto-buffers clear-screen CLEAR-SCREEN dumb hilite-search HILITE-SEARCH hilite-unread HILITE-UNREAD jump-target ' +
  'long-prompt LONG-PROMPT no-keypad follow-name mouse MOUSE no-histdups no-number-headers no-search-headers no-vbell redraw-on-quit rscroll ' +
  'save-marks search-options status-column status-col-width use-backslash use-color wheel-lines wordwrap header incsearch line-num-width ' +
  'match-shift exit-follow-on-close file-size show-preproc-errors silent SILENT tilde UNDERLINE-SPECIAL quotes proc-backspace proc-tab ' +
  'proc-return intr color autosave form-feed no-edit-warn modelines no-paste search-header cmd').split(' ');
function* paginar(u, args, more) {
  const P = u.proc;
  const fs = [];
  let fin = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (!fin && a === '--') { fin = true; continue; }
    if (!fin && a === '--help') { u.out(more ? '\nUsage:\n more [options] <file>...\n' : 'Usage: less [options] [file]...\n'); return u.st(0); }
    if (!fin && (a === '--version' || (!more && a === '-V'))) { u.out(more ? 'more from util-linux 2.41\n' : 'less 679\n'); return u.st(0); }
    if (!fin && !more && a.startsWith('--')) {
      const n = a.slice(2).split('=')[0];
      if (!LARGAS_LESS.includes(n) && LARGAS_LESS.filter((x) => x.startsWith(n)).length !== 1) u.err(`There is no --${n} option ("less --help" for help)\n`);
      continue;
    }
    if (!fin && a.length > 1 && (a[0] === '-' || a[0] === '+')) {
      // opciones con valor que van en la palabra siguiente
      if (!more && /^-[bhjkoOpPtTxyz#]$/.test(a)) k++;
      if (more && a === '-n') k++;
      continue;
    }
    fs.push(a);
  }
  if (!fs.length) { u.out(u.entrada()); return u.st(0); }
  const cabecera = more && (fs.length > 1 || !P.tty.salida);
  let st = more ? 0 : 1, alguno = false, usada = false;   // la entrada se lee una vez
  if (more && !P.tty.entrada) { const e = u.entrada(); usada = true; if (e) u.out(e); }
  for (const f of fs) {
    if (f === '-') { if (!usada) u.out(u.entrada()); usada = true; alguno = true; continue; }
    const nd = u.fs.get(u.ruta(f));
    if (!nd) { u.err(more ? `more: cannot open ${f}: No such file or directory\n` : `${f}: No such file or directory\n`); continue; }
    if (nd.t === 'd') { if (more) u.out(`\n*** ${f}: directory ***\n\n`); else u.err(`${f} is a directory\n`); continue; }
    if (cabecera) u.out(`::::::::::::::\n${f}\n::::::::::::::\n`);
    if (nd.t === 'c') { if (nd.dev !== 'null') falla(`${f}: endless input`); alguno = true; continue; }
    yield* u.correr(['cat', u.ruta(f)]);
    alguno = true;
  }
  u.st(more || alguno ? 0 : st);
}
SISTEMA.less = function* (u, args) { yield* paginar(u, args, false); };
SISTEMA.more = function* (u, args) { yield* paginar(u, args, true); };
