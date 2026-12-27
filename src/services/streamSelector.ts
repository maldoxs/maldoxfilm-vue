/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║  REGLA DE SELECCIÓN — la única. Leerla antes de tocar cualquier peso.    ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 *
 *   0. DESCARTES        otra pelicula (titulos y año de TMDB, `soloDeEstaPelicula`) ·
 *                       basura (sample/trailer/<50 MB) · idioma incompatible
 *                       sin ES/EN y que NO es el original · grabación de cine
 *
 *   1. CLASE            manda SOBRE el puntaje (`playbackClass`)
 *      A  cacheada en RD + no necesita conversión + no es baja resolución +
 *         no supera 20 GB + el navegador abre ese contenedor + no está
 *         doblada a un idioma ajeno
 *      B  cacheada pero necesita conversión
 *      C  no cacheada
 *
 *   2. PUNTAJE          solo desempata DENTRO de la misma clase (`scoreStream`)
 *
 *   3. IDIOMA           latino +200 (+60 si va primero) · ORIGINAL +80 ·
 *                       inglés +10 · doblada a idioma ajeno -120 ·
 *                       NUNCA castellano de España. Al elegir la PISTA:
 *                       latino → (pelicula española: su español) → original →
 *                       ingles; una pista "Spanish" sin aclarar solo cuenta
 *                       como latina si el nombre de la copia lo dice.
 *
 *   4. ADR-010          el códec REAL de `mediaInfos` manda sobre el nombre; la
 *                       copia que suena la decide `validarCopia`
 *                       (services/validacionCopia.ts), no este archivo. Este
 *                       archivo solo ORDENA qué copias revisar primero.
 *
 * ── Por qué la clase A tiene exclusiones puestas a mano ──────────────────────
 *
 * Clase A significa "se ve bien SIN INTERVENCIÓN". Si la intervención que haría
 * falta es imposible, no es clase A, por bien que puntúe.
 *
 * Y hay una trampa que ya costó dos veces (2026-11-15): la clase se decide POR
 * DESCARTE —"si nada en el nombre dice que necesita conversión, se asume que no
 * la necesita"—, y eso PREMIA AL RELEASE QUE OCULTA LO QUE TRAE.
 *
 *   Cats Eye.avi      no declara códec → clase A · por dentro mpeg4, no se ve
 *   granica720p.mkv   no declara códec → clase A · doblaje ruso como 1ra pista
 *   ...FRENCH...x265  declara x265     → clase B · era la copia correcta
 *
 * Por eso cada vez que aparece algo que no se puede ver o no se puede oír y el
 * nombre no lo delata, se saca de la clase A explícitamente. Si mañana aparece
 * otro caso de esa familia, el arreglo va ahí, no en el puntaje: un castigo de
 * puntos no mueve nada cuando la clase ya decidió.
 *
 * ── Antes de cambiar un peso ─────────────────────────────────────────────────
 * Correr el banco de casos reales (tests/casosReales.test.ts) y el selector sobre
 * las copias REALES del log, y comparar el orden antes y después. El castigo de -120 al doblaje ajeno no movió absolutamente nada
 * hasta que además se lo sacó de la clase A, y eso solo se vio midiendo.
 *
 * streamSelector — la cascada de selección de streams de Real-Debrid/Torrentio.
 *
 * Extraído 1:1 desde `rdGetStream()` en assets/index.html (líneas ~4707-4919).
 * NO se ha simplificado ni cambiado ningún peso/regex/orden de la lógica
 * original — solo se separó en funciones puras y testeables.
 *
 * Casos reales que esta lógica resuelve (documentados en PLAN_MIGRACION_VUE3.md):
 *   - "El Padrino": debe elegir H264+AAC sobre AC3 aunque AC3 tenga mejor calidad
 *   - "Alien": casos con idiomas mixtos / mal etiquetados
 *   - "Punisher": detectar audio AC3/DTS/TrueHD incompatible y buscar alternativa
 */

import type {
  TorrentioStream,
  RDDownload,
  ScoredStream,
  SelectedStream,
} from '../types';

// ── Extracción de info combinada (title + name + filename) ──────────────────
export function streamInfo(s: TorrentioStream): string {
  return (
    (s.title || '') + ' ' + (s.name || '') + ' ' + (s.behaviorHints?.filename || '')
  ).toLowerCase();
}

// ── Detectores de codec / audio / origen ─────────────────────────────────────
// Detecta "AAC", "AAC5.1", "AAC2.0" (los YTS usan "AAC5.1" → `\baac\b` fallaba
// porque tras "AAC" viene un dígito, no un límite de palabra).
export const AAC_RE = /\baac(?:\d+(?:\.\d+)?)?\b/i;
export const hasAAC = (s: TorrentioStream): boolean => AAC_RE.test(streamInfo(s));
export const hasH264 = (s: TorrentioStream): boolean =>
  /\bh\.?264\b|\bx264\b/.test(streamInfo(s));
export const hasRD = (s: TorrentioStream): boolean =>
  /\brd\b|\[rd\]/.test(streamInfo(s)) || (s.name || '').toUpperCase().includes('RD');
export const isX265 = (s: TorrentioStream): boolean =>
  /\bx265\b|\bhevc\b|\bh\.?265\b/i.test(streamInfo(s));

// ── Contenedor (clave para SEEKABILIDAD en TV) ───────────────────────────────
// El `<video>` reproduce MP4 directo (seek por HTTP Range = casi instantáneo). El MKV
// no se reproduce directo en el navegador → obliga a transcode (seek lejano lento). Por
// eso en TV preferimos MP4 con fuerza (ver `scoreStream`). Detección por extensión/etiqueta.
export const isMp4 = (s: TorrentioStream): boolean => /\.mp4\b|\bmp4\b/i.test(streamInfo(s));
export const isMkv = (s: TorrentioStream): boolean => /\.mkv\b|\bmkv\b|\bmatroska\b/i.test(streamInfo(s));

// ── Contenedores que el navegador NO abre nunca (2026-11-15) ─────────────────
// Caso real "Cat's Eye" (1985), leído en el log de la TV: de 30 copias se eligió
// `Cats Eye.avi` (700 MB, dentro de un pack de 43 películas de Stephen King) con 430
// puntos y CLASE A. Al leer el códec real resultó `video: mpeg4 | audio: mp3`, que no
// se puede mostrar, y la película terminaba en el cartel "Película no encontrada"
// teniendo en la MISMA lista una `REMASTERED 1080p BluRay HEVC x265` cacheada.
//
// El defecto no era el puntaje: era que el nombre de un `.avi` de los 2000 no declara
// códec, y nuestro criterio de clase A decide POR DESCARTE ("si nada dice que necesita
// conversión, se asume que no la necesita"). Esa regla es correcta para los nombres
// modernos que no etiquetan nada, pero con estos contenedores se da vuelta: la ausencia
// de etiqueta no es señal de que esté bien, es lo normal del formato.
//
// Ninguno de estos contenedores lo abre un navegador, con el códec que traigan. Se pide
// la extensión con punto a propósito (no la palabra sola): `\bts\b` chocaría con el tag
// TELESYNC y `\brm\b` con cualquier release que lleve esas letras.
const CONTENEDOR_NO_WEB_RE =
  /\.(?:avi|divx|wmv|asf|flv|f4v|rm|rmvb|mpg|mpeg|mpe|m1v|m2v|vob|m2ts|mts|ogm|3gp|3g2)\b/i;
export const esContenedorNoWeb = (s: TorrentioStream): boolean => CONTENEDOR_NO_WEB_RE.test(streamInfo(s));

// ── Disponibilidad en RD ─────────────────────────────────────────────────────
// [RD+] = cacheado (stream inmediato). [RD download] = NO cacheado (RD lo bajaría).
export const isCachedStream = (s: TorrentioStream): boolean => /\[rd\+\]/i.test(s.name || '');

// ── Detección de idioma ──────────────────────────────────────────────────────
export const hasSpa = (s: TorrentioStream): boolean =>
  /\bspa\b|\bspanish\b|\bcastellano\b|\blatino\b|\blat\b|\bes\b/.test(streamInfo(s));
export const hasEng = (s: TorrentioStream): boolean =>
  /\beng\b|\benglish\b/.test(streamInfo(s));
// Español LATINO específicamente (NO castellano de España). Marcadores fuertes:
// "latino", "lat", "Dual-Lat", banderas 🇲🇽/🇦🇷/🇨🇴, sitios LATAM (Cinecalidad).
export const hasLatino = (s: TorrentioStream): boolean =>
  /\blatino\b|\blat\b|dual.?lat|\blatam\b|🇲🇽|🇦🇷|🇨🇴|cinecalidad/i.test(streamInfo(s));
/**
 * latinoListedFirst — ¿el nombre lista el español ANTES que el inglés?
 *
 * Importa desde que la TV reproduce AC3 sin convertir (2026-10-12): en reproduccion
 * directa suena la PRIMERA pista del archivo, y no hay forma de pedir otra. El orden
 * en que el release lista los idiomas suele ser el orden real de las pistas:
 *
 *   A.Quiet.Place.Part.II.2020.BluRay.ENG.LATINO.HINDI  -> ingles primero  -> suena ingles
 *   A.Quiet.Place.Part.II.2021.1080P-Dual-Lat           -> latino primero  -> suena latino
 *
 * Es una pista, no una garantia: el orden real recien se conoce con `mediaInfos`, ya
 * elegida la copia. Por eso el bonus que usa esto es chico y solo desempata entre
 * copias que YA tienen latino (ver `scoreStream`).
 */
const SPA_MARK_RE = /\blatino\b|\blat\b|dual.?lat|\bspa\b|\bespañol\b|\bespanol\b|\bcastellano\b/i;
const ENG_MARK_RE = /\beng\b|\benglish\b/i;

export function latinoListedFirst(s: TorrentioStream): boolean {
  const t = streamInfo(s);
  const spa = t.search(SPA_MARK_RE);
  if (spa < 0) return false;
  const eng = t.search(ENG_MARK_RE);
  return eng < 0 || spa < eng;
}

/**
 * audioLangRank — jerarquía de idioma de audio para NUNCA degradarlo al buscar
 * una versión "más fluida" (ver la ronda "upgrade a fluido" en resolveActiveStream).
 * La reproducción debe ser IGUAL en todos los dispositivos: si el mejor elegido es
 * latino, jamás se lo cambia por una versión coreana/inglesa solo porque esa sea
 * Direct Play. 2 = latino (preferido) · 1 = español (castellano u otro es) · 0 = resto.
 */
export function audioLangRank(s: TorrentioStream): number {
  if (hasLatino(s)) return 2;
  if (hasSpa(s)) return 1;
  return 0;
}

