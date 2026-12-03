#!/usr/bin/env node
/**
 * capturar.mjs — guarda un caso real para el banco de casos (tests/fixtures/casos).
 *
 * Toma la lista de copias de Torrentio, los titulos y el año de TMDB, y las pistas
 * reales (mediaInfos) de las copias que ya estan en las descargas de la cuenta de RD.
 * No agrega torrents a la cuenta: una copia que no esta en las descargas queda sin
 * pistas, y se completa a mano con una medicion documentada.
 *
 * El repositorio es publico: el token de RD de las direcciones de Torrentio se
 * reemplaza por la palabra TOKEN antes de escribir el archivo.
 *
 * Uso:
 *   node scripts/casos/capturar.mjs <id> movie <tmdbId>
 *   node scripts/casos/capturar.mjs <id> tv <tmdbId> <temporada> <capitulo>
 * Lee RD_TOKEN de .env. Escribe tests/fixtures/casos/<id>.captura.json.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const env = Object.fromEntries(
  readFileSync(resolve(raiz, '.env'), 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()])
);
const RD_TOKEN = env.RD_TOKEN;
const TMDB_KEY = (readFileSync(resolve(raiz, 'src/services/bootstrap.ts'), 'utf8').match(
  /TMDB_API_KEY = '([^']+)'/
) || [])[1];

const [id, tipo, tmdbId, temporada, capitulo] = process.argv.slice(2);
if (!id || !tipo || !tmdbId) {
  console.error('uso: capturar.mjs <id> movie|tv <tmdbId> [temporada capitulo]');
  process.exit(1);
}

const sinToken = (s) => (typeof s === 'string' ? s.split(RD_TOKEN).join('TOKEN') : s);
const json = (url, headers = {}) => fetch(url, { headers }).then((r) => r.json());

const tmdbTipo = tipo === 'tv' ? 'tv' : 'movie';
const d = await json(
  `https://api.themoviedb.org/3/${tmdbTipo}/${tmdbId}?api_key=${TMDB_KEY}&language=es-MX&append_to_response=alternative_titles,translations,external_ids`
);
const alternativos = d.alternative_titles?.titles ?? d.alternative_titles?.results ?? [];
const limpios = (xs) => [...new Set(xs.filter((t) => t && String(t).trim()))];
const principales = limpios([d.title, d.name, d.original_title, d.original_name]);
const obra = {
  titulos: limpios([
    ...principales,
    ...alternativos.map((t) => t.title),
    ...(d.translations?.translations ?? []).map((t) => t.data?.title || t.data?.name),
  ]),
  principales,
  anio: Number(String(d.release_date || d.first_air_date || '').slice(0, 4)) || null,
};
const imdb = d.external_ids?.imdb_id;
const ruta =
  tipo === 'tv' ? `/stream/series/${imdb}:${temporada}:${capitulo}.json` : `/stream/movie/${imdb}.json`;
const pool = await json(`https://torrentio.strem.fun/realdebrid=${RD_TOKEN}|qualityfilter=other,scr,cam${ruta}`);
const streams = (pool.streams || []).map((s) => ({
  name: s.name,
  title: s.title,
  url: sinToken(s.url),
  infoHash: s.infoHash,
  behaviorHints: s.behaviorHints?.filename ? { filename: s.behaviorHints.filename } : undefined,
}));

const auth = { Authorization: 'Bearer ' + RD_TOKEN };
const descargas = await json('https://api.real-debrid.com/rest/1.0/downloads?limit=500', auth);
const nombres = new Set(streams.map((s) => s.behaviorHints?.filename).filter(Boolean));
const mediaInfos = {};
for (const dl of Array.isArray(descargas) ? descargas : []) {
  if (!nombres.has(dl.filename) || mediaInfos[dl.filename]) continue;
  const mi = await json(`https://api.real-debrid.com/rest/1.0/streaming/mediaInfos/${dl.id}`, auth);
  if (mi?.details) {
    mediaInfos[dl.filename] = {
      fuente: `mediaInfos de RD, capturado el ${new Date().toISOString().slice(0, 10)}`,
      details: { video: mi.details.video, audio: mi.details.audio },
    };
  }
}

const salida = {
  id,
  tipo,
  tmdbId: Number(tmdbId),
  imdb,
  temporada: temporada ? Number(temporada) : null,
  capitulo: capitulo ? Number(capitulo) : null,
  idiomaOriginal: d.original_language || null,
  capturado: new Date().toISOString().slice(0, 10),
  obra,
  streams,
  mediaInfos,
};
const texto = JSON.stringify(salida, null, 1);
if (texto.includes(RD_TOKEN)) {
  console.error('ERROR: el token aparece en la captura; no se escribe.');
  process.exit(2);
}
mkdirSync(resolve(raiz, 'tests/fixtures/casos'), { recursive: true });
writeFileSync(resolve(raiz, `tests/fixtures/casos/${id}.captura.json`), texto);
console.log(`${id}: ${streams.length} copias, ${Object.keys(mediaInfos).length} con pistas reales, ${obra.titulos.length} titulos`);
