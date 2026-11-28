import { Prisma } from '@prisma/client';
import prisma from '../config/prisma.js';
import { ErrorNegocio } from './error-negocio.js';
import { OPCIONES_TX } from './organizacion.service.js';
import { ESTADOS_TERMINALES, ESTADOS_EN_CURSO, ORIGEN_HISTORIAL } from './estado-viaje.service.js';
import { registrarCambioEstado } from './historial-estado.service.js';
import { cancelarAvisoVencimiento } from './vencimiento.service.js';
import { limpiarViajeActivo } from './cancelacion.service.js';
import { guardarMedicionParcial } from './medicion-real.service.js';
import { emitirViajeInterno, avisarEventoInterno } from '../sockets/salas.js';
import { ponerAlDia } from './cierre-automatico.service.js';

// ─── Lecturas ────────────────────────────────────────────────────────────────

// Lo que una PyME ve de sus choferes: datos de contacto y sus vehiculos PROPIOS
// (patente y caracteristicas). NUNCA a que otras PyMEs esta vinculado — por eso
// el include no baja a conductor.vinculos_organizacion — ni la flota de las
// empresas de logistica donde pueda trabajar (conductor_vehiculos), que es de
// otra organizacion.
export async function listarChoferes(id_organizacion) {
  const vinculos = await prisma.vinculoChofer.findMany({
    where: { id_organizacion, activo: true },
    orderBy: [{ fecha_alta: 'asc' }, { id_vinculo: 'asc' }],
    include: {
      conductor: {
        select: {
          id_conductor: true,
          usuario: { select: { id_usuario: true, nombre: true, apellido: true, telefono: true } },
          vehiculos_propios: {
            orderBy: { id_vehiculo: 'asc' },
            include: { condiciones: { select: { condicion: true } } },
          },
        },
      },
    },
  });

  return vinculos.map((v) => ({
    id_conductor: v.conductor.id_conductor,
    id_usuario: v.conductor.usuario.id_usuario,
    nombre: v.conductor.usuario.nombre,
    apellido: v.conductor.usuario.apellido,
    telefono: v.conductor.usuario.telefono,
    fecha_alta: v.fecha_alta,
    metodo_cobro: v.metodo_cobro,
    vehiculos: v.conductor.vehiculos_propios.map((veh) => ({
      id_vehiculo: veh.id_vehiculo,
      patente: veh.patente,
      marca: veh.marca,
      modelo: veh.modelo,
      anio: veh.anio,
      color: veh.color,
      tipo_vehiculo: veh.tipo_vehiculo,
      condiciones: veh.condiciones.map((c) => c.condicion),
    })),
  }));
}

// Lo que el chofer ve de sus PyMEs: el nombre (y desde cuando).
export async function organizacionesDeChofer(id_conductor) {
  const vinculos = await prisma.vinculoChofer.findMany({
    where: { id_conductor, activo: true },
    orderBy: [{ fecha_alta: 'asc' }, { id_vinculo: 'asc' }],
    include: { organizacion: { select: { id_organizacion: true, nombre: true } } },
  });
  return vinculos.map((v) => ({ ...v.organizacion, fecha_alta: v.fecha_alta }));
}

// ─── Desvinculacion ──────────────────────────────────────────────────────────

const ESTADOS_FINALES_SQL = Prisma.join(ESTADOS_TERMINALES);

export const MENSAJE_EN_CURSO = Object.freeze({
  ORGANIZACION: 'El chofer tiene un viaje en curso: cancelalo o esperá a que termine para desvincularlo.',
  CHOFER: 'Tenés un viaje en curso con esta PyME: terminalo antes de desvincularte.',
});

