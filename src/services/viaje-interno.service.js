// Ciclo del viaje INTERNO (Paso 2): la PyME asigna el viaje a un chofer
// vinculado, el chofer confirma (eligiendo vehiculo) o rechaza, lo inicia en el
// origen y lo ejecuta. Tabla de transiciones: TRANSICIONES_INTERNO en
// estado-viaje.service.js.
//
// PATRON DE ESCRITURA de toda accion que cambia el estado:
//   1. Lectura previa -> los 400 descriptivos del caso secuencial (estado
//      invalido, ventana, distancia, vehiculo...).
//   2. $transaction: updateMany CONDICIONADO al estado esperado (y al chofer, y
//      a la fecha cuando importa). count === 0 -> 409: otro camino se adelanto.
//      Ese update toma el lock de la fila; lo que puede haber cambiado otra
//      transaccion (el vinculo) se re-valida DESPUES, en la misma tx, y si
//      falla se tira -> rollback.
//
// CONDICIONES ESPECIALES: el ciclo interno NO las tiene (pedido del front
// 20-10-2026). No se piden, no se validan (crear, confirmar, reasignar, editar,
// series) y no se devuelven. Las filas de condicion_requerida de viajes viejos
// quedan en la base sin uso; las condiciones del VEHICULO son del marketplace.
//   3. Fuera de la tx: historial (regla vigente: un fallo del historial no
//      revierte el cambio de estado), timers, Redis y eventos.
//
// El vinculo PyME-chofer se bloquea (SELECT ... FOR UPDATE) en crear y
// reasignar; desvincular toma el mismo lock con su updateMany, asi que no se
// puede crear o reasignar un viaje contra un vinculo que se esta cortando. El
// orden de locks es siempre vinculo -> viaje: no hay deadlock posible.
import { Prisma } from '@prisma/client';
import prisma from '../config/prisma.js';
import { configPrecio } from '../config/precio.js';
import { ErrorNegocio } from './error-negocio.js';
import { OPCIONES_TX, exigirPymeOperativa } from './organizacion.service.js';
import { resolverParadas } from './lugar.service.js';
import { paradaVistaChofer, paradaVistaPyme } from './vista-parada.js';
import {
  estimarPrecioInterno,
  precioV2DesdeRecorrido,
  peajesGoogleDeViaje,
  columnasPrecioV2,
  exigirDatosPrecio,
  facturaAPorDefecto,
  filaHistorial,
  registrarHistorialPrecio,
  serializarEstimacionPrecio,
  versionActiva,
  SELECT_PARADAS_PRECIO,
} from './precio.service.js';
import { declaradosDe, CAMPOS_DECLARADOS } from './precio-entradas.js';
import { viajeVistaChofer, resumenVistaChofer } from './vista-chofer.js';
import { precioPagadoPendiente, serializarPrecioPagado } from './precio-pagado-reglas.js';
import { medicionesHasta, ultimaPosicion } from './gps.service.js';
import { clasificarZona } from './zona.service.js';
import {
  columnasEstimadasViaje,
  columnasEstimadasParada,
  conEstimacionPorParada,
} from './estimacion.service.js';
import { escribirRealesInterno, guardarMedicionParcial } from './medicion-real.service.js';
import { cerrarViajeInterno } from './cierre.service.js';
import { elegirSalidaReal } from './cierre-plan.js';
import { configCierre, cierreManualDesde, momentoCierreAutomatico, llegoALaUltima } from './cierre-fechas.js';
import { ponerAlDia, cerrarSiCorresponde, reprogramarCierres } from './cierre-automatico.service.js';
import { recalcularEtaInmediato } from './eta-emisor.js';
import { guardarRutaPlaneada, obtenerRutaPlaneada } from './ruta.service.js';
import { registrarCambioEstado, INCLUDE_HISTORIAL } from './historial-estado.service.js';
import {
  validarTransicion,
  ESTADOS_TERMINALES,
  ESTADOS_EN_CURSO,
  ESTADOS_CURSO_INTERNO,
  ESTADOS_PRE_INICIO_INTERNO,
  ESTADOS_EN_PARADA_INTERNO,
  ORIGEN_HISTORIAL,
} from './estado-viaje.service.js';
import {
  esViajeVencido,
  programarVencimientoInterno,
  cancelarAvisoVencimiento,
  vencerSiCorresponde,
} from './vencimiento.service.js';
import { limpiarViajeActivo } from './cancelacion.service.js';
import { distanciaMetros } from './parada.service.js';
import {
  configVentana,
  evaluarVentanaInicio,
  aperturaVentanaInicio,
  finVentanaInicio,
  fechaProgramadaLimiteVencimiento,
  ventanaInicioDespuesMinutos,
  ventanaInicioDelViaje,
  horaLocal,
} from './ventana-inicio.js';
import {
  horasAMinutos,
  calcularMetricasViaje,
  bloqueTiempos,
  paradasConTiempos,
} from './duracion.service.js';
import { paradasParaCrear, faltantesContenido, mensajeFaltantes } from './viaje-validacion.js';
import { emitirViajeInterno, emitirViajeInternoDividido, salasDeViaje, salasTracking, avisarEventoInterno } from '../sockets/salas.js';
import { radioConfirmacionMetros } from './config-publica.js';

// ─── Constantes ──────────────────────────────────────────────────────────────

export const ESTADOS_INTERNOS = [
  'ASIGNADO',
  'CONFIRMADO',
  'CARGANDO',
  'EN_RUTA',
  'DESCARGANDO',
  'FINALIZADO',
  'CANCELADO',
  'RECHAZADO',
  'VENCIDO',
];

const NO_FINALES = ESTADOS_INTERNOS.filter((e) => !ESTADOS_TERMINALES.includes(e));

// Filtros por grupo de las listas. La PyME y el chofer ven grupos distintos.
export const GRUPOS_PYME = {
  activos: NO_FINALES,
  en_curso: ESTADOS_CURSO_INTERNO,
  historial: ESTADOS_TERMINALES,
};
export const GRUPOS_CHOFER = {
  asignados: ['ASIGNADO'],
  confirmados: ['CONFIRMADO'],
  en_curso: ESTADOS_CURSO_INTERNO,
  historial: ESTADOS_TERMINALES,
};

// El include de todo lo que devuelve un viaje interno (listas y detalle). Trae
// el lugar guardado de cada parada para la PyME; serializarViajeChofer lo saca
// (el chofer nunca ve el nombre del lugar, ver vista-parada.js).
export const INCLUDE_VIAJE_INTERNO = {
  paradas: {
    orderBy: { orden: 'asc' },
    include: { lugar: { select: { id_lugar: true, nombre: true, activo: true } } },
  },
  organizacion: { select: { id_organizacion: true, nombre: true, cuit: true } },
  creador: { select: { id_usuario: true, nombre: true, apellido: true } },
  conductor: {
    select: {
      id_conductor: true,
      usuario: { select: { id_usuario: true, nombre: true, apellido: true, telefono: true } },
    },
  },
  vehiculo: {
    select: {
      id_vehiculo: true,
      patente: true,
      marca: true,
      modelo: true,
      anio: true,
      color: true,
      tipo_vehiculo: true,
    },
  },
  ...INCLUDE_HISTORIAL,
};

// Lo que lee la PyME: lo mismo + el feedback del precio pagado (Parte D). El
// chofer NUNCA lo lee (no se incluye en sus lecturas).
// _count.alertas: cuantas alertas tiene el viaje en el historial de la PyME
// (alertas_count en la lista y el detalle; solo la PyME, el chofer no las ve).
export const INCLUDE_VIAJE_PYME = { ...INCLUDE_VIAJE_INTERNO, precio_pagado: true, _count: { select: { alertas: true } } };

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Los vehiculos que cuentan son los PROPIOS del chofer (Vehiculo.id_conductor).
// La flota de las empresas de logistica donde trabaje (conductor_vehiculos) es
// de otra organizacion y no cuenta. Vehiculo no tiene columna `activo`: el
// borrado es fisico y esta bloqueado mientras el vehiculo tenga un viaje no
// final, asi que "activo" = que exista.
const contarVehiculosPropios = (id_conductor) => prisma.vehiculo.count({ where: { id_conductor } });

export { exigirPymeOperativa };

export async function conductorDe(id_usuario) {
  const conductor = await prisma.conductor.findUnique({
    where: { id_usuario },
    select: { id_conductor: true },
  });
  if (!conductor) throw new ErrorNegocio(400, 'El usuario no tiene perfil de conductor');
  return conductor.id_conductor;
}

