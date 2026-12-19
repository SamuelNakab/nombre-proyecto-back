import { describe, it, expect } from 'vitest';
import {
  totalesRenglones,
  indicadores,
  detalleRenglones,
  serializarFinanzasViaje,
  armarResumen,
  redondear2,
} from './finanzas-reglas.js';

const remeras = { id_producto: 1, nombre: 'Remera', unidad: 'unidad', cantidad: 100, costo_unitario: 3000, precio_venta_unitario: 8000 };
const rollos = { id_producto: null, nombre: 'Rollo de tela', unidad: 'rollo', cantidad: 10, costo_unitario: 20000, precio_venta_unitario: 40000 };

describe('totalesRenglones', () => {
  it('suma venta y costo', () => {
    expect(totalesRenglones([remeras, rollos])).toEqual({ venta: 1_200_000, costo: 500_000, costo_completo: true });
  });
  it('sin costo en algun renglon: el costo total es null (no se inventa la ganancia)', () => {
    expect(totalesRenglones([remeras, { ...rollos, costo_unitario: null }])).toEqual({
      venta: 1_200_000,
      costo: null,
      costo_completo: false,
    });
  });
  it('redondea a centavos', () => {
    expect(totalesRenglones([{ cantidad: 3, precio_venta_unitario: 0.1, costo_unitario: null }]).venta).toBe(0.3);
  });
});

describe('indicadores', () => {
  it('% sobre venta y sobre ganancia', () => {
    expect(indicadores({ flete: 60_000, venta: 1_200_000, costo: 500_000 })).toEqual({
      ganancia: 700_000,
      porcentaje_flete_sobre_venta: 5,
      porcentaje_flete_sobre_ganancia: 8.57,
      ganancia_despues_del_flete: 640_000,
    });
  });
  it('sin flete: sin porcentajes', () => {
    expect(indicadores({ flete: null, venta: 1000, costo: 500 })).toEqual({
      ganancia: 500,
      porcentaje_flete_sobre_venta: null,
      porcentaje_flete_sobre_ganancia: null,
      ganancia_despues_del_flete: null,
    });
  });
  it('ganancia <= 0: no hay % sobre la ganancia (seria negativo o infinito)', () => {
    expect(indicadores({ flete: 100, venta: 1000, costo: 1000 }).porcentaje_flete_sobre_ganancia).toBeNull();
    expect(indicadores({ flete: 100, venta: 1000, costo: 1200 }).porcentaje_flete_sobre_ganancia).toBeNull();
  });
  it('venta 0: sin % sobre venta', () => {
    expect(indicadores({ flete: 100, venta: 0, costo: null }).porcentaje_flete_sobre_venta).toBeNull();
  });
});

describe('detalleRenglones', () => {
  it('reparte el flete segun el valor de venta y da el flete por unidad', () => {
    const [r1, r2] = detalleRenglones([remeras, rollos], 60_000);
    // remeras = 800.000 de 1.200.000 -> 2/3 del flete
    expect(r1.flete_asignado).toBe(40_000);
    expect(r1.flete_por_unidad).toBe(400);
    expect(r2.flete_asignado).toBe(20_000);
    expect(r2.flete_por_unidad).toBe(2000);
    // Mismo % sobre la venta en todos (reparto proporcional al valor)...
    expect(r1.porcentaje_flete_sobre_venta).toBe(5);
    expect(r2.porcentaje_flete_sobre_venta).toBe(5);
    // ... pero distinto sobre la ganancia (cada producto tiene su margen).
    expect(r1.porcentaje_flete_sobre_ganancia).toBe(8);
    expect(r2.porcentaje_flete_sobre_ganancia).toBe(10);
    expect(r1.flete_asignado + r2.flete_asignado).toBe(60_000);
  });
  it('sin flete: el detalle sale sin flete asignado', () => {
    const [r] = detalleRenglones([remeras], null);
    expect(r.flete_asignado).toBeNull();
    expect(r.flete_por_unidad).toBeNull();
    expect(r.subtotal_venta).toBe(800_000);
  });
});

