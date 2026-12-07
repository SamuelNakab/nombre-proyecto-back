import prisma from '../config/prisma.js';
import { validarCuit } from './cuit.service.js';
import { ErrorNegocio } from './error-negocio.js';
import { OPCIONES_TX } from './tx-opciones.js';
import { exigirSuscripcionOperativa, suscripcionAlDia, registrarHistorialSuscripcion } from './suscripcion.service.js';
import { configSuscripcion, finDePrueba, resumenSuscripcion } from './suscripcion-reglas.js';
import {
  bloquearOrganizacion,
  exigirDuenoEnTx,
  registrarHistorialPermiso,
  coherenciaRoles,
  obtenerAcceso,
} from './acceso-organizacion.service.js';
import {
  PERMISOS,
  TODOS_LOS_PERMISOS,
  normalizarPermisos,
  permisosEfectivos,
  tienePermiso,
  rolDerivado,
  snapshotAcceso,
  MENSAJE_DUENO_NO_SE_VA,
} from './permisos.js';

export { OPCIONES_TX };

// ─── Configuracion ───────────────────────────────────────────────────────────

// Cuantas PyMEs ACTIVAS puede tener un usuario a la vez. El schema permite N
// (miembros_organizacion no tiene unique por usuario); el limite es de aca.
// Se lee en cada llamada, no se cachea.
export function maxOrganizacionesPorUsuario() {
  const n = parseInt(process.env.MAX_ORGANIZACIONES_POR_USUARIO, 10);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

export const MENSAJE_YA_TIENE_PYME = 'Ya perteneces a una PyME';

// ─── Locks ───────────────────────────────────────────────────────────────────
//
// Las invariantes de identidad no se pueden expresar como constraints. Se
// sostienen serializando las operaciones que las pueden romper:
//
// - Lock de la fila del USUARIO: crear PyME y canjear un codigo. Dos canjes del
//   mismo usuario, o crear una PyME mientras canjea, quedan en fila y el segundo
//   ve la membresia que creo el primero.
// - Lock de la fila de la ORGANIZACION (bloquearOrganizacion, en
//   acceso-organizacion.service): todo lo del dueño y los permisos (editar,
//   permisos, sacar, irse, transferir, invitaciones de miembro, admin, dueño
//   perezoso). Asi hay SIEMPRE exactamente un dueño y nunca se va.
// - Advisory lock por CUIT: crear y editar. Sin constraint, dos altas con el
//   mismo CUIT a la vez pasarian las dos el findFirst.
//
// Los dos primeros nunca se toman en la misma transaccion, asi que no hay orden
// de locks que pueda hacer deadlock.

export async function bloquearUsuario(tx, id_usuario) {
  await tx.$executeRaw`SELECT 1 FROM usuarios WHERE id_usuario = ${id_usuario} FOR UPDATE`;
}

async function bloquearCuit(tx, cuit) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'org-cuit:' + cuit}::text))`;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export const MENSAJE_SUSPENDIDA_VIAJES = 'La PyME esta suspendida: no puede crear ni modificar viajes';

// 403 si la PyME esta SUSPENDIDA: no puede generar trabajo nuevo (crear, editar
// y reasignar viajes; crear series; crear y editar lugares). Cancelar sigue
// permitido. El mensaje lo elige el caller.
// Desde la suscripcion del piloto tambien SUSPENDE en el acto a una PyME que paso
// la gracia de su prueba / periodo (suspension perezosa, sin pollers), y el 403
// suma { codigo, motivo, suscripcion }. Ver suscripcion.service.
export async function exigirPymeOperativa(id_organizacion, mensaje = MENSAJE_SUSPENDIDA_VIAJES) {
  await exigirSuscripcionOperativa(id_organizacion, mensaje);
}

// Tira 409 si el usuario ya llego al tope de PyMEs activas. Con `db` = tx se
// usa DESPUES de bloquearUsuario; con `db` = prisma es el chequeo previo que da
// el error explicito antes de tocar nada.
export async function asegurarCupoMembresia(db, id_usuario) {
  const activas = await db.miembroOrganizacion.count({ where: { id_usuario, activo: true } });
  if (activas >= maxOrganizacionesPorUsuario()) {
    throw new ErrorNegocio(409, MENSAJE_YA_TIENE_PYME);
  }
}

async function asegurarCuitLibre(tx, cuit, idExcluir = null) {
  const otra = await tx.organizacion.findFirst({
    where: { cuit, ...(idExcluir ? { id_organizacion: { not: idExcluir } } : {}) },
    select: { id_organizacion: true },
  });
  if (otra) throw new ErrorNegocio(409, 'Ya existe una PyME con ese CUIT');
}

function validarCuitONegocio(raw) {
  const v = validarCuit(raw);
  if (!v.ok) throw new ErrorNegocio(400, v.error);
  return v.cuit;
}

const membresiaActiva = (db, id_organizacion, id_usuario) =>
  db.miembroOrganizacion.findFirst({ where: { id_organizacion, id_usuario, activo: true } });

const SELECT_PERSONA = { id_usuario: true, nombre: true, apellido: true };

async function personaDe(db, id_usuario) {
  if (id_usuario == null) return null;
  return (await db.usuario.findUnique({ where: { id_usuario }, select: SELECT_PERSONA })) ?? { id_usuario };
}

// acceso = { es_dueno, permisos } del que pide. Los datos fiscales (CUIT,
// razon social, direccion, factura A por defecto) solo para el dueño o quien
// gestiona viajes (los necesita para pedirlos). mi_rol se mantiene DERIVADO
// (dueño -> RESPONSABLE) para no romper al front de golpe.
export function serializarOrganizacion(org, acceso, dueno) {
  const base = {
    id_organizacion: org.id_organizacion,
    nombre: org.nombre,
    estado: org.estado,
    creado_en: org.creado_en,
    dueno: dueno ?? null,
    es_dueno: acceso.es_dueno === true,
    mis_permisos: permisosEfectivos(acceso),
    mi_rol: rolDerivado(acceso.es_dueno === true),
    // Suscripcion: lo ven todos los miembros (el cartel de "te quedan N dias").
    suscripcion: resumenSuscripcion(org),
  };
  if (!acceso.es_dueno && !tienePermiso(acceso, PERMISOS.GESTIONAR_VIAJES)) return base;
  return {
    ...base,
    cuit: org.cuit,
    razon_social: org.razon_social,
    direccion: org.direccion,
    factura_a_por_defecto: org.factura_a_por_defecto ?? null,
    actualizado_en: org.actualizado_en,
  };
}

const ACCESO_DUENO = Object.freeze({ es_dueno: true, permisos: TODOS_LOS_PERMISOS });

// ─── Organizacion ────────────────────────────────────────────────────────────

// Solo un usuario sin membresia activa. En la MISMA transaccion queda como
// DUEÑO (id_dueno) y como RESPONSABLE (coherencia para el codigo viejo): no
// existe una PyME sin dueño ni por un instante.
export async function crearOrganizacion({ id_usuario, nombre, cuit, razon_social, direccion }) {
  // Chequeo previo, sin lock: da el error explicito "ya tenes PyME" sin abrir
  // una transaccion. El que vale es el de adentro.
  await asegurarCupoMembresia(prisma, id_usuario);
  const cuitNormalizado = validarCuitONegocio(cuit);

  const { org, dueno } = await prisma.$transaction(async (tx) => {
    await bloquearUsuario(tx, id_usuario);
    await asegurarCupoMembresia(tx, id_usuario);
    await bloquearCuit(tx, cuitNormalizado);
    await asegurarCuitLibre(tx, cuitNormalizado);
    const creada = await tx.organizacion.create({
      data: {
        nombre,
        cuit: cuitNormalizado,
        razon_social: razon_social ?? null,
        direccion: direccion ?? null,
        id_dueno: id_usuario,
        // Suscripcion: arranca la prueba gratis (SUSCRIPCION_PRUEBA_DIAS, 30).
        estado: 'TRIAL',
        prueba_hasta: finDePrueba(new Date(), configSuscripcion()),
        miembros: {
          create: { id_usuario, rol: 'RESPONSABLE', permisos: [], permisos_actualizados_en: new Date() },
        },
      },
    });
    await registrarHistorialSuscripcion(tx, {
      id_organizacion: creada.id_organizacion,
      accion: 'PRUEBA_INICIADA',
      estado_despues: 'TRIAL',
      hasta_despues: creada.prueba_hasta,
      id_actor: id_usuario,
    });
    await registrarHistorialPermiso(tx, {
      id_organizacion: creada.id_organizacion,
      accion: 'CREAR',
      id_usuario_afectado: id_usuario,
      id_actor: id_usuario,
      despues: snapshotAcceso(ACCESO_DUENO),
    });
    return { org: creada, dueno: await personaDe(tx, id_usuario) };
  }, OPCIONES_TX);

  return serializarOrganizacion(org, ACCESO_DUENO, dueno);
}

export async function obtenerOrganizacion(id_organizacion, acceso) {
  await suscripcionAlDia(id_organizacion); // suspension perezosa antes de leer
  const org = await prisma.organizacion.findUnique({ where: { id_organizacion } });
  if (!org) throw new ErrorNegocio(404, 'PyME no encontrada');
  return serializarOrganizacion(org, acceso, await personaDe(prisma, org.id_dueno));
}

// Solo el dueño (re-chequeado en la tx). Campos parciales: solo se tocan los
// que vienen. razon_social y direccion aceptan null para borrarlos.
export async function editarOrganizacion({ id_organizacion, id_usuario, datos }) {
  const data = {};
  if (datos.nombre !== undefined) data.nombre = datos.nombre;
  if (datos.razon_social !== undefined) data.razon_social = datos.razon_social;
  if (datos.direccion !== undefined) data.direccion = datos.direccion;
  if (datos.cuit !== undefined) data.cuit = validarCuitONegocio(datos.cuit);
  if (datos.factura_a_por_defecto !== undefined) data.factura_a_por_defecto = datos.factura_a_por_defecto;

  const org = await prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, id_organizacion);
    await exigirDuenoEnTx(tx, id_organizacion, id_usuario);
    if (data.cuit) {
      await bloquearCuit(tx, data.cuit);
      await asegurarCuitLibre(tx, data.cuit, id_organizacion);
    }
    return tx.organizacion.update({ where: { id_organizacion }, data });
  }, OPCIONES_TX);

  return serializarOrganizacion(org, ACCESO_DUENO, await personaDe(prisma, org.id_dueno));
}

// Para GET /api/auth/me de un CLIENTE: su PyME activa, o null si es huerfano.
// Con MAX_ORGANIZACIONES_POR_USUARIO > 1 devolveria la mas reciente; el perfil
// todavia modela una sola. es_dueno / mis_permisos salen de obtenerAcceso (la
// misma lectura que los middlewares; resuelve un dueño huerfano).
export async function organizacionActivaDe(id_usuario) {
  const m = await prisma.miembroOrganizacion.findFirst({
    where: { id_usuario, activo: true },
    orderBy: { fecha_alta: 'desc' },
    include: { organizacion: { select: { id_organizacion: true, nombre: true } } },
  });
  if (!m) return null;
  const acceso = await obtenerAcceso(m.id_organizacion, id_usuario);
  if (!acceso) return null;
  const al = await suscripcionAlDia(m.id_organizacion);
  return {
    ...m.organizacion,
    estado: al?.org.estado ?? null,
    suscripcion: al?.suscripcion ?? null,
    rol: rolDerivado(acceso.es_dueno),
    es_dueno: acceso.es_dueno,
    mis_permisos: acceso.permisos,
  };
}

// ─── Miembros ────────────────────────────────────────────────────────────────

// Cualquier miembro: nombre, apellido, es_dueno y permisos de cada uno. Email y
// telefono SOLO los ve el dueño. rol se mantiene derivado (compatibilidad).
export async function listarMiembros(id_organizacion, acceso) {
  const [org, miembros] = await Promise.all([
    prisma.organizacion.findUnique({ where: { id_organizacion }, select: { id_dueno: true } }),
    prisma.miembroOrganizacion.findMany({
      where: { id_organizacion, activo: true },
      orderBy: [{ fecha_alta: 'asc' }, { id_miembro: 'asc' }],
      include: {
        usuario: { select: { id_usuario: true, nombre: true, apellido: true, email: true, telefono: true } },
      },
    }),
  ]);
  const verContacto = acceso.es_dueno === true;
  return miembros.map((m) => {
    const es_dueno = m.id_usuario === org?.id_dueno;
    const permisos = normalizarPermisos(m.permisos);
    return {
      id_usuario: m.usuario.id_usuario,
      nombre: m.usuario.nombre,
      apellido: m.usuario.apellido,
      ...(verContacto ? { email: m.usuario.email, telefono: m.usuario.telefono } : {}),
      es_dueno,
      permisos: es_dueno ? [...TODOS_LOS_PERMISOS] : permisos,
      permisos_efectivos: permisosEfectivos({ es_dueno, permisos }),
      rol: rolDerivado(es_dueno),
      fecha_alta: m.fecha_alta,
    };
  });
}

export const MENSAJE_DUENO_PERMISOS = 'Al dueño no se le cambian los permisos: los tiene todos siempre';

// Solo el dueño. Lista COMPLETA (reemplaza), ya validada y normalizada.
export async function cambiarPermisos({ id_organizacion, id_actor, id_usuario, permisos }) {
  return prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, id_organizacion);
    await exigirDuenoEnTx(tx, id_organizacion, id_actor);
    if (id_usuario === id_actor) throw new ErrorNegocio(400, MENSAJE_DUENO_PERMISOS);

    const m = await membresiaActiva(tx, id_organizacion, id_usuario);
    if (!m) throw new ErrorNegocio(404, 'Miembro no encontrado');

    await tx.miembroOrganizacion.update({
      where: { id_miembro: m.id_miembro },
      data: { permisos, permisos_actualizados_en: new Date() },
    });
    await registrarHistorialPermiso(tx, {
      id_organizacion,
      accion: 'PERMISOS',
      id_usuario_afectado: id_usuario,
      id_actor,
      antes: snapshotAcceso({ es_dueno: false, permisos: m.permisos }),
      despues: snapshotAcceso({ es_dueno: false, permisos }),
    });
    return {
      id_usuario,
      es_dueno: false,
      permisos,
      permisos_efectivos: permisosEfectivos({ es_dueno: false, permisos }),
    };
  }, OPCIONES_TX);
}

async function darDeBaja(tx, m, motivo, baja_por_id_usuario) {
  await tx.miembroOrganizacion.update({
    where: { id_miembro: m.id_miembro },
    data: { activo: false, fecha_baja: new Date(), motivo_baja: motivo, baja_por_id_usuario },
  });
}

// Solo el dueño saca a otro miembro. A si mismo -> 409 (tiene que transferir).
export async function eliminarMiembro({ id_organizacion, id_actor, id_usuario }) {
  await prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, id_organizacion);
    await exigirDuenoEnTx(tx, id_organizacion, id_actor);
    if (id_usuario === id_actor) throw new ErrorNegocio(409, MENSAJE_DUENO_NO_SE_VA);
    const m = await membresiaActiva(tx, id_organizacion, id_usuario);
    if (!m) throw new ErrorNegocio(404, 'Miembro no encontrado');
    await darDeBaja(tx, m, 'ELIMINADO', id_actor);
    await registrarHistorialPermiso(tx, {
      id_organizacion,
      accion: 'SACAR',
      id_usuario_afectado: id_usuario,
      id_actor,
      antes: snapshotAcceso({ es_dueno: false, permisos: m.permisos }),
    });
  }, OPCIONES_TX);
}

// Cualquier miembro se va solo, salvo el dueño. El "es el dueño" se mira ADENTRO
// de la tx, con la PyME bloqueada: si le estan transfiriendo la propiedad en ese
// instante, o gana la transferencia (y aca ve que es dueño -> 409) o gana el
// irse (y la transferencia ve que ya no es miembro -> 404).
export async function salirDeOrganizacion({ id_organizacion, id_usuario }) {
  await prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, id_organizacion);
    const m = await membresiaActiva(tx, id_organizacion, id_usuario);
    if (!m) throw new ErrorNegocio(403, 'No perteneces a esta PyME');
    const org = await tx.organizacion.findUnique({ where: { id_organizacion }, select: { id_dueno: true } });
    if (org.id_dueno === id_usuario) throw new ErrorNegocio(409, MENSAJE_DUENO_NO_SE_VA);
    await darDeBaja(tx, m, 'SE_FUE', id_usuario);
    await registrarHistorialPermiso(tx, {
      id_organizacion,
      accion: 'IRSE',
      id_usuario_afectado: id_usuario,
      id_actor: id_usuario,
      antes: snapshotAcceso({ es_dueno: false, permisos: m.permisos }),
    });
  }, OPCIONES_TX);
}

// ─── Propiedad ───────────────────────────────────────────────────────────────

// El dueño anterior queda como miembro con TODOS los permisos (el nuevo los
// ajusta). Dentro de la tx con la PyME bloqueada.
async function bajarDeDueno(tx, id_organizacion, id_usuario) {
  await tx.miembroOrganizacion.updateMany({
    where: { id_organizacion, id_usuario, activo: true },
    data: { rol: 'MIEMBRO', permisos: [...TODOS_LOS_PERMISOS], permisos_actualizados_en: new Date() },
  });
}

// Solo el dueño, a otro miembro ACTIVO. Con la PyME bloqueada + updateMany
// condicionado a id_dueno = actor: si se pierde la carrera, 409. id_dueno es UNA
// columna: nunca hay 0 ni 2 dueños.
export async function transferirPropiedad({ id_organizacion, id_actor, id_usuario }) {
  if (id_usuario === id_actor) throw new ErrorNegocio(400, 'Ya sos el dueño de esta PyME');
  await prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, id_organizacion);
    await exigirDuenoEnTx(tx, id_organizacion, id_actor);
    const destino = await membresiaActiva(tx, id_organizacion, id_usuario);
    if (!destino) throw new ErrorNegocio(404, 'Miembro no encontrado');

    const r = await tx.organizacion.updateMany({
      where: { id_organizacion, id_dueno: id_actor },
      data: { id_dueno: id_usuario },
    });
    if (r.count === 0) throw new ErrorNegocio(409, 'La PyME cambió de dueño mientras se procesaba tu pedido');

    await bajarDeDueno(tx, id_organizacion, id_actor);
    await coherenciaRoles(tx, id_organizacion, id_usuario);
    await registrarHistorialPermiso(tx, {
      id_organizacion,
      accion: 'TRANSFERIR',
      id_usuario_afectado: id_usuario,
      id_actor,
      antes: snapshotAcceso({ es_dueno: false, permisos: destino.permisos }),
      despues: snapshotAcceso(ACCESO_DUENO),
    });
    await registrarHistorialPermiso(tx, {
      id_organizacion,
      accion: 'TRANSFERIR',
      id_usuario_afectado: id_actor,
      id_actor,
      antes: snapshotAcceso(ACCESO_DUENO),
      despues: snapshotAcceso({ es_dueno: false, permisos: TODOS_LOS_PERMISOS }),
    });
  }, OPCIONES_TX);
  return { id_organizacion, id_dueno: id_usuario, dueno_anterior: id_actor };
}

// Admin de Fleter: pone de dueño a un miembro ACTIVO. Misma atomicidad que
// transferir (lock + updateMany condicionado al dueño leido). El dueño anterior,
// si sigue activo, queda como miembro con todos los permisos.
export async function reasignarDuenoAdmin({ id_organizacion, id_admin, id_usuario }) {
  const anterior = await prisma.$transaction(async (tx) => {
    await bloquearOrganizacion(tx, id_organizacion);
    const org = await tx.organizacion.findUnique({ where: { id_organizacion }, select: { id_dueno: true } });
    const destino = await membresiaActiva(tx, id_organizacion, id_usuario);
    if (!destino) throw new ErrorNegocio(400, 'El usuario tiene que ser un miembro activo de la PyME');
    if (org.id_dueno === id_usuario) throw new ErrorNegocio(400, 'Ese usuario ya es el dueño de la PyME');

    const r = await tx.organizacion.updateMany({
      where: { id_organizacion, id_dueno: org.id_dueno },
      data: { id_dueno: id_usuario },
    });
    if (r.count === 0) throw new ErrorNegocio(409, 'La PyME cambió de dueño mientras se procesaba tu pedido');

    const viejo = org.id_dueno != null ? await membresiaActiva(tx, id_organizacion, org.id_dueno) : null;
    if (viejo) await bajarDeDueno(tx, id_organizacion, org.id_dueno);
    await coherenciaRoles(tx, id_organizacion, id_usuario);
    await registrarHistorialPermiso(tx, {
      id_organizacion,
      accion: 'REASIGNAR_ADMIN',
      id_usuario_afectado: id_usuario,
      id_actor: id_admin,
      antes: snapshotAcceso({ es_dueno: false, permisos: destino.permisos }),
      despues: snapshotAcceso(ACCESO_DUENO),
    });
    if (viejo) {
      await registrarHistorialPermiso(tx, {
        id_organizacion,
        accion: 'REASIGNAR_ADMIN',
        id_usuario_afectado: org.id_dueno,
        id_actor: id_admin,
        antes: snapshotAcceso(ACCESO_DUENO),
        despues: snapshotAcceso({ es_dueno: false, permisos: TODOS_LOS_PERMISOS }),
      });
    }
    return viejo ? org.id_dueno : null;
  }, OPCIONES_TX);
  return { id_organizacion, id_dueno: id_usuario, dueno_anterior: anterior };
}