// El chofer puede recibir este viaje: vinculo ACTIVO con la PyME y al menos un
// vehiculo propio (con el que despues confirma). Las mismas validaciones al
// crear y reasignar (y una vez por serie). Sin condiciones: el ciclo interno no
// las tiene.
export async function validarChoferAsignable(id_organizacion, id_conductor) {
  const vinculo = await prisma.vinculoChofer.findFirst({
    where: { id_organizacion, id_conductor, activo: true },
    select: { id_vinculo: true },
  });
  if (!vinculo) throw new ErrorNegocio(400, 'El chofer no esta vinculado a esta PyME');

  if ((await contarVehiculosPropios(id_conductor)) === 0) {
    throw new ErrorNegocio(400, 'El chofer no tiene vehiculos propios registrados');
  }
}

// Lock del vinculo ACTIVO (FOR UPDATE). Devuelve su metodo de cobro, o null si
// ya no esta activo (lo cortaron entre la validacion previa y la tx).
export async function bloquearVinculoActivo(tx, id_organizacion, id_conductor) {
  const filas = await tx.$queryRaw`
    SELECT id_vinculo, metodo_cobro::text AS metodo_cobro
    FROM vinculos_chofer
    WHERE id_organizacion = ${id_organizacion} AND id_conductor = ${id_conductor} AND activo = true
    ORDER BY id_vinculo
    LIMIT 1
    FOR UPDATE`;
  return filas[0] ?? null;
}

// Lock de la fila del viaje dentro de la tx; devuelve el estado REAL al momento
// del lock (para saber si la transicion genera fila de historial).
async function bloquearViaje(tx, id_viaje) {
  const filas = await tx.$queryRaw`
    SELECT estado::text AS estado FROM viajes WHERE id_viaje = ${id_viaje} FOR UPDATE`;
  return filas[0]?.estado ?? null;
}

export async function transaccion(fn) {
  return prisma.$transaction(fn, OPCIONES_TX);
}

// Se tira adentro de la tx cuando el updateMany condicionado no matcheo.
const conflicto = (mensaje = 'El viaje cambio de estado mientras se procesaba tu pedido: volve a cargarlo') =>
  new ErrorNegocio(409, mensaje);

function mensajeEstado(accion, estado) {
  return `No se puede ${accion} un viaje en estado ${estado}`;
}

// Un viaje FINALIZADO, segun quien lo cerro (Tarea 5).
const MENSAJE_CERRADO = {
  CHOFER: 'El viaje ya fue cerrado por el chofer',
  ORGANIZACION: 'El viaje ya fue cerrado por la empresa',
  AUTOMATICO: 'El viaje ya fue cerrado automaticamente',
};
const mensajeYaCerrado = (cerrado_por) => MENSAJE_CERRADO[cerrado_por] ?? 'El viaje ya fue finalizado';

// El chofer accionando sobre un viaje que cerro OTRO (la empresa o el
// automatico): 409 con el motivo. Los cerrados por el mismo chofer siguen con
// sus 400 de siempre.
function exigirNoCerradoPorOtro(viaje) {
  if (viaje?.estado === 'FINALIZADO' && ['ORGANIZACION', 'AUTOMATICO'].includes(viaje.cerrado_por)) {
    throw new ErrorNegocio(409, mensajeYaCerrado(viaje.cerrado_por));
  }
}

// La accion perdio la carrera (count 0 en la tx): si fue contra un cierre, el
// 409 dice quien lo cerro; si no, el conflicto generico.
async function conflictoTrasCarrera(id_viaje) {
  const v = await prisma.viaje.findUnique({ where: { id_viaje }, select: { estado: true, cerrado_por: true } });
  if (v?.estado === 'FINALIZADO') return new ErrorNegocio(409, mensajeYaCerrado(v.cerrado_por));
  return conflicto();
}

// Para POST /api/viajes/:id/confirmar-parada de un viaje interno (Tarea 5): el
// chequeo perezoso del cierre automatico y el 409 si ya lo cerro la empresa o el
// automatico. Va despues del 403 y antes de las validaciones de la parada.
export async function exigirViajeAbiertoChofer(io, id_viaje) {
  await cerrarSiCorresponde(io, { id_viaje });
  const v = await prisma.viaje.findUnique({ where: { id_viaje }, select: { estado: true, cerrado_por: true } });
  exigirNoCerradoPorOtro(v);
}

export async function guardarRutaSinTirar(id_viaje, polilinea) {
  try {
    return await guardarRutaPlaneada(id_viaje, polilinea);
  } catch (err) {
    console.error(`[viaje-interno] No se pudo guardar la ruta del viaje ${id_viaje}:`, err.message);
    return null;
  }
}

const HORA_MS = 3_600_000;

const remitoUrl = (id_viaje) => `${process.env.R2_PUBLIC_URL}/remitos/${id_viaje}.pdf`;

// ─── Serializacion ───────────────────────────────────────────────────────────

// Lo que devuelven las listas y el detalle. La fila cruda + los campos
// calculados en el read (mismos que los canales legacy): duracion_estimada (el
// TOTAL, manejo + peon), las cinco metricas (puntualidad incluida, que pisa a la
// columna MUERTA del mismo nombre), vencido, los bloques estimado / real y, en
// cada parada, sus tiempos en minutos (ver duracion.service).
//
// DOS vistas (Paso 4): la PyME ve el lugar guardado de cada parada (su nombre
// actual); el chofer NO: sus paradas salen sin lugar ni id_lugar.
// Bloque `cierre` (Tarea 5): quien cerro, si quedo incompleto, desde cuando la
// PyME puede finalizar a mano (y por que) y cuando se cierra solo. Los campos
// "en vivo" (cierre manual, cierre automatico) son null fuera de curso.
function bloqueCierre(viaje) {
  const cfg = configCierre();
  const enCurso = ESTADOS_CURSO_INTERNO.includes(viaje.estado);
  const manual = enCurso ? cierreManualDesde(viaje.paradas, cfg) : null;
  const habilitado = Boolean(manual?.desde) && manual.desde.getTime() <= Date.now();
  return {
    cerrado_por: viaje.cerrado_por ?? null,
    incompleto: viaje.estado === 'FINALIZADO' && viaje.paradas.some((p) => p.no_visitada === true),
    cierre_manual_desde: manual?.desde ?? null,
    cierre_manual_habilitado: habilitado,
    motivo_habilitacion: habilitado ? manual.motivo : null,
    hora_prevista_fin: manual?.hora_prevista_fin ?? null,
    salida_detectada: manual?.salida_detectada ?? null,
    cierre_automatico_en: enCurso && viaje.fecha_inicio ? momentoCierreAutomatico(viaje, cfg) : null,
    fecha_corte_precio: viaje.fecha_corte_precio ?? null,
  };
}

function serializarViaje(viaje, vistaParada) {
  // condiciones_req no viene en INCLUDE_VIAJE_INTERNO: el ciclo interno no tiene
  // condiciones y no se devuelven.
  const { conductor, ...resto } = viaje;
  const terminado = ESTADOS_TERMINALES.includes(viaje.estado);
  return {
    ...resto,
    paradas: paradasConTiempos(viaje.paradas, { terminado }).map(vistaParada),
    ...bloqueTiempos(viaje),
    conductor: conductor
      ? {
          id_conductor: conductor.id_conductor,
          id_usuario: conductor.usuario.id_usuario,
          nombre: conductor.usuario.nombre,
          apellido: conductor.usuario.apellido,
          telefono: conductor.usuario.telefono,
        }
      : null,
    duracion_estimada: horasAMinutos(viaje.duracion_estimada_horas),
    ...calcularMetricasViaje(viaje),
    vencido: esViajeVencido(viaje),
    ...ventanaInicioDelViaje(viaje.fecha_programada),
    cierre: bloqueCierre(viaje),
    remito_url: viaje.estado === 'FINALIZADO' ? remitoUrl(viaje.id_viaje) : null,
  };
}

// La PyME ve todo, mas el feedback del precio pagado: precio_pagado (objeto o
// null) y precio_pagado_pendiente (FINALIZADO, dentro de la ventana y sin
// feedback). El viaje tiene que venir con INCLUDE_VIAJE_PYME (precioPagadoPendiente
// TIRA si falta la relacion).
export function serializarViajePyme(viaje) {
  const { precio_pagado, _count, ...sinFeedback } = viaje;
  return {
    ...serializarViaje(sinFeedback, paradaVistaPyme),
    alertas_count: _count?.alertas ?? 0,
    precio_pagado: serializarPrecioPagado(precio_pagado ?? null),
    precio_pagado_pendiente: precioPagadoPendiente(viaje, new Date(), configPrecio().FEEDBACK_PRECIO_EDICION_DIAS),
  };
}

// El chofer: LISTA BLANCA (vista-chofer.js). Sin precios, peajes ni tarifas, y
// sin datos personales de otros usuarios.
export const serializarViajeChofer = (viaje) => viajeVistaChofer(serializarViaje(viaje, paradaVistaChofer));

