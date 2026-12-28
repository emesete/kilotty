# Using the terminal

The page has two parts: the **wall**, with every session drawn as an 80 × 24 terminal, and the **panel** on the left. The rule is simple: you
choose sessions, and whatever you type goes to the chosen ones. At the start, that is all of them.

## Moving around

| To | Do this |
|---|---|
| Zoom | Mouse wheel; inside a session, `Ctrl` + wheel |
| Move the wall | Drag |
| Enter a session | Click it; commands now go only to that one |
| Go back to the wall | `Esc`, or zoom out until you see them all |
| Scroll back inside a session | Mouse wheel, `Shift` + `PgUp`/`PgDn`, or the bar on the right |

On most screens the wall is too small to read. The first time, the page starts close to one terminal and moves back after your first command.

Each session keeps up to 1000 lines of history. With many sessions it is less: 409 lines with 8192.

## Choosing sessions

- **On the map** (the grid in the panel): click a cell to enter that session, drag to choose a group, hold `Ctrl` to add or remove.
- **By number:** `7`, or `0-15, 40`.
- **Groups:** save a selection with a name and use it later.
- **By error:** `F8` jumps to the next session whose last command failed.

## Typing

You can type straight away, without clicking first. It behaves like bash: history with the arrows, `Tab` completes commands, files and
variables, and `Ctrl+R` searches the history.

| Key | Action |
|---|---|
| `Ctrl+C` | Stop what is running, or copy the selected text |
| `Ctrl+L` | Clear the screen |
| `Ctrl+Backspace` | Delete a word (`Ctrl+W` belongs to the browser: it closes the tab) |
| `Ctrl+Shift+F` | Search the screens of all sessions, history included; `F3` goes to the next match |
| `F8`, `Shift+F8` | Next or previous session with an error |
| `F9` | Hide or show the panel |
| Right click | Copy the selection, or paste |

`help` lists the commands and `man grep` shows a short page with examples.

## Your own files

In the *Files* section of the panel, or by dropping files and folders on the window:

- **The same file in every session,** or **one file per session** when you bring many.
- **Download** packs the home folder of the chosen sessions into a `.tar.gz`.

All sessions share about 1 GB for files. There is no fixed quota for each one: with 2048 sessions, that is about half a megabyte each if they use
the same. Identical files are not shared between sessions; each copy takes up its own space.

Nothing you type or bring in leaves your computer: the page downloads its own files and sends no commands, no files and no usage data. *Report a problem* opens a
form on GitHub with your card and browser written in it; you read it before posting it.

## Saving

Files, variables, aliases and history are saved in the browser a moment after each command, and come back when you reopen the page. Shell
functions are not saved.

- Each number of sessions has its own saved state: what you did with 64 is not there with 256.
- Only one tab saves at a time.
- *Start over* deletes what is saved for the current number of sessions. It cannot be undone.

## Address options

`kilotty.com/try` opens the terminal, and takes the same options: `kilotty.com/try?n=2048`.

| Option | Effect |
|---|---|
| `?n=2048` | Number of sessions, from 1 to 32768 (default 64). The panel offers up to 8192 |
| `?save=no` | Neither restore nor save |
