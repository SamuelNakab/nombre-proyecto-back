// Envio de push con el servicio de Expo (https://docs.expo.dev/push-notifications/sending-notifications/).
// UNICO modulo que habla con exp.host.
//
// Reglas:
// - NUNCA tira y nunca bloquea: se llama despues de que la accion ya se hizo
//   (fire-and-forget). Un Expo caido, lento o que rechaza solo deja un log.
// - Kill switch PUSH_HABILITADO ('true' / '1'; default APAGADO): sin la variable no
//   sale nada (local, tests, y production hasta que mobile lo pruebe). Se lee en
//   cada envio.
// - Lotes de a 100 mensajes (el maximo de Expo por pedido). Timeout por pedido:
//   PUSH_TIMEOUT_MS (5000).
// - EXPO_ACCESS_TOKEN opcional: solo hace falta si en el proyecto de Expo se
//   prende "enhanced push security".
// - Un ticket con error DeviceNotRegistered = la app se desinstalo o el token
//   cambio: el token se BORRA de push_tokens (asi no se le sigue mandando).
// - Los receipts (segundo paso de Expo) no se consultan: alcanza con los tickets
//   para el piloto.

import prisma from '../config/prisma.js';
import { reportarError } from '../config/sentry.js';

export const URL_EXPO_PUSH = 'https://exp.host/--/api/v2/push/send';
export const LOTE_EXPO = 100;

export const pushHabilitado = (env = process.env) => env.PUSH_HABILITADO === 'true' || env.PUSH_HABILITADO === '1';

const timeoutMs = (env = process.env) => {
  const n = Number(env.PUSH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 5000;
};

// Lo que acepta Expo como token: ExponentPushToken[...] o ExpoPushToken[...].
export const REGEX_TOKEN_EXPO = /^Expo(nent)?PushToken\[[^\]\s]{1,200}\]$/;
export const esTokenExpo = (t) => typeof t === 'string' && REGEX_TOKEN_EXPO.test(t);

// PURA: parte en lotes.
export function enLotes(lista, tam = LOTE_EXPO) {
  const lotes = [];
  for (let i = 0; i < lista.length; i += tam) lotes.push(lista.slice(i, i + tam));
  return lotes;
}

// PURA: de la respuesta de Expo (tickets en el MISMO orden que los mensajes),
// los tokens que hay que borrar y cuantos salieron bien.
export function leerTickets(mensajes, cuerpo) {
  const tickets = Array.isArray(cuerpo?.data) ? cuerpo.data : [];
  const invalidos = [];
  let ok = 0;
  let errores = 0;
  tickets.forEach((t, i) => {
    if (t?.status === 'ok') ok++;
    else {
      errores++;
      if (t?.details?.error === 'DeviceNotRegistered' && mensajes[i]) invalidos.push(mensajes[i].to);
    }
  });
  return { ok, errores, invalidos };
}

async function enviarLote(lote, env, fetchImpl) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${env.EXPO_ACCESS_TOKEN}`;
  const res = await fetchImpl(URL_EXPO_PUSH, {
    method: 'POST',
    headers,
    body: JSON.stringify(lote),
    signal: AbortSignal.timeout(timeoutMs(env)),
  });
  const cuerpo = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Expo respondio ${res.status}`);
  return leerTickets(lote, cuerpo);
}

// mensajes: [{ to, title, body, data }]. Devuelve { enviados, errores, borrados }
// (para tests y logs). Nunca tira.
export async function enviarPush(mensajes, { env = process.env, fetchImpl = fetch } = {}) {
  const validos = (mensajes ?? []).filter((m) => esTokenExpo(m?.to));
  if (!pushHabilitado(env) || validos.length === 0) return { enviados: 0, errores: 0, borrados: 0 };

  const conDefaults = validos.map((m) => ({ sound: 'default', priority: 'high', ...m }));
  let enviados = 0;
  let errores = 0;
  const invalidos = [];
  for (const lote of enLotes(conDefaults)) {
    try {
      const r = await enviarLote(lote, env, fetchImpl);
      enviados += r.ok;
      errores += r.errores;
      invalidos.push(...r.invalidos);
    } catch (err) {
      errores += lote.length;
      console.error(`[push] no se pudo enviar un lote de ${lote.length}: ${err.message}`);
      reportarError(err, { contexto: 'push:expo', nivel: 'warning', extra: { mensajes: lote.length } });
    }
  }

  let borrados = 0;
  if (invalidos.length > 0) {
    try {
      const r = await prisma.pushToken.deleteMany({ where: { token: { in: invalidos } } });
      borrados = r.count;
    } catch (err) {
      console.error(`[push] no se pudieron borrar ${invalidos.length} tokens invalidos: ${err.message}`);
    }
  }
  console.log(`[push] ${enviados} enviados, ${errores} con error, ${borrados} tokens borrados`);
  return { enviados, errores, borrados };
}

// Push a usuarios (todos sus celulares). notificacion = { title, body, data }.
export async function notificarUsuarios(ids_usuario, notificacion, opciones = {}) {
  const ids = [...new Set((ids_usuario ?? []).filter((id) => Number.isInteger(id)))];
  if (ids.length === 0 || !pushHabilitado(opciones.env ?? process.env)) return { enviados: 0, errores: 0, borrados: 0 };
  try {
    const tokens = await prisma.pushToken.findMany({ where: { id_usuario: { in: ids } }, select: { token: true } });
    return await enviarPush(
      tokens.map(({ token }) => ({ to: token, ...notificacion })),
      opciones
    );
  } catch (err) {
    console.error(`[push] no se pudieron leer los tokens: ${err.message}`);
    return { enviados: 0, errores: 0, borrados: 0 };
  }
}