/**
 * extractTitleYear — extrae "Título" + "Año" del formato típico de Torrentio
 * ("Título (YYYY) ..."). Usado para el RESCATE POR TÍTULO (ver
 * `findCachedByTitleYear`) — caso real "El Padrino": el archivo YA estaba
 * cacheado en la cuenta (agregado manualmente vía "Torrents to Direct Download"
 * de RD, filename "The Godfather (1972) 1080p.mkv") con un hash que Torrentio
 * NUNCA ofrece como stream candidato — el matching por infoHash de las rondas
 * anteriores (incluido `resolveActiveStream`) jamás lo iba a encontrar.
 */
export function extractTitleYear(s: TorrentioStream): { title: string; year: string } | null {
  const t = s.title || '';
  const m = t.match(/^(.+?)\s*\((\d{4})\)/);
  if (!m) return null;
  return { title: m[1].trim(), year: m[2] };
}

const SEQUEL_MARKER_RE = /\b(2|3|4|5|ii|iii|iv|v)\b/i;

/** Temporada y capitulo de un nombre de archivo ("S01E05" o "1x05") como "1x5", o null. */
export function marcaEpisodio(nombre: string): string | null {
  const m = nombre.match(/s(\d{1,2})[ ._-]?e(\d{1,3})(?!\d)/i) || nombre.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  return m ? `${Number(m[1])}x${Number(m[2])}` : null;
}

/** Minusculas, sin tildes, y todo lo que no sea letra o numero pasa a ser un espacio. */
export function normalizarTitulo(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const PALABRAS_VACIAS = new Set([
  'with', 'from', 'that', 'this', 'what', 'when', 'your', 'into', 'over', 'para', 'pour',
  'dans', 'della', 'delle', 'este', 'esta', 'como', 'sobre', 'movie', 'film', 'pelicula',
]);

/** Palabras con peso de los titulos: 4+ letras y que no sean de relleno. */
export function palabrasDeTitulos(titulos: string[]): Set<string> {
  const palabras = new Set<string>();
  for (const t of titulos) {
    for (const p of normalizarTitulo(t).split(' ')) {
      if (p.length >= 4 && !PALABRAS_VACIAS.has(p) && !/^\d+$/.test(p)) palabras.add(p);
    }
  }
  return palabras;
}

/**
 * nombraLaPelicula — ¿el nombre de la copia (1ra linea del title de Torrentio + nombre
 * del archivo) comparte al menos una palabra con peso con alguno de los titulos de la
 * obra? Se exige poco a proposito: el titulo exacto descartaba copias buenas, porque
 * los nombres traen variantes ("Sueños de fuga" contra "Sueño de fuga" de TMDB,
 * "Apocalypse Z" contra "Apocalipsis Z", "Shawsank" mal escrito). Una palabra de 5+
 * letras tambien vale dentro de otra ("frontier" en "frontiers").
 */
export function nombraLaPelicula(s: TorrentioStream, palabras: Set<string>, titulosPegados: string[] = []): boolean {
  if (!palabras.size && !titulosPegados.length) return true;
  const texto = normalizarTitulo(`${(s.title || '').split('\n')[0]} ${s.behaviorHints?.filename || ''}`);
  // Titulo entero sin espacios: "Cat's Eye" no tiene ninguna palabra de 4 letras, pero
  // "catseye" esta dentro de "cats eye 1985".
  const pegado = texto.replace(/ /g, '');
  if (titulosPegados.some((t) => pegado.includes(t))) return true;
  const tokens = texto.split(' ');
  return tokens.some(
    (tok) => palabras.has(tok) || [...palabras].some((p) => p.length >= 5 && tok.length > p.length && tok.includes(p))
  );
}

/** Cada titulo normalizado y sin espacios, si tiene 5+ caracteres. */
export function titulosSinEspacios(titulos: string[]): string[] {
  return [...new Set(titulos.map((t) => normalizarTitulo(t).replace(/ /g, '')).filter((t) => t.length >= 5))];
}

/**
 * soloDeEstaPelicula — saca las copias que no nombran la obra con ninguno de sus
 * titulos de TMDB. Caso "Oddity" (2024-11-21, log de la TV): Torrentio mezclo
 * `Dìdi (弟弟) (2024).1080p.dual-lat...mp4`, otra pelicula, y el +200 del latino la puso
 * primera. `Médium.2024...Dual-Lat` SI es Oddity (titulo en Mexico y Argentina) y se
 * queda. Sin titulos de TMDB no se aplica. Si no queda ninguna, la lista queda vacia a
 * proposito: mejor pasar al siguiente reproductor que mostrar otra pelicula.
 */
const ANIO_RE = /^(19|20)\d{2}$/;

/**
 * anioCompatible — la copia no puede declarar un año que no sea el del estreno (±1).
 * Caso "1922" (2017), log de la TV del 2026-11-21: se reprodujo
 * `Dr.Mabuse.The.Gambler.1922.Part.1`, una pelicula de 1922; el titulo es un numero y
 * coincidia. Cuando el titulo es un numero, el año del estreno es obligatorio, porque
 * sin el no hay forma de distinguirla. Los numeros que son el propio titulo no cuentan
 * como año. Sin años en el nombre (y titulo no numerico), no se decide por esto.
 */
export function anioCompatible(s: TorrentioStream, anio: number, titulosNumericos: Set<string>): boolean {
  const tokens = normalizarTitulo(`${(s.title || '').split('\n')[0]} ${s.behaviorHints?.filename || ''}`).split(' ');
  const anios = tokens.filter((t) => ANIO_RE.test(t) && !titulosNumericos.has(t)).map(Number);
  const coincide = anios.some((a) => Math.abs(a - anio) <= 1);
  if (titulosNumericos.size) return coincide;
  return !anios.length || coincide;
}

export function soloDeEstaPelicula(
  streams: TorrentioStream[],
  titulos: string[],
  anioEstreno: number | null = null,
  /** Titulo original y el de Mexico. Solo de estos se toma un titulo numerico. */
  principales: string[] = titulos
): { quedan: TorrentioStream[]; descartadas: TorrentioStream[] } {
  const palabras = palabrasDeTitulos(titulos);
  const pegados = titulosSinEspacios(titulos.filter((t) => !/^\d+$/.test(normalizarTitulo(t))));
  // Titulo principal que es solo un numero ("1922"): cuenta como palabra del titulo y
  // obliga a que la copia traiga el año. Un alternativo numerico no: TMDB registra
  // "2020" para Blade Runner en algun pais y descartaba copias buenas.
  const numericos = new Set(principales.map(normalizarTitulo).filter((t) => /^\d{3,}$/.test(t)));
  for (const n of numericos) palabras.add(n);
  // Titulos de una sola palabra corta ("It", "Us"): sin esto ninguna copia los nombraba
  // y se descartaban todas. Cuentan como palabra exacta; el año hace el resto.
  for (const t of principales.map(normalizarTitulo)) {
    if (/^\p{L}{2,3}$/u.test(t)) palabras.add(t);
  }
  const hayTitulo = palabras.size > 0 || pegados.length > 0;
  if (!hayTitulo && !anioEstreno) return { quedan: streams, descartadas: [] };
  const quedan = streams.filter(
    (s) =>
      (!hayTitulo || nombraLaPelicula(s, palabras, pegados)) &&
      (!anioEstreno || anioCompatible(s, anioEstreno, numericos))
  );
  return { quedan, descartadas: streams.filter((s) => !quedan.includes(s)) };
}

/**
 * findCachedByTitleYear — RESCATE DE ÚLTIMO RECURSO: busca en TODOS los
 * downloads de la cuenta (no solo los candidatos de Torrentio) una entrada
 * que coincida por TÍTULO + AÑO. Requiere que el AÑO aparezca literal en el
 * filename (ancla fuerte: "1972" no aparece por azar) y que las palabras
 * significativas del título también estén. Evita confundir con una secuela
 * (ej. "El Padrino 3") salvo que el título buscado también la tenga. Solo se
 * usa cuando NINGUNA ronda anterior por infoHash encontró nada — no cambia
 * el comportamiento en ningún caso donde ya había match.
 */
export function findCachedByTitleYear(
  streams: TorrentioStream[],
  downloads: RDDownload[],
  /**
   * skipHardcoded — descarta los downloads cuyo NOMBRE delata subtítulos quemados
   * (`HC`, `PLSUBBED`, `DKsubs`...). Se activa cuando el pool ofrece una copia limpia
   * cacheada: preferimos dejar `rdId` null (y que `usePlayer` derive el id del link
   * crudo para correr /t/ con la limpia) antes que reproducir una con subs quemados
   * solo porque ya estaba en el historial de la cuenta. Ver el guard equivalente en
   * `resolveActiveStream`. Default false → comportamiento previo intacto.
   */
  skipHardcoded = false
): RDDownload | undefined {
  let ty: { title: string; year: string } | null = null;
  for (const s of streams) {
    ty = extractTitleYear(s);
    if (ty) break;
  }
  if (!ty) return undefined;
  const titleWords = ty.title
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 3); // descarta "the"/"and"/"of" — deja palabras con peso real
  if (!titleWords.length) return undefined;
  const targetHasSequelMarker = SEQUEL_MARKER_RE.test(ty.title);
  // En series el titulo y el año son los mismos en todos los capitulos: sin exigir el
  // episodio, el rescate tomaba el capitulo anterior que ya estaba en la cuenta.
  let episodioBuscado: string | null = null;
  for (const s of streams) {
    episodioBuscado = marcaEpisodio(extractFilename(s)) || marcaEpisodio(s.title || '');
    if (episodioBuscado) break;
  }
  return downloads.find((d) => {
    if (!d.filename || isJunkMatch(d)) return false;
    if (skipHardcoded && HARDCODED_SUBS_RE.test(d.filename)) return false;
    if (episodioBuscado && marcaEpisodio(d.filename) !== episodioBuscado) return false;
    const fn = d.filename.toLowerCase();
    if (!fn.includes(ty!.year)) return false; // ancla fuerte: el año debe estar
    if (!titleWords.every((w) => fn.includes(w))) return false;
    const fnWithoutYear = fn.replace(ty!.year, '');
    if (!targetHasSequelMarker && SEQUEL_MARKER_RE.test(fnWithoutYear)) return false; // ej. "...3"
    return true;
  });
}

// Detecta ESCRITURA no-latina en el título (cirílico/griego/CJK/hangul/árabe/hebreo).
// Bug real encontrado (2026-07-14, caso "La muerte de Robin Hood", 5ta vuelta): el
// release traía título ruso en CIRÍLICO ("Смерть Робин Гуда...🇷🇺") — `hasBadLang`
// buscaba la PALABRA "rus"/"russian" en letras latinas y nunca iba a matchear un
// título escrito directamente en otro alfabeto. La copia se coló 4 veces seguidas
// por este hueco puntual, no por falta de reglas — el candidato SIEMPRE debió
// descartarse como idioma incompatible, igual que "Alien ITA only".
const NON_LATIN_SCRIPT_RE = /[Ѐ-ӿͰ-Ͽ぀-ヿ一-鿿가-힯؀-ۿ֐-׿]/;
export const hasNonLatinTitle = (s: TorrentioStream): boolean => NON_LATIN_SCRIPT_RE.test(s.title || '');

