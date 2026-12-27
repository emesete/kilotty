"""Servidor local de Kilotty: como `python -m http.server`, pero sin caché, para que el navegador cargue
siempre la última versión, y con el estado de las tarjetas NVIDIA para el panel. Solo atiende a este PC.

  python serve.py 8080      → http://localhost:8080/nativo/index.html
"""
import http.server
import json
import subprocess
import sys
import threading
import time
import urllib.parse

# Cómo están las tarjetas NVIDIA de este PC, para el panel de la terminal (nativo/tarjeta.js): el navegador no lo
# dice. Sin nvidia-smi, una lista vacía. Una pregunta por segundo como mucho, haya las pestañas que haya.
CAMPOS = ('name', 'memory.total', 'memory.used', 'utilization.gpu', 'temperature.gpu', 'power.draw')
TARJETAS = [0.0, []]
TARJETAS_LOCK = threading.Lock()


def tarjetas():
    def num(x):
        try:
            return float(x)
        except ValueError:      # [N/A]: esa tarjeta no lo mide
            return None
    with TARJETAS_LOCK:
        if not TARJETAS[0] or time.monotonic() - TARJETAS[0] > 1:
            try:
                r = subprocess.run(['nvidia-smi', '--query-gpu=' + ','.join(CAMPOS), '--format=csv,noheader,nounits'],
                                   capture_output=True, text=True, timeout=5, check=True,
                                   creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                filas = [[x.strip() for x in l.split(',')] for l in r.stdout.splitlines() if l.strip()]
                TARJETAS[1] = [dict(zip(('nombre', 'total', 'usada', 'uso', 'grados', 'vatios'), [f[0], *map(num, f[1:])]))
                               for f in filas if len(f) == len(CAMPOS)]   # total y usada, en MiB
            except (OSError, subprocess.SubprocessError):
                TARJETAS[1] = []
            TARJETAS[0] = time.monotonic()
        return TARJETAS[1]


class NoCache(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.wgsl': 'text/plain', '.js': 'text/javascript'}

    def do_GET(self):
        if urllib.parse.urlsplit(self.path).path != '/gpu':
            return super().do_GET()
        # Una cabecera que otra web no puede poner sin permiso
        if self.headers.get('X-Muro') != '1':
            return self.send_error(403)
        cuerpo = json.dumps(tarjetas()).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(cuerpo)))
        self.end_headers()
        self.wfile.write(cuerpo)

    def log_request(self, code='-', size='-'):
        if self.path != '/gpu':   # una cada 2 s
            super().log_request(code, size)

    def send_head(self):
        # Sin respuestas 304: el navegador recibe siempre el archivo actual
        for h in ('If-Modified-Since', 'If-None-Match'):
            del self.headers[h]
        return super().send_head()

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    http.server.ThreadingHTTPServer(('127.0.0.1', port), NoCache).serve_forever()