// Payload compacto de los eventos de socket. Lo reciben la PyME Y el chofer en
// el MISMO emit: las paradas van con campos EXPLICITOS y NUNCA con el lugar
// guardado (el chofer no ve su nombre). La PyME lo ve por REST.
export function resumenViaje(viaje) {
  return {
    id_viaje: viaje.id_viaje,
    id_organizacion: viaje.id_organizacion,
    organizacion: viaje.organizacion
      ? { id_organizacion: viaje.organizacion.id_organizacion, nombre: viaje.organizacion.nombre }
      : null,
    estado: viaje.estado,
    fecha_programada: viaje.fecha_programada,
    ...ventanaInicioDelViaje(viaje.fecha_programada),
    // Solo para la PyME: al chofer le llega resumenVistaChofer (sin precios).
    precio_estimado: viaje.precio_estimado,
    precio_estimado_min: viaje.precio_estimado_min ?? null,
    precio_estimado_max: viaje.precio_estimado_max ?? null,
    motivo: viaje.motivo ?? null,
    descripcion: viaje.descripcion,
    id_serie: viaje.id_serie ?? null,
    paradas: viaje.paradas.map((p) => ({
      id_parada: p.id_parada,
      orden: p.orden,
      direccion: p.direccion,
      latitud: p.latitud,
      longitud: p.longitud,
    })),
  };
}

export const leerViaje = (id_viaje) =>
  prisma.viaje.findUnique({ where: { id_viaje }, include: INCLUDE_VIAJE_PYME });

// Eventos con el resumen del viaje: completo a la sala de la PyME, sin precios al
// chofer. Nada a viaje:{id} (en un viaje interno nadie entra a esa sala).
function emitirResumen(io, viaje, evento, extra = {}, id_usuario_chofer = destinosDe(viaje).id_usuario_chofer) {
  const resumen = { ...resumenViaje(viaje), ...extra };
  emitirViajeInternoDividido(
    io,
    { id_organizacion: viaje.id_organizacion, id_usuario_chofer },
    evento,
    resumen,
    resumenVistaChofer(resumen)
  );
}

const destinosDe = (viaje) => ({
  id_viaje: viaje.id_viaje,
  id_organizacion: viaje.id_organizacion,
  id_usuario_chofer: viaje.conductor?.usuario?.id_usuario ?? viaje.conductor?.id_usuario ?? null,
});

// ─── Lecturas ────────────────────────────────────────────────────────────────

function filtroEstado({ estado, grupo }, grupos) {
  if (estado) return { estado };
  if (grupo) return { estado: { in: grupos[grupo] } };
  return {};
}

// La PyME ve TODOS los viajes de su organizacion (scoping por id_organizacion,
// nunca por usuario). Antes de leer, chequeo perezoso de vencimiento.
export async function listarViajesOrganizacion(io, id_organizacion, filtros = {}) {
  await ponerAlDia(io, { id_organizacion });
  const viajes = await prisma.viaje.findMany({
    where: { id_organizacion, ...filtroEstado(filtros, GRUPOS_PYME) },
    include: INCLUDE_VIAJE_PYME,
    orderBy: [{ fecha_programada: 'desc' }, { id_viaje: 'desc' }],
  });
  return viajes.map(serializarViajePyme);
}

// Un viaje de OTRA PyME da 404, igual que uno que no existe: no se filtran ids.
async function viajeDeOrganizacion(id_organizacion, id_viaje, include = INCLUDE_VIAJE_PYME) {
  const viaje = await prisma.viaje.findFirst({ where: { id_viaje, id_organizacion }, include });
  if (!viaje) throw new ErrorNegocio(404, 'Viaje no encontrado');
  return viaje;
}

export async function obtenerViajeOrganizacion(io, id_organizacion, id_viaje) {
  await ponerAlDia(io, { id_viaje, id_organizacion });
  const viaje = await viajeDeOrganizacion(id_organizacion, id_viaje);
  const [ruta_planeada, ultima_posicion] = await Promise.all([
    obtenerRutaPlaneada(id_viaje),
    ESTADOS_EN_CURSO.includes(viaje.estado) ? ultimaPosicion(id_viaje) : null,
  ]);
  return { ...serializarViajePyme(viaje), ruta_planeada, ultima_posicion };
}

// El chofer ve SOLO sus viajes internos, de todas sus PyMEs, cada uno con el
// nombre de la PyME (organizacion.nombre).
export async function listarViajesChofer(io, id_usuario, filtros = {}) {
  const id_conductor = await conductorDe(id_usuario);
  await ponerAlDia(io, { id_conductor });
  const viajes = await prisma.viaje.findMany({
    where: {
      id_conductor,
      id_organizacion: { not: null },
      ...filtroEstado(filtros, GRUPOS_CHOFER),
    },
    include: INCLUDE_VIAJE_INTERNO,
    orderBy: [{ fecha_programada: 'asc' }, { id_viaje: 'asc' }],
  });
  return viajes.map(serializarViajeChofer);
}

async function viajeDeChofer(id_conductor, id_viaje, include = INCLUDE_VIAJE_INTERNO) {
  const viaje = await prisma.viaje.findFirst({
    where: { id_viaje, id_conductor, id_organizacion: { not: null } },
    include,
  });
  if (!viaje) throw new ErrorNegocio(404, 'Viaje no encontrado');
  return viaje;
}

export async function obtenerViajeChofer(io, id_usuario, id_viaje) {
  const id_conductor = await conductorDe(id_usuario);
  await ponerAlDia(io, { id_viaje, id_conductor });
  const viaje = await viajeDeChofer(id_conductor, id_viaje);
  return { ...serializarViajeChofer(viaje), ruta_planeada: await obtenerRutaPlaneada(id_viaje) };
}

export async function remitoOrganizacion(id_organizacion, id_viaje) {
  const viaje = await viajeDeOrganizacion(id_organizacion, id_viaje, {});
  if (viaje.estado !== 'FINALIZADO') {
    throw new ErrorNegocio(400, 'El remito solo esta disponible para viajes finalizados');
  }
  return { remito_url: remitoUrl(id_viaje) };
}

export async function viajeParaCostoAcumulado(id_organizacion, id_viaje) {
  return viajeDeOrganizacion(id_organizacion, id_viaje, {
    paradas: { select: SELECT_PARADAS_PRECIO },
  });
}

// ─── Crear ───────────────────────────────────────────────────────────────────

export async function crearViajeInterno({ io, id_organizacion, id_usuario, datos }) {
  const { id_conductor, fecha_programada, motivo, descripcion } = datos;

  await exigirPymeOperativa(id_organizacion);

  // id_cliente es NOT NULL en el schema: el ancla es el Cliente del creador.
  const cliente = await prisma.cliente.findUnique({
    where: { id_usuario },
    select: { id_cliente: true },
  });
  if (!cliente) throw new ErrorNegocio(400, 'El usuario no tiene perfil de cliente');

  await validarChoferAsignable(id_organizacion, id_conductor);

  // Paradas { id_lugar } -> copia de direccion y coordenadas del lugar (400 si
  // no existe, es de otra PyME o esta borrado).
  const paradas = await resolverParadas(id_organizacion, datos.paradas);

  // Precio v2: lo declarado por la PyME (null = no declarado) y sus reglas sobre
  // las paradas ya resueltas (el acceso de un lugar se copio en el snapshot).
  const declarados = declaradosDe(datos);
  exigirDatosPrecio({ ...declarados, paradas });

  // Precio v2, duracion (manejo + peon) y ruta: UNA estimacion. Fuera de la tx y
  // ANTES de escribir nada: llama a Google. Si los tramos fallan, ErrorMaps (503,
  // o 400 si no hay ruta posible) y no se crea nada. Los peajes (UNA llamada
  // Enterprise, en paralelo, o el cache de un estimar-precio previo) nunca
  // bloquean: si fallan, el viaje se crea sin peajes de Google.
  const { zona, recorrido, precio, peajes } = await estimarPrecioInterno({
    paradas,
    fecha_programada,
    declarados,
    facturaAOrganizacion: await facturaAPorDefecto(id_organizacion),
  });

  const { id_viaje } = await transaccion(async (tx) => {
    const vinculo = await bloquearVinculoActivo(tx, id_organizacion, id_conductor);
    if (!vinculo) throw new ErrorNegocio(400, 'El chofer no esta vinculado a esta PyME');

    return tx.viaje.create({
      data: {
        estado: 'ASIGNADO',
        id_organizacion,
        id_creador: id_usuario,
        id_cliente: cliente.id_cliente,
        id_conductor,
        metodo_cobro: vinculo.metodo_cobro,
        fecha_programada: new Date(fecha_programada),
        motivo,
        descripcion,
        ...columnasPrecioV2(precio, zona, declarados),
        ...columnasEstimadasViaje(recorrido.totales),
        paradas: { create: conEstimacionPorParada(paradasParaCrear(paradas), recorrido, peajes.tramos) },
      },
      select: { id_viaje: true },
    });
  });

  await registrarCambioEstado({
    id_viaje,
    estado: 'ASIGNADO',
    id_usuario,
    origen: ORIGEN_HISTORIAL.PYME,
  });
  await registrarHistorialPrecio(filaHistorial({ id_viaje, motivo: 'CREAR', id_usuario }, precio));

  // Ruta planeada: la polilinea de los tramos de la estimacion (sin otra
  // llamada a Google). Si Redis falla el viaje ya existe: se loguea y la ruta
  // se recalcula en el primer ping GPS (fallback de gps.socket).
  const ruta_planeada = await guardarRutaSinTirar(id_viaje, recorrido.polilinea);

  programarVencimientoInterno(io, id_viaje, new Date(fecha_programada));

  const viaje = await leerViaje(id_viaje);
  emitirResumen(io, viaje, 'viaje:asignado');

  return {
    ...serializarViajePyme(viaje),
    ruta_planeada,
    desglose_estimado: precio.desglose,
  };
}

