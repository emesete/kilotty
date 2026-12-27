// Las opciones de las órdenes de la GPU que la GPU todavía no hace (fase 3 del plan): la versión completa en
// el anfitrión. La shell manda aquí una orden de ORDENES (shell.js) cuando, al planearla, dice «todavía no lo
// hace la versión nativa» (nativoNo); lo que la GPU sí hace sigue en la GPU.
// Cada orden es un generador como los de utiles.js: function* (u, args). utiles.js junta este mapa con los
// suyos (al final: estas mandan).
import { opts, bytes, latin1 } from './utiles.js';
import { falla, aTexto } from './comun.js';
import { sedAnf, reSed } from './sed.js';

const deLatin1 = (s) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
const salida = (u, s) => u.out(aTexto(deLatin1(s)));   // latin1 → los bytes, tal cual

// ---------------------------------------------------------------- tac (-b, -r, -s)
function* tac(u, args) {
  const { o, op } = opts(u, args, { b: 1, r: 1, s: 'valor' }, { before: 'b', regex: 'r', separator: 's' });
  const sep = o.s ?? '\n';
  if (sep === '' && o.r) falla('separator cannot be empty');   // sin -r, vacío: cada fichero sale tal cual
  let re = null;
  if (o.r) { try { re = new RegExp(reSed(latin1(new TextEncoder().encode(sep)), false), 'gs'); } catch { falla(`${sep}: invalid regular expression`); } }
  const sepL = latin1(new TextEncoder().encode(sep));
  let st = 0, out = '';
  for (const f of op.length ? op : ['-']) {
    const b = yield* bytes(u, f, { msg: (x, m) => `tac: failed to open '${x}' for reading: ${m}\n` });
    if (b === null) { st = 1; continue; }
    const t = latin1(b);
    // los separadores: [inicio, fin) de cada uno
    const seps = [];
    if (re) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(t)) !== null) { if (m[0] === '') { re.lastIndex++; continue; } seps.push([m.index, m.index + m[0].length]); }
    } else if (sepL) for (let i = t.indexOf(sepL); i >= 0; i = t.indexOf(sepL, i + sepL.length)) seps.push([i, i + sepL.length]);
    const trozos = [];
    if (!o.b) {   // el separador va detrás de cada trozo; lo que queda al final sin él sale primero
      let a = 0;
      for (const [, e] of seps) { trozos.push(t.slice(a, e)); a = e; }
      out += t.slice(a);
      for (let k = trozos.length - 1; k >= 0; k--) out += trozos[k];
    } else {      // delante: lo que hay antes del primero sale al final
      for (let k = 0; k < seps.length; k++) trozos.push(t.slice(seps[k][0], k + 1 < seps.length ? seps[k + 1][0] : t.length));
      for (let k = trozos.length - 1; k >= 0; k--) out += trozos[k];
      out += t.slice(0, seps.length ? seps[0][0] : t.length);
    }
  }
  salida(u, out);
  return u.st(st);
}

