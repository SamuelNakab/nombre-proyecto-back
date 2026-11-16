// Armado del JSON de analytics (PURO) y el SQL de los fletes: sin VER_VIAJES no
// hay id_viaje / origen / destino en NINGUN lugar (ni se consultan).
import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/prisma.js', () => ({ default: {} }));
vi.mock('../config/redis.js', () => ({ default: { status: 'end', on: vi.fn() } }));
vi.mock('../sockets/index.js', () => ({ io: null }));

const { armarAnalytics, SQL_ANALYTICS } = await import('./analytics.service.js');
const { resolverRango } = await import('./analytics-rango.js');

const rango = resolverRango({
  desde: '2026-11-01',
  hasta: '2026-11-30',
  ahora: new Date('2026-11-15T15:00:00Z'),
  creadoEn: new Date('2026-01-01T12:00:00Z'),
});

const resumen = [
  {
    periodo: 'actual', solicitados: 10, finalizados: 6, cancelados: 2, total_gastado: 600000, con_gasto: 5,
    fuente_pagado: 3, fuente_real: 2, sin_dato: 1, iniciados: 7, a_tiempo: 5, tarde: 1, muy_tarde: 0,
    sin_dato_puntualidad: 1, duracion_suma_min: 600, duracion_medidos: 4, km_estimados: 123.456, km_reales: 100.04,
    viajes_con_km_real: 5, manejo_estimado: 10.123, peon_estimado: 3, manejo_real: 9.5, peon_real: 2.75,
    gasto_estimado: 700000, gasto_real: 590000.4, gasto_pagado: 400000, viajes_con_pagado: 3, feedback_pendiente: 1,
  },
  { periodo: 'anterior', solicitados: 4, finalizados: 2, cancelados: 0, total_gastado: 200000, con_gasto: 2 },
];
const porDia = [
  { dia: '2026-11-02', estado: 'FINALIZADO', n: 2, gasto: 200000 },
  { dia: '2026-11-02', estado: 'CANCELADO', n: 1, gasto: 0 },
  { dia: '2026-11-30', estado: 'FINALIZADO', n: 1, gasto: 100000 },
];
const agrupaciones = [
  { g_zona: 0, g_tipo: 1, g_chofer: 1, zona: 'CABA', solicitados: 5, finalizados: 3, km_real: 40, gasto: 300000 },
  { g_zona: 1, g_tipo: 0, g_chofer: 1, tipo_servicio: null, solicitados: 10, finalizados: 6, km_real: 100, gasto: 600000 },
  { g_zona: 1, g_tipo: 1, g_chofer: 0, id_conductor: 4, nombre: 'Juan', apellido: 'Perez', solicitados: 10, finalizados: 6, km_real: 100, gasto: 600000 },
];
const fletesSinDetalle = [
  { cual: 'caro', monto: 200000, fecha_programada: new Date('2026-11-02T13:00:00Z'), zona: 'CABA' },
  { cual: 'barato', monto: 50000, fecha_programada: new Date('2026-11-30T13:00:00Z'), zona: 'MIXTO' },
];

function claves(obj, acc = new Set()) {
  if (Array.isArray(obj)) obj.forEach((x) => claves(x, acc));
  else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      acc.add(k);
      claves(v, acc);
    }
  }
  return acc;
}

