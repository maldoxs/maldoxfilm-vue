import { describe, test, expect } from 'vitest';
import {
  scoreStream,
  esGrabacionDeSala,
  tieneUrlRota,
  rankStreams,
  latinoListedFirst,
  pickOtroCandidatoAbrible,
  isOriginalLanguageCopy,
  selectBestStream,
  hasBadAudio,
  hasAAC,
  hasH264,
  hasSpa,
  hasBadLang,
  isX265,
  pickFallbackUrl,
  matchInDownloads,
  resolveActiveStream,
  buildSelectedStream,
  isJunkStream,
  isJunkMatch,
  MIN_VALID_FILE_BYTES,
  audioLangRank,
  extractTitleYear,
  findCachedByTitleYear,
  marcaEpisodio,
  hasHardcodedSubs,
  isCinemaLeakSource,
  hasNonLatinTitle,
  playbackClass,
  getGb,
  playsWithoutConversion,
  declaresLowRes,
  dobladoAIdiomaAjeno,
  candidatosRespaldo,
  soloDeEstaPelicula,
} from '../src/services/streamSelector';
import type { TorrentioStream, RDDownload } from '../src/types';

// Helper para crear streams de prueba con forma realista de Torrentio
const stream = (over: Partial<TorrentioStream>): TorrentioStream => ({
  name: 'RD',
  title: '',
  url: 'https://example.com/resolve/realdebrid/abc/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/file.mkv',
  ...over,
});

describe('"El Padrino" — debe elegir H264+AAC sobre AC3', () => {
  // Caso real documentado: hay un release con mejor calidad (AC3 5.1, más GB)
  // pero con audio incompatible con reproducción nativa, y otro con
  // H264 + AAC que SÍ reproduce nativamente — el segundo debe ganar.
  const ac3Release = stream({
    title: 'El Padrino 1972 1080p BluRay x264 AC3 5.1 Spanish 💾 12.4 GB',
    behaviorHints: { filename: 'El.Padrino.1972.1080p.BluRay.x264.AC3.5.1-GROUP.mkv' },
  });
  const aacRelease = stream({
    title: 'El Padrino (1972) 1080p H264 AAC Spanish 💾 3.1 GB',
    behaviorHints: { filename: 'El.Padrino.1972.1080p.H264.AAC-RARBG.mkv' },
  });
  const streams = [ac3Release, aacRelease];

  test('detecta el release AC3 como audio incompatible', () => {
    expect(hasBadAudio(ac3Release)).toBe(true);
    expect(hasBadAudio(aacRelease)).toBe(false);
  });

  test('el release H264+AAC obtiene más puntaje (gana tamaño + AAC + H264)', () => {
    const ptsAac = scoreStream(aacRelease);
    const ptsAc3 = scoreStream(ac3Release);
    expect(ptsAac).toBeGreaterThan(ptsAc3);
  });

  test('selectBestStream elige el release H264+AAC ("AAC-RARBG")', () => {
    const { best } = selectBestStream(streams);
    expect(best?.behaviorHints?.filename).toContain('AAC-RARBG');
  });

  test('rankStreams pone primero el de mayor puntaje', () => {
    const { pool } = rankStreams(streams);
    expect(pool[0].s.behaviorHints?.filename).toContain('AAC-RARBG');
  });
});

describe('Audio "Surround" en MP4 (caso A3 Alien — se veía SIN audio)', () => {
  const surroundMp4 = stream({
    name: '[RD+] Torrentio',
    title: 'A3 Alien 1979 1080p Surround 💾 2.6 GB',
    behaviorHints: { filename: 'A3 Alien (1979) 1080p Surround.mp4' },
  });
  const aacMp4 = stream({
    name: '[RD+] Torrentio',
    title: 'Alien 1979 1080p H264 AAC 💾 2.5 GB',
    behaviorHints: { filename: 'Alien.1979.1080p.BluRay.H264.AAC.mp4' },
  });

  test('"Surround" se detecta como audio incompatible (no es Direct Play limpio)', () => {
    expect(hasBadAudio(surroundMp4)).toBe(true);
  });

  test('si existe una versión AAC, gana sobre la "Surround" (audio que sí suena)', () => {
    expect(scoreStream(aacMp4)).toBeGreaterThan(scoreStream(surroundMp4));
    const { best } = selectBestStream([surroundMp4, aacMp4]);
    expect(best?.behaviorHints?.filename).toContain('AAC');
  });
});

describe('"Alien" — idiomas mixtos / mal etiquetados', () => {
  const spaRelease = stream({
    title: 'Alien 1979 1080p BluRay x264 AAC Spanish Latino 💾 4.2 GB',
    behaviorHints: { filename: 'Alien.1979.1080p.BluRay.x264.Latino.mkv' },
  });
  const itaOnlyRelease = stream({
    title: 'Alien 1979 1080p BluRay x264 ITA AC3 💾 6.0 GB',
    behaviorHints: { filename: 'Alien.1979.1080p.ITA.mkv' },
  });
  const dualRelease = stream({
    title: 'Alien 1979 1080p BluRay x264 ITA ENG AAC 💾 5.5 GB',
    behaviorHints: { filename: 'Alien.1979.1080p.Dual.ITA.ENG.mkv' },
  });

  test('release solo-italiano se marca como idioma malo (descartable)', () => {
    expect(hasBadLang(itaOnlyRelease)).toBe(true);
  });

  test('release dual ITA+ENG NO se descarta (acompaña ENG)', () => {
    expect(hasBadLang(dualRelease)).toBe(false);
  });

  test('scoreStream descarta el release solo-italiano (descarte fuerte)', () => {
    expect(scoreStream(itaOnlyRelease)).toBe(-10000);
  });

  test('selectBestStream prioriza el release en español sobre el dual/italiano', () => {
    const { best } = selectBestStream([itaOnlyRelease, dualRelease, spaRelease]);
    expect(hasSpa(best!)).toBe(true);
  });

  test('rankStreams filtra los streams con pts <= -500 del listado "scored"', () => {
    const { scored } = rankStreams([itaOnlyRelease, dualRelease, spaRelease]);
    expect(scored.find((x) => x.s === itaOnlyRelease)).toBeUndefined();
  });

  test('si TODOS son descartables, el pool conserva todas las copias (siempre reproducir algo)', () => {
    const onlyBad1 = stream({ title: 'Alien ITA only 💾 4 GB', behaviorHints: { filename: 'a.ita.mkv' } });
    const onlyBad2 = stream({ title: 'Alien KOR only 💾 4 GB', behaviorHints: { filename: 'a.kor.mkv' } });
    const { pool, scored } = rankStreams([onlyBad1, onlyBad2]);
    expect(scored.length).toBe(0);
    expect(pool.length).toBe(2);
  });
});

// ── Película de idioma original extranjero (2026-09-04) ──────────────────────────
// Cuando el filtro de idioma descarta TODAS las copias —cine coreano/francés/japonés
// sin ninguna versión doblada—, antes se caía a la lista CRUDA sin ordenar y se elegía
// la primera que devolvió Torrentio, ignorando cacheado, tamaño y códec. El objetivo
// del proyecto es que la reproducción sea fluida: entre copias del mismo idioma hay que
// elegir igual la que mejor se reproduce.
describe('Idioma original extranjero — el orden se mantiene aunque se descarten todas', () => {
  const remux78gb = stream({
    title: 'Parasite.2019.2160p.UHD.BluRay.REMUX.HEVC.KOREAN 💾 78 GB',
    name: 'Torrentio\n[RD download]',
    behaviorHints: { filename: 'Parasite.2019.2160p.REMUX.HEVC.KOREAN.mkv' },
  });
  const cacheada4gb = stream({
    title: 'Parasite.2019.1080p.BluRay.x264.AAC.KOREAN 💾 4 GB',
    name: 'Torrentio\n[RD+]',
    behaviorHints: { filename: 'Parasite.2019.1080p.x264.AAC.KOREAN.mp4' },
  });
  const cacheada720p = stream({
    title: 'Parasite.2019.720p.KOREAN 💾 1.5 GB',
    name: 'Torrentio\n[RD+]',
    behaviorHints: { filename: 'Parasite.2019.720p.KOREAN.mkv' },
  });

  test('elige la cacheada que reproduce directo, no la primera de la lista', () => {
    // El remux va PRIMERO en la lista (como lo devolvió Torrentio): antes ganaba por eso.
    const { scored, pool } = rankStreams([remux78gb, cacheada4gb, cacheada720p]);
    expect(scored.length).toBe(0); // todas descartadas por idioma, como corresponde
    expect(pool.length).toBe(3); // no se pierde ninguna: hay que reproducir algo
    expect(pool[0].s).toBe(cacheada4gb); // cacheada + h264/AAC + 1080p + tamaño sano
    expect(pool[pool.length - 1].s).toBe(remux78gb); // no cacheada y de 78 GB → última
  });

  test('la basura sigue excluida aunque el idioma ya no filtre', () => {
    const sample = stream({
      title: 'Parasite.2019.KOREAN.sample 💾 0.05 GB',
      name: 'Torrentio\n[RD+]',
      behaviorHints: { filename: 'Parasite.2019.KOREAN.sample.mkv' },
    });
    const { pool } = rankStreams([sample, cacheada4gb]);
    expect(pool.find((p) => p.s === sample)).toBeUndefined();
    expect(pool[0].s).toBe(cacheada4gb);
  });

  test('no cambia nada cuando SÍ hay una copia con idioma válido', () => {
    const latina = stream({
      title: 'Parasite.2019.1080p.Dual-Lat 💾 4 GB',
      name: 'Torrentio\n[RD+]',
      behaviorHints: { filename: 'Parasite.2019.1080p.Dual-Lat.mp4' },
    });
    const { scored, pool } = rankStreams([remux78gb, latina]);
    expect(scored.length).toBe(1); // el filtro de idioma sigue actuando igual que siempre
    expect(pool[0].s).toBe(latina);
  });
});

describe('"Punisher" — detecta audio AC3/DTS incompatible y busca alternativa reproducible', () => {
  test('hasBadAudio detecta AC3, DTS, TrueHD, Atmos, DD+, FLAC, PCM', () => {
    expect(hasBadAudio(stream({ title: 'x AC3 5.1' }))).toBe(true);
    expect(hasBadAudio(stream({ title: 'x DTS-HD MA' }))).toBe(true);
    expect(hasBadAudio(stream({ title: 'x TrueHD 7.1' }))).toBe(true);
    expect(hasBadAudio(stream({ title: 'x Atmos' }))).toBe(true);
    // ⚠️ "DDP5.1" (sin '+' ni dígito pegado a "dd") NO matchea `\bdd[\d\+]` ni
    // `\bddp\b` en el original (`_badAudioCheck`, índex.html línea ~4883) — es
    // un punto ciego conocido del regex original que NO se debe "arreglar" en
    // la migración (preservar 1:1). "DD+5.1" sí matchea vía `\bdd[\d\+]` (el '+').
    expect(hasBadAudio(stream({ title: 'x DD+5.1' }))).toBe(true);
    expect(hasBadAudio(stream({ title: 'x FLAC' }))).toBe(true);
    expect(hasBadAudio(stream({ title: 'x AAC 2.0' }))).toBe(false);
  });

  test('resolveActiveStream: sin match directo y audio incompatible, busca alternativa en "scored" (ronda 3)', () => {
    // El release con DTS gana el scoring (x264 1080p + tamaño en el punto dulce) aunque
    // su audio sea incompatible — por eso resolveActiveStream necesita su propia ronda
    // de alternativas para caer al AAC reproducible.
    const ac3Best = stream({
      url: 'https://example.com/a',
      title: 'The Punisher 2017 1080p BluRay x264 DTS 5.1 💾 4 GB',
      behaviorHints: { filename: 'Punisher.2017.1080p.x264.DTS.mkv' },
    });
    // El release AAC pesa menos en puntaje (720p + REMUX gigante penalizado) pero SÍ es
    // reproducible nativamente y tiene match en `downloads` de RD.
    const aacAlt = stream({
      url: 'https://example.com/b',
      title: 'The Punisher 2017 720p WEB-DL AAC 💾 25 GB',
      behaviorHints: { filename: 'Punisher.2017.AAC.mkv' },
    });
    const downloads: RDDownload[] = [
      { id: 'rd-aac-1', download: 'https://real-debrid.com/d/aac1', filename: 'Punisher.2017.AAC.mkv', filesize: 3_000_000_000 },
    ];
    const { scored, pool } = rankStreams([ac3Best, aacAlt]);
    const result = resolveActiveStream(
      ac3Best,
      ac3Best.url!,
      'Punisher.2017.DTS.mkv',
      pool,
      scored,
      downloads
    );
    // No había match para el DTS, pero sí para el AAC -> debe adoptarlo como activo
    expect(result.rdId).toBe('rd-aac-1');
    expect(result.activeFilename).toBe('Punisher.2017.AAC.mkv');
    expect(hasAAC(result.activeBest)).toBe(true);
  });

  test('matchInDownloads encuentra por URL resuelta, luego por filename, luego por filename sin extensión', () => {
    const downloads: RDDownload[] = [
      { id: '1', download: 'https://real-debrid.com/d/xyz?token=abc', filename: 'Movie.Name.2020.mkv', filesize: 100 },
    ];
    // 1. match por URL (normalizada, sin query string)
    expect(matchInDownloads('https://real-debrid.com/d/xyz', 'orig', null, downloads)?.id).toBe('1');
    // 2. match por filename exacto
    expect(matchInDownloads('nope', 'nope', 'Movie.Name.2020.mkv', downloads)?.id).toBe('1');
    // 3. match por filename sin extensión
    expect(matchInDownloads('nope', 'nope', 'Movie.Name.2020.mp4', downloads)?.id).toBe('1');
  });
});

