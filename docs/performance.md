# Performance

## Where it wins and where it loses

| Wins | Loses |
|---|---|
| Many separate sessions: the more, the better | Heavy arithmetic: a fractal written in `awk` is 3 times faster on the PC |
| Small files: a few KB per session | Large files: with 256 sessions of 1 MB, the PC wins on 14 of 41 command lines |
| Short text and file commands | Compression: with 1 MB per session the PC wins by far; with 20 KB it is nearly a tie |

## With 2048 sessions of 20 KB

Compared with starting one shell per session on the PC, using all its cores:

| | Same command in every session | A different command in each |
|---|---|---|
| Text commands and pipes | ×135 (9.6 ms against 1282) | ×14 (88 ms against 1272) |
| Scripts (`if`, loops, files) | ×34 (35 ms against 1184) | ×5.6 (205 ms against 1146) |
| Everything mixed | not measured | ×10 (125 ms against 1248) |

When every command is different, most of the time goes to JavaScript preparing each line, not to the GPU.

## With fewer sessions

The same 24 text commands, the same one in every session:

| Sessions | GPU | PC | Gain |
|---|---|---|---|
| 1 | 1.2 ms | 5.2 ms | ×4 |
| 16 | 1.3 ms | 14.9 ms | ×11 |
| 64 | 1.4 ms | 43.9 ms | ×31 |
| 256 | 2.0 ms | 161.9 ms | ×81 |

## How to read these numbers

- **Most of the gain comes from not starting processes.** The PC spends nearly all its time on that. A single command over all the files (`md5sum *`) does
  not pay for it; that comparison has not been made.
- **A CPU can be a bus too.** A purpose-built program that handles all the sessions in one go beat the GPU in 17 of 20 cases. It only knows five command
  lines, but the point stands: much of the gain is in the batching, not in the GPU.
- **WSL starts processes more slowly than native Linux.** Against native Linux the gain would be smaller.
- **All sessions start together.** Sessions that each go at their own pace have not been measured.
- **The first run is slower.** The browser compiles each GPU program once: about 2 seconds for the common ones and 3 or 4 for `awk` (RTX 3070, Windows).

## How it was measured

On 26 December 2026: RTX 3070 against a Ryzen 9 5950X running WSL (`xargs -P 32`, files in memory). With 2048 sessions, the output of every session was compared with the
PC's and none differed; in the runs with fewer sessions, outputs were not compared. Command lines, scripts and raw data are in
[`experimentos/distintas`](../experimentos/distintas/LEEME.md) (in Spanish).

The fractal is in [`experimentos/mural`](../experimentos/mural/LEEME.md) and the CPU program in
[`experimentos/cpu-en-bloque`](../experimentos/cpu-en-bloque/LEEME.md). The figures for 1 MB files and compression come from another computer, with an
RTX 3090 and native Linux: [`nativo/medidas.json`](../nativo/medidas.json).