// Un release puede declarar su idioma SIN escribir el código: con la bandera del país, o
// con la palabra "doblado" en su propio idioma. Bug real (2026-08-03, "Deliver Us From
// Evil"): la copia `Livrai-nos do Mal (2014) 1080p 5.1 Dublado - Alan_680.mp4 🇵🇹` no dice
// "por" ni "portuguese" en ningún lado —el título mismo está traducido— así que pasaba el
// filtro y ganaba la selección. Resultado: la película se reproducía doblada al portugués.
// Es el mismo hueco que el del título en cirílico (27-jul): el idioma estaba declarado, solo
// que de una forma que el regex no miraba. Las banderas ya se usaban para detectar LATINO
// (🇲🇽/🇦🇷/🇨🇴), así que esto le da simetría a esa detección.
const FOREIGN_FLAG_RE = /🇵🇹|🇧🇷|🇮🇹|🇫🇷|🇷🇺|🇰🇷|🇩🇪|🇵🇱|🇹🇷|🇯🇵|🇨🇳/;
const FOREIGN_DUB_WORD_RE = /\bdublado\b|\bdublada\b|\bdoppiato\b|\blektor\b|\bnapisy\b|\bvostfr\b|\btruefrench\b/i;

/**
 * ORIGINAL_LANG_MARKS — como declara cada release el idioma, por codigo ISO de TMDB.
 *
 * Sirve para NO descartar una copia que esta en el idioma ORIGINAL de la pelicula. Caso
 * real "Frontier(s)" (2026-10-17, log de la TV): pelicula francesa, TMDB informa `fr`, y
 * las copias francesas se tiraban por "idioma incompatible" como si fueran un doblaje no
 * deseado. Quedaba una sola copia cacheada, un MKV con DTS que el televisor no puede
 * abrir, y la pelicula terminaba en conversion cortandose. Entre las descartadas habia
 * un MP4 cacheado en frances, que es el audio que corresponde.
 *
 * El dato del idioma original ya se consultaba desde julio, pero solo para avisar al
 * usuario; nunca se uso para dejar de descartar.
 */
const ORIGINAL_LANG_MARKS: Record<string, RegExp> = {
  fr: /\bfra\b|\bfre\b|\bfrench\b|\bvff\b|\bvf\b|\btruefrench\b|\bvostfr\b|🇫🇷/i,
  it: /\bita\b|\bitalian\b|\bdoppiato\b|🇮🇹/i,
  ko: /\bkor\b|\bkorean\b|🇰🇷/i,
  ru: /\brus\b|\brussian\b|🇷🇺/i,
  ja: /\bjpn\b|\bjap\b|\bjapanese\b|🇯🇵/i,
  de: /\bger\b|\bgerman\b|\bdeutsch\b|🇩🇪/i,
  pt: /\bpor\b|\bportuguese\b|\bdublado\b|\bdublada\b|🇵🇹|🇧🇷/i,
  zh: /\bchi\b|\bchinese\b|\bmandarin\b|🇨🇳/i,
  pl: /\bpol\b|\bpolish\b|\blektor\b|\bnapisy\b|🇵🇱/i,
  tr: /\btur\b|\bturkish\b|🇹🇷/i,
  uk: /\bukr\b|\bukrainian\b/i,
  // "Dreamcatcher" (2003): `(English-CZ) PHDTeam .mkv` traia el checo como 1ra pista y,
  // sin esta marca, pasaba por copia limpia en ingles.
  cs: /\bcz\b|\bcze\b|\bces\b|\bczech\b|🇨🇿/i,
  hu: /\bhun\b|\bhungarian\b|🇭🇺/i,
  sv: /\bswe\b|\bswedish\b|🇸🇪/i,
  hi: /\bhin\b|\bhindi\b|🇮🇳/i,
  ar: /\bara\b|\barabic\b/i,
};

/**
 * isOriginalLanguageCopy — ¿esta copia esta en el idioma ORIGINAL de la pelicula?
 * `originalIso` es el codigo que devuelve TMDB (`fr`, `ko`, `it`...). Devuelve false
 * para ingles y español, que nunca se descartan y por lo tanto no necesitan excepcion.
 */
export function isOriginalLanguageCopy(s: TorrentioStream, originalIso: string | null | undefined): boolean {
  if (!originalIso) return false;
  const re = ORIGINAL_LANG_MARKS[originalIso.toLowerCase()];
  return re ? re.test(streamInfo(s)) || re.test(s.title || '') : false;
}

/**
 * dobladoAIdiomaAjeno — la copia declara audio en un idioma que NO es español, ni
 * inglés, ni el ORIGINAL de la película. O sea: un doblaje que no le sirve a nadie acá.
 *
 * No es para descartarla —puede traer también el original adentro, y de hecho suele
 * traerlo— sino para que pierda contra una copia limpia.
 *
 * Caso real "Frontier(s)" (2026-11-15, log de la TV). Película francesa. Se eligió:
 *
 *   Граница / Frontière(s) [2007 BDRip 720p] Dub + Original Fra   🇷🇺 / 🇫🇷
 *   granica720p.mkv · audio: rus1=ac3, fre1=dts
 *
 * La copia NO estaba mal elegida según las reglas de entonces: trae el francés
 * original, así que no se descartaba, y con razón. El problema es el ORDEN — el
 * doblaje ruso va primero — y que en reproducción directa suena la primera pista. El
 * televisor además expone una sola pista, así que la cascada de audio (latino →
 * español → original → inglés) se queda sin nada que elegir y suena ruso.
 *
 * En la misma lista había `Frontiers.2007.FRENCH.UNCUT.1080p.BluRay.H264.AAC-VXT`,
 * francesa, H264+AAC, que se reproduce directa y suena en el idioma que corresponde.
 *
 * Es el castigo simétrico del bonus que ya existía para el español listado primero
 * (`latinoListedFirst`): si premiamos que el idioma bueno vaya adelante, tenemos que
 * penalizar que vaya adelante un doblaje ajeno.
 */
export function dobladoAIdiomaAjeno(
  s: TorrentioStream,
  idiomaOriginal: string | null | undefined
): boolean {
  // El español manda: si la copia lo trae, no se castiga por nada más.
  if (hasLatino(s) || hasSpa(s)) return false;
  const iso = (idiomaOriginal || '').toLowerCase();
  const texto = `${streamInfo(s)} ${s.title || ''}`;
  for (const [codigo, marca] of Object.entries(ORIGINAL_LANG_MARKS)) {
    if (codigo === iso) continue; // el idioma original nunca es "ajeno"
    if (marca.test(texto)) return true;
  }
  return false;
}

export const hasBadLang = (s: TorrentioStream): boolean => {
  const t = streamInfo(s);
  const bad =
    /\bita\b|\bitalian\b|\bkor\b|\bkorean\b|\brus\b|\brussian\b|\bukr\b|\bfra\b|\bfrench\b|\bvff\b|\bpor\b|\bportuguese\b/.test(
      t
    ) ||
    hasNonLatinTitle(s) ||
    FOREIGN_FLAG_RE.test(s.title || '') ||
    FOREIGN_DUB_WORD_RE.test(t);
  return bad && !hasEng(s) && !hasSpa(s); // solo descarta si NO acompaña ENG o SPA
};

// ── Tamaño del archivo (extraído del emoji 💾 en el title de Torrentio) ──────
export function getGb(s: TorrentioStream): number {
  const t = s.title || '';
  const gb = t.match(/💾\s*([\d.]+)\s*GB/i);
  if (gb) return parseFloat(gb[1]);
  // BUG REAL (2026-08-03, caso "Containment 2015"): Torrentio expresa en MB todo lo que
  // pesa menos de 1 GB, y esta función solo sabía leer GB. Un archivo de 678 MB caía al
  // valor por defecto de 5 GB — que justo está en el tramo premiado con +40 por "tamaño
  // ideal" — y encima recibía el castigo por peso en transcode como si pesara 5 GB.
  // Consecuencia medida: la copia de 720p (678 MB) le ganaba a la de 1080p (1.2 GB) por
  // 10 puntos de diferencia, todos regalados por la lectura equivocada.
  const mb = t.match(/💾\s*([\d.]+)\s*MB/i);
  if (mb) return parseFloat(mb[1]) / 1024;
  return 5; // sin tamaño declarado: se mantiene el default histórico
}
export const isHuge = (s: TorrentioStream): boolean => getGb(s) > 15;

// ── Resolución ───────────────────────────────────────────────────────────────
export const is4k = (s: TorrentioStream): boolean => /\b4k\b|\b2160p\b/i.test(streamInfo(s));
export const is1080 = (s: TorrentioStream): boolean => /\b1080p\b/i.test(streamInfo(s));
export const is720 = (s: TorrentioStream): boolean => /\b720p\b/i.test(streamInfo(s));

// ── Audio incompatible con reproducción nativa (necesita transcode RD) ──────
// "surround" se incluye porque etiqueta multicanal NO-AAC (típicamente AC3/DTS):
// caso real "A3 Alien (1979) 1080p Surround.mp4" → era MP4 H264 (Direct Play del
// VIDEO) pero el audio "Surround" no lo decodifica el navegador → se veía SIN audio.
export const BAD_AUDIO_RE =
  /\bac3\b|\bac-3\b|\bdts\b|\btruehd\b|\batmos\b|\bdd[\d\+]|\bddp\b|\bflac\b|\bpcm\b|\bsurround\b/i;
export const hasBadAudio = (s: TorrentioStream): boolean => BAD_AUDIO_RE.test(streamInfo(s));

// ── AV1 — soporte de navegador/TV pobre y decode pesado → evitar ─────────────
export const isAV1 = (s: TorrentioStream): boolean => /\bav1\b|\bavo1\b/i.test(streamInfo(s));

/**
 * isDirectPlayEligible — Direct Play REAL: reproduce nativo (sin transcode) → HTTP
 * Range/seek instantáneo, nunca se traba (a diferencia de /t/ o transcode, que
 * dependen de que RD genere el stream al vuelo). Debe coincidir con el gate de
 * `usePlayer.ts`: un MKV SIN AAC explícito SIEMPRE transcodea (aunque diga x264 y
 * no diga AC3) → no es Direct Play. Extraída de `scoreStream` para poder REUSARLA
 * en `resolveActiveStream` (2026-07-12): antes solo vivía inline ahí, así que no se
 * podía preguntar "¿esta alternativa SÍ sería Direct Play?" en ningún otro lado.
 */
export const isDirectPlayEligible = (s: TorrentioStream): boolean =>
  hasH264(s) && !hasBadAudio(s) && !(isMkv(s) && !hasAAC(s));

/**
 * audioCompatScore — compatibilidad del audio para Direct Play (PRIORIDAD 3).
 * Orden: AAC > AC3 > EAC3/DDP > DTS > TrueHD > Atmos. AAC reproduce nativo (sin
 * transcode); el resto fuerza transcode RD o falla — peor cuanto más "avanzado".
 * Se evalúa del MÁS pesado al más liviano (Atmos/TrueHD suelen venir junto a DDP).
 */
