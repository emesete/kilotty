# Experiment: 2048 sessions, each with a different command

**Not part of `nativo/`**, and it changes nothing there. Done on 2026-12-26 on a Windows PC (RTX 3070, Ryzen 9 5950X, WSL).

**The question:** everything measured until then was the same command in every session. What if each one does something different?

## Result (2048 sessions × 20 KB, capture mode; GPU, average of 6 runs in two loads of the page; PC, average of 3)

| What | | GPU | (of which, the GPU itself) | PC (`xargs -P 32`) | Gain |
|---|---|---|---|---|---|
| **Text commands and pipes** | the same in all (average of 24) | 9.6 ms | 6 | 1282 ms | ×135 |
| | 24 different, ~85 sessions each | 52 ms | 46 | 1265 ms | ×24 |
| | **2048 different** | 88 ms | 31 | 1272 ms | **×14** |
| **Scripts** (`if`, `for`, `$(…)`, files) | the same in all (average of 6) | 35 ms | 10 | 1184 ms | ×34 |
| | 6 different | 52 ms | 18 | 1148 ms | ×22 |
| | **2048 different** | 205 ms | 25 | 1146 ms | **×5.6** |
| **All mixed** (24 + 6 templates) | **2048 different** | 125 ms | 48 | 1248 ms | **×10** |

- **Outputs:** 0 differ from the PC's, in all 2048 sessions and all 50 cases.
- **The GPU copes.** With everything different it works for 25–50 ms. The rest is the host (JavaScript), which parses and prepares each line on its own: in
  scripts, almost nine out of every ten milliseconds. That is the part to improve, not the kernels.
- **The PC takes the same time** with equal or different commands: it starts the same processes.

## With few sessions (the same 24 text lines, the same in all; best of 3, average of the 24)

| Sessions | GPU | PC | Gain |
|---|---|---|---|
| 1 | 1.2 ms | 5.2 ms | ×4 |
| 16 | 1.3 ms | 14.9 ms | ×11 |
| 64 | 1.4 ms | 43.9 ms | ×31 |
| 256 | 2.0 ms | 161.9 ms | ×81 |

With just one, almost all of the PC's time is starting the shell and the processes in WSL: in a shell that is already open, or on native Linux, it would be
less. `pocas.html` and `pocas-pc.py`. The outputs of these runs were not compared (those of the same lines with 2048 sessions were: equal).

## How

- `lineas.py`: 24 text templates and 6 scripts; words, fields and numbers change. In the "2048" cases, all 2048 lines are different from each other.
  In "24" and "6", one of each template. Every round brings new commands that nobody has parsed before; round 0 warms up and does not count.
- `pc.py`: the same on the PC, like `nativo/medir.py` → `pc.json` (times and the SHA-256 of each output).
- `index.html`: on the GPU, with 1.2 GB, and the comparison with `pc.json`. Result in `window.R`.

## What it does not prove

- They are different, but of 30 kinds: these are not 2048 programs of different natures. The ones that were already slow are left out (gzip, awk with
  variables between lines): if one session runs one of those, the others in that round wait for it.
- They all start at once. Sessions going at their own pace, which is how an agent would work, have not been measured.
- The PC is WSL, which starts processes more slowly than native Linux; against that, the gain would be smaller.
- One size only: 2048 × 20 KB.
