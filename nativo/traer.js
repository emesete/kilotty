// Traer datos propios a las sesiones y sacar los resultados (la terminal, index.html).
//   leerSoltado(dataTransfer) / leerElegidos(input.files) → [{ruta, b: Uint8Array}] (ruta relativa, con carpetas)
//   ponerFicheros(nat, ficheros, { modo, nombre, sesiones }) → los guarda en la memoria de la GPU
//   descargarTar(nat, sesiones)                            → un .tar.gz con lo de $HOME de esas sesiones

// ---- traer

// Lo soltado en la página: ficheros y carpetas enteras (con sus subcarpetas)
export async function leerSoltado(dt) {
  const entradas = [...dt.items].map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
  if (!entradas.length) return leerElegidos(dt.files);
  const out = [];
  const leerDir = (dir) => new Promise((ok, mal) => {
    const r = dir.createReader(), todo = [];
    const mas = () => r.readEntries((es) => { if (!es.length) ok(todo); else { todo.push(...es); mas(); } }, mal);
    mas();
  });
  const fichero = (e) => new Promise((ok, mal) => e.file(ok, mal));
  const recorrer = async (e, pre) => {
    if (e.isFile) out.push({ ruta: pre + e.name, b: new Uint8Array(await (await fichero(e)).arrayBuffer()) });
    else if (e.isDirectory) for (const h of await leerDir(e)) await recorrer(h, pre + e.name + '/');
  };
  for (const e of entradas) await recorrer(e, '');
  return out;
}

// Lo elegido con <input type=file> (con webkitdirectory, cada uno trae su ruta dentro de la carpeta)
export async function leerElegidos(files) {
  const out = [];
  for (const f of [...files]) out.push({ ruta: f.webkitRelativePath || f.name, b: new Uint8Array(await f.arrayBuffer()) });
  return out;
}

// Crea las carpetas que hagan falta hasta r (ruta absoluta) en una sesión
function carpetas(ses, r) {
  const partes = r.split('/').filter(Boolean);
  let p = '';
  for (let i = 0; i < partes.length - 1; i++) {
    p += '/' + partes[i];
    if (!ses.fs.has(p)) ses.fs.set(p, { t: 'd', mtime: Date.now() });
  }
}

// sesiones: a cuáles van. modo 'todas': cada fichero en todas ellas (cada una con su copia);
// modo 'reparto': el k-ésimo (por orden de nombre) en la k-ésima, con el nombre que se dé (el mismo en todas,
// para que la misma orden valga en todas).
export async function ponerFicheros(nat, ficheros, { modo, nombre, sesiones }) {
  ficheros = [...ficheros].sort((a, b) => (a.ruta < b.ruta ? -1 : a.ruta > b.ruta ? 1 : 0));
  if (modo === 'todas') {
    for (const f of ficheros) {
      for (const s of sesiones) carpetas(s, s.ruta(f.ruta));
      await nat.subir(f.ruta, () => f.b, { sesiones });
    }
    return `${ficheros.length} file${ficheros.length === 1 ? '' : 's'} in ${sesiones.length === 1 ? 'session ' + sesiones[0].id : 'all ' + sesiones.length + ' sessions'}`;
  }
  const n = Math.min(ficheros.length, sesiones.length), van = sesiones.slice(0, n), suyo = new Map(van.map((s, i) => [s.id, ficheros[i].b]));
  for (const s of van) carpetas(s, s.ruta(nombre));
  await nat.subir(nombre, (id) => suyo.get(id), { sesiones: van });
  return `${n} files, one per session (kilotty-${van[0].id} to kilotty-${van[n - 1].id}), as “${nombre}”` +
    (ficheros.length > n ? ` · ${ficheros.length - n} left out (there are ${sesiones.length} sessions)` : '');
}

// ---- sacar

const HOME = '/home/user';

