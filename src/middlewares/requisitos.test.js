// DENEGADO POR DEFECTO: cada ruta de /api/organizaciones declara EXACTAMENTE un
// requisito (requiereMiembro / requiereDueno() / requierePermiso(...) /
// requiereAccesoInvitaciones). Unica excepcion: POST / (crear PyME). Tambien las
// rutas nuevas de chofer (VINCULO_CHOFER) y de admin (router entero detras de
// requireRol('ADMIN')).
import { describe, it, expect, vi } from 'vitest';
import { Router } from 'express';

vi.mock('../config/prisma.js', () => ({ default: {} }));
vi.mock('../config/firebase.js', () => ({ default: {} }));
vi.mock('../config/redis.js', () => ({ default: { status: 'end', on: vi.fn() } }));
vi.mock('../sockets/index.js', () => ({ io: null }));

const { rutasConRequisitoInvalido, rutasDelRouter, rolesDelRouter } = await import('./requisitos.js');
const { requiereMiembro, requiereDueno, requierePermiso, REQUISITO } = await import('./organizacion.middleware.js');
const { default: organizaciones } = await import('../routes/organizaciones.routes.js');
const { default: choferes } = await import('../routes/choferes.routes.js');
const { default: admin } = await import('../routes/admin.routes.js');

const handler = (req, res) => res.end();

describe('router de /api/organizaciones', () => {
  it('TODAS las rutas declaran exactamente un requisito (salvo POST /)', () => {
    expect(rutasConRequisitoInvalido(organizaciones, { excepciones: ['POST /'] })).toEqual([]);
  });

  it('POST / es la unica excepcion y no tiene requisito', () => {
    const crear = rutasDelRouter(organizaciones).find((r) => r.clave === 'POST /');
    expect(crear.handlers.filter((h) => h.requisito)).toEqual([]);
  });

  it('la ruta de rol ya no existe', () => {
    expect(rutasDelRouter(organizaciones).map((r) => r.clave)).not.toContain('PUT /:id/miembros/:idUsuario/rol');
  });

  it('requisitos esperados de las rutas sensibles', () => {
    const req = Object.fromEntries(
      rutasDelRouter(organizaciones).map((r) => [r.clave, r.handlers.find((h) => h.requisito)?.requisito])
    );
    expect(req['PUT /:id']).toBe(REQUISITO.DUENO);
    expect(req['PUT /:id/miembros/:idUsuario/permisos']).toBe(REQUISITO.DUENO);
    expect(req['DELETE /:id/miembros/:idUsuario']).toBe(REQUISITO.DUENO);
    expect(req['POST /:id/transferir']).toBe(REQUISITO.DUENO);
    expect(req['GET /:id/permisos/historial']).toBe(REQUISITO.DUENO);
    expect(req['GET /:id']).toBe(REQUISITO.MIEMBRO);
    expect(req['GET /:id/miembros']).toBe(REQUISITO.MIEMBRO);
    expect(req['POST /:id/salir']).toBe(REQUISITO.MIEMBRO);
    expect(req['GET /:id/analytics']).toBe('PERMISO:ANALYTICS');
    expect(req['GET /:id/viajes']).toBe('PERMISO:VER_VIAJES');
    expect(req['POST /:id/viajes']).toBe('PERMISO:GESTIONAR_VIAJES');
    expect(req['GET /:id/choferes']).toBe('PERMISO:CHOFERES|GESTIONAR_VIAJES');
    expect(req['DELETE /:id/choferes/:idConductor']).toBe('PERMISO:CHOFERES');
    expect(req['POST /:id/invitaciones']).toBe(REQUISITO.INVITACIONES);
    // Finanzas (19-12-2026): la plata de la mercaderia, SOLO con FINANZAS.
    for (const clave of [
      'GET /:id/finanzas',
      'GET /:id/viajes/:idViaje/finanzas',
      'PUT /:id/viajes/:idViaje/finanzas',
      'DELETE /:id/viajes/:idViaje/finanzas',
      'GET /:id/productos',
      'POST /:id/productos',
      'PUT /:id/productos/:idProducto',
      'DELETE /:id/productos/:idProducto',
    ]) {
      expect(req[clave], clave).toBe('PERMISO:FINANZAS');
    }
    // Exportar / importar Excel.
    expect(req['GET /:id/exportar']).toBe('PERMISO:VER_VIAJES');
    expect(req['GET /:id/viajes-importados']).toBe('PERMISO:VER_VIAJES');
    for (const clave of [
      'GET /:id/importaciones/plantilla',
      'POST /:id/importaciones',
      'GET /:id/importaciones',
      'GET /:id/importaciones/:idImp',
      'PUT /:id/importaciones/:idImp/mapeo',
      'POST /:id/importaciones/:idImp/confirmar',
      'DELETE /:id/importaciones/:idImp',
    ]) {
      expect(req[clave], clave).toBe('PERMISO:GESTIONAR_VIAJES');
    }
  });

  it('la plantilla de importacion va ANTES de /:idImp (si no, "plantilla" se leeria como un id)', () => {
    const claves = rutasDelRouter(organizaciones).map((r) => r.clave);
    expect(claves.indexOf('GET /:id/importaciones/plantilla')).toBeLessThan(claves.indexOf('GET /:id/importaciones/:idImp'));
  });

  it('el router entero va detras de requireRol(CLIENTE)', () => {
    expect(rolesDelRouter(organizaciones)).toEqual([['CLIENTE']]);
  });
});

describe('el chequeo se pone en ROJO', () => {
  it('con una ruta sin requisito', () => {
    const r = Router();
    r.get('/:id/algo', requiereMiembro, handler);
    r.get('/:id/olvidada', handler);
    expect(rutasConRequisitoInvalido(r)).toEqual([{ clave: 'GET /:id/olvidada', requisitos: [] }]);
  });
  it('con una ruta con DOS requisitos', () => {
    const r = Router();
    r.put('/:id', requiereMiembro, requiereDueno(), handler);
    expect(rutasConRequisitoInvalido(r)).toEqual([{ clave: 'PUT /:id', requisitos: ['MIEMBRO', 'DUENO'] }]);
  });
  it('requierePermiso sin permisos o con uno desconocido tira al armar el router', () => {
    expect(() => requierePermiso()).toThrow();
    expect(() => requierePermiso('ADMIN')).toThrow();
  });
});

describe('rutas nuevas de chofer y admin', () => {
  it('la vista previa del chofer declara VINCULO_CHOFER', () => {
    const r = rutasDelRouter(choferes).find((x) => x.clave === 'GET /mis-organizaciones/:id/desvinculacion');
    expect(r.handlers.filter((h) => h.requisito).map((h) => h.requisito)).toEqual([REQUISITO.VINCULO_CHOFER]);
    expect(rolesDelRouter(choferes)).toEqual([['CONDUCTOR']]);
  });
  it('PUT /organizaciones/:id/dueno esta en el router de admin, detras de requireRol(ADMIN)', () => {
    expect(rutasDelRouter(admin).map((x) => x.clave)).toContain('PUT /organizaciones/:id/dueno');
    expect(rolesDelRouter(admin)).toEqual([['ADMIN']]);
  });
});
