// La tarjeta: qué GPU es, cuánta memoria reserva esta página y, si el servidor es este PC, cómo está (serve.py, /gpu).
// El navegador no dice la memoria total ni la libre, el uso, la temperatura ni el consumo: eso lo sabe nvidia-smi.
//   contar(device)                     desde aquí, device.reservado = bytes en búferes y texturas sin destruir
//   nombreGPU(info)                    'NVIDIA GeForce RTX 3070' (o la marca y la familia, si el navegador no lo dice)
//   vigilar({ info, mirar, poner })    llama a poner({ nombre, pc }) cada 2 s mientras mirar(); pc es null si no se sabe

const POR_TEXEL = { r8unorm: 1 };
export function contar(device) {
  device.reservado = 0;
  for (const [f, tam] of [['createBuffer', (d) => d.size], ['createTexture', (d) => {
    const [w, h = 1, c = 1] = Array.isArray(d.size) ? d.size : [d.size.width, d.size.height, d.size.depthOrArrayLayers];
    let t = 0;
    for (let i = 0; i < (d.mipLevelCount ?? 1); i++) t += Math.max(1, w >> i) * Math.max(1, h >> i) * c;
    return t * (POR_TEXEL[d.format] ?? 4);
  }]]) {
    const crear = device[f].bind(device);
    device[f] = (d) => {
      const x = crear(d), destruir = x.destroy.bind(x);
      let n = tam(d);
      device.reservado += n;
      x.destroy = () => { device.reservado -= n; n = 0; destruir(); };
      return x;
    };
  }
}

export function nombreGPU(info) {
  const marca = info?.vendor ?? '', familia = [marca, info?.architecture].filter(Boolean).join(' ') || 'GPU (the browser does not say which)';
  if (info?.description) return info.description;
  const gl = document.createElement('canvas').getContext('webgl', { powerPreference: 'high-performance' });
  if (!gl) return familia;
  const e = gl.getExtension('WEBGL_debug_renderer_info'), t = String(gl.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  // En un portátil WebGL puede ir por otra tarjeta, y Firefox da una parecida: entonces no vale
  if (/or similar/.test(t) || !marca || !t.toLowerCase().includes(marca.toLowerCase())) return familia;
  return /((?:NVIDIA |AMD |Intel(?:\(R\))? |Apple )(?:GeForce|Quadro|RTX|TITAN|Tesla|Radeon|Arc|Iris|UHD|HD|M\d)[^,/]*?)\s*(?:\(0x|\(TM\) Direct|Direct3D|[,/]|\)|$)/.exec(t)?.[1] ?? familia;
}

export function vigilar({ info, mirar, poner, cada = 2000 }) {
  const nombre = nombreGPU(info);
  // De las del PC, cuál es la de esta página. Con varias iguales no se puede saber: mejor nada que la de otra.
  // Brave no dice ni la marca (info.vendor vacío): entonces vale si en el PC solo hay una
  const cual = (l) => {
    if (info?.vendor && info.vendor !== 'nvidia') return null;
    const v = l.length === 1 ? l : l.filter((x) => x.nombre === nombre);
    return v.length === 1 ? v[0] : null;
  };
  let sigue = true;
  const vuelta = async () => {
    let espera = cada;
    if (mirar()) {
      let pc = null;
      try {
        const r = await fetch('/gpu', { headers: { 'X-Muro': '1' } });
        if (r.ok) pc = cual(await r.json());
        if (!pc) sigue = false;          // un servidor sin /gpu, sin nvidia-smi, o no se sabe cuál es: no cambiará
      } catch { espera = 30000; }        // el servidor no contesta: la página sigue sin él
      poner({ nombre: pc?.nombre ?? nombre, pc });
    }
    if (sigue) setTimeout(vuelta, espera);
  };
  poner({ nombre, pc: null });
  vuelta();
}
