// Lo que la terminal cuenta de sí misma: help, man y qué decir cuando una orden no existe.
//   ayuda(cols)            → el texto de help
//   paginaMan(n, cols)     → el de man, o null si no hay ficha
//   pista(n, conocidas)    → qué añadir a «command not found», o ''
//
// Una ficha por línea: orden | qué hace | uso | opciones (-x qué; -y qué) | ejemplos (separados por « ;; »)

const FICHAS = `
# View and pick text
cat | show files, one after another | [OPTION]... [FILE]... | -n number the lines; -b number the lines that are not empty; -A show tabs and line ends; -s squeeze repeated empty lines | cat notes.txt ;; cat -n a.txt b.txt
tac | show a file from the last line to the first | [FILE]... | | tac access.log
head | the start of a file | [OPTION]... [FILE]... | -n N the first N lines (10 by default); -c N the first N bytes; -n -N all but the last N lines | head -n 5 access.log ;; head -c 1M /dev/urandom > data
tail | the end of a file | [OPTION]... [FILE]... | -n N the last N lines; -n +N from line N on; -c N the last N bytes; -f is accepted, but it ends: nobody else writes to the files of a session | tail -n 20 access.log ;; tail -n +2 sales.csv
less | show a file (here, all of it: scroll with Shift + wheel) | [FILE]... | | less access.log
more | like less | [FILE]... | | more notes.txt
nl | number the lines | [OPTION]... [FILE]... | -b a the empty ones too; -w N width of the number; -s TEXT what goes after the number | nl -b a notes.txt
wc | count lines, words and bytes | [OPTION]... [FILE]... | -l lines; -w words; -c bytes; -m characters; -L the longest line | wc -l access.log ;; ls | wc -l
strings | the pieces of text inside a binary file | [OPTION]... [FILE]... | -n N with N letters or more | strings -n 8 data
look | the lines that start with a text (sorted file) | TEXT FILE | | look ab words.txt

# Search and replace
grep | the lines that match an expression | [OPTION]... PATTERN [FILE]... | -i ignore case; -v the ones that do not match; -c how many; -n with their number; -o only the part that matches; -w whole words; -E extended expression; -F plain text; -r inside folders; -l only the file name; -A N -B N -C N lines around it; -m N the first N; -q no output (only the status); --color=never no colours | grep ' 500 ' access.log ;; grep -c GET access.log ;; grep -rn TODO .
egrep | like grep -E | PATTERN [FILE]... | | egrep 'one|two' notes.txt
fgrep | like grep -F | TEXT [FILE]... | | fgrep '1.2.3' access.log
sed | change text line by line | [OPTION]... SCRIPT [FILE]... | -n only what p asks for; -E extended expression; -i change the file itself; -e SCRIPT several scripts | sed 's/old/new/g' notes.txt ;; sed -n '5,10p' access.log ;; sed -i '/^#/d' conf
awk | a language for working with columns | [OPTION]... 'PROGRAM' [FILE]... | -F SEP what separates the columns; -v X=VALUE set a variable | awk '{print $1}' access.log ;; awk -F, '{t += $4} END {print t}' sales.csv
gawk | GNU awk (the same one) | 'PROGRAM' [FILE]... | | gawk '{print NF}' notes.txt
tr | change or delete characters | [OPTION]... SET1 [SET2] | -d delete them; -s squeeze repeated ones; -c the ones that are not in the set | tr a-z A-Z < notes.txt ;; tr -d '\\r' < dos.txt > unix.txt

# Sort, cut and join
sort | sort the lines | [OPTION]... [FILE]... | -n by number; -r in reverse; -u without repeats; -k N by column N; -t SEP what separates the columns; -h by size (2K, 1G); -V by version; -f ignore case | sort -n numbers.txt ;; sort -t, -k4 -rn sales.csv
uniq | drop repeated lines that are next to each other | [OPTION]... [INPUT [OUTPUT]] | -c how many times each one appears; -d only the repeated ones; -u only the ones that do not repeat | sort ips.txt | uniq -c | sort -rn
cut | pick columns or characters | OPTION... [FILE]... | -d SEP what separates the columns; -f LIST which columns; -c LIST which characters; -s only the lines with a separator | cut -d, -f1,3 sales.csv ;; cut -c1-20 access.log
paste | put files side by side | [OPTION]... [FILE]... | -d SEP what goes in between; -s each file on one line | paste -d, a.txt b.txt ;; seq 10 | paste -s -d+
join | join two files on a common column (sorted) | [OPTION]... FILE1 FILE2 | -t SEP separator; -1 N -2 N which column in each one | join -t, a.csv b.csv
comm | which lines two sorted files have in common | [OPTION]... FILE1 FILE2 | -1 -2 -3 leave out that column | comm -12 a.txt b.txt
column | arrange text in columns | [OPTION]... [FILE]... | -t as a table; -s SEP what separates the columns; -o SEP what goes in between | column -t -s, sales.csv
fold | break long lines | [OPTION]... [FILE]... | -w N at N columns; -s at the spaces | fold -s -w 60 notes.txt
fmt | reflow paragraphs | [OPTION]... [FILE]... | -w N to N columns | fmt -w 60 notes.txt
pr | prepare text for printing, with pages and columns | [OPTION]... [FILE]... | -N in N columns; -t no header; -l N lines per page | pr -3 -t words.txt
rev | each line backwards | [FILE]... | | rev notes.txt
shuf | shuffle the lines | [OPTION]... [FILE] | -n N only N; -i A-B the numbers from A to B; -e the words that follow | shuf -n 3 notes.txt ;; shuf -i 1-49 -n 6
split | split a file into pieces | [OPTION]... [FILE [PREFIX]] | -l N of N lines; -b N of N bytes; -d with numbers | split -l 1000 access.log part_
csplit | split a file where you say | FILE PATTERN... | | csplit notes.txt '/^# /' '{*}'
expand | tabs to spaces | [OPTION]... [FILE]... | -t N every N columns | expand -t 4 program.c
unexpand | spaces to tabs | [OPTION]... [FILE]... | -a all of them | unexpand -a table.txt
col | remove cursor movements | [OPTION]... | -b no backspaces | col -b < page.txt
colrm | remove columns of characters | [FIRST [LAST]] | | colrm 10 20 < notes.txt
tsort | sort by dependencies | [FILE] | | printf 'a b\\nb c\\n' | tsort
ptx | an index of words in context | [OPTION]... [FILE]... | | ptx notes.txt
numfmt | numbers to readable units, and back | [OPTION]... [NUMBER]... | --to=iec to K, M, G; --from=iec from K, M, G; --field=N which column | numfmt --to=iec 1048576

# Compare
diff | how two files or folders differ | [OPTION]... FILE1 FILE2 | -u with lines around; -y side by side; -r whole folders; -q only whether they differ; -w ignore spaces | diff -u before.txt after.txt
diff3 | compare three files | MINE OLD YOURS | -m merge them | diff3 -m mine old yours
sdiff | two files, side by side | [OPTION]... FILE1 FILE2 | -s leave out equal lines; -w N columns wide | sdiff -s a.txt b.txt
cmp | compare byte by byte | [OPTION]... FILE1 FILE2 | -s no output (only the status); -l every difference | cmp a.bin b.bin

# Files and folders
ls | what is in a folder | [OPTION]... [FILE]... | -l with details; -a hidden ones too; -h readable sizes; -t by date; -S by size; -r in reverse; -R folders inside too; -1 one per line; --color=never no colours | ls -lh ;; ls -t | head -n 3
dir | like ls -C -b | [OPTION]... [FILE]... | | dir
vdir | like ls -l -b | [OPTION]... [FILE]... | | vdir
cd | change folder | [FOLDER] | with nothing, go home; - to the previous one | cd project ;; cd -
pwd | which folder you are in | | | pwd
mkdir | create folders | [OPTION]... FOLDER... | -p the ones in between too | mkdir -p project/data
rmdir | delete empty folders | [OPTION]... FOLDER... | -p the ones above too | rmdir old
cp | copy | [OPTION]... SOURCE... DEST | -r whole folders; -p keep dates and permissions; -n do not overwrite | cp notes.txt copy.txt ;; cp -r project other
mv | move or rename | [OPTION]... SOURCE... DEST | -n do not overwrite; -v say what it does | mv notes.txt old.txt
rm | delete (there is no bin) | [OPTION]... FILE... | -r whole folders; -f no complaint if it is not there; -v say what it does | rm copy.txt ;; rm -r old
touch | create an empty file or change its date | [OPTION]... FILE... | -d DATE which date; -c do not create it | touch new.txt
ln | link files | [OPTION]... TARGET [LINK] | -s symbolic; -f replace an existing one | ln -s access.log log
link | a hard link | FILE LINK | | link a b
unlink | delete a file | FILE | | unlink b
readlink | where a link points | [OPTION]... FILE... | -f the full path | readlink -f log
realpath | the full path of a file | [OPTION]... FILE... | | realpath notes.txt
find | look for files | [FOLDER]... [CONDITION]... | -name PATTERN by name; -type f files (with d, folders); -size +N by size; -newer F newer than F; -exec COMMAND {} + run it on what is found; -delete delete it | find . -name '*.log' ;; find . -type f -size +1M
stat | everything about a file | [OPTION]... FILE... | -c FORMAT only what you ask for | stat -c '%n %s' *
file | what type a file is | [OPTION]... FILE... | | file *
du | how much space folders take | [OPTION]... [FILE]... | -s only the total; -h readable; -a files too | du -sh *
df | how much space is left | [OPTION]... | -h readable | df -h
chmod | change permissions | [OPTION]... MODE FILE... | -R whole folders | chmod +x script.sh ;; chmod 644 notes.txt
chown | change the owner | [OPTION]... OWNER[:GROUP] FILE... | | chown user notes.txt
chgrp | change the group | [OPTION]... GROUP FILE... | | chgrp user notes.txt
umask | which permissions new files do not get | [MODE] | | umask 022
mktemp | a temporary file with a name that is not taken | [OPTION]... [TEMPLATE] | -d make it a folder | f=$(mktemp)
mkfifo | a named pipe | FILE... | | mkfifo queue
install | copy and set permissions | [OPTION]... SOURCE... DEST | -m MODE permissions; -d create folders | install -m 755 script.sh bin/
truncate | change the size of a file | -s SIZE FILE... | | truncate -s 0 access.log
shred | overwrite a file | [OPTION]... FILE... | -u and delete it | shred -u secret.txt
dd | copy by blocks | if=SOURCE of=DEST bs=N count=N | | dd if=/dev/urandom of=data bs=1K count=100
basename | the name without the folder | PATH [SUFFIX] | | basename /tmp/a.txt .txt
dirname | the folder without the name | PATH... | | dirname /tmp/a.txt
pathchk | whether a file name is valid | [OPTION]... NAME... | | pathchk -p 'odd?.txt'

# Compress and check
gzip | compress | [OPTION]... [FILE]... | -c to the output; -d decompress; -k keep the file; -1…-9 faster or smaller; -l what is inside | gzip -k access.log ;; gzip -c a.txt > a.txt.gz
gunzip | decompress .gz | [OPTION]... [FILE]... | -c to the output; -k keep the .gz | gunzip access.log.gz
zcat | show a .gz | [FILE]... | | zcat access.log.gz | head
zgrep | grep inside a .gz | PATTERN [FILE]... | | zgrep 500 access.log.gz
zdiff | diff between .gz files | FILE1 FILE2 | | zdiff a.gz b.gz
zcmp | cmp between .gz files | FILE1 FILE2 | | zcmp a.gz b.gz
bzip2 | compress to .bz2 | [OPTION]... [FILE]... | -d decompress; -k keep the file; -c to the output | bzip2 -k notes.txt
xz | compress to .xz | [OPTION]... [FILE]... | -d decompress; -k keep the file; -c to the output | xz -k notes.txt
lzma | compress to .lzma | [OPTION]... [FILE]... | -d decompress | lzma -k notes.txt
tar | pack files into one, and unpack them | [OPTION]... [FILE]... | -c create; -x extract; -t list; -f FILE which one; -z with gzip; -j with bzip2; -J with xz; -C FOLDER where; -v say what it does | tar czf all.tar.gz project ;; tar xzf all.tar.gz
md5sum | the MD5 checksum | [OPTION]... [FILE]... | -c check a list | md5sum * > sums ;; md5sum -c sums
sha1sum | the SHA-1 checksum | [OPTION]... [FILE]... | -c check a list | sha1sum notes.txt
sha224sum | the SHA-224 checksum | [OPTION]... [FILE]... | -c check a list | sha224sum notes.txt
sha256sum | the SHA-256 checksum | [OPTION]... [FILE]... | -c check a list | sha256sum notes.txt
sha384sum | the SHA-384 checksum | [OPTION]... [FILE]... | -c check a list | sha384sum notes.txt
sha512sum | the SHA-512 checksum | [OPTION]... [FILE]... | -c check a list | sha512sum notes.txt
b2sum | the BLAKE2 checksum | [OPTION]... [FILE]... | -c check a list | b2sum notes.txt
cksum | the CRC checksum and the size | [OPTION]... [FILE]... | -a ALGORITHM another checksum | cksum notes.txt
sum | the old 16-bit checksum | [OPTION]... [FILE]... | | sum notes.txt
base64 | to base64, and back | [OPTION]... [FILE] | -d back; -w N to N columns (0, do not break) | echo hello | base64 ;; base64 -d < a.b64 > a.bin
base32 | to base32, and back | [OPTION]... [FILE] | -d back | echo hello | base32
basenc | to base16, base32, base64… | --base16 [FILE] | -d back | echo hello | basenc --base16
od | the bytes of a file | [OPTION]... [FILE]... | -c as letters; -A d positions in decimal; -t x1 in hexadecimal; -N N only N bytes | od -c notes.txt | head
hexdump | the bytes in hexadecimal | [OPTION]... [FILE]... | -C with the letters next to them; -n N only N bytes | hexdump -C data | head
hd | like hexdump -C | [FILE]... | | hd data | head
xxd | the bytes in hexadecimal, and back | [OPTION]... [FILE] | -r back; -p with no columns; -l N only N bytes | xxd data | head

# Numbers, dates and text
echo | write text | [OPTION]... [TEXT]... | -n no line break; -e understand \\n, \\t… | echo "Hello, $USER"
printf | write with a format | FORMAT [VALUE]... | | printf '%05.2f\\n' 3.14159
seq | numbers in a row | [FIRST [STEP]] LAST | -s SEP what goes in between; -w with leading zeros | seq 1 10 ;; seq -w 0 5 100
yes | repeat a text without end | [TEXT] | | yes hello | head -n 3
expr | a sum or a comparison | EXPRESSION | | expr 3 + 4
factor | the prime factors | [NUMBER]... | | factor 360
cal | the calendar of a month or a year | [OPTION]... [[MONTH] YEAR] | -3 also the month before and the one after; -y the whole year; -m weeks start on Monday | cal ;; cal 12 2026 ;; cal -y
date | the date and time | [OPTION]... [+FORMAT] | -d DATE another date; -u in UTC; +FORMAT how to write it | date '+%Y-%m-%d %H:%M' ;; date -d 'next monday'
sleep | wait (moves the clock of the session forward, without stopping the screen) | TIME | | sleep 2

# The session and the system
man | the page of a command | COMMAND | | man grep
help | the list of commands | [COMMAND] | | help
history | what has been typed | | | history | tail
clear | clear the screen (also Ctrl+L) | | | clear
whoami | which user you are | | | whoami
logname | which user logged in | | | logname
id | your user and your groups | [OPTION]... | | id -u
groups | your groups | | | groups
users | who is logged in | | | users
who | who is logged in and since when | [OPTION]... | | who
hostname | the name of the session (kilotty-0, kilotty-1…) | | | hostname
hostid | the number of the machine | | | hostid
uname | which system this is | [OPTION]... | -a everything | uname -a
uptime | how long it has been running | | | uptime
w | who is logged in and what they are doing | [OPTION]... | -h without the header | w
neofetch | the session at a glance, with the cat | | | neofetch
nproc | how many processors there are | | | nproc
tty | which terminal this is | | | tty
env | the environment variables, or a command with different ones | [NAME=VALUE]... [COMMAND] | -i with none | env | sort
printenv | the value of an environment variable | [NAME]... | | printenv HOME
ps | the processes of the session | [OPTION]... | -e all of them; -f with details | ps -ef
pgrep | look for processes by name | PATTERN | | pgrep sleep
pkill | send a signal by name | PATTERN | | pkill sleep
kill | send a signal to a process | [-SIGNAL] PID... | -l which signals there are | kill %1
jobs | the jobs in the background | | | jobs
wait | wait for the jobs | [PID]... | | wait
timeout | stop a command if it takes longer | TIME COMMAND... | | timeout 5 sort access.log
nohup | a command that keeps going when the terminal closes | COMMAND... | | nohup ./script.sh
nice | a command with lower priority | [-n N] COMMAND... | | nice sort access.log
xargs | turn the input into arguments of another command | [OPTION]... [COMMAND] | -n N by groups of N; -I X put each line where X is; -0 separated by \\0 | ls *.log | xargs wc -l ;; seq 3 | xargs -I X echo file-X
tee | save the output and pass it on | [OPTION]... FILE... | -a append to the end | sort a.txt | tee sorted.txt | head
getopt | parse the options of a script | OPTIONS ARGUMENTS | | getopt ab: -a -b x y
which | whether a command exists and where | COMMAND... | | which grep
`;

