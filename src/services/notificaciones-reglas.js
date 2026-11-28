// QUE se notifica de cada evento de un viaje de PyME, a QUIEN y con QUE texto.
// PURO (sin base ni red): la tabla vive en un solo lugar para que mobile la pueda
// revisar y ajustar los textos sin tocar el resto.
//
// Reglas fijas:
// - Textos con voseo y NUNCA precios (ni para el chofer ni para la PyME: la
//   notificacion se ve en la pantalla bloqueada).
// - Nadie recibe push de su propia accion: lo que hace la PyME le avisa al chofer y
//   lo que hace el chofer le avisa a la PyME. El SISTEMA (vencer, cerrar solo,
//   timers) le avisa a quien corresponda.
// - Las ALERTAS (historial de la PyME) son lo que la PyME tiene que mirar o
//   resolver; los avisos informativos (confirmado, iniciado, terminado) son solo push.
//
// Entrada: el nombre del evento de socket (o uno sintetico: vinculo:cortado,
// viaje:por_vencer, aviso:recordatorio_confirmar, aviso:ventana_abierta), su
// payload y el contexto del viaje { fecha_programada, pyme, chofer }.
// Salida: { chofer, pyme, alerta } (cada uno null si no corresponde).

export const TIPOS_ALERTA = Object.freeze([
  'VIAJE_RECHAZADO',
  'VIAJE_CANCELADO_POR_CHOFER',
  'VIAJE_CANCELADO_POR_ADMIN',
  'CHOFER_DESVINCULADO',
  'VIAJE_VENCIDO',
  'VIAJE_POR_VENCER',
  'VIAJE_CERRADO_AUTOMATICO',
  'CIERRE_HABILITADO',
  'DESVIO',
  'PARADA_LARGA',
]);

const ZONA = 'America/Argentina/Buenos_Aires';

// "vie 28/11 10:00" en hora de Buenos Aires.
export function fechaCorta(fecha) {
  if (!fecha) return 'sin fecha';
  const d = new Date(fecha);
  const dia = d.toLocaleDateString('es-AR', { timeZone: ZONA, weekday: 'short' }).replace('.', '');
  // formatToParts: es-AR con day '2-digit' igual da "4/12" en algunas versiones de ICU.
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat('es-AR', { timeZone: ZONA, day: 'numeric', month: 'numeric' })
      .formatToParts(d)
      .map((p) => [p.type, p.value])
  );
  const dm = `${partes.day.padStart(2, '0')}/${partes.month.padStart(2, '0')}`;
  return `${dia} ${dm} ${horaCorta(d)}`;
}

export function horaCorta(fecha) {
  return new Date(fecha).toLocaleTimeString('es-AR', { timeZone: ZONA, hour: '2-digit', minute: '2-digit', hour12: false });
}

const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

const nadie = () => ({ chofer: null, pyme: null, alerta: null });

function aviso(tipo, title, body) {
  return { tipo, title, body };
}

// Push a la PyME que ademas queda en el historial con el mismo texto.
function alertaPyme(tipo, title, body, extra = {}) {
  return { pyme: aviso(tipo, title, body), alerta: { tipo, mensaje: body, ...extra } };
}

