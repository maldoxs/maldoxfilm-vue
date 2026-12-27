<script setup lang="ts">
/**
 * VideoPlayer — el `<video>` + barra de controles custom estilo Netflix +
 * overlay de carga + overlay de subtítulos, todo orquestado.
 *
 * Reemplaza el núcleo del reproductor (líneas ~3732-3826 de assets/index.html):
 * `#playerFrame`/`#playerVideo`/`#playerLoading`/`#nfControls` + sus paneles.
 * Combina los composables ya escritos:
 *   - `usePlayer`      → carga RD (HEVC/transcode/HLS/Shaka/watchdogs)
 *   - `useSubtitles`   → búsqueda/parseo/overlay de subtítulos
 *   - `useFullscreen`  → fullscreen custom
 *   - `useNetflixControls` → barra de controles (`#nfControls`)
 *
 * GANANCIA REAL vs el original: el árbol de `getElementById`/`innerHTML`/
 * `classList` disperso entre 8 funciones (`_nfSetupControls`, `_injectSubtitle`,
 * `loadPlayerSource`, `enterPlayerFullscreen`, ...) se vuelve un único
 * componente con `<template>` declarativo — el estado vive en los composables,
 * el DOM lo gestiona Vue.
 *
 * Esta vista NO reimplementa la carga de fuentes-iframe (UnlimPlay/vidlink) —
 * eso vive en `PlayerView.vue` (Fase 5), que es quien conoce `playerState`/
 * `SOURCES` y decide cuál `<VideoPlayer>` o `<iframe>` mostrar.
 */
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import SubtitleOverlay from './SubtitleOverlay.vue';
import PlayerSettingsPanel from './PlayerSettingsPanel.vue';
import { esGrabacionDeSala } from '../../services/streamSelector';
import { usePlayer, type UsePlayerReturn } from '../../composables/usePlayer';
import { useSubtitles } from '../../composables/useSubtitles';
import { useFullscreen } from '../../composables/useFullscreen';
import { FULLSCREEN_PATH_D } from '../../services/fullscreen';
import { useNetflixControls, formatNfTime } from '../../composables/useNetflixControls';
import { useToast } from '../../composables/useToast';
import { usePlayerStore } from '../../stores/player';
import { useDeviceStore } from '../../stores/device';
import { useAppServices } from '../../composables/useAppServices';
import type { RdStreamResolver } from '../../services/rdStream';
import type { RealDebridClient } from '../../services/realdebrid';

const props = defineProps<{
  rdStreamResolver: RdStreamResolver;
  rdClient: RealDebridClient;
  title: string;
  /** Backdrop de la peli (URL TMDB) — fondo del loader durante seek/carga (sobre todo en TV). */
  backdropUrl?: string;
  /** Duración de la peli (seg, de TMDB) — fallback cuando `video.duration` es Infinity (transcode RD). */
  runtimeSec?: number;
  /**
   * Estado del fullscreen DE PÁGINA (el de `PlayerView`, que cubre la flecha "Volver"
   * + topbar). El botón ⛶ de la barra de controles NO usa el fullscreen local de este
   * componente (acotado a su wrapper → escondía la flecha); delega en el de página vía
   * `toggle-fullscreen`. Esta prop solo alimenta el ícono para mantenerlo en sync.
   */
  pageFullscreen?: boolean;
}>();

const emit = defineEmits<{
  (e: 'fallback-to-next-source'): void;
  /** El usuario tocó el ⛶ de la barra → que `PlayerView` togglee su fullscreen de página. */
  (e: 'toggle-fullscreen'): void;
  /**
   * started — el video RD arrancó de verdad (equiv. `hideLoadingAndStart`,
   * línea ~7808). `PlayerView` lo escucha para arrancar `startProgressTracking`/
   * `scheduleAutoNext` — esa orquestación NO vive aquí (ver nota de cabecera:
   * "Esta vista NO reimplementa la carga de fuentes-iframe... eso vive en
   * PlayerView.vue"); este componente solo avisa CUÁNDO arrancó.
   */
  (e: 'started'): void;
  /**
   * native-fullscreen-exit — en mobile el usuario salió del fullscreen nativo
   * de iOS (la ✕ del reproductor a pantalla completa). `PlayerView` lo escucha
   * para CERRAR el reproductor y volver directo al detalle, sin dejarlo en la
   * pantalla negra intermedia.
   */
  (e: 'native-fullscreen-exit'): void;
  /**
   * termino — la película llegó al final. `PlayerView` lo usa para dejar los
   * controles a la vista: si no, la pantalla queda negra con la flecha de volver
   * escondida y parece que el reproductor se colgó.
   */
  (e: 'termino'): void;
}>();

const playerStore = usePlayerStore();
const deviceStore = useDeviceStore();
// Solo para avisar en pantalla cuando falta el token (ver `rdToken` en usePlayer).
const appServices = useAppServices();
const { show: showToast } = useToast();

const videoRef = ref<HTMLVideoElement | null>(null);
const playerPageRef = ref<HTMLElement | null>(null);
const seekBarRef = ref<HTMLElement | null>(null);
const fullscreenIconRef = ref<HTMLElement | null>(null);
const freezeCanvasRef = ref<HTMLCanvasElement | null>(null);

// ── Subtítulos ──────────────────────────────────────────────────────────────
let _playerRef: UsePlayerReturn | null = null;
const subtitles = useSubtitles({
  videoRef,
  timeOverride: () => {
    if (!_playerRef?.isTpipeline.value) return null;
    const v = videoRef.value;
    return _playerRef.tpipelineOffset.value + (v?.currentTime || 0);
  },
});

// ── Fullscreen custom ────────────────────────────────────────────────────────
const fullscreen = useFullscreen({
  playerPageRef,
  iconRef: fullscreenIconRef,
  isTvMode: () => deviceStore.isTV,
});

// ── Panel de Audio/Subtítulos/Velocidad — estado para `_spInit` (líneas ~4213-4277) ──
// `hasNativeSpanish`/`lastSelectedStream` se capturan en `onStreamReady` (no son
// reactivos en `usePlayer` — solo viajan una vez por stream vía callback, igual
// que `_hasNativeSpanish`/`_hasSpaDirect` globales del original).
const hasNativeSpanish = ref(false);
/**
 * avisoCopiaDeSala — cartel para cuando la única copia disponible es una
 * grabación hecha en el cine (CAM/TELESYNC). No se bloquea nada: en un estreno
 * reciente puede ser lo único que exista. Pero conviene saberlo, porque la
 * imagen es pobre y los subtítulos de esas copias casi nunca calzan con nada
 * (ver el castigo en `scoreStream` y el caso Street Fighter, 21-10-2026).
 * Se cierra con la equis y no vuelve en esa reproducción.
 */
const avisoCopiaDeSala = ref(false);

/** Idioma original de la película (TMDB), para rotular bien las filas de audio. */
const idiomaOriginal = ref<string | null>(null);

