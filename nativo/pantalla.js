// La pantalla de cada sesión, en la GPU (pantalla.wgsl): como un videojuego, el texto se queda en la GPU y
// de ahí se dibuja (muro.js). El anfitrión ya no lee las salidas ni las parte en líneas: apunta en una cola
// qué va a la pantalla de cada sesión (una salida de la memoria de nativo, un texto suyo, el prompt) y un
// núcleo lo escribe, un hilo por sesión, en el mismo orden.
//
//   const P = await PantallaGPU.crear(m, n);  P.texto(s, 'hola\n'); P.gpu(s, off, len); P.volcar();
//   await P.leer(s) → { fila, col, base, alto, celdas }   (para las pruebas y para copiar)
//
// TerminalJS es la misma terminal en JavaScript (las pruebas comparan las dos, celda a celda).

import { aBytes } from './comun.js';
import { esperarGPU } from './esperar.js';

export const COLS = 80, VIS = 24;   // el tamaño de siempre, y el de todas: no depende del monitor ni de cuántas haya
const PRESUPUESTO = 1 << 30;   // la memoria de las pantallas de todas las sesiones
const TOPE = 65536, CORTE_MIN = 8192;
const al4 = (n) => Math.ceil(n / 4) * 4;

export class PantallaGPU {
  static async crear(m, n, { cols = COLS, vis = VIS, presupuesto = PRESUPUESTO, filas = null } = {}) {
    const P = new PantallaGPU();
    const dev = m.device, S = GPUBufferUsage;
    Object.assign(P, { m, n, dev, filasFijas: filas, presupuesto });
    P._tamano(cols, vis);
    P.uni = dev.createBuffer({ size: 16, usage: S.UNIFORM | S.COPY_DST });
    P.e = new Uint32Array(4 * 8192); P.ne = 0;
    P.txt = new Uint8Array(1 << 16); P.nt = 0; P.dedup = new Map();
    P.cnt = new Uint32Array(n + 1); P.ini = new Uint32Array(n);
    P.bufs = {};
    P.cambios = 0;   // cuántas veces se ha escrito (el muro redibuja si cambia)
    const code = await (await fetch(new URL('pantalla.wgsl', import.meta.url))).text();
    const module = dev.createShaderModule({ code });
    const errs = (await module.getCompilationInfo()).messages.filter((x) => x.type === 'error');
    if (errs.length) throw new Error(errs.map((x) => `pantalla.wgsl:${x.lineNum}: ${x.message}`).join('\n'));
    P.module = module;
    P.pipe = await P._nucleo();
    P.bg = null;
    return P;
  }
  _nucleo() {
    return this.dev.createComputePipelineAsync({ layout: 'auto', compute: { module: this.module, entryPoint: 'escribir', constants: { COLS: this.cols, FILAS: this.filas, VIS: this.vis } } });
  }
  _tamano(cols, vis) {
    const { n, dev } = this, S = GPUBufferUsage;
    Object.assign(this, { cols, vis });
    this.filas = this.filasFijas ?? Math.max(vis, Math.min(1000, Math.floor(this.presupuesto / (n * cols * 4))));   // con 32768 sesiones, 102
    this.celdas = dev.createBuffer({ size: n * this.filas * cols * 4, usage: S.STORAGE | S.COPY_SRC | S.COPY_DST });
    this.est = dev.createBuffer({ size: n * 32, usage: S.STORAGE | S.COPY_SRC | S.COPY_DST });
  }