describe('pickFallbackUrl — alternativa cuando el elegido es x265', () => {
  test('si el best es x265, busca alternativa h264 priorizando RD', () => {
    const x265Best = stream({ url: 'https://e.com/1', name: 'RD', title: 'Movie x265 HEVC' });
    const h264NoRD = stream({ url: 'https://e.com/2', name: 'OtroGrupo', title: 'Movie x264' });
    const h264RD = stream({ url: 'https://e.com/3', name: 'RD', title: 'Movie x264' });
    const fb = pickFallbackUrl(x265Best, [x265Best, h264NoRD, h264RD]);
    expect(fb).toBe('https://e.com/3'); // prioriza RD + h264
  });

  test('si el best NO es x265, no hay fallback (null)', () => {
    const h264Best = stream({ url: 'https://e.com/1', title: 'Movie x264' });
    expect(pickFallbackUrl(h264Best, [h264Best])).toBeNull();
  });

  test('isX265 detecta x265, HEVC y H.265 indistintamente', () => {
    expect(isX265(stream({ title: 'Movie x265' }))).toBe(true);
    expect(isX265(stream({ title: 'Movie HEVC' }))).toBe(true);
    expect(isX265(stream({ title: 'Movie H.265' }))).toBe(true);
    expect(isX265(stream({ title: 'Movie x264' }))).toBe(false);
  });
});

describe('detectores básicos de formato', () => {
  test('hasH264 reconoce h264, h.264 y x264', () => {
    expect(hasH264(stream({ title: 'a H264 b' }))).toBe(true);
    expect(hasH264(stream({ title: 'a H.264 b' }))).toBe(true);
    expect(hasH264(stream({ title: 'a x264 b' }))).toBe(true);
    expect(hasH264(stream({ title: 'a x265 b' }))).toBe(false);
  });

  test('hasSpa reconoce variantes en español', () => {
    expect(hasSpa(stream({ title: 'Spanish' }))).toBe(true);
    expect(hasSpa(stream({ title: 'Castellano' }))).toBe(true);
    expect(hasSpa(stream({ title: 'Latino' }))).toBe(true);
    expect(hasSpa(stream({ title: 'English' }))).toBe(false);
  });
});

describe('Archivo basura — caso "Scary Movie" (no reproducir samples/test)', () => {
  const download = (over: Partial<RDDownload>): RDDownload =>
    ({ id: 'X', filename: 'real.mkv', filesize: 2_000_000_000, download: 'https://cdn/d/X/real.mkv', ...over }) as RDDownload;

  test('isJunkStream detecta sample/trailer/"length test"', () => {
    expect(isJunkStream(stream({ behaviorHints: { filename: '6 - Pec Minor Length Test.mp4' } }))).toBe(true);
    expect(isJunkStream(stream({ title: 'Movie 1080p SAMPLE' }))).toBe(true);
    expect(isJunkStream(stream({ behaviorHints: { filename: 'movie-trailer.mp4' } }))).toBe(true);
    expect(isJunkStream(stream({ behaviorHints: { filename: 'La.Pelicula.1080p.H264.AAC.mkv' } }))).toBe(false);
  });

  test('scoreStream descarta el stream basura (descarte fuerte → fuera del ranking)', () => {
    const junk = stream({ title: 'Movie 1080p H264 AAC Spanish 💾 5 GB', behaviorHints: { filename: '6 - Pec Minor Length Test.mp4' } });
    expect(scoreStream(junk)).toBe(-10000);
    const { scored } = rankStreams([junk]);
    expect(scored).toHaveLength(0); // descartado, no entra al ranking
  });

  test('selectBestStream prefiere la película real sobre el sample', () => {
    const junk = stream({ title: 'Movie SAMPLE 💾 5 GB', behaviorHints: { filename: 'movie.sample.mp4' } });
    const real = stream({ title: 'Movie 1080p H264 AAC Spanish 💾 4 GB', behaviorHints: { filename: 'Movie.1080p.H264.AAC.mkv' } });
    const { best } = selectBestStream([junk, real]);
    expect(best?.behaviorHints?.filename).toBe('Movie.1080p.H264.AAC.mkv');
  });

  test('isJunkMatch: rechaza por tamaño ínfimo y por nombre', () => {
    expect(isJunkMatch(download({ filesize: 7_005_748 }))).toBe(true); // 7 MB
    expect(isJunkMatch(download({ filename: '6 - Pec Minor Length Test.mp4' }))).toBe(true);
    expect(isJunkMatch(download({ filesize: MIN_VALID_FILE_BYTES + 1 }))).toBe(false);
    expect(isJunkMatch(download({}))).toBe(false); // real.mkv 2GB
  });

  test('resolveActiveStream RECHAZA un match basura → rdId null (no reproduce basura)', () => {
    const best = stream({ title: 'Movie 1080p H264 AAC 💾 5 GB', url: 'https://x/resolve/realdebrid/t/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/6%20-%20Pec%20Minor%20Length%20Test.mp4', behaviorHints: { filename: '6 - Pec Minor Length Test.mp4' } });
    const downloads: RDDownload[] = [
      download({ id: 'JUNK', filename: '6 - Pec Minor Length Test.mp4', filesize: 7_005_748, download: best.url! }),
    ];
    const r = resolveActiveStream(best, best.url!, '6 - Pec Minor Length Test.mp4', [{ s: best, pts: 50 }], [{ s: best, pts: 50 }], downloads);
    expect(r.rdId).toBeNull(); // el match basura fue descartado
  });

  test('buildSelectedStream ANULA la URL si el stream final es basura (no se reproduce directo)', () => {
    const junk = stream({ url: 'https://x/sample.mp4', behaviorHints: { filename: 'movie.sample.mp4' } });
    const active = {
      match: undefined,
      activeBest: junk,
      activeUrl: junk.url!,
      activeFilename: 'movie.sample.mp4',
      rdId: null,
      rdDownloadUrl: null,
      rdFilesize: 0,
      unavailableInRd: false,
    };
    const sel = buildSelectedStream({
      best: junk,
      withUrl: [junk],
      resolvedUrl: junk.url!,
      streamFilename: 'movie.sample.mp4',
      infoHash: '',
      imdbId: null,
      active,
    });
    expect(sel.url).toBeNull(); // basura → sin URL → cae a server-side/iframe, nunca reproduce basura
  });
});

describe('Seekabilidad (Fase 1) — MP4+H264 manda sobre MKV/4K', () => {
  const mp4H264 = stream({
    name: 'RD',
    title: 'Movie 2024 1080p WEBRip 💾 2.5 GB',
    behaviorHints: { filename: 'Movie.2024.1080p.x264.AAC.mp4' },
  });
  const mkv4kHevc = stream({
    name: 'RD',
    title: 'Movie 2024 2160p 💾 16 GB',
    behaviorHints: { filename: 'Movie.2024.2160p.HEVC.x265.mkv' },
  });

  test('scoreStream: MP4 H264 (1080p) puntúa MÁS que MKV HEVC 4K — fluidez/seek sobre resolución', () => {
    expect(scoreStream(mp4H264)).toBeGreaterThan(scoreStream(mkv4kHevc));
  });

  test('selectBestStream elige el MP4 H264 aunque el MKV sea 4K', () => {
    const { best } = selectBestStream([mkv4kHevc, mp4H264]);
    expect(best?.behaviorHints?.filename).toContain('.mp4');
  });

  test('en TV el MP4 H264 también gana (HEVC/4K penalizados aún más)', () => {
    expect(scoreStream(mp4H264, true)).toBeGreaterThan(scoreStream(mkv4kHevc, true));
  });
});

describe('Disponibilidad RD — cacheado [RD+] manda sobre no cacheado [RD download]', () => {
  const cachedMkvSpa = stream({
    name: '[RD+] Torrentio',
    title: 'Movie 1080p Dual 💾 3 GB',
    behaviorHints: { filename: 'Movie.2026.1080p-Dual-Lat.mkv' },
  });
  const uncachedMp4Eng = stream({
    name: '[RD download] Torrentio',
    title: 'Movie 720p 💾 1.2 GB',
    behaviorHints: { filename: 'Movie.2026.720p.x264.AAC.mp4' },
  });

  test('una MKV CACHEADA (lista para stream) puntúa más que un MP4 NO cacheado', () => {
    expect(scoreStream(cachedMkvSpa)).toBeGreaterThan(scoreStream(uncachedMp4Eng));
  });

  test('selectBestStream elige la versión cacheada (no deja la peli "afuera")', () => {
    const { best } = selectBestStream([uncachedMp4Eng, cachedMkvSpa]);
    expect(best?.name).toContain('[RD+]');
  });
});

describe('Idioma condicional a Direct Play — "mejor de los dos mundos" (caso El Padrino YIFY)', () => {
  // Español Direct Play (MP4/H264) → te da seek + audio español + sub sincronizado.
  const spaDirect = stream({
    name: '[RD+] Torrentio',
    title: 'El Padrino 1972 720p Spanish 💾 0.9 GB',
    behaviorHints: { filename: 'The.Godfather.Part.I.1972.720p.BrRip.x264.YIFY.Spanish.mp4' },
  });
  // Inglés Direct Play (MP4/H264/AAC) de más resolución/tamaño.
  const engDirect = stream({
    name: '[RD+] Torrentio',
    title: 'The Godfather 1972 1080p English 💾 3.3 GB',
    behaviorHints: { filename: 'The.Godfather.1972.REMASTERED.1080p.BluRay.H264.AAC-RARBG.mp4' },
  });
  // Español pero AC3/MKV → transcode (pierde el seek).
  const spaTranscode = stream({
    name: '[RD+] Torrentio',
    title: 'El Padrino 1972 1080p Spanish AC3 💾 12 GB',
    behaviorHints: { filename: 'El.Padrino.1972.1080p.BluRay.x264.AC3.5.1.Spanish.mkv' },
  });

  test('castellano Direct Play NO gana a inglés Direct Play (solo latino tiene bonus)', () => {
    expect(scoreStream(engDirect)).toBeGreaterThan(scoreStream(spaDirect));
    const { best } = selectBestStream([engDirect, spaDirect]);
    expect(best?.behaviorHints?.filename).toContain('RARBG');
  });

  test('español TRANSCODE (AC3/MKV) NO debe override a un inglés Direct Play (no sacrificar el seek)', () => {
    expect(scoreStream(engDirect)).toBeGreaterThan(scoreStream(spaTranscode));
    const { best } = selectBestStream([spaTranscode, engDirect]);
    expect(best?.behaviorHints?.filename).toContain('RARBG');
  });

  test('si SOLO hay español en transcode, igual se elige (no deja la peli afuera)', () => {
    const { best } = selectBestStream([spaTranscode]);
    expect(hasSpa(best!)).toBe(true);
  });

  test('caso Jack Ryan: si NINGUNA cacheada es Direct Play, gana el LATINO transcode sobre el inglés transcode', () => {
    // Ambos MKV cacheados → ambos transcode (far-seek roto igual). El inglés declara
    // x264; el latino "Dual-Lat" no declara códec. Debe ganar el LATINO (audio nativo,
    // sin depender de subtítulos), porque el seek se pierde en los dos.
    const engMkvTranscode = stream({
      name: '[RD+] Torrentio',
      title: 'Jack Ryan Ghost War 2026 iTA-ENG 1080p 👤 588 💾 2.84 GB 🇬🇧 / 🇮🇹',
      behaviorHints: { filename: 'Tom Clancys Jack Ryan Ghost War (2026) iTA-ENG.WEBDL.1080p.x264-Dr4gon.mkv' },
    });
    const latMkvTranscode = stream({
      name: '[RD+] Torrentio',
      title: 'Jack.Ryan.de.Tom.Clancy.2026.1080p-Dual-Lat 👤 198 💾 2.46 GB 🇲🇽',
      behaviorHints: { filename: 'Jack.Ryan.de.Tom.Clancy.Guerra.fantasma.2026.1080p-Dual-Lat.mkv' },
    });
    expect(scoreStream(latMkvTranscode)).toBeGreaterThan(scoreStream(engMkvTranscode));
    const { best } = selectBestStream([engMkvTranscode, latMkvTranscode]);
    expect(hasSpa(best!)).toBe(true);
    expect(best?.behaviorHints?.filename).toContain('Dual-Lat');
  });
});

