// Bucles de la shell sin el intérprete de cada sesión (los usa directa(), en bash.js).
//
// - `… | while read a b; do echo …; done | …` se traduce a un programa de awk para la GPU (la orden interna
//   `nativo-leer`, el awk de siempre con dos funciones más): una tubería más, que va en bloque como las otras.
//   Dentro de una tubería el bucle es un subshell: sus variables no salen de ahí, así que no hay nada que
//   devolver a la shell.
//
// Lo traducido tiene que dar exactamente lo mismo que el intérprete. Lo que depende de los datos y no se
// traduce igual lo comprueba el programa en cada línea y, si lo encuentra, llama a __nat_irregular(): la
// GPU lo marca (estado 242) y esa sesión repite la tubería con el intérprete, sin que salga nada de esta vez
// (shell.js, ronda). Lo que se comprueba:
//   - la última línea sin salto: read no la da (el bucle acaba sin hacerla), así que se salta;
//   - sin -r, una barra invertida (read la quita o junta líneas);
//   - un NUL (read lo quita);
//   - con ${#v}, bytes que no son ASCII (el intérprete cuenta caracteres);
//   - una variable sin comillas con *, ? o [ (buscaría ficheros), o con tabuladores o espacios seguidos
//     cuando es el resto de la línea (se partiría y echo lo juntaría con un espacio);
//   - con varias variables, más campos que variables si se usa la última (el resto de la línea);
//   - con una sola y varias palabras, blancos al principio o al final (read los quita);
//   - lo que echo tomaría por opciones (-n, -e, -E…) en la primera palabra.

import { compilaInterno } from './awk.js';

const NOMBRE_VAR = /^[a-z_][a-z0-9_]*$/;   // las de minúsculas: ninguna es especial para bash
const cad = (s) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
const IRREGULAR = '__nat_irregular()';

