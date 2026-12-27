# Experiment: the CPU working in bulk, like the GPU

**Not part of `nativo/`.** Nothing uses it and it changes nothing there. Done on 2026-12-22 on a Windows PC.

**The question:** the figures in `nativo/` compare the GPU with ordinary Linux, which starts processes for every session. How much of that gain comes from
the GPU, and how much from doing all the sessions in one go? To find out, `bloque.cpp` does the same as the GPU (a single program, all the sessions, files
already in memory), but on the CPU with 32 threads.

## Result

Times in ms, best of 10. Less is better. In **bold**, the faster of the CPU in bulk and the GPU.

| Sessions | Line | Ordinary Linux | CPU in bulk | GPU, capture | GPU, terminal |
|---|---|---|---|---|---|
| 256 × 1 MB | `wc -l t` | 112 | 5.7 | **2.1** | 2.4 |
| | `grep -c ab t` | 105 | **6.2** | 19.4 | 19.8 |
| | `md5sum t` | 120 | **13.3** | 15.6 | 16.3 |
| | `sort t \| md5sum` | 366 | **39.1** | 48.5 | 48.7 |
| | awk counts `$1` \| sort \| head | 371 | **17.6** | 77.4 | 77.2 |
| 2048 × 20 KB | `wc -l t` | 854 | **1.0** | 1.8 | 2.2 |
| | `grep -c ab t` | 733 | **1.5** | 5.0 | 5.3 |
| | `md5sum t` | 840 | 2.6 | **1.8** | 1.9 |
| | `sort t \| md5sum` | 1737 | 4.5 | **4.2** | 4.9 |
| | awk counts `$1` \| sort \| head | 1909 | **6.0** | 16.3 | 16.0 |
| 8192 × 5 KB | `wc -l t` | 3393 | **1.0** | 5.7 | 5.5 |
| | `grep -c ab t` | 2953 | **1.5** | 12.0 | 11.3 |
| | `md5sum t` | 3353 | **2.7** | 4.7 | 5.7 |
| | `sort t \| md5sum` | 6919 | **4.3** | 11.1 | 8.4 |
| | awk counts `$1` \| sort \| head | 7521 | **5.4** | 30.0 | 31.3 |
| 32768 × 2 KB | `wc -l t` | 13924 | **1.6** | 22.3 | 17.8 |
| | `grep -c ab t` | not measured | **2.1** | 40.4 | 39.3 |
| | `md5sum t` | not measured | **4.1** | 16.6 | 17.0 |
| | `sort t \| md5sum` | not measured | **6.4** | 29.5 | 30.0 |
| | awk counts `$1` \| sort \| head | not measured | **7.7** | 95.5 | 93.9 |

- The CPU in bulk wins 17 of 20; the GPU wins 3 (`wc -l` with large files and, with 2048 sessions, `md5sum` and, by a little, `sort | md5sum`).
- The more sessions, the more the CPU wins: from ×1.8 to ×7.7 with 8192, and from ×4 to ×19 with 32768.
- With 32768 sessions, much of the GPU's time is the JavaScript of the host. But even counting only the wait for the GPU, `md5sum` ties (3.8 ms) and the other
  four are ×2 to ×12 slower than the CPU.
- Both beat ordinary Linux by far: with 8192 sessions, the GPU by ×250 to ×820; the CPU in bulk by ×1260 to ×3400.

Outputs: those of the CPU in bulk and of the GPU in capture mode are equal to the GNU ones stored in `nativo/medidas-pc.json`, in every session (0 differ).
Terminal mode does not compare outputs.

## What it does not prove

- **`bloque.cpp` only knows these five lines,** compiled in advance. Behind the GPU there is a shell, a grep with regular expressions and a general awk. A CPU
  engine just as general would be slower than this, above all in awk and grep; how much is not known.
- **They are five lines out of 41,** and all the sessions run the same one.
- **It is one particular pair:** Ryzen 9 5950X (16 cores) and RTX 3070, with WebGPU over D3D12 in Chromium 156. With a 3090 the GPU would do better.
- The CPU is not squeezed dry either: there are no hand-written vector instructions, and the stages of the pipes are not merged.
- "Ordinary Linux" is WSL with bash 5.3 and uutils 0.10 (`xargs -P 32`), best of 3; with 8192 sessions or more, a single run. With 32768 only `wc -l` was
  measured (each line takes more than 10 s).

## Files

- `bloque.cpp`: the program.
- `medir_cpu.py`: compiles it in `/dev/shm`, measures it and compares the outputs. In WSL: `python3 medir_cpu.py [NxBYTES…] [--solo-bloque]`. From `nativo/` it
  only reads `medidas-pc.json`. That file is over 100 MB and is not in the repository: `nativo/medir.py` makes it again.
- `resultados.json`: `cpu` is written by `medir_cpu.py` (with the medians and a single thread); `gpu` is copied from `nativo/medir.html` (`window.medida`) and
  `nativo/perfil.html?pantalla=gpu` (`window.perfil`), with `reps=10`.