// ── Guard de idioma en "upgrade a fluido" (bug real "Parásitos" 2026-07-13) ──
// La reproducción debe ser IDÉNTICA en todos los dispositivos. El upgrade a una
// versión Direct Play NUNCA debe bajar el idioma del audio (latino → coreano).
describe('"Parásitos" — el upgrade a fluido NO puede degradar el idioma (igual para todos)', () => {
  const latinoBest = stream({
    url: 'https://example.com/lat',
    name: '[RD+] Torrentio',
    title: 'Parásitos.2019.1080P-Dual-Lat 💾 2.2 GB',
    behaviorHints: { filename: 'Parásitos.2019.1080P-Dual-Lat.mp4' },
  });
  const koreanDirect = stream({
    url: 'https://example.com/kor',
    name: '[RD+] Torrentio',
    title: 'Parasite.2019.KOREAN.1080p.BluRay.H264.AAC 💾 2.5 GB',
    behaviorHints: { filename: 'Parasite.2019.1080p.H264.AAC.mkv' },
  });
  const downloads: RDDownload[] = [
    { id: 'rd-lat', download: 'https://real-debrid.com/d/lat', filename: 'Parásitos.2019.1080P-Dual-Lat.mp4', filesize: 2_314_269_376 },
    { id: 'rd-kor', download: 'https://real-debrid.com/d/kor', filename: 'Parasite.2019.1080p.H264.AAC.mkv', filesize: 2_500_000_000 },
  ];

  test('el latino (no-Direct-Play) NO se cambia por la versión coreana Direct Play aunque esté cacheada', () => {
    const { scored, pool } = rankStreams([latinoBest, koreanDirect]);
    // El latino gana el scoring (+200 latino) → es el best.
    expect(pool[0].s).toBe(latinoBest);
    const result = resolveActiveStream(
      latinoBest,
      latinoBest.url!,
      'Parásitos.2019.1080P-Dual-Lat.mp4',
      pool,
      scored,
      downloads
    );
    // Debe QUEDARSE con el latino (rd-lat), NO hacer upgrade al coreano (rd-kor).
    expect(result.rdId).toBe('rd-lat');
    expect(result.activeFilename).toContain('Dual-Lat');
  });

  test('audioLangRank: latino=2 > castellano=1 > original=0', () => {
    expect(audioLangRank(latinoBest)).toBe(2);
    expect(audioLangRank(koreanDirect)).toBe(0);
    expect(audioLangRank(stream({ title: 'Movie Castellano España 💾 2 GB' }))).toBe(1);
  });
});

// ── Rescate por título+año (caso real "El Padrino") ──────────────────────────
// El archivo cacheado en la cuenta puede venir de un torrent AGREGADO
// MANUALMENTE (vía "Torrents to Direct Download" de RD) — hash/nombre que
// Torrentio NUNCA ofrece como stream candidato. Único recurso: revisar TODOS
// los downloads por título+año (no por infoHash).
describe('extractTitleYear / findCachedByTitleYear — rescate cuando el cacheado no viene de Torrentio', () => {
  const godfatherCandidates = [
    stream({
      url: 'https://example.com/godfather-dual-lat',
      title: 'The Godfather (1972) 1080p Dual Audio Español Latino Ing',
      behaviorHints: { filename: null as unknown as string },
    }),
  ];

  test('extractTitleYear parsea "Título (Año) ..." como trae Torrentio', () => {
    expect(extractTitleYear(godfatherCandidates[0])).toEqual({ title: 'The Godfather', year: '1972' });
    expect(extractTitleYear(stream({ title: 'Sin formato de año' }))).toBeNull();
  });

  test('caso real: encuentra el download "The Godfather (1972) 1080p.mkv" agregado manualmente (no matchea por hash)', () => {
    const downloads: RDDownload[] = [
      {
        id: 'MINLTIQGPTFGK76A',
        download: 'https://real-debrid.com/d/MINLTIQGPTFGK76A',
        filename: 'The Godfather (1972) 1080p.mkv',
        filesize: 3_000_000_000,
      },
    ];
    const found = findCachedByTitleYear(godfatherCandidates, downloads);
    expect(found?.id).toBe('MINLTIQGPTFGK76A');
  });

  test('NO confunde con una secuela del mismo franchise ("El Padrino 3" sin año 1972)', () => {
    const downloads: RDDownload[] = [
      { id: 'wrong-1', download: 'x', filename: 'El Padrino 3 - 720p.mkv', filesize: 2_000_000_000 },
    ];
    expect(findCachedByTitleYear(godfatherCandidates, downloads)).toBeUndefined();
  });

  test('si el título buscado SÍ es una secuela, no descarta downloads con marcador de secuela', () => {
    const partIII = [stream({ title: 'The Godfather Part III (1990) 1080p' })];
    const downloads: RDDownload[] = [
      { id: 'part3', download: 'x', filename: 'The.Godfather.Part.III.1990.1080p.mkv', filesize: 2_000_000_000 },
    ];
    expect(findCachedByTitleYear(partIII, downloads)?.id).toBe('part3');
  });

  test('caso real Crystal Lake: buscando el E05 no rescata el E04 que ya estaba en la cuenta', () => {
    const e05 = [
      stream({
        title: 'Crystal Lake (2026) S01E05 1080p Dual-Lat',
        behaviorHints: { filename: 'Crystal.Lake.S01E05.2026.1080P-Dual-Lat.mkv' },
      }),
    ];
    const soloE04: RDDownload[] = [
      { id: '3JR6OYLIENJC2', download: 'x', filename: 'Crystal.Lake.S01E04.2026.1080P-Dual-Lat.mkv', filesize: 2_200_000_000 },
    ];
    expect(findCachedByTitleYear(e05, soloE04)).toBeUndefined();
    const conE05: RDDownload[] = [
      ...soloE04,
      { id: 'KTS6QT2J4JURC', download: 'x', filename: 'Crystal.Lake.S01E05.2026.1080P-Dual-Lat.mkv', filesize: 2_256_236_826 },
    ];
    expect(findCachedByTitleYear(e05, conE05)?.id).toBe('KTS6QT2J4JURC');
  });

  test('marcaEpisodio reconoce S01E05, s1.e5 y 1x05, y no confunde E05 con E050', () => {
    expect(marcaEpisodio('Crystal.Lake.S01E05.2026.mkv')).toBe('1x5');
    expect(marcaEpisodio('show s1.e5 720p')).toBe('1x5');
    expect(marcaEpisodio('Show 1x05 HDTV')).toBe('1x5');
    expect(marcaEpisodio('Show.S01E050.mkv')).toBe('1x50');
    expect(marcaEpisodio('The Godfather (1972) 1080p.mkv')).toBeNull();
  });

  test('no matchea basura ni un año distinto', () => {
    const downloads: RDDownload[] = [
      { id: 'junk', download: 'x', filename: 'The Godfather 1972 - Sample.mkv', filesize: 10_000_000 },
      { id: 'wrong-year', download: 'x', filename: 'The Godfather 1990 remake.mkv', filesize: 2_000_000_000 },
    ];
    expect(findCachedByTitleYear(godfatherCandidates, downloads)).toBeUndefined();
  });

  test('resolveActiveStream integra el rescate: sin match por hash, encuentra por título+año', () => {
    const downloads: RDDownload[] = [
      {
        id: 'MINLTIQGPTFGK76A',
        download: 'https://real-debrid.com/d/MINLTIQGPTFGK76A',
        filename: 'The Godfather (1972) 1080p.mkv',
        filesize: 3_000_000_000,
      },
    ];
    const { scored, pool } = rankStreams(godfatherCandidates);
    const result = resolveActiveStream(
      godfatherCandidates[0],
      godfatherCandidates[0].url!,
      'The Godfather (1972) 1080p Dual Audio Español Latino Ing',
      pool,
      scored,
      downloads
    );
    expect(result.rdId).toBe('MINLTIQGPTFGK76A');
    expect(result.unavailableInRd).toBe(false);
  });
});

// ── unavailableInRd — salto INMEDIATO a iframe (caso real "La Odisea 2026") ──
// Si NINGÚN candidato del pool está cacheado ([RD+]), la Fase 2 no tiene chance
// real (requeriría descarga desde cero) → se salta directo, sin esperar minutos.
describe('unavailableInRd — sin candidatos [RD+] en el pool, saltar directo (sin Fase 2)', () => {
  test('1 solo candidato [RD download], sin match, sin rescate por título+año → unavailableInRd=true', () => {
    const onlyDownload = stream({
      url: 'https://example.com/odisea',
      name: '[RD download] Torrentio',
      title: 'La Odisea (2026) HdTScr Lat 💾 1.65 GB',
      behaviorHints: { filename: null as unknown as string },
    });
    const { scored, pool } = rankStreams([onlyDownload]);
    const result = resolveActiveStream(
      onlyDownload,
      onlyDownload.url!,
      'La Odisea (2026) HdTScr Lat',
      pool,
      scored,
      [] // downloads vacío: nada cacheado en la cuenta tampoco
    );
    expect(result.rdId).toBeNull();
    expect(result.unavailableInRd).toBe(true);
  });

  test('si HAY al menos un [RD+] en el pool (aunque el top no matchee), NO se salta — Fase 2 sigue teniendo chance', () => {
    const topDownload = stream({
      url: 'https://example.com/top',
      name: '[RD download] Torrentio',
      title: 'Weapons 2026 4K HDR AAC 💾 30 GB',
      behaviorHints: { filename: 'Weapons.2026.4K.mkv' },
    });
    const altCached = stream({
      url: 'https://example.com/alt',
      name: '[RD+] Torrentio',
      title: 'Weapons 2026 720p AAC 💾 2 GB',
      behaviorHints: { filename: 'Weapons.2026.720p.mkv' },
    });
    // El download SIN match; el cacheado tampoco matchea en downloads (cuenta
    // vacía) — pero como HAY un [RD+] en el pool, la Fase 2 vale la pena.
    const { scored, pool } = rankStreams([topDownload, altCached]);
    const result = resolveActiveStream(topDownload, topDownload.url!, 'Weapons.2026.4K.mkv', pool, scored, []);
    expect(result.rdId).toBeNull();
    expect(result.unavailableInRd).toBe(false);
  });

  test('el caso original (badAudio sin alternativa) sigue disparando unavailableInRd, con o sin [RD+] en el pool', () => {
    const ac3NoMatch = stream({
      url: 'https://example.com/ac3',
      name: '[RD+] Torrentio', // SÍ está cacheado en algún lado (no dispara la señal nueva)...
      title: 'Some Movie 2020 1080p AC3 5.1 💾 5 GB',
      behaviorHints: { filename: 'Some.Movie.2020.AC3.mkv' },
    });
    const { scored, pool } = rankStreams([ac3NoMatch]);
    // ...pero sigue sin match en /downloads Y el audio es incompatible → el
    // comportamiento ORIGINAL (badAudio) sigue disparando unavailableInRd.
    const result = resolveActiveStream(ac3NoMatch, ac3NoMatch.url!, 'Some.Movie.2020.AC3.mkv', pool, scored, []);
    expect(result.rdId).toBeNull();
    expect(result.unavailableInRd).toBe(true);
  });
});

