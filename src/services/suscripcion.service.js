// Suscripcion de la PyME (piloto, 07-12-2026): vencimiento perezoso, cambios del
// admin e historial. Las reglas puras estan en suscripcion-reglas.js.
import prisma from '../config/prisma.js';
import { ErrorNegocio } from './error-negocio.js';
import { OPCIONES_TX } from './tx-opciones.js';
import { bloquearOrganizacion } from './acceso-organizacion.service.js';
import {
  ACCIONES_SUSCRIPCION,
  configSuscripcion,
  detalleSuspension,
  estadoSuscripcion,
  planCambioAdmin,
  resumenSuscripcion,
  vencimientoDe,
} from './suscripcion-reglas.js';

export const SELECT_SUSCRIPCION = Object.freeze({
  id_organizacion: true,
  estado: true,
  prueba_hasta: true,
  activa_hasta: true,
  motivo_suspension: true,
  suspendida_en: true,
});

export function registrarHistorialSuscripcion(db, fila) {
  if (!ACCIONES_SUSCRIPCION.includes(fila.accion)) throw new Error(`accion de suscripcion desconocida: ${fila.accion}`);
  return db.historialSuscripcion.create({
    data: {
      id_organizacion: fila.id_organizacion,
      accion: fila.accion,
      estado_antes: fila.estado_antes ?? null,
      estado_despues: fila.estado_despues,
      hasta_antes: fila.hasta_antes ?? null,
      hasta_despues: fila.hasta_despues ?? null,
      id_actor: fila.id_actor ?? null,
      nota: fila.nota ?? null,
    },
  });
}

// Si la PyME paso la gracia, la deja SUSPENDIDA (motivo VENCIMIENTO) y devuelve
// la fila nueva; si no, la misma. updateMany condicionado al estado y las fechas
// LEIDAS: dos pedidos a la vez suspenden una sola vez (el otro ve count 0 y
// relee), y un cambio del admin en el medio gana (las fechas ya no coinciden).
export async function suspenderSiVencio(org, ahora = new Date(), cfg = configSuscripcion()) {
  if (!estadoSuscripcion(org, ahora, cfg).vencida) return org;
  const suspendida = await prisma.$transaction(async (tx) => {
    const r = await tx.organizacion.updateMany({
      where: {
        id_organizacion: org.id_organizacion,
        estado: org.estado,
        prueba_hasta: org.prueba_hasta ?? null,
        activa_hasta: org.activa_hasta ?? null,
      },
      data: { estado: 'SUSPENDIDA', motivo_suspension: 'VENCIMIENTO', suspendida_en: ahora },
    });
    if (r.count === 0) return false;
    await registrarHistorialSuscripcion(tx, {
      id_organizacion: org.id_organizacion,
      accion: 'VENCIDA',
      estado_antes: org.estado,
      estado_despues: 'SUSPENDIDA',
      hasta_antes: vencimientoDe(org),
    });
    return true;
  }, OPCIONES_TX);
  if (suspendida) console.log(`[suscripcion] PyME ${org.id_organizacion} suspendida por vencimiento`);
  return prisma.organizacion.findUnique({ where: { id_organizacion: org.id_organizacion }, select: SELECT_SUSCRIPCION });
}

// La PyME puesta al dia (suspension perezosa) + su resumen para la API.
export async function suscripcionAlDia(id_organizacion) {
  const org = await prisma.organizacion.findUnique({ where: { id_organizacion }, select: SELECT_SUSCRIPCION });
  if (!org) return null;
  const alDia = await suspenderSiVencio(org);
  return { org: alDia, suscripcion: resumenSuscripcion(alDia) };
}

// 403 si la PyME no puede generar trabajo nuevo (crear, editar y reasignar
// viajes; crear series; crear y editar lugares). Antes solo miraba SUSPENDIDA;
// ahora tambien suspende en el acto a una PyME que paso la gracia. El cuerpo
// suma { codigo: 'PYME_SUSPENDIDA', motivo, suscripcion } (aditivo): el mensaje
// arranca igual que siempre y agrega el porque.
export async function exigirSuscripcionOperativa(id_organizacion, mensaje) {
  const r = await suscripcionAlDia(id_organizacion);
  if (!r) throw new ErrorNegocio(404, 'PyME no encontrada');
  if (r.org.estado !== 'SUSPENDIDA') return r;
  const motivo = r.suscripcion.motivo_suspension;
  throw new ErrorNegocio(403, `${mensaje} (${detalleSuspension(motivo, r.suscripcion.vence_en ?? vencimientoDeHistorial(r.org))})`, {
    codigo: 'PYME_SUSPENDIDA',
    motivo,
    suscripcion: r.suscripcion,
  });
}

