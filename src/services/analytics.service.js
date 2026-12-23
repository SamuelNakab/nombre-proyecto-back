// Analytics de la PyME — GET /api/organizaciones/:id/analytics.
//
// SOLO agregados calculados con SQL en el servidor, SIEMPRE scopeados por
// id_organizacion. Nunca la lista de viajes ni el detalle de uno: la unica
// excepcion es flete_mas_caro / flete_mas_barato, que suman id_viaje / origen /
// destino SOLO si el que pide puede ver viajes (dueño o VER_VIAJES); sin eso esas
// columnas ni se consultan y las claves no vienen.
//
// Criterio unico: el dia LOCAL de fecha_programada. Los limites del rango van en
// UTC ([ini, fin)) para que la query use viajes(id_organizacion, fecha_programada).
// 4 queries en paralelo: resumen (periodo actual + anterior en una), por dia y
// estado (evolucion y por_estado), agrupaciones (zona / servicio / chofer con
// GROUPING SETS) y fletes extremos.
//
// Gasto de un FINALIZADO = monto del precio pagado (feedback) si existe; si no,
// precio_real redondeado al peso. Sin ninguno: "sin dato" (fuera del total y del
// promedio).

import { Prisma } from '@prisma/client';
import prisma from '../config/prisma.js';
import { ErrorNegocio } from './error-negocio.js';
import { ponerAlDia } from './cierre-automatico.service.js';
import { umbrales } from './puntualidad.service.js';
import { configPrecio } from '../config/precio.js';
import { ZONA_HORARIA } from './serie-fechas.js';
import { resolverRango, indiceBucket, formatearFecha } from './analytics-rango.js';
import { fechaUtc } from './sql-fechas.js';
import { resumenAlertas } from './alertas.service.js';

const ESTADOS_INTERNOS = [
  'ASIGNADO',
  'CONFIRMADO',
  'CARGANDO',
  'EN_RUTA',
  'DESCARGANDO',
  'FINALIZADO',
  'CANCELADO',
  'RECHAZADO',
  'VENCIDO',
];
const ZONAS = ['CABA', 'PROVINCIA', 'MIXTO'];
const DIA_MS = 86_400_000;

// ─── SQL ─────────────────────────────────────────────────────────────────────

// Las columnas son TIMESTAMP (sin zona, en UTC) y Prisma manda un Date como
// TIMESTAMPTZ: comparados tal cual, la columna se interpreta con el TimeZone de la
// sesion. fechaUtc (sql-fechas.js) convierte el PARAMETRO a TIMESTAMP en UTC; el
// rango es Index Cond sobre viajes(id_organizacion, fecha_programada).

// Los viajes de la PyME en [ini, fin) con su gasto ya resuelto. Comun a las 4.
function sqlBase(id_organizacion, ini, fin) {
  return Prisma.sql`
    SELECT v.id_viaje,
           v.estado::text            AS estado,
           v.zona::text              AS zona,
           v.tipo_servicio::text     AS tipo_servicio,
           v.id_conductor,
           v.fecha_programada,
           ((v.fecha_programada AT TIME ZONE 'UTC') AT TIME ZONE ${ZONA_HORARIA})::date AS dia,
           v.fecha_inicio,
           v.fecha_llegada_origen,
           v.fecha_corte_precio,
           v.precio_estimado,
           v.precio_real,
           v.distancia_estimada_km,
           v.distancia_real_km,
           v.manejo_estimado_horas,
           v.peon_estimado_horas,
           v.manejo_real_horas,
           v.peon_real_horas,
           pp.monto AS pagado,
           CASE WHEN v.estado = 'FINALIZADO'
                THEN COALESCE(pp.monto::float8, ROUND(v.precio_real::numeric)::float8)
           END AS gasto
    FROM viajes v
    LEFT JOIN precios_pagados_viaje pp ON pp.id_viaje = v.id_viaje
    WHERE v.id_organizacion = ${id_organizacion}
      AND v.fecha_programada >= ${fechaUtc(ini)}
      AND v.fecha_programada < ${fechaUtc(fin)}`;
}

const VIVOS = Prisma.sql`b.estado NOT IN ('RECHAZADO', 'VENCIDO', 'CANCELADO')`;

