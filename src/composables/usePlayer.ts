/**
 * usePlayer — orquestación de la carga de la fuente Real-Debrid del
 * reproductor: HEVC directo, transcode (DASH/HLS), watchdogs, fallback de
 * fuentes y selector de pista en español.
 *
 * Capa de ORQUESTACIÓN sobre `services/playback.ts` (decisiones puras, ya
 * testeadas) + `services/rdStream.ts` (resolución de stream RD) +
 * `services/realdebrid.ts` (transcode/probing). Reemplaza el bloque
 * `if(_activeSrcIdx === RD_SRC_IDX){ rdGetStream(...).then(...) }` completo
 * de `loadPlayerSource` (líneas ~7824-8186 de assets/index.html) — la rama
 * MÁS COMPLEJA de todo el reproductor (HEVC nativo → transcode DASH/Shaka →
 * transcode HLS/hls.js → fallback x265 → play directo, cada uno con sus
 * watchdogs y timelines de mensajes).
 *
 * ⚠️ Esta capa toca DOM (`<video>`, scripts CDN de hls.js/Shaka),
 * `MediaSource`, red (RD transcode/HEAD probes) y `setTimeout` reales — no es
 * testeable con Vitest puro. TODA decisión ("¿hay audio incompatible?",
 * "¿qué mensaje toca a los X ms?", "¿cuál es la URL de la pista en
 * español?") ya vive en `services/playback.ts` con 18 tests; aquí solo se
 * ENCADENAN esas decisiones sobre el DOM real, preservando el ORDEN EXACTO
 * y los mismos guards de `_playerGen`/`isStale`.
 *
 * GANANCIA REAL vs el original: el árbol de 6 niveles de `if/else` anidados
 * (HEVC → rdId → DASH/HLS → x265 fallback → directo) se vuelve una cascada
 * lineal de funciones `async` con early-returns — cada rama es una función
 * nombrada en vez de un bloque anónimo de 80 líneas.
 */

import { ref, type Ref } from 'vue';
import {
  detectHevcSupport,
  detectAc3Support,
  applyPreferredAudioTrack,
  type AudioTrackListLike,
  checkBadAudioForDirectPlay,
  isDualLatFilename,
  MIN_VALID_DURATION_SEC,
  HEVC_DIRECT_PLAY_TIMEOUT_MS,
  BLOCKED_MESSAGE_WAIT_MS,
  SPANISH_TRACK_CANDIDATES,
  buildSpanishTrackUrl,
  buildDashBaseUrl,
  buildLoadingMessageTimeline,
  PLAYBACK_STARTED_THRESHOLD_SEC,
  SHAKA_WATCHDOG_MS,
  HLS_WATCHDOG_MS,
  HLS_CONFIG,
  isDashManifest,
  type MediaSourceLike,
} from '../services/playback';
import { pickHlsFallbackFromTranscode, pickDashUrlFromTranscode } from '../services/realdebrid';
import { parseMediaInfos, pickSpanishAudioToken } from '../services/mediaInfos';
import {
  resolveTpipeline,
  resolveRawToRdId,
  pingSeek,
  buildMpdUrl,
  waitForSegmentAt,
  pickBestAudio,
  type TpipelineResolveResult,
} from '../services/rd-t-pipeline';
import type { RealDebridClient } from '../services/realdebrid';
import {
  validarCopia,
  nombreDiceLatino,
  motivoOtraObra,
  motivoOtroEpisodioPorNombre,
  type ObraPedida,
} from '../services/validacionCopia';
import type { RdStreamResolver } from '../services/rdStream';
import { usePlayerStore } from '../stores/player';
import { debeQuedarEnPausa, olvidarPausaDelUsuario, pausaDelUsuarioDesde } from '../services/pausaUsuario';
import type { SelectedStream } from '../types';

/**
 * languageDisplayName — nombre legible en español de un código ISO-639-1 (ej.
 * "no" → "noruego"). Usa `Intl.DisplayNames` (soportado en todos los
 * navegadores modernos, incluidas Smart TV recientes); si falla o no está
 * disponible, cae al código tal cual en vez de romper el toast.
 */
export function languageDisplayName(code: string): string {
  try {
    return new Intl.DisplayNames(['es'], { type: 'language' }).of(code) || code;
  } catch {
    return code;
  }
}

// Watchdog del cambio de pista de audio del panel ⚙️ — preserva el `90000`
// literal de `spSwitchAudio` (línea ~4378): si el transcode en frío de la
// nueva pista no arranca en 90s, revierte a la anterior.
const AUDIO_SWITCH_WATCHDOG_MS = 90000;

// ── Recuperación de stall a MITAD de reproducción ───────────────────────────
// El watchdog original (`SHAKA_WATCHDOG_MS`) solo vigila el ARRANQUE. Si pausás
// varios minutos, las URLs de streaming de RD caducan y al volver Shaka deja de
// avanzar → la peli "se pega". Esto vigila que `currentTime` avance mientras
// está en play y, si se traba, recarga el DASH actual desde la posición.
const STALL_CHECK_INTERVAL_MS = 2000; // cada cuánto se revisa el avance
const STALL_RECOVER_MS = 8000; // sin avanzar (en play) este tiempo → recuperar
const STALL_RECOVER_SEEK_MS = 4500; // tras un seek (adelantar/retroceder), recuperar más rápido
const SEEK_RECENT_WINDOW_MS = 20000; // ventana en la que un stall cuenta como "post-seek"
// Seek trabado SIN buffer: cuánto esperar antes de volver a posición reproducible.
// CERCA del punto actual → RD puede extender el transcode unos segundos → más paciencia.
// LEJOS (minutos) → RD no tiene ese tramo y no lo va a generar → desistir rápido.
const NEAR_SEEK_SEC = 120; // distancia (s) hasta la que un seek se considera "cercano"
// SEEK_FREEZE_NEAR_MS: 12000 → 45000 (2026-07-13, bug real confirmado con log del usuario).
// Caso: "Continuar viendo" en una peli SIN caché previo (rdId null → cae al transcode
// server-side, secuencial, NO al pipeline /t/) — el seek automático al minuto guardado
// (ej. 0:57) ocurre 500ms después de montar, cuando RD recién empieza a transcodear DESDE
// CERO. Con 12s de paciencia, RD casi nunca llega a tiempo transcodeando secuencialmente
// hasta el minuto guardado → se rendía y "volvía" (el toast "Esa parte aún no está lista").
// 45s le da margen real para que RD alcance ese punto antes de desistir. Solo afecta este
// camino lento (server-side); Direct Play resuelve el seek casi instantáneo (HTTP Range) y
// rara vez entra siquiera en esta ventana de espera.
const SEEK_FREEZE_NEAR_MS = 45000; // paciencia para seek cercano (dar tiempo a RD)
const SEEK_FREEZE_FAR_MS = 5000; // seek lejano → volver rápido (no se va a poder)
// (NOTA: ya NO recargamos el manifest en el seek — RD no expone un mecanismo de seek
// replicable desde la API pública; recargar mataba el player. El seek lo maneja Shaka nativo.)
const STALL_BACKOFF_MS = 8000; // por cada recuperación previa, esperar este extra (dar tiempo al transcoder)

const MAX_STALL_RECOVERIES = 4; // recuperaciones sin éxito → cambiar de fuente (con backoff, ~más paciencia)
/**
 * DIRECT_PLAY_MAX_WAIT_MS — tope duro del intento de Direct Play. Mientras el navegador
 * reporte que está bajando data se le renueva el plazo de `HEVC_DIRECT_PLAY_TIMEOUT_MS`;
 * esto acota el total para que un archivo que no abre nunca no cuelgue el arranque.
 * Ver la nota en `tryHevcDirectPlay`.
 */
const DIRECT_PLAY_MAX_WAIT_MS = 30000;

/**
 * DIRECT_PLAY_MAX_WAIT_TV_MS — el mismo tope, pero en TV (2026-10-17).
 *
 * Caso real "Frontier(s)" (MKV de 3,2 GB con DTS): en escritorio el `<video>` abrio el
 * archivo en 3,5 s y reprodujo directo; en la TV no llego a tiempo, se abandono el
 * intento y cayo a conversion, que es lo unico que se pausa. Esperar mas solo cuesta
 * un arranque mas lento; rendirse cuesta que toda la pelicula se corte, asi que en TV
 * el intercambio favorece la paciencia.
 *
 * No afloja el corte rapido: el plazo se renueva SOLO mientras el navegador reporte que
 * esta bajando datos (`progress`). Si no llega nada, se aborta a los
 * `HEVC_DIRECT_PLAY_TIMEOUT_MS` de siempre, sin importar este tope.
 */
const DIRECT_PLAY_MAX_WAIT_TV_MS = 45000;

/**
 * ESPERA_COPIA_VERIFICADA_TV_MS — espera hasta el primer dato, en TV, para una copia
 * cuyo audio y video ya confirmo Real-Debrid. Sin esa confirmacion rige la de siempre.
 */
const ESPERA_COPIA_VERIFICADA_TV_MS = 25000;

/** Momento del ultimo boton, tecla o toque del usuario, para el diagnostico de pausas. */
let ultimoGestoUsuario = 0;
let gestosEnganchados = false;
/** Se engancha una sola vez por pagina, aunque el reproductor se abra muchas veces. */
function engancharGestosUsuario() {
  if (gestosEnganchados || typeof document === 'undefined') return;
  gestosEnganchados = true;
  const anotarGesto = () => {
    ultimoGestoUsuario = Date.now();
  };
  for (const ev of ['keydown', 'pointerdown', 'touchstart']) {
    document.addEventListener(ev, anotarGesto, { capture: true, passive: true });
  }
}

/** Por que se abandono el ultimo intento de reproduccion directa (para avisar en pantalla). */
let motivoFalloDirecto = '';

/**
 * Duracion que deberia tener lo que se abre, en segundos: la que RD informo del archivo
 * validado o, sin ese dato, la de TMDB. 0 si no se conoce. Un video que dura menos de la
 * mitad no es el titulo y se descarta al abrir.
 */
let duracionEsperadaSec = 0;

// ── LATIDO (heartbeat) continuo de RD (2026-07-12) ───────────────────────────
// EVIDENCIA: en la pestaña de red del reproductor OFICIAL de RD, el player manda
// `streaming/ping/{mediaId}/{pos}` cada ~6-10s DE FORMA CONTINUA (no solo al saltar) →
// le avisa a RD "sigo mirando ACÁ, seguí generando por delante". Nuestro código solo
// pingueaba en momentos puntuales → RD, sin el latido esperado, podía bajar el ritmo de
// generación (la barra gris se frenaba). Ahora replicamos ese latido: ping cada
// HEARTBEAT_MS mientras el /t/ esté activo (reproduciendo O en pausa — así la gris sigue
// cargando en pausa). Es un GET liviano: no toca Shaka ni el <video>.
const HEARTBEAT_MS = 6000; // cada cuánto avisar a RD la posición (imita al player oficial)

// ── PACIENCIA EXTRA EN TV (2026-07-10) ───────────────────────────────────────
// Diagnóstico: en TV el decoder es más débil y RD genera los segmentos /t/ más lento →
// el video se traba más seguido y por más tiempo que en desktop. Con el umbral de desktop
// (STALL_RECOVER_MS = 8s) el monitor de stall DESTRUÍA y recreaba Shaka (`_shakaLoad`) en
// CADA bache normal de RD → readyState cae a 0 (pantalla NEGRA, ver logs `ready=0`), se
// tira el buffer, y tras 4 intentos recarga TODO desde cero ("reconectando con el servidor"
// en loop). En desktop esto casi nunca dispara (segmentos rápidos) → por eso se pega en TV
// y no en desktop. El teardown pelea contra la paciencia que Shaka YA tiene (timeout de 60s
// por segmento, ver streamingCfg). Se le da a la TV mucha más paciencia ANTES del teardown
// destructivo: que ESPERE el segmento como hace el player oficial de RD, en vez de
// reiniciarse. El teardown sigue existiendo, pero solo para trabas de verdad largas (sesión
// muerta tras pausa larga), no para el goteo normal de RD.
const STALL_RECOVER_MS_TV = 25000; // TV: 25s en play sin avanzar antes de recuperar (vs 8s desktop)
const STALL_RECOVER_SEEK_MS_TV = 12000; // TV: 12s tras un seek antes de recuperar (vs 4.5s desktop)

// ── PRE-CACHEO Direct Play (#5) ──────────────────────────────────────────────
// Mientras reproduce el transcode, sondea a RD si ya cacheó el MP4/H264/AAC; al
// quedar listo, cambia a Direct Play (seek perfecto). Sondeo espaciado para no
// martillar la API de RD (rate limit 250/min) y dar tiempo a la descarga.

// ── Carga dinámica de hls.js / Shaka Player (líneas ~3884-3937) ─────────────
// Se preserva el patrón "singleton + polling" del original: solo un <script>
// se inyecta a la vez, los llamadores concurrentes esperan al mismo callback.
const SCRIPT_LOAD_TIMEOUT_MS = 15000; // si el CDN no responde en 15s, desistir (antes colgaba para siempre)

/**
 * playNoBlock — BUG encontrado en TV vía badge de diagnóstico (2026-07-06): en el pipeline
 * /t/, tras `_shakaLoad` cargar bien el manifest (confirmado, checkpoint "9 shakaLoad OK"),
 * `await video.play().catch(()=>{})` se quedaba COLGADO PARA SIEMPRE en esa TV — la promesa
 * de `.play()` nunca se resuelve NI rechaza (motor viejo/webOS no cumple el spec estándar).
 * Como `video.play()` YA dispara la reproducción real en cuanto se llama (efecto colateral
 * inmediato, no depende de que la promesa se resuelva), esperarla es innecesario y
 * peligroso. Esta función corre `.play()` pero NUNCA bloquea más de `timeoutMs`: si la
 * promesa no se resuelve a tiempo, sigue igual (la reproducción ya se disparó del lado del
 * navegador). NO cambia nada en navegadores donde `.play()` sí resuelve rápido (Direct Play
 * no usa esta función — solo /t/, que es donde se confirmó el cuelgue).
 */
function playNoBlock(video: HTMLVideoElement, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    video.play().then(done, done);
    setTimeout(done, timeoutMs);
  });
}

let _hlsLoading = false;
function loadHlsIfNeeded(): Promise<void> {
  return new Promise((resolve, reject) => {
    const w = window as unknown as { Hls?: unknown };
    if (w.Hls) return resolve();
    if (_hlsLoading) {
      const t = setInterval(() => {
        if (w.Hls) {
          clearInterval(t);
          resolve();
        }
      }, 60);
      return;
    }
    _hlsLoading = true;
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.4.12/hls.min.js';
    // ⚠️ SEGURIDAD — Subresource Integrity: el original cargaba este script de
    // un CDN de terceros SIN verificación de integridad — si cdnjs sufriera un
    // compromiso/MITM, el script ejecutaría con privilegios completos de la
    // página (podría exfiltrar el token RD, leer localStorage, etc. — la
    // superficie de ataque de cadena de suministro más peligrosa de toda la
    // app). Se agrega el hash SRI publicado oficialmente por cdnjs para esta
    // versión exacta (1.4.12) — verificado contra https://api.cdnjs.com — de
    // forma que el navegador rechace cualquier respuesta que no coincida byte
    // a byte. No cambia ningún comportamiento funcional.
    s.integrity = 'sha512-livj3YhgdqpYdRFIbB6vkXJYGrCURfkc19oK1WZWW2RfIaxFYfsWEiu1VysTT4VuodWvYL2Irbb5kv67I1g6Qg==';
    s.crossOrigin = 'anonymous';
    // BUG encontrado (2026-07-05): sin 'onerror' ni timeout, si el CDN no responde (red
    // distinta/más lenta en TV vs desktop) la Promise NUNCA se resolvía ni rechazaba → el
    // reproductor quedaba colgado para siempre "cargando". Ahora rechaza a los 15s o si el
    // <script> falla, y el llamador (con su propio try/catch) cae al respaldo.
    const timeout = setTimeout(() => {
      _hlsLoading = false;
      reject(new Error('HLS.js CDN timeout (15s)'));
    }, SCRIPT_LOAD_TIMEOUT_MS);
    s.onload = () => {
      clearTimeout(timeout);
      resolve();
    };
    s.onerror = () => {
      clearTimeout(timeout);
      _hlsLoading = false;
      reject(new Error('HLS.js CDN script error'));
    };
    document.head.appendChild(s);
  });
}

let _shakaLoading = false;
function loadShakaIfNeeded(): Promise<void> {
  return new Promise((resolve, reject) => {
    const w = window as unknown as { shaka?: { polyfill: { installAll(): void } } };
    if (w.shaka) return resolve();
    if (_shakaLoading) {
      const t = setInterval(() => {
        if (w.shaka) {
          clearInterval(t);
          resolve();
        }
      }, 60);
      return;
    }
    _shakaLoading = true;
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/shaka-player/4.7.6/shaka-player.compiled.js';
    // ⚠️ SEGURIDAD — mismo razonamiento de Subresource Integrity que en
    // `loadHlsIfNeeded`: hash SRI oficial de cdnjs para shaka-player 4.7.6,
    // verificado contra https://api.cdnjs.com.
    s.integrity = 'sha512-085ivZ5s6z+Qk9InxYMJoXF6JuMRfnTJGpeOph6TKmgsnkqxMhcauQIWINE6FnBt/KJBvcx7JjRAXc+ZvNJuyQ==';
    s.crossOrigin = 'anonymous';
    // Mismo fix que loadHlsIfNeeded (2026-07-05): timeout + onerror para no colgar la
    // Promise para siempre si el CDN no responde (candidato principal de "TV se queda
    // cargando, desktop anda bien" — desktop ya lo tenía cacheado de tanto probar hoy).
    const timeout = setTimeout(() => {
      _shakaLoading = false;
      reject(new Error('Shaka CDN timeout (15s)'));
    }, SCRIPT_LOAD_TIMEOUT_MS);
    s.onload = () => {
      clearTimeout(timeout);
      w.shaka!.polyfill.installAll();
      resolve();
    };
    s.onerror = () => {
      clearTimeout(timeout);
      _shakaLoading = false;
      reject(new Error('Shaka CDN script error'));
    };
    document.head.appendChild(s);
  });
}