// ── Subtítulos QUEMADOS (HC) — caso real "La muerte de Robin Hood" (2026-07-14) ──
// El usuario vio DOS subtítulos superpuestos: uno lituano quemado en la imagen (tag
// `HC` = hardcoded) + el nuestro en español. Datos EXACTOS del log de esa sesión.
describe('streamSelector — penalización de subtítulos quemados (HC)', () => {
  const HC_CACHED = {
    name: '[RD+] Torrentio\n1080p',
    title: 'The.Death.Of.Robin.hood.2026.1080p.HC.DCPRip.AAC5.1-NeoNoir\n👤 168 💾 1.78 GB ⚙️ ThePirateBay',
    url: 'https://torrentio.strem.fun/resolve/realdebrid/T/5651e9066f938d24a9de70c3b854f0bcc128cdd7/null/0/hc.mkv',
    behaviorHints: { filename: 'The.Death.Of.Robin.hood.2026.1080p.HC.DCPRip.AAC5.1-NeoNoir.mkv' },
  };
  const CLEAN_CACHED = {
    name: '[RD+] Torrentio\n1080p',
    title: 'The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP\n👤 581 💾 8.47 GB ⚙️ ThePirateBay',
    url: 'https://torrentio.strem.fun/resolve/realdebrid/T/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/null/0/clean.mkv',
    behaviorHints: { filename: 'The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP.mkv' },
  };
  const CLEAN_UNCACHED = {
    name: '[RD download] Torrentio\n1080p',
    title: 'The.Death.Of.Robin.Hood.2026.1080p.WEB-DL.DDP5.1.H264.MP4-BTM\n👤 254 💾 9.4 GB ⚙️ ThePirateBay',
    url: 'https://torrentio.strem.fun/resolve/realdebrid/T/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/null/0/webdl.mp4',
    behaviorHints: { filename: 'The.Death.Of.Robin.Hood.2026.1080p.WEB-DL[Ben The Men].mp4' },
  };

  test('detecta el tag HC (y variantes) sin marcar copias limpias', () => {
    expect(hasHardcodedSubs(HC_CACHED)).toBe(true);
    expect(hasHardcodedSubs(CLEAN_CACHED)).toBe(false);
    expect(hasHardcodedSubs(CLEAN_UNCACHED)).toBe(false);
    expect(hasHardcodedSubs({ title: 'Movie 1080p HARDCODED subs' })).toBe(true);
    expect(hasHardcodedSubs({ title: 'Movie 1080p KORSUB WEBRip' })).toBe(true);
  });

  test('la copia LIMPIA cacheada ahora le gana a la HC cacheada (el bug del usuario)', () => {
    // Antes del fix: HC=490 > limpia=395 → se elegía la de subs quemados.
    expect(scoreStream(HC_CACHED)).toBeLessThan(scoreStream(CLEAN_CACHED));
    const { best } = selectBestStream([HC_CACHED, CLEAN_CACHED]);
    expect(best?.behaviorHints?.filename).toBe('The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP.mkv');
  });

  test('la penalización NO rompe la regla innegociable "cacheado gana a no-cacheado"', () => {
    // Aun penalizada, la HC cacheada (/t/ fluido) debe ganarle a una limpia NO cacheada
    // (server-side lento) — la fluidez sigue mandando sobre la estética del subtítulo.
    expect(scoreStream(HC_CACHED)).toBeGreaterThan(scoreStream(CLEAN_UNCACHED));
    const { best } = selectBestStream([HC_CACHED, CLEAN_UNCACHED]);
    expect(best?.behaviorHints?.filename).toContain('NeoNoir');
  });

  test('si la HC es la ÚNICA opción, se sigue eligiendo (no es descarte)', () => {
    const { best } = selectBestStream([HC_CACHED]);
    expect(best).toBeTruthy();
    expect(scoreStream(HC_CACHED)).toBeGreaterThan(-5000);
  });
});

// ── 2ª pasada del mismo bug: subtítulo POLACO quemado (tag PLSUBBED, no HC) ──
// Tras penalizar `HC`, el scoring eligió el .avi polaco (479 pts) y el usuario vio
// "Rozczarowanie" quemado en pantalla. Datos EXACTOS del segundo log.
describe('streamSelector — subtítulos extranjeros quemados con otras etiquetas', () => {
  const PLSUBBED_CACHED = {
    name: '[RD+] Torrentio\n1080p',
    title: 'The.Death.of.Robin.Hood.2026.PLSUBBED.AI.1080p.DCRip.XviD.AC3-MAXX.avi\n👤 42 💾 3.53 GB ⚙️ BestTorrents\n🇵🇱',
    url: 'https://torrentio.strem.fun/resolve/realdebrid/T/7c46afe48f5681fcc4a4e088561356d17edd6039/null/0/pl.avi',
    behaviorHints: { filename: 'The.Death.of.Robin.Hood.2026.PLSUBBED.AI.1080p.DCRip.XviD.AC3-MAXX.avi' },
  };
  const CLEAN_CACHED = {
    name: '[RD+] Torrentio\n1080p',
    title: 'The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP\n👤 581 💾 8.47 GB ⚙️ ThePirateBay',
    url: 'https://torrentio.strem.fun/resolve/realdebrid/T/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/null/0/clean.mkv',
    behaviorHints: { filename: 'The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP.mkv' },
  };

  test('detecta PLSUBBED/DKsubs/SWESUB/PLSUB como subtítulo extranjero quemado', () => {
    expect(hasHardcodedSubs(PLSUBBED_CACHED)).toBe(true);
    expect(hasHardcodedSubs({ title: 'Movie 2026 Retail DKsubs 1080p WEB-DL' })).toBe(true);
    expect(hasHardcodedSubs({ title: 'Movie.2026.SWESUB.1080p.WEBRip' })).toBe(true);
    expect(hasHardcodedSubs({ title: 'Movie.2026.PLSUB.AI.1080p.WEB-DL.H264' })).toBe(true);
  });

  test('NO penaliza subtítulos en inglés/español (esos SÍ sirven al usuario)', () => {
    expect(hasHardcodedSubs({ title: 'Movie.2026.ENGSUBS.1080p.WEB-DL' })).toBe(false);
    expect(hasHardcodedSubs({ title: 'Movie.2026.SPASUB.1080p.WEB-DL' })).toBe(false);
    expect(hasHardcodedSubs(CLEAN_CACHED)).toBe(false);
  });

  test('la copia LIMPIA le gana a la PLSUBBED (bug del segundo log)', () => {
    // Antes: PLSUBBED=479 > limpia=395 → se elegía el .avi con subs polacos quemados.
    expect(scoreStream(PLSUBBED_CACHED)).toBeLessThan(scoreStream(CLEAN_CACHED));
    const { best } = selectBestStream([PLSUBBED_CACHED, CLEAN_CACHED]);
    expect(best?.behaviorHints?.filename).toBe('The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP.mkv');
  });
});

// ── 3ª pasada: el RESCATE también re-elegía la copia con subs quemados ──
// Log del usuario: "[RD] Versión cacheada encontrada pos 2 | score: 340 | ...HC.DCPRip..."
// La penalización de scoreStream SÍ se aplicó (340 vs 490 original), pero el rescate
// filtra por "está en mis downloads", no por puntaje — y en esa cuenta las únicas
// copias descargadas de esa película eran las DOS con subs quemados.
describe('streamSelector — el rescate prefiere copias sin subtítulos quemados', () => {
  const hcStream = stream({
    name: '[RD+] Torrentio\n1080p',
    url: 'https://example.com/hc',
    title: 'The.Death.Of.Robin.hood.2026.1080p.HC.DCPRip.AAC5.1-NeoNoir 💾 1.78 GB',
    behaviorHints: { filename: 'The.Death.Of.Robin.hood.2026.1080p.HC.DCPRip.AAC5.1-NeoNoir.mkv' },
  });
  const cleanStream = stream({
    name: '[RD+] Torrentio\n1080p',
    url: 'https://example.com/clean',
    title: 'The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP 💾 8.47 GB',
    behaviorHints: { filename: 'The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP.mkv' },
  });
  // El top del ranking no tiene match en downloads (dispara el rescate).
  const topSinMatch = stream({
    name: '[RD+] Torrentio\n1080p',
    url: 'https://example.com/top',
    title: 'The Death Of Robin Hood 2026 1080p WEBRip AAC 💾 2.8 GB',
    behaviorHints: { filename: 'The.Death.Of.Robin.Hood.2026.1080p.WEBRip.AAC.mkv' },
  });
  // La cuenta SOLO tiene descargada la copia con subs quemados.
  const soloHcEnDownloads: RDDownload[] = [
    {
      id: 'RD_HC',
      download: 'https://real-debrid.com/d/HC',
      filename: 'The.Death.Of.Robin.hood.2026.1080p.HC.DCPRip.AAC5.1-NeoNoir.mkv',
      filesize: 1_906_036_828,
    },
  ];

  test('con una copia LIMPIA [RD+] disponible, el rescate NO adopta la quemada', () => {
    const { scored, pool } = rankStreams([topSinMatch, cleanStream, hcStream]);
    const r = resolveActiveStream(
      topSinMatch,
      topSinMatch.url!,
      'The.Death.Of.Robin.Hood.2026.1080p.WEBRip.AAC.mkv',
      pool,
      scored,
      soloHcEnDownloads
    );
    // rdId queda null a propósito → usePlayer derivará el id del link crudo y correrá
    // /t/ con la copia limpia, en vez de reproducir la de subtítulos quemados.
    expect(r.rdId).toBeNull();
    expect(r.activeFilename).not.toContain('NeoNoir');
  });

  test('si NO hay ninguna copia limpia, la quemada se acepta igual (mejor eso que nada)', () => {
    const { scored, pool } = rankStreams([topSinMatch, hcStream]);
    // topSinMatch pasa a ser "quemado" también para simular que TODO el pool lo es
    const soloQuemados = [
      { ...topSinMatch, title: 'The Death Of Robin Hood 2026 1080p HC WEBRip AAC 💾 2.8 GB' },
      hcStream,
    ];
    const rk = rankStreams(soloQuemados);
    const r = resolveActiveStream(
      soloQuemados[0],
      soloQuemados[0].url!,
      'top.mkv',
      rk.pool,
      rk.scored,
      soloHcEnDownloads
    );
    expect(r.rdId).toBe('RD_HC'); // sin alternativa limpia → se reproduce igual
    void scored;
    void pool;
  });

  test('findCachedByTitleYear con skipHardcoded descarta la copia quemada del historial', () => {
    // `extractTitleYear` exige el formato "Título (AÑO)" con paréntesis.
    const conParentesis = stream({
      name: '[RD+] Torrentio',
      title: 'The Death Of Robin Hood (2026) 1080p DCPRIP h264-LiNEUP 💾 8.47 GB',
      behaviorHints: { filename: 'The Death Of Robin Hood 2026 1080p DCPRIP h264-LiNEUP.mkv' },
    });
    const sinFlag = findCachedByTitleYear([conParentesis], soloHcEnDownloads, false);
    const conFlag = findCachedByTitleYear([conParentesis], soloHcEnDownloads, true);
    expect(sinFlag?.id).toBe('RD_HC'); // sin la bandera, comportamiento previo intacto
    expect(conFlag).toBeUndefined(); // con la bandera, la quemada se descarta
  });
});

// ── Detección de origen "filtración de cine" (DCPRip/Theater Rip/CAM) ──
describe('streamSelector — isCinemaLeakSource (origen de cine, riesgo de subs regionales)', () => {
  test('detecta DCPRip/DCPRIP/Theater Rip/HDCAM/HDTS', () => {
    expect(isCinemaLeakSource({ title: 'x 1080p DCPRip x264' })).toBe(true);
    expect(isCinemaLeakSource({ title: 'x 1080p DCPRIP h264-LiNEUP' })).toBe(true);
    expect(isCinemaLeakSource({ title: 'x 2K Theater Rip Lite FLAC' })).toBe(true);
    expect(isCinemaLeakSource({ title: 'x 1080p HDCAM x264' })).toBe(true);
    expect(isCinemaLeakSource({ title: 'x 720p HDTS AAC' })).toBe(true);
  });
  test('NO marca WEB-DL/BluRay/WEBRip limpios', () => {
    expect(isCinemaLeakSource({ title: 'x 1080p WEB-DL DD5.1 H264' })).toBe(false);
    expect(isCinemaLeakSource({ title: 'x 1080p BluRay x264 AAC' })).toBe(false);
    expect(isCinemaLeakSource({ title: 'x 1080p WEBRip x264' })).toBe(false);
  });
});

