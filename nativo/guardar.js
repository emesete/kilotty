// Guardar y retomar: los ficheros de todas las sesiones, su carpeta, sus variables, alias e historial, en el disco del
// navegador (OPFS), para que recargar o cerrar la página no los pierda. Una carpeta por número de sesiones.
//   const G = await Guardado.abrir(nat);      // G.puede; si no, G.motivo
//   await G.retomar();                         // null si no había nada; antes de la primera orden
//   await G.guardar(() => hayPrisa);           // true si ha quedado guardado; false si se ha dejado a medias
//
// La memoria de los ficheros (el montón de motor.js) va en trozos de 8 MB, tal cual, y al retomar vuelve a los mismos
// sitios. Solo se escriben los trozos que han cambiado, en ficheros nuevos; al final, meta.json, que dice cuáles valen:
// si algo se corta a medias, sigue valiendo lo de antes. Las funciones de la shell no se guardan.

const TROZO = 8 << 20, FORMATO = 1;
const llano = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

// Las listas que se repiten en casi todas las sesiones (historial, variables…), una vez cada una
class Tabla {
  constructor(l = []) { this.l = l; this.m = new Map(); }
  poner(x) { const k = JSON.stringify(x); let i = this.m.get(k); if (i === undefined) { i = this.l.length; this.l.push(x); this.m.set(k, i); } return i; }
}

function vars(sh, id) {
  const r = [];
  for (const [k, v] of sh.globales) {
    if (k === 'HOSTNAME' || k === '_') continue;
    const x = {};
    for (const [c, y] of Object.entries(v)) if (llano(y)) x[c] = y;
    r.push(v.arr instanceof Map ? [k, x, [...v.arr]] : [k, x]);
  }
  return r;
}

export class Guardado {
  static async abrir(nat) {
    const G = new Guardado();
    Object.assign(G, { nat, n: nat.sesiones.length, puede: false, motivo: '', escritos: new Map(), ver: 0, cuando: 0 });
    try {
      if (!navigator.storage?.getDirectory || !navigator.locks) throw new Error('this browser has nowhere to save');
      // Una sola pestaña por carpeta: al recargar, la de antes tarda un momento en soltarla
      const corta = new AbortController(), reloj = setTimeout(() => corta.abort(), 2000);
      const mio = await new Promise((ok) => {
        navigator.locks.request(`kilotty-${G.n}`, { signal: corta.signal }, () => { ok(true); return new Promise(() => {}); }).catch(() => ok(false));
      });
      clearTimeout(reloj);
      if (!mio) { G.motivo = 'another tab is open with these sessions, and that one saves'; return G; }
      const raiz = await navigator.storage.getDirectory();
      G.dir = await (await raiz.getDirectoryHandle('kilotty', { create: true })).getDirectoryHandle(`n${G.n}`, { create: true });
      G.puede = true;
    } catch (e) { G.motivo = e.message ?? String(e); }
    return G;
  }

  async leer(nombre) { try { return await (await this.dir.getFileHandle(nombre)).getFile(); } catch (e) { if (e.name === 'NotFoundError') return null; throw e; } }
  async escribir(nombre, datos) {
    const w = await (await this.dir.getFileHandle(nombre, { create: true })).createWritable();
    try { await w.write(datos); await w.close(); } catch (e) { await w.abort?.().catch(() => {}); throw e; }
  }

  // Qué hay ahora: lo que irá en meta.json, y una firma de cada trozo (cambia si cambia algún fichero de los suyos)
  foto() {
    const { nat } = this, { m } = nat, D = m.dsc;
    const listas = new Tabla(), flujos = [], deD = new Map(), trozos = new Map();
    let bytes = 0;
    const flujo = (d, nd) => {
      let i = deD.get(d);
      if (i !== undefined) return i;
      const off = D[d * 4], len = D[d * 4 + 1];
      if (!len) return -1;
      i = flujos.length / 2; deD.set(d, i); flujos.push(off, len); bytes += len;
      const fin = off + Math.ceil(len / 16) * 16;
      for (let k = Math.floor(off / TROZO); k * TROZO < fin; k++) {
        let t = trozos.get(k);
        if (!t) { t = { a: Infinity, b: 0, h: 7, g: 13 }; trozos.set(k, t); }
        t.a = Math.min(t.a, Math.max(off, k * TROZO)); t.b = Math.max(t.b, Math.min(fin, (k + 1) * TROZO));
        for (const x of [off, len, m.monton.serie.get(off) ?? 0, nd.mtime ?? 0, (nd.mtime ?? 0) / 2 ** 32]) { t.h = Math.imul(t.h ^ x, 16777619); t.g = Math.imul(t.g + x, 2654435761) ^ (t.g >>> 15); }
      }
      return i;
    };
    let ficheros = 0;
    const sesiones = nat.sesiones.map((s) => {
      const nodos = new Map(), l = [], rutas = [];
      for (const [ruta, nd] of s.fs) {
        if (nd.t === 'c' || nd.sis) continue;   // los dispositivos y lo de /etc y /proc, que la shell vuelve a poner
        let i = nodos.get(nd);
        if (i === undefined) {
          i = l.length; nodos.set(nd, i);
          const x = {};
          for (const [c, v] of Object.entries(nd)) if (c !== 'd' && llano(v)) x[c] = v;
          if (nd.t === 'f') { ficheros++; x.f = nd.d ? flujo(nd.d, nd) : -1; }
          l.push(x);
        }
        rutas.push(ruta, i);
      }
      return { cwd: s.cwd, st: s.status, enl: s.enlaces, nodos: l, rutas: listas.poner(rutas), hist: listas.poner(s.hist.slice(-500)),
        vars: listas.poner(vars(s.sh)), alias: listas.poner([...s.sh.alias]) };
    });
    return { meta: { formato: FORMATO, n: this.n, cuando: Date.now(), ficheros, bytes, flujos, listas: listas.l, sesiones }, trozos };
  }

