# EXPERIMENTO (ver README.md). lineas.json en el PC, como nativo/medir.py: una carpeta por sesión en /dev/shm y xargs -P → pc.json
#   python3 pc.py [T2048 G2048 …]: solo los casos que empiezan así; los demás de pc.json se quedan
import hashlib, json, os, shutil, subprocess, sys, time
aqui = os.path.dirname(os.path.abspath(__file__)); D = json.load(open(aqui + '/lineas.json')); N = D['n']
src = open(aqui + '/../../nativo/medir.py', encoding='utf-8').read(); ns = {}
exec(src[src.index('M = 0xffffffff'):src.index("base = '/dev/shm")], ns)   # el mismo texto que medir.py y datos.js
base = '/dev/shm/nativo-distintas'; shutil.rmtree(base, ignore_errors=True); v = ns['vocabulario']()
for i in range(N): os.makedirs(f'{base}/{i}'); open(f'{base}/{i}/t', 'wb').write(ns['texto'](i, D['bytes'], v))
ids = '\n'.join(map(str, range(N))).encode(); env = dict(os.environ, LC_ALL='C'); res = []
solo = sys.argv[1:]
for c in D['casos']:
    if solo and not c['nombre'].startswith(tuple(solo)): continue
    for i in range(N): open(f'{base}/{i}/.l', 'w').write(c['l'][i % len(c['l'])] + '\n')
    t = time.perf_counter()
    subprocess.run(['xargs', '-P', str(os.cpu_count()), '-I{}', 'bash', '-c', f'cd {base}/{{}} && . ./.l > .out 2>&1'], input=ids, env=env)
    ms = (time.perf_counter() - t) * 1000
    res.append({'nombre': c['nombre'], 'ms': ms, 'sha': [hashlib.sha256(open(f'{base}/{i}/.out', 'rb').read()).hexdigest()[:12] for i in range(N)]})
nuevos = {r['nombre'] for r in res}; viejos = [r for r in json.load(open(aqui + '/pc.json'))['casos'] if r['nombre'] not in nuevos] if solo else []
json.dump({'casos': viejos + res}, open(aqui + '/pc.json', 'w')); shutil.rmtree(base, ignore_errors=True)
for r in res: print(f"{r['ms']:8.0f} {r['nombre'][:80]}")
