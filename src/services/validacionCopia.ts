/**
 * validacionCopia — la unica validacion de una copia con sus pistas reales (mediaInfos
 * de RD). La usan todos los caminos del reproductor: la copia elegida, los respaldos y
 * la copia que entrega el servidor. Antes cada camino revisaba cosas distintas, y por el
 * que no revisaba el audio se colo el capitulo en frances de "El Instituto" (T1E4).
 *
 * Reglas (las del usuario, en este orden):
 *   1. video que el equipo muestra (no mpeg4 de .avi, no HEVC donde no hay soporte)
 *   2. la pista que va a sonar se puede decodificar en el equipo
 *   3. hay alguna pista en un idioma que sirve
 *   4. la pista que corresponde es la primera (si no, hay que poder cambiarla)
 * Idioma: latino → (pelicula española: su español) → idioma original → ingles. Una
 * pista "Spanish" sin aclarar solo cuenta como latina si el nombre de la copia lo dice.
 */
import {
  type MediaInfos,
  videoCodecUnplayableInBrowser,
  videoNeedsHevcSupport,
  pistaQueDebeSonarSeOye,
  sinPistaEnIdiomaAceptable,
  posicionAudioPreferida,
  firstAudioTrackIsSpanish,
  hasNativeDecodableAudio,
} from './mediaInfos';

export type VeredictoCopia =
  | 'ok'
  | 'video-no-se-muestra'
  | 'hevc-no-soportado'
  | 'audio-no-se-oye'
  | 'sin-idioma-aceptable'
  | 'pista-correcta-no-es-la-primera';

export interface EquipoReproduccion {
  /** Decodifica AC3/EAC3 en reproduccion directa (medido en la TV). */
  ac3: boolean;
  /** Muestra HEVC en reproduccion directa. */
  hevc: boolean;
}

export interface ResultadoValidacion {
  veredicto: VeredictoCopia;
  /** Indice de la pista que corresponde escuchar (-1 si ninguna sirve). */
  indice: number;
  totalPistas: number;
  /** La pista que corresponde es español (latino, o el de una pelicula española). */
  esEspanol: boolean;
  /** Datos sueltos que el reproductor ya usaba; null cuando RD no informa. */
  audioSeOye: boolean | null;
  esHevc: boolean | null;
  videoNoSeMuestra: boolean;
  primeraEsEspanol: boolean | null;
  /** Alguna pista se oye en el equipo (criterio viejo, solo para el log). */
  algunaPistaSeOye: boolean | null;
  /** Ninguna pista esta en un idioma que sirva, con independencia del audio. */
  sinIdiomaAceptable: boolean;
}

const LATINO_EN_NOMBRE_RE = /\blatino\b|\blat\b|dual.?lat|\blatam\b|cinecalidad|🇲🇽|🇦🇷|🇨🇴/i;

/** ¿El nombre de la copia dice que su español es latino (y no castellano)? */
export function nombreDiceLatino(nombre: string | null | undefined): boolean {
  const n = nombre || '';
  return LATINO_EN_NOMBRE_RE.test(n) && !/castellano/i.test(n);
}

export function validarCopia(
  info: MediaInfos,
  ctx: { idiomaOriginal: string | null | undefined; nombreCopia: string | null | undefined; equipo: EquipoReproduccion }
): ResultadoValidacion {
  const latino = nombreDiceLatino(ctx.nombreCopia);
  const pref = posicionAudioPreferida(info, ctx.idiomaOriginal, latino);
  const esHevc = videoNeedsHevcSupport(info);
  const videoNoSeMuestra = videoCodecUnplayableInBrowser(info);
  const audioSeOye = pistaQueDebeSonarSeOye(info, ctx.idiomaOriginal, ctx.equipo.ac3, latino);
  const sinIdiomaAceptable = sinPistaEnIdiomaAceptable(info, ctx.idiomaOriginal, latino);
  const base = {
    sinIdiomaAceptable,
    indice: pref.indice,
    totalPistas: info.audio.length,
    esEspanol: pref.esEspanol,
    audioSeOye,
    esHevc,
    videoNoSeMuestra,
    primeraEsEspanol: firstAudioTrackIsSpanish(info),
    algunaPistaSeOye: hasNativeDecodableAudio(info, ctx.equipo.ac3),
  };
  const veredicto: VeredictoCopia = videoNoSeMuestra
    ? 'video-no-se-muestra'
    : esHevc === true && !ctx.equipo.hevc
      ? 'hevc-no-soportado'
      : audioSeOye === false
        ? 'audio-no-se-oye'
        : sinIdiomaAceptable
          ? 'sin-idioma-aceptable'
          : pref.indice > 0
            ? 'pista-correcta-no-es-la-primera'
            : 'ok';
  return { veredicto, ...base };
}

/** Lo que el usuario pidio ver: la pelicula, o la serie con su temporada y capitulo. */
export interface ObraPedida {
  tipo: 'movie' | 'tv';
  temporada?: number | null;
  episodio?: number | null;
  /** Duracion de TMDB en minutos; 0 o ausente si no se conoce. */
  runtimeMin?: number | null;
}

// Por debajo de esta fraccion de la duracion de TMDB no es el titulo: es una muestra,
// un archivo cortado o el video de aviso que entrega el enlace mientras RD lo agrega.
const FRACCION_MINIMA_DE_DURACION = 0.4;

/**
 * motivoOtroEpisodioPorNombre — el nombre del archivo dice otro capitulo. Devuelve el
 * motivo, o '' si coincide o si el nombre no dice capitulo.
 */
export function motivoOtroEpisodioPorNombre(nombre: string | null | undefined, pedido: ObraPedida): string {
  if (pedido.tipo !== 'tv' || !pedido.temporada || !pedido.episodio || !nombre) return '';
  const marca = marcaEpisodio(nombre);
  const buscada = `${pedido.temporada}x${pedido.episodio}`;
  return marca && marca !== buscada ? `el nombre dice ${marca}, se pidió ${buscada}` : '';
}

/**
 * motivoOtraObra — lo que Real-Debrid informa del archivo contradice lo pedido: otra
 * temporada u otro capitulo, o una duracion que no puede ser la del titulo. Devuelve el
 * motivo, o '' si cuadra o si RD no da el dato. Caso Crystal Lake (2026-12-27): se
 * pidio el E05 y se validaron las pistas del E04.
 */
export function motivoOtraObra(info: MediaInfos, pedido: ObraPedida): string {
  if (pedido.tipo === 'tv' && pedido.temporada && pedido.episodio && info.temporada && info.episodio) {
    if (info.temporada !== pedido.temporada || info.episodio !== pedido.episodio) {
      return `RD dice que es ${info.temporada}x${info.episodio}, se pidió ${pedido.temporada}x${pedido.episodio}`;
    }
  }
  const esperadoSec = (pedido.runtimeMin || 0) * 60;
  if (esperadoSec > 0 && info.durationSec > 0 && info.durationSec < esperadoSec * FRACCION_MINIMA_DE_DURACION) {
    return `dura ${Math.round(info.durationSec / 60)} min y el título ${Math.round(esperadoSec / 60)} min`;
  }
  return '';
}

/** Temporada y capitulo de un nombre de archivo ("S01E05", "s1.e5" o "1x05") como "1x5", o null. */
export function marcaEpisodio(nombre: string): string | null {
  const m = nombre.match(/s(\d{1,2})[ ._-]?e(\d{1,3})(?!\d)/i) || nombre.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  return m ? `${Number(m[1])}x${Number(m[2])}` : null;
}
