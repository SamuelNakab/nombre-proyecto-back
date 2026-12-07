// Suscripcion de la PyME (piloto, 07-12-2026). PURO: sin base ni red.
//
// Estados (Organizacion.estado, enum de siempre):
//   TRIAL      prueba gratis hasta prueba_hasta (null = sin fecha: PyMEs creadas
//              antes de este cambio, no vencen hasta que el admin les ponga una)
//   ACTIVA     paga (o cortesia del piloto) hasta activa_hasta (null = sin
//              vencimiento)
//   SUSPENDIDA no puede crear ni modificar viajes, series ni lugares; ve todo y
//              puede cancelar. motivo_suspension: VENCIMIENTO | ADMIN |
//              CUENTA_ELIMINADA
// Al vencer hay GRACIA (SUSCRIPCION_GRACIA_DIAS): sigue operando, con aviso.
// Pasada la gracia la PyME se SUSPENDE sola, de forma PEREZOSA (la primera vez
// que intenta operar o que se lee su estado), sin pollers.

const DIA_MS = 86_400_000;

export const MOTIVOS_SUSPENSION = Object.freeze(['VENCIMIENTO', 'ADMIN', 'CUENTA_ELIMINADA']);
export const ACCIONES_SUSCRIPCION = Object.freeze([
  'PRUEBA_INICIADA',
  'PRUEBA_EXTENDIDA',
  'ACTIVADA',
  'SUSPENDIDA_ADMIN',
  'VENCIDA',
  'CUENTA_ELIMINADA',
]);

function entero(valor, porDefecto, minimo = 0) {
  const n = Number(valor);
  return Number.isInteger(n) && n >= minimo ? n : porDefecto;
}

export function configSuscripcion(env = process.env) {
  return {
    prueba_dias: entero(env.SUSCRIPCION_PRUEBA_DIAS, 30, 1),
    gracia_dias: entero(env.SUSCRIPCION_GRACIA_DIAS, 3, 0),
    aviso_dias: entero(env.SUSCRIPCION_AVISO_DIAS, 7, 0),
  };
}

export function finDePrueba(desde, cfg = configSuscripcion()) {
  return new Date(new Date(desde).getTime() + cfg.prueba_dias * DIA_MS);
}

// La fecha que vence segun el estado (null = no vence).
export function vencimientoDe(org) {
  if (org.estado === 'TRIAL') return org.prueba_hasta ? new Date(org.prueba_hasta) : null;
  if (org.estado === 'ACTIVA') return org.activa_hasta ? new Date(org.activa_hasta) : null;
  return null;
}

const diasHasta = (fecha, ahora) => Math.max(0, Math.ceil((fecha.getTime() - ahora.getTime()) / DIA_MS));

// Lo que ven la web y la app (GET /api/organizaciones/:id, /me) y el admin.
//   vence_en          cuando termina la prueba o el periodo (null = no vence)
//   dias_restantes    dias enteros hasta vence_en (0 si ya paso; null si no vence)
//   en_gracia         vencio pero sigue operando hasta gracia_hasta
//   aviso             mostrar el cartel: faltan <= aviso_dias o esta en gracia
//   vencida           paso la gracia: hay que suspenderla (lo hace el servicio)
//   puede_operar      crear / editar / reasignar viajes, series y lugares
export function estadoSuscripcion(org, ahora = new Date(), cfg = configSuscripcion()) {
  const vence = vencimientoDe(org);
  const base = {
    estado: org.estado,
    vence_en: vence,
    dias_restantes: null,
    en_gracia: false,
    gracia_hasta: null,
    aviso: false,
    vencida: false,
    puede_operar: org.estado !== 'SUSPENDIDA',
    motivo_suspension: org.estado === 'SUSPENDIDA' ? (org.motivo_suspension ?? 'ADMIN') : null,
    suspendida_en: org.estado === 'SUSPENDIDA' ? (org.suspendida_en ?? null) : null,
  };
  if (!vence) return base;
  const gracia_hasta = new Date(vence.getTime() + cfg.gracia_dias * DIA_MS);
  const dias_restantes = diasHasta(vence, ahora);
  const paso = ahora > vence;
  const vencida = ahora > gracia_hasta;
  return {
    ...base,
    dias_restantes,
    gracia_hasta,
    en_gracia: paso && !vencida,
    aviso: paso || dias_restantes <= cfg.aviso_dias,
    vencida,
    puede_operar: !vencida,
  };
}

// Version para la API (sin el flag interno `vencida`).
export function resumenSuscripcion(org, ahora = new Date(), cfg = configSuscripcion()) {
  const publico = estadoSuscripcion(org, ahora, cfg);
  delete publico.vencida;
  return publico;
}

const fechaCorta = (d) =>
  new Date(d).toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: 'numeric' });

// Detalle que se suma al 403 de una PyME suspendida, para que el front sepa
// que mostrar. El mensaje base lo elige el caller (viajes, lugares).
export function detalleSuspension(motivo, venceEn) {
  if (motivo === 'VENCIMIENTO') {
    return venceEn ? `la prueba o el periodo de la suscripcion termino el ${fechaCorta(venceEn)}` : 'la suscripcion vencio';
  }
  if (motivo === 'CUENTA_ELIMINADA') return 'el dueño elimino su cuenta';
  return 'suspendida por Fleter';
}

// Que escribe un cambio del admin. Tira con un mensaje si no es valido.
//   TRIAL      hasta OBLIGATORIO y futuro -> prueba_hasta
//   ACTIVA     hasta opcional (null = sin vencimiento) y, si viene, futuro
//   SUSPENDIDA motivo ADMIN
// Reactivar (TRIAL / ACTIVA) limpia la suspension.
export function planCambioAdmin({ actual, estado, hasta, ahora = new Date() }) {
  if (!['TRIAL', 'ACTIVA', 'SUSPENDIDA'].includes(estado)) throw new Error('estado invalido');
  if (estado === 'TRIAL' && !hasta) throw new Error('Para dejarla en prueba hace falta la fecha de fin (hasta)');
  if (hasta && estado !== 'SUSPENDIDA' && hasta <= ahora) throw new Error('La fecha de fin tiene que ser futura');

  if (estado === 'SUSPENDIDA') {
    return {
      accion: 'SUSPENDIDA_ADMIN',
      data: { estado: 'SUSPENDIDA', motivo_suspension: 'ADMIN', suspendida_en: ahora },
      hasta_antes: vencimientoDe(actual),
      hasta_despues: null,
    };
  }
  const limpiar = { motivo_suspension: null, suspendida_en: null };
  if (estado === 'TRIAL') {
    return {
      accion: 'PRUEBA_EXTENDIDA',
      data: { estado: 'TRIAL', prueba_hasta: hasta, ...limpiar },
      hasta_antes: vencimientoDe(actual),
      hasta_despues: hasta,
    };
  }
  return {
    accion: 'ACTIVADA',
    data: { estado: 'ACTIVA', activa_hasta: hasta ?? null, ...limpiar },
    hasta_antes: vencimientoDe(actual),
    hasta_despues: hasta ?? null,
  };
}
