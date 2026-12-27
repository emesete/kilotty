# Ideas

They all follow the same pattern: **each terminal has its own file, you type the command once, and you look for the terminal that stands out.**

To give each session its own file, drop them all on the window, choose *One per session* and type the name they will have. To give all of them the same
file, choose *The same in all*. If a command ends with `|| (exit 2)`, the terminals where something does not match are marked as errors: the panel counts
them and `F8` goes to the next one.

## One CSV per shop

Each terminal has the `sales.csv` of one shop (`date,product,amount`). Remove the repeated lines, and add up the rest:

```bash
tail -n +2 sales.csv | sort -u > clean.csv
awk -F, '{ t += $3 } END { printf "%.2f\n", t }' clean.csv
```

*Download*, in the panel, packs the files of all the sessions, one folder for each.

## Check commands written by an AI

Ask a model for many solutions to the same task and save each one in its own file. Each terminal gets one, as `try.sh`, and all of them get the same
data and the expected result:

```bash
bash try.sh | diff - expected.txt || (exit 2)
```

Only for text and file commands: there is no `python` or `git` here. Read them before running them, as always.

## Learn the shell, or teach it

Nothing to install, and the commands cannot reach the files on your computer: the sessions only see what you bring into the page. With `?n=1` you get
one big terminal. To go back to the beginning, press *Start over*.
