// Núcleos «indirectos» sin dispatchWorkgroupsIndirect.
//
// Por qué: en Linux (Dawn sobre Vulkan) cada dispatchWorkgroupsIndirect lleva una validación que cuesta
// ~0,6 ms; un sort de una tubería lanza ~100 y una línea típica, 10–30 (medido el 2026-12-21 en la 3090:
// 100 indirectos = 60 ms; 100 directos = 3 ms). En Windows (D3D12) apenas se notaba.
//
// Cómo: al cargar el WGSL, cada núcleo de la lista se convierte en una función normal (NOMBRE__v) y se
// genera un punto de entrada con su nombre que se lanza con dispatchWorkgroups(X, Y) directo. Cada grupo
// recorre en bucle los pasos x que le tocan (x, x + X, x + 2X…) hasta el tamaño que calculó la GPU
// (`pasos`/`sort_args` lo dejan en `ind`; aquí se lee como uniforme, ew_ind, para que el bucle sea
// uniforme y valgan las barreras). En cada vuelta después de la primera se ponen a cero, como al empezar un
// envío, las variables privadas y de grupo que usa el núcleo (directa o indirectamente).
//
// El anfitrión elige X: lo bastante para llenar la GPU y no mucho más de lo que hará falta (motor.js).

const quitarComentarios = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));

// la posición del cierre que empareja con la apertura en i
function pareja(s, i, a, c) {
  let n = 0;
  for (let k = i; k < s.length; k++) {
    if (s[k] === a) n++;
    else if (s[k] === c && --n === 0) return k;
  }
  throw new Error(`envolver: sin cerrar ${a} en ${i}`);
}
// separar por comas de primer nivel
function trozos(s) {
  const r = [];
  let n = 0, ini = 0;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '(' || c === '<' || c === '[') n++;
    else if (c === ')' || c === '>' || c === ']') n--;
    else if (c === ',' && n === 0) { r.push(s.slice(ini, k)); ini = k + 1; }
  }
  if (s.slice(ini).trim()) r.push(s.slice(ini));
  return r.map((x) => x.trim()).filter(Boolean);
}

// Las funciones de primer nivel: {nombre, ini (donde empiezan sus atributos), pIni, pFin (paréntesis),
// cIni, cFin (llaves del cuerpo), ids (identificadores que usa)}
function analizar(limpio) {
  const fns = new Map();
  const re = /\bfn\s+(\w+)\s*\(/g;
  let m, prof = 0, hasta = 0;
  const profEn = (pos) => { for (; hasta < pos; hasta++) { if (limpio[hasta] === '{') prof++; else if (limpio[hasta] === '}') prof--; } return prof; };
  while ((m = re.exec(limpio))) {
    if (profEn(m.index) !== 0) continue;
    const pIni = m.index + m[0].length - 1, pFin = pareja(limpio, pIni, '(', ')');
    const cIni = limpio.indexOf('{', pFin), cFin = pareja(limpio, cIni, '{', '}');
    // los atributos de delante (@compute @workgroup_size(…))
    let ini = m.index;
    const antes = limpio.slice(Math.max(0, m.index - 300), m.index);
    const at = /((?:@\w+(?:\s*\([^)]*\))?\s*)+)$/.exec(antes);
    if (at) ini = m.index - at[1].length;
    const ids = new Set(limpio.slice(cIni, cFin).match(/\b[A-Za-z_]\w*\b/g) ?? []);
    fns.set(m[1], { nombre: m[1], ini, pIni, pFin, cIni, cFin, ids, attrs: at ? at[1] : '' });
    re.lastIndex = cFin;
    profEn(cFin + 1);
  }
  return fns;
}

function globales(limpio) {
  const priv = new Map(), grupo = new Map();
  for (const m of limpio.matchAll(/^\s*var<private>\s+(\w+)\s*:\s*([^=;]+?)\s*(?:=\s*([^;]+?))?\s*;/gm)) priv.set(m[1], { tipo: m[2].trim(), ini: m[3]?.trim() ?? null });
  for (const m of limpio.matchAll(/^\s*var<workgroup>\s+(\w+)\s*:\s*([^;]+?)\s*;/gm)) grupo.set(m[1], { tipo: m[2].trim() });
  return { priv, grupo };
}

// lo que alcanza un núcleo: él y las funciones a las que llama, sin fin
function alcance(fns, nombre) {
  const vistas = new Set([nombre]), pila = [nombre], ids = new Set();
  while (pila.length) {
    const f = fns.get(pila.pop());
    for (const id of f.ids) {
      ids.add(id);
      if (fns.has(id) && !vistas.has(id)) { vistas.add(id); pila.push(id); }
    }
  }
  return ids;
}

