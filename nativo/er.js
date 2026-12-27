// Expresiones regulares para la GPU (sed, awk): grupos, alternativas, repeticiones {m,n}, clases.
//
// Se compilan a un autómata de Glushkov (una posición por cada conjunto de bytes; como mucho 64): la
// GPU lo sigue con máscaras de bits y así encuentra el emparejamiento más a la izquierda y más largo
// (el de POSIX). Si hacen falta los grupos (\1 en sed), además un programa de vuelta atrás que, sabiendo
// dónde empieza y acaba, reparte el texto entre los grupos.
//
// En los argumentos (palabras), desde R:
//   0 posiciones, 1 banderas (1 ^, 2 $, 4 vale vacía), 2-3 primeras, 4-5 últimas, 6 dónde está el
//   programa (desde R; 0 si no hay), 7 grupos, 8-15 los bytes con que puede empezar,
//   16 + 10·p: por posición, sus bytes (8) y las que pueden seguirla (2)
//   programa: 4 palabras por instrucción: 1 byte de p · 2 repetir p (mín, máx) · 3 probar x y si no y ·
//   4 saltar · 5 guardar posición en el hueco k · 6 fin (tiene que acabar donde se sabe)
import { falla, nativoNo, enc, aBytes } from './comun.js';

const INF = 0xffffffff;
const CLASES = {
  alpha: (c) => /[A-Za-z]/.test(c), digit: (c) => /[0-9]/.test(c), alnum: (c) => /[A-Za-z0-9]/.test(c),
  upper: (c) => /[A-Z]/.test(c), lower: (c) => /[a-z]/.test(c), space: (c) => /[ \t\n\r\f\v]/.test(c),
  blank: (c) => c === ' ' || c === '\t', punct: (c) => /[!-/:-@[-`{-~]/.test(c), print: (c) => c >= ' ' && c <= '~',
  graph: (c) => c > ' ' && c <= '~', cntrl: (c) => c < ' ' || c === '\x7f', xdigit: (c) => /[0-9A-Fa-f]/.test(c),
};
export function claseBytes(nombre) {
  const f = CLASES[nombre];
  if (!f) falla('invalid character class', 2);
  const r = [];
  for (let b = 0; b < 128; b++) if (f(String.fromCharCode(b))) r.push(b);
  return r;
}
const todos = (menos = 10) => { const s = new Set(); for (let b = 0; b < 256; b++) if (b !== menos) s.add(b); return s; };

// ---------------------------------------------------------------- de texto a árbol
// Nodos: {t:'c', set} · {t:'cat', xs} · {t:'alt', xs} · {t:'rep', x, min, max} · {t:'g', x, k} · {t:'^'} · {t:'$'} · {t:'e'}
function analizar(pat, { ere, awk }) {
  const b = typeof pat === 'string' ? [...aBytes(pat)] : pat;
  let i = 0, ngr = 0;
  const n = b.length;
  const ch = (k = i) => (k < n ? b[k] : -1);
  const esBS = (c) => ch() === 92 && ch(i + 1) === c;
  const finRama = () => i >= n || (ere ? ch() === 124 || ch() === 41 : esBS(124) || esBS(41));

  function intervalo() {   // tras '{' (o '\{'): {m}, {m,}, {m,n}
    let j = i, m = '', M = '', coma = false;
    while (j < n && b[j] >= 48 && b[j] <= 57) m += String.fromCharCode(b[j++]);
    if (b[j] === 44) { coma = true; j++; while (j < n && b[j] >= 48 && b[j] <= 57) M += String.fromCharCode(b[j++]); }
    const cierre = ere ? b[j] === 125 : b[j] === 92 && b[j + 1] === 125;
    if (!cierre || (!m && !(awk && coma))) return null;
    i = j + (ere ? 1 : 2);
    const min = m ? +m : 0, max = coma ? (M ? +M : INF) : min;
    if (max < min) falla('Invalid range end', 2);
    if (min > 255 || (max !== INF && max > 255)) falla('Regular expression too big', 2);
    return { min, max };
  }

  function corchete() {   // tras '['
    let neg = false;
    if (ch() === 94) { neg = true; i++; }
    const s = new Set();
    let primero = true;
    while (i < n && (ch() !== 93 || primero)) {
      primero = false;
      if (ch() === 91 && (ch(i + 1) === 58 || ch(i + 1) === 46 || ch(i + 1) === 61)) {
        const tipo = ch(i + 1);
        let k = i + 2;
        while (k + 1 < n && !(b[k] === tipo && b[k + 1] === 93)) k++;
        if (k + 1 >= n) falla('Unmatched [, [^, [:, [., or [=', 2);
        const nombre = String.fromCharCode(...b.slice(i + 2, k));
        if (tipo !== 58) nativoNo(`[${String.fromCharCode(tipo)}${nombre}${String.fromCharCode(tipo)}]`);
        for (const x of claseBytes(nombre)) s.add(x);
        i = k + 2;
        continue;
      }
      let a = ch();
      if (awk && a === 92 && i + 1 < n) { a = escAwk(b[i + 1]); i += 2; } else i++;
      if (ch() === 45 && i + 1 < n && ch(i + 1) !== 93) {
        let z = ch(i + 1); i += 2;
        if (awk && z === 92 && i < n) { z = escAwk(b[i]); i++; }
        if (z < a) falla('Invalid range end', 2);
        for (let x = a; x <= z; x++) s.add(x);
      } else s.add(a);
    }
    if (i >= n) falla('unterminated address regex', 2);
    i++;
    if (!neg) return s;
    const r = new Set();
    for (let x = 0; x < 256; x++) if (!s.has(x) && x !== 10) r.add(x);
    return r;
  }

  function escAwk(c) { return { 110: 10, 116: 9, 114: 13, 102: 12, 118: 11, 97: 7, 98: 8, 47: 47 }[c] ?? c; }

  function atomo(alPrincipio) {
    const c = ch();
    if (c === 46) { i++; return { t: 'c', set: todos() }; }
    if (c === 91) { i++; return { t: 'c', set: corchete() }; }
    if (c === 94 && (ere || alPrincipio)) { i++; return { t: '^' }; }
    if (c === 36) {
      const alFinal = i + 1 >= n || (ere ? true : (b[i + 1] === 92 && (b[i + 2] === 41 || b[i + 2] === 124)));
      if (ere || alFinal) { i++; return { t: '$' }; }
    }
    if (ere && c === 40) {
      i++;
      const k = ++ngr;
      const x = alternativas();
      if (ch() !== 41) falla('Unmatched ( or \\(', 2);
      i++;
      return { t: 'g', x, k };
    }
    if (c === 92 && i + 1 < n) {
      const d = b[i + 1];
      i += 2;
      if (!ere && d === 40) {
        const k = ++ngr;
        const x = alternativas();
        if (!esBS(41)) falla('Unmatched ( or \\(', 2);
        i += 2;
        return { t: 'g', x, k };
      }
      if (d >= 49 && d <= 57) nativoNo('back-references (\\1) in the expression');
      const L = String.fromCharCode(d);
      if ('<>bB`\''.includes(L)) nativoNo(`\\${L} in an expression`);
      if (L === 'w' || L === 'W' || L === 's' || L === 'S') {
        const base = new Set(L.toLowerCase() === 'w' ? [...claseBytes('alnum'), 95] : claseBytes('space'));
        if (L === 'w' || L === 's') return { t: 'c', set: base };
        const r = new Set(); for (let x = 0; x < 256; x++) if (!base.has(x)) r.add(x);
        return { t: 'c', set: r };
      }
      if (awk) return { t: 'c', set: new Set([escAwk(d)]) };
      if (L === 'n') return { t: 'c', set: new Set([10]) };
      if (L === 't') return { t: 'c', set: new Set([9]) };
      return { t: 'c', set: new Set([d]) };
    }
    i++;
    return { t: 'c', set: new Set([c]) };
  }

  function cuantificadores(x) {
    for (;;) {
      const c = ch();
      if (c === 42) { i++; x = { t: 'rep', x, min: 0, max: INF }; continue; }
      if (ere && (c === 43 || c === 63)) { i++; x = { t: 'rep', x, min: c === 43 ? 1 : 0, max: c === 43 ? INF : 1 }; continue; }
      if (!ere && (esBS(43) || esBS(63))) { const m = ch(i + 1) === 43; i += 2; x = { t: 'rep', x, min: m ? 1 : 0, max: m ? INF : 1 }; continue; }
      if ((ere && c === 123) || (!ere && esBS(123))) {
        const guarda = i;
        i += ere ? 1 : 2;
        const r = intervalo();
        if (!r) { if (!ere) falla('Invalid preceding regular expression', 2); i = guarda; return x; }
        x = { t: 'rep', x, min: r.min, max: r.max };
        continue;
      }
      return x;
    }
  }

  function rama() {
    const xs = [];
    const inicio = i;
    while (!finRama()) {
      const alPrincipio = i === inicio;
      // '*' al principio (o tras ^) es un carácter más
      if (ch() === 42 && (xs.length === 0 || (xs.length === 1 && xs[0].t === '^'))) { i++; xs.push(cuantificadores({ t: 'c', set: new Set([42]) })); continue; }
      const a = atomo(alPrincipio);
      xs.push(a.t === '^' || a.t === '$' ? a : cuantificadores(a));
    }
    return xs.length === 1 ? xs[0] : { t: 'cat', xs };
  }

  function alternativas() {
    const xs = [rama()];
    while (ere ? ch() === 124 : esBS(124)) { i += ere ? 1 : 2; xs.push(rama()); }
    return xs.length === 1 ? xs[0] : { t: 'alt', xs };
  }

  const arbol = alternativas();
  if (i < n) falla(ere ? 'Unmatched ) or \\)' : 'Unmatched ) or \\)', 2);
  return { arbol, ngr };
}