// POST /api/organizaciones/:id/viajes/estimar-precio: el mismo calculo que crear
// (acepta id_lugar y los datos de la Parte B), sin escribir nada. Mismas
// validaciones de lo declarado; id_conductor, motivo y descripcion no hacen falta.
// SUSPENDIDA -> 403 como crear (no gasta llamadas a Google de una PyME
// suspendida).
export async function estimarPrecioOrganizacion({ id_organizacion, datos }) {
  await exigirPymeOperativa(id_organizacion);
  const paradas = await resolverParadas(id_organizacion, datos.paradas);
  const declarados = declaradosDe(datos);
  exigirDatosPrecio({ ...declarados, paradas });
  const fecha = datos.fecha_programada ?? new Date().toISOString();
  const estimacion = await estimarPrecioInterno({
    paradas,
    fecha_programada: fecha,
    declarados,
    facturaAOrganizacion: await facturaAPorDefecto(id_organizacion),
  });
  return serializarEstimacionPrecio(estimacion);
}

// ─── Chofer: confirmar / rechazar / iniciar / cancelar ───────────────────────

export async function confirmarViaje({ io, id_usuario, id_viaje, id_vehiculo }) {
  const id_conductor = await conductorDe(id_usuario);
  await vencerSiCorresponde(io, { id_viaje, id_conductor });
  const viaje = await viajeDeChofer(id_conductor, id_viaje, {});

  if (viaje.estado !== 'ASIGNADO') {
    throw new ErrorNegocio(400, mensajeEstado('confirmar', viaje.estado));
  }
  validarTransicion(viaje.estado, 'CONFIRMADO', { ciclo: 'INTERNO', quien: 'CHOFER' });

  // Cualquier vehiculo PROPIO sirve: el ciclo interno no tiene condiciones (un
  // viaje viejo con condiciones guardadas se confirma igual).
  const vehiculo = await prisma.vehiculo.findUnique({
    where: { id_vehiculo },
    include: { condiciones: { select: { condicion: true } } },
  });
  if (!vehiculo || vehiculo.id_conductor !== id_conductor) {
    throw new ErrorNegocio(400, 'El vehiculo no es tuyo');
  }
  // Copia del vehiculo al confirmar: se puede editar despues y el viaje tiene que
  // recordar con que se hizo.
  const vehiculo_snapshot = {
    id_vehiculo: vehiculo.id_vehiculo,
    patente: vehiculo.patente,
    marca: vehiculo.marca,
    modelo: vehiculo.modelo,
    anio: vehiculo.anio,
    color: vehiculo.color,
    tipo_vehiculo: vehiculo.tipo_vehiculo,
    condiciones: vehiculo.condiciones.map((c) => c.condicion),
  };

  const ahora = new Date();
  const limite = fechaProgramadaLimiteVencimiento(ahora, ventanaInicioDespuesMinutos());

  await transaccion(async (tx) => {
    // GUARD: el estado, el chofer (una reasignacion concurrente lo cambia) y la
    // fecha (un viaje con la ventana cerrada no se confirma aunque el timer
    // todavia no haya disparado).
    const r = await tx.viaje.updateMany({
      where: {
        id_viaje,
        estado: 'ASIGNADO',
        id_conductor,
        fecha_programada: { gte: limite },
      },
      data: { estado: 'CONFIRMADO', id_vehiculo, fecha_confirmacion: ahora, vehiculo_snapshot },
    });
    if (r.count === 0) throw conflicto();
  });

  await registrarCambioEstado({
    id_viaje,
    estado: 'CONFIRMADO',
    id_usuario,
    origen: ORIGEN_HISTORIAL.CHOFER,
  });

  const vehiculoPublico = {
    id_vehiculo: vehiculo.id_vehiculo,
    patente: vehiculo.patente,
    marca: vehiculo.marca,
    modelo: vehiculo.modelo,
    tipo_vehiculo: vehiculo.tipo_vehiculo,
  };
  emitirViajeInterno(
    io,
    { id_viaje, id_organizacion: viaje.id_organizacion },
    'viaje:confirmado',
    { id_viaje, id_organizacion: viaje.id_organizacion, estado: 'CONFIRMADO', vehiculo: vehiculoPublico }
  );

  return {
    mensaje: 'Viaje confirmado',
    id_viaje,
    estado: 'CONFIRMADO',
    fecha_confirmacion: ahora,
    vehiculo: vehiculoPublico,
  };
}

export async function rechazarViaje({ io, id_usuario, id_viaje }) {
  const id_conductor = await conductorDe(id_usuario);
  await vencerSiCorresponde(io, { id_viaje, id_conductor });
  const viaje = await viajeDeChofer(id_conductor, id_viaje, {});

  if (viaje.estado !== 'ASIGNADO') {
    throw new ErrorNegocio(400, mensajeEstado('rechazar', viaje.estado));
  }
  validarTransicion(viaje.estado, 'RECHAZADO', { ciclo: 'INTERNO', quien: 'CHOFER' });

  const ahora = new Date();
  await transaccion(async (tx) => {
    const r = await tx.viaje.updateMany({
      where: { id_viaje, estado: 'ASIGNADO', id_conductor },
      data: { estado: 'RECHAZADO', fecha_rechazo: ahora },
    });
    if (r.count === 0) throw conflicto();
  });

  await registrarCambioEstado({
    id_viaje,
    estado: 'RECHAZADO',
    id_usuario,
    origen: ORIGEN_HISTORIAL.CHOFER,
  });
  cancelarAvisoVencimiento(id_viaje);

  emitirViajeInterno(
    io,
    { id_viaje, id_organizacion: viaje.id_organizacion },
    'viaje:rechazado',
    { id_viaje, id_organizacion: viaje.id_organizacion, estado: 'RECHAZADO' }
  );

  return { mensaje: 'Viaje rechazado', id_viaje, estado: 'RECHAZADO', fecha_rechazo: ahora };
}

// El otro viaje EN CURSO del chofer (cualquier ciclo), o null.
async function otroViajeEnCurso(db, id_conductor, id_viaje) {
  const otro = await db.viaje.findFirst({
    where: { id_conductor, id_viaje: { not: id_viaje }, estado: { in: ESTADOS_EN_CURSO } },
    select: { id_viaje: true },
  });
  return otro?.id_viaje ?? null;
}

function mensajeOtroEnCurso(id_otro) {
  return `Ya tenes un viaje en curso (#${id_otro}): terminalo antes de iniciar otro`;
}

// Los timers de cierre son best-effort: el barrido y el chequeo perezoso cubren
// lo que un fallo aca deje sin armar.
async function reprogramarCierresSinTirar(io, id_viaje, opciones) {
  try {
    await reprogramarCierres(io, id_viaje, opciones);
  } catch (err) {
    console.error(`[viaje-interno] viaje ${id_viaje}: no se pudieron programar los cierres: ${err.message}`);
  }
}

