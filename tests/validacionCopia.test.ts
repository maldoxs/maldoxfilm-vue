// Regla del usuario (2026-12-03) para el español: una pista "Spanish" sin aclarar solo se
// usa si el nombre de la copia dice latino, o si la pelicula es española. Si no, suena el
// idioma original o el ingles, con subtitulos. Castellano de España, nunca. RD marca toda
// pista en español como "Spanish", asi que el nombre es lo unico que distingue el latino.
import { describe, test, expect } from 'vitest';
import { parseMediaInfos } from '../src/services/mediaInfos';
import { validarCopia, nombreDiceLatino, motivoOtraObra, motivoOtroEpisodioPorNombre } from '../src/services/validacionCopia';
import { pickBestAudio } from '../src/services/rd-t-pipeline';

const pistas = (audio: Record<string, [string, string, string]>, video = 'h264') =>
  parseMediaInfos({
    details: {
      video: { und1: { codec: video } },
      audio: Object.fromEntries(Object.entries(audio).map(([k, [lang, iso, codec]]) => [k, { lang, lang_iso: iso, codec }])),
    },
  });
const TV = { ac3: true, hevc: true };
const espanolEIngles = pistas({ spa1: ['Spanish', 'spa', 'aac'], eng1: ['English', 'eng', 'aac'] });

describe('nombreDiceLatino', () => {
  test.each([
    ['Médium.2024.1080P-Dual-Lat.mkv', true],
    ['It.2017.1080p.dual-lat.cinecalidad.lol.mp4', true],
    ['Pelicula.2020.LATINO.1080p.mkv', true],
    ['Pelicula.2020.Castellano.Latino.mkv', false],
    ['El Instituto (2025) [HDTV 1080p][Cap.104].mkv', false],
    ['Dreamcatcher 2003 Multi 1080p Blu-ray x264 DTS-HD MA 5.1-DTOne', false],
  ])('%s → %s', (nombre, esperado) => {
    expect(nombreDiceLatino(nombre)).toBe(esperado);
  });
});

describe('validarCopia — el español con la regla del latino', () => {
  test('"Spanish" sin aclarar y nombre sin latino: corresponde el ingles', () => {
    const v = validarCopia(espanolEIngles, { idiomaOriginal: 'en', nombreCopia: 'Pelicula.2020.1080p.mkv', equipo: TV });
    expect(v.indice).toBe(1);
    expect(v.esEspanol).toBe(false);
    expect(v.veredicto).toBe('pista-correcta-no-es-la-primera');
  });

  test('el mismo archivo con nombre Dual-Lat: corresponde el español', () => {
    const v = validarCopia(espanolEIngles, { idiomaOriginal: 'en', nombreCopia: 'Pelicula.2020.1080P-Dual-Lat.mkv', equipo: TV });
    expect(v.indice).toBe(0);
    expect(v.esEspanol).toBe(true);
    expect(v.veredicto).toBe('ok');
  });

  test('una pista que dice latino se usa aunque el nombre no lo diga', () => {
    const v = validarCopia(pistas({ eng1: ['English', 'eng', 'aac'], lat1: ['Latino', 'spa', 'aac'] }), {
      idiomaOriginal: 'en',
      nombreCopia: 'Pelicula.2020.1080p.mkv',
      equipo: TV,
    });
    expect(v.indice).toBe(1);
    expect(v.esEspanol).toBe(true);
  });

  test('castellano de España nunca, aunque el nombre diga latino', () => {
    const v = validarCopia(pistas({ spa1: ['Castellano', 'spa', 'aac'], eng1: ['English', 'eng', 'aac'] }), {
      idiomaOriginal: 'en',
      nombreCopia: 'Pelicula.2020.Dual-Lat.mkv',
      equipo: TV,
    });
    expect(v.indice).toBe(1);
    expect(v.esEspanol).toBe(false);
  });

  test('pelicula española: su español es el original y se usa', () => {
    const v = validarCopia(espanolEIngles, { idiomaOriginal: 'es', nombreCopia: 'Apocalipsis.Z.2024.mkv', equipo: TV });
    expect(v.indice).toBe(0);
    expect(v.esEspanol).toBe(true);
  });

  test('solo "Spanish" sin aclarar en una pelicula en ingles: no hay idioma que sirva', () => {
    const v = validarCopia(pistas({ spa1: ['Spanish', 'spa', 'aac'] }), {
      idiomaOriginal: 'en',
      nombreCopia: 'Pelicula.2020.[Esp].mkv',
      equipo: TV,
    });
    expect(v.veredicto).toBe('sin-idioma-aceptable');
  });
});

