import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  USUARIO_CONTRAPARTE,
  CLIENTE_CONTRAPARTE,
  CONDUCTOR_CONTRAPARTE,
  CAMPOS_SENSIBLES,
} from './vista-contraparte.js';

// Todas las claves pedidas en un select de Prisma, recorriendo las relaciones.
function clavesPedidas(select, prefijo = '') {
  return Object.entries(select).flatMap(([k, v]) =>
    v && typeof v === 'object' && v.select ? [`${prefijo}${k}`, ...clavesPedidas(v.select, `${prefijo}${k}.`)] : [`${prefijo}${k}`]
  );
}

describe('vista de la contraparte en viajes legacy (lista blanca)', () => {
  it('el usuario de la otra parte: solo id, nombre, apellido y telefono', () => {
    expect(Object.keys(USUARIO_CONTRAPARTE).sort()).toEqual(['apellido', 'id_usuario', 'nombre', 'telefono']);
  });

  it.each([
    ['cliente', CLIENTE_CONTRAPARTE],
    ['conductor', CONDUCTOR_CONTRAPARTE],
  ])('el select del %s no pide ningun campo sensible', (_n, rel) => {
    const claves = clavesPedidas(rel.select).map((c) => c.split('.').pop());
    for (const sensible of CAMPOS_SENSIBLES) expect(claves).not.toContain(sensible);
    expect(Object.values(rel.select).every((v) => v === true || (typeof v === 'object' && v.select))).toBe(true);
  });

  it('cliente y conductor traen id_usuario (lo necesita puedeVerViaje)', () => {
    expect(CLIENTE_CONTRAPARTE.select.id_usuario).toBe(true);
    expect(CONDUCTOR_CONTRAPARTE.select.id_usuario).toBe(true);
  });

  it('GET /api/viajes/:id y mis-viajes ya no incluyen el Usuario completo', () => {
    const src = readFileSync(new URL('../controllers/viajes.controller.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/include:\s*\{\s*usuario:\s*true\s*\}/);
    expect(src).toMatch(/cliente:\s*CLIENTE_CONTRAPARTE/);
    expect(src.match(/conductor:\s*CONDUCTOR_CONTRAPARTE/g)).toHaveLength(2);
  });
});
