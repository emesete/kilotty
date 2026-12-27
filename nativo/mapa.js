// El mapa del panel: un punto por sesión, colocadas igual que en el muro. Un clic entra en una; arrastrar elige un grupo;
// con Ctrl se añaden o se quitan. En azul, las elegidas; en rojo, las que tienen error (solo aquí: las ventanas del muro no
// se tiñen); en ámbar, donde sale lo que se busca. El recuadro es lo que se ve ahora del muro.
//   const M = new Mapa(caja, { n, alEntrar(id), alElegir(ids, sumar), alPasar(id) });
//   M.poner({ elegidas: Uint8Array | null, mal: (id) => bool, foco, halladas: Uint8Array | null });   M.camara(muro);
//   rangos([0, 1, 2, 7]) → '0-2, 7'    deRangos('0-2, 7', 64) → [0, 1, 2, 7]

const tono = (r, g, b) => (0xff000000 | b << 16 | g << 8 | r) >>> 0;   // como lo quiere ImageData (RGBA, el byte bajo primero)
const NADA = tono(58, 70, 87), SI = tono(88, 166, 255), MAL = tono(255, 123, 114), MALNO = tono(140, 62, 58), FOCO = tono(230, 237, 243);
const SALE = tono(240, 180, 41), SALENO = tono(150, 113, 32), APAGADA = tono(33, 40, 50);   // buscando: donde sale (elegida o no) y donde no

const PUNTO = 44;   // píxeles (CSS) de ancho de un punto, como mucho: con pocas sesiones, el mapa no llena el panel

export class Mapa {
  constructor(caja, { n, alEntrar = () => {}, alElegir = () => {}, alPasar = () => {} }) {
    Object.assign(this, { caja, n, alEntrar, alElegir, alPasar, tpr: 1, celda: 1, elegidas: null, previa: null, mal: () => false, foco: null, halladas: null });
    this.c = document.createElement('canvas');
    this.marco = document.createElement('div'); this.marco.className = 'vista'; this.marco.hidden = true;
    caja.append(this.c, this.marco);
    this.x = this.c.getContext('2d');
    this.eventos();
    new ResizeObserver(() => { this.medir(); if (this.muro) this.camara(this.muro); }).observe(caja.parentElement);
  }

  // el tamaño: el ancho del panel, con la forma del muro (tpr sesiones por fila, y celda: alto / ancho de una ventana)
  medir() {
    const sitio = this.caja.parentElement.clientWidth;
    if (!sitio) return;
    this.filas = Math.ceil(this.n / this.tpr);
    const forma = this.filas * this.celda / this.tpr, tope = Math.max(160, innerHeight * 0.32);
    const w = Math.min(sitio, tope / forma, this.tpr * PUNTO), h = w * forma, dpr = devicePixelRatio || 1;
    this.w = w; this.h = h;
    this.caja.style.width = `${w}px`; this.caja.style.height = `${h}px`;
    const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
    if (this.c.width !== W || this.c.height !== H) { this.c.width = W; this.c.height = H; }
    this.dibujar();
  }
  poner(x) { Object.assign(this, x); this.dibujar(); }

  dibujar() {
    const { width: W, height: H } = this.c;
    if (!this.filas || !this.w) return;
    const im = this.x.createImageData(W, H), p = new Uint32Array(im.data.buffer), { tpr, filas, n, previa, elegidas, foco, halladas } = this;
    const hueco = (t) => (t >= 12 ? Math.min(6, Math.round(t * 0.12)) : t >= 3 ? 1 : 0), hx = hueco(W / tpr), hy = hueco(H / filas);
    for (let s = 0; s < n; s++) {
      const c = s % tpr, f = (s - c) / tpr;
      const x0 = Math.round(c * W / tpr), x1 = Math.max(x0 + 1, Math.round((c + 1) * W / tpr) - hx);
      const y0 = Math.round(f * H / filas), y1 = Math.max(y0 + 1, Math.round((f + 1) * H / filas) - hy);
      const el = previa ? previa[s] : elegidas ? elegidas[s] : 0, todas = !previa && !elegidas;
      const col = halladas?.[s] ? (el || todas ? SALE : SALENO) : halladas && !el && s !== foco ? (this.mal(s) ? MALNO : APAGADA) : this.mal(s) ? (el || todas ? MAL : MALNO) : s === foco ? FOCO : el ? SI : NADA;
      for (let y = y0; y < y1; y++) p.fill(col, y * W + x0, y * W + x1);
    }
    this.x.putImageData(im, 0, 0);
  }

