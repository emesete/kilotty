#!/usr/bin/env python3
# Ficheros de uso real (siempre los mismos) y lo que dice bash de verdad (GNU, LC_ALL=C) para cada línea de
# cobertura.txt, cada una en una carpeta nueva con los ficheros recién puestos → cobertura.json.
#   cd nativo; python3 cobertura.py        (en WSL o Linux)
import base64, json, os, random, shutil, subprocess, tempfile

aqui = os.path.dirname(os.path.abspath(__file__))
R = random.Random(2026)

def ip():
    if R.random() < 0.15: return f'10.0.{R.randint(0, 3)}.{R.randint(1, 40)}'
    return f'{R.choice([83, 88, 91, 185, 213, 66, 151])}.{R.randint(0, 255)}.{R.randint(0, 255)}.{R.randint(1, 254)}'

IPS = [ip() for _ in range(220)]
RUTAS = ['/', '/index.html', '/login', '/api/v1/pedidos', '/api/v1/usuarios', '/img/logo.png', '/css/estilo.css',
         '/js/app.js', '/favicon.ico', '/productos', '/productos/42', '/carrito', '/buscar?q=gpu', '/contacto',
         '/blog', '/blog/linux-en-la-gpu', '/admin', '/wp-login.php', '/robots.txt', '/sitemap.xml']
UAS = ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0', 'Mozilla/5.0 (X11; Linux x86_64) Firefox/121.0',
       'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1', 'curl/8.4.0', 'Googlebot/2.1 (+http://www.google.com/bot.html)',
       'bingbot/2.0', 'python-requests/2.31']
MESES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

