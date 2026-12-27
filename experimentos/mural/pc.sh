# Cuánto tarda el PC en lo mismo, con todos los núcleos: bash pc.sh N COLUMNAS ITER [orden.sh] → ms de 5 veces
cd "$(dirname "$0")"; N=$1; export COLUMNAS=$2; export FILAS=$(( (N + COLUMNAS - 1) / COLUMNAS )); export L=$(sed "s/ITER/$3/g" ${4:-orden.sh})
for r in 1 2 3 4 5; do a=$(date +%s%N); seq 0 $((N - 1)) | xargs -P 32 -I{} bash -c 'export COLUMNA=$(({} % COLUMNAS)) FILA=$(({} / COLUMNAS)); eval "$L" > /dev/null'; b=$(date +%s%N); echo $(( (b - a) / 1000000 )); done
