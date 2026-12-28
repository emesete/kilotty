# Development

Plain JavaScript modules and WGSL. There are no dependencies and no build step: edit a file and reload. The interface is in English; code comments and the test pages are in Spanish.

## Source layout

Everything the terminal needs is in `nativo/`.

| Files | What they do |
|---|---|
| `index.html`, `pagina.js`, `panel.js`, `mapa.js`, `linea.js` | The page: panel, map, typing |
| `bash.js`, `bucles.js` | The shell language, and loops turned into GPU work |
| `shell.js` | Sessions, files, pipes, and the plan for each GPU command |
| `motor.js` | GPU memory, compiling and submitting |
| `nativo.wgsl`, `nat.wgsl`, `nat-base.wgsl`, `resumen.wgsl` | The commands on the GPU |
| `awk.js`, `sed.js`, `er.js` | Translate awk, sed and regular expressions for the GPU |
| `utiles.js`, `ord-*.js`, `comprimir.js` | The commands on the CPU |
| `pantalla.js`, `muro.js`, `buscar.js` and their `.wgsl` | Screens, the wall and search |
| `guardar.js`, `traer.js` | Saving, uploading and downloading |

Other folders: `experimentos/` (one-off experiments).

## Hosting it

Any static web server will do, over `https://` or on `localhost`. The terminal needs 41 files (1.7 MB): `nativo/index.html`, `nativo/*.js` and
`nativo/*.wgsl`. Include `LICENSE` and `CREDITS.md`.

`serve.py` adds two things: it turns off caching, and it shows the state of an NVIDIA card in the panel. Without it, those lines do not appear.

## JavaScript API

From any page on the same server:

```js
const { Nativo } = await import('/nativo/shell.js');
const nat = await Nativo.crear({ n: 4, memBytes: 2 ** 28 });

// a different file in each session
const enc = new TextEncoder(), dec = new TextDecoder();
await nat.subir('data.txt', (id) => enc.encode(`session ${id}\nb\na\n`));

// capture the output instead of drawing it
for (const s of nat.sesiones) { s.tty = false; s.captura = { out: [], err: '' }; }
await nat.ejecutar('sort data.txt | head -n 1');

for (const s of nat.sesiones) {
  console.log(s.id, s.status, s.captura.out.map((b) => dec.decode(b)).join(''));
}
nat.m.device.destroy();
```

- `ejecutar` also takes a function, to run a different line in each session: `nat.ejecutar((id) => 'seq ' + id)`.
- `{ sesiones: [...] }` as the second argument limits it to some sessions.
- The API is not stable yet.

## Tests

Start the server and open the page. The expected results come from the GNU tools and are stored in the repository. The tests compare standard output and exit
status. Error messages are only compared in `errores-prueba.html`.

| Page (in `nativo/`) | What it checks | Result |
|---|---|---|
| `pruebas.html?n=2`, `?n=256` | Commands and scripts against GNU | 841 of 841 |
| `cobertura.html` | Everyday command lines against GNU | 207 of 207 |
| `marcador.html?n=2` | The catalogue: 138 commands against GNU | 1515 of 1517 lines |
| `errores-prueba.html?n=2`, `?n=64` | Redirected errors (`2>`, `2>&1`, `&>`) against GNU | 170 of 170 |
| `permisos-prueba.html?n=2` | System files cannot be changed (expected results written by hand) | 24 of 24 |
| `pantalla-prueba.html?n=12` | The GPU screen against a JavaScript one | 1692 of 1692 |
| `color-prueba.html?n=2` | Colours never end up in files or variables | 302 of 302 |
| `buscar-prueba.html?n=12` | Search | 222 of 222 |
| `linea-prueba.html?n=2` | Typing, `Tab`, `Ctrl+C` | 62 of 62 |
| `panel-prueba.html` | The panel | 59 of 59 |
| `legible-prueba.html` | The first visit in several window sizes, and the mouse wheel | 102 of 102 |
| `guardar-prueba.html?n=3` | Saving and restoring | 12 of 12 |
| `grandes-prueba.html?n=2` | More than 16 MB per session | 14 of 14 |
| `awk-prueba.html?n=64&bytes=70000` | awk with variables between lines | 13 of 13 |
| `gunzip-prueba.html?n=2048&bytes=30000&datos=mezcla&reps=1` | Compressing and decompressing | 6 of 6 |

Results from 26 December 2026, on an RTX 3070.

## Rules for a change

- **Licence.** Contributions are under the GPL v3 or later. If you follow someone else's code, say so in the file and in [`CREDITS.md`](../CREDITS.md).
- **Same output as GNU.** Add the case to `pruebas.txt` or `catalogo.txt`.
- **At least ×10 against the PC with 2048 sessions,** and never slower than the PC. This is the goal; a few commands do not reach it yet.
- **Short GPU work.** Keep every submission well under 2 seconds, or Windows will stop the GPU.
