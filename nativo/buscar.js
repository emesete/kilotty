// Buscar un texto en las pantallas de todas las sesiones a la vez, en la GPU (buscar.wgsl), y su sección del panel.
//   const B = new Buscador(nat.P);
//   await B.buscar('error') → { ids: [3, 7], veces: 12, ultima: Uint32Array (fila absoluta + 1), ms }   null: nada que buscar
//   await B.filasDe(3) → las filas absolutas de la sesión 3 donde sale, de abajo arriba
// Sin mayúsculas en el texto, da igual cómo esté escrito; con alguna, tiene que ser igual (como en less -i).
import { esperarGPU } from './esperar.js';

const $ = (id) => document.getElementById(id);
export const LARGO = 64;   // letras, como en buscar.wgsl

export class Buscador {
  constructor(P) { this.P = P; }
  async preparar() {
    const { P } = this, dev = P.dev, S = GPUBufferUsage;
    const code = await (await fetch(new URL('buscar.wgsl', import.meta.url))).text();
    const module = dev.createShaderModule({ code });
    const errs = (await module.getCompilationInfo()).messages.filter((x) => x.type === 'error');
    if (errs.length) throw new Error(errs.map((x) => `buscar.wgsl:${x.lineNum}: ${x.message}`).join('\n'));
    this.pipe = await dev.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'buscar', constants: { COLS: P.cols, FILAS: P.filas } } });
    this.pal = Math.ceil(P.cols / 32);
    this.uni = dev.createBuffer({ size: 16 + 4 * LARGO, usage: S.UNIFORM | S.COPY_DST });
    this.marcas = dev.createBuffer({ size: P.n * 8 + P.n * P.filas * this.pal * 4, usage: S.STORAGE | S.COPY_SRC | S.COPY_DST });   // 40 MB como mucho
    this.leerB = dev.createBuffer({ size: Math.max(P.n * 8, P.filas * this.pal * 4), usage: S.MAP_READ | S.COPY_DST });
    this.bg = dev.createBindGroup({ layout: this.pipe.getBindGroupLayout(0), entries: [P.celdas, P.est, this.uni, this.marcas].map((buffer, binding) => ({ binding, resource: { buffer } })) });
  }
  // un trozo de las marcas, de vuelta. De uno en uno: el búfer es el mismo
  _leer(enc, desde, tam) {
    const p = (this.cola ?? Promise.resolve()).catch(() => {}).then(async () => {
      const e = enc();
      e.copyBufferToBuffer(this.marcas, desde, this.leerB, 0, tam);
      this.P.dev.queue.submit([e.finish()]);
      await esperarGPU(this.P.dev, this.leerB.mapAsync(GPUMapMode.READ, 0, tam));
      const u = new Uint32Array(this.leerB.getMappedRange(0, tam)).slice();
      this.leerB.unmap();
      return u;
    });
    this.cola = p;
    return p;
  }
  async buscar(texto) {
    const letras = [...texto.normalize('NFC')].slice(0, LARGO).map((c) => c.codePointAt(0));
    if (!texto.trim()) return null;
    await (this.lista ??= this.preparar());
    const { P } = this, dev = P.dev, t0 = performance.now();
    const u = new Uint32Array(4 + LARGO);
    u.set([P.n, letras.length, /[A-ZÀ-ÖØ-Þ]/.test(texto) ? 1 : 0]); u.set(letras, 4);
    const r = await this._leer(() => {
      dev.queue.writeBuffer(this.uni, 0, u);
      const enc = dev.createCommandEncoder();
      enc.clearBuffer(this.marcas);
      const pass = enc.beginComputePass();
      pass.setPipeline(this.pipe); pass.setBindGroup(0, this.bg); pass.dispatchWorkgroups(Math.ceil(P.n * P.filas / 64)); pass.end();
      return enc;
    }, 0, P.n * 8);
    const ids = [], ultima = new Uint32Array(P.n);
    let veces = 0;
    for (let s = 0; s < P.n; s++) if (r[2 * s]) { ids.push(s); veces += r[2 * s]; ultima[s] = r[2 * s + 1]; }
    return { ids, veces, ultima, ms: performance.now() - t0 };
  }
  async filasDe(s) {
    const { P, pal } = this, p = await P.leer(s), F = P.filas, tam = F * pal * 4;
    const u = await this._leer(() => P.dev.createCommandEncoder(), P.n * 8 + s * tam, tam), l = [];
    for (let f = p.alto; f >= 0 && f > p.alto - F; f--) if (u.subarray((f % F) * pal, (f % F + 1) * pal).some((x) => x)) l.push(f);
    return l;
  }
}

