import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({ viaje: { findUnique: vi.fn() } }));
const emitirViajeInterno = vi.hoisted(() => vi.fn());
const avisarEventoInterno = vi.hoisted(() => vi.fn());
vi.mock('../config/prisma.js', () => ({ default: db }));
vi.mock('../config/sentry.js', () => ({ reportarError: vi.fn() }));
vi.mock('../sockets/salas.js', () => ({ emitirViajeInterno, avisarEventoInterno }));

const { AVISOS, momentoAviso, avisoAplica, programarAvisosViaje, cancelarAvisosViaje, dispararAviso, avisosArmados, configAvisos } =
  await import('./avisos-viaje.service.js');

const CFG = configAvisos({ RECORDATORIO_CONFIRMAR_MINUTOS: '120', AVISO_POR_VENCER_MINUTOS: '30', VENTANA_INICIO_ANTES_MINUTOS: '60', VENTANA_INICIO_DESPUES_MINUTOS: '90' });
const F = new Date('2026-12-04T13:00:00.000Z'); // 10:00 en Buenos Aires

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  cancelarAvisosViaje(1);
  vi.useRealTimers();
});

describe('momentos y condiciones', () => {
  it('recordatorio 2 h antes, ventana abierta 1 h antes, por vencer 30 min antes del fin (fecha + 90)', () => {
    expect(momentoAviso(AVISOS.RECORDATORIO_CONFIRMAR, F, CFG).toISOString()).toBe('2026-12-04T11:00:00.000Z');
    expect(momentoAviso(AVISOS.VENTANA_ABIERTA, F, CFG).toISOString()).toBe('2026-12-04T12:00:00.000Z');
    expect(momentoAviso(AVISOS.POR_VENCER, F, CFG).toISOString()).toBe('2026-12-04T14:00:00.000Z');
  });

  it('el recordatorio solo si sigue ASIGNADO; los otros dos si no arranco', () => {
    expect(avisoAplica(AVISOS.RECORDATORIO_CONFIRMAR, 'ASIGNADO')).toBe(true);
    expect(avisoAplica(AVISOS.RECORDATORIO_CONFIRMAR, 'CONFIRMADO')).toBe(false);
    for (const a of [AVISOS.VENTANA_ABIERTA, AVISOS.POR_VENCER]) {
      expect(avisoAplica(a, 'CONFIRMADO')).toBe(true);
      expect(avisoAplica(a, 'CARGANDO')).toBe(false);
      expect(avisoAplica(a, 'CANCELADO')).toBe(false);
    }
  });
});

describe('timers', () => {
  it('solo arma los momentos futuros (tras un reinicio no repite avisos viejos)', () => {
    vi.setSystemTime(new Date('2026-12-04T11:30:00.000Z')); // ya paso el recordatorio
    expect(programarAvisosViaje(null, 1, F, CFG)).toBe(2);
    expect(avisosArmados(1).sort()).toEqual([AVISOS.VENTANA_ABIERTA, AVISOS.POR_VENCER].sort());
    cancelarAvisosViaje(1);
    expect(avisosArmados(1)).toEqual([]);
  });

  it('por vencer: emite viaje:por_vencer a la PyME y al chofer con vence_en', async () => {
    vi.setSystemTime(new Date('2026-12-04T14:00:00.500Z'));
    db.viaje.findUnique.mockResolvedValue({ estado: 'CONFIRMADO', fecha_programada: F, id_organizacion: 3, conductor: { usuario: { id_usuario: 50 } } });
    expect(await dispararAviso(null, 1, AVISOS.POR_VENCER, CFG)).toBe(true);
    expect(emitirViajeInterno).toHaveBeenCalledWith(null, { id_organizacion: 3, id_usuario_chofer: 50 }, 'viaje:por_vencer', expect.objectContaining({
      id_viaje: 1,
      estado: 'CONFIRMADO',
      vence_en: new Date('2026-12-04T14:30:00.000Z'),
    }));
  });

  it('ya arranco o lo cancelaron: no hace nada', async () => {
    vi.setSystemTime(new Date('2026-12-04T12:00:00.500Z'));
    db.viaje.findUnique.mockResolvedValue({ estado: 'CARGANDO', fecha_programada: F, id_organizacion: 3, conductor: null });
    expect(await dispararAviso(null, 1, AVISOS.VENTANA_ABIERTA, CFG)).toBe(false);
    expect(avisarEventoInterno).not.toHaveBeenCalled();
  });

  it('todavia no le toca (la editaron o desbordo setTimeout): se re-arma sin avisar', async () => {
    vi.setSystemTime(new Date('2026-12-04T10:00:00.000Z'));
    db.viaje.findUnique.mockResolvedValue({ estado: 'ASIGNADO', fecha_programada: F, id_organizacion: 3, conductor: null });
    expect(await dispararAviso(null, 1, AVISOS.RECORDATORIO_CONFIRMAR, CFG)).toBe(false);
    expect(avisosArmados(1)).toEqual([AVISOS.RECORDATORIO_CONFIRMAR]);
    expect(avisarEventoInterno).not.toHaveBeenCalled();
  });

  it('dispara solo al llegar el momento (con fake timers)', async () => {
    vi.setSystemTime(new Date('2026-12-04T11:59:00.000Z'));
    db.viaje.findUnique.mockResolvedValue({ estado: 'ASIGNADO', fecha_programada: F, id_organizacion: 3, conductor: { usuario: { id_usuario: 50 } } });
    programarAvisosViaje(null, 1, F, CFG);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(avisarEventoInterno).toHaveBeenCalledWith(null, { id_organizacion: 3, id_usuario_chofer: 50 }, AVISOS.VENTANA_ABIERTA, expect.objectContaining({ estado: 'ASIGNADO' }));
  });
});