// Iniciar: CONFIRMADO -> CARGANDO directo (el ciclo interno no tiene
// EN_CAMINO_A_ORIGEN). Exige estar dentro de la ventana Y a <=
// RADIO_CONFIRMACION_METROS del origen (la parada de orden 1), con la MISMA
// funcion de distancia y la misma fuente de ubicacion (lat/lng del body) que
// confirmar-parada. Si falla alguna, el 400 dice cual (o las dos).
export async function iniciarViajeInterno({ io, id_usuario, id_viaje, lat, lng }) {
  const id_conductor = await conductorDe(id_usuario);
  await vencerSiCorresponde(io, { id_viaje, id_conductor });
  // Antes del chequeo de "otro viaje en curso": un viaje de ayer que se quedo
  // colgado se cierra solo aca y no bloquea el de hoy.
  await cerrarSiCorresponde(io, { id_conductor });
  const viaje = await viajeDeChofer(id_conductor, id_viaje, {
    paradas: { orderBy: { orden: 'asc' } },
  });

  const { antes, despues } = configVentana();

  // El chequeo perezoso de arriba ya lo vencio si la ventana cerro.
  if (viaje.estado === 'VENCIDO') {
    throw new ErrorNegocio(
      400,
      `La ventana para iniciar el viaje cerro a las ${horaLocal(finVentanaInicio(viaje.fecha_programada, despues))}; el viaje vencio`
    );
  }
  if (viaje.estado === 'ASIGNADO') {
    throw new ErrorNegocio(400, 'Tenes que confirmar el viaje (elegir el vehiculo) antes de iniciarlo');
  }
  if (viaje.estado !== 'CONFIRMADO') {
    throw new ErrorNegocio(400, mensajeEstado('iniciar', viaje.estado));
  }
  validarTransicion(viaje.estado, 'CARGANDO', { ciclo: 'INTERNO', quien: 'CHOFER' });

  // Un chofer no puede tener dos viajes en curso (de ningun ciclo). Caso
  // secuencial aca; la carrera (dos iniciar a la vez) la cierra el lock del
  // chofer en la tx.
  const otro = await otroViajeEnCurso(prisma, id_conductor, id_viaje);
  if (otro) throw new ErrorNegocio(409, mensajeOtroEnCurso(otro));

  const ahora = new Date();
  const fallas = [];

  const ventana = evaluarVentanaInicio(ahora, viaje.fecha_programada, { antes, despues });
  if (ventana === 'ANTES') {
    fallas.push(
      `el viaje solo puede iniciarse a partir de las ${horaLocal(aperturaVentanaInicio(viaje.fecha_programada, antes))}`
    );
  } else if (ventana === 'DESPUES') {
    fallas.push(
      `la ventana para iniciar el viaje cerro a las ${horaLocal(finVentanaInicio(viaje.fecha_programada, despues))}`
    );
  }

  const radio_metros = radioConfirmacionMetros();
  const origen = viaje.paradas[0];
  const distancia_metros = distanciaMetros(lat, lng, origen);
  if (distancia_metros > radio_metros) {
    fallas.push(
      `estas a ${Math.round(distancia_metros)}m del origen y debes estar a menos de ${radio_metros}m`
    );
  }

  if (fallas.length > 0) {
    throw new ErrorNegocio(400, `No podes iniciar el viaje: ${fallas.join('; ')}`);
  }

  const limite = fechaProgramadaLimiteVencimiento(ahora, despues);
  await transaccion(async (tx) => {
    // Lock del chofer: serializa los iniciar del MISMO chofer. Orden de locks
    // chofer -> viaje; nadie mas bloquea la fila del conductor.
    await tx.$queryRaw`SELECT id_conductor FROM conductores WHERE id_conductor = ${id_conductor} FOR UPDATE`;
    const enCurso = await otroViajeEnCurso(tx, id_conductor, id_viaje);
    if (enCurso) throw new ErrorNegocio(409, mensajeOtroEnCurso(enCurso));

    const r = await tx.viaje.updateMany({
      where: {
        id_viaje,
        estado: 'CONFIRMADO',
        id_conductor,
        fecha_programada: { gte: limite },
      },
      data: {
        estado: 'CARGANDO',
        fecha_inicio: ahora,
        // Inicia EN el origen (la proximidad recien se valido): la llegada es
        // este mismo instante. La puntualidad se sigue calculando en el read.
        fecha_llegada_origen: ahora,
        iniciado_por: 'CONDUCTOR',
      },
    });
    if (r.count === 0) throw conflicto();

    // Ciclo por parada: iniciar ES la llegada a la parada 1. Se marca tambien
    // entregada (fecha_entrega): con el orden obligatorio nadie mas la puede
    // confirmar, y el conteo de pendientes y el ETA dependen de eso.
    const p = await tx.parada.updateMany({
      where: { id_parada: origen.id_parada, id_viaje, llegada_real: null },
      data: { llegada_real: ahora, fecha_entrega: ahora, estado: 'ENTREGADO' },
    });
    if (p.count === 0) throw conflicto();
  });

  await registrarCambioEstado({
    id_viaje,
    estado: 'CARGANDO',
    id_usuario,
    origen: ORIGEN_HISTORIAL.CHOFER,
    fecha: ahora,
  });
  // Arranco: ya no puede vencer. Desde ahora se cierra solo a fin del dia.
  cancelarAvisoVencimiento(id_viaje);
  await reprogramarCierresSinTirar(io, id_viaje);

  if (io) {
    const salas = salasDeViaje(viaje);
    io.to(salas).emit('viaje:iniciado', {
      id_viaje,
      id_organizacion: viaje.id_organizacion,
      fecha_inicio: ahora,
    });
    io.to(salas).emit('viaje:estado_cambiado', {
      id_viaje,
      estado_anterior: 'CONFIRMADO',
      estado_nuevo: 'CARGANDO',
      id_parada: origen.id_parada,
    });    // viaje:iniciado se emite directo (no por emitirViajeInterno): el aviso a la
    // PyME (push) se dispara a mano.
    avisarEventoInterno(io, { id_organizacion: viaje.id_organizacion, id_usuario_chofer: id_usuario }, 'viaje:iniciado', {
      id_viaje,
      id_organizacion: viaje.id_organizacion,
    });
  }

  return {
    mensaje: 'Viaje iniciado',
    id_viaje,
    estado: 'CARGANDO',
    fecha_inicio: ahora,
    fecha_llegada_origen: ahora,
    id_parada: origen.id_parada,
    llegada_real: ahora,
  };
}

// ─── Chofer: ciclo por parada (confirmar llegada / salir) ────────────────────
//
// En curso, el viaje alterna entre "en una parada" (CARGANDO en la 1,
// DESCARGANDO en las demas) y EN_RUTA. Cada parada queda con llegada_real y
// salida_real; de ahi salen el peon y el manejo reales (medicion-real.service).

const etaSinTirar = (io, id_viaje, salas) =>
  recalcularEtaInmediato(io, id_viaje, salas).catch((err) =>
    console.error(`[viaje-interno] viaje ${id_viaje}: no se pudo recalcular el ETA: ${err.message}`)
  );

const ordenadas = (paradas) => [...paradas].sort((a, b) => a.orden - b.orden);

