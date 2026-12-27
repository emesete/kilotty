# EXPERIMENTO: el muro dibuja un fractal entre todas las máquinas

**No forma parte de `nativo/`** y no cambia nada de allí. Hecho el 2026-12-26 en el PC con Windows (RTX 3070, Ryzen 9 5950X).

**La idea:** cada máquina sabe su fila y su columna en el muro (`$FILA`, `$COLUMNA`, `$FILAS`, `$COLUMNAS`; aquí las pone la página)
y, con la misma orden en todas, calcula en `awk` su trozo de un Mandelbrot. De lejos se ve el fractal; de cerca, los terminales.

## Resultado (24 vueltas como mucho por punto, 1840 puntos por máquina)

| Máquinas | GPU, hasta verse en pantalla | Envíos (tandas de 256) | PC (WSL, gawk, `xargs -P 32`) |
|---|---|---|---|
| 4 | 168 ms | 1 | sin medir |
| 16 | 229 ms | 1 | 26 ms |
| 64 | 247 ms | 1 | 53 ms |
| 256 | 531 ms | 1 | 190 ms |
| 1024 | 2202 ms | 4 | 721 ms |
| 2048 | 4254 ms | 8 | 1456 ms |

- **Salida idéntica a la de gawk,** byte a byte, en todas las máquinas de 4, 64, 256, 1024 y 2048.
- **Gana el PC en todos los tamaños medidos,** ×3 con 1024 y 2048. Desde 256 la GPU está llena y crece igual que el PC (~2 ms por máquina;
  el PC, ~0,7): con más máquinas no se daría la vuelta. Lo más probable es que sea por hacer las cuentas en el intérprete de awk, con números de
  64 bits; no se ha medido núcleo a núcleo.
- **Por tandas,** para no acercarse a los 2 s en que Windows corta la GPU: la peor, 0,52 s. Con tandas de 512, 4,1 s y la peor, 1,0 s: no compensa.
  Las máquinas de cada tanda están repartidas por todo el muro: la imagen aparece en 8 pasadas.
- La primera orden de la página tarda más: con los núcleos de awk sin compilar, 15 s.

## Por qué la primera versión tardaba 1441 ms con 4 máquinas

1. **Un hilo por máquina.** `awk.js` (`asignadaAntes`) solo ve que una variable es de cada línea si se asigna en el nivel de arriba
   de la regla. `a`, `b`, `k`, `t` y `x` se asignaban dentro del `for`: las tomaba por variables que pasan de una línea a otra, y va
   por `awk_seq`. Con `x = 0; a = 0; …` al principio: 748 ms.
2. **Un hilo por cada 256 bytes de entrada.** `seq 23` son 61 bytes: las 23 líneas, en un hilo. Con líneas de 255 letras
   (`orden-hilos.sh`): 168 ms.

Las dos se rodean aquí en la orden. Arreglarlas en el motor ayudaría con pocas máquinas; con la GPU llena manda la cuenta total (sin medir).

**Cuidado:** Windows quita la GPU al envío que pasa de unos 2 s. No subir las vueltas ni usar `orden.sh` con muchas máquinas sin medir antes.

## Ficheros

- `index.html?n=16&iter=24&reps=3[&hilos][&tanda=256]`: la página (`hilos`: con `orden-hilos.sh`). `window.R`, y `await capturar()` para comparar.
- `comprobar.sh N COLUMNAS VUELTAS [orden]`: lo mismo con gawk. `pc.sh`: cuánto tarda el PC.
