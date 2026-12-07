import { randomUUID } from 'node:crypto';
import admin from '../config/firebase.js';
import prisma from '../config/prisma.js';
import { reportarError } from '../config/sentry.js';
import { ErrorNegocio } from './error-negocio.js';
import { OPCIONES_TX } from './tx-opciones.js';
import { ESTADOS_EN_CURSO, ESTADOS_TERMINALES } from './estado-viaje.service.js';
import { bloquearOrganizacion, registrarHistorialPermiso } from './acceso-organizacion.service.js';
import { snapshotAcceso } from './permisos.js';
import { registrarHistorialSuscripcion } from './suscripcion.service.js';
import { desvincularChofer } from './vinculo-chofer.service.js';
import { cancelarViajeOrganizacion } from './viaje-interno.service.js';
import { ponerAlDia } from './cierre-automatico.service.js';
import { olvidarUsuarioSocket } from '../sockets/auth.socket.js';
import { salaUsuario } from '../sockets/salas.js';

// ─── Borrar la cuenta (DELETE /api/auth/cuenta) ─────────────────────────────
//
// Decisiones (Tarea 4, aprobadas por Samuel):
// - INMEDIATO y por ANONIMIZACION: la fila Usuario queda (los viajes, el
//   historial y las membresias la referencian) con nombre "Usuario eliminado" y
//   sin datos personales; la cuenta de Firebase se BORRA. Los viajes siguen en
//   el historial de la PyME.
// - CHOFER: 409 con un viaje en curso; si no, se desvincula de TODAS sus PyMEs
//   (desvincularChofer, origen CHOFER: cancela sus viajes no iniciados y borra
//   sus series con cada una).
// - Miembro que no es dueño: se va de la PyME (SE_FUE + historial IRSE).
// - DUEÑO: 409 si la PyME tiene otros miembros (tiene que transferir). Si es el
//   UNICO miembro: la PyME queda SUSPENDIDA y sin dueño (los datos quedan), se
//   revocan sus codigos pendientes, se desvinculan sus choferes (con lo que se
//   cancelan sus viajes no iniciados) y se cancelan las series activas. 409 si
//   la PyME tiene un viaje EN CURSO (que lo termine o lo cancele antes).
// - ADMIN y GERENTE (marketplace dormido): no se borran desde la app (403).
//
// Orden: chequeos -> lo que se puede reintentar (revocar codigos, desvincular,
// cancelar) -> UNA tx final que re-chequea todo con los locks y, en la MISMA tx,
// saca la membresia y anonimiza -> Firebase y sockets. Si algo falla antes de la
// tx final, el usuario sigue existiendo y puede reintentar (lo ya desvinculado
// queda desvinculado). Si Firebase falla DESPUES, la base ya esta anonimizada
// (firebase_uid cambiado): esa cuenta de Firebase ya no entra a nada (404
// USUARIO_NO_REGISTRADO); se loguea y va a Sentry.

export const MENSAJES_CUENTA = Object.freeze({
  ROL_NO_BORRABLE: 'Esta cuenta no se puede borrar desde la app: escribinos a soporte.',
  CHOFER_EN_CURSO: 'Tenés un viaje en curso: terminalo antes de borrar tu cuenta.',
  PYME_EN_CURSO:
    'Tu PyME tiene un viaje en curso: esperá a que termine o cancelalo antes de borrar tu cuenta.',
  DUENO_CON_MIEMBROS:
    'Sos el dueño de tu PyME y tiene otros miembros: transferí la propiedad antes de borrar tu cuenta.',
  CAMBIO_EN_CURSO: 'Algo cambió mientras se borraba tu cuenta: probá de nuevo.',
});

export const CODIGOS_CUENTA = Object.freeze({
  VIAJE_EN_CURSO: 'VIAJE_EN_CURSO',
  DUENO_CON_MIEMBROS: 'DUENO_CON_MIEMBROS',
});

const ROLES_BORRABLES = ['CLIENTE', 'CONDUCTOR'];
export const DOMINIO_ELIMINADO = 'eliminado.fleter.invalid';

// PURA: los datos con los que queda la fila Usuario. Unicos por id (dni, email y
// firebase_uid son @unique). El dni lleva letras: ningun DNI real choca.
export function datosAnonimos(id_usuario, sufijo = randomUUID()) {
  return {
    firebase_uid: `eliminado:${id_usuario}:${sufijo}`,
    nombre: 'Usuario',
    apellido: 'eliminado',
    dni: `ELIM${id_usuario}`,
    email: `eliminado-${id_usuario}@${DOMINIO_ELIMINADO}`,
    telefono: null,
  };
}

