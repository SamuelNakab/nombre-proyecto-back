// Sala de VIAJES de la PyME: solo dueño o VER_VIAJES. La conexion une y RE-LEE
// (cubre un cambio de permisos en el medio); sincronizarSalasMiembro une / saca
// TODOS los sockets del usuario y avisa por su sala personal.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const obtenerAcceso = vi.hoisted(() => vi.fn());
vi.mock('../services/acceso-organizacion.service.js', () => ({ obtenerAcceso }));

const { unirSalasPyme, sincronizarSalasMiembro, salasDeViaje, salasTracking, salaViajesOrganizacion, veViajes } = await import('./salas.js');

function socketFalso(id_usuario = 7) {
  const salas = new Set();
  return {
    data: { usuario: { id_usuario } },
    salas,
    join: vi.fn((s) => salas.add(s)),
    leave: vi.fn((s) => salas.delete(s)),
  };
}

function ioFalso() {
  const ops = { joins: [], leaves: [], emits: [] };
  return {
    ops,
    in: (sala) => ({
      socketsJoin: (s) => ops.joins.push([sala, s]),
      socketsLeave: (s) => ops.leaves.push([sala, s]),
    }),
    to: (sala) => ({ emit: (ev, p) => ops.emits.push([sala, ev, p]) }),
  };
}

beforeEach(() => vi.clearAllMocks());

describe('nombres de sala', () => {
  it('organizacion:{id}:viajes', () => {
    expect(salaViajesOrganizacion(4)).toBe('organizacion:4:viajes');
    expect(salasDeViaje({ id_viaje: 9, id_organizacion: 4 })).toEqual(['viaje:9', 'organizacion:4:viajes']);
    expect(salasDeViaje({ id_viaje: 9, id_organizacion: null })).toEqual(['viaje:9']);
  });
  it('veViajes: dueño o VER_VIAJES (GESTIONAR lo incluye)', () => {
    expect(veViajes({ es_dueno: true, permisos: [] })).toBe(true);
    expect(veViajes({ es_dueno: false, permisos: ['GESTIONAR_VIAJES'] })).toBe(true);
    expect(veViajes({ es_dueno: false, permisos: ['ANALYTICS', 'CHOFERES'] })).toBe(false);
    expect(veViajes(null)).toBe(false);
  });
});

describe('unirSalasPyme (conexion)', () => {
  it('une solo donde puede ver viajes', async () => {
    const s = socketFalso();
    const leer = vi.fn(async (id_org) =>
      id_org === 1 ? { es_dueno: false, permisos: ['VER_VIAJES'] } : { es_dueno: false, permisos: ['ANALYTICS'] }
    );
    const n = await unirSalasPyme(s, [{ id_organizacion: 1 }, { id_organizacion: 2 }], leer);
    expect(n).toBe(1);
    expect([...s.salas]).toEqual(['organizacion:1:viajes']);
  });

  it('RE-LEE despues de unir: si le quitaron VER_VIAJES en el medio, sale', async () => {
    const s = socketFalso();
    const leer = vi
      .fn()
      .mockResolvedValueOnce({ es_dueno: false, permisos: ['VER_VIAJES'] }) // primera lectura
      .mockResolvedValueOnce({ es_dueno: false, permisos: [] }); // re-lectura
    await unirSalasPyme(s, [{ id_organizacion: 1 }], leer);
    expect(leer).toHaveBeenCalledTimes(2);
    expect(s.join).toHaveBeenCalledWith('organizacion:1:viajes');
    expect(s.leave).toHaveBeenCalledWith('organizacion:1:viajes');
    expect(s.salas.size).toBe(0);
  });

  it('si dejo de ser miembro en el medio, tambien sale', async () => {
    const s = socketFalso();
    const leer = vi.fn().mockResolvedValueOnce({ es_dueno: true, permisos: [] }).mockResolvedValueOnce(null);
    await unirSalasPyme(s, [{ id_organizacion: 1 }], leer);
    expect(s.salas.size).toBe(0);
  });
});

