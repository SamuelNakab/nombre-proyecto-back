import prisma from '../config/prisma.js';
import {
  guardarCoordenada,
  obtenerUltimaCoordenada,
  actualizarAcumulado,
  calcularVelocidad,
  registrarPuntoMedicion,
} from '../services/gps.service.js';
import { procesarPingSalida } from '../services/salida-deteccion.service.js';
import { paradaDetectable } from '../services/salida-deteccion.js';
import { manejarDesvio } from '../services/desvio.service.js';
import { obtenerRutaPlaneada, calcularYGuardarRuta } from '../services/ruta.service.js';
import { verificarParadaSospechosa, distanciaMetros } from '../services/parada.service.js';
import { iniciarEmisorEta } from '../services/eta-emisor.js';
import {
  ESTADOS_EN_CURSO,
  ESTADOS_TERMINALES,
  ESTADOS_EN_PARADA_INTERNO,
} from '../services/estado-viaje.service.js';
import { salasDeViaje, salasTracking, salaViajesOrganizacion, avisarEventoInterno } from './salas.js';
import { precioEnVivo } from '../services/precio.service.js';
import { relimpiarSiCerrado } from '../services/cancelacion.service.js';
import { reportarError } from '../config/sentry.js';
import { radioConfirmacionMetros } from '../services/config-publica.js';
import redis from '../config/redis.js';

