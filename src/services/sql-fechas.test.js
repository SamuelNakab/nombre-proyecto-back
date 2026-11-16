import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { fechaUtc } from './sql-fechas.js';

describe('fechaUtc', () => {
  it('convierte el PARAMETRO a timestamp en UTC (la columna queda sin tocar)', () => {
    const f = new Date('2026-11-15T03:00:00Z');
    const sql = Prisma.sql`SELECT 1 FROM viajes WHERE creado_en >= ${fechaUtc(f)}`;
    expect(sql.sql).toBe("SELECT 1 FROM viajes WHERE creado_en >= (?::timestamptz AT TIME ZONE 'UTC')");
    expect(sql.values).toEqual([f]);
  });
});
