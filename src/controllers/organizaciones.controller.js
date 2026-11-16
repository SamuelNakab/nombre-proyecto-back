import { z } from 'zod';
import { responderErrorNegocio } from '../services/error-negocio.js';
import {
  crearOrganizacion as crearOrganizacionSrv,
  obtenerOrganizacion as obtenerOrganizacionSrv,
  editarOrganizacion as editarOrganizacionSrv,
  listarMiembros as listarMiembrosSrv,
  cambiarPermisos as cambiarPermisosSrv,
  eliminarMiembro as eliminarMiembroSrv,
  salirDeOrganizacion,
  transferirPropiedad as transferirPropiedadSrv,
} from '../services/organizacion.service.js';
import { listarHistorialPermisos } from '../services/acceso-organizacion.service.js';
import {
  crearInvitacion as crearInvitacionSrv,
  listarPendientes,
  revocarInvitacion as revocarInvitacionSrv,
} from '../services/invitacion.service.js';
import {
  listarChoferes as listarChoferesSrv,
  desvincularChofer as desvincularChoferSrv,
  vistaPreviaDesvinculacion,
} from '../services/vinculo-chofer.service.js';
import {
  schemaPermisos,
  tiposInvitacionVisibles,
  tienePermiso,
  PERMISOS,
  PERMISOS_INVITACION_DEFAULT,
  MENSAJE_SOLO_DUENO,
  MENSAJE_PERMISO,
} from '../services/permisos.js';
import { sincronizarSalasMiembro } from '../sockets/salas.js';
import { io } from '../sockets/index.js';
import { responder400 } from '../services/errores-validacion.js';
import { idParam, ID_MAX } from '../services/id-param.js';

// ─── Schemas ─────────────────────────────────────────────────────────────────

const textoRequerido = (campo) =>
  z.string({ error: `${campo} es requerido` }).trim().min(1, `${campo} es requerido`);

const schemaCrear = z.object({
  nombre: textoRequerido('nombre'),
  // El formato y el digito verificador los valida cuit.service (mensajes propios).
  cuit: textoRequerido('cuit'),
  razon_social: z.string().trim().min(1).optional(),
  direccion: z.string().trim().min(1).optional(),
});

const schemaEditar = z
  .object({
    nombre: textoRequerido('nombre').optional(),
    cuit: textoRequerido('cuit').optional(),
    razon_social: z.string().trim().min(1).nullable().optional(),
    direccion: z.string().trim().min(1).nullable().optional(),
    // Precio v2: factura A por defecto de los viajes que no la declaran. null
    // la borra (el calculo usa false).
    factura_a_por_defecto: z.boolean().nullable().optional(),
  })
  .refine((d) => Object.values(d).some((v) => v !== undefined), {
    message: 'Mandá al menos un campo para editar',
  });

const schemaCambiarPermisos = z.object({
  permisos: schemaPermisos,
});

const idUsuarioBody = z
  .number({ error: 'id_usuario es requerido' })
  .int('id_usuario debe ser un entero')
  .positive('id_usuario debe ser positivo')
  .max(ID_MAX, 'id_usuario fuera de rango');

const schemaTransferir = z.object({ id_usuario: idUsuarioBody });

const schemaTipo = z.enum(['MIEMBRO', 'CHOFER'], { error: 'tipo debe ser MIEMBRO o CHOFER' });
const schemaTipoInvitacion = z.object({ tipo: schemaTipo });
const schemaInvitacion = z
  .object({
    tipo: schemaTipo,
    permisos: schemaPermisos.optional(),
  })
  .refine((d) => d.tipo === 'MIEMBRO' || d.permisos === undefined, {
    message: 'permisos solo aplica a invitaciones de MIEMBRO',
  });

const schemaPagina = z.object({
  page: z.coerce.number().int().min(1, 'page debe ser >= 1').max(100000).default(1),
  limit: z.coerce.number().int().min(1, 'limit debe ser >= 1').max(100, 'limit puede ser como máximo 100').default(20),
});

// ─── PyME ────────────────────────────────────────────────────────────────────