export const esCuentaEliminada = (usuario) => String(usuario?.email ?? '').endsWith(`@${DOMINIO_ELIMINADO}`);

const enCurso = (where) =>
  prisma.viaje.findFirst({
    where: { ...where, estado: { in: ESTADOS_EN_CURSO } },
    select: { id_viaje: true },
    orderBy: { id_viaje: 'asc' },
  });

function errorEnCurso(mensaje, id_viaje) {
  return new ErrorNegocio(409, mensaje, { codigo: CODIGOS_CUENTA.VIAJE_EN_CURSO, en_curso: id_viaje });
}

// ─── Chofer ──────────────────────────────────────────────────────────────────

async function prepararChofer(io, usuario) {
  const conductor = await prisma.conductor.findUnique({
    where: { id_usuario: usuario.id_usuario },
    select: { id_conductor: true },
  });
  if (!conductor) return { id_conductor: null, viajes_cancelados: [], series_borradas: [] };
  const { id_conductor } = conductor;

  // Un viaje de ayer colgado se cierra solo antes de mirar (como iniciar).
  await ponerAlDia(io, { id_conductor });
  const vivo = await enCurso({ id_conductor });
  if (vivo) throw errorEnCurso(MENSAJES_CUENTA.CHOFER_EN_CURSO, vivo.id_viaje);

  const vinculos = await prisma.vinculoChofer.findMany({
    where: { id_conductor, activo: true },
    select: { id_organizacion: true },
  });
  const viajes_cancelados = [];
  const series_borradas = [];
  for (const { id_organizacion } of vinculos) {
    try {
      const r = await desvincularChofer({
        id_organizacion,
        id_conductor,
        actor: { origen: 'CHOFER', id_usuario: usuario.id_usuario },
        io,
      });
      viajes_cancelados.push(...r.viajes_cancelados);
      series_borradas.push(...r.series_borradas);
    } catch (err) {
      // 404 = otro camino lo desvinculo en el medio: ya esta como queremos.
      if (err instanceof ErrorNegocio && err.status === 404) continue;
      if (err instanceof ErrorNegocio && err.extra?.en_curso) {
        throw errorEnCurso(MENSAJES_CUENTA.CHOFER_EN_CURSO, err.extra.en_curso);
      }
      throw err;
    }
  }
  return { id_conductor, viajes_cancelados, series_borradas };
}

// ─── PyME ────────────────────────────────────────────────────────────────────

async function membresiasActivas(id_usuario) {
  return prisma.miembroOrganizacion.findMany({
    where: { id_usuario, activo: true },
    select: { id_organizacion: true, organizacion: { select: { id_dueno: true } } },
  });
}

// Lo que se puede hacer ANTES de la tx final para una PyME de la que el usuario
// es el UNICO miembro y dueño. Todo reintentable.
async function vaciarPyme(io, id_organizacion, id_usuario) {
  const ahora = new Date();
  // Primero cerrar la puerta: nadie mas entra con un codigo pendiente.
  await prisma.invitacion.updateMany({
    where: { id_organizacion, fecha_uso: null, fecha_revocacion: null, fecha_vencimiento: { gt: ahora } },
    data: { fecha_revocacion: ahora, revocada_por_id_usuario: id_usuario },
  });

  const viajes_cancelados = [];
  const series_borradas = [];
  const vinculos = await prisma.vinculoChofer.findMany({
    where: { id_organizacion, activo: true },
    select: { id_conductor: true },
  });
  for (const { id_conductor } of vinculos) {
    try {
      const r = await desvincularChofer({
        id_organizacion,
        id_conductor,
        actor: { origen: 'ORGANIZACION', id_usuario },
        io,
      });
      viajes_cancelados.push(...r.viajes_cancelados);
      series_borradas.push(...r.series_borradas);
    } catch (err) {
      if (err instanceof ErrorNegocio && err.status === 404) continue;
      if (err instanceof ErrorNegocio && err.extra?.en_curso) {
        throw errorEnCurso(MENSAJES_CUENTA.PYME_EN_CURSO, err.extra.en_curso);
      }
      throw err;
    }
  }

  // Lo que quede vivo (un viaje con un chofer ya desvinculado por codigo viejo)
  // se cancela como lo cancelaria la PyME. Un 400 / 409 = ya cambio de estado.
  const restantes = await prisma.viaje.findMany({
    where: { id_organizacion, estado: { notIn: [...ESTADOS_TERMINALES, ...ESTADOS_EN_CURSO] } },
    select: { id_viaje: true },
  });
  for (const { id_viaje } of restantes) {
    try {
      await cancelarViajeOrganizacion({
        io,
        id_organizacion,
        id_usuario,
        id_viaje,
        motivo: 'El dueño borró su cuenta',
      });
      viajes_cancelados.push(id_viaje);
    } catch (err) {
      if (err instanceof ErrorNegocio && err.status < 500) continue;
      throw err;
    }
  }

  // Series sin chofer vinculado (no deberia haber: desvincular las borra).
  await prisma.serieViaje.updateMany({
    where: { id_organizacion, estado: 'ACTIVA' },
    data: { estado: 'CANCELADA', fecha_baja: ahora, baja_por_id_usuario: id_usuario, actualizado_en: ahora },
  });

  return { viajes_cancelados, series_borradas };
}

