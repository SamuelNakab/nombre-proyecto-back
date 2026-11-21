import { describe, it, expect } from 'vitest';
import { calcularPrecioV3, kmRegreso, pisosEscalera, minutosCobrables, distanciaRectaKm, VERSION_V3 } from './precio-v3.js';
import { calcularPrecioV2 } from './precio-v2.js';
import { configPrecio } from '../config/precio.js';
import { entradasEstimado, accesoEfectivo } from './precio-entradas.js';

const P = configPrecio({});

// Entradas de un viaje LIVIANO sin ayudantes, sin factura y sin peajes.
const viaje = (km, minutosManejo, paradas, extra = {}) => ({
  km_ida: km,
  km_regreso: km,
  horas: (minutosManejo + 15 * paradas) / 60,
  servicio: 'LIVIANO',
  ayudantes: 0,
  provincia: false,
  paradas_extra: Math.max(0, paradas - 2),
  escalera: false,
  pisos_escalera: [],
  factura_a: false,
  peajes: 0,
  ...extra,
});

describe('calcularPrecioV3: casos calibrados (21-11-2026)', () => {
  it.each([
    ['Palermo -> Caballito (6 km, 25 min)', viaje(6, 25, 2), 47000],
    ['Belgrano -> San Cristobal (9,4 km, 35 min)', viaje(9.4, 35, 2), 60000],
    ['Belgrano -> La Plata (66,3 km, 75 min, Provincia)', viaje(66.3, 75, 2, { provincia: true }), 235000],
    ['Reparto de 6 paradas (30 km, 110 min, regreso 8 km)', viaje(30, 110, 6, { km_regreso: 8 }), 134000],
  ])('%s', (_n, e, esperado) => {
    const r = calcularPrecioV3(e, P);
    expect(r.version).toBe(VERSION_V3);
    expect(r.total).toBe(esperado);
  });

  it('la v3 queda por debajo de la v2 en los viajes simples y en los repartos', () => {
    const corto = viaje(6, 25, 2);
    const reparto = viaje(30, 110, 6, { km_regreso: 8 });
    expect(calcularPrecioV3(corto, P).total).toBeLessThan(calcularPrecioV2(corto, P).total);
    expect(calcularPrecioV3(reparto, P).total).toBeLessThan(calcularPrecioV2(reparto, P).total * 0.6);
  });
});

describe('calcularPrecioV3: componentes', () => {
  it('desglose de San Cristobal y que cierre exacto', () => {
    const d = calcularPrecioV3(viaje(9.4, 35, 2), P).desglose;
    expect(d.minutos_cobrables).toBe(65);
    expect(d.bandera).toBe(11500);
    expect(d.monto_minutos).toBe(22750);
    expect(d.tiempo).toBe(34250);
    expect(d.km_cobrables).toBeCloseTo(18.8);
    expect(d.distancia).toBe(25756);
    expect(d.minimo_aplicado).toBe(false);
    expect(d.regimen).toBe('TARIFA');
    expect(d.precio_base).toBe(60006);
    expect(d.subtotal_sin_iva).toBe(60006);
    expect(d.subtotal_sin_iva + d.iva + d.peajes + d.ajuste_redondeo).toBe(d.total);
    expect(d.parametros.minimo).toBe(45000);
  });

  it('minimo: un viaje muy corto paga el minimo del servicio', () => {
    const r = calcularPrecioV3(viaje(1, 5, 2), P);
    expect(r.desglose.minimo_aplicado).toBe(true);
    expect(r.desglose.regimen).toBe('MINIMO');
    expect(r.total).toBe(45000);
  });

  it('los minutos suben a la fraccion (5 min)', () => {
    expect(minutosCobrables(61, 5)).toBe(65);
    expect(minutosCobrables(65.0000001, 5)).toBe(65);
    expect(minutosCobrables(0, 5)).toBe(0);
  });

  it('ayudante: minimo de 2 h', () => {
    const d = calcularPrecioV3(viaje(9.4, 35, 2, { ayudantes: 1 }), P).desglose;
    expect(d.horas_ayudante).toBe(2);
    expect(d.costo_ayudantes).toBe(24000);
  });

  it('ayudante: mas de 2 h se cobra por el tiempo', () => {
    const d = calcularPrecioV3(viaje(30, 150, 2, { ayudantes: 1 }), P).desglose;
    expect(d.horas_ayudante).toBe(3);
    expect(d.costo_ayudantes).toBe(36000);
  });

  it('EQUIPO no suma ayudantes aparte (ya los incluye)', () => {
    const d = calcularPrecioV3(viaje(9.4, 35, 2, { servicio: 'EQUIPO', ayudantes: 2 }), P).desglose;
    expect(d.ayudantes).toBe(0);
    expect(d.costo_ayudantes).toBe(0);
    expect(d.parametros.minimo).toBe(150000);
  });

  it('escalera: por piso, sumando las paradas', () => {
    const d = calcularPrecioV3(viaje(9.4, 35, 3, { pisos_escalera: [3, 2], ayudantes: 1 }), P).desglose;
    expect(d.pisos_escalera).toBe(5);
    expect(d.recargo_escalera).toBe(50000);
  });

  it('escalera sin lista de pisos (snapshot raro): cuenta 1 piso', () => {
    const d = calcularPrecioV3(viaje(9.4, 35, 2, { pisos_escalera: undefined, escalera: true }), P).desglose;
    expect(d.recargo_escalera).toBe(10000);
  });

  it('Provincia: % solo sobre bandera + minutos, y nunca en CAMION', () => {
    const d = calcularPrecioV3(viaje(66.3, 75, 2, { provincia: true }), P).desglose;
    expect(d.recargo_provincia).toBe(Math.floor(d.tiempo * 0.1 + 0.5));
    const c = calcularPrecioV3(viaje(66.3, 75, 2, { provincia: true, servicio: 'CAMION' }), P).desglose;
    expect(c.recargo_provincia).toBe(0);
  });

  it('paradas extra: sin cobro fijo por defecto, configurable', () => {
    expect(calcularPrecioV3(viaje(30, 110, 6), P).desglose.monto_paradas_extra).toBe(0);
    const p = configPrecio({ PRECIO_V3_PARADA_EXTRA: '5000' });
    expect(calcularPrecioV3(viaje(30, 110, 6), p).desglose.monto_paradas_extra).toBe(20000);
  });

  it('regreso: el porcentaje se aplica a los km de vuelta', () => {
    const p = configPrecio({ PRECIO_V3_REGRESO_PORCENTAJE: '50' });
    const d = calcularPrecioV3(viaje(10, 30, 2), p).desglose;
    expect(d.km_cobrables).toBe(15);
  });

  it('sin km_regreso (snapshot raro): usa los km recorridos', () => {
    const d = calcularPrecioV3(viaje(10, 30, 2, { km_regreso: undefined }), P).desglose;
    expect(d.km_regreso).toBe(10);
  });

  it('IVA solo sobre el subtotal; los peajes van encima sin IVA', () => {
    const r = calcularPrecioV3(viaje(9.4, 35, 2, { factura_a: true, peajes: 3000 }), P);
    expect(r.desglose.iva).toBe(Math.floor(60006 * 0.21 + 0.5));
    expect(r.desglose.peajes).toBe(3000);
    expect(r.total).toBe(Math.floor((60006 + 12601 + 3000) / 1000 + 0.5) * 1000);
  });

  it('rango -20 % / +30 %', () => {
    const r = calcularPrecioV3(viaje(9.4, 35, 2), P);
    expect(r.bajo).toBe(48000);
    expect(r.alto).toBe(78000);
  });

  it('servicio desconocido tira', () => {
    expect(() => calcularPrecioV3(viaje(1, 1, 2, { servicio: 'MOTO' }), P)).toThrow(/servicio desconocido/);
  });
});

