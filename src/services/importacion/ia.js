// IMPORTACION — mapeo de columnas con IA (API de Anthropic).
//
// Decision del 19-12-2026: una API externa que recibe SOLO los titulos de las
// columnas y hasta 5 filas de ejemplo (cada celda recortada a 60 caracteres) y
// devuelve que columna va a que campo de Fleter. El resto del archivo NO sale
// del servidor: la conversion de todas las filas la hace el codigo
// (transformar.js). Si la IA no esta configurada, falla o tarda, se usa el
// mapeo por reglas (columnas.js) y la PyME corrige a mano: NUNCA bloquea.
//
// Variables: ANTHROPIC_API_KEY (sin ella no se llama), IMPORTACION_IA_HABILITADA
// (default true; false / 0 la apaga), IMPORTACION_IA_MODELO (default
// claude-haiku-5-5), IMPORTACION_IA_TIMEOUT_MS (default 20000).
import { CAMPOS_IMPORTACION } from './columnas.js';
import { validarMapeo } from './columnas.js';
import { FORMATOS_FECHA, celdaComoTexto } from './valores.js';
import { reportarError } from '../../config/sentry.js';

const URL_API = 'https://api.anthropic.com/v1/messages';
const MODELO_DEFAULT = 'claude-haiku-5-5';

export function configIA(env = process.env) {
  const flag = env.IMPORTACION_IA_HABILITADA?.trim().toLowerCase();
  const timeout = Number(env.IMPORTACION_IA_TIMEOUT_MS);
  return {
    habilitada: flag !== 'false' && flag !== '0' && Boolean(env.ANTHROPIC_API_KEY),
    clave: env.ANTHROPIC_API_KEY ?? null,
    modelo: env.IMPORTACION_IA_MODELO?.trim() || MODELO_DEFAULT,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 20000,
  };
}

const recortar = (v) => {
  const t = celdaComoTexto(v);
  return t == null ? null : t.length > 60 ? `${t.slice(0, 60)}…` : t;
};

// El pedido (PURO, testeado): titulos + hasta 5 ejemplos por columna.
export function armarPrompt(encabezados, filas) {
  const muestra = filas.slice(0, 5);
  const columnas = encabezados.map((encabezado, indice) => ({
    indice,
    titulo: encabezado || null,
    ejemplos: muestra.map((f) => recortar(f.celdas[indice])).filter((v) => v != null),
  }));
  const campos = CAMPOS_IMPORTACION.map((c) => ({ campo: c.campo, tipo: c.tipo, descripcion: c.descripcion }));
  return [
    'Sos un asistente que ayuda a una PyME argentina a importar su planilla de fletes (viajes de camiones) a un sistema.',
    'Tenés que decidir qué columna de la planilla corresponde a cada campo del sistema.',
    'Reglas:',
    '- Cada campo va a UNA columna (por su índice) o a null si ninguna corresponde. No inventes.',
    '- Una columna no puede ir a dos campos, salvo "fecha" y "hora" si la columna trae fecha y hora juntas.',
    '- "flete" es lo que se le pagó al transportista por el viaje. "mercaderia_venta" y "mercaderia_costo" son el valor de lo que se transporta, no del viaje.',
    '- formato_fecha: "DMY" si las fechas son día/mes/año (lo normal en Argentina), "MDY" si son mes/día/año, "YMD" si son año-mes-día, o null si no hay fechas en texto.',
    'Respondé SOLO con un JSON, sin texto alrededor, con esta forma:',
    '{"mapeo": {"<campo>": <indice o null>, ...}, "formato_fecha": "DMY" | "MDY" | "YMD" | null}',
    '',
    `Campos del sistema: ${JSON.stringify(campos)}`,
    `Columnas de la planilla: ${JSON.stringify(columnas)}`,
  ].join('\n');
}

// Lee la respuesta del modelo (PURO, testeado). null si no sirve.
export function leerRespuesta(texto, cantidadColumnas) {
  if (typeof texto !== 'string') return null;
  const inicio = texto.indexOf('{');
  const fin = texto.lastIndexOf('}');
  if (inicio < 0 || fin <= inicio) return null;
  let json;
  try {
    json = JSON.parse(texto.slice(inicio, fin + 1));
  } catch {
    return null;
  }
  // Campos desconocidos se descartan (no invalidan todo el mapeo).
  const conocidos = Object.fromEntries(
    Object.entries(json?.mapeo ?? {}).filter(([c]) => CAMPOS_IMPORTACION.some((d) => d.campo === c))
  );
  const { mapeo, error } = validarMapeo(conocidos, cantidadColumnas);
  if (error) return null;
  const formato = FORMATOS_FECHA.includes(json.formato_fecha) ? json.formato_fecha : null;
  return { mapeo, formato_fecha: formato };
}

let ultimoAviso = 0;
function avisar(err) {
  console.warn(`[importacion] IA no disponible, se usan las reglas: ${err.message}`);
  if (Date.now() - ultimoAviso > 60_000) {
    ultimoAviso = Date.now();
    reportarError(err, { contexto: 'importacion-ia', nivel: 'warning' });
  }
}

// -> { mapeo, formato_fecha } o null (sin IA, falla, timeout o respuesta rara).
// fetchFn se inyecta en los tests.
export async function mapeoConIA({ encabezados, filas, fetchFn = fetch, env = process.env }) {
  const cfg = configIA(env);
  if (!cfg.habilitada) return null;
  const inicio = Date.now();
  try {
    const r = await fetchFn(URL_API, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': cfg.clave,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: cfg.modelo,
        max_tokens: 1024,
        temperature: 0,
        messages: [{ role: 'user', content: armarPrompt(encabezados, filas) }],
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const cuerpo = await r.json();
    const texto = (cuerpo?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    const res = leerRespuesta(texto, encabezados.length);
    if (!res) throw new Error('respuesta sin un mapeo valido');
    console.log(`[importacion] mapeo por IA ${Date.now() - inicio}ms (${cfg.modelo})`);
    return res;
  } catch (err) {
    avisar(err);
    return null;
  }
}