  // Otro tamaño de pantalla: lo escrito se vuelve a partir a ese ancho (pantalla-tam.wgsl). Con lo apuntado ya
  // volcado. Si no hay memoria para las dos a la vez, false: las pantallas quedan vacías y hay que poner el prompt
  async cambiar(cols, vis) {
    this.volcar();
    const { dev, n } = this, v = { celdas: this.celdas, est: this.est, cols: this.cols, vis: this.vis, filas: this.filas };
    if (!this.modTam) {
      const code = await (await fetch(new URL('pantalla-tam.wgsl', import.meta.url))).text();
      this.modTam = dev.createShaderModule({ code });
      const errs = (await this.modTam.getCompilationInfo()).messages.filter((x) => x.type === 'error');
      if (errs.length) throw new Error(errs.map((x) => `pantalla-tam.wgsl:${x.lineNum}: ${x.message}`).join('\n'));
    }
    dev.pushErrorScope('out-of-memory');
    this._tamano(cols, vis);
    if (await dev.popErrorScope()) {
      v.celdas.destroy(); v.est.destroy(); this.celdas.destroy(); this.est.destroy();
      this._tamano(cols, vis);
      this.pipe = await this._nucleo(); this.bg = null; this.cambios++;
      return false;
    }
    const pipe = await dev.createComputePipelineAsync({ layout: 'auto', compute: { module: this.modTam, entryPoint: 'remodelar',
      constants: { COLS: cols, FILAS: this.filas, VIS: vis, C0: v.cols, F0: v.filas, V0: v.vis } } });
    const nuevo = await this._nucleo();
    const uni = dev.createBuffer({ size: 256 * Math.ceil(n / 1024), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    for (let i = 0; i * 1024 < n; i++) {   // de 1024 en 1024 sesiones: envíos cortos
      dev.queue.writeBuffer(uni, 256 * i, new Uint32Array([Math.min(n, (i + 1) * 1024), i * 1024, 0, 0]));
      const bg = dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [v.celdas, v.est, this.celdas, this.est, { buffer: uni, offset: 256 * i, size: 16 }]
        .map((b, binding) => ({ binding, resource: b.buffer ? b : { buffer: b } })) });
      const enc = dev.createCommandEncoder(), pass = enc.beginComputePass();
      pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(16); pass.end();
      dev.queue.submit([enc.finish()]);
    }
    this.pipe = nuevo; this.bg = null;
    await this.esperar();
    v.celdas.destroy(); v.est.destroy(); uni.destroy();
    this.cambios++;
    return true;
  }

  _ent(s, tipo, a, b) {
    if (4 * this.ne + 4 > this.e.length) { const x = new Uint32Array(this.e.length * 2); x.set(this.e); this.e = x; }
    const o = 4 * this.ne++;
    this.e[o] = s; this.e[o + 1] = tipo; this.e[o + 2] = a; this.e[o + 3] = b;
  }
  _txt(clave, bytes) {   // el mismo texto (o el mismo Uint8Array) en muchas sesiones: una vez
    let o = this.dedup.get(clave);
    if (o !== undefined) return o;
    const b = bytes ?? aBytes(clave);
    if (this.nt + b.length + 4 > this.txt.length) {
      const x = new Uint8Array(Math.max(this.txt.length * 2, al4(this.nt + b.length + 4))); x.set(this.txt.subarray(0, this.nt)); this.txt = x;
    }
    this.txt.set(b, this.nt);
    o = [this.nt, b.length];
    this.nt = al4(this.nt + b.length);
    this.dedup.set(clave, o);
    return o;
  }
  texto(s, t) { if (!t) return; const o = this._txt(t); this._ent(s, 1, o[0], o[1]); }
  bytes(s, b) { if (!b?.length) return; const o = this._txt(b, b); this._ent(s, 1, o[0], o[1]); }
  gpu(s, off, len) { if (len) this._ent(s, 0, off, len); }
  prompt(s, plantilla) { const o = this._txt(plantilla); this._ent(s, 2, o[0], o[1]); }   // el byte 1: el número de la sesión
  limpiar(s) { this._ent(s, 3, 0, 0); }
  // la línea que se está escribiendo (linea.js), detrás del prompt y en lugar de la de antes; el byte 1, el cursor
  linea(s, t) { const o = this._txt(t); this._ent(s, 4, o[0], o[1]); }

