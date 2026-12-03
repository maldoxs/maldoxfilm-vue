<script setup lang="ts">
/**
 * App — el shell raíz: monta la navbar correspondiente al modo de
 * dispositivo (`NavDesktop`/`NavMobile`/`NavTV`), el `<router-view>` y el
 * `<Toast>` global.
 *
 * Reemplaza `window.setAppMode(mode)` (líneas ~6358-6403): el original
 * mostraba/ocultaba `#mainNav`/`#bottomNav`/`#tvSidebar`/`#tvTopNav` con
 * `style.display` inline y ajustaba el `padding-top` del body a mano; aquí
 * cada nav se autogestiona su propia visibilidad por CSS (`html.tv-mode
 * .tv-topnav { display:flex }`, etc., ver estilos de cada componente) — el
 * shell solo decide CUÁL montar según `deviceStore.mode`, evitando montar
 * (y suscribir listeners de) navs que no se van a usar.
 */
import { computed, ref, watch, onMounted } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import NavDesktop from './components/layout/NavDesktop.vue';
import NavMobile from './components/layout/NavMobile.vue';
import NavTV from './components/layout/NavTV.vue';
import Toast from './components/Toast.vue';
import { useDeviceStore } from './stores/device';
import { useTvSpatialNav } from './composables/useTvSpatialNav';
import type { RouteKey } from './services/navigation';

const deviceStore = useDeviceStore();

// Navegación espacial con flechas/control en TV (recorre cards y categorías).
// Solo actúa cuando el modo es TV (con puntero/D-pad del Magic remote).
useTvSpatialNav(() => deviceStore.isTV);
const router = useRouter();
const route = useRoute();

// ── Mapea la ruta activa → RouteKey de las navbars (deriva el "active" de cada nav) ──
const ROUTE_NAME_TO_KEY: Record<string, RouteKey> = {
  home: 'home',
  movies: 'movies',
  series: 'series',
  anime: 'anime',
  mylist: 'mylist',
  search: 'search',
  // 'channels' se omite — Fase 6 (Canales/IPTV) excluida a pedido del usuario,
  // la ruta `/canales` ya no existe (ver `router/index.ts`).
};
// Última SECCIÓN visitada (home/movies/series/anime/mylist/search). Sirve para que,
// al entrar a una ficha (`movie-detail`/`series-detail`), al reproductor (`player`) o
// a "Ver todo" (`all-results`) —rutas que NO son secciones del nav— el nav siga
// marcando la sección de la que vino el usuario (p.ej. quedarse en "Películas" al abrir
// una peli), en vez de saltar a "Inicio". El género ya se preserva aparte vía la URL
// (`/peliculas?genero=27`), así que al Volver se mantiene el filtro de Terror, etc.
const lastSection = ref<RouteKey>('home');
watch(
  () => route.name,
  (name) => {
    const key = ROUTE_NAME_TO_KEY[String(name ?? '')];
    if (key) lastSection.value = key;
  },
  { immediate: true }
);
/**
 * enReproductor — true mientras la ruta es la del reproductor, se sepa o no todavía
 * qué componente la atiende.
 *
 * El reproductor viaja en un trozo de código aparte, así que al RECARGAR la página
 * sobre `/ver/...` el navegador primero pinta la cáscara de la app (la barra de
 * navegación) y recién después, cuando termina de bajar ese trozo, aparece el
 * reproductor. Eso es el pestañazo de "pantalla de inicio" que se ve al pasar de un
 * reproductor a otro, porque la página embebida recarga la app. Ocultando la barra
 * POR RUTA (que se conoce desde el primer pintado, a diferencia del componente) el
 * hueco queda en negro y la secuencia se ve continua.
 *
 * No afecta al reproductor ya montado: `.player-page` es `position: fixed; inset: 0`,
 * así que la barra nunca le aportó espacio.
 */
const enReproductor = computed(() => route.path.startsWith('/ver/'));

const activeKey = computed<RouteKey>(() => {
  const name = String(route.name ?? '');
  return ROUTE_NAME_TO_KEY[name] ?? lastSection.value;
});

// FIX webOS (TV): tras reproducir+volver, la página queda en FULLSCREEN (hack que oculta la
// barra del navegador — ver sessions/2026-06-13). Al navegar entre secciones del catálogo en
// ese estado, webOS deja el layout con un ancho de viewport STALE → el catálogo (sobre todo Mi
// Lista) se ve "cortado/zoom" hasta refrescar. NO se puede salir del fullscreen (reaparece la
// barra). Este `resize` se agregó como intento de forzar un recálculo, pero NO resuelve el
// problema: no hay ningún listener de `resize` en la app, y un evento sintético no obliga al
// navegador a re-medir el viewport. Se deja porque es inocuo. La solución REAL es el piso de
// ancho `html.tv-mode #app-shell` (style.css) alimentado por `--tv-screen-w` (stores/device.ts),
// que no depende de que el viewport se corrija. SOLO en TV → no afecta móvil/desktop.
watch(
  () => route.name,
  () => {
    if (!deviceStore.isTV) return;
    setTimeout(() => window.dispatchEvent(new Event('resize')), 120);
  }
);

// ── Navegación — reemplaza showHome()/loadSection()/showChannelsPage()/... ──
const KEY_TO_PATH: Record<RouteKey, string> = {
  home: '/',
  movies: '/peliculas',
  series: '/series',
  anime: '/anime',
  mylist: '/mi-lista',
  search: '/buscar',
};
function onNavigate(key: RouteKey) {
  router.push(KEY_TO_PATH[key]);
}
function onSearch(query: string) {
  router.push({ path: '/buscar', query: { q: query } });
}
function onOpenSearch() {
  router.push('/buscar');
}

