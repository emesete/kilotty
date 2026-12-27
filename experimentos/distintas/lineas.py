# EXPERIMENTO (ver README.md). Las órdenes de la prueba → lineas.json, lo mismo para la GPU (index.html) y el PC (pc.py).
#   T: 24 plantillas de texto; G: 6 guiones (if, for, $(…), ficheros). p: de dónde salen los números y las palabras
import json, os, random
N = 2048
L = 'abcdefghijklmnopqrstuvwxyz'
def T(k, p):
    r = random.Random(p); b = lambda: r.choice(L) + r.choice(L); w = r.choice(L) + r.choice('aeiou') + r.choice(L); n = lambda a, z: r.randint(a, z); f = n(1, 5)
    return [f"grep -c {b()} t", f"grep -v {b()} t | wc -l", f"grep -o {b()} t | wc -l", f"grep -n {w} t | head -n {n(3, 40)}",
      f"head -n {n(50, 400)} t | md5sum", f"tail -n {n(50, 400)} t | sha1sum", f"sort -k{f} t | tail -n +{n(1, 200)} | md5sum", f"sort -r t | head -n {n(3, 300)}",
      f"cut -d ' ' -f {f} t | grep -v {b()} | sort | uniq | wc -l", f"cut -d ' ' -f {f} t | sort | uniq -c | sort -rn | head -n {n(3, 60)}",
      f"sed 's/{b()}/<{n(10, 99)}>/g' t | md5sum", f"sed -n '/^{b()}/p' t | wc -c", f"sed -n '{n(5, 100)},{n(120, 400)}p' t | wc -w",
      f"awk '{{print ${f}, NR + {n(1, 999)}}}' t | md5sum", f"awk 'length > {n(10, 80)} && !/{b()}/' t | wc -l", f"awk 'NR % {n(2, 40)} == {n(0, 1)} {{print ${f}}}' t | sort | head -n 5",
      f"awk '{{c[${f}]++}} END {{for (k in c) print c[k], k}}' t | sort -rn | head -n {n(3, 60)}", f"tr {b()} {n(10, 99)} < t | md5sum", f"rev t | grep -c {b()}",
      f"cat -n t | tail -n {n(3, 300)} | md5sum", f"nl t | head -n {n(3, 300)} | md5sum", f"tac t | grep {w} | head -n {n(2, 20)}", f"base64 t | head -n {n(3, 250)} | md5sum",
      f"head -c {n(500, 19000)} t | wc -w"]
def G(k, p):
    r = random.Random(p * 7 + 1); b = lambda: r.choice(L) + r.choice(L); n = lambda a, z: r.randint(a, z)
    return [f"if grep -q {b()}{r.choice(L)} t; then echo si {n(1, 9999)}; else echo no; fi", f"c=$(grep -c {b()} t); if [ $c -gt {n(5, 60)} ]; then echo muchas; else echo pocas; fi",
      f"for w in {b()} {b()} {b()}; do grep -c $w t; done", f"head -n {n(20, 100)} t | while read a b; do echo ${{#a}}; done | sort -n | uniq -c | head -n {n(2, 9)}",
      f"n={n(0, 99)}; for x in $(head -n {n(10, 50)} t | cut -d ' ' -f 1); do n=$((n + ${{#x}})); done; echo $n", f"mkdir -p d{p % 9999}; cp t d{p % 9999}/a; ls d{p % 9999}; rm -r d{p % 9999}"]
todas = lambda k, p: T(k, p) + G(k, p)
casos = []
def caso(nombre, tipo, f): casos.append({'nombre': nombre, 'tipo': tipo, 'l': f})
for i, l in enumerate(todas(0, 5)): caso(l, 'igual-T' if i < 24 else 'igual-G', [l])
def unicas(f, cada, r):   # N líneas, todas distintas: si una ya ha salido, otros números
    vistas, xs, intentos = set(), [], 0
    for i in range(N):
        p = 10000 * (r + 1) + i
        while (l := f(0, p)[i % cada]) in vistas:
            p += 100003; intentos += 1
            if intentos > 50000: raise SystemExit(f'la plantilla {i % cada} no da para tantas órdenes distintas')
        vistas.add(l); xs.append(l)
    return xs
for r in range(4):   # la vuelta 0, para calentar; cada vuelta, órdenes nuevas
    p = lambda i: 10000 * (r + 1) + i
    caso(f'T24 {r}', 'T: 24 distintas', [T(0, p(0))[i % 24] for i in range(N)])
    caso(f'T2048 {r}', 'T: 2048 distintas', unicas(T, 24, r))
    caso(f'G6 {r}', 'G: 6 distintas', [G(0, p(0))[i % 6] for i in range(N)])
    caso(f'G2048 {r}', 'G: 2048 distintas', unicas(G, 6, r))
    caso(f'M2048 {r}', 'todo mezclado: 2048 distintas', unicas(todas, 30, r))
for c in casos: c['cuantas'] = len(set(c['l']))
json.dump({'n': N, 'bytes': 20000, 'casos': casos}, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'lineas.json'), 'w'))
for c in casos[24:35]: print(c['nombre'][:70], c['cuantas'])