describe('sincronizarSalasMiembro', () => {
  it('con VER_VIAJES: une a todos los sockets del usuario y avisa', async () => {
    obtenerAcceso.mockResolvedValueOnce({ es_dueno: false, permisos: ['VER_VIAJES', 'ANALYTICS'] });
    const io = ioFalso();
    await sincronizarSalasMiembro(io, 7, 3);
    expect(io.ops.joins).toEqual([['usuario:7', 'organizacion:3:viajes']]);
    expect(io.ops.emits).toEqual([
      ['usuario:7', 'organizacion:permisos_actualizados', { id_organizacion: 3, es_dueno: false, permisos: ['VER_VIAJES', 'ANALYTICS'] }],
    ]);
  });
  it('sin VER_VIAJES: los saca', async () => {
    obtenerAcceso.mockResolvedValueOnce({ es_dueno: false, permisos: ['ANALYTICS'] });
    const io = ioFalso();
    await sincronizarSalasMiembro(io, 7, 3);
    expect(io.ops.leaves).toEqual([['usuario:7', 'organizacion:3:viajes']]);
  });
  it('si ya no es miembro: { miembro: false }', async () => {
    obtenerAcceso.mockResolvedValueOnce(null);
    const io = ioFalso();
    await sincronizarSalasMiembro(io, 7, 3);
    expect(io.ops.leaves).toHaveLength(1);
    expect(io.ops.emits[0][2]).toEqual({ id_organizacion: 3, miembro: false });
  });
  it('dos del mismo usuario se aplican EN ORDEN aunque la primera lectura tarde mas', async () => {
    let soltar;
    obtenerAcceso
      .mockImplementationOnce(() => new Promise((r) => (soltar = () => r({ es_dueno: false, permisos: ['VER_VIAJES'] }))))
      .mockResolvedValueOnce({ es_dueno: false, permisos: [] });
    const io = ioFalso();
    const a = sincronizarSalasMiembro(io, 7, 3);
    const b = sincronizarSalasMiembro(io, 7, 3);
    await Promise.resolve();
    soltar();
    await Promise.all([a, b]);
    // La ultima aplicada es la de la segunda lectura (sin permisos): termina afuera.
    expect(io.ops.joins).toHaveLength(1);
    expect(io.ops.leaves).toHaveLength(1);
    expect(io.ops.emits.map((e) => e[2].permisos)).toEqual([['VER_VIAJES'], []]);
  });
  it('sin io no hace nada y nunca tira', async () => {
    await expect(sincronizarSalasMiembro(null, 7, 3)).resolves.toBeUndefined();
    obtenerAcceso.mockRejectedValueOnce(new Error('db caida'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sincronizarSalasMiembro(ioFalso(), 7, 3)).resolves.toBeUndefined();
    spy.mockRestore();
  });
});

describe('salasTracking (ETA, desvio y ruta tambien al chofer, pedido de mobile #5)', () => {
  it('viaje de PyME: viaje, sala de viajes de la PyME y la personal del chofer', () => {
    expect(salasTracking({ id_viaje: 9, id_organizacion: 3 }, 42)).toEqual([
      'viaje:9',
      'organizacion:3:viajes',
      'usuario:42',
    ]);
  });

  it('legacy: las de siempre (el conductor ya esta en viaje:{id})', () => {
    expect(salasTracking({ id_viaje: 9, id_organizacion: null }, 42)).toEqual(['viaje:9']);
  });

  it('sin chofer conocido: igual que salasDeViaje', () => {
    expect(salasTracking({ id_viaje: 9, id_organizacion: 3 }, null)).toEqual(salasDeViaje({ id_viaje: 9, id_organizacion: 3 }));
  });

  it('el costo NO usa estas salas: gps.socket lo manda solo a la PyME', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./gps.socket.js', import.meta.url), 'utf8');
    expect(src).toMatch(/iniciarEmisorEta\(io, id_viaje, salasConChofer\)/);
    expect(src).toMatch(/manejarDesvio\(io, id_viaje, lat, lng, ruta, salasConChofer, contextoPyme\)/);
    expect(src).toMatch(/io\.to\(salas\)\.emit\('mapa:actualizar'/);
    expect(src).toMatch(/io\.to\(salasCosto\)\.emit\('costo:actualizar'/);
  });
});