// Salir de la parada actual. Si quedan paradas -> EN_RUTA; si era la ultima ->
// FINALIZADO (el cierre de siempre: precio real, remito, distancia real).
// GUARD: el estado leido Y la parada abierta (salida_real null) en el WHERE; dos
// "salir" a la vez o un salir contra una cancelacion: gana uno, el otro 409.
//
// Tarea 5: si el GPS detecto la salida de esa parada ANTES del toque, la
// salida_real es la detectada (origen GPS); si no, el toque (origen CHOFER). El
// manejo del tramo siguiente parte de esa salida_real. Sobre un viaje que ya
// cerro la empresa o el automatico -> 409.
export async function salirDeParada({ io, id_usuario, id_viaje }) {
  const id_conductor = await conductorDe(id_usuario);
  await cerrarSiCorresponde(io, { id_viaje, id_conductor });
  const viaje = await viajeDeChofer(id_conductor, id_viaje, { paradas: { orderBy: { orden: 'asc' } } });
  exigirNoCerradoPorOtro(viaje);

  if (!ESTADOS_EN_PARADA_INTERNO.includes(viaje.estado)) {
    if (viaje.estado === 'EN_RUTA') {
      throw new ErrorNegocio(400, 'No estas en ninguna parada: confirma la llegada a la siguiente antes de salir');
    }
    throw new ErrorNegocio(400, `No se puede salir de una parada en un viaje en estado ${viaje.estado}`);
  }

  const paradas = ordenadas(viaje.paradas);
  const abierta = paradas.find((p) => p.llegada_real && !p.salida_real);
  if (!abierta) throw conflicto();
  const quedan = paradas.some((p) => !p.llegada_real);
  const destino = quedan ? 'EN_RUTA' : 'FINALIZADO';
  validarTransicion(viaje.estado, destino, { ciclo: 'INTERNO', quien: 'CHOFER' });

  const actor = { id_usuario, origen: ORIGEN_HISTORIAL.CHOFER };
  const ahora = new Date();

  if (!quedan) {
    // Ultima parada: el cierre (modo CHOFER) elige la salida (GPS o toque) y
    // escribe la salida, los reales y FINALIZADO en UNA transaccion. null =
    // perdio la carrera (otro salir, el finalizar de la PyME, el automatico, una
    // cancelacion).
    const cierre = await cerrarViajeInterno({ io, id_viaje, modo: 'CHOFER', actor, ahora });
    if (!cierre) throw await conflictoTrasCarrera(id_viaje);
    return {
      mensaje: 'Viaje finalizado',
      id_viaje,
      id_parada: abierta.id_parada,
      estado: 'FINALIZADO',
      salida_real: cierre.salida.fecha,
      origen_salida: cierre.salida.origen,
      viaje_finalizado: true,
      // Sin precio_real: el chofer no ve precios de un viaje de PyME (lo ve la
      // PyME en viaje:finalizado y en el detalle).
      remito_url: cierre.remito_url,
      estimado: cierre.estimado,
      real: cierre.real,
    };
  }

  const { salida_real, origen_salida } = elegirSalidaReal({
    salida_detectada: abierta.salida_detectada,
    toque: ahora,
  });

  try {
    await transaccion(async (tx) => {
      const r = await tx.viaje.updateMany({
        where: { id_viaje, id_conductor, estado: viaje.estado },
        data: { estado: 'EN_RUTA' },
      });
      if (r.count === 0) throw conflicto();
      const p = await tx.parada.updateMany({
        where: { id_parada: abierta.id_parada, id_viaje, salida_real: null },
        data: { salida_real, origen_salida },
      });
      if (p.count === 0) throw conflicto();
      // Peon de esta parada y totales del viaje, con las paradas frescas.
      const frescas = await tx.parada.findMany({
        where: { id_viaje },
        select: { id_parada: true, orden: true, llegada_real: true, salida_real: true },
      });
      await escribirRealesInterno(tx, id_viaje, frescas);
    });
  } catch (err) {
    if (err instanceof ErrorNegocio && err.status === 409) throw await conflictoTrasCarrera(id_viaje);
    throw err;
  }

  // El mismo instante que la salida de la parada (la detectada, si fue GPS).
  await registrarCambioEstado({ id_viaje, estado: 'EN_RUTA', ...actor, fecha: salida_real });

  if (io) {
    const salas = salasDeViaje(viaje);
    io.to(salas).emit('viaje:estado_cambiado', {
      id_viaje,
      estado_anterior: viaje.estado,
      estado_nuevo: 'EN_RUTA',
      id_parada: abierta.id_parada,
    });
    // La proxima parada cambio: ETA nuevo. Best-effort: el cambio de estado ya
    // se hizo (si Google falla, el emisor ya saltea y loguea). El ETA llega
    // tambien al chofer (salasTracking).
    await etaSinTirar(io, id_viaje, salasTracking(viaje, id_usuario));
  }

  return {
    mensaje: 'Saliste de la parada',
    id_viaje,
    id_parada: abierta.id_parada,
    estado: 'EN_RUTA',
    salida_real,
    origen_salida,
    viaje_finalizado: false,
  };
}

// Distancia GPS del tramo que termina en `parada`: lo medido hasta la llegada
// menos lo medido hasta la salida de la anterior (los puntos de medicion de
// Redis, gps.service.medicionesHasta). Se lee al confirmar la llegada: CERO
// queries por ping. null si la anterior no salio, si no hubo pings o si Redis
// falla (no traba la confirmacion).
async function distanciaGpsTramo(id_viaje, paradas, parada, llegada) {
  const anterior = paradas.filter((p) => p.orden < parada.orden).at(-1);
  if (!anterior?.salida_real) return null;
  try {
    const [desde, hasta] = await Promise.all([
      medicionesHasta(id_viaje, anterior.salida_real),
      medicionesHasta(id_viaje, llegada),
    ]);
    if (hasta.sin_pings) return null;
    return Math.max(0, hasta.distancia_km - desde.distancia_km);
  } catch (err) {
    console.error(`[viaje-interno] no se pudo medir el tramo de la parada ${parada.id_parada}: ${err.message}`);
    return null;
  }
}

// Confirmar la llegada a una parada de un viaje INTERNO. La llama
// POST /api/viajes/:id/confirmar-parada despues de sus validaciones comunes
// (viaje 404, chofer 403, parada ajena 400, ya confirmada 400). Aca, en este
// orden: estado EN_RUTA -> 400; es la SIGUIENTE en orden -> 400; proximidad ->
// 400. Pasa a DESCARGANDO ("en una parada"). Confirmar la ultima ya NO
// finaliza: finaliza el "salir" de la ultima.
export async function confirmarParadaInterna({ io, viaje, parada, id_usuario, lat, lng }) {
  if (viaje.estado !== 'EN_RUTA') {
    if (ESTADOS_EN_PARADA_INTERNO.includes(viaje.estado)) {
      throw new ErrorNegocio(400, 'Todavia estas en una parada: toca "Salir" antes de confirmar la siguiente');
    }
    throw new ErrorNegocio(400, 'El viaje debe estar en estado EN_RUTA para confirmar una parada');
  }

  const paradas = ordenadas(viaje.paradas);
  const siguiente = paradas.find((p) => !p.llegada_real);
  if (!siguiente || siguiente.id_parada !== parada.id_parada) {
    throw new ErrorNegocio(400, `Primero tenes que confirmar la parada ${siguiente?.orden ?? '-'}`);
  }

  const radio_metros = radioConfirmacionMetros();
  const distancia_metros = distanciaMetros(lat, lng, parada);
  if (distancia_metros > radio_metros) {
    throw new ErrorNegocio(
      400,
      `Estas a ${Math.round(distancia_metros)}m de la parada. Debes estar a menos de ${radio_metros}m`
    );
  }
  validarTransicion('EN_RUTA', 'DESCARGANDO', { ciclo: 'INTERNO', quien: 'CHOFER' });

  const ahora = new Date();
  const distancia_real_km = await distanciaGpsTramo(viaje.id_viaje, paradas, parada, ahora);
  await transaccion(async (tx) => {
    const r = await tx.viaje.updateMany({
      where: { id_viaje: viaje.id_viaje, estado: 'EN_RUTA', id_conductor: viaje.id_conductor },
      data: { estado: 'DESCARGANDO' },
    });
    if (r.count === 0) throw conflicto();

    // Ya con el lock del viaje: la anterior tiene que haber salido. De su salida
    // sale el manejo real del tramo que llega a esta.
    const anterior = await tx.parada.findFirst({
      where: { id_viaje: viaje.id_viaje, orden: { lt: parada.orden } },
      orderBy: { orden: 'desc' },
      select: { salida_real: true },
    });
    if (!anterior?.salida_real) throw conflicto();

    const p = await tx.parada.updateMany({
      where: { id_parada: parada.id_parada, id_viaje: viaje.id_viaje, llegada_real: null },
      data: {
        llegada_real: ahora,
        // Compatibilidad: fecha_entrega y estado ENTREGADO como siempre (el
        // ETA y el conteo de pendientes van por estado).
        fecha_entrega: ahora,
        estado: 'ENTREGADO',
        manejo_real_horas: (ahora.getTime() - anterior.salida_real.getTime()) / HORA_MS,
        // Distancia GPS del tramo que termina aca. Una sola escritura por parada:
        // va en este updateMany condicionado a llegada_real null.
        distancia_real_km,
      },
    });
    if (p.count === 0) throw conflicto();
  });

  await registrarCambioEstado({
    id_viaje: viaje.id_viaje,
    estado: 'DESCARGANDO',
    id_usuario,
    origen: ORIGEN_HISTORIAL.CHOFER,
    fecha: ahora,
  });

  // Llego a la ULTIMA: el cierre automatico puede correrse (si la hora prevista
  // de fin cae despues del fin del dia) y se arma el aviso de "cierre manual
  // habilitado" para la hora prevista de fin.
  const esUltima = !paradas.some((p) => p.id_parada !== parada.id_parada && !p.llegada_real);
  if (esUltima) await reprogramarCierresSinTirar(io, viaje.id_viaje, { avisarSiYaPaso: true });

  if (io) {
    const salas = salasDeViaje(viaje);
    io.to(salas).emit('viaje:estado_cambiado', {
      id_viaje: viaje.id_viaje,
      estado_anterior: 'EN_RUTA',
      estado_nuevo: 'DESCARGANDO',
      id_parada: parada.id_parada,
    });
    await etaSinTirar(io, viaje.id_viaje, salasTracking(viaje, id_usuario));
  }

  return {
    confirmada: true,
    viaje_finalizado: false,
    id_viaje: viaje.id_viaje,
    id_parada: parada.id_parada,
    estado: 'DESCARGANDO',
    llegada_real: ahora,
  };
}