// ── hasBadLang debe detectar título en escritura NO LATINA (no solo palabras en latín) ──
// 5ta vuelta del caso "La muerte de Robin Hood": la misma copia (infoHash
// 66a2f794242dea9c5fe0178a0683c8068cf4cc45, id UT3KNP27TQQ6Y) se re-eligió 2 VECES
// SEGUIDAS pese a los 4 fixes anteriores — porque el título viene en CIRÍLICO
// ("Смерть Робин Гуда...") y hasBadLang solo buscaba la palabra "rus"/"russian" en
// letras latinas. Esta prueba usa el título EXACTO del log real.
describe('streamSelector — hasBadLang detecta escritura no-latina (bug real 5ta vuelta)', () => {
  const CYRILLIC_STREAM = stream({
    name: '[RD+] Torrentio\n1080p',
    title: 'Смерть Робин Гуда / The Death of Robin Hood (2026) WEBRip 1080p | Р\n👤 920 💾 2.77 GB ⚙️ Rutor\n🇷🇺',
    behaviorHints: { filename: 'The Death of Robin Hood (2026).mkv' },
  });

  test('hasNonLatinTitle detecta cirílico/griego/CJK/hangul/árabe/hebreo', () => {
    expect(hasNonLatinTitle(CYRILLIC_STREAM)).toBe(true);
    expect(hasNonLatinTitle(stream({ title: 'Some Movie 2020 1080p Русский' }))).toBe(true);
    expect(hasNonLatinTitle(stream({ title: '映画 2020 1080p' }))).toBe(true); // japonés/CJK
    expect(hasNonLatinTitle(stream({ title: '영화 2020 1080p' }))).toBe(true); // coreano
  });

  test('NO marca títulos normales en inglés/español (sin falsos positivos)', () => {
    expect(hasNonLatinTitle(stream({ title: 'The Death Of Robin Hood 2026 1080p WEB-DL H264' }))).toBe(false);
    expect(hasNonLatinTitle(stream({ title: 'El Padrino (1972) 1080p BluRay Español Latino' }))).toBe(false);
  });

  test('hasBadLang descarta el candidato real (título ruso en cirílico, sin ENG/SPA acompañando)', () => {
    expect(hasBadLang(CYRILLIC_STREAM)).toBe(true);
  });

  test('scoreStream lo descarta con -10000 (ya no puede ganar nunca, sin importar el cacheado +400)', () => {
    expect(scoreStream(CYRILLIC_STREAM)).toBe(-10000);
  });

  test('selectBestStream nunca lo elige si hay CUALQUIER alternativa en inglés/español', () => {
    const cleanEnglish = stream({
      name: '[RD+] Torrentio',
      title: 'The Death Of Robin Hood 2026 1080p WEB-DL H264 💾 5 GB',
      behaviorHints: { filename: 'The.Death.Of.Robin.Hood.2026.1080p.WEB-DL.H264.mkv' },
    });
    const { best } = selectBestStream([CYRILLIC_STREAM, cleanEnglish]);
    expect(best?.behaviorHints?.filename).not.toContain('(2026).mkv'); // no es el cirílico
  });
});

// ── Clases de reproducción (ADR-010, 2026-08-02) ─────────────────────────────────
// "Reproduce sin cortes" no es una preferencia más que se suma al puntaje: es una
// condición previa. Se ordena primero por clase y recién después por puntaje, porque
// mientras compitiera por puntos siempre existía una combinación de bonos capaz de dar
// vuelta la decisión — que es exactamente lo que venía pasando.
describe('streamSelector — playbackClass (clase de reproducción)', () => {
  const cacheada = (over: Partial<TorrentioStream>) =>
    stream({ name: '[RD+] Torrentio\n1080p', ...over });

  test('cacheada y sin señales de conversión → clase 2', () => {
    expect(playbackClass(cacheada({ title: 'Peli 2020 1080p BluRay H264 AAC 💾 2.5 GB' }))).toBe(2);
  });

  test('cacheada pero con audio que obliga a convertir → clase 1', () => {
    expect(playbackClass(cacheada({ title: 'Peli 2020 1080p BluRay x264 AC3 5.1 💾 4 GB' }))).toBe(1);
    expect(playbackClass(cacheada({ title: 'Peli 2020 1080p DTS-HD 💾 8 GB' }))).toBe(1);
  });

  test('cacheada pero HEVC/AV1 → clase 1 (no reproduce directo en todos lados)', () => {
    expect(playbackClass(cacheada({ title: 'Peli 2020 1080p x265 10bit 💾 2 GB' }))).toBe(1);
    expect(playbackClass(cacheada({ title: 'Peli 2020 1080p AV1 Opus 💾 2 GB' }))).toBe(1);
  });

  test('NO cacheada → clase 0, por limpia que sea', () => {
    expect(playbackClass(stream({ name: '[RD download] Torrentio\n1080p', title: 'Peli 2020 1080p H264 AAC.mp4' }))).toBe(0);
  });

  test('cacheada limpia pero de baja resolución declarada → NO se promueve a clase 2', () => {
    expect(playbackClass(cacheada({ title: 'Peli 2020 480p DVDRip H264 AAC 💾 700 MB' }))).toBe(1);
    expect(declaresLowRes(stream({ title: 'Peli 480p' }))).toBe(true);
    // Sin resolución declarada NO cuenta como baja: muchos releases buenos no la escriben.
    expect(declaresLowRes(stream({ title: 'Peli 2020 BluRay H264 AAC' }))).toBe(false);
  });

  test('casos REALES: las dos copias latinas que reproducen directo son clase 2', () => {
    // Ninguna de las dos declara códec en el nombre. La verificación contra la API de RD
    // (2026-08-02) confirmó que ambas son h264 + aac y reproducen sin conversión. Con el
    // criterio estricto de `isDirectPlayEligible` (que exige el tag H264) habrían quedado
    // en clase 1 — y Parásitos habría cedido su lugar a una copia en coreano.
    const suenos = cacheada({
      title: 'Sueños.De.Fuga.1994.1080P-Dual-Lat 💾 2.3 GB 🇲🇽',
      behaviorHints: { filename: 'Sueños.De.Fuga.1994.1080P-Dual-Lat.mkv' },
    });
    const parasitos = cacheada({
      title: 'Parásitos.2019.1080P-Dual-Lat 💾 2.2 GB 🇲🇽',
      behaviorHints: { filename: 'Parásitos.2019.1080P-Dual-Lat (1).mp4' },
    });
    expect(playsWithoutConversion(suenos)).toBe(true);
    expect(playbackClass(suenos)).toBe(2);
    expect(playbackClass(parasitos)).toBe(2);
  });

  test('la clase manda sobre el puntaje: una copia limpia le gana a una latina que hay que convertir', () => {
    // Este es el caso que la clase viene a resolver. La latina puntúa MÁS alto (+200 de
    // idioma) pero declara AC3, así que Real-Debrid tendría que convertirla al vuelo.
    const latinoAC3 = cacheada({
      title: 'Peli 2020 1080p Dual-Lat AC3 5.1 💾 4 GB 🇲🇽',
      behaviorHints: { filename: 'Peli.2020.1080p.Dual-Lat.AC3.mkv' },
      url: 'https://x/lat',
    });
    const inglesLimpia = cacheada({
      title: 'Peli 2020 1080p BluRay H264 AAC 💾 2.5 GB',
      behaviorHints: { filename: 'Peli.2020.1080p.BluRay.H264.AAC.mp4' },
      url: 'https://x/eng',
    });
    expect(scoreStream(latinoAC3)).toBeGreaterThan(scoreStream(inglesLimpia)); // puntúa más
    const { pool } = rankStreams([latinoAC3, inglesLimpia]);
    expect(pool[0].s).toBe(inglesLimpia); // y aun así gana la que se puede reproducir
  });

  test('entre dos de la MISMA clase sigue mandando el puntaje (latino primero)', () => {
    const latino = cacheada({ title: 'Peli 2020 1080p Dual-Lat H264 AAC 💾 2.5 GB 🇲🇽', url: 'https://x/l' });
    const ingles = cacheada({ title: 'Peli 2020 1080p BluRay H264 AAC 💾 2.5 GB', url: 'https://x/e' });
    expect(playbackClass(latino)).toBe(playbackClass(ingles));
    const { pool } = rankStreams([ingles, latino]);
    expect(pool[0].s).toBe(latino);
  });
});

// ── getGb: Torrentio expresa en MB lo que pesa menos de 1 GB ──────────────────────
// Bug real encontrado el 2026-08-03 con "Containment 2015": la función solo leía GB, así
// que un archivo de 678 MB caía al default de 5 GB — justo el tramo premiado con +40 por
// "tamaño ideal". Resultado medido: la copia de 720p le ganaba a la de 1080p con puntos
// regalados por una lectura equivocada.
describe('streamSelector — getGb lee MB además de GB', () => {
  const conTitulo = (title: string) => stream({ title });

  test('lee GB como siempre', () => {
    expect(getGb(conTitulo('Peli 2020 1080p 👤 15 💾 1.2 GB ⚙️ YTS'))).toBeCloseTo(1.2);
    expect(getGb(conTitulo('Peli 2020 4K 💾 86.3 GB'))).toBeCloseTo(86.3);
  });

  test('ahora también lee MB y convierte', () => {
    expect(getGb(conTitulo('Peli 2020 720p 👤 3 💾 678 MB ⚙️ YTS'))).toBeCloseTo(0.662, 2);
    expect(getGb(conTitulo('Peli 2020 720p 💾 999 MB'))).toBeCloseTo(0.976, 2);
  });

  test('sin tamaño declarado se mantiene el default histórico', () => {
    expect(getGb(conTitulo('Peli 2020 1080p sin tamaño'))).toBe(5);
  });

  test('caso REAL "Containment": la de 1080p vuelve a ganarle a la de 720p', () => {
    const p720 = stream({
      name: '[RD download] Torrentio\n720p',
      title: 'Containment 2015 720p WEBRip 👤 3 💾 678 MB ⚙️ YTS',
      behaviorHints: { filename: 'Containment.2015.720p.WEBRip.x264-[YTS.LT].mp4' },
      url: 'https://x/720',
    });
    const p1080 = stream({
      name: '[RD download] Torrentio\n1080p',
      title: 'Containment 2015 1080p WEBRip 👤 15 💾 1.2 GB ⚙️ YTS',
      behaviorHints: { filename: 'Containment.2015.1080p.WEBRip.x264-[YTS.LT].mp4' },
      url: 'https://x/1080',
    });
    expect(scoreStream(p1080)).toBeGreaterThan(scoreStream(p720));
    const { pool } = rankStreams([p720, p1080]);
    expect(pool[0].s).toBe(p1080);
  });
});

// ── Tope de tamaño de la clase A (ancho de banda, no calidad) ─────────────────────
describe('streamSelector — un archivo enorme no entra en clase A', () => {
  test('un remux de 86 GB no reproduce en tiempo real, así que no es clase A', () => {
    // RD entrega 8,1 MB/s (medido). 86 GB para 2h32 necesitan 9,5 MB/s: no alcanza.
    const remux = stream({
      name: '[RD+] Torrentio\n4k',
      title: 'Peli 2019 UHD Blu-ray disc 2160p HDR10 💾 86.3 GB',
      behaviorHints: { filename: 'Peli.2019.UHD.BluRay.2160p.mkv' },
    });
    expect(playbackClass(remux)).toBe(1);
  });

  test('el mismo archivo con tamaño razonable sí es clase A', () => {
    const normal = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Peli 2019 1080p BluRay 💾 4.2 GB',
      behaviorHints: { filename: 'Peli.2019.1080p.BluRay.mp4' },
    });
    expect(playbackClass(normal)).toBe(2);
  });
});

