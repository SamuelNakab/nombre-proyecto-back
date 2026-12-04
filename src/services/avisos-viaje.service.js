// Avisos programados de un viaje de PyME (Tarea "viaje:por_vencer y
// recordatorios"). SIN pollers: un setTimeout por aviso y por viaje, armado con el
// timer de vencimiento (programarVencimientoInterno) y cortado con el
// (cancelarAvisoVencimiento). Asi los arman y los cortan los MISMOS caminos que ya
// manejan el vencimiento: crear, editar, reasignar, series y el barrido de arranque;
// rechazar, cancelar, iniciar, desvincular, vencer.
//
// | Aviso                       | Cuando                                  | Si el viaje esta  | A quien                    |
// |-----------------------------|-----------------------------------------|-------------------|----------------------------|
// | aviso:recordatorio_confirmar| fecha - RECORDATORIO_CONFIRMAR_MINUTOS  | ASIGNADO          | chofer (push)              |
// | aviso:ventana_abierta       | apertura de la ventana de inicio        | ASIGNADO/CONFIRM. | chofer (push)              |
// | viaje:por_vencer            | fin de la ventana - AVISO_POR_VENCER_MIN| ASIGNADO/CONFIRM. | PyME (socket, alerta, push)|
//
// Al disparar RELEE el viaje (estado y fecha): un timer que sobrevivio de mas no
// hace nada, y si el momento todavia no llego (overflow de setTimeout a ~24.8
// dias, fecha cambiada) se re-arma. Solo se arman momentos FUTUROS: tras un
// reinicio no se repiten avisos viejos. Misma limitacion de un solo proceso que el
// resto de los timers.

import prisma from '../config/prisma.js';
import { reportarError } from '../config/sentry.js';
import { configVentana, aperturaVentanaInicio, finVentanaInicio } from './ventana-inicio.js';
import { emitirViajeInterno, avisarEventoInterno } from '../sockets/salas.js';

const MAX_DELAY_MS = 2 ** 31 - 1;

const minutos = (raw, porDefecto) => {
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : porDefecto;
};

export function configAvisos(env = process.env) {
  return {
    recordatorioMin: minutos(env.RECORDATORIO_CONFIRMAR_MINUTOS, 120),
    porVencerMin: minutos(env.AVISO_POR_VENCER_MINUTOS, 30),
    ventana: configVentana(env),
  };
}

export const AVISOS = Object.freeze({
  RECORDATORIO_CONFIRMAR: 'aviso:recordatorio_confirmar',
  VENTANA_ABIERTA: 'aviso:ventana_abierta',
  POR_VENCER: 'viaje:por_vencer',
});

// PURA: el instante de cada aviso.
export function momentoAviso(aviso, fechaProgramada, cfg = configAvisos()) {
  const f = new Date(fechaProgramada).getTime();
  switch (aviso) {
    case AVISOS.RECORDATORIO_CONFIRMAR:
      return new Date(f - cfg.recordatorioMin * 60000);
    case AVISOS.VENTANA_ABIERTA:
      return aperturaVentanaInicio(fechaProgramada, cfg.ventana.antes);
    case AVISOS.POR_VENCER:
      return new Date(finVentanaInicio(fechaProgramada, cfg.ventana.despues).getTime() - cfg.porVencerMin * 60000);
    default:
      return null;
  }
}

// PURA: si en ese estado el aviso todavia tiene sentido.
export function avisoAplica(aviso, estado) {
  if (aviso === AVISOS.RECORDATORIO_CONFIRMAR) return estado === 'ASIGNADO';
  return estado === 'ASIGNADO' || estado === 'CONFIRMADO';
}

const timers = new Map(); // id_viaje -> Map(aviso -> handle)

export function cancelarAvisosViaje(id_viaje) {
  const delViaje = timers.get(id_viaje);
  if (!delViaje) return;
  for (const h of delViaje.values()) clearTimeout(h);
  timers.delete(id_viaje);
}

function armar(io, id_viaje, aviso, momento) {
  const ms = momento.getTime() - Date.now();
  if (!(ms > 0)) return false;
  const handle = setTimeout(() => {
    timers.get(id_viaje)?.delete(aviso);
    dispararAviso(io, id_viaje, aviso).catch((err) => {
      console.error(`[avisos] viaje ${id_viaje} ${aviso}: ${err.message}`);
      reportarError(err, { contexto: 'timer:aviso-viaje', extra: { id_viaje, aviso } });
    });
  }, Math.min(ms, MAX_DELAY_MS));
  if (!timers.has(id_viaje)) timers.set(id_viaje, new Map());
  timers.get(id_viaje).set(aviso, handle);
  return true;
}

// Idempotente: reemplaza los avisos que hubiera. Devuelve cuantos armo.
export function programarAvisosViaje(io, id_viaje, fechaProgramada, cfg = configAvisos()) {
  cancelarAvisosViaje(id_viaje);
  if (!fechaProgramada) return 0;
  let armados = 0;
  for (const aviso of Object.values(AVISOS)) {
    if (armar(io, id_viaje, aviso, momentoAviso(aviso, fechaProgramada, cfg))) armados++;
  }
  return armados;
}

export async function dispararAviso(io, id_viaje, aviso, cfg = configAvisos()) {
  const viaje = await prisma.viaje.findUnique({
    where: { id_viaje },
    select: {
      estado: true,
      fecha_programada: true,
      id_organizacion: true,
      conductor: { select: { usuario: { select: { id_usuario: true } } } },
    },
  });
  if (!viaje || viaje.id_organizacion === null) return false;

  const momento = momentoAviso(aviso, viaje.fecha_programada, cfg);
  if (momento.getTime() - Date.now() > 1000) {
    armar(io, id_viaje, aviso, momento); // todavia no le toca: re-armar
    return false;
  }
  if (!avisoAplica(aviso, viaje.estado)) return false;

  const destinos = {
    id_organizacion: viaje.id_organizacion,
    id_usuario_chofer: viaje.conductor?.usuario?.id_usuario ?? null,
  };
  if (aviso === AVISOS.POR_VENCER) {
    // Evento de socket nuevo (a la PyME y al chofer); el observador guarda la
    // alerta y manda el push a la PyME.
    emitirViajeInterno(io, destinos, 'viaje:por_vencer', {
      id_viaje,
      id_organizacion: viaje.id_organizacion,
      estado: viaje.estado,
      fecha_programada: viaje.fecha_programada,
      vence_en: finVentanaInicio(viaje.fecha_programada, cfg.ventana.despues),
    });
  } else {
    avisarEventoInterno(io, destinos, aviso, {
      id_viaje,
      id_organizacion: viaje.id_organizacion,
      estado: viaje.estado,
    });
  }
  console.log(`[avisos] viaje ${id_viaje}: ${aviso} (${viaje.estado})`);
  return true;
}

// Para los tests.
export const avisosArmados = (id_viaje) => [...(timers.get(id_viaje)?.keys() ?? [])];