// ORDEN --help y ORDEN --version de las que no los traen de suyo (las demás los hacen en su sitio): la ficha, y la
// versión de GNU a la que siguen. null si no toca
const GNU = 'GNU coreutils', VERSIONES = new Map();
for (const [v, ns] of [
  [`(${GNU}) 9.12`, 'cat tac head tail nl wc tr sort uniq cut paste join comm fold fmt pr shuf split csplit expand unexpand tsort ptx numfmt pathchk md5sum sha1sum sha224sum sha256sum sha384sum sha512sum b2sum cksum sum base64 base32 basenc od seq factor tee yes'],
  ['(GNU grep) 3.12', 'grep egrep fgrep'], ['(GNU diffutils) 3.12', 'diff diff3 sdiff cmp'], ['(GNU findutils) 4.10.0', 'find xargs'], ['(GNU tar) 1.35', 'tar'],
  ['(GNU binutils) 2.46', 'strings'], ['(gzip) 1.15', 'zgrep zegrep zfgrep zdiff zcmp'], ['1.0.8', 'bzgrep bzdiff bzcmp'], ['(XZ Utils) 5.6.4', 'xzgrep xzdiff xzcmp'], ['from util-linux 2.41', 'look column rev col colrm hexdump hd getopt kill'],
  ['1.0.8', 'bzip2'], ['2.13', 'man'], ['', 'which xxd'],   // xxd --version es suyo
]) for (const n of ns.split(' ')) VERSIONES.set(n, v);
export function ayudaDe(n, a) {
  if (!VERSIONES.has(n)) return null;
  if (a === '--version') return n === 'xxd' ? null : n === 'which' ? 'GNU which v2.23\n' : `${n} ${VERSIONES.get(n)}\n`;
  leerFichas();
  const f = fichas.get(n) ?? fichas.get('z' + /(grep|diff|cmp)$/.exec(n)?.[1]);   // las variantes: xzgrep, bzcmp…
  if (a !== '--help' || !f) return null;
  const que = f.que[0].toUpperCase() + f.que.slice(1);
  return `Usage: ${n} ${f.uso}`.trim() + `\n${que}\n` + (f.ops.length ? '\n' + opciones(f, 79, (c, t) => t) : '') + `\nExamples: man ${f.n}\n`;
}

