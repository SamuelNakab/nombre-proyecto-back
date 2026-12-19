import { describe, it, expect } from 'vitest';
import {
  parsearMonto,
  parsearNumero,
  parsearFecha,
  parsearHora,
  instanteLocal,
  detectarFormatoFecha,
  celdaGuardable,
  celdaComoTexto,
  normalizarPatente,
  normalizarNombre,
} from './valores.js';

describe('parsearMonto (convenciones argentinas)', () => {
  const casos = [
    ['$ 1.234,50', 1234.5],
    ['1.234.567,89', 1234567.89],
    ['1,234.50', 1234.5],
    ['1.500', 1500],
    ['45.000', 45000],
    ['12,5', 12.5],
    ['12.5', 12.5],
    ['1234.50', 1234.5],
    ['1,234,567', 1234567],
    ['ARS 900', 900],
    [3500, 3500],
    [10.456, 10.46],
  ];
  it.each(casos)('%s -> %s', (entrada, esperado) => {
    expect(parsearMonto(entrada)).toEqual({ valor: esperado });
  });
  it('vacio -> null sin error', () => {
    expect(parsearMonto('')).toEqual({ valor: null });
    expect(parsearMonto(null)).toEqual({ valor: null });
  });
  it('negativos y basura -> error', () => {
    expect(parsearMonto('-100').error).toBeTruthy();
    expect(parsearMonto(-5).error).toBeTruthy();
    expect(parsearMonto('(100)').error).toBeTruthy();
    expect(parsearMonto('a convenir').error).toBeTruthy();
    expect(parsearMonto('1.23.4').error).toBeTruthy();
    expect(parsearMonto({ fecha_excel: '2026-01-01T00:00:00.000Z' }).error).toBeTruthy();
  });
  it('km con unidad', () => {
    expect(parsearNumero('12,5 km')).toEqual({ valor: 12.5 });
    expect(parsearNumero('30 kms')).toEqual({ valor: 30 });
  });
});

describe('parsearFecha', () => {
  it('dd/mm/aaaa por defecto', () => {
    expect(parsearFecha('03/11/2026').valor).toEqual({ anio: 2026, mes: 11, dia: 3, hora: null, minuto: null });
    expect(parsearFecha('3-11-26').valor).toEqual({ anio: 2026, mes: 11, dia: 3, hora: null, minuto: null });
    expect(parsearFecha('03/11/2026 14:30').valor).toEqual({ anio: 2026, mes: 11, dia: 3, hora: 14, minuto: 30 });
  });
  it('mm/dd si se pide', () => {
    expect(parsearFecha('11/03/2026', 'MDY').valor).toMatchObject({ mes: 11, dia: 3 });
  });
  it('ISO', () => {
    expect(parsearFecha('2026-11-03').valor).toMatchObject({ anio: 2026, mes: 11, dia: 3, hora: null });
    expect(parsearFecha('2026-11-03 09:15').valor).toMatchObject({ hora: 9, minuto: 15 });
  });
  it('fecha del Excel (hora de pared en UTC)', () => {
    expect(parsearFecha({ fecha_excel: '2026-11-03T00:00:00.000Z' }).valor).toEqual({ anio: 2026, mes: 11, dia: 3, hora: null, minuto: null });
    expect(parsearFecha({ fecha_excel: '2026-11-03T08:30:00.000Z' }).valor).toMatchObject({ hora: 8, minuto: 30 });
  });
  it('serial de Excel', () => {
    // 46329 = 2026-11-03
    expect(parsearFecha(46329).valor).toMatchObject({ anio: 2026, mes: 11, dia: 3 });
  });
  it('invalidas', () => {
    expect(parsearFecha('31/02/2026').error).toBeTruthy();
    expect(parsearFecha('mañana').error).toBeTruthy();
    expect(parsearFecha('13/13/2026').error).toBeTruthy();
  });
});

describe('parsearHora', () => {
  it.each([
    ['08:30', { hora: 8, minuto: 30 }],
    ['8.30', { hora: 8, minuto: 30 }],
    ['8 hs', { hora: 8, minuto: 0 }],
    ['17:05 hs', { hora: 17, minuto: 5 }],
    [0.5, { hora: 12, minuto: 0 }],
  ])('%s', (e, s) => expect(parsearHora(e).valor).toEqual(s));
  it('invalida', () => {
    expect(parsearHora('25:00').error).toBeTruthy();
    expect(parsearHora('tarde').error).toBeTruthy();
  });
});

describe('instanteLocal', () => {
  it('sin hora = 00:00 de Buenos Aires', () => {
    expect(instanteLocal({ anio: 2026, mes: 11, dia: 3, hora: null }, null).toISOString()).toBe('2026-11-03T03:00:00.000Z');
  });
  it('la columna hora gana sobre la hora de la fecha', () => {
    expect(instanteLocal({ anio: 2026, mes: 11, dia: 3, hora: 10, minuto: 0 }, { hora: 8, minuto: 30 }).toISOString()).toBe(
      '2026-11-03T11:30:00.000Z'
    );
  });
});

describe('detectarFormatoFecha', () => {
  it('detecta dd/mm y mm/dd; por defecto dd/mm', () => {
    expect(detectarFormatoFecha(['01/02/2026', '25/02/2026'])).toBe('DMY');
    expect(detectarFormatoFecha(['01/02/2026', '02/25/2026'])).toBe('MDY');
    expect(detectarFormatoFecha(['01/02/2026'])).toBe('DMY');
  });
});

describe('celdas', () => {
  it('Date -> objeto marcado y vuelta a texto', () => {
    const g = celdaGuardable(new Date('2026-11-03T08:30:00.000Z'));
    expect(g).toEqual({ fecha_excel: '2026-11-03T08:30:00.000Z' });
    expect(celdaComoTexto(g)).toBe('03/11/2026 08:30');
    expect(celdaComoTexto({ fecha_excel: '2026-11-03T00:00:00.000Z' })).toBe('03/11/2026');
  });
  it('texto largo recortado', () => {
    expect(celdaGuardable('x'.repeat(900))).toHaveLength(500);
  });
});

describe('normalizaciones', () => {
  it('patente', () => {
    expect(normalizarPatente('ab 123 cd')).toBe('AB123CD');
    expect(normalizarPatente('abc-123')).toBe('ABC123');
    expect(normalizarPatente('  ')).toBeNull();
  });
  it('nombre', () => {
    expect(normalizarNombre('  José   PÉREZ ')).toBe('jose perez');
  });
});
