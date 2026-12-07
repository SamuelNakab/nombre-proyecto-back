import { describe, it, expect, vi } from 'vitest';
vi.mock('../config/prisma.js', () => ({ default: {} }));
vi.mock('../sockets/index.js', () => ({ io: null }));
const { parsearHasta, schemaCambioSuscripcion } = await import('./admin-suscripcion.controller.js');

describe('parsearHasta', () => {
  it('AAAA-MM-DD = fin de ese dia en Buenos Aires', () => {
    expect(parsearHasta('2027-01-31').toISOString()).toBe('2027-02-01T02:59:59.000Z');
  });
  it('instante ISO tal cual; fechas imposibles o basura -> undefined; null -> null', () => {
    expect(parsearHasta('2027-01-31T12:00:00Z').toISOString()).toBe('2027-01-31T12:00:00.000Z');
    expect(parsearHasta('2027-02-31')).toBeUndefined();
    expect(parsearHasta('mañana')).toBeUndefined();
    expect(parsearHasta(null)).toBeNull();
  });
});

describe('schemaCambioSuscripcion', () => {
  it('estado obligatorio y conocido; hasta valida', () => {
    expect(schemaCambioSuscripcion.safeParse({ estado: 'TRIAL', hasta: '2027-01-31' }).success).toBe(true);
    expect(schemaCambioSuscripcion.safeParse({ estado: 'PAGA' }).success).toBe(false);
    expect(schemaCambioSuscripcion.safeParse({ estado: 'TRIAL', hasta: '31/01/2027' }).success).toBe(false);
    expect(schemaCambioSuscripcion.safeParse({ estado: 'ACTIVA', hasta: null }).success).toBe(true);
  });
});