// POST /api/organizaciones (UNICA ruta del router sin requisito de PyME).
export async function crearOrganizacion(req, res) {
  const parsed = schemaCrear.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  try {
    const org = await crearOrganizacionSrv({ id_usuario: req.usuario.id_usuario, ...parsed.data });
    // El creador (dueño) entra a la sala de viajes de la PyME.
    await sincronizarSalasMiembro(io, req.usuario.id_usuario, org.id_organizacion);
    return res.status(201).json(org);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// GET /api/organizaciones/:id  (cualquier miembro)
export async function obtenerOrganizacion(req, res) {
  try {
    return res.status(200).json(await obtenerOrganizacionSrv(req.id_organizacion, req.acceso));
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// PUT /api/organizaciones/:id  (dueño)
export async function editarOrganizacion(req, res) {
  const parsed = schemaEditar.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  try {
    const org = await editarOrganizacionSrv({
      id_organizacion: req.id_organizacion,
      id_usuario: req.usuario.id_usuario,
      datos: parsed.data,
    });
    return res.status(200).json(org);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// ─── Miembros ────────────────────────────────────────────────────────────────

// GET /api/organizaciones/:id/miembros  (cualquier miembro; contacto solo el dueño)
export async function listarMiembros(req, res) {
  return res.status(200).json(await listarMiembrosSrv(req.id_organizacion, req.acceso));
}

// PUT /api/organizaciones/:id/miembros/:idUsuario/permisos  (dueño)
export async function cambiarPermisos(req, res) {
  const id_usuario = idParam(req.params.idUsuario);
  if (!id_usuario) return res.status(400).json({ error: 'id de usuario invalido' });
  const parsed = schemaCambiarPermisos.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  try {
    const r = await cambiarPermisosSrv({
      id_organizacion: req.id_organizacion,
      id_actor: req.usuario.id_usuario,
      id_usuario,
      permisos: parsed.data.permisos,
    });
    // Sala de viajes y aviso al instante, a TODOS sus sockets.
    await sincronizarSalasMiembro(io, id_usuario, req.id_organizacion);
    return res.status(200).json({ mensaje: 'Permisos actualizados', ...r });
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// DELETE /api/organizaciones/:id/miembros/:idUsuario  (dueño)
export async function eliminarMiembro(req, res) {
  const id_usuario = idParam(req.params.idUsuario);
  if (!id_usuario) return res.status(400).json({ error: 'id de usuario invalido' });
  try {
    await eliminarMiembroSrv({ id_organizacion: req.id_organizacion, id_actor: req.usuario.id_usuario, id_usuario });
    await sincronizarSalasMiembro(io, id_usuario, req.id_organizacion);
    return res.status(200).json({ mensaje: 'Miembro eliminado', id_usuario });
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// POST /api/organizaciones/:id/salir  (cualquier miembro, salvo el dueño)
export async function salir(req, res) {
  try {
    await salirDeOrganizacion({ id_organizacion: req.id_organizacion, id_usuario: req.usuario.id_usuario });
    await sincronizarSalasMiembro(io, req.usuario.id_usuario, req.id_organizacion);
    return res.status(200).json({ mensaje: 'Saliste de la PyME', id_organizacion: req.id_organizacion });
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// POST /api/organizaciones/:id/transferir  (dueño)
export async function transferir(req, res) {
  const parsed = schemaTransferir.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  try {
    const r = await transferirPropiedadSrv({
      id_organizacion: req.id_organizacion,
      id_actor: req.usuario.id_usuario,
      id_usuario: parsed.data.id_usuario,
    });
    await sincronizarSalasMiembro(io, r.id_dueno, req.id_organizacion);
    await sincronizarSalasMiembro(io, r.dueno_anterior, req.id_organizacion);
    return res.status(200).json({ mensaje: 'Propiedad transferida', ...r });
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// GET /api/organizaciones/:id/permisos/historial  (dueño)
export async function historialPermisos(req, res) {
  const parsed = schemaPagina.safeParse(req.query ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res.status(200).json(await listarHistorialPermisos(req.id_organizacion, parsed.data));
}

// ─── Invitaciones ────────────────────────────────────────────────────────────

// POST /api/organizaciones/:id/invitaciones
// MIEMBRO: solo el dueño (con los permisos elegidos; default VER_VIAJES +
// ANALYTICS). CHOFER: quien tiene CHOFERES.
export async function crearInvitacion(req, res) {
  // Primero el TIPO y el permiso para ese tipo; recien despues el resto del body
  // (permisos): quien no puede crear el tipo recibe su 403 aunque el body tenga
  // otros errores.
  const soloTipo = schemaTipoInvitacion.safeParse(req.body ?? {});
  if (!soloTipo.success) return responder400(res, soloTipo);
  const { tipo } = soloTipo.data;
  if (tipo === 'MIEMBRO' && !req.acceso.es_dueno) {
    return res.status(403).json({ error: MENSAJE_SOLO_DUENO });
  }
  if (tipo === 'CHOFER' && !tienePermiso(req.acceso, PERMISOS.CHOFERES)) {
    return res.status(403).json({ error: MENSAJE_PERMISO.CHOFERES });
  }
  const parsed = schemaInvitacion.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  try {
    const inv = await crearInvitacionSrv({
      id_organizacion: req.id_organizacion,
      tipo,
      id_usuario: req.usuario.id_usuario,
      permisos: tipo === 'MIEMBRO' ? (parsed.data.permisos ?? [...PERMISOS_INVITACION_DEFAULT]) : [],
    });
    return res.status(201).json(inv);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// GET /api/organizaciones/:id/invitaciones  (solo los tipos que el actor puede ver)
export async function listarInvitaciones(req, res) {
  return res.status(200).json(await listarPendientes(req.id_organizacion, tiposInvitacionVisibles(req.acceso)));
}

// DELETE /api/organizaciones/:id/invitaciones/:idInv
export async function revocarInvitacion(req, res) {
  const id_invitacion = idParam(req.params.idInv);
  if (!id_invitacion) return res.status(400).json({ error: 'id de invitacion invalido' });
  try {
    await revocarInvitacionSrv({
      id_organizacion: req.id_organizacion,
      id_invitacion,
      id_usuario: req.usuario.id_usuario,
      acceso: req.acceso,
    });
    return res.status(200).json({ mensaje: 'Invitacion revocada', id_invitacion });
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// ─── Choferes ────────────────────────────────────────────────────────────────

// GET /api/organizaciones/:id/choferes  (CHOFERES o GESTIONAR_VIAJES)
export async function listarChoferes(req, res) {
  return res.status(200).json(await listarChoferesSrv(req.id_organizacion));
}

// GET /api/organizaciones/:id/choferes/:idConductor/desvinculacion  (CHOFERES)
export async function previaDesvincularChofer(req, res) {
  const id_conductor = idParam(req.params.idConductor);
  if (!id_conductor) return res.status(400).json({ error: 'id de conductor invalido' });
  try {
    return res
      .status(200)
      .json(await vistaPreviaDesvinculacion({ io, id_organizacion: req.id_organizacion, id_conductor }));
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}

// DELETE /api/organizaciones/:id/choferes/:idConductor  (CHOFERES)
export async function desvincularChofer(req, res) {
  const id_conductor = idParam(req.params.idConductor);
  if (!id_conductor) return res.status(400).json({ error: 'id de conductor invalido' });
  try {
    // Cancela en la misma transaccion los viajes NO INICIADOS de ese chofer con
    // esta PyME (causa DESVINCULACION) y pasa a BORRADA sus series activas con
    // esta PyME. Con un viaje en curso: 409 { error, en_curso }.
    const { viajes_cancelados, series_borradas } = await desvincularChoferSrv({
      id_organizacion: req.id_organizacion,
      id_conductor,
      actor: { id_usuario: req.usuario.id_usuario, origen: 'ORGANIZACION' },
      io,
    });
    return res
      .status(200)
      .json({ mensaje: 'Chofer desvinculado', id_conductor, viajes_cancelados, series_borradas });
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
}
