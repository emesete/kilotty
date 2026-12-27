#!/usr/bin/env python3
# Las mismas líneas que mide medir.html, en el PC: N carpetas en /dev/shm, cada una con su fichero t (el
# mismo texto que datos.js), y la línea en todas a la vez con xargs -P (todos los núcleos).
#   python3 nativo/medir.py 256 1000000 [sed,awk]   → nativo/medidas-pc.json, en configs["256x1000000"]
# (las demás configuraciones del fichero se quedan; con «solo», solo cambian esas líneas)
import gzip, json, os, shutil, subprocess, sys, time

N = int(sys.argv[1]) if len(sys.argv) > 1 else 256
BYTES = int(sys.argv[2]) if len(sys.argv) > 2 else 1_000_000
aqui = os.path.dirname(os.path.abspath(__file__))
LINEAS = [l.rstrip('\n') for l in open(os.path.join(aqui, 'medir.txt'), encoding='utf-8') if l.strip() and not l.startswith('#')]
SOLO = [x for x in (sys.argv[3] if len(sys.argv) > 3 else '').split(',') if x]   # solo las líneas que empiezan así
if SOLO: LINEAS = [l for l in LINEAS if any(l.startswith(x) for x in SOLO)]

M = 0xffffffff
def xs(x):
    x ^= (x << 13) & M; x ^= x >> 17; x ^= (x << 5) & M; return x

def vocabulario():
    v, x = [], 12345
    for _ in range(5000):
        x = xs(x); n = 2 + x % 8; w = []
        for _ in range(n):
            x = xs(x); w.append(chr(97 + x % 26))
        v.append(''.join(w).encode())
    return v

def texto(i, nbytes, v):
    x = ((i + 1) * 2654435761) & M or 1
    out, p = [], 0
    while p < nbytes:
        x = xs(x); nw = 1 + x % 12; ws = []
        for _ in range(nw):
            x = xs(x); ws.append(v[x % 5000])
        l = b' '.join(ws) + b'\n'
        out.append(l); p += len(l)
    return b''.join(out)

base = '/dev/shm/nativo-medir'
shutil.rmtree(base, ignore_errors=True)
os.makedirs(base)
v = vocabulario()
for i in range(N):
    d = f'{base}/{i}'
    os.makedirs(d)
    open(f'{d}/t', 'wb').write(texto(i, BYTES, v))
    if any('t.gz' in l for l in LINEAS): open(f'{d}/t.gz', 'wb').write(gzip.compress(texto(i, BYTES, v), 6, mtime=0))
print(f'{N} sesiones con {BYTES} bytes; {os.cpu_count()} núcleos', file=sys.stderr)

env = dict(os.environ, LC_ALL='C')
res = []
for linea in LINEAS:
    mejor = None
    for rep in range(3):
        for i in range(N):
            try: os.remove(f'{base}/{i}/.out')
            except FileNotFoundError: pass
        t0 = time.perf_counter()
        subprocess.run(['xargs', '-P', str(os.cpu_count()), '-I{}', 'bash', '-c', f'cd {base}/{{}} && {{ {linea} ; }} > .out 2>&1'],
                       input='\n'.join(map(str, range(N))).encode(), env=env)
        ms = (time.perf_counter() - t0) * 1000
        mejor = ms if mejor is None else min(mejor, ms)
    salidas = [open(f'{base}/{i}/.out', 'rb').read()[:4000].decode('latin-1') for i in range(N)]
    res.append({'l': linea, 'ms': mejor, 'out': salidas})
    print(f'{mejor:9.1f} ms  {linea}', file=sys.stderr)
fich = os.path.join(aqui, 'medidas-pc.json')
try:
    todo = json.load(open(fich))
    if 'configs' not in todo: todo = None
except (OSError, ValueError):
    todo = None
todo = todo or {'equipo': f'{os.uname().sysname}, {os.cpu_count()} hilos, GNU coreutils, xargs -P {os.cpu_count()}, /dev/shm', 'configs': {}}
clave = f'{N}x{BYTES}'
viejo = todo['configs'].get(clave, {}).get('res', []) if SOLO else []
nuevas = {r['l'] for r in res}
todo['configs'][clave] = {'n': N, 'bytes': BYTES, 'nucleos': os.cpu_count(), 'fecha': time.strftime('%Y-%m-%d'),
                          'res': [r for r in viejo if r['l'] not in nuevas] + res}
json.dump(todo, open(fich, 'w'), indent=1)
shutil.rmtree(base, ignore_errors=True)
