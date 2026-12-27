// Motor de las órdenes nativas (docs/architecture.md): la memoria de la GPU, los núcleos de nativo.wgsl y
// los lotes. Un lote junta lo que piden todas las sesiones en una ronda: los trabajos de cada orden van
// juntos (un grupo) y todo sale en un solo envío a la GPU. Después se leen de una vez las longitudes de
// las salidas y los códigos de salida.

import { envolver, podador, acotar } from './envolver.js';
import { esperarGPU } from './esperar.js';
import { contar } from './tarjeta.js';

export const JW = 16, JS = 40, NONE = 0xffffffff, CH = 256, BLK = 1024;
export const J_ST = 10;
const MAXJOBS = 1 << 18;   // trabajos por ronda (antes 32768: con 32768 sesiones no cabía una tubería de 2 etapas)
const ARGS0 = MAXJOBS * JW;              // en `job`, después de las cabeceras: los argumentos
const ARGSW = 16 << 20;
const NDESC = 1 << 19;    // descriptores (antes 65536)
const UNI = 256, MAXPASOS = 32768;   // pasos por ronda (antes 8192: con mucha memoria de ficheros, sort en muchos viajes no cabía)
// Los que llevan dentro la máquina de awk: ~12 s cada uno con el compilador de D3D12 (los demás, menos de 1)
const LENTOS = new Set(['awk_rng', 'awk_l', 'awk_fin', 'awk_seq']);
const NUCLEOS = ['prep', 'nlcount', 'lstarts', 'scanj', 'gather', 'cat_segs', 'headtail', 'wc_count', 'wc_fmt',
  'grep_l', 'grep_fin', 'sort_keys', 'sort_args', 'sort_local', 'sort_glob', 'sort_segs', 'uniq_flags',
  'uniq_scatter', 'uniq_segs', 'cut_l', 'tr_map', 'tr_chunk', 'seq_gen', 'urand', 'md5', 'sha256', 'pasos', 'copiar',
  'sl_prep', 'seg_compact', 'sed_rng', 'rng_scan', 'sed_l', 'awk_prep', 'awk_rng', 'awk_l', 'awk_red',
  'awk_talloc', 'awk_tcrece', 'awk_tcero', 'awk_tab', 'awk_tfin', 'awk_fin', 'juntar', 'tac_l', 'catn_l', 'rev_o', 'grepo_l', 'nl_flags', 'nl_l', 'awk_seq', 'leer_junto', 'grepx_l', 'fold_l', 'paste_l', 'col_prep', 'col_w', 'col_l', 'awk_tset', 'b64e_prep', 'b64e'];
const J_SEGC = 17;
// Resúmenes, gzip y base64 -d: otro módulo, con nat-base.wgsl delante (su interfaz sobre la memoria de
// nativo) y nat.wgsl detrás. Compila en segundo plano.
const FAMILIAS = ['resumen'];
const NAT = ['n_hash', 'n_cksum', 'n_b64d', 'n_gunzip_prep', 'n_gunzip', 'n_gunzip_fin', 'n_gzp_prep', 'n_gzp_lz', 'n_gzp_huf', 'n_gzp_jun', 'n_gzp_cod'];
const CON_IND = new Set(['sort_args', 'pasos']);   // escriben en `ind` (grupo 1)
const IND_TROZOS = 2000, IND_PALABRAS = 2001, IND_SALIDA = 2002, IND_PLANO = 2003;
// Los núcleos que se lanzan con los tamaños que calcula la GPU: van envueltos (envolver.js) y se lanzan
// directos, sin dispatchWorkgroupsIndirect (en Linux/Vulkan cada indirecto cuesta ~0,6 ms de validación).
// Uno que falte aquí sigue funcionando, por el camino indirecto de antes.
// (awk_rng no: envuelto, el compilador de Vulkan de NVIDIA se cae; va por el camino indirecto)
const INDIRECTOS = ['awk_fin', 'awk_l', 'awk_tab', 'awk_tcero', 'awk_tset', 'catn_l', 'col_l', 'col_w', 'cut_l',
  'fold_l', 'gather', 'grep_l', 'grepo_l', 'grepx_l', 'lstarts', 'nlcount', 'nl_flags', 'nl_l', 'paste_l', 'rev_o',
  'sed_l', 'sed_rng', 'seg_compact', 'sort_glob', 'sort_keys', 'sort_local', 'sort_segs', 'tac_l', 'tr_chunk', 'tr_map',
  'uniq_flags', 'uniq_scatter', 'uniq_segs', 'wc_count', 'b64e', 'n_gzp_cod', 'n_gzp_huf', 'n_gzp_lz'];
// Cuántos grupos lanzar como mucho por paso envuelto (entre todos los trabajos); si hacen falta más, cada grupo
// da más vueltas. Con 4 M (sin vueltas casi nunca) el awk de contar palabras iba 6 veces más rápido con 256×1 MB,
// pero en pruebas.html?n=256 el proceso de la GPU se cayó en un awk ('$1 > 19990'): se queda en 8192, lo probado
const OBJ_GRUPOS = Number(new URLSearchParams(globalThis.location?.search ?? '').get('obj') ?? 8192);   // ?obj=1: todo en vueltas (para probar)

const al16 = (n) => Math.ceil(n / 16) * 16;

// El montón: trozos del búfer para ficheros y tuberías, alineados a 16 bytes
class Monton {
  constructor(desde, hasta) { this.libres = [[desde, hasta - desde]]; this.usado = new Map(); this.total = hasta - desde; this.ocupado = 0; this.num = 0; this.serie = new Map(); }   // serie: qué número de encargo ocupa cada sitio (guardar.js)
  pedir(n) {
    n = al16(Math.max(n, 16));
    for (let i = 0; i < this.libres.length; i++) {
      const [o, t] = this.libres[i];
      if (t < n) continue;
      if (t === n) this.libres.splice(i, 1); else this.libres[i] = [o + n, t - n];
      this.usado.set(o, n);
      this.serie.set(o, ++this.num);
      this.ocupado += n;
      return o;
    }
    return -1;
  }
  // Empezar con estos sitios ya cogidos ([[desde, bytes]…]): los ficheros guardados vuelven a donde estaban
  reservar(sitios) {
    const [ini] = this.libres[0], fin = ini + this.total;
    this.libres = []; this.usado.clear(); this.serie.clear(); this.ocupado = 0;
    let p = ini;
    for (const [o, b] of [...sitios].sort((x, y) => x[0] - y[0])) {
      const n = al16(Math.max(b, 16));
      if (o < p || o + n > fin) throw new Error('what was saved does not fit in memory');
      if (o > p) this.libres.push([p, o - p]);
      this.usado.set(o, n); this.serie.set(o, ++this.num); this.ocupado += n;
      p = o + n;
    }
    if (p < fin) this.libres.push([p, fin - p]);
  }
  soltar(o) {
    const n = this.usado.get(o);
    if (n === undefined) return;
    this.usado.delete(o);
    this.ocupado -= n;
    this.devolver(o, n);
  }
  devolver(o, n) {
    let i = 0, j = this.libres.length;   // el primer hueco libre que empieza después de o (bisección)
    while (i < j) { const k = (i + j) >> 1; if (this.libres[k][0] < o) i = k + 1; else j = k; }
    this.libres.splice(i, 0, [o, n]);
    // juntar con los vecinos
    if (i + 1 < this.libres.length && this.libres[i][0] + this.libres[i][1] === this.libres[i + 1][0]) {
      this.libres[i][1] += this.libres[i + 1][1]; this.libres.splice(i + 1, 1);
    }
    if (i > 0 && this.libres[i - 1][0] + this.libres[i - 1][1] === this.libres[i][0]) {
      this.libres[i - 1][1] += this.libres[i][1]; this.libres.splice(i, 1);
    }
  }
  recortar(o, nuevo) {   // quedarse con los primeros `nuevo` bytes
    const n = this.usado.get(o);
    nuevo = al16(Math.max(nuevo, 16));
    if (n === undefined || nuevo >= n) return n ?? 0;
    this.usado.set(o, nuevo);
    this.ocupado -= n - nuevo;
    this.devolver(o + nuevo, n - nuevo);
    return nuevo;
  }
}

