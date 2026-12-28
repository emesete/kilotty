// El panel de la izquierda: a quién se escribe (el mapa y los grupos), y plegarlo, ensancharlo y recordar cómo se dejó.
// Quién está elegido lo decide la página (pagina.js); aquí se dibuja y se avisa de lo que se pulsa.
//   const P = prepararPanel({ n, elegir(ids | null), entrar(id), muro(), siguiente(), pasar(id), estado(id) → 'kilotty-7 · ok' });
//   P.pintar({ ids, foco, errores });   P.mapa.camara(muro);   P.plegar();
import { Mapa, rangos, deRangos } from './mapa.js';

const $ = (id) => document.getElementById(id);
const leer = (k, si) => { try { return JSON.parse(localStorage.getItem(k)) ?? si; } catch { return si; } };
const apuntar = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin sitio donde apuntarlo: da igual */ } };
const iguales = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);

export function prepararPanel({ n, elegir, entrar, muro, siguiente, pasar, estado, alPlegar = () => {} }) {
  // ---- plegarlo, su ancho y sus secciones
  const COMO = 'kilotty.panel', como = { plegado: innerWidth < 760, ancho: 0, cerradas: [], ...leer(COMO, {}) };
  const panel = $('panel'), asa = $('asa');
  function poner() {
    panel.hidden = asa.hidden = como.plegado; $('tira').hidden = !como.plegado;
    panel.style.width = como.ancho ? `${como.ancho}px` : '';
  }
  const plegar = (si = !como.plegado) => { como.plegado = si; poner(); acomodar(); apuntar(COMO, como); alPlegar(); };
  $('plegar').onclick = () => plegar(true);
  $('abrir').onclick = () => plegar(false);
  // Solo se apunta lo que pliega el usuario. «Sistema» lo pliega también acomodar(), mientras él no lo haya tocado
  const sistema = $('sistema'), pulsadas = new Set();
  for (const d of panel.querySelectorAll('details')) {
    d.open = !como.cerradas.includes(d.id);
    d.querySelector('summary').addEventListener('click', () => pulsadas.add(d));
    d.addEventListener('toggle', () => {
      if (!pulsadas.delete(d)) return;
      como.cerradas = [...como.cerradas.filter((x) => x !== d.id), ...(d.open ? [] : [d.id])];
      if (d === sistema) como.sistema = true;
      apuntar(COMO, como);
    });
  }
  // En una ventana baja, «Sistema» en una línea, para que se vea dónde se escribe (la caja y lo que está pasando)
  function acomodar() {
    if (como.plegado || como.sistema || como.cerradas.includes('sistema')) return;
    sistema.open = true;
    if ($('marcha').getBoundingClientRect().bottom + panel.scrollTop > panel.clientHeight) sistema.open = false;
  }
  addEventListener('resize', acomodar);
  const ancho = (w) => { como.ancho = Math.round(Math.max(240, Math.min(innerWidth * 0.5, w))); poner(); };
  asa.addEventListener('pointerdown', (e) => { e.preventDefault(); asa.setPointerCapture(e.pointerId); });
  asa.addEventListener('pointermove', (e) => { if (asa.hasPointerCapture(e.pointerId)) ancho(e.clientX - panel.getBoundingClientRect().left); });
  asa.addEventListener('pointerup', () => apuntar(COMO, como));
  asa.addEventListener('dblclick', () => { como.ancho = 0; poner(); apuntar(COMO, como); });
  asa.addEventListener('keydown', (e) => {
    const d = { ArrowLeft: -20, ArrowRight: 20 }[e.key];
    if (d) { e.preventDefault(); e.stopPropagation(); ancho(panel.offsetWidth + d); apuntar(COMO, como); }
  });
  poner();

  // ---- las elegidas
  let ids = null, foco = null, errores = [];
  $('elegidas').hidden = n === 1;
  const mapa = new Mapa($('mapa'), {
    n, alEntrar: entrar,
    alElegir(l, sumar) {
      if (!sumar) { elegir(l); return; }
      const s = new Set(ids ?? []);
      if (l.length === 1 && s.has(l[0])) s.delete(l[0]); else for (const x of l) s.add(x);
      elegir(s.size ? [...s].sort((a, b) => a - b) : null);
    },
    alPasar(s) { $('bajo').textContent = s < 0 ? '' : estado(s); pasar(s); },
  });

  // los grupos con nombre, aparte para cada número de sesiones
  const GRUPOS = `kilotty.grupos.${n}`;
  let grupos = [];
  for (const g of [leer(GRUPOS, [])].flat()) { const l = typeof g?.ids === 'string' ? deRangos(g.ids, n) : null; if (l && g.nombre) grupos.push({ nombre: String(g.nombre), ids: l }); }
  const guardar = () => apuntar(GRUPOS, grupos.map((g) => ({ nombre: g.nombre, ids: rangos(g.ids) })));

  function boton(t, f, { on = false, clase = '', titulo = '' } = {}) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = `ficha ${clase}`; b.textContent = t; b.title = titulo; b.onclick = f;
    if (on) b.classList.add('on');
    if (!clase.includes('accion')) b.setAttribute('aria-pressed', String(on));
    return b;
  }
  function nombrar() {
    const i = document.createElement('input');
    i.placeholder = 'group name'; i.maxLength = 30; i.className = 'nombre'; i.setAttribute('aria-label', 'Group name');
    const de = ids;
    i.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { fichas(); $('teclado').focus(); }
      if (e.key !== 'Enter' || !i.value.trim()) return;
      const nombre = i.value.trim();
      grupos = [...grupos.filter((g) => g.nombre !== nombre), { nombre, ids: de }];
      guardar(); fichas(); $('teclado').focus();
    });
    i.addEventListener('blur', () => { if (i.isConnected) fichas(); });
    $('acciones').lastElementChild.replaceWith(i); i.focus();
  }
  function fichas() {
    const r = [boton('All', () => elegir(null), { on: !ids })], a = [], g = grupos.find((x) => iguales(x.ids, ids));
    if (errores.length) r.push(boton(`${errores.length} with error${errores.length === 1 ? '' : 's'}`, () => elegir(errores), { on: iguales(errores, ids), clase: 'mal', titulo: 'Type only to the ones with an error' }));
    for (const x of grupos) r.push(boton(x.nombre, () => elegir(x.ids), { on: x === g, titulo: rangos(x.ids).slice(0, 200) }));
    if (errores.length) a.push(boton('Next error', () => siguiente(1), { clase: 'accion', titulo: 'F8; Shift + F8 for the previous one' }));
    if (foco !== null) a.unshift(boton('Back to the wall', muro, { clase: 'accion', titulo: 'Esc' }));
    if (g) a.push(boton('Forget group', () => { grupos = grupos.filter((x) => x !== g); guardar(); fichas(); }, { clase: 'accion', titulo: 'The sessions stay as they are; only the name is removed' }));
    else if (ids && ids.length > 1) a.push(boton('+ Save group', nombrar, { clase: 'accion' }));
    // si una ficha tiene el foco del teclado, no se le quita
    const cual = document.activeElement?.closest('.fichas') && document.activeElement.textContent;
    $('grupos').replaceChildren(...r); $('acciones').replaceChildren(...a);
    if (cual) [...r, ...a].find((b) => b.textContent === cual)?.focus();
  }

  // «7», «0-99, 200» o el nombre de un grupo
  const cual = $('cual'), mal = $('cualmal');
  cual.addEventListener('input', () => { mal.textContent = ''; });
  cual.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { cual.value = ''; mal.textContent = ''; $('teclado').focus(); return; }
    if (e.key !== 'Enter' || !cual.value.trim()) return;
    const t = cual.value.trim(), g = grupos.find((x) => x.nombre.toLowerCase() === t.toLowerCase()), l = g?.ids ?? deRangos(t, n);
    if (!l) { mal.textContent = `Type numbers from 0 to ${n - 1}, such as 7 or 0-15, or the name of a group.`; return; }
    cual.value = '';
    if (l.length === 1) entrar(l[0]); else elegir(l);
    $('teclado').focus();
  });

  return {
    mapa, plegar, acomodar,
    pintar(x) {
      ({ ids, foco, errores } = x);
      if (n === 1) return;
      let m = null;
      if (ids) { m = new Uint8Array(n); for (const s of ids) m[s] = 1; }
      const e = new Uint8Array(n); for (const s of errores) e[s] = 1;
      mapa.poner({ elegidas: m, foco, mal: (s) => e[s] === 1 });
      if (!$('acciones').querySelector('input')) fichas();
      const f = $('tfallos'); f.hidden = !errores.length; f.textContent = errores.length;
    },
  };
}