// Resumen del periodo actual y del anterior (si hay) en UNA query.
function sqlResumen({ id_organizacion, ini, fin, iniConsulta, tarde, muyTarde, limiteFeedback }) {
  const retraso = Prisma.sql`EXTRACT(EPOCH FROM (b.fecha_llegada_origen - b.fecha_programada)) / 60`;
  return Prisma.sql`
    WITH base AS (${sqlBase(id_organizacion, iniConsulta, fin)})
    SELECT CASE WHEN b.fecha_programada >= ${fechaUtc(ini)} THEN 'actual' ELSE 'anterior' END AS periodo,
      count(*)::int                                                         AS solicitados,
      count(*) FILTER (WHERE b.estado = 'FINALIZADO')::int                  AS finalizados,
      count(*) FILTER (WHERE b.estado = 'CANCELADO')::int                   AS cancelados,
      COALESCE(sum(b.gasto), 0)::float8                                     AS total_gastado,
      count(b.gasto)::int                                                   AS con_gasto,
      count(*) FILTER (WHERE b.estado = 'FINALIZADO' AND b.pagado IS NOT NULL)::int AS fuente_pagado,
      count(*) FILTER (WHERE b.estado = 'FINALIZADO' AND b.pagado IS NULL AND b.precio_real IS NOT NULL)::int AS fuente_real,
      count(*) FILTER (WHERE b.estado = 'FINALIZADO' AND b.gasto IS NULL)::int AS sin_dato,
      count(*) FILTER (WHERE b.fecha_inicio IS NOT NULL)::int               AS iniciados,
      count(*) FILTER (WHERE b.fecha_inicio IS NOT NULL AND b.fecha_llegada_origen IS NOT NULL AND ${retraso} <= ${tarde})::int AS a_tiempo,
      count(*) FILTER (WHERE b.fecha_inicio IS NOT NULL AND b.fecha_llegada_origen IS NOT NULL AND ${retraso} > ${tarde} AND ${retraso} <= ${muyTarde})::int AS tarde,
      count(*) FILTER (WHERE b.fecha_inicio IS NOT NULL AND b.fecha_llegada_origen IS NOT NULL AND ${retraso} > ${muyTarde})::int AS muy_tarde,
      count(*) FILTER (WHERE b.fecha_inicio IS NOT NULL AND b.fecha_llegada_origen IS NULL)::int AS sin_dato_puntualidad,
      COALESCE(sum(EXTRACT(EPOCH FROM (d.salida_ultima - d.llegada_primera)) / 60) FILTER (WHERE d.medido), 0)::float8 AS duracion_suma_min,
      count(*) FILTER (WHERE d.medido)::int                                 AS duracion_medidos,
      COALESCE(sum(b.distancia_estimada_km) FILTER (WHERE ${VIVOS}), 0)::float8 AS km_estimados,
      COALESCE(sum(b.distancia_real_km) FILTER (WHERE b.estado = 'FINALIZADO'), 0)::float8 AS km_reales,
      count(b.distancia_real_km) FILTER (WHERE b.estado = 'FINALIZADO')::int AS viajes_con_km_real,
      COALESCE(sum(b.manejo_estimado_horas) FILTER (WHERE ${VIVOS}), 0)::float8 AS manejo_estimado,
      COALESCE(sum(b.peon_estimado_horas) FILTER (WHERE ${VIVOS}), 0)::float8   AS peon_estimado,
      COALESCE(sum(b.manejo_real_horas) FILTER (WHERE b.estado = 'FINALIZADO'), 0)::float8 AS manejo_real,
      COALESCE(sum(b.peon_real_horas) FILTER (WHERE b.estado = 'FINALIZADO'), 0)::float8   AS peon_real,
      COALESCE(sum(b.precio_estimado) FILTER (WHERE ${VIVOS}), 0)::float8       AS gasto_estimado,
      COALESCE(sum(b.precio_real) FILTER (WHERE b.estado = 'FINALIZADO'), 0)::float8 AS gasto_real,
      COALESCE(sum(b.pagado), 0)::float8                                    AS gasto_pagado,
      count(b.pagado)::int                                                  AS viajes_con_pagado,
      count(*) FILTER (WHERE b.estado = 'FINALIZADO' AND b.pagado IS NULL
                         AND b.fecha_corte_precio IS NOT NULL
                         AND b.fecha_corte_precio >= ${fechaUtc(limiteFeedback)})::int AS feedback_pendiente
    FROM base b
    LEFT JOIN LATERAL (
      SELECT x.llegada_primera, x.salida_ultima,
             (x.llegada_primera IS NOT NULL AND x.salida_ultima IS NOT NULL
              AND x.salida_ultima >= x.llegada_primera AND NOT x.peon_no_medido) AS medido
      FROM (
        SELECT (array_agg(p.llegada_real ORDER BY p.orden ASC))[1]  AS llegada_primera,
               (array_agg(p.salida_real ORDER BY p.orden DESC))[1]  AS salida_ultima,
               COALESCE(bool_or(p.llegada_real IS NOT NULL AND p.peon_real_horas IS NULL), false) AS peon_no_medido
        FROM paradas p
        WHERE p.id_viaje = b.id_viaje AND b.estado = 'FINALIZADO'
      ) x
    ) d ON true
    GROUP BY 1`;
}

