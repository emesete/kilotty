// El lenguaje de la shell (bash): la gramática entera y un intérprete por sesión.
//
// El intérprete es un generador: lo que es de la shell (variables, if, for, while, case, funciones, test,
// read, echo, printf, $((…))…) lo hace al momento, y cada tubería de órdenes la entrega con `yield` para que
// vaya a la GPU junto con las de todas las sesiones (shell.js, una ronda). La respuesta ({status, out}) vuelve
// con el siguiente next(). $(…) es una tubería cuya salida vuelve al intérprete.

import { enc, dec, ErrorOrden, USOS, aBytes, aTexto, byteCar, normal } from './comun.js';
import { UTILES } from './utiles.js';
import { ayudaDe } from './manual.js';
import { sprintf } from './awk.js';
import { efectoSenal, descSenal } from './ord-sistema.js';
import { pruebaNodo, prohibido } from './ord-ficheros.js';
import { traducirLeer, compilarCuerpo, FUERA } from './bucles.js';

export class Incompleto extends Error {}
export class ErrorSintaxis extends Error { constructor(m) { super(m); this.status = 2; } }

// ================================================================= análisis

const RESERVADAS = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac',
  'function', '{', '}', '!', '[[', ']]', 'select', 'time']);
const META = ' \t\n;&|()<>';
const NOMBRE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DECLARAN = new Set(['declare', 'typeset', 'local', 'readonly', 'export']);   // admiten a=(…) como argumento

class Analizador {
  constructor(src) { this.s = src; this.i = 0; this.docs = []; }
  fin() { return this.i >= this.s.length; }
  c(k = 0) { return this.s[this.i + k]; }
  sintaxis(t) { return new ErrorSintaxis(`syntax error near unexpected token \`${t}'`); }
  incompleto() { return new Incompleto('incompleto'); }

  // espacios, \<salto> y comentarios (no los saltos de línea)
  blancos() {
    for (;;) {
      const c = this.c();
      if (c === ' ' || c === '\t' || c === '\r') { this.i++; continue; }
      if (c === '\\' && this.c(1) === '\n') { this.i += 2; continue; }
      if (c === '#') { while (!this.fin() && this.c() !== '\n') this.i++; continue; }
      return;
    }
  }
  // saltos de línea (y los documentos << que esperan detrás)
  saltos() {
    let n = 0;
    for (;;) {
      this.blancos();
      if (this.c() === '\n') { this.i++; n++; this.leerDocs(); continue; }
      return n;
    }
  }
  separadores() {   // ; y saltos
    let n = 0;
    for (;;) {
      this.blancos();
      if (this.c() === ';' && this.c(1) !== ';' && this.c(1) !== '&') { this.i++; n++; continue; }
      if (this.c() === '\n') { this.i++; n++; this.leerDocs(); continue; }
      return n;
    }
  }
  leerDocs() {
    while (this.docs.length) {
      const d = this.docs.shift();
      let cuerpo = '';
      for (;;) {
        if (this.fin()) throw this.incompleto();
        let j = this.s.indexOf('\n', this.i);
        if (j < 0) j = this.s.length;
        let l = this.s.slice(this.i, j);
        this.i = Math.min(j + 1, this.s.length);
        if (d.quitar) l = l.replace(/^\t+/, '');
        if (l === d.fin) break;
        if (j >= this.s.length) throw this.incompleto();
        cuerpo += l + '\n';
      }
      d.nodo.doc = d.literal ? [{ t: 'sq', v: cuerpo }] : palabraDoc(cuerpo);
    }
  }

  // la palabra siguiente sin consumirla, si es una palabra literal (para las reservadas)
  mirarPalabra() {
    this.blancos();
    const j0 = this.i;
    let j = j0;
    while (j < this.s.length && !META.includes(this.s[j]) && !`'"\\$\``.includes(this.s[j])) j++;
    if (j === j0) return null;
    if (j < this.s.length && !META.includes(this.s[j])) return null;
    return this.s.slice(j0, j);
  }
  tomarPalabraLit(w) { this.blancos(); this.i += w.length; }
  esperar(w) {
    this.separadores();
    const p = this.mirarPalabra();
    if (p !== w) {
      if (this.fin()) throw this.incompleto();
      throw this.sintaxis(p ?? this.c());
    }
    this.tomarPalabraLit(w);
  }

  // ---------- listas
  script() {
    const l = this.lista(new Set());
    this.separadores();
    if (!this.fin()) throw this.sintaxis(this.c() === ')' ? ')' : this.mirarPalabra() ?? this.c());
    return l;
  }
  // lista hasta una palabra de fin (fi, done, }, …), ) o ;;
  lista(fines) {
    const items = [];
    for (;;) {
      this.separadores();
      if (this.fin()) break;
      const c = this.c();
      if (c === ')' || (c === ';' && (this.c(1) === ';' || this.c(1) === '&'))) break;
      const w = this.mirarPalabra();
      if (w !== null && fines.has(w)) break;
      const ini = this.i;
      const ao = this.yo();
      this.blancos();
      let fondo = false;
      if (this.c() === '&' && this.c(1) !== '&' && this.c(1) !== '>') { this.i++; fondo = true; }
      // de un trabajo en segundo plano se guarda su texto (jobs, ps)
      items.push(fondo ? { ao, fondo, src: this.s.slice(ini, this.i - 1).trim() } : { ao, fondo });
      this.blancos();
      const d = this.c();
      if (!(d === ';' || d === '\n' || d === '&' || fondo)) {
        if (this.fin() || d === ')') break;
        const w2 = this.mirarPalabra();
        if (w2 !== null && fines.has(w2)) break;
        throw this.sintaxis(d);
      }
    }
    return { t: 'lista', items };
  }
  yo() {
    const partes = [{ op: null, tub: this.tuberia() }];
    for (;;) {
      this.blancos();
      const op = this.s.startsWith('&&', this.i) ? '&&' : this.s.startsWith('||', this.i) ? '||' : null;
      if (!op) break;
      this.i += 2;
      this.saltos();
      if (this.fin()) throw this.incompleto();
      partes.push({ op, tub: this.tuberia() });
    }
    return partes;
  }
  tuberia() {
    let neg = false, time = null;
    for (;;) {
      const w = this.mirarPalabra();
      if (w === '!') { this.tomarPalabraLit('!'); neg = !neg; continue; }
      if (w === 'time') {
        this.tomarPalabraLit('time'); time = '';
        if (this.mirarPalabra() === '-p') { this.tomarPalabraLit('-p'); time = '-p'; }
        continue;
      }
      break;
    }
    if (time !== null) {   // time a secas: como una orden vacía
      this.blancos();
      if (this.fin() || ';\n&|)'.includes(this.c())) return { neg, time, cmds: [{ t: 'simple', asig: [], pals: [], redir: [] }] };
    }
    const cmds = [this.orden()];
    for (;;) {
      this.blancos();
      if (this.c() === '|' && this.c(1) !== '|') {
        this.i++;
        let err = false;
        if (this.c() === '&') { this.i++; err = true; }
        if (err) cmds[cmds.length - 1].redir.push({ op: '2>&1' });
        this.saltos();
        if (this.fin()) throw this.incompleto();
        cmds.push(this.orden());
        continue;
      }
      break;
    }
    return time === null ? { neg, cmds } : { neg, cmds, time };
  }

  // ---------- órdenes
  orden() {
    this.blancos();
    if (this.fin()) throw this.incompleto();
    const c = this.c();
    if (c === '(') {
      if (this.c(1) === '(') {   // (( expr ))
        const e = this.aritDoble();
        if (e !== null) return this.conRedir({ t: 'arit', e });
      }
      this.i++;
      const cuerpo = this.lista(new Set());
      this.separadores();
      if (this.fin()) throw this.incompleto();
      if (this.c() !== ')') throw this.sintaxis(this.c());
      this.i++;
      return this.conRedir({ t: 'sub', cuerpo });
    }
    if (c === ')' || c === '|' || c === ';' || c === '&') throw this.sintaxis(c === ';' && this.c(1) === ';' ? ';;' : c);
    const w = this.mirarPalabra();
    switch (w) {
      case '{': {
        this.tomarPalabraLit('{');
        const cuerpo = this.lista(new Set(['}']));
        this.esperar('}');
        return this.conRedir({ t: 'grupo', cuerpo });
      }
      case 'if': return this.conRedir(this.si());
      case 'while': case 'until': {
        this.tomarPalabraLit(w);
        const cond = this.lista(new Set(['do']));
        this.esperar('do');
        const cuerpo = this.lista(new Set(['done']));
        this.esperar('done');
        return this.conRedir({ t: 'mientras', hasta: w === 'until', cond, cuerpo });
      }
      case 'for': case 'select': return this.conRedir(this.para());
      case 'case': return this.conRedir(this.caso());
      case 'function': {
        this.tomarPalabraLit('function');
        this.blancos();
        const nombre = this.mirarPalabra();
        if (!nombre) throw this.sintaxis(this.c() ?? 'newline');
        this.tomarPalabraLit(nombre);
        this.blancos();
        if (this.c() === '(' ) { this.i++; this.blancos(); if (this.c() !== ')') throw this.sintaxis(this.c()); this.i++; }
        this.saltos();
        return { t: 'funcion', nombre, cuerpo: this.orden(), redir: [] };
      }
      case '[[': {
        this.tomarPalabraLit('[[');
        return this.conRedir({ t: 'cond', e: this.condDoble() });
      }
      case 'then': case 'elif': case 'else': case 'fi': case 'do': case 'done': case 'esac': case '}': case 'in': case ']]':
        throw this.sintaxis(w);
    }
    // nombre () { … }
    if (w && NOMBRE.test(w.replace(/[-.:]/g, '_'))) {
      const j = this.i;
      this.tomarPalabraLit(w);
      this.blancos();
      if (this.c() === '(') {
        let k = this.i + 1;
        while (this.s[k] === ' ' || this.s[k] === '\t') k++;
        if (this.s[k] === ')') {
          this.i = k + 1;
          this.saltos();
          return { t: 'funcion', nombre: w, cuerpo: this.orden(), redir: [] };
        }
      }
      this.i = j;
    }
    return this.simple();
  }
  conRedir(n) {
    n.redir = n.redir ?? [];
    for (;;) {
      this.blancos();
      const r = this.redireccion();
      if (!r) break;
      n.redir.push(r);
    }
    return n;
  }
  si() {
    this.tomarPalabraLit('if');
    const ramas = [];
    let cond = this.lista(new Set(['then']));
    this.esperar('then');
    let cuerpo = this.lista(new Set(['elif', 'else', 'fi']));
    ramas.push({ cond, cuerpo });
    let otro = null;
    for (;;) {
      this.separadores();
      const w = this.mirarPalabra();
      if (w === 'elif') {
        this.tomarPalabraLit('elif');
        cond = this.lista(new Set(['then']));
        this.esperar('then');
        cuerpo = this.lista(new Set(['elif', 'else', 'fi']));
        ramas.push({ cond, cuerpo });
        continue;
      }
      if (w === 'else') { this.tomarPalabraLit('else'); otro = this.lista(new Set(['fi'])); }
      this.esperar('fi');
      break;
    }
    return { t: 'si', ramas, otro };
  }
  para() {
    const sel = this.mirarPalabra() === 'select';
    this.tomarPalabraLit(sel ? 'select' : 'for');
    this.blancos();
    if (this.s.startsWith('((', this.i)) {   // for ((a; b; c))
      this.i += 2;
      const partes = [];
      let prof = 0, cur = '';
      for (;;) {
        if (this.fin()) throw this.incompleto();
        const c = this.c();
        if (c === '(') prof++;
        if (c === ')' && prof === 0 && this.c(1) === ')') { this.i += 2; break; }
        if (c === ')') prof--;
        if (c === ';' && prof === 0) { partes.push(cur); cur = ''; this.i++; continue; }
        cur += c; this.i++;
      }
      partes.push(cur);
      if (partes.length !== 3) throw new ErrorSintaxis('syntax error: arithmetic expression required');
      this.separadores();
      const cuerpo = this.cuerpoBucle();
      return { t: 'paraC', ini: palabraArit(partes[0]), cond: palabraArit(partes[1]), paso: palabraArit(partes[2]), cuerpo };
    }
    const v = this.mirarPalabra();
    if (!v || !NOMBRE.test(v)) throw this.sintaxis(v ?? this.c() ?? 'newline');
    this.tomarPalabraLit(v);
    let lista = null;
    this.blancos();
    if (this.c() === ';') this.i++;
    this.saltos();
    if (this.mirarPalabra() === 'in') {
      this.tomarPalabraLit('in');
      lista = [];
      for (;;) {
        this.blancos();
        if (this.fin()) throw this.incompleto();
        const c = this.c();
        if (c === ';' || c === '\n') { this.i++; if (c === '\n') this.leerDocs(); break; }
        const p = this.palabra();
        if (!p) throw this.sintaxis(c);
        lista.push(p);
      }
    }
    this.separadores();
    const cuerpo = this.cuerpoBucle();
    return { t: 'para', v, lista, cuerpo, sel };
  }
  cuerpoBucle() {
    const w = this.mirarPalabra();
    if (w === '{') { this.tomarPalabraLit('{'); const c = this.lista(new Set(['}'])); this.esperar('}'); return c; }
    if (this.fin()) throw this.incompleto();
    if (w !== 'do') throw this.sintaxis(w ?? this.c());
    this.tomarPalabraLit('do');
    const c = this.lista(new Set(['done']));
    this.esperar('done');
    return c;
  }
  caso() {
    this.tomarPalabraLit('case');
    this.blancos();
    const pal = this.palabra();
    if (!pal) throw this.sintaxis(this.c() ?? 'newline');
    this.saltos();
    if (this.mirarPalabra() !== 'in') { if (this.fin()) throw this.incompleto(); throw this.sintaxis(this.mirarPalabra() ?? this.c()); }
    this.tomarPalabraLit('in');
    const ramas = [];
    for (;;) {
      this.separadores();
      if (this.fin()) throw this.incompleto();
      if (this.mirarPalabra() === 'esac') { this.tomarPalabraLit('esac'); break; }
      this.blancos();
      if (this.c() === '(') this.i++;
      const pats = [];
      for (;;) {
        this.blancos();
        const p = this.palabra();
        if (!p) { if (this.fin()) throw this.incompleto(); throw this.sintaxis(this.c()); }
        pats.push(p);
        this.blancos();
        if (this.c() === '|') { this.i++; continue; }
        if (this.c() === ')') { this.i++; break; }
        if (this.fin()) throw this.incompleto();
        throw this.sintaxis(this.c());
      }
      const cuerpo = this.lista(new Set(['esac']));
      this.blancos();
      let sigue = null;
      if (this.s.startsWith(';;&', this.i)) { this.i += 3; sigue = 'prueba'; }
      else if (this.s.startsWith(';;', this.i)) this.i += 2;
      else if (this.s.startsWith(';&', this.i)) { this.i += 2; sigue = 'cae'; }
      else {
        this.separadores();
        if (this.mirarPalabra() !== 'esac') { if (this.fin()) throw this.incompleto(); throw this.sintaxis(this.mirarPalabra() ?? this.c()); }
      }
      ramas.push({ pats, cuerpo, sigue });
    }
    return { t: 'caso', pal, ramas };
  }
  // (( … )) como orden; null si no lo es (son dos subshells)
  aritDoble() {
    let k = this.i + 2, prof = 0;
    let txt = '';
    while (k < this.s.length) {
      const c = this.s[k];
      if (c === '(') prof++;
      else if (c === ')') {
        if (prof === 0) {
          if (this.s[k + 1] === ')') { this.i = k + 2; return palabraArit(txt); }
          return null;
        }
        prof--;
      }
      txt += c; k++;
    }
    throw this.incompleto();
  }
  // [[ … ]]: palabras, && || ! ( ) y los operadores, hasta ]]
  condDoble() {
    const toks = [];
    for (;;) {
      this.blancos();
      if (this.c() === '\n') { this.i++; this.leerDocs(); continue; }
      if (this.fin()) throw this.incompleto();
      if (this.mirarPalabra() === ']]') { this.tomarPalabraLit(']]'); break; }
      // a la derecha de =~ los paréntesis y | son parte de la expresión
      if (toks.length && toks[toks.length - 1]?.op === '=~') {
        let t = '';
        let prof = 0;
        while (!this.fin()) {
          const c = this.c();
          if ((c === ' ' || c === '\t' || c === '\n') && prof === 0) break;
          if (c === '(') prof++;
          if (c === ')') { if (prof === 0) break; prof--; }
          if (c === '\\' && this.i + 1 < this.s.length) { t += c + this.c(1); this.i += 2; continue; }
          if (c === "'" || c === '"') {
            const j = this.s.indexOf(c, this.i + 1);
            if (j < 0) throw this.incompleto();
            t += this.s.slice(this.i, j + 1); this.i = j + 1; continue;
          }
          t += c; this.i++;
        }
        toks.push({ w: palabraDeTexto(t), re: true });
        continue;
      }
      const ops = ['&&', '||', '(', ')', '<', '>', '!'];
      const op = ops.find((o) => this.s.startsWith(o, this.i) && (o !== '!' || ' \t'.includes(this.s[this.i + 1] ?? ' ')));
      if (op) { this.i += op.length; toks.push(op); continue; }
      const p = this.palabra(true);
      if (!p) throw this.sintaxis(this.c());
      const lit = p.length === 1 && p[0].t === 'lit' ? p[0].v : null;
      if (lit && ['==', '=', '!=', '=~', '-eq', '-ne', '-lt', '-le', '-gt', '-ge', '-nt', '-ot', '-ef'].includes(lit) && toks.length) toks.push({ op: lit });
      else toks.push({ w: p, lit });
    }
    return toks;
  }

  simple() {
    const n = { t: 'simple', asig: [], pals: [], redir: [] };
    for (;;) {
      this.blancos();
      if (this.fin()) break;
      const c = this.c();
      if (c === '\n' || c === ';' || c === '&' && this.c(1) !== '>' || c === '|' || c === ')') break;
      if (c === '(') {
        if (!n.pals.length && n.asig.length === 0) break;
        throw this.sintaxis('(');
      }
      const r = this.redireccion();
      if (r) { n.redir.push(r); continue; }
      // NOMBRE=… solo antes de la primera palabra
      if (!n.pals.length) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=/.exec(this.s.slice(this.i, this.i + 300));
        if (m) {
          this.i += m[0].length;
          const a = { n: m[1], idx: m[2] ? palabraDeTexto(m[2].slice(1, -1)) : null, mas: m[3] === '+' };
          if (this.c() === '(' && !m[2]) a.lista = this.valores();   // a=(x y z)
          else a.v = this.palabra() ?? [];
          n.asig.push(a);
          continue;
        }
      } else if (n.pals[0].length === 1 && n.pals[0][0].t === 'lit' && DECLARAN.has(n.pals[0][0].v)) {   // local a=(x y z)
        const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=(?=\()/.exec(this.s.slice(this.i, this.i + 300));
        if (m) {
          this.i += m[0].length;
          n.pals.push([{ t: 'decl', n: m[1], mas: m[2] === '+', lista: this.valores() }]);
          continue;
        }
      }
      const p = this.palabra();
      if (!p) throw this.sintaxis(c);
      n.pals.push(p);
    }
    if (!n.pals.length && !n.asig.length && !n.redir.length) {
      if (this.fin()) throw this.incompleto();
      throw this.sintaxis(this.c() === '\n' ? 'newline' : this.c());
    }
    return n;
  }

  // (x y z) de una asignación → sus palabras
  valores() {
    this.i++;
    const l = [];
    for (;;) {
      this.saltos();
      if (this.fin()) throw this.incompleto();
      if (this.c() === ')') { this.i++; return l; }
      const p = this.palabra();
      if (!p) throw this.sintaxis(this.c());
      l.push(p);
    }
  }

