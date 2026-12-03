# Banco de casos reales

Cada caso es una película o capítulo que falló en uso. El test
`tests/casosReales.test.ts` los recorre todos: ningún cambio en la selección de copias,
el audio o los subtítulos se publica si este banco falla.

## Archivos

- `<caso>.captura.json`: la lista real de copias de Torrentio, los títulos y el año de
  TMDB, y las pistas reales de RD de las copias que estaban en las descargas de la
  cuenta. El token de RD va reemplazado por `TOKEN`; el test lo controla.
- `medidos.json`: pistas reales medidas en sesiones anteriores, para copias que ya no
  están en las descargas. Cada entrada dice de dónde sale.
- `casos.json`: lo esperado de cada caso. Copias de otra película, la copia correcta
  para la TV, el veredicto de las pistas en cada equipo, lo pendiente y la copia que la
  selección pone primera hoy.

## Agregar un caso

1. Capturar:

   ```
   node scripts/casos/capturar.mjs <caso> movie <tmdbId>
   node scripts/casos/capturar.mjs <caso> tv <tmdbId> <temporada> <capitulo>
   ```

   Lee `RD_TOKEN` de `.env`. No agrega torrents a la cuenta.
2. Si una copia que importa no tiene pistas en la captura, agregarlas a `medidos.json`
   con su fuente (log de la TV o sesión donde se midió).
3. Escribir lo esperado en `casos.json`, calculado con las funciones de la app y no
   supuesto.
4. Comprobar que el test falla si se rompe a propósito lo que el caso protege.
