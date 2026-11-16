// Acceso de un usuario a una PyME: dueño, permisos, dueño huerfano e historial.
//
// TODO lo que autoriza algo de una PyME pasa por obtenerAcceso: los middlewares
// (organizacion.middleware.js), /api/auth/me, las salas de socket
// (sincronizarSalasMiembro y la conexion). Se lee de la BASE en cada pedido
// (una query), nunca de claims del token.

import prisma from '../config/prisma.js';
import { ErrorNegocio } from './error-negocio.js';
import { OPCIONES_TX } from './tx-opciones.js';
import {
  normalizarPermisos,
  permisosEfectivos,
  elegirDuenoHuerfano,
  duenoValido,
  snapshotAcceso,
  MENSAJE_YA_NO_DUENO,
} from './permisos.js';

// ─── Locks ───────────────────────────────────────────────────────────────────

// Lock de la fila de la ORGANIZACION. Serializa todo lo que toca el dueño, los
// permisos o las membresias de una PyME (editar, permisos, sacar, irse,
// transferir, invitaciones de miembro, admin y el dueño perezoso). Nunca se toma
// junto con el lock del usuario (crear PyME / canjear): no hay deadlock posible.
export async function bloquearOrganizacion(tx, id_organizacion) {
  const n = await tx.$executeRaw`SELECT 1 FROM organizaciones WHERE id_organizacion = ${id_organizacion} FOR UPDATE`;
  if (n === 0) throw new ErrorNegocio(404, 'PyME no encontrada');
}

// ─── Lectura ─────────────────────────────────────────────────────────────────

// UNA query: la membresia activa del usuario + el dueño de la PyME + si la
// membresia del dueño esta activa. permisos con COALESCE: la columna acepta NULL
// en la base y NULL vale lo mismo que [] (sin permisos). normalizarPermisos lo
// vuelve a cubrir del lado de JS.
export async function leerAccesoCrudo(db, id_organizacion, id_usuario) {
  const filas = await db.$queryRaw`
    SELECT m.id_miembro,
           COALESCE(m.permisos, ARRAY[]::text[]) AS permisos,
           o.id_dueno,
           EXISTS (
             SELECT 1 FROM miembros_organizacion d
             WHERE d.id_organizacion = o.id_organizacion
               AND d.id_usuario = o.id_dueno
               AND d.activo = true
           ) AS dueno_activo
    FROM miembros_organizacion m
    JOIN organizaciones o ON o.id_organizacion = m.id_organizacion
    WHERE m.id_organizacion = ${id_organizacion}
      AND m.id_usuario = ${id_usuario}
      AND m.activo = true
    ORDER BY m.id_miembro DESC
    LIMIT 1`;
  return filas[0] ?? null;
}

// Pura: fila cruda -> acceso.
export function accesoDesdeFila(fila, id_organizacion, id_usuario) {
  const es_dueno = fila.id_dueno === id_usuario;
  const guardados = normalizarPermisos(fila.permisos);
  return {
    id_organizacion,
    id_usuario,
    id_miembro: fila.id_miembro,
    id_dueno: fila.id_dueno,
    es_dueno,
    permisos_guardados: guardados,
    permisos: permisosEfectivos({ es_dueno, permisos: guardados }),
  };
}

// null si el usuario no es miembro activo (exista o no la PyME). Si el dueño es
// huerfano lo resuelve ANTES de contestar (resolverDuenoHuerfano) y re-lee.
export async function obtenerAcceso(id_organizacion, id_usuario) {
  let fila = await leerAccesoCrudo(prisma, id_organizacion, id_usuario);
  if (!fila) return null;
  if (!duenoValido(fila)) {
    await resolverDuenoHuerfano(id_organizacion);
    fila = await leerAccesoCrudo(prisma, id_organizacion, id_usuario);
    if (!fila) return null;
  }
  return accesoDesdeFila(fila, id_organizacion, id_usuario);
}