// La shell: palabras que help enseña aparte
const SHELL = ['if', 'for', 'while', 'until', 'case', 'select', 'function', '[[ ]]', '$(…)', '$((…))', '<<EOF', 'test', 'read', 'export', 'local', 'declare',
  'set', 'unset', 'alias', 'source', 'eval', 'exec', 'trap', 'getopts', 'mapfile', 'pushd', 'popd', 'type', 'command', 'return', 'exit'];

let grupos = null, fichas = null;
function leerFichas() {
  if (fichas) return;
  grupos = []; fichas = new Map();
  for (const l of FICHAS.split('\n')) {
    if (!l.trim()) continue;
    if (l.startsWith('# ')) { grupos.push({ titulo: l.slice(2), ordenes: [] }); continue; }
    // los ejemplos llevan tuberías: los campos son los cuatro primeros « | » y el resto
    const p = l.split(/ \|(?= |$)/), [n, que, uso = '', ops = ''] = p.map((x) => x.trim());
    fichas.set(n, { n, que, uso, ops: ops ? ops.split(/;\s+/) : [], ejemplos: p.slice(4).join(' |').split(' ;; ').map((x) => x.trim()).filter(Boolean) });
    grupos.at(-1).ordenes.push(n);
  }
}

// Parte un texto en líneas de como mucho `ancho`, por los espacios
function partir(t, ancho) {
  const r = [];
  let l = '';
  for (const w of t.split(' ')) {
    if (l && l.length + 1 + w.length > ancho) { r.push(l); l = w; } else l = l ? l + ' ' + w : w;
  }
  if (l) r.push(l);
  return r;
}
const pintar = (color) => (c, t) => (color ? `\x1b[${c}m${t}\x1b[0m` : t);

