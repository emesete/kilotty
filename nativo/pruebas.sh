#!/bin/bash
# Lo que dice bash de verdad (coreutils, LC_ALL=C) para cada línea de pruebas.txt y cada guion de guiones.txt
# → pruebas.json.
#   bash nativo/pruebas.sh
set -u
aqui="$(cd "$(dirname "$0")" && pwd)"
dir=$(mktemp -d)
cd "$dir"
export LC_ALL=C HOME=/home/user USER=user
python3 - "$aqui/pruebas.txt" "$aqui/pruebas.json" <<'EOF'
import json, subprocess, sys
lineas = [l.rstrip('\n') for l in open(sys.argv[1], encoding='utf-8') if l.strip() and not l.startswith('#')]
# y los guiones de guiones.txt (varias líneas cada uno, separados por %%)
g = open(sys.argv[1].replace('pruebas.txt', 'guiones.txt'), encoding='utf-8').read()
g = '\n'.join(l for l in g.split('\n') if not l.startswith('# '))
lineas += [x.strip('\n') for x in g.split('\n%%\n') if x.strip()]
res = []
for l in lineas:
    p = subprocess.run(['bash', '-c', l], capture_output=True)
    res.append({'l': l, 'out': p.stdout.decode('latin-1'), 'st': p.returncode})
json.dump(res, open(sys.argv[2], 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(len(res), 'líneas')
EOF
rm -rf "$dir"