// ── Idioma extranjero declarado por bandera o por "doblado" en su propio idioma ────
// Bug real (2026-08-03, "Deliver Us From Evil"): la copia portuguesa no escribe "por" ni
// "portuguese" —el título mismo está traducido— así que pasaba el filtro y ganaba la
// selección, y la película se reproducía doblada al portugués. Mismo hueco que el del
// título en cirílico de julio: el idioma SÍ estaba declarado, de una forma que no se
// miraba. El usuario lo detectó porque la TV y el escritorio dieron distinto — la lista
// que devuelve Torrentio varía entre consultas, así que el defecto aparecía a veces.
describe('streamSelector — idioma extranjero por bandera o por "doblado"', () => {
  test('caso REAL: la copia portuguesa se descarta', () => {
    const pt = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Livrai-nos do Mal (2014) 1080p 5.1 Dublado - Alan_680\n👤 1 💾 2.13 GB ⚙️ Comando\n🇵🇹',
      behaviorHints: { filename: 'Livrai-nos do Mal (2014) 1080p Dublado - Alan_680.mp4' },
    });
    expect(hasBadLang(pt)).toBe(true);
    expect(scoreStream(pt)).toBe(-10000);
  });

  test('y entonces gana la inglesa, que es lo que la TV ya hacía', () => {
    const pt = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Livrai-nos do Mal (2014) 1080p 5.1 Dublado 💾 2.13 GB 🇵🇹',
      behaviorHints: { filename: 'Livrai-nos do Mal (2014) 1080p Dublado.mp4' },
      url: 'https://x/pt',
    });
    const en = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Deliver.Us.From.Evil.2014.1080p.BluRay.x265-RARBG 💾 1.85 GB',
      behaviorHints: { filename: 'Deliver.Us.From.Evil.2014.1080p.BluRay.x265-RARBG.mp4' },
      url: 'https://x/en',
    });
    const { pool } = rankStreams([pt, en]);
    expect(pool[0].s).toBe(en);
  });

  test('si acompaña ENG o SPA NO se descarta (multi-idioma sigue sirviendo)', () => {
    const multi = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Peli 2020 1080p iTA-ENG BluRay 💾 3 GB\n🇬🇧 / 🇮🇹',
      behaviorHints: { filename: 'Peli.2020.iTA-ENG.1080p.mkv' },
    });
    expect(hasBadLang(multi)).toBe(false);
  });

  test('las banderas de España y de países latinos NUNCA descartan', () => {
    expect(hasBadLang(stream({ title: 'Peli 2020 1080p Dual-Lat 💾 2 GB 🇲🇽' }))).toBe(false);
    expect(hasBadLang(stream({ title: 'Peli 2020 1080p Castellano 💾 2 GB 🇪🇸' }))).toBe(false);
  });
});

// ── El latino tiene que SONAR, no solo estar (2026-10-12) ────────────────────────
// Desde que la TV reproduce AC3 sin convertir, en reproduccion directa suena la
// PRIMERA pista del archivo y no hay forma de pedir otra. Caso real "Un lugar
// tranquilo 2": la copia elegida era `...ENG.LATINO.HINDI...`, tenia latino pero
// sonaba en ingles. El orden en que el release lista los idiomas suele ser el orden
// real de las pistas, asi que entre copias latinas gana la que lo lista primero.
describe('latinoListedFirst — desempate entre copias latinas', () => {
  const conLatinoSegundo = stream({
    title: 'A.Quiet.Place.Part.II.2020.1080p.BluRay.ENG.LATINO.HINDI.DD5.1 💾 11 GB',
    name: 'Torrentio\n[RD+]',
    behaviorHints: { filename: 'A.Quiet.Place.Part.II.2020.1080p.BluRay.ENG.LATINO.HINDI.DD5.1.H264-BEN.THE.MEN.mkv' },
  });
  const conLatinoPrimero = stream({
    title: 'A.Quiet.Place.Part.II.2021.1080P-Dual-Lat 💾 1.8 GB',
    name: 'Torrentio\n[RD+]',
    behaviorHints: { filename: 'A.Quiet.Place.Part.II.2021.1080P-Dual-Lat.mp4' },
  });

  test('ENG antes que LATINO: no se premia, en directa sonaria ingles', () => {
    expect(latinoListedFirst(conLatinoSegundo)).toBe(false);
  });

  test('Dual-Lat sin ENG delante: se premia, en directa sonaria latino', () => {
    expect(latinoListedFirst(conLatinoPrimero)).toBe(true);
  });

  test('sin español en el nombre: no aplica', () => {
    expect(latinoListedFirst(stream({ title: 'A Quiet Place Part II 2020 1080p BluRay ENG 💾 2 GB' }))).toBe(false);
  });

  test('entre dos copias latinas iguales, gana la que lista el latino primero', () => {
    expect(scoreStream(conLatinoPrimero)).toBeGreaterThan(scoreStream(conLatinoSegundo) - 200);
    const soloPorOrden = scoreStream(conLatinoPrimero) - scoreStream(conLatinoSegundo);
    expect(soloPorOrden).toBeGreaterThan(0);
  });

  test('el bonus NO da vuelta lo que manda: una cacheada le sigue ganando a una no cacheada', () => {
    const latinoPrimeroNoCacheada = stream({
      title: 'A.Quiet.Place.Part.II.2021.1080P-Dual-Lat 💾 1.8 GB',
      name: 'Torrentio\n[RD download]',
      behaviorHints: { filename: 'A.Quiet.Place.Part.II.2021.1080P-Dual-Lat.mp4' },
    });
    expect(scoreStream(conLatinoSegundo)).toBeGreaterThan(scoreStream(latinoPrimeroNoCacheada));
  });
});

// ── Reintento cuando el archivo no se puede abrir (2026-10-17) ──────────────────
// Caso real "Frontier(s)", leido en el log de la TV: la copia elegida era un MKV y el
// navegador del televisor la rechazo con error a los 2 s. En el mismo pool habia un MP4
// con H264 + AC3 que esa TV reproduce directo, pero la pelicula terminaba en conversion.
describe('pickOtroCandidatoAbrible', () => {
  const mkvElegido = stream({
    title: 'Frontier(s).(2007).1080p.BrRip.5.1.x264.DTS 💾 3.2 GB',
    name: 'Torrentio\n[RD+]',
    behaviorHints: { filename: 'Frontier(s).(2007).1080p.BrRip.5.1.x264.DTS.mkv' },
  });
  const mp4Alterno = stream({
    title: 'Frontier(s).2007.1080p.BluRay.H264.AC3.DD5.1 💾 4 GB',
    name: 'Torrentio\n[RD+]',
    behaviorHints: { filename: 'Frontier(s).2007.1080p.BluRay.H264.AC3.DD5.1.mp4' },
  });

  test('si falla un MKV, ofrece el MP4 cacheado aunque tenga menos puntaje', () => {
    const pool = [
      { s: mkvElegido, pts: 467 },
      { s: mp4Alterno, pts: -99 },
    ];
    expect(pickOtroCandidatoAbrible(mkvElegido, pool)).toBe(mp4Alterno);
  });

  test('no ofrece otro del MISMO contenedor: si no pudo con un MKV, otro MKV tampoco', () => {
    const otroMkv = stream({
      title: 'Frontiers.2007.FRENCH.1080p.BluRay 💾 2 GB',
      name: 'Torrentio\n[RD+]',
      behaviorHints: { filename: 'Frontiers.2007.FRENCH.1080p.BluRay.mkv' },
    });
    expect(pickOtroCandidatoAbrible(mkvElegido, [{ s: mkvElegido, pts: 467 }, { s: otroMkv, pts: 100 }])).toBe(null);
  });

  test('no ofrece copias sin cachear: no se puede reproducir lo que RD no tiene', () => {
    const mp4SinCachear = stream({
      title: 'Frontier(s).2007.1080p.BluRay.H264.AC3 💾 4 GB',
      name: 'Torrentio\n[RD download]',
      behaviorHints: { filename: 'Frontier(s).2007.1080p.BluRay.H264.AC3.mp4' },
    });
    expect(pickOtroCandidatoAbrible(mkvElegido, [{ s: mkvElegido, pts: 467 }, { s: mp4SinCachear, pts: 50 }])).toBe(null);
  });

  test('sin alternativa, devuelve null y todo queda como antes', () => {
    expect(pickOtroCandidatoAbrible(mkvElegido, [{ s: mkvElegido, pts: 467 }])).toBe(null);
  });
});

// ── El idioma ORIGINAL no es "incompatible" (2026-10-17) ────────────────────────
// Caso real "Frontier(s)", leido en el log de la TV: pelicula francesa (TMDB informa
// `fr`) cuyas copias francesas se descartaban por "idioma incompatible", como si fueran
// un doblaje no deseado. Quedaba una sola copia cacheada, un MKV con DTS que el televisor
// no puede abrir, y la pelicula terminaba en conversion cortandose. Entre las descartadas
// habia un MP4 cacheado en frances, que es el audio que corresponde.
describe('isOriginalLanguageCopy — excepcion para el idioma original', () => {
  const copiaFrancesa = stream({
    title: 'Frontiers.2007.FRENCH.UNCUT.1080p.BluRay.x265-VXT 💾 1.68 GB 🇫🇷',
    name: 'Torrentio\n[RD+]',
    behaviorHints: { filename: 'Frontiers.2007.FRENCH.UNCUT.1080p.BluRay.x265-VXT.mp4' },
  });

  test('sin saber el idioma original, la copia francesa se descarta (como siempre)', () => {
    expect(scoreStream(copiaFrancesa)).toBe(-10000);
  });

  test('si TMDB dice que la pelicula es francesa, deja de descartarse', () => {
    expect(scoreStream(copiaFrancesa, false, false, 'fr')).toBeGreaterThan(0);
    expect(isOriginalLanguageCopy(copiaFrancesa, 'fr')).toBe(true);
  });

  test('la excepcion es SOLO del idioma original: una copia italiana sigue fuera', () => {
    const copiaItaliana = stream({
      title: 'Frontiers 2007 1080p ITA AC3 💾 2 GB 🇮🇹',
      name: 'Torrentio\n[RD+]',
      behaviorHints: { filename: 'Frontiers.2007.1080p.ITA.mkv' },
    });
    expect(isOriginalLanguageCopy(copiaItaliana, 'fr')).toBe(false);
    expect(scoreStream(copiaItaliana, false, false, 'fr')).toBe(-10000);
  });

  test('una pelicula en ingles no cambia en nada', () => {
    const inglesa = stream({
      title: 'A Quiet Place Part II 2020 1080p BluRay x264 ENG 💾 2 GB',
      name: 'Torrentio\n[RD+]',
      behaviorHints: { filename: 'A.Quiet.Place.Part.II.2020.1080p.BluRay.x264.mkv' },
    });
    expect(scoreStream(inglesa)).toBe(scoreStream(inglesa, false, false, 'en'));
  });

  test('en el ranking, la copia francesa cacheada pasa a competir', () => {
    const mkvDts = stream({
      title: 'Frontier(s).(2007).1080p.BrRip.5.1.x264.DTS 💾 3.2 GB',
      name: 'Torrentio\n[RD+]',
      behaviorHints: { filename: 'Frontier(s).(2007).1080p.BrRip.5.1.x264.DTS.mkv' },
    });
    const sinIdioma = rankStreams([mkvDts, copiaFrancesa]);
    expect(sinIdioma.scored.length).toBe(1); // la francesa queda fuera
    const conIdioma = rankStreams([mkvDts, copiaFrancesa], false, 'fr');
    expect(conIdioma.scored.length).toBe(2); // ahora compite
  });
});

describe('esGrabacionDeSala — copias filmadas en el cine', () => {
  test('reconoce las marcas clásicas y las de casas de apuestas', () => {
    // Nombres reales medidos el 21-10-2026. El de `4rabet` viene pegado a "rip",
    // sin separador, así que exigir límite de palabra lo dejaba pasar; y castigar
    // solo a `1xbet` hizo que ganara el ranking la misma grabación de otra casa.
    expect(esGrabacionDeSala('street.fighter.2026.1xbet.rip.mp4')).toBe(true);
    expect(esGrabacionDeSala('street.fighter.2026.4rabetrip.mp4')).toBe(true);
    expect(esGrabacionDeSala('Pelicula.2026.1080p.TELESYNC.x264-DKS.mkv')).toBe(true);
    expect(esGrabacionDeSala('Pelicula.2026.HDCAM.x264.mp4')).toBe(true);
    expect(esGrabacionDeSala('Street Fighter 2026.1080p.HQ Pre.Multi.AAC 2.0.x264')).toBe(true);
  });

  test('no confunde una edición de verdad con una grabación', () => {
    expect(esGrabacionDeSala('Ghostland.2018.720p.BluRay.x264-YTS.mp4')).toBe(false);
    expect(esGrabacionDeSala('Tenzing.2026.1080p.WEB-DL.DDP5.1.H264.mkv')).toBe(false);
    expect(esGrabacionDeSala('The.Dark.and.the.Wicked.2020.BDRemux.1080p.mkv')).toBe(false);
    expect(esGrabacionDeSala(null)).toBe(false);
  });
});

