// Texto de ejemplo, distinto en cada sesión y el mismo en el PC (medir.py hace exactamente lo mismo):
// líneas de 1 a 12 palabras sacadas de un vocabulario de 5000 palabras de 2 a 9 letras.
function xs(x) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; return x >>> 0; }

let vocab = null;
function vocabulario() {
  if (vocab) return vocab;
  vocab = [];
  let x = 12345;
  for (let i = 0; i < 5000; i++) {
    x = xs(x); const n = 2 + (x % 8);
    let w = '';
    for (let k = 0; k < n; k++) { x = xs(x); w += String.fromCharCode(97 + (x % 26)); }
    vocab.push(w);
  }
  return vocab;
}

export function texto(id, bytes) {
  const v = vocabulario();
  const out = new Uint8Array(bytes + 128);
  let x = (Math.imul(id + 1, 2654435761) >>> 0) || 1, p = 0;
  while (p < bytes) {
    x = xs(x); const nw = 1 + (x % 12);
    for (let i = 0; i < nw; i++) {
      x = xs(x); const w = v[x % 5000];
      if (i) out[p++] = 32;
      for (let k = 0; k < w.length; k++) out[p++] = w.charCodeAt(k);
    }
    out[p++] = 10;
  }
  return out.subarray(0, p);
}