// ^ solo al principio y $ solo al final de todo
function anclas(arbol) {
  let ini = false, fin = false;
  let xs = arbol.t === 'cat' ? [...arbol.xs] : [arbol];
  if (xs[0]?.t === '^') { ini = true; xs.shift(); }
  if (xs.length && xs[xs.length - 1].t === '$') { fin = true; xs.pop(); }
  const mirar = (x) => {
    if (x.t === '^' || x.t === '$') nativoNo('^ or $ in the middle of an expression');
    if (x.xs) x.xs.forEach(mirar);
    if (x.x) mirar(x.x);
  };
  xs.forEach(mirar);
  return { arbol: xs.length === 1 ? xs[0] : xs.length ? { t: 'cat', xs } : { t: 'e' }, ini, fin };
}

// Las repeticiones con límites se despliegan: x{2,4} = x x x? x?
function desplegar(x) {
  switch (x.t) {
    case 'cat': case 'alt': return { t: x.t, xs: x.xs.map(desplegar) };
    case 'g': return { t: 'g', k: x.k, x: desplegar(x.x) };
    case 'rep': {
      const y = desplegar(x.x);
      if (x.min === 0 && (x.max === INF || x.max === 1)) return { t: x.max === INF ? 'star' : 'opt', x: y };
      const xs = [];
      for (let k = 0; k < x.min; k++) xs.push(clonar(y));
      if (x.max === INF) xs.push({ t: 'star', x: clonar(y) });
      else for (let k = x.min; k < x.max; k++) xs.push({ t: 'opt', x: clonar(y) });
      return xs.length === 1 ? xs[0] : xs.length ? { t: 'cat', xs } : { t: 'e' };
    }
    default: return x;
  }
}
const clonar = (x) => JSON.parse(JSON.stringify(x, (k, v) => (v instanceof Set ? { __set: [...v] } : v)), (k, v) => (v && v.__set ? new Set(v.__set) : v));

