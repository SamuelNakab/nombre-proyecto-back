// Analytics de la PyME — rango y buckets (PURO, sin DB).
//
// Criterio UNICO: un viaje entra por el dia LOCAL (America/Argentina/Buenos_Aires)
// de su fecha_programada. Las fechas de la API son YYYY-MM-DD locales e inclusivas.

import {
  ZONA_HORARIA,
  parsearFecha,
  formatearFecha,
  diasDelMes,
  sumarDias,
  localAUtc,
  hoyLocal,
  partesLocales,
} from './serie-fechas.js';

export const AGRUPACIONES = ['dia', 'semana', 'mes'];
export const MAX_BUCKETS = 400;
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

const DIA_MS = 86_400_000;
const aUtcMs = (f) => Date.UTC(f.anio, f.mes - 1, f.dia);
const comparar = (a, b) => aUtcMs(a) - aUtcMs(b);
const min = (a, b) => (comparar(a, b) <= 0 ? a : b);

// Dias de calendario de a hasta b, inclusivo (a <= b).
export const diasEntre = (a, b) => Math.round((aUtcMs(b) - aUtcMs(a)) / DIA_MS) + 1;

const dos = (n) => String(n).padStart(2, '0');
const ddmm = (f) => `${dos(f.dia)}/${dos(f.mes)}`;

// Default: hasta 14 dias -> dia; hasta 92 -> semana; mas -> mes.
export function agruparPorDefecto(dias) {
  if (dias <= 14) return 'dia';
  if (dias <= 92) return 'semana';
  return 'mes';
}

// Buckets CONTIGUOS que cubren [desde, hasta] (fechas del calendario):
// - dia: uno por dia.
// - semana: bloques de 7 dias contados desde `desde` (NO semanas de lunes); el
//   ultimo se recorta a `hasta` (desde = dia 1 -> 1-7, 8-14, 15-21, 22-28, 29-fin).
// - mes: meses calendario recortados al rango.
// Devuelve [{ desde: {anio,mes,dia}, hasta: {...} , etiqueta }].
export function generarBuckets(desde, hasta, agrupar) {
  const buckets = [];
  let inicio = desde;
  while (comparar(inicio, hasta) <= 0) {
    let fin;
    let etiqueta;
    if (agrupar === 'dia') {
      fin = inicio;
      etiqueta = ddmm(inicio);
    } else if (agrupar === 'semana') {
      fin = min(sumarDias(inicio, 6), hasta);
      etiqueta = `${ddmm(inicio)}–${ddmm(fin)}`;
    } else if (agrupar === 'mes') {
      fin = min({ anio: inicio.anio, mes: inicio.mes, dia: diasDelMes(inicio.anio, inicio.mes) }, hasta);
      etiqueta = `${MESES[inicio.mes - 1]} ${inicio.anio}`;
    } else {
      throw new Error(`generarBuckets: agrupar invalido (${agrupar})`);
    }
    buckets.push({ desde: inicio, hasta: fin, etiqueta });
    if (buckets.length > MAX_BUCKETS) return buckets; // el caller corta con 400
    inicio = sumarDias(fin, 1);
  }
  return buckets;
}

// Indice del bucket de una fecha (los buckets son contiguos y ordenados).
// -1 si cae afuera.
export function indiceBucket(buckets, fecha) {
  const t = aUtcMs(fecha);
  let lo = 0;
  let hi = buckets.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (t < aUtcMs(buckets[m].desde)) hi = m - 1;
    else if (t > aUtcMs(buckets[m].hasta)) lo = m + 1;
    else return m;
  }
  return -1;
}

// Limites UTC [ini, fin) de un rango local inclusivo: sargables contra
// viajes(id_organizacion, fecha_programada).
export const inicioUtc = (f, tz = ZONA_HORARIA) => localAUtc({ ...f, hora: 0, minuto: 0 }, tz);
export const finUtc = (f, tz = ZONA_HORARIA) => inicioUtc(sumarDias(f, 1), tz);

// Resuelve el pedido. Devuelve { error } o el rango:
// - sin desde ni hasta: el mes actual (dia 1 al ultimo dia);
// - sin desde: desde la creacion de la PyME ("Todo", todo = true, sin maximo);
// - sin hasta: hoy.
// 400 si una fecha es invalida, desde > hasta o salen mas de MAX_BUCKETS.
// periodo anterior = mismo largo, inmediatamente antes (null en "Todo").
export function resolverRango({ desde, hasta, agrupar, ahora = new Date(), creadoEn }) {
  const hoy = hoyLocal(ahora);
  if (desde !== undefined && !parsearFecha(desde)) return { error: 'desde debe ser una fecha YYYY-MM-DD válida' };
  if (hasta !== undefined && !parsearFecha(hasta)) return { error: 'hasta debe ser una fecha YYYY-MM-DD válida' };
  if (agrupar !== undefined && !AGRUPACIONES.includes(agrupar)) {
    return { error: `agrupar debe ser ${AGRUPACIONES.join(', ')}` };
  }

  let d;
  let h;
  let todo = false;
  if (desde === undefined && hasta === undefined) {
    d = { anio: hoy.anio, mes: hoy.mes, dia: 1 };
    h = { anio: hoy.anio, mes: hoy.mes, dia: diasDelMes(hoy.anio, hoy.mes) };
  } else {
    h = hasta !== undefined ? parsearFecha(hasta) : hoy;
    if (desde !== undefined) {
      d = parsearFecha(desde);
    } else {
      todo = true;
      const c = partesLocales(creadoEn ?? ahora);
      d = min({ anio: c.anio, mes: c.mes, dia: c.dia }, h);
    }
  }
  if (comparar(d, h) > 0) return { error: 'desde no puede ser posterior a hasta' };

  const dias = diasEntre(d, h);
  const agr = agrupar ?? agruparPorDefecto(dias);
  const buckets = generarBuckets(d, h, agr);
  if (buckets.length > MAX_BUCKETS) {
    return { error: `El rango genera más de ${MAX_BUCKETS} intervalos: usá semana o mes` };
  }

  let anterior = null;
  if (!todo) {
    const aHasta = sumarDias(d, -1);
    const aDesde = sumarDias(d, -dias);
    anterior = { desde: aDesde, hasta: aHasta, ini: inicioUtc(aDesde), fin: finUtc(aHasta) };
  }

  return {
    desde: d,
    hasta: h,
    todo,
    dias,
    agrupar: agr,
    buckets,
    ini: inicioUtc(d),
    fin: finUtc(h),
    anterior,
  };
}

export { formatearFecha };
