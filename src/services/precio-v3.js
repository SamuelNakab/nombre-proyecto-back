// FORMULA del precio v3 de los viajes internos (PyME). PURA, mismo contrato que
// precio-v2.js: recibe las entradas efectivas y los parametros (los del snapshot
// del viaje o los vigentes) y devuelve total, rango y desglose.
//
// Por que existe (21-11-2026): la v2 daba precios muy altos en viajes simples.
//   1. Cada parada se cobraba tres veces: 15 min en las horas + PRECIO_PARADA_EXTRA
//      fijo + sus km.
//   2. km_ida (suma de TODOS los tramos) se cobraba a PRECIO_KM_IDA, que ya incluye
//      la vuelta vacia: en un recorrido con paradas se cobraba la vuelta de todo el
//      recorrido (y en un A -> B -> A, dos veces).
//   3. El bloque minimo de 2 h hacia que ningun viaje bajara de PRECIO_MINIMO.
//   4. max(tiempo, distancia) saltaba de golpe a los 18,7 km.
// La v3 usa la estructura de las apps (Uber, Cabify, Lalamove): el mayor entre un
// minimo y bandera + km + minutos, con la vuelta como km reales (tarifario de una
// PyME real) y sin cobro fijo por parada (la paga el tiempo).
//
// Algoritmo (nombres = variables de config/precio.js; <S> = servicio):
//   minutos            = horas * 60  (estimado: manejo con transito +
//                        PRECIO_MINUTOS_POR_PARADA x paradas; medido: reloj real)
//   minutos_cobrables  = ceil(minutos / PRECIO_V3_FRACCION_MINUTOS) * fraccion
//   tiempo    = PRECIO_V3_BANDERA_<S> + minutos_cobrables * PRECIO_V3_MINUTO_<S>
//   distancia = (km_ida + km_regreso * PRECIO_V3_REGRESO_PORCENTAJE %) * PRECIO_V3_KM_<S>
//               (km_ida = km RECORRIDOS: suma de tramos o GPS)
//   base      = max(PRECIO_V3_MINIMO_<S>, tiempo + distancia)
//   ayudantes (servicio != EQUIPO) = ayudantes * max(PRECIO_V3_AYUDANTE_MINIMO_HORAS,
//               minutos_cobrables / 60) * PRECIO_HORA_AYUDANTE
//   provincia y servicio != CAMION -> + tiempo * PRECIO_RECARGO_PROVINCIA_PORCENTAJE %
//   escalera  = suma de pisos de las paradas por escalera * PRECIO_V3_ESCALERA_POR_PISO
//   paradas   = paradas_extra * PRECIO_V3_PARADA_EXTRA (default 0)
//   iva = factura_a ? subtotal * IVA % : 0   (los peajes NO llevan IVA)
//   total = redondear(subtotal + iva + peajes); bajo / alto = total -/+ RANGO %
import { aPesos, redondearPrecio, detallePeajes, SERVICIOS } from './precio-v2.js';

export const VERSION_V3 = 3;

const EPS = 1e-7;
const RADIO_TIERRA_KM = 6371;