// ---------------------------------------------------------------- Glushkov
function glushkov(arbol) {
  const pos = [];   // conjuntos
  const sig = [];   // Set de posiciones que pueden seguir
  function f(x) {
    switch (x.t) {
      case 'c': { const p = pos.length; pos.push(x.set); sig.push(new Set()); x.p = p; return { nul: false, pr: new Set([p]), ul: new Set([p]) }; }
      case 'e': return { nul: true, pr: new Set(), ul: new Set() };
      case 'g': return f(x.x);
      case 'cat': {
        let r = { nul: true, pr: new Set(), ul: new Set() };
        for (const y of x.xs) {
          const s = f(y);
          for (const l of r.ul) for (const q of s.pr) sig[l].add(q);
          r = { nul: r.nul && s.nul, pr: r.nul ? new Set([...r.pr, ...s.pr]) : r.pr, ul: s.nul ? new Set([...r.ul, ...s.ul]) : s.ul };
        }
        return r;
      }
      case 'alt': {
        const r = { nul: false, pr: new Set(), ul: new Set() };
        for (const y of x.xs) { const s = f(y); r.nul ||= s.nul; s.pr.forEach((q) => r.pr.add(q)); s.ul.forEach((q) => r.ul.add(q)); }
        return r;
      }
      case 'star': { const s = f(x.x); for (const l of s.ul) for (const q of s.pr) sig[l].add(q); return { nul: true, pr: s.pr, ul: s.ul }; }
      case 'opt': { const s = f(x.x); return { nul: true, pr: s.pr, ul: s.ul }; }
      default: throw new Error('nodo ' + x.t);
    }
  }
  const r = f(arbol);
  return { pos, sig, ...r };
}

