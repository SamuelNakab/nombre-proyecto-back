// Salas de socket.io.
//
// - viaje:{id}                 la de siempre: cliente legacy, gerente y
//                              conductores del pool. En un viaje INTERNO nadie
//                              entra (los miembros de la PyME van por la de
//                              viajes de la PyME).
// - organizacion:{id}:viajes   la de VIAJES de una PyME: solo miembros ACTIVOS con
//                              VER_VIAJES (GESTIONAR_VIAJES lo incluye) o el
//                              dueño. TODO lo que hoy se emite a la PyME es de
//                              viajes / series / tracking y va aca. Se arma al
//                              conectarse (sockets/index.js, segun la base) y se
//                              re-sincroniza con sincronizarSalasMiembro en cada
//                              cambio de membresia / permisos / dueño.
// - usuario:{id}               la personal. El chofer recibe lo suyo por aca, y
//                              cada usuario de PyME organizacion:permisos_actualizados.
//
// Una PyME nunca recibe un viaje de otra: la sala sale del id_organizacion del
// propio viaje.

import { obtenerAcceso } from '../services/acceso-organizacion.service.js';
import { tienePermiso, PERMISOS } from '../services/permisos.js';

export const salaViajesOrganizacion = (id_organizacion) => `organizacion:${id_organizacion}:viajes`;
export const salaUsuario = (id_usuario) => `usuario:${id_usuario}`;

// Pura: ¿este acceso entra a la sala de viajes de la PyME?
export const veViajes = (acceso) => acceso != null && tienePermiso(acceso, PERMISOS.VER_VIAJES);

// Pura. El viaje tiene que traer id_viaje e id_organizacion (null si es legacy).
export function salasDeViaje(viaje) {
  if (viaje.id_organizacion === undefined) {
    throw new Error('salasDeViaje: el viaje debe traer id_organizacion');
  }
  const salas = [`viaje:${viaje.id_viaje}`];
  if (viaje.id_organizacion !== null) salas.push(salaViajesOrganizacion(viaje.id_organizacion));
  return salas;
}

// Salas del TRACKING que tambien ve el chofer (pedido de mobile #5):
// eta:actualizar, alerta:desvio y ruta:recalculada. En un viaje INTERNO el chofer
// no esta en viaje:{id} (nadie entra), asi que se le suma su sala personal. NO va
// para mapa:actualizar (la posicion es la suya), alerta:parada ni costo:actualizar
// (el chofer no ve precios). Legacy: las de siempre (el conductor ya esta en
// viaje:{id}). id_usuario_chofer = el usuario del chofer ASIGNADO.
export function salasTracking(viaje, id_usuario_chofer) {
  const salas = salasDeViaje(viaje);
  if (viaje.id_organizacion !== null && id_usuario_chofer != null) salas.push(salaUsuario(id_usuario_chofer));
  return salas;
}

// ─── Sincronizacion por usuario ──────────────────────────────────────────────

// Una cola por usuario (en memoria): dos sincronizaciones del MISMO usuario no se
// pueden aplicar fuera de orden (la que leyo la base antes no pisa a la que leyo
// despues). Cada una lee la base recien cuando le toca.
const colas = new Map();

function enCola(id_usuario, fn) {
  const previa = colas.get(id_usuario) ?? Promise.resolve();
  const actual = previa.then(fn, fn);
  colas.set(id_usuario, actual);
  actual.finally(() => {
    if (colas.get(id_usuario) === actual) colas.delete(id_usuario);
  });
  return actual;
}

// Lee la base y une o saca a TODOS los sockets del usuario de la sala de viajes
// de la PyME, y le avisa por su sala personal (organizacion:permisos_actualizados).
// Se llama DESPUES del commit de: crear PyME, canjear, cambiar permisos,
// transferir (a los dos), sacar, irse, reasignacion del admin y dueño perezoso.
// Best-effort: sin io (scripts, tests unitarios) no hace nada; un error se
// loguea y no tira (el cambio ya esta commiteado; el REST se corta igual en el
// proximo pedido porque se lee de la base).
export function sincronizarSalasMiembro(io, id_usuario, id_organizacion) {
  if (!io) return Promise.resolve();
  return enCola(id_usuario, async () => {
    try {
      const acceso = await obtenerAcceso(id_organizacion, id_usuario);
      const sockets = io.in(salaUsuario(id_usuario));
      if (veViajes(acceso)) sockets.socketsJoin(salaViajesOrganizacion(id_organizacion));
      else sockets.socketsLeave(salaViajesOrganizacion(id_organizacion));
      io.to(salaUsuario(id_usuario)).emit(
        'organizacion:permisos_actualizados',
        acceso
          ? { id_organizacion, es_dueno: acceso.es_dueno, permisos: acceso.permisos }
          : { id_organizacion, miembro: false }
      );
    } catch (err) {
      console.error(`[salas] no se pudo sincronizar al usuario ${id_usuario} con la PyME ${id_organizacion}:`, err.message);
    }
  });
}