describe('tieneUrlRota — direcciones que no identifican un archivo', () => {
  test('descarta la URL con `undefined` donde va el número de archivo', () => {
    // Caso real (Kids, 1995): Torrentio no supo cuál de los archivos del torrent
    // es la película y armó la dirección con `undefined`. Nadie puede resolverla,
    // así que elegir esa copia garantiza que no se reproduzca nada.
    const rota = {
      url: 'https://torrentio.strem.fun/resolve/realdebrid/CLAVE/b0e754a0/null/undefined/Kids (1995) 720p',
    };
    const sana = {
      url: 'https://torrentio.strem.fun/resolve/realdebrid/CLAVE/608eba99/null/11/Ghostland.mkv',
    };
    expect(tieneUrlRota(rota)).toBe(true);
    expect(tieneUrlRota(sana)).toBe(false);
    expect(tieneUrlRota({ url: null })).toBe(false);
  });
});

describe('matchInDownloads — encontrar el archivo en la cuenta de RD', () => {
  const descargas = [
    { id: 'F7YK', filename: 'Kids (1995) 720p H264 ITA ENG AC3 5.1 .mkv', download: 'https://real-debrid.com/d/F7YK' },
  ] as never[];

  test('encuentra el archivo aunque el stream no traiga nombre', () => {
    // Caso real (Kids, 1995): el stream venía con `filename: null` y la URL de
    // Torrentio con `undefined` donde va el número de archivo, así que las
    // estrategias por URL y por nombre fallaban. El archivo estaba en la cuenta
    // y se reproducía desde la web de Real-Debrid: lo único que faltaba era
    // compararlo con el título que la propia URL trae al final.
    const url =
      'https://torrentio.strem.fun/resolve/realdebrid/CLAVE/b0e754a0/null/undefined/Kids%20(1995)%20720p%20H264%20ITA%20ENG%20AC3%205.1';
    expect(matchInDownloads(url, url, null, descargas)?.id).toBe('F7YK');
  });

  test('no inventa coincidencias con otra película', () => {
    const url =
      'https://torrentio.strem.fun/resolve/realdebrid/CLAVE/aaaa/null/undefined/Ghostland%202018%20720p';
    expect(matchInDownloads(url, url, null, descargas)).toBeUndefined();
  });
});

// ── "Frontier(s)" (2007): doblaje ruso primero, francés segundo ─────────────────
// Leído del log de la TV el 2026-11-15. Película francesa (TMDB: `fr`). Se eligió una
// copia rusa que SÍ trae el francés original adentro —por eso no se descartaba, y con
// razón— pero con el doblaje ruso como PRIMERA pista. En reproducción directa suena la
// primera, y el televisor expone una sola, así que la cascada de audio no tenía nada
// que elegir: sonaba en ruso.
describe('"Frontier(s)" — una copia doblada no le gana a una limpia', () => {
  const rusa = stream({
    name: 'Torrentio\n720p',
    title: 'Граница / Frontière(s) / Frontier(s) [2007 BDRip 720p] Dub + Original Fra\n👤 3 💾 4.65 GB ⚙️ Rutracker\n🇷🇺 / 🇫🇷',
    behaviorHints: { filename: 'granica720p.mkv' },
  });
  const francesa = stream({
    name: 'Torrentio\n1080p',
    title: 'Frontiers.2007.FRENCH.UNCUT.1080p.BluRay.H264.AAC-VXT\n👤 0 💾 2.06 GB ⚙️ RARBG | 🇫🇷',
    behaviorHints: { filename: 'Frontiers.2007.FRENCH.UNCUT.1080p.BluRay.H264.AAC-VXT.mkv' },
  });

  test('la rusa queda marcada como doblada a idioma ajeno', () => {
    expect(dobladoAIdiomaAjeno(rusa, 'fr')).toBe(true);
  });

  test('la francesa NO: el idioma original nunca es ajeno', () => {
    expect(dobladoAIdiomaAjeno(francesa, 'fr')).toBe(false);
  });

  test('la francesa le gana a la rusa en puntaje', () => {
    expect(scoreStream(francesa, false, false, 'fr')).toBeGreaterThan(scoreStream(rusa, false, false, 'fr'));
  });

  test('sin el idioma original las dos quedan descartadas, como ya era', () => {
    // Regla anterior, intacta: una copia en francés sin inglés ni español se
    // descarta salvo que sepamos que el francés ES el idioma original. El castigo
    // nuevo no cambia nada de esto.
    expect(scoreStream(francesa, false, false, null)).toBe(-10000);
    expect(scoreStream(rusa, false, false, null)).toBe(-10000);
  });

  test('la rusa deja de ser clase A: no se ve bien sin poder cambiar la pista', () => {
    const rusaCacheada = stream({
      name: '[RD+] Torrentio\n720p',
      title: 'Граница / Frontière(s) / Frontier(s) [2007 BDRip 720p] Dub + Original Fra\n👤 3 💾 4.65 GB ⚙️ Rutracker\n🇷🇺 / 🇫🇷',
      behaviorHints: { filename: 'granica720p.mkv' },
    });
    expect(playbackClass(rusaCacheada, 'fr')).toBe(1);
    // Sin el dato del idioma original tampoco es clase A: ahí ni el francés se
    // reconoce como el idioma de la película, así que cuenta como ajeno. Es
    // coherente con la regla que ya existía: sin ese dato, una copia francesa se
    // descarta directamente (ver `isOriginalLanguageCopy`, 9150411).
    expect(playbackClass(rusaCacheada)).toBe(1);
  });

  test('gana la copia FRANCESA cacheada, que es la que andaba bien el 17-10', () => {
    // Las cinco copias cacheadas reales del log del 2026-11-15.
    const dts = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Frontier(s).(2007).1080p.BrRip.x264.DTS.[TuGAZx]\n👤 3 💾 3.23 GB ⚙️ ThePirateBay',
      behaviorHints: { filename: 'Frontier(s).(2007).1080p.BrRip.5.1.x264.DTS.[TuGAZx].mkv' },
    });
    const francesaMp4 = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Frontiers.2007.FRENCH.UNCUT.1080p.BluRay.x265-VXT\n👤 6 💾 1.68 GB ⚙️ RARBG\n🇫🇷',
      behaviorHints: { filename: 'Frontiers.2007.FRENCH.UNCUT.1080p.BluRay.x265-VXT.mp4' },
    });
    const rusaCacheada = stream({
      name: '[RD+] Torrentio\n720p',
      title: 'Граница / Frontière(s) / Frontier(s) [2007 BDRip 720p] Dub + Original Fra\n👤 3 💾 4.65 GB ⚙️ Rutracker\n🇷🇺 / 🇫🇷',
      behaviorHints: { filename: 'granica720p.mkv' },
    });
    const elegida = rankStreams([dts, rusaCacheada, francesaMp4], false, 'fr').pool[0].s;
    expect(elegida).toBe(francesaMp4);
  });

  test('el bono de idioma original no le gana al latino, que sigue mandando', () => {
    const francesaOriginal = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Frontiers.2007.FRENCH.1080p.BluRay.x264.AAC 💾 3 GB\n🇫🇷',
      behaviorHints: { filename: 'Frontiers.2007.FRENCH.1080p.BluRay.x264.AAC.mp4' },
    });
    const latina = stream({
      name: '[RD+] Torrentio\n1080p',
      title: 'Frontiers 2007 1080p Dual-Lat x264 AAC 💾 3 GB',
      behaviorHints: { filename: 'Frontiers.2007.1080p.Dual-Lat.x264.AAC.mp4' },
    });
    expect(scoreStream(latina, false, false, 'fr')).toBeGreaterThan(scoreStream(francesaOriginal, false, false, 'fr'));
  });

  test('una copia con español NO se castiga aunque traiga otros idiomas', () => {
    const latina = stream({
      name: 'Torrentio\n1080p',
      title: 'Frontiers 2007 1080p Dual-Lat RUS ENG 💾 3 GB',
      behaviorHints: { filename: 'Frontiers.2007.1080p.Dual-Lat.mkv' },
    });
    expect(dobladoAIdiomaAjeno(latina, 'fr')).toBe(false);
  });
});

// ── Contenedores que el navegador no abre nunca (2026-11-15) ────────────────────
// Caso real "Cat's Eye" (1985), leido en el log de la TV: de 30 copias se eligio
// `Cats Eye.avi` (700 MB, dentro de un pack de 43 peliculas de Stephen King) con 430
// puntos y CLASE A, porque su nombre no declara codec y la clase A se decide por
// descarte. El codec real resulto `mpeg4 / mp3`, que no se puede mostrar, y la pelicula
// terminaba en el cartel "Pelicula no encontrada" teniendo en la MISMA lista una
// `REMASTERED 1080p BluRay HEVC x265` cacheada que la TV decodifica directo.
describe('"Cat\'s Eye" — un .avi no puede ganarle a una copia reproducible', () => {
  const avi = stream({
    name: 'Torrentio\n[RD+]',
    title: '43 Stephen King Movies Collection\nCats Eye.avi 💾 700 MB',
    behaviorHints: { filename: 'Cats Eye.avi' },
  });
  const hevc = stream({
    name: 'Torrentio\n[RD+]',
    title: 'Cats Eye 1985 REMASTERED 1080p BluRay HEVC x265 5.1 BONE 💾 1.61 GB',
    behaviorHints: { filename: 'Cats Eye 1985 REMASTERED 1080p BluRay HEVC x265 5.1 BONE.mkv' },
  });

  test('el .avi NO entra a la clase A, aunque su nombre no declare nada', () => {
    expect(playsWithoutConversion(avi)).toBe(false);
    expect(playbackClass(avi)).toBe(1);
  });

  test('el .avi puntua por debajo de la copia HEVC', () => {
    expect(scoreStream(avi)).toBeLessThan(scoreStream(hevc));
  });

  test('rankStreams pone primera la copia HEVC y no el .avi', () => {
    expect(rankStreams([avi, hevc]).pool[0].s).toBe(hevc);
  });

  test('sigue siendo elegible si es la UNICA copia (castigo, no descarte)', () => {
    expect(selectBestStream([avi]).best).toBe(avi);
  });

  test('pickOtroCandidatoAbrible ofrece el MKV cuando el .avi no se pudo mostrar', () => {
    expect(pickOtroCandidatoAbrible(avi, [{ s: avi, pts: 30 }, { s: hevc, pts: 385 }])).toBe(hevc);
  });

  test('un MP4 o MKV normal no queda castigado por este cambio', () => {
    const mp4 = stream({
      name: 'Torrentio\n[RD+]',
      title: 'Cats.Eye.1985.1080p.BluRay.H264.AAC 💾 2.5 GB',
      behaviorHints: { filename: 'Cats.Eye.1985.1080p.BluRay.H264.AAC.mp4' },
    });
    expect(playbackClass(mp4)).toBe(2);
    expect(scoreStream(mp4)).toBeGreaterThan(scoreStream(avi));
  });
});

