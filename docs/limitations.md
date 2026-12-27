# Limitations

## By design

- **It is not an operating system.** It has a shell and its commands, but no kernel. It cannot run `python`, `git`, compilers or any other program.
- **No network** inside the sessions.
- **Files live in GPU memory:** about 1 GB for all sessions together, whatever the size of your card.
- **The page reserves a lot:** 2.7 GB with 64 sessions, 3.3 GB with 2048 and 3.7 GB with 8192.
- **Terminals are always 80 × 24.**
- **It is not a security boundary.** Sessions have separate files, but they share one page and one GPU buffer. Do not use it to isolate code you do not trust.

## Known bugs

- **Errors come before the output when both go to the same place.** With `cat a missing b 2>&1`, GNU prints the message between the two files.
- **Only descriptors 0, 1 and 2 can be redirected.** `3> file` and `exec 2> file` are accepted but do nothing.
- **`set -o pipefail` misses some failures** in the middle of a pipe: `cat missing | wc -l` returns 0.
- **`grep` does not notice binary files** as GNU does when it runs on the GPU.
- **`nl` ignores section marks** (`\:\:`) when it runs on the GPU.
- **`gzip -c` writes a valid file, but not the same bytes** as GNU gzip at the default level. It decompresses to the same content.
- **Large files can be slow.** Checksums use one thread per file, and `gunzip` handles files over 1 MB (compressed) on the CPU.

The two lines of the catalogue that differ from GNU are the `grep` and `nl` ones.

## Browser and system

- WebGPU only works on `https://` or `localhost`.
- On Windows, the system stops the GPU if one piece of work takes more than about 2 seconds. Kilotty splits its work to stay below that. If it happens
  anyway, the page offers to restart from the last save.
