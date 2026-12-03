/**
 * Banco de casos reales (tests/fixtures/casos). Cada caso es una pelicula o capitulo
 * que fallo en uso, con la lista real de copias de Torrentio, los titulos de TMDB y las
 * pistas reales de RD. Ningun cambio en la seleccion se publica si este banco falla.
 *
 * Los veredictos salen de la validacion unica de la app (src/services/validacionCopia),
 * la misma que usa el reproductor para la copia elegida y los respaldos.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { soloDeEstaPelicula, selectBestStream, isCachedStream } from '../src/services/streamSelector';
import { parseMediaInfos } from '../src/services/mediaInfos';
import { validarCopia } from '../src/services/validacionCopia';
import type { TorrentioStream } from '../src/types';

const DIR = resolve(__dirname, 'fixtures/casos');
const leer = (archivo: string) => JSON.parse(readFileSync(resolve(DIR, archivo), 'utf8'));

interface Caso {
  falla: string;
  otraPelicula: string[];
  correctaTv: string | null;
  veredictos: Record<string, { tv: string; iphone: string }>;
  primeraHoy: string;
}
interface Captura {
  tipo: 'movie' | 'tv';
  idiomaOriginal: string | null;
  obra: { titulos: string[]; principales: string[]; anio: number | null };
  streams: TorrentioStream[];
  mediaInfos: Record<string, { details: unknown }>;
}

const CASOS = leer('casos.json') as Record<string, Caso>;
const MEDIDOS = leer('medidos.json') as Record<string, { details: unknown }>;

/** Equipos: la TV LG (medida) y el iPhone como lo trata hoy la app. */
const EQUIPOS = {
  tv: { ac3: true, hevc: true },
  iphone: { ac3: false, hevc: false },
};

const nombre = (s: TorrentioStream) => s.behaviorHints?.filename || (s.title || '').split('\n')[0];

function veredictoDePistas(raw: unknown, nombreCopia: string, idiomaOriginal: string | null, eq: { ac3: boolean; hevc: boolean }): string {
  return validarCopia(parseMediaInfos(raw), { idiomaOriginal, nombreCopia, equipo: eq }).veredicto;
}

/** Lo mismo que hace rdStream: filtro de obra (solo peliculas) y seleccion por nombre. */
function seleccionDeHoy(c: Captura) {
  const filtro =
    c.tipo === 'movie'
      ? soloDeEstaPelicula(c.streams, c.obra.titulos, c.obra.anio, c.obra.principales)
      : { quedan: c.streams, descartadas: [] as TorrentioStream[] };
  const { pool } = selectBestStream(filtro.quedan, false, c.idiomaOriginal) as unknown as {
    pool: { s: TorrentioStream; pts: number }[];
  };
  const cacheadas = pool.filter((p) => isCachedStream(p.s)).map((p) => nombre(p.s));
  return { descartadas: filtro.descartadas.map(nombre), cacheadas };
}

describe('banco de casos reales', () => {
  test('ningun archivo del banco contiene un token de Real-Debrid', () => {
    for (const archivo of readdirSync(DIR)) {
      const texto = readFileSync(resolve(DIR, archivo), 'utf8');
      expect(/realdebrid=(?!TOKEN)[A-Z0-9]{20,}|\/resolve\/realdebrid\/(?!TOKEN)[A-Z0-9]{20,}/.test(texto), archivo).toBe(false);
    }
  });

  for (const [id, caso] of Object.entries(CASOS).filter(([k]) => k !== '_')) {
    describe(`${id}: ${caso.falla}`, () => {
      const captura = leer(`${id}.captura.json`) as Captura;
      const hoy = seleccionDeHoy(captura);
      const pistas = (n: string) => (captura.mediaInfos[n] || MEDIDOS[n]) as { details: unknown } | undefined;

      test('las copias de otra pelicula se descartan', () => {
        for (const n of caso.otraPelicula) expect(hoy.descartadas).toContain(n);
      });

      if (caso.correctaTv) {
        test('la copia correcta para la TV queda entre las 6 mejores cacheadas', () => {
          expect(hoy.cacheadas.slice(0, 6)).toContain(caso.correctaTv);
        });
      }

      for (const [n, esperado] of Object.entries(caso.veredictos)) {
        test(`pistas reales de ${n}`, () => {
          const p = pistas(n);
          expect(p, `faltan las pistas de ${n}`).toBeTruthy();
          for (const [equipo, valor] of Object.entries(esperado)) {
            const eq = EQUIPOS[equipo as keyof typeof EQUIPOS];
            expect(veredictoDePistas({ details: p!.details }, n, captura.idiomaOriginal, eq), equipo).toBe(valor);
          }
        });
      }

      test('la seleccion de hoy pone primera la copia registrada (si cambia, revisar a proposito)', () => {
        expect(hoy.cacheadas[0]).toBe(caso.primeraHoy);
      });
    });
  }
});