// Por dia local y estado: evolucion (se reparte en buckets en JS) y por_estado.
function sqlPorDia({ id_organizacion, ini, fin }) {
  return Prisma.sql`
    WITH base AS (${sqlBase(id_organizacion, ini, fin)})
    SELECT b.dia::text AS dia, b.estado, count(*)::int AS n, COALESCE(sum(b.gasto), 0)::float8 AS gasto
    FROM base b
    GROUP BY b.dia, b.estado`;
}

// Zona / tipo de servicio / chofer en UNA query.
function sqlAgrupaciones({ id_organizacion, ini, fin }) {
  return Prisma.sql`
    WITH base AS (${sqlBase(id_organizacion, ini, fin)})
    SELECT GROUPING(b.zona)::int          AS g_zona,
           GROUPING(b.tipo_servicio)::int AS g_tipo,
           GROUPING(b.id_conductor)::int  AS g_chofer,
           b.zona, b.tipo_servicio, b.id_conductor, u.nombre, u.apellido,
           count(*)::int                                                    AS solicitados,
           count(*) FILTER (WHERE b.estado = 'FINALIZADO')::int             AS finalizados,
           COALESCE(sum(b.distancia_real_km) FILTER (WHERE b.estado = 'FINALIZADO'), 0)::float8 AS km_real,
           COALESCE(sum(b.gasto), 0)::float8                                AS gasto
    FROM base b
    LEFT JOIN conductores c ON c.id_conductor = b.id_conductor
    LEFT JOIN usuarios u ON u.id_usuario = c.id_usuario
    GROUP BY GROUPING SETS ((b.zona), (b.tipo_servicio), (b.id_conductor, u.nombre, u.apellido))`;
}

// El mas caro y el mas barato (misma regla de gasto). Con conDetalle suma
// id_viaje y la direccion de la primera y la ultima parada; sin el, esas
// columnas NO se consultan.
function sqlFletes({ id_organizacion, ini, fin, conDetalle }) {
  const detalle = conDetalle
    ? Prisma.sql`, b.id_viaje,
        (SELECT p.direccion FROM paradas p WHERE p.id_viaje = b.id_viaje ORDER BY p.orden ASC LIMIT 1)  AS origen,
        (SELECT p.direccion FROM paradas p WHERE p.id_viaje = b.id_viaje ORDER BY p.orden DESC LIMIT 1) AS destino`
    : Prisma.empty;
  return Prisma.sql`
    WITH base AS (${sqlBase(id_organizacion, ini, fin)})
    (SELECT 'caro' AS cual, b.gasto AS monto, b.fecha_programada, b.zona ${detalle}
       FROM base b WHERE b.gasto IS NOT NULL
       ORDER BY b.gasto DESC, b.fecha_programada DESC, b.id_viaje DESC LIMIT 1)
    UNION ALL
    (SELECT 'barato' AS cual, b.gasto AS monto, b.fecha_programada, b.zona ${detalle}
       FROM base b WHERE b.gasto IS NOT NULL
       ORDER BY b.gasto ASC, b.fecha_programada DESC, b.id_viaje DESC LIMIT 1)`;
}

// Expuestas para el EXPLAIN del reporte (scripts) y los tests.
export const SQL_ANALYTICS = { sqlBase, sqlResumen, sqlPorDia, sqlAgrupaciones, sqlFletes };

// ─── Armado (PURO) ───────────────────────────────────────────────────────────

const pesos = (x) => Math.round(Number(x) || 0);
const km = (x) => Math.round((Number(x) || 0) * 10) / 10;
const horas = (x) => Math.round((Number(x) || 0) * 100) / 100;
const tasa = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 1000 : null);