// La fecha que vencio, para el mensaje de una PyME ya suspendida por vencimiento
// (vence_en es null en SUSPENDIDA): la ultima fecha que tuvo.
function vencimientoDeHistorial(org) {
  return org.motivo_suspension === 'VENCIMIENTO' ? (org.activa_hasta ?? org.prueba_hasta ?? null) : null;
}

// ─── Admin ───────────────────────────────────────────────────────────────────

// PUT /api/admin/organizaciones/:id/suscripcion. Con la PyME bloqueada:
// re-lee, arma el cambio (planCambioAdmin) y lo escribe con su fila de historial.
// Reactivar una PyME sin miembros activos (su dueño unico borro la cuenta) -> 409.
export async function cambiarSuscripcionAdmin({ id_organizacion, id_admin, estado, hasta = null, nota = null, ahora = new Date() }) {
  return prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, id_organizacion);
    const actual = await tx.organizacion.findUnique({ where: { id_organizacion }, select: SELECT_SUSCRIPCION });
    let plan;
    try {
      plan = planCambioAdmin({ actual, estado, hasta, ahora });
    } catch (e) {
      throw new ErrorNegocio(400, e.message);
    }
    if (estado !== 'SUSPENDIDA') {
      const miembros = await tx.miembroOrganizacion.count({ where: { id_organizacion, activo: true } });
      if (miembros === 0) {
        throw new ErrorNegocio(409, 'La PyME no tiene miembros activos (el dueño borro su cuenta): no se puede reactivar');
      }
    }
    const nueva = await tx.organizacion.update({ where: { id_organizacion }, data: plan.data, select: SELECT_SUSCRIPCION });
    await registrarHistorialSuscripcion(tx, {
      id_organizacion,
      accion: plan.accion,
      estado_antes: actual.estado,
      estado_despues: nueva.estado,
      hasta_antes: plan.hasta_antes,
      hasta_despues: plan.hasta_despues,
      id_actor: id_admin,
      nota,
    });
    return { id_organizacion, suscripcion: resumenSuscripcion(nueva, ahora) };
  }, OPCIONES_TX);
}

export async function historialSuscripcion(id_organizacion, limit = 50) {
  return prisma.historialSuscripcion.findMany({
    where: { id_organizacion },
    orderBy: [{ fecha: 'desc' }, { id_historial: 'desc' }],
    take: limit,
  });
}

// GET /api/admin/organizaciones: para encontrar la PyME y ver su suscripcion.
// Filtros: estado, q (nombre o CUIT, sin distinguir mayusculas). Solo lectura:
// no suspende (el admin no hace perezosos sobre datos ajenos).
export async function listarOrganizacionesAdmin({ estado, q, page = 1, limit = 50 }) {
  const where = {};
  if (estado) where.estado = estado;
  if (q) {
    const soloDigitos = q.replace(/\D/g, '');
    where.OR = [{ nombre: { contains: q, mode: 'insensitive' } }];
    if (soloDigitos.length >= 3) where.OR.push({ cuit: { contains: soloDigitos } });
  }
  const [total, orgs] = await Promise.all([
    prisma.organizacion.count({ where }),
    prisma.organizacion.findMany({
      where,
      orderBy: { creado_en: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        ...SELECT_SUSCRIPCION,
        nombre: true,
        cuit: true,
        id_dueno: true,
        creado_en: true,
        _count: { select: { miembros: { where: { activo: true } }, choferes: { where: { activo: true } }, viajes: true } },
      },
    }),
  ]);
  const ahora = new Date();
  return {
    organizaciones: orgs.map(({ _count, ...o }) => ({
      id_organizacion: o.id_organizacion,
      nombre: o.nombre,
      cuit: o.cuit,
      id_dueno: o.id_dueno,
      creado_en: o.creado_en,
      miembros: _count.miembros,
      choferes: _count.choferes,
      viajes: _count.viajes,
      suscripcion: resumenSuscripcion(o, ahora),
    })),
    total,
    page,
    limit,
  };
}
