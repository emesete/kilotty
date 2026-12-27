# EXPERIMENTO: 2048 sesiones, cada una con una orden distinta

**No forma parte de `nativo/`** y no cambia nada de allí. Hecho el 2026-12-26 en el PC con Windows (RTX 3070, Ryzen 9 5950X, WSL).

**La pregunta:** todo lo medido hasta ahora era la misma orden en todas las sesiones. ¿Y si cada una hace algo distinto?

## Resultado (2048 sesiones × 20 KB, modo captura; GPU, media de 6 medidas en dos cargas de la página; PC, media de 3)

| Qué | | GPU | (de ellos, la GPU) | PC (`xargs -P 32`) | Ventaja |
|---|---|---|---|---|---|
| **Órdenes y tuberías de texto** | la misma en todas (media de 24) | 9,6 ms | 6 | 1282 ms | ×135 |
| | 24 distintas, ~85 sesiones cada una | 52 ms | 46 | 1265 ms | ×24 |
| | **2048 distintas** | 88 ms | 31 | 1272 ms | **×14** |
| **Guiones** (`if`, `for`, `$(…)`, ficheros) | el mismo en todas (media de 6) | 35 ms | 10 | 1184 ms | ×34 |
| | 6 distintos | 52 ms | 18 | 1148 ms | ×22 |
| | **2048 distintos** | 205 ms | 25 | 1146 ms | **×5,6** |
| **Todo mezclado** (24 + 6 plantillas) | **2048 distintas** | 125 ms | 48 | 1248 ms | **×10** |

- **Salidas:** 0 distintas de las del PC, en las 2048 sesiones y en los 50 casos.
- **La GPU aguanta.** Con todo distinto trabaja 25–50 ms. Lo demás es el anfitrión (JavaScript), que analiza y prepara cada línea por separado: en los
  guiones, casi nueve de cada diez milisegundos. Lo que habría que mejorar es eso, no los núcleos.
- **El PC tarda lo mismo** con órdenes iguales o distintas: arranca los mismos procesos.

## Con pocas sesiones (las mismas 24 líneas de texto, la misma en todas; la mejor de 3, media de las 24)

| Sesiones | GPU | PC | Ventaja |
|---|---|---|---|
| 1 | 1,2 ms | 5,2 ms | ×4 |
| 16 | 1,3 ms | 14,9 ms | ×11 |
| 64 | 1,4 ms | 43,9 ms | ×31 |
| 256 | 2,0 ms | 161,9 ms | ×81 |

Con una sola, casi todo lo del PC es arrancar la shell y los procesos en WSL: en una shell ya abierta, o en un Linux nativo, sería menos.
`pocas.html` y `pocas-pc.py`. Las salidas de estas medidas no se han comparado (las de las mismas líneas con 2048 sesiones, sí: iguales).

## Cómo

- `lineas.py`: 24 plantillas de texto y 6 guiones; palabras, campos y números cambian. En los casos «2048», las 2048 líneas son distintas entre sí.
  En «24» y «6», una de cada plantilla. Cada vuelta trae órdenes nuevas, que nadie ha analizado antes; la vuelta 0 calienta y no cuenta.
- `pc.py`: lo mismo en el PC, como `nativo/medir.py` → `pc.json` (tiempos y resumen SHA-256 de cada salida).
- `index.html`: en la GPU, con 1,2 GB, y comparación con `pc.json`. Resultado en `window.R`.

## Qué no demuestra

- Distintas, pero de 30 clases: no hay 2048 programas de naturaleza distinta. No van las que ya eran lentas (gzip, awk con variables entre líneas): si una
  sesión lanza una, las demás de esa ronda la esperan.
- Todas empiezan a la vez. No se ha medido que cada sesión vaya a su ritmo, que es como trabajaría un agente.
- El PC es WSL, que arranca procesos más despacio que un Linux nativo; con ese, la ventaja sería menor.
- Un solo tamaño: 2048 × 20 KB.