// Caso real "Dreamcatcher" (2003), log de la TV del 2026-11-16: el selector eligio bien la
// MP4 en ingles, pero tardo 13 s en abrir (el limite es 10 s) y entro como respaldo
// `(English-CZ) PHDTeam .mkv`. Segun mediaInfos de RD su 1ra pista es checo (cze1=ac3,
// eng1=ac3), y en reproduccion directa suena la primera: la pelicula se oyo en checo.
// El checo no estaba entre las marcas de idioma, asi que esa copia pasaba por limpia.
describe('"Dreamcatcher" — el checo cuenta como doblaje y el respaldo no puede traerlo', () => {
  const checa = stream({
    name: '[RD+] Torrentio\n1080p',
    title:
      'Dreamcatcher (2003)(Mastered)(FHD)(x264)(1080p)(BluRay)(English-CZ) PHDTeam\n👤 4 💾 2.7 GB ⚙️ TorrentGalaxy\n🇬🇧 / 🇨🇿',
    behaviorHints: { filename: 'Dreamcatcher (2003)(FHD)(x264)(1080p)(BluRay)(English-CZ) PHDTeam .mkv' },
  });
  const mp4Ingles = stream({
    name: '[RD+] Torrentio\n1080p',
    title:
      'Dreamcatcher - Horror 2003 Eng Rus Ukr Multi Subs 1080p [H264-mp4]\n👤 1 💾 11.2 GB ⚙️ 1337x\nMulti Subs / 🇬🇧 / 🇷🇺 / 🇺🇦',
    behaviorHints: { filename: 'Dreamcatcher - Horror 2003 Eng Rus Ukr Multi Subs 1080p [H264-mp4].mp4' },
  });
  const av1 = stream({
    name: '[RD+] Torrentio\n1080p',
    title: 'Dreamcatcher 2003 1080p Bluray OPUS 5 1 AV1-WhiskeyJack\n👤 1 💾 1.87 GB ⚙️ ThePirateBay',
    behaviorHints: { filename: 'Dreamcatcher 2003 1080p Bluray OPUS 5 1 AV1-WhiskeyJack.mkv' },
  });

  test('"English-CZ" se reconoce como doblaje ajeno y sale de la clase A', () => {
    expect(dobladoAIdiomaAjeno(checa, 'en')).toBe(true);
    expect(playbackClass(checa, 'en')).toBe(1);
  });

  test('la MP4 en ingles queda primera', () => {
    expect(rankStreams([checa, mp4Ingles, av1], true, 'en').pool[0].s).toBe(mp4Ingles);
  });

  test('si la MP4 no abre, el respaldo NO es la copia checa', () => {
    const pool = [
      { s: mp4Ingles, pts: 423 },
      { s: checa, pts: 375 },
      { s: av1, pts: 365 },
    ];
    expect(pickOtroCandidatoAbrible(mp4Ingles, pool, 'en')).toBe(av1);
  });

  test('sin respaldo limpio no se ofrece ninguno (se va a conversion)', () => {
    const pool = [
      { s: mp4Ingles, pts: 423 },
      { s: checa, pts: 375 },
    ];
    expect(pickOtroCandidatoAbrible(mp4Ingles, pool, 'en')).toBe(null);
  });

  test('una pelicula checa en checo no se castiga: es el idioma original', () => {
    expect(dobladoAIdiomaAjeno(checa, 'cs')).toBe(false);
    expect(isOriginalLanguageCopy(checa, 'cs')).toBe(true);
  });
});

// Caso real "Dreamcatcher" (2026-11-16), segunda vuelta: la MP4 elegida no abre en la TV
// y el unico respaldo posible era un MKV elegido por el nombre (`xxxpav69`, que por dentro
// es solo DTS). La copia que servia, `x265-RARBG` (hevc + eng aac, 2 GB), nunca se probo:
// era MP4 como la que fallo. Ahora hay una lista; el reproductor verifica cada una con RD.
describe('candidatosRespaldo — varias copias en orden, no una sola', () => {
  const rd = (titulo: string, archivo: string | null) =>
    stream({
      name: '[RD+] Torrentio\n1080p',
      title: titulo,
      url: `https://torrentio.strem.fun/resolve/realdebrid/x/${encodeURIComponent(titulo)}/null/0/${encodeURIComponent(archivo || 'null')}`,
      behaviorHints: archivo ? { filename: archivo } : undefined,
    });
  const elegida = rd(
    'Dreamcatcher - Horror 2003 Eng Rus Ukr Multi Subs 1080p [H264-mp4]\n👤 1 💾 11.2 GB',
    'Dreamcatcher - Horror 2003 Eng Rus Ukr Multi Subs 1080p [H264-mp4].mp4'
  );
  const checa = rd('Dreamcatcher (2003)(FHD)(x264)(1080p)(BluRay)(English-CZ) PHDTeam\n💾 2.7 GB\n🇬🇧 / 🇨🇿', 'Dreamcatcher (English-CZ) PHDTeam .mkv');
  const dts = rd('Dreamcatcher.2003.1080p.BluRay.x265.10bit.5 1ch(xxxpav69)\n💾 5.73 GB', 'Dreamcatcher.xxxpav69.mkv');
  const remux = rd('Dreamcatcher.2003.1080p.BluRay.Remux.DTS-HD.5.1\n💾 31.57 GB', 'Dreamcatcher.Remux.mkv');
  const rarbg = rd('Dreamcatcher.2003.1080p.BluRay.x265-RARBG\n💾 2.08 GB', null);
  const avi = rd('43 Stephen King Movies\nDreamcatcher.avi\n💾 699.98 MB', 'Dreamcatcher.avi');
  const pool = [elegida, checa, dts, remux, rarbg, avi].map((s, i) => ({ s, pts: 500 - i * 10 }));

  test('la copia MP4 que sirve entra a la lista aunque sea del mismo contenedor', () => {
    expect(candidatosRespaldo(elegida, pool, 'en')).toContain(rarbg.url);
  });

  test('primero las de otro contenedor, despues las del mismo', () => {
    expect(candidatosRespaldo(elegida, pool, 'en')).toEqual([dts.url, rarbg.url]);
  });

  test('fuera: la elegida, la doblada a otro idioma, la de mas de 20 GB y el .avi', () => {
    const lista = candidatosRespaldo(elegida, pool, 'en');
    expect(lista).not.toContain(elegida.url);
    expect(lista).not.toContain(checa.url);
    expect(lista).not.toContain(remux.url);
    expect(lista).not.toContain(avi.url);
  });

  test('respeta el maximo', () => {
    expect(candidatosRespaldo(elegida, pool, 'en', 1)).toEqual([dts.url]);
  });
});

// Caso real "Oddity" (2024), log de la TV del 2026-11-21: se reprodujo otra pelicula,
// `Dìdi (弟弟) (2024)...dual-lat`, que Torrentio mezclo en la lista y el latino puso
// primera. Los titulos son los que TMDB devuelve para cada obra (es-MX, original,
// alternativos y traducciones), y los nombres de copias son reales de Torrentio.
describe('soloDeEstaPelicula — no reproducir otra pelicula', () => {
  const copia = (titulo: string, archivo?: string) =>
    stream({ title: `${titulo}\n👤 1 💾 2 GB`, behaviorHints: archivo ? { filename: archivo } : undefined });
  const titulosOddity = ['Médium', 'Oddity', 'Странность', 'Astralinis pasaulis', 'Oddity: Objetos Obscuros', 'Астрал. Медиум'];

  test('Oddity: Dìdi se descarta y Médium (titulo en Mexico) se queda', () => {
    const didi = copia('Dìdi (弟弟) (2024).1080p.dual-lat.cinecalidad.day.mp4', 'Dìdi (弟弟) (2024).1080p.dual-lat.cinecalidad.day.mp4');
    const medium = copia('Médium.2024.1080P-Dual-Lat', 'Médium.2024.1080P-Dual-Lat.mkv');
    const yts = copia('Oddity.2024.1080p.BluRay.x264.AAC5.1-[YTS.MX]', 'Oddity.2024.1080p.BluRay.x264.AAC5.1-[YTS.MX].mp4');
    const pack = copia('Plexbomb.Top100.movies.of.2024.pack.1080p.x264.v01-Dust', 'Oddity.2024.1080p.BluRay.x264.AAC5.1-[YTS.MX].mp4');
    const rusa = copia('Астрал. Медиум / Oddity [2024 BDRemux 1080p] Dub', 'Oddity.2024.REMUX.mkv');
    const r = soloDeEstaPelicula([didi, medium, yts, pack, rusa], titulosOddity);
    expect(r.descartadas).toEqual([didi]);
    expect(r.quedan).toEqual([medium, yts, pack, rusa]);
  });

  test("Cat's Eye: el titulo sin palabras de 4 letras se reconoce pegado", () => {
    const r = soloDeEstaPelicula(
      [
        copia('Cats Eye 1985 REMASTERED 1080p BluRay HEVC x265 5.1 BONE', 'Cats Eye 1985 REMASTERED 1080p BluRay HEVC x265 5.1 BONE.mkv'),
        copia('[H-Enc] 2026.10 Pack (DVDRip 480p HEVC AC3)', '[261030][nur] ヒトリ妻.mkv'),
      ],
      ["Cat's Eye", 'El ojo del gato']
    );
    expect(r.quedan).toHaveLength(1);
    expect(r.descartadas).toHaveLength(1);
  });

  test('variantes del titulo en el nombre de la copia no se descartan', () => {
    const titulosFuga = ['Sueño de fuga', 'The Shawshank Redemption', 'Cadena perpetua'];
    const variantes = [
      copia('Sueños.De.Fuga.1994.1080P-Dual-Lat', 'Sueños.De.Fuga.1994.1080P-Dual-Lat.mkv'),
      copia('43 Stephen King Movies', 'Shawshank Redemption.avi'),
      copia('The Shawsank Redemption.Bdrip.1080p.x264.mkv'),
      copia('Shaw Shank Redemption'),
    ];
    expect(soloDeEstaPelicula(variantes, titulosFuga).descartadas).toEqual([]);
    const apocalipsis = copia('Apocalypse.z.el.principio.del.fin.2024.1080p-dual-lat-cinecalidad.rs.mp4');
    expect(soloDeEstaPelicula([apocalipsis], ['Apocalipsis Z: el principio del fin']).descartadas).toEqual([]);
    const frontiere = copia('Frontière~UnrateD~SweSub~maz');
    expect(soloDeEstaPelicula([frontiere], ['La frontera del miedo', 'Frontière(s)', 'Frontier(s)']).descartadas).toEqual([]);
  });

  test('sin titulos de TMDB no se filtra nada', () => {
    const didi = copia('Dìdi (弟弟) (2024).1080p.dual-lat.cinecalidad.day.mp4');
    expect(soloDeEstaPelicula([didi], []).quedan).toEqual([didi]);
  });

  test('si todas son de otra pelicula, no queda ninguna', () => {
    const didi = copia('Dìdi (弟弟) (2024).1080p.dual-lat.cinecalidad.day.mp4');
    expect(soloDeEstaPelicula([didi], titulosOddity).quedan).toEqual([]);
  });
});

// Caso real "1922" (2017), log de la TV del 2026-11-21: se reprodujo
// `Dr.Mabuse.The.Gambler.1922.Part.1`, una pelicula de 1922. El titulo es un numero y
// coincidia; lo que la distingue es el año de estreno.
describe('soloDeEstaPelicula — año de estreno', () => {
  const copia = (titulo: string, archivo?: string) =>
    stream({ title: `${titulo}\n👤 1 💾 2 GB`, behaviorHints: archivo ? { filename: archivo } : undefined });

  test('1922: titulo numerico exige el año 2017', () => {
    const mabuse = copia('Dr.Mabuse.The.Gambler.1922.Part.1.720p.BRRip.x264-Classics');
    const startrek = copia('Star Trek Complete Series', '192 - 1987-10-19 - TNG S01 E05 - Haven - BS.mkv');
    const buena = copia('1922 (2017) 1080p H264 iTA EnG AC3 5.1');
    const latino = copia('1922.2017.1080P-Dual-Lat.mp4', '1922.2017.1080P-Dual-Lat.mp4');
    const r = soloDeEstaPelicula([mabuse, startrek, buena, latino], ['1922'], 2017, ['1922']);
    expect(r.quedan).toEqual([buena, latino]);
  });

  test('un titulo alternativo numerico no obliga al año (Blade Runner tiene "2020" en TMDB)', () => {
    const sinAnio = copia('Blade Runner [4K UHDremux 2160p][HDR10]', 'Blade Runner 4Kremux2160.www.atomohd.beer.mkv');
    const r = soloDeEstaPelicula([sinAnio], ['Blade Runner', '2020'], 1982, ['Blade Runner']);
    expect(r.quedan).toEqual([sinAnio]);
  });

  test('un año distinto descarta: remake y secuela', () => {
    const remake = copia('Halloween.2007.UNRATED.720p.BluRay.DTS.x264-HDxT');
    const original = copia('Halloween.1978.1080P-Dual-Lat', 'Halloween.1978.1080P-Dual-Lat.mkv');
    expect(soloDeEstaPelicula([remake, original], ['Halloween'], 1978, ['Halloween']).quedan).toEqual([original]);
  });

  test('el año admite ±1 (estrenos de fin de año)', () => {
    const c = copia('Oddity.2025.1080p.WEB');
    expect(soloDeEstaPelicula([c], ['Oddity'], 2024, ['Oddity']).quedan).toEqual([c]);
  });

  test('titulos cortos (It, Us) se reconocen como palabra exacta', () => {
    const it = copia('It.2017.1080p.dual-lat.cinecalidad.lol.mp4');
    const otra = copia('Aeon Flux (2005) (1080p BluRay X265 HEVC 10bit AAC 5.1 Tigole) [QxR]', 'Locations.mkv');
    const r = soloDeEstaPelicula([it, otra], ['It (Eso)', 'It', 'Eso'], 2017, ['It (Eso)', 'It']);
    expect(r.quedan).toEqual([it]);
  });
});
