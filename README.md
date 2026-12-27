<p align="center"><img src="docs/logo.svg" width="170" alt="Kilotty, a chubby cat with nine terminals on its belly"></p>

<h1 align="center">Kilotty</h1>

<h3 align="center">Thousands of Linux shells on your GPU</h3>

<p align="center"><a href="https://kilotty.com"><b>Try it in your browser: kilotty.com</b></a><br>Nothing to install, and your files stay on your computer. You need a graphics card and a recent Chrome, Edge or Brave.</p>

<br>

![The word KILOTTY drawn on a wall of 2048 small terminals](docs/kilotty.png)

*2048 terminals writing the name together: every block is a shell session printing its own file.*

A shell with the usual commands (`grep`, `sort`, `sed`, `awk`, pipes, scripts…) in thousands of sessions at once, each with its own
files, inside the browser. The commands are rewritten for the GPU and give the same result as the GNU ones on 1515 of the 1517 lines in the
test catalogue.

**It is not a faster Linux: it is a bus.** To travel alone, take the car: your PC does everything, and with one session you will not notice
the difference. But to carry two thousand people, nobody sends two thousand cars.

In 31 seconds, recorded in one take at real speed (RTX 3070, two files of about 64 KB in each session):

https://github.com/user-attachments/assets/3c2c5f9a-4f76-400f-94d3-84d8dc5a11c7

## What you can use it for

**See the logs of hundreds of machines at once.** Drop one log per machine on the window, choose *One per session* and name it `app.log`. Every
terminal shows the most repeated errors of its own machine:

```bash
grep ERROR app.log | cut -d' ' -f3- | sort | uniq -c | sort -rn | head -n 5
```

**Try a script on hundreds of cases.** Drop the script (*The same in all*), then the inputs and the expected results (*One per session*, as `input.txt`
and `expected.txt`). The panel counts the failures, and `F8` jumps from one to the next, with the difference on screen:

```bash
bash clean.sh input.txt > out.txt; diff out.txt expected.txt || (exit 2)
```

**Find the server that is set up differently.** The good configuration in all of them, and the one from each server in its own terminal:

```bash
diff <(sort good.conf) <(sort server.conf) || (exit 2)
```

**Or just paint.** Every terminal is a pixel:

```bash
clear; printf "\033[4$((${HOSTNAME#kilotty-} % 7 + 1))m%1800s\033[0m"
```

More in [Ideas](docs/ideas.md).

## Where it wins and where it loses

| Where it wins | Where it loses |
|---|---|
| Many separate sessions: the more, the better | Heavy arithmetic: a fractal in `awk` runs 3 times faster on the PC |
| Small files: a few KB per session | Large files: with 256 sessions of 1 MB, the PC wins on 14 of 41 command lines |
| Short text and file commands | Compressing and decompressing: with 1 MB per session the PC wins by far; with 20 KB it is nearly a tie |

**How much it wins by,** with 2048 sessions of 20 KB, against starting one shell per session on the PC with all its cores:

| | The same command in every session | A different command in each |
|---|---|---|
| Text commands and pipes | ×135 | ×14 |
| Scripts (`if`, loops, files) | ×34 | ×5.6 |
| Everything mixed | not measured | ×10 |

With fewer sessions, the same text command in all of them: ×11 with 16, ×31 with 64 and ×81 with 256. With just one, 1.2 ms against 5.2.

**What it does not do:** python, git, gcc or arbitrary programs. Only the shell and its text and file commands. And all the sessions share
1 GB for their files: with 2048, half a MB each.

**How to read these numbers**

- The PC spends nearly all its time starting processes, and most of the gain comes from there. A single command over all the files
  (`md5sum *`) does not pay for that: that comparison has not been made.
- The CPU can be a bus too. A purpose-built program, handling all the sessions in one go, beat the GPU in 17 of 20 cases; it only knows five
  command lines ([the experiment](experimentos/cpu-en-bloque/README.md)).
- Measured on 26 December 2026 with an RTX 3070 against a Ryzen 9 5950X running WSL, with identical output on both sides (with fewer than 2048 sessions,
  outputs were not compared) ([different commands](experimentos/distintas/README.md), [the fractal](experimentos/mural/README.md)). Against
  native Linux, which starts processes faster, the gain would be smaller. The figures for 1 MB files and for compression come from another computer, with an
  RTX 3090 ([`nativo/medidas.json`](nativo/medidas.json)).
- Not measured: each session going at its own pace, instead of all starting together.

## Running it

The quickest way is [kilotty.com/try](https://kilotty.com/try), which opens the terminal. To run it from your own computer you need Python 3: double-click `start.bat` on Windows, or type
`sh start.sh` on Linux and macOS. Both start the server (`python serve.py 8080`) and open the terminal (`nativo/index.html`) in the browser.

How to use it, which commands there are and how to run the tests: see the [documentation](docs/README.md).

**So far it has only been tested on NVIDIA cards.** If yours is different, [tell us how it goes](https://github.com/emesete/kilotty/issues/new?template=card.yml),
also if it works. More ways to help in [Contributing](CONTRIBUTING.md).

## What is in each folder

| Folder | What it is | Status |
|---|---|---|
| `nativo/` | The Linux commands written for the GPU, the shell, the terminal, and their tests and measurements. | active |
| `docs/` | The [documentation](docs/README.md). | |
| `experimentos/` | The one-off measurements and tests mentioned above. | |
| `serve.py` | The local web server: no caching, and it reports the state of the graphics card to the panel. | |
| `index.html` | The front page of [kilotty.com](https://kilotty.com). The terminal is `nativo/index.html`. | |

## How work is done in `nativo/`

Every change has to meet three conditions, and all three are measured:

- **Same as GNU**: `nativo/pruebas.html` compares output and exit status with GNU coreutils, sed and gawk (with 2, 8 and 256 sessions at once).
- **Coverage**: `nativo/cobertura.html` runs a list of real-life command lines and counts how many the native version handles. What is missing,
  in order of use, decides what comes next.
- **Speed**: against the PC with all its cores (WSL, `xargs -P`). The goal: at least ×10 with 2048 sessions, and never slower than the PC.

## Licence

[GPL v3](LICENSE) or later. Some commands follow GNU and util-linux code: see the [credits](CREDITS.md).