// ── Shaka Player — instancia única (líneas ~3901-3937) ──────────────────────
// Variables de módulo (no `ref`): son punteros a instancias de terceros, no
// estado reactivo de UI — exactamente lo que eran en el original (`var _shakaPlayer`).
let _shakaPlayer: ShakaPlayerLike | null = null;
// NOTA — el original también declaraba `_shakaCurrentUrl` ("URL actual (para
// cast)", línea ~3902) pero NUNCA la leía en ningún punto del archivo: era
// vestigial (probablemente para una integración de cast que no llegó a
// implementarse). JS no se queja de variables solo-escritas; TS sí
// (`noUnusedLocals`/TS6133) — se omite aquí por ser muerta en el original
// también, no porque se haya quitado funcionalidad real.

interface ShakaPlayerLike {
  attach(video: HTMLVideoElement): Promise<void>;
  destroy(): Promise<void> | void;
  addEventListener(ev: string, cb: (e: { detail?: { code?: number } }) => void): void;
  configure(cfg: unknown): void;
  load(url: string, startTime?: number | null): Promise<void>;
}

// PERF/MEMORIA — TV y móviles de poca RAM se "pegan" si Shaka acumula un buffer
// grande de un stream de alta tasa. Detección self-contained (no toca el resto):
// `navigator.deviceMemory` ≤ 4 GB, o UA de móvil/TV. Solo se usa para RECORTAR el
// `bufferBehind` (video ya reproducido que Shaka guarda para rebobinar — pura RAM,
// sin riesgo de stutter); en desktop NO se toca nada (defaults de Shaka).
function isLowMemoryDevice(): boolean {
  try {
    const mem = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
    if (typeof mem === 'number' && mem > 0 && mem <= 4) return true;
    const ua = navigator.userAgent || '';
    return /Mobi|Android|iPhone|iPad|iPod|SmartTV|SMART-TV|Tizen|Web0S|webOS|NetCast|HbbTV|BRAVIA|AFT/i.test(ua);
  } catch {
    return false;
  }
}

async function _shakaLoad(video: HTMLVideoElement, url: string, startTime?: number, preferredAudioLang?: string) {
  if (_shakaPlayer) {
    try {
      await _shakaPlayer.destroy();
    } catch {
      /* silenciar — igual que el original */
    }
    _shakaPlayer = null;
  }
  // ⚠️ El constructor es `shaka.Player`, NO `shaka` (que es el namespace).
  // Preserva índex.html línea 3920: `var p = new shaka.Player();`.
  const w = window as unknown as { shaka: { Player: new () => ShakaPlayerLike } };
  const p = new w.shaka.Player();
  await p.attach(video);
  _shakaPlayer = p;
  p.addEventListener('error', (e) => {
    const code = e.detail ? e.detail.code : null;
    if (code === 1003) return; // LOAD_INTERRUPTED — normal al cambiar audio/fuente
    console.warn('Shaka error:', code ?? e);
  });
  // ── Config PACIENTE para el transcode on-demand de RD ───────────────────────
  // RD genera los segmentos `.m4s` sobre la marcha: al hacer seek lejano, el request
  // del segmento QUEDA COLGADO hasta que RD lo produce (varios segundos). El player
  // oficial de RD simplemente ESPERA → seek fluido. Con la config mínima anterior
  // (3 intentos, timeout corto) Shaka se rendía y caía al iframe. Ahora reintenta
  // con paciencia (timeout largo, más intentos, backoff) → espera al segmento como
  // hace RD. Es el fix real del "se pega/cae al adelantar" en pelis que transcodean.
  const streamingCfg: Record<string, unknown> = {
    retryParameters: {
      maxAttempts: 6,
      baseDelay: 1000,
      backoffFactor: 1.5,
      fuzzFactor: 0.5,
      timeout: 60000, // 60s por segmento: tiempo para que RD lo genere (request colgado)
      connectionTimeout: 0, // sin límite de conexión (RD long-pollea el segmento)
      stallTimeout: 0,
    },
    // bufferingGoal: 30 → 45 → 90 (2026-07-12, a pedido: "sacarle más ventaja a la gris").
    // Es el TECHO de cuánto colchón puede juntar por delante. Ahora que el latido continuo
    // (heartbeat) mantiene a RD generando (4 min estables confirmados), se sube el techo para
    // aprovechar los momentos en que RD genera >1x y stockpilear más ventaja. NOTA: subir
    // este valor ya empeoró ANTES sin el heartbeat; el contexto ahora es distinto. Si RD está
    // consistentemente <1x, no ayuda (la ventaja se achica igual). Revertir con pre-buffer-90.
    bufferingGoal: 90,
    rebufferingGoal: 2,
    bufferBehind: isLowMemoryDevice() ? 10 : 30,
    // ── CAUSA RAÍZ de las pausas en /t/ (2026-07-14, análisis profundo) ──────────
    // Shaka descarga segmentos SECUENCIALMENTE por defecto (`segmentPrefetchLimit: 0`,
    // confirmado en la doc oficial: "If 0, the segments will be fetched sequentially").
    // Contra un CDN normal eso da igual — el archivo ya existe. Pero `/t/` de RD GENERA
    // cada segmento BAJO DEMANDA: el ciclo real era pedir 1 → RD lo produce (esperando)
    // → descargar → recién pedir el siguiente. **RD quedaba OCIOSO entre pedidos.**
    //
    // Evidencia medida (log real "Ghost Rider", mismo archivo, mismo servidor):
    //   Pre-buffer (Shaka pide sin freno):        +35s en 20s = 1.75x
    //   Durante reproducción (1 pedido a la vez): 0.42x  ← 4x más lento
    // No era que RD fuera lento: era que lo dejábamos esperando entre requests.
    //
    // Con prefetch en paralelo, N segmentos se piden a la vez → la cola de generación
    // de RD nunca queda vacía. 4 × ~5s de segmento = ~20s de pipeline siempre en vuelo,
    // dentro del límite de 6 conexiones por host del navegador (deja margen para audio).
    // Valor conservador a propósito: si hiciera falta más, subir de a poco midiendo el
    // ratio del `Pre-buffer` en el log, NUNCA a ciegas.
    segmentPrefetchLimit: 4,
  };
  p.configure({ streaming: streamingCfg });
  // BUG real encontrado (log: "El Padrino"): el camino server-side (rd-stream, DASH
  // multi-audio) nunca le decía a Shaka qué pista de audio preferir → tomaba la que el
  // manifest trae por default (a veces inglés, aunque el torrent sea "Dual Audio Español
  // Latino"). Se le pasa la preferencia ANTES de `load()` (Shaka la aplica al armar la
  // selección de variantes).
  if (preferredAudioLang) {
    try {
      p.configure({ preferredAudioLanguage: preferredAudioLang });
    } catch {
      /* noop — no debe romper la carga si el config no aplica */
    }
  }
  await p.load(url, typeof startTime === 'number' && startTime > 0 ? startTime : null);
}

function _shakaDestroy() {
  if (_shakaPlayer) {
    try {
      const r = _shakaPlayer.destroy();
      if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch(() => {});
    } catch {
      /* silenciar */
    }
    _shakaPlayer = null;
  }
}

/**
 * _shakaDetachAndWait — igual que `_shakaDestroy` pero ESPERANDO a que termine.
 *
 * Hace falta antes de asignar `video.src` (Direct Play): mientras Shaka sigue
 * enganchado, el `<video>` tiene un MediaSource attachado y asignarle un `src` normal
 * puede no arrancar nunca — se queda sin disparar `loadedmetadata` y el intento muere
 * por timeout, sin importar que el archivo esté perfecto. `destroy()` de Shaka es
 * asíncrono, así que dispararlo sin esperar deja justamente esa ventana abierta.
 *
 * Nunca lanza ni cuelga: si `destroy()` no resuelve, sigue igual tras un tope corto.
 */