// un simple sin nada raro: read u echo con sus palabras
const simple = (c) => c && c.t === 'simple' && !c.redir.length && c.pals.length > 0;
const litDe = (w) => (w.length === 1 && w[0].t === 'lit' && !/[*?[{~$`\\'"]/.test(w[0].v) ? w[0].v : null);
const parSolo = (x) => Object.keys(x).every((k) => k === 't' || k === 'n' || k === 'largo');

// La única tubería de una lista (cond o cuerpo de una línea): sus órdenes, o null
function ordenes(l) {
  if (l?.t !== 'lista') return null;
  const out = [];
  for (const it of l.items) {
    if (it.fondo || it.ao.length !== 1) return null;
    const { tub } = it.ao[0];
    if (tub.neg || tub.time !== undefined || tub.cmds.length !== 1) return null;
    out.push(tub.cmds[0]);
  }
  return out;
}

// `while read …; do …; done` → { argv, nombres } o null
export function traducirLeer(c) {
  if (c.t !== 'mientras' || c.hasta || c.redir.length) return null;
  const cond = ordenes(c.cond), cuerpo = ordenes(c.cuerpo);
  if (!cond || cond.length !== 1 || !cuerpo || !cuerpo.length) return null;
  const rd = cond[0];
  if (!simple(rd) || litDe(rd.pals[0]) !== 'read') return null;
  // IFS= read: sin partir ni quitar espacios
  let sinIfs = false;
  if (rd.asig.length) {
    if (rd.asig.length !== 1 || rd.asig[0].n !== 'IFS' || rd.asig[0].idx !== null || rd.asig[0].mas || rd.asig[0].v.length) return null;
    sinIfs = true;
  }
  let r = false, k = 1;
  for (; k < rd.pals.length; k++) {
    const a = litDe(rd.pals[k]);
    if (a === null) return null;
    if (a === '-r') { r = true; continue; }
    if (a.startsWith('-')) return null;
    break;
  }
  const vars = [];
  for (; k < rd.pals.length; k++) {
    const a = litDe(rd.pals[k]);
    if (a === null || !NOMBRE_VAR.test(a) || vars.includes(a)) return null;
    vars.push(a);
  }
  if (!vars.length || (sinIfs && vars.length !== 1)) return null;
  const nv = vars.length;
  // cada variable: su valor en awk
  // una sola variable: la línea sin los blancos de los lados (con una palabra, $1; con más, $0 si no los tiene)
  const valor = (n) => (sinIfs ? '$0' : nv === 1 ? '(NF <= 1 ? $1 : $0)' : `$${vars.indexOf(n) + 1}`);
  const resto = (n) => !sinIfs && vars.indexOf(n) === nv - 1;   // la última: el resto de la línea
  const guardas = new Set();
  const usar = (n, { sinComillas = false, largo = false } = {}) => {
    if (!vars.includes(n)) return null;
    const v = valor(n);
    if (resto(n)) guardas.add(nv === 1 ? 'if (NF > 1 && (/^[ \\t]/ || /[ \\t]$/)) ' + IRREGULAR : `if (NF > ${nv}) ` + IRREGULAR);
    if (sinComillas) {
      guardas.add(`if (${v} ~ /[*?[]/) ` + IRREGULAR);
      if (resto(n) || sinIfs) guardas.add(`if (${v} ~ /\\t|  / || ${v} ~ /^ / || ${v} ~ / $/) ` + IRREGULAR);
    }
    if (largo) guardas.add('if (/[^\\t -~]/) ' + IRREGULAR);
    return v;
  };
  // el cuerpo: echo de palabras hechas de texto, "$v", $v y ${#v}
  const sents = [];
  for (const e of cuerpo) {
    if (!simple(e) || e.asig.length || litDe(e.pals[0]) !== 'echo') return null;
    const palabras = [];
    for (const w of e.pals.slice(1)) {
      const trozos = [];
      let puedeIrse = false;   // una variable sola sin comillas y vacía: la palabra desaparece
      for (const p of w) {
        if (p.t === 'lit') { if (/[*?[{~$`\\]/.test(p.v)) return null; trozos.push(cad(p.v)); }
        else if (p.t === 'sq' || p.t === 'esc') trozos.push(cad(p.v));
        else if (p.t === 'dq') {
          for (const x of p.partes) {
            if (x.t === 'lit') trozos.push(cad(x.v));
            else if (x.t === 'par' && parSolo(x)) { const v = usar(x.n, { largo: !!x.largo }); if (v === null) return null; trozos.push(x.largo ? `length(${v})` : v); }
            else return null;
          }
        } else if (p.t === 'par' && parSolo(p)) {
          const v = usar(p.n, { sinComillas: !p.largo, largo: !!p.largo });
          if (v === null) return null;
          trozos.push(p.largo ? `length(${v})` : v);
          if (!p.largo && w.length === 1) puedeIrse = true;
        } else return null;
      }
      const tienePar = w.some((p) => p.t === 'par' || (p.t === 'dq' && p.partes.some((y) => y.t === 'par')));
      palabras.push({ x: trozos.length ? trozos.join(' ') : '""', puedeIrse, opcion: tienePar || /^-[neE]+$/.test(textoLit(w)) });
    }
    // la primera palabra que queda (las de antes pueden desaparecer) no puede parecer una opción de echo
    let s = 'o = ""; s = 0';
    for (const p of palabras) {
      const op = p.opcion ? 'if (!s && w ~ /^-[neE]+$/) ' + IRREGULAR + '; ' : '';
      if (p.puedeIrse) s += `; w = ${p.x}; if (w != "") { ${op}o = s ? o " " w : w; s = 1 }`;
      else s += `; w = ${p.x}; ${op}o = s ? o " " w : w; s = 1`;
    }
    sents.push(s + '; print o');
  }
  // todas las líneas pasan por las mismas guardas, aunque no las use (las que sí, igual que las demás)
  const pre = ['if (!__nat_terminada()) next', 'if (index($0, "\u0000")) ' + IRREGULAR];
  if (!r) pre.push('if (/\\\\/) ' + IRREGULAR);
  const prog = '{ ' + [...pre, ...guardas, ...sents].join('; ') + ' }';
  if (!compilaInterno(prog)) return null;   // lo que el awk de la GPU aún no hace: con el intérprete
  return { argv: ['nativo-leer', prog], nombres: ['read', 'echo'] };
}