  _buf(nombre, bytes) {
    const b = this.bufs[nombre];
    if (b && b.size >= bytes) return b;
    b?.destroy();
    this.bg = null;
    let t = 1 << 16; while (t < bytes) t *= 2;
    return (this.bufs[nombre] = this.dev.createBuffer({ size: t, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }));
  }

  // Una sesión con muchas escrituras seguidas (un bucle con echo): los textos seguidos, en uno, y de ese solo el
  // final que cabe en la pantalla (como corte() en pantalla.wgsl). Si no, miles de líneas que nadie verá
  // tendrían a la GPU ocupada. Devuelve cuántas entradas quedan
  _juntar(out, pos, c) {
    let w = pos;
    for (let i = pos; i < pos + c;) {
      let j = i;
      while (j < pos + c && out[4 * j + 1] === 1) j++;
      if (j - i < 2) { out.copyWithin(4 * w, 4 * i, 4 * i + 4); w++; i++; continue; }
      let d = j, n = 0;
      while (d > i && n <= TOPE) { d--; n += out[4 * d + 3]; }
      if (this.nt + n + 4 > this.txt.length) { const x = new Uint8Array(Math.max(this.txt.length * 2, al4(this.nt + n + 4))); x.set(this.txt.subarray(0, this.nt)); this.txt = x; }
      const off = this.nt;
      let o = off;
      for (let e = d; e < j; e++) { const a = out[4 * e + 2], l = out[4 * e + 3]; this.txt.copyWithin(o, a, a + l); o += l; }
      this.nt = al4(o);
      out[4 * w] = out[4 * i]; out[4 * w + 1] = 1; out[4 * w + 2] = off; out[4 * w + 3] = n;
      w++; i = j;
    }
    return w - pos;
  }