const lastSelectedStream = ref<{ imdbId: string | null; streamFilename: string | null; infoHash: string | null; streamUrl: string | null; rdId: string | null } | null>(null);
// `_spShowForRD(true)` — los botones CC/Velocidad solo aparecen una vez el
// stream está listo (igual que el original, que los muestra dentro de `_spInit`,
// llamado tras resolver el stream — líneas ~7901/8012/4270).
const audioPanelReady = ref(false);

// ── Carga de stream RD ───────────────────────────────────────────────────────
const player: UsePlayerReturn = usePlayer({
  videoRef,
  rdStreamResolver: props.rdStreamResolver,
  rdClient: props.rdClient,
  // En TV: preferir H264 1080p y tratar HEVC como no soportado (el navegador de la
  // smart-TV no renderiza HEVC por MSE → audio sin imagen, caso Deadpool 4K x265).
  isTv: () => deviceStore.isTV,
  rdToken: appServices.rdToken,
  isAnime: () => playerStore.current.isAnime ?? false,
  // ADR-006 — borrar en RD el torrent creado por rd-stream al cerrar/cambiar.
  // sendBeacon sobrevive al cierre/descarga de la página (mejor que fetch aquí).
  serverCleanup: (torrentId: string) => {
    try {
      navigator.sendBeacon(`/.netlify/functions/rd-cleanup?id=${encodeURIComponent(torrentId)}`);
    } catch {
      /* best effort — nunca debe romper el cierre */
    }
  },
  onStarted: () => {
    isLoading.value = false;
    // Evitar el HUECO NEGRO al reanudar en /t/: onStarted apaga el loader GRANDE
    // (.player-loading), pero el <video> puede tardar en presentar el primer cuadro (RD
    // generando el segmento) → quedaba negro SIN NADA hasta que arrancaba. Encendemos el
    // overlay chico "Cargando…" (bufferingOverlay), que se apaga solo en el primer 'playing'
    // (onVideoPlayingResumed). Así el loader NUNCA desaparece hasta que la peli arranca de
    // verdad. Solo /t/ (Direct Play arranca instantáneo por HTTP nativo, no lo necesita).
    if (player.isTpipeline.value) bufferingOverlay.value = true;
    nfControls.attach();
    // Arma el auto-hide de `.nf-controls` (barra de reproducción) apenas arranca el
    // video. Sin esto, `resetControlsAutoHide()` solo se disparaba con un mousemove/
    // interacción posterior — en TV, si el usuario no mueve el control remoto justo
    // después de entrar, la barra quedaba visible para siempre ("se pega").
    resetControlsAutoHide();
    emit('started');
  },
  onToast: (msg) => showToast(msg),
  onNativeSpanishDetected: () => {
    subtitles.enabled.value = false;
    subtitles.status.value = '🔊 Audio en Español';
  },
  onStreamReady: ({ selected, hasNativeSpanish: nativeEs, spanishTrack: detectedTrack }) => {
    hasNativeSpanish.value = nativeEs;
    avisoCopiaDeSala.value = esGrabacionDeSala(selected.streamFilename);
    idiomaOriginal.value = selected.idiomaOriginal ?? null;
    lastSelectedStream.value = { imdbId: selected.imdbId, streamFilename: selected.streamFilename, infoHash: selected.infoHash ?? null, streamUrl: selected.url ?? null, rdId: selected.rdId ?? null };
    audioPanelReady.value = true;
    // `_subsEnabled = !hasSpanish` — preserva el estado inicial de `_spInit` (línea ~4265):
    // arranca ON salvo que el audio nativo ya sea español.
    subtitles.enabled.value = !nativeEs;
    if (nativeEs) return; // _onVideoStarted no busca subs si el audio nativo ya es ES (línea ~7841-7846)
    if (selected.imdbId) {
      subtitles.fetchAndInject({
        imdbId: selected.imdbId,
        type: playerStore.current.type,
        season: playerStore.current.season,
        episode: playerStore.current.episode,
        streamFilename: selected.streamFilename,
        infoHash: selected.infoHash ?? null,
        streamUrl: selected.url ?? null,
        rdId: selected.rdId ?? null,
      });
    }
    void detectedTrack; // las filas de audio leen `player.spanishTrack` directamente (reactivo)
  },
  onFallbackToNextSource: () => emit('fallback-to-next-source'),
  // ── Cambio de pista de audio desde el panel ⚙️ — preserva `spSwitchAudio` (líneas ~4406-4414) ──
  onAudioSwitchStart: () => {
    isLoading.value = true;
  },
  onAudioSwitchEnd: () => {
    isLoading.value = false;
  },
  onAudioTrackChanged: (isEng) => {
    if (isEng) {
      // Volvió a inglés: re-enganchar subs si estaban activos y aún no hay .srt cargado
      if (subtitles.enabled.value && !subtitles.hasSubtitleData.value && lastSelectedStream.value?.imdbId) {
        const s = lastSelectedStream.value;
        subtitles.fetchAndInject({
          imdbId: s.imdbId,
          type: playerStore.current.type,
          season: playerStore.current.season,
          episode: playerStore.current.episode,
          streamFilename: s.streamFilename,
          infoHash: s.infoHash,
          streamUrl: s.streamUrl,
          rdId: s.rdId,
        });
      }
    } else {
      // Volvió a español (audio nativo): solo ocultar overlay — preserva
      // `box.innerHTML=''; _spUpdateSubRows(false)` (líneas ~4412-4413). NO se
      // usa `subtitles.clear()`: ese borraría `srtRaw`/`offsetMs` (el original
      // conserva el .srt y el offset cacheados — si el usuario vuelve a inglés,
      // el guard `!_subSrtRaw` evita re-buscar y el offset persiste). Apagar
      // `enabled` ya hace que `renderAtCurrentTime` vacíe `activeCueText` (oculta
      // el overlay) sin tocar `cues`/`srtRaw`/`offsetMs`.
      subtitles.enabled.value = false;
    }
  },
});
_playerRef = player;

// Intención real de mute del usuario, capturada antes de silenciar por seek
// nativo (evita que el audio del nuevo punto suene antes de que cargue la imagen).
let seekMuteRestore: boolean | null = null;
let seekUnmuteTimer: ReturnType<typeof setTimeout> | null = null;

// Subtítulos y recarga de `/t/` (2026-09-04): `tpipelineReloadMpd` hace `video.pause()`
// y mueve `tpipelineOffset` en el mismo paso, así que la base de tiempo del subtítulo
// cambia mientras el video está detenido y no llega ningún `timeupdate` que lo recalcule
// — el cue quedaba mostrando la línea de la posición ANTERIOR sobre el cuadro nuevo.
// Recalcular en cuanto cambia el offset cierra esa ventana. Solo aplica a `/t/`: en los
// demás caminos el offset se queda en 0 y este watch no dispara nunca.
watch(
  () => player.tpipelineOffset.value,
  () => subtitles.refresh()
);