describe('kmRegreso y pisosEscalera', () => {
  const belgrano = { lat: -34.5627, lng: -58.4565 };
  const palermo = { lat: -34.5809, lng: -58.4211 };
  const sanCristobal = { latitud: -34.6235, longitud: -58.4022 };

  it('2 paradas: los mismos km del recorrido', () => {
    expect(kmRegreso([belgrano, sanCristobal], 9.4, 1.3)).toBe(9.4);
  });

  it('3+ paradas: linea recta de la ultima a la primera x factor, con tope', () => {
    const recta = distanciaRectaKm(sanCristobal, belgrano);
    expect(recta).toBeGreaterThan(7);
    expect(recta).toBeLessThan(9);
    expect(kmRegreso([belgrano, palermo, sanCristobal], 15, 1.3)).toBeCloseTo(recta * 1.3);
    expect(kmRegreso([belgrano, palermo, sanCristobal], 5, 1.3)).toBe(5);
  });

  it('A -> B -> A: el regreso es casi 0 (la vuelta ya esta en el recorrido)', () => {
    expect(kmRegreso([belgrano, sanCristobal, belgrano], 20, 1.3)).toBe(0);
  });

  it('sin coordenadas validas: los km recorridos', () => {
    expect(kmRegreso([belgrano, {}, { lat: 'x' }], 12, 1.3)).toBe(12);
  });

  it('pisos: uno por parada con ESCALERA; null cuenta 1', () => {
    const paradas = [{ acceso: 'ESCALERA', pisos: 3 }, { acceso: 'ASCENSOR', pisos: 8 }, { acceso: 'ESCALERA', pisos: null }, {}];
    expect(pisosEscalera(paradas, accesoEfectivo)).toEqual([3, 1]);
  });
});

describe('entradasEstimado con version 3', () => {
  const paradas = [
    { lat: -34.5627, lng: -58.4565, acceso: 'PLANTA_BAJA' },
    { lat: -34.5809, lng: -58.4211, acceso: 'ESCALERA', pisos: 2 },
    { lat: -34.6235, lng: -58.4022 },
  ];
  const base = { paradas, manejo_horas: 1, distancia_km: 15, declarados: { ayudantes: 1 }, facturaAOrganizacion: null };

  it('suma km_regreso y pisos_escalera, y el snapshot queda en version 3', () => {
    const { entradas, snapshot } = entradasEstimado(base, P, 3);
    expect(entradas.km_regreso).toBeGreaterThan(0);
    expect(entradas.km_regreso).toBeLessThan(15);
    expect(entradas.pisos_escalera).toEqual([2]);
    expect(snapshot.version).toBe(3);
    expect(snapshot.entradas.km_regreso).toBe(entradas.km_regreso);
  });

  it('sin version (default 2) no agrega nada de la v3', () => {
    const { entradas, snapshot } = entradasEstimado(base, P);
    expect(entradas.km_regreso).toBeUndefined();
    expect(entradas.pisos_escalera).toBeUndefined();
    expect(snapshot.version).toBe(2);
  });
});