  // Lo apuntado, a la GPU: se ordena por sesión (sin cambiar el orden de cada una) y se envía. No espera.
  volcar() {
    const ne = this.ne;
    if (!ne) return;
    const n = this.n, E = this.e, cnt = this.cnt, ini = this.ini;
    cnt.fill(0);
    for (let i = 0; i < ne; i++) cnt[E[4 * i] + 1]++;
    let nact = 0;
    for (let s = 1; s <= n; s++) if (cnt[s]) nact++;
    const act = new Uint32Array(4 * nact);
    for (let s = 0, k = 0, pos = 0; s < n; s++) {
      const c = cnt[s + 1];
      if (!c) continue;
      act[4 * k] = s; act[4 * k + 1] = pos; act[4 * k + 2] = c; k++;
      ini[s] = pos; pos += c;
    }
    const out = new Uint32Array(4 * ne);
    for (let i = 0; i < ne; i++) {
      const j = 4 * ini[E[4 * i]]++, o = 4 * i;
      out[j] = E[o]; out[j + 1] = E[o + 1]; out[j + 2] = E[o + 2]; out[j + 3] = E[o + 3];
    }
    for (let k = 0; k < nact; k++) if (act[4 * k + 2] > 64) act[4 * k + 2] = this._juntar(out, act[4 * k + 1], act[4 * k + 2]);
    const q = this.dev.queue;
    const bc = this._buf('cola', out.byteLength), ba = this._buf('act', act.byteLength), bt = this._buf('txt', Math.max(this.nt, 4));
    q.writeBuffer(bc, 0, out);
    q.writeBuffer(ba, 0, act);
    if (this.nt) q.writeBuffer(bt, 0, this.txt, 0, al4(this.nt));
    q.writeBuffer(this.uni, 0, new Uint32Array([nact, 0, 0, 0]));
    if (!this.bg) {
      this.bg = this.dev.createBindGroup({ layout: this.pipe.getBindGroupLayout(0), entries: [this.m.mem, this.celdas, this.est, bc, ba, bt, this.uni]
        .map((buffer, binding) => ({ binding, resource: { buffer } })) });
    }
    const enc = this.dev.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipe);
    pass.setBindGroup(0, this.bg);
    pass.dispatchWorkgroups(Math.ceil(nact / 64));
    pass.end();
    q.submit([enc.finish()]);
    this.ne = 0; this.nt = 0; this.dedup.clear();
    this.cambios++;
  }

  // Hasta que la GPU haya escrito lo enviado (leer 16 bytes; esperarGPU: sin la demora de Chromium)
  async esperar() {
    const b = (this.testigo ??= this.dev.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }));
    const enc = this.dev.createCommandEncoder();
    enc.copyBufferToBuffer(this.est, 0, b, 0, 16);
    this.dev.queue.submit([enc.finish()]);
    await esperarGPU(this.dev, b.mapAsync(GPUMapMode.READ));
    b.unmap();
  }

  // La pantalla de una sesión, de vuelta (pruebas, copiar)
  async leer(s) {
    const F = this.filas, C = this.cols, dev = this.dev;
    const tam = 32 + F * C * 4;
    const b = dev.createBuffer({ size: tam, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = dev.createCommandEncoder();
    enc.copyBufferToBuffer(this.est, s * 32, b, 0, 32);
    enc.copyBufferToBuffer(this.celdas, s * F * C * 4, b, 32, F * C * 4);
    dev.queue.submit([enc.finish()]);
    await esperarGPU(dev, b.mapAsync(GPUMapMode.READ));
    const u = new Uint32Array(b.getMappedRange()).slice();
    b.destroy();
    return { fila: u[0], col: u[1], base: u[2], attr: u[3], flags: u[4], alto: u[5], celdas: u.subarray(8) };
  }
}

// Las filas de una pantalla como texto (sin los blancos del final): de la fila absoluta desde a la hasta
export function filasTexto(p, filas, cols, desde, hasta) {
  const r = [];
  for (let f = desde; f <= hasta; f++) {
    let t = '';
    const o = (f % filas) * cols;
    for (let c = 0; c < cols; c++) { const cp = p.celdas[o + c] & 0x1fffff; t += cp ? String.fromCodePoint(cp) : ' '; }
    r.push(t.replace(/ +$/, ''));
  }
  return r;
}

// ---------------------------------------------------------------- la misma terminal, en JavaScript
export class TerminalJS {
  constructor(id, filas, cols = COLS, vis = VIS) {
    Object.assign(this, { S: id, FILAS: filas, COLS: cols, VIS: vis });
    this.celdas = new Uint32Array(filas * cols);
    this.fila = 0; this.col = 0; this.base = 0; this.attr = 0; this.flags = 0; this.alto = 0; this.marca = 0;
  }
  celda(f, c) { return (f % this.FILAS) * this.COLS + c; }
  limpiarFila(f) { const o = this.celda(f, 0); this.celdas.fill(0, o, o + this.COLS); }
  llegar(f) {
    if (f <= this.alto) return;
    if (f > this.alto + this.FILAS) this.alto = f - this.FILAS;
    while (this.alto < f) { this.alto++; this.limpiarFila(this.alto); }
  }
  bajar() { this.fila++; this.llegar(this.fila); if (this.fila >= this.base + this.VIS) this.base = this.fila + 1 - this.VIS; }
  atributos() {
    const a = this.attr;
    if (!(this.flags & 2)) return a;
    let fg = (a >>> 21) & 31, bg = (a >>> 26) & 31;
    if (!fg) fg = 17;
    if (!bg) bg = 18;
    return ((a & 0x80000000) | (bg << 21) | (fg << 26)) >>> 0;
  }
  poner(cp) {
    if (this.flags & 1) { this.col = 0; this.bajar(); this.flags &= ~1; }
    this.celdas[this.celda(this.fila, this.col)] = (cp | this.atributos()) >>> 0;
    if (this.col + 1 >= this.COLS) this.flags |= 1; else this.col++;
  }
  borrar(f, c0, c1) { if (f > this.alto) return; const o = this.celda(f, 0); this.celdas.fill(0, o + c0, o + c1); }
  param(k, def) { return k > this.np || !this.P[k] ? def : this.P[k]; }
  sgr() {
    const P = this.P;
    let a = this.attr;
    const M21 = ~(31 << 21), M26 = ~(31 << 26);
    for (let k = 0; k <= this.np; k++) {
      const v = P[k];
      if (v === 0) { a = 0; this.flags &= ~2; }
      else if (v === 1) a |= 0x80000000;
      else if (v === 22) a &= 0x7fffffff;
      else if (v === 7) this.flags |= 2;
      else if (v === 27) this.flags &= ~2;
      else if (v >= 30 && v <= 37) a = (a & M21) | ((v - 29) << 21);
      else if (v === 39) a &= M21;
      else if (v >= 40 && v <= 47) a = (a & M26) | ((v - 39) << 26);
      else if (v === 49) a &= M26;
      else if (v >= 90 && v <= 97) a = (a & M21) | ((v - 81) << 21);
      else if (v >= 100 && v <= 107) a = (a & M26) | ((v - 91) << 26);
      else if (v === 38 || v === 48) {
        const sh = v === 38 ? 21 : 26;
        if (k + 2 <= this.np && P[k + 1] === 5) { const c = P[k + 2]; a &= ~(31 << sh); if (c < 16) a |= (c + 1) << sh; k += 2; }
        else if (k + 1 <= this.np && P[k + 1] === 2) k += 4;
      }
      a >>>= 0;
    }
    this.attr = a >>> 0;
  }
  csi(f) {
    if (this.priv) return;
    const P = this.P, C = this.COLS, V = this.VIS;
    switch (f) {
      case 0x6d: this.sgr(); break;
      case 0x4b: { const mo = P[0]; this.flags &= ~1; if (mo === 0) this.borrar(this.fila, this.col, C); else if (mo === 1) this.borrar(this.fila, 0, this.col + 1); else this.borrar(this.fila, 0, C); break; }
      case 0x4a: {
        const mo = P[0], fin = Math.min(this.alto, this.base + V - 1);
        if (mo === 0) { this.borrar(this.fila, this.col, C); for (let r = this.fila + 1; r <= fin; r++) this.borrar(r, 0, C); }
        else if (mo === 1) { for (let r = this.base; r < this.fila; r++) this.borrar(r, 0, C); this.borrar(this.fila, 0, this.col + 1); }
        else if (mo === 2) for (let r = this.base; r <= fin; r++) this.borrar(r, 0, C);
        break;
      }
      case 0x48: case 0x66: this.fila = this.base + Math.min(this.param(0, 1), V) - 1; this.llegar(this.fila); this.col = Math.min(this.param(1, 1), C) - 1; this.flags &= ~1; break;
      case 0x41: { const n = this.param(0, 1); this.fila = this.fila < this.base + n ? this.base : this.fila - n; this.flags &= ~1; break; }
      case 0x42: this.fila = Math.min(this.fila + this.param(0, 1), this.base + V - 1); this.llegar(this.fila); this.flags &= ~1; break;
      case 0x43: this.col = Math.min(this.col + this.param(0, 1), C - 1); this.flags &= ~1; break;
      case 0x44: { const n = this.param(0, 1); this.col = this.col < n ? 0 : this.col - n; this.flags &= ~1; break; }
      case 0x47: this.col = Math.min(this.param(0, 1), C) - 1; this.flags &= ~1; break;
      case 0x64: this.fila = this.base + Math.min(this.param(0, 1), V) - 1; this.llegar(this.fila); this.flags &= ~1; break;
    }
  }
  escapar(b) {
    if (this.esc === 1) {
      if (b === 0x5b) { this.esc = 2; this.np = 0; this.priv = 0; this.P = [0, 0, 0, 0, 0, 0, 0, 0]; }
      else if (b === 0x5d) this.esc = 3;
      else if (b === 0x28 || b === 0x29 || b === 0x23) this.esc = 4;
      else this.esc = 0;
      return;
    }
    if (this.esc === 2) {
      if (b >= 0x30 && b <= 0x39) this.P[this.np] = Math.min(this.P[this.np] * 10 + b - 0x30, 65535);
      else if (b === 0x3b) { if (this.np < 7) this.np++; }
      else if (b === 0x3f || b === 0x3e || b === 0x3d || b === 0x3c) this.priv = 1;
      else if (b >= 0x40 && b <= 0x7e) { this.csi(b); this.esc = 0; }
      else if (b < 0x20 || b > 0x7e) this.esc = 0;
      return;
    }
    if (this.esc === 3) { if (b === 7) this.esc = 0; else if (b === 0x1b) this.esc = 1; return; }
    this.esc = 0;
  }
  control(b) {
    if (b === 10) { this.col = 0; this.flags &= ~1; this.bajar(); }
    else if (b === 13) { this.col = 0; this.flags &= ~1; }
    else if (b === 8) { this.flags &= ~1; if (this.col > 0) this.col--; }
    else if (b === 9) { this.flags &= ~1; this.col = Math.min(this.COLS - 1, (Math.floor(this.col / 8) + 1) * 8); }
    else if (b === 0x1b) this.esc = 1;
    // las marcas de un byte de grep con colores (como en pantalla.wgsl)
    else if (b === 0x0f) this.attr = 0;
    else if (b === 0x0e) this.attr = (0x80000000 | (2 << 21)) >>> 0;
    else if (b === 0x11) this.attr = 3 << 21;
    else if (b === 0x12) this.attr = 6 << 21;
    else if (b === 0x13) this.attr = 7 << 21;
  }
  marcar() { this.marca = (((this.fila & 0x1fffff) << 11) | (this.col << 1) | (this.flags & 1)) >>> 0; }   // aquí acaba el prompt
  alPrompt() {
    const f = this.fila - ((this.fila - (this.marca >>> 11)) & 0x1fffff), c = (this.marca >>> 1) & 1023;
    if (this.alto - f < this.FILAS) this.borrar(f, c + (this.marca & 1), this.COLS);
    for (let r = Math.max(f + 1, this.alto - this.FILAS + 1); r <= this.alto; r++) this.limpiarFila(r);
    this.fila = f; this.col = c; this.flags = (this.flags & ~1) | (this.marca & 1);
  }
  byte(b, tipo) {
    if (this.esc) { this.escapar(b); return; }
    if (this.need > 0) {
      if ((b & 0xc0) === 0x80) {
        this.acc = (this.acc << 6) | (b & 0x3f); this.need--;
        if (!this.need) { const a = this.acc >>> 0; this.poner(a > 0x10ffff || (a >= 0xd800 && a < 0xe000) ? 0xfffd : a); }
        return;
      }
      this.need = 0; this.poner(0xfffd);
    }
    if (b < 0x20 || b === 0x7f) {
      if (tipo === 2 && b === 1) { for (const c of String(this.S)) this.poner(c.charCodeAt(0)); }
      else if (tipo === 4 && b === 1) {
        if (this.flags & 1) { this.col = 0; this.bajar(); this.flags &= ~1; }
        this.cur = [this.fila, this.col];
      } else this.control(b);
    }
    else if (b < 0x80) this.poner(b);
    else if (b >= 0xc2 && b < 0xe0) { this.acc = b & 0x1f; this.need = 1; }
    else if (b >= 0xe0 && b < 0xf0) { this.acc = b & 0x0f; this.need = 2; }
    else if (b >= 0xf0 && b < 0xf5) { this.acc = b & 0x07; this.need = 3; }
    else this.poner(0xfffd);
  }
  corte(b) {
    const len = b.length;
    if (len <= CORTE_MIN) return 0;
    const lim = len > TOPE ? len - TOPE : 0;
    let nl = 0;
    for (let i = len; i > lim;) { i--; if (b[i] === 10 && ++nl === this.FILAS + 1) return i + 1; }
    return lim;
  }
  // otro tamaño: como remodelar() en pantalla-tam.wgsl. Devuelve la terminal nueva
  cambiar(filas, cols, vis) {
    const T = new TerminalJS(this.S, filas, cols, vis), { FILAS: F0, COLS: C0, VIS: V0 } = this;
    const mf = this.fila - ((this.fila - (this.marca >>> 11)) & 0x1fffff), mc = (this.marca >>> 1) & 1023;
    let f = 0, c = 0, cur = [0, 0], mar = [0, 0], bas = 0;
    for (let r = Math.max(0, this.alto - F0 + 1); r <= this.alto; r++) {
      const o = (r % F0) * C0;
      let n = C0;
      while (n && !this.celdas[o + n - 1]) n--;
      if (r === this.base) bas = f;
      const fin = Math.max(n, r === this.fila ? this.col : 0, r === mf ? mc : 0);
      for (let k = 0; k <= fin; k++) {
        if (c === cols && (k < fin || (r === this.fila && k === this.col) || (r === mf && k === mc))) { f++; T.llegar(f); c = 0; }
        if (r === this.fila && k === this.col) cur = [f, c];
        if (r === mf && k === mc) mar = [f, c];
        if (k < fin) T.celdas[T.celda(f, c++)] = this.celdas[o + k];
      }
      if (n === C0) continue;
      if (r < this.alto) { f++; T.llegar(f); c = 0; }
    }
    const sigue = (p) => { p[1]++; if (p[1] >= cols) { p[0]++; p[1] = 0; T.llegar(p[0]); } };
    if (this.flags & 1) sigue(cur);
    if (this.marca & 1) sigue(mar);
    if (cur[0] >= bas + vis || this.fila + 1 >= this.base + V0) bas = Math.max(0, cur[0] + 1 - vis);
    Object.assign(T, { fila: cur[0], col: cur[1], base: bas, attr: this.attr, flags: this.flags & ~1, marca: (((mar[0] & 0x1fffff) << 11) | (mar[1] << 1)) >>> 0 });
    return T;
  }
  // una entrada de la cola: bytes (tipo 0/1), el prompt (2), limpiar (3) o la línea que se escribe (4)
  escribir(b, tipo = 1) {
    this.esc = 0; this.need = 0;
    if (tipo === 3) {
      this.celdas.fill(0);
      this.fila = 0; this.col = 0; this.base = 0; this.alto = 0; this.flags = 0; this.attr = 0; this.marca = 0;
      return;
    }
    if (typeof b === 'string') b = aBytes(b);
    const a0 = this.attr, f0 = this.flags & 2;
    if (tipo === 4) { this.alPrompt(); this.cur = null; }
    const ini = tipo === 4 ? 0 : this.corte(b);
    if (ini > 0) {
      this.col = 0; this.flags &= ~1; this.fila += this.FILAS + 1; this.llegar(this.fila);
      if (this.fila >= this.base + this.VIS) this.base = this.fila + 1 - this.VIS;
    }
    for (let i = ini; i < b.length; i++) this.byte(b[i], tipo);
    if (this.need > 0) { this.poner(0xfffd); this.need = 0; }
    if (tipo === 2) this.marcar();
    if (tipo === 4) {
      if (this.cur) { [this.fila, this.col] = this.cur; this.flags &= ~1; this.base = Math.min(this.base, this.fila); }
      this.attr = a0; this.flags = (this.flags & ~2) | f0;
    }
  }
}
