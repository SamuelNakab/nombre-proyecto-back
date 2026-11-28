// Historial de alertas de la PyME (alertas_organizacion) y quien vio cada una
// (alertas_vistas, POR USUARIO). Las escribe notificaciones.service; las leen
// GET /api/organizaciones/:id/alertas (VER_VIAJES) y el analytics.

import { Prisma } from '@prisma/client';
import prisma from '../config/prisma.js';
import { TIPOS_ALERTA } from './notificaciones-reglas.js';
import { salaViajesOrganizacion } from '../sockets/salas.js';
import { fechaUtc } from './sql-fechas.js';

export function serializarAlerta(fila, vista) {
  return {
    id_alerta: fila.id_alerta,
    id_organizacion: fila.id_organizacion,
    id_viaje: fila.id_viaje ?? null,
    id_parada: fila.id_parada ?? null,
    tipo: fila.tipo,
    mensaje: fila.mensaje,
    datos: fila.datos ?? null,
    fecha: fila.fecha,
    vista: Boolean(vista),
  };
}

// Guarda la alerta y la emite en vivo (alerta:nueva) a la sala de viajes de la
// PyME: los mismos que pueden listarla (dueño y VER_VIAJES).
export async function guardarAlerta(io, { id_organizacion, id_viaje = null, id_parada = null, tipo, mensaje, datos = null }) {
  if (!TIPOS_ALERTA.includes(tipo)) throw new Error(`Tipo de alerta desconocido: ${tipo}`);
  const fila = await prisma.alertaOrganizacion.create({
    data: { id_organizacion, id_viaje, id_parada, tipo, mensaje, ...(datos ? { datos } : {}) },
  });
  const alerta = serializarAlerta(fila, false);
  io?.to(salaViajesOrganizacion(id_organizacion)).emit('alerta:nueva', alerta);
  return alerta;
}

const noVistaPor = (id_usuario) => ({ vistas: { none: { id_usuario } } });

export async function listarAlertas(id_organizacion, id_usuario, { page = 1, limit = 30, solo_no_vistas = false, id_viaje, tipo } = {}) {
  const where = {
    id_organizacion,
    ...(id_viaje != null ? { id_viaje } : {}),
    ...(tipo ? { tipo } : {}),
    ...(solo_no_vistas ? noVistaPor(id_usuario) : {}),
  };
  const [filas, total, no_vistas] = await Promise.all([
    prisma.alertaOrganizacion.findMany({
      where,
      orderBy: [{ fecha: 'desc' }, { id_alerta: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
      include: { vistas: { where: { id_usuario }, select: { id_usuario: true } } },
    }),
    prisma.alertaOrganizacion.count({ where }),
    prisma.alertaOrganizacion.count({ where: { id_organizacion, ...noVistaPor(id_usuario) } }),
  ]);
  return {
    alertas: filas.map((f) => serializarAlerta(f, f.vistas.length > 0)),
    total,
    no_vistas,
    page,
    limit,
  };
}

// Marca como vistas para ESTE usuario: una lista de ids (los de otra PyME se
// ignoran en silencio: no se filtran ids) o todas las de la PyME. Idempotente.
export async function marcarVistas(id_organizacion, id_usuario, { ids = [], todas = false }) {
  let marcadas;
  if (todas) {
    marcadas = await prisma.$executeRaw`
      INSERT INTO alertas_vistas (id_alerta, id_usuario)
      SELECT id_alerta, ${id_usuario} FROM alertas_organizacion WHERE id_organizacion = ${id_organizacion}
      ON CONFLICT DO NOTHING`;
  } else {
    const propias = await prisma.alertaOrganizacion.findMany({
      where: { id_organizacion, id_alerta: { in: ids } },
      select: { id_alerta: true },
    });
    const r = await prisma.alertaVista.createMany({
      data: propias.map(({ id_alerta }) => ({ id_alerta, id_usuario })),
      skipDuplicates: true,
    });
    marcadas = r.count;
  }
  const no_vistas = await prisma.alertaOrganizacion.count({ where: { id_organizacion, ...noVistaPor(id_usuario) } });
  return { marcadas, no_vistas };
}

// Para el analytics (tarjeta "Servicio" de web): las alertas del rango [desde,
// hasta) sobre la FECHA DE LA ALERTA. Mismo criterio de fechas en SQL crudo que
// el resto del analytics (fechaUtc del parametro, nunca de la columna).
export async function resumenAlertas(id_organizacion, desde, hasta) {
  const rango = Prisma.sql`id_organizacion = ${id_organizacion}
    ${desde ? Prisma.sql`AND fecha >= ${fechaUtc(desde)}` : Prisma.empty}
    AND fecha < ${fechaUtc(hasta)}`;
  const [porTipo, ultima] = await Promise.all([
    prisma.$queryRaw`
      SELECT tipo, COUNT(*)::int AS cantidad, COUNT(DISTINCT id_viaje)::int AS viajes
      FROM alertas_organizacion WHERE ${rango}
      GROUP BY GROUPING SETS ((tipo), ())`,
    prisma.$queryRaw`
      SELECT id_alerta, id_viaje, tipo, fecha FROM alertas_organizacion
      WHERE ${rango} AND id_viaje IS NOT NULL
      ORDER BY fecha DESC, id_alerta DESC LIMIT 1`,
  ]);
  const totalFila = porTipo.find((f) => f.tipo === null);
  const por_tipo = {};
  for (const f of porTipo) if (f.tipo !== null) por_tipo[f.tipo] = f.cantidad;
  return {
    total: totalFila?.cantidad ?? 0,
    viajes_con_alertas: totalFila?.viajes ?? 0,
    por_tipo,
    ultimo_viaje_alertado: ultima[0]
      ? { id_viaje: ultima[0].id_viaje, tipo: ultima[0].tipo, fecha: ultima[0].fecha }
      : null,
  };
}