  async guardar(prisa = () => false) {
    if (!this.puede) return false;
    if (this.enCurso) return this.enCurso;
    this.enCurso = this._guardar(prisa).finally(() => { this.enCurso = null; });
    return this.enCurso;
  }
  async _guardar(prisa) {
    const { m } = this.nat, dev = m.device, { meta, trozos } = this.foto();
    let leer = null;
    try {
      meta.trozos = [];
      for (const [k, t] of trozos) {
        if (prisa()) return false;
        const firma = `${t.h}/${t.g}/${t.a}/${t.b}`;
        let e = this.escritos.get(k);
        if (e?.firma !== firma) {
          leer ??= dev.createBuffer({ size: TROZO, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
          const n = t.b - t.a, enc = dev.createCommandEncoder();
          enc.copyBufferToBuffer(m.mem, t.a, leer, 0, n);
          dev.queue.submit([enc.finish()]);
          await leer.mapAsync(GPUMapMode.READ, 0, n);
          const datos = leer.getMappedRange(0, n).slice(0);
          leer.unmap();
          if (prisa()) return false;   // puede haber cambiado mientras se leía
          const nombre = `t${k}-${Date.now().toString(36)}-${++this.ver}`;
          await this.escribir(nombre, datos);
          e = { firma, nombre };
          this.escritos.set(k, e);
        }
        meta.trozos.push([e.nombre, t.a, t.b]);
      }
      if (prisa()) return false;
      await this.escribir('meta.json', JSON.stringify(meta));
      this.cuando = meta.cuando; this.bytes = meta.bytes;
      for (const k of [...this.escritos.keys()]) if (!trozos.has(k)) this.escritos.delete(k);
      await this.limpiar(new Set(meta.trozos.map((t) => t[0])));
      return true;
    } finally { leer?.destroy(); }
  }
  // los trozos viejos, que ya no usa meta.json
  async limpiar(valen) {
    const sobran = [];
    for await (const nombre of this.dir.keys()) if (/^t\d+-/.test(nombre) && !valen.has(nombre)) sobran.push(nombre);
    for (const x of sobran) await this.dir.removeEntry(x).catch(() => {});
  }

  // Todo como estaba. Lanza si lo guardado no se puede leer (y entonces no se vuelve a guardar encima)
  async retomar(alLeer = () => {}) {
    if (!this.puede) return null;
    const f = await this.leer('meta.json');
    if (!f) return null;
    try {
      const M = JSON.parse(await f.text()), { nat } = this, { m } = nat;
      if (M.formato !== FORMATO || M.n !== this.n) throw new Error('it was saved by another version');
      const sitios = [];
      for (let i = 0; i < M.flujos.length; i += 2) sitios.push([M.flujos[i], M.flujos[i + 1]]);
      const trozos = [];
      for (const [nombre, a, b] of M.trozos) {
        const t = await this.leer(nombre);
        if (!t || t.size !== b - a) throw new Error('a part of what was saved is missing');
        trozos.push([t, a]);
      }
      m.monton.reservar(sitios);
      let leido = 0;
      for (const [t, a] of trozos) {
        m.device.queue.writeBuffer(m.mem, a, await t.arrayBuffer());
        await m.device.queue.onSubmittedWorkDone();
        alLeer(leido += t.size, M.bytes);
      }
      const d = sitios.map(([off, len]) => m.flujoGuardado(off, len));
      M.sesiones.forEach((x, id) => {
        const s = nat.sesiones[id], nodos = x.nodos.map((nd) => { const { f: i, ...y } = nd; if (y.t === 'f') y.d = i >= 0 ? d[i] : 0; return y; });
        const rutas = M.listas[x.rutas];
        for (let k = 0; k < rutas.length; k += 2) s.fs.set(rutas[k], nodos[rutas[k + 1]]);
        s.cwd = x.cwd; s.status = x.st; s.enlaces = x.enl; s.hist = M.listas[x.hist].slice();
        s.sh.globales = new Map([...M.listas[x.vars].map(([k, v, arr]) => [k, arr ? { ...v, arr: new Map(arr) } : { ...v }]), ['HOSTNAME', { v: `kilotty-${id}`, exp: true }]]);
        s.sh.alias = new Map(M.listas[x.alias]);
      });
      // lo que ya está en el disco no hace falta volver a escribirlo
      const { trozos: T } = this.foto(), nom = new Map(M.trozos.map((t) => [Math.floor(t[1] / TROZO), t[0]]));
      for (const [k, t] of T) if (nom.has(k)) this.escritos.set(k, { firma: `${t.h}/${t.g}/${t.a}/${t.b}`, nombre: nom.get(k) });
      this.cuando = M.cuando; this.bytes = M.bytes;
      return { ficheros: M.ficheros, bytes: M.bytes, cuando: M.cuando };
    } catch (e) { this.puede = false; this.motivo = 'could not read what was saved: ' + (e.message ?? e); throw new Error(this.motivo); }
  }

  // Empezar de cero: fuera lo guardado (para este número de sesiones)
  async borrar() {
    if (!this.dir) return;
    this.puede = false;
    await this.enCurso?.catch(() => {});
    const todo = [];
    for await (const nombre of this.dir.keys()) todo.push(nombre);
    if (todo.includes('meta.json')) await this.dir.removeEntry('meta.json');   // primero: sin él, lo demás no vale
    for (const x of todo) if (x !== 'meta.json') await this.dir.removeEntry(x).catch(() => {});
  }
}