// ── Barra de controles custom (#nfControls) ─────────────────────────────────
const nfControls = useNetflixControls({
  videoRef,
  seekBarRef,
  onInteraction: () => resetControlsAutoHide(),
  durationFallback: () => props.runtimeSec || 0,
  timeOverride: () => {
    if (!player.isTpipeline.value) return null;
    const v = videoRef.value;
    return player.tpipelineOffset.value + (v?.currentTime || 0);
  },
  durationOverride: () => {
    if (!player.isTpipeline.value) return null;
    // BUG encontrado (2026-07-06): si RD no reporta duración para este archivo puntual
    // (mediaInfos.duration=0 — dato faltante de RD, no de nuestro código), esto caía a
    // `video.duration` NATIVO — pero en /t/ el manifest se genera dinámicamente en el
    // offset pedido (`?t=X`) y su duración declarada puede reflejar solo lo que queda
    // desde ahí, NO el total del episodio → la barra salía rota (cerca del 100% al
    // reanudar lejos del inicio). Preferir el runtime de TMDB (confiable) antes que
    // caer al nativo, que no es de fiar en este camino.
    return player.tpipelineDuration.value || props.runtimeSec || null;
  },
  // Barra gris de "cuánto está descargado" (a pedido, 2026-07-12): en /t/ cada recarga del
  // MPD reinicia su propia línea de tiempo en 0 → sumar el offset para saber hasta dónde,
  // en la posición REAL de la peli, está bufferizado (igual criterio que timeOverride).
  bufferedEndOverride: () => {
    if (!player.isTpipeline.value) return null;
    const v = videoRef.value;
    if (!v || !v.buffered.length) return null;
    try {
      return player.tpipelineOffset.value + v.buffered.end(v.buffered.length - 1);
    } catch {
      return null;
    }
  },
  seekOverride: (seconds: number) => performSeek(seconds),
});

/**
 * performSeek — el seek uniforme (extraído del `seekOverride` de arriba, 2026-07-14)
 * para poder reusarlo desde el botón "↺ Ver desde el inicio" (`restartFromZero`)
 * además de la barra de progreso. Mismo comportamiento en ambos casos: /t/ recarga
 * el MPD en el offset pedido; Direct Play/transcode hace seek nativo silenciado.
 */
function performSeek(seconds: number) {
  if (player.isTpipeline.value) {
    // Capturar el cuadro AHORA, en el instante del seek: el <video> todavía está
    // REPRODUCIENDO la posición vieja (readyState 4, sin pausa) → drawImage da un cuadro
    // BUENO (funciona en TV). tpipelineReloadMpd hará video.pause() 300ms después, y para
    // entonces el decoder ya soltó el cuadro (en TV daría NEGRO). Capturando acá, el overlay
    // del seek (tpipelineSeeking) muestra la imagen CONGELADA en vez de negro al adelantar.
    captureFreezeFrame();
    void player.tpipelineSeekTo(seconds);
  } else {
    // Direct Play / transcode legacy: seek nativo (HTTP Range). Silenciar hasta
    // que la imagen esté lista en la nueva posición (`seeked`) para que el audio
    // no suene antes de que cargue el cuadro.
    const v = videoRef.value;
    if (!v) return;
    if (seekMuteRestore === null) seekMuteRestore = v.muted; // intención real, una sola vez
    v.muted = true;
    const restore = () => {
      v.removeEventListener('seeked', restore);
      if (seekUnmuteTimer) { clearTimeout(seekUnmuteTimer); seekUnmuteTimer = null; }
      if (seekMuteRestore !== null) { v.muted = seekMuteRestore; seekMuteRestore = null; }
    };
    v.addEventListener('seeked', restore);
    // Salvavidas: si `seeked` no dispara, restaurar el audio igual.
    if (seekUnmuteTimer) clearTimeout(seekUnmuteTimer);
    seekUnmuteTimer = setTimeout(restore, 8000);
    v.currentTime = seconds;
  }
}

/**
 * restartFromZero — "↺ Ver desde el inicio" DENTRO del reproductor (a pedido,
 * estilo Netflix): reinicia la reproducción actual desde el segundo 0, sin
 * salir del player ni recargar la fuente. Reusa `performSeek` (mismo camino
 * que la barra de progreso), así que funciona igual en /t/, Direct Play y
 * transcode. `resetControlsAutoHide` oculta el aviso tras el clic, igual que
 * cualquier otra interacción con los controles.
 */
function restartFromZero() {
  resetControlsAutoHide();
  performSeek(0);
}

const isLoading = ref(true);

// ── Direct Play (formato correcto: H264+AAC → HTTP nativo, fluido) ───────────
// Señal FIABLE: NO es /t/ (isTpipeline) NI transcode DASH (dashBaseUrl). Ambos caminos
// no-directos setean uno de esos; Direct Play deja los dos vacíos. Se usa para el aviso
// "⚡ Reproducción directa" (solo en las pelis que cumplen el formato, a pedido).
const isDirectPlay = computed(() => !player.isTpipeline.value && !player.dashBaseUrl.value);

// ── Auto-hide de controles (preserva `controls-hidden` del original) ────────
const controlsHidden = ref(false);
let hideTimer: ReturnType<typeof setTimeout> | null = null;
function resetControlsAutoHide() {
  controlsHidden.value = false;
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (nfControls.isPlaying.value) {
      controlsHidden.value = true;
      settingsPanelOpen.value = false;
    }
  }, 3500);
}

// ── Panel ⚙️ Audio/Subtítulos/Velocidad — preserva `nfShowPanel`/`nfHidePanelDelayed`/
// `nfCancelHide`/`nfOpenPanel`/`_nfWireHover` (líneas ~3955-4021): hover-intent
// con cierre demorado 350ms (cancelable al entrar al panel) + click para abrir/
// alternar. En Vue el anclaje dinámico al botón (`getBoundingClientRect`/
// `requestAnimationFrame`) se reemplaza por el posicionamiento estático
// `bottom:64px;right:12px` que YA trae `#playerSettingsPanel` como base CSS
// (línea ~1213-1220) — mismo resultado visual, sin recalcular en cada apertura. ──
type SettingsPanelMode = 'audiosubs' | 'speed';
const settingsPanelOpen = ref(false);
const settingsPanelMode = ref<SettingsPanelMode>('audiosubs');
let panelHideTimer: ReturnType<typeof setTimeout> | null = null;

function showSettingsPanel(mode: SettingsPanelMode) {
  if (panelHideTimer) {
    clearTimeout(panelHideTimer);
    panelHideTimer = null;
  }
  settingsPanelMode.value = mode;
  settingsPanelOpen.value = true;
  resetControlsAutoHide(); // preserva `playerPage.classList.remove('controls-hidden')` (línea ~3965)
}
function hideSettingsPanelDelayed() {
  if (panelHideTimer) clearTimeout(panelHideTimer);
  panelHideTimer = setTimeout(() => {
    settingsPanelOpen.value = false;
  }, 350); // preserva el delay EXACTO de `nfHidePanelDelayed` (línea ~3983)
}
function cancelHideSettingsPanel() {
  if (panelHideTimer) {
    clearTimeout(panelHideTimer);
    panelHideTimer = null;
  }
}
/** nfOpenPanel — preserva "click también abre/cierra" (líneas ~3989-3998): si ya está abierto en el mismo modo, lo cierra. */
function toggleSettingsPanel(mode: SettingsPanelMode) {
  if (settingsPanelOpen.value && settingsPanelMode.value === mode) {
    settingsPanelOpen.value = false;
    return;
  }
  showSettingsPanel(mode);
}

