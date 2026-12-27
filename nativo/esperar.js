// Esperar a la GPU sin la demora de Chromium. Una espera (mapAsync, onSubmittedWorkDone) vuelve cuando el
// proceso de la GPU mira si acabó el trabajo, y lo mira cada ~2 ms (aunque la GPU haya acabado mucho antes)
// o cuando le llega una orden. Así que, mientras se espera, se le manda una escritura de 16 bytes a un búfer
// que no usa nadie, cada 0,05 ms: una espera vacía pasa de ~2,1 ms a ~0,1 ms (RTX 3090, Brave 159, Linux).
// Al principio a menudo; si la espera es larga (trabajo de verdad), cada vez menos (no ahoga la página).
const pendientes = [];
let canal = null;
// cede el turno sin el mínimo de 4 ms de setTimeout (postMessage vuelve enseguida)
export function ceder() {
  if (!canal) { canal = new MessageChannel(); canal.port1.onmessage = () => pendientes.shift()?.(); }
  return new Promise((r) => { pendientes.push(r); canal.port2.postMessage(0); });
}
const nadas = new WeakMap(), cero = new Uint32Array(4);

export async function esperarGPU(dev, pr) {
  if (typeof MessageChannel === 'undefined') return pr;
  let hecho = false;
  const p = Promise.resolve(pr).finally(() => { hecho = true; });
  let nada = nadas.get(dev);
  if (!nada) { nada = dev.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST }); nadas.set(dev, nada); }
  const t0 = performance.now();
  let ult = -1;
  while (!hecho) {
    const t = performance.now() - t0;
    if (t > 200) break;   // trabajo largo: ya no merece la pena
    if (t - ult >= (t < 10 ? 0.05 : 1)) { dev.queue.writeBuffer(nada, 0, cero); ult = t; }
    await ceder();
  }
  return p;
}
