// Notificaciones de los viajes de PyME: escucha los eventos del ciclo interno
// (observador de sockets/salas.js), decide con notificaciones-reglas.js, guarda la
// alerta en el historial de la PyME y manda el push con Expo.
//
// - Se activa UNA vez al arrancar (activarNotificaciones en app.js). Sin activar
//   (tests, scripts) no hace nada.
// - NUNCA corta el flujo: el observador se llama despues del emit (la accion ya
//   se hizo), corre en segundo plano y cualquier error queda en el log + Sentry.
// - El historial de alertas se guarda SIEMPRE; el push solo con PUSH_HABILITADO
//   (push.service). Con push apagado no se leen tokens ni miembros.
// - Destinatarios en la PyME: el dueño y los miembros ACTIVOS con VER_VIAJES
//   (GESTIONAR_VIAJES lo incluye): los mismos de la sala de viajes. Se leen de la
//   base en cada envio.

import prisma from '../config/prisma.js';
import { reportarError } from '../config/sentry.js';
import { observarEventosInternos } from '../sockets/salas.js';
import { tienePermiso, PERMISOS } from './permisos.js';
import { reglaDeEvento } from './notificaciones-reglas.js';
import { guardarAlerta } from './alertas.service.js';
import { notificarUsuarios, pushHabilitado } from './push.service.js';

// Los eventos que pueden generar algo (el resto se descarta sin queries).
export const EVENTOS_CON_AVISO = new Set([
  'viaje:asignado',
  'viaje:editado',
  'viaje:desasignado',
  'serie:asignada',
  'viaje:confirmado',
  'viaje:rechazado',
  'viaje:iniciado',
  'viaje:cancelado',
  'vinculo:cortado',
  'viaje:vencido',
  'viaje:finalizado',
  'viaje:cierre_habilitado',
  'alerta:desvio',
  'alerta:parada',
  'viaje:por_vencer',
  'aviso:recordatorio_confirmar',
  'aviso:ventana_abierta',
]);

const nombreCompleto = (u) => (u ? `${u.nombre} ${u.apellido}`.trim() : null);

// El contexto para los textos: fecha del viaje, nombre de la PyME y del chofer.
async function contextoDe({ id_viaje, id_organizacion, id_usuario_chofer, payload }) {
  if (id_viaje != null) {
    const v = await prisma.viaje.findUnique({
      where: { id_viaje },
      select: {
        fecha_programada: true,
        id_organizacion: true,
        organizacion: { select: { nombre: true } },
        conductor: { select: { usuario: { select: { id_usuario: true, nombre: true, apellido: true } } } },
      },
    });
    if (v) {
      return {
        fecha_programada: v.fecha_programada,
        id_organizacion: v.id_organizacion,
        pyme: v.organizacion?.nombre ?? null,
        chofer: nombreCompleto(v.conductor?.usuario),
        id_usuario_chofer: v.conductor?.usuario?.id_usuario ?? null,
      };
    }
  }
  // Sin viaje (serie:asignada, vinculo:cortado): la PyME y el chofer por id.
  const [org, usuario] = await Promise.all([
    id_organizacion != null
      ? prisma.organizacion.findUnique({ where: { id_organizacion }, select: { nombre: true } })
      : null,
    id_usuario_chofer != null
      ? prisma.usuario.findUnique({ where: { id_usuario: id_usuario_chofer }, select: { nombre: true, apellido: true } })
      : null,
  ]);
  return {
    fecha_programada: payload?.viajes?.[0]?.fecha_programada ?? null,
    id_organizacion,
    pyme: org?.nombre ?? null,
    chofer: nombreCompleto(usuario),
    id_usuario_chofer,
  };
}

export async function destinatariosPyme(id_organizacion) {
  const org = await prisma.organizacion.findUnique({
    where: { id_organizacion },
    select: { id_dueno: true, miembros: { where: { activo: true }, select: { id_usuario: true, permisos: true } } },
  });
  if (!org) return [];
  return org.miembros
    .filter((m) => tienePermiso({ es_dueno: m.id_usuario === org.id_dueno, permisos: m.permisos }, PERMISOS.VER_VIAJES))
    .map((m) => m.id_usuario);
}

export async function manejarEvento(io, destinos, evento, payload = {}) {
  if (!EVENTOS_CON_AVISO.has(evento)) return null;
  const id_viaje = payload.id_viaje ?? null;
  const ctx = await contextoDe({
    id_viaje,
    id_organizacion: destinos.id_organizacion ?? payload.id_organizacion ?? null,
    id_usuario_chofer: destinos.id_usuario_chofer ?? null,
    payload,
  });
  const id_organizacion = ctx.id_organizacion ?? destinos.id_organizacion ?? null;
  const regla = reglaDeEvento(evento, payload, ctx);

  let id_alerta = null;
  if (regla.alerta && id_organizacion != null) {
    const a = await guardarAlerta(io, {
      id_organizacion,
      id_viaje,
      id_parada: payload.id_parada ?? null,
      tipo: regla.alerta.tipo,
      mensaje: regla.alerta.mensaje,
      datos: regla.alerta.datos ?? null,
    });
    id_alerta = a.id_alerta;
  }

  if (!pushHabilitado()) return { regla, id_alerta };

  const data = {
    id_viaje,
    id_organizacion,
    ...(id_alerta != null ? { id_alerta } : {}),
    ...(payload.id_serie != null ? { id_serie: payload.id_serie } : {}),
  };
  const envios = [];
  if (regla.pyme && id_organizacion != null) {
    const ids = await destinatariosPyme(id_organizacion);
    envios.push(notificarUsuarios(ids, { title: regla.pyme.title, body: regla.pyme.body, data: { ...data, tipo: regla.pyme.tipo } }));
  }
  if (regla.chofer) {
    // El chofer del emit manda (al reasignar, viaje:desasignado va al ANTERIOR);
    // si el emit no lo trae, el del viaje.
    const uid = destinos.id_usuario_chofer ?? ctx.id_usuario_chofer;
    if (uid != null) {
      envios.push(notificarUsuarios([uid], { title: regla.chofer.title, body: regla.chofer.body, data: { ...data, tipo: regla.chofer.tipo } }));
    }
  }
  await Promise.all(envios);
  return { regla, id_alerta };
}

// El observador: sincronico para salas.js, el trabajo va en segundo plano.
export function procesarEvento(io, destinos, evento, payload) {
  if (!EVENTOS_CON_AVISO.has(evento)) return;
  manejarEvento(io, destinos, evento, payload).catch((err) => {
    console.error(`[notificaciones] ${evento} (viaje ${payload?.id_viaje ?? '-'}): ${err.message}`);
    reportarError(err, { contexto: 'notificaciones', nivel: 'warning', extra: { evento, id_viaje: payload?.id_viaje } });
  });
}

export function activarNotificaciones() {
  observarEventosInternos(procesarEvento);
  console.log(`[notificaciones] activas (push ${pushHabilitado() ? 'PRENDIDO' : 'apagado: PUSH_HABILITADO'})`);
}