// Cancelar, compartido por el chofer y la PyME.
//   - CHOFER: solo antes de iniciar (ASIGNADO o CONFIRMADO).
//   - PYME:   en cualquier estado no final, incluido en curso.
// El viaje queda CANCELADO (final), con causa_cancelacion. Limpia ETA, GPS y
// Redis con el helper de siempre (idempotente).
async function cancelar({ io, viaje, quien, id_usuario, motivo }) {
  const permitidos = quien === 'CHOFER' ? ESTADOS_PRE_INICIO_INTERNO : NO_FINALES;

  if (!permitidos.includes(viaje.estado)) {
    if (quien === 'CHOFER' && ESTADOS_CURSO_INTERNO.includes(viaje.estado)) {
      throw new ErrorNegocio(
        400,
        'El viaje ya esta en curso: no lo podes cancelar. Pedile a la PyME que lo cancele'
      );
    }
    throw new ErrorNegocio(400, mensajeEstado('cancelar', viaje.estado));
  }
  validarTransicion(viaje.estado, 'CANCELADO', { ciclo: 'INTERNO', quien });

  const causa = quien === 'CHOFER' ? 'CHOFER' : 'ORGANIZACION';
  const id_viaje = viaje.id_viaje;
  const ahora = new Date();

  const estado_anterior = await transaccion(async (tx) => {
    const estadoReal = await bloquearViaje(tx, id_viaje);
    const r = await tx.viaje.updateMany({
      where: {
        id_viaje,
        estado: { in: permitidos },
        ...(quien === 'CHOFER' ? { id_conductor: viaje.id_conductor } : {}),
      },
      data: {
        estado: 'CANCELADO',
        causa_cancelacion: causa,
        ...(motivo ? { motivo_cancelacion: motivo } : {}),
      },
    });
    if (r.count === 0) throw conflicto();
    return estadoReal;
  });

  await registrarCambioEstado({
    id_viaje,
    estado: 'CANCELADO',
    id_usuario,
    origen: ORIGEN_HISTORIAL[quien],
  });
  cancelarAvisoVencimiento(id_viaje);
  // Cancelado EN CURSO: se guarda lo medido hasta ahora (la parada abierta se
  // cierra en este instante para el calculo). ANTES de limpiar Redis: la
  // distancia real sale del acumulado GPS. Nunca tira.
  if (ESTADOS_CURSO_INTERNO.includes(estado_anterior)) {
    await guardarMedicionParcial(id_viaje, ahora, { id_usuario });
  }
  await limpiarViajeActivo(id_viaje);

  emitirViajeInterno(
    io,
    {
      id_viaje,
      id_organizacion: viaje.id_organizacion,
      id_usuario_chofer: quien === 'PYME' ? viaje.conductor?.id_usuario : null,
    },
    'viaje:cancelado',
    {
      id_viaje,
      id_organizacion: viaje.id_organizacion,
      estado: 'CANCELADO',
      estado_anterior,
      causa,
      motivo: motivo ?? null,
    }
  );

  return { mensaje: 'Viaje cancelado', id_viaje, estado: 'CANCELADO', causa_cancelacion: causa };
}

export async function cancelarViajeChofer({ io, id_usuario, id_viaje }) {
  const id_conductor = await conductorDe(id_usuario);
  await vencerSiCorresponde(io, { id_viaje, id_conductor });
  const viaje = await viajeDeChofer(id_conductor, id_viaje, {});
  return cancelar({ io, viaje, quien: 'CHOFER', id_usuario });
}

export async function cancelarViajeOrganizacion({ io, id_organizacion, id_usuario, id_viaje, motivo }) {
  await ponerAlDia(io, { id_viaje, id_organizacion });
  const viaje = await viajeDeOrganizacion(id_organizacion, id_viaje, {
    conductor: { select: { id_usuario: true } },
  });
  return cancelar({ io, viaje, quien: 'PYME', id_usuario, motivo });
}

// ─── PyME: finalizar (Tarea 5) ───────────────────────────────────────────────

// La PyME FINALIZA a mano (no cancela) un viaje cuyo chofer no toco "Salir" en la
// ultima parada. Solo si ya llego a la ultima y: paso la hora prevista de fin, o
// el GPS detecto la salida de la ultima. La salida de la parada es la detectada
// (origen GPS) o queda vacia (peon "no medido"); el precio se corta en la
// detectada o en la hora prevista de fin (cierre-plan.js).
// Permitido con la PyME SUSPENDIDA (es cerrar algo, como cancelar).
export async function finalizarViajeOrganizacion({ io, id_organizacion, id_usuario, id_viaje }) {
  await ponerAlDia(io, { id_viaje, id_organizacion });
  const viaje = await viajeDeOrganizacion(id_organizacion, id_viaje, { paradas: { orderBy: { orden: 'asc' } } });

  if (viaje.estado === 'FINALIZADO') throw new ErrorNegocio(409, mensajeYaCerrado(viaje.cerrado_por));
  if (!ESTADOS_CURSO_INTERNO.includes(viaje.estado)) {
    throw new ErrorNegocio(400, mensajeEstado('finalizar', viaje.estado));
  }
  if (!llegoALaUltima(viaje.paradas)) {
    throw new ErrorNegocio(409, 'El chofer todavia no llego a la ultima parada: no se puede finalizar el viaje');
  }
  const ahora = new Date();
  const manual = cierreManualDesde(viaje.paradas, configCierre());
  if (manual.desde.getTime() > ahora.getTime()) {
    throw new ErrorNegocio(
      409,
      `Todavia no se puede finalizar: el cierre manual se habilita a las ${horaLocal(manual.desde)} ` +
        '(hora prevista de fin) o cuando el GPS detecte la salida de la ultima parada'
    );
  }
  validarTransicion(viaje.estado, 'FINALIZADO', { ciclo: 'INTERNO', quien: 'PYME' });

  const cierre = await cerrarViajeInterno({
    io,
    id_viaje,
    modo: 'ORGANIZACION',
    actor: { id_usuario },
    ahora,
  });
  if (!cierre) throw await conflictoTrasCarrera(id_viaje);

  return {
    mensaje: 'Viaje finalizado',
    id_viaje,
    estado: 'FINALIZADO',
    cerrado_por: 'ORGANIZACION',
    precio_real: cierre.precio_real,
    remito_url: cierre.remito_url,
    salida_real: cierre.salida?.fecha ?? null,
    origen_salida: cierre.salida?.origen ?? null,
    peon_medido: cierre.salida !== null,
    fecha_corte_precio: cierre.corte,
    estimado: cierre.estimado,
    real: cierre.real,
  };
}

// ─── PyME: reasignar / editar ────────────────────────────────────────────────

export async function reasignarViaje({ io, id_organizacion, id_usuario, id_viaje, id_conductor }) {
  await exigirPymeOperativa(id_organizacion);
  await vencerSiCorresponde(io, { id_viaje, id_organizacion });
  // Reasignar es operativo (cambia el chofer), no edita el contenido: un viaje
  // viejo sin motivo o sin descripcion se reasigna igual.
  const viaje = await viajeDeOrganizacion(id_organizacion, id_viaje, {
    conductor: { select: { id_usuario: true } },
  });

  if (!ESTADOS_PRE_INICIO_INTERNO.includes(viaje.estado)) {
    throw new ErrorNegocio(
      400,
      `Solo se puede reasignar un viaje ASIGNADO o CONFIRMADO; este esta en estado ${viaje.estado}`
    );
  }
  if (viaje.id_conductor === id_conductor) {
    throw new ErrorNegocio(400, 'El viaje ya esta asignado a ese chofer');
  }
  validarTransicion(viaje.estado, 'ASIGNADO', { ciclo: 'INTERNO', quien: 'PYME' });

  await validarChoferAsignable(id_organizacion, id_conductor);

  const id_conductor_anterior = viaje.id_conductor;

  const estado_anterior = await transaccion(async (tx) => {
    const vinculo = await bloquearVinculoActivo(tx, id_organizacion, id_conductor);
    if (!vinculo) throw new ErrorNegocio(400, 'El chofer no esta vinculado a esta PyME');

    const estadoReal = await bloquearViaje(tx, id_viaje);
    // GUARD: estado pre-inicio Y el chofer que leimos. Si otra reasignacion se
    // adelanto, el chofer cambio y esto matchea 0 filas.
    const r = await tx.viaje.updateMany({
      where: {
        id_viaje,
        id_organizacion,
        estado: { in: ESTADOS_PRE_INICIO_INTERNO },
        id_conductor: id_conductor_anterior,
      },
      data: {
        estado: 'ASIGNADO',
        id_conductor,
        id_vehiculo: null,
        vehiculo_snapshot: Prisma.DbNull,
        fecha_confirmacion: null,
        metodo_cobro: vinculo.metodo_cobro,
      },
    });
    if (r.count === 0) throw conflicto();
    return estadoReal;
  });

  // CONFIRMADO -> ASIGNADO es un cambio de estado; ASIGNADO -> ASIGNADO no.
  if (estado_anterior === 'CONFIRMADO') {
    await registrarCambioEstado({
      id_viaje,
      estado: 'ASIGNADO',
      id_usuario,
      origen: ORIGEN_HISTORIAL.PYME,
    });
  }

  programarVencimientoInterno(io, id_viaje, viaje.fecha_programada);

  const actualizado = await leerViaje(id_viaje);
  emitirViajeInterno(
    io,
    {
      id_viaje,
      id_organizacion,
      id_usuario_chofer: viaje.conductor?.id_usuario,
    },
    'viaje:desasignado',
    { id_viaje, id_organizacion, motivo: 'reasignado' }
  );
  emitirResumen(io, actualizado, 'viaje:asignado', {}, actualizado.conductor.usuario.id_usuario);

  return serializarViajePyme(actualizado);
}