export function audioCompatScore(s: TorrentioStream): number {
  const t = streamInfo(s);
  if (AAC_RE.test(t)) return 50; // nativo → Direct Play (incluye AAC5.1/AAC2.0)
  if (/\batmos\b/.test(t)) return -30;
  if (/\btruehd\b/.test(t)) return -30;
  if (/\bdts\b/.test(t)) return -20;
  if (/\beac3\b|\bddp\b|\bdd\+|\bdd[57]\b|\bdd\b/.test(t)) return 10; // EAC3/DDP
  if (/\bac3\b|\bac-3\b/.test(t)) return 20;
  if (/\bflac\b|\bpcm\b/.test(t)) return -20;
  if (/\bsurround\b/.test(t)) return 0; // multicanal NO-AAC (AC3/DTS) → fuerza transcode
  return 5; // sin etiqueta de audio → asumir aceptable
}

// ── Detección de archivos "basura" (NO son la peli/episodio real) ────────────
// Caso real "Scary Movie": Torrentio devolvió un torrent cuyo archivo elegido era
// "6 - Pec Minor Length Test.mp4" (7 MB) → se reproducía basura (pantalla azul,
// sin audio ni subtítulos). Estos guards evitan ELEGIR o ACEPTAR ese tipo de
// archivo: por nombre (sample/trailer/test) y por tamaño mínimo creíble.
export const JUNK_FILE_RE =
  /\bsample\b|\btrailer\b|\bteaser\b|\bfeaturette\b|\bproof\b|\breadme\b|\bminor\s*length\s*test\b|\blength\s*test\b|\btest\s*file\b/i;
/** Tamaño mínimo creíble para una peli/episodio real (50 MB). Por debajo = basura. */
export const MIN_VALID_FILE_BYTES = 50 * 1024 * 1024;
export const isJunkFilename = (name: string | null | undefined): boolean => JUNK_FILE_RE.test(name || '');
export const isJunkStream = (s: TorrentioStream): boolean => JUNK_FILE_RE.test(streamInfo(s));
/** ¿El download cacheado en RD es basura? (tamaño ínfimo o nombre de sample/test) */
export function isJunkMatch(d: RDDownload): boolean {
  const tooSmall = typeof d.filesize === 'number' && d.filesize > 0 && d.filesize < MIN_VALID_FILE_BYTES;
  return tooSmall || isJunkFilename(d.filename);
}

// ── Subtítulos QUEMADOS en la imagen (hardcoded) ─────────────────────────────
// Caso real "La muerte de Robin Hood" (2026-07-14): se eligió
// "...1080p.HC.DCPRip.AAC5.1-NeoNoir.mkv" — el tag `HC` (hardcoded) significa que
// el video trae subtítulos INCRUSTADOS en la imagen, en este caso en lituano. Como
// nuestra app además inyecta su propio subtítulo en español, la pantalla mostraba
// DOS subtítulos superpuestos, y el quemado no se puede quitar (es parte del video).
// Es un defecto de calidad real para un usuario hispanohablante → se penaliza para
// preferir una copia limpia. NO es descarte total (-10000): si la única versión
// disponible es HC, sigue siendo mejor reproducir eso que nada.
// 2º pasada (mismo día): tras penalizar `HC`, el scoring eligió
// "...PLSUBBED.AI.1080p.DCRip.XviD.AC3-MAXX.avi" (479 pts) — MISMO defecto, otra
// etiqueta: `PLSUBBED` = subtítulo POLACO quemado ("Rozczarowanie" en pantalla). Por
// eso la detección cubre ahora las variantes `<idioma>SUB/SUBS/SUBBED`.
// Códigos de idioma que aparecen pegados a "sub"/"subs"/"subbed" en los nombres de
// release para indicar subtítulo EXTRANJERO incrustado: PLSUBBED (polaco), DKsubs
// (danés), SWESUB (sueco), KORSUB (coreano)... Se listan explícitamente (en vez de un
// comodín `\w+sub`) para NO penalizar ENGSUBS/SPASUBS, que sí serían útiles acá.
const FOREIGN_SUB_LANGS =
  'pl|dk|dan|swe|sve|nor|fin|ger|deu|ita|fre|fra|kor|chs|cht|chi|vie|tha|ind|ara|tur|rus|ukr|hun|cze|rom|rum|gre|heb|hin|jpn|bul|srp|hrv';
export const HARDCODED_SUBS_RE = new RegExp(
  `\\bhc\\b|\\bhardcoded\\b|\\bhardsub(?:s|bed)?\\b|\\b(?:${FOREIGN_SUB_LANGS})\\.?sub(?:s|bed)?\\b`,
  'i'
);
export const hasHardcodedSubs = (s: TorrentioStream): boolean => HARDCODED_SUBS_RE.test(streamInfo(s));

// ── Origen "filtración de cine" (2026-07-14, 3ª vuelta del caso "La muerte de Robin
// Hood") ──────────────────────────────────────────────────────────────────────────
// Evidencia: se probaron 3 copias cacheadas DISTINTAS de la misma película — una
// declaraba `HC`, otra `PLSUBBED`, la tercera no declaraba NADA — y las TRES traían
// el MISMO subtítulo lituano quemado. Conclusión: para un estreno reciente, TODAS las
// copias que circulan provienen de la MISMA filtración de cine (screener/DCP), así que
// el nombre del archivo no es confiable como señal — hay que mirar el ORIGEN. Un
// candidato de origen cine (DCPRip/Theater Rip/CAM/TS/HDCAM) es sospechoso de traer
// subtítulo regional quemado AUNQUE no lo declare.
// [\s.]* (no solo \s*) porque los release names separan palabras con punto, NO
// espacio: "Theater.Rip.Lite" — un \s* solo hubiera fallado con ese separador real.
export const CINEMA_LEAK_RE = /\bdcp[\s.]*-?rip\b|\bthe?at(?:er|re)[\s.]*rip\b|\bhdcam\b|\bhdts\b|\bhd-?cam\b|\bcamrip\b/i;
export const isCinemaLeakSource = (s: TorrentioStream): boolean => CINEMA_LEAK_RE.test(streamInfo(s));

/**
 * scoreStream — puntaje orientado a FLUIDEZ/ESTABILIDAD (que NUNCA se congele),
 * no a máxima calidad. Tiers por prioridad (rangos no solapados → respetan el orden):
 *
 *   P1 Disponibilidad RD:  [RD+] +400 · [RD download] -200   (cacheado = precondición)
 *   P2 Códec video:        H264 +100 · HEVC/H265 -60 (TV -150) · AV1 -80
 *   P3 Códec audio:        AAC +50 · AC3 +20 · EAC3/DDP +10 · DTS -20 · TrueHD/Atmos -30
 *   P4 Tamaño:             2-8GB +40 · <2GB +20 · 8-12GB 0 · 12-20GB -40 · >20GB -100
 *   P5 Resolución:         1080p +20 · 720p +10 · 4K -40 (TV -100)   (4K pesa, no ayuda)
 *   P6 Idioma:             SPA/Latino +25 · ENG +10   (desempate, NO sobre compat)
 *                          copia en el idioma ORIGINAL +80
 *                          doblada a idioma ajeno (ni ES, ni EN, ni original) -120
 *   P7 Contenedor:         MP4 +8 · MKV -5   (BONUS MENOR — un MP4 puede traer H265)
 *                          .avi/.wmv/.flv/.mpg… -400 (el navegador no los abre nunca)
 *   Descarte (-10000):     basura (sample/test) · idioma incompatible (ITA/KOR sin ENG/SPA)
 *
 * Diseño basado en evidencia real: lo pesado (4K/HEVC/DTS/+20GB) CRASHEA al seek/pause;
 * H264+AAC+2-8GB es lo más estable. El contenedor MP4 NO es criterio principal (un .mp4
 * con H265 4K 21GB —caso Maze Runner— NO es fluido). La compatibilidad gana al idioma:
 * mejor reproducir en inglés+subs que congelarse intentando el latino pesado.
 */
/**
 * NOTA sobre `isTv` (2026-08-02): esta rama NO se ejecuta en producción. `loadRdSource`
 * pasa `isTv: false` SIEMPRE, deliberadamente, para que TV y escritorio elijan la MISMA
 * copia y tengan el mismo comportamiento de seek (ver la nota en `usePlayer.ts`). Se
 * conserva el parámetro porque los tests lo ejercitan y porque documenta qué penalizaría
 * una TV; pero cualquier cambio ahí es inerte hasta que alguien vuelva a pasar `true`.
 * No inventar comportamiento distinto por dispositivo sin revisar esa decisión primero.
 */
/**
 * sinClaveRd — oculta la clave de Real-Debrid de una URL de Torrentio antes de
 * escribirla en el registro. El formato es
 * `…/resolve/realdebrid/<CLAVE>/<infoHash>/…`, así que se reemplaza ese tramo.
 */
export function sinClaveRd(url: string | null | undefined): string {
  if (!url) return String(url);
  return url.replace(/(\/resolve\/[a-z]+\/)[^/]+/i, '$1••••••••');
}

/**
 * Marcas de copia filmada en una sala de cine. `1xbet`/`betwinner` y similares
 * aparecen en las grabaciones que llevan la marca de agua de esas casas de
 * apuestas, que son siempre de sala.
 */
const ES_GRABACION_DE_SALA =
  /\b(cam|camrip|hdcam|ts|hdts|telesync|telecine|tc|dvdscr|screener|pre.?dvd|hq.?pre)\b/i;

/**
 * Casas de apuestas que ponen su marca de agua en las grabaciones de sala. Van
 * aparte y SIN límite de palabra porque aparecen pegadas a otras:
 * `street.fighter.2026.4rabetrip.mp4`. Castigar solo a `1xbet` no sirvió de
 * nada: al bajarla, la siguiente del ranking era la misma grabación con la
 * marca de otra casa (medido el 21-10-2026).
 */
const MARCAS_DE_APUESTAS =
  /(1xbet|4rabet|melbet|mostbet|parimatch|linebet|betwinner|1win|pin-?up|bet365|betano|dafabet|rajabet|megapari|22bet)/i;

/** Todo el texto donde puede aparecer la marca: nombre, título y archivo. */
function textoDeStream(s: TorrentioStream): string {
  return `${s.name || ''} ${s.title || ''} ${s.behaviorHints?.filename || ''}`;
}

/**
 * tieneUrlRota — la dirección que mandó Torrentio no identifica un archivo.
 * Pasa cuando el torrent trae varios archivos y no supo cuál es la película.
 */
export function tieneUrlRota(s: { url?: string | null }): boolean {
  return !!s.url && /\/undefined(\/|$)/.test(s.url);
}

/**
 * esGrabacionDeSala — si un nombre de archivo delata una copia filmada en el
 * cine. La usa el reproductor para avisarle al espectador qué está viendo.
 */
export function esGrabacionDeSala(texto: string | null | undefined): boolean {
  return !!texto && (ES_GRABACION_DE_SALA.test(texto) || MARCAS_DE_APUESTAS.test(texto));
}

