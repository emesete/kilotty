# Commands

The test catalogue covers 138 commands and compares them with the GNU versions. 136 of them match on every line tried; see
[Development](development.md#tests).

## On the GPU

These commands move the data. In our set of 207 everyday command lines, they ran 421 times, 415 of them on the GPU.

You never choose where a command runs. When an option is not available on the GPU, the CPU takes over and the result is the same, only slower
with many sessions. The right-hand column is a guide to those cases, taken from the catalogue; it is not a complete list.

| Command | On the CPU instead |
|---|---|
| `cat` | `-A -b -e -E -s -t -T -v` |
| `head`, `tail` | Several files at once, `-q -v -z` |
| `wc` | `-L`, `--total` |
| `grep`, `egrep`, `fgrep` | `-P -f -b -z`, back-references, `--include`/`--exclude`, `-o` with `-v` |
| `sed` | Hold space and multi-line commands (`h G x n N`), `\U \L`, `-s -z`, `-i.bak`, `r w e F l`, `addr,+N` |
| `awk`, `gawk` | `gsub sub split match sprintf getline`, your own functions, changing fields (`$2 = "x"`), `RS`, writing to files or commands, and programs that are only `BEGIN` |
| `sort` | `-h -V -M -g -R -c -o -m -z`, more than two keys |
| `uniq` | `-i -f -s -w -D --group -z` |
| `cut` | `--complement --output-delimiter -z` |
| `tr` | `-t`, `[x*n]`, `[=x=]` |
| `tac` | `-s -b -r` |
| `rev`, `fold`, `base64`, `zcat` | Nothing in the catalogue |
| `nl` | Page sections, `-l -p` |
| `paste` | `-z` |
| `column` | Without `-t`, and named columns (`-N -R -H -J`) |
| `seq` | `-s -w -f`, decimals |
| `md5sum`, `sha1sum`, `sha224sum`, `sha256sum`, `sha384sum`, `sha512sum`, `cksum` | `-c`, `--tag`, and other algorithms with `cksum -a` |
| `gzip`, `gunzip` | Anything without `-c`, compression levels, `-l -t -r` |
| `cp` | `-r -p -n -v -b` |

`awk` with variables that pass from one line to the next runs on the GPU with one thread per session, so it gains less.

## On the CPU

Written in JavaScript, inside the page:

- **Files:** `ls dir vdir mkdir rmdir rm mv touch ln link unlink readlink realpath find stat file du df chmod chown chgrp mktemp mkfifo install
  truncate shred dd`
- **Text:** `diff diff3 sdiff cmp comm join split csplit expand unexpand fmt pr shuf tsort look col colrm numfmt ptx strings tee xargs`
- **Archives and bytes:** `tar bzip2 bunzip2 bzcat xz unxz xzcat lzma zgrep zdiff zcmp od hexdump xxd base32 basenc b2sum sum`
- **Session and system:** `date cal id groups whoami logname hostname uname neofetch nproc uptime users who w tty hostid env printenv ps kill pgrep pkill timeout nohup nice
  sleep less more`
- **Other:** `echo printf yes expr factor getopt pathchk`

## The shell

The bash language: variables, arrays, `$(…)`, `$((…))`, `if`, `for`, `while`, `case`, functions, `[[ ]]`, here-documents, redirections, pipes,
`set -e`, `trap`, `getopts`, aliases, scripts with `chmod +x`, and background jobs with `&`.

Built in: `cd pwd test true false read export local alias source eval history type which basename dirname`, among others.

The shell itself runs on the CPU, one interpreter per session. Simple loops (`for x in a b c`, and `while read` with `echo`) are turned into GPU work.

Commands answer `--help` with a short page and `--version` with the version they follow. The built-in ones (`cd`, `exit`…) do not. `cal` has not been
compared with the real one yet.

Some things mean something different here:

- `time` shows how long you waited. `user` and `sys` are always 0: the GPU runs all the sessions together, so there is no figure for one.
- You are not root. `/`, `/etc`, `/bin` and the like are read-only, and `/bin/ls` exists only so that scripts find it: the file is empty.
- `sleep` moves the session's clock forward; it does not really wait.
- `ps`, `kill` and `jobs` only see the session's own jobs.
- `uname`, `whoami` and `df` describe the simulated session, not your computer.

## Not available

Programs such as `python`, `git`, `gcc`, `make`, `perl`, `node`, `vim`, `curl` and `sudo`. There is no Linux kernel, so programs you upload cannot run.
Shell scripts can.
