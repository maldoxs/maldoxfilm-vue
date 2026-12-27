import { beforeEach, describe, expect, it } from 'vitest';
import {
  anotarPausaDelUsuario,
  debeQuedarEnPausa,
  olvidarPausaDelUsuario,
  pausaDelUsuarioDesde,
} from '../src/services/pausaUsuario';

describe('pausa del usuario', () => {
  beforeEach(() => olvidarPausaDelUsuario());

  it('una recarga automatica con el video pausado por la persona no le da play', () => {
    anotarPausaDelUsuario(1_000);
    expect(debeQuedarEnPausa({ estabaEnPausa: true, ultimoGestoMs: 1_000, ahora: 600_000 })).toBe(true);
  });

  it('si la persona toco algo hace poco, la recarga es suya y se reproduce como antes', () => {
    anotarPausaDelUsuario(1_000);
    expect(debeQuedarEnPausa({ estabaEnPausa: true, ultimoGestoMs: 595_000, ahora: 600_000 })).toBe(false);
  });

  it('sin pausa de la persona (pausa del equipo o del codigo) no cambia nada', () => {
    expect(debeQuedarEnPausa({ estabaEnPausa: true, ultimoGestoMs: 0, ahora: 600_000 })).toBe(false);
  });

  it('con el video reproduciendo no cambia nada', () => {
    anotarPausaDelUsuario(1_000);
    expect(debeQuedarEnPausa({ estabaEnPausa: false, ultimoGestoMs: 0, ahora: 600_000 })).toBe(false);
  });

  it('al reanudar o cargar otro titulo se olvida la pausa', () => {
    anotarPausaDelUsuario(1_000);
    expect(pausaDelUsuarioDesde()).toBe(1_000);
    olvidarPausaDelUsuario();
    expect(pausaDelUsuarioDesde()).toBe(0);
    expect(debeQuedarEnPausa({ estabaEnPausa: true, ultimoGestoMs: 0, ahora: 600_000 })).toBe(false);
  });
});