// ─── Dueño huerfano ──────────────────────────────────────────────────────────
//
// id_dueno null o con la membresia inactiva: lo dejaba el codigo VIEJO de
// production (crea PyMEs sin id_dueno; deja irse / eliminar a un RESPONSABLE si
// hay otro) mientras la base era compartida (hasta el 15-11-2026), y lo pueden
// traer las filas anteriores al backfill (copiadas a las dos bases) o el codigo
// viejo que sigue atendiendo durante un deploy. Se resuelve PEREZOSO la primera vez
// que se necesita, con la PyME bloqueada: el RESPONSABLE activo mas antiguo; si
// no hay, el miembro activo mas antiguo. Dos pedidos a la vez: el segundo espera
// el lock, re-lee, ve un dueño valido y no hace nada (una sola fila de historial).
// Devuelve el id_usuario del nuevo dueño, o null si no hizo falta.
export async function resolverDuenoHuerfano(id_organizacion) {
  const nuevo = await prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, id_organizacion);
    const [org] = await tx.$queryRaw`
      SELECT o.id_dueno,
             EXISTS (
               SELECT 1 FROM miembros_organizacion d
               WHERE d.id_organizacion = o.id_organizacion AND d.id_usuario = o.id_dueno AND d.activo = true
             ) AS dueno_activo
      FROM organizaciones o WHERE o.id_organizacion = ${id_organizacion}`;
    if (duenoValido(org)) return null;

    const activos = await tx.miembroOrganizacion.findMany({
      where: { id_organizacion, activo: true },
      select: { id_miembro: true, id_usuario: true, rol: true, fecha_alta: true, permisos: true },
    });
    const elegido = elegirDuenoHuerfano(activos);
    if (!elegido) return null;

    const r = await tx.organizacion.updateMany({
      where: { id_organizacion, id_dueno: org.id_dueno },
      data: { id_dueno: elegido.id_usuario },
    });
    if (r.count === 0) return null;
    await coherenciaRoles(tx, id_organizacion, elegido.id_usuario);
    await registrarHistorialPermiso(tx, {
      id_organizacion,
      accion: 'DUENO_PEREZOSO',
      id_usuario_afectado: elegido.id_usuario,
      id_actor: null,
      antes: snapshotAcceso({ es_dueno: false, permisos: elegido.permisos }),
      despues: snapshotAcceso({ es_dueno: true }),
    });
    return elegido.id_usuario;
  }, OPCIONES_TX);

  if (nuevo !== null) {
    console.log(`[permisos] PyME ${id_organizacion}: dueño huerfano resuelto -> usuario ${nuevo}`);
    // Import dinamico: salas.js importa este modulo (obtenerAcceso).
    const [{ sincronizarSalasMiembro }, { io }] = await Promise.all([
      import('../sockets/salas.js'),
      import('../sockets/index.js'),
    ]);
    await sincronizarSalasMiembro(io, nuevo, id_organizacion);
  }
  return nuevo;
}

// Columna rol coherente para el codigo viejo: el dueño RESPONSABLE, el resto de
// los activos MIEMBRO. Dentro de la tx, con la PyME bloqueada.
export async function coherenciaRoles(tx, id_organizacion, id_dueno) {
  await tx.miembroOrganizacion.updateMany({
    where: { id_organizacion, activo: true, rol: 'RESPONSABLE', id_usuario: { not: id_dueno } },
    data: { rol: 'MIEMBRO' },
  });
  await tx.miembroOrganizacion.updateMany({
    where: { id_organizacion, activo: true, id_usuario: id_dueno, rol: { not: 'RESPONSABLE' } },
    data: { rol: 'RESPONSABLE' },
  });
}

// ─── Re-chequeo del dueño DENTRO de la tx ────────────────────────────────────

// Va despues de bloquearOrganizacion. El middleware ya dijo que el actor era el
// dueño; si adentro ya no lo es, otro pedido le gano (transferencia o
// reasignacion del admin): carrera perdida -> 409.
export async function exigirDuenoEnTx(tx, id_organizacion, id_usuario) {
  const [fila] = await tx.$queryRaw`
    SELECT o.id_dueno,
           EXISTS (
             SELECT 1 FROM miembros_organizacion m
             WHERE m.id_organizacion = o.id_organizacion AND m.id_usuario = ${id_usuario} AND m.activo = true
           ) AS activo
    FROM organizaciones o WHERE o.id_organizacion = ${id_organizacion}`;
  if (!fila || fila.id_dueno !== id_usuario || fila.activo !== true) {
    throw new ErrorNegocio(409, MENSAJE_YA_NO_DUENO);
  }
}

// ─── Historial ───────────────────────────────────────────────────────────────

// En la MISMA tx que el cambio: si el insert falla, el cambio se deshace (es
// auditoria de permisos, a diferencia del historial de estados de un viaje).
export async function registrarHistorialPermiso(
  tx,
  { id_organizacion, accion, id_usuario_afectado = null, id_actor = null, id_invitacion = null, antes = null, despues = null }
) {
  await tx.historialPermisoOrganizacion.create({
    data: {
      id_organizacion,
      accion,
      id_usuario_afectado,
      id_actor,
      id_invitacion,
      ...(antes ? { antes } : {}),
      ...(despues ? { despues } : {}),
    },
  });
}

export async function listarHistorialPermisos(id_organizacion, { page, limit }) {
  const where = { id_organizacion };
  const [total, filas] = await Promise.all([
    prisma.historialPermisoOrganizacion.count({ where }),
    prisma.historialPermisoOrganizacion.findMany({
      where,
      orderBy: [{ fecha: 'desc' }, { id_historial: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  const ids = [...new Set(filas.flatMap((f) => [f.id_usuario_afectado, f.id_actor]).filter((x) => x != null))];
  const usuarios = ids.length
    ? await prisma.usuario.findMany({
        where: { id_usuario: { in: ids } },
        select: { id_usuario: true, nombre: true, apellido: true },
      })
    : [];
  const porId = new Map(usuarios.map((u) => [u.id_usuario, u]));
  const persona = (id) => (id == null ? null : (porId.get(id) ?? { id_usuario: id }));
  return {
    page,
    limit,
    total,
    items: filas.map((f) => ({
      id_historial: f.id_historial,
      accion: f.accion,
      fecha: f.fecha,
      afectado: persona(f.id_usuario_afectado),
      actor: persona(f.id_actor),
      id_invitacion: f.id_invitacion,
      antes: f.antes,
      despues: f.despues,
    })),
  };
}
