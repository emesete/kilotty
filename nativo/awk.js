// awk en la GPU. El programa se analiza aquí; las reglas de cada línea se traducen a un programa para la
// máquina de pila del núcleo awk_l (nativo.wgsl), que pasa cada línea por ellas: un hilo por trozo de la
// entrada, todas las sesiones a la vez. BEGIN y END se hacen aquí (una vez por sesión), con lo que dejan
// las líneas: las sumas (s += $2, n++) las hace la GPU y END las recibe.
//
// Las variables de las reglas de línea tienen que ser de una de estas clases (si no, «todavía no»):
//   constante: solo se lee (la deja BEGIN, o -v)
//   temporal: en cada línea se asigna antes de leerla
//   suma: solo se le suma (+=, -=, ++, --) y no se lee hasta END
import { ErrorOrden, falla, nativoNo, enc, textoPalabras, aBytes, aTexto, fechaLocal, zonaTexto, ZONA } from './comun.js';
const L1 = (s) => latin1(aBytes(s));   // texto de la shell → un carácter por byte (UTF-8)
const aTextoL = (s) => aTexto(bytesDe(s));   // latin1 → texto de la shell (los bytes, tal cual)
import { compilarRE } from './er.js';

const no = (que) => nativoNo(que);
const errSintaxis = (msg) => falla(`${msg}`, 1);   // gawk: los errores de sintaxis salen con 1

// ---------------------------------------------------------------- léxico
const PALABRAS = new Set(['BEGIN', 'END', 'BEGINFILE', 'ENDFILE', 'function', 'func', 'if', 'else', 'while', 'for', 'do', 'break', 'continue', 'next',
  'nextfile', 'exit', 'return', 'delete', 'in', 'getline', 'print', 'printf', 'switch', 'case', 'default']);
const FUNCIONES = new Set(['length', 'substr', 'index', 'split', 'sub', 'gsub', 'match', 'sprintf', 'sin', 'cos', 'atan2', 'exp',
  'log', 'sqrt', 'int', 'rand', 'srand', 'tolower', 'toupper', 'system', 'close', 'fflush',
  // de gawk
  'gensub', 'asort', 'asorti', 'strftime', 'systime', 'mktime', 'patsplit', 'strtonum', 'and', 'or', 'xor', 'lshift', 'rshift',
  'compl', 'isarray', 'typeof']);
const OPS = ['+=', '-=', '*=', '/=', '%=', '^=', '**=', '==', '<=', '>=', '!=', '++', '--', '&&', '||', '>>', '!~', '**',
  '{', '}', '(', ')', '[', ']', ';', ',', '+', '-', '*', '/', '%', '^', '!', '>', '<', '|', '?', ':', '~', '$', '='];

function lexico(src) {
  const t = [];
  let i = 0;
  const divide = () => {
    const p = t[t.length - 1];
    return p && (p.t === 'num' || p.t === 'str' || p.t === 'name' || (p.t === 'op' && (p.v === ')' || p.v === ']' || p.v === '$' || p.v === '++' || p.v === '--')) || (p.t === 'func' && p.v === 'length'));
  };
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
    if (c === '\\' && src[i + 1] === '\r' && src[i + 2] === '\n') { i += 3; continue; }
    if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '\n') { t.push({ t: 'nl' }); i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      // gawk: 0x1F (hexadecimal) y 017 (octal) en el programa
      const hx = /^0[xX][0-9a-fA-F]+/.exec(src.slice(i, i + 40)) ?? /^0[0-7]+(?![0-9.eE])/.exec(src.slice(i, i + 40));
      if (hx) { t.push({ t: 'num', v: parseInt(hx[0].replace(/^0[xX]/, ''), /^0[xX]/.test(hx[0]) ? 16 : 8) }); i += hx[0].length; continue; }
      const m = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(src.slice(i));
      t.push({ t: 'num', v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      const w = m[0];
      i += w.length;
      if (PALABRAS.has(w)) t.push({ t: 'kw', v: w === 'func' ? 'function' : w });
      else if (FUNCIONES.has(w)) t.push({ t: 'func', v: w });
      else t.push({ t: 'name', v: w, llamada: src[i] === '(' });
      continue;
    }
    if (c === '"') {
      let s = '';
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\n') errSintaxis('newline in string');
        if (src[i] === '\\' && i + 1 < src.length) {
          const d = src[i + 1];
          i += 2;
          const E = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', '"': '"', '/': '/' };
          if (E[d] !== undefined) { s += E[d]; continue; }
          if (/[0-7]/.test(d)) {
            let v = +d, k = 0;
            while (k < 2 && /[0-7]/.test(src[i] ?? '')) { v = v * 8 + +src[i]; i++; k++; }
            s += String.fromCharCode(v & 255);
            continue;
          }
          if (d === '\n') continue;
          s += '\\' + d;
          continue;
        }
        s += src[i++];
      }
      if (i >= src.length) errSintaxis('non-terminated string');
      i++;
      t.push({ t: 'str', v: s });
      continue;
    }
    if (c === '/' && !divide()) {
      let r = '';
      i++;
      let enCor = false;
      while (i < src.length && (src[i] !== '/' || enCor)) {
        if (src[i] === '\n') errSintaxis('newline in regex');
        if (src[i] === '\\' && i + 1 < src.length) { r += src[i] + src[i + 1]; i += 2; continue; }
        if (src[i] === '[' && !enCor) { enCor = true; r += src[i++]; if (src[i] === '^') r += src[i++]; if (src[i] === ']') r += src[i++]; continue; }
        if (src[i] === ']' && enCor) enCor = false;
        r += src[i++];
      }
      if (i >= src.length) errSintaxis('non-terminated regular expression');
      i++;
      t.push({ t: 'ere', v: r.replace(/\\\//g, '/') });
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) errSintaxis(`syntax error near '${c}'`);
    t.push({ t: 'op', v: op === '**' ? '^' : op === '**=' ? '^=' : op });
    i += op.length;
  }
  t.push({ t: 'eof' });
  return t;
}

// ---------------------------------------------------------------- sintaxis
// anf: el programa lo hace el anfitrión entero (getline, print > fichero, nextfile, BEGINFILE…); sin él, eso
// dice «todavía no» (lo hace la GPU, o BEGIN/END aquí sin entrada ni salida a ficheros)
// interno: los programas que escribe bucles.js (los bucles de la shell, traducidos): además, __nat_terminada() (¿la línea
// acaba en salto?) y __nat_irregular() (estos datos, mejor con el intérprete de la shell: la sesión repite así)
export function analizarAwk(src, { anf = false, interno = false } = {}) {
  const T = lexico(src);
  const noGpu = (que) => { if (!anf) no(que); };
  let k = 0;
  const ver = () => T[k];
  const es = (t, v) => T[k].t === t && (v === undefined || T[k].v === v);
  const op = (v) => es('op', v);
  const kw = (v) => es('kw', v);
  const tomar = () => T[k++];
  const esperar = (v) => { if (!op(v)) errSintaxis(`syntax error: expected '${v}'`); k++; };
  const nls = () => { while (es('nl')) k++; };
  const fin = () => { while (es('nl') || op(';')) k++; };

  const lval = (x) => x.t === 'var' || x.t === 'campo' || x.t === 'idx';

  function expr(sinMayor = false) {
    const x = ternario(sinMayor);
    const asg = ['=', '+=', '-=', '*=', '/=', '%=', '^='];
    if (es('op') && asg.includes(ver().v) && lval(x)) {
      const o = tomar().v;
      nls();
      return { t: 'asg', op: o, lv: x, e: expr(sinMayor) };
    }
    return x;
  }
  function ternario(s) {
    const c = o_(s);
    if (op('?')) { k++; nls(); const a = expr(s); nls(); esperar(':'); nls(); const b = expr(s); return { t: 'cond', c, a, b }; }
    return c;
  }
  function o_(s) {
    let a = y_(s);
    while (op('||')) { k++; nls(); a = { t: 'or', a, b: y_(s) }; }
    return a;
  }
  function y_(s) {
    let a = en_(s);
    while (op('&&')) { k++; nls(); a = { t: 'and', a, b: en_(s) }; }
    return a;
  }
  function en_(s) {
    let a = coincide(s);
    while (kw('in')) { k++; const n = tomar(); if (n.t !== 'name') errSintaxis('syntax error in 'in''); a = { t: 'in', keys: a.t === 'lista' ? a.xs : [a], arr: n.v }; }
    return a;
  }
  function coincide(s) {
    let a = relacion(s);
    while (op('~') || op('!~')) { const neg = tomar().v === '!~'; a = { t: 'match', neg, a, re: relacion(s) }; }
    return a;
  }
  function relacion(s) {
    const a = concat(s);
    const rel = ['<', '<=', '==', '!=', '>=', '>'];
    if (es('op') && rel.includes(ver().v) && !(s && ver().v === '>')) {
      const o = tomar().v;
      return { t: 'cmp', op: o, a, b: concat(s) };
    }
    return a;
  }
  const empiezaOperando = () => es('num') || es('str') || es('ere') || es('name') || es('func') || op('$') || op('(') || op('!') || op('-') || op('+') || op('++') || op('--');
  function concat(s) {
    let a = suma(s);
    const xs = [a];
    while (empiezaOperando() && !op('-') && !op('+') && !op('!') && !kw('in')) xs.push(suma(s));
    a = xs.length > 1 ? { t: 'cat', xs } : a;
    while (op('|') && T[k + 1].t === 'kw' && T[k + 1].v === 'getline') {   // «orden» | getline [var]
      noGpu('getline');
      k += 2;
      a = { t: 'getline', cmd: a, lv: lvalGetline(s), file: null };
    }
    return a;
  }
  // getline var: una variable, un elemento o un campo
  function lvalGetline(s) {
    if (es('name') && !ver().llamada) {
      const n = tomar().v;
      if (op('[')) { k++; const keys = [expr(false)]; while (op(',')) { k++; nls(); keys.push(expr(false)); } esperar(']'); return { t: 'idx', arr: n, keys }; }
      return { t: 'var', v: n };
    }
    if (op('$')) { k++; if (op('++') || op('--')) { const o = tomar().v; return { t: 'campo', e: { t: 'inc', op: o, pre: true, lv: primario(s) } }; } return { t: 'campo', e: primario(s) }; }
    return null;
  }
  function suma(s) {
    let a = producto(s);
    while (op('+') || op('-')) { const o = tomar().v; a = { t: 'bin', op: o, a, b: producto(s) }; }
    return a;
  }
  function producto(s) {
    let a = unario(s);
    while (op('*') || op('/') || op('%')) { const o = tomar().v; a = { t: 'bin', op: o, a, b: unario(s) }; }
    return a;
  }
  function unario(s) {
    if (op('!')) { k++; return { t: 'not', a: unario(s) }; }
    if (op('-')) { k++; return { t: 'neg', a: unario(s) }; }
    if (op('+')) { k++; return { t: 'pos', a: unario(s) }; }
    return potencia(s);
  }
  function potencia(s) {
    const a = postfijo(s);
    if (op('^')) { k++; return { t: 'bin', op: '^', a, b: unarioPot(s) }; }
    return a;
  }
  function unarioPot(s) {
    if (op('-')) { k++; return { t: 'neg', a: unarioPot(s) }; }
    if (op('+')) { k++; return { t: 'pos', a: unarioPot(s) }; }
    if (op('!')) { k++; return { t: 'not', a: unarioPot(s) }; }
    return potencia(s);
  }
  function postfijo(s) {
    if (op('++') || op('--')) { const o = tomar().v; const lv = postfijo(s); if (!lval(lv)) errSintaxis('syntax error in ++/--'); return { t: 'inc', op: o, pre: true, lv }; }
    const a = primario(s);
    if ((op('++') || op('--')) && lval(a)) { const o = tomar().v; return { t: 'inc', op: o, pre: false, lv: a }; }
    return a;
  }
  function primario(s) {
    const x = ver();
    if (x.t === 'num') { k++; return { t: 'num', v: x.v }; }
    if (x.t === 'str') { k++; return { t: 'str', v: x.v }; }
    if (x.t === 'ere') { k++; return { t: 're', v: x.v }; }
    if (op('$')) {
      k++;
      if (op('++') || op('--')) { const o = tomar().v; const lv = primario(s); return { t: 'campo', e: { t: 'inc', op: o, pre: true, lv } }; }
      if (op('-')) { k++; return { t: 'campo', e: { t: 'neg', a: primario(s) } }; }
      return { t: 'campo', e: primario(s) };
    }
    if (op('(')) {
      k++;
      nls();
      const e = expr(false);
      if (op(',')) {
        const xs = [e];
        while (op(',')) { k++; nls(); xs.push(expr(false)); }
        esperar(')');
        if (!kw('in')) return { t: 'lista', xs };
        return { t: 'lista', xs };
      }
      nls();
      esperar(')');
      return { t: 'grupo', e };
    }
    if (x.t === 'func') {
      k++;
      if (x.v === 'length' && !op('(')) return { t: 'llam', f: 'length', args: [] };
      esperar('(');
      nls();
      const args = [];
      if (!op(')')) { args.push(expr(false)); while (op(',')) { k++; nls(); args.push(expr(false)); } }
      nls();
      esperar(')');
      return { t: 'llam', f: x.v, args };
    }
    if (x.t === 'name') {
      k++;
      if (x.llamada && op('(')) {
        k++;
        const args = [];
        if (!op(')')) { args.push(expr(false)); while (op(',')) { k++; nls(); args.push(expr(false)); } }
        esperar(')');
        if (interno && (x.v === '__nat_terminada' || x.v === '__nat_irregular') && !args.length) return { t: 'nat', f: x.v.slice(6) };
        return { t: 'usr', f: x.v, args };
      }
      if (op('[')) {
        k++;
        const keys = [expr(false)];
        while (op(',')) { k++; nls(); keys.push(expr(false)); }
        esperar(']');
        return { t: 'idx', arr: x.v, keys };
      }
      return { t: 'var', v: x.v };
    }
    if (kw('getline')) {   // getline [var] [< fichero]
      noGpu('getline');
      k++;
      const lv = lvalGetline(s);
      let file = null;
      if (op('<')) { k++; file = primario(s); }
      return { t: 'getline', lv, file, cmd: null };
    }
    errSintaxis(`syntax error near ${x.t === 'eof' ? 'end of program' : `'${x.v ?? x.t}'`}`);
  }

  function simple() {
    if (kw('print') || kw('printf')) {
      const pf = tomar().v === 'printf';
      let args = [];
      if (!(op(';') || op('}') || es('nl') || es('eof') || op('>') || op('>>') || op('|'))) {
        args.push(expr(true));
        while (op(',')) { k++; nls(); args.push(expr(true)); }
      }
      if (args.length === 1 && args[0].t === 'lista') args = args[0].xs;
      if (args.length === 1 && args[0].t === 'grupo' && pf) args = [args[0].e];
      let redir = null;
      if (op('>') || op('>>') || op('|')) {
        noGpu('print with redirection');
        const m = tomar().v;
        redir = { m, e: concat(true) };
      }
      if (pf && !args.length) errSintaxis('printf: no format');
      return { t: pf ? 'printf' : 'print', args, redir };
    }
    if (kw('next')) { k++; return { t: 'next' }; }
    if (kw('nextfile')) { noGpu('nextfile'); k++; return { t: 'nextfile' }; }
    if (kw('exit')) { k++; const e = op(';') || op('}') || es('nl') || es('eof') ? null : expr(); return { t: 'exit', e }; }
    if (kw('return')) { k++; const e = op(';') || op('}') || es('nl') || es('eof') ? null : expr(); return { t: 'return', e }; }
    if (kw('break')) { k++; return { t: 'break' }; }
    if (kw('continue')) { k++; return { t: 'continue' }; }
    if (kw('delete')) {
      k++;
      const n = tomar();
      if (n.t !== 'name') errSintaxis('delete');
      if (op('[')) { k++; const keys = [expr()]; while (op(',')) { k++; keys.push(expr()); } esperar(']'); return { t: 'delete', arr: n.v, keys }; }
      return { t: 'delete', arr: n.v, keys: null };
    }
    return { t: 'expr', e: expr() };
  }
  function terminar() {
    if (op(';') || es('nl')) { while (op(';') || es('nl')) k++; return; }
    if (op('}') || es('eof')) return;
    errSintaxis(`syntax error near '${ver().v ?? ver().t}'`);
  }
  function sentencia() {
    nls();
    if (op('{')) { const b = bloque(); return b; }
    if (op(';')) { k++; return { t: 'block', xs: [] }; }
    if (kw('if')) {
      k++; esperar('('); nls(); const c = expr(); nls(); esperar(')'); nls();
      const a = sentencia();
      const guarda = k;
      while (es('nl') || op(';')) k++;
      if (kw('else')) { k++; nls(); return { t: 'if', c, a, b: sentencia() }; }
      k = guarda;
      return { t: 'if', c, a, b: null };
    }
    if (kw('switch')) {   // gawk: switch (e) { case v: … default: … }
      noGpu('switch');
      k++; esperar('('); nls(); const e = expr(); nls(); esperar(')'); nls(); esperar('{'); fin();
      const casos = [];
      while (!op('}')) {
        if (es('eof')) errSintaxis('unexpected end of program, missing }');
        let v = null;
        if (kw('case')) { k++; v = op('-') ? (k++, { t: 'neg', a: primario(false) }) : primario(false); }
        else if (kw('default')) k++;
        else errSintaxis('syntax error in switch');
        esperar(':');
        const xs = [];
        fin();
        while (!kw('case') && !kw('default') && !op('}')) { xs.push(sentencia()); fin(); }
        casos.push({ v, xs });
      }
      k++;
      return { t: 'switch', e, casos };
    }
    if (kw('while')) { k++; esperar('('); nls(); const c = expr(); nls(); esperar(')'); if (op(';')) { k++; return { t: 'while', c, a: { t: 'block', xs: [] } }; } nls(); return { t: 'while', c, a: sentencia() }; }
    if (kw('do')) {
      k++; nls(); const a = sentencia(); while (es('nl') || op(';')) k++;
      if (!kw('while')) errSintaxis('do without while');
      k++; esperar('('); const c = expr(); esperar(')'); terminar();
      return { t: 'do', a, c };
    }
    if (kw('for')) {
      k++; esperar('(');
      if (es('name') && T[k + 1].t === 'kw' && T[k + 1].v === 'in' && T[k + 2].t === 'name' && T[k + 3].t === 'op' && T[k + 3].v === ')') {
        const v = T[k].v, arr = T[k + 2].v;
        k += 4; nls();
        return { t: 'forin', v, arr, a: sentencia() };
      }
      const i0 = op(';') ? null : simple(); esperar(';'); nls();
      const c = op(';') ? null : expr(); esperar(';'); nls();
      const u = op(')') ? null : simple(); esperar(')');
      if (op(';')) { k++; return { t: 'for', i0, c, u, a: { t: 'block', xs: [] } }; }
      nls();
      return { t: 'for', i0, c, u, a: sentencia() };
    }
    const s = simple();
    terminar();
    return s;
  }
  function bloque() {
    esperar('{');
    const xs = [];
    fin();
    while (!op('}')) {
      if (es('eof')) errSintaxis('unexpected end of program, missing }');
      xs.push(sentencia());
      fin();
    }
    k++;
    return { t: 'block', xs };
  }

  const prog = { begin: [], end: [], reglas: [], funciones: new Map(), beginfile: [], endfile: [] };
  fin();
  while (!es('eof')) {
    if (kw('BEGIN')) { k++; nls(); prog.begin.push(bloque()); }
    else if (kw('END')) { k++; nls(); prog.end.push(bloque()); }
    else if (kw('BEGINFILE') || kw('ENDFILE')) { noGpu(ver().v); const q = tomar().v === 'BEGINFILE' ? prog.beginfile : prog.endfile; nls(); q.push(bloque()); }
    else if (kw('function')) {
      k++;
      const n = tomar();
      if (n.t !== 'name') errSintaxis('function name');
      esperar('(');
      const ps = [];
      while (!op(')')) { const p = tomar(); if (p.t !== 'name') errSintaxis('parámetro'); ps.push(p.v); if (op(',')) { k++; nls(); } }
      k++;
      nls();
      prog.funciones.set(n.v, { ps, cuerpo: bloque() });
    } else {
      let pat = null, pat2 = null;
      if (!op('{')) {
        pat = expr();
        if (op(',')) { k++; nls(); pat2 = expr(); }
      }
      const accion = op('{') ? bloque() : null;
      prog.reglas.push({ pat, pat2, accion });
    }
    fin();
  }
  tablasParametro(prog);
  return prog;
}

// Los parámetros de cada función que se usan como tablas (se pasan por referencia aunque aún no existan)
function tablasParametro(prog) {
  for (const f of prog.funciones.values()) f.arrs = new Set();
  const TABLA2 = { split: [1, 3], patsplit: [1, 3], asort: [0, 1], asorti: [0, 1], match: [2] };
  let cambia = true;
  while (cambia) {
    cambia = false;
    for (const f of prog.funciones.values()) {
      const marca = (n) => { if (f.ps.includes(n) && !f.arrs.has(n)) { f.arrs.add(n); cambia = true; } };
      const ver = (x) => {
        if (!x || typeof x !== 'object') return;
        if (Array.isArray(x)) { x.forEach(ver); return; }
        if (x.t === 'idx' || x.t === 'in' || x.t === 'forin' || x.t === 'delete') marca(x.arr);
        if (x.t === 'llam' && TABLA2[x.f]) for (const i of TABLA2[x.f]) if (x.args[i]?.t === 'var') marca(x.args[i].v);
        if (x.t === 'usr') { const g = prog.funciones.get(x.f); if (g) x.args.forEach((a, i) => { if (a.t === 'var' && g.arrs?.has(g.ps[i])) marca(a.v); }); }
        for (const v of Object.values(x)) if (v && typeof v === 'object') ver(v);
      };
      ver(f.cuerpo);
    }
  }
}

// ---------------------------------------------------------------- valores y formatos (anfitrión)
// Números: number de JS (doble, como gawk). Cadenas: string con un byte por carácter (latin1).
// Lo que viene de la entrada (campos) es {s} (cadena que, si parece un número, se compara como número).
const dec16 = new TextDecoder('utf-16le', { ignoreBOM: true });   // byte a byte → un carácter por byte (el 'latin1' del navegador es windows-1252)
export const latin1 = (b) => (b.length < 64 ? String.fromCharCode(...b) : dec16.decode(Uint16Array.from(b)));
const bytesDe = (s) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };

function strtod(s) {
  const m = /^[ \t\n\r\f\v]*([-+]?(?:\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?))/.exec(s);
  return m ? Number(m[1]) : 0;
}
const pareceNumero = (s) => /^[ \t\n\r\f\v]*[-+]?(?:\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)[ \t\n\r\f\v]*$/.test(s);

// Dígitos exactos de un doble: value = N · 10^D (N entero, BigInt)
function exacto(x) {
  const b = new DataView(new ArrayBuffer(8));
  b.setFloat64(0, Math.abs(x));
  const hi = b.getUint32(0), lo = b.getUint32(4);
  const be = (hi >>> 20) & 0x7ff;
  let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e;
  if (be === 0) e = -1074; else { m |= 1n << 52n; e = be - 1075; }
  if (m === 0n) return { N: 0n, D: 0 };
  if (e >= 0) return { N: m << BigInt(e), D: 0 };
  while ((m & 1n) === 0n && e < 0) { m >>= 1n; e++; }
  return { N: m * 5n ** BigInt(-e), D: e };
}
// Redondear (mitad al par) a la cifra 10^p: devuelve el entero (en unidades de 10^p)
function redondear({ N, D }, p) {
  if (D >= p) return N * 10n ** BigInt(D - p);
  const div = 10n ** BigInt(p - D);
  const q = N / div, r = N % div;
  const r2 = r * 2n;
  if (r2 > div || (r2 === div && (q & 1n) === 1n)) return q + 1n;
  return q;
}
function digitosDec(n) { return n.toString(); }

// printf de C para un valor (número de JS) con la conversión c y la precisión p
function cuerpoNumero(x, c, p) {
  if (!Number.isFinite(x)) { const s = Number.isNaN(x) ? 'nan' : 'inf'; return c === c.toUpperCase() ? s.toUpperCase() : s; }
  const ex = exacto(x);
  const C = c.toLowerCase();
  if (C === 'f') {
    const q = redondear(ex, -p);
    let s = digitosDec(q).padStart(p + 1, '0');
    return p ? s.slice(0, s.length - p) + '.' + s.slice(s.length - p) : s;
  }
  const exp = (q, X, P) => {
    let s = digitosDec(q);
    let r = s[0] + (P > 0 ? '.' + s.slice(1) : '');
    return r + (c === c.toUpperCase() ? 'E' : 'e') + (X < 0 ? '-' : '+') + String(Math.abs(X)).padStart(2, '0');
  };
  const cientifico = (P) => {   // P cifras tras el punto: (q, X)
    if (ex.N === 0n) return { q: 0n, X: 0, s: '0'.repeat(P + 1) };
    const nd = digitosDec(ex.N).length;
    let X = nd + ex.D - 1;
    let q = redondear(ex, X - P);
    if (digitosDec(q).length > P + 1) { X++; q = redondear(ex, X - P); }
    return { q, X };
  };
  if (C === 'e') { const { q, X } = cientifico(p); return exp(q, X, p); }
  // g
  const P = p === 0 ? 1 : p;
  if (ex.N === 0n) return '0';
  const { X } = cientifico(P - 1);
  if (X < -4 || X >= P) {
    const { q, X: X2 } = cientifico(P - 1);
    let s = exp(q, X2, P - 1);
    s = s.replace(/\.?0+([eE])/, '$1');
    return s;
  }
  const dec = P - 1 - X;
  let s = cuerpoNumero(x, 'f', dec);
  if (s.includes('.')) s = s.replace(/\.?0+$/, '');
  return s;
}

// Número a cadena para imprimir (OFMT) o juntar (CONVFMT): los enteros, enteros
export function numACadena(x, fmt = '%.6g') {
  if (Number.isSafeInteger(x)) return String(x === 0 ? 0 : x);   // (-0 sale "0")
  if (Number.isInteger(x)) return (x < 0 ? '-' : '') + digitosDec(exacto(x).N);
  return sprintf(fmt, [x]);
}

export function sprintf(fmt, args, estricto = false) {
  let out = '', a = 0;
  // estricto (gawk): faltan argumentos → error fatal
  const sig = () => { if (estricto && a >= args.length) falla('fatal: not enough arguments to satisfy format string', 2); return args[a++]; };
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c !== '%') { out += c; continue; }
    if (fmt[i + 1] === '%') { out += '%'; i++; continue; }
    let j = i + 1, flags = '';
    while ('-+ #0'.includes(fmt[j]) && j < fmt.length) flags += fmt[j++];
    let w = '';
    if (fmt[j] === '*') { w = String(Math.trunc(aNum(sig()))); j++; } else while (/\d/.test(fmt[j] ?? '')) w += fmt[j++];
    let p = null;
    if (fmt[j] === '.') { j++; p = ''; if (fmt[j] === '*') { p = String(Math.trunc(aNum(sig()))); j++; } else while (/\d/.test(fmt[j] ?? '')) p += fmt[j++]; p = p === '' ? 0 : +p; }
    while ('hlLqjzt'.includes(fmt[j]) && j < fmt.length) j++;
    const conv = fmt[j];
    i = j;
    if (conv === undefined) { out += fmt.slice(i); break; }
    let izq = flags.includes('-'), ancho = w === '' ? 0 : +w;
    if (ancho < 0) { izq = true; ancho = -ancho; }
    let cuerpo, signo = '', ceros = flags.includes('0') && !izq;
    if ('di'.includes(conv) && !Number.isFinite(aNum(args[a]))) {
      const v = aNum(sig());
      cuerpo = Number.isNaN(v) ? 'nan' : 'inf';
      signo = v > 0 ? '+' : '-';
      ceros = false;
    } else if ('di'.includes(conv)) {
      const v = Math.trunc(aNum(sig()));
      const n = Number.isFinite(v) ? v : 0;
      let d = digitosDec(exacto(Math.abs(n)).N);
      if (p !== null) { d = p === 0 && n === 0 ? '' : d.padStart(p, '0'); ceros = false; }
      signo = n < 0 ? '-' : flags.includes('+') ? '+' : flags.includes(' ') ? ' ' : '';
      cuerpo = d;
    } else if ('oxXu'.includes(conv)) {
      const v = Math.trunc(aNum(sig()));
      const g = v < 0 ? BigInt.asUintN(64, BigInt(v)) : BigInt(v);   // (como número normal perdería cifras)
      let d = conv === 'o' ? g.toString(8) : conv === 'u' ? g.toString() : g.toString(16);
      if (conv === 'X') d = d.toUpperCase();
      if (p !== null) { d = p === 0 && v === 0 ? '' : d.padStart(p, '0'); ceros = false; }
      if (flags.includes('#') && v !== 0) { if (conv === 'o') d = '0' + d; else if (conv !== 'u') signo = '0' + conv; }   // los ceros del ancho, detrás del 0x
      cuerpo = d;
    } else if ('eEfFgG'.includes(conv)) {
      const v = aNum(sig());
      cuerpo = cuerpoNumero(Math.abs(v), conv, p === null ? 6 : p);
      if (flags.includes('#') && 'gG'.includes(conv) === false && !cuerpo.includes('.') && /\d$/.test(cuerpo)) cuerpo += '.';
      signo = v < 0 || Object.is(v, -0) ? '-' : flags.includes('+') ? '+' : flags.includes(' ') ? ' ' : '';
      if (!Number.isFinite(v)) { ceros = false; signo = v > 0 ? '+' : '-'; }
    } else if (conv === 'c') {
      const v = sig();
      if (typeof v === 'number') cuerpo = String.fromCharCode(Math.trunc(v) & 255);
      else cuerpo = aCad(v).slice(0, 1);
      ceros = false;
    } else if (conv === 's') {
      cuerpo = aCad(sig());
      if (p !== null) cuerpo = cuerpo.slice(0, p);
      ceros = false;
    } else { out += '%' + flags + w + (p !== null ? '.' + p : '') + conv; continue; }
    const largo = signo.length + cuerpo.length;
    if (largo >= ancho) out += signo + cuerpo;
    else if (izq) out += signo + cuerpo + ' '.repeat(ancho - largo);
    else if (ceros) out += signo + '0'.repeat(ancho - largo) + cuerpo;
    else out += ' '.repeat(ancho - largo) + signo + cuerpo;
  }
  return out;
}