def access_log(n=3000):
    t = 0
    out = []
    for _ in range(n):
        t += R.randint(1, 40)
        h, m, s = (t // 3600) % 24, (t // 60) % 60, t % 60
        met = R.choices(['GET', 'POST', 'HEAD'], [85, 10, 5])[0]
        ruta = R.choice(RUTAS)
        st = R.choices([200, 304, 301, 404, 500], [78, 8, 4, 8, 2])[0]
        by = 0 if st in (304, 301) else R.randint(120, 90000)
        ref = '-' if R.random() < 0.6 else 'https://ejemplo.es' + R.choice(RUTAS)
        ver = 'HTTP/1.0' if R.random() < 0.05 else 'HTTP/1.1'
        out.append(f'{R.choice(IPS)} - - [21/Dec/2026:{h:02}:{m:02}:{s:02} +0100] "{met} {ruta} {ver}" {st} {by} "{ref}" "{R.choice(UAS)}"')
    return '\n'.join(out) + '\n'

def error_log(n=300):
    out = []
    for k in range(n):
        h, m = 8 + k // 40, (k * 7) % 60
        tipo = R.choice(['File does not exist: /var/www' + R.choice(RUTAS), 'script not found or unable to stat',
                         'client denied by server configuration', 'File does not exist: /var/www/favicon.ico'])
        out.append(f'[Mon Dec 21 {h:02}:{m:02}:{R.randint(0, 59):02} 2026] [{R.choice(["error", "error", "warn"])}] [client {R.choice(IPS)}] {tipo}')
    return '\n'.join(out) + '\n'

def syslog(n=2000):
    out = []
    t = 0
    usuarios = ['root', 'admin', 'test', 'oracle', 'ubuntu', 'pedro']
    for k in range(n):
        t += R.randint(1, 50)
        hora = f'{(t // 3600) % 24:02}:{(t // 60) % 60:02}:{t % 60:02}'
        r = R.random()
        if r < 0.3:
            msg = f'sshd[{R.randint(900, 9000)}]: Failed password for {R.choice(usuarios)} from {R.choice(IPS)} port {R.randint(1024, 65000)} ssh2'
        elif r < 0.38:
            msg = f'sshd[{R.randint(900, 9000)}]: Accepted publickey for {R.choice(usuarios[-2:])} from {R.choice(IPS)} port {R.randint(1024, 65000)} ssh2'
        elif r < 0.6:
            msg = f'CRON[{R.randint(900, 9000)}]: (root) CMD (run-parts /etc/cron.hourly)'
        elif r < 0.75:
            msg = f'kernel: [{t}.{R.randint(0, 999999):06}] eth0: link up, 1000 Mbps'
        elif r < 0.85:
            msg = f'systemd[1]: Started {R.choice(["Daily apt upgrade", "Session 42 of user pedro", "Cleanup of Temporary Directories"])}.'
        elif r < 0.95:
            msg = f'nginx[{R.randint(900, 9000)}]: error: upstream timed out while reading response header'
        else:
            msg = f'postfix/smtpd[{R.randint(900, 9000)}]: warning: hostname does not resolve, fail to connect'
        out.append(f'Dec 21 {hora} servidor {msg}')
        if k == 1234:
            out += [f'Dec 21 {hora} servidor kernel: panic: out of memory', f'Dec 21 {hora} servidor kernel: CPU: 3 PID: 1 Comm: init',
                    f'Dec 21 {hora} servidor kernel: Call Trace:', f'Dec 21 {hora} servidor kernel: dump_stack+0x5c/0x80']
    return '\n'.join(out) + '\n'

def ventas(n=1500):
    regiones = ['norte', 'sur', 'este', 'oeste', 'centro']
    productos = ['teclado', 'raton', 'monitor', 'portatil', 'cable', 'disco', 'memoria', 'tarjeta', 'altavoz', 'camara',
                 'router', 'silla', 'mesa', 'lampara', 'cascos', 'micro', 'tablet', 'movil', 'cargador', 'funda']
    out = ['fecha,region,producto,unidades,precio']
    for _ in range(n):
        out.append(f'2026-{R.randint(1, 12):02}-{R.randint(1, 28):02},{R.choice(regiones)},{R.choice(productos)},{R.randint(1, 60)},{R.randint(100, 99999) / 100:.2f}')
    return '\n'.join(out) + '\n'

def passwd():
    sis = [('root', 0, '/root', '/bin/bash'), ('daemon', 1, '/usr/sbin', '/usr/sbin/nologin'), ('bin', 2, '/bin', '/usr/sbin/nologin'),
           ('sys', 3, '/dev', '/usr/sbin/nologin'), ('sync', 4, '/bin', '/bin/sync'), ('games', 5, '/usr/games', '/usr/sbin/nologin'),
           ('man', 6, '/var/cache/man', '/usr/sbin/nologin'), ('www-data', 33, '/var/www', '/usr/sbin/nologin'),
           ('backup', 34, '/var/backups', '/usr/sbin/nologin'), ('nobody', 65534, '/nonexistent', '/usr/sbin/nologin'),
           ('systemd-network', 100, '/run/systemd', '/bin/false'), ('sshd', 105, '/run/sshd', '/usr/sbin/nologin'),
           ('postgres', 112, '/var/lib/postgresql', '/bin/bash'), ('redis', 113, '/var/lib/redis', '/bin/false')]
    nombres = ['pedro', 'ana', 'lucia', 'javier', 'carmen', 'roberto', 'elena', 'pablo', 'raquel', 'sergio', 'marta',
               'alejandro', 'irene', 'diego', 'nuria', 'ricardo', 'sofia', 'tomas', 'veronica', 'andres']
    out = [f'{u}:x:{i}:{i}:{u}:{h}:{s}' for u, i, h, s in sis]
    for k, u in enumerate(nombres):
        out.append(f'{u}:x:{1000 + k}:{1000 + k}:{u.capitalize()} {R.choice(["García", "López", "Martín", "Sanz"])},,,:/home/{u}:{R.choice(["/bin/bash", "/bin/bash", "/bin/zsh"])}')
    return '\n'.join(out) + '\n'

def libro(n=1200):
    pal = ('de la que el en y a los se del las un por con no una su para es al lo como más pero sus le ya o este sí porque esta '
           'entre cuando muy sin sobre también me hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese '
           'eso ante ellos e esto mí antes algunos qué unos yo otro otras otra él tanto esa estos mucho quienes nada muchos cual '
           'casa camino noche ciudad mar tiempo mundo vida hombre mujer día agua tierra fuego viento luz sombra corazón máquina '
           'tarjeta memoria señal número canción niño río montaña pájaro árbol puerta ventana libro página palabra').split()
    out = []
    cap = 0
    for k in range(n):
        if k % 120 == 0:
            cap += 1
            out += [f'Capítulo {cap}', '']
        if R.random() < 0.08:
            out.append('')
            continue
        ws = [R.choice(pal) for _ in range(R.randint(4, 16))]
        ws[0] = ws[0].capitalize()
        f = ' '.join(ws)
        if R.random() < 0.3: f = f.replace(' ', ', ', 1)
        if R.random() < 0.05: f = f.replace(' ', '  ', 1)
        out.append(f + R.choice(['.', '.', '.', ';', ':', '?', '!', '']))
    return '\n'.join(out) + '\n'

def numeros(n=5000): return '\n'.join(str(R.randint(0, 999)) for _ in range(n)) + '\n'

def medidas(n=2000):
    return '\n'.join(f'{R.choice(["temp", "humedad", "presion", "viento"])}\t{R.uniform(0, 100):.2f}' for _ in range(n)) + '\n'

FICHEROS = {'access.log': access_log(), 'error.log': error_log(), 'syslog': syslog(), 'ventas.csv': ventas(),
            'passwd': passwd(), 'libro.txt': libro(), 'numeros.txt': numeros(), 'medidas.tsv': medidas()}

lineas, grupo = [], ''
for l in open(os.path.join(aqui, 'cobertura.txt'), encoding='utf-8'):
    l = l.rstrip('\n')
    if l.startswith('## '): grupo = l[3:]; continue
    if not l.strip() or l.startswith('#'): continue
    lineas.append((grupo, l))

env = dict(os.environ, LC_ALL='C', HOME='/home/user')
res = []
for grupo, l in lineas:
    d = tempfile.mkdtemp()
    for n, t in FICHEROS.items(): open(os.path.join(d, n), 'wb').write(t.encode('utf-8'))
    try:
        p = subprocess.run(['bash', '-c', l], cwd=d, env=env, capture_output=True, timeout=20)
        out, st = p.stdout.decode('latin-1'), p.returncode
    except subprocess.TimeoutExpired:
        out, st = '', 124
    shutil.rmtree(d)
    res.append({'g': grupo, 'l': l, 'out': out, 'st': st})

json.dump({'ficheros': {n: base64.b64encode(t.encode('utf-8')).decode() for n, t in FICHEROS.items()}, 'lineas': res},
          open(os.path.join(aqui, 'cobertura.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(len(res), 'líneas;', sum(len(t) for t in FICHEROS.values()), 'bytes de ficheros')
for r in res:
    if r['st'] not in (0, 1): print('  ojo, status', r['st'], r['l'])
