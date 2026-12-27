/**
 * Recuerda si la persona dejo el video en pausa con los controles del reproductor, para
 * que las recargas y reconexiones automaticas no lo vuelvan a reproducir por su cuenta.
 */
let pausadoPorUsuarioEn = 0;

export function anotarPausaDelUsuario(ahora = Date.now()): void {
  pausadoPorUsuarioEn = ahora;
}

/** Al reanudar con los controles o al cargar otro titulo, la pausa anterior ya no vale. */
export function olvidarPausaDelUsuario(): void {
  pausadoPorUsuarioEn = 0;
}

/** Momento de la pausa vigente de la persona, o 0 si no hay. */
export function pausaDelUsuarioDesde(): number {
  return pausadoPorUsuarioEn;
}

/**
 * Una carga automatica que empezo con el video en pausa de la persona no debe darle play,
 * salvo que haya tocado algo hace poco: entonces la recarga es suya (adelanto o retroceso).
 */
export function debeQuedarEnPausa(params: {
  estabaEnPausa: boolean;
  ultimoGestoMs: number;
  ahora?: number;
  margenGestoMs?: number;
}): boolean {
  const ahora = params.ahora ?? Date.now();
  const margen = params.margenGestoMs ?? 10000;
  if (!params.estabaEnPausa || pausadoPorUsuarioEn === 0) return false;
  return ahora - params.ultimoGestoMs > margen;
}
