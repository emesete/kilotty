// El muro de terminales, dibujado por la GPU desde las pantallas de pantalla.js (muro.wgsl). Como un
// videojuego: la rueda acerca y aleja, arrastrar mueve, un clic vuela hasta una sesión; dentro de una, la rueda
// recorre su historia, como en cualquier terminal (la cámara, con Ctrl + rueda), arrastrar selecciona texto (doble clic, una palabra;
// triple, la fila) y Esc vuelve al muro. Si hay algo por encima de lo que se ve, a la derecha sale una barra de
// desplazamiento que se arrastra. Todas las ventanas miden siempre lo mismo, 80 × 24, en cualquier
// monitor: con más resolución se leen desde más lejos. Donde no se leen, la primera vez se empieza con una de cerca
// (presentar) y se aleja tras la primera orden (alejar). Solo se dibuja cuando algo cambia.
//
//   const M = await Muro.crear(canvas, nat.P, { alEnfocar(s) {…} });   M.enfocar(7); M.alMuro();


const EXTRA = [0x2026, 0x2022, 0x2190, 0x2191, 0x2192, 0x2193, 0x20ac, 0x2713, 0x2717, 0x2018, 0x2019, 0x201c, 0x201d, 0x2013, 0x2014, 0xfffd];
const rango = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
const LETRAS = [...rango(0x20, 0x7f), ...rango(0xa0, 0x100), ...rango(0x2500, 0x25a0), ...EXTRA];   // como glifo() en muro.wgsl
const POR = 16, FILAS_ATLAS = Math.ceil(LETRAS.length / POR) + 1;
const LETRA = 7;                     // píxeles (CSS) de ancho de la letra más pequeña que se lee
const TOPE = 17;                     // y el de la más grande al entrar en una sesión: el doble de lo normal
const ALTO = 2;                      // una celda es el doble de alta que de ancha