let CONVFMT = '%.6g';
function aNum(v) {
  if (typeof v === 'number') return v;
  if (v === undefined) return 0;
  if (typeof v === 'string') return strtod(v);
  return strtod(v.s);
}
function aCad(v, fmt = CONVFMT) {
  if (typeof v === 'string') return v;
  if (v === undefined) return '';
  if (typeof v === 'number') return numACadena(v, fmt);
  return v.s;
}
const numerico = (v) => typeof v === 'number' || v === undefined || (typeof v === 'object' && pareceNumero(v.s));
function comparar(a, b) {
  if (numerico(a) && numerico(b) && !(a === undefined && b === undefined)) {
    const x = aNum(a), y = aNum(b);
    return x < y ? -1 : x > y ? 1 : x === y ? 0 : NaN;
  }
  const x = aCad(a), y = aCad(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
function verdad(v) {
  if (typeof v === 'number') return v !== 0;
  if (v === undefined) return false;
  if (typeof v === 'string') return v !== '';
  return pareceNumero(v.s) ? strtod(v.s) !== 0 : v.s !== '';
}

// ---------------------------------------------------------------- intérprete (BEGIN y END)
class Salir { constructor(st) { this.st = st; } }
class Romper {}
class Seguir {}
class Volver { constructor(v) { this.v = v; } }

export class Interprete {
  constructor(prog, vars) {
    this.prog = prog;
    this.v = new Map(Object.entries({ FS: ' ', OFS: ' ', ORS: '\n', RS: '\n', SUBSEP: '\x1c', OFMT: '%.6g', CONVFMT: '%.6g', NR: 0, NF: 0, FNR: 0, FILENAME: '', RSTART: 0, RLENGTH: -1 }));
    for (const [k, x] of vars) this.v.set(k, x);
    this.arr = new Map();
    this.out = '';
    this.status = null;
    this.locales = [];
    this.res = new Map();
  }
  get(n) {
    for (let i = this.locales.length - 1; i >= 0; i--) { const L = this.locales[i]; if (L.has(n)) return L.get(n); break; }
    return this.v.get(n);
  }
  set(n, x) {
    if (this.locales.length) { const L = this.locales[this.locales.length - 1]; if (L.has(n)) { L.set(n, x); return; } }
    this.v.set(n, x);
    if (n === 'CONVFMT') CONVFMT = aCad(x);
  }
  tabla(n) {
    if (this.locales.length) { const L = this.locales[this.locales.length - 1]; if (L.has(n)) { let t = L.get(n); if (!(t instanceof Map)) { t = new Map(); L.set(n, t); } return t; } }
    if (!this.arr.has(n)) this.arr.set(n, new Map());
    return this.arr.get(n);
  }
  clave(keys) { return keys.map((e) => aCad(this.ev(e))).join(aCad(this.v.get('SUBSEP'))); }
  re(e) {
    const src = e.t === 're' ? e.v : aCad(this.ev(e));
    const ic = verdad(this.v.get('IGNORECASE')) ? 'i' : '';
    const k = ic + '\0' + src;
    let js = this.res.get(k);
    if (!js) {
      try { js = new RegExp(reAwk(src), 's' + ic); } catch (x) { if (x instanceof ErrorOrden) throw x; falla(`fatal: invalid regexp: ${src}`, 2); }
      this.res.set(k, js);
    }
    return js;
  }
  // la tabla que es `n` (local o global), o null si no es una tabla
  esTabla(n) {
    if (this.locales.length) { const L = this.locales[this.locales.length - 1]; if (L.has(n)) { const t = L.get(n); return t instanceof Map ? t : null; } }
    return this.arr.get(n) ?? null;
  }
  ev(e) {
    switch (e.t) {
      case 'num': return e.v;
      case 'str': return e.v;
      case 're': return this.re(e).test(this.campo(0).s) ? 1 : 0;
      case 'grupo': return this.ev(e.e);
      case 'val': return e.v;
      case 'campo': { const n = Math.trunc(aNum(this.ev(e.e))); return this.campo(n); }
      case 'var': { const x = this.get(e.v); return x instanceof Map ? no('an array used as a variable') : x; }
      case 'idx': { const t = this.tabla(e.arr); const k = this.clave(e.keys); if (!t.has(k)) t.set(k, undefined); return t.get(k); }
      case 'in': return this.tabla(e.arr).has(this.clave(e.keys)) ? 1 : 0;
      case 'asg': {
        let x;
        if (e.op === '=') x = this.ev(e.e);
        else {
          const a = aNum(this.ev(e.lv)), b = aNum(this.ev(e.e));
          x = this.arit(e.op[0], a, b);
        }
        if (typeof x === 'object') x = { s: x.s };
        this.asignar(e.lv, x);
        return x;
      }
      case 'inc': {
        const a = aNum(this.ev(e.lv));
        const b = e.op === '++' ? a + 1 : a - 1;
        this.asignar(e.lv, b);
        return e.pre ? b : a;
      }
      case 'cond': return verdad(this.ev(e.c)) ? this.ev(e.a) : this.ev(e.b);
      case 'or': return verdad(this.ev(e.a)) || verdad(this.ev(e.b)) ? 1 : 0;
      case 'and': return verdad(this.ev(e.a)) && verdad(this.ev(e.b)) ? 1 : 0;
      case 'not': return verdad(this.ev(e.a)) ? 0 : 1;
      case 'neg': return -aNum(this.ev(e.a));
      case 'pos': return aNum(this.ev(e.a));
      case 'bin': return this.arit(e.op, aNum(this.ev(e.a)), aNum(this.ev(e.b)));
      case 'cmp': {
        const r = comparar(this.ev(e.a), this.ev(e.b));
        return ({ '<': r < 0, '<=': r <= 0, '>': r > 0, '>=': r >= 0, '==': r === 0, '!=': r !== 0 }[e.op]) ? 1 : 0;
      }
      case 'match': { const s = aCad(this.ev(e.a)); const m = this.re(e.re).test(s); return m !== e.neg ? 1 : 0; }
      case 'cat': return e.xs.map((x) => aCad(this.ev(x))).join('');
      case 'llam': return this.llamada(e);
      case 'usr': return this.usuario(e);
      case 'lista': errSintaxis('misplaced list');
      default: no(e.t);
    }
  }
  arit(o, a, b) {
    switch (o) {
      case '+': return a + b;
      case '-': return a - b;
      case '*': return a * b;
      case '/': if (b === 0) falla('division by zero', 2); return a / b;
      case '%': if (b === 0) falla('division by zero in %', 2); return a % b;
      case '^': return a ** b;
      default: no(o);
    }
  }
  asignar(lv, x) {
    if (lv.t === 'var') this.set(lv.v, x);
    else if (lv.t === 'idx') this.tabla(lv.arr).set(this.clave(lv.keys), x);
    else no('assigning to a field in BEGIN/END');
  }
  campo(n) {
    if (n === 0) return { s: this.reg ?? '' };
    return { s: '' };
  }
  llamada(e) {
    const A = e.args;
    const s0 = () => (A.length ? aCad(this.ev(A[0])) : this.campo(0).s);
    switch (e.f) {
      case 'length': {
        if (A.length && A[0].t === 'var') { const t = this.esTabla(A[0].v); if (t) return t.size; }
        return s0().length;
      }
      case 'substr': {   // gawk 5.4: el principio y la longitud, truncados; un principio < 1 cuenta como 1
        const s = aCad(this.ev(A[0]));
        let m = Math.trunc(aNum(this.ev(A[1])));
        if (!(m >= 1)) m = 1;
        const n = A.length > 2 ? Math.trunc(aNum(this.ev(A[2]))) : Infinity;
        if (!(n > 0) || m > s.length) return '';
        return s.slice(m - 1, n === Infinity ? s.length : m - 1 + n);
      }
      case 'index': { const s = aCad(this.ev(A[0])), t = aCad(this.ev(A[1])); return s.indexOf(t) + 1; }
      case 'tolower': return aCad(this.ev(A[0])).replace(/[A-Z]/g, (c) => c.toLowerCase());
      case 'toupper': return aCad(this.ev(A[0])).replace(/[a-z]/g, (c) => c.toUpperCase());
      case 'int': return Math.trunc(aNum(this.ev(A[0])));
      case 'sqrt': return Math.sqrt(aNum(this.ev(A[0])));
      case 'exp': return Math.exp(aNum(this.ev(A[0])));
      case 'log': return Math.log(aNum(this.ev(A[0])));
      case 'sin': return Math.sin(aNum(this.ev(A[0])));
      case 'cos': return Math.cos(aNum(this.ev(A[0])));
      case 'atan2': return Math.atan2(aNum(this.ev(A[0])), aNum(this.ev(A[1])));
      case 'sprintf': return sprintf(aCad(this.ev(A[0])), A.slice(1).map((x) => this.ev(x)), true);
      case 'split': case 'patsplit': {
        const s = aCad(this.ev(A[0]));
        if (A[1]?.t !== 'var') falla(`${e.f}: second argument is not an array`, 2);
        const t = this.tabla(A[1].v);
        const seps = A.length > 3 && A[3].t === 'var' ? this.tabla(A[3].v) : null;
        let r;
        if (e.f === 'patsplit') r = porPatron(s, A.length > 2 ? this.re(A[2]) : this.re({ t: 'str', v: aCad(this.v.get('FPAT') ?? '[^[:space:]]+') }));
        else if (A.length > 2 && A[2].t === 're') r = porRe(s, this.re(A[2]));
        else r = partirSep(s, A.length > 2 ? aCad(this.ev(A[2])) : aCad(this.v.get('FS')), (src) => this.re({ t: 'str', v: src }));
        t.clear();
        r.partes.forEach((p, i) => t.set(String(i + 1), { s: p }));
        if (seps) { seps.clear(); r.seps.forEach((x, i) => { if (x !== undefined) seps.set(String(i), { s: x }); }); }
        return r.partes.length;
      }
      case 'sub': case 'gsub': {
        const re = this.re(A[0]);
        const lv = A.length > 2 ? A[2] : { t: 'campo', e: { t: 'num', v: 0 } };
        const viejo = aCad(this.ev(lv));
        const rep = aCad(this.ev(A[1]));
        const r = sustituirAwk(viejo, re, (m) => rep.replace(/\\\\|\\&|&/g, (x) => (x === '&' ? m[0] : x === '\\&' ? '&' : '\\')), e.f === 'gsub' ? 0 : 1);
        if (r.n) this.asignar(lv, r.s);
        return r.n;
      }
      case 'gensub': {
        const re = this.re(A[0]);
        const rep = aCad(this.ev(A[1]));
        const h = A.length > 2 ? this.ev(A[2]) : 'g';
        let cual = /^[gG]/.test(aCad(h)) ? 0 : Math.trunc(aNum(h));
        if (cual < 0 || (cual === 0 && !/^[gG]/.test(aCad(h)))) cual = 1;
        const s = A.length > 3 ? aCad(this.ev(A[3])) : this.campo(0).s;
        return sustituirAwk(s, re, (m) => rep.replace(/\\(\d)|\\\\|\\&|&/g, (x, d) => (d !== undefined ? m[+d] ?? '' : x === '&' ? m[0] : x === '\\&' ? '&' : '\\')), cual).s;
      }
      case 'match': {
        const s = aCad(this.ev(A[0]));
        const re = this.re(A[1]);
        const m = (A.length > 2 ? new RegExp(re.source, re.flags + 'd') : re).exec(s);
        this.v.set('RSTART', m ? m.index + 1 : 0);
        this.v.set('RLENGTH', m ? m[0].length : -1);
        if (A.length > 2) {   // gawk: los grupos en la tabla (y sus «start» y «length»)
          const t = this.tabla(A[2].v);
          t.clear();
          const sep = aCad(this.v.get('SUBSEP'));
          if (m) m.forEach((g, i) => {
            if (g === undefined) return;
            t.set(String(i), { s: g });
            t.set(i + sep + 'start', m.indices[i][0] + 1);
            t.set(i + sep + 'length', g.length);
          });
        }
        return m ? m.index + 1 : 0;
      }
      case 'asort': case 'asorti': {
        if (A[0]?.t !== 'var' || !this.esTabla(A[0].v)) falla(`${e.f}: first argument not an array`, 2);
        const src = this.esTabla(A[0].v);
        const dest = A.length > 1 && A[1].t === 'var' ? this.tabla(A[1].v) : src;
        const como = A.length > 2 ? aCad(this.ev(A[2])) : e.f === 'asort' ? '@val_type_asc' : '@ind_str_asc';
        const orden = this.ordenar([...src], como);
        const vals = orden.map(([k, v]) => (e.f === 'asort' ? (v instanceof Map ? new Map(v) : v) : k));
        dest.clear();
        vals.forEach((v, i) => dest.set(String(i + 1), v));
        return vals.length;
      }
      case 'strftime': {
        const fmt = A.length ? aCad(this.ev(A[0])) : '%a %b %e %H:%M:%S %Z %Y';
        const ts = A.length > 1 ? Math.trunc(aNum(this.ev(A[1]))) : Math.floor(Date.now() / 1000);
        return strftime(fmt, ts);
      }
      case 'systime': return Math.floor(Date.now() / 1000);
      case 'mktime': {
        const p = aCad(this.ev(A[0])).trim().split(/\s+/).map(Number);
        if (p.length < 6 || p.some((x) => !Number.isFinite(x))) return -1;
        return Math.floor(Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4], p[5]) / 1000);
      }
      case 'strtonum': {
        const v = this.ev(A[0]);
        if (typeof v === 'number') return v;
        const t = aCad(v).trim();
        if (/^[-+]?0[xX][0-9a-fA-F]+/.test(t)) { const m = /^([-+]?)0[xX]([0-9a-fA-F]+)/.exec(t); return (m[1] === '-' ? -1 : 1) * parseInt(m[2], 16); }
        if (/^[-+]?0[0-7]+$/.test(t)) return parseInt(t, 8);
        return strtod(t);
      }
      case 'and': case 'or': case 'xor': {
        let r = BigInt.asUintN(53, BigInt(Math.trunc(aNum(this.ev(A[0])))));
        for (const x of A.slice(1)) { const b = BigInt.asUintN(53, BigInt(Math.trunc(aNum(this.ev(x))))); r = e.f === 'and' ? r & b : e.f === 'or' ? r | b : r ^ b; }
        return Number(r);
      }
      case 'compl': return Number(BigInt.asUintN(53, ~BigInt(Math.trunc(aNum(this.ev(A[0]))))));
      case 'lshift': return Number(BigInt.asUintN(53, BigInt(Math.trunc(aNum(this.ev(A[0])))) << BigInt(Math.trunc(aNum(this.ev(A[1]))))));
      case 'rshift': return Number(BigInt.asUintN(53, BigInt(Math.trunc(aNum(this.ev(A[0])))) >> BigInt(Math.trunc(aNum(this.ev(A[1]))))));
      case 'isarray': return A[0]?.t === 'var' && this.esTabla(A[0].v) ? 1 : 0;
      case 'typeof': {
        if (A[0]?.t === 'var' && this.esTabla(A[0].v)) return 'array';
        if (A[0]?.t === 're') return 'regexp';
        if (A[0]?.t === 'var' && this.get(A[0].v) === undefined) return 'untyped';
        if (A[0]?.t === 'idx' && !this.tabla(A[0].arr).has(this.clave(A[0].keys))) return 'untyped';
        const v = this.ev(A[0]);
        return v === undefined ? 'unassigned' : typeof v === 'number' ? 'number' : typeof v === 'string' ? 'string' : pareceNumero(v.s) ? 'strnum' : 'string';
      }
      case 'srand': {
        const ant = this.semilla ?? 1;   // gawk 5.4 empieza con la semilla 1
        this.semilla = A.length ? Math.trunc(aNum(this.ev(A[0]))) : Math.floor(Date.now() / 1000);
        this.azar = azar(this.semilla);
        return ant;
      }
      case 'rand': { if (!this.azar) this.azar = azar(0); return this.azar(); }
      case 'system': case 'close': case 'fflush': no(e.f);
      default: no(e.f);
    }
  }
  // PROCINFO["sorted_in"], asort, asorti: [clave, valor] en el orden `como`
  ordenar(xs, como) {
    const tipo = (v) => (v instanceof Map ? 2 : numerico(v) && v !== undefined ? 0 : 1);
    const cs = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const num = (k) => strtod(k);
    const porVal = (a, b) => { const ta = tipo(a), tb = tipo(b); if (ta !== tb) return ta - tb; if (ta === 0) return aNum(a) - aNum(b); if (ta === 1) return cs(aCad(a), aCad(b)); return 0; };
    const F = {
      '@ind_str_asc': (a, b) => cs(a[0], b[0]),
      '@ind_num_asc': (a, b) => num(a[0]) - num(b[0]) || cs(a[0], b[0]),
      '@val_type_asc': (a, b) => porVal(a[1], b[1]) || cs(a[0], b[0]),
      '@val_str_asc': (a, b) => cs(aCad(a[1] instanceof Map ? '' : a[1]), aCad(b[1] instanceof Map ? '' : b[1])) || cs(a[0], b[0]),
      '@val_num_asc': (a, b) => aNum(a[1] instanceof Map ? 0 : a[1]) - aNum(b[1] instanceof Map ? 0 : b[1]) || cs(a[0], b[0]),
    };
    if (como === '@unsorted') return xs;
    const asc = como.replace(/_desc$/, '_asc');
    if (F[asc]) { const r = xs.slice().sort(F[asc]); return como.endsWith('_desc') ? r.reverse() : r; }
    const f = this.prog.funciones.get(como);
    if (!f) falla(`sort comparison function \`${como}' is not defined`, 2);
    return xs.slice().sort((a, b) => aNum(this.usuario({ f: como, args: [{ t: 'str', v: a[0] }, { t: 'val', v: a[1] }, { t: 'str', v: b[0] }, { t: 'val', v: b[1] }] })));
  }
  usuario(e) {
    const f = this.prog.funciones.get(e.f);
    if (!f) falla(`function \`${e.f}' not defined`, 2);
    const L = new Map();
    if (e.args.length > f.ps.length) falla(`function \`${e.f}' called with more arguments than declared`, 2);
    f.ps.forEach((p, i) => {
      const a = e.args[i];
      if (a && a.t === 'var' && (this.esTabla(a.v) || f.arrs?.has(p))) L.set(p, this.tabla(a.v));
      else if (a && a.t === 'val') L.set(p, a.v);
      else L.set(p, a ? this.ev(a) : f.arrs?.has(p) ? new Map() : undefined);
    });
    this.locales.push(L);
    try { this.ej(f.cuerpo); } catch (x) { if (x instanceof Volver) return x.v; throw x; } finally { this.locales.pop(); }
    return undefined;
  }
  ej(s) {
    switch (s.t) {
      case 'block': for (const x of s.xs) this.ej(x); return;
      case 'expr': this.ev(s.e); return;
      case 'print': {
        const ofs = aCad(this.v.get('OFS')), ors = aCad(this.v.get('ORS'));
        const xs = s.args.length ? s.args.map((x) => { const v = this.ev(x); return typeof v === 'number' ? numACadena(v, aCad(this.v.get('OFMT'))) : aCad(v); }) : [this.campo(0).s];
        this.out += xs.join(ofs) + ors;
        return;
      }
      case 'printf': this.out += sprintf(aCad(this.ev(s.args[0])), s.args.slice(1).map((x) => this.ev(x)), true); return;
      case 'if': if (verdad(this.ev(s.c))) this.ej(s.a); else if (s.b) this.ej(s.b); return;
      case 'while': while (verdad(this.ev(s.c))) { try { this.ej(s.a); } catch (x) { if (x instanceof Romper) break; if (x instanceof Seguir) continue; throw x; } } return;
      case 'do': do { try { this.ej(s.a); } catch (x) { if (x instanceof Romper) break; if (x instanceof Seguir) continue; throw x; } } while (verdad(this.ev(s.c))); return;
      case 'for':
        if (s.i0) this.ej(s.i0);
        while (!s.c || verdad(this.ev(s.c))) {
          try { this.ej(s.a); } catch (x) { if (x instanceof Romper) break; if (!(x instanceof Seguir)) throw x; }
          if (s.u) this.ej(s.u);
        }
        return;
      case 'forin': {
        const t = this.tabla(s.arr);
        const como = this.arr.get('PROCINFO')?.get('sorted_in');
        const ks = como === undefined ? [...t.keys()] : this.ordenar([...t], aCad(como)).map((x) => x[0]);
        for (const k of ks) {
          if (!t.has(k)) continue;
          this.set(s.v, pareceNumero(k) ? { s: k } : k);
          try { this.ej(s.a); } catch (x) { if (x instanceof Romper) break; if (!(x instanceof Seguir)) throw x; }
        }
        return;
      }
      case 'switch': {
        const v = this.ev(s.e);
        let i = s.casos.findIndex((c) => c.v && (c.v.t === 're' ? this.re(c.v).test(aCad(v)) : comparar(v, this.ev(c.v)) === 0));
        if (i < 0) i = s.casos.findIndex((c) => !c.v);
        if (i < 0) return;
        try { for (; i < s.casos.length; i++) for (const x of s.casos[i].xs) this.ej(x); } catch (x) { if (!(x instanceof Romper)) throw x; }
        return;
      }
      case 'delete': { const t = this.tabla(s.arr); if (s.keys) t.delete(this.clave(s.keys)); else t.clear(); return; }
      case 'next': falla('`next\' used in BEGIN or END action', 2); return;
      case 'exit': throw new Salir(s.e ? Math.trunc(aNum(this.ev(s.e))) & 255 : null);
      case 'return': throw new Volver(s.e ? this.ev(s.e) : undefined);
      case 'break': throw new Romper();
      case 'continue': throw new Seguir();
      default: no(s.t);
    }
  }
  // Ejecuta bloques; devuelve false si hubo exit
  correr(bloques) {
    CONVFMT = aCad(this.v.get('CONVFMT'));
    try { for (const b of bloques) this.ej(b); } catch (x) { if (x instanceof Salir) { if (x.st !== null) this.status = x.st; return false; } throw x; }
    return true;
  }
}