export function registrarHandlersGPS(socket, io) {
  socket.on('conductor:ubicacion', async (data) => {
    // Antes de leer el estado: si el viaje se limpia (cancela / cierra) DESPUES
    // de este instante, las escrituras de este ping se re-limpian al final.
    const inicioPing = Date.now();
    try {
      const { id_viaje, lat, lng, timestamp } = data ?? {};

      if (socket.data.usuario.rol !== 'CONDUCTOR') {
        socket.emit('error', { error: 'Solo conductores pueden enviar GPS' });
        return;
      }

      if (
        id_viaje == null || lat == null || lng == null || timestamp == null ||
        typeof lat !== 'number' || typeof lng !== 'number' || typeof timestamp !== 'number'
      ) {
        socket.emit('error', { error: 'Datos GPS invalidos' });
        return;
      }

      // Rango geografico valido: lat [-90, 90], lng [-180, 180]. Corre ANTES
      // de tocar Redis o calcular distancia, asi un ping fuera de rango (ej.
      // lat=200) no se guarda en gps:{id}:ultima ni contamina el acumulado.
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        socket.emit('error', { error: 'Coordenadas fuera de rango' });
        return;
      }

      const viaje = await prisma.viaje.findUnique({
        where: { id_viaje },
        // orderBy para que paradas[0] sea el ORIGEN (orden 1), que es contra lo
        // que se mide la llegada. verificarParadaSospechosa usa .some(), asi
        // que el orden no la afecta.
        include: { paradas: { orderBy: { orden: 'asc' } } },
      });

      // B-003: solo el conductor ASIGNADO puede enviar pings de este viaje.
      // Otro conductor autenticado no puede falsificar posicion/distancia ni
      // disparar alertas en un viaje ajeno. id_conductor se cachea en
      // socket.data al conectar (unirseARoomsDisponibles, ver sockets/index.js);
      // fallback a query si no esta (ej. ping antes de terminar el join).
      let id_conductor = socket.data.id_conductor;
      if (id_conductor == null) {
        const conductor = await prisma.conductor.findUnique({
          where: { id_usuario: socket.data.usuario.id_usuario },
        });
        if (conductor) {
          id_conductor = conductor.id_conductor;
          socket.data.id_conductor = id_conductor;
        }
      }
      if (!viaje || id_conductor == null || viaje.id_conductor !== id_conductor) {
        socket.emit('error', { error: 'No autorizado para este viaje' });
        return;
      }

      // Un viaje terminado (FINALIZADO, CANCELADO, RECHAZADO, VENCIDO) ignora el
      // ping en silencio, como siempre.
      if (ESTADOS_TERMINALES.includes(viaje.estado)) return;

      // El viaje debe estar iniciado con el boton "Iniciar viaje" (legacy: POST
      // /api/viajes/:id/iniciar; PyME: POST /api/choferes/viajes/:id/iniciar).
      // WHITELIST de estados en curso: un ping de un viaje que todavia no arranco
      // (BUSCANDO_CONDUCTOR, RESERVADO_POR_EMPRESA, CONDUCTOR_ASIGNADO, ASIGNADO,
      // CONFIRMADO) se rechaza SIN ningun efecto secundario: no toca Redis
      // (ultima/acumulado/historial), no emite mapa:actualizar, no arranca el ETA.
      // El flujo correcto del mobile es: boton → 200 → recien ahi arrancar el GPS.
      if (!ESTADOS_EN_CURSO.includes(viaje.estado)) {
        socket.emit('error', { error: 'El viaje no fue iniciado' });
        return;
      }

      // viaje:{id} y, si es de una PyME, organizacion:{id}: la PyME sigue el
      // tracking de todos sus viajes por su sala (por eso los payloads llevan
      // id_viaje).
      const salas = salasDeViaje(viaje);
      // ETA, desvios y ruta recalculada: tambien al chofer (pedido de mobile #5).
      // Quien manda el ping ES el chofer asignado (chequeado arriba).
      const salasConChofer = salasTracking(viaje, socket.data.usuario.id_usuario);
      // Para las alertas de la PyME (historial + push): solo viajes internos.
      const contextoPyme =
        viaje.id_organizacion !== null
          ? { id_organizacion: viaje.id_organizacion, id_usuario_chofer: socket.data.usuario.id_usuario }
          : null;

      // LLEGADA AL ORIGEN — la senial de la que sale la puntualidad.
      //
      // La confirmacion de la primera parada NO sirve para esto: confirmarParada
      // exige EN_RUTA o DESCARGANDO, asi que el origen recien se puede confirmar
      // DESPUES de cargar y salir. Llega tarde por construccion.
      //
      // Asi que se toma el PRIMER ping que cae dentro del radio del origen
      // mientras el viaje sigue yendo hacia alla. Si nunca llega ninguno (sin
      // señal, GPS apagado), el paso a CARGANDO lo rellena como respaldo de
      // ultimo recurso (ver cambiarEstado en viajes.controller).
      //
      // NO es un estado nuevo ni una fila del historial: es un evento de GPS,
      // no una transicion formal.
      if (viaje.estado === 'EN_CAMINO_A_ORIGEN' && viaje.fecha_llegada_origen === null) {
        const origen = viaje.paradas[0];
        const radio_metros = radioConfirmacionMetros();

        if (origen && distanciaMetros(lat, lng, origen) <= radio_metros) {
          // Hora del SERVIDOR, no el timestamp del ping: el ping lo manda el
          // celular y es falsificable, y esto alimenta una metrica de desempeño
          // del conductor. confirmarParada usa hora de servidor por lo mismo.
          //
          // updateMany con fecha_llegada_origen null en el WHERE: dos pings
          // concurrentes no se pisan, gana el primero. Mismo patron de guard
          // atomico que reservar/asignar/liberarReserva.
          await prisma.viaje.updateMany({
            where: { id_viaje, fecha_llegada_origen: null },
            data: { fecha_llegada_origen: new Date() },
          });
        }
      }

      const anterior = await obtenerUltimaCoordenada(id_viaje);
      await guardarCoordenada(id_viaje, lat, lng, timestamp);
      const acumulado = await actualizarAcumulado(id_viaje, lat, lng, timestamp);

      const velocidad_kmh = anterior
        ? calcularVelocidad(anterior.lat, anterior.lng, anterior.timestamp, lat, lng, timestamp)
        : 0;

      // El viaje se cancelo / cerro mientras este ping estaba en vuelo (el estado
      // se valido arriba, antes de las escrituras): la limpieza ya corrio, asi que
      // las keys que acabamos de escribir quedarian huerfanas. Re-limpiar y cortar
      // sin arrancar el ETA ni emitir.
      if (await relimpiarSiCerrado(id_viaje, inicioPing)) return;

      // Tarea 5, solo viajes INTERNOS. Usa las paradas que ya trajo el findUnique
      // de arriba: CERO queries nuevas por ping.
      //   - Puntos de medicion (Redis): para cortar el precio real en un
      //     instante anterior al ultimo ping (salida detectada, hora prevista).
      //   - Deteccion de salida de la parada ACTUAL, si ya se confirmo la llegada
      //     y el viaje esta en ella (CARGANDO / DESCARGANDO). Estado en Redis;
      //     escribe en la DB solo al detectar (una vez por parada). No cierra
      //     nada: avisa. Nunca tira.
      if (viaje.id_organizacion !== null) {
        await registrarPuntoMedicion(id_viaje, timestamp, acumulado);
        if (ESTADOS_EN_PARADA_INTERNO.includes(viaje.estado)) {
          const abierta = viaje.paradas.find((p) => p.llegada_real && !p.salida_real);
          if (paradaDetectable(abierta)) {
            await procesarPingSalida(io, viaje, abierta, { lat, lng, timestamp });
          }
        }
      }

      // El viaje tiene GPS activo: arrancamos el emisor periodico de ETA
      // (idempotente — si ya corre, no hace nada). Se detiene al cerrar/cancelar.
      iniciarEmisorEta(io, id_viaje, salasConChofer);

      io.to(salas).emit('mapa:actualizar', {
        id_viaje,
        lat,
        lng,
        timestamp,
        velocidad_kmh: Math.round(velocidad_kmh),
      });

      if (timestamp % 60000 < 16000) {
        // La MISMA funcion que GET costo-acumulado (precio.service): v1 o v2
        // segun version_precio. Antes la formula estaba inline aca y en MIXTO
        // cobraba el tiempo total Y la distancia total. Sin queries: la fila y
        // las paradas vienen del findUnique de arriba y el acumulado se acaba de
        // escribir.
        const costo = precioEnVivo(viaje, acumulado, new Date());
        // Viaje interno: SOLO a la sala de la PyME (el chofer no ve precios y
        // nadie entra a viaje:{id} de un interno). Legacy: viaje:{id}.
        const salasCosto = viaje.id_organizacion !== null ? [salaViajesOrganizacion(viaje.id_organizacion)] : salas;
        io.to(salasCosto).emit('costo:actualizar', { id_viaje, ...costo });
      }

      // La ruta planeada se calcula al crear el viaje. Fallback para viajes
      // viejos (creados antes de este cambio) o cuya ruta fallo en la creacion.
      let ruta = await obtenerRutaPlaneada(id_viaje);
      if (!ruta) {
        console.warn(`[gps.socket] viaje ${id_viaje} sin ruta en Redis — recalculando como fallback`);
        try {
          ruta = await calcularYGuardarRuta(id_viaje);
        } catch (e) {
          console.error(`[gps.socket] fallback de ruta fallo para viaje ${id_viaje}:`, e.message);
          ruta = null;
        }
      }

      if (viaje.estado === 'EN_RUTA') {
        // Deteccion de desvio + recalculo de ruta (2 pings consecutivos
        // desviados con cooldown). Lee/escribe la ruta vigente en Redis.
        if (ruta) {
          await manejarDesvio(io, id_viaje, lat, lng, ruta, salasConChofer, contextoPyme);
        }

        const parada_result = await verificarParadaSospechosa(
          id_viaje, viaje.zona, velocidad_kmh, lat, lng, viaje.paradas
        );
        if (parada_result.sospechosa) {
          io.to(salas).emit('alerta:parada', {
            id_viaje,
            minutos_detenido: parada_result.minutos_detenido,
            mensaje: `El conductor lleva ${parada_result.minutos_detenido} minutos detenido`,
          });          // Una alerta (historial + push) por episodio: la marca dura hasta que
          // se vuelve a mover (verificarParadaSospechosa la borra) o 1 h.
          if (contextoPyme) {
            const primera = await redis.set(`gps:${id_viaje}:parada_alertada`, '1', 'EX', 3600, 'NX');
            if (primera === 'OK') {
              avisarEventoInterno(io, contextoPyme, 'alerta:parada', {
                id_viaje,
                id_organizacion: viaje.id_organizacion,
                minutos_detenido: parada_result.minutos_detenido,
              });
            }
          }
        }
      }

      // Segundo chequeo al final: si el cierre llego durante el resto del handler
      // (ruta de fallback, desvio, emisor de ETA recien arrancado), lo mismo.
      await relimpiarSiCerrado(id_viaje, inicioPing);
    } catch (err) {
      console.error('[gps.socket] Error en conductor:ubicacion:', err);
      reportarError(err, { contexto: 'socket:conductor:ubicacion', usuario: socket.data.usuario });
      socket.emit('error', { error: 'Error interno al procesar ubicacion' });
    }
  });
}
