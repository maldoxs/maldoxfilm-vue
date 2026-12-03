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
