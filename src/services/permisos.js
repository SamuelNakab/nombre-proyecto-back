// Dueño y permisos de una PyME — funciones PURAS (sin DB).
//
// Reemplaza a los roles RESPONSABLE / MIEMBRO para AUTORIZAR. La columna
// miembros_organizacion.rol sigue existiendo solo para que el codigo viejo (el que
// sigue atendiendo durante un deploy, o un rollback; hasta el 15-11-2026 tambien
// production con la base compartida) vea algo coherente: dueño = RESPONSABLE, el
// resto = MIEMBRO (rolDerivado).
//
// Regla de oro: DENEGADO POR DEFECTO. Un permiso que no esta en la lista, un
// NULL de la base o un valor desconocido NO dan nada (normalizarPermisos).

import { z } from 'zod';

export const PERMISOS = Object.freeze({
  VER_VIAJES: 'VER_VIAJES',
  GESTIONAR_VIAJES: 'GESTIONAR_VIAJES',
  ANALYTICS: 'ANALYTICS',
  CHOFERES: 'CHOFERES',
  // Finanzas (19-12-2026): ver y cargar la plata que mueve cada viaje
  // (mercaderia, productos, % de flete) y el catalogo de productos.
  FINANZAS: 'FINANZAS',
});

// Orden canonico (el de las respuestas y el que se guarda).
export const TODOS_LOS_PERMISOS = Object.freeze([
  PERMISOS.VER_VIAJES,
  PERMISOS.GESTIONAR_VIAJES,
  PERMISOS.ANALYTICS,
  PERMISOS.CHOFERES,
  PERMISOS.FINANZAS,
]);

// Lo que recibe un miembro invitado si el dueño no elige.
export const PERMISOS_INVITACION_DEFAULT = Object.freeze([PERMISOS.VER_VIAJES, PERMISOS.ANALYTICS]);

const CONOCIDOS = new Set(TODOS_LOS_PERMISOS);

// Fail-closed al LEER: NULL (la columna lo acepta en la base), un no-array,
// valores desconocidos o repetidos -> se descartan. Devuelve el orden canonico.
export function normalizarPermisos(lista) {
  if (!Array.isArray(lista)) return [];
  const set = new Set(lista.filter((p) => typeof p === 'string' && CONOCIDOS.has(p)));
  return TODOS_LOS_PERMISOS.filter((p) => set.has(p));
}

// Los permisos que valen de verdad. El dueño los tiene TODOS siempre (no se le
// pueden quitar); GESTIONAR_VIAJES incluye VER_VIAJES.
export function permisosEfectivos({ es_dueno, permisos }) {
  if (es_dueno === true) return [...TODOS_LOS_PERMISOS];
  const base = new Set(normalizarPermisos(permisos));
  if (base.has(PERMISOS.GESTIONAR_VIAJES)) base.add(PERMISOS.VER_VIAJES);
  return TODOS_LOS_PERMISOS.filter((p) => base.has(p));
}

// acceso = { es_dueno, permisos } (permisos YA efectivos o crudos: da igual,
// se recalcula). Alcanza con UNO de los pedidos.
export function tienePermiso(acceso, ...pedidos) {
  if (!acceso) return false;
  const efectivos = permisosEfectivos(acceso);
  return pedidos.some((p) => efectivos.includes(p));
}

// Tipos de invitacion que el actor puede ver / crear / revocar.
export function tiposInvitacionVisibles(acceso) {
  const tipos = [];
  if (acceso?.es_dueno === true) tipos.push('MIEMBRO');
  if (tienePermiso(acceso, PERMISOS.CHOFERES)) tipos.push('CHOFER');
  return tipos;
}

// Compatibilidad: mi_rol / rol de las respuestas y la columna rol.
export const rolDerivado = (es_dueno) => (es_dueno ? 'RESPONSABLE' : 'MIEMBRO');

// Lo que va a antes / despues del historial y a organizacion:permisos_actualizados.
export const snapshotAcceso = ({ es_dueno, permisos }) => ({
  es_dueno: es_dueno === true,
  permisos: permisosEfectivos({ es_dueno, permisos }),
});

// Dueño huerfano: el RESPONSABLE activo mas antiguo; si no hay, el miembro
// activo mas antiguo. Desempate por id_miembro. null si no hay nadie.
// miembros = [{ id_miembro, id_usuario, rol, fecha_alta }] (todos activos).
export function elegirDuenoHuerfano(miembros) {
  if (!Array.isArray(miembros) || miembros.length === 0) return null;
  const antiguedad = (a, b) =>
    new Date(a.fecha_alta).getTime() - new Date(b.fecha_alta).getTime() || a.id_miembro - b.id_miembro;
  const responsables = miembros.filter((m) => m.rol === 'RESPONSABLE').sort(antiguedad);
  if (responsables.length > 0) return responsables[0];
  return [...miembros].sort(antiguedad)[0];
}

// El dueño guardado es valido si existe y tiene una membresia activa.
export const duenoValido = ({ id_dueno, dueno_activo }) => id_dueno != null && dueno_activo === true;

// ─── Validacion de entrada (al ESCRIBIR) ─────────────────────────────────────

export const MENSAJE_PERMISO_DESCONOCIDO = `Permiso desconocido. Valores válidos: ${TODOS_LOS_PERMISOS.join(', ')}`;

// Lista completa (reemplaza). Valores desconocidos -> 400. Se guarda normalizada.
export const schemaPermisos = z
  .array(z.string({ error: MENSAJE_PERMISO_DESCONOCIDO }), { error: 'permisos debe ser una lista' })
  .max(20, 'permisos tiene demasiados valores')
  .refine((l) => l.every((p) => CONOCIDOS.has(p)), { message: MENSAJE_PERMISO_DESCONOCIDO })
  .transform(normalizarPermisos);

// ─── Mensajes (contrato, iguales en API.md) ──────────────────────────────────

export const MENSAJE_SOLO_DUENO = 'Solo el dueño de la PyME puede hacer esto';
export const MENSAJE_YA_NO_DUENO =
  'Ya no sos el dueño de esta PyME: la propiedad cambió mientras se procesaba tu pedido';
export const MENSAJE_DUENO_NO_SE_VA = 'Sos el dueño de esta PyME: transferí la propiedad antes de irte.';
export const MENSAJE_PERMISO = Object.freeze({
  VER_VIAJES: 'No tenés permiso para ver los viajes de esta PyME',
  GESTIONAR_VIAJES: 'No tenés permiso para gestionar los viajes de esta PyME',
  ANALYTICS: 'No tenés permiso para ver los analytics de esta PyME',
  CHOFERES: 'No tenés permiso para gestionar los choferes de esta PyME',
  FINANZAS: 'No tenés permiso para ver las finanzas de esta PyME',
});