export class Motor {
  // La memoria: ficheros (montonFrac), tuberías (tuboFrac) y, lo que queda, memoria de trabajo (antes 30/45/25:
  // con 50/32/18 las órdenes tardan lo mismo; si algo no cabe, hace más rondas.)
  // esperar: false → vuelve sin esperar a que compilen los núcleos (la terminal se usa al momento; enviar() y
  // leer() esperan a los que usan). Las páginas que miden esperan a los corrientes (por defecto).
  static async crear({ memBytes = 2 ** 31, montonFrac = 0.5, tuboFrac = 0.32, esperar = true } = {}) {
    const T0 = performance.now();
    const adapter = await navigator.gpu.requestAdapter();
    const l = adapter.limits;
    const device = await adapter.requestDevice({ requiredLimits: {
      maxStorageBufferBindingSize: l.maxStorageBufferBindingSize, maxBufferSize: l.maxBufferSize,
      maxComputeWorkgroupStorageSize: l.maxComputeWorkgroupStorageSize } });   // gzip -c: su tabla hash, en memoria compartida
    contar(device);
    const m = new Motor();
    m.device = device;
    m.info = adapter.info;
    const bytes = Math.floor(Math.min(l.maxStorageBufferBindingSize, l.maxBufferSize, memBytes) / 16) * 16;
    const monton = Math.floor(bytes * montonFrac / 16) * 16;
    const tubo = Math.floor(bytes * tuboFrac / 16) * 16;
    Object.assign(m, { bytes, montonBytes: monton, tuboBytes: tubo, trabajoBytes: bytes - monton - tubo, scr0: monton + tubo });
    m.monton = new Monton(320, monton);   // antes: los bytes 0..255 y los colores de grep
    device.pushErrorScope('out-of-memory');
    const B = (size, usage) => device.createBuffer({ size, usage });
    const S = GPUBufferUsage;
    m.mem = B(bytes, S.STORAGE | S.COPY_SRC | S.COPY_DST);
    m.job = B((ARGS0 + ARGSW) * 4, S.STORAGE | S.COPY_DST);
    m.jst = B(MAXJOBS * JS * 4, S.STORAGE | S.COPY_SRC | S.COPY_DST);
    m.ctl = B((64 + MAXJOBS * 4) * 4, S.STORAGE | S.COPY_SRC | S.COPY_DST);
    m.dscB = B(NDESC * 16, S.STORAGE | S.COPY_SRC | S.COPY_DST);
    m.uni = B(UNI * MAXPASOS, S.UNIFORM | S.COPY_DST);
    m.ind = B(32768, S.STORAGE | S.INDIRECT | S.UNIFORM);
    m.tabBytes = Math.floor(Math.min(l.maxStorageBufferBindingSize, bytes / 4) / 16) * 16;
    m.tab = B(m.tabBytes, S.STORAGE);   // las tablas de awk (a[k] += …): sumas atómicas
    m.leerB = B(NDESC * 16 + MAXJOBS * JS * 4 + 1024, S.MAP_READ | S.COPY_DST);   // se llena y se lee solo lo que se usa
    const err = await device.popErrorScope();
    if (err) throw new Error('Not enough GPU memory for ' + (bytes / 2 ** 30).toFixed(1) + ' GB: ' + err.message);
    // los colores de grep, para grepo_l: en 256 el de lo que encaja; en 268 el final, y detrás los dos puntos; en 292
    // el del número de línea, y en 300 el del nombre
    const K = new Uint8Array(64), poner = (o, t) => K.set(new TextEncoder().encode(t), o);
    poner(0, '\x1b[01;31m\x1b[K'); poner(12, '\x1b[m\x1b[K\x1b[36m\x1b[K:\x1b[m\x1b[K'); poner(36, '\x1b[32m\x1b[K'); poner(44, '\x1b[35m\x1b[K');
    device.queue.writeBuffer(m.mem, 256, K);
    // los bytes 0..255 valen 0..255
    device.queue.writeBuffer(m.mem, 0, Uint8Array.from({ length: 256 }, (_, i) => i));

    const T1 = performance.now();
    // Los dos módulos: el de siempre y el de nat-base.wgsl, resumen.wgsl y nat.wgsl
    const nombresNat = ['nat-base.wgsl', ...FAMILIAS.map((f) => `${f}.wgsl`), 'nat.wgsl'];
    const [crudo, ...partesNat] = await Promise.all(['nativo.wgsl', ...nombresNat].map(async (f) => (await fetch(new URL(f, import.meta.url))).text()));
    const indirecto = new URLSearchParams(globalThis.location?.search ?? '').has('indirecto');   // ?indirecto: como antes
    m.envueltos = new Set();
    const preparar = (codigo) => {   // → (núcleo) → su WGSL, solo con lo que usa (envolver.js)
      if (!indirecto) { const r = envolver(codigo, INDIRECTOS); codigo = r.code; for (const e of r.envueltos) m.envueltos.add(e); }
      return Object.assign(podador(codigo), { conTope: podador(acotar(codigo)) });
    };
    const podar = preparar(crudo), podarNat = preparar(partesNat.join('\n'));
    const dondeNat = (l) => { for (let i = 0; i < partesNat.length; i++) { const n = partesNat[i].split('\n').length; if (l <= n) return `${nombresNat[i]}:${l}`; l -= n; } return `?:${l}`; };
    const T2 = performance.now();
    const st = (n, ro = false) => ({ binding: n, visibility: GPUShaderStage.COMPUTE, buffer: { type: ro ? 'read-only-storage' : 'storage' } });
    const bgl0 = device.createBindGroupLayout({ entries: [st(0), st(1, true), st(2), st(3), st(4),
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 48 } }, st(6)] });
    const bgl1 = device.createBindGroupLayout({ entries: [st(0)] });
    const bgl1u = device.createBindGroupLayout({ entries: [{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } }] });
    const lay0 = device.createPipelineLayout({ bindGroupLayouts: [bgl0] });
    const lay1 = device.createPipelineLayout({ bindGroupLayouts: [bgl0, bgl1] });
    const lay1u = device.createPipelineLayout({ bindGroupLayouts: [bgl0, bgl1u] });
    const layDe = (e) => (CON_IND.has(e) ? lay1 : m.envueltos.has(e) ? lay1u : lay0);
    const constants = { SCR0: (monton + tubo) / 4, SCR1: bytes / 4, AR0: monton, AR1: monton + tubo, TABW: m.tabBytes / 4 };
    // Cada núcleo se compila aparte, con su módulo podado, y una sola vez. Cada orden espera solo a los
    // suyos (enviar(), leer()) y, si nadie los había pedido, los pide
    m.p = {};
    const deNat = new Set(NAT), pedidos = new Map();
    const compilar = async (e) => {
      const module = device.createShaderModule({ code: (deNat.has(e) ? podarNat : LENTOS.has(e) ? podar.conTope : podar)(e) });
      try { m.p[e] = await device.createComputePipelineAsync({ layout: layDe(e), compute: { module, entryPoint: e, constants } }); }
      catch (err) {
        const ms = (await module.getCompilationInfo()).messages.filter((x) => x.type === 'error');
        throw new Error(ms.length ? ms.map((x) => `${deNat.has(e) ? dondeNat(x.lineNum) : 'nativo.wgsl:' + x.lineNum}: ${x.message}`).join('\n') : `${e}: ${err.message}`);
      }
      m.alCompilar?.();
    };
    m.pedir = (e) => { let r = pedidos.get(e); if (!r) { r = compilar(e); pedidos.set(e, r); } return r; };
    // Por adelantado: los corrientes (listos), y cuando acaban, los pesados de awk (lentos) y los de nat.wgsl (nat)
    const t0 = performance.now(), corrientes = NUCLEOS.filter((e) => !LENTOS.has(e));
    m.listos = Promise.all(corrientes.map(m.pedir)).then(() => { m.compilar = performance.now() - t0; });
    m.listos.catch((e) => console.error('kernels:', e.message));
    // (de dos en dos: a la vez se estorban; primero los que usan casi todas las líneas con awk)
    const primero = m.listos.then(() => Promise.all(['awk_l', 'awk_seq'].map(m.pedir)));
    m.lentos = primero.then(() => Promise.all([...LENTOS].map(m.pedir))).then(() => { m.compilarTodo = performance.now() - t0; });
    m.lentos.catch((e) => console.error('awk kernels:', e.message));
    m.nat = primero.then(() => Promise.all(NAT.map(m.pedir)));
    m.nat.catch((e) => console.error('nat:', e.message));
    m.progreso = () => ({ hechos: corrientes.filter((e) => m.p[e]).length, total: corrientes.length });
    m.bg0 = device.createBindGroup({ layout: bgl0, entries: [m.mem, m.job, m.jst, m.ctl, m.dscB].map((buffer, binding) => ({ binding, resource: { buffer } }))
      .concat([{ binding: 5, resource: { buffer: m.uni, size: 48 } }, { binding: 6, resource: { buffer: m.tab } }]) });
    m.bg1 = device.createBindGroup({ layout: bgl1, entries: [{ binding: 0, resource: { buffer: m.ind } }] });
    m.bg1u = device.createBindGroup({ layout: bgl1u, entries: [{ binding: 1, resource: { buffer: m.ind } }] });

    // Flujos (ficheros y tuberías): byte, longitud, capacidad. El 0 es el vacío.
    m.dsc = new Uint32Array(NDESC * 4);
    m.libresD = [];
    for (let i = NDESC - 1; i >= 1; i--) m.libresD.push(i);
    m.jobs = new Uint32Array(ARGS0 + ARGSW);
    m.unis = new Uint32Array(UNI * MAXPASOS / 4);
    m.gpuMs = 0;
    m.esperaMs = 0;   // lo que las órdenes han esperado a que compilen sus núcleos (una vez cada uno)
    m.altoD = 0;   // el descriptor más alto que se ha usado: solo esos van y vuelven en cada envío
    m.arranque = { dispositivo: T1 - T0, wgsl: T2 - T1, resto: performance.now() - T2 };
    if (esperar) await m.listos;
    m.arranque.total = performance.now() - T0;
    return m;
  }

  // ---- flujos
  tubo() {   // uno nuevo en las tuberías: el sitio lo coge la GPU cuando sabe cuánto ocupa
    if (!this.libresD.length) return null;
    const d = this.libresD.pop();
    if (d > this.altoD) this.altoD = d;
    const o = d * 4, D = this.dsc;
    D[o] = 0; D[o + 1] = 0; D[o + 2] = 0; D[o + 3] = 1;
    return d;
  }
  enTubo(d) { return d && (this.dsc[d * 4 + 3] & 1) !== 0; }
  flujo(cap) {   // uno nuevo con sitio para `cap` bytes; null si no cabe
    if (!this.libresD.length) return null;
    let off = 0;
    if (cap > 0) { off = this.monton.pedir(cap); if (off < 0) return null; }
    const d = this.libresD.pop();
    if (d > this.altoD) this.altoD = d;
    this.dsc.set([off, 0, cap > 0 ? al16(cap) : 0, 0], d * 4);
    return d;
  }
  // Un descriptor para un sitio que ya se tiene (un trozo de un bloque, shell.js); se suelta con soltarD
  flujoEn(off, len, cap) {
    if (!this.libresD.length) return null;
    const d = this.libresD.pop();
    if (d > this.altoD) this.altoD = d;
    const o = d * 4, D = this.dsc;
    D[o] = off; D[o + 1] = len; D[o + 2] = cap; D[o + 3] = 0;
    return d;
  }
  soltarD(d) { if (!d) return; const o = d * 4, D = this.dsc; D[o] = 0; D[o + 1] = 0; D[o + 2] = 0; D[o + 3] = 0; this.libresD.push(d); }
  // un flujo en un sitio del montón ya reservado (monton.reservar); se suelta con soltar
  flujoGuardado(off, len) {
    const d = this.flujoEn(off, len, al16(Math.max(len, 16)));
    if (d === null) throw new Error('no descriptors left');
    return d;
  }
  darSitio(d, cap) {   // a un flujo vacío sin sitio todavía
    if (cap <= 0) return true;
    const off = this.monton.pedir(cap);
    if (off < 0) return false;
    this.dsc.set([off, 0, al16(cap), 0], d * 4);
    return true;
  }
  soltar(d) {
    if (!d) return;
    if (this.dsc[d * 4 + 2]) this.monton.soltar(this.dsc[d * 4]);
    this.dsc.fill(0, d * 4, d * 4 + 4);
    this.libresD.push(d);
  }
  // un flujo de las tuberías: su sitio no es del montón (lo cogió la GPU en las tuberías), no hay que buscarlo
  soltarTubo(d) {
    if (!d) return;
    const o = d * 4, D = this.dsc;
    if (!(D[o + 3] & 1)) { this.soltar(d); return; }
    D[o] = 0; D[o + 1] = 0; D[o + 2] = 0; D[o + 3] = 0;
    this.libresD.push(d);
  }
  recortar(d) {   // un fichero ya escrito: devolver lo que sobra
    if (!d || !this.dsc[d * 4 + 2]) return;
    const len = this.dsc[d * 4 + 1];
    if (len === 0) { this.monton.soltar(this.dsc[d * 4]); this.dsc[d * 4] = 0; this.dsc[d * 4 + 2] = 0; return; }
    this.dsc[d * 4 + 2] = this.monton.recortar(this.dsc[d * 4], len);
  }
  len(d) { return d ? this.dsc[d * 4 + 1] : 0; }
  cap(d) { return d ? Math.max(this.dsc[d * 4 + 1], this.dsc[d * 4 + 2]) : 0; }

  lote() { return new Lote(this); }

  // Los núcleos que hacen falta, compilados (m.esperando: los que faltan, para decirlo en la página)
  async conNucleos(nombres) {
    const faltan = [...new Set(nombres)].filter((e) => !this.p[e]);
    if (!faltan.length) return;
    const t0 = performance.now();
    this.esperando = faltan; this.alCompilar?.();
    try { await Promise.all(faltan.map(this.pedir)); } finally { this.esperando = null; this.esperaMs += performance.now() - t0; this.alCompilar?.(); }
  }

  // Leer trozos del montón: [{d, desde, hasta}] → Uint8Array por trozo. Los pequeños (muchas sesiones)
  // los junta la GPU en la memoria de trabajo y se leen de una vez; los grandes, cada uno con su copia.
  async leer(trozos) {
    if (!trozos.length) return [];
    await this.conNucleos(['juntar']);
    const pos = []; let total = 0, nChicos = 0, tChicos = 0;
    for (const t of trozos) {
      const off = this.dsc[t.d * 4];
      const a = (off + t.desde) & ~3, b = Math.ceil((off + t.hasta) / 4) * 4;
      const chico = b - a <= 16388;   // lo que se ve en pantalla (VISTA) cabe
      if (chico) { nChicos++; tChicos += b - a; }
      pos.push({ a, b, dentro: off + t.desde - a, n: t.hasta - t.desde, en: 0, chico });
    }
    const juntar = nChicos >= 64 && tChicos <= this.trabajoBytes && nChicos * 3 <= ARGSW;
    for (const p of pos) if (juntar && p.chico) { p.en = total; total += p.b - p.a; }
    const finChicos = total;
    for (const p of pos) if (!(juntar && p.chico)) { p.en = total; total += p.b - p.a; }
    if (!this.leer2 || this.leer2.size < total) {
      this.leer2?.destroy();
      this.leer2 = this.device.createBuffer({ size: Math.max(total, 1 << 20), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    }
    const enc = this.device.createCommandEncoder();
    if (juntar) {
      const tri = new Uint32Array(nChicos * 3), s0 = this.scr0 >> 2;
      let k = 0, maxW = 0;
      for (const p of pos) if (p.chico) {
        const w = (p.b - p.a) >> 2;
        tri[k * 3] = p.a >> 2; tri[k * 3 + 1] = w; tri[k * 3 + 2] = s0 + (p.en >> 2);
        if (w > maxW) maxW = w;
        k++;
      }
      const q = this.device.queue;
      q.writeBuffer(this.job, ARGS0 * 4, tri);
      const pass = enc.beginComputePass();
      pass.setPipeline(this.p.juntar);
      for (let b = 0, slot = 0; b < nChicos; b += 65535, slot++) {
        const n = Math.min(65535, nChicos - b);
        q.writeBuffer(this.uni, slot * UNI, new Uint32Array([b, n, ARGS0, 0, 0, 0, 0, 0]));
        pass.setBindGroup(0, this.bg0, [slot * UNI]);
        if (maxW) pass.dispatchWorkgroups(Math.ceil(maxW / 64), n);
      }
      pass.end();
      if (finChicos) enc.copyBufferToBuffer(this.mem, this.scr0, this.leer2, 0, finChicos);
    }
    for (const p of pos) if (!(juntar && p.chico) && p.b > p.a) enc.copyBufferToBuffer(this.mem, p.a, this.leer2, p.en, p.b - p.a);
    this.device.queue.submit([enc.finish()]);
    await esperarGPU(this.device, this.leer2.mapAsync(GPUMapMode.READ, 0, Math.ceil(total / 4) * 4 || 4));
    const todo = new Uint8Array(this.leer2.getMappedRange(0, Math.ceil(total / 4) * 4 || 4));
    const res = pos.map((p) => todo.slice(p.en + p.dentro, p.en + p.dentro + p.n));
    this.leer2.unmap();
    return res;
  }
}

// Un envío: los trabajos de todas las sesiones, agrupados por orden. Los pasos por trozo, por palabra y
// por la salida se lanzan con los tamaños que calcula la propia GPU (`pasos`, dispatchWorkgroupsIndirect).
class Lote {
  constructor(m) { Object.assign(this, { m, nj: 0, na: 0, nu: 0, ops: [], escr: [] }); }

  // Trabajos: [{in, out, args (array de u32), w3, w4, w5}] → {base, n, maxIn, maxOut}. Y tramos de bloques
  // (shell.js): las filas r0..r1 del trabajo j, cada una con sus descriptores (los argumentos, una vez)
  grupo(lista, tramos = []) {
    const m = this.m, base = this.nj;
    let total = lista.length;
    for (const T of tramos) total += T.r1 - T.r0;
    if (base + total > MAXJOBS) throw new Error('too many jobs in one round');
    let maxIn = 0, maxOut = 0, estIn = 0;   // estIn: lo que se estima que entra (las tuberías no tienen tamaño hasta que corren)
    lista.forEach((t, k) => {
      if (t.estim > estIn) estIn = t.estim;
      const g = base + k, h = g * JW;
      m.jobs.fill(0, h, h + JW);
      m.jobs[h] = t.in ?? NONE;
      m.jobs[h + 1] = t.out ?? NONE;
      if (t.args) {
        if (this.na + t.args.length > ARGSW) throw new Error('too many arguments in one round');
        m.jobs[h + 2] = ARGS0 + this.na;
        m.jobs.set(t.args, ARGS0 + this.na);
        this.na += t.args.length;
      }
      m.jobs[h + 3] = t.w3 ?? 0; m.jobs[h + 4] = t.w4 ?? 0; m.jobs[h + 5] = t.w5 ?? 0;
      t.g = g;
      if (t.in != null && t.in !== NONE) maxIn = Math.max(maxIn, m.cap(t.in));
      if (t.ins) for (const d of t.ins) maxIn = Math.max(maxIn, m.cap(d));
      if (t.out != null && t.out !== NONE) maxOut = Math.max(maxOut, m.cap(t.out));
    });
    let g = base + lista.length;
    const J = m.jobs, dsc = m.dsc;
    const cap = (d) => (d && d !== NONE ? Math.max(dsc[d * 4 + 1], dsc[d * 4 + 2]) : 0);
    for (const T of tramos) {
      const B = T.B, x = B.tr[T.j], t0 = x.t0, nc = B.nc, D = B.D, G = B.G[T.j], EE = B.E?.[T.j];
      if (EE) for (let r = T.r0; r < T.r1; r++) if (EE[r] > estIn) estIn = EE[r];
      let argp = 0;
      if (t0.args && !x.catArgs) {
        if (this.na + t0.args.length > ARGSW) throw new Error('too many arguments in one round');
        argp = ARGS0 + this.na;
        J.set(t0.args, argp);
        this.na += t0.args.length;
      }
      const in0 = t0.in ?? NONE, out0 = t0.out ?? NONE, w3 = t0.w3 ?? 0, w4 = t0.w4 ?? 0, w50 = t0.w5 ?? 0;
      for (let r = T.r0; r < T.r1; r++, g++) {
        const h = g * JW, o = r * nc;
        J.fill(0, h, h + JW);
        const din = x.cin >= 0 ? D[o + x.cin] : in0, dout = x.cout >= 0 ? D[o + x.cout] : out0;
        J[h] = din; J[h + 1] = dout;
        if (x.catArgs) {
          const a = t0.args;
          if (this.na + a.length > ARGSW) throw new Error('too many arguments in one round');
          const p = ARGS0 + this.na;
          J[p] = a[0];
          for (let i = 1; i < a.length; i++) { const c = x.cargs[i - 1]; const d = c >= 0 ? D[o + c] : a[i]; J[p + i] = d; if (i <= a[0]) { const k = cap(d); if (k > maxIn) maxIn = k; } }
          J[h + 2] = p;
          this.na += a.length;
        } else if (argp) J[h + 2] = argp;
        J[h + 3] = w3; J[h + 4] = x.cw4 >= 0 ? D[o + x.cw4] : w4; J[h + 5] = x.cw5 >= 0 ? D[o + x.cw5] : w50;
        G[r] = g;
        const ki = cap(din); if (ki > maxIn) maxIn = ki;
        if (x.cins && !x.catArgs) for (let i = 0; i < x.cins.length; i++) { const c = x.cins[i]; const k = cap(c >= 0 ? D[o + c] : t0.ins[i]); if (k > maxIn) maxIn = k; }
        const ko = cap(dout); if (ko > maxOut) maxOut = ko;
      }
    }
    this.nj += total;
    // cada grupo empieza con su memoria de trabajo y sus contadores a cero
    this.ops.push({ t: 'c', base, n: total });
    return { base, n: total, maxIn, maxOut, estIn: Math.max(estIn, maxIn) };
  }
  u(g, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0) {
    if (this.nu >= MAXPASOS) throw new Error('too many steps in one round');
    this.m.unis.set([g.base, g.n, a, b, c, d, e, f], this.nu * (UNI / 4));
    return this.nu++;
  }
  // Pasos: por trabajo (x = trabajos), por trozo de la entrada, por palabra o por 32 bytes de la salida
  porTrabajo(k, g, ...a) { this.ops.push({ t: 'd', p: k, s: this.u(g, ...a), x: Math.ceil(g.n / 64), y: 1 }); }
  porTrozo(k, g, ...a) { this.indirecto(k, g, IND_TROZOS, ...a); }
  porPalabra(k, g, ...a) { this.indirecto(k, g, IND_PALABRAS, ...a); }
  porSalida(k, g, ...a) { this.indirecto(k, g, IND_SALIDA, ...a); }
  enPlano(k, g, ...a) { this.indirecto(k, g, IND_PLANO, ...a); }   // id.x: trabajo · ctl[7] + palabra
  // Un paso no puede tener más de 65535 grupos (16,7 MB): con más bytes, varios, y u.a dice en qué palabra empieza cada uno
  porPalabraFija(k, g, bytes) {
    const x = Math.max(1, Math.ceil(bytes / 4 / 64));
    for (let a = 0; a < x; a += 65535) this.ops.push({ t: 'd', p: k, s: this.u(g, a * 64), x: Math.min(65535, x - a), y: g.n });
  }
  pasos(g) { this.ops.push({ t: 'sa', p: 'pasos', s: this.u(g) }); }
  repetir(k, g, veces, ...a) {
    const s = this.u(g, ...a);
    for (let i = 0; i < veces; i++) {
      if (i && i % 2 === 0) this.ops.push({ t: 'corte' });
      this.ops.push({ t: 'd', p: k, s, x: Math.ceil(g.n / 64), y: 1 });
    }
  }
  unoPorGrupo(k, g, ...a) { this.ops.push({ t: 'd', p: k, s: this.u(g, ...a), x: 1, y: g.n }); }
  indirecto(k, g, entrada, ...a) {
    const s = this.u(g, ...a);
    const y = entrada === IND_PLANO ? 1 : g.n;
    if (!this.m.envueltos.has(k) || y > 65535) { this.ops.push({ t: 'i', p: k, s, off: entrada * 12 }); return; }
    this.m.unis[s * (UNI / 4) + 8] = entrada;   // u.ie: de qué entrada de `ind` sale su tamaño
    // cuántos pasos x hará falta (lo sabe la GPU; aquí, una estimación por el tamaño de las entradas)
    const e = g.estIn ?? g.maxIn ?? 0;
    const est = entrada === IND_TROZOS ? e / CH / 64 : entrada === IND_PALABRAS ? e / 4 / 64
      : entrada === IND_SALIDA ? Math.max(g.maxOut ?? 0, 2 * e) / 2048 : entrada === IND_PLANO ? g.n * e / 4 / 64 : e / 32 / 64;
    const x = Math.max(1, Math.min(65535, Math.ceil(est), Math.ceil(OBJ_GRUPOS / y)));
    this.ops.push({ t: 'v', p: k, s, x, y });
  }
  sortArgs(g, cota) { this.ops.push({ t: 'sa', p: 'sort_args', s: this.u(g, cota) }); }
  escribir(d, bytes) { this.escr.push({ d, bytes }); }
  // Salidas que se leen en el mismo envío (sin esperar otra vez a la GPU): [{d, lim, cola}]. Al volver,
  // res.salidas[k] son sus bytes (lim como mucho; con cola, los últimos), o null si hay que leerla aparte
  leerJunto(lista) { this.lj = lista; }

  async enviar() {
    const m = this.m, dev = m.device, q = dev.queue;
    await m.conNucleos([...this.ops.filter((o) => o.p).map((o) => o.p), ...(this.lj?.length ? ['leer_junto'] : [])]);
    // lo que se lee junto: cada salida con su sitio en la memoria de trabajo (cuando han acabado los pasos)
    let lj = null;
    if (this.lj?.length) {
      const n = this.lj.length, tri = new Uint32Array(3 * n), s0 = m.scr0 >> 2;
      let w = 0, maxW = 0;
      for (let k = 0; k < n; k++) {
        const x = this.lj[k], ww = Math.ceil(x.lim / 4) + 1;
        tri[3 * k] = x.d; tri[3 * k + 1] = s0 + w; tri[3 * k + 2] = x.lim | (x.cola ? 0x80000000 : 0);
        w += ww + 3; maxW = Math.max(maxW, ww);
      }
      if (w * 4 <= m.trabajoBytes && this.na + 3 * n <= ARGSW) {
        const a = ARGS0 + this.na;
        m.jobs.set(tri, a);
        this.na += 3 * n;
        const pasos = Math.min(64, Math.ceil(maxW / 64));
        lj = { tri, w, ops: [] };
        for (let b = 0; b < n; b += 65535) lj.ops.push({ p: 'leer_junto', s: this.u({ base: b, n: Math.min(65535, n - b) }, a, pasos), x: pasos, y: Math.min(65535, n - b) });
      }
    }
    if (this.nj) q.writeBuffer(m.job, 0, m.jobs, 0, this.nj * JW);
    if (this.na) q.writeBuffer(m.job, ARGS0 * 4, m.jobs, ARGS0, this.na);
    if (this.nu) q.writeBuffer(m.uni, 0, m.unis, 0, this.nu * (UNI / 4));
    const nd = Math.min(NDESC, m.altoD + 1) * 4;
    q.writeBuffer(m.dscB, 0, m.dsc, 0, nd);
    for (const e of this.escr) {
      const n = Math.ceil(e.bytes.length / 4) * 4;
      if (!n) continue;
      const b = new Uint8Array(n); b.set(e.bytes);
      q.writeBuffer(m.mem, m.dsc[e.d * 4], b);
    }
    // Si la GPU rechaza el envío, que se sepa: si no, se leería lo que quedó de la orden anterior
    dev.pushErrorScope('validation');
    let enc = dev.createCommandEncoder();
    if (this.nj) enc.clearBuffer(m.jst, 0, this.nj * JS * 4);
    enc.clearBuffer(m.ctl, 32, 32);   // lo ocupado de las tuberías: vacías en cada ronda
    let pass = null;
    const cerrar = () => { if (pass) { pass.end(); pass = null; } };
    for (const o of this.ops) {
      if (o.t === 'corte') {   // hasta aquí, un envío: Windows quita la GPU al que pasa de unos 2 s
        cerrar();
        q.submit([enc.finish()]);
        enc = dev.createCommandEncoder();
        continue;
      }
      if (o.t === 'c') {
        cerrar();
        enc.clearBuffer(m.ctl, 0, 32);
        enc.clearBuffer(m.ctl, (64 + o.base * 4) * 4, o.n * 16);
        continue;
      }
      if (!pass) { pass = enc.beginComputePass(); }
      if (o.t === 'sa') {
        pass.setPipeline(m.p[o.p]);
        pass.setBindGroup(0, m.bg0, [o.s * UNI]);
        pass.setBindGroup(1, m.bg1);
        pass.dispatchWorkgroups(1);
        continue;
      }
      pass.setPipeline(m.p[o.p]);
      pass.setBindGroup(0, m.bg0, [o.s * UNI]);
      if (o.t === 'i') pass.dispatchWorkgroupsIndirect(m.ind, o.off);
      else if (o.t === 'v') { pass.setBindGroup(1, m.bg1u); pass.dispatchWorkgroups(o.x, o.y); }
      else pass.dispatchWorkgroups(o.x, o.y);
    }
    cerrar();
    if (lj) {
      const pass = enc.beginComputePass();
      for (const o of lj.ops) { pass.setPipeline(m.p[o.p]); pass.setBindGroup(0, m.bg0, [o.s * UNI]); pass.dispatchWorkgroups(o.x, o.y); }
      pass.end();
      if (!m.leerJ || m.leerJ.size < lj.w * 4) { m.leerJ?.destroy(); m.leerJ = dev.createBuffer({ size: Math.max(lj.w * 4, 1 << 20), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }); }
      enc.copyBufferToBuffer(m.mem, m.scr0, m.leerJ, 0, lj.w * 4);
    }
    cerrar();
    // Lo que vuelve, seguido: los descriptores en uso, los estados de los trabajos y el control
    const offJ = Math.ceil((nd * 4) / 256) * 256, offC = offJ + Math.ceil((this.nj * JS * 4) / 256) * 256, total = offC + 256;
    enc.copyBufferToBuffer(m.dscB, 0, m.leerB, 0, nd * 4);
    if (this.nj) enc.copyBufferToBuffer(m.jst, 0, m.leerB, offJ, this.nj * JS * 4);
    enc.copyBufferToBuffer(m.ctl, 0, m.leerB, offC, 256);
    const t0 = performance.now();
    q.submit([enc.finish()]);
    const rechazo = dev.popErrorScope();
    await esperarGPU(dev, Promise.all([m.leerB.mapAsync(GPUMapMode.READ, 0, total), lj && m.leerJ.mapAsync(GPUMapMode.READ, 0, lj.w * 4)]));
    const mal = await rechazo;
    if (mal) { m.leerB.unmap(); if (lj) m.leerJ.unmap(); throw new Error('the GPU rejected the command: ' + mal.message.split('\n')[0]); }
    m.gpuMs += performance.now() - t0;
    let salidas = null;
    if (this.lj?.length) {
      salidas = new Array(this.lj.length).fill(null);
      if (lj) {
        const W = new Uint32Array(m.leerJ.getMappedRange(0, lj.w * 4));
        const B8 = new Uint8Array(W.buffer, W.byteOffset, W.byteLength);
        const s0 = m.scr0 >> 2;
        for (let k = 0; k < this.lj.length; k++) {
          const o = lj.tri[3 * k + 1] - s0, n = W[o], dentro = W[o + 1], len = W[o + 2];
          if (n < len && !this.lj[k].cola) continue;   // no cabía entera: aparte
          salidas[k] = B8.slice((o + 3) * 4 + dentro, (o + 3) * 4 + dentro + n);
        }
        m.leerJ.unmap();
      }
    }
    const todo = m.leerB.getMappedRange(0, total);
    m.dsc.set(new Uint32Array(todo, 0, nd));
    const jst = new Uint32Array(todo, offJ, this.nj * JS).slice();
    const ctl = new Uint32Array(todo, offC, 64).slice();
    m.leerB.unmap();
    return { jst, ctl, salidas };
  }
}

// ---------------------------------------------------------------- recetas: los pasos de cada orden
//
// Cada una recibe el lote y el grupo de trabajos (todas las sesiones que hacen esa orden en esta ronda).

function lineas(L, g, K = 0, X = 0, d = 0, e = 0) {
  L.porTrabajo('prep', g, 1);
  L.pasos(g);
  L.porTrozo('nlcount', g);
  L.unoPorGrupo('scanj', g, 0, K, X, d, e);
  L.porTrozo('lstarts', g);
}
const salida = (L, g) => { L.unoPorGrupo('scanj', g, 1); L.pasos(g); L.porSalida('gather', g); };

// Las que dejan la salida en las tuberías (la GPU coge el sitio); las demás escriben donde dice el anfitrión
export const EN_TUBO = new Set(['base64', 'base64d', 'gunzip', 'gzip', 'cat', 'head-n', 'head-c', 'grep', 'grep-n', 'sort', 'uniq', 'uniq-c', 'cut', 'tr-map', 'tr-chunk', 'sed', 'awk',
  'tac', 'cat-n', 'rev', 'grep-o', 'nl', 'awk-seq', 'grep-x', 'fold', 'paste', 'column']);

export const RECETAS = {
  cat(L, g) { L.porTrabajo('cat_segs', g); salida(L, g); },
  'head-n'(L, g) { lineas(L, g); L.porTrabajo('headtail', g); L.pasos(g); L.porSalida('gather', g); },
  'head-c'(L, g) { L.porTrabajo('prep', g, 0); L.porTrabajo('headtail', g); L.pasos(g); L.porSalida('gather', g); },
  wc(L, g) { L.porTrabajo('prep', g, 0); L.pasos(g); L.porTrozo('wc_count', g); L.porTrabajo('wc_fmt', g); },
  grep(L, g) { lineas(L, g, 1); L.porTrozo('grep_l', g); L.porTrabajo('grep_fin', g); salida(L, g); },
  'grep-n'(L, g) { lineas(L, g, 2, 3); L.porTrozo('grep_l', g); L.porTrabajo('grep_fin', g); salida(L, g); },
  // fold y column -t: listas de segmentos por trozo (column, con los anchos de las columnas antes)
  fold(L, g) { lineas(L, g, 0); L.porTrabajo('sl_prep', g); L.porTrozo('fold_l', g); L.unoPorGrupo('scanj', g, 3, J_SEGC); L.porTrozo('seg_compact', g); salida(L, g); },
  column(L, g) {
    lineas(L, g, 0); L.porTrabajo('col_prep', g); L.porTrozo('col_w', g);
    L.porTrabajo('sl_prep', g); L.porTrozo('col_l', g); L.unoPorGrupo('scanj', g, 3, J_SEGC); L.porTrozo('seg_compact', g); salida(L, g);
  },
  // paste: los flujos seguidos; por línea, 2 segmentos por operando (separador, campo) y sus separadores
  paste(L, g, trabajos) {
    let K = 2, X = 2;
    for (const t of trabajos) { const nops = t.args[1 + t.args[0]]; if (!(t.w3 & 1)) K = Math.max(K, 2 * nops); X = Math.max(X, nops + 1); }
    lineas(L, g, K, X);
    L.porTrozo('paste_l', g, K, X);
    salida(L, g);
  },
  // grep -A/-B/-C/-H: las marcas, su suma y luego cuatro segmentos por línea («--», nombre, «N:», línea)
  'grep-x'(L, g) { lineas(L, g, 4, 4, 0, 1); L.porTrozo('grep_l', g); L.unoPorGrupo('scanj', g, 4); L.porTrozo('grepx_l', g); L.porTrabajo('grep_fin', g); salida(L, g); },
  'grep-c'(L, g) { lineas(L, g, 0); L.porTrozo('grep_l', g); L.porTrabajo('grep_fin', g); },
  // grep -o: listas de segmentos por trozo, como sed
  'grep-o'(L, g) {
    lineas(L, g, 0);
    L.porTrabajo('sl_prep', g);
    L.porTrozo('grepo_l', g);
    L.porTrabajo('grep_fin', g);
    L.unoPorGrupo('scanj', g, 3, J_SEGC);
    L.porTrozo('seg_compact', g);
    salida(L, g);
  },
  // nl: qué líneas llevan número, cuántas antes de cada una (suma) y el texto
  nl(L, g, trabajos) {
    const X = Math.max(...trabajos.map((t) => t.args[7]));
    lineas(L, g, 2, X, 0, 1);
    L.porTrozo('nl_flags', g);
    L.unoPorGrupo('scanj', g, 4);
    L.porTrozo('nl_l', g);
    salida(L, g);
  },
  sort(L, g, trabajos) {
    lineas(L, g, 1, 0, 1, trabajos.some((t) => t.w3 & 8) ? 4 : 0);   // con claves: sus rangos, 4 palabras por línea
    L.porTrozo('sort_keys', g);
    // cuántas líneas puede haber como mucho (de una tubería no se sabe: hasta 16 M)
    let cota = BLK * 2;
    for (const t of trabajos) { const b = L.m.enTubo(t.in) ? t.cota ?? 2 ** 24 : L.m.len(t.in); while (cota < b) cota *= 2; }
    L.sortArgs(g, cota);
    let e = 0;
    L.indirecto('sort_local', g, e++, 0);
    for (let k = 2 * BLK; k <= cota; k *= 2) {
      for (let j = k / 2; j >= BLK; j /= 2) L.indirecto('sort_glob', g, e++, k, j);
      L.indirecto('sort_local', g, e++, 1, k);
    }
    L.porTrozo('sort_segs', g);
    salida(L, g);
  },
  uniq(L, g) { lineas(L, g, 0, 0, 0, 1); L.porTrozo('uniq_flags', g); L.unoPorGrupo('scanj', g, 2, 1, 0); L.porTrozo('uniq_scatter', g); L.porTrozo('uniq_segs', g); salida(L, g); },
  'uniq-c'(L, g) { lineas(L, g, 0, 0, 0, 1); L.porTrozo('uniq_flags', g); L.unoPorGrupo('scanj', g, 2, 2, 3); L.porTrozo('uniq_scatter', g); L.porTrozo('uniq_segs', g); salida(L, g); },
  cut(L, g, trabajos) {
    const K = 2 * Math.max(...trabajos.map((t) => t.args[3])) + 1;
    lineas(L, g, K);
    L.porTrozo('cut_l', g, 0, K);
    salida(L, g);
  },
  'tr-map'(L, g) { L.porTrabajo('prep', g, 0, 0, 0, 0, 0, 1); L.pasos(g); L.porPalabra('tr_map', g); },
  'tr-chunk'(L, g) { L.porTrabajo('prep', g, 2); L.pasos(g); L.porTrozo('tr_chunk', g); salida(L, g); },
  seq(L, g) { L.porPalabraFija('seq_gen', g, g.maxOut); },
  urand(L, g) { L.porPalabraFija('urand', g, g.maxOut); },
  copiar(L, g) { L.porPalabraFija('copiar', g, g.maxIn); },
  tac(L, g) { lineas(L, g, 1); L.porTrozo('tac_l', g); salida(L, g); },
  'cat-n'(L, g) { lineas(L, g, 2, 3); L.porTrozo('catn_l', g); salida(L, g); },
  rev(L, g) {
    L.porTrabajo('prep', g, 1, 0, 0, 0, 0, 1);   // la salida mide lo que la entrada
    L.pasos(g); L.porTrozo('nlcount', g); L.unoPorGrupo('scanj', g, 0, 0); L.porTrozo('lstarts', g);
    L.porSalida('rev_o', g);
  },
  // sed: las líneas por el guion; cada trozo deja su lista de segmentos (rangos /a/,/b/: antes, su estado)
  sed(L, g, trabajos) {
    lineas(L, g, 0);
    L.porTrabajo('sl_prep', g);
    if (trabajos.some((t) => t.rangos)) { L.porTrozo('sed_rng', g); L.unoPorGrupo('rng_scan', g); }
    L.porTrozo('sed_l', g);
    L.unoPorGrupo('scanj', g, 3, J_SEGC);
    L.porTrozo('seg_compact', g);
    salida(L, g);
  },
  // awk: lo mismo, con la máquina de awk; después, NR y las sumas de cada trabajo (para END)
  awk(L, g, trabajos) {
    lineas(L, g, 0);
    const fin = trabajos.some((t) => t.finGpu) ? 2 : 1;   // 2: el END también en la GPU (más listas)
    L.porTrabajo('sl_prep', g, fin);
    L.porTrabajo('awk_prep', g);
    if (trabajos.some((t) => t.rangos)) { L.porTrozo('awk_rng', g); L.unoPorGrupo('rng_scan', g); }
    // Tablas: con !a[k]++, una primera pasada apunta la primera línea de cada clave
    const tablas = trabajos.some((t) => t.tablas), primeras = trabajos.some((t) => t.primeras);
    const fases = trabajos.some((t) => t.fases);   // NR == FNR {…; next}: la primera pasada, el primer fichero
    // la tabla, pequeña; si se llena, la GPU la rehace grande (tcrece) y vuelve a meter los apuntes
    const meter = () => { L.porTrozo('awk_tab', g, 0); L.porTrabajo('awk_tcrece', g); L.porTrozo('awk_tcero', g, 1); L.porTrozo('awk_tab', g, 1); };
    if (primeras || fases) {
      L.porTrozo('awk_l', g, 1); L.porTrabajo('awk_talloc', g); L.porTrozo('awk_tcero', g, 0); meter();
      if (fases) L.porTrozo('awk_tset', g);   // a[k] = v: el valor de la última línea
    }
    L.porTrozo('awk_l', g, 0);
    L.unoPorGrupo('awk_red', g);
    if (tablas) {
      if (!primeras && !fases) { L.porTrabajo('awk_talloc', g); L.porTrozo('awk_tcero', g, 0); }
      meter();
      if (trabajos.some((t) => t.tuboTabla)) L.unoPorGrupo('awk_tfin', g);
      if (fin === 2) L.porTrozo('awk_fin', g);
    }
    L.unoPorGrupo('scanj', g, 3, J_SEGC, fin);
    L.porTrozo('seg_compact', g, fin);
    salida(L, g);
  },
  // awk con variables que pasan de una línea a otra: un hilo por sesión, todas las líneas en orden y el END
  'awk-seq'(L, g, trabajos) {
    lineas(L, g, 0);
    L.porTrabajo('sl_prep', g, 1);
    L.porTrabajo('awk_prep', g);
    // en K pasos seguidos, cada uno con 1/K de las líneas: como mucho ~8000 bytes por paso. Por una tubería
    // el tamaño es una estimación: al menos 16 pasos (y la GPU no pasa de 4096 líneas por paso)
    const bytes = Math.max(g.maxIn, ...trabajos.map((t) => t.estim ?? 0));
    const tubo = trabajos.some((t) => L.m.enTubo(t.in));
    const K = Math.min(2048, Math.max(tubo ? 16 : 1, Math.ceil(bytes / 8192)));
    L.repetir('awk_seq', g, K, K);   // un envío cada 2 pasos: Windows quita la GPU al que pasa de unos 2 s
    L.pasos(g);
    L.unoPorGrupo('scanj', g, 3, J_SEGC, 1);
    L.porTrozo('seg_compact', g, 1);
    salida(L, g);
  },
  md5(L, g) { L.porTrabajo('md5', g); },
  sha256(L, g) { L.porTrabajo('sha256', g); },
  // los de nat.wgsl
  sha1(L, g) { L.porTrabajo('n_hash', g, 2); },
  sha224(L, g) { L.porTrabajo('n_hash', g, 3); },
  sha384(L, g) { L.porTrabajo('n_hash', g, 5); },
  sha512(L, g) { L.porTrabajo('n_hash', g, 6); },
  cksum(L, g) { L.porTrabajo('n_cksum', g); },
  base64(L, g) { L.porTrabajo('b64e_prep', g); L.pasos(g); L.porPalabra('b64e', g); },   // en paralelo (nativo.wgsl)
  base64d(L, g) { L.porTrabajo('n_b64d', g); },
  // deflate en paralelo (nat.wgsl), por segmentos de 64 KB: los trozos de `pasos` son los segmentos
  gzip(L, g) {
    L.porTrabajo('n_gzp_prep', g); L.pasos(g);
    L.porTrozo('n_gzp_lz', g); L.enPlano('n_gzp_huf', g); L.porTrabajo('n_gzp_jun', g); L.enPlano('n_gzp_cod', g);
  },
  // Pasadas de 16384 vueltas (nat.wgsl): las que hacen falta en el peor caso (todo repetido, ~260 vueltas por byte
  // comprimido), hasta 1024; las que sobran salen al momento
  gunzip(L, g) {
    L.porTrabajo('n_gunzip_prep', g);
    const s = L.u(g), veces = Math.min(1024, Math.ceil(Math.max(g.estIn ?? 0, g.maxIn ?? 0, 4096) * 260 / 16384) + 2);
    for (let i = 0; i < veces; i++) {
      if (i % 8 === 0) L.ops.push({ t: 'corte' });
      L.ops.push({ t: 'd', p: 'n_gunzip', s, x: Math.ceil(g.n / 32), y: 1 });
    }
    L.ops.push({ t: 'corte' });
    L.porTrabajo('n_gunzip_fin', g);
  },
};
