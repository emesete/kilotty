#!/bin/sh
# Starts the local server (if it is not already running) and opens the terminal in the browser. Linux and macOS: sh start.sh
cd "$(dirname "$0")" || exit 1
url=http://127.0.0.1:8080/nativo/index.html
command -v python3 >/dev/null 2>&1 || { echo "Python 3 is needed: https://www.python.org/downloads/"; exit 1; }
abrir() {
  if command -v xdg-open >/dev/null 2>&1; then xdg-open "$url" >/dev/null 2>&1
  elif [ "$(uname)" = Darwin ]; then open "$url"
  fi
}
if python3 -c 'import socket; socket.create_connection(("127.0.0.1", 8080), 1)' 2>/dev/null; then
  echo "Something is already running on port 8080. Opening $url"
  abrir; exit
fi
echo "Kilotty: $url"
echo "Ctrl+C stops the server."
{ sleep 1; abrir; } &
exec python3 serve.py 8080
