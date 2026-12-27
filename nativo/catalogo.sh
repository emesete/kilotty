#!/bin/bash
# Lo que dice bash de verdad (GNU, LC_ALL=C, TZ=UTC, umask 022) para cada línea de catalogo.txt → catalogo.json
# ({orden, l, out, st} por línea; las de «## (preparar)» llevan orden ""). Cada línea en orden, en la misma
# carpeta (los ficheros quedan para las siguientes), como pruebas.sh.
#   bash nativo/catalogo.sh
set -u
aqui="$(cd "$(dirname "$0")" && pwd)"
dir=$(mktemp -d)
cd "$dir"
umask 022
export LC_ALL=C TZ=UTC HOME=/home/user USER=user
python3 - "$aqui/catalogo.txt" "$aqui/catalogo.json" <<'PY'
import json, subprocess, sys
orden, res = '', []
for l in open(sys.argv[1], encoding='utf-8'):
    l = l.rstrip('\n')
    if l.startswith('## '):
        orden = l[3:].strip()
        if orden.startswith('('): orden = ''
        continue
    if not l.strip() or l.startswith('#'): continue
    try:
        p = subprocess.run(['bash', '-c', l], capture_output=True, timeout=20, stdin=subprocess.DEVNULL)
        out, st, err = p.stdout.decode('latin-1'), p.returncode, p.stderr.decode('latin-1')
    except subprocess.TimeoutExpired:
        out, st, err = '', 124, 'tiempo agotado'
    res.append({'orden': orden, 'l': l, 'out': out, 'st': st})
    if err and '2>' not in l: print(f'[{orden}] {l}\n   stderr: {err.strip()[:200]}', file=sys.stderr)
json.dump(res, open(sys.argv[2], 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(len(res), 'líneas,', len({r['orden'] for r in res if r['orden']}), 'órdenes')
PY
rm -rf "$dir"