export function reglaDeEvento(evento, payload = {}, ctx = {}) {
  const pyme = ctx.pyme ?? 'Tu PyME';
  const chofer = ctx.chofer ?? 'El chofer';
  const cuando = fechaCorta(ctx.fecha_programada);
  const r = nadie();

  switch (evento) {
    // ── Lo que hace la PyME: le llega al chofer ──
    case 'viaje:asignado':
      r.chofer = aviso('VIAJE_ASIGNADO', 'Nuevo viaje', `${pyme} te asignó un viaje para el ${cuando}. Confirmalo en la app.`);
      return r;
    case 'viaje:editado':
      r.chofer = aviso(
        'VIAJE_EDITADO',
        'Cambió un viaje',
        payload.confirmacion_anulada
          ? `${pyme} modificó el viaje del ${cuando}. Volvé a confirmarlo.`
          : `${pyme} modificó el viaje del ${cuando}.`
      );
      return r;
    case 'viaje:desasignado':
      r.chofer = aviso('VIAJE_DESASIGNADO', 'Te sacaron un viaje', `${pyme} le pasó el viaje del ${cuando} a otro chofer.`);
      return r;
    case 'serie:asignada': {
      const n = payload.cantidad_viajes ?? payload.viajes?.length ?? 0;
      r.chofer = aviso('SERIE_ASIGNADA', 'Nuevos viajes', `${pyme} te asignó ${plural(n, 'viaje recurrente', 'viajes recurrentes')}. Confirmalos en la app.`);
      return r;
    }

    // ── Lo que hace el chofer: le llega a la PyME ──
    case 'viaje:confirmado':
      r.pyme = aviso('VIAJE_CONFIRMADO', 'Viaje confirmado', `${chofer} confirmó el viaje del ${cuando}.`);
      return r;
    case 'viaje:rechazado':
      return { ...r, ...alertaPyme('VIAJE_RECHAZADO', 'Viaje rechazado', `${chofer} rechazó el viaje del ${cuando}. Asignalo a otro chofer.`) };
    case 'viaje:iniciado':
      r.pyme = aviso('VIAJE_INICIADO', 'Viaje iniciado', `${chofer} inició el viaje del ${cuando}.`);
      return r;

    case 'viaje:cancelado':
      switch (payload.causa) {
        case 'CHOFER':
          return {
            ...r,
            ...alertaPyme('VIAJE_CANCELADO_POR_CHOFER', 'Viaje cancelado por el chofer', `${chofer} canceló el viaje del ${cuando}. Asignalo a otro chofer.`),
          };
        case 'ORGANIZACION':
          r.chofer = aviso('VIAJE_CANCELADO', 'Viaje cancelado', `${pyme} canceló el viaje del ${cuando}.`);
          return r;
        case 'ADMIN':
          return {
            chofer: aviso('VIAJE_CANCELADO', 'Viaje cancelado', `Fleter canceló el viaje de ${pyme} del ${cuando}.`),
            ...alertaPyme('VIAJE_CANCELADO_POR_ADMIN', 'Viaje cancelado', `Fleter canceló el viaje del ${cuando}.`),
          };
        // DESVINCULACION: un aviso por viaje seria una catarata (una serie son
        // hasta 31). Va UNO solo, con la cuenta, en vinculo:cortado.
        default:
          return r;
      }

    case 'vinculo:cortado': {
      const n = payload.viajes_cancelados ?? 0;
      const cola = n > 0 ? ` Se ${n === 1 ? 'canceló' : 'cancelaron'} ${plural(n, 'viaje', 'viajes')}.` : '';
      if (payload.origen === 'CHOFER') {
        return { ...r, ...alertaPyme('CHOFER_DESVINCULADO', 'Un chofer se desvinculó', `${chofer} se desvinculó de tu PyME.${cola}`) };
      }
      r.chofer = aviso('DESVINCULADO', 'Te desvincularon', `${pyme} te desvinculó.${cola}`);
      return r;
    }

    // ── Sistema ──
    case 'viaje:vencido':
      return {
        chofer: aviso('VIAJE_VENCIDO', 'Viaje vencido', `El viaje de ${pyme} del ${cuando} venció sin iniciarse.`),
        ...alertaPyme('VIAJE_VENCIDO', 'Viaje vencido', `El viaje del ${cuando} de ${chofer} venció sin iniciarse.`),
      };

    case 'viaje:finalizado':
      switch (payload.cerrado_por) {
        case 'AUTOMATICO': {
          const incompleto = payload.incompleto ? ' sin pasar por todas las paradas' : '';
          return {
            chofer: aviso('VIAJE_CERRADO', 'Viaje cerrado', `El viaje de ${pyme} del ${cuando} se cerró automáticamente.`),
            ...alertaPyme(
              'VIAJE_CERRADO_AUTOMATICO',
              'Viaje cerrado automáticamente',
              `El viaje del ${cuando} de ${chofer} se cerró automáticamente${incompleto}.`
            ),
          };
        }
        case 'ORGANIZACION':
          r.chofer = aviso('VIAJE_CERRADO', 'Viaje finalizado', `${pyme} finalizó el viaje del ${cuando}.`);
          return r;
        default:
          r.pyme = aviso('VIAJE_FINALIZADO', 'Viaje terminado', `${chofer} terminó el viaje del ${cuando}.`);
          return r;
      }

    case 'viaje:cierre_habilitado':
      return { ...r, ...alertaPyme('CIERRE_HABILITADO', 'Ya podés finalizar el viaje', `El viaje del ${cuando} de ${chofer} ya se puede finalizar desde la app.`) };

    case 'alerta:desvio': {
      const m = Math.round(payload.distancia_metros ?? 0);
      return {
        ...r,
        ...alertaPyme('DESVIO', 'Desvío de la ruta', `${chofer} se desvió ${m} m de la ruta (viaje del ${cuando}).`, {
          datos: { distancia_metros: m },
        }),
      };
    }
    case 'alerta:parada': {
      const min = Math.round(payload.minutos_detenido ?? 0);
      return {
        ...r,
        ...alertaPyme('PARADA_LARGA', 'Parada larga', `${chofer} lleva ${min} minutos detenido fuera de las paradas (viaje del ${cuando}).`, {
          datos: { minutos_detenido: min },
        }),
      };
    }

    case 'viaje:por_vencer': {
      const falta = payload.estado === 'ASIGNADO' ? 'confirmó' : 'inició';
      return {
        ...r,
        ...alertaPyme(
          'VIAJE_POR_VENCER',
          'Viaje por vencer',
          `El viaje del ${cuando} vence a las ${horaCorta(payload.vence_en)} y ${chofer} todavía no lo ${falta}.`,
          { datos: { vence_en: payload.vence_en, estado: payload.estado } }
        ),
      };
    }
    case 'aviso:recordatorio_confirmar':
      r.chofer = aviso('RECORDATORIO_CONFIRMAR', 'Confirmá tu viaje', `Todavía no confirmaste el viaje de ${pyme} del ${cuando}.`);
      return r;
    case 'aviso:ventana_abierta':
      r.chofer =
        payload.estado === 'CONFIRMADO'
          ? aviso('VENTANA_ABIERTA', 'Ya podés iniciar', `Ya podés iniciar el viaje de ${pyme} del ${cuando}. Tocá Iniciar al llegar al origen.`)
          : aviso('RECORDATORIO_CONFIRMAR', 'Confirmá tu viaje', `El viaje de ${pyme} del ${cuando} ya se puede iniciar y todavía no lo confirmaste.`);
      return r;

    default:
      return r;
  }
}
