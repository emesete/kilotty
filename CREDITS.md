# Licence and credits

Kilotty — thousands of Linux shells on your GPU, in a browser tab.
Copyright (C) 2026 the Kilotty authors.

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the
Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the details.

This covers everything in this repository.

Kilotty is an independent project. It is not part of GNU or of any project named below, and none of them endorses it.

## Code that follows other projects

These parts were rewritten in JavaScript in 2026, following the original C source. All of them run on the CPU.

| In Kilotty | Follows | Original licence |
|---|---|---|
| `nativo/comprimir.js`: deflate, levels 1 to 9 | GNU gzip, `deflate.c` and `trees.c`. Copyright (C) 1997-1999, 2006, 2009-2026 Free Software Foundation, Inc.; Copyright (C) 1992-1993 Jean-loup Gailly | GPL-3.0-or-later |
| `nativo/comprimir.js`: x86 filter for xz | XZ Utils, `simple/x86.c`, by Igor Pavlov and Lasse Collin | 0BSD |
| `nativo/ord-texto.js`: `expand`, `unexpand`, `fmt`, `pr`, `tsort`, `expr`, `csplit`, `shuf`, `numfmt`, `ptx` | GNU coreutils and gnulib. Copyright (C) 1986-2026 Free Software Foundation, Inc.; `ptx` also François Pinard, 1988 | GPL-3.0-or-later |
| `nativo/ord-texto.js`: `diff`, `sdiff`, `diff3` | GNU diffutils and gnulib, `analyze.c`, `diffseq.h`, `side.c`, `diff3.c`. Copyright (C) 1988-2026 Free Software Foundation, Inc. | GPL-3.0-or-later |
| `nativo/ord-texto.js`: `getopt` | util-linux, `getopt.c`. Copyright (c) 1997-2014 Frodo Looijaard | GPL-2.0-or-later |
| | GNU C Library, `getopt.c`. Copyright (C) 1987-2026 Free Software Foundation, Inc. | LGPL-2.1-or-later |
| `nativo/ord-texto.js`: `col`, `colrm`, `look` | util-linux, from BSD (notice below) | BSD-3-Clause |
| `nativo/ord-bytes.js`: small parts of `cksum -c` and `od` | GNU coreutils and gnulib. Copyright (C) 1995-2026 Free Software Foundation, Inc. | GPL-3.0-or-later |

## Logo

The cat ([`docs/logo.svg`](docs/logo.svg), [`nativo/icon.svg`](nativo/icon.svg)) was made for this project with ChatGPT (OpenAI), and then redrawn as SVG.

## Standards

The checksums follow their published standards, and `gzip` on the GPU follows RFC 1951 and RFC 1952.

The expected results in the tests come from running the GNU tools.

## BSD notice for `col`, `colrm` and `look`

```
Copyright (c) 1980, 1990, 1991, 1993
    The Regents of the University of California.  All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:
1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.
3. Neither the name of the University nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE REGENTS AND CONTRIBUTORS ``AS IS'' AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED.  IN NO EVENT SHALL THE REGENTS OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS
OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY
OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF
SUCH DAMAGE.
```