// Vista previa de la desvinculacion, para los DOS lados (no escribe nada salvo
// los chequeos perezosos de siempre): que viajes se cancelarian, cual esta en
// curso (si hay uno, desvincular da 409) y que series pasarian a BORRADA. 404 si
// no hay vinculo activo (el mismo mensaje que desvincular).
export async function vistaPreviaDesvinculacion({ io = null, id_organizacion, id_conductor }) {
  const vinculo = await prisma.vinculoChofer.findFirst({
    where: { id_organizacion, id_conductor, activo: true },
    select: { id_vinculo: true },
  });
  if (!vinculo) throw new ErrorNegocio(404, 'No hay un vinculo activo con ese chofer');
  // Un viaje que ya vencio, o que se tendria que haber cerrado solo, no cuenta.
  await ponerAlDia(io, { id_organizacion, id_conductor });
  const [viajes, series] = await Promise.all([
    prisma.viaje.findMany({
      where: { id_organizacion, id_conductor, estado: { notIn: ESTADOS_TERMINALES } },
      select: { id_viaje: true, estado: true },
      orderBy: { id_viaje: 'asc' },
    }),
    prisma.serieViaje.findMany({
      where: { id_organizacion, id_conductor, estado: 'ACTIVA' },
      select: { id_serie: true },
      orderBy: { id_serie: 'asc' },
    }),
  ]);
  const enCurso = viajes.find((v) => ESTADOS_EN_CURSO.includes(v.estado));
  return {
    viajes_a_cancelar: viajes.filter((v) => !ESTADOS_EN_CURSO.includes(v.estado)).map((v) => v.id_viaje),
    en_curso: enCurso ? enCurso.id_viaje : null,
    series_a_borrar: series.map((x) => x.id_serie),
  };
}