export function scoreStream(
  s: TorrentioStream,
  isTv = false,
  ignorarIdioma = false,
  idiomaOriginal: string | null = null
): number {
  // ── Descartes automáticos ──
  if (isJunkStream(s)) return -10000; // sample/trailer/test → nunca

  // `ignorarIdioma` SOLO lo usa `rankStreams` cuando el filtro de idioma dejó CERO
  // candidatos (película de idioma original extranjero, sin ninguna copia doblada).
  // Ahí descartar por idioma ya no distingue nada —todas están en el mismo idioma— y
  // lo único que hace es tirar a la basura el resto de los criterios. Default `false`:
  // el comportamiento normal no cambia en ningún caso.
  // El idioma ORIGINAL de la pelicula no es un idioma "incompatible": es el audio que
  // corresponde. Descartarlo dejaba a las peliculas extranjeras con las peores copias.
  if (!ignorarIdioma && !isOriginalLanguageCopy(s, idiomaOriginal) && hasBadLang(s)) {
    return -10000; // idioma incompatible sin ENG/SPA
  }

  let pts = 0;

  // ── P0 bis — Dirección que no identifica el archivo ──
  // Torrentio la arma con `undefined` donde va el número de archivo dentro del
  // torrent (`…/<infoHash>/null/undefined/<título>`) cuando no supo cuál de
  // todos es la película. Por esa vía no se puede resolver.
  //
  // Castigo, no descarte: el archivo PUEDE estar igual en la cuenta de
  // Real-Debrid y reproducirse por su enlace directo. Caso *Kids* (1995): estaba
  // en la cuenta y se veía en el reproductor de RD; lo que fallaba era nuestra
  // búsqueda por nombre, arreglada en `matchInDownloads`. Así pierde contra
  // cualquier copia con dirección sana, pero sigue siendo elegible si es lo
  // único que hay.
  if (tieneUrlRota(s)) pts -= 300;

  // ── P0 — Grabación de cine (CAM / TELESYNC / HDTS / "rip" de apuesta online) ──
  // Una copia filmada en una sala no es una mala copia: es otra cosa. Imagen
  // movida, sonido de ambiente, y los subtítulos que existen para ese tipo de
  // copia son casi siempre traducidos por máquina y con tiempos que no coinciden
  // con nada. Caso real (Street Fighter, 21-10-2026):
  // `street.fighter.2026.1xbet.rip.mp4` ganó el ranking y su único subtítulo
  // pedía corrimientos de -89 s en un tramo y +69 s en otro, así que ningún
  // ajuste podía arreglarlo.
  //
  // El castigo es grande pero NO descarta: en un estreno reciente puede que sea
  // lo único que exista, y es preferible verla así que no verla. Solo garantiza
  // que cualquier edición de verdad le gane.
  if (esGrabacionDeSala(textoDeStream(s))) pts -= 500;

  // ── P1 — Disponibilidad RD (CRÍTICO: solo el CACHEADO [RD+] da pipeline /t/ = seek
  // fluido en TODAS las pantallas; el no-cacheado va server-side = seek LENTO). Por eso el
  // cacheado debe GANAR siempre sobre cualquier no-cacheado, incluso sobre un latino no
  // cacheado (+200). Bonus +400 > latino +200 → un inglés cacheado le gana a un latino NO
  // cacheado, pero un LATINO cacheado (+400+200=+600) sigue ganando. Esto elimina la
  // INCONSISTENCIA (mismo título daba /t/ en desktop y server-side en TV por un empate que
  // resolvía Torrentio distinto en cada request). Sin lógica de dispositivo: igual para todos.
  const nm = (s.name || '').toLowerCase();
  if (/\[rd\+\]/.test(nm)) pts += 400;
  else if (/\[rd download\]/.test(nm)) pts -= 200;
  else if (hasRD(s)) pts += 0;

  const directPlay = isDirectPlayEligible(s);

  // ── P2 — Códec de video. H264 importa SOBRE TODO para Direct Play (decode nativo +
  // seek). Si igual va a transcode, RD re-encodea la fuente → el códec pesa poco. ──
  if (hasH264(s)) pts += directPlay ? 100 : 30;
  if (isX265(s)) pts -= isTv ? 150 : 60; // HEVC en webOS = audio sin imagen
  if (isAV1(s)) pts -= 80;

  // ── P3 — Códec de audio (AAC nativo > AC3 > EAC3 > DTS > TrueHD/Atmos) ──
  pts += audioCompatScore(s);

  // ── P4 — Tamaño (los enormes crashean al seek/pause; 2-8GB es el punto dulce) ──
  const gb = getGb(s);
  if (gb > 20) pts -= 100;
  else if (gb > 12) pts -= 40;
  else if (gb >= 2 && gb <= 8) pts += 40;
  else if (gb < 2) pts += 20;
  // 8-12GB → 0 (neutro)
  // TRANSCODE + archivo pesado: RD no transcodifica a tiempo real un MKV grande → el buffer
  // se agota a mitad de reproducción ("se cae en plena reproducción"). Penalizar el peso EN
  // TRANSCODE para preferir una versión más liviana que RD SÍ sostiene (Direct Play no sufre
  // esto: ahí pesado = OK). Acotado a -60.
  if (!directPlay && gb > 3) pts -= Math.min(60, Math.round((gb - 3) * 12));

  // ── P5 — Resolución (1080p sweet spot; 4K pesa y no mejora la experiencia) ──
  if (is1080(s)) pts += 20;
  else if (is720(s)) pts += 10;
  else if (is4k(s)) pts -= isTv ? 100 : 40;

  // ── P6 — Idioma: solo LATINO tiene bonus ──
  // Jerarquía: Latino (+200) > inglés+subs (+10). Castellano (España) NO tiene
  // bonus — se trata igual que inglés. Si no hay latino, preferimos inglés+subs
  // sobre castellano (regla del usuario).
  if (hasLatino(s)) {
    pts += 200;
    // Desempate entre copias latinas: la que lista el español PRIMERO probablemente
    // lo tenga como primera pista, y en reproduccion directa (TV) suena esa. Bonus
    // chico a proposito: no debe pasar por encima de cacheado, tamaño ni codec.
    if (latinoListedFirst(s)) pts += 60;
  } else {
    pts += directPlay ? 10 : 5;
    // Sin español, la copia en el IDIOMA ORIGINAL es la que corresponde: es la
    // película como se hizo, no un doblaje. Hasta el 2026-11-15 el idioma original
    // solo servía para NO descartarla (ver `isOriginalLanguageCopy`, 9150411), pero
    // no sumaba nada, así que perdía por puntaje bruto contra cualquier copia que
    // no declarara idioma.
    //
    // Caso real "Frontier(s)": la copia francesa MP4 cacheada —la que el 17-10 se
    // identificó como la correcta y con la que la película andaba bien— quedaba
    // tercera detrás de un MKV con DTS que el `<video>` ya había rechazado con error
    // ese mismo día. +80 alcanza para dar vuelta esa diferencia (398 contra 467) y
    // sigue siendo chico frente al +200 del latino, que manda cuando existe.
    if (isOriginalLanguageCopy(s, idiomaOriginal)) pts += 80;
    // Doblada a un idioma que no es español, ni inglés, ni el original: pierde
    // contra una copia limpia. Ver `dobladoAIdiomaAjeno` (caso "Frontier(s)").
    if (dobladoAIdiomaAjeno(s, idiomaOriginal)) pts -= 120;
  }

  // ── P7 — Contenedor (BONUS MENOR; jamás criterio principal) ──
  // La excepción es el contenedor que el navegador no abre nunca: ahí el castigo SÍ es
  // grande (-400), porque no es una preferencia de calidad sino una copia que no se va a
  // poder ver. No es descarte duro: si es la única del catálogo tiene que seguir elegible.
  if (esContenedorNoWeb(s)) pts -= 400;
  else if (isMp4(s)) pts += 8;
  else if (isMkv(s)) pts -= 5;

  // ── P8 — Subtítulos QUEMADOS en la imagen (ver `hasHardcodedSubs`) ──
  // Caso real "La muerte de Robin Hood": el elegido era HC con subs lituanos
  // incrustados + el nuestro en español encima = dos subtítulos superpuestos.
  // -150 está calibrado con los puntajes REALES de ese log: la copia HC cacheada
  // sacaba 490 y la copia LIMPIA (también cacheada) 395 → con la penalización la
  // limpia gana (340 vs 395). Deliberadamente MENOR que el +400 de cacheado: una
  // copia HC cacheada sigue ganándole a cualquier no-cacheada (regla innegociable
  // de fluidez). Si HC es la única opción, se reproduce igual (no es descarte).
  if (hasHardcodedSubs(s)) pts -= 150;

  return pts;
}

// Resolución DECLARADA por debajo de 720p. No se usa para descartar: solo para no
// promover una copia de baja calidad a la clase de "reproduce sin conversión" (ver
// `playbackClass`). Una copia que NO declara resolución no cae acá — muchos releases
// buenos no la escriben, y penalizarlos por omisión sería peor que el problema.
const LOW_RES_RE = /\b(480p|360p|240p|dvdrip|dvd-rip|vhsrip)\b/i;
export const declaresLowRes = (s: TorrentioStream): boolean => LOW_RES_RE.test(streamInfo(s));

/**
 * playsWithoutConversion — ¿esta copia se puede reproducir SIN que Real-Debrid la
 * convierta al vuelo? Es el criterio que decide entre las dos formas de reproducir, y
 * la diferencia entre ellas no es de grado: una anda siempre, la otra depende de que RD
 * genere más rápido de lo que mirás, cosa que no controlamos.
 *
 * Criterio DELIBERADAMENTE distinto de `isDirectPlayEligible`, que exige que el nombre
 * declare H264. Esa exigencia demostró estar equivocada con datos reales (2026-08-02):
 *   - `Parásitos.2019.1080P-Dual-Lat.mp4` no declara códec y reproduce perfecto
 *   - `Sueños.De.Fuga.1994.1080P-Dual-Lat.mkv` tampoco, y por dentro es h264 + aac
 * Con el criterio estricto ambas quedaban marcadas como "no reproducibles" y la primera
 * habría cedido su lugar a una copia en coreano. Acá se decide por DESCARTE: si nada en
 * el nombre dice que necesita conversión, se asume que no la necesita. La verificación
 * definitiva la hace el reproductor con `mediaInfos` antes de comprometerse (ADR-010).
 *
 * Excepción al "decidir por descarte" (2026-11-15, caso "Cat's Eye"): un contenedor que
 * el navegador no abre nunca queda FUERA de la clase A aunque su nombre no declare nada
 * (ver `esContenedorNoWeb`). No es descarte: sigue disponible en clase B, porque si es la
 * única copia del catálogo igual hay que intentar algo con ella.
 */
export const playsWithoutConversion = (s: TorrentioStream): boolean =>
  !isX265(s) && !isAV1(s) && !hasBadAudio(s) && !esContenedorNoWeb(s);