const canSwitchAudio = computed(() => player.dashBaseUrl.value !== null);

/** spSwitchAudio — delega en `usePlayer.switchAudioTrack` (que preserva mutex/toasts/watchdog/loading). */
function onSwitchAudio(track: string) {
  void player.switchAudioTrack(track);
}

/**
 * spSetSubs — preserva el toggle de doble-etiqueta (ver nota de cabecera de
 * `PlayerSettingsPanel`) + el guard `!_subSrtRaw && _streamImdbId` que evita
 * re-buscar si ya hay un .srt cargado (líneas ~4444-4459).
 */
function onToggleSubs() {
  const turningOn = !subtitles.enabled.value;
  subtitles.enabled.value = turningOn;
  if (turningOn) {
    if (!subtitles.hasSubtitleData.value && lastSelectedStream.value?.imdbId) {
      const s = lastSelectedStream.value;
      subtitles.fetchAndInject({
        imdbId: s.imdbId,
        type: playerStore.current.type,
        season: playerStore.current.season,
        episode: playerStore.current.episode,
        streamFilename: s.streamFilename,
        infoHash: s.infoHash,
        streamUrl: s.streamUrl,
        rdId: s.rdId,
      });
    }
  }
  showToast(turningOn ? '💬 Subtítulos activados' : '💬 Subtítulos desactivados');
}

/** spSetSpeed — delega en `nfControls.setSpeed` (mismo patrón que `SubtitleControls`: el toast vive en la UI). */
function onSetSpeed(value: number) {
  nfControls.setSpeed(value);
}

const remainingDisplay = computed(() => {
  if (player.isTpipeline.value) {
    const dur = player.tpipelineDuration.value || props.runtimeSec || 0;
    const cur = player.tpipelineOffset.value + (videoRef.value?.currentTime || 0);
    return '-' + formatNfTime(dur - cur);
  }
  const d = videoRef.value?.duration;
  const eff = d && isFinite(d) && d > 0 ? d : props.runtimeSec || 0;
  return '-' + formatNfTime(eff - (videoRef.value?.currentTime || 0));
});

/**
 * onVideoClick — preserva `_nfVideoClick` (índex.html líneas 4076-4081): un
 * click sobre el video CIERRA el panel ⚙️ si está abierto; si no, alterna
 * play/pausa. Así el usuario puede pausar/reanudar clicando la pantalla, no
 * solo el botón de la barra.
 */
function onVideoClick() {
  if (settingsPanelOpen.value) {
    settingsPanelOpen.value = false;
    return;
  }
  nfControls.togglePlay();
}

/**
 * loadRdSourceWrapped — al empezar a cargar un título nuevo: (1) resetea la barra de
 * progreso a 0 (el <video> se reusa entre títulos → sin esto muestra el % viejo de la peli
 * anterior, ~100% si estaba cerca del final, hasta que la nueva carga), y (2) muestra el
 * overlay de carga (spinner) — antes quedaba pantalla negra sin aviso al cambiar de título.
 * `onStarted` (ya existente) apaga isLoading cuando el nuevo stream arranca de verdad.
 */
function loadRdSourceWrapped(params: Parameters<typeof player.loadRdSource>[0]) {
  nfControls.resetProgress();
  isLoading.value = true;
  return player.loadRdSource(params);
}

defineExpose({
  /**
   * mostrarControles — vuelve a mostrar la barra de reproducción y reinicia su
   * cuenta para esconderse.
   *
   * La barra de abajo y la de arriba tienen temporizadores separados, y se
   * desincronizan: con el control remoto de la TV, la actividad llega a la
   * página (barra de arriba) pero no siempre al área del video (barra de abajo),
   * así que quedaba el título visible y la barra de progreso escondida, sin
   * forma evidente de recuperarla. Reportado el 06-11-2026.
   */
  mostrarControles: resetControlsAutoHide,
  loadRdSource: loadRdSourceWrapped,
  switchAudioTrack: player.switchAudioTrack,
  videoRef,
  fullscreen,
  isTpipeline: player.isTpipeline,
  tpipelineOffset: player.tpipelineOffset,
  tpipelineDuration: player.tpipelineDuration,
  tpipelineSeekTo: player.tpipelineSeekTo,
  /** restartFromZero — "Ver desde el inicio" invocado desde PlayerView (botón junto a la flecha "Volver"). */
  restartFromZero,
  /**
   * isLoading (expuesto) — permite mostrar el spinner puntualmente desde PlayerView
   * durante el seek nativo de "continuar viendo" en Direct Play (ver PlayerView.vue,
   * bloque de resume): ese seek ocurre DESPUÉS de que onStarted ya apagó el loader,
   * así que sin esto la pantalla queda negra sin aviso mientras busca el byte range.
   */
  isLoading,
});

// ── Overlay UNIFICADO anti-pantalla-negra (2026-07-06, a pedido del usuario) ─────────────
// Antes había huecos: el freeze-frame solo cubría el seek de /t/ (tpipelineSeeking), pero
// los cortes A MITAD de reproducción (RD generando lento, recuperación de stall) dejaban
// pasar cuadros negros crudos sin ningún aviso. La clave del fix: CAPTURAR EL CUADRO DE
// FORMA CONTINUA mientras reproduce bien (no en el momento del corte — para entonces ya es
// tarde, el intento anterior de esta sesión falló por eso) para que SIEMPRE haya un cuadro
// reciente listo para mostrar apenas se traba, sea cual sea la causa (seek, stall-recovery,
// buffering). `bufferingOverlay` se activa con el evento NATIVO 'waiting' del <video> (que
// dispara sin importar el motivo del corte) y se apaga con 'playing'.
const bufferingOverlay = ref(false);
let lastCaptureAt = 0;
// Para apagar el loader SOLO con reproducción sostenida (no al primer parpadeo):
let lastSeenTime = 0; // currentTime del tick anterior — detecta avance real
let smoothTicks = 0; // ticks consecutivos con avance real — ~1s de reproducción continua

function captureFreezeFrame() {
  const video = videoRef.value;
  const canvas = freezeCanvasRef.value;
  if (!video || !canvas || video.readyState < 2) return;
  canvas.width = video.videoWidth || 1280;
  canvas.height = video.videoHeight || 720;
  const ctx = canvas.getContext('2d');
  if (ctx) ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
}

