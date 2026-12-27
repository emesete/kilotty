#!/usr/bin/env python3
# EXPERIMENTO: no forma parte de nativo/. Ver README.md. Se ejecuta en WSL:
#   python3 medir_cpu.py [NxBYTES…] [--solo-bloque]     (--solo-bloque: no repite GNU, deja lo que había)
# Compila bloque.cpp, lo mide, compara cada salida con las de GNU guardadas en ../../nativo/medidas-pc.json
# (solo se lee) y mide también las GNU de este PC con xargs -P, como hace nativo/medir.py.
# Escribe solo resultados.json (parte "cpu") en esta carpeta.
import json, os, shutil, subprocess, sys, time

aqui = os.path.dirname(os.path.abspath(__file__))
SOLO = '--solo-bloque' in sys.argv
CONFIGS = [a for a in sys.argv[1:] if a[0] != '-'] or ['256x1000000', '2048x20000', '8192x5000', '32768x2000']
REPS_LARGAS = 30
tmp = '/dev/shm/experimento-cpu-bloque'
shutil.rmtree(tmp, ignore_errors=True); os.makedirs(tmp)
exe = f'{tmp}/bloque'
subprocess.run(['g++', '-O3', '-march=native', '-std=c++20', '-pthread', f'{aqui}/bloque.cpp', '-o', exe], check=True)
guardadas = json.load(open(f'{aqui}/../../nativo/medidas-pc.json'))['configs']
fich = f'{aqui}/resultados.json'
R = json.load(open(fich)) if os.path.exists(fich) else {}
R.setdefault('cpu', {})
nuc = os.cpu_count()

def bloque(n, b, hilos, reps):
    return json.loads(subprocess.run([exe, str(n), str(b), str(hilos), str(reps)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True).stdout)

for c in CONFIGS:
    n, b = map(int, c.split('x'))
    ref = {r['l']: r['out'] for r in guardadas[c]['res']}
    diez, muchas, uno = bloque(n, b, nuc, 10), bloque(n, b, nuc, REPS_LARGAS), bloque(n, b, 1, 3)
    # GNU de este PC: una carpeta por sesión y un bash por sesión
    base = f'{tmp}/s'; os.makedirs(base)
    if not SOLO: subprocess.run([exe, str(n), str(b), str(nuc), '0', base], check=True)
    antes = {r['l']: r for r in R['cpu'].get(c, {}).get('res', [])}
    res = []
    for r3, rm, r1 in zip(diez['res'], muchas['res'], uno['res']):
        l = r3['l']; mejor = gnu = None
        reps = 3 if n < 8192 else 1 if n < 32768 or l == 'wc -l t' else 0   # GNU: segundos por repetición con muchas sesiones
        if SOLO: reps = 0
        for _ in range(reps):
            t0 = time.perf_counter()
            subprocess.run(['xargs', '-P', str(nuc), '-I{}', 'bash', '-c', f'cd {base}/{{}} && {{ {l} ; }} > .out 2>&1'],
                           input='\n'.join(map(str, range(n))).encode(), env=dict(os.environ, LC_ALL='C'))
            ms = round((time.perf_counter() - t0) * 1000, 1); mejor = ms if mejor is None else min(mejor, ms)
        if reps: gnu = [open(f'{base}/{i}/.out', 'rb').read()[:4000].decode('latin-1') for i in range(n)]
        dist = lambda a, z: sum(x != y for x, y in zip(a, z)) + abs(len(a) - len(z))
        x = {'l': l, 'bloque_ms': r3['ms'], 'bloque_mediana30_ms': rm['mediana'], 'bloque_1hilo_ms': r1['ms'], 'gnu_ms': mejor, 'gnu_reps': reps,
             'distintas_bloque': max(dist(q['out'], ref[l]) for q in (r3, rm, r1)), 'distintas_gnu_aqui': dist(gnu, ref[l]) if reps else None}
        if SOLO and l in antes: x.update({k: antes[l][k] for k in ('gnu_ms', 'gnu_reps', 'distintas_gnu_aqui')})
        res.append(x)
        print(f"{c:>12} bloque {x['bloque_ms']:8.2f} (mediana de {REPS_LARGAS}: {x['bloque_mediana30_ms']:.2f}; 1 hilo {x['bloque_1hilo_ms']:.1f})  GNU {x['gnu_ms']} ms  distintas {x['distintas_bloque']}/{x['distintas_gnu_aqui']}  {l}", flush=True)
    R['cpu'][c] = {'n': n, 'bytes': b, 'hilos': nuc, 'fecha': time.strftime('%Y-%m-%d'), 'res': res}
    json.dump(R, open(fich, 'w'), ensure_ascii=False, indent=1)
    shutil.rmtree(base)
shutil.rmtree(tmp)