// ---------------------------------------------------------------- tr (entero: -t, [c*n], [=c=]…)
const CLASES_TR = {
  alnum: (c) => /[A-Za-z0-9]/.test(c), alpha: (c) => /[A-Za-z]/.test(c), blank: (c) => c === ' ' || c === '\t',
  cntrl: (c) => c < ' ' || c === '\x7f', digit: (c) => /[0-9]/.test(c), graph: (c) => c > ' ' && c <= '~',
  lower: (c) => /[a-z]/.test(c), print: (c) => c >= ' ' && c <= '~', punct: (c) => /[!-/:-@[-`{-~]/.test(c),
  space: (c) => /[ \t\n\r\f\v]/.test(c), upper: (c) => /[A-Z]/.test(c), xdigit: (c) => /[0-9A-Fa-f]/.test(c),
};
// Un conjunto de tr → lista de piezas: {cs: [códigos]} o {rep: código, n: veces (0: rellenar)}
function piezasTr(s, dos) {
  const r = [];
  let i = 0;
  const esc = (k) => {   // [código, siguiente]
    if (s[k] !== '\\') return [s.charCodeAt(k), k + 1];
    if (k + 1 >= s.length) return [92, k + 1];
    const c = s[k + 1];
    const m = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '\\': 92 }[c];
    if (m !== undefined) return [m, k + 2];
    if (/[0-7]/.test(c)) {
      let j = k + 1, v = 0;
      while (j < s.length && j < k + 4 && /[0-7]/.test(s[j]) && v * 8 + (s.charCodeAt(j) - 48) < 256) { v = v * 8 + s.charCodeAt(j) - 48; j++; }
      return [v, j];
    }
    return [s.charCodeAt(k + 1), k + 2];
  };
  while (i < s.length) {
    if (s[i] === '[') {
      if (s[i + 1] === ':') {
        const k = s.indexOf(':]', i + 2);
        if (k > 0) {
          const nom = s.slice(i + 2, k);
          if (!CLASES_TR[nom]) falla(`invalid character class '${nom}'`);
          const cs = [];
          for (let b = 0; b < 256; b++) if (CLASES_TR[nom](String.fromCharCode(b))) cs.push(b);
          r.push({ cs, clase: nom });
          i = k + 2;
          continue;
        }
      }
      if (s[i + 1] === '=') {
        const [c, j] = esc(i + 2);
        if (s[j] === '=' && s[j + 1] === ']') { r.push({ cs: [c] }); i = j + 2; continue; }
      }
      if (i + 2 < s.length) {
        const [c, j] = esc(i + 1);
        if (s[j] === '*') {
          const k = s.indexOf(']', j + 1);
          const num = k > 0 ? s.slice(j + 1, k) : null;
          if (num !== null && /^\d*$/.test(num)) {
            if (!dos) falla('the [c*] repeat construct may not appear in string1');
            const n = num === '' ? 0 : num[0] === '0' ? parseInt(num, 8) : parseInt(num, 10);
            if (Number.isNaN(n) || (num[0] === '0' && /[89]/.test(num))) falla(`invalid repeat count '${num}' in [c*n] construct`);
            r.push({ rep: c, n });
            i = k + 1;
            continue;
          }
        }
      }
    }
    const [a, j] = esc(i);
    if (s[j] === '-' && j + 1 < s.length) {
      const [z, k] = esc(j + 1);
      if (z < a) falla(`range-endpoints of '${String.fromCharCode(a)}-${String.fromCharCode(z)}' are in reverse collating sequence order`);
      const cs = [];
      for (let x = a; x <= z; x++) cs.push(x);
      r.push({ cs });
      i = k;
      continue;
    }
    r.push({ cs: [a] });
    i = j;
  }
  return r;
}
function* tr(u, args) {
  const { o, op } = opts(u, args, { c: 1, C: 1, d: 1, s: 1, t: 1 }, { complement: 'c', delete: 'd', 'squeeze-repeats': 's', 'truncate-set1': 't' });
  const comp = o.c || o.C;
  if (!op.length) falla("missing operand\nTry 'tr --help' for more information.");
  const dos = op.length >= 2;
  if (o.d && !o.s && dos) falla(`extra operand '${op[1]}'\nOnly one string may be given when deleting without squeezing repeats.\nTry 'tr --help' for more information.`);
  if (op.length > 2) falla(`extra operand '${op[2]}'\nTry 'tr --help' for more information.`);
  if (!o.d && !o.s && !dos) falla(`missing operand after '${op[0]}'\nTwo strings must be given when translating.\nTry 'tr --help' for more information.`);
  if (o.d && o.s && !dos) falla(`missing operand after '${op[0]}'\nTwo strings must be given when both deleting and squeezing repeats.\nTry 'tr --help' for more information.`);
  const L = (x) => latin1(new TextEncoder().encode(x));
  const p1 = piezasTr(L(op[0]), false);
  let s1 = p1.flatMap((p) => p.cs);
  if (comp) { const h = new Set(s1); s1 = []; for (let b = 0; b < 256; b++) if (!h.has(b)) s1.push(b); }
  const traducir = dos && !o.d;
  let s2 = [];
  if (dos) {
    const p2 = piezasTr(L(op[1]), true);
    if (traducir) {
      for (const p of p2) if (p.clase && p.clase !== 'upper' && p.clase !== 'lower') falla("when translating, the only character classes that may appear in string2 are 'upper' and 'lower'");
      const fijos = p2.reduce((a, p) => a + (p.cs ? p.cs.length : p.n), 0);
      const relleno = p2.filter((p) => p.rep !== undefined && p.n === 0);
      if (relleno.length > 1) falla('only one [c*] repeat construct may appear in string2');
      for (const p of p2) {
        if (p.cs) s2.push(...p.cs);
        else for (let k = 0, n = p.n || Math.max(0, s1.length - fijos); k < n; k++) s2.push(p.rep);
      }
    } else s2 = p2.flatMap((p) => (p.cs ? p.cs : Array(p.n || 1).fill(p.rep)));
  }
  if (traducir) {
    if (o.t) s1 = s1.slice(0, s2.length);
    else if (!s2.length && s1.length) falla('when not truncating set1, string2 must be non-empty');
    while (s2.length < s1.length) s2.push(s2[s2.length - 1]);
  }
  const mapa = new Uint16Array(256).map((_, k) => k);
  if (traducir) s1.forEach((b, k) => { mapa[b] = s2[k]; });
  const borrar = new Uint8Array(256), apretar = new Uint8Array(256);
  if (o.d) for (const b of s1) borrar[b] = 1;
  if (o.s) for (const b of o.d || traducir ? s2 : s1) apretar[b] = 1;
  const b = u.entradaBytes();
  const out = new Uint8Array(b.length);
  let n = 0, ant = -1;
  for (let k = 0; k < b.length; k++) {
    if (borrar[b[k]]) continue;
    const c = mapa[b[k]];
    if (apretar[c] && c === ant) continue;
    out[n++] = c;
    ant = c;
  }
  u.out(aTexto(out.subarray(0, n)));
  return u.st(0);
}

export const OPCIONES = { sed: sedAnf, tac, tr };
