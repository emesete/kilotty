# Contributing

You do not need to write code to help.

## Tell us how it goes on your card

So far Kilotty has only been tested on two NVIDIA cards. Open [kilotty.com](https://kilotty.com), try a few commands and
[tell us what happened](https://github.com/emesete/kilotty/issues/new?template=card.yml), also if everything went well. AMD, Intel and Apple are the ones we
know nothing about.

## Report a problem

*Report a problem*, in the terminal's panel, opens a form with your card and browser already written. The most useful thing you can add is the exact
command, what came out, and what GNU gives. Look at the [known limitations](docs/limitations.md) first.

English and Spanish are both fine.

## Change the code

There is nothing to install or build: edit a file and reload the page. Start with [How it works](docs/architecture.md) and
[Development](docs/development.md), which has the source layout and the rules for a change. For anything big, open an issue first.

To run the tests, start the server (`python serve.py 8080`) and open these pages. They need a GPU:

| Page | What it should say |
|---|---|
| <http://localhost:8080/nativo/pruebas.html?n=2> | `0 mal` (0 wrong) |
| <http://localhost:8080/nativo/cobertura.html> | 207 of 207 |
| <http://localhost:8080/nativo/marcador.html?n=2> | 1515 of 1517 lines |

The test pages are in Spanish (*bien* is right, *mal* is wrong), and so are the comments in the code. If you add a command or fix one, add its case to the tests too: the expected result is
always the one GNU gives.

Contributions are under the [GPL v3](LICENSE) or later. If you follow someone else's code, say so in the file and in [CREDITS.md](CREDITS.md).