class Siguiente {}   // next

// ---------------------------------------------------------------- awk entero en el anfitrión, con E/S
// getline (de la entrada, de ficheros y de órdenes), print > fichero, >> y | orden, close, system, fflush,
// RS (un carácter, párrafos o expresión) y RT, ARGV, ENVIRON, BEGINFILE/ENDFILE, nextfile, FPAT…
// El intérprete no es un generador: cuando necesita algo de fuera (un fichero que aún no ha leído, la salida
// de una orden) lanza Necesita; awkAnf lo consigue (yield) y vuelve a empezar el programa desde el principio
// con lo que ya tiene (es determinista: las órdenes ya hechas no se repiten, se usa lo que dieron).
class Necesita { constructor(q) { this.q = q; } }
class SigFichero {}
const valorDe = (v) => (pareceNumero(v) ? { s: v } : v);
class AwkAnf extends Interprete {
  constructor(prog, vars, mundo, ctx) {
    super(prog, vars);
    Object.assign(this, { mundo, ctx });
    this.nAcc = 0;                 // órdenes hechas en esta vuelta
    this.campos = []; this.reg = ''; this.dentro = new Map();
    this.flushPos = 0;             // hasta dónde ha salido ya la salida estándar (la de las tuberías va aquí)
    this.err = '';
    this.ficheros = new Map();     // lo que este programa ha escrito en ficheros: nombre → texto
    this.salidas = new Map();      // abiertas: nombre → {t: 'f'} o {t: 'p', texto} (| orden)
    this.entF = new Map(); this.entC = new Map();   // getline < fichero, orden | getline: nombre → {texto, p, st}
    this.modo = vars.has('FPAT') ? 'FPAT' : vars.has('FIELDWIDTHS') ? 'FIELDWIDTHS' : 'FS';
    this.argi = 1; this.actual = null; this.usoFichero = false; this.finEntrada = false; this.enEnd = false;
    const argv = new Map(ctx.argv.map((a, i) => [String(i), i ? valorDe(a) : a]));
    this.arr.set('ARGV', argv);
    this.v.set('ARGC', ctx.argv.length);
    this.arr.set('ENVIRON', new Map(ctx.entorno.map(([k, v]) => [k, valorDe(v)])));
    this.arr.set('PROCINFO', new Map([['version', '5.4.2'], ['FS', 'FS']]));
    this.v.set('RT', '');
  }
  // ---- fuera: ficheros y órdenes
  leerFs(f) {   // {texto, p} | null (no existe) | 'dir'
    if (f === '-' || f === '/dev/stdin' || f === '/dev/fd/0') return { texto: this.ctx.entrada, p: 0 };
    if (this.ficheros.has(f)) return { texto: this.ficheros.get(f), p: 0 };
    const k = this.nAcc + '\0' + f;
    if (!this.mundo.leidos.has(k)) throw new Necesita({ t: 'leer', f, k });
    const t = this.mundo.leidos.get(k);
    return t === null || t === 'dir' ? t : { texto: t, p: 0 };
  }
  accion(cmd, entrada) {
    const i = this.nAcc++;
    const r = this.mundo.acciones[i];
    if (r) return r;
    throw new Necesita({ t: 'sh', i, cmd, entrada });
  }
  insertar(t) {
    if (!t) return;
    this.out = this.out.slice(0, this.flushPos) + t + this.out.slice(this.flushPos);
    this.flushPos += t.length;
  }
  escribirA(redir, texto) {
    if (!redir) { this.out += texto; return; }
    const dest = aCad(this.ev(redir.e));
    if (redir.m === '|') {
      let x = this.salidas.get(dest);
      if (!x) { x = { t: 'p', texto: '' }; this.salidas.set(dest, x); this.flushPos = this.out.length; }
      x.texto += texto;
      return;
    }
    if (dest === '/dev/stdout' || dest === '/dev/fd/1' || dest === '-') { this.out += texto; return; }
    if (dest === '/dev/stderr' || dest === '/dev/fd/2') { this.err += texto; return; }
    if (!this.salidas.has(dest)) {
      if (redir.m === '>') this.ficheros.set(dest, '');
      else if (!this.ficheros.has(dest)) { const f = this.leerFs(dest); if (f === 'dir') falla(`fatal: can't redirect to \`${dest}' (Is a directory)`, 2); this.ficheros.set(dest, f ? f.texto : ''); }
      this.salidas.set(dest, { t: 'f' });
    }
    this.ficheros.set(dest, this.ficheros.get(dest) + texto);
  }
  cerrar(n) {
    let r = -1;
    const o = this.salidas.get(n);
    if (o) {
      this.salidas.delete(n);
      r = 0;
      if (o.t === 'p') { this.flushPos = this.out.length; const x = this.accion(n, o.texto); this.insertar(x.out); r = x.st; }
    }
    if (this.entF.has(n)) { this.entF.delete(n); r = 0; }
    if (this.entC.has(n)) { r = this.entC.get(n).st; this.entC.delete(n); }
    return r;
  }
  // ---- registros
  reRS(rs) {
    const k = 'RS\0' + rs;
    let r = this.res.get(k);
    if (!r) { r = new RegExp(reAwk(rs), 'gs' + (verdad(this.v.get('IGNORECASE')) ? 'i' : '')); this.res.set(k, r); }
    return r;
  }
  registro(fl) {   // el siguiente registro de un flujo {texto, p}; null al acabar
    const t = fl.texto;
    const rs = aCad(this.v.get('RS'));
    let fin, sigue, rt;
    if (rs === '') {   // párrafos: los saltos de línea del principio no cuentan
      while (fl.p < t.length && t[fl.p] === '\n') fl.p++;
      if (fl.p >= t.length) return null;
      const re = /\n\n+/g;
      re.lastIndex = fl.p;
      const m = re.exec(t);
      if (m) { fin = m.index; sigue = m.index + m[0].length; rt = m[0]; }
      else if (t.endsWith('\n')) { fin = t.length - 1; sigue = t.length; rt = '\n'; }
      else { fin = sigue = t.length; rt = ''; }
    } else {
      if (fl.p >= t.length) return null;
      if (rs.length === 1) {
        const k = t.indexOf(rs, fl.p);
        if (k < 0) { fin = sigue = t.length; rt = ''; } else { fin = k; sigue = k + 1; rt = rs; }
      } else {
        const re = this.reRS(rs);
        re.lastIndex = fl.p;
        let m;
        while ((m = re.exec(t)) !== null && m[0] === '') { if (++re.lastIndex > t.length) { m = null; break; } }
        if (!m) { fin = sigue = t.length; rt = ''; } else { fin = m.index; sigue = m.index + m[0].length; rt = m[0]; }
      }
    }
    const r = t.slice(fl.p, fin);
    fl.p = sigue;
    this.v.set('RT', rt);
    return r;
  }
  abrirEntrada(x) {   // un operando de la línea de órdenes
    const f = this.leerFs(x);
    if (f === null) falla(`fatal: cannot open file \`${x}' for reading: No such file or directory`, 2);
    if (f === 'dir') { this.err += `awk: warning: command line argument \`${x}' is a directory: skipped\n`; return null; }
    return f;
  }
  siguiente() {   // el siguiente registro de la entrada principal (los ficheros de ARGV); null al acabar
    for (;;) {
      if (!this.actual) {
        if (this.finEntrada) return null;
        const argv = this.arr.get('ARGV') ?? new Map();
        const argc = Math.trunc(aNum(this.v.get('ARGC')));
        while (this.argi < argc && !this.actual) {
          const a = argv.get(String(this.argi++));
          const x = a === undefined ? '' : aCad(a);
          if (x === '') continue;
          const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(x);
          if (m) { this.set(m[1], valorDe(escapes(m[2]))); continue; }
          this.usoFichero = true;
          const f = this.abrirEntrada(x);
          if (f) this.actual = { ...f, nombre: x };
        }
        if (!this.actual) {
          if (this.usoFichero) { this.finEntrada = true; return null; }
          this.usoFichero = true;
          this.actual = { texto: this.ctx.entrada, p: 0, nombre: '' };
        }
        this.v.set('FILENAME', this.actual.nombre);
        this.v.set('FNR', 0);
        if (this.prog.beginfile.length) this.bloquesFichero(this.prog.beginfile);
        if (!this.actual) continue;
      }
      const r = this.registro(this.actual);
      if (r !== null) return r;
      this.acabarFichero();
    }
  }
  acabarFichero() {
    if (this.prog.endfile.length) this.bloquesFichero(this.prog.endfile);
    this.actual = null;
  }
  bloquesFichero(bs) {
    try { for (const b of bs) this.ej(b); } catch (x) { if (x instanceof SigFichero) { this.actual = null; return; } throw x; }
  }
  // ---- campos
  partirReg() {
    if (this.modo === 'FPAT') this.campos = porPatron(this.reg, this.re({ t: 'str', v: aCad(this.v.get('FPAT')) })).partes;
    else if (this.modo === 'FIELDWIDTHS') {
      this.campos = [];
      let p = 0;
      for (const w of aCad(this.v.get('FIELDWIDTHS')).trim().split(/\s+/)) {
        const m = /^(?:(\d+):)?(\d+|\*)$/.exec(w);
        if (!m) break;
        p += +(m[1] ?? 0);
        if (p >= this.reg.length) break;
        const n = m[2] === '*' ? this.reg.length - p : +m[2];
        this.campos.push(this.reg.slice(p, p + n));
        p += n;
      }
    } else this.campos = partirSep(this.reg, aCad(this.v.get('FS')), (src) => this.re({ t: 'str', v: src }), aCad(this.v.get('RS')) === '').partes;
    this.v.set('NF', this.campos.length);
  }
  reconstruir() { this.reg = this.campos.join(aCad(this.v.get('OFS'))); }
  campo(n) {
    if (n === 0) return { s: this.reg };
    if (n < 0) falla(`fatal: attempt to access field ${n}`, 2);
    return { s: this.campos[n - 1] ?? '' };
  }
  local(n) { return this.locales.length > 0 && this.locales[this.locales.length - 1].has(n); }
  set(n, x) {
    super.set(n, x);
    if (this.local(n)) return;
    if (n === 'NF') {
      const k = Math.max(0, Math.trunc(aNum(x)));
      if (k < this.campos.length) this.campos.length = k; else while (this.campos.length < k) this.campos.push('');
      this.reconstruir();
    } else if (n === 'FS' || n === 'FPAT' || n === 'FIELDWIDTHS') this.modo = n;
  }
  asignar(lv, x) {
    if (lv.t !== 'campo') return super.asignar(lv, x);
    const n = Math.trunc(aNum(this.ev(lv.e)));
    if (n < 0) falla(`fatal: attempt to access field ${n}`, 2);
    if (n === 0) { this.reg = aCad(x); this.partirReg(); return; }
    while (this.campos.length < n) this.campos.push('');
    this.campos[n - 1] = aCad(x);
    this.v.set('NF', this.campos.length);
    this.reconstruir();
  }
  // ---- expresiones y sentencias con E/S
  ev(e) {
    if (e.t !== 'getline') return super.ev(e);
    const poner = (r) => { if (e.lv) this.asignar(e.lv, { s: r }); else { this.reg = r; this.partirReg(); } };
    const mas = (n) => this.v.set(n, aNum(this.v.get(n)) + 1);
    if (e.cmd) {
      const cmd = aCad(this.ev(e.cmd));
      let fl = this.entC.get(cmd);
      if (!fl) { this.flushPos = this.out.length; const r = this.accion(cmd, null); fl = { texto: r.out, p: 0, st: r.st }; this.entC.set(cmd, fl); }
      const r = this.registro(fl);
      if (r === null) return 0;
      mas('NR');
      poner(r);
      return 1;
    }
    if (e.file) {
      const f = aCad(this.ev(e.file));
      let fl = this.entF.get(f);
      if (!fl) { const x = this.leerFs(f); if (!x || x === 'dir') return -1; fl = x; this.entF.set(f, fl); }
      const r = this.registro(fl);
      if (r === null) return 0;
      poner(r);
      return 1;
    }
    if (this.enEnd) return 0;
    const r = this.siguiente();
    if (r === null) return 0;
    mas('NR'); mas('FNR');
    poner(r);
    return 1;
  }
  llamada(e) {
    const A = e.args;
    switch (e.f) {
      case 'close': return this.cerrar(aCad(this.ev(A[0])));
      case 'fflush': this.flushPos = this.out.length; return 0;
      case 'system': {
        const cmd = aCad(this.ev(A[0]));
        this.flushPos = this.out.length;
        if (cmd === '') return 0;
        const r = this.accion(cmd, null);
        this.out += r.out;
        this.flushPos = this.out.length;
        return r.st;
      }
      default: return super.llamada(e);
    }
  }
  ej(s) {
    switch (s.t) {
      case 'next': if (this.enEnd || this.enBegin) falla('fatal: `next\' used in BEGIN or END action', 2); throw new Siguiente();
      case 'nextfile': if (this.enEnd || this.enBegin) falla('fatal: `nextfile\' used in BEGIN or END action', 2); throw new SigFichero();
      case 'print': {
        const ofs = aCad(this.v.get('OFS')), ors = aCad(this.v.get('ORS'));
        const xs = s.args.length ? s.args.map((x) => { const v = this.ev(x); return typeof v === 'number' ? numACadena(v, aCad(this.v.get('OFMT'))) : aCad(v); }) : [this.campo(0).s];
        this.escribirA(s.redir, xs.join(ofs) + ors);
        return;
      }
      case 'printf': { const t = sprintf(aCad(this.ev(s.args[0])), s.args.slice(1).map((x) => this.ev(x)), true); this.escribirA(s.redir, t); return; }
      default: return super.ej(s);
    }
  }
  regla(R, i) {
    if (!R.pat) return true;
    if (!R.pat2) return verdad(this.ev(R.pat));
    if (this.dentro.get(i)) { if (verdad(this.ev(R.pat2))) this.dentro.set(i, false); return true; }
    if (verdad(this.ev(R.pat))) { if (!verdad(this.ev(R.pat2))) this.dentro.set(i, true); return true; }
    return false;
  }
  // el programa entero: BEGIN, las líneas, END, y cerrar las tuberías
  todo() {
    const P = this.prog;
    this.enBegin = true;
    let sigue = this.correr(P.begin);
    this.enBegin = false;
    if (sigue && (P.reglas.length || P.end.length || P.beginfile.length || P.endfile.length)) {
      try {
        for (let r; (r = this.siguiente()) !== null;) {
          this.v.set('NR', aNum(this.v.get('NR')) + 1);
          this.v.set('FNR', aNum(this.v.get('FNR')) + 1);
          this.reg = r;
          this.partirReg();
          try {
            for (let i = 0; i < P.reglas.length; i++) { const R = P.reglas[i]; if (this.regla(R, i)) this.ej(R.accion ?? { t: 'print', args: [], redir: null }); }
          } catch (x) {
            if (x instanceof Siguiente) continue;
            if (x instanceof SigFichero) { this.acabarFichero(); continue; }
            throw x;
          }
        }
      } catch (x) {
        if (!(x instanceof Salir)) throw x;
        if (x.st !== null) this.status = x.st;
      }
    }
    this.enEnd = true;
    if (this.actual) { this.actual = null; }
    this.correr(P.end);
    for (const [n, o] of [...this.salidas]) if (o.t === 'p') this.cerrar(n);
  }
}

