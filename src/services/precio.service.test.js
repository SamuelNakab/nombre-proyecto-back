import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/prisma.js', () => ({ default: {} }));

const { versionActiva, esV2, precioV2DesdeRecorrido, columnasPrecioV2, precioMedido, precioEnVivo } = await import(
  './precio.service.js'
);
const { configPrecio } = await import('../config/precio.js');

const paradas = [
  { lat: -34.5627, lng: -58.4565 },
  { lat: -34.6235, lng: -58.4022 },
];
const base = (parametros) => ({
  paradas,
  totales: { manejo_horas: 35 / 60, distancia_km: 9.4 },
  declarados: {},
  facturaAOrganizacion: null,
  parametros,
});

describe('version de los viajes nuevos', () => {
  it('default 3; PRECIO_VERSION_ACTIVA=2 vuelve a la v2; basura -> 3', () => {
    expect(versionActiva(configPrecio({}))).toBe(3);
    expect(versionActiva(configPrecio({ PRECIO_VERSION_ACTIVA: '2' }))).toBe(2);
    expect(versionActiva(configPrecio({ PRECIO_VERSION_ACTIVA: '7' }))).toBe(3);
  });

  it('esV2 = precio por snapshot (v2 o v3)', () => {
    expect(esV2({ version_precio: 2 })).toBe(true);
    expect(esV2({ version_precio: 3 })).toBe(true);
    expect(esV2({ version_precio: null })).toBe(false);
  });

  it('estimado con la v3 activa: version 3, snapshot 3 y columnas v3', () => {
    const p = configPrecio({});
    const precio = precioV2DesdeRecorrido(base(p));
    expect(precio.version).toBe(3);
    expect(precio.snapshot.version).toBe(3);
    expect(precio.total).toBe(60000);
    const cols = columnasPrecioV2(precio, 'CABA', {});
    expect(cols.version_precio).toBe(3);
    expect(cols.tarifa_hora).toBe(350 * 60);
    expect(cols.tarifa_km).toBe(1370);
    expect(cols.precio_estimado).toBe(60000);
  });

  it('rollback: con PRECIO_VERSION_ACTIVA=2 el estimado sale v2 como antes', () => {
    const p = configPrecio({ PRECIO_VERSION_ACTIVA: '2' });
    const precio = precioV2DesdeRecorrido(base(p));
    expect(precio.version).toBe(2);
    expect(precio.snapshot.version).toBe(2);
    expect(precio.total).toBe(84000);
    expect(columnasPrecioV2(precio, 'CABA', {}).tarifa_km).toBe(4500);
  });
});

describe('medido y vivo usan la version del viaje', () => {
  const inicio = new Date('2026-11-20T13:00:00Z');
  const corte = new Date('2026-11-20T14:05:00Z');
  const viajeDe = (precio) => ({
    id_viaje: 1,
    estado: 'DESCARGANDO',
    version_precio: precio.version,
    precio_parametros: precio.snapshot,
    paradas: [
      { orden: 1, llegada_real: inicio, distancia_estimada_km: null },
      { orden: 2, llegada_real: corte, distancia_estimada_km: 9.4 },
    ],
  });
  const mediciones = { distancia_km: 9.4, pings: 50 };

  it('un viaje v3 se cierra con la v3 (65 min reales, 9,4 km GPS)', () => {
    const v = viajeDe(precioV2DesdeRecorrido(base(configPrecio({}))));
    const r = precioMedido(v, mediciones, { corte, incompleto: false });
    expect(r.version).toBe(3);
    expect(r.desglose.version).toBe(3);
    expect(r.desglose.minutos_cobrables).toBe(65);
    expect(r.total).toBe(60000);
    expect(r.columnas.precio_real).toBe(60000);
  });

  it('un viaje v2 se sigue cerrando con la v2 aunque la activa sea la 3', () => {
    const v = viajeDe(precioV2DesdeRecorrido(base(configPrecio({ PRECIO_VERSION_ACTIVA: '2' }))));
    const r = precioMedido(v, mediciones, { corte, incompleto: false });
    expect(r.version).toBe(2);
    expect(r.desglose.version).toBe(2);
    expect(r.total).toBe(84000);
  });

  it('vivo de un v3 en curso: version_precio 3', () => {
    const v = viajeDe(precioV2DesdeRecorrido(base(configPrecio({}))));
    const r = precioEnVivo(v, { distancia_km: 9.4, pings: 50 }, corte);
    expect(r.version_precio).toBe(3);
    expect(r.precio_acumulado).toBe(60000);
  });

  it('vivo sin iniciar: 0 con la version del viaje', () => {
    const v = { ...viajeDe(precioV2DesdeRecorrido(base(configPrecio({})))), estado: 'CONFIRMADO' };
    expect(precioEnVivo(v, null, corte)).toEqual({ precio_acumulado: 0, version_precio: 3, desglose: null });
  });
});
