import { describe, it, expect } from 'vitest';
import { configSuscripcion, estadoSuscripcion, resumenSuscripcion, planCambioAdmin, finDePrueba, detalleSuspension } from './suscripcion-reglas.js';

const CFG = configSuscripcion({ SUSCRIPCION_PRUEBA_DIAS: '30', SUSCRIPCION_GRACIA_DIAS: '3', SUSCRIPCION_AVISO_DIAS: '7' });
const DIA = 86_400_000;
const AHORA = new Date('2026-12-07T15:00:00.000Z');
const en = (dias) => new Date(AHORA.getTime() + dias * DIA);

describe('configSuscripcion', () => {
  it('defaults 30 / 3 / 7 y basura vuelve al default', () => {
    expect(configSuscripcion({})).toEqual({ prueba_dias: 30, gracia_dias: 3, aviso_dias: 7 });
    expect(configSuscripcion({ SUSCRIPCION_PRUEBA_DIAS: 'x', SUSCRIPCION_GRACIA_DIAS: '-1' })).toMatchObject({ prueba_dias: 30, gracia_dias: 3 });
  });
  it('finDePrueba suma los dias', () => {
    expect(finDePrueba(AHORA, CFG).toISOString()).toBe('2027-01-06T15:00:00.000Z');
  });
});

describe('estadoSuscripcion', () => {
  it('TRIAL sin fecha (PyMEs viejas): no vence, sin aviso', () => {
    const e = estadoSuscripcion({ estado: 'TRIAL', prueba_hasta: null }, AHORA, CFG);
    expect(e).toMatchObject({ vence_en: null, dias_restantes: null, aviso: false, vencida: false, puede_operar: true });
  });

  it('TRIAL con 20 dias: sin aviso; con 7: aviso', () => {
    expect(estadoSuscripcion({ estado: 'TRIAL', prueba_hasta: en(20) }, AHORA, CFG)).toMatchObject({ dias_restantes: 20, aviso: false });
    expect(estadoSuscripcion({ estado: 'TRIAL', prueba_hasta: en(7) }, AHORA, CFG)).toMatchObject({ dias_restantes: 7, aviso: true, en_gracia: false });
  });

  it('vencida hace 1 dia: en gracia, sigue operando, dias_restantes 0', () => {
    const e = estadoSuscripcion({ estado: 'TRIAL', prueba_hasta: en(-1) }, AHORA, CFG);
    expect(e).toMatchObject({ en_gracia: true, aviso: true, vencida: false, puede_operar: true, dias_restantes: 0 });
    expect(e.gracia_hasta.toISOString()).toBe(en(2).toISOString());
  });

  it('pasada la gracia: vencida, no opera', () => {
    expect(estadoSuscripcion({ estado: 'TRIAL', prueba_hasta: en(-4) }, AHORA, CFG)).toMatchObject({ vencida: true, puede_operar: false });
  });

  it('ACTIVA sin fecha no vence; con fecha vence igual que la prueba', () => {
    expect(estadoSuscripcion({ estado: 'ACTIVA', activa_hasta: null }, AHORA, CFG)).toMatchObject({ vence_en: null, puede_operar: true });
    expect(estadoSuscripcion({ estado: 'ACTIVA', activa_hasta: en(-10), prueba_hasta: en(100) }, AHORA, CFG).vencida).toBe(true);
  });

  it('SUSPENDIDA: no opera y dice el motivo (sin motivo = ADMIN)', () => {
    expect(estadoSuscripcion({ estado: 'SUSPENDIDA', motivo_suspension: 'VENCIMIENTO' }, AHORA, CFG)).toMatchObject({ puede_operar: false, motivo_suspension: 'VENCIMIENTO' });
    expect(estadoSuscripcion({ estado: 'SUSPENDIDA' }, AHORA, CFG).motivo_suspension).toBe('ADMIN');
  });

  it('el resumen publico no expone el flag interno', () => {
    expect(resumenSuscripcion({ estado: 'TRIAL', prueba_hasta: en(-4) }, AHORA, CFG)).not.toHaveProperty('vencida');
  });
});

describe('planCambioAdmin', () => {
  const actual = { estado: 'TRIAL', prueba_hasta: en(2) };

  it('extender la prueba: fecha obligatoria y futura, limpia la suspension', () => {
    const p = planCambioAdmin({ actual, estado: 'TRIAL', hasta: en(60), ahora: AHORA });
    expect(p.accion).toBe('PRUEBA_EXTENDIDA');
    expect(p.data).toEqual({ estado: 'TRIAL', prueba_hasta: en(60), motivo_suspension: null, suspendida_en: null });
    expect(() => planCambioAdmin({ actual, estado: 'TRIAL', hasta: null, ahora: AHORA })).toThrow(/fecha de fin/);
    expect(() => planCambioAdmin({ actual, estado: 'TRIAL', hasta: en(-1), ahora: AHORA })).toThrow(/futura/);
  });

  it('activar sin fecha = sin vencimiento (cortesia del piloto)', () => {
    const p = planCambioAdmin({ actual, estado: 'ACTIVA', hasta: null, ahora: AHORA });
    expect(p.data).toMatchObject({ estado: 'ACTIVA', activa_hasta: null });
    expect(p.hasta_antes).toEqual(en(2));
  });

  it('suspender: motivo ADMIN', () => {
    expect(planCambioAdmin({ actual, estado: 'SUSPENDIDA', ahora: AHORA }).data).toMatchObject({ estado: 'SUSPENDIDA', motivo_suspension: 'ADMIN', suspendida_en: AHORA });
  });
});

describe('detalleSuspension', () => {
  it('textos por motivo', () => {
    expect(detalleSuspension('VENCIMIENTO', new Date('2027-01-31T15:00:00Z'))).toMatch(/31\/01\/2027/);
    expect(detalleSuspension('CUENTA_ELIMINADA')).toMatch(/elimino su cuenta/);
    expect(detalleSuspension('ADMIN')).toMatch(/Fleter/);
  });
});