describe('serializarFinanzasViaje', () => {
  it('sin finanzas cargadas', () => {
    expect(serializarFinanzasViaje({ id_viaje: 1, estado: 'ASIGNADO', finanzas: null, productos: [], precioPagado: null })).toEqual({
      id_viaje: 1,
      estado: 'ASIGNADO',
      flete: null,
      flete_incluye_iva: null,
      flete_pendiente: true,
      finanzas: null,
    });
  });
  it('modo PRODUCTOS con precio pagado', () => {
    const r = serializarFinanzasViaje({
      id_viaje: 1,
      estado: 'FINALIZADO',
      finanzas: { modo: 'PRODUCTOS', mercaderia_venta: 1_200_000, mercaderia_costo: 500_000, actualizado_en: 'x', ediciones: 0 },
      productos: [remeras, rollos],
      precioPagado: { monto: 60_000, incluye_iva: true },
    });
    expect(r.flete_pendiente).toBe(false);
    expect(r.finanzas.porcentaje_flete_sobre_venta).toBe(5);
    expect(r.finanzas.productos).toHaveLength(2);
  });
  it('modo TOTAL: sin renglones aunque la base tenga', () => {
    const r = serializarFinanzasViaje({
      id_viaje: 1,
      estado: 'FINALIZADO',
      finanzas: { modo: 'TOTAL', mercaderia_venta: 1000, mercaderia_costo: null, actualizado_en: 'x', ediciones: 1 },
      productos: [remeras],
      precioPagado: { monto: 100, incluye_iva: false },
    });
    expect(r.finanzas.productos).toEqual([]);
    expect(r.finanzas.porcentaje_flete_sobre_venta).toBe(10);
    expect(r.finanzas.ganancia).toBeNull();
  });
});

describe('armarResumen', () => {
  const buckets = [
    { etiqueta: 'a', desde: { anio: 2026, mes: 12, dia: 1 }, hasta: { anio: 2026, mes: 12, dia: 15 } },
    { etiqueta: 'b', desde: { anio: 2026, mes: 12, dia: 16 }, hasta: { anio: 2026, mes: 12, dia: 31 } },
  ];
  const indiceDe = (f) => (f.dia <= 15 ? 0 : 1);
  const items = [
    { tipo: 'VIAJE', id: 1, fecha: new Date('2026-12-02T12:00:00Z'), partesFecha: { anio: 2026, mes: 12, dia: 2 }, flete: 60_000, venta: 1_200_000, costo: 500_000, renglones: [remeras, rollos] },
    { tipo: 'VIAJE', id: 2, fecha: new Date('2026-12-20T12:00:00Z'), partesFecha: { anio: 2026, mes: 12, dia: 20 }, flete: 40_000, venta: 800_000, costo: null, renglones: [{ ...remeras, costo_unitario: null }] },
    { tipo: 'VIAJE', id: 3, fecha: new Date('2026-12-21T12:00:00Z'), partesFecha: { anio: 2026, mes: 12, dia: 21 }, flete: null, venta: 500_000, costo: 100_000, renglones: [] },
    { tipo: 'IMPORTADO', id: 9, fecha: new Date('2026-12-03T12:00:00Z'), partesFecha: { anio: 2026, mes: 12, dia: 3 }, flete: 10_000, venta: 100_000, costo: 50_000, renglones: [] },
  ];
  const r = armarResumen({ items, buckets, indiceDe });

  it('cantidades', () => {
    expect(r.cantidades).toEqual({ con_mercaderia: 4, con_flete: 3, sin_flete: 1, importados: 1 });
  });
  it('totales: % sobre venta con todos los que tienen flete; ganancia solo con los que tienen costo', () => {
    expect(r.totales.flete).toBe(110_000);
    expect(r.totales.mercaderia_venta).toBe(2_100_000);
    expect(r.totales.porcentaje_flete_sobre_venta).toBe(redondear2((110_000 / 2_100_000) * 100));
    expect(r.totales.viajes_con_costo).toBe(2);
    expect(r.totales.mercaderia_costo).toBe(550_000);
    expect(r.totales.ganancia).toBe(1_300_000 - 550_000);
    expect(r.totales.porcentaje_flete_sobre_ganancia).toBe(redondear2((70_000 / 750_000) * 100));
  });
  it('por producto agrupa el catalogo por id y lo escrito a mano por nombre', () => {
    const remera = r.por_producto.find((p) => p.nombre === 'Remera');
    expect(remera.viajes).toBe(2);
    expect(remera.cantidad).toBe(200);
    expect(remera.flete_asignado).toBe(80_000);
    expect(remera.flete_por_unidad).toBe(400);
    // el viaje 2 no tiene costo: el producto agrupado tampoco
    expect(remera.mercaderia_costo).toBeNull();
    expect(r.por_producto[0].mercaderia_venta).toBeGreaterThanOrEqual(r.por_producto[1].mercaderia_venta);
  });
  it('por periodo', () => {
    expect(r.por_periodo[0]).toMatchObject({ viajes: 2, flete: 70_000, mercaderia_venta: 1_300_000 });
    expect(r.por_periodo[1]).toMatchObject({ viajes: 1, flete: 40_000, mercaderia_venta: 800_000, porcentaje_flete_sobre_venta: 5 });
  });
  it('lista de viajes del mas nuevo al mas viejo, con el pendiente marcado', () => {
    expect(r.viajes.map((v) => v.id)).toEqual([3, 2, 9, 1]);
    expect(r.viajes[0].flete_pendiente).toBe(true);
    expect(r.viajes_truncado).toBe(false);
  });
});