// UNICA funcion que corta un vinculo PyME-chofer. La usan los DOS caminos:
//   - DELETE /api/organizaciones/:id/choferes/:idConductor  (origen ORGANIZACION)
//   - DELETE /api/choferes/mis-organizaciones/:id           (origen CHOFER)
// actor = { id_usuario, origen: 'CHOFER' | 'ORGANIZACION' }.
//
// Que sea una sola funcion es lo que garantiza que el enganche del Paso 2 corre
// en los dos caminos: en la MISMA transaccion que corta el vinculo, se cancelan
// TODOS los viajes NO INICIADOS de este chofer con esta PyME, con causa
// DESVINCULACION. Desde "Dueño y permisos", si hay uno EN CURSO la
// desvinculacion se NIEGA desde los dos lados (409 { error, en_curso }) y la tx
// hace rollback entera. Desde el Paso 4, en esa misma transaccion las
// series ACTIVAS de este chofer con esta PyME pasan a BORRADA (no generan nada
// mas: la serie no se renueva sola, pero queda claro que murio con el vinculo).
// Los viajes y series del chofer con OTRAS PyMEs no se tocan.
//
// Locks, en este orden (el mismo que crear / reasignar / crear serie: vinculo ->
// lo demas):
//   1. updateMany del vinculo condicionado a activo: toma el lock de la fila.
//      Dos desvinculaciones a la vez (el chofer y la PyME): gana una, la otra
//      matchea 0 filas y recibe 404. Un crear / reasignar / crear serie
//      concurrente, que bloquea el mismo vinculo, espera y despues lo ve
//      inactivo (y no crea nada).
//   2. UPDATE ... RETURNING de las series ACTIVAS -> BORRADA (toma el lock de
//      esas filas: un cancelar serie concurrente gana antes o matchea 0 filas).
//   3. SELECT ... FOR UPDATE de los viajes no finales. Carrera con iniciar (que
//      toma chofer -> viaje; la UNICA fila compartida es la del viaje):
//      - si iniciar commiteo antes, este FOR UPDATE (READ COMMITTED) espera,
//        re-evalua el WHERE sobre la version nueva y la devuelve en CARGANDO ->
//        409 en_curso y rollback (vinculo y series intactos);
//      - si este bloqueo la fila antes, la cancela y commitea; el updateMany de
//        iniciar re-evalua estado = 'CONFIRMADO', matchea 0 y da su 409.
//      Nunca queda un viaje en curso con el vinculo cortado.
//
// Fuera de la tx: historial, timers, limpieza de ETA/GPS/Redis y eventos.
// Devuelve { viajes_cancelados, series_borradas } (ids).
export async function desvincularChofer({ id_organizacion, id_conductor, actor, io = null }) {
  const ahora = new Date();
  const resultado = await prisma.$transaction(async (tx) => {
    const r = await tx.vinculoChofer.updateMany({
      where: { id_organizacion, id_conductor, activo: true },
      data: {
        activo: false,
        fecha_baja: new Date(),
        desvinculado_por: actor.origen,
        desvinculado_por_id_usuario: actor.id_usuario,
      },
    });
    if (r.count === 0) {
      throw new ErrorNegocio(404, 'No hay un vinculo activo con ese chofer');
    }

    // UN UPDATE ... RETURNING: devuelve exactamente las series que paso a
    // BORRADA. Un cancelar serie concurrente que gano antes la deja CANCELADA y
    // no aparece en la lista; si gana este, aquel matchea 0 filas (409).
    const series = await tx.$queryRaw`
      UPDATE series_viaje
      SET estado = 'BORRADA'::"EstadoSerie", fecha_baja = ${ahora},
          baja_por_id_usuario = ${actor.id_usuario}, actualizado_en = ${ahora}
      WHERE id_organizacion = ${id_organizacion}
        AND id_conductor = ${id_conductor}
        AND estado = 'ACTIVA'::"EstadoSerie"
      RETURNING id_serie`;

    const viajes = await tx.$queryRaw`
      SELECT id_viaje, estado::text AS estado
      FROM viajes
      WHERE id_organizacion = ${id_organizacion}
        AND id_conductor = ${id_conductor}
        AND estado::text NOT IN (${ESTADOS_FINALES_SQL})
      ORDER BY id_viaje
      FOR UPDATE`;
    const enCurso = viajes.find((v) => ESTADOS_EN_CURSO.includes(v.estado));
    if (enCurso) {
      const mensaje = actor.origen === 'CHOFER' ? MENSAJE_EN_CURSO.CHOFER : MENSAJE_EN_CURSO.ORGANIZACION;
      throw new ErrorNegocio(409, mensaje, { en_curso: enCurso.id_viaje });
    }
    if (viajes.length === 0) return { viajes: [], series };

    await tx.viaje.updateMany({
      where: {
        id_viaje: { in: viajes.map((v) => v.id_viaje) },
        estado: { notIn: ESTADOS_TERMINALES },
      },
      data: { estado: 'CANCELADO', causa_cancelacion: 'DESVINCULACION' },
    });
    return { viajes, series };
  }, OPCIONES_TX);
  const cancelados = resultado.viajes;

  if (cancelados.length > 0) {
    const chofer = await prisma.conductor.findUnique({
      where: { id_conductor },
      select: { id_usuario: true },
    });
    const origen = actor.origen === 'CHOFER' ? ORIGEN_HISTORIAL.CHOFER : ORIGEN_HISTORIAL.PYME;

    for (const { id_viaje, estado } of cancelados) {
      await registrarCambioEstado({
        id_viaje,
        estado: 'CANCELADO',
        id_usuario: actor.id_usuario,
        origen,
      });
      cancelarAvisoVencimiento(id_viaje);
      // Defensivo: desde el 409 de arriba ya no se cancela uno en curso. Si
      // alguna vez vuelve a pasar, se guarda lo medido ANTES de limpiar Redis.
      if (ESTADOS_EN_CURSO.includes(estado)) {
        await guardarMedicionParcial(id_viaje, ahora, { id_usuario: actor.id_usuario ?? null });
      }
      // Idempotente: en los pre-inicio no hay nada, en los en curso corta el
      // emisor de ETA y borra todas las keys gps:{id}:*.
      await limpiarViajeActivo(id_viaje);
      emitirViajeInterno(
        io,
        { id_viaje, id_organizacion, id_usuario_chofer: chofer?.id_usuario },
        'viaje:cancelado',
        {
          id_viaje,
          id_organizacion,
          estado: 'CANCELADO',
          estado_anterior: estado,
          causa: 'DESVINCULACION',
          motivo: null,
        }
      );
    }
  }

  // UN solo aviso (push / alerta) por desvinculacion, con la cuenta de viajes
  // cancelados: los viaje:cancelado de arriba (causa DESVINCULACION) no generan
  // uno cada uno (una serie son hasta 31). Al chofer si lo desvinculo la PyME; a
  // la PyME si se fue el chofer.
  const usuarioChofer = await prisma.conductor.findUnique({ where: { id_conductor }, select: { id_usuario: true } });
  avisarEventoInterno(io, { id_organizacion, id_usuario_chofer: usuarioChofer?.id_usuario ?? null }, 'vinculo:cortado', {
    id_organizacion,
    origen: actor.origen,
    viajes_cancelados: cancelados.length,
  });

  return {
    viajes_cancelados: cancelados.map((v) => v.id_viaje),
    series_borradas: resultado.series.map((x) => x.id_serie),
  };
}