const RESUMEN_VACIO = Object.freeze({
  solicitados: 0, finalizados: 0, cancelados: 0, total_gastado: 0, con_gasto: 0,
  fuente_pagado: 0, fuente_real: 0, sin_dato: 0, iniciados: 0, a_tiempo: 0, tarde: 0,
  muy_tarde: 0, sin_dato_puntualidad: 0, duracion_suma_min: 0, duracion_medidos: 0,
  km_estimados: 0, km_reales: 0, viajes_con_km_real: 0, manejo_estimado: 0, peon_estimado: 0,
  manejo_real: 0, peon_real: 0, gasto_estimado: 0, gasto_real: 0, gasto_pagado: 0,
  viajes_con_pagado: 0, feedback_pendiente: 0,
});

// Puntualidad: siempre un objeto. Sin iniciados, iniciados = 0 y todo en 0.
const puntualidad = (r) => ({
  iniciados: r.iniciados,
  A_TIEMPO: r.a_tiempo,
  TARDE: r.tarde,
  MUY_TARDE: r.muy_tarde,
  SIN_DATO: r.sin_dato_puntualidad,
});

function principales(r) {
  const total = pesos(r.total_gastado);
  return {
    total_gastado: total,
    costo_promedio: r.con_gasto > 0 ? Math.round(total / r.con_gasto) : null,
    solicitados: r.solicitados,
    finalizados: r.finalizados,
    cancelados: r.cancelados,
    tasa_cancelacion: tasa(r.cancelados, r.solicitados),
    puntualidad: puntualidad(r),
  };
}

function flete(f) {
  if (!f) return null;
  const out = { monto: pesos(f.monto), fecha: new Date(f.fecha_programada).toISOString(), zona: f.zona };
  if ('id_viaje' in f) {
    out.id_viaje = f.id_viaje;
    out.origen = f.origen ?? null;
    out.destino = f.destino ?? null;
  }
  return out;
}

export function armarAnalytics({ id_organizacion, rango, resumen, porDia, agrupaciones, fletes }) {
  const actual = { ...RESUMEN_VACIO, ...(resumen.find((r) => r.periodo === 'actual') ?? {}) };
  const anterior = { ...RESUMEN_VACIO, ...(resumen.find((r) => r.periodo === 'anterior') ?? {}) };

  const por_estado = Object.fromEntries(ESTADOS_INTERNOS.map((e) => [e, 0]));
  const evolucion = rango.buckets.map((b) => ({
    desde: formatearFecha(b.desde),
    hasta: formatearFecha(b.hasta),
    etiqueta: b.etiqueta,
    solicitados: 0,
    finalizados: 0,
    gasto: 0,
  }));
  for (const fila of porDia) {
    if (fila.estado in por_estado) por_estado[fila.estado] += fila.n;
    const [anio, mes, dia] = fila.dia.split('-').map(Number);
    const i = indiceBucket(rango.buckets, { anio, mes, dia });
    if (i < 0) continue;
    evolucion[i].solicitados += fila.n;
    if (fila.estado === 'FINALIZADO') {
      evolucion[i].finalizados += fila.n;
      evolucion[i].gasto += Number(fila.gasto) || 0;
    }
  }
  for (const e of evolucion) e.gasto = pesos(e.gasto);

  const gasto_por_zona = Object.fromEntries(ZONAS.map((z) => [z, { gasto: 0, finalizados: 0 }]));
  const por_tipo_servicio = [];
  const por_chofer = [];
  for (const g of agrupaciones) {
    const valores = { solicitados: g.solicitados, finalizados: g.finalizados, km_real: km(g.km_real), gasto: pesos(g.gasto) };
    if (g.g_zona === 0) {
      if (g.zona in gasto_por_zona) gasto_por_zona[g.zona] = { gasto: valores.gasto, finalizados: valores.finalizados };
    } else if (g.g_tipo === 0) {
      por_tipo_servicio.push({ tipo_servicio: g.tipo_servicio ?? null, ...valores });
    } else if (g.g_chofer === 0 && g.id_conductor != null) {
      por_chofer.push({ id_conductor: g.id_conductor, nombre: g.nombre, apellido: g.apellido, ...valores });
    }
  }
  por_tipo_servicio.sort((a, b) => b.gasto - a.gasto || b.solicitados - a.solicitados);
  por_chofer.sort((a, b) => b.finalizados - a.finalizados || b.gasto - a.gasto || a.id_conductor - b.id_conductor);

  return {
    id_organizacion,
    rango: {
      desde: formatearFecha(rango.desde),
      hasta: formatearFecha(rango.hasta),
      todo: rango.todo,
      agrupar: rango.agrupar,
      dias: rango.dias,
      zona_horaria: ZONA_HORARIA,
      criterio: 'fecha_programada',
    },
    ...principales(actual),
    por_estado,
    fuentes_gasto: { precio_pagado: actual.fuente_pagado, precio_real: actual.fuente_real, sin_dato: actual.sin_dato },
    duracion_promedio_min:
      actual.duracion_medidos > 0 ? Math.round(actual.duracion_suma_min / actual.duracion_medidos) : null,
    duracion_viajes_medidos: actual.duracion_medidos,
    evolucion,
    gasto_por_zona,
    flete_mas_caro: flete(fletes.find((f) => f.cual === 'caro')),
    flete_mas_barato: flete(fletes.find((f) => f.cual === 'barato')),
    distancia_km: {
      estimada: km(actual.km_estimados),
      real: km(actual.km_reales),
      viajes_con_real: actual.viajes_con_km_real,
    },
    horas: {
      manejo_estimado: horas(actual.manejo_estimado),
      peon_estimado: horas(actual.peon_estimado),
      manejo_real: horas(actual.manejo_real),
      peon_real: horas(actual.peon_real),
    },
    gasto: {
      estimado: pesos(actual.gasto_estimado),
      real: pesos(actual.gasto_real),
      pagado: pesos(actual.gasto_pagado),
      viajes_con_pagado: actual.viajes_con_pagado,
      moneda: 'ARS',
    },
    feedback_pendiente: actual.feedback_pendiente,
    por_tipo_servicio,
    por_chofer,
    periodo_anterior: rango.anterior
      ? {
          desde: formatearFecha(rango.anterior.desde),
          hasta: formatearFecha(rango.anterior.hasta),
          ...principales(anterior),
        }
      : null,
  };
}