function onVideoTimeUpdateCapture() {
  const video = videoRef.value;
  if (!video || video.paused || video.seeking || video.readyState < 2) return;
  // Apagar el overlay "Cargando…" SOLO con reproducción SOSTENIDA (~1s de avance continuo),
  // NO al primer parpadeo. En TV, 'timeupdate'/'playing' pueden dispararse en t≈0 con
  // readyState 4 ANTES de reproducir de verdad, y el video se re-traba enseguida → apagaba el
  // loader dejando la barra visible + pantalla negra. Exigir ~4 ticks consecutivos de avance
  // real (currentTime sube) hace que el loader se mantenga hasta que la peli CORRE de verdad.
  const advancing = video.currentTime > lastSeenTime + 0.02;
  lastSeenTime = video.currentTime;
  if (advancing) {
    smoothTicks++;
    if (smoothTicks >= 4 && bufferingOverlay.value) bufferingOverlay.value = false;
  } else {
    smoothTicks = 0;
  }
  const now = Date.now();
  if (now - lastCaptureAt < 300) return; // throttle — no hace falta capturar cada frame
  lastCaptureAt = now;
  captureFreezeFrame();
}

// Respaldo por intervalo fijo (2026-07-06, a pedido): en un corte LARGO (RD degradándose
// unos segundos ANTES de trabarse del todo) 'timeupdate' puede volverse irregular o dejar
// de disparar justo cuando más se necesita el último cuadro fresco. Este intervalo corre
// SIEMPRE, independiente de 'timeupdate', así el canvas nunca queda con un cuadro viejo.
let freezeInterval: ReturnType<typeof setInterval> | null = null;
function startFreezeIntervalCapture() {
  stopFreezeIntervalCapture();
  freezeInterval = setInterval(() => {
    const video = videoRef.value;
    if (!video || video.paused || video.seeking || video.readyState < 2) return;
    captureFreezeFrame();
  }, 400);
}
function stopFreezeIntervalCapture() {
  if (freezeInterval) {
    clearInterval(freezeInterval);
    freezeInterval = null;
  }
}

let waitingDebounce: ReturnType<typeof setTimeout> | null = null;

function onVideoWaiting() {
  // NOTA: ya NO se retorna temprano si tpipelineSeeking está activo. Antes ese guard
  // impedía que bufferingOverlay se activara durante el seek → apenas terminaba el seek
  // (tpipelineSeeking=false) con el video AÚN buffereando, el overlay desaparecía y quedaba
  // un HUECO NEGRO sin indicación hasta que arrancaba. Como tpipelineSeeking y
  // bufferingOverlay muestran el MISMO overlay (canvas + loader, ver v-if del template),
  // dejarlos convivir NO duplica nada: solo hace que el overlay se mantenga CONTINUO desde
  // el seek hasta que 'playing' confirma que la peli arrancó de verdad.
  // BUG encontrado (2026-07-06, a pedido): durante la carga INICIAL (isLoading=true, el
  // spinner grande de .player-loading ya cubre la pantalla), el <video> también dispara
  // 'waiting' (sin datos aún) → se veían DOS loaders superpuestos (el grande + este chico).
  // Mientras isLoading esté activo, .player-loading ya comunica "cargando" — no duplicar.
  if (isLoading.value) return;
  smoothTicks = 0; // se trabó → reiniciar la cuenta de "reproducción sostenida"
  // Capturar el cuadro al trabarse, por si el corte fue tan repentino que 'timeupdate' no
  // llegó a capturarlo. captureFreezeFrame() se protege sola (readyState<2 → no dibuja), así
  // que si el <video> ya soltó el cuadro NO lo pisa con negro; si aún lo tiene, lo congela.
  captureFreezeFrame();
  // Umbral de 1s: los cortes MUY cortos (<1s) el <video> los absorbe solo; más largos
  // muestran el freeze-frame + loader (antes 2s dejaba ver negro más tiempo en TV).
  if (waitingDebounce) clearTimeout(waitingDebounce);
  waitingDebounce = setTimeout(() => {
    bufferingOverlay.value = true;
  }, 1000);
}

function onVideoPlayingResumed() {
  if (waitingDebounce) {
    clearTimeout(waitingDebounce);
    waitingDebounce = null;
  }
  // NO apagar bufferingOverlay acá: en TV 'playing' se dispara antes de que haya cuadro real
  // y luego se re-traba → parpadeo/hueco negro. El overlay se apaga en onVideoTimeUpdateCapture
  // cuando el video AVANZA de verdad. Acá solo cancelamos el debounce pendiente.
}

watch(videoRef, (video, prev) => {
  if (prev) {
    prev.removeEventListener('timeupdate', onVideoTimeUpdateCapture);
    prev.removeEventListener('waiting', onVideoWaiting);
    prev.removeEventListener('playing', onVideoPlayingResumed);
  }
  if (video) {
    video.addEventListener('timeupdate', onVideoTimeUpdateCapture);
    video.addEventListener('waiting', onVideoWaiting);
    video.addEventListener('playing', onVideoPlayingResumed);
    startFreezeIntervalCapture();
  } else {
    stopFreezeIntervalCapture();
  }
});

// Freeze-frame al empezar un seek del pipeline /t/: capturar el último cuadro en el canvas
// para que la pantalla NO se ponga negra durante la recarga de Shaka.
// NOTA (2026-07-11): el usuario confirmó que en SU TV el cuadro SÍ se congela bien con esta
// captura (mi hipótesis previa de que en TV daba negro tras el pause era falsa para su TV —
// el <video> retiene el último cuadro al pausar). Se restaura la captura que había sacado.
watch(() => player.tpipelineSeeking.value, (seeking) => {
  if (!seeking) return;
  captureFreezeFrame();
});

// ── Subtítulos en fullscreen nativo (SOLO móvil) ─────────────────────────────
// El fullscreen nativo de iOS (`webkitEnterFullscreen`) muestra únicamente el
// <video> y sus TextTracks NATIVOS — el overlay DOM <SubtitleOverlay> NO es
// visible ahí. Para que los subtítulos aparezcan en fullscreen, espejamos los
// cues parseados en un TextTrack nativo y lo activamos solo MIENTRAS dura el
// fullscreen nativo. Inline (no-fullscreen) el track queda 'hidden' para no
// duplicar con el overlay DOM. Gateado a `isMobile` → desktop/TV intactos.
let nativeTrack: TextTrack | null = null;
let inNativeFullscreen = false;

function applyNativeTrackMode() {
  if (!nativeTrack) return;
  nativeTrack.mode = inNativeFullscreen && subtitles.enabled.value ? 'showing' : 'hidden';
}

