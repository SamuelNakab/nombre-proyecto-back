import { describe, it, expect } from 'vitest';
import {
  generarBuckets,
  indiceBucket,
  resolverRango,
  agruparPorDefecto,
  diasEntre,
  MAX_BUCKETS,
} from './analytics-rango.js';
import { formatearFecha } from './serie-fechas.js';

const f = (s) => {
  const [anio, mes, dia] = s.split('-').map(Number);
  return { anio, mes, dia };
};
const rangos = (bs) => bs.map((b) => `${formatearFecha(b.desde)}..${formatearFecha(b.hasta)}`);

describe('buckets de semana (bloques de 7 desde `desde`, NO semanas de lunes)', () => {
  it('dia 1 de un mes de 31: 1-7, 8-14, 15-21, 22-28, 29-31', () => {
    const bs = generarBuckets(f('2026-10-01'), f('2026-10-31'), 'semana');
    expect(rangos(bs)).toEqual([
      '2026-10-01..2026-10-07',
      '2026-10-08..2026-10-14',
      '2026-10-15..2026-10-21',
      '2026-10-22..2026-10-28',
      '2026-10-29..2026-10-31',
    ]);
    expect(bs[0].etiqueta).toBe('01/10–07/10');
  });
  it('mes de 30: el ultimo es 29-30', () => {
    const bs = generarBuckets(f('2026-11-01'), f('2026-11-30'), 'semana');
    expect(rangos(bs).at(-1)).toBe('2026-11-29..2026-11-30');
    expect(bs).toHaveLength(5);
  });
  it('mes de 28 (febrero no bisiesto): exactamente 4 bloques, sin resto', () => {
    const bs = generarBuckets(f('2027-02-01'), f('2027-02-28'), 'semana');
    expect(rangos(bs)).toEqual([
      '2027-02-01..2027-02-07',
      '2027-02-08..2027-02-14',
      '2027-02-15..2027-02-21',
      '2027-02-22..2027-02-28',
    ]);
  });
  it('rango que cruza meses: los bloques siguen contando desde `desde`', () => {
    const bs = generarBuckets(f('2026-10-27'), f('2026-11-12'), 'semana');
    expect(rangos(bs)).toEqual(['2026-10-27..2026-11-02', '2026-11-03..2026-11-09', '2026-11-10..2026-11-12']);
    expect(bs[0].etiqueta).toBe('27/10–02/11');
  });
});

describe('buckets de dia y de mes', () => {
  it('dia: uno por dia, con etiqueta DD/MM', () => {
    const bs = generarBuckets(f('2026-12-30'), f('2027-01-02'), 'dia');
    expect(bs.map((b) => b.etiqueta)).toEqual(['30/12', '31/12', '01/01', '02/01']);
  });
  it('mes con rango "Todo": el primero arranca en la creacion y el ultimo se recorta a hasta', () => {
    const bs = generarBuckets(f('2025-11-17'), f('2026-02-10'), 'mes');
    expect(rangos(bs)).toEqual([
      '2025-11-17..2025-11-30',
      '2025-12-01..2025-12-31',
      '2026-01-01..2026-01-31',
      '2026-02-01..2026-02-10',
    ]);
    expect(bs.map((b) => b.etiqueta)).toEqual(['nov 2025', 'dic 2025', 'ene 2026', 'feb 2026']);
  });
  it('mes en febrero bisiesto termina el 29', () => {
    const bs = generarBuckets(f('2028-01-15'), f('2028-03-05'), 'mes');
    expect(rangos(bs)[1]).toBe('2028-02-01..2028-02-29');
  });
  it('indiceBucket ubica cada dia en su bucket', () => {
    const bs = generarBuckets(f('2026-10-01'), f('2026-10-31'), 'semana');
    expect(indiceBucket(bs, f('2026-10-01'))).toBe(0);
    expect(indiceBucket(bs, f('2026-10-07'))).toBe(0);
    expect(indiceBucket(bs, f('2026-10-08'))).toBe(1);
    expect(indiceBucket(bs, f('2026-10-31'))).toBe(4);
    expect(indiceBucket(bs, f('2026-11-01'))).toBe(-1);
  });
});

describe('resolverRango', () => {
  const ahora = new Date('2026-11-15T15:00:00Z'); // 12:00 en Buenos Aires
  const creadoEn = new Date('2025-03-10T02:00:00Z'); // 9/3 a la noche en Buenos Aires

  it('sin desde ni hasta: el mes actual completo, agrupado por semana', () => {
    const r = resolverRango({ ahora, creadoEn });
    expect(formatearFecha(r.desde)).toBe('2026-11-01');
    expect(formatearFecha(r.hasta)).toBe('2026-11-30');
    expect(r.todo).toBe(false);
    expect(r.agrupar).toBe('semana');
    expect(formatearFecha(r.anterior.desde)).toBe('2026-10-02');
    expect(formatearFecha(r.anterior.hasta)).toBe('2026-10-31');
  });
  it('sin desde: "Todo" desde el dia LOCAL de creacion, sin periodo anterior, por mes', () => {
    const r = resolverRango({ hasta: '2026-11-15', ahora, creadoEn });
    expect(formatearFecha(r.desde)).toBe('2025-03-09');
    expect(r.todo).toBe(true);
    expect(r.anterior).toBeNull();
    expect(r.agrupar).toBe('mes');
  });
  it('sin hasta: hoy local', () => {
    const r = resolverRango({ desde: '2026-11-10', ahora, creadoEn });
    expect(formatearFecha(r.hasta)).toBe('2026-11-15');
    expect(r.agrupar).toBe('dia');
  });
  it('limites UTC de hora argentina: [00:00 local de desde, 00:00 local del dia siguiente a hasta)', () => {
    const r = resolverRango({ desde: '2026-11-01', hasta: '2026-11-30', ahora, creadoEn });
    expect(r.ini.toISOString()).toBe('2026-11-01T03:00:00.000Z');
    expect(r.fin.toISOString()).toBe('2026-12-01T03:00:00.000Z');
  });
  it('defaults de agrupar: 14 -> dia, 15..92 -> semana, 93 -> mes', () => {
    expect(agruparPorDefecto(14)).toBe('dia');
    expect(agruparPorDefecto(15)).toBe('semana');
    expect(agruparPorDefecto(92)).toBe('semana');
    expect(agruparPorDefecto(93)).toBe('mes');
    expect(diasEntre(f('2026-01-01'), f('2026-01-01'))).toBe(1);
  });
  it('errores: fecha invalida, desde > hasta, agrupar invalido, demasiados buckets', () => {
    expect(resolverRango({ desde: '2026-02-30', ahora, creadoEn }).error).toMatch(/desde/);
    expect(resolverRango({ desde: '2026-11-10', hasta: '2026-11-01', ahora, creadoEn }).error).toBe(
      'desde no puede ser posterior a hasta'
    );
    expect(resolverRango({ agrupar: 'anio', ahora, creadoEn }).error).toMatch(/agrupar/);
    expect(resolverRango({ desde: '2024-01-01', hasta: '2026-01-01', agrupar: 'dia', ahora, creadoEn }).error).toMatch(
      new RegExp(String(MAX_BUCKETS))
    );
  });
});