// awk en el anfitrión: function* (u, args), como las órdenes de utiles.js
export function* awkAnf(u, args) {
  if (!u.shell) nativoNo('awk with I/O');
  const A = args.map(L1);
  const piezas = [], vars = [];
  let fs = null, k = 0;
  const pide = (o) => { if (k + 1 >= A.length) falla(`option requires an argument -- ${o}`, 2); return A[++k]; };
  const LARGAS = { 'field-separator': 'F', assign: 'v', file: 'f', source: 'e', version: 'V', help: 'h', posix: '', traditional: '', 're-interval': '',
    sandbox: '', 'characters-as-bytes': '', lint: '', 'use-lc-numeric': '', 'non-decimal-data': '', 'optimize': '', 'no-optimize': '' };
  for (; k < A.length; k++) {
    const a = A[k];
    if (a === '--') { k++; break; }
    if (a[0] !== '-' || a === '-') break;
    if (a.startsWith('--')) {
      const q = a.indexOf('=');
      const nom0 = q < 0 ? a.slice(2) : a.slice(2, q);
      const cands = Object.keys(LARGAS).filter((x) => x.startsWith(nom0));
      const nom = cands.includes(nom0) ? nom0 : cands.length === 1 ? cands[0] : null;
      if (!nom) falla(`${a}: unknown option`, 2);
      const c = LARGAS[nom];
      const val = c && 'Fvfe'.includes(c) ? (q < 0 ? pide(nom) : a.slice(q + 1)) : null;
      if (c === 'F') fs = val; else if (c === 'v') vars.push(val); else if (c === 'f') piezas.push({ f: val }); else if (c === 'e') piezas.push({ t: val });
      else if (c === 'V') { u.out('GNU Awk 5.4.2, API 4.1, PMA Avon 8-g1, (GNU MPFR 4.2.2, GNU MP 6.3.0)\n'); return u.st(0); }
      else if (c === 'h') { u.out('Usage: awk [POSIX or GNU style options] -f progfile [--] file ...\n'); return u.st(0); }
      continue;
    }
    const c = a[1];
    const resto = a.slice(2);
    if (c === 'F') fs = resto || pide('F');
    else if (c === 'v') vars.push(resto || pide('v'));
    else if (c === 'f') piezas.push({ f: resto || pide('f') });
    else if (c === 'e') piezas.push({ t: resto || pide('e') });
    else if (c === 'V') { u.out('GNU Awk 5.4.2, API 4.1, PMA Avon 8-g1, (GNU MPFR 4.2.2, GNU MP 6.3.0)\n'); return u.st(0); }
    else if ('bcCdDghiklLMnNoOpPrsStyz'.includes(c)) { /* opciones de gawk sin efecto aquí */ }
    else falla(`${a}: unknown option`, 2);
  }
  if (!piezas.length) {
    if (k >= A.length) { u.err('Usage: awk [POSIX or GNU style options] -f progfile [--] file ...\n'); return u.st(2); }
    piezas.push({ t: A[k++] });
  }
  const operandos = A.slice(k);
  const fuera = (f) => aTextoL(f);   // nombre (latin1) → texto de la shell
  const trozos = [];
  for (const p of piezas) {
    if (p.t !== undefined) { trozos.push(p.t); continue; }
    const nd = u.fs.get(u.ruta(fuera(p.f)));
    if (!nd || nd.t !== 'f') falla(`fatal: can't open source file \`${p.f}' for reading: No such file or directory`, 2);
    trozos.push(latin1(yield* u.leerBytes(fuera(p.f))));
  }
  const P = analizarAwk(trozos.join('\n'), { anf: true });
  const iv = new Map();
  for (const v of vars) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(v);
    if (!m) falla(`fatal: \`${v}' is not a legal variable name`, 2);
    iv.set(m[1], valorDe(escapes(m[2])));
  }
  if (fs !== null) iv.set('FS', fs === 't' ? '\t' : escapes(fs));
  const ctx = { argv: ['awk', ...operandos], entrada: latin1(u.entradaBytes()), entorno: (u.entorno?.() ?? []).map(([n, v]) => [L1(n), L1(v)]) };
  const mundo = { leidos: new Map(), acciones: [], escritos: new Map() };
  function* leer(k2, f) {
    const nd = u.fs.get(u.ruta(fuera(f)));
    let t;
    if (!nd) t = null;
    else if (nd.t === 'd') t = 'dir';
    else if (nd.t === 'c') { if (nd.dev === 'null') t = ''; else nativoNo(`awk reading ${f}`); }
    else t = latin1(yield* u.leerBytes(fuera(f)));
    mundo.leidos.set(k2, t);
  }
  for (const a of operandos) if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(a) && a !== '-' && a !== '/dev/stdin') yield* leer('0\0' + a, a);
  function* volcar(I) {
    for (const [f, t] of I.ficheros) {
      if (mundo.escritos.get(f) === t) continue;
      yield* u.escribir(u.ruta(fuera(f)), aTextoL(t), false);
      mundo.escritos.set(f, t);
    }
  }
  let I, error = null;
  for (let vuelta = 0; ; vuelta++) {
    if (vuelta > 4000) nativoNo('awk with so many commands or files');
    I = new AwkAnf(P, new Map(iv), mundo, ctx);
    try { I.todo(); break; }
    catch (x) {
      if (x instanceof Necesita) {
        const q = x.q;
        if (q.t === 'leer') { yield* leer(q.k, q.f); continue; }
        yield* volcar(I);
        const r = yield* u.shell(aTextoL(q.cmd), q.entrada === null ? null : aTextoL(q.entrada));
        mundo.acciones[q.i] = { out: L1(r.out), st: r.st };
        continue;
      }
      if (x instanceof ErrorOrden) { error = x; break; }
      if (x instanceof Siguiente || x instanceof SigFichero) { error = new ErrorOrden('fatal: `next\' used in function called from BEGIN or END', 2); break; }
      throw x;
    }
  }
  yield* volcar(I);
  if (I.out) u.out(aTextoL(I.out));
  if (I.err) u.err(aTextoL(I.err));
  if (error) { u.err(`awk: ${error.message}\n`); return u.st(error.status ?? 2); }
  return u.st(I.status ?? 0);
}