function syncNativeTrack() {
  if (!deviceStore.isMobile) return;
  const video = videoRef.value;
  if (!video) return;
  if (!nativeTrack) {
    nativeTrack = video.addTextTrack('subtitles', 'Español', 'es');
    nativeTrack.mode = 'hidden';
  }
  // Limpiar cues previos (peli/offset anterior) y volcar los actuales (ms → seg).
  const existing = nativeTrack.cues ? Array.from(nativeTrack.cues) : [];
  for (const c of existing) nativeTrack.removeCue(c);
  // BUG real (ADR-009, fix 1): los cues del .srt vienen en tiempo ABSOLUTO del
  // archivo, pero en el pipeline /t/ el `currentTime` NATIVO del <video> es
  // RELATIVO al MPD cargado (`full.mpd?t=X`) → el navegador matcheaba cues
  // absolutos contra tiempo relativo y el subtítulo quedaba desfasado exactamente
  // `tpipelineOffset` en el fullscreen nativo de iOS. El overlay DOM no sufre esto
  // (usa `timeOverride`). Se resta el offset SOLO en /t/; los demás caminos
  // (Direct Play/transcode) reproducen en tiempo absoluto y quedan igual (offset 0).
  const tOffsetSec = player.isTpipeline.value ? player.tpipelineOffset.value : 0;
  for (const cue of subtitles.cues.value) {
    const start = cue.s / 1000 - tOffsetSec;
    const end = cue.e / 1000 - tOffsetSec;
    if (end <= 0) continue; // cue anterior a la ventana del MPD actual
    try {
      nativeTrack.addCue(new VTTCue(Math.max(0, start), end, cue.text));
    } catch {
      /* ignorar cue malformado */
    }
  }
  applyNativeTrackMode();
}

function onBeginNativeFs() {
  inNativeFullscreen = true;
  syncNativeTrack();
}
function onEndNativeFs() {
  inNativeFullscreen = false;
  applyNativeTrackMode();
  // En mobile, salir del fullscreen nativo = terminar de ver → cerrar el player
  // y volver al detalle directamente (PlayerView lo maneja).
  emit('native-fullscreen-exit');
}

// Reataches al cambiar de instancia de <video> (nueva fuente) y re-espejado al
// cambiar cues (peli nueva u offset ajustado) o el toggle de subtítulos.
watch(videoRef, (video, prev) => {
  if (!deviceStore.isMobile) return;
  if (prev) {
    prev.removeEventListener('webkitbeginfullscreen', onBeginNativeFs);
    prev.removeEventListener('webkitendfullscreen', onEndNativeFs);
  }
  nativeTrack = null;
  if (video) {
    video.addEventListener('webkitbeginfullscreen', onBeginNativeFs);
    video.addEventListener('webkitendfullscreen', onEndNativeFs);
  }
});
watch(() => subtitles.cues.value, () => syncNativeTrack());
watch(() => subtitles.enabled.value, () => applyNativeTrackMode());
// ADR-009 fix 1: cada seek del pipeline /t/ recarga el MPD con otro offset → los
// cues nativos (que se vuelcan relativos a ese offset) deben re-espejarse. Antes
// solo se re-sincronizaba al cambiar `cues` (peli nueva), nunca tras un seek.
watch(() => player.tpipelineOffset.value, () => syncNativeTrack());

onBeforeUnmount(() => {
  if (hideTimer) clearTimeout(hideTimer);
  if (waitingDebounce) clearTimeout(waitingDebounce);
  stopFreezeIntervalCapture();
  const video = videoRef.value;
  if (video) {
    video.removeEventListener('webkitbeginfullscreen', onBeginNativeFs);
    video.removeEventListener('webkitendfullscreen', onEndNativeFs);
    video.removeEventListener('timeupdate', onVideoTimeUpdateCapture);
    video.removeEventListener('waiting', onVideoWaiting);
    video.removeEventListener('playing', onVideoPlayingResumed);
  }
  player.destroy();
  nfControls.detach();
  subtitles.clear();
});
</script>

