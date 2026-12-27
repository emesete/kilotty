// EXPERIMENTO (ver README.md). Con trabajos cortos la tarjeta baja los relojes y la misma orden tarda hasta el doble. Antes de cada
// medida, ~10 ms de trabajo fijo; al volver, la GPU ha acabado y sigue con los relojes altos.
import { esperarGPU } from '/nativo/esperar.js';
export async function rafaga(dev, pasada = GPUCommandEncoder.prototype.beginComputePass) {   // pasada: la de verdad, sin marcas de tiempo
  const b = dev.createBuffer({ size: 1 << 22, usage: GPUBufferUsage.STORAGE });
  const module = dev.createShaderModule({ code: `@group(0) @binding(0) var<storage, read_write> b: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) { var x = id.x + 1u; for (var i = 0u; i < 1500u; i++) { x = x * 1664525u + b[(x >> 7u) & 0xfffffu]; } b[id.x & 0xfffffu] = x; }` });
  const p = await dev.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  const g = dev.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: b } }] });
  let veces = 1;
  const una = async () => {
    const e = dev.createCommandEncoder(), c = pasada.call(e, {}); c.setPipeline(p); c.setBindGroup(0, g); for (let i = 0; i < veces; i++) c.dispatchWorkgroups(4096); c.end();
    const t = performance.now(); dev.queue.submit([e.finish()]); await esperarGPU(dev, dev.queue.onSubmittedWorkDone()); return performance.now() - t;
  };
  for (let i = 0; i < 40; i++) { const t = await una(); if (t < 8 && veces < 64) veces++; else if (t > 14 && veces > 1) veces--; }
  una.veces = () => veces; return una;
}