describe('pickBestAudio (conversion) — la misma regla', () => {
  const pistasT = [
    { id: 'spa1', iso: 'spa', lang: 'Spanish', codec: 'aac' },
    { id: 'eng1', iso: 'eng', lang: 'English', codec: 'aac' },
  ];
  test('"Spanish" sin aclarar y sin latino en el nombre → ingles', () => {
    expect(pickBestAudio(pistasT, 'en', false)).toBe('eng1');
  });
  test('con latino en el nombre → español', () => {
    expect(pickBestAudio(pistasT, 'en', true)).toBe('spa1');
  });
  test('castellano marcado → ingles aunque el nombre diga latino', () => {
    expect(pickBestAudio([{ id: 'spa1', iso: 'spa', lang: 'Castellano', codec: 'aac' }, pistasT[1]], 'en', true)).toBe('eng1');
  });
  test('pelicula española → su español', () => {
    expect(pickBestAudio(pistasT, 'es', false)).toBe('spa1');
  });
  test('pista que dice latino → siempre', () => {
    expect(pickBestAudio([{ id: 'lat1', iso: 'spa', lang: 'Latino', codec: 'aac' }, pistasT[1]], 'en', false)).toBe('lat1');
  });
});

describe('control de identidad: la copia que se abre es la pedida', () => {
  // Respuesta real de /streaming/mediaInfos/KTS6QT2J4JURC, Crystal Lake T1E5, 2026-12-27.
  const crystalE05 = parseMediaInfos({
    filename: 'Friday the 13th',
    type: 'show',
    season: '01',
    episode: '05',
    year: 2026,
    duration: 2968.427,
    details: { video: { und1: { codec: 'h264' } }, audio: { spa1: { lang_iso: 'spa', codec: 'aac' }, eng1: { lang_iso: 'eng', codec: 'eac3' } } },
  });

  test('parseMediaInfos lee tipo, temporada y episodio que informa RD', () => {
    expect(crystalE05.tipo).toBe('show');
    expect(crystalE05.temporada).toBe(1);
    expect(crystalE05.episodio).toBe(5);
    expect(crystalE05.durationSec).toBeCloseTo(2968.4, 0);
  });

  test('pedido T1E5 y RD dice T1E5: pasa', () => {
    expect(motivoOtraObra(crystalE05, { tipo: 'tv', temporada: 1, episodio: 5 })).toBe('');
  });

  test('caso Crystal Lake: pedido T1E5 y el archivo es el T1E4: se rechaza', () => {
    const e04 = { ...crystalE05, episodio: 4 };
    expect(motivoOtraObra(e04, { tipo: 'tv', temporada: 1, episodio: 5 })).toMatch(/1x4.*1x5/);
  });

  test('otra temporada con el mismo número de capítulo: se rechaza', () => {
    const t2e5 = { ...crystalE05, temporada: 2 };
    expect(motivoOtraObra(t2e5, { tipo: 'tv', temporada: 1, episodio: 5 })).not.toBe('');
  });

  test('RD sin temporada ni episodio: no se rechaza por falta de dato', () => {
    const sinDato = { ...crystalE05, temporada: null, episodio: null };
    expect(motivoOtraObra(sinDato, { tipo: 'tv', temporada: 1, episodio: 5 })).toBe('');
  });

  test('película: una muestra de 3 min frente a 120 min de TMDB se rechaza', () => {
    const muestra = { ...crystalE05, tipo: 'movie', temporada: null, episodio: null, durationSec: 180 };
    expect(motivoOtraObra(muestra, { tipo: 'movie', runtimeMin: 120 })).toMatch(/3 min.*120 min/);
  });

  test('película: un corte 20 min más corto que TMDB pasa (versiones distintas)', () => {
    const corte = { ...crystalE05, tipo: 'movie', temporada: null, episodio: null, durationSec: 100 * 60 };
    expect(motivoOtraObra(corte, { tipo: 'movie', runtimeMin: 120 })).toBe('');
  });

  test('película sin duración de TMDB: no se rechaza', () => {
    const muestra = { ...crystalE05, tipo: 'movie', temporada: null, episodio: null, durationSec: 180 };
    expect(motivoOtraObra(muestra, { tipo: 'movie', runtimeMin: 0 })).toBe('');
  });

  test('por nombre: S01E04 cuando se pidió T1E5 se rechaza; sin marca o igual, pasa', () => {
    const pedido = { tipo: 'tv' as const, temporada: 1, episodio: 5 };
    expect(motivoOtroEpisodioPorNombre('Crystal.Lake.S01E04.2026.1080P-Dual-Lat.mkv', pedido)).not.toBe('');
    expect(motivoOtroEpisodioPorNombre('Crystal.Lake.S01E05.2026.1080P-Dual-Lat.mkv', pedido)).toBe('');
    expect(motivoOtroEpisodioPorNombre('Crystal Lake capitulo cinco.mkv', pedido)).toBe('');
    expect(motivoOtroEpisodioPorNombre('Oddity.2024.1080p.mkv', { tipo: 'movie' })).toBe('');
  });
});