<template>
  <div ref="playerPageRef" class="video-player" :class="{ 'controls-hidden': controlsHidden }">
    <!-- Overlay de carga — reemplaza #playerLoading (línea ~3740-3746).
         Mensaje ÚNICO "Cargando…" (a pedido): antes el texto iba cambiando
         (`loadingMessage`: "Conectando con el servidor..." → toast "Seek fluido" → etc.),
         lo que confundía. Ahora siempre dice lo mismo, igual que el loader del seek/corte. -->
    <div v-if="isLoading" class="player-loading">
      <div class="spinner"></div>
      <p class="player-loading-text">Cargando…</p>
    </div>


    <div class="player-frame-wrap" @mousemove="resetControlsAutoHide">
      <!-- Freeze-frame + loader: seek del pipeline /t/ (tpipelineSeeking) O cualquier corte
           a mitad de reproducción (bufferingOverlay, disparado por el 'waiting' nativo del
           <video> — cubre stall-recovery, buffering, cualquier motivo, no solo el seek). -->
      <!-- SOLO EN TV: backdrop de la peli detrás del canvas. Confirmado (2026-07-12): en la TV
           el canvas NO puede leer el video (el chip decodifica en un plano de hardware separado,
           invisible para JS — no es CORS: el mismo stream cross-origin SÍ se lee bien en
           desktop, así que se descarta). El backdrop (imagen TMDB, no depende del video) es la
           única imagen real que se puede mostrar de fondo en TV durante el seek/corte. -->
      <img
        v-if="deviceStore.isTV && backdropUrl && (player.tpipelineSeeking.value || bufferingOverlay)"
        :src="backdropUrl"
        class="tpipeline-backdrop"
        alt=""
      />
      <canvas v-show="!deviceStore.isTV && (player.tpipelineSeeking.value || bufferingOverlay)" ref="freezeCanvasRef" class="tpipeline-freeze"></canvas>
      <div v-if="player.tpipelineSeeking.value || bufferingOverlay" class="tpipeline-loader">
        <div class="tpipeline-spinner"></div>
        <span class="tpipeline-loader-text">Cargando…</span>
      </div>

      <video ref="videoRef" class="video-el" playsinline @click="onVideoClick" @ended="emit('termino')"></video>

      <!-- Aviso "⚡ Reproducción directa": SOLO en las pelis que cumplen el formato (Direct
           Play, H264+AAC → fluido). Aparece/desaparece con la barra de controles. En /t/ y
           transcode NO se muestra (esas pueden cortar). -->
      <div v-if="isDirectPlay && !isLoading" class="playback-notice" :class="{ hidden: controlsHidden }">
        ⚡ Reproducción directa
      </div>

      <!-- Copia grabada en el cine: se avisa, no se bloquea. -->
      <div v-if="avisoCopiaDeSala && !isLoading" class="aviso-sala">
        <span>
          Esta copia está grabada en el cine. La imagen es pobre y el subtítulo puede no calzar.
          <button class="aviso-sala-otro" @click="emit('fallback-to-next-source')">Probar otro reproductor</button>
        </span>
        <button class="aviso-sala-x" aria-label="Cerrar aviso" @click="avisoCopiaDeSala = false">✕</button>
      </div>

      <SubtitleOverlay :text="subtitles.activeCueText.value" :enabled="subtitles.enabled.value" />

      <!-- Barra de controles custom — reemplaza #nfControls (líneas ~3751-3824) -->
      <div class="nf-controls" :class="{ hidden: controlsHidden }">
        <div class="nf-seek-wrap">
          <span class="nf-time-elapsed">{{ nfControls.elapsedLabel.value }}</span>
          <div
            ref="seekBarRef"
            class="nf-seek-bar"
            @click="nfControls.onSeekBarClick"
            @mousedown="nfControls.onSeekBarMouseDown"
            @mousemove="nfControls.onSeekBarMouseMove"
          >
            <div class="nf-seek-buffered" :style="{ width: nfControls.bufferedPct.value + '%' }"></div>
            <div class="nf-seek-fill" :style="{ width: nfControls.progressPct.value + '%' }"></div>
            <div class="nf-seek-dot" :style="{ left: nfControls.progressPct.value + '%' }"></div>
            <div class="nf-seek-tooltip" :style="{ left: nfControls.tooltipPct.value + '%' }">{{ nfControls.tooltipLabel.value }}</div>
          </div>
          <span class="nf-time">{{ remainingDisplay }}</span>
        </div>

        <div class="nf-row">
          <div class="nf-left">
            <button class="nf-btn" @click="nfControls.togglePlay">
              <svg v-if="nfControls.isPlaying.value" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" /><rect x="14" y="4" width="4" height="16" /></svg>
              <svg v-else viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3" /></svg>
            </button>
            <button class="nf-btn nf-btn-sm" @click="nfControls.skip(-10)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <path d="M12 5V2L8 6l4 4V7a7 7 0 1 1-6.93 8H3.05A9 9 0 1 0 12 5z" />
                <text x="7.5" y="15.5" font-size="5.5" fill="currentColor" stroke="none" font-family="sans-serif" font-weight="bold">10</text>
              </svg>
            </button>
            <button class="nf-btn nf-btn-sm" @click="nfControls.skip(10)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <path d="M12 5V2l4 4-4 4V7a7 7 0 1 0 6.93 8H20.95A9 9 0 1 1 12 5z" />
                <text x="7.5" y="15.5" font-size="5.5" fill="currentColor" stroke="none" font-family="sans-serif" font-weight="bold">10</text>
              </svg>
            </button>
            <div class="nf-vol-group">
              <button class="nf-btn" @click="nfControls.toggleMute">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                  <path v-if="!nfControls.isMuted.value" d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07" />
                  <template v-else>
                    <line x1="23" y1="9" x2="17" y2="15" />
                    <line x1="17" y1="9" x2="23" y2="15" />
                  </template>
                </svg>
              </button>
              <input
                class="nf-vol-slider"
                type="range"
                min="0"
                max="1"
                step="0.05"
                :value="nfControls.volume.value"
                @input="nfControls.setVolume(parseFloat(($event.target as HTMLInputElement).value))"
              />
            </div>
          </div>
          <div class="nf-center">
            <span class="nf-title-bar">{{ title }}</span>
          </div>
          <div class="nf-right">
            <!-- Disparadores de episodios (⏭ / ⧉) — los inyecta PlayerView vía slot SOLO en
                 series/anime. Van al mismo nivel que CC/velocidad/fullscreen (camino RD). -->
            <slot name="episode-triggers"></slot>
            <!-- #nfCCBtn — preserva línea ~3803-3808 (oculto hasta que `_spInit` llama `_spShowForRD(true)`) -->
            <button
              v-if="audioPanelReady"
              id="nfCCBtn"
              class="nf-btn nf-btn-sm" 
              @click="toggleSettingsPanel('audiosubs')"
              @mouseenter="showSettingsPanel('audiosubs')"
              @mouseleave="hideSettingsPanelDelayed"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <rect x="2" y="5" width="20" height="14" rx="2" /><line x1="6" y1="10" x2="14" y2="10" />
                <line x1="6" y1="14" x2="11" y2="14" />
              </svg>
            </button>
            <!-- #nfSpeedBtn — preserva línea ~3810-3815 -->
            <button
              v-if="audioPanelReady"
              id="nfSpeedBtn"
              class="nf-btn nf-btn-sm"
              @click="toggleSettingsPanel('speed')"
              @mouseenter="showSettingsPanel('speed')"
              @mouseleave="hideSettingsPanelDelayed"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
            </button>
            <!-- "Ver desde el inicio" (a pedido, estilo Netflix): reinicia la reproducción
                 actual desde el segundo 0 sin salir del reproductor. -->
            <button class="nf-btn nf-btn-sm" aria-label="Ver desde el inicio" @click="restartFromZero">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <path d="M12 5V2L8 6l4 4V7a7 7 0 1 1-6.93 8H3.05A9 9 0 1 0 12 5z" />
              </svg>
            </button>
            <button ref="fullscreenIconRef" class="nf-btn" @click="emit('toggle-fullscreen')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path :d="props.pageFullscreen ? FULLSCREEN_PATH_D.enter : FULLSCREEN_PATH_D.exit" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      <!-- Panel ⚙️ Audio+Subtítulos / Velocidad — reemplaza #playerSettingsPanel (líneas ~3613-3673) -->
      <PlayerSettingsPanel
        v-if="audioPanelReady"
        :open="settingsPanelOpen"
        :mode="settingsPanelMode"
        :has-native-spanish="hasNativeSpanish"
        :spanish-track="player.spanishTrack.value"
        :active-track="player.activeTrack.value"
        :can-switch-audio="canSwitchAudio"
        :subs-enabled="subtitles.enabled.value"
        :offset-ms="subtitles.offsetMs.value"
        :estado-alineacion="subtitles.estadoAlineacion.value"
        :motivo-alineacion="subtitles.motivoAlineacion.value"
        :idioma-original="idiomaOriginal"
        :speed="nfControls.speed.value"
        @switch-audio="onSwitchAudio"
        @toggle-subs="onToggleSubs"
        @adjust-offset="subtitles.adjustOffset"
        @reset-offset="subtitles.adjustOffset(-subtitles.offsetMs.value)"
        @alinear-al-audio="subtitles.alinearAlAudio"
        @set-speed="onSetSpeed"
        @mouseenter="cancelHideSettingsPanel"
        @mouseleave="hideSettingsPanelDelayed"
      />
    </div>
  </div>
</template>

<style scoped>

