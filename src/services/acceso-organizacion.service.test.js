// obtenerAcceso con prisma mockeado: NULL en permisos = sin permisos (la columna
// lo acepta en la base), el SQL lo cubre con COALESCE, y el dueño huerfano se
// resuelve antes de contestar.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));
vi.mock('../config/prisma.js', () => ({ default: prismaMock }));
vi.mock('../sockets/salas.js', () => ({ sincronizarSalasMiembro: vi.fn(async () => {}) }));
vi.mock('../sockets/index.js', () => ({ io: null }));

const { obtenerAcceso, accesoDesdeFila, leerAccesoCrudo } = await import('./acceso-organizacion.service.js');

const sqlDe = (llamada) => llamada[0].join('?');

beforeEach(() => vi.clearAllMocks());

describe('accesoDesdeFila', () => {
  it('permisos NULL -> sin permisos (fail-closed)', () => {
    const a = accesoDesdeFila({ id_miembro: 1, permisos: null, id_dueno: 99, dueno_activo: true }, 5, 7);
    expect(a.es_dueno).toBe(false);
    expect(a.permisos).toEqual([]);
    expect(a.permisos_guardados).toEqual([]);
  });
  it('el dueño tiene todos aunque su fila diga NULL', () => {
    const a = accesoDesdeFila({ id_miembro: 1, permisos: null, id_dueno: 7, dueno_activo: true }, 5, 7);
    expect(a.es_dueno).toBe(true);
    expect(a.permisos).toEqual(['VER_VIAJES', 'GESTIONAR_VIAJES', 'ANALYTICS', 'CHOFERES', 'FINANZAS']);
  });
  it('valores desconocidos guardados en la base se ignoran', () => {
    const a = accesoDesdeFila({ id_miembro: 1, permisos: ['ADMIN', 'ANALYTICS'], id_dueno: 99, dueno_activo: true }, 5, 7);
    expect(a.permisos).toEqual(['ANALYTICS']);
  });
});

describe('obtenerAcceso', () => {
  it('el SQL convierte NULL en [] (COALESCE) y lee membresia + dueño en UNA query', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id_miembro: 3, permisos: null, id_dueno: 99, dueno_activo: true }]);
    const a = await obtenerAcceso(5, 7);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(sqlDe(prismaMock.$queryRaw.mock.calls[0])).toMatch(/COALESCE\(m\.permisos, ARRAY\[\]::text\[\]\)/);
    expect(a).toMatchObject({ es_dueno: false, permisos: [] });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
  it('no miembro -> null', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]);
    expect(await obtenerAcceso(5, 7)).toBeNull();
  });
  it('dueño huerfano -> lo resuelve (tx) y re-lee', async () => {
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ id_miembro: 3, permisos: ['VER_VIAJES'], id_dueno: null, dueno_activo: false }])
      .mockResolvedValueOnce([{ id_miembro: 3, permisos: ['VER_VIAJES'], id_dueno: 7, dueno_activo: true }]);
    prismaMock.$transaction.mockResolvedValueOnce(7);
    const a = await obtenerAcceso(5, 7);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(a.es_dueno).toBe(true);
  });
  it('leerAccesoCrudo filtra por membresia ACTIVA', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]);
    await leerAccesoCrudo(prismaMock, 5, 7);
    expect(sqlDe(prismaMock.$queryRaw.mock.calls[0])).toMatch(/m\.activo = true/);
  });
});