// ── Fullscreen de toda la app (botón del NavTV — toggleAppFullscreen, línea ~8550+) ──
function onToggleAppFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  else document.documentElement.requestFullscreen?.().catch(() => {});
}

// FIX (2026-07-06, a pedido): que el fullscreen se sienta "por defecto" en TV, sin que el
// usuario tenga que buscar el botón del NavTV. El navegador NO permite pedir fullscreen sin
// un gesto real del usuario (rechaza silenciosamente cualquier intento al cargar la app sin
// interacción) — así que no se puede activar literalmente "al cargar". Se engancha al
// PRIMER click/tecla en cualquier parte de la app (ya es un gesto válido), pide fullscreen
// una sola vez, y se desengancha — el usuario lo siente como si viniera activado de entrada.
onMounted(() => {
  if (!deviceStore.isTV) return;
  // Se pide en CADA gesto mientras la pagina no este en pantalla completa, no una sola
  // vez: si el primer gesto era una flecha del control y la TV no la aceptaba, no se
  // volvia a intentar y la pantalla completa entraba recien al apretar Reproducir. Ahi
  // desaparecia la barra del navegador y la pagina se agrandaba de golpe: el "pequeño
  // descuadre" al dar Continuar (2026-12-03). Ya en pantalla completa no se pide de nuevo:
  // reafirmarla tambien reacomoda la pagina en la TV.
  let avisado = false;
  const pedirPantallaCompleta = () => {
    if (document.fullscreenElement) return;
    const pedido = document.documentElement.requestFullscreen?.();
    if (!pedido) return;
    pedido
      .then(() => {
        if (!avisado) console.warn('[RD] Pantalla completa activada al primer gesto aceptado');
        avisado = true;
      })
      .catch((e: unknown) => {
        console.warn('[RD] Pantalla completa rechazada por la TV:', (e as Error)?.name || 'error');
      });
  };
  document.addEventListener('click', pedirPantallaCompleta);
  document.addEventListener('keydown', pedirPantallaCompleta);

  // Precarga del chunk de Buscar (TV). `/buscar` es un `import()` dinámico, así que la
  // PRIMERA vez que se pulsa Buscar hay que descargar y parsear su chunk ANTES de pintar
  // nada — en webOS esa espera se siente como que el botón "se pega". Se precarga cuando
  // el navegador queda ocioso: no compite con la carga inicial y deja el primer Buscar
  // instantáneo. Best effort: si falla, la navegación normal lo carga igual que siempre.
  const prefetchSearch = () => {
    void import('./views/SearchView.vue').catch(() => {});
  };
  // `requestIdleCallback` no existe en el Chromium viejo de webOS (llegó en Chrome 47).
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => void })
    .requestIdleCallback;
  if (typeof ric === 'function') ric(prefetchSearch);
  else setTimeout(prefetchSearch, 2500);
});
</script>

<template>
  <div id="app-shell">
    <template v-if="!enReproductor">
      <NavDesktop v-if="deviceStore.mode === 'desktop'" :active="activeKey" @navigate="onNavigate" @search="onSearch" />
      <NavMobile v-else-if="deviceStore.mode === 'mobile'" :active="activeKey" @navigate="onNavigate" @open-search="onOpenSearch" />
      <NavTV v-else :active="activeKey" @navigate="onNavigate" @open-search="onOpenSearch" @toggle-fullscreen="onToggleAppFullscreen" />
    </template>

    <main class="app-main" :class="[`mode-${deviceStore.mode}`, { 'en-reproductor': enReproductor }]">
      <router-view />
    </main>

    <Toast />
  </div>
</template>

<style scoped>
.app-main {
  min-height: 100vh;
}
.app-main.mode-tv {
  /* SIN padding-top: el NavTV ahora es `position: sticky` (no `fixed`), así que ocupa
     sus 76px en el flujo del documento y empuja el contenido naturalmente. Con `fixed`
     hacía falta este padding para compensar; con `sticky` lo duplicaría. */
  padding-top: 0;
}
.app-main.mode-mobile {
  padding-bottom: 64px; /* deja espacio para `.bottom-nav` fija */
  /* iOS Safari: `body { overflow-x: hidden }` NO siempre corta el scroll horizontal (el
     desborde ocurre en `html`) → quedaba un ESPACIO VACÍO a la derecha en el catálogo. Se
     clipea acá SOLO en móvil (no hay nav sticky que romper, a diferencia de TV). `clip` no
     crea contexto de scroll (no afecta sticky ni el scroll interno de los carruseles). */
  overflow-x: hidden; /* fallback Chromium 38 / iOS viejo (sin overflow:clip) — moderno usa clip abajo */
  overflow-x: clip;
  max-width: 100vw;
}
/* En el reproductor no hay barra inferior y el reproductor cubre la pantalla por su
   cuenta (position: fixed). El alto de pantalla mas los 64 px reservados para la barra
   dejaban la pagina de abajo mas alta que la pantalla, y en el telefono se podia
   desplazar (medido: 1020 px de contenido en una pantalla de 956). */
.app-main.mode-mobile.en-reproductor {
  padding-bottom: 0;
  min-height: 0;
}
</style>