// Cabecera ustar de 512 bytes
function cabecera(nombre, { tam = 0, tipo = '0', modo = 0o644, mtime = Date.now(), enlace = '' }) {
  const h = new Uint8Array(512), enc = new TextEncoder();
  const pon = (off, len, s) => { const b = enc.encode(s); h.set(b.subarray(0, len), off); };
  const oct = (off, len, v) => pon(off, len, v.toString(8).padStart(len - 1, '0') + '\0');
  let pre = '';
  if (enc.encode(nombre).length > 100) {   // nombres largos: prefijo / nombre
    const i = nombre.lastIndexOf('/', nombre.length - 2);
    if (i > 0) { pre = nombre.slice(0, i); nombre = nombre.slice(i + 1); }
  }
  pon(0, 100, nombre); oct(100, 8, modo); oct(108, 8, 1000); oct(116, 8, 1000);
  oct(124, 12, tam); oct(136, 12, Math.floor(mtime / 1000));
  pon(148, 8, '        '); pon(156, 1, tipo); pon(157, 100, enlace);
  pon(257, 6, 'ustar\0'); pon(263, 2, '00'); pon(265, 32, 'user'); pon(297, 32, 'user'); pon(345, 155, pre);
  let suma = 0; for (const x of h) suma += x;
  pon(148, 8, suma.toString(8).padStart(6, '0') + '\0 ');
  return h;
}

// Lo de $HOME de cada sesión, en un .tar.gz (cada sesión en su carpeta kilotty-N si son varias) → {gz: Blob, …}
export async function hacerTar(nat, sesiones, aviso = () => {}) {
  const m = nat.m, partes = [];
  const varias = sesiones.length > 1;
  let pendientes = [], enCola = 0, total = 0;
  const vaciar = async () => {
    const bs = await m.leer(pendientes.map((p) => ({ d: p.d, desde: 0, hasta: p.tam })));
    pendientes.forEach((p, i) => { p.hueco.b = bs[i]; });
    pendientes = []; enCola = 0;
  };
  const entradas = [];
  for (const s of sesiones) {
    const base = varias ? `kilotty-${s.id}/` : '';
    for (const [r, nd0] of s.fs) {
      if (r !== HOME && !r.startsWith(HOME + '/')) continue;
      const nd = nd0.t === 'h' ? s.fs.get(nd0.a) ?? nd0 : nd0;
      const nom = base + (r === HOME ? '' : r.slice(HOME.length + 1));
      if (!nom) continue;
      const modo = nd.modo ?? (nd.t === 'd' ? 0o755 : nd.x ? 0o755 : 0o644);
      if (nd.t === 'd') entradas.push({ h: cabecera(nom + '/', { tipo: '5', modo, mtime: nd.mtime }) });
      else if (nd.t === 'l') entradas.push({ h: cabecera(nom, { tipo: '2', modo: 0o777, mtime: nd.mtime, enlace: nd.dest }) });
      else if (nd.t === 'f') {
        const tam = nd.d ? m.dsc[nd.d * 4 + 1] : 0;
        const hueco = { h: cabecera(nom, { tam, modo, mtime: nd.mtime }), b: new Uint8Array(0), tam };
        entradas.push(hueco);
        total += tam;
        if (tam) { pendientes.push({ d: nd.d, tam, hueco }); enCola += tam; }
        if (enCola > 256 << 20 || pendientes.length >= 65536) await vaciar();
      }
    }
  }
  if (pendientes.length) await vaciar();
  aviso(`compressing ${(total / 2 ** 20).toFixed(1)} MB…`);
  for (const e of entradas) {
    partes.push(e.h);
    if (e.tam) { partes.push(e.b); const r = e.tam % 512; if (r) partes.push(new Uint8Array(512 - r)); }
  }
  partes.push(new Uint8Array(1024));
  const tar = new Blob(partes);
  const gz = await new Response(tar.stream().pipeThrough(new CompressionStream('gzip'))).blob();
  return { gz, ficheros: entradas.filter((e) => e.tam !== undefined).length, bytes: total };
}

export async function descargarTar(nat, sesiones, aviso = () => {}) {
  const { gz, ficheros, bytes } = await hacerTar(nat, sesiones, aviso);
  const varias = sesiones.length > 1;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(gz);
  a.download = varias ? `kilotty-${sesiones.length}-sessions.tar.gz` : `kilotty-${sesiones[0].id}.tar.gz`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return { ficheros, bytes, gz: gz.size };
}