/**
 * playbackClass — clase de reproducción. Se ordena PRIMERO por esto y recién después por
 * puntaje, porque "reproduce sin cortes" no es una preferencia más que se suma: es una
 * condición previa. Mientras compitiera por puntos, siempre iba a existir una combinación
 * de bonos capaz de dar vuelta la decisión — que es exactamente lo que pasaba.
 *
 *   2 (A) — cacheada en RD y no necesita conversión → anda siempre
 *   1 (B) — cacheada, pero hay que convertirla → depende de la velocidad de RD ese día
 *   0 (C) — no cacheada → RD tendría que descargarla; medido el 15-jun: se queda en 0%
 *
 * Dentro de cada clase manda el puntaje de siempre, así que el latino sigue ganando al
 * inglés y 1080p a 720p. Los pesos del scoring NO se tocan.
 */
/**
 * MAX_CLASS_A_GB — tope de tamaño para la clase A. No es un criterio de calidad: es de
 * ancho de banda. Medido el 2026-08-02, Real-Debrid entrega el archivo directo a 8,1 MB/s.
 * Un remux de 86 GB para 2h32 necesita 9,5 MB/s, o sea que NO se sostiene ni reproduciéndose
 * directo — pesa más rápido de lo que se puede bajar. Con 20 GB para una película de dos
 * horas quedan unos 22 Mbps, bien por debajo del límite y con margen de sobra.
 *
 * Caso que lo motivó ("Doctor Sleep", 2026-08-03): dos remuxes rusos de UHD Blu-ray de
 * ~86 GB se colaron a la clase A porque su nombre no declara el códec —un remux 4K siempre
 * es HEVC, pero el texto no lo dice— y quedaron por encima de copias de 1080p. No llegaron a
 * usarse por casualidad (no tenían id en la cuenta), pero el hueco era real.
 */
const MAX_CLASS_A_GB = 20;

export function playbackClass(s: TorrentioStream, idiomaOriginal: string | null = null): 0 | 1 | 2 {
  if (!isCachedStream(s)) return 0;
  // Una copia doblada a un idioma ajeno NO es clase A, por bien que se reproduzca.
  // La clase A significa "se ve bien sin intervención", y acá la intervención que
  // haría falta —cambiar la pista de audio— es justo la que no se puede hacer: en
  // reproducción directa suena la primera pista y el televisor expone una sola.
  //
  // Caso real "Frontier(s)" (2026-11-15): `granica720p.mkv`, doblaje ruso primero y
  // francés segundo, entraba a clase A sólo porque su nombre no declara ningún códec,
  // mientras la copia francesa, que declara honestamente x265, bajaba a clase B. El
  // release que oculta lo que trae le ganaba al que lo declara.
  if (dobladoAIdiomaAjeno(s, idiomaOriginal)) return 1;
  if (playsWithoutConversion(s) && !declaresLowRes(s) && getGb(s) <= MAX_CLASS_A_GB) return 2;
  return 1;
}

/** Orden vigente: primero la CLASE de reproducción, después el puntaje. */
const porClaseYPuntaje =
  (idiomaOriginal: string | null = null) =>
  (a: ScoredStream, b: ScoredStream): number =>
    playbackClass(b.s, idiomaOriginal) - playbackClass(a.s, idiomaOriginal) || b.pts - a.pts;

/**
 * rankStreams — ordena por CLASE de reproducción y, dentro de cada clase, por puntaje
 * descendente. Descarta los marcados con idioma incompatible (pts <= -5000).
 *
 * ── Rescate cuando el idioma descarta TODO (2026-09-04) ──────────────────────────
 * Si NINGUNA copia sobrevive al filtro de idioma, la película es de idioma original
 * extranjero y no existe ninguna versión doblada (cine coreano, francés, japonés —
 * abunda en Suspenso). Hasta acá se caía a la lista CRUDA con `pts = 0`, o sea SIN
 * ORDENAR: se terminaba eligiendo la primera que devolvió Torrentio, ignorando si
 * estaba cacheada, su tamaño y su códec. Comprobado con el código real: con tres
 * copias coreanas —un remux de 78 GB NO cacheado y dos cacheadas de 4 GB y 1,5 GB en
 * h264+AAC— elegía el remux de 78 GB, que ni está en RD y que además necesita 9,5 MB/s
 * cuando RD entrega 8,1 MB/s (no se sostendría ni reproduciéndose directo).
 *
 * Ahora se vuelven a ordenar ESAS MISMAS copias con los criterios de siempre —clase,
 * cacheada, tamaño, códec— neutralizando únicamente el descarte por idioma, que ahí ya
 * no distingue nada porque todas están en el mismo idioma. La basura (sample/trailer)
 * se sigue excluyendo.
 *
 * No cambia nada donde hoy funciona: mientras sobreviva aunque sea una copia, se usa
 * `scored` igual que siempre. Y si el rescate quedara vacío (todo basura), se cae a la
 * lista plana de antes — nunca se devuelve menos de lo que se devolvía.
 */
export function rankStreams(
  streams: TorrentioStream[],
  isTv = false,
  idiomaOriginal: string | null = null
): {
  withUrl: TorrentioStream[];
  scored: ScoredStream[];
  pool: ScoredStream[];
} {
  const withUrl = streams.filter((s) => !!s.url);
  const scored = withUrl
    .map((s) => ({ s, pts: scoreStream(s, isTv, false, idiomaOriginal) }))
    .filter((x) => x.pts > -5000)
    .sort(porClaseYPuntaje(idiomaOriginal));

  if (scored.length) return { withUrl, scored, pool: scored };

  const sinFiltroDeIdioma = withUrl
    .map((s) => ({ s, pts: scoreStream(s, isTv, true, idiomaOriginal) }))
    .filter((x) => x.pts > -5000) // la basura (sample/trailer) sigue fuera
    .sort(porClaseYPuntaje(idiomaOriginal));
  const pool = sinFiltroDeIdioma.length ? sinFiltroDeIdioma : withUrl.map((s) => ({ s, pts: 0 }));
  return { withUrl, scored, pool };
}

/**
 * pickFallbackUrl — alternativa si el stream elegido es x265 (más pesado de
 * decodificar, falla en TVs viejas), busca una alternativa en h264 priorizando
 * RD. Cascada exacta preservada (línea ~4804-4807).
 */
export function pickFallbackUrl(
  best: TorrentioStream,
  withUrl: TorrentioStream[]
): string | null {
  if (!isX265(best)) return null;
  const altBest =
    withUrl.find((s) => s !== best && hasRD(s) && hasH264(s)) ||
    withUrl.find((s) => s !== best && hasH264(s)) ||
    withUrl.find((s) => s !== best && hasRD(s) && !isX265(s)) ||
    withUrl.find((s) => s !== best && !isX265(s));
  return altBest && altBest.url ? altBest.url : null;
}

// ── Filename / infoHash del stream elegido ───────────────────────────────────
export function extractFilename(s: TorrentioStream): string {
  if (s.behaviorHints?.filename) return s.behaviorHints.filename;
  const url = s.url || '';
  return decodeURIComponent(url.split('/').pop()?.split('?')[0] || '');
}

const INFOHASH_RE = /\/resolve\/realdebrid\/[^/]+\/([a-f0-9]{40})\//i;

export function extractInfoHash(s: TorrentioStream): string {
  return s.infoHash || (s.url || '').match(INFOHASH_RE)?.[1] || '';
}

// ── Normalización de URL para comparar contra `downloads` de RD ──────────────
const normUrl = (u: string): string => u.toLowerCase().split('?')[0];

/**
 * matchInDownloads — busca el stream en la lista de `downloads` de RD probando
 * 4 estrategias en cascada (preservadas de tryMatch, línea ~4841-4853):
 *   1. URL resuelta exacta
 *   2. URL original exacta
 *   3. filename exacto
 *   4. filename sin extensión
 *
 * Y una quinta, agregada el 05-11-2026: comparar por nombre NORMALIZADO, usando
 * como respaldo el último tramo de la URL de Torrentio cuando el stream no trae
 * `filename`.
 *
 * El caso que la motivó: *Kids* (1995). La copia elegida venía con
 * `filename: null`, así que las cuatro estrategias fallaban y la película no se
 * reproducía... estando el archivo EN LA CUENTA, con el nombre
 * `Kids (1995) 720p H264 ITA ENG AC3 5.1 .mkv`, que es exactamente el último
 * tramo de la URL salvo por la extensión y un espacio de más.
 */
export function matchInDownloads(
  resolvedUrl: string,
  originalUrl: string,
  filename: string | null,
  downloads: RDDownload[]
): RDDownload | undefined {
  let m = downloads.find((d) => d.download && normUrl(d.download) === normUrl(resolvedUrl));
  if (!m) m = downloads.find((d) => d.download && normUrl(d.download) === normUrl(originalUrl));
  if (!m && filename) {
    const fn = filename.toLowerCase();
    m = downloads.find((d) => d.filename && d.filename.toLowerCase() === fn);
  }
  if (!m && filename) {
    const fnBase = filename.toLowerCase().replace(/\.[^.]+$/, '');
    m = downloads.find(
      (d) => d.filename && d.filename.toLowerCase().replace(/\.[^.]+$/, '') === fnBase
    );
  }
  if (!m) {
    // Último recurso: comparar nombres normalizados. El nombre sale del stream
    // y, si no lo trae, del último tramo de la URL, que es donde Torrentio deja
    // el título del archivo.
    const candidato = nombreNormalizado(filename) || nombreNormalizado(ultimoTramo(originalUrl));
    if (candidato) m = downloads.find((d) => nombreNormalizado(d.filename) === candidato);
  }
  return m;
}

/** El último tramo de una URL, ya descifrado (`…/Kids%20(1995)%20720p` → `Kids (1995) 720p`). */
function ultimoTramo(url: string | null | undefined): string | null {
  if (!url) return null;
  const tramo = url.split('?')[0].split('/').filter(Boolean).pop() || '';
  try {
    return decodeURIComponent(tramo);
  } catch {
    return tramo;
  }
}

/**
 * nombreNormalizado — deja el nombre comparable: sin extensión, sin puntos ni
 * guiones bajos, sin espacios de más y en minúsculas. Así
 * `Kids (1995) 720p H264 ITA ENG AC3 5.1 .mkv` y
 * `Kids (1995) 720p H264 ITA ENG AC3 5.1` son el mismo archivo.
 */
