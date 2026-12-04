import * as turf from '@turf/turf';
import redis from '../config/redis.js';
import prisma from '../config/prisma.js';
import { guardarRuta } from './gps.service.js';
import { calcularRuta } from './maps/index.js';
import { recalcularEtaInmediato } from './eta-emisor.js';
import { avisarEventoInterno } from '../sockets/salas.js';

export function verificarDesvio(lat, lng, rutaPolilinea) {
  if (rutaPolilinea.length < 2) return { desviado: false, distancia_metros: 0 };
  const punto = turf.point([lng, lat]);
  const linea = turf.lineString(rutaPolilinea);
  const cercano = turf.nearestPointOnLine(linea, punto, { units: 'meters' });
  const distancia = cercano.properties.dist;
  const umbral = parseFloat(process.env.DESVIO_UMBRAL_METROS || '300');
  return { desviado: distancia > umbral, distancia_metros: distancia };
}

const cooldownSeg = () => parseInt(process.env.RUTA_RECALCULO_COOLDOWN_SEGUNDOS) || 120;

// Maneja un ping respecto de la ruta vigente: cuenta desvios consecutivos,
// emite alerta:desvio y, al 2do ping consecutivo desviado (si pasa el cooldown),
// recalcula la ruta. Un ping de vuelta en ruta resetea el contador.
// `salas`: a donde se emiten las alertas (viaje:{id} y, si es de una PyME, la de
// viajes de la PyME y la personal del chofer). Ver salasTracking en sockets/salas.js.
// `contexto` (viaje de PyME): { id_organizacion, id_usuario_chofer }. El PRIMER
// ping desviado de cada episodio (consecutivos === 1) va al historial de alertas
// de la PyME y al push (notificaciones.service); los siguientes solo al socket.
export async function manejarDesvio(io, id_viaje, lat, lng, ruta, salas = [`viaje:${id_viaje}`], contexto = null) {
  const desvio = verificarDesvio(lat, lng, ruta);

  if (!desvio.desviado) {
    await redis.del(`gps:${id_viaje}:pings_desviado`);
    return { desviado: false, recalculo: false, distancia_metros: desvio.distancia_metros };
  }

  const consecutivos = await redis.incr(`gps:${id_viaje}:pings_desviado`);
  await redis.expire(`gps:${id_viaje}:pings_desviado`, 86400);

  io.to(salas).emit('alerta:desvio', {
    id_viaje,
    distancia_metros: Math.round(desvio.distancia_metros),
    mensaje: `El conductor se desvio ${Math.round(desvio.distancia_metros)}m de la ruta`,
  });
  if (contexto?.id_organizacion != null && consecutivos === 1) {
    avisarEventoInterno(io, contexto, 'alerta:desvio', {
      id_viaje,
      id_organizacion: contexto.id_organizacion,
      distancia_metros: Math.round(desvio.distancia_metros),
    });
  }

  // Solo recalculamos al 2do ping consecutivo desviado (un ping aislado puede
  // ser ruido GPS).
  if (consecutivos < 2) {
    return { desviado: true, recalculo: false, distancia_metros: desvio.distancia_metros };
  }

  // Cooldown: no recalcular mas de una vez cada RUTA_RECALCULO_COOLDOWN_SEGUNDOS.
  const ultimoRaw = await redis.get(`gps:${id_viaje}:ultimo_recalculo`);
  if (ultimoRaw && (Date.now() - Number(ultimoRaw)) / 1000 < cooldownSeg()) {
    return {
      desviado: true,
      recalculo: false,
      cooldown: true,
      distancia_metros: desvio.distancia_metros,
    };
  }

  const recalc = await recalcularRutaPorDesvio(io, id_viaje, lat, lng, salas);
  return { desviado: true, recalculo: recalc.ok, distancia_metros: desvio.distancia_metros };
}

// Recalcula la ruta desde la posicion actual del conductor hasta la ultima
// parada pendiente (intermedias como waypoints), reemplaza la ruta en Redis,
// emite ruta:recalculada y fuerza un recalculo de ETA inmediato.
//
// Si Google falla, se MANTIENE la ruta anterior (no hay ruta recta de
// emergencia), se loguea y se marca el cooldown igual: durante una caida de
// Google, sin cooldown se reintentaria en cada ping desviado.
async function recalcularRutaPorDesvio(io, id_viaje, lat, lng, salas) {
  const pendientes = await prisma.parada.findMany({
    where: { id_viaje, estado: 'PENDIENTE' },
    orderBy: { orden: 'asc' },
  });
  if (pendientes.length === 0) return { ok: false };

  const origen = { latitud: lat, longitud: lng };
  let nuevaRuta;
  try {
    nuevaRuta = await calcularRuta([origen, ...pendientes]);
  } catch (err) {
    console.error(
      `[desvio.service] viaje ${id_viaje}: no se pudo recalcular la ruta, se mantiene la anterior (${err.detalle ?? err.message})`
    );
    await redis.set(`gps:${id_viaje}:ultimo_recalculo`, String(Date.now()), 'EX', 86400);
    return { ok: false };
  }

  await guardarRuta(id_viaje, nuevaRuta);
  await redis.set(`gps:${id_viaje}:ultimo_recalculo`, String(Date.now()), 'EX', 86400);
  await redis.del(`gps:${id_viaje}:pings_desviado`);

  const proxima = pendientes[0];
  io.to(salas).emit('ruta:recalculada', {
    id_viaje,
    nueva_ruta: nuevaRuta,
    proxima_parada_id: proxima.id_parada,
    motivo: 'desvio',
  });

  // La ruta cambio: el ETA viejo ya no vale, recalculamos con la API.
  await recalcularEtaInmediato(io, id_viaje, salas);

  console.log(`[desvio.service] ruta recalculada para viaje ${id_viaje} (${nuevaRuta.length} puntos)`);
  return { ok: true, nuevaRuta };
}