// ---------------------------------------------------------------- programa de vuelta atrás (grupos)
function programa(arbol) {
  const P = [];
  const emit = (op, x = 0, y = 0, z = 0) => { P.push([op, x, y, z]); return P.length - 1; };
  function g(x) {
    switch (x.t) {
      case 'c': emit(1, x.p); return;
      case 'e': return;
      case 'g': emit(5, 2 * x.k); g(x.x); emit(5, 2 * x.k + 1); return;
      case 'cat': x.xs.forEach(g); return;
      case 'alt': {
        const saltos = [];
        x.xs.forEach((y, k) => {
          if (k < x.xs.length - 1) {
            const s = emit(3);
            P[s][1] = P.length;
            g(y);
            saltos.push(emit(4));
            P[s][2] = P.length;
          } else g(y);
        });
        for (const s of saltos) P[s][1] = P.length;
        return;
      }
      case 'star': case 'opt':
        if (x.x.t === 'c') { emit(2, x.x.p, 0, x.t === 'star' ? INF : 1); return; }
        if (x.t === 'opt') { const s = emit(3); P[s][1] = P.length; g(x.x); P[s][2] = P.length; return; }
        {
          const L = emit(3);
          P[L][1] = P.length;
          g(x.x);
          emit(4, L);
          P[L][2] = P.length;
        }
        return;
      default: throw new Error('nodo ' + x.t);
    }
  }
  g(arbol);
  emit(6);
  return P;
}

