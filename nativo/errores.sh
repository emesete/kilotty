#!/bin/bash
# Los casos de errores.txt (errores redirigidos) con el bash y las órdenes de verdad → errores.json
#   bash nativo/errores.sh        (en Linux o WSL)
cd "$(dirname "$0")" || exit 1
python3 - <<'PY'
import json, os, shutil, subprocess, tempfile
r = []
env = {'PATH': os.environ['PATH'], 'HOME': '/tmp', 'LC_ALL': 'C', 'LANG': 'C'}
for l in open('errores.txt', encoding='utf-8').read().split('\n'):
    if not l: continue
    d = tempfile.mkdtemp()
    open(d + '/a', 'w').write('uno\ndos\ntres\n'); open(d + '/l', 'w').write('nada otra\n'); os.mkdir(d + '/dd')
    p = subprocess.run(['bash', '-c', l], cwd=d, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
    r.append({'l': l, 'out': p.stdout.decode('latin-1'), 'err': p.stderr.decode('latin-1'), 'st': p.returncode})
    shutil.rmtree(d)
json.dump(r, open('errores.json', 'w'), ensure_ascii=False, indent=1)
print(len(r), 'casos')
PY