// ─── Servicio ────────────────────────────────────────────────────────────────

// query = { desde?, hasta?, agrupar? } ya validado como strings.
// conDetalle = el que pide puede ver viajes (dueño o VER_VIAJES).
export async function obtenerAnalytics({ io = null, id_organizacion, query, conDetalle, ahora = new Date() }) {
  const org = await prisma.organizacion.findUnique({ where: { id_organizacion }, select: { creado_en: true } });
  if (!org) throw new ErrorNegocio(404, 'PyME no encontrada');
  const rango = resolverRango({ ...query, ahora, creadoEn: org.creado_en });
  if (rango.error) throw new ErrorNegocio(400, rango.error);

  // Como las listas: los vencidos / colgados se ponen al dia antes de contar.
  await ponerAlDia(io, { id_organizacion });

  const { tarde, muyTarde } = umbrales();
  const dias = configPrecio().FEEDBACK_PRECIO_EDICION_DIAS;
  const limiteFeedback = new Date(ahora.getTime() - dias * DIA_MS);
  const { ini, fin } = rango;
  const iniConsulta = rango.anterior ? rango.anterior.ini : ini;

  const [resumen, porDia, agrupaciones, fletes, alertas, importados] = await Promise.all([
    prisma.$queryRaw(sqlResumen({ id_organizacion, ini, fin, iniConsulta, tarde, muyTarde, limiteFeedback })),
    prisma.$queryRaw(sqlPorDia({ id_organizacion, ini, fin })),
    prisma.$queryRaw(sqlAgrupaciones({ id_organizacion, ini, fin })),
    prisma.$queryRaw(sqlFletes({ id_organizacion, ini, fin, conDetalle })),
    resumenAlertas(id_organizacion, ini, fin),
    // Registros historicos que vinieron de un Excel (importacion, 19-12-2026):
    // aparte, no se mezclan con los viajes de la app (no tienen estado, GPS ni
    // puntualidad). Por su fecha; ORM (sin SQL crudo de fechas).
    prisma.viajeImportado.aggregate({
      where: { id_organizacion, fecha: { gte: ini, lt: fin } },
      _count: { _all: true },
      _sum: { flete: true, distancia_km: true },
    }),
  ]);

  // Alertas del rango (tarjeta "Servicio" de web), por la fecha de la alerta.
  // ultimo_viaje_alertado trae un id_viaje: solo con VER_VIAJES (como los fletes).
  if (!conDetalle) delete alertas.ultimo_viaje_alertado;
  return {
    ...armarAnalytics({ id_organizacion, rango, resumen, porDia, agrupaciones, fletes }),
    alertas,
    importados: {
      total: importados._count._all,
      flete_total: importados._sum.flete == null ? 0 : Math.round(importados._sum.flete * 100) / 100,
      distancia_km_total: importados._sum.distancia_km == null ? 0 : Math.round(importados._sum.distancia_km * 100) / 100,
    },
  };
}