// ---------------------------------------------------------------- todo junto
// Devuelve las palabras para los argumentos (ver arriba) y cuántos grupos tiene
// centinela: la línea va entre dos '\n' (grep -w -x, ^ y $ en medio): ^ y $ son ese '\n'; con linea
// (-x), la expresión va entre los dos; con palabra (-w), entre dos bytes que no son de palabra
// bordes (grep, con centinela): \b o \< al principio y \b o \> al final de la expresión, si lo que empareja
// empieza (acaba) por letras: un byte que no es de palabra a ese lado (en grep -o no se escribe)
export function compilarRE(pat, { ere = false, icase = false, grupos = false, awk = false, centinela = false, palabra = false, linea = false, bordes = false } = {}) {
  let bi = false, bf = false;
  if (bordes && centinela && typeof pat === 'string') {
    if (/^\\[b<]/.test(pat)) { bi = true; pat = pat.slice(2); }
    const m = /(\\+)[b>]$/.exec(pat);
    if (m && m[1].length % 2 === 1) { bf = true; pat = pat.slice(0, -2); }
  }
  const a = analizar(pat, { ere, awk });
  let arbol, ini = false, fin = false;
  if (centinela) {
    const NL = () => ({ t: 'c', set: new Set([10]) });
    const cambiar = (x) => {
      if (x.t === '^' || x.t === '$') return NL();
      if (x.xs) x.xs = x.xs.map(cambiar);
      if (x.x) x.x = cambiar(x.x);
      return x;
    };
    arbol = cambiar(a.arbol);
    if (linea) arbol = { t: 'cat', xs: [NL(), arbol, NL()] };
    else if (palabra) {
      const pal = new Set([...claseBytes('alnum'), 95]);
      const borde = () => { const s = new Set(); for (let x = 0; x < 256; x++) if (!pal.has(x)) s.add(x); return { t: 'c', set: s }; };
      arbol = { t: 'cat', xs: [borde(), arbol, borde()] };
    } else if (bi || bf) {
      const pal = new Set([...claseBytes('alnum'), 95]);
      const Gi = glushkov(desplegar(structuredClone(arbol)));
      const dePalabra = (ps) => [...ps].every((p) => [...Gi.pos[p]].every((x) => pal.has(x)));
      if (Gi.nul || (bi && !dePalabra(Gi.pr)) || (bf && !dePalabra(Gi.ul))) nativoNo('\\b next to something that is not a letter');
      const borde = () => { const s = new Set(); for (let x = 0; x < 256; x++) if (!pal.has(x)) s.add(x); return { t: 'c', set: s }; };
      arbol = { t: 'cat', xs: [...(bi ? [borde()] : []), arbol, ...(bf ? [borde()] : [])] };
    }
  } else ({ arbol, ini, fin } = anclas(a.arbol));
  const d = desplegar(arbol);
  const G = glushkov(d);
  const np = G.pos.length;
  if (np > 64) nativoNo('such a long expression (more than 64 pieces)');
  if (icase) for (const s of G.pos) for (const x of [...s]) {
    if (x >= 65 && x <= 90) s.add(x + 32); else if (x >= 97 && x <= 122) s.add(x - 32);
  }
  const prog = grupos ? programa(d) : null;
  const w = new Uint32Array(16 + 10 * np + (prog ? 4 * prog.length : 0));
  const mascara = (set, k) => { for (const p of set) w[k + (p >> 5)] |= 1 << (p & 31); };
  w[0] = np;
  w[1] = (ini ? 1 : 0) | (fin ? 2 : 0) | (G.nul ? 4 : 0);
  mascara(G.pr, 2);
  mascara(G.ul, 4);
  w[6] = prog ? 16 + 10 * np : 0;
  w[7] = a.ngr;
  for (const p of G.pr) for (const x of G.pos[p]) w[8 + (x >> 5)] |= 1 << (x & 31);
  G.pos.forEach((s, p) => {
    const k = 16 + 10 * p;
    for (const x of s) w[k + (x >> 5)] |= 1 << (x & 31);
    mascara(G.sig[p], k + 8);
  });
  if (prog) prog.forEach((ins, k) => w.set(ins.map((v) => v >>> 0), 16 + 10 * np + 4 * k));
  return { palabras: w, ngr: a.ngr, bordes: (bi ? 1 : 0) + (bf ? 1 : 0) };
}
