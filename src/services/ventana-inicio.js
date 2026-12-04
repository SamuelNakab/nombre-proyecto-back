// Ventana de inicio de un viaje del ciclo INTERNO, y el vencimiento que sale de
// ella. Funciones PURAS (salvo la lectura de env, que esta aparte) para poder
// testearlas sin .env.
//
// El chofer puede iniciar entre
//   fecha_programada − VENTANA_INICIO_ANTES_MINUTOS   (default 60)
//   fecha_programada + VENTANA_INICIO_DESPUES_MINUTOS (default 90)
// Un viaje a las 10:00 se inicia entre las 9:00 y las 11:30. Pasado el fin de
// la ventana, un viaje ASIGNADO o CONFIRMADO VENCE (ver vencimiento.service).
//
// VENTANA_INICIO_MINUTOS (la vieja) ya NO la lee nadie: el iniciar LEGACY usa
// tambien VENTANA_INICIO_ANTES_MINUTOS (sin limite superior).
//
// RECOMENDADO: que las dos variables valgan lo mismo en staging y production, para
// que lo que se prueba en staging valga para production. Hasta el 15-11-2026 era
// OBLIGATORIO: la base era compartida y los dos procesos vencian viajes de la
// misma base.

export const VENTANA_ANTES_DEFAULT = 60;
export const VENTANA_DESPUES_DEFAULT = 90;

// parseFloat y no parseInt: los tests usan fraccionarios (0.05 = 3 segundos).
// Basura, negativo o vacio -> default. 0 es valido (ventana que cierra justo en
// la hora programada).
const vacio = (raw) => raw === undefined || raw === null || String(raw).trim() === '';

function minutosDeEnv(raw, porDefecto) {
  if (vacio(raw)) return porDefecto;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : porDefecto;
}

// Se leen en CADA llamada, no se cachean (mismo criterio que
// anticipacionMinimaMinutos). `env` es inyectable para los tests.
export function ventanaInicioAntesMinutos(env = process.env) {
  return minutosDeEnv(env.VENTANA_INICIO_ANTES_MINUTOS, VENTANA_ANTES_DEFAULT);
}

export function ventanaInicioDespuesMinutos(env = process.env) {
  return minutosDeEnv(env.VENTANA_INICIO_DESPUES_MINUTOS, VENTANA_DESPUES_DEFAULT);
}

export function configVentana(env = process.env) {
  return { antes: ventanaInicioAntesMinutos(env), despues: ventanaInicioDespuesMinutos(env) };
}

export function aperturaVentanaInicio(fechaProgramada, antesMinutos) {
  return new Date(new Date(fechaProgramada).getTime() - antesMinutos * 60000);
}

// Fin de la ventana = el momento en que un viaje ASIGNADO o CONFIRMADO vence.
export function finVentanaInicio(fechaProgramada, despuesMinutos) {
  return new Date(new Date(fechaProgramada).getTime() + despuesMinutos * 60000);
}

// Pedido de mobile (#5): la ventana de inicio de un viaje como dos instantes,
// para que la app muestre "podes iniciar de 9:00 a 11:30" y habilite el boton
// sin calcularla por su cuenta. Mismos bordes que evaluarVentanaInicio
// (inclusivos). null sin fecha_programada.
export function ventanaInicioDelViaje(fechaProgramada, cfg = configVentana()) {
  if (fechaProgramada == null) return { ventana_inicio_desde: null, ventana_inicio_hasta: null };
  return {
    ventana_inicio_desde: aperturaVentanaInicio(fechaProgramada, cfg.antes),
    ventana_inicio_hasta: finVentanaInicio(fechaProgramada, cfg.despues),
  };
}

// 'ANTES' | 'DENTRO' | 'DESPUES'. Los dos bordes son inclusivos: se puede
// iniciar exactamente en la apertura y exactamente en el cierre.
export function evaluarVentanaInicio(ahora, fechaProgramada, { antes, despues }) {
  const t = new Date(ahora).getTime();
  if (t < aperturaVentanaInicio(fechaProgramada, antes).getTime()) return 'ANTES';
  if (t > finVentanaInicio(fechaProgramada, despues).getTime()) return 'DESPUES';
  return 'DENTRO';
}

// La fecha_programada a partir de la cual un viaje YA vencio: todo viaje con
// fecha_programada < este valor tiene la ventana cerrada. Es la condicion que
// van en los WHERE (vencer) y en los WHERE de confirmar/iniciar (no vencido).
export function fechaProgramadaLimiteVencimiento(ahora, despuesMinutos) {
  return new Date(new Date(ahora).getTime() - despuesMinutos * 60000);
}

// "HH:MM" en hora de Buenos Aires, para los mensajes de error.
export function horaLocal(fecha) {
  return new Date(fecha).toLocaleTimeString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