  // lo que se ve del muro (cada vez que se dibuja)
  camara(m) {
    this.muro = m;
    const celda = m.TH * 2 / m.TW;   // una letra es el doble de alta que de ancha
    if (m.tpr !== this.tpr || celda !== this.celda || !this.filas) { this.tpr = m.tpr; this.celda = celda; this.medir(); }
    if (!this.w) return;
    const kx = this.w / (this.tpr * m.TW), ky = this.h / (this.filas * m.TH), { x, y, z } = m.cam;
    const x0 = Math.max(0, x * kx), y0 = Math.max(0, y * ky), x1 = Math.min(this.w, (x + m.w / z) * kx), y1 = Math.min(this.h, (y + m.h / (z * 2)) * ky);
    const todo = x0 <= 1 && y0 <= 1 && x1 >= this.w - 1 && y1 >= this.h - 1;
    this.marco.hidden = todo || x1 <= x0 || y1 <= y0;
    if (this.marco.hidden) return;
    this.marco.style.transform = `translate(${x0}px, ${y0}px)`;
    this.marco.style.width = `${x1 - x0}px`; this.marco.style.height = `${y1 - y0}px`;
  }

  // la columna y la fila bajo el ratón, sin salirse
  en(e) {
    const r = this.c.getBoundingClientRect(), lim = (v, t) => Math.max(0, Math.min(t - 1, Math.floor(v)));
    return [lim((e.clientX - r.left) / r.width * this.tpr, this.tpr), lim((e.clientY - r.top) / r.height * this.filas, this.filas)];
  }
  id([c, f]) { const s = f * this.tpr + c; return s < this.n ? s : -1; }
  rect(a, b) {
    const r = [];
    for (let f = Math.min(a[1], b[1]); f <= Math.max(a[1], b[1]); f++) for (let c = Math.min(a[0], b[0]); c <= Math.max(a[0], b[0]); c++) { const s = this.id([c, f]); if (s >= 0) r.push(s); }
    return r;
  }
  eventos() {
    const c = this.c;
    let de = null, a = null;
    const suma = (e) => e.ctrlKey || e.metaKey;
    const soltar = () => { de = a = null; if (this.previa) { this.previa = null; this.dibujar(); } };
    c.addEventListener('pointerdown', (e) => { if (e.button !== 0 || !this.filas) return; de = a = this.en(e); c.setPointerCapture(e.pointerId); });
    c.addEventListener('pointermove', (e) => {
      if (!this.filas) return;
      const p = this.en(e);
      this.alPasar(this.id(p));
      if (!de || (p[0] === a[0] && p[1] === a[1])) return;
      a = p;
      this.previa = new Uint8Array(this.n);
      if (suma(e) && this.elegidas) this.previa.set(this.elegidas);
      for (const s of this.rect(de, a)) this.previa[s] = 1;
      this.dibujar();
    });
    c.addEventListener('pointerup', (e) => {
      if (!de) return;
      const uno = !this.previa || (de[0] === a[0] && de[1] === a[1]), l = this.rect(de, a);
      soltar();
      if (!l.length) return;
      if (uno && !suma(e)) this.alEntrar(l[0]); else this.alElegir(l, suma(e));
    });
    c.addEventListener('pointercancel', soltar);
    c.addEventListener('pointerleave', () => this.alPasar(-1));
  }
}

// ---- grupos escritos con números
export function rangos(ids) {
  const r = [];
  for (let i = 0; i < ids.length;) {
    let j = i;
    while (j + 1 < ids.length && ids[j + 1] === ids[j] + 1) j++;
    r.push(i === j ? `${ids[i]}` : `${ids[i]}-${ids[j]}`);
    i = j + 1;
  }
  return r.join(', ');
}
// null si no se entiende o no hay ninguna; las que pasan de n no cuentan
export function deRangos(t, n) {
  const s = new Set();
  for (const p of t.trim().split(/[\s,;]+/)) {
    const m = /^(?:kilotty-)?(\d+)(?:(?:-|\.\.)(\d+))?$/.exec(p);
    if (!m) return null;
    const a = Number(m[1]), b = Number(m[2] ?? m[1]);
    for (let i = Math.min(a, b); i <= Math.min(Math.max(a, b), n - 1); i++) s.add(i);
  }
  return s.size ? [...s].sort((a, b) => a - b) : null;
}