  redireccion() {
    const m = /^(\d*)(&>>|&>|<<<|<<-|<<|<>|<&|>&|>>|>\||<|>)/.exec(this.s.slice(this.i, this.i + 8));
    if (!m) return null;
    if (m[1] && !/^\d+$/.test(m[1])) return null;
    if (!m[1] && (m[2] === '<' || m[2] === '>') && this.s[this.i + 1] === '(') return null;   // <(…) y >(…): una palabra
    this.i += m[0].length;
    const fd = m[1] === '' ? null : Number(m[1]);
    let op = m[2];
    this.blancos();
    if (op === '<<' || op === '<<-') {
      const p = this.palabra();
      if (!p) throw this.sintaxis(this.c() ?? 'newline');
      const literal = p.some((x) => x.t !== 'lit');
      const fin = p.map((x) => (x.t === 'dq' ? x.partes.map((y) => y.v ?? '').join('') : x.v ?? '')).join('');
      const nodo = { op: '<<', fd: fd ?? 0, doc: null };
      this.docs.push({ fin, quitar: op === '<<-', literal, nodo });
      return nodo;
    }
    if ((op === '>&' || op === '<&') && /^(\d+|-)(?=[\s;&|)<>]|$)/.test(this.s.slice(this.i))) {
      const t = /^(\d+|-)/.exec(this.s.slice(this.i))[0];
      this.i += t.length;
      return { op: 'dup', fd: fd ?? (op === '>&' ? 1 : 0), a: t };
    }
    const p = this.palabra();
    if (!p) throw this.c() === undefined ? this.incompleto() : this.sintaxis(this.c() === '\n' ? 'newline' : this.c());
    if (op === '>&' && fd === null) op = '&>';
    return { op, fd, w: p };
  }

  // ---------- palabras
  // Una palabra: [{t: lit|sq|esc|dq|par|cmd|arit, …}]. null si no hay palabra aquí.
  palabra(enCond = false) {
    const partes = [];
    let lit = '';
    const vaciar = () => { if (lit) { partes.push({ t: 'lit', v: lit }); lit = ''; } };
    const j0 = this.i;
    while (!this.fin()) {
      const c = this.c();
      if (META.includes(c)) {
        // <(…) y >(…): sustitución de procesos (dentro de [[ … ]], no)
        if ((c === '<' || c === '>') && this.c(1) === '(' && !enCond) {
          vaciar();
          this.i += 2;
          const docs = this.docs; this.docs = [];
          const ast = this.lista(new Set());
          this.separadores();
          if (this.fin()) throw this.incompleto();
          if (this.c() !== ')') throw this.sintaxis(this.c());
          this.i++;
          this.docs = docs;
          partes.push({ t: 'proc', dir: c, ast });
          continue;
        }
        break;
      }
      if (c === '\\') {
        if (this.c(1) === '\n') { this.i += 2; continue; }
        vaciar();
        if (this.i + 1 >= this.s.length) { this.i++; break; }
        partes.push({ t: 'esc', v: this.c(1) }); this.i += 2; continue;
      }
      if (c === "'") {
        vaciar();
        const j = this.s.indexOf("'", this.i + 1);
        if (j < 0) throw this.incompleto();
        partes.push({ t: 'sq', v: this.s.slice(this.i + 1, j) });
        this.i = j + 1;
        continue;
      }
      if (c === '$' && this.c(1) === "'") {   // $'…'
        vaciar();
        let j = this.i + 2, v = '';
        while (j < this.s.length && this.s[j] !== "'") {
          if (this.s[j] === '\\' && j + 1 < this.s.length) {
            const [txt, k] = escapeC(this.s, j + 1); v += txt; j = k; continue;
          }
          v += this.s[j++];
        }
        if (j >= this.s.length) throw this.incompleto();
        partes.push({ t: 'sq', v: normal(v) });
        this.i = j + 1;
        continue;
      }
      if (c === '"') { vaciar(); this.i++; partes.push({ t: 'dq', partes: this.dentroComillas('"') }); continue; }
      if (c === '$' || c === '`') {
        const e = this.expansion();
        if (e) { vaciar(); partes.push(e); continue; }
      }
      lit += c; this.i++;
    }
    vaciar();
    if (this.i === j0) return null;
    return partes;
  }
  // lo de dentro de "…" (o de un documento): lit, esc y expansiones
  dentroComillas(cierre) {
    const partes = [];
    let lit = '';
    const vaciar = () => { if (lit) { partes.push({ t: 'lit', v: lit }); lit = ''; } };
    for (;;) {
      if (this.fin()) { if (cierre === null) break; throw this.incompleto(); }
      const c = this.c();
      if (c === cierre) { this.i++; break; }
      if (c === '\\' && this.i + 1 < this.s.length) {
        const d = this.c(1);
        if (d === '\n') { this.i += 2; continue; }
        if ('$`"\\'.includes(d) && (d !== '"' || cierre === '"')) { lit += d; this.i += 2; continue; }
        lit += c; this.i++; continue;
      }
      if (c === '$' || c === '`') {
        const e = this.expansion();
        if (e) { vaciar(); partes.push(e); continue; }
      }
      lit += c; this.i++;
    }
    vaciar();
    return partes;
  }
  expansion() {
    const c = this.c();
    if (c === '`') {
      let j = this.i + 1, txt = '';
      while (j < this.s.length && this.s[j] !== '`') {
        if (this.s[j] === '\\' && '$`\\'.includes(this.s[j + 1])) { txt += this.s[j + 1]; j += 2; continue; }
        txt += this.s[j++];
      }
      if (j >= this.s.length) throw this.incompleto();
      this.i = j + 1;
      const a = new Analizador(txt);
      return { t: 'cmd', ast: a.script() };
    }
    const d = this.c(1);
    if (d === '(') {
      if (this.c(2) === '(') {   // $(( … ))
        let k = this.i + 3, prof = 0, txt = '';
        while (k < this.s.length) {
          const ch = this.s[k];
          if (ch === '(') prof++;
          else if (ch === ')') {
            if (prof === 0 && this.s[k + 1] === ')') break;
            prof--;
          }
          txt += ch; k++;
        }
        if (k >= this.s.length) throw this.incompleto();
        this.i = k + 2;
        return { t: 'arit', w: palabraArit(txt) };
      }
      this.i += 2;
      const docs = this.docs; this.docs = [];
      const ast = this.lista(new Set());
      this.separadores();
      if (this.fin()) throw this.incompleto();
      if (this.c() !== ')') throw this.sintaxis(this.c());
      this.i++;
      this.docs = docs;
      return { t: 'cmd', ast };
    }
    if (d === '{') {
      let k = this.i + 2, prof = 0;
      while (k < this.s.length) {
        const ch = this.s[k];
        if (ch === '\\') { k += 2; continue; }
        if (ch === "'" ) { const j = this.s.indexOf("'", k + 1); if (j < 0) break; k = j + 1; continue; }
        if (ch === '"') { k++; while (k < this.s.length && this.s[k] !== '"') { if (this.s[k] === '\\') k++; k++; } k++; continue; }
        if (ch === '$' && this.s[k + 1] === '{') { prof++; k += 2; continue; }
        if (ch === '}') { if (prof === 0) break; prof--; }
        k++;
      }
      if (k >= this.s.length) throw this.incompleto();
      const txt = this.s.slice(this.i + 2, k);
      this.i = k + 1;
      return parametro(txt);
    }
    if (d !== undefined && /[A-Za-z_]/.test(d)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i + 1));
      this.i += 1 + m[0].length;
      return { t: 'par', n: m[0] };
    }
    if (d !== undefined && /[0-9?#@*$!\-]/.test(d)) { this.i += 2; return { t: 'par', n: d }; }
    return null;
  }
}

function escapeC(s, j) {   // \n \t \x41 \u00e9 \0nn … de $'…' y de echo -e / printf %b
  const c = s[j];
  const simples = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
  if (c in simples) return [simples[c], j + 1];
  if (c === 'x') { const m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(j + 1)); if (m) return [byteCar(parseInt(m[0], 16)), j + 1 + m[0].length]; }
  if (c === 'u' || c === 'U') { const m = (c === 'u' ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/).exec(s.slice(j + 1)); if (m) return [String.fromCodePoint(parseInt(m[0], 16)), j + 1 + m[0].length]; }
  if (/[0-7]/.test(c)) { const m = /^[0-7]{1,3}/.exec(s.slice(j)); return [byteCar(parseInt(m[0], 8) & 255), j + m[0].length]; }
  if (c === 'c') { const d = s[j + 1]; if (d) return [String.fromCharCode(d.toUpperCase().charCodeAt(0) ^ 64), j + 2]; }
  return ['\\' + (c ?? ''), j + 1];
}

// el texto de un documento << (sin comillas en la marca): $ ` y \ como entre comillas dobles
function palabraDoc(txt) {
  const a = new Analizador(txt);
  const partes = [];
  let lit = '';
  while (!a.fin()) {
    const c = a.c();
    if (c === '\\' && a.i + 1 < txt.length && '$`\\\n'.includes(a.c(1))) { if (a.c(1) !== '\n') lit += a.c(1); a.i += 2; continue; }
    if (c === '$' || c === '`') {
      const e = a.expansion();
      if (e) { if (lit) { partes.push({ t: 'lit', v: lit }); lit = ''; } partes.push(e); continue; }
    }
    lit += c; a.i++;
  }
  if (lit) partes.push({ t: 'lit', v: lit });
  return [{ t: 'dq', partes }];
}
// el texto de $(( … )), de (( … )) y de los índices: con expansiones, sin comillas que quitar
function palabraArit(txt) {
  const a = new Analizador(txt);
  return [{ t: 'dq', partes: a.dentroComillas(null) }];
}
// una palabra a partir de un texto (lo de dentro de ${…}, los índices, …)
function palabraDeTexto(txt) {
  const a = new Analizador(txt);
  const partes = [];
  while (!a.fin()) {
    const p = a.palabra();
    if (p) { partes.push(...p); continue; }
    partes.push({ t: 'lit', v: a.c() }); a.i++;   // espacios y metacaracteres: literales aquí
  }
  return partes;
}