async function prepararMiembro(io, usuario) {
  const resultado = { pymes_suspendidas: [], viajes_cancelados: [], series_borradas: [] };
  for (const m of await membresiasActivas(usuario.id_usuario)) {
    const { id_organizacion } = m;
    if (m.organizacion.id_dueno !== usuario.id_usuario) continue; // miembro comun: solo se va (tx final)

    const otros = await prisma.miembroOrganizacion.count({
      where: { id_organizacion, activo: true, id_usuario: { not: usuario.id_usuario } },
    });
    if (otros > 0) {
      throw new ErrorNegocio(409, MENSAJES_CUENTA.DUENO_CON_MIEMBROS, {
        codigo: CODIGOS_CUENTA.DUENO_CON_MIEMBROS,
      });
    }
    await ponerAlDia(io, { id_organizacion });
    const vivo = await enCurso({ id_organizacion });
    if (vivo) throw errorEnCurso(MENSAJES_CUENTA.PYME_EN_CURSO, vivo.id_viaje);

    const r = await vaciarPyme(io, id_organizacion, usuario.id_usuario);
    resultado.viajes_cancelados.push(...r.viajes_cancelados);
    resultado.series_borradas.push(...r.series_borradas);
  }
  return resultado;
}

// ─── Tx final ────────────────────────────────────────────────────────────────

