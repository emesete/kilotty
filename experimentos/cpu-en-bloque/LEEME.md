# EXPERIMENTO: la CPU trabajando en bloque, como la GPU

**No forma parte de `nativo/`.** No lo usa nadie y no cambia nada de allí. Hecho el 2026-12-22 en el PC con
Windows.

**La pregunta:** las cifras de `nativo/` comparan la GPU con Linux normal, que arranca procesos por cada
sesión. ¿Cuánto de esa ventaja es de la GPU y cuánto de hacer todas las sesiones de una vez? Para saberlo,
`bloque.cpp` hace lo mismo que la GPU (un solo programa, todas las sesiones, ficheros ya en memoria), pero
en la CPU con 32 hilos.

## Resultado

Tiempos en ms, la mejor de 10. Menos es mejor. En **negrita**, el más rápido entre la CPU en bloque y la GPU.

| Sesiones | Línea | Linux normal | CPU en bloque | GPU, captura | GPU, terminal |
|---|---|---|---|---|---|
| 256 × 1 MB | `wc -l t` | 112 | 5,7 | **2,1** | 2,4 |
| | `grep -c ab t` | 105 | **6,2** | 19,4 | 19,8 |
| | `md5sum t` | 120 | **13,3** | 15,6 | 16,3 |
| | `sort t \| md5sum` | 366 | **39,1** | 48,5 | 48,7 |
| | awk cuenta `$1` \| sort \| head | 371 | **17,6** | 77,4 | 77,2 |
| 2048 × 20 KB | `wc -l t` | 854 | **1,0** | 1,8 | 2,2 |
| | `grep -c ab t` | 733 | **1,5** | 5,0 | 5,3 |
| | `md5sum t` | 840 | 2,6 | **1,8** | 1,9 |
| | `sort t \| md5sum` | 1737 | 4,5 | **4,2** | 4,9 |
| | awk cuenta `$1` \| sort \| head | 1909 | **6,0** | 16,3 | 16,0 |
| 8192 × 5 KB | `wc -l t` | 3393 | **1,0** | 5,7 | 5,5 |
| | `grep -c ab t` | 2953 | **1,5** | 12,0 | 11,3 |
| | `md5sum t` | 3353 | **2,7** | 4,7 | 5,7 |
| | `sort t \| md5sum` | 6919 | **4,3** | 11,1 | 8,4 |
| | awk cuenta `$1` \| sort \| head | 7521 | **5,4** | 30,0 | 31,3 |
| 32768 × 2 KB | `wc -l t` | 13924 | **1,6** | 22,3 | 17,8 |
| | `grep -c ab t` | sin medir | **2,1** | 40,4 | 39,3 |
| | `md5sum t` | sin medir | **4,1** | 16,6 | 17,0 |
| | `sort t \| md5sum` | sin medir | **6,4** | 29,5 | 30,0 |
| | awk cuenta `$1` \| sort \| head | sin medir | **7,7** | 95,5 | 93,9 |

- La CPU en bloque gana en 17 de 20; la GPU, en 3 (`wc -l` con ficheros grandes, y `md5sum` y, por poco,
  `sort | md5sum` con 2048 sesiones).
- Cuantas más sesiones, más gana la CPU: de ×1,8 a ×7,7 con 8192 y de ×4 a ×19 con 32768.
- Con 32768 sesiones, buena parte del tiempo de la GPU es el JavaScript del anfitrión. Pero, aun contando
  solo la espera a la GPU, `md5sum` empata (3,8 ms) y las otras cuatro van de ×2 a ×12 más lentas que la CPU.
- Los dos ganan de sobra a Linux normal: con 8192 sesiones, la GPU entre ×250 y ×820; la CPU en bloque entre
  ×1260 y ×3400.

Salidas: las de la CPU en bloque y las de la GPU en captura, iguales a las de GNU guardadas en
`nativo/medidas-pc.json` en todas las sesiones (0 distintas). El modo terminal no compara salidas.

## Qué no demuestra

- **`bloque.cpp` solo sabe estas cinco líneas,** compiladas de antemano. La GPU lleva detrás una shell, un grep
  con expresiones regulares y un awk general. Un motor de CPU igual de general sería más lento que esto, sobre
  todo en awk y grep; no se sabe cuánto.
- **Son cinco líneas de 41** y todas las sesiones ejecutan la misma.
- **Es una pareja concreta:** Ryzen 9 5950X (16 núcleos) y RTX 3070, con WebGPU sobre D3D12 en el navegador de
  la app de Claude. Con una 3090 la GPU iría mejor.
- La CPU tampoco está exprimida: no hay instrucciones vectoriales a mano ni se juntan etapas de las tuberías.
- «Linux normal» es WSL con bash 5.3 y uutils 0.10 (`xargs -P 32`), la mejor de 3; con 8192 sesiones o más, una
  sola vez. Con 32768 solo se midió `wc -l` (cada línea tarda más de 10 s).

## Ficheros

- `bloque.cpp`: el programa.
- `medir_cpu.py`: lo compila en `/dev/shm`, lo mide y compara las salidas. En WSL:
  `python3 medir_cpu.py [NxBYTES…] [--solo-bloque]`. De `nativo/` solo lee `medidas-pc.json`.
  Ese fichero ocupa más de 100 MB y no está en el repositorio: se rehace con `nativo/medir.py`.
- `resultados.json`: `cpu` lo escribe `medir_cpu.py` (con las medianas y un solo hilo); `gpu` está copiado de
  `nativo/medir.html` (`window.medida`) y `nativo/perfil.html?pantalla=gpu` (`window.perfil`), con `reps=10`.