export function ayuda(cols = 80, color = false) {
  leerFichas();
  const c = pintar(color), ancho = Math.max(30, Math.min(cols - 1, 110));
  const lista = (ns) => partir(ns.join(' '), ancho - 2).map((l) => '  ' + l + '\n').join('');
  let t = '';
  for (const g of grupos) t += c('1', g.titulo) + '\n' + lista(g.ordenes);
  t += c('1', 'The shell (bash)') + '\n' + lista(SHELL);
  t += '\n';
  for (const [a, b] of [['man grep', 'the page of a command, with examples'], ['Tab', 'completes commands and files'], ['Ctrl+R', 'searches what you typed before'],
    ['Ctrl+C', 'stops what is running'], ['F8', 'jumps to the next session with an error']]) t += '  ' + c('32', a.padEnd(10)) + b + '\n';
  return t;
}

function opciones(f, ancho, c) {
  let t = '';
  for (const o of f.ops) {
    // «-n N las N primeras»: la opción acaba donde empieza la explicación (en minúscula o con una letra suelta)
    const m = /^((?:-[^\s,]+(?: (?:[A-ZÁÉÍÓÚÑ]+|\{\}|[adfx]1?)(?=\s))?(?:,? (?=-))?)+(?: \+)?)\s+(.*)$/.exec(o);
    if (!m) { for (const l of partir(o, ancho - 2)) t += '  ' + l + '\n'; continue; }
    const ls = partir(m[2], ancho - 18);
    const cabe = m[1].length <= 14;
    t += '  ' + c('32', m[1].padEnd(16)) + (cabe ? ls.shift() : '') + '\n';
    for (const l of ls) t += ' '.repeat(18) + l + '\n';
  }
  return t;
}
export function paginaMan(n, cols = 80, color = false) {
  leerFichas();
  const f = fichas.get(n);
  if (!f) return null;
  const c = pintar(color), ancho = Math.max(30, Math.min(cols - 1, 100));
  let t = c('1', 'NAME') + `\n  ${f.n}: ${f.que}\n\n` + c('1', 'USAGE') + `\n  ${f.n}${f.uso ? ' ' + f.uso : ''}\n`;
  if (f.ops.length) t += '\n' + c('1', 'OPTIONS') + '\n' + opciones(f, ancho, c);
  if (f.ejemplos.length) t += '\n' + c('1', 'EXAMPLES') + '\n' + f.ejemplos.map((e) => `  ${e}\n`).join('');
  return t;
}
export const conFicha = (n) => { leerFichas(); return fichas.has(n); };

