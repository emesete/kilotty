// La página de la terminal: un muro con todas las sesiones y, a la izquierda, el panel (panel.js, mapa.js). Se eligen
// sesiones (todas, un grupo o una) y lo que se escribe, y todo lo del panel, va a las elegidas.
//   index.html?n=256       sesiones (64 por defecto)
//   index.html?guardar=no  sin guardar ni retomar (para probar); también ?save=no
import { Nativo, EST } from './shell.js';
import { leerSoltado, leerElegidos, ponerFicheros, descargarTar } from './traer.js';
import { Muro } from './muro.js';
import { Linea, completar } from './linea.js';
import { Guardado } from './guardar.js';
import { ejemplos, PRUEBAS } from './ejemplos.js';
import { horaLocal } from './comun.js';
import { prepararPanel } from './panel.js';
import { vigilar } from './tarjeta.js';
import { prepararBusqueda } from './buscar.js';

horaLocal();   // las fechas, en la hora de aquí (las pruebas, en UTC)
const q = new URLSearchParams(location.search);
const N = Math.max(1, Math.min(32768, Math.floor(Number(q.get('n') ?? 64)) || 64));
const $ = (id) => document.getElementById(id);
let muroG = null, nat = null, G = null, muerta = false;
let foco = null;                    // la sesión en la que se ha entrado
let elegidas = null, antes = null;  // a cuáles va lo que se escribe (null: todas; si no, sus números en orden), y las de antes de entrar en una
const sesionesTxt = (n) => `${n} ${n === 1 ? 'session' : 'sessions'}`;
const acabadas = (n) => `${n} done`;
const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`);
const fmtMB = (b) => (b >= 1000 * 2 ** 20 ? `${(b / 2 ** 30).toFixed(1)} GB` : b >= 2 ** 20 ? `${Math.round(b / 2 ** 20)} MB` : `${Math.ceil(b / 1024)} KB`);

function aviso(t) { $('avisot').textContent = t; $('aviso').hidden = !t; }
$('avisox').onclick = () => aviso('');
// lo que está pasando o acaba de pasar, y lo mismo con detalle al pasar el ratón
function decir(t, detalle = '') { const e = $('estado'); e.textContent = t; e.title = detalle; }

// ---- a quién: entrar en una sesión es elegirla, y al salir vuelve a ser como antes
const soloFoco = () => foco !== null && elegidas?.length === 1 && elegidas[0] === foco.id;
function abrir(s) {
  if (N > 1 && nat.ultima) { sabeEntrar = true; try { localStorage.setItem(ENTRAR, 'no'); } catch { /* sin sitio: da igual */ } }
  mudar(() => {
    if (!foco) antes = elegidas;
    foco = s; elegidas = N === 1 ? null : [s.id];
    document.body.classList.add('dentro');
    $('globo').hidden = true;
  });
}
function cerrar() {
  if (N === 1) return;
  mudar(() => {
    if (soloFoco()) elegidas = antes;
    foco = antes = null;
    document.body.classList.remove('dentro');
    if (muroG && muroG.foco !== null) muroG.alMuro();
  });
}
function elegir(ids) {   // null: todas
  if (!muroG || muerta || N === 1) return;
  mudar(() => { elegidas = ids && ids.length < N ? ids : null; });
}
// Donde el muro no se lee, cómo leer una: tras la primera orden y hasta que se entra en alguna, una sola vez
const ENTRAR = 'kilotty.entrar';
let sabeEntrar = true; try { sabeEntrar = localStorage.getItem(ENTRAR) === 'no'; } catch { /* sin sitio donde apuntarlo: no sale */ }
function pista() {
  const si = !sabeEntrar && !!nat?.ultima && !foco && !!muroG && !muroG.leible(muroG.cam.z) && $('lineat').hidden;
  if ($('pista').hidden === si) $('pista').hidden = !si;
}
const deQuien = () => (N === 1 ? '' : !elegidas ? `all ${N} sessions` : elegidas.length === 1 ? `kilotty-${elegidas[0]}` : `${elegidas.length} sessions`);
function pintarPanel() {
  $('quien').textContent = !elegidas ? 'Typing to all' : `Typing to ${deQuien()}`;
  $('dequien').textContent = N === 1 ? '' : `in ${deQuien()}`;
  $('tquien').textContent = !elegidas ? N : elegidas.length === 1 ? `n${elegidas[0]}` : elegidas.length; $('tquien').title = $('quien').textContent;
  if (nat) panel.pintar({ ids: elegidas, foco: foco?.id ?? null, errores: conError() });
}
function pintarSistema() {
  if (!nat) return;
  const m = nat.m.monton, p = m.ocupado / m.total;
  $('memoria').textContent = `${m.ocupado ? fmtMB(m.ocupado) : '0'} of ${fmtMB(m.total)}`;
  $('sisres').textContent = `${sesionesTxt(N)} · ${$('memoria').textContent}`;   // con la sección plegada
  $('membar').style.width = `${100 * p}%`; $('memmed').classList.toggle('lleno', p >= LLENA);
  $('guardado').textContent = textoGuardado(); $('guardado').title = G?.puede && !falloG ? 'Everything is still here when you open the page again' : '';
}

// La tarjeta: lo que dice el navegador (cuál es) y lo que reserva esta página; lo demás (pc), el servidor, si puede
const gigas = (b) => (b / 2 ** 30).toFixed(1);
function pintarTarjeta({ nombre, pc }) {
  $('gpu').textContent = nombre;
  $('gmemsis').textContent = `${gigas(nat.m.device.reservado)} GB`;
  for (const e of document.querySelectorAll('#sistema .pc')) if (e.hidden === !!pc) { e.hidden = !pc; panel.acomodar(); }
  if (!pc) return;
  const total = pc.total * 2 ** 20, usada = pc.usada * 2 ** 20;
  $('gmem').textContent = `${gigas(usada)} of ${gigas(total)} GB`;
  $('gmembar').style.width = `${100 * usada / total}%`;   // sin separar lo nuestro: Windows puede tener una parte en la memoria del PC
  $('guso').textContent = [[pc.uso, '%'], [pc.grados, '°C'], [pc.vatios, 'W']].filter(([v]) => v !== null).map(([v, u]) => `${Math.round(v)}${u === '%' ? '' : ' '}${u}`).join(' · ');
}

// ---- las que han fallado: cuántas, y saltar de una a otra
function conError() { const r = [], E = nat.estados; for (let i = 0; i < N; i++) if (E[i] === EST.error) r.push(i); return r; }
let verFallos = -1;
function fallos() { if (verFallos !== nat.verEstados) { verFallos = nat.verEstados; pintarPanel(); } }
function siguienteFallo(paso) {
  const l = conError();
  if (!l.length) { decir('no session has an error'); return; }
  const a = foco ? foco.id : paso > 0 ? -1 : N;
  const s = paso > 0 ? l.find((i) => i > a) ?? l[0] : l.findLast((i) => i < a) ?? l.at(-1);
  if (!foco || s !== foco.id) muroG.enfocar(s);
}
$('tfallos').onclick = (e) => siguienteFallo(e.shiftKey ? -1 : 1);

// de lejos, qué sesión hay bajo el ratón y cómo le fue
const COMO = ['', 'running', 'ok', 'no result (status 1)', 'error', 'stopped'];
function comoVa(s) {
  const e = nat.estados[s], st = nat.sesiones[s].status;
  return `kilotty-${s}${e ? ' · ' + COMO[e] : ''}${e === EST.error && st ? ` (status ${st})` : ''}`;
}
function alPasar(s, x, y) {
  const g = $('globo');
  if (s < 0 || foco || !nat) { g.hidden = true; return; }
  g.textContent = comoVa(s);
  g.hidden = false;
  const c = $('centro');
  g.style.left = `${Math.min(x + 14, c.clientWidth - g.offsetWidth - 4)}px`; g.style.top = `${Math.min(y + 18, c.clientHeight - g.offsetHeight - 4)}px`;
}

// Cómo acabó cada orden: cuántas sesiones y cuánto tardó
const LLENA = 0.8;   // desde aquí se avisa de la memoria
function cuenta(linea) {
  const u = nat.ultima;
  if (!u || !u.sesiones || !linea.trim()) { decir(''); return; }
  // compilar los núcleos es solo la primera vez: se dice, pero no cuenta en el tiempo
  const ms = u.ms - u.esperaMs, mon = nat.m.monton, lleno = mon.ocupado / mon.total;
  decir(`${acabadas(u.sesiones)} · ${fmtMs(ms)}${lleno >= LLENA ? ` · memory ${Math.floor(100 * lleno)}% full` : ''}`,
    `${sesionesTxt(u.sesiones)} in ${fmtMs(ms)} (GPU: ${fmtMs(u.gpuMs ?? 0)}).` +
    (u.esperaMs > 50 ? `\nBefore that, ${fmtMs(u.esperaMs)} of preparation, only the first time.` : ''));
}
// cuántas han acabado ya de las que están en marcha (el motor las va contando)
let van = [], verVan = 0;
function avance() {
  const E = nat.estados; let q = van.length;
  if (nat.verEstados === verVan) q = 0; else for (const s of van) if (E[s.id] === EST.enMarcha) q--;
  const p = van.length ? q / van.length : 0;
  $('avance').style.width = `${100 * p}%`; $('tmarcha').textContent = `${Math.floor(100 * p)}%`;
  return van.length > 1 && q ? `${q} of ${acabadas(van.length)}` : 'running';
}

// Mientras se prepara la GPU: cuánto va y, si una orden espera, por qué
let ordenEn = 0;
function compilando() {
  if (!nat) return;
  const m = nat.m, f = m.esperando;
  if (f) {
    const quedan = f.filter((e) => !m.p[e]);
    if (quedan.length) decir(`preparing this command${quedan.some((e) => e.startsWith('awk_')) ? ' (awk takes a few seconds, only the first time)' : ', only the first time'} · ${fmtMs(performance.now() - ordenEn)}`);
    return;
  }
  if (ordenEn) { const t = avance(); if (performance.now() - ordenEn > 400) decir(`${t} · ${fmtMs(performance.now() - ordenEn)}`); return; }
  if (nat.ultima || retomado) return;
  const { hechos, total } = m.progreso();
  // sin nada que hacer aún: por dónde empezar, si no lo está diciendo ya la bienvenida
  decir(hechos < total ? `preparing the GPU: ${Math.floor(100 * hechos / total)}%` : m.monton.ocupado || !$('tarjeta').hidden ? '' : 'No files yet: “Sample data”, below, adds some');
}
let retomado = false;

async function ejecutar(linea, sesiones) {
  ordenEn = performance.now();
  van = sesiones; verVan = nat.verEstados;
  const reloj = setInterval(() => { compilando(); fallos(); document.body.classList.add('corriendo'); }, 250);
  quitarLinea(); corre++; eco();
  try {
    const u = await nat.ejecutar(linea, { sesiones });
    if (u.cortada) decir(`stopped after ${fmtMs(u.ms)}`); else cuenta(linea);
  } catch (e) {
    if (!muerta) aviso('Error: ' + (e.message ?? e));
    console.error(e);
  }
  clearInterval(reloj); ordenEn = 0;
  document.body.classList.remove('corriendo'); $('tmarcha').textContent = '';
  fallos(); sucio();
  corre--;
  if (muerta) return;
  if (L.txt) pintar();
  eco(); drenar();
  if (muroG?.presenta != null) setTimeout(() => { if (!muerta) muroG.alejar(); }, 2500);   // que dé tiempo a leer el resultado
}

// ---- guardar: un par de segundos después de la última orden, si nadie tiene prisa
let cambios = 0, guardados = 0, relojG = 0, falloG = '';
function sucio() { cambios++; clearTimeout(relojG); relojG = setTimeout(guardarYa, 1500); pintarSistema(); }
async function guardarYa() {
  if (!G?.puede || muerta || corre || cambios === guardados) return;
  const de = cambios;
  try {
    if (await G.guardar(() => corre > 0 || muerta || cambios !== de)) { guardados = de; falloG = ''; } else if (!muerta) { clearTimeout(relojG); relojG = setTimeout(guardarYa, 1500); }
  } catch (e) {
    const t = e.name === 'QuotaExceededError' ? 'the browser storage is full' : e.message ?? String(e);
    if (!muerta && !falloG) aviso(`Could not save: ${t}. The files are still here, but they will be lost when you close the page (use Files → Download, in the panel).`);
    falloG = t;
  }
  pintarSistema();
}
const hora = (ms) => { const d = new Date(ms), h = new Date(); return `${d.toDateString() === h.toDateString() ? '' : 'on ' + d.toLocaleDateString('en', { day: 'numeric', month: 'long' }) + ' '}at ${d.toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`; };
function textoGuardado() {
  return !G || (!G.puede && !G.motivo) ? 'Nothing is saved here.' : !G.puede || falloG ? `Not saving: ${falloG || G.motivo}.`
    : cambios !== guardados ? 'Saving…' : G.cuando ? `Saved ${hora(G.cuando)}` : 'Saves by itself after each command.';
}
document.addEventListener('visibilitychange', () => { if (document.hidden && cambios !== guardados) { clearTimeout(relojG); guardarYa(); } });
// Ctrl+W (borrar una palabra en una terminal) cierra la pestaña y no se puede evitar: al menos, que pregunte
let saliendo = false;
addEventListener('beforeunload', (e) => { if (!saliendo && !muerta && nat && (corre || cambios !== guardados)) e.preventDefault(); });

// lo escrito antes, en cualquier número de sesiones
const HIST = 'kilotty.historial';
function guardarHist() { try { localStorage.setItem(HIST, JSON.stringify(L.hist.slice(-500))); } catch { /* sin sitio: da igual */ } }

// ---- escribir en el propio prompt (con la pantalla en la GPU): linea.js guarda la línea y la GPU la dibuja
// detrás del prompt de cada sesión a la que va: las elegidas
const destino = () => (elegidas ? elegidas.map((i) => nat.sesiones[i]) : nat.sesiones);
const L = new Linea({ completar: (antes) => { nat.ponerSistema(antes, [destino()[0]]); return completar(destino()[0], antes); } });
let corre = 0;         // líneas en marcha: mientras, lo que se teclea espera en teclas
const teclas = [];
window.linea = L;
try { L.hist = JSON.parse(localStorage.getItem(HIST) ?? '[]').filter((x) => typeof x === 'string'); L.vaciar(); } catch { /* sin historial */ }

function dibujarLinea(t) { for (const s of destino()) nat.P.linea(s.id, t); }
function quitarLinea() { if (!corre && nat) dibujarLinea(''); }
function pintar() {
  if (!nat || corre) return;
  dibujarLinea(L.dibujo());
  nat.P.volcar();
  if (muroG && muroG.atras) { muroG.atras = 0; muroG.sucio = true; }
  eco();
}
// la línea, con su cursor, en un elemento de la página
function dibujarEn(e) {
  const c = document.createElement('i'), t = (x) => x.replace(/\n/g, '⏎');
  c.textContent = L.cur < L.txt.length ? t(L.txt[L.cur]) : ' ';
  e.replaceChildren(t(L.txt.slice(0, L.cur)), c, t(L.txt.slice(L.cur + 1)));
  return c;
}
// La línea del prompt, también en la caja del panel. Con el panel plegado, en grande sobre el muro, con a quién va, si no
// va solo a la sesión en la que se está (ahí ya se lee en el prompt)
function eco() {
  const hay = !corre && !!(L.txt || L.busca), l = $('linea'), sobre = $('panel').hidden && N > 1 && !soloFoco();
  l.classList.toggle('vacio', !hay);
  if (hay) {
    const c = dibujarEn(l), caja = $('caja');
    if (c.offsetTop + c.offsetHeight > caja.scrollTop + caja.clientHeight || c.offsetTop < caja.scrollTop) c.scrollIntoView({ block: 'nearest' });
  } else l.textContent = !nat ? 'Preparing the GPU…' : corre ? 'Running: Ctrl+C stops it' : 'Type a command (help lists them)';
  $('opciones').textContent = !hay ? '' : L.busca ? L.debajo() : L.debajo().split(/ {2,}|\n/).filter(Boolean).join('   ');   // las columnas son para 80 letras

  const invita = !sobre || hay ? '' : !nat ? 'Preparing the GPU…' : !corre && !nat.ultima && !retomado && $('tarjeta').hidden && !foco ? `Type a command: it goes to ${deQuien()} (help lists them)` : '';
  $('lineat').hidden = !(sobre && hay) && !invita;
  pista();
  if ($('lineat').hidden) return;
  const e = $('eco');
  e.classList.toggle('vacio', !hay);
  $('aquien').textContent = hay ? `to ${deQuien()}` : '';
  $('debajot').textContent = hay ? L.debajo() : '';
  if (!hay) { e.textContent = invita; return; }
  const c = dibujarEn(e);
  e.scrollLeft = Math.max(0, c.offsetLeft - e.clientWidth + 40);
}
// un clic en la línea pone ahí el cursor
$('linea').addEventListener('click', (e) => {
  if (corre || !L.txt || L.busca) return;
  const p = document.caretPositionFromPoint?.(e.clientX, e.clientY), r = p ? null : document.caretRangeFromPoint?.(e.clientX, e.clientY);
  const nodo = p?.offsetNode ?? r?.startContainer, trozos = [...$('linea').childNodes], k = trozos.findIndex((x) => x === nodo || x.contains(nodo));
  if (k < 0) return;
  const cur = trozos.slice(0, k).reduce((a, x) => a + x.textContent.length, 0) + (p?.offset ?? r.startOffset);
  L.cur = Math.min(L.txt.length, cur); L.aux = '';
  pintar();
});
$('lanzar').onclick = () => hacer(() => { if (L.txt.trim()) intro(); });
// cambiar a quién va lo escrito: la línea a medias se va con el cursor. Lo tecleado que aún esperaba a que acabase la
// orden en marcha se descarta: era para las de antes
function mudar(f) {
  teclas.length = 0;
  quitarLinea();
  f();
  pintarPanel();
  if (corre) { eco(); return; }
  pintar();
  $('teclado').focus();
}
function drenar() { while (teclas.length && !corre) teclas.shift()(); }
// también lo tecleado o pegado mientras arranca (sin muro aún) espera: main() lo saca al acabar
const hacer = (f) => { if (corre || !muroG) teclas.push(f); else f(); };

function intro() {
  const l = L.txt;
  if (l.trim()) $('tarjeta').hidden = true;
  L.guardar(l); guardarHist(); L.vaciar();   // ejecutar quita la línea del prompt, y la orden sale con su eco
  ejecutar(l, destino());
  if (/^\s*(exit|logout)\s*$/.test(l) && foco) hacer(cerrar);   // como Ctrl+D
}
// Ctrl+C sin nada en marcha: la línea se queda escrita con ^C, y un prompt nuevo
function dejarLinea() {
  const P = nat.P;
  for (const s of destino()) {
    P.linea(s.id, L.txt); P.texto(s.id, '^C\n');
    s.pendiente = ''; s.status = 130;
    P.prompt(s.id, s.plantillaPrompt());
  }
  P.volcar(); L.vaciar(); eco();
}
// Ctrl+L: lo que se ve pasa a la historia y el prompt queda arriba
function despejar() {
  for (const s of destino()) { nat.P.linea(s.id, ''); nat.P.texto(s.id, `\x1b[${nat.P.vis};1H${'\n'.repeat(nat.P.vis)}\x1b[H`); nat.P.prompt(s.id, s.plantillaPrompt()); }
  pintar();
}
async function copiar() {
  const t = await muroG.textoSel();
  muroG.deseleccionar();
  if (!t) return;
  try { await navigator.clipboard.writeText(t); }
  catch {   // sin permiso, o la página no va por https ni localhost
    const k = $('teclado'); k.value = t; k.select(); document.execCommand('copy'); k.value = '';
  }
}
function pegar(t) { t = t.replace(/[\r\n]+$/, ''); if (t) hacer(() => { L.poner(t); pintar(); }); }

const NUESTRAS = new Set(['F3', 'F8', 'F9', 'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
function nombreTecla(e) {
  if (e.metaKey || e.isComposing || e.key === 'Dead' || e.key === 'Process') return null;
  // AltGr (en Windows, Ctrl+Alt): |, @, #, \, ~… son letras, no atajos
  if (e.getModifierState?.('AltGraph') || (e.ctrlKey && e.altKey)) return NUESTRAS.has(e.key) ? e.key : null;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (e.ctrlKey) return e.shiftKey ? 'C-S-' + k : 'C-' + k;
  if (e.altKey) return 'M-' + k;
  if (e.shiftKey && (k === 'PageUp' || k === 'PageDown' || k === 'F8' || k === 'F3')) return 'S-' + k;
  return NUESTRAS.has(k) ? k : null;
}
const DE_LA_LINEA = /^(C-[abdefhknprstuwy]|C-Arrow(Left|Right)|C-(Backspace|Delete)|M-([bdf.<>]|Backspace|Arrow(Left|Right))|C-g)$/;

function parar() { teclas.length = 0; nat.cortar(); }
$('parar').onclick = parar;

function alTeclear(e) {
  const k = nombreTecla(e);
  if (!k || muerta) return;
  if (!muroG) {   // arrancando: solo lo que es de la línea
    if (k === 'C-c') { e.preventDefault(); teclas.length = 0; return; }
    if (['F3', 'F8', 'F9', 'Escape'].includes(k) || /^(S|C-S)-/.test(k)) return;
  }
  const sel = !!muroG?.haySeleccion();
  if (k === 'F8' || k === 'S-F8') { e.preventDefault(); siguienteFallo(k === 'F8' ? 1 : -1); return; }
  if (k === 'F9') { e.preventDefault(); panel.plegar(); return; }
  if (k === 'C-S-f') { e.preventDefault(); panel.plegar(false); busqueda.abrir(); return; }
  if (k === 'F3' || k === 'S-F3') { e.preventDefault(); if (busqueda.activa()) busqueda.siguiente(k === 'F3' ? 1 : -1); else { panel.plegar(false); busqueda.abrir(); } return; }
  if (k === 'C-S-c' || (k === 'C-c' && sel)) { e.preventDefault(); copiar(); return; }
  if (k === 'C-S-v' || k === 'C-v') return;   // lo pega el navegador (evento paste)
  if (k === 'S-PageUp' || k === 'S-PageDown') { e.preventDefault(); if (foco) muroG.historia((k === 'S-PageUp' ? 1 : -1) * (nat.P.vis - 1)); return; }
  if (k === 'C-c') { e.preventDefault(); if (ordenEn) parar(); else hacer(dejarLinea); return; }
  if (k === 'Escape' && !L.busca) { e.preventDefault(); if (sel) muroG.deseleccionar(); else if (foco && N > 1) cerrar(); else if (elegidas) elegir(null); else if (busqueda.activa()) busqueda.limpiar(); return; }
  if (!NUESTRAS.has(k) && k !== 'C-l' && !DE_LA_LINEA.test(k)) return;
  e.preventDefault();
  muroG?.deseleccionar();
  hacer(() => {
    if (k === 'Enter') { intro(); return; }
    if (k === 'C-l') { despejar(); return; }
    if (k === 'C-d' && !L.txt) { if (foco) cerrar(); return; }
    if (L.tecla(k)) pintar();
  });
}
function prepararTeclado() {
  const T = $('teclado');
  T.addEventListener('keydown', alTeclear);
  const llega = () => { const t = T.value; T.value = ''; if (t && !muerta) { muroG?.deseleccionar(); hacer(() => { L.poner(t); pintar(); }); } };
  T.addEventListener('input', (e) => { if (!e.isComposing) llega(); });
  T.addEventListener('compositionend', llega);   // acentos con tecla muerta
  T.addEventListener('paste', (e) => { e.preventDefault(); if (!muerta) pegar(e.clipboardData.getData('text/plain')); });
  const antes = T.value; T.value = ''; pegar(antes);   // lo que entró en el cuadro (autofocus) antes de cargar esto
  // el teclado es siempre de la terminal: pulsar en la página no se lo quita
  for (const id of ['panel', 'tira', 'tarjeta', 'wallgpu', 'lineat']) $(id).addEventListener('mousedown', (e) => { if (e.target.closest('select, input')) return; e.preventDefault(); T.focus(); });
  // con el tabulador se llega también a los botones: ahí, Intro y el espacio son suyos
  addEventListener('keydown', (e) => {
    if (e.target === T || document.querySelector('dialog[open]')) return;
    if (e.target.closest?.('input')) return;
    if (e.target.closest?.('select, button, a, summary') && ['Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    if (e.target.closest?.('select') && e.key.length === 1) return;
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
    T.focus(); alTeclear(e);
  });
  for (const d of document.querySelectorAll('dialog')) d.addEventListener('close', () => T.focus());
  // botón derecho: copiar lo seleccionado o, si no hay nada, pegar
  $('wallgpu').addEventListener('contextmenu', async (e) => {
    e.preventDefault();
    if (muroG?.haySeleccion()) { copiar(); return; }
    try { pegar(await navigator.clipboard.readText()); } catch { aviso('The browser does not allow reading the clipboard with the mouse: paste with Ctrl+V.'); }
  });
}
prepararTeclado();
const panel = prepararPanel({
  n: N, elegir, muro: cerrar, siguiente: siguienteFallo,
  entrar(s) { if (muroG && !muerta) muroG.enfocar(s); },
  estado: (s) => (nat ? comoVa(s) : `kilotty-${s}`),
  alPlegar: () => eco(),
  pasar(s) { if (muroG && muroG.marca !== s) { muroG.marca = s; muroG.sucio = true; } },   // y en el muro, su ventana
});
pintarPanel(); panel.acomodar();

// ---- buscar un texto en todas las pantallas (buscar.js): se encienden en el mapa y en el muro donde sale
const busqueda = prepararBusqueda({
  n: N, elegir, pantalla: () => nat.P,
  hallar(marcas, ids) {
    let h = null;
    if (ids) { h = new Uint8Array(N); for (const s of ids) h[s] = 1; }
    muroG.hallar(marcas); panel.mapa.poner({ halladas: h });
  },
  ir(s, fila) { if (foco?.id !== s) muroG.enfocar(s); muroG.verFila(fila); },
  async viendo() { return foco && await muroG.mirar() ? { s: foco.id, fila: muroG.base - muroG.atras } : null; },
  fallo(e) { if (!muerta) aviso('Could not search: ' + (e.message ?? e)); console.error(e); },
});

// ---- datos propios: subir (botones o soltar en la página) y descargar
async function traer(ficheros, carpeta) {
  if (!ficheros.length) return;
  const bytes = ficheros.reduce((a, f) => a + f.b.length, 0);
  let modo = 'todas', nombre = '';
  const sesiones = destino();
  if (sesiones.length > 1) {
    const dlg = $('dlg');
    $('dlgtxt').textContent = `${ficheros.length} file${ficheros.length === 1 ? '' : 's'} (${(bytes / 2 ** 20).toFixed(1)} MB) for ${deQuien()}. ` +
      `“The same in all”: every session gets its own copy of everything. “One per session”: the first (by name) goes to the first session, the second to the next one…, ` +
      `all with the same name, so that one command works in all of them.`;
    $('dlgnom').value = carpeta || 'data';
    $('dlgnom').parentElement.hidden = ficheros.length < 2;
    modo = await new Promise((ok) => {
      $('dlgtodas').onclick = () => ok('todas'); $('dlgreparto').onclick = () => ok('reparto'); $('dlgno').onclick = () => ok(null);
      dlg.onclose = () => ok(null);
      dlg.showModal();
    });
    dlg.close();
    if (!modo) return;
    nombre = $('dlgnom').value.trim() || 'data';
  }
  try {
    const t0 = performance.now();
    const r = await ponerFicheros(nat, ficheros, { modo, nombre, sesiones });
    decir(`uploaded: ${r}, in ${fmtMs(performance.now() - t0)}`);
    aviso('');
  } catch (e) { aviso('Could not upload: ' + (e.message ?? e)); }
  sucio();
}
$('subir').onclick = () => $('fsubir').click();
$('subirdir').onclick = () => $('fsubirdir').click();
$('fsubir').onchange = async (e) => { const f = await leerElegidos(e.target.files); e.target.value = ''; traer(f); };
$('fsubirdir').onchange = async (e) => {
  const f = await leerElegidos(e.target.files); e.target.value = '';
  traer(f, f[0]?.ruta.split('/')[0]);
};
addEventListener('dragover', (e) => { e.preventDefault(); if (muroG) document.body.classList.add('soltando'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('soltando'); });
addEventListener('drop', async (e) => {
  e.preventDefault(); document.body.classList.remove('soltando');
  if (!muroG || muerta) return;
  const unaCarpeta = e.dataTransfer.items.length === 1 && e.dataTransfer.items[0].webkitGetAsEntry?.()?.isDirectory;
  const f = await leerSoltado(e.dataTransfer);
  // una carpeta soltada para repartir: cada sesión recibe un fichero suyo, sin la carpeta delante
  traer(f, unaCarpeta ? f[0]?.ruta.split('/')[0] : '');
});
$('bajar').onclick = async () => {
  $('bajar').disabled = true;
  try {
    const t0 = performance.now();
    const r = await descargarTar(nat, destino(), (t) => decir(t));
    decir(`downloaded ${r.ficheros} files: ${fmtMB(r.bytes)}, ${fmtMB(r.gz)} compressed, in ${fmtMs(performance.now() - t0)}`);
  } catch (e) { aviso('Could not download: ' + (e.message ?? e)); }
  $('bajar').disabled = false;
};

// ---- los datos de ejemplo y las órdenes para probar: en la bienvenida y en el menú
const hayEjemplos = () => destino().every((s) => s.fs.get('/home/user/access.log')?.t === 'f' && s.fs.get('/home/user/sales.csv')?.t === 'f');
async function ponerEjemplos() {
  if (hayEjemplos()) return;
  const mon = nat.m.monton, sesiones = destino(), E = ejemplos(N, Math.min(mon.total * 0.25, (mon.total - mon.ocupado) * 0.5)), t0 = performance.now();
  decir('preparing the sample data…');
  await new Promise((ok) => setTimeout(ok));   // que se vea
  await nat.subir('/home/user/access.log', E.log, { sesiones });
  await nat.subir('/home/user/sales.csv', E.sales, { sesiones });
  decir(`sample data ready in ${fmtMs(performance.now() - t0)}`);
  sucio();
}
function tarjeta(primera) {
  $('tarjetat').textContent = primera ? (N === 1 ? 'A Linux terminal on the GPU' : `${N} Linux terminals on the GPU`) : 'Sample data';
  $('tarjetap').textContent = `${N === 1 ? 'Click' : 'What you type goes to all of them at once. Click'} one of these to try it: ${N === 1 ? 'it creates an access.log and a sales.csv' : 'each session gets a different access.log and sales.csv'}.`;
  $('pruebas').replaceChildren(...PRUEBAS.map(([t, l]) => {
    const b = document.createElement('button'), a = document.createElement('span'), c = document.createElement('code');
    a.textContent = t; c.textContent = l; c.title = l; b.append(a, c);
    b.onclick = () => hacer(() => probar(l));
    return b;
  }));
  $('tarjeta').hidden = false;
  eco();
}
async function probar(l) {
  if (corre || muerta) return;
  corre++;
  try { await ponerEjemplos(); } catch (e) { corre--; aviso('Could not create the sample data: ' + (e.message ?? e)); return; }
  corre--;
  L.vaciar(); L.guardar(l); guardarHist(); L.vaciar();
  $('teclado').focus();
  ejecutar(l, destino());
}
$('tarjetax').onclick = () => { $('tarjeta').hidden = true; compilando(); eco(); };
$('ejemplo').onclick = () => tarjeta(false);

// ---- la ayuda y empezar de cero
$('bayuda').onclick = () => $('dlgayuda').showModal();
$('ayudax').onclick = () => $('dlgayuda').close();
$('decero').onclick = () => { $('ceron').textContent = sesionesTxt(N); $('dlgcero').showModal(); };
$('cerono').onclick = () => $('dlgcero').close();
$('cerosi').onclick = async () => {
  saliendo = true;
  try { await G?.borrar(); location.reload(); } catch (e) { saliendo = false; $('dlgcero').close(); aviso('Could not delete what was saved: ' + (e.message ?? e)); }
};
const TAMANOS = [1, 16, 64, 256, 1024, 2048, 4096, 8192];
$('cuantas').replaceChildren(...[...new Set([...TAMANOS, N])].sort((a, b) => a - b).map((n) => new Option(sesionesTxt(n), n, n === N, n === N)));
$('cuantas').onchange = (e) => { const p = new URLSearchParams(location.search); p.set('n', e.target.value); e.target.value = N; location.search = p; };

// ---- cuando la GPU no está, o se va
function sinGPU(titulo, texto, boton = 'Try again') {
  $('gput').textContent = titulo; $('gpup').textContent = texto; $('gpub').textContent = boton;
  $('gpub').onclick = () => { saliendo = true; sessionStorage.setItem('kilotty.reinicio', '1'); location.reload(); };
  $('dlggpu').oncancel = (e) => e.preventDefault();
  if (!$('dlggpu').open) { for (const d of document.querySelectorAll('dialog[open]')) d.close(); $('dlggpu').showModal(); }
}
function perdida(info) {
  if (saliendo) return;
  muerta = true; clearTimeout(relojG);
  if (muroG) muroG.parado = true;
  decir('the GPU has stopped'); eco();
  console.error('GPU lost:', info.reason, info.message);
  sinGPU('The GPU has stopped', 'The driver closed the connection. This usually happens because a command was too big or because another program filled the GPU memory. ' +
    (G?.cuando ? `After restarting, everything comes back as it was ${hora(G.cuando)}${cambios !== guardados ? '; what the last command did is lost' : ''}.` : 'Nothing was saved: it starts from scratch.'), 'Restart');
}
async function hayGPU() {
  if (!navigator.gpu) {
    sinGPU('This browser does not have WebGPU', isSecureContext ? 'You need a recent Chrome, Edge or Brave with hardware acceleration turned on (Settings → System).' : 'WebGPU only works on localhost or over https: open the page at http://localhost:8080/.');
    return false;
  }
  // recién reiniciada, puede tardar unos segundos en volver
  const veces = sessionStorage.getItem('kilotty.reinicio') ? 8 : 2;
  sessionStorage.removeItem('kilotty.reinicio');
  for (let k = 0; k < veces; k++) {
    if (await navigator.gpu.requestAdapter()) return true;
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  sinGPU('GPU not found', 'The browser is not offering it right now. If it has just stopped, close the browser completely and open it again; otherwise, check that hardware acceleration is turned on (Settings → System).');
  return false;
}

// En un móvil o una tableta, sin ratón ni teclado: se avisa antes de reservar nada
async function enMovil() {
  if (!matchMedia('(pointer: coarse)').matches || matchMedia('(any-pointer: fine)').matches) return;
  const d = $('dlggpu'), enlaces = [...d.querySelectorAll('a')];
  $('gput').textContent = 'Better on a computer';
  $('gpup').textContent = 'This page needs a keyboard and a graphics card, and it reserves about 3 GB of memory. On a phone it will most likely not work.';
  $('gpub').textContent = 'Open it anyway';
  for (const a of enlaces) a.style.display = 'none';
  const v = document.createElement('meta'); v.name = 'viewport'; v.content = 'width=device-width'; document.head.append(v);   // el aviso, a tamaño de leerse
  await new Promise((ok) => { $('gpub').onclick = ok; d.oncancel = (e) => e.preventDefault(); d.showModal(); });
  for (const a of enlaces) a.style.display = '';
  v.content = 'width=980';   // y la terminal, entera
  d.close();
}

async function main() {
  eco();
  await enMovil();
  performance.mark('empieza');
  if (!await hayGPU()) { decir(''); return; }
  performance.mark('adaptador');
  let nuevo;
  try {
    nuevo = await Nativo.crear({ n: N, esperar: false, pantalla: 'gpu' });   // la terminal, al momento; los núcleos compilan detrás
  } catch (e) {
    sinGPU('Could not prepare the GPU', `${e.message ?? e}\nAnother program may be using the GPU memory.`);
    throw e;
  }
  nat = window.nat = nuevo;
  performance.mark('motor');
  nat.m.device.lost.then(perdida);
  L.cols = nat.P.cols;
  let r = null;
  if (q.get('guardar') !== 'no' && q.get('save') !== 'no') {
    decir('restoring what was saved…');
    G = window.guardado = await Guardado.abrir(nat);
    try { r = await G.retomar((a, b) => decir(`restoring what was saved: ${Math.min(100, Math.floor(100 * a / b))}%`)); }
    catch (e) { aviso(`${e.message}. Starting without it, and it will not be overwritten (System → Start over, in the panel, deletes it).`); }
    if (muerta) return;
    if (!G.puede && !r && $('aviso').hidden) aviso(`Files are not saved here: ${G.motivo}.`);
  }
  performance.mark('retomado');
  for (const s of nat.sesiones) nat.P.prompt(s.id, s.plantillaPrompt());
  nat.P.volcar();
  muroG = window.muro = await Muro.crear($('wallgpu'), nat.P, { alEnfocar: (id) => abrir(nat.sesiones[id]), alMuro: () => { if (foco) cerrar(); }, alPasar, alDibujar: () => { if (muroG) { panel.mapa.camara(muroG); pista(); } } });
  for (const b of document.querySelectorAll('.nec')) b.disabled = false;
  $('lanzar').disabled = false;
  panel.mapa.camara(muroG); pintarPanel(); pintarSistema();
  vigilar({ info: nat.m.info, poner: pintarTarjeta, mirar: () => !muerta && !document.hidden && !$('panel').hidden && $('sistema').open });
  if (N === 1) muroG.enfocar(0);
  if (r && (r.ficheros || L.hist.length)) { retomado = true; decir(`restored: ${r.ficheros} ${r.ficheros === 1 ? 'file' : 'files'} (${fmtMB(r.bytes)}), as it was ${hora(r.cuando)}`); }
  else decir('');
  nat.m.alCompilar = compilando;
  compilando();
  nat.m.listos.catch((e) => { if (!muerta) aviso('Could not prepare the GPU: ' + e.message); });
  // la bienvenida, una sola vez, sea cual sea el número de sesiones; luego, en el panel, Ficheros → Datos de ejemplo
  let vista = true; try { vista = localStorage.getItem('kilotty.bienvenida') === 'no'; localStorage.setItem('kilotty.bienvenida', 'no'); } catch { /* sin sitio donde apuntarlo: no sale */ }
  if (!vista) { tarjeta(true); if (N > 1 && !muroG.leible()) muroG.presentar(); }
  compilando();
  pintar(); $('teclado').focus(); drenar();
  performance.mark('lista');
}
main();
