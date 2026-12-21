import * as turf from '@turf/turf';
import redis from '../config/redis.js';
import { redisListo, conTimeout } from './redis-seguro.js';
import { medicionEn, pingsEn, avanzarAcumulado, calidadGps, PUNTOS_MUESTREO_MS } from './mediciones-gps.js';

export async function guardarCoordenada(id_viaje, lat, lng, timestamp) {
  const payload = JSON.stringify({ lat, lng, timestamp });
  await Promise.all([
    redis.set(`gps:${id_viaje}:ultima`, payload, 'EX', 7200),
    redis.lpush(`gps:${id_viaje}:historial`, payload).then(() =>
      redis.ltrim(`gps:${id_viaje}:historial`, 0, 19)
    ),
  ]);
}

export async function obtenerUltimaCoordenada(id_viaje) {
  const raw = await redis.get(`gps:${id_viaje}:ultima`);
  return raw ? JSON.parse(raw) : null;
}

// Ultima posicion para el DETALLE del viaje (la PyME ve el camion apenas abre
// el viaje, sin esperar el proximo ping). Nunca tira y nunca cuelga el pedido:
// con Redis caido o lento devuelve null (el mapa se completa con mapa:actualizar).
export const ULTIMA_POSICION_TIMEOUT_MS = 500;

export async function ultimaPosicion(id_viaje, cliente = redis) {
  if (!redisListo(cliente)) return null;
  try {
    const raw = await conTimeout(cliente.get(`gps:${id_viaje}:ultima`), ULTIMA_POSICION_TIMEOUT_MS);
    if (!raw) return null;
    const { lat, lng, timestamp } = JSON.parse(raw);
    if (![lat, lng, timestamp].every(Number.isFinite)) return null;
    return { lat, lng, timestamp };
  } catch {
    return null;
  }
}

export async function obtenerAcumulado(id_viaje) {
  const raw = await redis.get(`gps:${id_viaje}:acumulado`);
  return raw ? JSON.parse(raw) : null;
}

const distanciaKm = (a, b) => turf.distance(a, b, { units: 'kilometers' });

// Compare-and-set: escribe el acumulado nuevo SOLO si el guardado sigue siendo
// el que se leyo (o sigue sin existir). Atomico en Redis (un script Lua).
const CAS_ACUMULADO = `
local actual = redis.call('GET', KEYS[1])
if (actual == false and ARGV[1] == '') or actual == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
  return 1
end
return 0`;
const ACUMULADO_TTL_SEGUNDOS = 86400;
export const ACUMULADO_REINTENTOS = 5;

// El calculo es avanzarAcumulado (mediciones-gps.js, PURO): ignora los pings con
// timestamp <= al ultimo procesado (ignorado: true, no escribe nada) y cuenta
// pings y el mayor hueco entre pings.
// ATOMICO: antes era GET + SET y dos pings casi simultaneos se pisaban (se perdia
// el tramo de uno). Ahora lee, calcula en JS y escribe con compare-and-set; si
// otro ping escribio en el medio, relee y recalcula sobre el valor nuevo (hasta
// ACUMULADO_REINTENTOS veces; despues el ping se descarta con un log, como si
// hubiera llegado tarde).
export async function actualizarAcumulado(id_viaje, lat, lng, timestamp) {
  const key = `gps:${id_viaje}:acumulado`;
  let r = null;
  for (let intento = 1; intento <= ACUMULADO_REINTENTOS; intento++) {
    const raw = await redis.get(key);
    r = avanzarAcumulado(raw ? JSON.parse(raw) : null, { lat, lng, timestamp }, distanciaKm);
    if (r.ignorado) break;
    const escrito = await redis.eval(CAS_ACUMULADO, 1, key, raw ?? '', JSON.stringify(r.nuevo), ACUMULADO_TTL_SEGUNDOS);
    if (Number(escrito) === 1) break;
    if (intento === ACUMULADO_REINTENTOS) {
      console.warn(`[gps] viaje ${id_viaje}: acumulado sin escribir tras ${intento} carreras; ping descartado`);
      const previo = raw ? JSON.parse(raw) : null;
      r = { nuevo: previo ?? r.nuevo, es_primer_ping: false, ignorado: true, distancia_delta: 0, tiempo_delta: 0 };
    }
  }
  return {
    ...r.nuevo,
    distancia_delta: r.distancia_delta,
    tiempo_delta: r.tiempo_delta,
    es_primer_ping: r.es_primer_ping,
    ignorado: r.ignorado,
  };
}