// Distancia en linea recta (km) entre dos puntos { lat, lng } o { latitud, longitud }.
export function distanciaRectaKm(a, b) {
  const lat1 = Number(a.lat ?? a.latitud);
  const lng1 = Number(a.lng ?? a.longitud);
  const lat2 = Number(b.lat ?? b.latitud);
  const lng2 = Number(b.lng ?? b.longitud);
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return null;
  const rad = (g) => (g * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * RADIO_TIERRA_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// km de REGRESO del estimado (sin llamar a Google):
//   - 2 paradas: los mismos km del recorrido (vuelve por donde fue).
//   - 3 o mas: de la ultima parada a la primera, en linea recta x factorRuta,
//     con tope en los km recorridos. Sin coordenadas validas: los km recorridos.
export function kmRegreso(paradas, kmRecorridos, factorRuta) {
  const km = Math.max(0, kmRecorridos ?? 0);
  if (!Array.isArray(paradas) || paradas.length <= 2) return km;
  const recta = distanciaRectaKm(paradas[paradas.length - 1], paradas[0]);
  if (recta == null) return km;
  return Math.min(km, recta * factorRuta);
}

// Pisos que se cobran por escalera: uno por parada con acceso ESCALERA (pisos
// null o 0 cuenta como 1). Recibe las paradas con su acceso efectivo.
export function pisosEscalera(paradas, accesoDe) {
  return (paradas ?? [])
    .filter((p) => accesoDe(p) === 'ESCALERA')
    .map((p) => (Number.isInteger(p.pisos) && p.pisos > 0 ? p.pisos : 1));
}

// Minutos cobrables: los minutos subidos a la fraccion (con tolerancia de float).
export function minutosCobrables(minutos, fraccion) {
  return Math.max(0, Math.ceil(Math.max(0, minutos) / fraccion - EPS)) * fraccion;
}

function parametrosUsados(p, servicio) {
  return {
    bandera: p[`PRECIO_V3_BANDERA_${servicio}`],
    km: p[`PRECIO_V3_KM_${servicio}`],
    minuto: p[`PRECIO_V3_MINUTO_${servicio}`],
    minimo: p[`PRECIO_V3_MINIMO_${servicio}`],
    regreso_porcentaje: p.PRECIO_V3_REGRESO_PORCENTAJE,
    fraccion_minutos: p.PRECIO_V3_FRACCION_MINUTOS,
    hora_ayudante: p.PRECIO_HORA_AYUDANTE,
    ayudante_minimo_horas: p.PRECIO_V3_AYUDANTE_MINIMO_HORAS,
    recargo_provincia_porcentaje: p.PRECIO_RECARGO_PROVINCIA_PORCENTAJE,
    escalera_por_piso: p.PRECIO_V3_ESCALERA_POR_PISO,
    parada_extra: p.PRECIO_V3_PARADA_EXTRA,
    iva_porcentaje: p.PRECIO_IVA_PORCENTAJE,
    redondeo: p.PRECIO_REDONDEO,
    rango_bajo_porcentaje: p.PRECIO_RANGO_BAJO_PORCENTAJE,
    rango_alto_porcentaje: p.PRECIO_RANGO_ALTO_PORCENTAJE,
  };
}

// entradas: las de la v2 (km_ida = km recorridos, horas, servicio, ayudantes,
//           provincia, paradas_extra, escalera, factura_a, peajes, ...) mas
//           km_regreso y pisos_escalera (las agrega entradasEstimado con version 3).
// TIRA con un servicio desconocido (el caller ya valido; es defensivo).
export function calcularPrecioV3(entradas, parametros) {
  const p = parametros;
  const servicio = entradas.servicio;
  if (!SERVICIOS.includes(servicio)) throw new Error(`calcularPrecioV3: servicio desconocido ${servicio}`);

  const minutos = Math.max(0, (entradas.horas ?? 0) * 60);
  const min_cobrables = minutosCobrables(minutos, p.PRECIO_V3_FRACCION_MINUTOS);
  const bandera = aPesos(p[`PRECIO_V3_BANDERA_${servicio}`]);
  const monto_minutos = aPesos(min_cobrables * p[`PRECIO_V3_MINUTO_${servicio}`]);
  const tiempo = bandera + monto_minutos;

  const km_ida = Math.max(0, entradas.km_ida ?? 0);
  const km_regreso = Math.max(0, entradas.km_regreso ?? km_ida);
  const km_cobrables = km_ida + (km_regreso * p.PRECIO_V3_REGRESO_PORCENTAJE) / 100;
  const distancia = aPesos(km_cobrables * p[`PRECIO_V3_KM_${servicio}`]);

  const minimo = aPesos(p[`PRECIO_V3_MINIMO_${servicio}`]);
  const minimo_aplicado = tiempo + distancia < minimo;
  const precio_base = minimo_aplicado ? minimo : tiempo + distancia;

  const ayudantes = servicio === 'EQUIPO' ? 0 : Math.max(0, entradas.ayudantes ?? 0);
  const horas_ayudante = ayudantes > 0 ? Math.max(p.PRECIO_V3_AYUDANTE_MINIMO_HORAS, min_cobrables / 60) : 0;
  const costo_ayudantes = aPesos(ayudantes * horas_ayudante * p.PRECIO_HORA_AYUDANTE);

  const recargo_provincia =
    entradas.provincia && servicio !== 'CAMION' ? aPesos((tiempo * p.PRECIO_RECARGO_PROVINCIA_PORCENTAJE) / 100) : 0;
  const pisos = Array.isArray(entradas.pisos_escalera)
    ? entradas.pisos_escalera
    : entradas.escalera
      ? [1]
      : [];
  const pisos_escalera = pisos.reduce((s, x) => s + x, 0);
  const recargo_escalera = aPesos(pisos_escalera * p.PRECIO_V3_ESCALERA_POR_PISO);
  const paradas_extra = Math.max(0, entradas.paradas_extra ?? 0);
  const monto_paradas_extra = aPesos(paradas_extra * p.PRECIO_V3_PARADA_EXTRA);

  const subtotal_sin_iva = precio_base + costo_ayudantes + recargo_provincia + recargo_escalera + monto_paradas_extra;
  const iva = entradas.factura_a ? aPesos((subtotal_sin_iva * p.PRECIO_IVA_PORCENTAJE) / 100) : 0;
  const peajes = aPesos(Math.max(0, entradas.peajes ?? 0));
  const sin_redondear = subtotal_sin_iva + iva + peajes;

  const total = redondearPrecio(sin_redondear, p.PRECIO_REDONDEO);
  const bajo = redondearPrecio((total * (100 - p.PRECIO_RANGO_BAJO_PORCENTAJE)) / 100, p.PRECIO_REDONDEO);
  const alto = redondearPrecio((total * (100 + p.PRECIO_RANGO_ALTO_PORCENTAJE)) / 100, p.PRECIO_REDONDEO);

  return {
    version: VERSION_V3,
    total,
    bajo,
    alto,
    desglose: {
      version: VERSION_V3,
      servicio,
      horas: entradas.horas,
      minutos,
      minutos_cobrables: min_cobrables,
      // Compatibilidad con el desglose v2 (mismas claves, sentido v3).
      horas_facturables: min_cobrables / 60,
      bandera,
      monto_minutos,
      tiempo,
      km_ida,
      km_recorridos: km_ida,
      km_regreso,
      km_cobrables,
      distancia,
      minimo,
      minimo_aplicado,
      regimen: minimo_aplicado ? 'MINIMO' : 'TARIFA',
      precio_base,
      ayudantes,
      horas_ayudante,
      costo_ayudantes,
      recargo_provincia,
      pisos_escalera,
      recargo_escalera,
      paradas_extra,
      monto_paradas_extra,
      subtotal_sin_iva,
      factura_a: Boolean(entradas.factura_a),
      iva,
      peajes,
      fuente_peajes: entradas.fuente_peajes ?? null,
      peajes_detalle: detallePeajes(entradas, peajes),
      ajuste_redondeo: total - sin_redondear,
      total,
      bajo,
      alto,
      parametros: parametrosUsados(p, servicio),
      entradas: { ...entradas },
    },
  };
}