function ponerACero(nombre, tipo) {
  const arr = /^array\s*<\s*(.+)\s*,\s*([^,>]+)\s*>$/.exec(tipo);
  const at = (t) => /^atomic\s*</.test(t);
  if (arr) {
    const [, el, n] = arr;
    if (/^array/.test(el.trim())) throw new Error(`envolver: ${nombre}: arrays de arrays en memoria de grupo`);
    const cero = at(el.trim()) ? `atomicStore(&${nombre}[ew_i], 0u);` : `${nombre}[ew_i] = ${el.trim()}();`;
    return `for (var ew_i = ew_li; ew_i < u32(${n}); ew_i += ew_nt) { ${cero} }`;
  }
  if (at(tipo)) return `if (ew_li == 0u) { atomicStore(&${nombre}, 0u); }`;
  return `if (ew_li == 0u) { ${nombre} = ${tipo}(); }`;
}

// code: el WGSL; nombres: los núcleos a envolver (los que no estén, se ignoran).
// → { code, envueltos: Set }
export function envolver(code, nombres) {
  const limpio = quitarComentarios(code);
  const fns = analizar(limpio);
  const { priv, grupo } = globales(limpio);
  const envueltos = new Set();
  const cambios = [];   // [ini, fin, texto]
  const nuevos = [];
  for (const k of nombres) {
    const f = fns.get(k);
    if (!f || !/@compute/.test(f.attrs)) continue;
    const ws = /@workgroup_size\s*\(([^)]*)\)/.exec(f.attrs);
    if (!ws) continue;
    const dims = trozos(ws[1]);
    while (dims.length < 3) dims.push('1');
    const params = trozos(limpio.slice(f.pIni + 1, f.pFin));
    const pars = [], args = [];
    let raro = false;
    for (const p of params) {
      const b = /^@builtin\s*\(\s*(\w+)\s*\)\s*(\w+)\s*:\s*(.+)$/.exec(p);
      if (!b) { raro = true; break; }
      pars.push(`${b[2]}: ${b[3]}`);
      const a = { global_invocation_id: 'ew_wid * ew_ws + ew_l', workgroup_id: 'ew_wid', local_invocation_id: 'ew_l',
        local_invocation_index: 'ew_li', num_workgroups: 'vec3<u32>(ew_tx, ew_ty, 1u)' }[b[1]];
      if (!a) { raro = true; break; }
      args.push(a);
    }
    if (raro) continue;
    const ids = alcance(fns, k);
    const resetP = [...priv].filter(([n]) => ids.has(n)).map(([n, v]) => `${n} = ${v.ini ?? v.tipo + '()'};`);
    const resetG = [...grupo].filter(([n]) => ids.has(n)).map(([n, v]) => ponerACero(n, v.tipo));
    // la cabecera: sin atributos, con otro nombre, los builtins como parámetros normales
    cambios.push([f.ini, f.pFin + 1, `fn ${k}__v(${pars.join(', ')})`]);
    const [X, Y, Z] = dims.map((d) => `u32(${d})`);
    nuevos.push(`
@compute @workgroup_size(${dims.join(', ')})
fn ${k}(@builtin(workgroup_id) ew_w: vec3<u32>, @builtin(local_invocation_id) ew_l: vec3<u32>,
    @builtin(local_invocation_index) ew_li: u32, @builtin(num_workgroups) ew_nw: vec3<u32>) {
  let ew_e = u.ie * 3u;
  let ew_tx = ew_ind[ew_e / 4u][ew_e % 4u];
  let ew_ty = ew_ind[(ew_e + 1u) / 4u][(ew_e + 1u) % 4u];
  if (ew_w.y >= ew_ty) { return; }
  let ew_ws = vec3<u32>(${X}, ${Y}, ${Z});
  let ew_nt = ${X} * ${Y} * ${Z};
  for (var ew_vx = ew_w.x; ew_vx < ew_tx; ew_vx += ew_nw.x) {
    if (ew_vx != ew_w.x) {
      ${resetP.join('\n      ')}
      ${resetG.length ? `workgroupBarrier();\n      ${resetG.join('\n      ')}\n      workgroupBarrier();` : ''}
    }
    let ew_wid = vec3<u32>(ew_vx, ew_w.y, ew_w.z);
    ${k}__v(${args.join(', ')});
  }
}`);
    envueltos.add(k);
  }
  if (!envueltos.size) return { code, envueltos };
  cambios.sort((a, b) => b[0] - a[0]);
  let r = code;
  for (const [i, j, t] of cambios) r = r.slice(0, i) + t + r.slice(j);
  // el campo ie en el uniforme de cada paso (qué entrada de `ind` toca) y `ind` como uniforme
  r = r.replace(/struct U\s*\{([^}]*)\}/, (m, c) => (/\bie\s*:/.test(c) ? m : `struct U {${c.replace(/\s*$/, '')}, ie: u32 }`));
  r += `\n// ---------------------------------------------------------------- envueltos (envolver.js)
@group(1) @binding(1) var<uniform> ew_ind: array<vec4<u32>, 2048>;
${nuevos.join('\n')}\n`;
  return { code: r, envueltos };
}

