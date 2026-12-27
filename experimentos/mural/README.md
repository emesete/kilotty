# Experiment: the wall draws a fractal, a piece in each session

**Not part of `nativo/`**, and it changes nothing there. Done on 2026-12-26 on a Windows PC (RTX 3070, Ryzen 9 5950X).

**The idea:** each session knows its row and column on the wall (`$FILA`, `$COLUMNA`, `$FILAS`, `$COLUMNAS`: row, column, rows and columns, set here by
the page). With the same command in all of them, each one computes its piece of a Mandelbrot set in `awk`. From afar you see the fractal; up close, the
terminals.

## Result (at most 24 iterations per point, 1840 points per session)

| Sessions | GPU, until it is on screen | Submissions (batches of 256) | PC (WSL, gawk, `xargs -P 32`) |
|---|---|---|---|
| 4 | 168 ms | 1 | not measured |
| 16 | 229 ms | 1 | 26 ms |
| 64 | 247 ms | 1 | 53 ms |
| 256 | 531 ms | 1 | 190 ms |
| 1024 | 2202 ms | 4 | 721 ms |
| 2048 | 4254 ms | 8 | 1456 ms |

- **The output is identical to gawk's,** byte for byte, in every session with 4, 64, 256, 1024 and 2048.
- **The PC wins at every size measured,** ×3 with 1024 and 2048. From 256 on, the GPU is full and grows at a steady rate like the PC (~2 ms per session;
  the PC, ~0.7), so more sessions would not turn it around. The most likely reason is that the sums run in the awk interpreter, with 64-bit numbers; it
  has not been measured kernel by kernel.
- **In batches,** to stay away from the 2 s after which Windows stops the GPU: the worst one took 0.52 s. With batches of 512, 4.1 s in total and the worst,
  1.0 s: not worth it. The sessions of each batch are spread over the whole wall, so the picture appears in 8 passes.
- The first command on the page takes longer: with the awk kernels not compiled yet, 15 s.

## Why the first version took 1441 ms with 4 sessions

1. **One thread per session.** `awk.js` (`asignadaAntes`) only sees that a variable belongs to a single line if it is assigned at the top level of the
   rule. `a`, `b`, `k`, `t` and `x` were assigned inside the `for`, so it took them for variables that pass from one line to the next, and used
   `awk_seq`. With `x = 0; a = 0; …` at the start: 748 ms.
2. **One thread for every 256 bytes of input.** `seq 23` is 61 bytes: all 23 lines in one thread. With lines of 255 letters (`orden-hilos.sh`): 168 ms.

Both are worked around here in the command. Fixing them in the engine would help with few sessions; once the GPU is full, the total amount of work decides
(not measured).

**Careful:** Windows resets the GPU when one submission takes more than about 2 s. Do not raise the iterations or use `orden.sh` with many sessions without
measuring first.

## Files

- `index.html?n=16&iter=24&reps=3[&hilos][&tanda=256]`: the page (`hilos`: with `orden-hilos.sh`; `tanda`: batch size). `window.R`, and
  `await capturar()` to compare.
- `comprobar.sh SESSIONS COLUMNS ITERATIONS [command]`: the same with gawk. `pc.sh`: how long the PC takes.