function textoLit(w) {
  let t = '';
  for (const p of w ?? []) {
    if (p.t === 'lit' || p.t === 'sq' || p.t === 'esc') t += p.v;
    else if (p.t === 'dq') t += p.partes.map((y) => y.v ?? '').join('');
  }
  return t;
}

// ---------------------------------------------------------------- for x in …; do a=$((…)); done
// Un cuerpo hecho solo de asignaciones (texto, $v, ${#v} y $((…)) con + - * / % y paréntesis): se compila
// una vez y bash.js lo corre con las palabras ya expandidas (el $(…) de la lista, en la GPU), sin pasar por
// el intérprete en cada vuelta. Si algo no se puede hacer igual (un valor que no es un entero, dividir
// entre 0…), FUERA: bash.js hace el bucle de siempre con las mismas palabras (aún no se ha cambiado nada).
export const FUERA = Symbol('fuera');
const ENTERO = /^-?(0|[1-9][0-9]*)$/, NATURAL = /^(0|[1-9][0-9]*)$/;
const MIN64 = -(2n ** 63n);
const i64 = (x) => BigInt.asIntN(64, x);
const fuera = () => { throw FUERA; };
// ${#v}: en letras, como el intérprete (un par sustituto cuenta una)
function largo(v) {
  if (v === undefined) return 0;
  if (typeof v === 'bigint') return String(v).length;
  let n = v.length;
  for (let i = 0; i < v.length; i++) { const c = v.charCodeAt(i); if (c >= 0xd800 && c < 0xdc00) n--; }
  return n;
}