// ---- órdenes que no existen
const EDITOR = 'no editors here. Write a file: cat > f <<EOF … EOF; change it: sed -i';
const LENGUAJE = 'only shell commands run here, not programs. For sums and tables: awk';
const RED = 'the sessions have no network. To bring files in, drop them on the window';
const RAIZ = 'no administrator and no services here, only the shell';
const AUSENTES = new Map();
for (const [ns, t] of [
  ['vi vim nvim nano emacs pico ed joe micro code', EDITOR],
  ['python python3 python2 pip pip3 node npm npx perl ruby php java javac gcc g++ cc clang make cmake go rustc cargo lua Rscript', LENGUAJE],
  ['curl wget ssh scp sftp rsync ping nc ncat netcat telnet ftp ip ifconfig netstat ss dig nslookup host traceroute', RED],
  ['sudo su apt apt-get dpkg yum dnf pacman snap brew systemctl service journalctl mount umount fdisk mkfs fsck useradd adduser passwd reboot shutdown docker crontab', RAIZ],
  ['top htop btop', 'ps -ef shows the processes of the session'],
  ['git svn hg', 'there is no version control. To see changes, use diff -u'],
  ['zip unzip 7z rar unrar', 'the formats available are tar, gzip, bzip2 and xz'],
  ['jq', 'there is no JSON reader; for simple cases, use grep -o or sed'],
  ['tmux screen', 'not needed: every box on the wall is already a session'],
  ['bc dc', 'for sums: echo $((3 * 4)) or awk "BEGIN {print 10 / 4}"'],
  ['watch', 'commands do not repeat by themselves (sleep does not really wait). To run the last one again: up arrow and Enter'],
  ['free', 'df -h shows the memory for files, which all the sessions share'],
  ['lscpu lspci lshw nvidia-smi glxinfo', 'neofetch shows which card this is'],
  ['lsb_release hostnamectl screenfetch fastfetch', 'neofetch or cat /etc/os-release shows what system this is'],
  ['tree', 'to see inside the folders: find . or ls -R'],
  ['reset tput stty', 'to clear the screen: clear or Ctrl+L. It is always 80 × 24'],
  ['cowsay cowthink sl cmatrix fortune figlet toilet lolcat', 'not here, but there is a cat: neofetch'],
  ['info apropos whatis', 'man shows the page of a command'],
]) for (const n of ns.split(' ')) AUSENTES.set(n, t);

// distancia entre dos palabras (cambiar, quitar, poner o intercambiar dos seguidas), hasta max
function distancia(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let pp = null, p = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const f = [i];
    for (let j = 1; j <= b.length; j++) {
      f[j] = Math.min(p[j] + 1, f[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) f[j] = Math.min(f[j], pp[j - 2] + 1);
    }
    pp = p; p = f;
  }
  return p[b.length];
}
export function pista(n, conocidas) {
  if (AUSENTES.has(n)) return partir(`${n}: ${AUSENTES.get(n)}`, 80).join('\n') + '\n';
  if (n.length < 2 || n.includes('/')) return '';
  const max = n.length >= 6 ? 2 : 1;
  let mejor = [], d0 = max;
  for (const x of conocidas) {
    if (x.length < 2 || x.startsWith('nativo-')) continue;
    const d = distancia(n, x, max);
    if (d < d0) { d0 = d; mejor = [x]; } else if (d === d0 && d <= max) mejor.push(x);
  }
  mejor = [...new Set(mejor)].sort((a, b) => (b[0] === n[0]) - (a[0] === n[0]) || (a < b ? -1 : 1)).slice(0, 3);
  return mejor.length ? `Did you mean ${mejor.join(' or ')}?\n` : '';
}