// Partir una cadena como los campos (FS ' ': blancos; un carácter; si no, expresión)
function partir(s, fs, re) { return partirSep(s, fs, re).partes; }

// Partir con los separadores (split de gawk con 4 argumentos): seps[i] va entre partes[i] y partes[i+1]
// (1, 2…); con FS ' ', seps[0] es el blanco del principio y seps[n] el del final. parrafo: RS "" (el
// salto de línea también separa).
function partirSep(s, fs, re, parrafo = false) {
  if (fs === ' ') {
    const partes = [], seps = [];
    const r = /[^ \t\n]+/g;
    let m, a = 0;
    while ((m = r.exec(s)) !== null) {
      if (m.index > a) seps[partes.length] = s.slice(a, m.index);
      partes.push(m[0]);
      a = m.index + m[0].length;
    }
    if (a < s.length) seps[partes.length] = s.slice(a);
    return { partes, seps };
  }
  if (s === '') return { partes: [], seps: [] };
  if (fs === '') return { partes: [...s], seps: [] };
  if (fs.length === 1 && fs !== '\\' && !parrafo) {
    const partes = s.split(fs);
    return { partes, seps: [undefined, ...partes.slice(1).map(() => fs)] };
  }
  const src = fs.length === 1 ? (fs === '\\' ? '\\\\' : fs.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')) : null;
  return porRe(s, parrafo ? new RegExp(`(?:${src ?? re(fs).source})|\n`, 's') : src !== null ? new RegExp(src, 's') : re(fs));
}
// Partir por una expresión (las coincidencias vacías no cuentan)
function porRe(s, re) {
  const g = new RegExp(re.source, re.flags.replace('g', '') + 'g');
  const partes = [], seps = [undefined];
  let a = 0, m;
  if (s === '') return { partes, seps: [] };
  while ((m = g.exec(s)) !== null) {
    if (m[0] === '') { g.lastIndex++; if (g.lastIndex > s.length) break; continue; }
    partes.push(s.slice(a, m.index));
    seps.push(m[0]);
    a = m.index + m[0].length;
  }
  partes.push(s.slice(a));
  return { partes, seps };
}
// patsplit y FPAT: las partes son las coincidencias
function porPatron(s, re) {
  const g = new RegExp(re.source, re.flags.replace('g', '') + 'g');
  const partes = [], seps = [];
  let a = 0, m;
  while ((m = g.exec(s)) !== null) {
    if (m[0] === '') { g.lastIndex++; if (g.lastIndex > s.length) break; continue; }
    seps[partes.length] = s.slice(a, m.index);
    partes.push(m[0]);
    a = m.index + m[0].length;
  }
  seps[partes.length] = s.slice(a);
  return { partes, seps: seps.map((x) => (x === '' ? undefined : x)) };
}

// sub, gsub, gensub: sustituir la coincidencia `cual` (0: todas), con la regla de POSIX de que una vacía justo
// detrás de la anterior no cuenta. f(m) da el texto nuevo.
function sustituirAwk(s, re, f, cual) {
  const g = new RegExp(re.source, re.flags.replace('g', '') + 'g');
  let res = '', copiado = 0, pos = 0, finAnt = -1, n = 0, hechos = 0;
  while (pos <= s.length) {
    g.lastIndex = pos;
    const m = g.exec(s);
    if (!m) break;
    const ini = m.index, fin = ini + m[0].length;
    if (fin === ini && ini === finAnt) { pos = ini + 1; continue; }
    n++;
    if (cual === 0 || n === cual) { res += s.slice(copiado, ini) + f(m); copiado = fin; hechos++; if (cual) break; }
    finAnt = fin;
    pos = fin === ini ? fin + 1 : fin;
  }
  return { s: res + s.slice(copiado), n: hechos };
}

// Expresión de awk (ERE con lo de gawk: \y \< \> \s \S \w \W \` \' e intervalos) → fuente de RegExp
const CLASES_ERE = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: ' \\t\\n\\r\\f\\v', blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~', print: ' -~', graph: '!-~', cntrl: '\\x00-\\x1f\\x7f', xdigit: '0-9A-Fa-f' };
const ESC_ERE = { n: '\n', t: '\t', r: '\r', f: '\f', v: '\v', a: '\x07', b: '\b' };
const lit = (c) => (/[\\^$.*+?()[\]{}|/-]/.test(c) ? '\\' + c : c === '\n' ? '\\n' : c);
export function reAwk(src) {
  let o = '', i = 0, inicio = true;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '[') {
      let j = i + 1, neg = false, cl = '';
      if (src[j] === '^') { neg = true; j++; }
      if (src[j] === ']') { cl += '\\]'; j++; }
      while (j < n && src[j] !== ']') {
        if (src[j] === '[' && src[j + 1] === ':') {
          const k = src.indexOf(':]', j + 2);
          if (k > 0 && CLASES_ERE[src.slice(j + 2, k)] !== undefined) { cl += CLASES_ERE[src.slice(j + 2, k)]; j = k + 2; continue; }
        }
        if (src[j] === '[' && (src[j + 1] === '=' || src[j + 1] === '.')) {
          const k = src.indexOf(src[j + 1] + ']', j + 2);
          if (k > 0) { cl += src.slice(j + 2, k).replace(/[\\\]^-]/g, '\\$&'); j = k + 2; continue; }
        }
        if (src[j] === '\\' && j + 1 < n) {
          const d = src[j + 1];
          cl += ESC_ERE[d] !== undefined ? lit(ESC_ERE[d]) : lit(d);
          j += 2;
          continue;
        }
        const x = src[j];
        cl += x === '[' || x === '^' ? '\\' + x : x === '\n' ? '\\n' : x;
        j++;
      }
      if (j >= n) falla(`fatal: Unmatched [, [^, [:, [., or [=: /${src}/`, 2);
      o += (neg ? '[^' : '[') + cl + ']';
      i = j + 1;
      inicio = false;
      continue;
    }
    if (c === '\\') {
      const d = src[i + 1];
      i += 2;
      inicio = false;
      if (d === undefined) { o += '\\\\'; break; }
      if (d === 'y') o += '\\b';
      else if (d === 'B') o += '\\B';
      else if (d === '<') o += '\\b(?=\\w)';
      else if (d === '>') o += '\\b(?<=\\w)';
      else if (d === '`') o += '(?<![\\s\\S])';
      else if (d === "'") o += '(?![\\s\\S])';
      else if (d === 's') o += '[ \\t\\n\\r\\f\\v]';
      else if (d === 'S') o += '[^ \\t\\n\\r\\f\\v]';
      else if (d === 'w' || d === 'W') o += '\\' + d;
      else if (ESC_ERE[d] !== undefined) o += lit(ESC_ERE[d]);
      else if (/[0-7]/.test(d)) { let v = +d, k = 0; while (k < 2 && /[0-7]/.test(src[i] ?? '')) { v = v * 8 + +src[i]; i++; k++; } o += lit(String.fromCharCode(v & 255)); }
      else o += lit(d);
      continue;
    }
    if ((c === '*' || c === '+' || c === '?') && inicio) { o += '\\' + c; i++; inicio = false; continue; }
    if (c === '{') {
      const m = /^\{(\d*)(,?)(\d*)\}/.exec(src.slice(i));
      if (m && !inicio && (m[1] || m[3])) { o += '{' + (m[1] || '0') + m[2] + m[3] + '}'; i += m[0].length; continue; }
      o += '\\{'; i++; inicio = false; continue;
    }
    if (c === '}') { o += '\\}'; i++; inicio = false; continue; }
    if (c === '/') { o += '\\/'; i++; inicio = false; continue; }
    if (c === '\n') { o += '\\n'; i++; inicio = false; continue; }
    o += c;
    inicio = c === '(' || c === '|' || c === '^';
    i++;
  }
  return o;
}