// La sección del panel. pantalla(): nat.P; hallar(marcas | null, ids): el muro y el mapa; ir(s, fila): entrar en s y ver esa fila;
// await viendo(): { s, fila } de arriba de la sesión en la que se está, o null; elegir(ids): escribir solo en esas
export function prepararBusqueda({ n, pantalla, hallar, ir, viendo, elegir, fallo }) {
  const i = $('buscar');
  i.maxLength = LARGO;
  let B = null, r = null, corre = false, otra = false, visto = -1, ms = 0, luego = 0;
  const boton = (t, f, titulo) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'ficha accion'; b.textContent = t; b.title = titulo; b.onclick = f; return b; };
  const veces = (k) => `${k} ${k === 1 ? 'time' : 'times'}`;
  function pintar() {
    $('hallado').textContent = !r ? '' : !r.ids.length ? (n === 1 ? 'Not found' : 'Not found in any') : `${n === 1 ? '' : `In ${r.ids.length} of ${n} sessions, `}${veces(r.veces)} · ${ms < 10 ? ms.toFixed(1) : Math.round(ms)}\u00a0ms`;
    const l = !r ? [] : [boton('Clear', limpiar, 'Esc')];
    if (r?.ids.length) {
      l.unshift(boton('Next', () => siguiente(1), 'F3 or Enter; hold Shift for the previous one'));
      if (n > 1) l.splice(1, 0, boton(`Type to ${r.ids.length === 1 ? 'that one' : `those ${r.ids.length}`}`, () => elegir(r.ids), 'Choose them: what you type will go only to them'));
    }
    const con = document.activeElement?.closest('#baccion') && [...$('baccion').children].indexOf(document.activeElement);
    $('baccion').replaceChildren(...l);
    if (typeof con === 'number') l[Math.min(con, l.length - 1)]?.focus();
  }
  // nueva: el texto ha cambiado (si no, es que han cambiado las pantallas, y el tiempo que se enseña es el de antes)
  async function buscar(nueva) {
    if (corre) { otra ||= nueva; return; }
    corre = true;
    try {
      do {
        nueva ||= otra; otra = false;
        const P = pantalla(), t = i.value;
        visto = P.cambios;
        B ??= new Buscador(P);
        const x = await B.buscar(t);
        if (t !== i.value) { otra = true; continue; }
        if (nueva && x) ms = x.ms;
        r = x;
        luego = performance.now() + 8 * (x?.ms ?? 0);   // al ponerla al día, como mucho un octavo del tiempo de la GPU
        hallar(r && B.marcas, r?.ids);
        pintar();
      } while (otra);
    } catch (e) { r = null; fallo(e); }
    corre = false;
  }
  function limpiar() { i.value = ''; buscar(true); $('teclado').focus(); }
  setInterval(() => { if (r && !corre && !document.hidden && performance.now() > luego && pantalla().cambios !== visto) buscar(false); }, 250);

  // la siguiente sesión donde sale, en su última vez; si solo sale en una, hacia arriba en su historia
  async function siguiente(paso) {
    if (!r?.ids.length) return;
    const l = r.ids, v = await viendo(), aqui = document.activeElement === i;
    if (l.length === 1 && v?.s === l[0]) {
      const f = await B.filasDe(l[0]);
      ir(l[0], (paso > 0 ? f.find((x) => x < v.fila) : f.findLast((x) => x >= v.fila + pantalla().vis)) ?? (paso > 0 ? f[0] : f.at(-1)) ?? 0);
    } else {
      const s = paso > 0 ? l.find((x) => x > (v?.s ?? -1)) ?? l[0] : l.findLast((x) => x < (v?.s ?? n)) ?? l.at(-1);
      ir(s, r.ultima[s] - 1);
    }
    if (aqui) i.focus();   // entrar en una sesión lleva el teclado a ella
  }
  i.addEventListener('input', () => buscar(true));
  i.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); limpiar(); }
    if (e.key === 'Enter' || e.key === 'F3') { e.preventDefault(); siguiente(e.shiftKey ? -1 : 1); }
  });
  return { siguiente, limpiar, activa: () => !!r, abrir() { i.focus(); i.select(); } };
}