/* Preservados de `.player-page`/`.player-loading`/`#nfControls`/`.nf-*` (líneas ~907-1120, ~1305-1313) */
.video-player {
  position: relative;
  width: 100%;
  height: 100%;
  background: #000;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.player-frame-wrap {
  position: relative;
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}
.video-el {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}
.player-loading {
  position: absolute;
  inset: 0;
  z-index: 60;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background: rgba(0, 0, 0, 0.75);
  transition: opacity var(--trans, 0.25s ease);
}
.player-loading-text {
  color: var(--text-muted, #9a9a9a);
  font-size: 0.83rem;
  font-weight: 500;
  text-align: center;
}
.player-loading-hint {
  font-size: 0.72rem;
  color: rgba(255, 255, 255, 0.35);
  text-align: center;
  max-width: 260px;
  line-height: 1.4;
}

/* Pipeline /t/ — freeze-frame + loader durante seek/corte. z-index 55/56: BUG encontrado
   (2026-07-06) — estaba en 5/6, por DEBAJO del overlay de subtítulos (z-index 50), así que
   los subtítulos se veían "atravesando" la pantalla de carga (aparecían antes que el video
   real). Ahora queda por encima, cubriendo TODO — video negro Y subtítulos — mientras dure
   el corte. Sigue por debajo de .player-loading (60), que es el overlay de carga inicial. */
/* Backdrop de la peli (TMDB) — SOLO TV, fondo del loader durante seek/corte, en vez de
   negro. z-index 54: debajo del loader (56); el canvas va oculto en TV (v-show) así que no
   compite. Atenuado para que el spinner + "Cargando…" se lean bien encima. */
.tpipeline-backdrop {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  z-index: 54;
  background: #000;
  pointer-events: none;
  filter: brightness(0.45);
}
.tpipeline-freeze {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  z-index: 55;
  background: #000;
  pointer-events: none;
}
/* Loader del seek/corte /t/. SIN fondo oscuro: el frozen-frame (canvas, z-index 55) DEBE
   verse — se comprobó que en la TV el canvas SÍ muestra la imagen congelada. Solo se
   superpone el spinner + "Cargando…" (con sombra fuerte para leerse sobre cualquier
   cuadro). Un fondo oscuro acá tapaba la imagen y la hacía ver negra (regresión 41dae4b). */
.tpipeline-loader {
  position: absolute;
  inset: 0;
  z-index: 56;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  pointer-events: none;
}
.tpipeline-spinner {
  width: 46px;
  height: 46px;
  border: 3px solid rgba(255, 255, 255, 0.25);
  border-top: 3px solid #3d5afe;
  border-radius: 50%;
  animation: tpipeline-spin 0.8s linear infinite;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.6);
}
.tpipeline-loader-text {
  color: #fff;
  font-size: 0.85rem;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.9);
}
@keyframes tpipeline-spin {
  to { transform: rotate(360deg); }
}

/* Aviso "⚡ Reproducción directa" — solo en pelis con formato correcto (Direct Play).
   Arriba-centro, se desvanece junto con la barra de controles. z-index 40 (como .nf-controls,
   por debajo del freeze/loader del seek). */
.playback-notice {
  position: absolute;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 40;
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.6);
  color: rgba(255, 255, 255, 0.92);
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
  pointer-events: none;
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  transition: opacity var(--trans, 0.25s ease);
}
.aviso-sala {
  position: absolute;
  top: 54px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 41;
  display: flex;
  align-items: center;
  gap: 14px;
  max-width: min(90%, 640px);
  padding: 9px 10px 9px 16px;
  border-radius: 8px;
  background: rgba(20, 20, 20, 0.95);
  border: 1px solid rgba(255, 180, 60, 0.45);
  color: rgba(255, 255, 255, 0.9);
  font-size: 0.78rem;
  line-height: 1.35;
}
.aviso-sala-otro {
  margin-left: 8px;
  padding: 0;
  border: 0;
  background: none;
  color: #3d5afe;
  font: inherit;
  cursor: pointer;
}
.aviso-sala-otro:hover,
.aviso-sala-otro:focus {
  text-decoration: underline;
}
.aviso-sala-x {
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.75);
  font-size: 0.8rem;
  cursor: pointer;
}
.aviso-sala-x:hover,
.aviso-sala-x:focus {
  background: rgba(255, 255, 255, 0.2);
  color: #fff;
}
.playback-notice.hidden {
  opacity: 0;
}

.nf-controls {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 40;
  padding: 6px 16px 12px;
  background: linear-gradient(to top, rgba(0, 0, 0, 0.85), transparent);
  transition: opacity var(--trans, 0.25s ease);
}
.nf-controls.hidden {
  opacity: 0;
  pointer-events: none;
}
.nf-seek-wrap {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 0 4px;
}
.nf-time,
.nf-time-elapsed {
  font-size: 0.72rem;
  color: var(--text, #f0f0f0);
  min-width: 38px;
  text-align: center;
}
.nf-seek-bar {
  position: relative;
  flex: 1;
  height: 3px;
  background: rgba(255, 255, 255, 0.25);
  border-radius: 2px;
  cursor: pointer;
  transition: height 0.15s ease;
}
.nf-seek-bar:hover {
  height: 5px;
}
/* Barra de "descargado/bufferizado" (a pedido, 2026-07-12) — indica hasta dónde se puede
   adelantar sin esperar carga. Va DEBAJO del relleno azul (mismo z-order que el DOM: se
   pinta primero); ambas necesitan position:absolute para superponerse sobre el riel en vez
   de apilarse una debajo de la otra (el riel no es flex, es block normal). */
.nf-seek-buffered {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  background: rgba(255, 255, 255, 0.45);
  border-radius: 2px;
  pointer-events: none;
}
.nf-seek-fill {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  background: var(--accent, #3d5afe);
  border-radius: 2px;
  pointer-events: none;
}
.nf-seek-dot {
  position: absolute;
  top: 50%;
  width: 12px;
  height: 12px;
  background: var(--accent, #3d5afe);
  border-radius: 50%;
  transform: translate(-50%, -50%);
  display: none;
}
.nf-seek-bar:hover .nf-seek-dot {
  display: block;
}
.nf-seek-tooltip {
  position: absolute;
  bottom: 14px;
  transform: translateX(-50%);
  background: rgba(0, 0, 0, 0.85);
  color: #fff;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 0.68rem;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s ease;
}
.nf-seek-bar:hover .nf-seek-tooltip {
  opacity: 1;
}
.nf-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.nf-left,
.nf-right {
  display: flex;
  align-items: center;
  gap: 6px;
}
.nf-center {
  flex: 1;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nf-title-bar {
  font-size: 0.78rem;
  color: rgba(255, 255, 255, 0.7);
}
.nf-btn {
  background: none;
  border: none;
  cursor: pointer;
  padding: 6px;
  color: #fff;
  opacity: 0.85;
  display: flex;
  align-items: center;
  transition: opacity var(--trans, 0.25s ease);
}
.nf-btn:hover {
  opacity: 1;
}
.nf-btn svg {
  width: 22px;
  height: 22px;
}
.nf-btn-sm {
  font-size: 0.7rem;
  font-weight: 600;
}
.nf-vol-group {
  display: flex;
  align-items: center;
  gap: 4px;
}
/* Preserva `.nf-vol-slider` (líneas ~1137-1142): COLAPSADO por defecto, se
   expande solo al hover/focus del grupo de volumen — no siempre visible. */
.nf-vol-slider {
  width: 0;
  overflow: hidden;
  transition: width 0.2s ease;
  accent-color: var(--accent, #3d5afe);
}
.nf-vol-group:hover .nf-vol-slider,
.nf-vol-group:focus-within .nf-vol-slider {
  width: 76px;
}

@media (max-width: 640px) {
  .nf-vol-group {
    display: none; /* el original también simplifica controles en mobile */
  }
}
</style>