export async function editarViaje({ io, id_organizacion, id_usuario, id_viaje, datos }) {
  await exigirPymeOperativa(id_organizacion);
  await vencerSiCorresponde(io, { id_viaje, id_organizacion });
  const viaje = await viajeDeOrganizacion(id_organizacion, id_viaje, {
    paradas: { orderBy: { orden: 'asc' } },
    conductor: { select: { id_usuario: true } },
  });

  if (!ESTADOS_PRE_INICIO_INTERNO.includes(viaje.estado)) {
    throw new ErrorNegocio(
      400,
      `Solo se puede editar un viaje ASIGNADO o CONFIRMADO; este esta en estado ${viaje.estado}`
    );
  }
  validarTransicion(viaje.estado, 'ASIGNADO', { ciclo: 'INTERNO', quien: 'PYME' });

  // ESTADO RESULTANTE: el viaje tiene que quedar con motivo y descripcion. Un
  // viaje viejo sin alguno no se edita sin mandarlo. Alcanza con chequearlo aca,
  // fuera de la tx: una vez completos ningun endpoint los vuelve a vaciar.
  const faltan = faltantesContenido(viaje, datos);
  if (faltan.length > 0) throw new ErrorNegocio(400, mensajeFaltantes(faltan));

  // Paradas nuevas: { id_lugar } -> snapshot del lugar. Sin paradas nuevas, las
  // actuales (con su snapshot, aunque el lugar haya cambiado despues).
  const paradasNuevas = datos.paradas ? await resolverParadas(id_organizacion, datos.paradas) : null;
  const paradas =
    paradasNuevas ??
    viaje.paradas.map((p) => ({
      lat: p.latitud,
      lng: p.longitud,
      direccion: p.direccion,
      acceso: p.acceso ?? null,
      pisos: p.pisos ?? null,
      operacion: p.operacion ?? null,
    }));
  const fecha_programada = datos.fecha_programada
    ? new Date(datos.fecha_programada)
    : viaje.fecha_programada;

  // Precio v2: lo declarado RESULTANTE (lo guardado + lo que llega; null en el
  // body borra lo declarado) y sus reglas sobre las paradas resultantes.
  const declarados = declaradosDe(viaje);
  for (const c of CAMPOS_DECLARADOS) if (datos[c] !== undefined) declarados[c] = datos[c];
  const cambiaDeclarado = CAMPOS_DECLARADOS.some((c) => datos[c] !== undefined);
  exigirDatosPrecio({ ...declarados, paradas });

  // Se recalcula el precio si cambian las paradas, la fecha o cualquier dato de
  // la Parte B, y siempre si el viaje es de otra version (lo deja en la activa). Google
  // solo si cambian paradas o fecha (la fecha define el trafico de cada tramo)
  // o si el viaje no tiene estimados guardados; si no, el precio sale de los
  // estimados de la fila. Todo ANTES de la tx: si Google falla, ErrorMaps y no
  // se modifica nada. La duracion y la ruta solo cambian con Google.
  // PEAJES de Google: se vuelven a pedir SOLO si cambian paradas o fecha (UNA
  // llamada Enterprise o el cache; nunca bloquea). Si no, salen de la fila
  // (peajes_google_ida / _incompleto): un cambio de tipo_servicio recalcula el
  // monto con el multiplicador nuevo sin llamar a Google.
  const cambiaRecorrido = Boolean(datos.paradas || datos.fecha_programada);
  const necesitaGoogle =
    cambiaRecorrido || viaje.manejo_estimado_horas == null || viaje.distancia_estimada_km == null;
  // Un viaje de OTRA version (v1, o v2 con la v3 activa) se recalcula siempre:
  // editar lo deja en la version activa.
  const recalcular = necesitaGoogle || cambiaDeclarado || viaje.version_precio !== versionActiva();
  let costo = {};
  let recorrido = null;
  let precio = null;
  // Solo con peajes NUEVOS de Google se reescriben los tramos de las paradas.
  let tramosPeajes = null;
  if (recalcular) {
    const facturaAOrganizacion = await facturaAPorDefecto(id_organizacion);
    let zona;
    if (necesitaGoogle) {
      const estimacion = await estimarPrecioInterno({
        paradas,
        fecha_programada: fecha_programada.toISOString(),
        declarados,
        facturaAOrganizacion,
        ...(cambiaRecorrido ? {} : { peajesGoogle: peajesGoogleDeViaje(viaje) }),
      });
      ({ zona, recorrido, precio } = estimacion);
      if (cambiaRecorrido) tramosPeajes = estimacion.peajes.tramos ?? [];
    } else {
      zona = clasificarZona(paradas);
      precio = precioV2DesdeRecorrido({
        paradas,
        totales: { manejo_horas: viaje.manejo_estimado_horas, distancia_km: viaje.distancia_estimada_km },
        declarados,
        facturaAOrganizacion,
        peajesGoogle: peajesGoogleDeViaje(viaje),
      });
    }
    costo = {
      ...columnasPrecioV2(precio, zona, declarados),
      ...(recorrido ? columnasEstimadasViaje(recorrido.totales) : {}),
    };
  }

  const estado_anterior = await transaccion(async (tx) => {
    const estadoReal = await bloquearViaje(tx, id_viaje);
    // El updateMany va PRIMERO: toma el lock antes de tocar las paradas, asi un
    // confirmar concurrente ve todo lo nuevo o nada.
    const r = await tx.viaje.updateMany({
      where: { id_viaje, id_organizacion, estado: { in: ESTADOS_PRE_INICIO_INTERNO } },
      data: {
        estado: 'ASIGNADO',
        id_vehiculo: null,
        vehiculo_snapshot: Prisma.DbNull,
        fecha_confirmacion: null,
        fecha_programada,
        ...(datos.motivo !== undefined ? { motivo: datos.motivo } : {}),
        ...(datos.descripcion !== undefined ? { descripcion: datos.descripcion } : {}),
        ...costo,
      },
    });
    if (r.count === 0) throw conflicto();

    if (paradasNuevas) {
      await tx.parada.deleteMany({ where: { id_viaje } });
      await tx.parada.createMany({
        data: conEstimacionPorParada(paradasParaCrear(paradasNuevas), recorrido, tramosPeajes).map((p) => ({
          ...p,
          id_viaje,
        })),
      });
    } else if (recorrido) {
      // Solo cambio la fecha: mismas paradas, estimacion nueva. Se releen
      // dentro de la tx (ya con el lock del viaje) por si otra edicion las
      // reemplazo en el medio.
      const actuales = await tx.parada.findMany({ where: { id_viaje }, orderBy: { orden: 'asc' } });
      if (actuales.length !== recorrido.paradas.length) throw conflicto();
      for (const [i, p] of actuales.entries()) {
        await tx.parada.update({
          where: { id_parada: p.id_parada },
          data: {
            ...columnasEstimadasParada(recorrido.paradas[i]),
            ...(tramosPeajes ? { peajes_google_tramo: tramosPeajes[i] ?? null } : {}),
          },
        });
      }
    }
    return estadoReal;
  });

  if (estado_anterior === 'CONFIRMADO') {
    await registrarCambioEstado({
      id_viaje,
      estado: 'ASIGNADO',
      id_usuario,
      origen: ORIGEN_HISTORIAL.PYME,
    });
  }

  if (precio) await registrarHistorialPrecio(filaHistorial({ id_viaje, motivo: 'EDITAR', id_usuario }, precio));

  // La ruta de la estimacion nueva (sin otra llamada a Google).
  if (recorrido) await guardarRutaSinTirar(id_viaje, recorrido.polilinea);

  // La fecha pudo cambiar: el vencimiento se reprograma siempre.
  programarVencimientoInterno(io, id_viaje, fecha_programada);

  const actualizado = await leerViaje(id_viaje);
  emitirResumen(
    io,
    actualizado,
    'viaje:editado',
    // true si estaba CONFIRMADO: el chofer tiene que volver a confirmar.
    { confirmacion_anulada: estado_anterior === 'CONFIRMADO' },
    viaje.conductor?.id_usuario
  );

  return {
    ...serializarViajePyme(actualizado),
    ruta_planeada: await obtenerRutaPlaneada(id_viaje),
  };
}