describe('armarAnalytics', () => {
  const r = armarAnalytics({ id_organizacion: 7, rango, resumen, porDia, agrupaciones, fletes: fletesSinDetalle });

  it('principales, tasa y promedio', () => {
    expect(r.total_gastado).toBe(600000);
    expect(r.costo_promedio).toBe(120000);
    expect(r.tasa_cancelacion).toBe(0.2);
    expect(r.fuentes_gasto).toEqual({ precio_pagado: 3, precio_real: 2, sin_dato: 1 });
    expect(r.duracion_promedio_min).toBe(150);
    expect(r.distancia_km).toEqual({ estimada: 123.5, real: 100, viajes_con_real: 5 });
    expect(r.gasto.real).toBe(590000);
  });

  it('evolucion: TODOS los buckets del rango, con 0', () => {
    expect(r.evolucion).toHaveLength(5);
    expect(r.evolucion[0]).toMatchObject({ desde: '2026-11-01', hasta: '2026-11-07', solicitados: 3, finalizados: 2, gasto: 200000 });
    expect(r.evolucion[1]).toMatchObject({ solicitados: 0, finalizados: 0, gasto: 0 });
    expect(r.evolucion[4]).toMatchObject({ desde: '2026-11-29', hasta: '2026-11-30', finalizados: 1 });
    expect(r.por_estado.FINALIZADO).toBe(3);
    expect(r.por_estado.ASIGNADO).toBe(0);
  });

  it('gasto_por_zona siempre con las 3 zonas', () => {
    expect(r.gasto_por_zona).toEqual({
      CABA: { gasto: 300000, finalizados: 3 },
      PROVINCIA: { gasto: 0, finalizados: 0 },
      MIXTO: { gasto: 0, finalizados: 0 },
    });
  });

  it('periodo anterior con sus principales; puntualidad sin iniciados = todo 0', () => {
    expect(r.periodo_anterior).toMatchObject({ desde: '2026-10-02', hasta: '2026-10-31', solicitados: 4, total_gastado: 200000, costo_promedio: 100000 });
    expect(r.periodo_anterior.puntualidad).toEqual({ iniciados: 0, A_TIEMPO: 0, TARDE: 0, MUY_TARDE: 0, SIN_DATO: 0 });
  });

  it('SIN VER_VIAJES: id_viaje, origen y destino NO aparecen en ningun nivel', () => {
    const k = claves(r);
    expect(k.has('id_viaje')).toBe(false);
    expect(k.has('origen')).toBe(false);
    expect(k.has('destino')).toBe(false);
    expect(r.flete_mas_caro).toEqual({ monto: 200000, fecha: '2026-11-02T13:00:00.000Z', zona: 'CABA' });
  });

  it('CON VER_VIAJES: vienen en los dos fletes', () => {
    const fletes = fletesSinDetalle.map((x, i) => ({ ...x, id_viaje: 100 + i, origen: 'A', destino: 'B' }));
    const conDetalle = armarAnalytics({ id_organizacion: 7, rango, resumen, porDia, agrupaciones, fletes });
    expect(conDetalle.flete_mas_caro).toMatchObject({ id_viaje: 100, origen: 'A', destino: 'B' });
    expect(conDetalle.flete_mas_barato).toMatchObject({ id_viaje: 101 });
  });

  it('sin finalizados: fletes null, costo_promedio null, tasa null sin solicitados', () => {
    const vacio = armarAnalytics({ id_organizacion: 7, rango, resumen: [], porDia: [], agrupaciones: [], fletes: [] });
    expect(vacio.flete_mas_caro).toBeNull();
    expect(vacio.costo_promedio).toBeNull();
    expect(vacio.tasa_cancelacion).toBeNull();
    expect(vacio.duracion_promedio_min).toBeNull();
  });
});

describe('SQL de los fletes', () => {
  const texto = (sql) => sql.strings.join('?');
  const args = { id_organizacion: 7, ini: new Date(), fin: new Date() };
  it('sin detalle: no consulta id_viaje de salida ni las direcciones', () => {
    const t = texto(SQL_ANALYTICS.sqlFletes({ ...args, conDetalle: false }));
    expect(t).not.toMatch(/direccion/);
    expect(t).not.toMatch(/AS origen|AS destino|b\.id_viaje,/);
  });
  it('con detalle: si', () => {
    const t = texto(SQL_ANALYTICS.sqlFletes({ ...args, conDetalle: true }));
    expect(t).toMatch(/AS origen/);
    expect(t).toMatch(/AS destino/);
  });
  it('toda query filtra por id_organizacion y por rango sargable de fecha_programada', () => {
    const t = texto(SQL_ANALYTICS.sqlBase(7, new Date(), new Date()));
    expect(t).toMatch(/v\.id_organizacion = \?/);
    // El parametro se convierte a TIMESTAMP en UTC (el tipo de la columna): asi el
    // rango es Index Cond de viajes(id_organizacion, fecha_programada).
    expect(t).toMatch(/v\.fecha_programada >= \(\?::timestamptz AT TIME ZONE 'UTC'\)/);
    expect(t).toMatch(/v\.fecha_programada < \(\?::timestamptz AT TIME ZONE 'UTC'\)/);
  });
});
