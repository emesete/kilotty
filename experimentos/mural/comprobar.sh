# Lo mismo con el awk del PC: bash comprobar.sh N COLUMNAS ITER → id, bytes y principio del SHA-256 de cada máquina
cd "$(dirname "$0")"; N=$1; export COLUMNAS=$2; export FILAS=$(( (N + COLUMNAS - 1) / COLUMNAS )); L=$(sed "s/ITER/$3/g" ${4:-orden.sh})
for ((s = 0; s < N; s++)); do export COLUMNA=$((s % COLUMNAS)) FILA=$((s / COLUMNAS)); bash -c "$L" > /tmp/mural.out; echo "$s $(stat -c %s /tmp/mural.out) $(sha256sum /tmp/mural.out | cut -c1-16)"; done