export function calcularVelocidad(lat_ant, lng_ant, ts_ant, lat_nueva, lng_nueva, ts_nuevo) {
  if (ts_nuevo === ts_ant) return 0;
  const distancia_metros = turf.distance(
    [lng_ant, lat_ant],
    [lng_nueva, lat_nueva],
    { units: 'meters' }
  );
  const tiempo_segundos = (ts_nuevo - ts_ant) / 1000;
  if (tiempo_segundos <= 0) return 0;
  return (distancia_metros / tiempo_segundos) * 3.6;
}

export async function guardarRuta(id_viaje, polilinea) {
  await redis.set(`gps:${id_viaje}:ruta`, JSON.stringify(polilinea), 'EX', 86400);
}

export async function obtenerRuta(id_viaje) {
  const raw = await redis.get(`gps:${id_viaje}:ruta`);
  return raw ? JSON.parse(raw) : null;
}

// ─── Puntos de medicion (Tarea 5) ────────────────────────────────────────────
//
// gps:{id}:puntos es un ZSET (score = timestamp del ping) con el acumulado en
// ese ping, muestreado cada PUNTOS_MUESTREO_MS como minimo: ~2900 puntos en 24
// h. Sirve para cortar el precio real en un instante anterior al ultimo ping
// (salida detectada, hora prevista de fin): ver mediciones-gps.js. Solo los
// viajes internos lo escriben. Solo Redis: ninguna query a la DB por ping.
const keyPuntos = (id_viaje) => `gps:${id_viaje}:puntos`;

export async function registrarPuntoMedicion(id_viaje, timestamp, acumulado) {
  const key = keyPuntos(id_viaje);
  const ultimo = await redis.zrevrange(key, 0, 0, 'WITHSCORES');
  if (ultimo.length === 2 && timestamp - Number(ultimo[1]) < PUNTOS_MUESTREO_MS) return false;
  const punto = {
    ts: timestamp,
    tiempo_horas: acumulado.tiempo_horas,
    distancia_km: acumulado.distancia_km,
    // Pings aceptados hasta este punto: el precio medido cortado antes del
    // ultimo ping necesita saber cuantos hubo hasta el corte.
    pings: acumulado.pings ?? 0,
  };
  await redis.multi().zadd(key, timestamp, JSON.stringify(punto)).expire(key, 86400).exec();
  return true;
}

// { tiempo_horas, distancia_km, sin_pings, pings } medidos hasta `instante`.
// `pings` = pings aceptados hasta ese instante (precio v2).
export async function medicionesHasta(id_viaje, instante) {
  const acumulado = await obtenerAcumulado(id_viaje);
  if (!acumulado || new Date(instante).getTime() >= acumulado.ultima_actualizacion) {
    return { ...medicionEn([], acumulado, instante), pings: pingsEn([], acumulado, instante) };
  }
  const crudos = await redis.zrangebyscore(keyPuntos(id_viaje), '-inf', new Date(instante).getTime());
  const puntos = crudos.map((c) => JSON.parse(c));
  return { ...medicionEn(puntos, acumulado, instante), pings: pingsEn(puntos, acumulado, instante) };
}

// Calidad del GPS del viaje (pings aceptados y mayor hueco), leida ANTES de
// limpiar Redis, para persistir al cerrar o al cancelar en curso.
export async function calidadGpsViaje(id_viaje) {
  return calidadGps(await obtenerAcumulado(id_viaje));
}

// Timestamp (Date) del ultimo ping del viaje, o null.
export async function ultimoPing(id_viaje) {
  const acumulado = await obtenerAcumulado(id_viaje);
  return acumulado ? new Date(acumulado.ultima_actualizacion) : null;
}

export async function limpiarGPS(id_viaje) {
  await Promise.all([
    // Tarea 5: estado de la deteccion de salida y puntos de medicion.
    redis.del(`gps:${id_viaje}:salida`),
    redis.del(keyPuntos(id_viaje)),
    redis.del(`gps:${id_viaje}:ultima`),
    redis.del(`gps:${id_viaje}:historial`),
    redis.del(`gps:${id_viaje}:ruta`),
    redis.del(`gps:${id_viaje}:acumulado`),
    redis.del(`gps:${id_viaje}:pings_detenido`),
    redis.del(`gps:${id_viaje}:parada_alertada`),
    redis.del(`gps:${id_viaje}:eta`),
    redis.del(`gps:${id_viaje}:ultimo_recalculo`),
    redis.del(`gps:${id_viaje}:pings_desviado`),
  ]);
}