function nombreNormalizado(nombre: string | null | undefined): string {
  if (!nombre) return '';
  return nombre
    .toLowerCase()
    .replace(/\.(mkv|mp4|avi|mov|m4v|ts|wmv|flv)$/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ActiveStreamMatch {
  match: RDDownload | undefined;
  activeBest: TorrentioStream;
  activeUrl: string;
  activeFilename: string;
}

/**
 * resolveActiveStream — replica el flujo completo de búsqueda de coincidencia
 * en `downloads` + las DOS rondas de fallback (línea ~4855-4903):
 *
 *   Ronda 1: intenta el top stream tal cual.
 *   Ronda 2 (solo si el top tiene idioma incompatible Y no hubo match):
 *            recorre el `pool` (top 6) buscando una alternativa con match.
 *   Ronda 3 (solo si AÚN no hay rdId Y el audio del activo es incompatible):
 *            recorre `scored` (top 8) buscando alternativa reproducible.
 *
 * Devuelve el stream "activo" final (puede ser distinto al `best` original).
 */
export function resolveActiveStream(
  best: TorrentioStream,
  resolvedUrl: string,
  streamFilename: string,
  pool: ScoredStream[],
  scored: ScoredStream[],
  downloads: RDDownload[]
): ActiveStreamMatch & {
  rdId: string | null;
  rdDownloadUrl: string | null;
  rdFilesize: number;
  unavailableInRd: boolean;
} {
  let activeBest = best;
  let activeUrl = resolvedUrl;
  let activeFilename = streamFilename;
  let rdId: string | null = null;
  let rdDownloadUrl: string | null = null;
  let rdFilesize = 0;
  let unavailableInRd = false;

  // Ronda 1 — top stream
  let match = matchInDownloads(resolvedUrl, best.url || '', streamFilename, downloads);

  // GUARD anti-basura: si el archivo cacheado es un sample/test o ínfimo (<50MB),
  // NO es la película → se descarta el match para que sigan las rondas de rescate
  // (o quede sin rdId y caiga a iframe) en vez de reproducir basura. Caso "Scary Movie".
  if (match && isJunkMatch(match)) {
    console.warn('[RD] Match descartado — archivo basura/sample:', match.filename, '| size:', match.filesize);
    match = undefined;
  }

  // Ronda 2 — solo si el top stream tiene idioma incompatible (pts <= -500)
  const topHasBadLang = scored.length > 0 && scored[0].pts <= -5000;
  if (!match && topHasBadLang && pool.length > 1) {
    // ⚠️ Logs de diagnóstico [RD] preservados 1:1 — el original los emite en
    // cada paso de la cascada (índex.html líneas ~4862-4900); se habían perdido
    // al extraer `rdGetStream` en funciones puras testeables, dejando al
    // usuario sin visibilidad de por qué el reproductor "salta" o no.
    console.warn('[RD] Top stream idioma incompatible y sin match — buscando alternativa...'); // línea ~4862
    for (let i = 1; i < Math.min(pool.length, 6); i++) {
      const alt = pool[i].s;
      const altFn = extractFilename(alt);
      const altMatch = matchInDownloads(alt.url || '', alt.url || '', altFn, downloads);
      if (altMatch && !isJunkMatch(altMatch)) {
        match = altMatch;
        activeBest = alt;
        activeUrl = alt.url || '';
        activeFilename = altFn;
        console.warn('[RD] Alternativa encontrada pos', i, '| score:', pool[i].pts, '| filename:', altFn); // línea ~4872
        break;
      }
    }
  }

  // RONDA "upgrade a fluido" (2026-07-12, a pedido — "no quiero más pausas, quiero
  // reproducciones fluidas"): si el candidato con match NO es Direct Play (va a
  // transcodear/`/t/`, que es donde SIEMPRE puede haber cortes — confirmado con evidencia
  // real, ver sesión), buscar en el resto del pool una alternativa que:
  //   1) SÍ sea Direct Play real (isDirectPlayEligible), y
  //   2) también tenga match en `downloads` (o sea, reproducible YA, sin esperar nada).
  // El pool ya viene ordenado por puntaje descendente, así que la PRIMERA que cumpla
  // ambas condiciones es la mejor Direct Play disponible. Reemplaza al match actual.
  // Riesgo bajo: solo corre cuando ya hay match pero NO es fluido — si no aparece nada
  // mejor, el resultado es IDÉNTICO al actual (se queda con el match de Ronda 1).
  if (match && !isDirectPlayEligible(activeBest)) {
    // GUARD DE IDIOMA (2026-07-13, bug real "Parásitos"): el upgrade a fluido NUNCA
    // debe bajar el idioma del audio. Antes cambiaba un latino (no-Direct-Play) por
    // una versión coreana/inglesa SOLO porque esa era Direct Play → el MISMO título
    // sonaba en español en desktop y en coreano en TV, según qué versión cacheara
    // Torrentio en cada request. Ahora solo se acepta un candidato con idioma IGUAL o
    // MEJOR (audioLangRank) → la reproducción es idéntica en todos los dispositivos.
    const bestLangRank = audioLangRank(activeBest);
    for (const cand of pool) {
      if (cand.s === activeBest) continue;
      if (!isDirectPlayEligible(cand.s)) continue;
      if (audioLangRank(cand.s) < bestLangRank) continue; // no degradar el idioma por fluidez
      const candFn = extractFilename(cand.s);
      const candMatch = matchInDownloads(cand.s.url || '', cand.s.url || '', candFn, downloads);
      if (candMatch && !isJunkMatch(candMatch)) {
        console.warn(
          '[RD] Top no es Direct Play — upgrade a fluido:', candFn, '| score:', cand.pts,
          '(antes:', activeFilename, ')'
        );
        match = candMatch;
        activeBest = cand.s;
        activeUrl = cand.s.url || '';
        activeFilename = candFn;
        break;
      }
    }
  }

  if (match) {
    rdId = match.id;
    rdDownloadUrl = match.download || null;
    rdFilesize = match.filesize || 0;
    console.warn('[RD] Match → id:', rdId, '| filename:', match.filename, '| size:', rdFilesize); // línea ~4878
  } else {
    console.warn('[RD] Sin match en downloads — rdId null'); // línea ~4880
    const activeInfoLow = streamInfo(activeBest);
    const badAudio = BAD_AUDIO_RE.test(activeInfoLow);
    // RESCATE GENERALIZADO (Solución 1 refinada — mejora sobre el original):
    // El original solo buscaba alternativa cuando el AUDIO del top era incompatible
    // y SOLO en el top 8 del pool. Problema real (caso "Weapons"): el top elegido
    // (x265 AAC) está caído por DMCA y sin rdId, mientras que una versión que SÍ
    // está cacheada en RD (x264 DDP/Atmos) queda MUY ABAJO en el ranking (penalizada
    // por audio incompatible) → el top-8 nunca la alcanzaba. Aquí:
    //   1) la búsqueda se activa SIEMPRE que no haya rdId (no solo audio malo), y
    //   2) recorre TODO el pool (no solo top 8),
    // para quedarse con la mejor versión que SÍ tenga rdId (cacheada), igual que el
    // reproductor de RD. Riesgo bajo: solo corre donde hoy ya da `rdId null`; si no
    // hay ninguna cacheada, el resultado es idéntico al actual.
    // GUARD DE SUBS QUEMADOS EN EL RESCATE (2026-07-14, caso real "La muerte de Robin
    // Hood", 3ª pasada): el rescate se queda con la PRIMERA copia que esté en los
    // `downloads` de la cuenta. Si ahí solo hay copias con subtítulo extranjero QUEMADO
    // (porque el usuario ya las reprodujo antes), se elige una de esas aunque el pool
    // ofrezca una copia LIMPIA cacheada globalmente ([RD+]) — la penalización de
    // `scoreStream` no alcanza acá, porque este bucle filtra por "tiene rdId", no por
    // puntaje. Solución: si existe una copia limpia [RD+] en el pool, se SALTAN las
    // quemadas y se deja `rdId` null a propósito → aguas abajo `usePlayer` deriva el
    // download id del link crudo (`resolveRawToRdId`) y corre /t/ con la copia limpia,
    // igual de fluido. Solo si NO hay ninguna alternativa limpia se acepta la quemada
    // (mejor reproducir con subs quemados que no reproducir nada).
    const hayLimpiaCacheada = pool.some((p) => isCachedStream(p.s) && !hasHardcodedSubs(p.s));
    if (scored.length > 1) {
      console.warn('[RD] Sin rdId → buscando la mejor versión cacheada del pool...'); // espíritu del log ~4886
      for (let i = 1; i < scored.length; i++) {
        const alt = scored[i].s;
        if (hayLimpiaCacheada && hasHardcodedSubs(alt)) {
          console.warn('[RD] Saltando copia con subs QUEMADOS en el rescate:', extractFilename(alt));
          continue;
        }
        const altFn = extractFilename(alt);
        const altMatch = matchInDownloads(alt.url || '', alt.url || '', altFn, downloads);
        if (altMatch && !isJunkMatch(altMatch)) {
          rdId = altMatch.id;
          rdDownloadUrl = altMatch.download || null;
          rdFilesize = altMatch.filesize || 0;
          activeBest = alt;
          activeUrl = alt.url || '';
          activeFilename = altFn;
          console.warn('[RD] Versión cacheada encontrada pos', i, '| score:', scored[i].pts, '| filename:', altFn); // línea ~4894
          break;
        }
      }
    }
    // RESCATE POR TÍTULO+AÑO (2026-07-13, caso real "El Padrino"): las rondas de
    // arriba solo buscan entre los CANDIDATOS que trajo Torrentio. Pero el archivo
    // puede estar cacheado en la cuenta bajo un torrent AGREGADO MANUALMENTE (vía
    // "Torrents to Direct Download" de RD) — un hash/nombre que Torrentio NUNCA
    // ofrece como stream, así que ninguna ronda anterior lo iba a encontrar. Único
    // recurso: revisar TODOS los downloads de la cuenta por título+año. No importa
    // qué códec de audio tenga ese archivo — el pipeline /t/ (aguas abajo, en
    // usePlayer) transcodea CUALQUIER audio a AAC, así que alcanza con el rdId.
    if (!rdId) {
      const titleMatch = findCachedByTitleYear(
        [best, ...pool.map((p) => p.s)],
        downloads,
        hayLimpiaCacheada // si hay una copia limpia [RD+], no rescatar una quemada del historial
      );
      if (titleMatch) {
        rdId = titleMatch.id;
        rdDownloadUrl = titleMatch.download || null;
        rdFilesize = titleMatch.filesize || 0;
        console.warn('[RD] Rescate por título+año → id:', rdId, '| filename:', titleMatch.filename);
      }
    }
    // `unavailableInRd` (toast del llamador) dispara el fallback INMEDIATO a iframe,
    // SIN pasar por la Fase 2/server-side. Dos casos:
    //   1. (original) audio incompatible por nombre y sin alternativa reproducible.
    //   2. (2026-07-14, a pedido — caso real "La Odisea 2026"): NINGÚN candidato del
    //      pool está cacheado en RD ([RD+]) — todos son [RD download]. La distinción
    //      importa: [RD+] = ya cacheado en ALGÚN LADO de RD → agregarlo a la cuenta es
    //      casi instantáneo (la Fase 2 vale la pena, tiene chance real). [RD download]
    //      = RD tendría que descargarlo DE VERDAD, sin garantía de tiempo ni de éxito
    //      (caso real: 1 solo candidato, 0 seeders, ~5 min de espera total — Fase 2
    //      90s + legacy 9s + intentos de reproducción directa — antes de caer al
    //      iframe de todas formas). Sin nada [RD+] en el pool, ir directo: rdStream.ts
    //      saltea la llamada a `serverResolve` cuando ve esta señal.
    if (!rdId) {
      const noneCachedAnywhere = !pool.some((p) => isCachedStream(p.s));
      if (badAudio || noneCachedAnywhere) {
        console.warn(
          noneCachedAnywhere
            ? '[RD] Ningún candidato cacheado [RD+] — sin chance real de Fase 2, saltando a iframe'
            : '[RD] Sin alternativa disponible — película no cacheada en RD' // líneas ~4899-4900
        );
        unavailableInRd = true;
      }
    }
  }

  return { match, activeBest, activeUrl, activeFilename, rdId, rdDownloadUrl, rdFilesize, unavailableInRd };
}

/**
 * buildSelectedStream — ensambla el resultado final {@link SelectedStream}
 * exactamente como lo hace `rdGetStream` al final (línea ~4907-4917).
 */
/**
 * pickOtroCandidatoAbrible — la siguiente copia cacheada para reintentar cuando el
 * archivo elegido NO SE PUEDE ABRIR (el `<video>` devuelve error, no un timeout).
 *
 * Caso real "Frontier(s)" (2026-10-17, log de la TV): la copia elegida era un MKV y el
 * navegador del televisor la rechazo a los 2 s con error. En el mismo pool habia un MP4
 * con H264 + AC3 que esa TV reproduce directo sin problema, pero quedaba descartado por
 * puntaje y la pelicula terminaba en conversion, cortandose.
 *
 * Se prefiere un CONTENEDOR distinto al que acaba de fallar: si el navegador no pudo con
 * un MKV, reintentar con otro MKV no tiene sentido. Devuelve null cuando no hay nada
 * razonable que probar, y entonces el comportamiento queda igual que antes.
 *
 * La alternativa tampoco puede venir doblada a un idioma ajeno: en reproduccion directa
 * suena la primera pista y nadie la corrige. Caso "Dreamcatcher": la MP4 en ingles tardo
 * 13 s en abrir y el respaldo fue `(English-CZ) PHDTeam .mkv`, que sono en checo. Sin
 * alternativa limpia se va a conversion, donde la pista de audio si se elige.
 */
export function pickOtroCandidatoAbrible(
  elegido: TorrentioStream,
  pool: ScoredStream[],
  idiomaOriginal: string | null = null
): TorrentioStream | null {
  const elegidoEsMkv = isMkv(elegido);
  const alternativa = pool.find(
    (p) =>
      p.s !== elegido &&
      !!p.s.url &&
      isCachedStream(p.s) &&
      isMkv(p.s) !== elegidoEsMkv &&
      !dobladoAIdiomaAjeno(p.s, idiomaOriginal)
  );
  return alternativa ? alternativa.s : null;
}

/**
 * candidatosRespaldo — las copias cacheadas para reintentar, en orden, cuando la elegida
 * no abre. Primero las de otro contenedor y despues las del mismo, cada grupo en el
 * orden del pool. El reproductor verifica cada una con `mediaInfos` antes de usarla.
 *
 * Caso "Dreamcatcher" (2026-11-16): el unico respaldo posible era UN archivo de otro
 * contenedor, elegido por el nombre. La copia que servia, `x265-RARBG.mp4` (hevc + eng
 * aac), nunca se probo por ser MP4 como la que fallo.
 */
export function candidatosRespaldo(
  elegido: TorrentioStream,
  pool: ScoredStream[],
  idiomaOriginal: string | null = null,
  max = 6
): string[] {
  const elegidoEsMkv = isMkv(elegido);
  const sirven = pool.filter(
    (p) =>
      p.s !== elegido &&
      !!p.s.url &&
      p.s.url !== elegido.url &&
      isCachedStream(p.s) &&
      !esContenedorNoWeb(p.s) &&
      !dobladoAIdiomaAjeno(p.s, idiomaOriginal) &&
      // Mismo tope que la clase A: archivos enormes no arrancan a tiempo en la TV.
      getGb(p.s) <= 20
  );
  const otroContenedor = sirven.filter((p) => isMkv(p.s) !== elegidoEsMkv);
  const mismoContenedor = sirven.filter((p) => isMkv(p.s) === elegidoEsMkv);
  return [...otroContenedor, ...mismoContenedor].slice(0, max).map((p) => p.s.url as string);
}

export function buildSelectedStream(params: {
  best: TorrentioStream;
  withUrl: TorrentioStream[];
  /** Pool ordenado, para poder ofrecer una alternativa si el archivo no abre. */
  pool?: ScoredStream[];
  resolvedUrl: string;
  streamFilename: string;
  infoHash: string;
  imdbId: string | null;
  /** Idioma original segun TMDB, para que la alternativa no salga doblada a otro idioma. */
  idiomaOriginal?: string | null;
  active: ActiveStreamMatch & {
    rdId: string | null;
    rdDownloadUrl: string | null;
    rdFilesize: number;
    unavailableInRd: boolean;
  };
}): SelectedStream {
  // NOTA — `streamFilename` se recibe en `params` (preserva la firma/orden de
  // argumentos del `.then(...)` original, línea ~7826) pero NUNCA se lee aquí
  // en el ensamblado final: el original también solo usa `activeFilename`
  // (semilla = `streamFilename`, ya resuelta en `resolveActiveStream`/`active`)
  // — se omite del destructuring para no disparar `noUnusedLocals`/TS6133.
  const { best, withUrl, pool, resolvedUrl, infoHash, imdbId, active } = params;
  const bestFinal = active.activeBest;
  const resolvedUrlFinal = active.activeUrl;
  const streamFilenameFinal = active.activeFilename;

  const streamHasAAC = hasAAC(bestFinal);
  let finalUrl: string | null = resolvedUrlFinal !== bestFinal.url ? resolvedUrlFinal : (bestFinal.url || resolvedUrl);
  const finalHash = extractInfoHash(bestFinal) || infoHash || '';
  const fallbackUrl = pickFallbackUrl(best, withUrl);
  const otroAbrible = pool ? pickOtroCandidatoAbrible(active.activeBest, pool, params.idiomaOriginal ?? null) : null;

  // GUARD anti-basura final: si el stream que quedó elegido es un sample/test
  // (no se encontró alternativa real), NO entregar su URL → evita que se
  // reproduzca directo (caso "Scary Movie"). El camino server-side (rd-stream,
  // que elige el archivo MÁS GRANDE del torrent) o el iframe toman el control.
  const finalIsJunk = isJunkStream(bestFinal);
  if (finalIsJunk) {
    console.warn('[RD] Stream final es basura/sample — URL anulada para no reproducir basura:', streamFilenameFinal);
    finalUrl = null;
  }

  // Líneas ~4915-4916 — logs de diagnóstico finales (preservados 1:1)
  // La URL que arma Torrentio lleva la CLAVE de Real-Debrid en la ruta. En el
  // registro del reproductor (que en la TV se espeja a una function para poder
  // leerlo) no tiene nada que hacer: se reemplaza por puntos. Lo que sirve para
  // diagnosticar es el nombre del archivo y el dominio, que quedan igual.
  console.warn(
    '[RD] Resultado final → url:',
    sinClaveRd(finalUrl),
    '| rdId:',
    active.rdId,
    '| isX265:',
    isX265(bestFinal),
    '| hasAAC:',
    streamHasAAC
  );
  console.warn('[RD] infoHash:', finalHash || '(no encontrado)');

  return {
    url: finalUrl || null,
    rdId: active.rdId,
    isX265: isX265(bestFinal),
    fallbackUrl,
    imdbId,
    streamFilename: streamFilenameFinal || null,
    hasAAC: streamHasAAC,
    rdDownloadUrl: active.rdDownloadUrl,
    rdFilesize: active.rdFilesize,
    infoHash: finalHash,
    unavailableInRd: active.unavailableInRd,
    hasLatinoTag: hasLatino(bestFinal),
      /** Otra copia cacheada, en distinto contenedor, para reintentar si el archivo no abre. */
    altOpenableUrl: otroAbrible?.url || null,
    respaldos: pool ? candidatosRespaldo(active.activeBest, pool, params.idiomaOriginal ?? null) : [],
};
}

/**
 * selectBestStream — punto de entrada principal: dado un array de streams de
 * Torrentio (ya con `.url` resueltos), devuelve el `best` elegido + datos
 * derivados, SIN tocar red (eso lo hace rd.service.ts en una capa superior).
 *
 * Esta es la función que se debe testear con los casos reales documentados
 * (Padrino, Alien, Punisher).
 */
export function selectBestStream(
  streams: TorrentioStream[],
  isTv = false,
  idiomaOriginal: string | null = null
): {
  best: TorrentioStream | null;
  withUrl: TorrentioStream[];
  scored: ScoredStream[];
  pool: ScoredStream[];
  fallbackUrl: string | null;
  streamFilename: string;
  infoHash: string;
} {
  const { withUrl, scored, pool } = rankStreams(streams, isTv, idiomaOriginal);
  const best = pool[0]?.s || withUrl[0] || streams[0] || null;

  if (!best || !best.url) {
    console.warn('[RD] No se encontró stream válido'); // línea ~4790
    return { best: null, withUrl, scored, pool, fallbackUrl: null, streamFilename: '', infoHash: '' };
  }

  // Líneas ~4792-4799 — logs de diagnóstico de la selección (preservados 1:1)
  if (scored.length < withUrl.length) {
    console.warn('[RD] Descartados', withUrl.length - scored.length, 'streams por idioma incompatible');
  }
  const detectedLang = hasSpa(best) ? '🇪🇸 SPA' : hasEng(best) ? '🇬🇧 ENG' : '⚠️ otro';
  console.warn(
    '[RD] Stream elegido — name:', best.name || '—',
    '| lang:', detectedLang, '| score:', pool[0]?.pts,
    '| gb:', getGb(best).toFixed(1),
    '| H264:', hasH264(best), '| AAC:', hasAAC(best)
  );

  // DIAG temporal (2026-07-12, a pedido) — ranking completo de los primeros 10 candidatos
  // (no solo el elegido), para poder auditar si el algoritmo eligió bien SIN reconstruir el
  // cálculo a mano cada vez. Muestra si cada uno es Direct Play real (fluido) o no.
  console.warn(
    '[RD] Ranking (top 10):',
    pool.slice(0, 10).map((p, i) => ({
      i,
      pts: p.pts,
      directPlay: isDirectPlayEligible(p.s),
      gb: getGb(p.s).toFixed(1),
      filename: extractFilename(p.s) || p.s.name,
    }))
  );

  const fallbackUrl = pickFallbackUrl(best, withUrl);
  const streamFilename = extractFilename(best);
  const infoHash = extractInfoHash(best);

  return { best, withUrl, scored, pool, fallbackUrl, streamFilename, infoHash };
}
