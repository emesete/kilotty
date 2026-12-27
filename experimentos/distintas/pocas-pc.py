# EXPERIMENTO (ver README.md). Con pocas sesiones: las 24 líneas de texto en 1, 16, 64 y 256, en el PC. La mejor de 3 de cada una → media
import json, os, shutil, subprocess, time
aqui = os.path.dirname(os.path.abspath(__file__)); D = json.load(open(aqui + '/lineas.json'))
src = open(aqui + '/../../nativo/medir.py', encoding='utf-8').read(); ns = {}
exec(src[src.index('M = 0xffffffff'):src.index("base = '/dev/shm")], ns)
base = '/dev/shm/nativo-pocas'; shutil.rmtree(base, ignore_errors=True); v = ns['vocabulario']()
for i in range(256): os.makedirs(f'{base}/{i}'); open(f'{base}/{i}/t', 'wb').write(ns['texto'](i, D['bytes'], v))
env = dict(os.environ, LC_ALL='C'); L = [c['l'][0] for c in D['casos'] if c['tipo'] == 'igual-T']
for n in (1, 16, 64, 256):
    ids = '\n'.join(map(str, range(n))).encode(); ms = []
    for l in L:
        m = 1e9
        for _ in range(3):
            t = time.perf_counter()
            if n == 1: subprocess.run(['bash', '-c', f'cd {base}/0 && {{ {l} ; }} > .out 2>&1'], env=env)
            else: subprocess.run(['xargs', '-P', str(os.cpu_count()), '-I{}', 'bash', '-c', f'cd {base}/{{}} && {{ {l} ; }} > .out 2>&1'], input=ids, env=env)
            m = min(m, (time.perf_counter() - t) * 1000)
        ms.append(m)
    print(n, 'media', round(sum(ms) / len(ms), 1), 'de', round(min(ms), 1), 'a', round(max(ms), 1), [round(x, 1) for x in ms])
shutil.rmtree(base, ignore_errors=True)
