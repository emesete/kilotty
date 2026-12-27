# Kilotty documentation

**Kilotty: thousands of Linux shells on your GPU, in a browser tab.**

You type a command once and thousands of sessions run it at the same time, each with its own files, variables and screen.

The commands that do the heavy lifting — `grep`, `sort`, `awk`, `sed`, `cut`, `wc`, checksums, gzip — run on the GPU, for every
session at once. Rare options and light file commands (`ls`, `mkdir`, `tar`…) run on the CPU. Nothing is emulated.

It is not a faster Linux. It is a bus: for one passenger, take the car; for two thousand, nobody sends two thousand cars.

| Page | What it covers |
|---|---|
| [Using the terminal](usage.md) | The wall, choosing sessions, keys, your own files, saving |
| [Ideas](ideas.md) | What to use it for, with commands ready to copy |
| [Commands](commands.md) | What is supported, what runs on the GPU and what does not |
| [Performance](performance.md) | Where it wins, where it loses, and how it was measured |
| [Limitations](limitations.md) | What it does not do, and known bugs |
| [How it works](architecture.md) | Memory, rounds, and the path of a command |
| [Development](development.md) | Source layout, JavaScript API, tests |
| [Contributing](../CONTRIBUTING.md) | Your card, reporting a problem, changing the code |

## Quick start

You need a recent Chromium-based browser with WebGPU (Chrome, Edge or Brave) and a GPU with about 3 GB of free memory. The quickest
way is <https://kilotty.com>. To run it from your own computer you also need Python 3; there is nothing to install or build.

```
python serve.py 8080
```

Then open <http://localhost:8080/nativo/index.html>. Both steps in one: `start.bat` on Windows, `sh start.sh` on Linux and macOS. Add `?n=2048` for 2048 sessions.

Try this:

```bash
seq 1000 | sort -r | md5sum
```

Then open the sample data (*Sample data*, in the panel) and click one of its examples. The first click also puts a different `access.log` and
`sales.csv` in every session. After that, you can type your own:

```bash
cut -d' ' -f1 access.log | sort | uniq -c | sort -rn | head -n 5
sort -t, -k5 -rn sales.csv | head -n 5
```

The first command that uses `awk` can take a few seconds, because the browser has to compile it for your GPU. In Brave, reloading the page
does not compile it again.

## Licence

[GPL v3](../LICENSE) or later. Some commands follow GNU and util-linux code: see [credits](../CREDITS.md).

## Tested on

| Card | System | Browser | Result |
|---|---|---|---|
| NVIDIA RTX 3070 (8 GB) | Windows 10 | Brave 159, Chromium 156 | Works |
| NVIDIA RTX 3090 (24 GB) | Linux | Brave 159 | Works |

AMD, Intel and Apple cards have not been tested, and neither have Firefox and Safari. Is yours missing?
[Tell us how it goes](https://github.com/emesete/kilotty/issues/new?template=card.yml), also if it works.