// La textura de letras: los niveles grandes, dibujados con la fuente; los pequeños, la media de 2×2
function atlas(dev) {
  const niv = [];
  for (const [gw, gh] of [[32, 64], [16, 32], [8, 16]]) {
    const W = gw * POR, H = gh * FILAS_ATLAS;
    const c = new OffscreenCanvas(W, H), x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#000'; x.fillRect(0, 0, W, H);
    x.fillStyle = '#fff'; x.textAlign = 'center'; x.textBaseline = 'middle';
    x.font = `${Math.round(gh * 0.75)}px "DejaVu Sans Mono", "Liberation Mono", "Noto Sans Mono", ui-monospace, monospace`;
    LETRAS.forEach((cp, i) => x.fillText(String.fromCodePoint(cp), (i % POR + 0.5) * gw, (Math.floor(i / POR) + 0.54) * gh));
    const d = x.getImageData(0, 0, W, H).data, r = new Uint8Array(W * H);
    for (let i = 0; i < r.length; i++) r[i] = d[4 * i];
    niv.push({ W, H, r });
  }
  while (niv.at(-1).W > POR) {
    const a = niv.at(-1), W = a.W >> 1, H = a.H >> 1, r = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const o = 2 * y * a.W + 2 * x;
      r[y * W + x] = (a.r[o] + a.r[o + 1] + a.r[o + a.W] + a.r[o + a.W + 1] + 2) >> 2;
    }
    niv.push({ W, H, r });
  }
  const tex = dev.createTexture({ size: [niv[0].W, niv[0].H], format: 'r8unorm', mipLevelCount: niv.length, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  niv.forEach((l, i) => dev.queue.writeTexture({ texture: tex, mipLevel: i }, l.r, { bytesPerRow: l.W }, [l.W, l.H]));
  return { tex, W: niv[0].W, H: niv[0].H, gw: 32, gh: 64 };
}

export class Muro {
  // alPasar(s, x, y): el ratón está sobre s (-1: ninguna); alDibujar(): se acaba de dibujar (el mapa mira la cámara)
  static async crear(canvas, P, { alEnfocar = () => {}, alMuro = () => {}, alPasar = () => {}, alDibujar = () => {} } = {}) {
    const M = new Muro();
    const dev = P.dev;
    Object.assign(M, { c: canvas, P, dev, alEnfocarF: alEnfocar, alMuroF: alMuro, alPasar, alDibujar });
    M.ctx = canvas.getContext('webgpu');
    M.fmt = navigator.gpu.getPreferredCanvasFormat();
    M.ctx.configure({ device: dev, format: M.fmt, alphaMode: 'opaque' });
    M.A = atlas(dev);
    const code = await (await fetch(new URL('muro.wgsl', import.meta.url))).text();
    const module = dev.createShaderModule({ code });
    const errs = (await module.getCompilationInfo()).messages.filter((x) => x.type === 'error');
    if (errs.length) throw new Error(errs.map((x) => `muro.wgsl:${x.lineNum}: ${x.message}`).join('\n'));
    M.module = module;
    M.uni = dev.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    M.nada = dev.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE }); M.hallado = null; M.buscando = false;
    M.samp = dev.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    await M.pantallas();
    M.foco = null; M.atras = 0; M.marca = -1; M.sel = null; M.arriba = null; M.asida = false; M.porMover = 0; M.presenta = null; M.abajo = 0;   // abajo: píxeles (CSS) que tapa la barra
    M.cam = { x: 0, y: 0, z: 1 }; M.anim = null; M.sucio = true; M.visto = -1;
    M.medir();
    M.cam = M.camMuro();
    M.eventos();
    new ResizeObserver(() => M.encuadrar()).observe(canvas);
    const bucle = () => { M.paso(); requestAnimationFrame(bucle); };
    requestAnimationFrame(bucle);
    return M;
  }

  // Las pantallas de P (al empezar, y cada vez que cambian de tamaño)
  async pantallas() {
    const { P, dev, module } = this;
    const constants = { COLS: P.cols, FILAS: P.filas, VIS: P.vis };
    const pipe = await dev.createRenderPipelineAsync({ layout: 'auto', vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', constants, targets: [{ format: this.fmt }] }, primitive: { topology: 'triangle-list' } });
    this.pipe = pipe;
    this.atar();
    this.TW = P.cols + 2; this.TH = P.vis + 2;   // un recuadro, en celdas
    this.sel = null; this.parado = false; this.sucio = true;
  }
  atar() {
    const { P, dev, pipe } = this;
    this.bg = dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: P.celdas } }, { binding: 1, resource: { buffer: P.est } }, { binding: 2, resource: { buffer: this.uni } },
      { binding: 3, resource: this.A.tex.createView() }, { binding: 4, resource: this.samp }, { binding: 5, resource: { buffer: this.hallado ?? this.nada } }] });
  }
  // Lo encontrado al buscar (las marcas de buscar.js), o null: las celdas, en ámbar, y apagadas las sesiones donde no sale
  hallar(marcas) {
    if (marcas && marcas !== this.hallado) { this.hallado = marcas; this.atar(); }
    this.buscando = !!marcas; this.sucio = true;
  }
  // Otro tamaño del lienzo. Con el muro acercado, sigue en el centro la misma sesión, al mismo tamaño
  encuadrar() {
    const { x, y, z } = this.anim?.a ?? this.cam, cerca = this.foco === null && z > this.camMuro().z * 1.05;
    const cx = x + this.w / z / 2, cy = y + this.h / (z * ALTO) / 2, tc = Math.floor(cx / this.TW), tr = Math.floor(cy / this.TH), s = tr * this.tpr + tc;
    this.medir(); this.anim = null; this.sucio = true;
    if (this.presenta !== null) { this.presentar(); return; }
    if (cerca && tc >= 0 && tr >= 0 && s < this.P.n) {
      const nx = (s % this.tpr) * this.TW + cx - tc * this.TW, ny = Math.floor(s / this.tpr) * this.TH + cy - tr * this.TH;
      this.cam = { x: nx - this.w / z / 2, y: ny - this.h / (z * ALTO) / 2, z };
    } else this.cam = this.foco === null ? this.camMuro() : this.camDe(this.foco);
  }

  medir() {
    const dpr = devicePixelRatio || 1, r = this.c.getBoundingClientRect();
    this.w = Math.max(1, Math.round(r.width * dpr)); this.h = Math.max(1, Math.round(r.height * dpr)); this.dpr = dpr;
    if (this.c.width !== this.w || this.c.height !== this.h) { this.c.width = this.w; this.c.height = this.h; }
    // cuántos recuadros por fila: los que dejan las letras más grandes con todo el muro a la vista
    const n = this.P.n;
    let mejor = 1, zm = 0;
    for (let t = 1; t <= n; t++) {
      const z = Math.min(this.w / (t * this.TW), this.h / (Math.ceil(n / t) * this.TH * ALTO));
      if (z > zm) { zm = z; mejor = t; }
      if (t > 4 && z < zm / 2) break;
    }
    this.tpr = mejor;
  }
  camMuro() {
    const filas = Math.ceil(this.P.n / this.tpr);
    const z = Math.min(this.w / (this.tpr * this.TW), this.h / (filas * this.TH * ALTO));
    return { x: (this.tpr * this.TW - this.w / z) / 2, y: (filas * this.TH - this.h / (z * ALTO)) / 2, z };
  }
  camDe(s) {
    const alto = Math.max(50, this.h - this.abajo * this.dpr);
    const z = Math.min(this.w / this.TW, alto / (this.TH * ALTO), TOPE * this.dpr);
    const cx = (s % this.tpr) * this.TW + this.TW / 2, cy = Math.floor(s / this.tpr) * this.TH + this.TH / 2;
    return { x: cx - this.w / z / 2, y: cy - alto / (z * ALTO) / 2, z };
  }
  volar(dest, ms = 350) { this.anim = { de: { ...this.cam }, a: dest, t0: performance.now(), ms }; this.sucio = true; }

  // ¿se lee algo con todo el muro a la vista?
  leible(z = this.camMuro().z) { return z >= LETRA; }
  // Al empezar: la cámara sobre la del centro, sin entrar en ella (lo que se escribe sigue yendo a todas)
  presentar() {
    const filas = Math.ceil(this.P.n / this.tpr);
    this.presenta = Math.min(this.P.n - 1, (filas >> 1) * this.tpr + (this.tpr >> 1));
    this.anim = null; this.cam = this.camDe(this.presenta); this.sucio = true;
  }
  // y después, el muro entero, si nadie ha tocado la cámara
  alejar() { if (this.presenta === null) return; this.presenta = null; this.volar(this.camMuro(), 1400); }

  enfocar(s) {
    if (s < 0 || s >= this.P.n) return;
    this.presenta = null; this.porMover = 0;
    this.foco = s; this.atras = 0; this.sel = null; this.arriba = null; this.asir(false);
    this.alEnfocarF(s);   // antes de volar: la página pone su barra (abajo)
    this.volar(this.camDe(s));
  }
  alMuro() { this.foco = null; this.atras = 0; this.sel = null; this.asir(false); this.volar(this.camMuro()); this.alMuroF(); }

  sesionEn(px, py) {   // px, py: en píxeles del lienzo (CSS)
    const z = this.cam.z, wx = this.cam.x + px * this.dpr / z, wy = this.cam.y + py * this.dpr / (z * ALTO);
    if (wx < 0 || wy < 0) return -1;
    const tc = Math.floor(wx / this.TW), tr = Math.floor(wy / this.TH);
    if (tc >= this.tpr) return -1;
    const s = tr * this.tpr + tc;
    return s < this.P.n ? s : -1;
  }

  // ---- la historia de la sesión en primer plano, y seleccionar en ella
  historia(filas) {   // hacia atrás (positivo) o hacia delante
    this.porMover += filas;
    if (this.atras > 0) this.mover();   // si no, primero se mira cuánto hay por encima: no enseñar filas que no existen
    if (this.mirando) return;
    this.mirando = this.mirar().then((p) => { this.mirando = null; if (p) this.mover(); else if (this.foco !== null && this.porMover) this.historia(0); });
  }
  mover() {
    if (this.arriba === null) return;
    const a = Math.max(0, Math.min(this.arriba, this.atras + this.porMover));
    this.porMover = 0;
    if (a !== this.atras) { this.atras = a; this.sucio = true; }
  }
  // que la fila absoluta f de la de primer plano quede a la vista: a media altura, si no está en lo de abajo
  async verFila(f) {
    if (!await this.mirar()) return;
    this.atras = f >= this.base ? 0 : Math.min(this.arriba, this.base - f + (this.P.vis >> 1));
    this.sucio = true;
  }
  // cuántas filas hay por encima (la GPU lo sabe): para no pasarse, y para saber qué fila es la del ratón
  async mirar() {
    if (this.foco === null) return null;
    const s = this.foco, f = await this.P.leer(s);
    if (s !== this.foco) return null;
    this.base = f.base;
    this.arriba = f.base - Math.min(f.base, Math.max(0, f.alto + 1 - this.P.filas));   // las guardadas por encima
    if (this.atras > this.arriba) { this.atras = this.arriba; this.sucio = true; }
    return f;
  }
  // la celda de la sesión en primer plano bajo el ratón: { x (con decimales), y }
  celdaEn(px, py) {
    const z = this.cam.z, s = this.foco;
    return { x: this.cam.x + px * this.dpr / z - (s % this.tpr) * this.TW - 1, y: Math.floor(this.cam.y + py * this.dpr / (z * ALTO) - Math.floor(s / this.tpr) * this.TH - 1) };
  }
  // ---- la barra de desplazamiento (la dibuja muro.wgsl, desplaza(), con las mismas cuentas)
  seLee(z = this.cam.z) { return z >= Math.min(LETRA * this.dpr, 0.9 * this.camDe(this.foco).z); }
  enBarra(px, py) {   // ¿el punto está en el margen de la derecha de la de primer plano?
    if (this.foco === null || this.sesionEn(px, py) !== this.foco || !this.seLee()) return false;
    const { x, y } = this.celdaEn(px, py);
    return x >= this.P.cols && y >= 0 && y < this.P.vis;
  }
  asir(si) {
    if (this.asida === si) return;
    this.asida = si; this.sucio = true;
    this.c.style.cursor = si ? 'default' : '';
  }
  barra() { const v = this.P.vis, n = this.arriba, largo = Math.max(1.5, v * v / (v + n)); return { largo, y: (v - largo) * (n - this.atras) / n }; }
  filaRaton(py) { return this.cam.y + py * this.dpr / (this.cam.z * ALTO) - Math.floor(this.foco / this.tpr) * this.TH - 1; }
  // Pulsar en la barra: se coge por donde está el ratón; fuera de ella, viene con su centro. Si no hay nada por
  // encima no hay barra, y es seleccionar, como en el resto de la ventana
  async empezarBarra(arr, px, py) {
    const p = await this.mirar();
    if (!p) return;
    if (!this.arriba) { arr.barra = false; arr.sel = true; this.deseleccionar(); this.empezarSel(arr, px, py, arr.clics); return; }
    const b = this.barra(), d = this.filaRaton(py) - b.y;
    arr.agarre = d >= 0 && d < b.largo ? d : b.largo / 2;
    this.moverBarra(arr, arr.ult ?? py);
  }
  moverBarra(arr, py) {
    arr.ult = py;
    if (arr.agarre === undefined || this.foco === null || !this.arriba) return;
    const y = (this.filaRaton(py) - arr.agarre) / (this.P.vis - this.barra().largo);
    this.atras = Math.round(this.arriba * (1 - Math.max(0, Math.min(1, y))));
    this.sucio = true;
  }
  deseleccionar() { if (this.sel) { this.sel = null; this.sucio = true; } }
  haySeleccion() { return !!this.sel && this.sel.b > this.sel.a; }
  seleccionar(a, b) { this.sel = { a: Math.min(a, b), b: Math.max(a, b) }; this.sucio = true; }
  // El texto seleccionado. Una fila llena sigue en la siguiente (es la misma línea, partida por el borde)
  async textoSel() {
    if (!this.haySeleccion()) return '';
    const { a, b } = this.sel, p = await this.P.leer(this.foco), F = this.P.filas;
    let t = '';
    for (let f = Math.floor(a / this.P.cols); f * this.P.cols < b; f++) {
      if (f > p.alto || f + F <= p.alto) continue;
      const o = (f % F) * this.P.cols, c0 = Math.max(0, a - f * this.P.cols), c1 = Math.min(this.P.cols, b - f * this.P.cols);
      let l = '';
      for (let c = c0; c < c1; c++) { const cp = p.celdas[o + c] & 0x1fffff; l += cp ? String.fromCodePoint(cp) : ' '; }
      const sigue = c1 === this.P.cols && (p.celdas[o + this.P.cols - 1] & 0x1fffff) !== 0;
      t += sigue ? l : l.trimEnd() + ((f + 1) * this.P.cols < b ? '\n' : '');
    }
    return t;
  }
  // el principio de la selección: 1 clic, donde está el ratón; 2, la palabra; 3, la fila
  async empezarSel(arr, px, py, clics) {
    const p = await this.mirar();
    if (!p || arr.fuera) return;
    const { x, y } = this.celdaEn(px, py), fila = Math.max(0, p.base - this.atras + Math.max(0, Math.min(this.P.vis - 1, y)));
    arr.pos = fila * this.P.cols + Math.max(0, Math.min(this.P.cols, Math.round(x)));
    if (clics < 2) { if (arr.ult) this.moverSel(arr, ...arr.ult); return; }
    if (clics > 2) { this.seleccionar(fila * this.P.cols, (fila + 1) * this.P.cols); return; }
    const o = (fila % this.P.filas) * this.P.cols, es = (c) => { const cp = p.celdas[o + c] & 0x1fffff; return cp > 0x20 && !'\'"`()<>|;&,'.includes(String.fromCodePoint(cp)); };
    let c0 = Math.max(0, Math.min(this.P.cols - 1, Math.floor(x))), c1 = c0;
    if (!es(c0)) return;
    while (c0 > 0 && es(c0 - 1)) c0--;
    while (c1 < this.P.cols && es(c1)) c1++;
    this.seleccionar(fila * this.P.cols + c0, fila * this.P.cols + c1);
  }
  moverSel(arr, px, py) {
    arr.ult = [px, py];
    if (arr.pos === undefined || arr.clics > 1) return;
    const { x, y } = this.celdaEn(px, py);
    if (y < 0) this.historia(1); else if (y >= this.P.vis) this.historia(-1);   // por fuera: la historia se mueve
    const fila = Math.max(0, this.base - this.atras + Math.max(0, Math.min(this.P.vis - 1, y)));
    this.seleccionar(arr.pos, fila * this.P.cols + Math.max(0, Math.min(this.P.cols, Math.round(x))));
  }

  eventos() {
    const c = this.c;
    let arr = null, clic = { t: 0, x: 0, y: 0, n: 0 }, resto = 0;
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      // Dentro de una sesión que se lee, la historia: 3 filas por paso de rueda, y un panel táctil, según lo que se mueva.
      // Con Ctrl (y al pellizcar en un panel táctil, que llega igual), la cámara. Con Mayús, siempre la historia (el giro viene en deltaX)
      if (this.foco !== null && !e.ctrlKey && (e.shiftKey || this.seLee(this.anim?.a.z))) {
        const d = e.deltaY || e.deltaX;
        resto = Math.sign(d) === Math.sign(resto) ? resto : 0;
        resto += e.deltaMode ? 100 * d : 3 * d;   // en centésimas de fila
        const filas = Math.trunc(resto / 100);
        if (filas) { resto -= 100 * filas; this.historia(-filas); }
        return;
      }
      if (e.shiftKey) return;
      this.anim = null; this.presenta = null;
      const r = c.getBoundingClientRect(), px = (e.clientX - r.left) * this.dpr, py = (e.clientY - r.top) * this.dpr;
      const z = this.cam.z, wx = this.cam.x + px / z, wy = this.cam.y + py / (z * ALTO);
      const z2 = Math.max(0.02, Math.min(64, z * Math.exp(-e.deltaY * 0.0025)));
      this.cam = { x: wx - px / z2, y: wy - py / (z2 * ALTO), z: z2 };
      this.sucio = true;
      // alejarse hasta que quepan todas es salir de la sesión
      if (this.foco !== null && this.P.n > 1 && z2 < z && z2 <= this.camMuro().z * 1.05) this.alMuro();
    }, { passive: false });
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const r = c.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
      const seguido = e.timeStamp - clic.t < 400 && Math.abs(px - clic.x) + Math.abs(py - clic.y) < 6;
      clic = { t: e.timeStamp, x: px, y: py, n: seguido ? clic.n + 1 : 1 };
      arr = { x: e.clientX, y: e.clientY, cam: { ...this.cam }, movido: false };
      c.setPointerCapture(e.pointerId);
      if (this.enBarra(px, py)) { arr.barra = true; arr.clics = (clic.n - 1) % 3 + 1; this.empezarBarra(arr, px, py); return; }
      // dentro de una sesión: seleccionar. Si se ha alejado hasta no leerse, arrastrar mueve y un clic vuelve a ella
      if (this.foco !== null && this.sesionEn(px, py) === this.foco && this.seLee()) {
        arr.sel = true; arr.clics = (clic.n - 1) % 3 + 1;
        this.deseleccionar();
        this.empezarSel(arr, px, py, arr.clics);
      }
    });
    c.addEventListener('pointermove', (e) => {
      const r = c.getBoundingClientRect();
      const s = this.sesionEn(e.clientX - r.left, e.clientY - r.top);
      if (s !== this.marca) { this.marca = s; this.sucio = true; }
      this.alPasar(arr ? -1 : s, e.clientX - r.left, e.clientY - r.top);
      if (!arr) {   // al llegar a la barra se mira si la hay
        const en = this.enBarra(e.clientX - r.left, e.clientY - r.top);
        if (en !== this.enMargen) { this.enMargen = en; this.asir(false); if (en) this.mirar().then((p) => { if (p && this.enMargen && this.arriba) this.asir(true); }); }
        return;
      }
      if (arr.barra) { this.moverBarra(arr, e.clientY - r.top); return; }
      const dx = e.clientX - arr.x, dy = e.clientY - arr.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) arr.movido = true;
      if (!arr.movido) return;
      if (arr.sel) { this.moverSel(arr, e.clientX - r.left, e.clientY - r.top); return; }
      this.anim = null; this.presenta = null;
      this.cam = { x: arr.cam.x - dx * this.dpr / arr.cam.z, y: arr.cam.y - dy * this.dpr / (arr.cam.z * ALTO), z: arr.cam.z };
      this.sucio = true;
    });
    c.addEventListener('pointerup', (e) => {
      const fue = arr; arr = null;
      const r = c.getBoundingClientRect();
      if (fue?.barra) { this.enMargen = this.enBarra(e.clientX - r.left, e.clientY - r.top); this.asir(this.enMargen && !!this.arriba); }
      if (!fue || fue.movido || fue.sel || fue.barra) return;
      const s = this.sesionEn(e.clientX - r.left, e.clientY - r.top);
      if (s >= 0 && s === this.foco) this.volar(this.camDe(s)); else if (s >= 0) this.enfocar(s);
    });
    c.addEventListener('pointerleave', () => { this.alPasar(-1, 0, 0); this.enMargen = false; this.asir(false); if (this.marca !== -1) { this.marca = -1; this.sucio = true; } });
  }

  paso() {
    if (this.anim) {
      const a = this.anim, t = Math.min(1, (performance.now() - a.t0) / a.ms), k = t * t * (3 - 2 * t);
      const lz = Math.log(a.de.z) + (Math.log(a.a.z) - Math.log(a.de.z)) * k;
      this.cam = { x: a.de.x + (a.a.x - a.de.x) * k, y: a.de.y + (a.a.y - a.de.y) * k, z: Math.exp(lz) };
      if (t >= 1) this.anim = null;
      this.sucio = true;
    }
    if (this.parado) return;   // las pantallas están cambiando de tamaño
    if (!this.sucio && this.visto === this.P.cambios) return;
    this.sucio = false; this.visto = this.P.cambios;
    this.dibujar();
    this.alDibujar();
  }

  dibujar() {
    const u = new ArrayBuffer(80), f = new Float32Array(u), i = new Uint32Array(u);
    f[0] = this.cam.x; f[1] = this.cam.y; f[2] = this.cam.z; f[3] = this.cam.z * ALTO;
    i[4] = this.P.n; i[5] = this.tpr; i[6] = this.foco ?? 0xffffffff; i[7] = this.atras;
    f[8] = this.A.W; f[9] = this.A.H; f[10] = this.A.gw; f[11] = this.A.gh;
    i[12] = this.marca < 0 ? 0xffffffff : this.marca;
    f[15] = LETRA * this.dpr;
    i[16] = this.asida ? 1 : 0; i[17] = this.buscando ? 1 : 0;
    if (this.haySeleccion()) { i[13] = this.sel.a; i[14] = this.sel.b; }
    this.dev.queue.writeBuffer(this.uni, 0, u);
    const enc = this.dev.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: this.ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    pass.setPipeline(this.pipe);
    pass.setBindGroup(0, this.bg);
    pass.draw(3);
    pass.end();
    this.dev.queue.submit([enc.finish()]);
  }
}