// Al conectarse un CLIENTE: une a la sala de viajes de cada PyME donde la base
// dice que puede verlos y, DESPUES de unir, RE-LEE una vez y saca lo que ya no
// corresponda. Cubre un cambio de permisos que se commitea entre la primera
// lectura y el join (su sincronizarSalasMiembro pudo correr antes de que este
// socket estuviera en la sala). `leerAcceso` se inyecta para el unit test.
export async function unirSalasPyme(socket, membresias, leerAcceso = obtenerAcceso) {
  const id_usuario = socket.data.usuario.id_usuario;
  const unidas = [];
  for (const { id_organizacion } of membresias) {
    if (veViajes(await leerAcceso(id_organizacion, id_usuario))) {
      socket.join(salaViajesOrganizacion(id_organizacion));
      unidas.push(id_organizacion);
    }
  }
  for (const id_organizacion of unidas) {
    if (!veViajes(await leerAcceso(id_organizacion, id_usuario))) {
      socket.leave(salaViajesOrganizacion(id_organizacion));
    }
  }
  return unidas.length;
}

// ─── Emision ─────────────────────────────────────────────────────────────────

// Eventos con PRECIO de un viaje interno (precio v2, Parte E): el payload
// completo va SOLO a la sala de viajes de la PyME y el chofer recibe otro sin
// precios por su sala personal. A viaje:{id} no se manda nada. Sin io (scripts)
// no hace nada.
export function emitirViajeInternoDividido(io, { id_organizacion, id_usuario_chofer }, evento, payloadPyme, payloadChofer) {
  if (!io) return;
  if (id_organizacion != null) io.to(salaViajesOrganizacion(id_organizacion)).emit(evento, payloadPyme);
  if (id_usuario_chofer != null && payloadChofer) io.to(salaUsuario(id_usuario_chofer)).emit(evento, payloadChofer);
  avisarEventoInterno(io, { id_organizacion, id_usuario_chofer }, evento, payloadPyme);
}

// Eventos del ciclo INTERNO: a la sala de viajes de la PyME, a la sala personal
// del chofer (por id_usuario, NO por id_conductor) y, si viene id_viaje, al room
// del viaje. Sin io (scripts) no hace nada.
export function emitirViajeInterno(io, { id_viaje, id_organizacion, id_usuario_chofer }, evento, payload) {
  if (!io) return;
  const salas = [];
  if (id_viaje != null) salas.push(`viaje:${id_viaje}`);
  if (id_organizacion != null) salas.push(salaViajesOrganizacion(id_organizacion));
  if (id_usuario_chofer != null) salas.push(salaUsuario(id_usuario_chofer));
  if (salas.length > 0) io.to(salas).emit(evento, payload);
  avisarEventoInterno(io, { id_organizacion, id_usuario_chofer }, evento, payload);
}

// ─── Observador de eventos (notificaciones push e historial de alertas) ─────
//
// Todo evento de un viaje de PyME que pasa por emitirViajeInterno /
// emitirViajeInternoDividido le llega tambien al observador que se registre
// (notificaciones.service, al arrancar en app.js). Los pocos eventos que se
// emiten directo (viaje:iniciado, alerta:desvio, alerta:parada) o que no son de
// socket (vinculo:cortado, timers de avisos) llaman a avisarEventoInterno a mano.
// destinos = { id_organizacion, id_usuario_chofer } del emit (el chofer puede no
// venir: el observador lo lee del viaje). Sin observador (tests, scripts) no hace
// nada; un error del observador NUNCA corta el flujo que emitio.
let observador = null;

export function observarEventosInternos(fn) {
  observador = typeof fn === 'function' ? fn : null;
}

export function avisarEventoInterno(io, destinos, evento, payload) {
  if (!observador) return;
  try {
    observador(io, destinos ?? {}, evento, payload ?? {});
  } catch (err) {
    console.error(`[salas] el observador de eventos fallo con ${evento}: ${err.message}`);
  }
}
