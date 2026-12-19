// IMPORTACION — conversion de celdas (PURO, sin DB).
//
// Una celda puede llegar como texto (CSV o texto en el Excel), numero o fecha.
// Las fechas del Excel no tienen zona: read-excel-file las devuelve como Date
// con la hora de pared en los componentes UTC. En el JSON de la importacion se
// guardan como { fecha_excel: ISO } (celdaGuardable) y aca se leen asi.
//
// Convenciones argentinas por defecto: dd/mm/aaaa y "1.234,50".

import { localAUtc } from '../serie-fechas.js';

export const esVacio = (v) => v == null || (typeof v === 'string' && v.trim() === '');

// Lo que se guarda en importaciones.datos (JSON): los Date pasan a un objeto
// marcado; el texto se recorta a 500 caracteres.
export function celdaGuardable(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : { fecha_excel: v.toISOString() };
  if (typeof v === 'string') return v.length > 500 ? v.slice(0, 500) : v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v;
  return v == null ? null : String(v).slice(0, 500);
}

const esFechaExcel = (v) => v && typeof v === 'object' && typeof v.fecha_excel === 'string';

// Para mostrar / extras: la celda como texto legible.
export function celdaComoTexto(v) {
  if (esVacio(v)) return null;
  if (esFechaExcel(v)) {
    const d = new Date(v.fecha_excel);
    const dos = (n) => String(n).padStart(2, '0');
    const fecha = `${dos(d.getUTCDate())}/${dos(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
    return d.getUTCHours() || d.getUTCMinutes() ? `${fecha} ${dos(d.getUTCHours())}:${dos(d.getUTCMinutes())}` : fecha;
  }
  return String(v).trim();
}

export function parsearTexto(v, max = 500) {
  const t = celdaComoTexto(v);
  if (t == null) return { valor: null };
  const limpio = t.replace(/\s+/g, ' ').trim();
  return { valor: limpio.length > max ? limpio.slice(0, max) : limpio };
}

// "$ 1.234,50" -> 1234.5 ; "1,234.50" -> 1234.5 ; "1.500" -> 1500 (miles AR);
// "12,5" -> 12.5. Negativos -> error.
export function parsearMonto(v) {
  if (esVacio(v)) return { valor: null };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return { valor: null, error: 'no es un número' };
    if (v < 0) return { valor: null, error: 'es negativo' };
    return { valor: Math.round(v * 100) / 100 };
  }
  if (esFechaExcel(v)) return { valor: null, error: 'es una fecha, no un monto' };
  let s = String(v).trim().replace(/(ars|\$|u\$s|usd|pesos)/gi, '').replace(/\s+/g, '');
  if (s.startsWith('-') || /^\(.*\)$/.test(s)) return { valor: null, error: 'es negativo' };
  if (!/^[0-9.,]+$/.test(s)) return { valor: null, error: 'no es un monto' };
  const ultimoPunto = s.lastIndexOf('.');
  const ultimaComa = s.lastIndexOf(',');
  if (ultimoPunto >= 0 && ultimaComa >= 0) {
    // El ULTIMO separador es el decimal.
    const dec = ultimoPunto > ultimaComa ? '.' : ',';
    const miles = dec === '.' ? ',' : '.';
    s = s.split(miles).join('').replace(dec, '.');
  } else if (ultimaComa >= 0) {
    // AR: la coma es decimal ("12,5"); varias comas = separador de miles
    // ("1,234,567").
    const partes = s.split(',');
    s = partes.length > 2 ? partes.join('') : `${partes[0]}.${partes[1]}`;
  } else if (ultimoPunto >= 0) {
    const partes = s.split('.');
    // AR: el punto es de miles si TODOS los grupos despues del primero tienen 3
    // digitos ("1.500", "1.234.567"); si no, es decimal ("12.5", "1234.50").
    const sonMiles = partes.length > 1 && partes.slice(1).every((p) => p.length === 3) && partes[0].length <= 3;
    s = sonMiles ? partes.join('') : partes.length === 2 ? s : null;
    if (s == null) return { valor: null, error: 'no es un monto' };
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return { valor: null, error: 'no es un monto' };
  return { valor: Math.round(n * 100) / 100 };
}

// Numero generico (km). Misma regla que el monto, acepta "km" al final.
export function parsearNumero(v) {
  if (typeof v === 'string') return parsearMonto(v.replace(/k(il[oó]metros|ms?)?\.?$/i, ''));
  return parsearMonto(v);
}

export const FORMATOS_FECHA = ['DMY', 'MDY', 'YMD'];

const valida = (anio, mes, dia, hora = 0, minuto = 0) => {
  if (!(anio >= 1990 && anio <= 2100 && mes >= 1 && mes <= 12 && hora >= 0 && hora <= 23 && minuto >= 0 && minuto <= 59)) {
    return false;
  }
  const diasMes = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  return dia >= 1 && dia <= diasMes;
};

const anio4 = (a) => {
  const n = Number(a);
  if (a.length === 2) return n <= 69 ? 2000 + n : 1900 + n;
  return n;
};

// Excel guarda las fechas como dias desde 1899-12-30 (con fraccion = hora).
const desdeSerialExcel = (n) => new Date(Math.round((n - 25569) * 86400) * 1000);

// -> { valor: { anio, mes, dia, hora|null, minuto|null } } o { valor: null, error }.
export function parsearFecha(v, formato = 'DMY') {
  if (esVacio(v)) return { valor: null };
  let d = null;
  if (esFechaExcel(v)) d = new Date(v.fecha_excel);
  else if (v instanceof Date) d = v;
  else if (typeof v === 'number' && v > 20000 && v < 80000) d = desdeSerialExcel(v);
  if (d) {
    if (Number.isNaN(d.getTime())) return { valor: null, error: 'no es una fecha' };
    const r = {
      anio: d.getUTCFullYear(),
      mes: d.getUTCMonth() + 1,
      dia: d.getUTCDate(),
      hora: d.getUTCHours() || d.getUTCMinutes() ? d.getUTCHours() : null,
      minuto: d.getUTCHours() || d.getUTCMinutes() ? d.getUTCMinutes() : null,
    };
    return valida(r.anio, r.mes, r.dia) ? { valor: r } : { valor: null, error: 'fecha fuera de rango' };
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]+(\d{1,2})[:.](\d{2})(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/);
  let anio;
  let mes;
  let dia;
  let hora = null;
  let minuto = null;
  if (m) {
    [anio, mes, dia] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (m[4] !== undefined) [hora, minuto] = [Number(m[4]), Number(m[5])];
  } else {
    m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[ ,]+(\d{1,2})[:.](\d{2})(?::\d{2})?\s*(?:hs?)?)?$/i);
    if (!m) return { valor: null, error: 'no es una fecha (usá dd/mm/aaaa)' };
    const [a, b] = [Number(m[1]), Number(m[2])];
    [dia, mes] = formato === 'MDY' ? [b, a] : [a, b];
    anio = anio4(m[3]);
    if (m[4] !== undefined) [hora, minuto] = [Number(m[4]), Number(m[5])];
  }
  if (!valida(anio, mes, dia, hora ?? 0, minuto ?? 0)) return { valor: null, error: 'fecha invalida' };
  return { valor: { anio, mes, dia, hora, minuto } };
}

// "08:30", "8.30", "8 hs", "8:30 hs", una fecha del Excel (solo la hora) o la
// fraccion de dia de Excel (0.354 = 08:30).
export function parsearHora(v) {
  if (esVacio(v)) return { valor: null };
  if (esFechaExcel(v) || v instanceof Date) {
    const d = esFechaExcel(v) ? new Date(v.fecha_excel) : v;
    return { valor: { hora: d.getUTCHours(), minuto: d.getUTCMinutes() } };
  }
  if (typeof v === 'number') {
    if (v >= 0 && v < 1) {
      const min = Math.round(v * 24 * 60);
      return { valor: { hora: Math.floor(min / 60) % 24, minuto: min % 60 } };
    }
    if (Number.isInteger(v) && v >= 0 && v <= 23) return { valor: { hora: v, minuto: 0 } };
    return { valor: null, error: 'no es una hora' };
  }
  const m = String(v).trim().match(/^(\d{1,2})(?:[:.](\d{2}))?(?::\d{2})?\s*(?:hs?\.?|horas)?$/i);
  if (!m) return { valor: null, error: 'no es una hora (usá HH:MM)' };
  const hora = Number(m[1]);
  const minuto = m[2] !== undefined ? Number(m[2]) : 0;
  if (hora > 23 || minuto > 59) return { valor: null, error: 'hora invalida' };
  return { valor: { hora, minuto } };
}

// Fecha (y hora opcional) locales -> instante. Sin hora = 00:00 de Buenos Aires.
export function instanteLocal(fecha, hora) {
  if (!fecha) return null;
  const h = hora ?? (fecha.hora != null ? { hora: fecha.hora, minuto: fecha.minuto } : { hora: 0, minuto: 0 });
  return localAUtc({ anio: fecha.anio, mes: fecha.mes, dia: fecha.dia, hora: h.hora, minuto: h.minuto });
}

// Mira los textos de una columna de fechas: si alguno tiene el primer numero >
// 12 es dd/mm; si el segundo > 12, mm/dd. Si no se puede saber, dd/mm (AR).
export function detectarFormatoFecha(valores) {
  let dmy = false;
  let mdy = false;
  for (const v of valores) {
    if (typeof v !== 'string') continue;
    const m = v.trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/);
    if (!m) continue;
    if (Number(m[1]) > 12) dmy = true;
    if (Number(m[2]) > 12) mdy = true;
  }
  if (mdy && !dmy) return 'MDY';
  return 'DMY';
}

// "ab 123 cd" -> "AB123CD"; "abc-123" -> "ABC123". Solo letras y numeros.
export const normalizarPatente = (p) => (p == null ? null : String(p).toUpperCase().replace(/[^A-Z0-9]/g, '') || null);

// Para comparar nombres: sin tildes, minusculas, espacios simples.
export const normalizarNombre = (n) =>
  String(n ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