// ---------------------------------------------------------------- podar
//
// Al compilar un núcleo, el navegador procesa el módulo entero: con los ~200 KB de nativo.wgsl, cada núcleo
// costaba ~250 ms aunque fuera de tres líneas (Windows, D3D12, RTX 3070, 2026-12-22), y son más de 70.
// podador(code) → (nombre) → el mismo WGSL solo con las funciones que alcanza ese núcleo. Lo demás
// (constantes, variables, estructuras) se queda: lo que no se usa no cuesta. Las líneas quitadas quedan en
// blanco, para que los errores sigan diciendo la línea del módulo entero.
export function podador(code) {
  const fns = analizar(quitarComentarios(code));
  const orden = [...fns.values()].sort((a, b) => a.ini - b.ini);
  return (nombre) => {
    if (!fns.has(nombre)) throw new Error(`podar: no hay ningún núcleo ${nombre}`);
    const ids = alcance(fns, nombre);
    let r = '', o = 0;
    for (const f of orden) {
      if (f.nombre === nombre || ids.has(f.nombre)) continue;
      r += code.slice(o, f.ini) + code.slice(f.ini, f.cFin + 1).replace(/[^\n]+/g, '');
      o = f.cFin + 1;
    }
    return r + code.slice(o);
  };
}

// Los bucles, con un tope fijo que nunca alcanzan. Chromium pone un contador de seguridad de 64 bits en cada bucle que
// no sabe si acaba, y solo da por acabados los de tope constante. Ese contador atasca al optimizador de D3D12 (DXC),
// que intenta adivinar cuántas vueltas da cada uno (README, «La primera orden con awk»). Hacen lo mismo:
//   loop {                          → for (var tpN = 0u; tpN < 4294967295u; tpN++) {
//   for (var i = A; i < B; i++) {   → for (var i = A; i < TOPE; i++) { if (!(i < B)) { break; }
// Solo para los núcleos de awk (LENTOS, en motor.js): con los de sort, Windows cortó la GPU (TDR, 2026-12-27, 256
// sesiones), sin averiguar por qué, y allí se ganaba poco. Cada bucle sigue en su línea: los errores dicen la línea buena.
export function acotar(code) {
  let k = 0;
  const limpio = quitarComentarios(code), cambios = [];
  const cierres = new Map([...analizar(limpio).values()].map((f) => [f.cFin, /^\s*->\s*([^{]+?)\s*$/.exec(limpio.slice(f.pFin + 1, f.cIni))?.[1]]));
  for (const m of limpio.matchAll(/\bloop\s*\{/g)) {
    cambios.push([m.index, m[0].length, `for (var tp${++k} = 0u; tp${k} < 4294967295u; tp${k}++) {`]);
    // si la función acaba en el bucle, ahora hace falta un return detrás (al que no se llega)
    const fin = pareja(limpio, m.index + m[0].length - 1, '{', '}') + 1, tipo = cierres.get(fin + limpio.slice(fin).search(/\S/));
    if (tipo) cambios.push([fin, 0, ` return ${tipo}();`]);
  }
  for (const m of limpio.matchAll(/\bfor \(var (\w+) = ([^;]+); (\1 < ([^;&|]+)(?:&&[^;|]+)?); \1\+\+\) \{/g)) {
    const [todo, i, a, cond, b] = m;
    if (/^\d+u?$/.test(cond.slice(i.length + 3).trim())) continue;
    const u = /^-?\d+$/.test(a.trim()) || /^-?\d+$/.test(b.trim()) ? '2147483647' : '4294967295u';   // los i32 empiezan o acaban en un número sin u
    cambios.push([m.index, todo.length, `for (var ${i} = ${a}; ${i} < ${u}; ${i}++) { if (!(${cond})) { break; }`]);
  }
  cambios.sort((x, y) => y[0] - x[0]);
  for (const [p, n, t] of cambios) code = code.slice(0, p) + t + code.slice(p + n);
  return code;
}
