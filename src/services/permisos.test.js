import { describe, it, expect } from 'vitest';
import {
  PERMISOS,
  TODOS_LOS_PERMISOS,
  PERMISOS_INVITACION_DEFAULT,
  normalizarPermisos,
  permisosEfectivos,
  tienePermiso,
  tiposInvitacionVisibles,
  rolDerivado,
  snapshotAcceso,
  elegirDuenoHuerfano,
  duenoValido,
  schemaPermisos,
  MENSAJE_PERMISO_DESCONOCIDO,
} from './permisos.js';

const { VER_VIAJES, GESTIONAR_VIAJES, ANALYTICS, CHOFERES } = PERMISOS;

describe('normalizarPermisos (fail-closed al leer)', () => {
  it('NULL de la base vale lo mismo que [] (sin permisos)', () => {
    expect(normalizarPermisos(null)).toEqual([]);
    expect(normalizarPermisos(undefined)).toEqual([]);
    expect(normalizarPermisos([])).toEqual([]);
  });
  it('descarta desconocidos, no-strings y repetidos; devuelve el orden canonico', () => {
    expect(normalizarPermisos(['CHOFERES', 'ADMIN', 'VER_VIAJES', 'CHOFERES', 3, null, 'ver_viajes'])).toEqual([
      VER_VIAJES,
      CHOFERES,
    ]);
  });
  it('un no-array no da nada', () => {
    expect(normalizarPermisos('VER_VIAJES')).toEqual([]);
    expect(normalizarPermisos({ 0: 'VER_VIAJES' })).toEqual([]);
  });
});

describe('permisosEfectivos', () => {
  it('el dueño tiene TODOS siempre, aunque la fila diga otra cosa', () => {
    expect(permisosEfectivos({ es_dueno: true, permisos: [] })).toEqual(TODOS_LOS_PERMISOS);
    expect(permisosEfectivos({ es_dueno: true, permisos: null })).toEqual(TODOS_LOS_PERMISOS);
  });
  it('GESTIONAR_VIAJES incluye VER_VIAJES', () => {
    expect(permisosEfectivos({ es_dueno: false, permisos: [GESTIONAR_VIAJES] })).toEqual([VER_VIAJES, GESTIONAR_VIAJES]);
  });
  it('sin permisos (o NULL) no tiene nada', () => {
    expect(permisosEfectivos({ es_dueno: false, permisos: [] })).toEqual([]);
    expect(permisosEfectivos({ es_dueno: false, permisos: null })).toEqual([]);
    expect(permisosEfectivos({ es_dueno: undefined, permisos: ['BASURA'] })).toEqual([]);
  });
  it('es_dueno tiene que ser true literal (no truthy)', () => {
    expect(permisosEfectivos({ es_dueno: 1, permisos: [] })).toEqual([]);
    expect(permisosEfectivos({ es_dueno: 'true', permisos: [] })).toEqual([]);
  });
});

describe('tienePermiso / tiposInvitacionVisibles / rolDerivado / snapshotAcceso', () => {
  it('alcanza con uno', () => {
    expect(tienePermiso({ es_dueno: false, permisos: [CHOFERES] }, GESTIONAR_VIAJES, CHOFERES)).toBe(true);
    expect(tienePermiso({ es_dueno: false, permisos: [ANALYTICS] }, GESTIONAR_VIAJES, CHOFERES)).toBe(false);
    expect(tienePermiso({ es_dueno: false, permisos: [GESTIONAR_VIAJES] }, VER_VIAJES)).toBe(true);
    expect(tienePermiso(null, VER_VIAJES)).toBe(false);
  });
  it('invitaciones: dueño ve MIEMBRO y CHOFER; CHOFERES solo CHOFER; el resto nada', () => {
    expect(tiposInvitacionVisibles({ es_dueno: true, permisos: [] })).toEqual(['MIEMBRO', 'CHOFER']);
    expect(tiposInvitacionVisibles({ es_dueno: false, permisos: [CHOFERES] })).toEqual(['CHOFER']);
    expect(tiposInvitacionVisibles({ es_dueno: false, permisos: [GESTIONAR_VIAJES, ANALYTICS] })).toEqual([]);
  });
  it('rol derivado y snapshot', () => {
    expect(rolDerivado(true)).toBe('RESPONSABLE');
    expect(rolDerivado(false)).toBe('MIEMBRO');
    expect(snapshotAcceso({ es_dueno: false, permisos: [GESTIONAR_VIAJES] })).toEqual({
      es_dueno: false,
      permisos: [VER_VIAJES, GESTIONAR_VIAJES],
    });
    expect(snapshotAcceso({ es_dueno: true })).toEqual({ es_dueno: true, permisos: TODOS_LOS_PERMISOS });
  });
  it('el default de invitacion es VER_VIAJES + ANALYTICS', () => {
    expect([...PERMISOS_INVITACION_DEFAULT].sort()).toEqual([ANALYTICS, VER_VIAJES].sort());
  });
});

describe('schemaPermisos (al escribir)', () => {
  it('normaliza y deduplica', () => {
    expect(schemaPermisos.parse([CHOFERES, VER_VIAJES, CHOFERES])).toEqual([VER_VIAJES, CHOFERES]);
    expect(schemaPermisos.parse([])).toEqual([]);
  });
  it('un valor desconocido es 400 con la lista de validos', () => {
    const r = schemaPermisos.safeParse([VER_VIAJES, 'ADMIN']);
    expect(r.success).toBe(false);
    expect(r.error.issues[0].message).toBe(MENSAJE_PERMISO_DESCONOCIDO);
  });
  it('no-lista o null -> invalido', () => {
    expect(schemaPermisos.safeParse(null).success).toBe(false);
    expect(schemaPermisos.safeParse('VER_VIAJES').success).toBe(false);
    expect(schemaPermisos.safeParse([1]).success).toBe(false);
  });
});

describe('dueño huerfano', () => {
  const m = (id_miembro, id_usuario, rol, fecha) => ({ id_miembro, id_usuario, rol, fecha_alta: new Date(fecha) });

  it('el RESPONSABLE activo mas antiguo', () => {
    const elegido = elegirDuenoHuerfano([
      m(3, 30, 'MIEMBRO', '2026-01-01'),
      m(5, 50, 'RESPONSABLE', '2026-03-01'),
      m(4, 40, 'RESPONSABLE', '2026-02-01'),
    ]);
    expect(elegido.id_usuario).toBe(40);
  });
  it('sin responsables: el miembro activo mas antiguo; desempate por id_miembro', () => {
    expect(
      elegirDuenoHuerfano([m(9, 90, 'MIEMBRO', '2026-05-01'), m(8, 80, 'MIEMBRO', '2026-05-01'), m(7, 70, 'MIEMBRO', '2026-06-01')])
        .id_usuario
    ).toBe(80);
  });
  it('sin nadie -> null', () => {
    expect(elegirDuenoHuerfano([])).toBeNull();
    expect(elegirDuenoHuerfano(null)).toBeNull();
  });
  it('duenoValido: id_dueno no null y su membresia activa', () => {
    expect(duenoValido({ id_dueno: 1, dueno_activo: true })).toBe(true);
    expect(duenoValido({ id_dueno: null, dueno_activo: false })).toBe(false);
    expect(duenoValido({ id_dueno: 1, dueno_activo: false })).toBe(false);
  });
});