// Con los locks de cada PyME: re-chequea, saca la membresia (y suspende la PyME
// si era el dueño unico) y anonimiza. Devuelve las PyMEs suspendidas.
async function txFinal(usuario, id_conductor) {
  const { id_usuario } = usuario;
  return prisma.$transaction(async (tx) => {
    const suspendidas = [];
    const membresias = await tx.miembroOrganizacion.findMany({
      where: { id_usuario, activo: true },
      select: { id_miembro: true, id_organizacion: true, permisos: true },
      orderBy: { id_organizacion: 'asc' },
    });
    for (const m of membresias) {
      await bloquearOrganizacion(tx, m.id_organizacion);
      const org = await tx.organizacion.findUnique({
        where: { id_organizacion: m.id_organizacion },
        select: { id_dueno: true },
      });
      const esDueno = org.id_dueno === id_usuario;
      if (esDueno) {
        // Entre los chequeos y aca: alguien entro (admin) o arranco un viaje.
        const otros = await tx.miembroOrganizacion.count({
          where: { id_organizacion: m.id_organizacion, activo: true, id_usuario: { not: id_usuario } },
        });
        if (otros > 0) {
          throw new ErrorNegocio(409, MENSAJES_CUENTA.DUENO_CON_MIEMBROS, {
            codigo: CODIGOS_CUENTA.DUENO_CON_MIEMBROS,
          });
        }
        const vinculos = await tx.vinculoChofer.count({ where: { id_organizacion: m.id_organizacion, activo: true } });
        if (vinculos > 0) throw new ErrorNegocio(409, MENSAJES_CUENTA.CAMBIO_EN_CURSO);
        await tx.organizacion.update({
          where: { id_organizacion: m.id_organizacion },
          data: { estado: 'SUSPENDIDA', id_dueno: null, motivo_suspension: 'CUENTA_ELIMINADA', suspendida_en: new Date() },
        });
        await registrarHistorialSuscripcion(tx, {
          id_organizacion: m.id_organizacion,
          accion: 'CUENTA_ELIMINADA',
          estado_despues: 'SUSPENDIDA',
          id_actor: id_usuario,
        });
        suspendidas.push(m.id_organizacion);
      }
      await tx.miembroOrganizacion.update({
        where: { id_miembro: m.id_miembro },
        data: { activo: false, fecha_baja: new Date(), motivo_baja: 'SE_FUE', baja_por_id_usuario: id_usuario },
      });
      await registrarHistorialPermiso(tx, {
        id_organizacion: m.id_organizacion,
        accion: 'IRSE',
        id_usuario_afectado: id_usuario,
        id_actor: id_usuario,
        antes: snapshotAcceso({ es_dueno: esDueno, permisos: m.permisos }),
      });
    }

    if (id_conductor != null) {
      // Un codigo canjeado o un viaje iniciado entre los chequeos y aca.
      const [vinculos, vivo] = await Promise.all([
        tx.vinculoChofer.count({ where: { id_conductor, activo: true } }),
        tx.viaje.findFirst({ where: { id_conductor, estado: { in: ESTADOS_EN_CURSO } }, select: { id_viaje: true } }),
      ]);
      if (vivo) throw errorEnCurso(MENSAJES_CUENTA.CHOFER_EN_CURSO, vivo.id_viaje);
      if (vinculos > 0) throw new ErrorNegocio(409, MENSAJES_CUENTA.CAMBIO_EN_CURSO);
      await tx.conductor.update({
        where: { id_conductor },
        data: { nro_licencia: null, licencia_vencimiento: null },
      });
    }

    // updateMany condicionado al uid leido: dos DELETE a la vez -> el segundo 409.
    const r = await tx.usuario.updateMany({
      where: { id_usuario, firebase_uid: usuario.firebase_uid },
      data: datosAnonimos(id_usuario),
    });
    if (r.count === 0) throw new ErrorNegocio(409, MENSAJES_CUENTA.CAMBIO_EN_CURSO);
    await tx.cliente.updateMany({
      where: { id_usuario },
      data: { cuit: null, nombre_empresa: null, direccion_principal: null },
    });
    await tx.metodoPago.updateMany({ where: { id_usuario }, data: { activo: false, mp_token: '' } });
    // Que no le llegue ningun push mas a esos celulares.
    await tx.pushToken.deleteMany({ where: { id_usuario } });
    return suspendidas;
  }, OPCIONES_TX);
}

// ─── Despues del commit ──────────────────────────────────────────────────────

async function borrarEnFirebase(uid, id_usuario) {
  try {
    await admin.auth().deleteUser(uid);
  } catch (err) {
    if (err?.code === 'auth/user-not-found') return;
    console.error(`[cuenta] no se pudo borrar el usuario ${id_usuario} en Firebase:`, err.message);
    reportarError(err, { contexto: 'cuenta:firebase', tags: { id_usuario } });
  }
}

function cortarSockets(io, usuario) {
  olvidarUsuarioSocket(usuario.firebase_uid);
  try {
    io?.in(salaUsuario(usuario.id_usuario)).disconnectSockets(true);
  } catch (err) {
    console.error(`[cuenta] no se pudieron cortar los sockets del usuario ${usuario.id_usuario}:`, err.message);
  }
}

export async function eliminarCuenta({ io = null, usuario }) {
  if (!ROLES_BORRABLES.includes(usuario.rol)) {
    throw new ErrorNegocio(403, MENSAJES_CUENTA.ROL_NO_BORRABLE);
  }

  let id_conductor = null;
  const resumen = { viajes_cancelados: [], series_borradas: [], pymes_suspendidas: [] };
  if (usuario.rol === 'CONDUCTOR') {
    const r = await prepararChofer(io, usuario);
    id_conductor = r.id_conductor;
    resumen.viajes_cancelados.push(...r.viajes_cancelados);
    resumen.series_borradas.push(...r.series_borradas);
  } else {
    const r = await prepararMiembro(io, usuario);
    resumen.viajes_cancelados.push(...r.viajes_cancelados);
    resumen.series_borradas.push(...r.series_borradas);
  }

  resumen.pymes_suspendidas = await txFinal(usuario, id_conductor);

  await borrarEnFirebase(usuario.firebase_uid, usuario.id_usuario);
  cortarSockets(io, usuario);
  console.log(
    `[cuenta] usuario ${usuario.id_usuario} (${usuario.rol}) eliminado: ` +
      `${resumen.viajes_cancelados.length} viajes cancelados, PyMEs suspendidas [${resumen.pymes_suspendidas.join(', ')}]`
  );
  return resumen;
}