// strftime de C (LC_ALL=C, TZ=UTC)
const DIAS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MESES_L = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function strftime(fmt, ts) {
  const d = fechaLocal(ts * 1000);
  const Y = d.getUTCFullYear(), M = d.getUTCMonth(), D = d.getUTCDate(), h = d.getUTCHours(), mi = d.getUTCMinutes(), se = d.getUTCSeconds(), w = d.getUTCDay();
  const yd = Math.floor((Date.UTC(Y, M, D) - Date.UTC(Y, 0, 1)) / 864e5);
  const p2 = (x) => String(x).padStart(2, '0');
  const iso = () => {   // año y semana ISO 8601
    const t = new Date(Date.UTC(Y, M, D));
    const dia = (w + 6) % 7;
    t.setUTCDate(t.getUTCDate() - dia + 3);
    const a = t.getUTCFullYear();
    const sem = 1 + Math.round(((t - Date.UTC(a, 0, 4)) / 864e5 - 3 + ((new Date(Date.UTC(a, 0, 4)).getUTCDay() + 6) % 7)) / 7);
    return [a, sem];
  };
  return fmt.replace(/%([%aAbBcCdDeFgGhHIjklmMnprRsStTuUVwWxXyYzZ])/g, (_, c) => {
    switch (c) {
      case '%': return '%';
      case 'a': return DIAS[w].slice(0, 3);
      case 'A': return DIAS[w];
      case 'b': case 'h': return MESES_L[M].slice(0, 3);
      case 'B': return MESES_L[M];
      case 'c': return strftime('%a %b %e %H:%M:%S %Y', ts);
      case 'C': return p2(Math.floor(Y / 100));
      case 'd': return p2(D);
      case 'D': return strftime('%m/%d/%y', ts);
      case 'e': return String(D).padStart(2, ' ');
      case 'F': return strftime('%Y-%m-%d', ts);
      case 'g': return p2(iso()[0] % 100);
      case 'G': return String(iso()[0]);
      case 'H': return p2(h);
      case 'I': return p2(h % 12 || 12);
      case 'j': return String(yd + 1).padStart(3, '0');
      case 'k': return String(h).padStart(2, ' ');
      case 'l': return String(h % 12 || 12).padStart(2, ' ');
      case 'm': return p2(M + 1);
      case 'M': return p2(mi);
      case 'n': return '\n';
      case 'p': return h < 12 ? 'AM' : 'PM';
      case 'r': return strftime('%I:%M:%S %p', ts);
      case 'R': return strftime('%H:%M', ts);
      case 's': return String(ts);
      case 'S': return p2(se);
      case 't': return '\t';
      case 'T': return strftime('%H:%M:%S', ts);
      case 'u': return String(w || 7);
      case 'U': return p2(Math.floor((yd + 7 - w) / 7));
      case 'V': return p2(iso()[1]);
      case 'w': return String(w);
      case 'W': return p2(Math.floor((yd + 7 - ((w + 6) % 7)) / 7));
      case 'x': return strftime('%m/%d/%y', ts);
      case 'X': return strftime('%H:%M:%S', ts);
      case 'y': return p2(Y % 100);
      case 'Y': return String(Y);
      case 'z': return zonaTexto(ts * 1000);
      case 'Z': return ZONA.nombre ? zonaTexto(ts * 1000) : 'UTC';
      default: return '%' + c;
    }
  });
}
// rand(): un generador con semilla (no da los mismos números que gawk)
function azar(semilla) {
  let a = (semilla >>> 0) ^ 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- traducir las reglas de línea
const OP = {
  HALT: 0, NUM: 1, STR: 2, FLD: 3, FLDK: 4, NF: 5, NR: 6, TGET: 7, TSET: 8, ADD: 9, SUB: 10, MUL: 11, DIV: 12, MOD: 13, POW: 14,
  NEG: 15, NOT: 16, TONUM: 17, LT: 18, LE: 19, GT: 20, GE: 21, EQ: 22, NE: 23, MATCH: 24, CAT: 25, JMP: 26, JZ: 27, JNZ: 28,
  DUP: 29, POP: 30, PRINT: 31, PRINTF: 32, NEXT: 33, ACC: 34, LEN: 35, SUBSTR: 36, INDEX: 37, UPPER: 38, LOWER: 39, INT: 40,
  RANGE: 41, CALL: 42, RET: 43, EXIT: 44, REC: 45, BOOL: 46, UNINIT: 47, ACCA: 48, FIRST: 49, KEY: 50, VAL: 51,
  FNR: 52, IN: 53, GET: 54, SET: 55, CREA: 56, TERMINADA: 57, IRREGULAR: 58,
};
const ESPECIALES = new Set(['NR', 'FNR', 'NF', 'FS', 'OFS', 'ORS', 'RS', 'SUBSEP', 'OFMT', 'CONVFMT', 'FILENAME', 'RSTART', 'RLENGTH', 'ENVIRON']);

// Clasifica las variables de las reglas de línea y comprueba que se puede hacer en paralelo
function clasificar(prog, constantes, leidas = null) {
  const usos = new Map();   // nombre → {lee, asigna, suma, reglas:Set}
  const u = (n) => { if (!usos.has(n)) usos.set(n, { lee: 0, asigna: 0, suma: 0, reglas: new Set() }); return usos.get(n); };
  const tablasEnEnd = new Set(), varsEnEnd = new Set();
  const mirarEnd = (x) => {
    if (!x || typeof x !== 'object') return;
    if (x.t === 'var') { if (x.v === 'NF') no('NF in END'); varsEnEnd.add(x.v); }
    if (x.t === 'idx' || x.t === 'in' || x.t === 'forin' || x.t === 'delete') tablasEnEnd.add(x.arr);
    if (x.t === 'campo' || (x.t === 'llam' && ['length', 'sub', 'gsub', 'split', 'match'].includes(x.f) && !x.args.length)) no('$0 or the fields in END');
    if (x.t === 're') no('/re/ (on $0) in END');
    for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach(mirarEnd); else if (v && typeof v === 'object') mirarEnd(v);
  };
  prog.end.forEach(mirarEnd);
  prog.funciones.forEach((f) => mirarEnd(f.cuerpo));

  // Tablas en las reglas: solo a[k] += v, a[k] -= v, a[k]++ (sumas en la GPU) y a[k]++ como condición
  // (¿es la primera vez?, como en !visto[$0]++)
  const tablas = new Map();
  let primeras = 0;
  const tabla = (n) => {
    if (ESPECIALES.has(n)) no(`${n} as an array`);
    if (!tablas.has(n)) tablas.set(n, { primera: false });
    return tablas.get(n);
  };
  function expr(e, r, valor = true, bool = false) {
    if (!e) return;
    switch (e.t) {
      case 'not': expr(e.a, r, true, true); return;
      case 'and': case 'or': expr(e.a, r, true, true); expr(e.b, r, true, true); return;
      case 'cond': expr(e.c, r, true, true); expr(e.a, r); expr(e.b, r); return;
      case 'grupo': expr(e.e, r, valor, bool); return;
      case 'var':
        if (ESPECIALES.has(e.v)) { if (e.v === 'ENVIRON') no('ENVIRON'); return; }
        u(e.v).lee++; u(e.v).reglas.add(r); return;
      case 'asg':
        if (e.lv.t === 'idx') {
          if (leidas?.has(e.lv.arr)) no(`writing to ${e.lv.arr} outside NR == FNR`);
          if (valor || !['+=', '-='].includes(e.op)) no('a[k] = … in the line rules (a[k] += …, a[k]++ and !a[k]++ do work)');
          tabla(e.lv.arr); e.lv.keys.forEach((x) => expr(x, r)); expr(e.e, r);
          return;
        }
        if (e.lv.t !== 'var') no(e.lv.t === 'campo' ? 'assigning to a field ($n = …)' : 'arrays (a[k]) in the line rules');
        if (ESPECIALES.has(e.lv.v)) no(`changing ${e.lv.v} in the line rules`);
        if (e.op === '=' || valor || !['+=', '-='].includes(e.op)) { u(e.lv.v).asigna++; if (e.op !== '=') u(e.lv.v).lee++; }
        else u(e.lv.v).suma++;
        u(e.lv.v).reglas.add(r);
        expr(e.e, r);
        return;
      case 'inc':
        if (e.lv.t === 'idx') {
          if (leidas?.has(e.lv.arr)) no(`writing to ${e.lv.arr} outside NR == FNR`);
          const T = tabla(e.lv.arr);
          e.lv.keys.forEach((x) => expr(x, r));
          if (valor) {
            if (!bool || e.pre || e.op !== '++') no('a[k]++ as a value (!a[k]++ or a[k]++ as a condition do work)');
            T.primera = true; primeras++;
          }
          return;
        }
        if (e.lv.t !== 'var') no(e.lv.t === 'campo' ? '$n++' : 'arrays (a[k]) in the line rules');
        if (ESPECIALES.has(e.lv.v)) no(`changing ${e.lv.v} in the line rules`);
        if (valor) { u(e.lv.v).asigna++; u(e.lv.v).lee++; } else u(e.lv.v).suma++;
        u(e.lv.v).reglas.add(r);
        return;
      case 'idx': case 'in':
        if (leidas?.has(e.arr)) { e.keys.forEach((x) => expr(x, r)); return; }
        no('reading an array (a[k], k in a) in the line rules');
      case 'usr': no('user functions in the line rules');
      case 'llam':
        if (!['length', 'substr', 'index', 'toupper', 'tolower', 'int'].includes(e.f)) no(`${e.f}() in the line rules`);
        if (e.f === 'length' && e.args.length === 1 && e.args[0].t === 'var' && tablasEnEnd.has(e.args[0].v)) no('length of an array');
        e.args.forEach((x) => expr(x, r));
        return;
      case 'match':
        expr(e.a, r);
        if (e.re.t !== 're' && e.re.t !== 'str') no('expressions computed on each line (~ with variables)');
        return;
      default:
        for (const v of Object.values(e)) if (Array.isArray(v)) v.forEach((x) => (x && typeof x === 'object' && x.t ? expr(x, r) : null)); else if (v && typeof v === 'object' && v.t) expr(v, r);
    }
  }
  function sent(s, r) {
    if (!s) return;
    switch (s.t) {
      case 'block': s.xs.forEach((x) => sent(x, r)); return;
      case 'expr': expr(s.e, r, false); return;
      case 'print': case 'printf': s.args.forEach((x) => expr(x, r)); return;
      case 'if': expr(s.c, r, true, true); sent(s.a, r); sent(s.b, r); return;
      case 'while': case 'do': expr(s.c, r, true, true); sent(s.a, r); return;
      case 'for': sent(s.i0, r); expr(s.c, r, true, true); sent(s.u, r); sent(s.a, r); return;
      case 'forin': no('for (k in array) in the line rules');
      case 'delete': no('delete in the line rules');
      case 'next': case 'break': case 'continue': return;
      case 'exit': if (s.e) no('exit with a status in the line rules'); return;
      case 'return': no('return outside a function');
      default: no(s.t);
    }
  }
  prog.reglas.forEach((R, r) => {
    if (R.pat2 && (usaPrimera(R.pat) || usaPrimera(R.pat2))) no('a[k]++ in a range (p1, p2)');
    expr(R.pat, r, true, true); expr(R.pat2, r, true, true); sent(R.accion, r);
  });
  if (primeras > 1) no('more than one a[k]++ as a condition');
  for (const [n, T] of tablas) {
    if (usos.has(n)) no(`${n} as both an array and a variable`);
    const v = constantes.get(n);
    if (v !== undefined && !(v instanceof Map)) no(`${n} as both an array and a variable`);
    if (T.primera && v instanceof Map && v.size) no(`!${n}[k]++ with ${n} already filled in BEGIN`);
  }

  const clase = new Map();
  const pasan = [];
  for (const [n, x] of usos) {
    if (x.asigna === 0 && x.suma === 0) { clase.set(n, 'const'); continue; }
    if (x.asigna === 0 && x.lee === 0) { clase.set(n, 'suma'); continue; }
    if (x.reglas.size === 1 && !varsEnEnd.has(n) && asignadaAntes(prog.reglas[[...x.reglas][0]], n)) { clase.set(n, 'temp'); continue; }
    pasan.push(n);   // pasa de una línea a la siguiente: las líneas, en orden (awk_seq)
  }
  return { clase, tablas, primeras: primeras > 0, pasan };
}
// END {for (k in a) cuerpo}, con a una tabla de las reglas (vacía tras BEGIN) y un cuerpo de print, printf
// e if sobre k, a[k] y constantes: se hace en la GPU, clave a clave. Si no, null (lo hace el anfitrión)
function finEnGpu(prog, tablaId, clase, interp) {
  if (prog.funciones.length) return null;
  let xs = prog.end;
  while (xs.length === 1 && xs[0].t === 'block') xs = xs[0].xs;
  if (xs.length !== 1 || xs[0].t !== 'forin') return null;
  const F = xs[0];
  if (!tablaId.has(F.arr)) return null;
  const ini = interp.v.get(F.arr);
  if (ini instanceof Map ? ini.size > 0 : ini !== undefined) return null;
  const VARIAN = new Set(['NR', 'FNR', 'NF', 'FILENAME', 'RSTART', 'RLENGTH', 'ENVIRON']);
  const ex = (x) => {
    switch (x.t) {
      case 'num': case 'str': return true;
      case 'grupo': return ex(x.e);
      case 'var': {
        if (x.v === F.v) return true;
        const c = clase.get(x.v);
        return !VARIAN.has(x.v) && c !== 'temp' && c !== 'suma' && !tablaId.has(x.v) && !(interp.v.get(x.v) instanceof Map);
      }
      case 'idx': return x.arr === F.arr && x.keys.length === 1 && x.keys[0].t === 'var' && x.keys[0].v === F.v;
      case 'cond': return ex(x.c) && ex(x.a) && ex(x.b);
      case 'or': case 'and': case 'bin': case 'cmp': return ex(x.a) && ex(x.b);
      case 'not': case 'neg': case 'pos': return ex(x.a);
      case 'match': return ex(x.a) && (x.re.t === 're' || x.re.t === 'str');
      case 'cat': return x.xs.every(ex);
      case 'llam':
        if (x.f === 'length') return x.args.length === 1 && ex(x.args[0]);
        return ['substr', 'index', 'toupper', 'tolower', 'int'].includes(x.f) && x.args.every(ex);
      default: return false;
    }
  };
  const st = (x) => {
    switch (x.t) {
      case 'block': return x.xs.every(st);
      case 'print': case 'printf': return x.args.length > 0 && x.args.every(ex);
      case 'if': return ex(x.c) && st(x.a) && (!x.b || st(x.b));
      default: return false;
    }
  };
  return st(F.a) ? F : null;
}
function usaPrimera(x) {
  if (!x || typeof x !== 'object') return false;
  if (x.t === 'inc' && x.lv?.t === 'idx') return true;
  return Object.values(x).some((v) => (Array.isArray(v) ? v.some(usaPrimera) : v && typeof v === 'object' && usaPrimera(v)));
}

// En la regla, ¿se asigna n en el nivel de arriba antes de que nadie la lea?
function asignadaAntes(R, n) {
  if (R.pat && usa(R.pat, n)) return false;
  if (R.pat2 && usa(R.pat2, n)) return false;
  if (!R.accion) return false;
  for (const s of R.accion.xs) {
    if (s.t === 'expr' && s.e.t === 'asg' && s.e.op === '=' && s.e.lv.t === 'var' && s.e.lv.v === n) return !usa(s.e.e, n);
    if (s.t === 'for' && s.i0 && s.i0.t === 'expr' && s.i0.e.t === 'asg' && s.i0.e.op === '=' && s.i0.e.lv.v === n) return !usa(s.i0.e.e, n);
    if (usa(s, n)) return false;
  }
  return false;
}
// ¿v = … v … con v entre otros dos trozos? (o dentro de una función: v = f(v))
function creceEnMedio(x) {
  if (!x || typeof x !== 'object') return false;
  if (x.t === 'asg' && x.op === '=' && x.lv?.t === 'var') {
    const v = x.lv.v, xs = x.e?.t === 'cat' ? x.e.xs : [];
    const solo = (y) => { while (y?.t === 'grupo') y = y.e; return y?.t === 'var' && y.v === v; };
    if (xs.some((y, i) => usa(y, v) && !(solo(y) && (i === 0 || i === xs.length - 1)))) return true;
  }
  return Object.values(x).some((y) => (Array.isArray(y) ? y.some(creceEnMedio) : creceEnMedio(y)));
}
function usa(x, n) {
  if (!x || typeof x !== 'object') return false;
  if (x.t === 'var' && x.v === n) return true;
  for (const v of Object.values(x)) {
    if (Array.isArray(v)) { if (v.some((y) => usa(y, n))) return true; }
    else if (v && typeof v === 'object' && usa(v, n)) return true;
  }
  return false;
}

// NR == FNR {…; next} (la primera regla): con las líneas del primer fichero se llenan tablas (a[k], a[k] = v,
// a[k]++, a[k] += v, s += v); las demás reglas, en el segundo, solo las leen (k in a, a[k], s). En la GPU:
// una primera pasada mete el primer fichero en la tabla y la segunda recorre el segundo. null: no es eso.
const esNRFNR = (x) => {
  while (x && x.t === 'grupo') x = x.e;
  if (!x || x.t !== 'cmp' || x.op !== '==') return false;
  const n = (y) => { while (y && y.t === 'grupo') y = y.e; return y?.t === 'var' ? y.v : null; };
  const a = n(x.a), b = n(x.b);
  return (a === 'NR' && b === 'FNR') || (a === 'FNR' && b === 'NR');
};
function fasesDe(prog) {
  const R0 = prog.reglas[0];
  if (!R0 || R0.pat2 || !esNRFNR(R0.pat) || !R0.accion) return null;
  const xs = R0.accion.xs.filter((x) => !(x.t === 'block' && !x.xs.length));
  if (!xs.length || xs[xs.length - 1].t !== 'next') return null;
  if (prog.funciones.length) no('user functions with NR == FNR');
  const tablas = new Map();   // nombre → 'set' | 'suma' | 'crea'
  const escalares = new Set();
  const asig = new Set();
  asignadas(prog.reglas.slice(1), asig);
  const tipo = (n, k) => {
    if (ESPECIALES.has(n)) no(`${n} as an array`);
    const v = tablas.get(n);
    if (v && v !== 'crea' && k !== 'crea' && v !== k) no(`${n}[k] = … and ${n}[k] += … together`);
    if (!v || v === 'crea') tablas.set(n, k);
  };
  const OKF = ['length', 'substr', 'index', 'toupper', 'tolower', 'int'];
  const ex = (x) => {
    switch (x.t) {
      case 'num': case 'str': case 're': return;
      case 'grupo': ex(x.e); return;
      case 'campo': ex(x.e); return;
      case 'var':
        if (['NR', 'FNR', 'NF'].includes(x.v)) return;
        if (ESPECIALES.has(x.v) || asig.has(x.v) || escalares.has(x.v)) no(`${x.v} in NR == FNR {…}`);
        return;
      case 'cond': ex(x.c); ex(x.a); ex(x.b); return;
      case 'or': case 'and': case 'bin': case 'cmp': ex(x.a); ex(x.b); return;
      case 'not': case 'neg': case 'pos': ex(x.a); return;
      case 'match': ex(x.a); if (x.re.t !== 're' && x.re.t !== 'str') no('~ with variables'); return;
      case 'cat': x.xs.forEach(ex); return;
      case 'llam': if (!OKF.includes(x.f)) no(`${x.f}() in NR == FNR {…}`); x.args.forEach(ex); return;
      default: no(`${x.t} in NR == FNR {…}`);
    }
  };
  const sint = (n) => '\u0001' + n;   // s += v: una tabla con la clave ""
  const vacia = { t: 'str', v: '' };
  const st = (x) => {
    switch (x.t) {
      case 'block': return { ...x, xs: x.xs.map(st) };
      case 'if': ex(x.c); return { ...x, a: st(x.a), b: x.b ? st(x.b) : x.b };
      case 'expr': {
        const y = x.e;
        if (y.t === 'idx') { tipo(y.arr, 'crea'); y.keys.forEach(ex); return x; }
        if (y.t === 'asg' && y.lv.t === 'idx') {
          if (y.op === '=') tipo(y.lv.arr, 'set'); else if (y.op === '+=' || y.op === '-=') tipo(y.lv.arr, 'suma'); else no(`${y.op} on an array`);
          y.lv.keys.forEach(ex); ex(y.e); return x;
        }
        if (y.t === 'inc' && y.lv.t === 'idx') { tipo(y.lv.arr, 'suma'); y.lv.keys.forEach(ex); return x; }
        if ((y.t === 'asg' && (y.op === '+=' || y.op === '-=')) || y.t === 'inc') {
          if (y.lv.t !== 'var' || ESPECIALES.has(y.lv.v) || asig.has(y.lv.v)) no('that assignment in NR == FNR {…}');
          escalares.add(y.lv.v); tipo(sint(y.lv.v), 'suma');
          if (y.t === 'asg') ex(y.e);
          return { t: 'expr', e: { ...y, lv: { t: 'idx', arr: sint(y.lv.v), keys: [vacia] } } };
        }
        no('that statement in NR == FNR {…}');
      }
      default: no(`${x.t} in NR == FNR {…}`);
    }
  };
  const uno = xs.slice(0, -1).map(st);
  for (const n of tablas.keys()) if (asig.has(n)) no(`${n} as both an array and a variable`);
  // el END (en el anfitrión) no ve las tablas del primer fichero
  const enEnd = (x) => {
    if (!x || typeof x !== 'object') return;
    if ((x.t === 'var' && (escalares.has(x.v) || tablas.has(x.v) || x.v === 'FNR')) || ((x.t === 'idx' || x.t === 'in' || x.t === 'forin' || x.t === 'delete') && tablas.has(x.arr))) no('the arrays of NR == FNR (or FNR) in END');
    for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach(enEnd); else if (v && typeof v === 'object') enEnd(v);
  };
  prog.end.forEach(enEnd);
  // en las demás reglas, s (del primer fichero) es la tabla de clave ""
  const cambiar = (x) => {
    if (Array.isArray(x)) return x.map(cambiar);
    if (!x || typeof x !== 'object') return x;
    if (x.t === 'var' && escalares.has(x.v)) return { t: 'idx', arr: sint(x.v), keys: [vacia] };
    if (x.t === 'forin' && tablas.has(x.arr)) no('for (k in a) over the array of NR == FNR');
    if (x.t === 'delete' && tablas.has(x.arr)) no('delete on the array of NR == FNR');
    const y = {};
    for (const [k, v] of Object.entries(x)) y[k] = cambiar(v);
    return y;
  };
  const reglas = prog.reglas.slice(1).map(cambiar);
  // Leer a[k] la crea: si además se pregunta k in a, solo cuando no se nota (a[k] dentro de k in a: el
  // patrón de su regla, if (k in a), (k in a) ? … : …, k in a && …)
  const conIn = new Set();
  const verIn = (x) => {
    if (!x || typeof x !== 'object') return;
    if (x.t === 'in' && tablas.has(x.arr)) conIn.add(x.arr);
    for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach(verIn); else if (v && typeof v === 'object') verIn(v);
  };
  reglas.forEach(verIn);
  const sinG = (x) => { while (x && x.t === 'grupo') x = x.e; return x; };
  const guarda = (c) => { c = sinG(c); return c?.t === 'in' && conIn.has(c.arr) ? c.arr + '\u0000' + JSON.stringify(c.keys) : null; };
  const andar = (x, gs) => {
    if (Array.isArray(x)) { x.forEach((y) => andar(y, gs)); return; }
    if (!x || typeof x !== 'object') return;
    if (x.t === 'idx' && conIn.has(x.arr) && !gs.has(x.arr + '\u0000' + JSON.stringify(x.keys))) no(`reading ${x.arr}[k] (which creates it) without checking k in ${x.arr} first`);
    const con = (c) => { const g = guarda(c); return g ? new Set([...gs, g]) : gs; };
    if (x.t === 'cond') { andar(x.c, gs); andar(x.a, con(x.c)); andar(x.b, gs); return; }
    if (x.t === 'if') { andar(x.c, gs); andar(x.a, con(x.c)); andar(x.b, gs); return; }
    if (x.t === 'and') { andar(x.a, gs); andar(x.b, con(x.a)); return; }
    for (const v of Object.values(x)) if (v && typeof v === 'object') andar(v, gs);
  };
  for (const R of reglas) { andar(R.pat, new Set()); andar(R.accion, R.pat ? (() => { const g = guarda(R.pat); return new Set(g ? [g] : []); })() : new Set()); }
  return { uno, tablas, reglas };
}

// Las reglas de línea a palabras: cabecera, código, números (dobles), textos, expresiones
export function compilarAwk(prog0, interp) {
  const FA = fasesDe(prog0);
  const prog = FA ? { ...prog0, reglas: FA.reglas } : prog0;
  const { clase, tablas: tablasR, primeras, pasan } = clasificar(prog, interp.v, FA ? FA.tablas : null);
  if (FA && (tablasR.size || primeras || pasan.length)) no('NR == FNR with other arrays or variables kept from line to line');
  if (FA && prog.reglas.some((R) => R.pat2)) no('NR == FNR with ranges (p1, p2)');
  // Variables que pasan de una línea a la siguiente: un hilo por sesión hace todas las líneas en orden
  // (y el END), con las variables en sus temporales
  const seq = pasan.length > 0;
  const enEnd = new Set();
  if (seq) {
    if (tablasR.size || primeras) no(`the variable ${pasan[0]} is kept from line to line (with arrays)`);
    for (const [n, c] of clase) if (c === 'suma') clase.set(n, 'temp');
    for (const n of pasan) clase.set(n, 'temp');
    asignadas(prog.end, enEnd);
    for (const n of enEnd) { if (ESPECIALES.has(n)) no(`changing ${n} in END`); if (!clase.has(n) || clase.get(n) === 'const') clase.set(n, 'temp'); }
  }
  const tablaId = new Map([...(FA ? FA.tablas : tablasR).keys()].map((n, i) => [n, i]));
  if (tablaId.size > 255) no('so many arrays');
  const code = [];
  const nums = [];       // dobles (2 palabras)
  const textos = [];     // cadenas (latin1)
  const extra = [];      // palabras de expresiones
  const temps = new Map(), sumas = new Map();
  const rangos = [];
  for (const [n, c] of clase) {
    if (c === 'temp') { if (temps.size >= 16) no('so many variables'); temps.set(n, temps.size); }
    if (c === 'suma') { if (sumas.size >= 8) no('so many sums'); sumas.set(n, sumas.size); }
  }
  const emit = (op, arg = 0) => { code.push((op | (arg << 8)) >>> 0); return code.length - 1; };
  const parchear = (i, arg) => { code[i] = ((code[i] & 255) | (arg << 8)) >>> 0; };
  const num = (v) => { let k = nums.findIndex((x) => Object.is(x, v)); if (k < 0) { k = nums.length; nums.push(v); } return k; };
  const txt = (s) => { let k = textos.indexOf(s); if (k < 0) { k = textos.length; textos.push(s); } return k; };
  const reK = [];
  const re = (src) => { reK.push(src); return reK.length - 1; };
  const valorConst = (n) => {
    const v = interp.v.get(n);
    if (v instanceof Map) no('an array used as a variable');
    return v;
  };
  const pushValor = (v) => {
    if (v === undefined) emit(OP.UNINIT);
    else if (typeof v === 'number') emit(OP.NUM, num(v));
    else if (typeof v === 'string') emit(OP.STR, txt(v));
    else { emit(OP.STR, txt(v.s)); emit(OP.TONUM, 1); }   // strnum de -v: se marca
  };

  const bucles = [];
  const subsep = aCad(interp.v.get('SUBSEP'));
  const clave = (keys) => {   // a[k1, k2]: k1 SUBSEP k2
    if (keys.length === 1) { e(keys[0]); return; }
    keys.forEach((k, i) => { if (i) emit(OP.STR, txt(subsep)); e(k); });
    emit(OP.CAT, 2 * keys.length - 1);
  };
  let finCtx = null;   // compilando END {for (k in a) …} para la GPU
  let enUno = false;   // compilando NR == FNR {…}
  function e(x) {
    switch (x.t) {
      case 'num': emit(OP.NUM, num(x.v)); return;
      case 'idx':
        if (FA?.tablas.has(x.arr)) { clave(x.keys); emit(OP.GET, tablaId.get(x.arr) | ((FA.tablas.get(x.arr) === 'suma' ? 1 : 0) << 8)); return; }
        if (finCtx && x.arr === finCtx.arr && x.keys.length === 1 && x.keys[0].t === 'var' && x.keys[0].v === finCtx.v) { emit(OP.VAL); return; }
        no('idx');
      case 'in':
        if (FA?.tablas.has(x.arr)) { clave(x.keys); emit(OP.IN, tablaId.get(x.arr)); return; }
        no('in');
      case 'str': emit(OP.STR, txt(x.v)); return;
      case 're': emit(OP.REC); emit(OP.MATCH, re(x.v)); return;
      case 'grupo': e(x.e); return;
      case 'campo':
        if (x.e.t === 'num' && Number.isInteger(x.e.v) && x.e.v >= 0 && x.e.v < 1 << 20) { if (x.e.v === 0) emit(OP.REC); else emit(OP.FLDK, x.e.v); return; }
        e(x.e); emit(OP.FLD); return;
      case 'var': {
        if (finCtx && x.v === finCtx.v) { emit(OP.KEY); return; }
        if (x.v === 'FNR' && FA) { emit(OP.FNR); return; }
        if (x.v === 'NR' || x.v === 'FNR') { emit(OP.NR); return; }
        if (x.v === 'NF') { emit(OP.NF); return; }
        const c = clase.get(x.v);
        if (c === 'temp') { emit(OP.TGET, temps.get(x.v)); return; }
        pushValor(valorConst(x.v));
        return;
      }
      case 'asg': {
        const t = temps.get(x.lv.v);
        if (x.op === '=') e(x.e);
        else { emit(OP.TGET, t); e(x.e); arit(x.op[0]); }
        emit(OP.DUP); emit(OP.TSET, t);
        return;
      }
      case 'inc': {
        if (x.lv.t === 'idx') { clave(x.lv.keys); emit(OP.FIRST, tablaId.get(x.lv.arr)); return; }   // !a[k]++
        const t = temps.get(x.lv.v);
        emit(OP.TGET, t); emit(OP.TONUM);
        if (!x.pre) emit(OP.DUP);
        emit(OP.NUM, num(1)); emit(x.op === '++' ? OP.ADD : OP.SUB);
        if (x.pre) emit(OP.DUP);
        emit(OP.TSET, t);
        return;
      }
      case 'cond': { e(x.c); const j = emit(OP.JZ); e(x.a); const j2 = emit(OP.JMP); parchear(j, code.length); e(x.b); parchear(j2, code.length); return; }
      case 'or': { e(x.a); const j = emit(OP.JNZ); e(x.b); const j2 = emit(OP.JNZ); emit(OP.NUM, num(0)); const j3 = emit(OP.JMP); parchear(j, code.length); parchear(j2, code.length); emit(OP.NUM, num(1)); parchear(j3, code.length); return; }
      case 'and': { e(x.a); const j = emit(OP.JZ); e(x.b); const j2 = emit(OP.JZ); emit(OP.NUM, num(1)); const j3 = emit(OP.JMP); parchear(j, code.length); parchear(j2, code.length); emit(OP.NUM, num(0)); parchear(j3, code.length); return; }
      case 'not': e(x.a); emit(OP.NOT); return;
      case 'neg': e(x.a); emit(OP.NEG); return;
      case 'pos': e(x.a); emit(OP.TONUM); return;
      case 'bin': e(x.a); e(x.b); arit(x.op); return;
      case 'cmp': e(x.a); e(x.b); emit({ '<': OP.LT, '<=': OP.LE, '>': OP.GT, '>=': OP.GE, '==': OP.EQ, '!=': OP.NE }[x.op]); return;
      case 'match': {
        e(x.a);
        const src = x.re.t === 're' ? x.re.v : x.re.v;
        emit(OP.MATCH, re(src));
        if (x.neg) emit(OP.NOT);
        return;
      }
      case 'cat': x.xs.forEach(e); emit(OP.CAT, x.xs.length); return;
      case 'llam': {
        const A = x.args;
        switch (x.f) {
          case 'length': if (A.length) e(A[0]); else emit(OP.REC); emit(OP.LEN); return;
          case 'substr': {   // gawk 5.4: principio y longitud truncados, y un principio < 1 cuenta como 1
            e(A[0]);
            if (A[1].t === 'num') emit(OP.NUM, num(Math.max(Math.trunc(A[1].v), 1)));
            else {
              e(A[1]); emit(OP.INT);
              if (A.length > 2) { emit(OP.DUP); emit(OP.NUM, num(1)); emit(OP.LT); const j = emit(OP.JZ); emit(OP.POP); emit(OP.NUM, num(1)); parchear(j, code.length); }
            }
            if (A.length > 2) { if (A[2].t === 'num') emit(OP.NUM, num(Math.trunc(A[2].v))); else { e(A[2]); emit(OP.INT); } }
            emit(OP.SUBSTR, A.length);
            return;
          }
          case 'index': e(A[0]); e(A[1]); emit(OP.INDEX); return;
          case 'toupper': e(A[0]); emit(OP.UPPER); return;
          case 'tolower': e(A[0]); emit(OP.LOWER); return;
          case 'int': e(A[0]); emit(OP.INT); return;
          default: no(`${x.f}()`);
        }
      }
      case 'nat': emit(x.f === 'terminada' ? OP.TERMINADA : OP.IRREGULAR); return;
      default: no(x.t);
    }
  }
  function arit(o) { emit({ '+': OP.ADD, '-': OP.SUB, '*': OP.MUL, '/': OP.DIV, '%': OP.MOD, '^': OP.POW }[o]); }
  function s(x) {
    switch (x.t) {
      case 'block': x.xs.forEach(s); return;
      case 'expr': {
        const y = x.e;
        if (FA && !enUno && y.t === 'idx') no('a bare a[k] outside NR == FNR');
        if (FA && y.t === 'idx') { clave(y.keys); emit(OP.CREA, tablaId.get(y.arr)); return; }   // NR == FNR {a[k]}
        if (FA && enUno && y.t === 'asg' && y.lv.t === 'idx' && y.op === '=') { clave(y.lv.keys); e(y.e); emit(OP.SET, tablaId.get(y.lv.arr)); return; }
        // tablas: a[k] += e, a[k] -= e, a[k]++, a[k]--
        if (y.t === 'asg' && y.lv.t === 'idx') { clave(y.lv.keys); e(y.e); if (y.op === '-=') emit(OP.NEG); emit(OP.ACCA, tablaId.get(y.lv.arr)); return; }
        if (y.t === 'inc' && y.lv.t === 'idx') { clave(y.lv.keys); emit(OP.NUM, num(y.op === '++' ? 1 : -1)); emit(OP.ACCA, tablaId.get(y.lv.arr)); return; }
        // sumas: s += e, s -= e, s++, s--
        if ((y.t === 'asg' && y.lv.t === 'var' && clase.get(y.lv.v) === 'suma')) { e(y.e); if (y.op === '-=') emit(OP.NEG); emit(OP.ACC, sumas.get(y.lv.v)); return; }
        if (y.t === 'inc' && clase.get(y.lv.v) === 'suma') { emit(OP.NUM, num(y.op === '++' ? 1 : -1)); emit(OP.ACC, sumas.get(y.lv.v)); return; }
        if (y.t === 'asg') { const t = temps.get(y.lv.v); if (y.op === '=') e(y.e); else { emit(OP.TGET, t); e(y.e); arit(y.op[0]); } emit(OP.TSET, t); return; }
        e(y); emit(OP.POP);
        return;
      }
      case 'print':
        if (!x.args.length) { emit(OP.REC); emit(OP.PRINT, 1); return; }
        x.args.forEach(e); emit(OP.PRINT, x.args.length); return;
      case 'printf': x.args.forEach(e); emit(OP.PRINTF, x.args.length); return;
      case 'if': { e(x.c); const j = emit(OP.JZ); s(x.a); if (x.b) { const j2 = emit(OP.JMP); parchear(j, code.length); s(x.b); parchear(j2, code.length); } else parchear(j, code.length); return; }
      case 'while': {
        const ini = code.length; e(x.c); const j = emit(OP.JZ);
        bucles.push({ romper: [], seguir: [] }); s(x.a); const b = bucles.pop();
        emit(OP.JMP, ini); parchear(j, code.length);
        b.romper.forEach((k) => parchear(k, code.length)); b.seguir.forEach((k) => parchear(k, ini));
        return;
      }
      case 'do': {
        const ini = code.length;
        bucles.push({ romper: [], seguir: [] }); s(x.a); const b = bucles.pop();
        const cont = code.length; e(x.c); emit(OP.JNZ, ini);
        b.romper.forEach((k) => parchear(k, code.length)); b.seguir.forEach((k) => parchear(k, cont));
        return;
      }
      case 'for': {
        if (x.i0) s(x.i0);
        const ini = code.length;
        let j = null;
        if (x.c) { e(x.c); j = emit(OP.JZ); }
        bucles.push({ romper: [], seguir: [] }); s(x.a); const b = bucles.pop();
        const cont = code.length;
        if (x.u) s(x.u);
        emit(OP.JMP, ini);
        if (j !== null) parchear(j, code.length);
        b.romper.forEach((k) => parchear(k, code.length)); b.seguir.forEach((k) => parchear(k, cont));
        return;
      }
      case 'break': if (!bucles.length) no('break outside a loop'); bucles[bucles.length - 1].romper.push(emit(OP.JMP)); return;
      case 'continue': if (!bucles.length) no('continue outside a loop'); bucles[bucles.length - 1].seguir.push(emit(OP.JMP)); return;
      case 'next': emit(OP.NEXT); return;
      case 'exit': emit(OP.EXIT); return;
      default: no(x.t);
    }
  }

  // Rangos (p1, p2): su estado se calcula antes, en paralelo; antes de ellos solo puede haber reglas
  // que no hacen next ni exit
  const tieneSalto = (x) => usaTipo(x, ['next', 'exit']);
  let limpio = true;
  const subrutinas = [];
  prog.reglas.forEach((R) => {
    if (R.pat2) {
      if (!limpio) no('a range (p1, p2) after rules with next or exit');
      R.rango = rangos.length;
      rangos.push(R);
    }
    if (R.accion && tieneSalto(R.accion)) limpio = false;
  });
  if (rangos.length > 16) no('so many ranges');

  for (const R of prog.reglas) {
    let j = null;
    if (R.pat2) { emit(OP.RANGE, R.rango); j = emit(OP.JZ); }
    else if (R.pat) { e(R.pat); j = emit(OP.JZ); }
    if (R.accion) s(R.accion); else { emit(OP.REC); emit(OP.PRINT, 1); }
    if (j !== null) parchear(j, code.length);
  }
  emit(OP.HALT);
  for (const R of rangos) {
    const a = code.length; e(R.pat); emit(OP.BOOL); emit(OP.RET);
    const b = code.length; e(R.pat2); emit(OP.BOOL); emit(OP.RET);
    subrutinas.push(a, b);
  }
  // NR == FNR {…}: lo que hace cada línea del primer fichero
  let p1 = 0xffffffff;
  if (FA) { enUno = true; p1 = code.length; FA.uno.forEach(s); emit(OP.HALT); enUno = false; }
  // Con las líneas en orden: el END entero aquí, y lo que deja BEGIN en las variables
  let seqIni = 0xffffffff, seqFin = 0xffffffff;
  if (seq) {
    if (prog.end.length) { seqFin = code.length; prog.end.forEach(s); emit(OP.HALT); }
    seqIni = code.length;
    for (const [n, k] of temps) {
      const v = interp.v.get(n);
      if (v === undefined) continue;
      if (v instanceof Map) no('an array used as a variable');
      pushValor(v); emit(OP.TSET, k);
    }
    emit(OP.HALT);
  }
  // END {for (k in a) …}, si se puede: en la GPU, sin traer la tabla
  let finPc = 0xffffffff, finTabla = 0;
  const F = seq ? null : finEnGpu(prog, tablaId, clase, interp);
  if (F) { finCtx = F; finPc = code.length; s(F.a); emit(OP.HALT); finCtx = null; finTabla = tablaId.get(F.arr); }

  // FS
  const fs = aCad(interp.v.get('FS'));
  let fsModo = 0, fsArg = 0;
  if (fs === ' ') fsModo = 0;
  else if (fs.length === 1 && fs !== '\\') { fsModo = 1; fsArg = fs.charCodeAt(0); }
  else if (fs === '\t') { fsModo = 1; fsArg = 9; }
  else { fsModo = 2; fsArg = -1; }
  if (aCad(interp.v.get('RS')) !== '\n') no('RS other than \\n');

  // A palabras
  const H = 26;
  const partes = [];
  let off = H;
  const poner = (w) => { const o = off; partes.push(w); off += w.length; return o; };
  const codeOff = poner(new Uint32Array(code));
  const nw = new Uint32Array(nums.length * 2);
  const dv = new DataView(nw.buffer);
  nums.forEach((v, i) => dv.setFloat64(i * 8, v, true));
  const numOff = poner(nw);
  const ofs = txt(aCad(interp.v.get('OFS'))), ors = txt(aCad(interp.v.get('ORS')));
  const ofmt = txt(aCad(interp.v.get('OFMT'))), convfmt = txt(aCad(interp.v.get('CONVFMT'))), fmtEntero = txt('%d');
  const tOffs = textos.map((t) => poner(textoPalabras(bytesDe(t))));
  const strOff = poner(new Uint32Array(tOffs));
  const reOffs = reK.map((src) => poner(compilarRE(bytesDe(src), { ere: true, awk: true }).palabras));
  const reOff = poner(new Uint32Array(reOffs.length ? reOffs : [0]));
  if (fsModo === 2) fsArg = poner(compilarRE(bytesDe(fs), { ere: true, awk: true }).palabras);
  const rngOff = poner(new Uint32Array([rangos.length, 0, ...subrutinas]));
  // Cabecera (todo relativo al principio): 0 código, 1 números, 2 tabla de textos, 3 rangos ([n, 0, p1,
  // p2...], como los de sed para rng_scan), 4-5 FS (0 blancos, 1 un carácter, 2 expresión), 6 sumas,
  // 7 rangos, 8-11 OFS ORS OFMT CONVFMT (textos), 12 tabla de expresiones, 13 temporales, 14 palabras,
  // 15 marcas (1: ORS es "\n"), 16 el texto "%d" (los números enteros se escriben así), 17 tablas de las
  // reglas, 18 hay !a[k]++, 19 apuntar las sumas de las tablas, 20 el END en la GPU (código; NONE: no),
  // 21 su tabla, 22-23 awk_seq, 24 el código de NR == FNR {…} (NONE: no hay)
  const w = new Uint32Array(off);
  w[0] = codeOff; w[1] = numOff; w[2] = strOff; w[3] = rngOff; w[4] = fsModo; w[5] = fsArg >>> 0;
  w[6] = sumas.size; w[7] = rangos.length; w[8] = ofs; w[9] = ors; w[10] = ofmt; w[11] = convfmt; w[12] = reOff;
  w[13] = temps.size; w[14] = off; w[15] = aCad(interp.v.get('ORS')) === '\n' ? 1 : 0; w[16] = fmtEntero;
  w[17] = tablaId.size; w[18] = primeras ? 1 : 0; w[19] = 1;   // 19: apuntar las sumas de las tablas (si END las usa)
  w[20] = finPc; w[21] = finTabla; w[22] = seqIni; w[23] = seqFin; w[24] = p1; w[25] = 0;
  if (FA) w[19] = 1;
  let o = H;
  for (const p of partes) { w.set(p, o); o += p.length; }
  // Palabras de trabajo por byte de entrada (awk-seq, shell.js): el índice de líneas, y por línea de ~20 bytes lo
  // que apunta cada print (6 palabras por valor, y el doble al crecer) y el texto nuevo. Si se queda corto, la ronda
  // se repite con menos sesiones. Con bucles no se sabe: lo de siempre, 12. Lo del END se hace una vez: no cuenta
  let peso = 0.6;
  code.forEach((x, i) => { if (i >= seqFin && (x & 255) !== OP.JMP) return; const op = x & 255, a = x >>> 8; if (op === OP.PRINT) peso += 0.6 * a + 0.2; else if (op === OP.CAT || op === OP.UPPER || op === OP.LOWER) peso += 0.5; else if (op === OP.PRINTF) peso += 1.2; else if (op === OP.JMP && a <= i) peso = 12; });
  peso = Math.min(12, peso);
  // llano: sin bucles, ni potencias (la GPU no hace todas), ni un texto que crece por los dos lados (s = "(" s ")":
  // se copia entero cada vez). Con ficheros grandes, solo estos van a la GPU (shell.js)
  const llano = peso < 12 && !code.some((x) => (x & 255) === OP.POW) && !creceEnMedio(prog0);
  return { args: w, sumas, peso, llano, rangos: rangos.length, tablas: FA ? [] : [...tablaId.keys()], primeras, finGpu: finPc !== 0xffffffff, seq, fases: !!FA,
    usaFnr: prog0.reglas.some((R) => usa(R, 'FNR')) };
}
// Las variables a las que se asigna algo (=, +=, ++, --) en unas sentencias
function asignadas(x, set) {
  if (!x || typeof x !== 'object') return;
  if ((x.t === 'asg' || x.t === 'inc') && x.lv?.t === 'var') set.add(x.lv.v);
  for (const v of Object.values(x)) {
    if (Array.isArray(v)) v.forEach((y) => asignadas(y, set));
    else if (v && typeof v === 'object') asignadas(v, set);
  }
}
function usaTipo(x, tipos) {
  if (!x || typeof x !== 'object') return false;
  if (tipos.includes(x.t)) return true;
  for (const v of Object.values(x)) {
    if (Array.isArray(v)) { if (v.some((y) => usaTipo(y, tipos))) return true; }
    else if (v && typeof v === 'object' && usaTipo(v, tipos)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- la orden
// La misma orden de awk en muchas sesiones: el programa se analiza y se compila una vez
const cacheP = new Map(), cacheC = new Map();
const guardar = (m, k, v) => { if (m.size > 256) m.clear(); m.set(k, v); return v; };
const clave = (vars) => JSON.stringify([...vars].map(([k, v]) => [k, v instanceof Map ? ['M', [...v]] : v]));
// Sin BEGIN, lo que sale de los argumentos es igual en todas las sesiones: se guarda entero
const cacheFijo = new Map();
// ¿Lo compila el awk de la GPU? (los programas de bucles.js; si no, el bucle va con el intérprete)
export function compilaInterno(prog) {
  try { const P = analizarAwk(prog, { interno: true }); compilarAwk(P, new Interprete(P, new Map())); return true; }
  catch { return false; }
}

export function ordenAwk(ctx, args, opts) {
  const kArgs = (opts.interno ? '\u0001' : '') + args.join('\u0000');
  const fijo = cacheFijo.get(kArgs);
  if (fijo) return montarAwk(ctx, fijo, opts);
  return ordenAwkNueva(ctx, args, opts, kArgs);
}
function ordenAwkNueva(ctx, args, { variosFicheros, interno = false }, kArgs) {
  const nombres = args;
  args = args.map(L1);
  let fs = null, prog = null, fin = false;
  const vars = [];
  const ficheros = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (!fin && prog === null && a.startsWith('-') && a !== '-') {
      if (a === '--') { fin = true; continue; }
      if (a.startsWith('-F')) { fs = a.length > 2 ? a.slice(2) : args[++k]; if (fs === undefined) falla('option requires an argument -- F', 2); continue; }
      if (a.startsWith('-v')) {
        const v = a.length > 2 ? a.slice(2) : args[++k];
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(v ?? '');
        if (!m) falla(`invalid -v argument`, 2);
        vars.push([m[1], escapes(m[2])]);
        continue;
      }
      no(`option ${a}`);   // -f, -e, las largas…: el anfitrión (awkAnf)
    }
    if (prog === null) { prog = a; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) no('assignments among the files');
    ficheros.push(nombres[k]);
  }
  if (prog === null) falla('usage: awk [POSIX or GNU style options] -f progfile [--] file ...', 2);
  // lo de gawk que el intérprete de aquí no tiene: el anfitrión (awkAnf)
  if (/\b(ENVIRON|ARGV|ARGC|PROCINFO|IGNORECASE|FIELDWIDTHS|FPAT|RT|BINMODE|ERRNO|SYMTAB|FUNCTAB|LINT|TEXTDOMAIN)\b/.test(prog)) no('the gawk variables');
  const kp = (interno ? '\u0001' : '') + prog;
  const P = cacheP.get(kp) ?? guardar(cacheP, kp, analizarAwk(prog, { interno }));
  if (ficheros.length > 1 && P.reglas.some((R) => usa(R, 'FILENAME'))) no('FILENAME with several files');
  const iv = new Map(vars.map(([n, v]) => [n, pareceNumero(v) ? { s: v } : v]));
  if (fs !== null) iv.set('FS', fs === 't' ? '\t' : escapes(fs));
  const I = new Interprete(P, iv);
  if (ficheros.length === 1) I.v.set('FILENAME', ficheros[0]);
  const sigue = I.correr(P.begin);
  const textoBegin = I.out;
  I.out = '';
  const hayLineas = P.reglas.length > 0 || P.end.length > 0;
  if (!hayLineas || !sigue) {
    // solo BEGIN (o exit en BEGIN): no se lee la entrada; END sí se hace si hubo exit
    let txt = textoBegin;
    if (!sigue && P.end.length) { I.v.set('NR', 0); I.correr(P.end); txt += I.out; }
    return { host: bytesDe(txt), status: I.status ?? 0 };
  }
  // sin BEGIN, las variables salen de las opciones: la clave es corta
  const kc = kp + '\u0000' + (P.begin.length ? clave(I.v) : JSON.stringify([vars, fs, ficheros.length === 1 ? ficheros[0] : null]));
  const c = cacheC.get(kc) ?? guardar(cacheC, kc, compilarAwk(P, I));
  if (ficheros.length > 1 && c.usaFnr && !c.fases) no('FNR with several files');
  // END (y lo que escribió BEGIN) se hace aquí cuando la GPU acaba: lo junta la shell
  const tablas = c.tablas.length > 0 && P.end.length > 0;   // sin END, las sumas de las tablas no hacen falta
  const finGpu = tablas && c.finGpu;                         // END entero en la GPU
  const conFin = (P.end.length > 0 && !finGpu && !c.seq) || textoBegin.length > 0;
  if (!tablas && !c.fases) c.args[19] = 0;
  if (!finGpu) c.args[20] = 0xffffffff;
  const F = { P, c, iv, ficheros, textoBegin, tablas, finGpu, conFin, I };
  if (!P.begin.length) { if (cacheFijo.size > 256) cacheFijo.clear(); cacheFijo.set(kArgs, F); }
  return montarAwk(ctx, F, { variosFicheros });
}
// El trabajo de una sesión. El intérprete de END (con lo de BEGIN) se hace cuando llega END.
function montarAwk(ctx, F, { variosFicheros }) {
  const { P, c, iv, ficheros, textoBegin, tablas, finGpu, conFin } = F;
  const v = variosFicheros(ctx, ficheros.length ? ficheros : ['-'], 'awk');
  if (v.d === undefined) return { host: bytesDe(textoBegin), status: 2 };
  const status = v.status ? 2 : 0;
  let I = F.I;
  F.I = null;   // el primero se lo queda; los demás hacen el suyo
  const finAnfitrion = (estado, { sinEnd = false } = {}) => {
    if (sinEnd || finGpu || c.seq) return { antes: bytesDe(textoBegin), despues: null, status: null };
    if (!I) { I = new Interprete(P, new Map(iv)); if (ficheros.length === 1) I.v.set('FILENAME', ficheros[0]); I.correr(P.begin); I.out = ''; }
    if (sinEnd || finGpu) return { antes: bytesDe(textoBegin), despues: null, status: null };
    I.v.set('NR', estado.nr); I.v.set('FNR', estado.nr);
    for (const [n, k] of c.sumas) if ((estado.tocadas >>> k) & 1) I.v.set(n, aNum(I.v.get(n)) + estado.sumas[k]);
    if (estado.tabla) {   // por clave: tabla, longitud, el double, la clave (de la GPU)
      const b = estado.tabla, dv = new DataView(b.buffer, b.byteOffset, b.byteLength), todo = latin1(b);
      const ts = c.tablas.map((n) => I.tabla(n)), vacias = ts.map((t) => t.size === 0);
      for (let p = 0; p + 16 <= b.length;) {
        const i = dv.getUint32(p, true), kl = dv.getUint32(p + 4, true), v = dv.getFloat64(p + 8, true);
        const k = todo.substring(p + 16, p + 16 + kl), t = ts[i];
        p += 16 + ((kl + 3) & ~3);
        if (vacias[i]) t.set(k, v); else t.set(k, t.has(k) ? aNum(t.get(k)) + v : v);
      }
    }
    I.out = '';
    let error = null;
    try { I.correr(P.end); } catch (e) { if (!(e instanceof ErrorOrden)) throw e; error = `awk: ${e.message}\n`; I.status = e.status ?? 2; }
    return { antes: bytesDe(textoBegin), despues: bytesDe(I.out), status: I.status, error };
  };
  let w4;
  if (c.fases) {   // NR == FNR: el primer fichero que hay (si falta uno, GNU sigue con el siguiente)
    const ins = v.pre ? v.pre[0].trabajos[0].ins : [v.d];
    if (ins.length > 2) no('NR == FNR with more than two files');
    w4 = ins[0];
  }
  if (c.seq) return { receta: 'awk-seq', trabajo: { in: v.d, args: c.args, w5: 0xffffffff, peso: c.peso, llano: c.llano }, cap: 0, pre: v.pre, status, fin: conFin ? finAnfitrion : null };
  return { receta: 'awk', trabajo: { in: v.d, args: c.args, rangos: c.rangos, nsumas: c.sumas.size, tablas, tuboTabla: tablas && !finGpu, finGpu, primeras: c.primeras, w5: 0xffffffff, ...(c.fases ? { fases: true, w4 } : {}) }, cap: 0, pre: v.pre, status, fin: conFin ? finAnfitrion : null };
}

function escapes(s) {
  return s.replace(/\\(n|t|r|\\|"|\/|a|b|f|v|[0-7]{1,3})/g, (_, c) => ({ n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', '/': '/', a: '\x07', b: '\b', f: '\f', v: '\v' }[c] ?? String.fromCharCode(parseInt(c, 8) & 255)));
}