async function _shakaDetachAndWait(timeoutMs = 3000): Promise<void> {
  const p = _shakaPlayer;
  if (!p) return;
  _shakaPlayer = null;
  try {
    const r = p.destroy();
    if (r && typeof (r as Promise<void>).then === 'function') {
      await Promise.race([
        (r as Promise<void>).catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
  } catch {
    /* silenciar — igual que _shakaDestroy */
  }
}

export interface UsePlayerOptions {
  /** Ref al elemento <video> activo. */
  videoRef: Ref<HTMLVideoElement | null | undefined>;
  /** Resuelve el stream RD (IMDB → Torrentio → match en downloads). */
  rdStreamResolver: RdStreamResolver;
  /** Cliente RD — se usa para `fetchTranscode` (probing DASH/HLS). */
  rdClient: RealDebridClient;
  /**
   * ¿Estamos en modo TV? En TV se prefiere H264 1080p (el scoring penaliza HEVC/4K)
   * y se trata HEVC como NO soportado (el navegador de la smart-TV no renderiza el
   * video HEVC por MSE → audio sin imagen). Default false (escritorio/móvil).
   */
  isTv?: () => boolean;
  /**
   * Token de Real-Debrid vigente. Solo se usa para DISTINGUIR el mensaje cuando no
   * hay candidatos: sin token el sintoma es el mismo que "no esta en RD", pero la
   * causa es que falta la variable de entorno. No se usa para nada mas.
   */
  rdToken?: string;
  /** ¿Es anime? Si RD devuelve audio sin ENG/SPA → fallback inmediato a iframe (que trae subs integrados). */
  isAnime?: () => boolean;
  /** Callback: ocultar overlay de carga + arrancar tracking de progreso (equiv. `hideLoadingAndStart`). */
  onStarted: () => void;
  /** Callback: mostrar un toast (equiv. `showToast`). */
  onToast: (msg: string) => void;
  /** Callback: el stream tiene audio nativo en español detectado en DASH (subs OFF por defecto). */
  onNativeSpanishDetected?: () => void;
  /** Callback: stream listo — para inicializar buscador de subtítulos / selector de audio. */
  onStreamReady?: (info: { selected: SelectedStream; hasNativeSpanish: boolean; spanishTrack: string | null }) => void;
  /** Callback: cambiar a la siguiente fuente / reintentar (equiv. `playerState._srcIdx = 0; loadPlayerSource()`). */
  onFallbackToNextSource: () => void;
  /**
   * Callback: arrancó un cambio de pista de audio desde el panel — mostrar el
   * overlay de carga (equiv. a `playerLoading.classList.remove('hidden')`,
   * línea ~4349, dentro de `spSwitchAudio`). `loadingMessage` ya trae el
   * texto correcto ("🇬🇧/🇪🇸 Cargando audio en...").
   */
  onAudioSwitchStart?: () => void;
  /** Callback: terminó (con éxito o no) el cambio de pista — ocultar el overlay (línea ~4370/4382/4420). */
  onAudioSwitchEnd?: () => void;
  /**
   * Callback: la pista de audio cambió con éxito — el llamador decide qué
   * hacer con los subtítulos según el nuevo idioma (preserva el bloque
   * `if(isEng){ if(_subsEnabled...) fetchAndInjectSubtitle(...) } else { box.innerHTML=''; _spUpdateSubRows(false) }`,
   * líneas ~4406-4414): si se pasó a inglés y los subs estaban activos, volver
   * a buscarlos; si se pasó a español (audio nativo), limpiar el overlay.
   */
  onAudioTrackChanged?: (isEng: boolean) => void;
  /** `MediaSource` real (inyectable para tests — por defecto el global). */
  mediaSource?: MediaSourceLike | undefined;
  /**
   * serverCleanup — borra en RD el torrent que `rd-stream` creó para este stream
   * (ADR-004/006), al cerrar el reproductor o cambiar de título. Inyectable y
   * opcional: default no-op para no tocar la red en tests. El llamador real usa
   * `navigator.sendBeacon('/.netlify/functions/rd-cleanup?id=...')`.
   */
  serverCleanup?: (torrentId: string) => void;
}

export interface UsePlayerReturn {
  /** Mensaje vigente del overlay de carga ("📡 Conectando...", "⏱️ 1 minuto...", etc). */
  loadingMessage: Ref<string>;
  /** ¿Hay una carga RD en curso? */
  isLoadingRd: Ref<boolean>;
  /** URL base DASH para el panel de ajustes de audio (o null si no aplica). */
  dashBaseUrl: Ref<string | null>;
  /** Pista de audio activa actualmente (p.ej. 'eng1', 'spa1'). */
  activeTrack: Ref<string>;
  /** Pista en español detectada (o null). */
  spanishTrack: Ref<string | null>;
  /** Carga la fuente RD completa — equivalente al bloque `if(_activeSrcIdx === RD_SRC_IDX)`. */
  loadRdSource(params: { id: string | number; type: 'movie' | 'tv'; season?: number; episode?: number; startPositionSec?: number }): Promise<void>;
  /** Cambia la pista de audio activa en un manifest DASH ya cargado (panel de ajustes). */
  switchAudioTrack(track: string): Promise<void>;
  /** Limpia instancias activas (HLS.js / Shaka) — llamar al cerrar el reproductor. */
  destroy(): void;
  /** ¿Está usando el pipeline /t/? Si true, el seek debe usar tpipelineSeekTo en vez del nativo. */
  isTpipeline: Ref<boolean>;
  /** Duración total (seg) reportada por el pipeline /t/ (para la barra custom). */
  tpipelineDuration: Ref<number>;
  /** Offset del MPD actual (seg) — el tiempo real = offset + video.currentTime. */
  tpipelineOffset: Ref<number>;
  /** ¿Está haciendo seek en el pipeline /t/? Para mostrar freeze-frame + loader. */
  tpipelineSeeking: Ref<boolean>;
  /** Seek del pipeline /t/: recarga el MPD en la posición indicada. */
  tpipelineSeekTo(seconds: number): Promise<void>;
}

export function usePlayer(opts: UsePlayerOptions): UsePlayerReturn {
  const playerStore = usePlayerStore();

  const loadingMessage = ref('');
  const isLoadingRd = ref(false);
  const dashBaseUrl = ref<string | null>(null);
  const activeTrack = ref('eng1');
  const spanishTrack = ref<string | null>(null);

  // ── Pipeline /t/ state ──────────────────────────────────────────────────────
  const isTpipeline = ref(false);
  const tpipelineDuration = ref(0);
  const tpipelineOffset = ref(0);
  const tpipelineSeeking = ref(false);
  let tpipelineState: {
    resolved: TpipelineResolveResult;
    audio: string;
    myGen: number;
  } | null = null;
  let _tSeekTimer: ReturnType<typeof setTimeout> | null = null;
  let _tReloading = false;

  // ── Limpieza de torrents creados en RD (ADR-006) ──────────────────────────
  // Se borran al cerrar el reproductor o al cambiar de título, para que no se
  // acumulen torrents (error 21).
  // Extendido 2026-08-02 (caso real: capturas de la cuenta del usuario con
  // "Doctor Sleep (2019) DC" + 3 archivos extra pegados para siempre): además
  // del torrent del camino legacy server-side, `resolveRawToRdId` (derivación de
  // rdId null) TAMBIÉN crea un torrent nuevo en la cuenta y nada lo borraba.
  // Ahora se acumulan todos los ids creados en la sesión y se borran juntos.
  let currentServerTorrentId: string | null = null;
  const sessionTorrentIds = new Set<string>();
  function cleanupServerTorrent() {
    if (currentServerTorrentId) {
      opts.serverCleanup?.(currentServerTorrentId);
      currentServerTorrentId = null;
    }
    for (const id of sessionTorrentIds) opts.serverCleanup?.(id);
    sessionTorrentIds.clear();
  }

  // ── Recuperación del enlace cortado ─────────────────────────────────────────
  // Los enlaces de Real-Debrid no duran para siempre: con la película en pausa un
  // rato largo, el servidor corta la conexión y el `<video>` emite `error`. Cuando
  // eso pasa, el navegador deja el reproductor en negro y el tiempo en 00:00
  // (medido en la TV el 18-10-2026: pausa de veinte minutos, `error` a los 5422 s
  // de reproducción). Antes de esto, el manejador de `error` solo servía para el
  // intento INICIAL —descartaba la reproducción directa y vaciaba el `<video>`—,
  // así que una caída a mitad de película dejaba la pantalla negra y la única
  // salida era salir del reproductor y volver a entrar.
  type ParametrosCargaRd = {
    id: string | number;
    type: 'movie' | 'tv';
    season?: number;
    episode?: number;
    startPositionSec?: number;
  };
  let ultimaCargaRd: ParametrosCargaRd | null = null;
  /** Última posición conocida: al fallar, el `<video>` ya reporta 0. */
  let ultimaPosicionSeg = 0;
  let escuchaPosicionPuesta = false;
  let recuperacionesEnlace = 0;
  /** Dos intentos: si el enlace nuevo también se corta, el problema es otro. */
  const MAX_RECUPERACIONES_ENLACE = 2;

  function registrarPosicion(video: HTMLVideoElement) {
    if (escuchaPosicionPuesta) return;
    escuchaPosicionPuesta = true;
    video.addEventListener('timeupdate', () => {
      if (video.currentTime > 1) ultimaPosicionSeg = video.currentTime;
    });
  }

  /** Vuelve a resolver el stream y retoma donde estaba. */
  function recuperarEnlaceCortado(segundos: number) {
    if (!ultimaCargaRd) return false;
    if (recuperacionesEnlace >= MAX_RECUPERACIONES_ENLACE) {
      console.warn('[RD] El enlace se cortó de nuevo — no se reintenta más');
      opts.onToast('No se pudo reconectar con el servidor');
      return false;
    }
    recuperacionesEnlace++;
    // Tres segundos antes, para no retomar en mitad de una frase.
    const desde = Math.max(0, Math.floor(segundos - 3));
    const mm = String(Math.floor(desde / 60)).padStart(2, '0');
    const ss = String(Math.floor(desde % 60)).padStart(2, '0');
    console.warn(`[RD] El enlace se cortó durante la reproducción — recargando desde ${mm}:${ss}`);
    opts.onToast('🔄 Reconectando con el servidor...');
    void loadRdSource({ ...ultimaCargaRd, startPositionSec: desde });
    return true;
  }

  // ── Que el enlace no se corte durante una pausa larga ───────────────────────
  // Real-Debrid cierra el enlace cuando nadie lo usa por un rato. Con la película
  // en pausa veinte o treinta minutos, al volver el `<video>` ya no tiene de
  // dónde leer y muere. Antes casi no se notaba porque la mayoría de las
  // películas pasaban por la conversión, que renueva su manifiesto sola; desde
  // que la TV reproduce casi todo en directo, el enlace crudo queda expuesto.
  //
  // La solución es la que usa cualquier reproductor: tocar el enlace cada tanto
  // para que el servidor lo mantenga abierto. Un pedido HEAD no trae contenido,
  // así que no gasta datos ni interfiere con la reproducción.
  let urlDirectaActual: string | null = null;
  let relojMantenerEnlace: ReturnType<typeof setInterval> | null = null;
  let vigilanciaPausaPuesta = false;
  /** Cada dos minutos: por debajo de lo que tarda Real-Debrid en cerrar. */
  const CADA_MANTENER_MS = 120000;

  function detenerMantenerEnlace() {
    if (relojMantenerEnlace) {
      clearInterval(relojMantenerEnlace);
      relojMantenerEnlace = null;
    }
  }

  function vigilarPausa(video: HTMLVideoElement, url: string) {
    urlDirectaActual = url;
    if (vigilanciaPausaPuesta) return;
    vigilanciaPausaPuesta = true;

    video.addEventListener('pause', () => {
      detenerMantenerEnlace();
      if (!urlDirectaActual || video.ended) return;
      console.warn('[RD] En pausa: manteniendo vivo el enlace');
      relojMantenerEnlace = setInterval(() => {
        const u = urlDirectaActual;
        if (!u) return;
        // `no-cors` porque el enlace de Real-Debrid no habilita lectura desde el
        // navegador: no se puede ver la respuesta, pero el pedido igual llega y
        // es lo único que hace falta para que el servidor no cierre.
        void fetch(u, { method: 'HEAD', mode: 'no-cors', cache: 'no-store' }).catch(() => {});
      }, CADA_MANTENER_MS);
    });
    video.addEventListener('play', detenerMantenerEnlace);
    video.addEventListener('ended', detenerMantenerEnlace);
  }

  let activeMsgTimers: ReturnType<typeof setTimeout>[] = [];
  function clearMsgTimers() {
    activeMsgTimers.forEach(clearTimeout);
    activeMsgTimers = [];
  }

  // ── Programa el timeline de mensajes — reemplaza los `_msgsS.map(setTimeout...)`
  // y `_msgs.map(setTimeout...)` (líneas ~7983-7985 y ~8071-8077), unificados
  // porque ambas listas son IDÉNTICAS salvo por `isBadAudio` (ya unificado en
  // `buildLoadingMessageTimeline`).
  function scheduleLoadingMessages(isBadAudio: boolean, hasStarted: () => boolean) {
    const timeline = buildLoadingMessageTimeline(isBadAudio);
    activeMsgTimers = timeline.map(([delay, msg]) =>
      setTimeout(() => {
        if (!hasStarted()) loadingMessage.value = msg;
      }, delay)
    );
  }

  function getMediaSource(): MediaSourceLike | undefined {
    if (opts.mediaSource !== undefined) return opts.mediaSource;
    return typeof MediaSource !== 'undefined' ? (MediaSource as unknown as MediaSourceLike) : undefined;
  }

  // ── Intento de reproducción directa HEVC (líneas ~7878-7913) ────────────
  // Devuelve `true` si reprodujo de verdad (duration > 35s), `false` si falló
  // o no aplica — el llamador decide si continuar al transcode.
  // Solo registro, no decide nada: cuando RD no informa las pistas, la unica forma de
  // saber si una copia suena es preguntarle al navegador cuanto audio decodifico. Antes
  // de actuar sobre esto hay que ver en el log de la TV si lo informa y si cuenta el AC3
  // que la TV decodifica por hardware; si no lo cuenta, cortaria copias que suenan bien.
  function medirAudioDecodificado(video: HTMLVideoElement) {
    setTimeout(() => {
      const v = video as HTMLVideoElement & { webkitAudioDecodedByteCount?: number; webkitVideoDecodedByteCount?: number };
      if (typeof v.webkitAudioDecodedByteCount !== 'number') {
        console.warn('[RD] Medición de audio: este equipo no informa cuánto audio decodificó');
        return;
      }
      const audio = v.webkitAudioDecodedByteCount;
      const imagen = v.webkitVideoDecodedByteCount ?? 0;
      console.warn(
        `[RD] Medición de audio a los 8s: audio ${audio} bytes, video ${imagen} bytes${
          audio === 0 && imagen > 0 ? ' → la imagen avanza y el audio NO' : ''
        }`
      );
    }, 8000);
  }

  async function tryHevcDirectPlay(
    video: HTMLVideoElement,
    streamUrl: string,
    startPositionSec?: number,
    /** Espera hasta el primer dato; por defecto la de siempre. */
    esperaInicialMs: number = HEVC_DIRECT_PLAY_TIMEOUT_MS
  ): Promise<boolean> {
    let played = false;
    await new Promise<void>((resolve) => {
      // ── PACIENCIA MIENTRAS LLEGUE DATA (2026-08-02) ──────────────────────────────
      // Los 10s fijos alcanzaban para un archivo chico, no para uno grande: el `<video>`
      // necesita el índice del MP4 antes de emitir `loadedmetadata`, y en un archivo de
      // ~3 GB servido a ~250 KB/s de arranque eso puede pasar de 10s. Medido el 02-08
      // sobre una copia REAL de RD (`H264.AAC-LAMA.mp4`, 2,92 GB): el archivo estaba
      // perfecto —con faststart y soporte de rangos— y el intento igual se abortaba.
      //
      // Ahora: si el navegador reporta que está bajando data (`progress`), se le renueva
      // el plazo; si no llega NADA, se aborta igual de rápido que antes. Tope duro para
      // no colgar el arranque cuando el archivo simplemente no se puede abrir.
      const esTv = opts.isTv?.() ?? false;
      const topeDuro = Date.now() + (esTv ? DIRECT_PLAY_MAX_WAIT_TV_MS : DIRECT_PLAY_MAX_WAIT_MS);
      let huboDatos = false;
      const desde = Date.now();
      let tmo: ReturnType<typeof setTimeout>;
      // Un intento abandonado no puede reaccionar a los eventos de la copia siguiente:
      // sus oyentes quedan puestos y se disparaban con los metadatos del respaldo.
      let abandonado = false;
      const limpiar = () => {
        clearTimeout(tmo);
        video.removeEventListener('progress', onProgress);
      };
      const abortar = () => {
        if (played) return;
        abandonado = true;
        limpiar();
        const seg = ((Date.now() - desde) / 1000).toFixed(1);
        // Se distinguen los dos motivos, que llevan a arreglos distintos: si NUNCA llego
        // data, el navegador no puede con ese archivo y esperar mas no sirve; si llego
        // pero no alcanzo, el problema es de tiempo y el tope es lo que hay que mover.
        motivoFalloDirecto = huboDatos
          ? `el archivo tardó más de ${seg}s en abrir`
          : 'este reproductor no pudo abrir el archivo';
        console.warn(
          `[RD] Direct Play: sin metadatos tras ${seg}s — ${
            huboDatos ? 'llegaba data pero no alcanzó el tiempo' : 'NUNCA llegó data'
          } — se descarta`
        );
        video.src = '';
        resolve();
      };
      const armar = (ms: number) => {
        clearTimeout(tmo);
        tmo = setTimeout(abortar, ms);
      };
      const onProgress = () => {
        huboDatos = true;
        const restante = topeDuro - Date.now();
        if (restante > 0) armar(Math.min(HEVC_DIRECT_PLAY_TIMEOUT_MS, restante));
      };
      video.addEventListener('progress', onProgress);
      armar(Math.min(esperaInicialMs, topeDuro - Date.now()));
      video.addEventListener(
        'loadedmetadata',
        () => {
          if (abandonado) return;
          limpiar();
          console.warn(`[RD] Direct Play: metadatos en ${((Date.now() - desde) / 1000).toFixed(1)}s`);
          const muyCorto =
            duracionEsperadaSec > 0 && isFinite(video.duration) && video.duration < duracionEsperadaSec * 0.5;
          if (muyCorto) {
            abandonado = true;
            motivoFalloDirecto = `el enlace entregó ${Math.round(video.duration / 60)} min de ${Math.round(duracionEsperadaSec / 60)}: no es el título completo`;
            console.warn(`[RD] Direct Play: dura ${Math.round(video.duration)}s y se esperaban ${Math.round(duracionEsperadaSec)}s — se descarta`);
            video.src = '';
            resolve();
          } else if (video.duration && isFinite(video.duration) && video.duration > MIN_VALID_DURATION_SEC) {
            played = true;
            vigilarPausa(video, streamUrl);
            const resumeAt =
              startPositionSec && startPositionSec > 30 && startPositionSec < video.duration
                ? startPositionSec
                : 0;
            if (resumeAt > 0) {
              // "Continuar viendo": posicionar ANTES de play() y entrar MUTEADO. Aunque
              // seteemos currentTime aquí, el play() de iOS reproduce un instante desde
              // el frame 0 mientras el seek se resuelve async → se oye ~1s del inicio.
              // Mantenemos el audio en silencio hasta que el seek COMPLETE ('seeked'),
              // y recién ahí restauramos volumen. Así nunca se oye la melodía del inicio.
              video.muted = true;
              const restoreAudio = () => {
                video.muted = false;
                video.volume = 1;
              };
              // Si 'seeked' no dispara (edge), un timeout restaura el audio igual.
              const audioFallback = setTimeout(restoreAudio, 1500);
              video.addEventListener(
                'seeked',
                () => {
                  clearTimeout(audioFallback);
                  restoreAudio();
                },
                { once: true }
              );
              try {
                video.currentTime = resumeAt;
              } catch {
                clearTimeout(audioFallback);
                restoreAudio(); // el seek tardío de onRdStarted cubre el reposicionamiento
              }
            } else {
              video.muted = false;
              video.volume = 1;
            }
            video.play().catch(() => {});
            opts.onStarted();
            resolve();
          } else {
            abandonado = true;
            // Un video de pocos segundos es el aviso de "descargando" que entrega el enlace
            // mientras RD agrega el archivo, no la pelicula.
            motivoFalloDirecto = `el enlace entregó un video de ${Math.round(video.duration || 0)}s, no el capítulo`;
            console.warn(`[RD] Direct Play: duración ${video.duration}s (mínimo ${MIN_VALID_DURATION_SEC}s) — se descarta`);
            video.src = '';
            resolve();
          }
        },
        { once: true }
      );
      video.addEventListener(
        'error',
        () => {
          if (abandonado) return;
          limpiar();
          const seg = ((Date.now() - desde) / 1000).toFixed(1);
          // Si ya venía reproduciendo, esto NO es un archivo que el navegador no
          // pueda abrir: es el enlace de Real-Debrid que se cortó. Vaciar el
          // `<video>` acá es lo que dejaba la pantalla en negro y el tiempo en 00:00.
          if (played) {
            console.warn(`[RD] Direct Play: el enlace se cortó tras ${seg}s de reproducción`);
            recuperarEnlaceCortado(ultimaPosicionSeg);
            return;
          }
          abandonado = true;
          motivoFalloDirecto = 'este reproductor no pudo abrir el archivo';
          console.warn(`[RD] Direct Play: error del <video> tras ${seg}s — se descarta`);
          video.src = '';
          resolve();
        },
        { once: true }
      );
      video.src = streamUrl;
      video.load();
    });
    return played;
  }

  // ── Probing de pista en español dentro del manifest DASH (líneas ~7929-7960) ──
  async function probeSpanishDashTrack(
    dashUrlBase: string,
    fetchImpl: typeof fetch
  ): Promise<{ finalUrl: string; hasNativeSpanish: boolean; track: string | null }> {
    for (const track of SPANISH_TRACK_CANDIDATES) {
      const candidateUrl = buildSpanishTrackUrl(dashUrlBase, track);
      if (!candidateUrl) break; // la URL no matchea el patrón — cortar el loop (línea ~7943)
      try {
        const r = await fetchImpl(candidateUrl, { method: 'HEAD' });
        if (r.ok) return { finalUrl: candidateUrl, hasNativeSpanish: true, track };
      } catch {
        /* silenciar — igual que el catch vacío del original */
      }
    }
    return { finalUrl: dashUrlBase, hasNativeSpanish: false, track: null };
  }

  // ── Monitor de stall a mitad de reproducción (TODOS los caminos: DASH/HLS/directo) ──
  // Antes solo vigilaba DASH/Shaka; ahora es genérico (recibe una función de recuperación
  // específica del camino) y reacciona MÁS RÁPIDO tras un seek (que es justo cuando algunas
  // pelis se "pegaban" al adelantar/retroceder). Aplica igual en escritorio, TV y móvil.
  let stallTimer: ReturnType<typeof setInterval> | null = null;
  let stallLastTime = 0;
  let stallStuckSince = 0;
  let stallRecoveries = 0;
  let stallRecovering = false;
  let currentDashUrl: string | null = null;
  let stallRecoverFn: ((video: HTMLVideoElement) => Promise<void>) | null = null;
  let stallVideo: HTMLVideoElement | null = null;
  let onStallSeeked: (() => void) | null = null;
  let lastSeekAt = 0;
  let lastPlayingPos = 0; // última posición donde el video AVANZABA de verdad (zona reproducible)
  let seekStuckSince = 0; // desde cuándo un seek está trabado SIN buffer (far-seek a tramo no generado)
  let lastBufferAhead = 0; // buffer por delante en el tick anterior — detecta si la descarga PROGRESA aunque currentTime aún no arranque
  let lastNudgeAt = 0; // cuándo se mandó el último "empujón" (pingSeek sin reload) — cooldown
  let lastTotalContent = 0; // posición+buffer del latido anterior — para medir el ritmo de RD

  // ── Instrumentación (#3) — log compacto de los eventos críticos del <video> con
  // tiempo, buffer por delante, readyState/networkState. Sirve para capturar EXACTO
  // qué pasa en un "se pegó" (seek lejano en transcode vs URL caducada vs decode) en
  // vez de teorizar. Liviano: solo console.warn, sin estado reactivo. ─────────────
  let diagHandlers: Array<[string, EventListener]> | null = null;
  let diagVideo: HTMLVideoElement | null = null;
  function bufferAhead(v: HTMLVideoElement): number {
    try {
      return v.buffered.length ? Math.max(0, v.buffered.end(v.buffered.length - 1) - v.currentTime) : 0;
    } catch {
      return 0;
    }
  }

  // ── Pre-buffer inicial en /t/ (2026-07-12, a pedido) ─────────────────────────
  // Hasta ahora solo se ajustó el buffer MIENTRAS reproduce. Esto es distinto: antes de
  // arrancar (video todavía en pausa, sin consumir buffer), esperar a que Shaka junte un
  // colchón GRANDE (60s) en vez de arrancar con los ~5s de siempre. Un bache de RD más
  // adelante en la reproducción tiene mucho más margen para absorberse sin notarse.
  // Costo: tarda más en arrancar (hasta 20s extra, con tope — nunca cuelga el arranque).
  // Se sube bufferingGoal TEMPORALMENTE para permitir juntar más de los 30s de siempre, y
  // se restaura a 30 antes de reproducir — así en régimen normal NO compite con RD como ya
  // se documentó que pasaba al subir el buffer de forma permanente.
  const PREBUFFER_TARGET_SEC = 60;
  const PREBUFFER_MAX_WAIT_MS = 20000;
  const PREBUFFER_POLL_MS = 500;
  async function waitForPrebuffer(video: HTMLVideoElement, myGen: number) {
    if (!_shakaPlayer) return;
    try {
      _shakaPlayer.configure({ streaming: { bufferingGoal: PREBUFFER_TARGET_SEC + 15 } });
    } catch {
      /* noop */
    }
    const start = Date.now();
    while (Date.now() - start < PREBUFFER_MAX_WAIT_MS) {
      if (playerStore.isStale(myGen)) break;
      if (bufferAhead(video) >= PREBUFFER_TARGET_SEC) break;
      await new Promise((r) => setTimeout(r, PREBUFFER_POLL_MS));
    }
    console.warn(`[/t/] Pre-buffer: +${bufferAhead(video).toFixed(1)}s tras ${((Date.now() - start) / 1000).toFixed(1)}s de espera`);
    try {
      _shakaPlayer?.configure({ streaming: { bufferingGoal: 90 } }); // restaurar al normal (90 — ver experimento de streamingCfg)
    } catch {
      /* noop */
    }
  }
  /**
   * memoriaUsada — cuánta memoria lleva ocupada la pestaña, si el navegador lo
   * reporta (Chromium sí; el de la TV también).
   *
   * Está acá porque en la TV hubo caídas tras más de una hora de reproducción:
   * el `<video>` murió y el navegador recargó la página solo, que es lo que hace
   * cuando se queda sin memoria. Sin este dato no se puede distinguir eso de un
   * problema del enlace, y la diferencia cambia por completo qué hay que arreglar.
   */
  function memoriaUsada(): string {
    const m = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    if (!m?.usedJSHeapSize) return '';
    const usada = Math.round(m.usedJSHeapSize / 1048576);
    const tope = Math.round(m.jsHeapSizeLimit / 1048576);
    return ` | mem ${usada}/${tope}MB`;
  }

  engancharGestosUsuario();

  function attachDiagnostics(video: HTMLVideoElement) {
    detachDiagnostics();
    diagVideo = video;
    const log = (ev: string) =>
      console.warn(
        `[PLAYER] ${ev} | t=${video.currentTime.toFixed(1)}s | buffer +${bufferAhead(video).toFixed(1)}s | ready=${video.readyState} net=${video.networkState}${video.seeking ? ' | seeking' : ''}${memoriaUsada()}`
      );
    const events = ['seeking', 'seeked', 'waiting', 'stalled', 'playing', 'error', 'ended'];
    diagHandlers = events.map((ev) => {
      const h: EventListener = () => log(ev);
      video.addEventListener(ev, h);
      return [ev, h] as [string, EventListener];
    });
    // Pausa y reanudacion, con el ultimo boton o toque del usuario: si el video se
    // reanuda sin un gesto reciente, lo reanudo el codigo o el equipo, no la persona.
    let pausadoDesde = 0;
    const alPausar: EventListener = () => {
      pausadoDesde = Date.now();
      log('pause');
    };
    const alReanudar: EventListener = () => {
      const enPausa = pausadoDesde ? `${Math.round((Date.now() - pausadoDesde) / 1000)}s en pausa` : 'sin pausa previa';
      const gesto = ultimoGestoUsuario ? `último gesto hace ${Math.round((Date.now() - ultimoGestoUsuario) / 1000)}s` : 'sin gestos';
      pausadoDesde = 0;
      log(`play (${enPausa}, ${gesto})`);
    };
    video.addEventListener('pause', alPausar);
    video.addEventListener('play', alReanudar);
    diagHandlers.push(['pause', alPausar], ['play', alReanudar]);
  }
  function detachDiagnostics() {
    if (diagHandlers && diagVideo) diagHandlers.forEach(([ev, h]) => diagVideo!.removeEventListener(ev, h));
    diagHandlers = null;
    diagVideo = null;
  }

  function clearStallMonitor() {
    if (stallTimer) {
      clearInterval(stallTimer);
      stallTimer = null;
    }
    if (stallVideo && onStallSeeked) stallVideo.removeEventListener('seeked', onStallSeeked);
    detachDiagnostics();
    onStallSeeked = null;
    stallVideo = null;
    stallStuckSince = 0;
    stallRecoveries = 0;
    stallRecovering = false;
    currentDashUrl = null;
    stallRecoverFn = null;
    lastSeekAt = 0;
    lastPlayingPos = 0;
    seekStuckSince = 0;
    lastBufferAhead = 0;
    lastNudgeAt = 0;
    lastTotalContent = 0; // reset del medidor de ritmo (nueva peli/posición ≠ continuidad)
  }

  // ── Recuperaciones por camino (recargan el stream desde la posición actual) ──
  /** DASH/Shaka: recarga el MISMO manifest desde la posición → reabre la sesión RD. */
  async function recoverDash(video: HTMLVideoElement) {
    if (!currentDashUrl) throw new Error('sin DASH url');
    // Piso = última posición buena: tras una pausa larga la sesión de transcode puede morir
    // y `video.currentTime` quedar en 0 → recargar ahí REINICIARÍA la peli ("negro a 0").
    // `lastPlayingPos` (última posición donde avanzaba) hace que retome donde ibas, no en 0.
    const pos = Math.max(video.currentTime, lastPlayingPos);
    await _shakaLoad(video, currentDashUrl, pos > 3 ? pos : undefined);
    await video.play().catch(() => {});
  }
  /** hls.js: reanuda la carga desde la posición; si no hay instancia (HLS nativo) recarga el src. */
  function recoverHls(url: string) {
    return async (video: HTMLVideoElement) => {
      const w = window as unknown as {
        hlsInstance?: { startLoad(p?: number): void; stopLoad?(): void } | null;
      };
      const hls = w.hlsInstance;
      const pos = video.currentTime;
      if (hls && typeof hls.startLoad === 'function') {
        try {
          hls.stopLoad?.();
        } catch {
          /* noop */
        }
        hls.startLoad(pos > 3 ? pos : -1);
        try {
          if (pos > 3) video.currentTime = pos;
        } catch {
          /* noop */
        }
        await video.play().catch(() => {});
      } else {
        await recoverReloadSrc(url)(video);
      }
    };
  }
  /** Directo / HLS nativo: re-asigna `src` y restaura la posición (reabre el Range del archivo). */
  function recoverReloadSrc(url: string) {
    return (video: HTMLVideoElement) =>
      new Promise<void>((resolve) => {
        // Piso = última posición buena (evita reiniciar a 0 si currentTime se reseteó).
        const pos = Math.max(video.currentTime, lastPlayingPos);
        let done = false;
        const onMeta = () => {
          if (done) return;
          done = true;
          video.removeEventListener('loadedmetadata', onMeta);
          try {
            if (pos > 3) video.currentTime = pos;
          } catch {
            /* noop */
          }
          video.play().catch(() => {});
          resolve();
        };
        video.addEventListener('loadedmetadata', onMeta);
        video.src = url;
        video.load();
        // No colgar la promesa si nunca llega `loadedmetadata`.
        setTimeout(() => {
          if (done) return;
          done = true;
          video.removeEventListener('loadedmetadata', onMeta);
          resolve();
        }, 6000);
      });
  }

  /** Orquestador genérico: cuenta recuperaciones, avisa, y si se agotan cae a otra fuente. */
  async function runStallRecovery(video: HTMLVideoElement, myGen: number) {
    if (stallRecovering || !stallRecoverFn) return;
    if (playerStore.isStale(myGen)) {
      clearStallMonitor();
      return;
    }
    stallRecovering = true;
    stallRecoveries += 1;
    // Demasiadas recuperaciones seguidas sin lograr avanzar → rendirse y cambiar de fuente.
    if (stallRecoveries > MAX_STALL_RECOVERIES) {
      clearStallMonitor();
      opts.onToast('⚠️ La reproducción se interrumpió — cambiando de reproductor');
      opts.onFallbackToNextSource();
      stallRecovering = false;
      return;
    }
    opts.onToast('🔄 Reconectando con el servidor...');
    const inicioRecuperacion = Date.now();
    try {
      await stallRecoverFn(video);
      // Si la persona pauso mientras se reconectaba, la recarga no la deja reproduciendo.
      if (pausaDelUsuarioDesde() >= inicioRecuperacion && !video.paused) {
        console.warn('[PLAYER] Reconexión terminada: se respeta la pausa del usuario');
        video.pause();
      }
      stallLastTime = video.currentTime;
      stallStuckSince = 0;
    } catch (e) {
      console.warn('[STALL] Falló la recuperación:', e);
      clearStallMonitor();
      if (!playerStore.isStale(myGen)) {
        opts.onToast('⚠️ No se pudo reanudar — cambiando de reproductor');
        opts.onFallbackToNextSource();
      }
    } finally {
      stallRecovering = false;
    }
  }

  /**
   * startStallMonitor — vigila que `currentTime` avance en CUALQUIER camino. Si se traba
   * (en play, sin avanzar) recupera vía `recover` (recarga desde la posición). Tras un seek
   * usa un umbral MÁS CORTO (`STALL_RECOVER_SEEK_MS`): ahí es donde algunas pelis se "pegaban".
   */
  function startStallMonitor(
    video: HTMLVideoElement,
    myGen: number,
    recover: (video: HTMLVideoElement) => Promise<void>
  ) {
    clearStallMonitor();
    stallVideo = video;
    attachDiagnostics(video);
    stallRecoverFn = recover;
    stallLastTime = video.currentTime;
    onStallSeeked = () => {
      lastSeekAt = Date.now();
      // Un seek NUEVO del usuario = intento fresco → resetear el presupuesto de
      // recuperaciones (si no, varios seeks seguidos agotaban los 3 intentos y caía al
      // iframe). Durante una recuperación en curso NO se resetea (evita bucle infinito).
      if (!stallRecovering) {
        stallRecoveries = 0;
        stallStuckSince = 0;
      }
    };
    video.addEventListener('seeked', onStallSeeked);
    stallTimer = setInterval(() => {
      if (playerStore.isStale(myGen)) {
        clearStallMonitor();
        return;
      }
      // SEEK en curso: NO recargar el manifest. Recargar (destruir+recrear Shaka) en un
      // seek de transcode RESETEABA el reproductor ("contador en 00" y muerte) sin lograr
      // el seek — RD no expone un mecanismo de seek replicable desde la API pública (su
      // player usa "Seeking Time" interno). Mejor dejar que Shaka maneje el seek nativo y
      // ESPERE (config paciente): si es seek dentro del buffer/ventana, salta; si es lejano
      // en transcode, bufferea pero el player NO MUERE (el usuario puede volver y seguir).
      if (video.seeking) {
        stallLastTime = video.currentTime;
        stallStuckSince = 0;
        // RED ANTI-CONGELAMIENTO: un far-seek de transcode a un tramo que RD NO generó
        // deja `seeking=true` con buffer 0 PARA SIEMPRE → el player "se muere". Si el seek
        // lleva trabado SIN buffer más de SEEK_FREEZE_MS, volvemos a la última posición
        // reproducible (zona ya transcodeada). No mata el player: seguís viendo. El seek
        // lejano recién funciona cuando el pre-cacheo (#5) cambia a Direct Play.
        // Mientras /t/ recarga en otra posicion, el seek sin buffer es esperado: no volver.
        if (bufferAhead(video) < 0.1 && !_tReloading) {
          if (seekStuckSince === 0) {
            seekStuckSince = Date.now();
          } else {
            // Cerca del punto reproducible → RD puede extender el transcode (paciencia).
            // Lejos (minutos) → no lo va a generar → desistir rápido y volver (no morir).
            const dist = Math.abs(video.currentTime - lastPlayingPos);
            const limit = dist <= NEAR_SEEK_SEC ? SEEK_FREEZE_NEAR_MS : SEEK_FREEZE_FAR_MS;
            if (Date.now() - seekStuckSince >= limit) {
              seekStuckSince = 0;
              const safe = Math.max(0, lastPlayingPos);
              const kind = dist > NEAR_SEEK_SEC ? 'lejano' : 'cercano';
              console.warn(`[PLAYER] seek ${kind} trabado (transcode sin segmento) → volviendo a t=${safe.toFixed(1)}s`);
              opts.onToast('⏪ Esa parte aún no está lista — volviendo');
              try {
                video.currentTime = safe;
              } catch {
                /* noop */
              }
            }
          }
        } else {
          seekStuckSince = 0;
        }
        return;
      }
      seekStuckSince = 0;
      // LATIDO continuo a RD (2026-07-12) — imita al player oficial (ver nota HEARTBEAT_MS).
      // Va ANTES del guard de pausa a propósito: seguir avisando a RD la posición aunque el
      // usuario haya pausado → la barra gris sigue cargando en pausa. Solo se saltea si hay
      // un reload de seek en curso (_tReloading ya está pingueando su propia posición).
      if (tpipelineState && !_tReloading && Date.now() - lastNudgeAt >= HEARTBEAT_MS) {
        const nowMs = Date.now();
        const elapsedS = lastNudgeAt ? (nowMs - lastNudgeAt) / 1000 : 0;
        lastNudgeAt = nowMs;
        const realPos = tpipelineOffset.value + video.currentTime;
        // RITMO DE GENERACIÓN de RD (2026-07-14) — la métrica que importa de verdad:
        // "contenido total disponible" = posición + buffer. Su derivada dividida por el
        // tiempo transcurrido = a qué velocidad RD está produciendo video.
        //   >1.0x → RD produce más rápido de lo que se consume (la barra gris se aleja)
        //   <1.0x → déficit: el corte es cuestión de tiempo, por más buffer que haya
        // Sirve para VERIFICAR con números el efecto de `segmentPrefetchLimit` (antes de
        // ese fix, un caso real medido cayó a 0.42x durante la reproducción).
        const bufNow = bufferAhead(video);
        const totalContent = realPos + bufNow;
        let rate = '';
        if (elapsedS > 0 && lastTotalContent > 0) {
          const rNum = (totalContent - lastTotalContent) / elapsedS;
          rate = ` | RD: ${rNum.toFixed(2)}x`;
        }
        lastTotalContent = totalContent;
        // DIAG temporal (2026-07-12, a pedido: "tengo dudas si está avanzando en pausa") —
        // rastro visible para confirmar que el latido corre SIEMPRE, incluso en pausa.
        console.warn(`[/t/] 💓 Latido → t=${realPos.toFixed(1)}s${video.paused ? ' (en PAUSA)' : ''} | buffer +${bufferAhead(video).toFixed(1)}s${rate}`);
        void pingSeek(tpipelineState.resolved.mediaId, realPos).catch(() => {});
      }
      // No interferir durante recuperación, cambio de audio, pausa o fin
      // (una pausa normal NO debe disparar recuperación).
      if (stallRecovering || switchingAudio || video.paused || video.ended) {
        stallLastTime = video.currentTime;
        stallStuckSince = 0;
        lastBufferAhead = bufferAhead(video);
        return;
      }
      const t = video.currentTime;
      if (t > stallLastTime + 0.1) {
        // Avanza con normalidad → resetear contadores.
        stallLastTime = t;
        lastPlayingPos = t; // posición segura para volver si un seek futuro se traba
        stallStuckSince = 0;
        stallRecoveries = 0;
        lastBufferAhead = bufferAhead(video);
        return;
      }
      // currentTime NO avanza. Pero ¿el BUFFER está creciendo? BUG REAL encontrado (log del
      // usuario, 2026-07-10): en /t/, tras (re)cargar en un offset, el video queda en
      // currentTime≈0 juntando buffer ANTES de arrancar (necesita rebufferingGoal). RD entrega
      // lento → tarda. Mirando SOLO currentTime, el monitor lo veía "trabado" y RECARGABA →
      // eso tira el buffer a CERO → nunca llega a arrancar → LOOP recargando en la misma
      // posición (t=662s repetido en el log) → "se demora mucho". Fix: si el buffer CRECE, la
      // descarga SÍ progresa (solo es lenta) → NO recuperar, dejar que junte hasta arrancar.
      const curBuf = bufferAhead(video);
      if (curBuf > lastBufferAhead + 0.15) {
        lastBufferAhead = curBuf;
        stallStuckSince = 0;
        return;
      }
      lastBufferAhead = curBuf;
      // Ni currentTime ni buffer avanzan → trabado DE VERDAD → cronometrar cuánto lleva.
      if (stallStuckSince === 0) {
        stallStuckSince = Date.now();
        return;
      }
      // Tras un seek reciente, recuperar más rápido (es donde más se notaba el "pegado").
      // Backoff por cada recuperación previa: darle tiempo al transcoder a alcanzar el
      // tramo en vez de recargar (reiniciar) una y otra vez → menos caídas al iframe.
      const recentSeek = lastSeekAt > 0 && Date.now() - lastSeekAt < SEEK_RECENT_WINDOW_MS;
      // En TV, umbrales MUCHO más pacientes (ver nota de STALL_RECOVER_MS_TV): el teardown
      // destructivo de Shaka en cada bache de RD era la causa de que se pegue en TV y no en
      // desktop. Se deja que Shaka espere el segmento (su timeout de 60s ya lo cubre).
      const isTvNow = opts.isTv?.() ?? false;
      const recoverMs = isTvNow ? STALL_RECOVER_MS_TV : STALL_RECOVER_MS;
      const recoverSeekMs = isTvNow ? STALL_RECOVER_SEEK_MS_TV : STALL_RECOVER_SEEK_MS;
      const base = recentSeek ? recoverSeekMs : recoverMs;
      const threshold = base + stallRecoveries * STALL_BACKOFF_MS;
      if (Date.now() - stallStuckSince >= threshold) {
        void runStallRecovery(video, myGen);
      }
    }, STALL_CHECK_INTERVAL_MS);
  }

  // ── Carga DASH vía Shaka (líneas ~7966-8023) ────────────────────────────
  async function loadDashViaShaka(params: {
    video: HTMLVideoElement;
    url: string;
    isBadAudio: boolean;
    hasNativeSpanish: boolean;
    spanishTrackName: string | null;
    myGen: number;
    preferredAudioLang?: string;
  }) {
    const { video, url, isBadAudio, hasNativeSpanish, spanishTrackName, myGen, preferredAudioLang } = params;
    let started = false;
    scheduleLoadingMessages(isBadAudio, () => started);

    const onPlaying = () => {
      if (started) return;
      if (video.currentTime > PLAYBACK_STARTED_THRESHOLD_SEC) {
        started = true;
        clearMsgTimers();
        video.removeEventListener('timeupdate', onPlaying);
        opts.onStarted();
      }
    };
    video.addEventListener('timeupdate', onPlaying);

    const watchdog = setTimeout(() => {
      if (!started) {
        clearMsgTimers();
        video.removeEventListener('timeupdate', onPlaying);
        _shakaDestroy();
        if (playerStore.isStale(myGen)) return;
        opts.onToast('⚡ RD DASH tardó demasiado — cambiando de reproductor');
        opts.onFallbackToNextSource();
      }
    }, SHAKA_WATCHDOG_MS);
    const clearWatchdogIfStarted = () => {
      if (started) clearTimeout(watchdog);
    };
    video.addEventListener('timeupdate', clearWatchdogIfStarted);

    try {
      // Movido DENTRO del try (2026-07-05): loadShakaIfNeeded ahora puede rechazar (timeout
      // 15s si el CDN no responde). Antes de este fix, si el script fallaba, la promesa
      // NUNCA se resolvía y el reproductor quedaba colgado para siempre "cargando" (bug real
      // en TV). Ahora el rechazo cae en el catch de abajo, que ya sabe avisar y cambiar de
      // reproductor.
      await loadShakaIfNeeded();
      await _shakaLoad(video, url, undefined, preferredAudioLang);
      if (hasNativeSpanish) opts.onNativeSpanishDetected?.();
      spanishTrack.value = spanishTrackName;
      activeTrack.value = spanishTrackName ?? 'eng1';
      video.play().catch(() => {});
      // Vigilar stalls a mitad de reproducción (pausa larga → URL RD caducada, o seek).
      // ⚠️ ORDEN: `startStallMonitor` llama internamente a `clearStallMonitor()`, que pone
      // `currentDashUrl = null`. Por eso `currentDashUrl` se asigna DESPUÉS del start (si se
      // asigna antes, queda en null → `recoverDash` falla con "sin DASH url" → iframe).
      startStallMonitor(video, myGen, recoverDash);
      currentDashUrl = url;
    } catch (e) {
      console.warn('[SHAKA] Error DASH:', e);
      clearMsgTimers();
      clearTimeout(watchdog);
      video.removeEventListener('timeupdate', onPlaying);
      video.removeEventListener('timeupdate', clearWatchdogIfStarted);
      _shakaDestroy();
      if (playerStore.isStale(myGen)) return;
      opts.onToast('⚡ DASH falló — cambiando de reproductor');
      opts.onFallbackToNextSource();
    }
  }

  // ── Carga HLS vía hls.js (líneas ~8024-8134) ────────────────────────────
  async function loadHlsTranscoded(params: {
    video: HTMLVideoElement;
    url: string;
    isBadAudio: boolean;
    streamFilename: string | null;
    myGen: number;
  }) {
    const { video, url, isBadAudio, myGen } = params;
    const w = window as unknown as {
      hlsInstance?: { destroy(): void } | null;
      Hls?: new (cfg: unknown) => HlsInstanceLike;
    };
    interface HlsInstanceLike {
      loadSource(u: string): void;
      attachMedia(v: HTMLVideoElement): void;
      destroy(): void;
      startLoad(startPosition?: number): void;
      stopLoad?(): void;
      on(ev: string, cb: (...args: unknown[]) => void): void;
    }

    if (w.hlsInstance) {
      w.hlsInstance.destroy();
      w.hlsInstance = null;
    }

    try {
      await loadHlsIfNeeded();
    } catch (e) {
      // loadHlsIfNeeded ahora puede rechazar (timeout 15s si el CDN no responde). Manejo
      // LOCAL (esta función no tenía try/catch propio) — mismo patrón que el "no soportado"
      // de abajo: avisar y cambiar de reproductor en vez de dejar la excepción sin capturar.
      console.warn('[RD] HLS.js no cargó:', e);
      if (playerStore.isStale(myGen)) return;
      opts.onToast('⚡ RD: HLS no disponible — cambiando de reproductor');
      opts.onFallbackToNextSource();
      return;
    }
    const HlsCtor = (window as unknown as { Hls?: { new (cfg: unknown): HlsInstanceLike; isSupported(): boolean; Events: Record<string, string>; ErrorTypes: Record<string, string> } }).Hls;

    if (HlsCtor && HlsCtor.isSupported()) {
      const hls = new HlsCtor(HLS_CONFIG);
      w.hlsInstance = hls;
      hls.loadSource(url);
      hls.attachMedia(video);

      let started = false;
      scheduleLoadingMessages(isBadAudio, () => started);

      const onReallyPlaying = () => {
        if (started) return;
        if (video.currentTime > PLAYBACK_STARTED_THRESHOLD_SEC) {
          started = true;
          clearMsgTimers();
          video.removeEventListener('timeupdate', onReallyPlaying);
          opts.onStarted();
        }
      };
      video.addEventListener('timeupdate', onReallyPlaying);

      const watchdog = setTimeout(() => {
        if (!started) {
          clearMsgTimers();
          video.removeEventListener('timeupdate', onReallyPlaying);
          if (w.hlsInstance) {
            w.hlsInstance.destroy();
            w.hlsInstance = null;
          }
          if (playerStore.isStale(myGen)) return;
          opts.onToast('⚡ RD tardó demasiado — cambiando de reproductor');
          opts.onFallbackToNextSource();
        }
      }, HLS_WATCHDOG_MS);
      const clearWatchdogIfStarted = () => {
        if (started) clearTimeout(watchdog);
      };
      video.addEventListener('timeupdate', clearWatchdogIfStarted);

      hls.on(HlsCtor.Events.MANIFEST_PARSED, () => {
        video.play().catch(() => {});
      });

      hls.on(HlsCtor.Events.ERROR, (...args: unknown[]) => {
        const data = args[1] as { fatal?: boolean; type?: string } | undefined;
        if (data?.fatal) {
          if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR && !started) {
            console.warn('[RD] HLS network error durante transcode, reintentando...');
            try {
              hls.startLoad();
            } catch {
              /* silenciar */
            }
            return;
          }
          clearMsgTimers();
          clearTimeout(watchdog);
          hls.destroy();
          w.hlsInstance = null;
          if (playerStore.isStale(myGen)) return;
          opts.onToast('⚡ RD: error HLS — cambiando de reproductor');
          opts.onFallbackToNextSource();
        }
      });

      // Recuperación de stall/seek también en HLS (antes solo DASH la tenía).
      startStallMonitor(video, myGen, recoverHls(url));
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
      video.addEventListener(
        'loadedmetadata',
        () => {
          video.play().catch(() => {});
          opts.onStarted();
          // HLS nativo (Safari/iOS): recuperar recargando el src desde la posición.
          startStallMonitor(video, myGen, recoverReloadSrc(url));
        },
        { once: true }
      );
    } else {
      opts.onToast('⚡ RD: HLS no soportado — cambiando de reproductor');
      opts.onFallbackToNextSource();
    }
  }

  // ── x265 sin transcode → alternativa H.264 (líneas ~8135-8156) ──
  function loadX265FallbackDirect(video: HTMLVideoElement, fallbackUrl: string, myGen: number) {
    opts.onToast('🔄 x265 sin transcode — probando alternativa H.264...');
    video.src = fallbackUrl;
    video.load();
    const tmo = setTimeout(() => {
      if (video.readyState < 2) {
        video.src = '';
        opts.onToast('⚡ RD: sin compatible — cambiando de reproductor');
        opts.onFallbackToNextSource();
      }
    }, 12000);
    video.addEventListener(
      'loadedmetadata',
      () => {
        clearTimeout(tmo);
        if (video.duration && isFinite(video.duration) && video.duration <= MIN_VALID_DURATION_SEC) {
          video.src = '';
          opts.onFallbackToNextSource();
          return;
        }
        video.play().catch(() => {});
        opts.onStarted();
        startStallMonitor(video, myGen, recoverReloadSrc(fallbackUrl));
      },
      { once: true }
    );
    video.addEventListener(
      'error',
      () => {
        clearTimeout(tmo);
        video.src = '';
        opts.onFallbackToNextSource();
      },
      { once: true }
    );
  }

  // ── Sin transcode disponible → play directo (líneas ~8157-8178) ─────────
  function loadDirectPlay(video: HTMLVideoElement, streamUrl: string, myGen: number) {
    video.src = streamUrl;
    video.load();
    const tmo = setTimeout(() => {
      if (video.readyState < 2) {
        video.src = '';
        opts.onToast('⚡ RD: no compatible — cambiando de reproductor');
        opts.onFallbackToNextSource();
      }
    }, 10000);
    video.addEventListener(
      'loadedmetadata',
      () => {
        clearTimeout(tmo);
        if (video.duration && isFinite(video.duration) && video.duration <= MIN_VALID_DURATION_SEC) {
          video.src = '';
          opts.onFallbackToNextSource();
          return;
        }
        video.play().catch(() => {});
        opts.onStarted();
        startStallMonitor(video, myGen, recoverReloadSrc(streamUrl));
      },
      { once: true }
    );
    video.addEventListener(
      'error',
      () => {
        clearTimeout(tmo);
        video.src = '';
        opts.onFallbackToNextSource();
      },
      { once: true }
    );
  }

  // ── Pipeline /t/ — seek universal vía CDN privada de RD ──────────────────────
  // Recarga el MPD en una posición arbitraria. Freeze-frame + mute + loader para
  // UX fluida (congelar el último cuadro, mostrar spinner, silenciar audio durante
  // la recarga de Shaka). Debounce de 300ms + mutex `_tReloading` para evitar que
  // dos seeks simultáneos colisionen (destruyen/recrean Shaka a la vez → error).

  async function tpipelineReloadMpd(video: HTMLVideoElement, t: number) {
    if (!tpipelineState || _tReloading) return;
    const { resolved, audio, myGen } = tpipelineState;
    if (playerStore.isStale(myGen)) return;

    // Con el video en pausa de la persona y sin gestos recientes, la recarga es automatica.
    const quedarEnPausa = debeQuedarEnPausa({ estabaEnPausa: video.paused, ultimoGestoMs: ultimoGestoUsuario });
    _tReloading = true;
    tpipelineSeeking.value = true;
    video.pause();
    video.muted = true;
    tpipelineOffset.value = t;

    try {
      await pingSeek(resolved.mediaId, t);
      console.warn(`[/t/] Esperando segmento en t=${t}s...`);
      const ready = await waitForSegmentAt(resolved.cdn, resolved.fullPathId, audio, t);
      console.warn(`[/t/] Segmento ${ready ? 'listo' : 'timeout'} en t=${t}s`);

      // BUG CORREGIDO (2026-07-05): este `return` cortaba ANTES de restaurar el audio
      // (el `video.muted = false` de más abajo nunca corría) → el audio quedaba mudo,
      // y como el <video> es el MISMO elemento reusado entre títulos, ese silencio se
      // arrastraba a la SIGUIENTE película (aunque fuera Direct Play). Ahora se restaura
      // el audio ANTES de salir, sea cual sea el motivo de salida.
      if (playerStore.isStale(myGen)) {
        video.muted = false;
        return;
      }

      const mpdUrl = buildMpdUrl(resolved.fullPathId, resolved.cdn, audio, t);
      await _shakaLoad(video, mpdUrl);
      currentDashUrl = mpdUrl;

      video.muted = false;
      if (quedarEnPausa) {
        console.warn(`[/t/] Shaka listo en offset=${t}s, queda en pausa (la pausó el usuario)`);
        return;
      }
      // playNoBlock (2026-07-06): mismo bug de video.play() colgado para siempre en TV,
      // confirmado por badge de diagnóstico — ver definición de playNoBlock más arriba.
      await playNoBlock(video);
      console.warn(`[/t/] Shaka listo en offset=${t}s`);
    } catch (e) {
      console.warn('[/t/] reloadMpd falló:', e);
      video.muted = false;
    } finally {
      _tReloading = false;
      tpipelineSeeking.value = false;
    }
  }

  /**
   * Salto desde la barra NATIVA en conversion (iPhone y iPad). En el iPhone el video se
   * abre en pantalla completa nativa y su barra mueve `currentTime` directo, sin pasar por
   * `tpipelineSeekTo`: el video quedaba esperando un tramo que RD no genero y a los 5 s
   * se volvia atras (log del 2026-11-28, "Cat's Eye": arrastre hasta 666 s, vuelta a 131).
   * Cuando el salto cae fuera de lo descargado, se hace el mismo salto que la barra propia.
   */
  let quitarSaltoNativo: (() => void) | null = null;
  function engancharSaltoNativo(video: HTMLVideoElement) {
    quitarSaltoNativo?.();
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const esIos = /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
    if (!esIos) return;
    let espera: ReturnType<typeof setTimeout> | null = null;
    const estaDescargado = (t: number) => {
      const b = video.buffered;
      for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 1 && t <= b.end(i) + 1) return true;
      return false;
    };
    const alSaltar = () => {
      if (!tpipelineState || _tReloading) return;
      if (espera) clearTimeout(espera);
      // Arrastrar la barra dispara muchos `seeking`: se espera a que se suelte.
      espera = setTimeout(() => {
        if (!tpipelineState || _tReloading) return;
        const t = video.currentTime;
        if (estaDescargado(t)) return;
        const destino = Math.max(0, Math.min(Math.floor(tpipelineOffset.value + t), tpipelineDuration.value || 99999));
        console.warn(`[/t/] Salto desde la barra nativa → t=${destino}s`);
        // Directo a la recarga: `tpipelineSeekTo` compara contra `currentTime`, que la
        // barra nativa ya movio al destino, y no hacia nada (log del 2026-11-28).
        void tpipelineReloadMpd(video, destino);
      }, 700);
    };
    video.addEventListener('seeking', alSaltar);
    quitarSaltoNativo = () => {
      video.removeEventListener('seeking', alSaltar);
      if (espera) clearTimeout(espera);
      quitarSaltoNativo = null;
    };
  }

  async function tpipelineSeekTo(seconds: number) {
    const video = opts.videoRef.value;
    if (!video || !tpipelineState) return;
    const target = Math.max(0, Math.min(Math.floor(seconds), tpipelineDuration.value || 99999));
    const current = tpipelineOffset.value + (video.currentTime || 0);
    if (Math.abs(target - current) < 3) return;
    if (_tReloading) return;

    if (_tSeekTimer) clearTimeout(_tSeekTimer);
    _tSeekTimer = setTimeout(async () => {
      if (_tReloading || !tpipelineState) return;
      console.warn(`[/t/] Seek → t=${target}s`);
      await tpipelineReloadMpd(video, target);
    }, 300);
  }

  /**
   * tryTpipeline — intenta reproducir via pipeline /t/. Devuelve true si tuvo
   * éxito, false si falló (el llamador cae al transcode legacy).
   */
  async function tryTpipeline(params: {
    video: HTMLVideoElement;
    rdId: string;
    myGen: number;
    selected: SelectedStream;
    streamFn: string | null;
    startPositionSec?: number;
  }): Promise<boolean> {
    const { video, rdId, myGen, selected } = params;
    // Si hay "continuar viendo", arrancamos el MPD directo en esa posición; si no,
    // desde t=1 (inicio). Así evitamos reproducir el minuto 0 y recargar luego.
    const startT =
      params.startPositionSec && params.startPositionSec > 30 ? Math.floor(params.startPositionSec) : 1;

    let resolved: TpipelineResolveResult;
    try {
      loadingMessage.value = '🔍 Preparando streaming avanzado...';
      resolved = await resolveTpipeline(rdId);
    } catch (e) {
      console.warn('[/t/] resolve falló → fallback a transcode legacy:', e);
      return false;
    }

    if (playerStore.isStale(myGen)) return true; // stale = no seguir (handled)

    const audio = pickBestAudio(resolved.audioTracks, selected.idiomaOriginal, nombreDiceLatino(params.streamFn));
    const isSpanish = /lat|spa|es/i.test(audio);

    tpipelineState = { resolved, audio, myGen };
    isTpipeline.value = true;
    tpipelineDuration.value = resolved.duration;
    tpipelineOffset.value = startT;
    activeTrack.value = audio;
    if (isSpanish) {
      spanishTrack.value = audio;
    }

    try {
      loadingMessage.value = '📡 Conectando con el servidor...';
      await loadShakaIfNeeded();

      const mpdUrl = buildMpdUrl(resolved.fullPathId, resolved.cdn, audio, startT);

      await pingSeek(resolved.mediaId, startT);
      const segReady = await waitForSegmentAt(resolved.cdn, resolved.fullPathId, audio, startT, 8000);
      if (!segReady) console.warn('[/t/] Primer segmento timeout — intentando igual');

      if (playerStore.isStale(myGen)) return true;

      await _shakaLoad(video, mpdUrl);
      currentDashUrl = mpdUrl;

      dashBaseUrl.value = `https://${resolved.cdn}/t/${resolved.fullPathId}/`;

      // Pre-buffer grande ANTES de arrancar (a pedido) — solo en el arranque inicial, NO en
      // los seeks (tpipelineReloadMpd no lo usa — ahí el usuario ya está esperando activamente
      // adelantar/retroceder, no tiene sentido hacerlo esperar 60s de más).
      await waitForPrebuffer(video, myGen);
      if (playerStore.isStale(myGen)) return true;

      video.muted = false;
      await playNoBlock(video);

      const hasNativeSpanish = isSpanish;
      if (hasNativeSpanish) opts.onNativeSpanishDetected?.();
      opts.onStreamReady?.({ selected, hasNativeSpanish, spanishTrack: isSpanish ? audio : null });
      opts.onStarted();
      engancharSaltoNativo(video);

      startStallMonitor(video, myGen, async (v) => {
        if (!tpipelineState) throw new Error('sin /t/ state');
        const pos = Math.max(v.currentTime, lastPlayingPos);
        const t = tpipelineOffset.value + pos;
        await tpipelineReloadMpd(v, t > 3 ? t : 1);
      });

      console.warn(`[/t/] ✅ Pipeline activo — ${resolved.filename} | audio: ${audio} | CDN: ${resolved.cdn}`);
      // NOTA: se quitó el toast "✅ Seek fluido" (a pedido) — confundía porque decía "fluido"
      // justo cuando el /t/ podía trabarse. El único mensaje de carga es "Cargando…".
      return true;
    } catch (e) {
      console.warn('[/t/] carga falló → fallback a transcode legacy:', e);
      isTpipeline.value = false;
      tpipelineState = null;
      _shakaDestroy();
      return false;
    }
  }

  // ── Punto de entrada — equivalente al bloque RD completo (líneas ~7824-8186) ──

  async function loadRdSource(params: {
    id: string | number;
    type: 'movie' | 'tv';
    season?: number;
    episode?: number;
    /**
     * Posición guardada ("continuar viendo"). En el pipeline /t/ se usa para
     * arrancar el MPD DIRECTAMENTE en esa posición (no desde t=1), evitando que
     * el audio del minuto 0 suene de fondo en mobile cuando, al recargar shaka
     * dentro del fullscreen de iOS, el audio inicial no se silencia limpio.
     */
    startPositionSec?: number;
  }) {
    const video = opts.videoRef.value;
    if (!video) return;
    olvidarPausaDelUsuario();

    // Si es OTRO título (o es la primera carga), el contador de recuperaciones
    // arranca de cero: lo que falló en la película anterior no dice nada de esta.
    const esOtroTitulo =
      !ultimaCargaRd ||
      ultimaCargaRd.id !== params.id ||
      ultimaCargaRd.type !== params.type ||
      ultimaCargaRd.season !== params.season ||
      ultimaCargaRd.episode !== params.episode;
    if (esOtroTitulo) {
      recuperacionesEnlace = 0;
      ultimaPosicionSeg = 0;
    }
    ultimaCargaRd = { ...params };
    registrarPosicion(video);

    detenerMantenerEnlace();
    urlDirectaActual = null;
    clearStallMonitor(); // cortar cualquier monitor DASH de una reproducción anterior
    cleanupServerTorrent(); // borrar en RD el torrent del título anterior (ADR-006)
    // Reset del estado /t/ AL INICIO: si la reproducción anterior usó pipeline /t/
    // (isTpipeline=true) y esta entra por Direct Play (que retorna antes del reset
    // de más abajo), el seekOverride seguiría creyendo que está en /t/ → el seek
    // nativo nunca se ejecutaría. Limpiarlo acá garantiza estado fresco por carga.
    isTpipeline.value = false;
    tpipelineState = null;
    tpipelineOffset.value = 0;
    tpipelineSeeking.value = false;
    // Reset también dashBaseUrl: solo lo setean los caminos DASH (/t/ y transcode legacy).
    // Así `!isTpipeline && !dashBaseUrl` identifica de forma FIABLE el Direct Play (formato
    // correcto, fluido) — sin arrastrar un valor viejo de un título anterior que era /t/.
    dashBaseUrl.value = null;
    // PROTECCIÓN (2026-07-05): el <video> es el MISMO elemento DOM reusado entre títulos
    // (nunca se recrea). Si algún camino de seek/carga anterior silenció el audio y no
    // llegó a restaurarlo (bug real encontrado: un `return` temprano en tpipelineReloadMpd
    // salteaba el `muted = false`), ese silencio se arrastraba a la SIGUIENTE película. Se
    // fuerza audio SIN silenciar al empezar cada título nuevo, sin importar el motivo.
    video.muted = false;
    duracionEsperadaSec = 0;
    const myGen = playerStore.generation; // capturado ANTES del fetch — equiv. `const myGen = ++_playerGen`
    isLoadingRd.value = true;
    loadingMessage.value = '🔍 Buscando en Real-Debrid...';

    let selected: SelectedStream;
    try {
      // SELECCIÓN IDÉNTICA EN TODAS LAS PANTALLAS: se pasa `false` para que TV elija el MISMO
      // stream que desktop → mismo camino (Direct Play / pipeline /t/) → mismo seek fluido.
      // Junto con el fix de AbortSignal.timeout (compatibilidad webOS), esto hace que el seek
      // funcione en TV. NO volver a pasar isTv acá: rompe el seek en TV (probado).
      selected = await opts.rdStreamResolver.getStream(params.id, params.type, params.season, params.episode, false);
    } catch {
      if (playerStore.isStale(myGen)) return;
      clearMsgTimers();
      opts.onToast('⚡ Error con RD — cambiando de reproductor');
      opts.onFallbackToNextSource();
      return;
    }

    if (playerStore.isStale(myGen)) return; // usuario cambió de fuente — ignorar este resultado (línea ~7827)
    clearMsgTimers();

    const { url: streamUrl, rdId, isX265: streamIsX265, fallbackUrl, streamFilename: streamFn } = selected;
    // Control de identidad: toda copia que se va a abrir, la elegida o un respaldo, tiene
    // que ser lo que se pidio. Venga del camino que venga (seleccion, rescate, servidor).
    const pedido: ObraPedida = {
      tipo: params.type,
      temporada: params.season ?? null,
      episodio: params.episode ?? null,
      // En series la de TMDB llega aparte y al cambiar de capitulo queda un rato la del
      // anterior: ahi manda la que informa RD del archivo.
      runtimeMin: params.type === 'movie' ? playerStore.current.runtimeMin || 0 : 0,
    };
    duracionEsperadaSec = (pedido.runtimeMin || 0) * 60;

    // ── Anime: SIEMPRE usar Anime1V (selector consistente SUB/DUB/HLS) ──
    // Anime1V está hecho para anime: SUB (japonés + subs español) y DUB (latino
    // 🇲🇽) de forma consistente. RD para anime es errático (mayoría raws japoneses).
    if (opts.isAnime?.()) {
      console.warn('[RD] Anime → Anime1V (selector consistente con HLS por defecto)');
      opts.onFallbackToNextSource();
      isLoadingRd.value = false;
      return;
    }

    // ── Resolución SERVER-SIDE (ADR-004): contenido NO cacheado resuelto por la
    //    Netlify Function `rd-stream` → reproducir su DASH/HLS/liveMP4 directo, sin
    //    pasar por el proxy de Torrentio (Range OK, token fuera del cliente). Solo
    //    aplica cuando `rdId` es null y la function devolvió una URL lista. El camino
    //    cacheado (`rdId` presente) NO entra aquí → intacto.
    const serverUrl =
      selected.serverDashUrl || selected.serverHlsUrl || selected.serverLiveMp4Url || selected.serverDirectUrl;
    if (serverUrl) {
      // Recordar el torrent creado por rd-stream para borrarlo al cerrar/cambiar (ADR-006).
      currentServerTorrentId = selected.serverTorrentId ?? null;
      opts.onToast('🔄 Optimizando video para tu navegador...');
      // BUG real encontrado (log: "El Padrino"): este camino server-side hardcodeaba
      // `hasNativeSpanish: false` SIEMPRE, sin mirar si el torrent elegido traía audio
      // latino (`hasLatinoTag`) — un "Dual Audio Español Latino Ing" terminaba sonando
      // en inglés porque nada le pedía a Shaka la pista en español.
      const wantsSpanish = !!selected.hasLatinoTag;
      opts.onStreamReady?.({ selected, hasNativeSpanish: wantsSpanish, spanishTrack: null });
      if (selected.serverDashUrl) {
        // DASH → Shaka (multi-audio + Range). Habilita el panel de cambio de audio.
        dashBaseUrl.value = buildDashBaseUrl(selected.serverDashUrl);
        await loadDashViaShaka({
          video,
          url: selected.serverDashUrl,
          isBadAudio: false,
          hasNativeSpanish: wantsSpanish,
          spanishTrackName: null,
          myGen,
          preferredAudioLang: wantsSpanish ? 'spa' : undefined,
        });
      } else if (selected.serverHlsUrl) {
        await loadHlsTranscoded({ video, url: selected.serverHlsUrl, isBadAudio: false, streamFilename: streamFn, myGen });
      } else {
        loadDirectPlay(video, serverUrl, myGen);
      }
      isLoadingRd.value = false;
      return;
    }

    // Copia resuelta en el servidor que pasa al camino normal (ver rdStream): el torrent
    // que creo el servidor se sigue borrando al cerrar (ADR-006).
    if (selected.serverTorrentId) sessionTorrentIds.add(selected.serverTorrentId);

    if (!streamUrl) {
      // Distinguir "esta pelicula no esta en RD" de "RD no esta configurado". Sin token,
      // Torrentio no puede consultar la cuenta y devuelve CERO candidatos para TODAS las
      // peliculas: el sintoma es identico, pero la causa y el arreglo no tienen nada que
      // ver. Caso real (2026-10-12): la function `rd-token` empezo a devolver cadena
      // vacia en produccion y el mensaje decia "Sin resultados en RD", mandando a buscar
      // el problema en la seleccion de copias cuando faltaba la variable de entorno.
      opts.onToast(
        opts.rdToken
          ? '⚡ Sin resultados en RD — cambiando de reproductor'
          : '⚠️ Falta el token de Real-Debrid (RD_TOKEN) — revisar variables de entorno'
      );
      opts.onFallbackToNextSource();
      return;
    }

    // ── Toast informativo "no cacheado" (líneas ~4899-4900 dentro de `rdGetStream`) ──
    // El original lo dispara DESDE `rdGetStream` mismo, antes de retornar — tras
    // agotar la Ronda 3 sin encontrar alternativa reproducible. Es solo informativo:
    // el playback CONTINÚA con `rdId=null` hacia la cascada HEVC/transcode/"bloqueada"
    // (NO cambia de fuente aquí). `selected.unavailableInRd` propaga esa señal desde
    // `resolveActiveStream` (función pura, sin acceso a `showToast`) hasta acá.
    if (selected.unavailableInRd) {
      opts.onToast('⚠️ No disponible en RD — cambiando de reproductor');
      opts.onFallbackToNextSource();
      isLoadingRd.value = false;
      return;
    }

    // ── Ninguna copia cacheada confiable — saltar a otro reproductor (2026-07-14) ──
    // Ver `noTrustworthyCachedVersion` en types/index.ts: probado 3 veces con el
    // mismo título, las 3 copias cacheadas distintas traían el mismo subtítulo
    // extranjero quemado. Insistir con una 4ta adivinanza no tiene sentido — se
    // avisa honesto y se cambia de fuente antes de reproducir algo ya sospechoso.
    if (selected.noTrustworthyCachedVersion) {
      opts.onToast('⚠️ Copias disponibles poco confiables (posible subtítulo ajeno) — cambiando de reproductor');
      opts.onFallbackToNextSource();
      isLoadingRd.value = false;
      return;
    }

    // ── Audio en idioma extranjero — AVISO, no bloqueo (2026-07-14, caso real
    // "Kraken", noruega). Ver `foreignAudioLanguage` en types/index.ts: se
    // reproduce igual (audio original) y se avisa qué idioma es, porque ver
    // cine extranjero con subtítulo en español es una experiencia válida — el
    // subtítulo se busca por IMDB ID, sin depender de en qué idioma esté el audio.
    if (selected.foreignAudioLanguage) {
      opts.onToast(`🌐 Audio en ${languageDisplayName(selected.foreignAudioLanguage)} — subtítulos en español disponibles`);
    }

    // ── Toast x265 (línea ~7860) ──
    if (streamIsX265) opts.onToast('🔄 Optimizando video para tu navegador...');

    // ── Detección HEVC nativa + cascada de audio incompatible (líneas ~7864-7877) ──
    // MISMO comportamiento en todas las pantallas: se decide igual que desktop. Junto con el
    // scoring uniforme y el fix de AbortSignal, esto hace que el seek funcione en TV. NO volver
    // a poner `!isTvNow` acá: desviaba el HEVC al transcode y rompía el seek en TV (probado).
    const hevcOk = detectHevcSupport(getMediaSource());
    // AC3/EAC3 por hardware: la TV los decodifica en reproduccion directa aunque
    // MediaSource diga que no (medido en LG webOS, ver `detectAc3Support`). Sin esto,
    // en la TV se mandaban a convertir archivos que ahi se reproducen directos.
    //
    // Acotado a TV ADEMAS de la deteccion por capacidad (2026-10-12, a pedido). La
    // capacidad sola bastaria en teoria —Chrome y Firefox de escritorio responden
    // cadena vacia—, pero en MOVIL no se midio nunca: Safari de iOS podria declarar
    // soporte AC3 y sonar mudo igual, y no hay ninguna red que detecte un video sin
    // audio despues de arrancar. Hasta medirlo, escritorio y movil conservan la logica
    // de siempre: AC3 va a conversion. Lo unico comprobado en vivo es la TV.
    const ac3Ok = (opts.isTv?.() ?? false) && detectAc3Support(video);
    const { hasBadAudio } = checkBadAudioForDirectPlay(streamFn, !!rdId);

    // ── DECIDE EL CÓDEC REAL, NO EL NOMBRE (2026-08-02) ──────────────────────────────
    // El nombre del release miente en las DOS direcciones y hasta ahora solo se lo
    // corregía en una:
    //
    //   Nombre dice OK, archivo real es AC3   → ya se detectaba (ADR-009 fix 3, caso
    //     "El Padrino": Direct Play mudo en desktop, con audio en TV).
    //   Nombre dice MALO, archivo real sirve  → NO se detectaba. Caso real medido
    //     ("Sueños de Fuga"): `...1080P-Dual-Lat.mkv` no declara códec, así que la
    //     regla "MKV sin AAC = audio incompatible" lo mandaba a /t/. RD reporta que
    //     por dentro es h264 + aac. Le estuvimos pidiendo a RD que convirtiera un
    //     archivo que ya estaba en el formato correcto — y lo generaba a 0.70x, o sea
    //     se cortaba cada pocos segundos, teniendo Direct Play disponible.
    //
    // Con `rdId` se consulta SIEMPRE `/streaming/mediaInfos/{rdId}` (la misma llamada
    // que el camino transcode ya hacía más abajo) y ese dato manda sobre el nombre,
    // para audio Y para video. Si la llamada falla o el códec es desconocido (null),
    // el comportamiento queda EXACTAMENTE como antes: heurística por nombre.
    let realAudioOk: boolean | null = null; // true = decodificable nativo · false = no · null = sin dato
    let realIsHevc: boolean | null = null; // true = el video ES HEVC · false = no lo es · null = sin dato
    // Que idioma va a sonar en reproduccion directa: la PRIMERA pista del archivo.
    // Solo se usa para informar bien (panel y subtitulos), NO para desviar a /t/:
    // en TV no se convierte audio, aunque eso signifique quedarse en ingles.
    let primeraPistaEsEspanol: boolean | null = null;
    // Formatos que el navegador no decodifica (mpeg4 de .avi, wmv, vc1...). Sin esto se
    // intentaba reproducirlos directo y la imagen salia distorsionada.
    let videoNoReproducible = false;
    // Orden de las pistas de audio segun Real-Debrid, para el respaldo por
    // posicion de `applyPreferredAudioTrack` (ver su nota).
    let audioSegunRd: { indice: number; esEspanol: boolean; totalPistas: number } | null = null;
    // Una sola vez por carga: si la conversión tampoco da la pista, no se insiste.
    let yaFuiAPedirLaPista = false;
    // La copia elegida no tiene ninguna pista en un idioma que sirva (ver mediaInfos).
    let idiomaNoSirve = false;
    // Motivo por el que la copia elegida no es lo pedido ('' si lo es o no hay dato).
    let motivoNoEsLaPedida = motivoOtroEpisodioPorNombre(streamFn, pedido);
    if (rdId && !motivoNoEsLaPedida) {
      try {
        const info = parseMediaInfos(await opts.rdClient.fetchMediaInfos(rdId));
        // La misma validacion que los respaldos (validacionCopia): la pista que va a
        // sonar, no "alguna"; idioma con la regla del latino; video que se muestra.
        const v = validarCopia(info, {
          idiomaOriginal: selected.idiomaOriginal,
          nombreCopia: streamFn,
          equipo: { ac3: ac3Ok, hevc: hevcOk },
        });
        motivoNoEsLaPedida = motivoOtraObra(info, pedido);
        if (!motivoNoEsLaPedida && info.durationSec > 60) duracionEsperadaSec = info.durationSec;
        realAudioOk = v.audioSeOye;
        idiomaNoSirve = v.sinIdiomaAceptable;
        realIsHevc = v.esHevc;
        primeraPistaEsEspanol = v.primeraEsEspanol;
        audioSegunRd = { indice: v.indice, esEspanol: v.esEspanol, totalPistas: v.totalPistas };
        videoNoReproducible = v.videoNoSeMuestra;
        console.warn(
          `[RD] mediaInfos (códec REAL) → video: ${info.videoCodec ?? 'desconocido'} | audio: ${
            info.audio.map((a) => `${a.token}=${a.codec}`).join(', ') || 'sin pistas'
          }${ac3Ok ? ' | este equipo decodifica AC3 directo' : ''}${
            primeraPistaEsEspanol === false && info.audio.length > 1
              ? ' | la 1ra pista no es español → sonará en inglés con subtítulos'
              : ''
          }`
        );
      } catch {
        /* sin mediaInfos → heurística por nombre, como siempre */
      }
      if (playerStore.isStale(myGen)) return;
    }
    // El dato real manda; el nombre solo decide cuando no hay dato.
    const audioSirve = realAudioOk !== null ? realAudioOk : !hasBadAudio;
    const videoSirve =
      !videoNoReproducible && (realIsHevc !== null ? !realIsHevc || hevcOk : !streamIsX265 || hevcOk);
    // La copia de respaldo pasa por el mismo control de codec e idioma reales que la
    // elegida. Caso "Dreamcatcher": el respaldo `x265.10bit.5,1ch(xxxpav69).mkv` no
    // declaraba audio y por dentro era solo DTS; la TV abrio la imagen sin sonido.
    // Devuelve el motivo del rechazo, o '' si sirve o si RD no da el dato (como antes).
    const motivoRechazoRespaldo = async (url: string): Promise<string> => {
      try {
        const resuelta = await opts.rdClient.resolveProxyUrl(url);
        const nombre = decodeURIComponent(url.split('/').pop() || '') || null;
        const otroPorNombre = motivoOtroEpisodioPorNombre(nombre, pedido);
        if (otroPorNombre) return `no es lo pedido: ${otroPorNombre}`;
        const match = await opts.rdClient.findDownloadMatch(resuelta, url, nombre);
        if (!match?.id) return '';
        const info = parseMediaInfos(await opts.rdClient.fetchMediaInfos(match.id));
        const otraObra = motivoOtraObra(info, pedido);
        if (otraObra) return `no es lo pedido: ${otraObra}`;
        console.warn(
          `[RD] Respaldo, códec REAL → video: ${info.videoCodec ?? 'desconocido'} | audio: ${
            info.audio.map((a) => `${a.token}=${a.codec}`).join(', ') || 'sin pistas'
          }`
        );
        // La misma validacion que la copia elegida (validacionCopia). En un respaldo la
        // pista que corresponde tiene que ser la primera, que es la que suena directo.
        const v = validarCopia(info, {
          idiomaOriginal: selected.idiomaOriginal,
          nombreCopia: nombre,
          equipo: { ac3: ac3Ok, hevc: hevcOk },
        });
        const motivos: Record<string, string> = {
          'video-no-se-muestra': 'su video no se puede mostrar',
          'hevc-no-soportado': 'su video es HEVC y este equipo no lo reproduce',
          'audio-no-se-oye': 'su pista de audio no se puede reproducir en este equipo',
          'sin-idioma-aceptable': 'ninguna pista está en un idioma que sirva',
          'pista-correcta-no-es-la-primera': 'la primera pista está en otro idioma',
        };
        return v.veredicto === 'ok' ? '' : motivos[v.veredicto];
      } catch {
        return '';
      }
    };
    // iPhone y iPad no abren MKV. Medido el 2026-11-28 en un iPhone: el equipo responde
    // `canPlayType('video/x-matroska') = "no"`, la copia MKV de "Oddity" dio error a los
    // 20,8 s y otras cuatro MKV de respaldo tampoco sirvieron; la conversion arranco recien
    // a los ~55 s. Acotado a iOS: la TV y el computador si abren MKV (medido en la TV).
    const uaEquipo = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const esIos =
      /iphone|ipad|ipod/i.test(uaEquipo) ||
      (/macintosh/i.test(uaEquipo) && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1);
    const iosSinMkv = esIos && (video.canPlayType?.('video/x-matroska') || '') === '';
    const esUrlMkv = (url: string) => {
      try {
        return /\.mkv$/i.test(decodeURIComponent(url.split('?')[0].split('/').pop() || ''));
      } catch {
        return false;
      }
    };
    const elegidaEsMkvSinSoporte = iosSinMkv && /\.mkv$/i.test(streamFn || '');
    // Respaldos en orden; los viejos registros guardados solo traen `altOpenableUrl`.
    const listaRespaldos: string[] = (
      selected.respaldos?.length ? selected.respaldos : selected.altOpenableUrl ? [selected.altOpenableUrl] : []
    ).filter((url) => !(iosSinMkv && esUrlMkv(url)));
    const nombreDeUrl = (url: string): string => {
      try {
        return decodeURIComponent(url.split('/').pop() || url);
      } catch {
        return url;
      }
    };
    // Prueba los respaldos en orden: verifica cada uno con RD y reproduce el primero que
    // pasa y abre. Devuelve su URL, o null si ninguno sirvio.
    const probarRespaldos = async (): Promise<string | null> => {
      // Las verificaciones van en paralelo: cada una tarda lo que tarda RD en responder
      // y en serie se sumaban. Despues se prueban en el orden de la lista.
      // Pedirle una copia a Torrentio la agrega a la cuenta de RD. Las que no estaban
      // antes de verificar se anotan para borrarlas al cerrar, como el resto (ADR-006).
      const hashDe = (url: string) => (url.match(/\/([a-f0-9]{40})\//i)?.[1] || '').toLowerCase();
      const hashesCandidatos = new Set(listaRespaldos.map(hashDe).filter(Boolean));
      const yaEstaban = await (opts.rdClient.fetchTorrents?.() ?? Promise.resolve(null)).catch(() => null);
      const rechazos = await Promise.all(listaRespaldos.map((url) => motivoRechazoRespaldo(url)));
      if (yaEstaban) {
        const antes = new Set(yaEstaban.map((t) => t.hash));
        const despues = await (opts.rdClient.fetchTorrents?.() ?? Promise.resolve([])).catch(() => []);
        for (const t of despues) {
          if (hashesCandidatos.has(t.hash) && !antes.has(t.hash)) sessionTorrentIds.add(t.id);
        }
      }
      if (playerStore.isStale(myGen)) return null;
      for (let i = 0; i < listaRespaldos.length; i++) {
        const url = listaRespaldos[i];
        const rechazo = rechazos[i];
        if (rechazo) {
          console.warn(`[RD] Respaldo descartado (${rechazo}): ${nombreDeUrl(url)}`);
          continue;
        }
        console.warn(`[RD] Probando respaldo: ${nombreDeUrl(url)}`);
        await _shakaDetachAndWait();
        if (playerStore.isStale(myGen)) return null;
        motivoFalloDirecto = '';
        const abrio = await tryHevcDirectPlay(video, url, params.startPositionSec);
        if (playerStore.isStale(myGen)) return null;
        if (abrio) return url;
      }
      return null;
    };
    // Deja corriendo un respaldo que ya abrio: pista de audio, aviso al panel y vigilancia.
    // El orden de pistas de RD medido sobre la elegida no vale para otro archivo; el
    // respaldo ya se verifico con su propia primera pista en el idioma correcto.
    const arrancarRespaldo = (url: string, diceLatino: boolean) => {
      const pistasR = (video as HTMLVideoElement & { audioTracks?: AudioTrackListLike }).audioTracks;
      const enEspanolR = pistasR && pistasR.length ? applyPreferredAudioTrack(pistasR, diceLatino, null) : null;
      console.warn('[RD] ✅ La otra copia SÍ abrió — reproducción directa, sin convertir');
      opts.onStreamReady?.({ selected, hasNativeSpanish: enEspanolR ?? false, spanishTrack: null });
      startStallMonitor(video, myGen, recoverReloadSrc(url));
      medirAudioDecodificado(video);
      isLoadingRd.value = false;
    };
    // En TV la conversion se corta. Si ninguna copia cacheada cumple la regla, se pasa al
    // siguiente reproductor en vez de convertir (decision del usuario, 2026-11-16). En
    // escritorio se sigue convirtiendo: es lo que da sonido a las copias con AC3.
    const enTv = opts.isTv?.() ?? false;
    const siguienteReproductor = (motivo: string) => {
      console.warn(`[RD] Ninguna copia cacheada cumple (${motivo}) → siguiente reproductor`);
      opts.onToast('⚠️ Ninguna copia se puede ver directo — cambiando de reproductor');
      opts.onFallbackToNextSource();
      isLoadingRd.value = false;
    };
    // Formato que el navegador no puede mostrar: se cambia de reproductor, igual que
    // cuando RD no tiene la pelicula. Caso real "Scrapbook" (2026-10-17): `Scrapbook
    // 2000.avi`, unica copia del catalogo, con video MPEG-4 Parte 2. Convertirlo es
    // posible pero el resultado salio distorsionado, asi que quedarse en RD no aporta.
    // Los reproductores de respaldo traen su propia copia ya convertida a formato web.
    //
    // Es una clase acotada y detectable: formatos de los 2000 (mpeg4 de .avi, wmv, vc1,
    // mpeg2, theora, realvideo, flash). El usuario siempre puede volver a RD con el
    // boton de la barra superior.
    // La copia elegida no es lo pedido (otro capitulo, o una duracion imposible). No se
    // abre: se prueban los respaldos, que pasan por el mismo control, y si ninguno sirve,
    // el siguiente reproductor. Antes de este control se validaba un archivo y se abria
    // otro (Crystal Lake, 2026-12-27).
    if (motivoNoEsLaPedida) {
      console.warn(`[RD] La copia elegida no es la pedida (${motivoNoEsLaPedida}) → probando otras copias cacheadas`);
      const otraPorIdentidad = listaRespaldos.length ? await probarRespaldos() : null;
      if (playerStore.isStale(myGen)) return;
      if (otraPorIdentidad) {
        arrancarRespaldo(otraPorIdentidad, nombreDiceLatino(nombreDeUrl(otraPorIdentidad)));
        return;
      }
      siguienteReproductor(`la copia no es la pedida: ${motivoNoEsLaPedida}`);
      return;
    }

    if (videoNoReproducible) {
      // ── Antes de abandonar RD: probar la OTRA copia cacheada (2026-11-15) ──────────
      // Caso real "Cat's Eye" (1985), log de la TV: de 30 copias se eligió `Cats Eye.avi`
      // (mpeg4/mp3), se descubrió acá que no se puede mostrar y se salía a UnlimPlay
      // dejando las otras 29 SIN PROBAR, entre ellas una `REMASTERED 1080p BluRay HEVC`
      // cacheada que la TV decodifica directo. La película terminaba en el cartel
      // "Película no encontrada" estando disponible.
      //
      // Es el MISMO reintento que ya existía para cuando el `<video>` tira error (caso
      // "Frontier(s)", más abajo): una sola vez, con una copia de otro contenedor, ANTES
      // de reproducir nada. Si la alternativa tampoco abre, sigue al camino de siempre,
      // así que el peor resultado posible es el comportamiento anterior.
      if (listaRespaldos.length) {
        console.warn(
          '[RD] Códec de video que el navegador no muestra → probando otra copia cacheada antes de cambiar de reproductor'
        );
        opts.onToast('⚠️ Copia en formato antiguo — probando otra copia...');
        const otraPorCodec = await probarRespaldos();
        if (playerStore.isStale(myGen)) return;
        if (otraPorCodec) {
          const pistas = (video as HTMLVideoElement & { audioTracks?: AudioTrackListLike }).audioTracks;
          const diceLatino = nombreDiceLatino(streamFn);
          // `audioSegunRd` NO se pasa: ese orden de pistas se midió sobre el archivo que
          // se acaba de rechazar, y aplicarlo a otra copia activaría la pista equivocada.
          const enEspanol = pistas && pistas.length ? applyPreferredAudioTrack(pistas, diceLatino, null) : null;
          console.warn('[RD] ✅ La otra copia SÍ abrió — reproducción directa, sin cambiar de reproductor');
          opts.onStreamReady?.({ selected, hasNativeSpanish: enEspanol ?? false, spanishTrack: null });
          startStallMonitor(video, myGen, recoverReloadSrc(otraPorCodec));
          isLoadingRd.value = false;
          return;
        }
      }
      console.warn('[RD] Códec de video que el navegador no muestra → cambiando de reproductor');
      opts.onToast('⚠️ Copia en formato antiguo — cambiando de reproductor');
      opts.onFallbackToNextSource();
      isLoadingRd.value = false;
      return;
    }

    // ── rdId NULL → derivar download id del link crudo y correr /t/ (AAC) ────────────
    // Bug real "El Padrino" (confirmado con el reproductor OFICIAL de RD: Audio=aac,
    // Format=mpd, streaming-{id}): el archivo SÍ está en RD y su /t/ da AAC, pero como
    // el release está mal etiquetado (nombre interno distinto) no matchea en /downloads
    // → rdId null → NUNCA se intentaba /t/ → caía al Direct Play del crudo AC3 → mudo en
    // desktop. Acá, para rdId null, se sigue el link crudo server-side para obtener el
    // download id (igual que hace RD) y se corre /t/. Si funciona → AAC en TODOS los
    // dispositivos (consistente). Si no → sigue al Direct Play de siempre (fallback seguro).
    if (!rdId && streamUrl) {
      try {
        loadingMessage.value = '🔍 Preparando streaming avanzado...';
        const derivedRaw = await resolveRawToRdId(streamUrl);
        // Registrar el torrent creado (ADR-006 extendido) para borrarlo al cerrar/
        // cambiar título — antes quedaba pegado en la cuenta para siempre.
        if (derivedRaw.torrentId) sessionTorrentIds.add(derivedRaw.torrentId);
        const derivedId = derivedRaw.rdId;
        if (playerStore.isStale(myGen)) return;
        if (derivedId) {
          console.warn('[/t/] rdId derivado del link crudo:', derivedId, '→ intentando /t/ (AAC)');
          isTpipeline.value = false;
          tpipelineState = null;
          const ok = await tryTpipeline({ video, rdId: derivedId, myGen, selected, streamFn, startPositionSec: params.startPositionSec });
          if (ok) {
            isLoadingRd.value = false;
            return;
          }
          if (playerStore.isStale(myGen)) return;
          console.warn('[/t/] derivado no arrancó → sigue al flujo normal (Direct Play)');
        } else {
          console.warn('[/t/] sin download id derivable del link crudo → flujo normal');
        }
      } catch (e) {
        console.warn('[/t/] resolveRaw falló → flujo normal:', e);
      }
    }

    // ── PLAY DIRECTO (HTTP Range = seek instantáneo, sin transcode) ──────────────────
    // Se intenta para H264 (cualquier device) o HEVC con soporte real (desktop/iOS, NO TV).
    // ⚠️ NO se restringe a contenedor MP4: las versiones CACHEADAS de RD (incluidas MKV)
    // SÍ se reproducen directo (RD las sirve seekables) — restringir a MP4 rompía títulos
    // que antes andaban (La Momia/Michael: su única versión cacheada es MKV). Si el directo
    // falla (p.ej. MKV no soportado), `tryHevcDirectPlay` devuelve false y cae al transcode.
    // El contenedor MP4 ya se prioriza en el SCORING (no hace falta bloquear acá).
    // Ninguna pista de la elegida esta en latino, español, el original o ingles: va a
    // sonar en otro idioma tanto en directo como convertida. Se prueban las otras
    // copias y, si ninguna sirve, el siguiente reproductor, en cualquier equipo.
    if (idiomaNoSirve) {
      console.warn('[RD] La copia elegida no tiene ninguna pista en un idioma que sirva → probando otras copias cacheadas');
      const otraPorIdioma = listaRespaldos.length ? await probarRespaldos() : null;
      if (playerStore.isStale(myGen)) return;
      if (otraPorIdioma) {
        const diceLatinoI = nombreDiceLatino(streamFn);
        arrancarRespaldo(otraPorIdioma, diceLatinoI);
        return;
      }
      siguienteReproductor('ninguna copia tiene audio en un idioma que sirva');
      return;
    }
    const canTryDirect = videoSirve && audioSirve && !elegidaEsMkvSinSoporte;
    if (canTryDirect) {
      console.warn(
        `[RD] Direct Play: intentando — video ${realIsHevc !== null ? 'VERIFICADO' : 'por nombre'}, audio ${
          realAudioOk !== null ? 'VERIFICADO' : 'por nombre'
        }`
      );
      // Shaka de una reproducción anterior podría seguir enganchado al MISMO <video>
      // (es el mismo elemento del DOM para todos los títulos). Con el MediaSource puesto,
      // asignar `video.src` no arranca y el intento muere por timeout aunque el archivo
      // esté perfecto. Se espera a que suelte el elemento antes de tocarlo.
      await _shakaDetachAndWait();
      if (playerStore.isStale(myGen)) return;
      // Una pista que solo dice "spa"/"es" no aclara si es latino o castellano. El
      // NOMBRE del release si: `...ENG.LATINO.HINDI...` o `Dual-Lat` estan diciendo que
      // ese "spa" es latino. Sin esa señal, una pista ambigua no se activa, por la regla
      // de siempre: mejor ingles con subtitulos que castellano.
      const nombreLatino = nombreDiceLatino(streamFn);

      motivoFalloDirecto = '';
      // Caso "Dreamcatcher" (2026-11-16): la MP4 verificada por RD no recibio ni un dato
      // en 10 s dos veces seguidas y a la tercera abrio bien. Si RD ya confirmo audio y
      // video, en TV se le da mas margen antes de pasar a otra copia.
      const copiaVerificada = realAudioOk === true && realIsHevc !== null && videoSirve;
      const esperaInicial = enTv && copiaVerificada ? ESPERA_COPIA_VERIFICADA_TV_MS : HEVC_DIRECT_PLAY_TIMEOUT_MS;
      if (esperaInicial !== HEVC_DIRECT_PLAY_TIMEOUT_MS) {
        console.warn(`[RD] Copia verificada por RD → espera de hasta ${esperaInicial / 1000}s para abrir`);
      }
      const played = await tryHevcDirectPlay(video, streamUrl, params.startPositionSec, esperaInicial);
      if (played) {
        // ── Elegir la pista de audio (2026-10-12) ───────────────────────────────
        // La reproduccion directa arranca con la PRIMERA pista del contenedor, asi que
        // una copia con el latino en la 2da sonaba en ingles. Comprobado en vivo en un
        // LG webOS: la TV expone `audioTracks` y DEJA cambiarla; con "Un lugar tranquilo
        // 2" el audio paso a español manteniendo la reproduccion directa. Asi se
        // consigue latino SIN convertir, que era el unico caso que quedaba condenado a
        // pasar por /t/ y a cortarse.
        //
        // `applyPreferredAudioTrack` activa latino, o español si no hay latino, y
        // COMPRUEBA que haya quedado activa: si el navegador acepta la asignacion pero
        // no la aplica, devuelve false y la reproduccion se sigue tratando como
        // no-español, con los subtitulos encendidos.
        const pistas = (video as HTMLVideoElement & { audioTracks?: AudioTrackListLike }).audioTracks;
        const sonandoEnEspanol =
          pistas && pistas.length ? applyPreferredAudioTrack(pistas, nombreLatino, audioSegunRd) : null;
        if (sonandoEnEspanol !== null) {
          console.warn(
            `[RD] Direct Play: ${pistas!.length} pistas de audio → ${
              sonandoEnEspanol ? 'activada la de español' : 'sin pista en español, queda el idioma original'
            }`
          );
        }

        // ── El equipo no deja elegir la pista: ir a conversion a pedirla ──────────
        // Caso real "Frontier(s)" (2026-11-15, log de la TV). Pelicula francesa. La
        // copia trae `rus1=ac3, fre1=dts`, o sea el doblaje ruso PRIMERO y el frances
        // original segundo. En reproduccion directa suena la primera, y el televisor
        // expone UNA sola pista (`Direct Play: 1 pistas de audio`), asi que
        // `applyPreferredAudioTrack` no tiene nada que cambiar: la pelicula francesa
        // sonaba en ruso.
        //
        // No se arregla eligiendo otra copia: la rusa era la unica cacheada en la
        // cuenta, y la clase de reproduccion manda sobre el puntaje, asi que ninguna
        // penalizacion la saca de ahi. La unica via es pedirle la pista a Real-Debrid,
        // y eso es el pipeline /t/, que SI selecciona pista por nombre.
        //
        // Deliberadamente acotado, porque convertir puede cortar y hasta ahora en TV
        // no se convertia por audio: solo cuando el archivo tiene mas de una pista,
        // la que corresponde NO es la primera, y el navegador expone menos pistas de
        // las que el archivo tiene (o sea, no hay forma de cambiarla). Si algo de eso
        // no se cumple, sigue el camino de siempre.
        const expuestas = pistas?.length ?? 0;
        const noSePuedeElegir =
          !!audioSegunRd &&
          audioSegunRd.indice > 0 &&
          audioSegunRd.totalPistas > 1 &&
          expuestas < audioSegunRd.totalPistas &&
          !!rdId;
        if (noSePuedeElegir && enTv) {
          console.warn(
            `[RD] Este equipo expone ${expuestas} de ${audioSegunRd!.totalPistas} pistas y la que corresponde es la ${
              audioSegunRd!.indice + 1
            } → probando otras copias cacheadas`
          );
          const otraPorIdioma = listaRespaldos.length ? await probarRespaldos() : null;
          if (playerStore.isStale(myGen)) return;
          if (otraPorIdioma) {
            arrancarRespaldo(otraPorIdioma, nombreLatino);
            return;
          }
          video.pause();
          siguienteReproductor('la primera pista está en otro idioma y el equipo no deja cambiarla');
          return;
        }
        if (noSePuedeElegir && !yaFuiAPedirLaPista) {
          yaFuiAPedirLaPista = true;
          console.warn(
            `[RD] Este equipo expone ${expuestas} de ${audioSegunRd!.totalPistas} pistas y la que corresponde es la ${
              audioSegunRd!.indice + 1
            } → pidiendosela a RD por conversión`
          );
          opts.onToast('🔊 Buscando la pista de audio correcta...');
          const desde = Math.max(video.currentTime, params.startPositionSec ?? 0);
          const conPista = await tryTpipeline({ video, rdId, myGen, selected, streamFn, startPositionSec: desde });
          if (conPista) {
            isLoadingRd.value = false;
            return;
          }
          // Si la conversion no sale, se vuelve al camino de siempre: antes
          // reproduciendo en el idioma que sea que quedarse sin imagen.
          console.warn('[RD] La conversión no salió → se sigue con la reproducción directa');
        }

        // Que idioma suena DE VERDAD. Manda lo que informa el propio <video>; si no
        // expone pistas, el dato de mediaInfos sobre la primera; y recien sin nada de
        // eso, el nombre. El nombre miente: `...ENG.LATINO.HINDI...` decia que habia
        // latino mientras sonaba ingles, y con ese dato el panel mostraba "Español" y
        // apagaba los subtitulos.
        const hasSpaDirect =
          sonandoEnEspanol !== null
            ? sonandoEnEspanol
            : primeraPistaEsEspanol !== null
              ? primeraPistaEsEspanol
              : isDualLatFilename(streamFn);
        opts.onStreamReady?.({ selected, hasNativeSpanish: hasSpaDirect, spanishTrack: null });
        startStallMonitor(video, myGen, recoverReloadSrc(streamUrl));
        medirAudioDecodificado(video);
        // Toast "Seek fluido" quitado (a pedido) — un solo mensaje "Cargando…", sin toasts.
        isLoadingRd.value = false;
        return;
      }
      // ── Reintento con otra copia cuando el archivo NO SE PUEDE ABRIR (2026-10-17) ──
      // Caso real "Frontier(s)", leido en el log de la TV: la copia elegida era un MKV y
      // el navegador del televisor la rechazo con error a los 2 s. En el mismo pool habia
      // un MP4 con H264 + AC3 que esa TV reproduce directo, pero la pelicula terminaba en
      // conversion y cortandose.
      //
      // Esto NO es el Plan B que se elimino en ADR-010: aquel cambiaba de copia EN MEDIO
      // de la reproduccion por sospecha de lentitud. Esto ocurre ANTES de reproducir
      // nada, disparado por un error concreto del <video>, y se intenta UNA sola vez. Si
      // la alternativa tampoco abre, se sigue al mismo camino de siempre, asi que el peor
      // resultado posible es el comportamiento actual.
      const motivoDeLaElegida = motivoFalloDirecto;
      let otraCopia: string | null = null;
      if (!played && motivoFalloDirecto && listaRespaldos.length) {
        console.warn('[RD] El archivo no abrió — probando otras copias cacheadas antes de convertir');
        otraCopia = await probarRespaldos();
        if (playerStore.isStale(myGen)) return;
        // Si ningun respaldo sirvio, el aviso en pantalla explica por que fallo la elegida.
        if (!otraCopia) motivoFalloDirecto = motivoDeLaElegida;
      }
      if (otraCopia) {
        arrancarRespaldo(otraCopia, nombreLatino);
        return;
      }
      if (enTv && rdId) {
        siguienteReproductor(motivoFalloDirecto || 'la copia elegida no abrió');
        return;
      }

      // Avisar POR QUE se deja la reproduccion directa. Antes pasaba en silencio a
      // conversion y el usuario solo notaba que esa pelicula se pausaba, sin forma de
      // saber si fue porque el archivo no abrio o porque de entrada habia que
      // convertirla. En TV no hay consola, asi que el unico canal es la pantalla.
      if (motivoFalloDirecto) {
        opts.onToast(`⚠️ Sin reproducción directa: ${motivoFalloDirecto} — puede cortarse`);
      }
      // Directo falló. Si era HEVC sin rdId → contenido bloqueado/no disponible (líneas ~7905-7911).
      // (Para H264 que falla —p.ej. MKV no reproducible directo— simplemente seguimos al transcode.)
      if (streamIsX265 && !rdId) {
        loadingMessage.value = '🚫 Película no disponible — cambiando de reproductor...';
        await new Promise((r) => setTimeout(r, BLOCKED_MESSAGE_WAIT_MS));
        if (playerStore.isStale(myGen)) return;
      }
      // continúa al transcode
    }

    // La elegida no cumple de entrada (audio o video que el equipo no reproduce): en TV
    // se prueban las otras copias verificadas y, si ninguna sirve, el siguiente reproductor.
    if (!canTryDirect && rdId && (enTv || elegidaEsMkvSinSoporte)) {
      const motivoElegida = elegidaEsMkvSinSoporte
        ? 'es MKV y este equipo no abre MKV'
        : !videoSirve
          ? 'su video no se reproduce en este equipo'
          : 'su audio no se reproduce en este equipo';
      console.warn(`[RD] La copia elegida no cumple (${motivoElegida}) → probando otras copias cacheadas`);
      const otra = listaRespaldos.length ? await probarRespaldos() : null;
      if (playerStore.isStale(myGen)) return;
      if (otra) {
        const diceLatinoR = nombreDiceLatino(streamFn);
        arrancarRespaldo(otra, diceLatinoR);
        return;
      }
      if (enTv) {
        siguienteReproductor(motivoElegida);
        return;
      }
      // Fuera de la TV, sin copia que abra directo se convierte, como siempre.
      console.warn('[RD] Ninguna copia abre directo en este equipo → conversión');
    }

    // ── Pipeline /t/ — upgrade transparente (far-seek + AAC para cualquier archivo) ──
    // Se intenta SIEMPRE que haya rdId. Si falla, cae al transcode legacy sin corte.
    if (rdId) {
      isTpipeline.value = false;
      tpipelineState = null;
      const tpipelineOk = await tryTpipeline({ video, rdId, myGen, selected, streamFn, startPositionSec: params.startPositionSec });
      if (tpipelineOk) {
        isLoadingRd.value = false;
        return;
      }
      if (playerStore.isStale(myGen)) return;
      // /t/ falló → seguir al transcode legacy (transparente)
      console.warn('[/t/] Fallback → transcode DASH legacy');
    }

    // ── Transcode vía RD API + probe de audio español (líneas ~7915-7964) ──
    let hlsUrl: string | null = null;
    let hasNativeSpanish = false;
    let detectedSpanishTrack: string | null = null;
    dashBaseUrl.value = null;
    activeTrack.value = 'eng1';
    spanishTrack.value = null;

    if (rdId) {
      try {
        const tcData = await opts.rdClient.fetchTranscode(rdId);
        const dashUrlBase = pickDashUrlFromTranscode(tcData);
        const hlsFallback = pickHlsFallbackFromTranscode(tcData as Parameters<typeof pickHlsFallbackFromTranscode>[0]);

        let finalDashUrl = dashUrlBase;
        const isDualLat = isDualLatFilename(streamFn);

        if (dashUrlBase) {
          // FASE 3 (GENERAL): pedirle a RD las pistas REALES del archivo (mediaInfos) y
          // usar el TOKEN exacto de audio español (ej. 'lat1') → audio nativo en español
          // sin adivinar. Aplica a CUALQUIER título cuyo archivo tenga pista español, no
          // solo a los "Dual-Lat" por nombre. Si el archivo no tiene español (ej. La Momia
          // Dr4gon = ita/eng), devuelve null → queda en inglés + subtítulo (OpenSubtitles).
          let token: string | null = null;
          try {
            token = pickSpanishAudioToken(parseMediaInfos(await opts.rdClient.fetchMediaInfos(rdId)));
          } catch {
            token = null;
          }
          if (token) {
            const url = buildSpanishTrackUrl(dashUrlBase, token);
            if (url) {
              finalDashUrl = url;
              hasNativeSpanish = true;
              detectedSpanishTrack = token;
            }
          } else if (isDualLat) {
            // Fallback: el nombre sugiere Dual-Lat pero mediaInfos no resolvió → sondeo HEAD.
            const probe = await probeSpanishDashTrack(dashUrlBase, fetch);
            finalDashUrl = probe.finalUrl;
            hasNativeSpanish = probe.hasNativeSpanish;
            detectedSpanishTrack = probe.track;
          }
        }

        if (dashUrlBase) dashBaseUrl.value = buildDashBaseUrl(dashUrlBase);

        hlsUrl = finalDashUrl || hlsFallback;
        // NOTA: el player oficial de RD reproduce estos AC3/MKV fluido con `profile=full`
        // (no 720p). Forzar 720p ROMPÍA la reproducción → se usa la calidad original `full`
        // que devuelve el transcode (la receta que RD mismo usa).
      } catch (e) {
        hlsUrl = null;
        console.log('[RD] Error transcode:', e);
      }
    }

    if (hlsUrl) {
      opts.onStreamReady?.({ selected, hasNativeSpanish, spanishTrack: detectedSpanishTrack });
      if (isDashManifest(hlsUrl)) {
        await loadDashViaShaka({
          video,
          url: hlsUrl,
          isBadAudio: hasBadAudio,
          hasNativeSpanish,
          spanishTrackName: detectedSpanishTrack,
          myGen,
        });
      } else {
        await loadHlsTranscoded({ video, url: hlsUrl, isBadAudio: hasBadAudio, streamFilename: streamFn, myGen });
      }
    } else if (streamIsX265 && fallbackUrl) {
      loadX265FallbackDirect(video, fallbackUrl, myGen);
    } else {
      loadDirectPlay(video, streamUrl, myGen);
    }

    isLoadingRd.value = false;
  }

  // ── Switching de pista de audio en el panel de ajustes ───────────────────
  // Preserva `spSwitchAudio` COMPLETO (líneas ~4324-4426): mutex anti-doble-click,
  // toasts de progreso, overlay de carga con mensajes escalonados, watchdog de
  // 90s que revierte a la pista anterior si el transcode en frío no arranca, y
  // re-enganche de subtítulos según el idioma resultante (delegado al llamador
  // vía `onAudioTrackChanged`, que conoce `subtitles`/`streamImdbId`).
  let switchingAudio = false; // equivalente a `_switchingAudio` (línea ~4324)

  function buildAudioSwitchTimeline(): [number, string][] {
    // Preserva `_msgs` EXACTO (líneas ~4356-4361) — distinto del timeline de
    // `buildLoadingMessageTimeline` (ese es para la carga inicial del stream).
    return [
      [3000, '⏳ El servidor está preparando el audio...'],
      [10000, '🎬 Transcodificando audio (puede tardar)...'],
      [25000, '⚙️ Aún procesando, casi listo...'],
      [50000, '⏱️ Transcode en frío — un poco más...'],
    ];
  }

  async function switchAudioTrack(track: string) {
    const video = opts.videoRef.value;
    if (!video || !dashBaseUrl.value || track === activeTrack.value) return;
    if (switchingAudio) {
      opts.onToast('⏳ Espera, cambiando audio...');
      return;
    }
    switchingAudio = true;

    const candidateUrl = dashBaseUrl.value + track + '/none/aac/full.mpd';
    const startTime = video.currentTime;
    const isEng = track === 'eng1';
    const prevTrack = (isEng ? spanishTrack.value : 'eng1') ?? 'eng1';

    activeTrack.value = track;
    opts.onToast(isEng ? '🇬🇧 Cambiando a inglés...' : '🇪🇸 Cambiando a español...');

    // Overlay de carga — preserva líneas ~4347-4350
    loadingMessage.value = isEng ? '🇬🇧 Cargando audio en inglés...' : '🇪🇸 Cargando audio en español...';
    opts.onAudioSwitchStart?.();

    let started = false;
    const timers = buildAudioSwitchTimeline().map(([delay, msg]) =>
      setTimeout(() => {
        if (!started) loadingMessage.value = msg;
      }, delay)
    );
    const clearAudioTimers = () => timers.forEach(clearTimeout);

    // Detectar reproducción real — preserva `_onAdvance` (líneas ~4366-4374)
    const onAdvance = () => {
      if (video.currentTime > 0.15 && !video.paused) {
        started = true;
        clearAudioTimers();
        opts.onAudioSwitchEnd?.();
        video.removeEventListener('timeupdate', onAdvance);
        clearTimeout(failWatchdog);
      }
    };
    const tryPlay = () => video.play().catch(() => {});

    // Watchdog de fallo: si tras 90s no arrancó → revertir — preserva líneas ~4378-4388
    const failWatchdog = setTimeout(() => {
      if (!started) {
        clearAudioTimers();
        video.removeEventListener('timeupdate', onAdvance);
        opts.onAudioSwitchEnd?.();
        opts.onToast('⚠️ El audio tardó demasiado — volviendo al anterior');
        switchingAudio = false;
        activeTrack.value = prevTrack;
        void switchAudioTrack(track === 'eng1' ? prevTrack : 'eng1'); // revertir
      }
    }, AUDIO_SWITCH_WATCHDOG_MS);

    try {
      // Cargar desde el inicio (RD lo tiene listo); luego saltar a la posición —
      // preserva el comentario y el flujo de líneas ~4391-4404
      await _shakaLoad(video, candidateUrl);
      // Si el monitor de stall está activo, que recargue ESTA pista si hay que recuperar.
      if (stallTimer) currentDashUrl = candidateUrl;
      if (startTime > 3) {
        const seekWhenReady = () => {
          try {
            video.currentTime = startTime;
          } catch {
            /* silenciar — preserva el `catch(e){}` vacío de la línea ~4397 */
          }
          video.removeEventListener('loadeddata', seekWhenReady);
        };
        video.addEventListener('loadeddata', seekWhenReady);
      }
      video.addEventListener('timeupdate', onAdvance);
      video.addEventListener('canplay', tryPlay);
      tryPlay();

      opts.onAudioTrackChanged?.(isEng);
      opts.onToast(isEng ? '🇬🇧 Audio en inglés' : '🇪🇸 Audio en español');
    } catch (e) {
      console.warn('[SHAKA] Error cambiando de pista de audio:', e);
      clearAudioTimers();
      clearTimeout(failWatchdog);
      opts.onAudioSwitchEnd?.();
      opts.onToast('⚠️ Error al cambiar audio — intenta de nuevo');
      activeTrack.value = prevTrack;
    } finally {
      switchingAudio = false;
    }
  }

  function destroy() {
    // El reloj que mantiene vivo el enlace se para acá también: si no, seguiría
    // pidiendo cada dos minutos después de salir del reproductor.
    detenerMantenerEnlace();
    urlDirectaActual = null;
    // CRÍTICO: pausar y vaciar el <video>. Un <video> que quedó reproduciendo sigue
    // sonando (audio) aunque se quite del DOM hasta hacer pause() explícito → era el
    // "se escucha el sonido aunque volví al menú".
    const v = opts.videoRef.value;
    if (v) {
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch {
        /* silenciar */
      }
    }
    clearMsgTimers();
    clearStallMonitor();
    cleanupServerTorrent(); // borrar en RD el torrent activo al cerrar (ADR-006)
    isTpipeline.value = false;
    tpipelineSeeking.value = false;
    tpipelineState = null;
    tpipelineOffset.value = 0;
    if (_tSeekTimer) { clearTimeout(_tSeekTimer); _tSeekTimer = null; }
    _tReloading = false;
    quitarSaltoNativo?.();
    _shakaDestroy();
    const w = window as unknown as { hlsInstance?: { destroy(): void } | null };
    if (w.hlsInstance) {
      w.hlsInstance.destroy();
      w.hlsInstance = null;
    }
  }

  return {
    loadingMessage,
    isLoadingRd,
    dashBaseUrl,
    activeTrack,
    spanishTrack,
    loadRdSource,
    switchAudioTrack,
    destroy,
    isTpipeline,
    tpipelineDuration,
    tpipelineOffset,
    tpipelineSeeking,
    tpipelineSeekTo,
  };
}