export function compilarCuerpo(c) {
  if (c.compilado === undefined) { try { c.compilado = compilar(c); } catch { c.compilado = null; } }
  return c.compilado;
}
function compilar(c) {
  const cmds = ordenes(c.cuerpo);
  if (!cmds || !cmds.length) return null;
  const pasos = [], asigna = new Set();
  for (const e of cmds) {
    if (e.t !== 'simple' || e.pals.length || e.redir.length || !e.asig.length) return null;
    for (const a of e.asig) {
      if (a.idx !== null || a.mas || a.lista || !NOMBRE_VAR.test(a.n)) return null;
      const f = valorAsig(a.v);
      if (!f) return null;
      pasos.push({ n: a.n, f });
      asigna.add(a.n);
    }
  }
  return { pasos, asigna: [...asigna] };
}
// el valor de una asignación (sin partir ni buscar ficheros): get(n) → texto o undefined
function valorAsig(w) {
  const fs = [];
  const par = (x) => {
    if (!parSolo(x) || !NOMBRE_VAR.test(x.n)) return false;
    const n = x.n;
    fs.push(x.largo ? (get) => String(largo(get(n))) : (get) => String(get(n) ?? ''));
    return true;
  };
  for (const p of w) {
    if (p.t === 'lit') { if (/[~\\$`]/.test(p.v)) return null; const t = p.v; fs.push(() => t); }
    else if (p.t === 'sq' || p.t === 'esc') { const t = p.v; fs.push(() => t); }
    else if (p.t === 'dq') {
      for (const x of p.partes) {
        if (x.t === 'lit') { const t = x.v; fs.push(() => t); }
        else if (x.t !== 'par' || !par(x)) return null;
      }
    } else if (p.t === 'par') { if (!par(p)) return null; }
    else if (p.t === 'arit') {
      const f = aritmeticaDe(p.w);
      if (!f) return null;
      if (w.length === 1) return f;   // n=$((…)): el BigInt tal cual (bash.js lo pasa a texto al final)
      fs.push((get) => String(f(get)));
    } else return null;
  }
  if (fs.length === 1) return fs[0];
  return (get) => { let t = ''; for (const f of fs) t += f(get); return t; };
}
// $((…)): las piezas (texto y $v, ${#v}) → una función que da el BigInt (64 bits, como bash)
function aritmeticaDe(w) {
  const toks = [];
  const piezas = [];
  for (const p of w) { if (p.t === 'dq') piezas.push(...p.partes); else piezas.push(p); }
  for (const p of piezas) {
    if (p.t === 'lit') {
      if (/\+\+|--|\*\*/.test(p.v)) return null;   // ++, -- y ** son otras cosas en bash
      const re = /\s*(\d+|[A-Za-z_][A-Za-z0-9_]*|[-+*/%()])\s*/y;
      re.lastIndex = 0;
      while (re.lastIndex < p.v.length) {
        const m = re.exec(p.v);
        if (!m) { if (/^\s*$/.test(p.v.slice(re.lastIndex))) break; return null; }
        const x = m[1];
        if (/^\d/.test(x)) { if (x.length > 1 && x[0] === '0') return null; toks.push({ t: 'num', v: BigInt(x) }); }
        else if (/^[A-Za-z_]/.test(x)) { if (!NOMBRE_VAR.test(x)) return null; toks.push({ t: 'nom', n: x }); }
        else toks.push({ t: 'op', v: x });
      }
    } else if (p.t === 'par' && parSolo(p) && NOMBRE_VAR.test(p.n)) toks.push({ t: 'par', n: p.n, largo: !!p.largo });
    else return null;
  }
  let i = 0;
  const op = (v) => toks[i]?.t === 'op' && toks[i].v === v;
  function suma() {
    let a = producto();
    while (op('+') || op('-')) {
      const o = toks[i++].v, x = a, y = producto();
      a = o === '+' ? (g) => i64(x(g) + y(g)) : (g) => i64(x(g) - y(g));
    }
    return a;
  }
  function producto() {
    let a = unario();
    while (op('*') || op('/') || op('%')) {
      const o = toks[i++].v, x = a, y = unario();
      if (o === '*') a = (g) => i64(x(g) * y(g));
      else a = (g) => {
        const p = x(g), q = y(g);
        if (q === 0n || (q === -1n && p === MIN64)) fuera();   // bash: «division by 0» (lo dice el intérprete)
        return i64(o === '/' ? p / q : p % q);
      };
    }
    return a;
  }
  function unario() {
    if (op('-')) { i++; const x = unario(); return (g) => i64(-x(g)); }
    if (op('+')) { i++; return unario(); }
    return primario();
  }
  function primario() {
    const t = toks[i++];
    if (!t) throw new Error('fin');
    if (t.t === 'num') { const v = i64(t.v); return () => v; }
    if (t.t === 'nom') {   // un nombre: su valor, que tiene que ser un entero (si no, bash lo evaluaría)
      const n = t.n;
      return (g) => { const v = g(n); if (typeof v === 'bigint') return v; if (v === undefined || v === '') return 0n; if (!ENTERO.test(v)) fuera(); const b = BigInt(v); if (i64(b) !== b) fuera(); return b; };
    }
    if (t.t === 'par') {   // $v: su texto entra en la expresión (un natural; si no, el intérprete)
      const n = t.n;
      if (t.largo) return (g) => BigInt(largo(g(n)));
      return (g) => { const v = g(n); if (typeof v === 'bigint') { if (v < 0n) fuera(); return v; } if (v === undefined || !NATURAL.test(v)) fuera(); const b = BigInt(v); if (i64(b) !== b) fuera(); return b; };
    }
    if (t.t === 'op' && t.v === '(') { const x = suma(); if (!op(')')) throw new Error(')'); i++; return x; }
    throw new Error('token');
  }
  const f = suma();
  if (i !== toks.length) return null;
  return f;
}