// ${…}
function parametro(txt) {
  if (txt === '') throw new ErrorSintaxis('${}: bad substitution');
  let k = 0;
  const n = { t: 'par' };
  if (txt[0] === '#' && txt.length > 1 && !/^#[:\-=+?]/.test(txt)) { n.largo = true; k = 1; }
  else if (txt[0] === '!' && txt.length > 1) { n.indir = true; k = 1; }
  let m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[?#@*$!\-])/.exec(txt.slice(k));
  if (!m) throw new ErrorSintaxis(`\${${txt}}: bad substitution`);
  n.n = m[0];
  k += m[0].length;
  if (txt[k] === '[') {
    let prof = 0, j = k;
    for (; j < txt.length; j++) { if (txt[j] === '[') prof++; if (txt[j] === ']' && --prof === 0) break; }
    const ix = txt.slice(k + 1, j);
    n.idx = ix === '@' || ix === '*' ? ix : palabraDeTexto(ix);
    k = j + 1;
  }
  if (n.indir && k === txt.length && (txt.endsWith('*') || txt.endsWith('@')) && n.n.length && !n.idx) { /* ${!pre*} */ }
  const resto = txt.slice(k);
  if (!resto) return n;
  if (n.largo) throw new ErrorSintaxis(`\${${txt}}: bad substitution`);
  m = /^(:-|:=|:\+|:\?|-|=|\+|\?|##|#|%%|%|\/\/|\/#|\/%|\/|\^\^|\^|,,|,|:|@)/.exec(resto);
  if (!m) throw new ErrorSintaxis(`\${${txt}}: bad substitution`);
  n.op = m[0];
  const arg = resto.slice(m[0].length);
  if (n.op === ':') {
    // ${x:desde:largo}
    let prof = 0, j = 0;
    for (; j < arg.length; j++) { if (arg[j] === '(') prof++; if (arg[j] === ')') prof--; if (arg[j] === ':' && prof === 0) break; }
    n.desde = palabraArit(arg.slice(0, j));
    n.largoSub = j < arg.length ? palabraArit(arg.slice(j + 1)) : null;
  } else if (n.op[0] === '/') {
    let j = 0;
    for (; j < arg.length; j++) { if (arg[j] === '\\') { j++; continue; } if (arg[j] === '/') break; }
    n.pat = palabraDeTexto(arg.slice(0, j));
    n.rep = j < arg.length ? palabraDeTexto(arg.slice(j + 1)) : null;
  } else if (n.op === '@') n.arg = arg;
  else n.w = palabraDeTexto(arg);
  return n;
}

// Una línea que solo son órdenes (sin variables, comodines, $(…), funciones ni nada de la shell): sus
// tuberías ya hechas, [{op, cmds: [{argv, redir}]}], para ir directas a la GPU sin pasar por el intérprete.
// null si hace falta el intérprete. Se calcula una vez por línea (el árbol está en una caché).
// Lo que va directo a la GPU, sin el intérprete: tuberías de órdenes con palabras fijas. Además (bucles.js):
//   - `for v in a b c; do …; done` con la lista fija se despliega: sus vueltas, con $v puesto (v queda con el
//     último valor: ya.asigs, que pone la sesión al lanzarla);
//   - `… | while read …; do echo …; done | …` se traduce a awk para la GPU (con ya.alt: si los datos de una
//     sesión no se pueden hacer así, esa sesión repite la tubería con el intérprete).
// ya.ifs: depende de que IFS sea el de siempre; ya.nombres: órdenes de la shell que no pueden ser funciones.
// Cada sesión mira con directaVale si le sirve.
const MAX_DESPLEGAR = 256;
export function directa(ast) {
  if (ast.directa !== undefined) return ast.directa;
  const info = { asigs: new Map(), ifs: false, nombres: new Set() };
  let items = null;
  try { items = listaDirecta(ast, null, info, []); } catch { items = null; }
  if (items && !items.some((it) => !it.lenta)) items = null;   // todo con el intérprete: como siempre
  ast.directa = items && items.length ? Object.assign(items, info) : null;
  return ast.directa;
}
// Errores que la tubería de la GPU no puede llevar a su sitio: entonces la orden va aparte, con abrirRedir.
//   - los que solo se saben cuando la GPU ha acabado (awk, gunzip…), si van a un fichero o a la orden siguiente
//   - 1>&2 en medio de una tubería o con otras redirecciones de errores; /dev/stdout y /dev/stderr
const ERR_TARDE = new Set(['awk', 'gawk', 'gunzip', 'zcat', 'gzip', 'base64']);
const rutaLit = (r) => (r.w?.length === 1 && r.w[0].t === 'lit' ? r.w[0].v : null);
const errASal = (r) => r.op === '2>&1' || (r.op === 'dup' && r.fd === 2 && r.a === '1');
const deErr = (r) => errASal(r) || r.op === '&>' || r.op === '&>>' || r.fd === 2;
function errRara(n, redir, ultimo) {
  if (redir.some((r) => r.op === 'dup' && r.fd === 1 && r.a === '2') && (!ultimo || redir.some(deErr))) return true;
  if (redir.some((r) => /^\/dev\/std(out|err)$/.test(rutaLit(r) ?? ''))) return true;
  if (!ERR_TARDE.has(n)) return false;
  const aFich = redir.some((r) => r.op !== 'dup' && r.op.includes('>') && !errASal(r) && r.fd !== 2);
  return redir.some((r) => deErr(r) && rutaLit(r) !== '/dev/null' && !(ultimo && errASal(r) && !aFich));
}
const OPS_DIRECTA = new Set(['>', '>>', '<', '2>', '2>>', '&>', '>|']);
const parSolo = (x) => Object.keys(x).every((k) => k === 't' || k === 'n');
// el texto de una palabra fija; env: las variables de los for desplegados ($v con su valor)
function litDirecta(w, env, info) {
  let t = '';
  for (const p of w) {
    if (p.t === 'lit') { if (/[*?[{~$`\\]/.test(p.v)) return null; t += p.v; }
    else if (p.t === 'sq' || p.t === 'esc') t += p.v;
    else if (p.t === 'dq') {
      for (const x of p.partes) {
        if (x.t === 'lit') t += x.v;
        else if (x.t === 'par' && env?.has(x.n) && parSolo(x)) t += env.get(x.n);
        else return null;
      }
    } else if (p.t === 'par' && env?.has(p.n) && parSolo(p)) {
      const v = env.get(p.n);
      if (v === '' || /[ \t\n*?[]/.test(v)) return null;   // sin comillas: se partiría, desaparecería o buscaría ficheros
      info.ifs = true;   // con otro IFS se partiría distinto
      t += v;
    } else return null;
  }
  return t;
}
function listaDirecta(l, env, info, items) {
  for (const it of l.items) {
    if (it.fondo) return null;
    for (let k = 0; k < it.ao.length; k++) {
      const { op, tub } = it.ao[k];
      if (tub.neg || tub.time !== undefined) return null;
      const c0 = tub.cmds[0];
      if (tub.cmds.length === 1 && c0.t === 'para') {
        // el primero de su y/o (si no, las vueltas de después no sabrían si tocaba hacerlas)
        if (k !== 0 || c0.sel || c0.redir.length || !c0.lista || !/^[a-z_][a-z0-9_]*$/.test(c0.v)) return null;
        const vals = [];
        for (const w of c0.lista) { const v = litDirecta(w, env, info); if (v === null) return null; vals.push(v); }
        if (!vals.length) return null;
        for (const v of vals) {
          const e = new Map(env ?? []);
          e.set(c0.v, v);
          if (!listaDirecta(c0.cuerpo, e, info, items) || items.length > MAX_DESPLEGAR) return null;
        }
        info.asigs.delete(c0.v);
        info.asigs.set(c0.v, vals[vals.length - 1]);
        continue;
      }
      // una orden del anfitrión sola (rm, mkdir…), con palabras fijas: con el intérprete, en su sitio
      if (tub.cmds.length === 1 && c0.t === 'simple' && !c0.asig.length && !c0.redir.length && c0.pals.length) {
        const argv = c0.pals.map((w) => litDirecta(w, env, info));
        if (argv.every((x) => x !== null) && !INTERNAS.has(argv[0]) && !argv[0].includes('/') && anfitrion(argv)) {
          info.nombres.add(argv[0]);
          items.push({ op: k === 0 ? ';' : op, cmds: [], lenta: { t: 'lista', items: [{ ao: [{ op: null, tub: { neg: false, cmds: [{ t: 'simple', asig: [], pals: argv.map((v) => [{ t: 'sq', v }]), redir: [] }] } }], fondo: false }] } });
          continue;
        }
      }
      const cmds = [];
      let alt = false;
      for (let j = 0; j < tub.cmds.length; j++) {
        const c = tub.cmds[j];
        if (c.t === 'mientras' && j > 0 && !env) {   // dentro de una tubería (un subshell): sin nada que devolver
          const x = traducirLeer(c);
          if (!x) return null;
          for (const n of x.nombres) info.nombres.add(n);
          info.ifs = true;
          cmds.push({ argv: x.argv, redir: [], nat: true });   // nat: la orden interna (escrita a mano no existe)
          alt = true;
          continue;
        }
        if (c.t !== 'simple' || c.asig.length || !c.pals.length) return null;
        const argv = c.pals.map((w) => litDirecta(w, env, info));
        if (argv.some((x) => x === null) || INTERNAS.has(argv[0]) && !EN_GPU_TAMBIEN.has(argv[0]) || argv[0].includes('/') || anfitrion(argv)) return null;
        if (c.redir.length && errRara(argv[0], c.redir, c === tub.cmds[tub.cmds.length - 1])) return null;
        const redir = [];
        for (const r of c.redir) {
          if (r.op === '2>&1') { redir.push({ op: '2>&1' }); continue; }
          if (r.op === 'dup' && r.fd === 2 && r.a === '1') { redir.push({ op: '2>&1' }); continue; }
          if (!OPS_DIRECTA.has(r.op) || (r.fd !== null && r.fd !== (r.op === '<' ? 0 : 1) && !(r.fd === 2 && r.op.startsWith('>')))) return null;
          const dest = litDirecta(r.w, env, info);
          if (dest === null) return null;
          let op = r.op === '>|' ? '>' : r.op;
          if (r.fd === 2) op = op === '>>' ? '2>>' : '2>';
          redir.push({ op, dest });
        }
        cmds.push({ argv, redir });
      }
      const item = { op: k === 0 ? ';' : op, cmds };
      if (alt) item.alt = { t: 'lista', items: [{ ao: [{ op: null, tub }], fondo: false }] };
      items.push(item);
    }
  }
  return items;
}
// ¿Puede esta sesión usar lo directo? (sin set -e/-x, alias ni funciones con esos nombres; IFS, el de
// siempre si hace falta; las variables de los for, sin atributos)
export function directaVale(ya, sh) {
  if (sh.opts.e || sh.opts.x || sh.alias.size) return false;
  if ((sh.opts.pipefail || sh.quierePS) && ya.some((it) => it.cmds.length > 1)) return false;   // hace falta el código de cada orden
  if (sh.funcs.size) {
    for (const it of ya) for (const c of it.cmds) if (sh.funcs.has(c.argv[0])) return false;
    for (const n of ya.nombres ?? []) if (sh.funcs.has(n)) return false;
  }
  if (ya.ifs) {
    if (sh.marcos.length) { if (sh.ifs() !== IFS_DEF) return false; }
    else { const v = sh.globales.get('IFS'); if (v && (v.v !== IFS_DEF || v.arr)) return false; }
  }
  if (ya.asigs?.size) {
    if (sh.marcos.length) return false;
    for (const n of ya.asigs.keys()) { const v = sh.globales.get(n); if (v && (v.ro || v.ent || v.arr)) return false; }
  }
  return true;
}
// lo que hace la sesión al lanzarla: la variable de cada for desplegado, con su último valor
export function directaAntes(ya, sh) {
  if (ya.asigs?.size) for (const [n, v] of ya.asigs) sh.poner(n, v);
}

export function analizarScript(src) {
  const a = new Analizador(src);
  const l = a.script();
  if (a.docs.length) throw new Incompleto('incompleto');
  if (src.includes('PIPESTATUS')) l.ps = true;   // desde aquí, el código de cada orden de las tuberías (lista)
  return l;
}

// ================================================================= ejecución

class Romper { constructor(n) { this.n = n; } }
class Seguir { constructor(n) { this.n = n; } }
class Volver { constructor(st) { this.st = st; } }
export class Corte {}   // Ctrl+C: se lanza dentro de la línea en marcha (Sesion.cortar); nadie la para hasta correrLinea
// Un bucle largo que no pide nada a la GPU cede cada cierto tiempo (Nativo.respirar): la página atiende el
// teclado y la pantalla, y Ctrl+C lo corta
export const turno = { hasta: Infinity, vueltas: 0 };
const CEDER = { ceder: true };
export class Salir { constructor(st) { this.st = st; } }
class Fatal { constructor(msg, st = 1) { this.msg = msg; this.st = st; } }   // error de expansión: se deja la línea

const IFS_DEF = ' \t\n';
const escGlob = (s) => s.replace(/[*?[\]\\]/g, '\\$&');

// patrón de la shell (* ? [..], \x) → RegExp
export function patronRe(pat, { entero = true, codicioso = true } = {}) {
  let r = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '\\' && i + 1 < pat.length) { r += pat[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); continue; }
    if (c === '*') r += codicioso ? '[\\s\\S]*' : '[\\s\\S]*?';
    else if (c === '?') r += '[\\s\\S]';
    else if (c === '[') {
      let j = i + 1;
      if (pat[j] === '!' || pat[j] === '^') j++;
      if (pat[j] === ']') j++;
      while (j < pat.length && pat[j] !== ']') { if (pat[j] === '[' && pat[j + 1] === ':') { const e = pat.indexOf(':]', j + 2); if (e > 0) { j = e + 2; continue; } } j++; }
      if (j >= pat.length) { r += '\\['; continue; }
      let cl = pat.slice(i + 1, j);
      let neg = false;
      if (cl[0] === '!' || cl[0] === '^') { neg = true; cl = cl.slice(1); }
      cl = cl.replace(/\[:(\w+):\]/g, (_, n) => CLASES_RE[n] ?? '').replace(/\\(?![dswDSW])/g, '\\\\').replace(/\]/g, (x, o) => (o === 0 ? '\\]' : x));
      r += '[' + (neg ? '^' : '') + cl + ']';
      i = j;
    } else r += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(entero ? '^(?:' + r + ')$' : r);
}
const CLASES_RE = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: ' \\t\\n\\r\\f\\v', blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~', xdigit: '0-9A-Fa-f', cntrl: '\\x00-\\x1f\\x7f', print: ' -~', graph: '!-~', word: 'A-Za-z0-9_' };
// ERE de [[ =~ ]] → RegExp de JS
function ereRe(s) {
  let r = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) { r += c + s[++i]; continue; }
    if (c === '[') {
      let j = i + 1;
      if (s[j] === '^') j++;
      if (s[j] === ']') j++;
      while (j < s.length && s[j] !== ']') { if (s[j] === '[' && s[j + 1] === ':') { const e = s.indexOf(':]', j + 2); if (e > 0) { j = e + 2; continue; } } j++; }
      let cl = s.slice(i + 1, j);
      let neg = '';
      if (cl[0] === '^') { neg = '^'; cl = cl.slice(1); }
      cl = cl.replace(/\[:(\w+):\]/g, (_, n) => CLASES_RE[n] ?? '').replace(/\\/g, '\\\\').replace(/^\]/, '\\]');
      r += '[' + neg + cl + ']';
      i = j;
      continue;
    }
    if (c === '{' && !/^\{\d*(,\d*)?\}/.test(s.slice(i))) { r += '\\{'; continue; }
    r += c;
  }
  return new RegExp(r);
}

// {a,b} y {1..5}: sobre el texto sin comillas de una parte literal
function llaves(txt) {
  // busca la primera { con su } y una coma o .. al nivel de arriba
  for (let i = 0; i < txt.length; i++) {
    if (txt[i] === '\\') { i++; continue; }
    if (txt[i] !== '{' || (i > 0 && txt[i - 1] === '$')) continue;
    let prof = 0, comas = [], j = i;
    for (; j < txt.length; j++) {
      const c = txt[j];
      if (c === '\\') { j++; continue; }
      if (c === '{') prof++;
      else if (c === '}') { if (--prof === 0) break; }
      else if (c === ',' && prof === 1) comas.push(j);
    }
    if (j >= txt.length) return null;
    const pre = txt.slice(0, i), dentro = txt.slice(i + 1, j), post = txt.slice(j + 1);
    let alts = null;
    if (comas.length) {
      alts = [];
      let k0 = i + 1;
      for (const k of comas) { alts.push(txt.slice(k0, k)); k0 = k + 1; }
      alts.push(txt.slice(k0, j));
    } else {
      const m = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(dentro);
      if (m) {
        const num = /\d/.test(m[1]) && /\d/.test(m[2]);
        if (num || (!/\d/.test(m[1]) && !/\d/.test(m[2]))) {
          let a = num ? parseInt(m[1], 10) : m[1].charCodeAt(0), b = num ? parseInt(m[2], 10) : m[2].charCodeAt(0);
          let paso = Math.abs(parseInt(m[3] ?? '1', 10)) || 1;
          const ancho = num && (/^-?0\d/.test(m[1]) || /^-?0\d/.test(m[2])) ? Math.max(m[1].length, m[2].length) : 0;
          alts = [];
          for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? paso : -paso) {
            if (alts.length > 1e6) break;
            alts.push(num ? (ancho ? (v < 0 ? '-' + String(-v).padStart(ancho - 1, '0') : String(v).padStart(ancho, '0')) : String(v)) : String.fromCharCode(v));
          }
        }
      }
    }
    if (!alts) {   // {x} sin coma: literal; sigue buscando después
      const r = llaves(post);
      if (!r) return null;
      return r.map((x) => pre + '{' + dentro + '}' + x);
    }
    const out = [];
    for (const a of alts) {
      const sub = llaves(pre + a + post);
      if (sub) out.push(...sub); else out.push(pre + a + post);
    }
    return out;
  }
  return null;
}

// ---------------------------------------------------------------- aritmética (enteros de 64 bits)
const I64 = (x) => BigInt.asIntN(64, x);
function aritmetica(sh, txt) {
  const toks = [];
  const re = /\s*(0[xX][0-9a-fA-F]+|\d+#[0-9A-Za-z@_]+|\d+|[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?|\*\*=|<<=|>>=|\+\+|--|\*\*|<<|>>|<=|>=|==|!=|&&|\|\||[-+*\/%&|^]=|[-+*\/%<>=!~&|^?:,()])/y;
  let k = 0;
  const t = txt.trim();
  re.lastIndex = 0;
  while (re.lastIndex < t.length) {
    const p = re.lastIndex;
    const m = re.exec(t);
    if (!m) throw new Fatal(`${t}: syntax error: invalid arithmetic operator (error token is "${t.slice(p).trim()}")`);
    toks.push(m[1]);
  }
  let i = 0;
  const err = (msg) => new Fatal(`${t}: ${msg} (error token is "${toks.slice(i).join(' ') || ''}")`);
  const nombre = (x) => /^[A-Za-z_]/.test(x ?? '');
  const valorDe = (n) => {
    let v;
    const ma = /^([A-Za-z_][A-Za-z0-9_]*)\[(.*)\]$/.exec(n);
    if (ma) { const vv = sh.buscar(ma[1]); v = sh.leer(ma[1], vv?.asoc ? ma[2] : String(aritmetica(sh, ma[2]))); }
    else v = sh.leer(n);
    if (v === '' || v === undefined) return 0n;
    if (/^\s*-?\d+\s*$/.test(v)) return I64(BigInt(v.trim()));
    if (sh.profArit > 64) throw new Fatal(`${n}: expression recursion level exceeded`);
    sh.profArit = (sh.profArit ?? 0) + 1;
    try { return aritmetica(sh, v); } finally { sh.profArit--; }
  };
  const num = (x) => {
    if (/^0[xX]/.test(x)) return I64(BigInt(x));
    let m = /^(\d+)#(.+)$/.exec(x);
    if (m) {
      const b = Number(m[1]);
      let v = 0n;
      for (const c of m[2]) {
        let d = /\d/.test(c) ? +c : /[a-z]/.test(c) ? c.charCodeAt(0) - 87 : /[A-Z]/.test(c) ? (b <= 36 ? c.charCodeAt(0) - 55 : c.charCodeAt(0) - 29) : c === '@' ? 62 : 63;
        if (d >= b) throw err('value too great for base');
        v = v * BigInt(b) + BigInt(d);
      }
      return I64(v);
    }
    if (/^0\d/.test(x)) { if (/[89]/.test(x)) throw err('value too great for base'); return I64(BigInt('0o' + x.slice(1))); }
    return I64(BigInt(x));
  };
  // lvalue: {n} con o sin índice
  const asignar = (lv, v) => { sh.asignarAr(lv, String(v)); return v; };
  const leerLv = (lv) => valorDe(lv);
  let evaluar = true;   // para el cortocircuito de && || ?:
  const prim = () => {
    const x = toks[i];
    if (x === undefined) throw err('syntax error: operand expected');
    if (x === '(') { i++; const v = coma(); if (toks[i] !== ')') throw err("missing `)'"); i++; return v; }
    if (x === '+' || x === '-') { i++; const v = unario(); return x === '-' ? I64(-v) : v; }
    if (x === '!') { i++; return unario() ? 0n : 1n; }
    if (x === '~') { i++; return I64(~unario()); }
    if (x === '++' || x === '--') {
      i++;
      const lv = toks[i++];
      if (!nombre(lv)) throw err('syntax error: operand expected');
      if (!evaluar) return 0n;
      return asignar(lv, I64(leerLv(lv) + (x === '++' ? 1n : -1n)));
    }
    if (nombre(x)) {
      i++;
      if (toks[i] === '++' || toks[i] === '--') {
        const op = toks[i++];
        if (!evaluar) return 0n;
        const v = leerLv(x);
        asignar(x, I64(v + (op === '++' ? 1n : -1n)));
        return v;
      }
      const asig = ['=', '+=', '-=', '*=', '/=', '%=', '<<=', '>>=', '&=', '|=', '^=', '**='];
      if (asig.includes(toks[i])) {
        const op = toks[i++];
        const r = asignacion();
        if (!evaluar) return 0n;
        if (op === '=') return asignar(x, r);
        return asignar(x, binop(op.slice(0, -1), leerLv(x), r));
      }
      return evaluar ? valorDe(x) : 0n;
    }
    if (/^\d/.test(x)) { i++; return num(x); }
    throw err('syntax error: operand expected');
  };
  const unario = prim;
  const binop = (op, a, b) => {
    switch (op) {
      case '**': if (b < 0n) throw err('exponent less than 0'); return I64(a ** b);
      case '*': return I64(a * b);
      case '/': if (b === 0n) { if (!evaluar) return 0n; throw err('division by 0'); } return I64(a / b);
      case '%': if (b === 0n) { if (!evaluar) return 0n; throw err('division by 0'); } return I64(a % b);
      case '+': return I64(a + b);
      case '-': return I64(a - b);
      case '<<': return I64(a << (b & 63n));
      case '>>': return I64(a >> (b & 63n));
      case '<': return a < b ? 1n : 0n;
      case '>': return a > b ? 1n : 0n;
      case '<=': return a <= b ? 1n : 0n;
      case '>=': return a >= b ? 1n : 0n;
      case '==': return a === b ? 1n : 0n;
      case '!=': return a !== b ? 1n : 0n;
      case '&': return a & b;
      case '^': return a ^ b;
      case '|': return a | b;
    }
    throw err('syntax error');
  };
  const NIVELES = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];
  const potencia = () => {
    const a = unario();
    if (toks[i] === '**') { i++; const b = potencia(); return binop('**', a, b); }
    return a;
  };
  const nivel = (n) => {
    if (n === NIVELES.length) return potencia();
    let a = nivel(n + 1);
    for (;;) {
      const op = toks[i];
      if (!NIVELES[n].includes(op)) return a;
      i++;
      if (op === '&&' || op === '||') {
        const antes = evaluar;
        if ((op === '&&' && !a) || (op === '||' && a)) evaluar = false;
        const b = nivel(n + 1);
        evaluar = antes;
        a = op === '&&' ? (a && b ? 1n : 0n) : (a || b ? 1n : 0n);
        continue;
      }
      a = binop(op, a, nivel(n + 1));
    }
  };
  const condicional = () => {
    const c = nivel(0);
    if (toks[i] !== '?') return c;
    i++;
    const antes = evaluar;
    if (!c) evaluar = false;
    const a = asignacion();
    evaluar = antes;
    if (toks[i] !== ':') throw err("syntax error: `:' expected for conditional expression");
    i++;
    if (c) evaluar = false;
    const b = asignacion();
    evaluar = antes;
    return c ? a : b;
  };
  const asignacion = condicional;
  const coma = () => { let v = asignacion(); while (toks[i] === ',') { i++; v = asignacion(); } return v; };
  if (!toks.length) return 0n;
  const v = coma();
  if (i < toks.length) throw err('syntax error in expression');
  return v;
}

// ---------------------------------------------------------------- printf de la shell
export function printfShell(fmt, args) {
  let out = '', err = '', status = 0;
  const conv = (fmt.match(/%[-+ #0]*(\*|\d+)?(\.(\*|\d*))?[a-zA-Z%]/g) ?? []).filter((x) => !x.endsWith('%'));
  let resto = args.slice();
  let parar = false;
  do {
    let usados = 0;
    const sig = () => (usados < resto.length ? resto[usados++] : undefined);
    let i = 0;
    while (i < fmt.length) {
      const c = fmt[i];
      if (c === '\\') {
        const [t, j] = escapeC(fmt, i + 1);
        if (fmt[i + 1] === 'c') { parar = true; break; }
        out += t; i = j; continue;
      }
      if (c !== '%') { out += c; i++; continue; }
      const m = /^%([-+ #0]*)(\*|\d+)?(?:\.(\*|\d*))?([a-zA-Z%])/.exec(fmt.slice(i));
      if (!m) { out += c; i++; continue; }
      i += m[0].length;
      let [, flags, w, p, cv] = m;
      if (cv === '%') { out += '%'; continue; }
      if (w === '*') w = String(parseInt(sig() ?? '0', 10) || 0);
      if (p === '*') p = String(parseInt(sig() ?? '0', 10) || 0);
      const spec = '%' + flags + (w ?? '') + (p !== undefined ? '.' + p : '');
      const a = sig();
      if (cv === 's') { out += sprintf(spec + 's', [a ?? '']); continue; }
      if (cv === 'b') {
        let t = '', s = a ?? '';
        for (let k = 0; k < s.length; k++) {
          if (s[k] === '\\') { if (s[k + 1] === 'c') { parar = true; break; } const [x, j] = escapeC(s, k + 1); t += x; k = j - 1; } else t += s[k];
        }
        out += sprintf(spec + 's', [t]);
        if (parar) break;
        continue;
      }
      if (cv === 'q') { out += sprintf(spec + 's', [cita(a ?? '')]); continue; }
      if (cv === 'c') { out += sprintf(spec + 's', [(a ?? '').slice(0, 1)]); continue; }
      if ('diouxX'.includes(cv)) {
        let v = 0;
        const s = (a ?? '').trim();
        if (/^['"]/.test(s)) v = s.length > 1 ? s.codePointAt(1) : 0;
        else if (s !== '') {
          const mm = /^[-+]?(0[xX][0-9a-fA-F]+|0[0-7]*|\d+)/.exec(s);
          if (!mm || mm[0].length !== s.length) { err += `printf: ${a}: invalid number\n`; status = 1; }
          if (mm) { const t = mm[0]; const neg = t[0] === '-'; const u = t.replace(/^[-+]/, ''); v = Number(/^0[xX]/.test(u) ? BigInt(u) : /^0[0-7]+$/.test(u) ? BigInt('0o' + u.slice(1)) : BigInt(u)) * (neg ? -1 : 1); }
        }
        out += sprintf(spec + cv, [v]);
        continue;
      }
      if ('eEfFgGaA'.includes(cv)) {
        const s = (a ?? '').trim();
        let v = s === '' ? 0 : Number(s);
        if (/^['"]/.test(s)) v = s.length > 1 ? s.codePointAt(1) : 0;
        else if (Number.isNaN(v) && !/^[-+]?nan$/i.test(s)) {
          const mm = /^[-+]?(\d+\.?\d*([eE][-+]?\d+)?|\.\d+([eE][-+]?\d+)?)/.exec(s);
          v = mm ? Number(mm[0]) : 0;
          err += `printf: ${a}: invalid number\n`; status = 1;
        }
        out += sprintf(spec + (cv === 'a' || cv === 'A' ? 'e' : cv), [v]);
        continue;
      }
      out += m[0];
    }
    resto = resto.slice(usados);
    if (!usados || parar || !conv.length) break;
  } while (resto.length);
  return { out: normal(out), err, status };
}
function cita(s) {
  if (s === '') return "''";
  if (/^[A-Za-z0-9_\/.,:+@%=-]+$/.test(s)) return s;
  if (/[\x00-\x1f\x7f]/.test(s)) return "$'" + s.replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/[\x00-\x1f\x7f]/g, (c) => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')) + "'";
  return s.replace(/[^A-Za-z0-9_\/.,:+@%=-]/g, '\\$&');
}

// ---------------------------------------------------------------- la shell de una sesión
// s: la Sesion de shell.js (cwd, fs, status, error(), salida(), ruta(), hijos()); m: el motor (tamaños)
export class Shell {
  constructor(s) {
    this.s = s;
    this.globales = new Map();
    this.marcos = [];          // variables locales de las funciones
    this.funcs = new Map();
    this.pos = [];
    this.cero = 'bash';
    this.opts = { e: false, u: false, x: false, f: false, pipefail: false };
    this.pasos = 0;
    this.prof = 0;
    this.alias = new Map();
    for (const [k, v] of Object.entries({ HOME: '/home/user', USER: 'user', LOGNAME: 'user', SHELL: '/bin/bash', PATH: '/usr/local/bin:/usr/bin:/bin',
      HOSTNAME: `kilotty-${s.id}`, LANG: 'C', TERM: 'xterm' })) this.globales.set(k, { v, exp: true });
    this.globales.set('IFS', { v: IFS_DEF });
    this.globales.set('PS1', { v: '\\u@\\h:\\w\\$ ' });
    this.globales.set('PS2', { v: '> ' });
    this.globales.set('OPTIND', { v: '1' });
  }
  // copia para un subshell ( … ), $( … ) y los trozos de una tubería
  foto() {
    const copia = (m) => new Map([...m].map(([k, v]) => [k, { ...v, arr: v.arr ? new Map(v.arr) : undefined }]));
    return { globales: copia(this.globales), marcos: this.marcos.map(copia), funcs: new Map(this.funcs), pos: this.pos.slice(), cero: this.cero,
      opts: { ...this.opts }, cwd: this.s.cwd, alias: new Map(this.alias) };
  }
  volver(f) { Object.assign(this, { globales: f.globales, marcos: f.marcos, funcs: f.funcs, pos: f.pos, cero: f.cero, opts: f.opts, alias: f.alias }); this.s.cwd = f.cwd; }

  // ---------- variables
  buscar(n) {
    for (let k = this.marcos.length - 1; k >= 0; k--) if (this.marcos[k].has(n)) return this.marcos[k].get(n);
    return this.globales.get(n);
  }
  especial(n) {
    switch (n) {
      case '?': return String(this.s.status);
      case '#': return String(this.pos.length);
      case '$': return String(1000 + this.s.id);
      case '!': return this.ultimoFondo ?? '';
      case '-': return 'h' + (this.opts.e ? 'e' : '') + (this.opts.u ? 'u' : '') + (this.opts.x ? 'x' : '') + (this.opts.f ? 'f' : '') + 'B';
      case '0': return this.cero;
      case 'RANDOM': return String(Math.floor(Math.random() * 32768));
      case 'PWD': return this.s.cwd;
      case 'SECONDS': return String(Math.floor((reloj(this.s) - (this.t0 ?? reloj(this.s))) / 1000));
      case 'BASHPID': return String(this.pidYo ?? 1000 + this.s.id);   // el proceso de ahora (un trabajo de & tiene el suyo)
      case 'PPID': return '1';   // la shell es hija de init (procesos de la sesión, al final)
      case 'UID': case 'EUID': return '1000';
      case 'COLUMNS': return this.s.tty && !this.s.captura && !this.buscar('COLUMNS') ? String(this.s.cols) : undefined;
      case 'LINES': return this.s.tty && !this.s.captura && !this.buscar('LINES') ? String(this.s.filas) : undefined;
      case 'BASH_VERSION': return '5.2.21(1)-release';
      case 'LINENO': return '1';
      case 'EPOCHSECONDS': return String(Math.floor(reloj(this.s) / 1000));
      case 'EPOCHREALTIME': return (reloj(this.s) / 1000).toFixed(6);
    }
    if (/^\d+$/.test(n)) return this.pos[Number(n) - 1];
    return undefined;
  }
  leer(n, idx = null) {
    const e = this.especial(n);
    if (e !== undefined && !(n === 'PWD' && this.buscar('PWD')?.puesto)) return e;
    if (/^\d+$/.test(n)) return undefined;
    const v = this.buscar(n);
    if (!v) return undefined;
    if (v.arr) {
      const k = idx ?? (v.asoc ? '0' : '0');
      return v.arr.get(String(k));
    }
    if (idx !== null && String(idx) !== '0') return undefined;
    return v.v;
  }
  existe(n) { return this.leer(n) !== undefined || (this.buscar(n)?.arr?.size ?? 0) > 0; }
  poner(n, valor, { idx = null, mas = false, local = false } = {}) {
    if (!NOMBRE.test(n)) throw new Fatal(`\`${n}': not a valid identifier`);
    let v = local ? this.marcos[this.marcos.length - 1]?.get(n) : this.buscar(n);
    if (!v) {
      v = {};
      (local && this.marcos.length ? this.marcos[this.marcos.length - 1] : this.globales).set(n, v);
    }
    if (v.ro) throw new Fatal(`${n}: readonly variable`);
    if (v.ent) valor = String(aritmetica(this, mas ? `${this.leer(n, idx) || 0}+(${valor})` : valor)), mas = false;
    if (idx !== null || v.arr) {
      if (!v.arr) { v.arr = new Map(); if (v.v !== undefined) v.arr.set('0', v.v); delete v.v; }
      let k = idx ?? '0';
      if (!v.asoc) {
        k = String(aritmetica(this, String(k)));
        if (k.startsWith('-')) { const mx = Math.max(-1, ...[...v.arr.keys()].map(Number)); k = String(mx + 1 + Number(k)); }
      }
      v.arr.set(k, mas ? (v.arr.get(k) ?? '') + valor : valor);
    } else v.v = mas ? (v.v ?? '') + valor : valor;
    if (n === 'PWD') v.puesto = true;
  }
  ponerLista(n, valores, { mas = false, local = false, asoc = false } = {}) {
    let v = local ? this.marcos[this.marcos.length - 1]?.get(n) : this.buscar(n);
    if (!v) { v = {}; (local && this.marcos.length ? this.marcos[this.marcos.length - 1] : this.globales).set(n, v); }
    if (v.ro) throw new Fatal(`${n}: readonly variable`);
    if (asoc) v.asoc = true;
    if (!mas || !v.arr) { const viejo = v.v; v.arr = new Map(); delete v.v; if (mas && viejo !== undefined) v.arr.set('0', viejo); }
    if (v.ent) valores = valores.map((x) => ({ ...x, v: String(aritmetica(this, x.v)) }));
    let k = v.arr.size ? Math.max(...[...v.arr.keys()].map(Number).filter((x) => !Number.isNaN(x))) + 1 : 0;
    for (const x of valores) {
      if (x.k !== undefined) { const kk = v.asoc ? x.k : String(aritmetica(this, x.k)); v.arr.set(kk, x.v); if (!v.asoc) k = Number(kk) + 1; }
      else { if (v.asoc) throw new Fatal(`${n}: ${x.v}: must use subscript when assigning associative array`); v.arr.set(String(k++), x.v); }
    }
  }
  asignarAr(lv, valor) {   // desde la aritmética: x o a[i]
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(.*)\])?$/.exec(lv);
    this.poner(m[1], valor, { idx: m[2] ?? null });
  }
  quitar(n) {
    for (let k = this.marcos.length - 1; k >= 0; k--) if (this.marcos[k].has(n)) { this.marcos[k].set(n, {}); return; }
    const v = this.globales.get(n);
    if (v?.ro) throw new Fatal(`${n}: cannot unset: readonly variable`);
    this.globales.delete(n);
  }
  elementos(n) {   // ${a[@]}
    if (n === '@' || n === '*') return this.pos.slice();
    const v = this.buscar(n);
    if (!v) return [];
    if (v.arr) return claves(v).map((k) => v.arr.get(k));
    return v.v === undefined ? [] : [v.v];
  }
  ifs() { const v = this.leer('IFS'); return v === undefined ? IFS_DEF : v; }
  entorno() {
    const out = [];
    const ver = new Set();
    for (let k = this.marcos.length - 1; k >= -1; k--) {
      const m = k < 0 ? this.globales : this.marcos[k];
      for (const [n, v] of m) if (!ver.has(n)) { ver.add(n); if (v.exp && v.v !== undefined) out.push([n, v.v]); }
    }
    return out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }
}
function claves(v) {
  const ks = [...v.arr.keys()];
  return v.asoc ? ks : ks.sort((a, b) => Number(a) - Number(b));
}

// ---------------------------------------------------------------- expansión de palabras
// Cada generador puede entregar tuberías (para $(…)); devuelven el valor con `return`.

// Una palabra → campos (con división y comodines) o un solo texto (sin ellos)
function* expandir(sh, w, { dividir = true, comodines = true, tilde = true } = {}) {
  if (comodines && w.some((p) => p.t === 'lit' && p.v.includes('{'))) {
    let ws = [[]];
    let hubo = false;
    for (const p of w) {
      const alts = p.t === 'lit' ? llaves(p.v) : null;
      if (!alts) { for (const x of ws) x.push(p); continue; }
      hubo = true;
      const n = [];
      for (const x of ws) for (const a of alts) n.push(a === '' ? x.slice() : [...x, { t: 'lit', v: a }]);
      ws = n;
    }
    if (hubo) {
      const out = [];
      for (const x of ws) out.push(...(yield* expandir(sh, x.length ? x : [{ t: 'sq', v: '' }], { dividir, comodines: true, tilde, sinLlaves: true })));
      return out;
    }
  }
  const campos = [];
  let cur = { s: '', p: '', g: false, q: false };
  const ifs = sh.ifs();
  const cerrar = (forzar) => { if (cur.s !== '' || cur.q || forzar) { campos.push(cur); } cur = { s: '', p: '', g: false, q: false }; };
  const conComillas = (t) => { cur.s += t; cur.p += escGlob(t); cur.q = true; };
  const sinComillas = (t) => { cur.s += t; cur.p += t; if (/[*?[]/.test(t)) cur.g = true; };
  const esBlanco = (c) => c === ' ' || c === '\t' || c === '\n';
  const dividido = (t) => {   // resultado de una expansión sin comillas
    if (!dividir || ifs === '') { cur.s += t; cur.p += t.replace(/\\/g, '\\\\'); if (/[*?[]/.test(t)) cur.g = true; return; }
    if (ifs === IFS_DEF) {   // lo de siempre (solo blancos): por trozos, no letra a letra
      for (const m of t.matchAll(/[ \t\n]+|[^ \t\n]+/g)) {
        const x = m[0];
        if (esBlanco(x[0])) { cerrar(false); continue; }
        cur.s += x; cur.p += x.includes('\\') ? x.replace(/\\/g, '\\\\') : x;
        if (/[*?[]/.test(x)) cur.g = true;
      }
      return;
    }
    let k = 0;
    while (k < t.length) {
      const c = t[k];
      if (ifs.includes(c)) {
        let j = k, duro = false;
        while (j < t.length && ifs.includes(t[j]) && esBlanco(t[j])) j++;
        if (j < t.length && ifs.includes(t[j]) && !esBlanco(t[j])) { duro = true; j++; while (j < t.length && ifs.includes(t[j]) && esBlanco(t[j])) j++; }
        cerrar(duro);
        k = j;
        continue;
      }
      cur.s += c; cur.p += c === '\\' ? '\\\\' : c; if ('*?['.includes(c)) cur.g = true;
      k++;
    }
  };
  for (let k = 0; k < w.length; k++) {
    const p = w[k];
    if (p.t === 'lit') {
      let v = p.v;
      if (k === 0 && tilde && (v === '~' || v.startsWith('~/'))) { conComillas(sh.leer('HOME') ?? ''); v = v.slice(1); }
      else if (k === 0 && tilde && /^~[A-Za-z_]/.test(v)) { const m = /^~([A-Za-z_][A-Za-z0-9_]*)/.exec(v); if (m[1] === 'user') { conComillas('/home/user'); v = v.slice(m[0].length); } }
      if (comodines) sinComillas(v); else conComillas(v);
    } else if (p.t === 'sq' || p.t === 'esc') conComillas(p.v);
    else if (p.t === 'dq') {
      let algo = false, arroba = false;
      for (const x of p.partes) {
        if (x.t === 'lit') { conComillas(x.v); algo = true; continue; }
        const r = yield* valorExp(sh, x, true);
        if (r.lista) {   // "$@" y "${a[@]}": un campo por elemento
          arroba = true;
          r.lista.forEach((e, i) => { if (i > 0) cerrar(true); conComillas(e); });
          if (r.lista.length) algo = true;
          continue;
        }
        conComillas(r.v); algo = true;
      }
      if (!algo && !arroba) cur.q = true;
    } else {
      const r = yield* valorExp(sh, p, false);
      // $(…) o $v solo, IFS de siempre y sin comodines: los campos de una vez (for x in $(…))
      if (w.length === 1 && !r.lista && dividir && ifs === IFS_DEF && !/[*?[]/.test(r.v)) {
        const v = r.v.replace(/^[ \t\n]+|[ \t\n]+$/g, '');
        return v === '' ? [] : v.split(/[ \t\n]+/);
      }
      if (r.lista) { r.lista.forEach((e, i) => { if (i > 0) cerrar(true); dividido(e); }); continue; }
      dividido(r.v);
    }
  }
  if (cur.s !== '' || cur.q) campos.push(cur);
  if (!comodines || sh.opts.f) return campos.map((c) => c.s);
  const out = [];
  for (const c of campos) {
    if (!c.g) { out.push(c.s); continue; }
    const hits = comodin(sh.s, c.p);
    if (hits.length) out.push(...hits); else out.push(c.s);
  }
  return out;
}
// Una palabra → un texto (asignaciones, case, redirecciones, [[ ]]): sin dividir ni comodines
function* texto(sh, w) {
  const r = yield* expandir(sh, w, { dividir: false, comodines: false });
  return r.join(' ');
}
// Una palabra → patrón (lo que iba entre comillas, escapado)
function* patron(sh, w) {
  let p = '';
  for (const x of w) {
    if (x.t === 'lit') p += x.v;
    else if (x.t === 'sq' || x.t === 'esc') p += escGlob(x.v);
    else if (x.t === 'dq') { for (const y of x.partes) p += y.t === 'lit' ? escGlob(y.v) : escGlob((yield* valorExp(sh, y, true)).v); }
    else { const r = yield* valorExp(sh, x, false); p += r.lista ? r.lista.join(' ') : r.v; }
  }
  return p;
}

function comodin(s, pat) {
  // los comodines en cada trozo de la ruta
  const abs = pat.startsWith('/');
  const trozos = pat.split('/').filter((x, i) => x !== '' || i === 0);
  let rutas = [abs ? '' : null];
  const tieneComodin = (t) => /(^|[^\\])[*?[]/.test(t);
  const sinEsc = (t) => t.replace(/\\(.)/g, '$1');
  for (let i = abs ? 1 : 0; i < trozos.length; i++) {
    const t = trozos[i];
    const nuevas = [];
    for (const base of rutas) {
      const dir = base === null ? s.cwd : base === '' ? '/' : s.ruta(base);
      if (!tieneComodin(t)) {
        const r = base === null ? sinEsc(t) : base + '/' + sinEsc(t);
        if (s.fs.has(s.ruta(r)) || i < trozos.length - 1) nuevas.push(r);
        continue;
      }
      const re = patronRe(t);
      for (const h of s.hijos(dir)) {
        if (h.n[0] === '.' && t[0] !== '.') continue;
        if (!re.test(h.n)) continue;
        if (i < trozos.length - 1 && h.nd.t !== 'd') continue;
        nuevas.push(base === null ? h.n : base + '/' + h.n);
      }
    }
    rutas = nuevas;
    if (!rutas.length) return [];
  }
  return rutas.filter((r) => r !== null && s.fs.has(s.ruta(r))).sort();
}

// el valor de una expansión: {v} o {lista} (para $@ y ${a[@]})
function* valorExp(sh, x, enComillas) {
  if (x.t === 'proc') {   // <(…) y >(…): un fichero de paso en /tmp (bash usa /dev/fd/N); se borra al acabar la orden
    const ruta = `/tmp/.sust-${sh.nSust = (sh.nSust ?? 0) + 1}`;
    yield* volcar(sh, x.dir === '<' ? yield* capturar(sh, x.ast) : '', ruta, false);
    (sh.sustPaso ??= []).push({ ruta, ast: x.dir === '>' ? x.ast : null });   // después: lo de dentro no lo borra
    return { v: ruta };
  }
  if (x.t === 'cmd') {
    const r = yield* capturar(sh, x.ast);
    return { v: r.replace(/\n+$/, '') };
  }
  if (x.t === 'arit') {
    const t = yield* texto(sh, x.w);
    return { v: String(aritmetica(sh, t)) };
  }
  // parámetro
  let n = x.n;
  if (x.indir) {
    if (x.idx === '@' || x.idx === '*') {   // ${!a[@]}: los índices
      const v = sh.buscar(n);
      const ks = v?.arr ? claves(v) : v?.v !== undefined ? ['0'] : [];
      return enComillas && x.idx === '@' ? { lista: ks } : { v: ks.join(' ') };
    }
    const t = sh.leer(n);
    if (t === undefined || t === '') { if (/^[A-Za-z_]/.test(n)) return { v: '' }; }
    const m = /^([A-Za-z_][A-Za-z0-9_]*|\d+)(?:\[(.*)\])?$/.exec(t ?? '');
    if (!m) throw new Fatal(`${t ?? ''}: invalid indirect expansion`);
    n = m[1];
    if (m[2] !== undefined) x = { ...x, idx: m[2] === '@' || m[2] === '*' ? m[2] : [{ t: 'lit', v: m[2] }] };
  }
  const todos = x.idx === '@' || x.idx === '*' || n === '@' || n === '*';
  let lista = null, v;
  if (todos) {
    lista = sh.elementos(n);
    if (x.largo) return { v: String(lista.length) };
  } else {
    let idx = null;
    if (x.idx) {
      const t = yield* texto(sh, x.idx);
      const vv = sh.buscar(n);
      idx = vv?.asoc ? t : String(aritmetica(sh, t));
      if (!vv?.asoc && idx.startsWith('-') && vv?.arr) { const mx = Math.max(-1, ...[...vv.arr.keys()].map(Number)); idx = String(mx + 1 + Number(idx)); }
    }
    v = sh.leer(n, idx);
    if (x.largo) {
      if (v === undefined && sh.opts.u && !/^[@*#?]$/.test(n)) throw new Fatal(`${n}: unbound variable`);
      return { v: String([...(v ?? '')].length) };
    }
  }
  const vacio = lista ? lista.length === 0 : v === undefined || v === '';
  const puesto = lista ? lista.length > 0 : v !== undefined;
  const op = x.op;
  if (!op) {
    if (!lista && v === undefined && sh.opts.u && !/^[@*#?$!-]$/.test(n)) throw new Fatal(`${n}: unbound variable`);
    return unir(lista, v, x, n, enComillas, sh);
  }
  switch (op) {
    case '-': case ':-': if ((op === ':-' && vacio) || (op === '-' && !puesto)) return { v: yield* texto(sh, x.w) }; return unir(lista, v, x, n, enComillas, sh);
    case '+': case ':+': if ((op === ':+' && vacio) || (op === '+' && !puesto)) return { v: '' }; return { v: yield* texto(sh, x.w) };
    case '=': case ':=': {
      if ((op === ':=' && vacio) || (op === '=' && !puesto)) {
        const t = yield* texto(sh, x.w);
        if (/^\d+$|^[@*#?$!-]$/.test(n)) throw new Fatal(`$${n}: cannot assign in this way`);
        sh.poner(n, t);
        return { v: t };
      }
      return unir(lista, v, x, n, enComillas, sh);
    }
    case '?': case ':?': {
      if ((op === ':?' && vacio) || (op === '?' && !puesto)) {
        const t = yield* texto(sh, x.w);
        throw new Fatal(`${n}: ${t || (op === ':?' ? 'parameter null or not set' : 'parameter not set')}`, 1);
      }
      return unir(lista, v, x, n, enComillas, sh);
    }
  }
  const cada = function* (f) {
    if (lista) { const r = []; for (const e of lista) r.push(yield* f(e)); return enComillas && (x.idx === '@' || n === '@') ? { lista: r } : { v: r.join(n === '*' || x.idx === '*' ? (sh.ifs()[0] ?? '') : ' '), lista: enComillas ? undefined : r }; }
    return { v: yield* f(v ?? '') };
  };
  switch (op) {
    case '#': case '##': case '%': case '%%': {
      const pat = yield* patron(sh, x.w);
      const cod = op.length === 2;
      return yield* cada(function* (t) {
        if (op[0] === '#') {
          const re = patronRe(pat, { entero: false, codicioso: true });
          // el prefijo más corto o más largo que encaja
          const lens = [];
          for (let k = 0; k <= t.length; k++) if (patronRe(pat).test(t.slice(0, k))) { lens.push(k); if (!cod) break; }
          void re;
          return lens.length ? t.slice(lens[lens.length - 1]) : t;
        }
        const P = patronRe(pat);
        if (cod) { for (let k = 0; k <= t.length; k++) if (P.test(t.slice(k))) return t.slice(0, k); }
        else { for (let k = t.length; k >= 0; k--) if (P.test(t.slice(k))) return t.slice(0, k); }
        return t;
      });
    }
    case '/': case '//': case '/#': case '/%': {
      const pat = yield* patron(sh, x.pat);
      const rep = x.rep ? yield* texto(sh, x.rep) : '';
      const P = patronRe(pat);
      return yield* cada(function* (t) {
        if (pat === '') return t;
        if (op === '/#') { for (let k = t.length; k >= 0; k--) if (P.test(t.slice(0, k))) return rep + t.slice(k); return t; }
        if (op === '/%') { for (let k = 0; k <= t.length; k++) if (P.test(t.slice(k))) return t.slice(0, k) + rep; return t; }
        let out = '', i = 0, hecho = false;
        while (i <= t.length) {
          if (hecho && op === '/') { out += t.slice(i); break; }
          let j = -1;
          for (let k = t.length; k > i; k--) if (P.test(t.slice(i, k))) { j = k; break; }
          if (j < 0) { if (i < t.length) out += t[i]; i++; continue; }
          out += rep; i = j; hecho = true;
        }
        return out;
      });
    }
    case '^': case '^^': case ',': case ',,': {
      const pat = x.w.length ? yield* patron(sh, x.w) : '?';
      const P = patronRe(pat);
      const may = op[0] === '^';
      return yield* cada(function* (t) {
        let out = '';
        for (let k = 0; k < t.length; k++) {
          const c = t[k];
          if ((op.length === 2 || k === 0) && P.test(c)) out += may ? c.toUpperCase() : c.toLowerCase(); else out += c;
        }
        return out;
      });
    }
    case ':': {
      let d = Number(aritmetica(sh, yield* texto(sh, x.desde)));
      const lt = x.largoSub ? Number(aritmetica(sh, yield* texto(sh, x.largoSub))) : null;
      if (lista) {
        let arr = lista;
        if (n === '@' || n === '*') { arr = [sh.cero, ...lista]; }
        if (d < 0) d = Math.max(0, arr.length + d);
        let r = arr.slice(d, lt === null ? undefined : lt < 0 ? arr.length + lt : d + lt);
        return enComillas && (x.idx === '@' || n === '@') ? { lista: r } : { v: r.join(' '), lista: enComillas ? undefined : r };
      }
      const t = [...(v ?? '')];
      if (d < 0) d = Math.max(0, t.length + d);
      if (d > t.length) return { v: '' };
      let fin = lt === null ? t.length : lt < 0 ? t.length + lt : d + lt;
      if (lt !== null && lt < 0 && fin < d) throw new Fatal(`${lt}: substring expression < 0`);
      return { v: t.slice(d, fin).join('') };
    }
    case '@': {
      return yield* cada(function* (t) {
        if (x.arg === 'Q') return cita(t);
        if (x.arg === 'U') return t.toUpperCase();
        if (x.arg === 'L') return t.toLowerCase();
        if (x.arg === 'u') return t.charAt(0).toUpperCase() + t.slice(1);
        if (x.arg === 'E') { let o = ''; for (let k = 0; k < t.length; k++) { if (t[k] === '\\') { const [a, j] = escapeC(t, k + 1); o += a; k = j - 1; } else o += t[k]; } return o; }
        return t;
      });
    }
  }
  throw new Fatal(`\${${n}${op}}: bad substitution`);
}
function unir(lista, v, x, n, enComillas, sh) {
  if (!lista) return { v: v ?? '' };
  if (enComillas && (x.idx === '@' || n === '@')) return { lista };
  if (enComillas) return { v: lista.join(sh.ifs()[0] ?? '') };
  return { lista };
}

// ---------------------------------------------------------------- salidas
// Adónde va la salida 1 de lo que se ejecuta: la pantalla, un búfer (para $(…) y tuberías), nada, o la 2
const PANTALLA = { t: 'term' };
const NADA = { t: 'null' };
const ERRORES = { t: 'err' };
const bufer = () => ({ t: 'buf', trozos: [] });
const textoBufer = (b) => b.trozos.join('');

function escribir(sh, dest, t) {
  if (!t) return;
  if (dest.t === 'buf') dest.trozos.push(t);
  else if (dest.t === 'term') sh.s.salida(aBytes(t));
  else if (dest.t === 'err') sh.s.error(t);
}

// Al acabar una orden con <(…) o >(…): lo escrito en cada >(…) es la entrada de su lista; luego se borran
function* acabarSust(sh, ctx, desde = 0) {
  const ps = sh.sustPaso.splice(desde), st0 = sh.s.status;
  for (const { ruta, ast } of ps) {
    if (!ast) continue;
    const t = yield* leerFichero(sh, ruta);
    const foto = sh.foto(), st = sh.s.status;
    try { yield* lista(sh, ast, { ...ctx, entrada: { t, p: 0 }, sub: true }); } catch (e) {
      if (e instanceof Fatal) sh.s.error(`bash: ${e.msg}\n`);
      else if (!(e instanceof Salir || e instanceof Romper || e instanceof Seguir || e instanceof Volver)) { if (e instanceof Corte) sh.volver(foto); throw e; }
    }
    sh.volver(foto);
    sh.s.status = st;
  }
  yield { cmds: [{ argv: ['rm', '-f', ...ps.map((x) => x.ruta)], redir: [] }] };
  sh.s.status = st0;
}

// $( … ): su salida, como texto
function* capturar(sh, ast) {
  const b = bufer();
  const foto = sh.foto();
  const stOrig = sh.s.status;
  const com = { b };   // los trabajos de & de dentro escriben aquí: se acaban antes de devolver el texto
  const yo = entrarSub(sh);
  const pasoAntes = sh.sustPaso;   // los <(…) de la orden de fuera: los de dentro no los borran
  sh.sustPaso = [];
  try {
    yield* lista(sh, ast, { out: b, entrada: null, err: ERRORES, sub: true, com });
    if (sh.P) { const st = sh.s.status; yield* correrHasta(sh, Infinity, null, (x) => x.com === com); sh.s.status = st; }
  } catch (e) {
    if (e instanceof Salir) sh.s.status = e.st;
    else if (e instanceof Fatal) { sh.s.error(`bash: ${e.msg}\n`); sh.s.status = e.st; }
    else if (!(e instanceof Romper || e instanceof Seguir || e instanceof Volver)) { if (e instanceof Corte) { sh.volver(foto); salirSub(sh, yo); sh.sustPaso = pasoAntes; } throw e; }
  }
  const st = sh.s.status;
  sh.volver(foto);
  salirSub(sh, yo);
  sh.sustPaso = pasoAntes;
  sh.s.status = st;
  sh.ultimaSub = st;
  void stOrig;
  return textoBufer(b);
}

// ---------------------------------------------------------------- ejecución
// ctx: {out: destino de la salida, err: destino de los errores, entrada: {t, p} (texto de la entrada) o null}

export function* correr(sh, ast) {
  const inter = !!(sh.s.tty && !sh.s.captura);
  sh.pasos = 0;   // el tope de pasos es de cada línea
  if (inter && sh.P) yield* trabajosAlDia(sh, false);   // los trabajos de antes que ya tocaban
  yield* correrLinea(sh, ast);
  if (sh.P) yield* trabajosAlDia(sh, !inter);
}
// un trozo de una línea (lo que lo directo deja al intérprete): sin mirar los trabajos de &, que eso va al
// principio y al final de la línea
export function* correrTrozo(sh, ast) { yield* correrLinea(sh, ast); }
function* correrLinea(sh, ast) {
  sh.t0 = sh.t0 ?? reloj(sh.s);
  try {
    yield* lista(sh, ast, { out: PANTALLA, err: ERRORES, entrada: null });
  } catch (e) {
    if (e instanceof Salir) {
      sh.s.status = e.st;
      if (e.pedida && sh.s.tty && !sh.s.captura) sh.s.nota('\x1b[00;90mexit: sessions stay open here. To finish, close the tab\x1b[00m\n');
      return;
    }
    if (e instanceof Fatal) { sh.s.error(`bash: ${e.msg}\n`); sh.s.status = e.st; return; }
    if (e instanceof Volver) { sh.s.status = e.st; return; }
    if (e instanceof Romper || e instanceof Seguir) return;
    if (e instanceof Corte) {
      const ps = sh.sustPaso?.splice(0) ?? [];
      if (ps.length) yield { cmds: [{ argv: ['rm', '-f', ...ps.map((x) => x.ruta)], redir: [] }] };
      sh.s.status = 130;
      return;
    }
    throw e;
  }
}

function* lista(sh, l, ctx) {
  if (l.ps) sh.quierePS = true;
  for (const it of l.items) {
    if (it.fondo) { yield* enFondo(sh, it, ctx); continue; }   // un trabajo (procesos de la sesión, al final)
    yield* yo(sh, it.ao, ctx);
  }
}

// Lo que escribe time: lo que ha tardado (y lo que ha dormido) la orden. El tiempo de procesador de una sesión sola no
// se sabe (la GPU hace las de todas a la vez): va 0. Con TIMEFORMAT, como diga
function textoTime(sh, modo, s) {
  const largo = (x, d) => `${Math.floor(x / 60)}m${(x % 60).toFixed(d)}s`;
  if (modo === '-p') return `real ${s.toFixed(2)}\nuser 0.00\nsys 0.00\n`;
  const f = sh.buscar('TIMEFORMAT') ? sh.leer('TIMEFORMAT') : '\nreal\t%3lR\nuser\t%3lU\nsys\t%3lS';
  if (f === '') return '';
  return f.replace(/%(?:%|(\d)?(l)?([RUSP]))/g, (m, d, l, c) => {
    if (m === '%%') return '%';
    const x = c === 'R' ? s : 0, n = Math.min(3, +(d ?? 3));
    return c === 'P' ? '0.00' : l ? largo(x, n) : x.toFixed(n);
  }) + '\n';
}

function* yo(sh, partes, ctx) {
  for (let k = 0; k < partes.length; k++) {
    const { op, tub } = partes[k];
    if (op === '&&' && sh.s.status !== 0) continue;
    if (op === '||' && sh.s.status === 0) continue;
    const enCond = k < partes.length - 1 || ctx.cond;
    if (tub.time === undefined) yield* tuberia(sh, tub, { ...ctx, cond: enCond || tub.neg });
    else {
      const t0 = performance.now() + (sh.s.desfase ?? 0);
      yield* tuberia(sh, tub, { ...ctx, cond: enCond || tub.neg });
      const t = textoTime(sh, tub.time, Math.max(0, performance.now() + (sh.s.desfase ?? 0) - t0) / 1000);
      if (ctx.err.t === 'err') sh.s.nota(t); else escribir(sh, ctx.err, t);   // no es un error: sin el rojo
    }
    if (tub.neg) sh.s.status = sh.s.status === 0 ? 1 : 0;
    else if (sh.opts.e && sh.s.status !== 0 && !enCond) throw new Salir(sh.s.status);
  }
}

// for con un cuerpo de solo asignaciones, compilado (bucles.js): todas las vueltas aquí, y lo que queda, a
// la shell. false si no se puede igual (y no se ha tocado nada): entonces, vuelta a vuelta.
function paraCompilado(sh, c, vals) {
  const cc = compilarCuerpo(c);
  if (!cc || sh.opts.u || sh.opts.x || sh.plazos?.length || sh.pasos + vals.length > 5e6) return false;
  for (const n of [c.v, ...cc.asigna]) { const v = sh.buscar(n); if (v && (v.ro || v.ent || v.arr)) return false; }
  const est = new Map();
  const get = (n) => (est.has(n) ? est.get(n) : sh.leer(n));
  try { for (const w of vals) { est.set(c.v, w); for (const p of cc.pasos) est.set(p.n, p.f(get)); } }
  catch (e) { if (e === FUERA) return false; throw e; }
  sh.pasos += vals.length;
  for (const [n, v] of est) sh.poner(n, String(v));
  return true;
}

function contar(sh) {
  // en la terminal, sin tope: se corta con Ctrl+C, como en bash
  if (++sh.pasos > 5e6 && !(sh.s.tty && !sh.s.captura)) throw new Fatal('kilotty: too many steps (an endless loop?)', 1);
  if (sh.plazos?.length) mirarPlazo(sh);   // dentro de un timeout: ¿ya venció?
}

// Una tubería: si todo son órdenes de la GPU va entera en una ronda; si no, trozo a trozo
function* tuberia(sh, t, ctx) {
  if (t.cmds.length === 1) {
    yield* orden(sh, t.cmds[0], ctx);
    if (sh.quierePS) ponerPS(sh, [sh.s.status]);
    return;
  }
  // las palabras de cada orden simple, ya expandidas
  const pre = [];
  let todasFuera = true;
  const gpu = [];   // las de la GPU
  const n0 = sh.sustPaso?.length ?? 0;   // los <(…) de esta tubería: se borran al acabarla
  const antes = [], antesK = [];   // las palabras de las órdenes de antes (gzip -c t | gunzip: el tamaño de t decide)
  for (const c of t.cmds) {
    if (c.t !== 'simple') { todasFuera = false; pre.push(null); gpu.push(false); continue; }
    const e = yield* prepararSimple(sh, c);
    pre.push(e);
    antes.push(...entradasLit(e.redir));
    antesK[pre.length - 1] = [...antes];
    const g = e.argv.length && esExterna(sh, e.argv[0], e.argv, antes) && !e.asig.length && !errRara(e.argv[0], e.redir, c === t.cmds[t.cmds.length - 1]);
    antes.push(...e.argv.slice(1));
    gpu.push(g);
    if (!g) todasFuera = false;
  }
  if (todasFuera) {
    const cmds = [];
    for (const e of pre) cmds.push(yield* redirExternas(sh, e));
    const est = yield* lanzarTuberia(sh, cmds, ctx);
    if ((sh.sustPaso?.length ?? 0) > n0) yield* acabarSust(sh, ctx, n0);
    if (est) acabarTuberia(sh, est);
    return;
  }
  // trozo a trozo: cada orden en su subshell, la salida de una es la entrada de la siguiente. Las de la
  // GPU que van seguidas, juntas: una tubería de la GPU (lo de en medio no pasa por el texto del anfitrión)
  let entrada = ctx.entrada;
  const estados = [];
  for (let k = 0; k < t.cmds.length; k++) {
    let j = k;
    if (gpu[k]) while (j + 1 < t.cmds.length && gpu[j + 1]) j++;
    const ultimo = j === t.cmds.length - 1;
    const b = ultimo ? ctx.out : bufer();
    const foto = sh.foto();
    let est = null;
    // siguiente: el argv de la orden que lee esta salida ([] si no es simple), para las que no acaban (yes | head -3)
    const c = { ...ctx, out: b, entrada, cond: ctx.cond, siguiente: ultimo ? ctx.siguiente : pre[j + 1]?.argv ?? [] };
    try {
      if (j > k) {
        const cmds = [];
        for (let q = k; q <= j; q++) cmds.push(yield* redirExternas(sh, pre[q]));
        est = yield* lanzarTuberia(sh, cmds, c);
      } else if (pre[k]) yield* simpleListo(sh, t.cmds[k], pre[k], { ...c, antes: antesK[k] }); else yield* orden(sh, t.cmds[k], c);
    } catch (e) {
      if (e instanceof Salir) sh.s.status = e.st;
      else if (e instanceof Fatal) { escribir(sh, c.err, `bash: ${e.msg}\n`); sh.s.status = e.st; }
      else if (!(e instanceof Romper || e instanceof Seguir || e instanceof Volver)) { if (e instanceof Corte) sh.volver(foto); throw e; }
    }
    const st = sh.s.status;
    sh.volver(foto);
    sh.s.status = st;
    for (let q = k; q < j; q++) estados.push(est?.[q - k] ?? 0);   // las de un trozo de la GPU (si se piden: lanzarTuberia)
    k = j;
    estados.push(st);
    if (!ultimo) entrada = { t: textoBufer(b), p: 0 };
  }
  if ((sh.sustPaso?.length ?? 0) > n0) yield* acabarSust(sh, ctx, n0);
  acabarTuberia(sh, estados);
}
// el código de una tubería (con pipefail, el de la última orden que falló) y PIPESTATUS
function acabarTuberia(sh, estados) {
  if (sh.opts.pipefail) sh.s.status = [...estados].reverse().find((x) => x !== 0) ?? 0;
  ponerPS(sh, estados);
}
function ponerPS(sh, estados) {
  sh.poner('PIPESTATUS', '0');
  sh.ponerLista('PIPESTATUS', estados.map((x) => ({ v: String(x) })));
}

// Órdenes que son de la shell (cambian su estado o no necesitan la GPU)
export const INTERNAS = new Set([':', 'true', 'false', 'echo', 'printf', 'cd', 'pwd', 'export', 'unset', 'readonly', 'local', 'declare', 'typeset',
  'set', 'shift', 'return', 'break', 'continue', 'exit', 'test', '[', 'read', 'let', 'eval', 'source', '.', 'type', 'command', 'builtin',
  'alias', 'unalias', 'getopts', 'mapfile', 'readarray', 'wait', 'trap', 'umask', 'hash', 'shopt', 'times', 'bash', 'sh', 'exec',
  'basename', 'dirname', 'env', 'printenv', 'sleep', 'which', 'chmod', 'jobs', 'disown', 'enable', 'logout', 'pushd', 'popd', 'dirs', 'caller']);
// las internas que también saben ir en una tubería de la GPU (shell.js las tiene)
const EN_GPU_TAMBIEN = new Set(['echo', 'printf', 'true', 'false', 'pwd']);
// Lo que hace el anfitrión en vez de la GPU (shell.js lo decide: anfitrion(argv) → utiles.js)
let anfitrion = () => false;
export function ponerAnfitrion(f) { anfitrion = f; }
// los ficheros de las redirecciones < con nombre literal (anfitrion: gunzip < grande.gz va al anfitrión)
const entradasLit = (redir) => (redir ?? []).filter((r) => r.op === '<' && r.w?.length === 1 && r.w[0].t === 'lit').map((r) => r.w[0].v);
function esExterna(sh, n, argv, antes) {
  if (sh.funcs.has(n)) return false;
  if (argv && anfitrion(argv, sh.s, antes)) return false;
  if (EN_GPU_TAMBIEN.has(n)) return true;
  return !INTERNAS.has(n);
}

// ---------- vía rápida (2026-12-21)
// Una orden simple sin redirecciones ni asignaciones delante, de las internas que más salen en los
// bucles (echo, printf, read, :, true, false), con palabras sencillas: literales, '…', "…" con $v/${v}/
// ${#v}/$((…)) dentro, o un $v suelto. Va directa a interna(), sin prepararSimple/simpleListo/abrirRedir
// (con 2048 sesiones, un `while read` gastaba ~2,4 µs por orden en esas capas). Lo que no es sencillo
// (o depende de opciones de la shell) va por el camino de siempre, y antes de tocar nada: sin efectos dobles.
const RAPIDAS = new Set(['echo', 'printf', 'read', ':', 'true', 'false']);
const rapidaInfo = new WeakMap();
const RE_LIT_RARO = /[{}~*?[\\]/;
function parSencillo(x) {   // ¿se calcula sin el camino general? (arit: si su palabra también)
  if (x.t === 'arit') return palSencilla(x.w, true);
  if (x.t !== 'par' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(x.n)) return false;
  for (const k in x) if (k !== 't' && k !== 'n' && k !== 'largo') return false;
  return true;
}
function palSencilla(w, enArit = false) {
  for (const p of w) {
    if (p.t === 'lit') { if (!enArit && RE_LIT_RARO.test(p.v)) return false; }
    else if (p.t === 'sq' || p.t === 'esc') {}
    else if (p.t === 'dq') { for (const x of p.partes) if (x.t !== 'lit' && !parSencillo(x)) return false; }
    else if ((p.t === 'par' || p.t === 'arit') && (w.length === 1 || enArit)) { if (!parSencillo(p)) return false; }
    else return false;
  }
  return true;
}
function infoRapida(c) {
  let r = rapidaInfo.get(c);
  if (r !== undefined) return r;
  r = null;
  const w0 = c.pals[0];
  if (!c.redir.length && !c.asig.length && w0?.length === 1 && w0[0].t === 'lit' && RAPIDAS.has(w0[0].v)) {
    const resto = c.pals.slice(1);
    // un $v sin comillas puede no ser sencillo al correr (comodines en su valor): entonces no puede haber
    // también $((…)), que tiene efectos y se haría dos veces
    const sueltos = resto.some((w) => w.length === 1 && w[0].t === 'par');
    const arit = JSON.stringify(resto).includes('"arit"');
    if (resto.every((w) => palSencilla(w)) && !(sueltos && arit)) r = { n: w0[0].v, resto };
  } else if (!c.pals.length && c.asig.length && !c.redir.length && c.asig.every((a) => !a.lista && !a.idx && palSencilla(a.v.length === 1 && a.v[0].t === 'par' ? [{ t: 'dq', partes: a.v }] : a.v))) {
    r = { asig: c.asig };   // solo asignaciones (n=$((n + 1)), x=$y…): sin dividir ni comodines
  }
  rapidaInfo.set(c, r);
  return r;
}
function valorRapido(sh, x) {
  if (x.t === 'arit') return String(aritmetica(sh, textoRapido(sh, x.w)));
  const v = sh.leer(x.n);
  if (x.largo) return String([...(v ?? '')].length);
  return v ?? '';
}
function textoRapido(sh, w) {
  let s = '';
  for (const p of w) {
    if (p.t === 'lit' || p.t === 'sq' || p.t === 'esc') s += p.v;
    else if (p.t === 'dq') { for (const x of p.partes) s += x.t === 'lit' ? x.v : valorRapido(sh, x); }
    else s += valorRapido(sh, p);
  }
  return s;
}
// → el argv, o null si hay que ir por el camino de siempre (sin haber hecho nada todavía)
function argvRapido(sh, c) {
  const r = infoRapida(c);
  if (!r || sh.opts.x || sh.opts.u || sh.opts.f || sh.funcs.has(r.n) || (sh.alias.size && sh.alias.has(r.n))) return null;
  const argv = [r.n];
  let ifsDef = null;
  for (const w of r.resto) {
    if (w.length === 1 && w[0].t === 'par') {   // $v suelto: se divide por los blancos
      const v = valorRapido(sh, w[0]);
      if (ifsDef === null) ifsDef = sh.ifs() === IFS_DEF;
      if (!ifsDef || /[*?[\\]/.test(v)) return null;   // (solo puede pasar si no hay $((…)): nada hecho)
      let i = 0;
      const L = v.length;
      while (i < L) {
        while (i < L && (v[i] === ' ' || v[i] === '\t' || v[i] === '\n')) i++;
        if (i >= L) break;
        let j = i;
        while (j < L && v[j] !== ' ' && v[j] !== '\t' && v[j] !== '\n') j++;
        argv.push(v.slice(i, j));
        i = j;
      }
      continue;
    }
    if (w.length === 1 && w[0].t === 'lit') { if (w[0].v !== '') argv.push(w[0].v); continue; }
    const t = textoRapido(sh, w);
    // vacío sin comillas: ningún campo (con comillas, uno vacío)
    if (t !== '' || w.some((p) => p.t !== 'lit')) argv.push(t);
  }
  return argv;
}

function* orden(sh, c, ctx) {
  contar(sh);
  switch (c.t) {
    case 'simple': {
      const ri = infoRapida(c);
      if (ri?.asig && !sh.opts.x && !sh.opts.u) {
        sh.ultimaSub = null;
        for (const a of ri.asig) sh.poner(a.n, textoRapido(sh, a.v), { mas: a.mas });
        sh.s.status = 0;
        return;
      }
      const av = ri?.n ? argvRapido(sh, c) : null;
      if (av) {
        sh.ultimaSub = null;
        USOS.lista?.push([av[0], 'shell']);
        try { if (av[0] === 'echo') internaEcho(sh, av.slice(1), ctx); else if (av[0] === 'read') internaRead(sh, av.slice(1), ctx); else yield* interna(sh, av, ctx); }
        catch (x) { if (x instanceof Fatal) { sh.s.error(`bash: ${x.msg}\n`); sh.s.status = x.st; } else throw x; }
        return;
      }
      const n0 = sh.sustPaso?.length ?? 0;   // los <(…) de esta orden: los que se añadan desde aquí
      const e = yield* prepararSimple(sh, c);
      yield* simpleListo(sh, c, e, ctx);
      if ((sh.sustPaso?.length ?? 0) > n0) yield* acabarSust(sh, ctx, n0);
      return;
    }
    case 'funcion': sh.funcs.set(c.nombre, c.cuerpo); sh.s.status = 0; return;
  }
  // órdenes compuestas: sus redirecciones valen para todo lo de dentro
  const n0 = sh.sustPaso?.length ?? 0;   // «done < <(…)»: el fichero de paso, hasta que acabe la compuesta
  const r = yield* abrirRedir(sh, c.redir, ctx);
  if (!r) return;
  const c2 = r.ctx;
  try {
    switch (c.t) {
      case 'grupo': yield* lista(sh, c.cuerpo, c2); break;
      case 'sub': {
        const foto = sh.foto();
        const yo = entrarSub(sh);
        try { yield* lista(sh, c.cuerpo, { ...c2, sub: true }); }
        catch (e) {
          if (e instanceof Salir) sh.s.status = e.st;
          else if (e instanceof Fatal) { escribir(sh, c2.err, `bash: ${e.msg}\n`); sh.s.status = e.st; }
          else if (!(e instanceof Romper || e instanceof Seguir || e instanceof Volver)) { if (e instanceof Corte) { sh.volver(foto); salirSub(sh, yo); } throw e; }
        }
        const st = sh.s.status;
        sh.volver(foto);
        salirSub(sh, yo);
        sh.s.status = st;
        break;
      }
      case 'si': {
        let hecho = false;
        for (const rama of c.ramas) {
          yield* lista(sh, rama.cond, { ...c2, cond: true });
          if (sh.s.status === 0) { yield* lista(sh, rama.cuerpo, c2); hecho = true; break; }
        }
        if (!hecho) { if (c.otro) yield* lista(sh, c.otro, c2); else sh.s.status = 0; }
        break;
      }
      case 'mientras': {
        let st = 0;
        for (;;) {
          contar(sh); if ((++turno.vueltas & 15) === 0 && performance.now() > turno.hasta) yield CEDER;
          yield* lista(sh, c.cond, { ...c2, cond: true });
          if ((sh.s.status === 0) === c.hasta) break;
          try { yield* lista(sh, c.cuerpo, c2); st = sh.s.status; }
          catch (e) {
            if (e instanceof Romper) { st = 0; if (e.n > 1) { e.n--; throw e; } break; }
            if (e instanceof Seguir) { st = 0; if (e.n > 1) { e.n--; throw e; } continue; }
            throw e;
          }
        }
        sh.s.status = st;
        break;
      }
      case 'para': {
        let vals;
        if (c.lista) { vals = []; for (const w of c.lista) vals.push(...(yield* expandir(sh, w))); }
        else vals = sh.pos.slice();
        let st = 0;
        if (c.sel) { sh.s.status = 1; break; }   // select: sin terminal que pregunte, nada
        if (vals.length > 1 && paraCompilado(sh, c, vals)) { sh.s.status = 0; break; }   // solo asignaciones (bucles.js)
        for (const v of vals) {
          contar(sh); if ((++turno.vueltas & 15) === 0 && performance.now() > turno.hasta) yield CEDER;
          sh.poner(c.v, v);
          try { yield* lista(sh, c.cuerpo, c2); st = sh.s.status; }
          catch (e) {
            if (e instanceof Romper) { st = 0; if (e.n > 1) { e.n--; throw e; } break; }
            if (e instanceof Seguir) { st = 0; if (e.n > 1) { e.n--; throw e; } continue; }
            throw e;
          }
        }
        sh.s.status = st;
        break;
      }
      case 'paraC': {
        const ev = function* (w) { const t = yield* texto(sh, w); return t.trim() === '' ? 1n : aritmetica(sh, t); };
        yield* ev(c.ini);
        let st = 0;
        for (;;) {
          contar(sh); if ((++turno.vueltas & 15) === 0 && performance.now() > turno.hasta) yield CEDER;
          if (!(yield* ev(c.cond))) break;
          try { yield* lista(sh, c.cuerpo, c2); st = sh.s.status; }
          catch (e) {
            if (e instanceof Romper) { st = 0; if (e.n > 1) { e.n--; throw e; } break; }
            if (e instanceof Seguir) { st = 0; if (e.n > 1) { e.n--; throw e; } yield* ev(c.paso); continue; }
            throw e;
          }
          yield* ev(c.paso);
        }
        sh.s.status = st;
        break;
      }
      case 'caso': {
        const t = yield* texto(sh, c.pal);
        let i = 0, cae = false;
        sh.s.status = 0;
        for (; i < c.ramas.length; i++) {
          const rama = c.ramas[i];
          let ok = cae;
          if (!ok) for (const p of rama.pats) { if (patronRe(yield* patron(sh, p)).test(t)) { ok = true; break; } }
          if (!ok) continue;
          yield* lista(sh, rama.cuerpo, c2);
          if (rama.sigue === 'cae') { cae = true; continue; }
          cae = false;
          if (rama.sigue === 'prueba') continue;
          break;
        }
        break;
      }
      case 'arit': {
        const t = yield* texto(sh, c.e);
        try { sh.s.status = aritmetica(sh, t) !== 0n ? 0 : 1; }
        catch (e) { if (e instanceof Fatal) { sh.s.error(`bash: ((: ${e.msg}\n`); sh.s.status = 1; } else throw e; }
        break;
      }
      case 'cond': {
        sh.s.status = (yield* condicion(sh, c.e)) ? 0 : 1;
        break;
      }
    }
  } finally {
    yield* r.cerrar();
  }
  if ((sh.sustPaso?.length ?? 0) > n0) yield* acabarSust(sh, ctx, n0);
}

// ---------- redirecciones de las órdenes de la shell
// Las salidas a ficheros se juntan en un búfer y se escriben al final (una tubería con `yield`)
function* abrirRedir(sh, redir, ctx) {
  let c = { ...ctx };
  const ficheros = [];
  const cerrar = function* () {
    const st = sh.s.status;
    for (const f of ficheros) if (f.trozos.length || !f.mas || !sh.s.fs.has(f.fichero)) yield* volcar(sh, textoBufer(f), f.fichero, f.mas);
    sh.s.status = st;
  };
  const fallo = function* (t) { escribir(sh, c.err, `bash: ${t}\n`); sh.s.status = 1; yield* cerrar(); return null; };
  for (const r of redir ?? []) {
    if (r.op === '<<' || r.op === '<<<') {
      const t = r.op === '<<' ? yield* texto(sh, r.doc) : (yield* texto(sh, r.w)) + '\n';
      if ((r.fd ?? 0) === 0) c.entrada = { t, p: 0 };
      continue;
    }
    if (r.op === 'dup') {
      const dest = r.a === '1' ? c.out : r.a === '2' ? c.err : r.a === '-' ? NADA : null;
      if (!dest) continue;
      if (r.fd === 1) c.out = dest; else if (r.fd === 2) c.err = dest;
      continue;
    }
    if (r.op === '2>&1') { c.err = c.out; continue; }
    const nombre = yield* texto(sh, r.w);
    if (r.op === '<' || r.op === '<>') {
      const nd = sh.s.fs.get(sh.s.ruta(nombre));
      if (!nd) return yield* fallo(`${nombre}: No such file or directory`);
      if (nd.t === 'd') return yield* fallo(`${nombre}: Is a directory`);
      if ((r.fd ?? 0) === 0) c.entrada = { t: yield* leerFichero(sh, nombre), p: 0 };
      continue;
    }
    // > >> &> 2> …
    const fd = r.op === '&>' || r.op === '&>>' ? 'ambas' : r.fd ?? 1;
    const ruta = sh.s.ruta(nombre);
    let dest;
    if (ruta === '/dev/null') dest = NADA;
    else if (ruta === '/dev/stdout') dest = c.out;
    else if (ruta === '/dev/stderr') dest = c.err;
    else {
      const nd = sh.s.fs.get(ruta);
      if (nd?.t === 'd') return yield* fallo(`${nombre}: Is a directory`);
      if (sh.s.fs.get(sh.s.padre(ruta))?.t !== 'd') return yield* fallo(`${nombre}: No such file or directory`);
      if (prohibido(sh.s.fs, ruta)) return yield* fallo(`${nombre}: Permission denied`);
      dest = ficheros.find((f) => f.fichero === ruta);
      if (!dest) {
        dest = bufer();
        dest.fichero = ruta;
        dest.mas = r.op === '>>' || r.op === '&>>';
        ficheros.push(dest);
      }
    }
    if (fd === 'ambas') { c.out = dest; c.err = dest; } else if (fd === 1) c.out = dest; else if (fd === 2) c.err = dest;
  }
  return {
    ctx: c,
    cerrar,
  };
}
// escribe texto en un fichero (en la memoria de la GPU): una tubería de una orden interna
function* volcar(sh, t, ruta, mas) {
  yield { cmds: [{ argv: [], interno: { host: aBytes(t) }, redir: [{ op: mas ? '>>' : '>', dest: ruta }] }] };
}
// el contenido de un fichero, como texto (cat con la salida de vuelta)
function* leerFichero(sh, nombre) {
  const r = yield { cmds: [{ argv: ['cat', sh.s.ruta(nombre)], redir: [] }], capturar: true };
  return aTexto(r.out ?? new Uint8Array(0));
}

// ---------- órdenes simples
// las palabras de a=(…) → [{v} | {k, v}]
function* valoresLista(sh, lista) {
  const vals = [];
  for (const w of lista) {
    // [k]=v dentro de ( ): la k puede llevar variables y comillas
    const fin = w[0]?.t === 'lit' && w[0].v[0] === '[' ? w.findIndex((x) => x.t === 'lit' && x.v.includes(']=')) : -1;
    if (fin >= 0) {
      const lit = (v) => (v === '' ? [] : [{ t: 'lit', v }]), z = w[fin].v.indexOf(']=');
      const k = fin === 0 ? lit(w[0].v.slice(1, z)) : [...lit(w[0].v.slice(1)), ...w.slice(1, fin), ...lit(w[fin].v.slice(0, z))];
      vals.push({ k: yield* texto(sh, k), v: yield* texto(sh, [...lit(w[fin].v.slice(z + 2)), ...w.slice(fin + 1)]) });
      continue;
    }
    for (const v of yield* expandir(sh, w)) vals.push({ v });
  }
  return vals;
}
// a=(…) detrás de declare, local…: va en el argv con sus valores ya sacados (pasarlo a texto perdería las comillas)
class ListaDecl {
  constructor(n, mas, vals) { this.n = n; this.mas = mas; this.vals = vals; }
  toString() { return `${this.n}${this.mas ? '+' : ''}=(…)`; }
}
function* prepararSimple(sh, c) {
  sh.ultimaSub = null;
  const asig = [];
  for (const a of c.asig) {
    if (a.lista) asig.push({ n: a.n, lista: yield* valoresLista(sh, a.lista), mas: a.mas });
    else {
      asig.push({ n: a.n, idx: a.idx ? yield* texto(sh, a.idx) : null, v: yield* texto(sh, a.v), mas: a.mas });
    }
  }
  const argv = [];
  let pals = c.pals;
  // alias de la primera palabra
  if (pals.length && pals[0].length === 1 && pals[0][0].t === 'lit' && sh.alias.has(pals[0][0].v)) {
    const otra = analizarScript(sh.alias.get(pals[0][0].v));
    const s0 = otra.items[0]?.ao[0]?.tub.cmds[0];
    if (s0?.t === 'simple') pals = [...s0.pals, ...pals.slice(1)];
  }
  const declara = pals[0]?.length === 1 && pals[0][0].t === 'lit' && DECLARAN.has(pals[0][0].v);
  for (const w of pals) {
    const m = declara && w[0]?.t === 'lit' ? /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.exec(w[0].v) : null;
    if (w[0]?.t === 'decl') argv.push(new ListaDecl(w[0].n, w[0].mas, yield* valoresLista(sh, w[0].lista)));
    else if (m) {   // local x=$1: como x=$1, sin dividir ni comodines
      const v = w[0].v.slice(m[0].length);
      argv.push(m[0] + (yield* texto(sh, v === '' ? w.slice(1) : [{ t: 'lit', v }, ...w.slice(1)])));
    } else argv.push(...(yield* expandir(sh, w)));
  }
  sinCarpeta(sh, argv);
  return { asig, argv, redir: c.redir, subSt: sh.ultimaSub };
}
// /bin/ls y /usr/bin/ls son ls
const EN_BIN = /^\/(?:usr\/)?bin\/([^/]+)$/;
export const PROGRAMAS_SHELL = ['basename', 'dirname', 'env', 'printenv', 'sleep', 'which', 'echo', 'printf', 'true', 'false', 'pwd', 'test', '[', 'bash', 'sh'];
function sinCarpeta(sh, argv) {
  if (typeof argv[0] !== 'string' || argv[0][0] !== '/') return;
  const n = EN_BIN.exec(argv[0])?.[1];
  if (n && (sh.externas?.has(n) || PROGRAMAS_SHELL.includes(n))) argv[0] = n;
}

function* simpleListo(sh, c, e, ctx) {
  const { asig, argv } = e;
  sinCarpeta(sh, argv);
  if (sh.opts.x) sh.s.nota('+ ' + [...asig.map((a) => `${a.n}=${a.v ?? '(…)'}`), ...argv].join(' ') + '\n');
  const ponerAsig = (local = false) => {
    for (const a of asig) {
      if (a.lista) sh.ponerLista(a.n, a.lista, { mas: a.mas });
      else sh.poner(a.n, a.v, { idx: a.idx, mas: a.mas, local });
    }
  };
  if (!argv.length) {
    // solo asignaciones (y redirecciones): el estado es el de la última $(…)
    sh.ultimaSub = null;
    const stAntes = sh.s.status;
    void stAntes;
    if (e.redir.length) {
      const r = yield* abrirRedir(sh, e.redir, ctx);
      if (!r) return;
      yield* r.cerrar();
    }
    ponerAsig();   // un error (readonly…) deja la línea, como bash -c
    sh.s.status = e.subSt ?? 0;
    return;
  }
  const n = argv[0];
  // funciones
  if (sh.funcs.has(n)) {
    const r = yield* abrirRedir(sh, e.redir, ctx);
    if (!r) return;
    const foto = asig.length ? sh.foto() : null;
    if (asig.length) ponerAsig();
    const pos = sh.pos;
    sh.pos = argv.slice(1);
    sh.marcos.push(new Map());
    if (++sh.prof > 1000) { sh.prof--; sh.marcos.pop(); sh.pos = pos; throw new Fatal(`${n}: maximum function nesting level exceeded (1000)`); }
    try { yield* orden(sh, sh.funcs.get(n), r.ctx); }
    catch (x) { if (x instanceof Volver) sh.s.status = x.st; else throw x; }
    finally {
      sh.prof--;
      sh.marcos.pop();
      sh.pos = pos;
      if (foto) { const st = sh.s.status; const f2 = sh.foto(); for (const a of asig) { const v = foto.globales.get(a.n); if (v) f2.globales.set(a.n, v); else f2.globales.delete(a.n); } sh.volver({ ...f2, cwd: sh.s.cwd }); sh.s.status = st; }
      yield* r.cerrar();
    }
    return;
  }
  if (!esExterna(sh, n, argv, ctx.antes ?? entradasLit(e.redir)) || EN_GPU_TAMBIEN.has(n)) {
    // internas: aquí mismo
    USOS.lista?.push([n, 'shell']);
    const r = yield* abrirRedir(sh, e.redir, ctx);
    if (!r) return;
    let foto = null;
    if (asig.length) { foto = asig.map((a) => [a.n, sh.buscar(a.n) ? { ...sh.buscar(a.n) } : null]); ponerAsig(); }
    // X=5 orden: la orden ve X en su entorno (printenv X, bash -c 'echo $X'); se quita al acabar
    if (foto && !['export', 'readonly', 'declare', 'typeset', 'local'].includes(n)) for (const a of asig) { const v = sh.globales.get(a.n); if (v) v.exp = true; }
    try { yield* interna(sh, argv, r.ctx); }
    catch (x) {
      if (x instanceof Fatal) { escribir(sh, r.ctx.err, `bash: ${x.msg}\n`); sh.s.status = x.st; }
      else throw x;
    } finally {
      if (foto && !['export', 'readonly', 'declare', 'typeset', 'local'].includes(n)) for (const [k, v] of foto) { if (v) sh.globales.set(k, v); else sh.globales.delete(k); }
      yield* r.cerrar();
    }
    return;
  }
  // ./guion.sh: un fichero con permiso de ejecución
  if (n.includes('/')) {
    const nd = sh.s.fs.get(sh.s.ruta(n));
    if (nd?.t === 'f' && nd.x) {
      const r = yield* abrirRedir(sh, e.redir, ctx);
      if (!r) return;
      try { yield* subScript(sh, yield* leerFichero(sh, n), n, argv.slice(1), r.ctx); }
      finally { yield* r.cerrar(); }
      return;
    }
  }
  // de la GPU (o del anfitrión en shell.js)
  if (errRara(n, e.redir, true)) {
    const r = yield* abrirRedir(sh, e.redir, ctx);
    if (!r) return;
    try { yield* lanzarTuberia(sh, [{ argv, redir: [], doc: null, aErr: false }], r.ctx); } finally { yield* r.cerrar(); }
    return;
  }
  const cmd = yield* redirExternas(sh, e);
  yield* lanzarTuberia(sh, [cmd], ctx);
}

// las redirecciones de una orden de la GPU, expandidas, como las entiende shell.js
function* redirExternas(sh, e) {
  const redir = [];
  let doc = null, aErr = false;
  for (const r of e.redir) {
    if (r.op === '<<' || r.op === '<<<') { doc = r.op === '<<' ? yield* texto(sh, r.doc) : (yield* texto(sh, r.w)) + '\n'; continue; }
    if (r.op === 'dup') {
      if (r.fd === 2 && r.a === '1') redir.push({ op: '2>&1' });
      else if (r.fd === 1 && r.a === '2') aErr = true;
      else if (r.fd === 2 && r.a === '-') redir.push({ op: '2>', dest: '/dev/null' });
      continue;
    }
    if (r.op === '2>&1') { redir.push({ op: '2>&1' }); continue; }
    const dest = yield* texto(sh, r.w);
    const fd = r.fd;
    let op = r.op;
    if (op === '>|') op = '>';
    if (op === '<>') op = '<';
    if (fd === 2) op = op === '>>' ? '2>>' : op === '>' ? '2>' : op;
    else if (fd !== null && fd !== 1 && fd !== 0) continue;
    redir.push({ op, dest });
  }
  return { argv: e.argv, redir, doc, aErr, asig: e.asig };
}

// una tubería de órdenes de la GPU: se entrega a shell.js y vuelve el estado (y la salida si hace falta)
function* lanzarTuberia(sh, cmds, ctx) {
  const ult = cmds[cmds.length - 1];
  const capt = ctx.out.t === 'buf' || ctx.out.t === 'err' || ult.aErr;
  const nula = ctx.out.t === 'null' && !ult.redir.some((r) => r.op === '>' || r.op === '>>' || r.op === '&>');
  const pedido = { cmds: cmds.map((c) => ({ argv: c.argv, redir: c.redir })), capturar: capt && !nula };
  // lo de fuera, antes que las redirecciones de la orden (2>&1 mira adónde va la salida)
  if (nula) { const c = pedido.cmds[pedido.cmds.length - 1]; c.redir = [{ op: '>', dest: '/dev/null' }, ...c.redir]; }
  if (cmds.length > 1 && (sh.opts.pipefail || sh.quierePS)) pedido.estados = true;   // el código de cada una
  if (ctx.err.t === 'null') pedido.errNulo = true;
  else if (ctx.err.t !== 'err') pedido.recogerErr = true;
  if (cmds[0].doc !== null) pedido.entrada = aBytes(cmds[0].doc);
  else if (ctx.entrada) pedido.entrada = aBytes(ctx.entrada.t.slice(ctx.entrada.p));
  const r = yield pedido;
  if (r?.err) escribir(sh, ctx.err, r.err);
  if (pedido.capturar && r?.out) escribir(sh, ult.aErr ? ctx.err : ctx.out, aTexto(r.out));
  return r?.estados ?? null;
}

// ---------------------------------------------------------------- [ ] y [[ ]]
function tamanoDe(sh, nd) { return nd.t === 'f' ? (sh.s.m ? sh.s.m.len(nd.d) : 1) : 0; }
function pruebaFichero(sh, op, f) {
  const nd = f === '' ? null : sh.s.fs.get(sh.s.ruta(f));
  switch (op) {
    case '-e': case '-a': return !!nd;
    case '-f': return nd?.t === 'f';
    case '-d': return nd?.t === 'd';
    case '-s': return !!nd && (nd.t === 'd' || tamanoDe(sh, nd) > 0);
    case '-c': return nd?.t === 'c';
    // permisos, dueño, enlaces, fifos…: con los modos de ord-ficheros.js
    case '-r': case '-w': case '-x': case '-L': case '-h': case '-b': case '-p': case '-S': case '-g': case '-u': case '-k': case '-G': case '-O': case '-N':
      return pruebaNodo(sh.s, op, f);
    case '-t': return false;
  }
  return null;
}
const UNARIOS = new Set(['-e', '-a', '-f', '-d', '-s', '-r', '-w', '-x', '-c', '-L', '-h', '-b', '-p', '-S', '-g', '-u', '-k', '-G', '-O', '-N', '-t', '-n', '-z', '-v', '-o', '-R']);
const BINARIOS = new Set(['=', '==', '!=', '<', '>', '-eq', '-ne', '-lt', '-le', '-gt', '-ge', '-nt', '-ot', '-ef']);
function entero(sh, t, cond) {
  const s = t.trim();
  if (cond) return aritmetica(sh, s === '' ? '0' : s);
  if (!/^[-+]?\d+$/.test(s)) throw new Fatal(`${t}: integer expression expected`, 2);
  return BigInt(s);
}
function binario(sh, a, op, b, cond = false) {
  switch (op) {
    case '=': case '==': return a === b;
    case '!=': return a !== b;
    case '<': return a < b;
    case '>': return a > b;
    case '-eq': return entero(sh, a, cond) === entero(sh, b, cond);
    case '-ne': return entero(sh, a, cond) !== entero(sh, b, cond);
    case '-lt': return entero(sh, a, cond) < entero(sh, b, cond);
    case '-le': return entero(sh, a, cond) <= entero(sh, b, cond);
    case '-gt': return entero(sh, a, cond) > entero(sh, b, cond);
    case '-ge': return entero(sh, a, cond) >= entero(sh, b, cond);
    case '-nt': case '-ot': {
      const x = sh.s.fs.get(sh.s.ruta(a)), y = sh.s.fs.get(sh.s.ruta(b));
      if (op === '-nt') return !!x && (!y || (x.mtime ?? 0) > (y.mtime ?? 0));
      return !!y && (!x || (x.mtime ?? 0) < (y.mtime ?? 0));
    }
    case '-ef': return sh.s.ruta(a) === sh.s.ruta(b) && sh.s.fs.has(sh.s.ruta(a));
  }
  return false;
}
function unario(sh, op, a) {
  if (op === '-n') return a !== '';
  if (op === '-z') return a === '';
  if (op === '-v') { const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(.*)\])?$/.exec(a); return !!m && sh.leer(m[1], m[2] ?? null) !== undefined; }
  if (op === '-o') return !!sh.opts[{ errexit: 'e', nounset: 'u', xtrace: 'x', noglob: 'f', pipefail: 'pipefail' }[a]];
  if (op === '-R') return false;
  return pruebaFichero(sh, op, a);
}
// test / [ con las reglas de POSIX según el número de argumentos
function prueba(sh, args) {
  const n = args.length;
  if (n === 0) return false;
  if (n === 1) return args[0] !== '';
  if (n === 2) {
    if (args[0] === '!') return args[1] === '';
    if (UNARIOS.has(args[0])) return unario(sh, args[0], args[1]);
    throw new Fatal(`${args[0]}: unary operator expected`, 2);
  }
  if (n === 3) {
    if (BINARIOS.has(args[1])) return binario(sh, args[0], args[1], args[2]);
    if (args[1] === '-a') return args[0] !== '' && args[2] !== '';
    if (args[1] === '-o') return args[0] !== '' || args[2] !== '';
    if (args[0] === '!') return !prueba(sh, args.slice(1));
    if (args[0] === '(' && args[2] === ')') return args[1] !== '';
    throw new Fatal(`${args[1]}: binary operator expected`, 2);
  }
  if (n === 4) {
    if (args[0] === '!') return !prueba(sh, args.slice(1));
    if (args[0] === '(' && args[3] === ')') return prueba(sh, args.slice(1, 3));
  }
  // general: -o < -a < ! < primario
  let i = 0;
  const o = () => { let v = a(); while (args[i] === '-o') { i++; const w = a(); v = v || w; } return v; };
  const a = () => { let v = no(); while (args[i] === '-a') { i++; const w = no(); v = v && w; } return v; };
  const no = () => { if (args[i] === '!') { i++; return !no(); } return prim(); };
  const prim = () => {
    if (args[i] === '(') { i++; const v = o(); if (args[i] !== ')') throw new Fatal("`)' expected", 2); i++; return v; }
    if (UNARIOS.has(args[i]) && i + 1 < n) { const op = args[i]; i += 2; return unario(sh, op, args[i - 1]); }
    if (i + 2 < n + 1 && BINARIOS.has(args[i + 1])) { const v = binario(sh, args[i], args[i + 1], args[i + 2]); i += 3; return v; }
    const v = args[i] !== '' && args[i] !== undefined; i++; return v;
  };
  const v = o();
  if (i < n) throw new Fatal('too many arguments', 2);
  return v;
}
// [[ … ]]
function* condicion(sh, toks) {
  let i = 0;
  const err = () => new Fatal('conditional binary operator expected', 2);
  function* o() { let v = yield* a(); while (toks[i] === '||') { i++; const w = yield* a(); v = v || w; } return v; }
  function* a() { let v = yield* no(); while (toks[i] === '&&') { i++; if (!v) { yield* saltar(); continue; } v = yield* no(); } return v; }
  function* saltar() { const antes = i; yield* no(); void antes; }
  function* no() { if (toks[i] === '!') { i++; return !(yield* no()); } return yield* prim(); }
  function* prim() {
    const t = toks[i];
    if (t === '(') { i++; const v = yield* o(); if (toks[i] !== ')') throw err(); i++; return v; }
    if (t?.w && t.lit && UNARIOS.has(t.lit) && toks[i + 1]?.w && !(toks[i + 2]?.op || toks[i + 2] === '<' || toks[i + 2] === '>')) {
      i += 2;
      return unario(sh, t.lit, yield* texto(sh, toks[i - 1].w));
    }
    if (!t?.w) throw err();
    const sig = toks[i + 1];
    if (sig?.op || sig === '<' || sig === '>') {
      const op = sig.op ?? sig;
      const izq = yield* texto(sh, t.w);
      const d = toks[i + 2];
      if (!d?.w) throw err();
      i += 3;
      if (op === '==' || op === '=' || op === '!=') {
        const p = yield* patron(sh, d.w);
        const ok = patronRe(p).test(izq);
        return op === '!=' ? !ok : ok;
      }
      if (op === '=~') {
        let src = '';
        for (const x of d.w) {
          if (x.t === 'lit') src += x.v;
          else if (x.t === 'sq' || x.t === 'esc') src += x.v.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
          else if (x.t === 'dq') { const v = yield* texto(sh, [x]); src += v.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); }
          else src += (yield* valorExp(sh, x, false)).v;
        }
        let re;
        try { re = ereRe(src); } catch { return false; }
        const m = re.exec(izq);
        sh.ponerLista('BASH_REMATCH', m ? [...m].map((v) => ({ v: v ?? '' })) : []);
        return !!m;
      }
      const der = yield* texto(sh, d.w);
      return binario(sh, izq, op, der, true);
    }
    i++;
    return (yield* texto(sh, t.w)) !== '';
  }
  const v = yield* o();
  if (i < toks.length) throw err();
  return v;
}

// ---------------------------------------------------------------- las órdenes internas
// echo: fuera de interna() para que la vía rápida la llame directa (interna es enorme y V8 no la optimiza)
function internaEcho(sh, args, ctx) {
  const out = (t) => escribir(sh, ctx.out, t);
  const st = (x) => { sh.s.status = x; };
  void out;
      let nl = true, esc = false, k = 0;
      for (; k < args.length && /^-[neE]+$/.test(args[k]); k++) for (const c of args[k].slice(1)) { if (c === 'n') nl = false; else if (c === 'e') esc = true; else esc = false; }
      let t = args.slice(k).join(' ');
      if (esc) {
        let o = '', corte = false;
        for (let i = 0; i < t.length; i++) {
          if (t[i] === '\\' && i + 1 < t.length) {
            if (t[i + 1] === 'c') { corte = true; break; }
            if (t[i + 1] === '0') { const m = /^0[0-7]{0,3}/.exec(t.slice(i + 1)); o += byteCar(parseInt(m[0], 8) & 255); i += m[0].length; continue; }
            const [x, j] = escapeC(t, i + 1); o += x; i = j - 1; continue;
          }
          o += t[i];
        }
        t = normal(o);
        if (corte) nl = false;
      }
      out(t + (nl ? '\n' : ''));
      return st(0);
    
}

// read: fuera de interna() para que la vía rápida la llame directa (interna es enorme y V8 no la optimiza)
function internaRead(sh, args, ctx) {
  const out = (t) => escribir(sh, ctx.out, t);
  const st = (x) => { sh.s.status = x; };
  void out;
      let crudo = false, delim = '\n', cuantos = null, arr = null, k = 0, pr = null;
      for (; k < args.length && args[k][0] === '-' && args[k] !== '-'; k++) {
        const x = args[k];
        for (let j = 1; j < x.length; j++) {
          const c = x[j];
          if (c === 'r') crudo = true;
          else if (c === 's' || c === 'e') {}
          else if ('dnNapt'.includes(c)) {
            let v = x.slice(j + 1); if (!v) v = args[++k] ?? '';
            if (c === 'd') delim = v === '' ? '\0' : v[0];
            if (c === 'n' || c === 'N') cuantos = Number(v);
            if (c === 'a') arr = v;
            if (c === 'p') pr = v;
            break;
          } else if (c === 'u') { k++; break; }
        }
      }
      void pr;
      const nombres = args.slice(k);
      const e = ctx.entrada;
      if (!e || e.p >= e.t.length) { if (arr) sh.ponerLista(arr, []); else for (const v of nombres.length ? nombres : ['REPLY']) sh.poner(v, ''); return st(1); }
      let linea = '', fin = false;
      if (cuantos === null) {   // lo normal: hasta el delimitador de una vez (si no hay \ que tratar)
        let j = e.t.indexOf(delim, e.p);
        const hay = j >= 0;
        if (!hay) j = e.t.length;
        // la próxima \ (guardada en la entrada: así no se busca de nuevo en cada línea)
        if (!crudo && (e.bs === undefined || (e.bs !== -1 && e.bs < e.p))) e.bs = e.t.indexOf('\\', e.p);
        if (crudo || e.bs === -1 || e.bs >= j) { linea = e.t.slice(e.p, j); e.p = hay ? j + 1 : j; fin = hay; }
      }
      if (!fin) while (e.p < e.t.length) {
        const c = e.t[e.p++];
        if (!crudo && c === '\\') { const d = e.t[e.p++]; if (d === '\n' || d === undefined) continue; linea += '\\' + d; continue; }
        if (c === delim && cuantos === null) { fin = true; break; }
        linea += c;
        if (cuantos !== null && linea.length >= cuantos) { fin = true; break; }
      }
      const ifs = sh.ifs();
      const blanco = (c) => ifs.includes(c) && ' \t\n'.includes(c);
      // divide; el último nombre se lleva el resto
      const vars = arr ? null : nombres.length ? nombres : null;
      const quitarEsc = (t) => (crudo ? t : t.replace(/\\(.)/g, '$1'));
      if (!vars && !arr) { sh.poner('REPLY', quitarEsc(linea)); return st(fin ? 0 : 1); }
      if (vars && ifs === IFS_DEF && (crudo || !linea.includes('\\'))) {   // lo normal, sin ir carácter a carácter
        const L = linea, n = L.length;
        const bl = (c) => c === 32 || c === 9 || c === 10;
        let i = 0;
        while (i < n && bl(L.charCodeAt(i))) i++;
        for (let j = 0; j < vars.length; j++) {
          if (j === vars.length - 1) { let k = n; while (k > i && bl(L.charCodeAt(k - 1))) k--; sh.poner(vars[j], i < k ? L.slice(i, k) : ''); break; }
          let k = i;
          while (k < n && !bl(L.charCodeAt(k))) k++;
          sh.poner(vars[j], L.slice(i, k));
          i = k;
          while (i < n && bl(L.charCodeAt(i))) i++;
        }
        return st(fin ? 0 : 1);
      }
      const trozos = [];
      let i = 0;
      const L = linea;
      while (i < L.length && blanco(L[i])) i++;
      const maxT = arr ? Infinity : vars.length;
      while (i < L.length) {
        if (trozos.length === maxT - 1) {
          let r = L.slice(i);
          // quita los separadores blancos del final
          let j = r.length;
          while (j > 0 && blanco(r[j - 1]) && !(r[j - 2] === '\\' && !crudo)) j--;
          r = r.slice(0, j);
          trozos.push(r);
          i = L.length;
          break;
        }
        let t = '';
        while (i < L.length && !ifs.includes(L[i])) { if (!crudo && L[i] === '\\' && i + 1 < L.length) { t += L[i] + L[i + 1]; i += 2; continue; } t += L[i++]; }
        trozos.push(t);
        while (i < L.length && blanco(L[i])) i++;
        if (i < L.length && ifs.includes(L[i]) && !blanco(L[i])) { i++; while (i < L.length && blanco(L[i])) i++; }
      }
      if (arr) sh.ponerLista(arr, trozos.map((v) => ({ v: quitarEsc(v) })));
      else vars.forEach((v, j) => sh.poner(v, quitarEsc(trozos[j] ?? '')));
      return st(fin ? 0 : 1);
    
}

function* interna(sh, argv, ctx) {
  const n = argv[0], args = argv.slice(1);
  const out = (t) => escribir(sh, ctx.out, t);
  const err = (t) => escribir(sh, ctx.err, t);
  const st = (x) => { sh.s.status = x; };
  switch (n) {
    case ':': case 'true': return st(0);
    case 'false': return st(1);
    case 'echo': return internaEcho(sh, args, ctx);
    case 'printf': {
      let a = args;
      let v = null;
      if (a[0] === '-v') { v = a[1]; a = a.slice(2); }
      if (a[0] === '--') a = a.slice(1);
      if (!a.length) { err('bash: printf: usage: printf [-v var] format [arguments]\n'); return st(2); }
      const r = printfShell(a[0], a.slice(1));
      if (r.err) err(r.err.replace(/^printf/gm, 'bash: printf'));
      if (v) sh.poner(v, r.out); else out(r.out);
      return st(r.status);
    }
    case 'cd': {
      let a = args.filter((x) => x !== '-L' && x !== '-P');
      if (a.length > 1) { err('bash: cd: too many arguments\n'); return st(1); }
      let p = a[0];
      let mostrar = false;
      if (p === undefined) p = sh.leer('HOME') ?? '/';
      if (p === '-') { p = sh.leer('OLDPWD'); if (p === undefined) { err('bash: cd: OLDPWD not set\n'); return st(1); } mostrar = true; }
      const r = sh.s.ruta(p), nd = sh.s.fs.get(r);
      if (!nd) { err(`bash: cd: ${p}: No such file or directory\n`); return st(1); }
      if (nd.t !== 'd') { err(`bash: cd: ${p}: Not a directory\n`); return st(1); }
      sh.poner('OLDPWD', sh.s.cwd);
      sh.s.cwd = r;
      if (sh.buscar('PWD')) delete sh.buscar('PWD').puesto;
      if (mostrar) out(r + '\n');
      return st(0);
    }
    case 'pwd': out(sh.s.cwd + '\n'); return st(0);
    case 'export': case 'readonly': case 'declare': case 'typeset': case 'local': {
      const fl = new Set();
      let quita = new Set();
      const resto = [];
      for (const x of args) {
        if (/^[-+][a-zA-Z]+$/.test(x) && !resto.length) { for (const c of x.slice(1)) (x[0] === '-' ? fl : quita).add(c); continue; }
        resto.push(x);
      }
      if (n === 'export') fl.add('x');
      if (n === 'readonly') fl.add('r');
      const local = n === 'local' || ((n === 'declare' || n === 'typeset') && sh.marcos.length && !fl.has('g'));
      if (n === 'local' && !sh.marcos.length) { err('bash: local: can only be used in a function\n'); return st(1); }
      if (!resto.length) {
        if (fl.has('f') || fl.has('F')) { for (const k of [...sh.funcs.keys()].sort()) out(fl.has('F') ? `declare -f ${k}\n` : `${k} () \n{ … }\n`); return st(0); }
        const lista = [];
        for (const [k, v] of sh.globales) {
          if (fl.has('x') && !v.exp) continue;
          if (fl.has('r') && !v.ro) continue;
          if (v.v === undefined && !v.arr) continue;
          lista.push([k, v]);
        }
        lista.sort((a, b) => (a[0] < b[0] ? -1 : 1));
        for (const [k, v] of lista) {
          const f = (v.arr ? (v.asoc ? 'A' : 'a') : '') + (v.ent ? 'i' : '') + (v.ro ? 'r' : '') + (v.exp ? 'x' : '');
          const val = v.arr ? '(' + claves(v).map((i) => `[${i}]="${v.arr.get(i)}"`).join(' ') + ')' : `"${(v.v ?? '').replace(/["\\$`]/g, '\\$&')}"`;
          out(`declare -${f || '-'} ${k}=${val}\n`);
        }
        return st(0);
      }
      let est = 0;
      for (const x of resto) {
        const m = x instanceof ListaDecl ? [x, x.n, undefined, x.mas ? '+=' : '=', '']
          : /^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?(\+?=)?([\s\S]*)$/.exec(x);
        if (!m) { err(`bash: ${n}: \`${x}': not a valid identifier\n`); est = 1; continue; }
        const [, nom, idx, igual, val] = m;
        if (fl.has('f')) { if (!sh.funcs.has(nom)) est = 1; continue; }
        if (n === 'local' || local) {
          const marco = sh.marcos[sh.marcos.length - 1];
          if (!marco.has(nom)) {
            const viejo = sh.buscar(nom);
            marco.set(nom, igual || !viejo ? {} : { ...viejo, arr: viejo.arr ? new Map(viejo.arr) : undefined, v: undefined, arrX: 0 });
            if (!igual) marco.set(nom, {});
          }
        }
        const v0 = (local ? sh.marcos[sh.marcos.length - 1] : null)?.get(nom) ?? sh.buscar(nom) ?? (() => { const o = {}; sh.globales.set(nom, o); return o; })();
        if (fl.has('a') && !v0.arr) { v0.arr = new Map(); if (v0.v !== undefined) v0.arr.set('0', v0.v); delete v0.v; }
        if (fl.has('A') && !v0.arr) { v0.arr = new Map(); v0.asoc = true; delete v0.v; }
        if (fl.has('A')) v0.asoc = true;
        if (fl.has('i')) v0.ent = true;
        if (quita.has('i')) v0.ent = false;
        if (igual) {
          if (x instanceof ListaDecl || val.startsWith('(') && val.endsWith(')') && !idx) {
            const vals = x.vals ?? (yield* valoresLista(sh, analizarScript('x=' + val).items[0].ao[0].tub.cmds[0].asig[0].lista));
            if (v0.ro) { err(`bash: ${nom}: readonly variable\n`); est = 1; continue; }
            sh.ponerLista(nom, vals, { mas: igual === '+=', local, asoc: v0.asoc });
          } else {
            try { sh.poner(nom, val, { idx: idx ?? null, mas: igual === '+=', local }); }
            catch (e) { if (e instanceof Fatal) { err(`bash: ${e.msg}\n`); est = 1; continue; } throw e; }
          }
        }
        if (fl.has('x')) v0.exp = true;
        if (quita.has('x')) v0.exp = false;
        if (fl.has('r')) v0.ro = true;
      }
      return st(est);
    }
    case 'unset': {
      let f = false, k = 0;
      for (; k < args.length && /^-[fvn]+$/.test(args[k]); k++) if (args[k].includes('f')) f = true;
      for (const x of args.slice(k)) {
        if (f) { sh.funcs.delete(x); continue; }
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\[(.*)\]$/.exec(x);
        if (m) { const v = sh.buscar(m[1]); if (v?.arr) v.arr.delete(v.asoc ? m[2] : String(aritmetica(sh, m[2]))); continue; }
        if (!NOMBRE.test(x)) { err(`bash: unset: \`${x}': not a valid identifier\n`); sh.s.status = 1; continue; }
        if (sh.buscar(x)) sh.quitar(x); else if (sh.funcs.has(x) && !sh.buscar(x)) sh.funcs.delete(x);
      }
      return st(sh.s.status === 1 ? 1 : 0);
    }
    case 'set': {
      if (!args.length) { for (const [k, v] of sh.entorno().concat([...sh.globales].filter(([, v]) => !v.exp && v.v !== undefined).map(([k, v]) => [k, v.v])).sort((a, b) => (a[0] < b[0] ? -1 : 1))) out(`${k}=${cita(v)}\n`); return st(0); }
      let k = 0;
      for (; k < args.length; k++) {
        const x = args[k];
        if (x === '--') { k++; sh.pos = args.slice(k); return st(0); }
        if (x === '-o' || x === '+o') {
          const o = args[++k];
          const mapa = { errexit: 'e', nounset: 'u', xtrace: 'x', noglob: 'f', pipefail: 'pipefail' };
          if (o === undefined) { for (const [nom, l] of Object.entries(mapa)) out(`${nom.padEnd(15)}\t${sh.opts[l] ? 'on' : 'off'}\n`); continue; }
          if (mapa[o]) sh.opts[mapa[o]] = x === '-o';
          continue;
        }
        if (/^[-+][a-zA-Z]+$/.test(x)) { for (const c of x.slice(1)) if (c in sh.opts) sh.opts[c] = x[0] === '-'; continue; }
        break;
      }
      if (k < args.length || args[args.length - 1] === '-') sh.pos = args.slice(k);
      return st(0);
    }
    case 'shift': {
      const c = args.length ? Number(args[0]) : 1;
      if (!(c >= 0)) { err(`bash: shift: ${args[0]}: numeric argument required\n`); return st(1); }
      if (c > sh.pos.length) return st(1);
      sh.pos = sh.pos.slice(c);
      return st(0);
    }
    case 'return': {
      const c = args.length ? Number(args[0]) & 255 : sh.s.status;
      if (!sh.marcos.length && !sh.enFuente) { err('bash: return: can only `return\' from a function or sourced script\n'); return st(1); }
      throw new Volver(c);
    }
    case 'break': case 'continue': {
      const c = args.length ? Number(args[0]) : 1;
      if (!(c >= 1)) { err(`bash: ${n}: ${args[0]}: loop count out of range\n`); return st(1); }
      sh.s.status = 0;
      throw n === 'break' ? new Romper(c) : new Seguir(c);
    }
    case 'exit': case 'logout': {
      let c = sh.s.status;
      if (args.length) { if (!/^[-+]?\d+$/.test(args[0])) { err(`bash: exit: ${args[0]}: numeric argument required\n`); c = 2; } else c = Number(args[0]) & 255; }
      const e = new Salir(c);
      e.pedida = true;   // con exit, no por set -e ni por una señal
      throw e;
    }
    case 'test': case '[': {
      let a = args;
      if (n === '[') { if (a[a.length - 1] !== ']') { err("bash: [: missing `]'\n"); return st(2); } a = a.slice(0, -1); }
      try { return st(prueba(sh, a) ? 0 : 1); }
      catch (e) { if (e instanceof Fatal) { err(`bash: ${n}: ${e.msg}\n`); return st(2); } throw e; }
    }
    case 'read': return internaRead(sh, args, ctx);
    case 'mapfile': case 'readarray': {
      let k = 0, quitarNl = false, delim = '\n';
      for (; k < args.length && args[k][0] === '-'; k++) { if (args[k] === '-t') quitarNl = true; else if (args[k] === '-d') delim = args[++k] || '\0'; else if ('nOsuC'.includes(args[k][1])) k++; }
      const nom = args[k] ?? 'MAPFILE';
      const e = ctx.entrada;
      const t = e ? e.t.slice(e.p) : '';
      if (e) e.p = e.t.length;
      const ls = [];
      let i = 0;
      while (i < t.length) { let j = t.indexOf(delim, i); if (j < 0) j = t.length - 1; ls.push(quitarNl ? t.slice(i, j + (t[j] === delim ? 0 : 1)) : t.slice(i, j + 1)); i = j + 1; }
      sh.ponerLista(nom, ls.map((v) => ({ v })));
      return st(0);
    }
    case 'let': {
      if (!args.length) { err('bash: let: expression expected\n'); return st(1); }
      let v = 0n;
      try { for (const a of args) v = aritmetica(sh, a); } catch (e) { if (e instanceof Fatal) { err(`bash: let: ${e.msg}\n`); return st(1); } throw e; }
      return st(v !== 0n ? 0 : 1);
    }
    case 'eval': {
      const src = args.join(' ');
      if (!src.trim()) return st(0);
      let ast;
      try { ast = analizarScript(src); } catch (e) { err(`bash: eval: ${e.message === 'incompleto' ? 'syntax error: unexpected end of file' : e.message}\n`); return st(2); }
      sh.s.status = 0;
      yield* lista(sh, ast, ctx);
      return;
    }
    case 'source': case '.': {
      if (!args.length) { err(`bash: ${n}: filename argument required\n`); return st(2); }
      const nd = sh.s.fs.get(sh.s.ruta(args[0]));
      if (!nd || nd.t !== 'f') { err(`bash: ${args[0]}: No such file or directory\n`); return st(1); }
      const src = yield* leerFichero(sh, args[0]);
      let ast;
      try { ast = analizarScript(src); } catch (e) { err(`bash: ${args[0]}: ${e.message === 'incompleto' ? 'syntax error: unexpected end of file' : e.message}\n`); return st(2); }
      const pos = sh.pos;
      if (args.length > 1) sh.pos = args.slice(1);
      const antes = sh.enFuente;
      sh.enFuente = true;
      sh.s.status = 0;
      try { yield* lista(sh, ast, ctx); }
      catch (e) { if (e instanceof Volver) sh.s.status = e.st; else throw e; }
      finally { sh.enFuente = antes; if (args.length > 1) sh.pos = pos; }
      return;
    }
    case 'bash': case 'sh': {
      // bash -c '…' [args], bash fichero [args]
      if (args[0] === '--version') { out('GNU bash, version 5.2.21(1)-release (x86_64-pc-linux-gnu)\n'); return st(0); }
      if (args[0] === '--help') { out(`Usage: ${n} [-ex] [-c COMMAND | FILE] [ARG]...\n`); return st(0); }
      let k = 0, src = null, nombre = n;
      const opts = {};
      for (; k < args.length && args[k][0] === '-' && args[k] !== '-'; k++) {
        if (args[k] === '-c') { src = args[++k]; k++; break; }
        for (const c of args[k].slice(1)) opts[c] = true;
      }
      let pos = [];
      if (src === null) {
        if (k >= args.length) {
          if (ctx.entrada) { src = ctx.entrada.t.slice(ctx.entrada.p); ctx.entrada.p = ctx.entrada.t.length; }
          else return st(0);
        } else {
          nombre = args[k];
          const nd = sh.s.fs.get(sh.s.ruta(nombre));
          if (!nd || nd.t !== 'f') { err(`${n}: ${nombre}: No such file or directory\n`); return st(127); }
          src = yield* leerFichero(sh, nombre);
          pos = args.slice(k + 1);
        }
      } else { if (k < args.length) { nombre = args[k]; pos = args.slice(k + 1); } }
      yield* subScript(sh, src, nombre, pos, ctx, opts);
      return;
    }
    case 'exec': {
      if (!args.length) return st(0);
      yield* simpleListo(sh, { asig: [], pals: [] }, { asig: [], argv: args, redir: [] }, ctx);
      throw new Salir(sh.s.status);
    }
    case 'type': case 'command': case 'which': {
      if (n === 'which' && args.length === 1) { const a = ayudaDe(n, args[0]); if (a !== null) { out(a); return st(0); } }
      let k = 0, v = n === 'type' ? false : false, V = n === 'type';
      if (n === 'command') {
        for (; k < args.length && args[k][0] === '-'; k++) { if (args[k].includes('v')) v = true; if (args[k].includes('V')) V = true; }
        if (!v && !V) {
          if (k >= args.length) return st(0);
          // command orden: sin funciones
          const a2 = args.slice(k);
          if (INTERNAS.has(a2[0]) && !EN_GPU_TAMBIEN.has(a2[0])) return yield* interna(sh, a2, ctx);
          const cmd = { argv: a2, redir: [], doc: null, aErr: false };
          yield* lanzarTuberia(sh, [cmd], ctx);
          return;
        }
      } else for (; k < args.length && args[k][0] === '-'; k++) { if (args[k].includes('t')) V = 't'; }
      let est = 0;
      for (const x of args.slice(k)) {
        const ext = sh.externas?.has(x);
        if (n === 'which') { if (ext || PROGRAMAS_SHELL.includes(x)) out(`/usr/bin/${x}\n`); else est = 1; continue; }
        if (sh.alias.has(x)) { out(V === 't' ? 'alias\n' : V ? `${x} is aliased to \`${sh.alias.get(x)}'\n` : `alias ${x}='${sh.alias.get(x)}'\n`); continue; }
        if (RESERVADAS.has(x)) { out(V === 't' ? 'keyword\n' : V ? `${x} is a shell keyword\n` : `${x}\n`); continue; }
        if (sh.funcs.has(x)) { out(V === 't' ? 'function\n' : V ? `${x} is a function\n` : `${x}\n`); continue; }
        if (INTERNAS.has(x) && !['basename', 'dirname', 'env', 'printenv', 'sleep', 'which', 'bash', 'sh'].includes(x)) { out(V === 't' ? 'builtin\n' : V ? `${x} is a shell builtin\n` : `${x}\n`); continue; }
        if (ext || INTERNAS.has(x)) { out(V === 't' ? 'file\n' : V ? `${x} is /usr/bin/${x}\n` : `/usr/bin/${x}\n`); continue; }
        if (V && V !== 't') err(`bash: type: ${x}: not found\n`);
        est = 1;
      }
      return st(est);
    }
    case 'builtin': {
      if (!args.length) return st(0);
      return yield* interna(sh, args, ctx);
    }
    case 'alias': {
      if (!args.length) { for (const [k, v] of [...sh.alias].sort()) out(`alias ${k}='${v}'\n`); return st(0); }
      let est = 0;
      for (const x of args) {
        const i = x.indexOf('=');
        if (i < 0) { if (sh.alias.has(x)) out(`alias ${x}='${sh.alias.get(x)}'\n`); else { err(`bash: alias: ${x}: not found\n`); est = 1; } continue; }
        sh.alias.set(x.slice(0, i), x.slice(i + 1));
      }
      return st(est);
    }
    case 'unalias': { for (const x of args) if (x === '-a') sh.alias.clear(); else sh.alias.delete(x); return st(0); }
    case 'getopts': {
      const [cad, nom, ...resto] = args;
      const lista = resto.length ? resto : sh.pos;
      let ind = Number(sh.leer('OPTIND') ?? '1');
      let sub = sh.subOpt ?? 1;
      if (ind > lista.length) { sh.poner(nom, '?'); return st(1); }
      const a = lista[ind - 1];
      if (!a || a[0] !== '-' || a === '-' ) { sh.poner(nom, '?'); return st(1); }
      if (a === '--') { sh.poner('OPTIND', String(ind + 1)); sh.poner(nom, '?'); return st(1); }
      const c = a[sub];
      const callado = cad[0] === ':';
      const k = cad.indexOf(c);
      const avanzar = () => { if (sub + 1 >= a.length) { ind++; sub = 1; } else sub++; };
      if (k < 0 || c === ':') {
        sh.poner(nom, '?');
        if (callado) sh.poner('OPTARG', c); else { err(`bash: illegal option -- ${c}\n`); sh.quitar('OPTARG'); }
        avanzar();
      } else if (cad[k + 1] === ':') {
        let v = a.slice(sub + 1);
        ind++; sub = 1;
        if (!v) { v = lista[ind - 1]; ind++; }
        if (v === undefined) {
          if (callado) { sh.poner(nom, ':'); sh.poner('OPTARG', c); } else { sh.poner(nom, '?'); err(`bash: option requires an argument -- ${c}\n`); }
        } else { sh.poner(nom, c); sh.poner('OPTARG', v); }
      } else { sh.poner(nom, c); avanzar(); }
      sh.subOpt = sub;
      sh.poner('OPTIND', String(ind));
      return st(0);
    }
    case 'basename': {
      let a = args.filter((x) => x !== '--');
      let multi = false, suf = null;
      if (a[0] === '-a') { multi = true; a = a.slice(1); }
      if (a[0] === '-s') { suf = a[1]; multi = true; a = a.slice(2); }
      if (!a.length) { err('basename: missing operand\n'); return st(1); }
      const una = (p, s) => { let t = p.replace(/\/+$/, ''); if (t === '' && p.startsWith('/')) return '/'; t = t.slice(t.lastIndexOf('/') + 1); if (s && t !== s && t.endsWith(s)) t = t.slice(0, -s.length); return t; };
      if (multi) for (const p of a) out(una(p, suf) + '\n'); else out(una(a[0], a[1]) + '\n');
      return st(0);
    }
    case 'dirname': {
      if (!args.length) { err('dirname: missing operand\n'); return st(1); }
      for (const p of args) {
        let t = p.replace(/\/+$/, '');
        if (t === '') { out((p.startsWith('/') ? '/' : '.') + '\n'); continue; }
        const i = t.lastIndexOf('/');
        if (i < 0) { out('.\n'); continue; }
        t = t.slice(0, i).replace(/\/+$/, '');
        out((t === '' ? '/' : t) + '\n');
      }
      return st(0);
    }
    // las de procesos y del entorno: en ord-sistema.js, con los procesos de la sesión (u.proc)
    case 'env': case 'printenv': case 'sleep': case 'wait': case 'jobs': case 'disown': return yield* utilAnfitrion(sh, n, args, ctx);
    // chmod: los modos completos (rwxst de u, g y o), -R, --reference… en ord-ficheros.js
    case 'chmod': return yield* utilAnfitrion(sh, n, args, ctx);
    case 'trap': case 'umask': case 'hash': case 'shopt': case 'times': case 'enable': case 'caller':
      if (n === 'umask' && !args.length) out('0022\n');
      return st(0);
    case 'pushd': case 'popd': case 'dirs': {
      sh.pila = sh.pila ?? [];
      if (n === 'pushd') {
        const p = args[0];
        if (p === undefined) { err('bash: pushd: no other directory\n'); return st(1); }
        const r = sh.s.ruta(p), nd = sh.s.fs.get(r);
        if (!nd || nd.t !== 'd') { err(`bash: pushd: ${p}: No such file or directory\n`); return st(1); }
        sh.pila.unshift(sh.s.cwd); sh.s.cwd = r;
      } else if (n === 'popd') {
        if (!sh.pila.length) { err('bash: popd: directory stack empty\n'); return st(1); }
        sh.s.cwd = sh.pila.shift();
      }
      const casa = sh.leer('HOME');
      const bonito = (d) => (d === casa ? '~' : d.startsWith(casa + '/') ? '~' + d.slice(casa.length) : d);
      out([sh.s.cwd, ...sh.pila].map(bonito).join(' ') + '\n');
      return st(0);
    }
  }
  if (Object.hasOwn(UTILES, n)) return yield* utilAnfitrion(sh, n, args, ctx);
  err(`bash: ${n}: not available yet\n`);
  return st(1);
}

// Una orden de utiles.js: lee y escribe ficheros y ejecuta órdenes pidiéndoselo a la ronda
function* utilAnfitrion(sh, n, args, ctx) {
  const out = (t) => escribir(sh, ctx.out, t);
  if (args.length === 1 && args[0].startsWith?.('--')) { const a = ayudaDe(n, args[0]); if (a !== null) { out(a); sh.s.status = 0; return; } }
  const err = (t) => escribir(sh, ctx.err, t);
  let entradaT = null;
  const entrada = () => {
    if (entradaT === null) { const e = ctx.entrada; entradaT = e ? e.t.slice(e.p) : ''; if (e) e.p = e.t.length; }
    return entradaT;
  };
  const s = sh.s;
  const u = {
    n, fs: s.fs, cwd: s.cwd, ruta: (p) => s.ruta(p), hijos: (r) => s.hijos(r),
    ses: s, tty: !!(s.tty && !s.captura) && ctx.out === PANTALLA,   // la sesión (ord-ficheros.js) y si la salida es la terminal (ls)
    tam: (nd) => (nd.t === 'f' && nd.d ? s.m.len(nd.d) : 0),
    out, err, st: (x) => { s.status = x; },
    entrada, entradaBytes: () => aBytes(entrada()),
    siguiente: ctx.siguiente,   // en una tubería, el argv de la orden que lee la salida (yes y shuf -r miran si es head -n N)
    *leer(f) { return yield* leerFichero(sh, f); },
    *leerBytes(f) { const r = yield { cmds: [{ argv: ['cat', s.ruta(f)], redir: [] }], capturar: true }; return r.out ?? new Uint8Array(0); },
    *escribir(ruta, t, mas) { if (prohibido(s.fs, ruta)) throw new ErrorOrden(`${ruta}: Permission denied`); yield* volcar(sh, t, ruta, mas); },
    *correr(argv) {
      yield* simpleListo(sh, { asig: [], pals: [] }, { asig: [], argv, redir: [] }, { ...ctx, entrada: null });
      return s.status;
    },
    entorno: () => sh.entorno(),   // [[nombre, valor]…] de las exportadas (awk ENVIRON)
    get proc() { return apiProcesos(sh, ctx); },   // los procesos y el reloj de la sesión (ord-sistema.js)
    // una línea de shell (awk system() y «cmd | getline», sed e…) en un subshell: {out: su salida, st}
    *shell(src, entrada = null) {
      let ast;
      try { ast = analizarScript(src); } catch (e) { err(`sh: 1: ${e instanceof Incompleto ? 'Syntax error: end of file unexpected' : e.message}\n`); return { out: '', st: 2 }; }
      const b = bufer();
      const foto = sh.foto();
      const pasoAntes = sh.sustPaso;   // los <(…) de la orden de fuera siguen hasta que acabe
      sh.sustPaso = [];
      try { yield* lista(sh, ast, { out: b, err: ctx.err, entrada: entrada === null ? null : { t: entrada, p: 0 }, sub: true }); }
      catch (e) {
        if (e instanceof Salir) s.status = e.st;
        else if (e instanceof Fatal) { err(`sh: ${e.msg}\n`); s.status = e.st; }
        else if (!(e instanceof Romper || e instanceof Seguir || e instanceof Volver)) { if (e instanceof Corte) { sh.volver(foto); sh.sustPaso = pasoAntes; } throw e; }
      }
      const st = s.status;
      sh.volver(foto);
      sh.sustPaso = pasoAntes;
      s.status = st;
      return { out: textoBufer(b), st };
    },
  };
  USOS.lista?.push([n, 'anf']);
  try { yield* UTILES[n](u, args); }
  catch (x) {
    if (!(x instanceof ErrorOrden)) throw x;
    err(`${n}: ${x.message}\n`);
    s.status = x.status ?? 1;
  }
}

// bash -c / bash fichero: un subshell con su $0 y sus argumentos
function* subScript(sh, src, nombre, pos, ctx, opts = {}) {
  let ast;
  try { ast = analizarScript(src); }
  catch (e) {
    sh.s.error(`${nombre}: ${e instanceof Incompleto ? 'line 1: syntax error: unexpected end of file' : e.message}\n`);
    sh.s.status = 2;
    return;
  }
  sh.s.nat?.ponerSistema(src, [sh.s]);   // si el guion nombra /etc, /proc…
  const foto = sh.foto();
  sh.pos = pos; sh.cero = nombre; sh.marcos = [];
  sh.funcs = new Map();
  for (const [k, v] of [...sh.globales]) if (!v.exp && !['IFS', 'PS1', 'PS2', 'OPTIND', 'HOSTNAME'].includes(k)) sh.globales.delete(k);
  if (opts.e) sh.opts.e = true;
  if (opts.x) sh.opts.x = true;
  sh.s.status = 0;
  try { yield* lista(sh, ast, ctx); }
  catch (e) {
    if (e instanceof Salir) sh.s.status = e.st;
    else if (e instanceof Fatal) { sh.s.error(`${nombre}: ${e.msg}\n`); sh.s.status = e.st; }
    else if (!(e instanceof Romper || e instanceof Seguir || e instanceof Volver)) { if (e instanceof Corte) sh.volver(foto); throw e; }
  }
  const st = sh.s.status;
  sh.volver(foto);
  sh.s.status = st;
}

// ================================================================= los procesos de la sesión
// Cada sesión es su propio equipo: init es el 1, la shell es $$ (1000 + id) y cada `&` crea un trabajo con su
// pid. No hay procesos de verdad: un trabajo es un generador del intérprete con su propio estado de la shell
// (una copia, como tras un fork), y la shell lo conduce cuando ella espera.
// El tiempo es el reloj de la sesión: el de verdad más lo que han dormido sus procesos. sleep no espera de
// verdad (con miles de sesiones nadie quiere esperar): adelanta el reloj. Mientras la shell duerme o espera
// (sleep, wait), corren por orden de reloj los trabajos que despiertan antes; un trabajo que duerme cede.
// Así `sleep 5 & kill $!` mata un sleep que no ha acabado (143), `timeout 0.1 sleep 2` corta a los 0,1 s
// (124) y `(sleep 1; echo a) & echo b; wait` escribe b y luego a, como GNU, y siempre en el mismo orden.
// Con la salida capturada (pruebas, marcador: como bash -c) la línea acaba cuando acaban sus trabajos; en la
// terminal siguen vivos en las líneas siguientes (jobs, kill %1, wait), y se avisa cuando acaban.
// Las órdenes (kill, wait, jobs, timeout, ps…) están en ord-sistema.js y usan esto por u.proc.

const ARRANQUE = Date.now();   // el equipo de cada sesión arranca al cargar la página (uptime, who, ps)
export const reloj = (s) => Date.now() + (s.desfase ?? 0);
function avanzar(s, t) { const r = reloj(s); if (t > r && t < Infinity) s.desfase = (s.desfase ?? 0) + (t - r); }
class Senal { constructor(n, pid) { this.n = n; this.pid = pid; } }   // mata al proceso pid (se lanza dentro de él)
class Plazo { constructor(p) { this.p = p; } }                        // vence el plazo p de un timeout
const pidShell = (sh) => 1000 + sh.s.id;
const pidYo = (sh) => sh.pidYo ?? pidShell(sh);
function procs(sh) { return (sh.P ??= { tabla: new Map(), sig: pidShell(sh) + 1, muerte: 0 }); }
function plazoCercano(sh) { let m = null; for (const p of sh.plazos ?? []) if (!m || p.t < m.t) m = p; return m; }
function mirarPlazo(sh) { const p = plazoCercano(sh); if (p && reloj(sh.s) >= p.t) throw new Plazo(p); }

// El estado de la shell que es de cada proceso: al pasar de uno a otro se cambia sin copiar
const ESTADO = ['globales', 'marcos', 'funcs', 'pos', 'cero', 'opts', 'alias', 'pila', 'prof', 'ultimoFondo', 'ultimaSub', 'enFuente', 'profArit', 'subOpt',
  'pidYo', 'dueno', 'nice', 'plazos', 'conducido'];
function estadoDe(sh) { const e = { cwd: sh.s.cwd, status: sh.s.status }; for (const k of ESTADO) e[k] = sh[k]; return e; }
function ponerEstado(sh, e) { for (const k of ESTADO) sh[k] = e[k]; sh.s.cwd = e.cwd; sh.s.status = e.status; }
// el de un hijo: una copia (como un fork)
function estadoHijo(sh, pid, conducido, plazos) {
  const f = sh.foto();
  return { ...estadoDe(sh), globales: f.globales, marcos: f.marcos, funcs: f.funcs, pos: f.pos, opts: f.opts, alias: f.alias, pila: sh.pila?.slice(),
    ultimaSub: null, pidYo: pid, dueno: undefined, conducido, plazos };
}
// ( … ) y $(…) son un proceso hijo (su BASHPID; wait no espera a los trabajos del padre), pero jobs y %1 siguen
// viendo los trabajos de quien los lanza, como en bash
function entrarSub(sh) { const e = [sh.pidYo, sh.dueno]; sh.dueno = sh.dueno ?? pidYo(sh); sh.pidYo = procs(sh).sig++; return e; }
function salirSub(sh, e) { [sh.pidYo, sh.dueno] = e; }

// & : un trabajo nuevo. Si lo lanza la shell con la salida a la vista, espera a que ella lo conduzca; dentro
// de $(…), de un trozo de tubería, de otro trabajo o con la salida a un búfer, se hace ya, como un subshell
function* enFondo(sh, it, ctx) {
  const P = procs(sh);
  const pid = P.sig++;
  const ahora = reloj(sh.s);
  const n = 1 + Math.max(0, ...[...P.tabla.values()].filter((x) => x.visible).map((x) => x.n));
  const j = { pid, padre: pidYo(sh), cmd: it.src ?? '', comm: nombreTrabajo(it.ao), inicio: ahora, despierta: ahora, nice: sh.nice ?? 0,
    estado: 'listo', st: null, senal: 0, grupo: plazoCercano(sh), n, visible: true };
  P.tabla.set(pid, j);
  sh.ultimoFondo = String(pid);
  const c = { ...ctx, entrada: null, cond: false };
  const vista = (d) => d === PANTALLA || d === ERRORES || d === NADA;
  // dentro de $(…) también espera: $(…) acaba cuando acaban los suyos (como bash, que espera a que se cierre la salida)
  if (!sh.conducido && (vista(ctx.out) || (ctx.com && ctx.out === ctx.com.b)) && (vista(ctx.err) || (ctx.com && ctx.err === ctx.com.b))) {
    j.guardado = estadoHijo(sh, pid, true, []);
    j.gen = cuerpoTrabajo(sh, it.ao, c, pid);
    if (ctx.com) j.com = ctx.com;
  } else {
    j.enLinea = true;
    const mio = estadoDe(sh);
    ponerEstado(sh, estadoHijo(sh, pid, sh.conducido, sh.plazos));
    try { acabar(sh, j, yield* cuerpoTrabajo(sh, it.ao, c, pid)); }
    catch (e) { acabar(sh, j, 1); throw e; }
    finally { ponerEstado(sh, mio); }
  }
  if (sh.s.tty && !sh.s.captura) sh.s.nota(`[${j.n}] ${pid}\n`);
  sh.s.status = 0;
}
// el nombre del proceso (ps, pgrep): el de la orden si es una sola; si no, bash (un subshell)
function nombreTrabajo(ao) {
  const c = ao.length === 1 && ao[0].tub.cmds.length === 1 ? ao[0].tub.cmds[0] : null;
  const w = c?.t === 'simple' ? c.pals[0] : null;
  if (w && w.length === 1 && w[0].t === 'lit') return w[0].v.slice(w[0].v.lastIndexOf('/') + 1);
  return 'bash';
}
// el cuerpo de un trabajo: devuelve su código (una señal para él lo acaba con 128 + n)
function* cuerpoTrabajo(sh, ao, ctx, pid) {
  try { yield* yo(sh, ao, ctx); }
  catch (e) {
    if (e instanceof Senal && e.pid === pid) return 128 + e.n;
    if (e instanceof Salir || e instanceof Volver) return e.st;
    if (e instanceof Fatal) { sh.s.error(`bash: ${e.msg}\n`); return e.st; }
    if (!(e instanceof Romper || e instanceof Seguir)) throw e;
  }
  return sh.s.status;
}
function acabar(sh, j, st) { j.estado = 'hecho'; j.st = st; j.fin = reloj(sh.s); j.gen = null; j.guardado = null; }

// Conduce el trabajo j hasta que duerma o acabe (con `error`, se lo lanza dentro: una señal). Sus tuberías
// suben a la ronda como las de la shell; su estado de la shell entra y el de quien lo conduce sale
function* correrTrabajo(sh, j, error = null) {
  if (error && !j.empezado) { acabar(sh, j, 128 + error.n); return; }
  avanzar(sh.s, j.despierta);
  const mio = estadoDe(sh);
  ponerEstado(sh, j.guardado);
  j.corriendo = true;
  let valor, err = error;
  try {
    for (;;) {
      if (!err && j.pendiente) { err = new Senal(j.pendiente, j.pid); j.pendiente = 0; }
      const r = err ? j.gen.throw(err) : j.gen.next(valor);
      err = null; valor = undefined; j.empezado = true;
      if (r.done) { acabar(sh, j, r.value); break; }
      if (r.value?.pausa !== undefined) { j.despierta = j.pendiente ? reloj(sh.s) : r.value.pausa; break; }
      valor = yield r.value;   // una tubería para la GPU: sube a la ronda y su respuesta vuelve al trabajo
    }
  } catch (e) { acabar(sh, j, 1); throw e; }
  finally {
    j.corriendo = false;
    if (j.estado !== 'hecho') j.guardado = estadoDe(sh);
    ponerEstado(sh, mio);
  }
}
// La shell espera hasta `fin` (ms del reloj) o hasta que se cumpla `listo()`: corren, por orden de reloj, los
// trabajos que despiertan antes. true si se cumplió `listo`
function* correrHasta(sh, fin, listo = null, filtro = null) {
  const P = procs(sh);
  for (;;) {
    if (listo?.()) return true;
    let j = null;
    for (const x of P.tabla.values()) if (x.estado === 'listo' && x.gen && !x.corriendo && (!filtro || filtro(x)) && (!j || x.despierta < j.despierta)) j = x;
    if (!j || j.despierta > fin || j.despierta === Infinity) return false;
    yield* correrTrabajo(sh, j);
    if (P.muerte) { const n = P.muerte; P.muerte = 0; throw new Salir(128 + n); }   // un trabajo mató a la shell
  }
}
// Al empezar y al acabar una línea. Con la salida capturada (como bash -c) los trabajos acaban con la línea; en
// la terminal corren los que ya tocaban, y se avisa de los que acabaron (como bash antes del prompt)
function* trabajosAlDia(sh, todos) {
  const st = sh.s.status;
  try { yield* correrHasta(sh, todos ? Infinity : reloj(sh.s)); }
  catch (e) { if (!(e instanceof Salir)) throw e; sh.s.status = e.st; return; }
  sh.s.status = st;
  if (sh.s.tty && !sh.s.captura) {
    const vs = [...sh.P.tabla.values()].filter((j) => j.visible && j.padre === pidShell(sh));
    const ultimo = vs[vs.length - 1];
    for (const j of vs) {
      if (j.estado !== 'hecho') continue;
      const e = j.senal ? descSenal(j.senal) : j.st ? `Exit ${j.st}` : 'Done';
      sh.s.nota(`[${j.n}]${j === ultimo ? '+' : ' '}  ${e.padEnd(27)}${j.cmd}\n`);
      j.visible = false;
    }
  }
}

// sleep: el proceso duerme `ms` en el reloj de la sesión. Un plazo (timeout) que vence antes lo corta
function* dormir(sh, ms) {
  let fin = reloj(sh.s) + ms;
  const p = plazoCercano(sh);
  const corta = p !== null && p.t <= fin;
  if (corta) fin = p.t;
  if (sh.conducido) yield { pausa: fin };   // un trabajo cede: quien lo conduce lo despierta a su hora
  else {
    if (fin === Infinity) throw new Fatal('sleep: forever, and nothing would wake it up (the session does not really wait)');
    yield* correrHasta(sh, fin);
  }
  avanzar(sh.s, fin);
  if (corta) throw new Plazo(p);
}
// wait: hasta que acaben los trabajos `js` (con `uno`, el primero que acabe). Un trabajo no conduce a otros:
// sus hijos ya acabaron (se hacen al momento)
function* esperar(sh, js, uno) {
  const listo = () => (uno ? js.some((j) => j.estado === 'hecho') : js.every((j) => j.estado === 'hecho'));
  if (sh.conducido || listo()) return;
  const p = plazoCercano(sh);
  if (yield* correrHasta(sh, p ? p.t : Infinity, listo)) return;
  if (p) { avanzar(sh.s, p.t); throw new Plazo(p); }
  // duermen para siempre o están parados: bash esperaría sin fin; la sesión no espera de verdad
  throw new Fatal('wait: the jobs never end (they sleep forever or are stopped)');
}
// La señal n al trabajo j: false si ya no existe
function* senal(sh, j, n) {
  if (j.estado === 'hecho') return false;
  if (n === 0) return true;
  const ef = efectoSenal(n);
  if (ef === 'parar') { if (j.estado === 'listo') j.estado = 'parado'; return true; }
  if (ef === 'seguir') { if (j.estado === 'parado') j.estado = 'listo'; return true; }
  if (ef === 'nada') return true;
  j.senal = n;
  if (j.enLinea) return true;   // se está haciendo ahora mismo, dentro de otro: no se puede cortar
  if (j.corriendo) { j.pendiente = n; return true; }   // lo está conduciendo alguien: le llega al ceder
  j.estado = 'listo';
  j.despierta = reloj(sh.s);
  yield* correrTrabajo(sh, j, new Senal(n, j.pid));
  if (j.estado !== 'hecho') acabar(sh, j, 128 + n); else j.st = 128 + n;
  return true;
}

// Una orden como programa aparte (la lanzan timeout, nohup, nice, env): no ve las funciones ni cambia la
// shell. o: plazo (ms) y senal (las de timeout), nice, entorno ([[k, v]]: el único que verá), cwd, capturar
// (su salida vuelve en out), errAOut, sinEntrada. Devuelve {st, out}; {falta} o {permiso} si no se puede
// ejecutar; {plazo} si venció
const PROGRAMAS = new Set(['echo', 'printf', 'true', 'false', 'pwd', 'test', '[', 'sleep', 'env', 'printenv', 'basename', 'dirname', 'bash', 'sh', 'chmod', 'which', 'kill']);
// las internas de bash que no son también un programa en /usr/bin: «timeout 1 cd» no encuentra cd (127)
const SOLO_DE_BASH = new Set(['cd', 'export', 'unset', 'readonly', 'local', 'declare', 'typeset', 'alias', 'unalias', 'set', 'shift', 'source', '.', 'eval',
  'exec', 'exit', 'return', 'break', 'continue', 'trap', 'umask', 'hash', 'shopt', 'jobs', 'fg', 'bg', 'wait', 'disown', 'let', 'read', 'getopts', 'type',
  'command', 'builtin', 'enable', 'caller', 'times', 'ulimit', 'history', 'pushd', 'popd', 'dirs', 'mapfile', 'readarray', 'compgen', 'complete', 'help',
  'logout', 'suspend', ':']);
function* externa(sh, argv, ctx, o = {}) {
  const n = argv[0];
  if (n.includes('/')) {
    const nd = sh.s.fs.get(sh.s.ruta(n));
    if (!nd) return { falta: true, st: 127 };
    if (nd.t !== 'f' || !nd.x) return { permiso: true, st: 126 };
  } else if (SOLO_DE_BASH.has(n) || (!PROGRAMAS.has(n) && !(sh.externas ? sh.externas.has(n) : !INTERNAS.has(n)))) return { falta: true, st: 127 };
  const foto = sh.foto(), nice = sh.nice, plazos = sh.plazos;
  const p = o.plazo != null ? { t: reloj(sh.s) + o.plazo, senal: o.senal ?? 15 } : null;
  if (p) sh.plazos = [...(plazos ?? []), p];
  if (o.nice != null) sh.nice = o.nice;
  sh.funcs = new Map();
  if (o.entorno) { sh.marcos = []; sh.globales = new Map(o.entorno.map(([k, v]) => [k, { v, exp: true }])); }
  if (o.cwd) sh.s.cwd = o.cwd;
  const b = o.capturar ? bufer() : null;
  const c = { ...ctx, out: b ?? ctx.out, cond: false };
  if (o.errAOut) c.err = c.out;
  if (o.sinEntrada) c.entrada = null;
  try {
    yield* simpleListo(sh, { asig: [], pals: [] }, { asig: [], argv, redir: [] }, c);
    return { st: sh.s.status, out: b ? textoBufer(b) : '' };
  } catch (e) {
    if (!(p && e instanceof Plazo && e.p === p)) throw e;
    // vence: la señal va al grupo entero (la orden y lo que dejó en segundo plano)
    for (const j of procs(sh).tabla.values()) if (j.grupo === p) yield* senal(sh, j, p.senal);
    return { plazo: true, st: 128 + p.senal, out: b ? textoBufer(b) : '' };
  } finally {
    const st = sh.s.status;
    sh.volver(foto);
    sh.s.status = st;
    sh.nice = nice;
    sh.plazos = plazos;
  }
}

// Lo que las órdenes de procesos y del sistema (ord-sistema.js) usan de la sesión: u.proc
function apiProcesos(sh, ctx) {
  const s = sh.s, P = procs(sh);
  const inter = !!(s.tty && !s.captura);
  return {
    id: s.id, shell: pidShell(sh), yo: pidYo(sh), dueno: sh.dueno ?? pidYo(sh), interactiva: inter, nice: sh.nice ?? 0,
    tty: { entrada: inter && !ctx.entrada, salida: inter && ctx.out === PANTALLA, error: inter && ctx.err === ERRORES },
    reloj: () => reloj(s), arranque: () => s.arranque ?? ARRANQUE,
    nuevoPid: () => P.sig++,
    trabajos: () => [...P.tabla.values()],
    entorno: () => sh.entorno(),
    ponerVar: (n, v) => sh.poner(n, v),
    *dormir(ms) { yield* dormir(sh, ms); },
    *esperar(js, uno = false) { yield* esperar(sh, js, uno); },
    // la señal n al proceso pid: 'ok', 'no' (no existe) o 'permiso'
    *senal(pid, n) {
      if (pid === 1) return 'permiso';
      const ef = efectoSenal(n);
      if (pid === pidShell(sh)) {
        // la shell de la terminal no muere con TERM ni INT, como bash; la de bash -c, sí
        if (n === 0 || ef !== 'matar' || (inter && (n === 15 || n === 2 || n === 3))) return 'ok';
        if (sh.conducido) { P.muerte = n; return 'ok'; }
        throw new Salir(128 + n);
      }
      const j = P.tabla.get(pid);
      if (pid === pidYo(sh) && !j) { if (ef === 'matar') throw new Salir(128 + n); return 'ok'; }   // un ( … ) o $(…) a sí mismo
      if (!j || j.estado === 'hecho') return 'no';
      if (pid === pidYo(sh) && ef === 'matar') throw new Senal(n, pid);
      return (yield* senal(sh, j, n)) ? 'ok' : 'no';
    },
    *ejecutar(argv, o = {}) { return yield* externa(sh, argv, ctx, o); },
  };
}
