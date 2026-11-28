// GET /api/config (pedido de mobile #8): los parametros de negocio que la app
// necesita para validar y mostrar ANTES de pegarle a la API, leidos de las MISMAS
// funciones que usa el backend para decidir (asi no se pueden desincronizar).
// Sin autenticacion: no hay nada secreto (son reglas que igual se ven en los
// mensajes de error). Se lee en cada pedido: cambiar una variable en Railway se
// refleja sin redeploy de codigo. NO va en /health (que es para el monitoreo).
//
// PURA salvo los defaults de cada funcion: `env` inyectable para los tests.

import { anticipacionMinimaMinutos, maxParadasPorViaje } from './viaje-validacion.js';
import { configVentana } from './ventana-inicio.js';
import { licenciaOpcional } from './licencia.js';

// La misma lectura que iniciar, confirmar-parada y la llegada por GPS
// (parseFloat con default 50).
export function radioConfirmacionMetros(env = process.env) {
  return parseFloat(env.RADIO_CONFIRMACION_METROS || '50');
}

export function configPublica(env = process.env) {
  const ventana = configVentana(env);
  return {
    // Un viaje se crea con fecha_programada > ahora + esto.
    anticipacion_minima_minutos: anticipacionMinimaMinutos(env),
    // El chofer inicia entre fecha_programada - antes y fecha_programada + despues;
    // pasado el fin, el viaje vence. Cada viaje trae ventana_inicio_desde / _hasta.
    ventana_inicio: { antes_minutos: ventana.antes, despues_minutos: ventana.despues },
    // Distancia maxima a la parada para iniciar (origen) y confirmar llegada.
    radio_confirmacion_metros: radioConfirmacionMetros(env),
    // Tope de paradas por viaje (crear, editar, series, estimar).
    max_paradas_por_viaje: maxParadasPorViaje(env),
    // Si el registro de chofer puede ir sin licencia (LICENCIA_OPCIONAL).
    licencia_opcional: licenciaOpcional(env),
  };
}
