// Dónde se va el tiempo de una línea en n sesiones: planear (JS), GPU (envío → resultado), leer salidas, resto.
//   const p = await import('/nativo/perfil.js'); await p.perfil({ n: 2048, bytes: 20000, lineas: [...] })
// Con fino: true, también las partes de cada ronda (Nativo.prof) y lo de fuera de las rondas.
// Con pantalla: 'js' o 'gpu', las salidas van a la pantalla de cada sesión (como en la terminal), sin capturarlas.
import { Nativo } from './shell.js';
import { texto } from './datos.js';

export async function perfil({ n = 2048, bytes = 20000, lineas = [], reps = 3, fino = false, pantalla = null } = {}) {
  const nat = await Nativo.crear({ n, pantalla: pantalla === 'gpu' ? 'gpu' : 'js' });
  for (const s of nat.sesiones) s.tty = !!pantalla;
  await nat.subir('t', (id) => texto(id, bytes));
  await nat.m.lentos;
  const m = nat.m;
  const T = { plan: 0, gpu: 0, leer: 0, envios: 0, lecturas: 0 };
  const planear = nat.planear.bind(nat);
  nat.planear = (...a) => { const t = performance.now(); try { return planear(...a); } finally { T.plan += performance.now() - t; } };
  const lote = m.lote.bind(m);
  m.lote = () => {
    const L = lote();
    const env = L.enviar.bind(L);
    L.enviar = async () => { const t = performance.now(); try { return await env(); } finally { T.gpu += performance.now() - t; T.envios++; } };
    return L;
  };
  const leer = m.leer.bind(m);
  m.leer = async (tr) => { if (!tr.length) return []; const t = performance.now(); try { return await leer(tr); } finally { T.leer += performance.now() - t; T.lecturas++; } };
  const ronda = nat.ronda.bind(nat);
  let tRonda = 0;
  nat.ronda = async () => { const t = performance.now(); try { return await ronda(); } finally { tRonda += performance.now() - t; } };
  const res = [];
  for (const l of lineas) {
    let mejor = null;
    for (let r = 0; r < reps; r++) {
      for (const k of Object.keys(T)) T[k] = 0;
      tRonda = 0;
      nat.prof = fino ? {} : null;
      for (const s of nat.sesiones) s.captura = pantalla ? null : { out: [], err: '' };
      const t0 = performance.now();
      const u = await nat.ejecutar(l);
      const total = performance.now() - t0;
      const x = { l, total, ...T, rondas: u.rondas, resto: total - T.plan - T.gpu - T.leer, fuera: total - tRonda };
      if (fino) for (const [k, v] of Object.entries(nat.prof)) if (k !== '_t' && typeof v === 'number') x[k] = v;
      if (!mejor || x.total < mejor.total) mejor = x;
    }
    res.push(Object.fromEntries(Object.entries(mejor).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 10) / 10 : v])));
  }
  nat.prof = null;
  m.device.destroy();
  return res;
}
