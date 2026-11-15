import prisma from '../config/prisma.js';
import { secretoInvitaciones } from '../services/invitacion.service.js';
import { idParam } from '../services/id-param.js';
import { obtenerAcceso } from '../services/acceso-organizacion.service.js';
import { tienePermiso, MENSAJE_SOLO_DUENO, MENSAJE_PERMISO, PERMISOS } from '../services/permisos.js';

// ─── Requisitos de las rutas de una PyME ─────────────────────────────────────
//
// DENEGADO POR DEFECTO. Cada ruta de /api/organizaciones/:id declara EXACTAMENTE
// UN requisito (lo verifica src/middlewares/requisitos.test.js recorriendo el
// router; la unica excepcion es POST /, crear PyME):
//
//   requiereMiembro          cualquier miembro activo
//   requiereDueno()          solo el dueño
//   requierePermiso(...p)    el dueño o un miembro con ALGUNO de esos permisos
//   requiereAccesoInvitaciones  el dueño o CHOFERES (el TIPO se decide adentro)
//
// Cada uno lee la membresia y el dueño de la BASE en cada pedido (obtenerAcceso:
// una query; nunca claims del token) y deja req.acceso = { es_dueno, permisos }
// (permisos EFECTIVOS) y req.id_organizacion. La marca fn.requisito es la que
// recorre el test.

export const REQUISITO = Object.freeze({
  MIEMBRO: 'MIEMBRO',
  DUENO: 'DUENO',
  INVITACIONES: 'DUENO|CHOFERES',
  VINCULO_CHOFER: 'VINCULO_CHOFER',
  permiso: (permisos) => `PERMISO:${permisos.join('|')}`,
});

// Mismo 403 exista o no la PyME: no se filtra que ids existen.
async function cargarAcceso(req, res) {
  const id_organizacion = idParam(req.params.id);
  if (!id_organizacion) {
    res.status(400).json({ error: 'id de PyME invalido' });
    return null;
  }
  const acceso = await obtenerAcceso(id_organizacion, req.usuario.id_usuario);
  if (!acceso) {
    res.status(403).json({ error: 'No perteneces a esta PyME' });
    return null;
  }
  req.id_organizacion = id_organizacion;
  req.acceso = { es_dueno: acceso.es_dueno, permisos: acceso.permisos };
  return acceso;
}

function marcar(fn, requisito) {
  fn.requisito = requisito;
  return fn;
}

export const requiereMiembro = marcar(async function requiereMiembro(req, res, next) {
  if (!(await cargarAcceso(req, res))) return;
  next();
}, REQUISITO.MIEMBRO);

export function requiereDueno() {
  return marcar(async function requiereDueno(req, res, next) {
    const acceso = await cargarAcceso(req, res);
    if (!acceso) return;
    if (!acceso.es_dueno) return res.status(403).json({ error: MENSAJE_SOLO_DUENO });
    next();
  }, REQUISITO.DUENO);
}

// Alcanza con UNO. El 403 dice que falta (el mensaje del primero de la lista).
export function requierePermiso(...permisos) {
  if (permisos.length === 0 || permisos.some((p) => !MENSAJE_PERMISO[p])) {
    throw new Error(`requierePermiso: permisos invalidos (${permisos.join(', ')})`);
  }
  return marcar(async function requierePermiso(req, res, next) {
    const acceso = await cargarAcceso(req, res);
    if (!acceso) return;
    if (!tienePermiso(acceso, ...permisos)) {
      return res.status(403).json({ error: MENSAJE_PERMISO[permisos[0]] });
    }
    next();
  }, REQUISITO.permiso(permisos));
}

// Invitaciones: las de MIEMBRO son del dueño y las de CHOFER de quien tiene
// CHOFERES. Pasa el que tenga alguna de las dos cosas; el chequeo por TIPO
// (del body al crear, de la fila al revocar, el filtro al listar) lo hace el
// controller / servicio. Sin ninguna: crear una de MIEMBRO -> "Solo el dueño",
// el resto -> falta CHOFERES.
export const requiereAccesoInvitaciones = marcar(async function requiereAccesoInvitaciones(req, res, next) {
  const acceso = await cargarAcceso(req, res);
  if (!acceso) return;
  if (!acceso.es_dueno && !tienePermiso(acceso, PERMISOS.CHOFERES)) {
    const esCrearMiembro = req.method === 'POST' && req.body?.tipo === 'MIEMBRO';
    return res.status(403).json({ error: esCrearMiembro ? MENSAJE_SOLO_DUENO : MENSAJE_PERMISO.CHOFERES });
  }
  next();
}, REQUISITO.INVITACIONES);

// ─── Chofer ──────────────────────────────────────────────────────────────────

// Rutas del chofer sobre UNA de sus PyMEs (:id = id_organizacion). Exige un
// vinculo ACTIVO; si no, el mismo 404 que desvincular. Deja req.id_organizacion
// y req.id_conductor.
export const requiereVinculoChofer = marcar(async function requiereVinculoChofer(req, res, next) {
  const id_organizacion = idParam(req.params.id);
  if (!id_organizacion) return res.status(400).json({ error: 'id de PyME invalido' });
  const conductor = await prisma.conductor.findUnique({
    where: { id_usuario: req.usuario.id_usuario },
    select: { id_conductor: true },
  });
  if (!conductor) return res.status(400).json({ error: 'El usuario no tiene perfil de conductor' });
  const vinculo = await prisma.vinculoChofer.findFirst({
    where: { id_organizacion, id_conductor: conductor.id_conductor, activo: true },
    select: { id_vinculo: true },
  });
  if (!vinculo) return res.status(404).json({ error: 'No hay un vinculo activo con ese chofer' });
  req.id_organizacion = id_organizacion;
  req.id_conductor = conductor.id_conductor;
  next();
}, REQUISITO.VINCULO_CHOFER);

// ─── Configuracion ───────────────────────────────────────────────────────────

// Sin INVITACION_SECRETO no se puede ni generar ni verificar un codigo: 503 en
// todos los endpoints de invitaciones, y el resto de la app sigue andando.
export function requireInvitacionesConfiguradas(req, res, next) {
  if (!secretoInvitaciones()) {
    console.error('[invitaciones] INVITACION_SECRETO no configurado: respondiendo 503');
    return res.status(503).json({ error: 'Las invitaciones no estan disponibles en este momento' });
  }
  next();
}
