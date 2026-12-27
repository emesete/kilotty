# How it works

Nothing is emulated. Each heavy command is a GPU program (a WebGPU compute shader) that handles all the sessions in one go, instead of one process
per session.

## The path of a command

Take `grep error log | sort | uniq -c`, typed into 2048 sessions:

1. **Read once.** The line is the same everywhere, so it is parsed once (`bash.js`) and planned once (`shell.js`).
2. **Prepared as a block.** The plan is a template. For each session, only the numbers that say where its files are change.
3. **Run in one round.** The jobs of all sessions for each step are submitted together (`motor.js`), and the GPU sorts out how much work each one has.
4. **Drawn without coming back.** The output goes from GPU memory to each session's screen, also on the GPU (`pantalla.js`), and a shader draws the wall
   from there (`muro.js`). The CPU never reads it.

If a round runs out of memory, the sessions that did not fit go in the next one: the bus comes back for them.

When sessions run different commands, steps 1 and 2 are repeated for each different line. That is why the gain is smaller.

## How a command uses many threads

Most text commands share a pattern:

1. Find the lines, looking at the input in pieces of 256 bytes, one thread per piece.
2. Each piece decides which parts of the input go to the output.
3. A prefix sum gives each part its place.
4. The parts are copied in parallel.

Regular expressions become bit automata, and `awk` programs become code for a small stack machine that runs on the GPU. `awk` numbers are real
double-precision numbers, computed with integers because WebGPU does not have them.

## Memory

One buffer of up to 2 GB, or less if the GPU does not allow it:

| Part | Share | Use |
|---|---|---|
| Files | 50 % | The contents of the files of all sessions |
| Pipes | 32 % | Output between commands; emptied after each round |
| Work | 18 % | Temporary data |

File contents are on the GPU. Names, folders, permissions and dates are kept in JavaScript, per session. The screens and other tables use separate buffers.

## What the CPU still does

Everything that belongs to the shell (variables, conditions, most loops), file names and folders, the commands and options listed in
[Commands](commands.md), and preparing the GPU's work.
