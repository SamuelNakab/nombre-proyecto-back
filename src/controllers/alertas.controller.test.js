// Historial de alertas (listar / marcar vistas) y tokens de push, con prisma
// mockeado.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  alertaOrganizacion: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
  alertaVista: { createMany: vi.fn() },
  pushToken: { upsert: vi.fn(), update: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  $executeRaw: vi.fn(),
}));
vi.mock('../config/prisma.js', () => ({ default: db }));
vi.mock('../config/redis.js', () => ({ default: { on: vi.fn(), status: 'end' } }));

const ctrl = await import('./alertas.controller.js');
const { guardarAlerta } = await import('../services/alertas.service.js');

function respuesta() {
  const res = { statusCode: null, body: undefined };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  return res;
}
const req = (extra) => ({ id_organizacion: 3, usuario: { id_usuario: 10 }, query: {}, body: {}, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  db.alertaOrganizacion.count.mockResolvedValue(4);
});

describe('GET /api/organizaciones/:id/alertas', () => {
  it('scopeado a la PyME, mas nuevas primero, con vista POR USUARIO', async () => {
    db.alertaOrganizacion.findMany.mockResolvedValue([
      { id_alerta: 2, id_organizacion: 3, id_viaje: 9, tipo: 'DESVIO', mensaje: 'm', datos: null, fecha: new Date(), vistas: [{ id_usuario: 10 }] },
      { id_alerta: 1, id_organizacion: 3, id_viaje: null, tipo: 'CHOFER_DESVINCULADO', mensaje: 'n', datos: null, fecha: new Date(), vistas: [] },
    ]);
    const res = respuesta();
    await ctrl.listar(req({ query: { page: '1', limit: '2', solo_no_vistas: 'true' } }), res);
    expect(res.statusCode).toBe(200);
    const q = db.alertaOrganizacion.findMany.mock.calls[0][0];
    expect(q.where).toEqual({ id_organizacion: 3, vistas: { none: { id_usuario: 10 } } });
    expect(q.orderBy).toEqual([{ fecha: 'desc' }, { id_alerta: 'desc' }]);
    expect(q.include.vistas.where).toEqual({ id_usuario: 10 });
    expect(res.body.alertas.map((a) => a.vista)).toEqual([true, false]);
    expect(res.body).toMatchObject({ total: 4, no_vistas: 4, page: 1, limit: 2 });
  });

  it('query invalida -> 400 (limit > 100, tipo desconocido)', async () => {
    for (const query of [{ limit: '500' }, { tipo: 'NADA' }, { id_viaje: 'x' }]) {
      const res = respuesta();
      await ctrl.listar(req({ query }), res);
      expect(res.statusCode).toBe(400);
    }
  });
});

describe('PATCH /api/organizaciones/:id/alertas/vistas', () => {
  it('ids de OTRA PyME se ignoran (solo marca las propias, sin filtrar ids)', async () => {
    db.alertaOrganizacion.findMany.mockResolvedValue([{ id_alerta: 5 }]);
    db.alertaVista.createMany.mockResolvedValue({ count: 1 });
    db.alertaOrganizacion.count.mockResolvedValue(0);
    const res = respuesta();
    await ctrl.marcar(req({ body: { ids: [5, 999] } }), res);
    expect(db.alertaOrganizacion.findMany.mock.calls[0][0].where).toEqual({ id_organizacion: 3, id_alerta: { in: [5, 999] } });
    expect(db.alertaVista.createMany).toHaveBeenCalledWith({ data: [{ id_alerta: 5, id_usuario: 10 }], skipDuplicates: true });
    expect(res.body).toEqual({ marcadas: 1, no_vistas: 0 });
  });

  it('todas: true -> un INSERT ... SELECT idempotente', async () => {
    db.$executeRaw.mockResolvedValue(7);
    const res = respuesta();
    await ctrl.marcar(req({ body: { todas: true } }), res);
    expect(db.$executeRaw).toHaveBeenCalled();
    expect(res.body.marcadas).toBe(7);
  });

  it('ids y todas juntos, o ninguno -> 400', async () => {
    for (const body of [{}, { ids: [1], todas: true }, { ids: [] }, { todas: false }]) {
      const res = respuesta();
      await ctrl.marcar(req({ body }), res);
      expect(res.statusCode).toBe(400);
    }
  });
});

describe('guardarAlerta', () => {
  it('tipo desconocido tira; uno valido se guarda y sale por alerta:nueva a la sala de viajes', async () => {
    await expect(guardarAlerta(null, { id_organizacion: 3, tipo: 'OTRO', mensaje: 'x' })).rejects.toThrow();
    db.alertaOrganizacion.create.mockResolvedValue({ id_alerta: 8, id_organizacion: 3, id_viaje: 9, tipo: 'DESVIO', mensaje: 'm', fecha: new Date() });
    const emit = vi.fn();
    const io = { to: vi.fn(() => ({ emit })) };
    const a = await guardarAlerta(io, { id_organizacion: 3, id_viaje: 9, tipo: 'DESVIO', mensaje: 'm' });
    expect(io.to).toHaveBeenCalledWith('organizacion:3:viajes');
    expect(emit).toHaveBeenCalledWith('alerta:nueva', a);
    expect(a.vista).toBe(false);
  });
});

describe('tokens de push', () => {
  const token = 'ExponentPushToken[abc123]';

  it('registra (upsert por token, pasa a esta cuenta) y recorta a los 10 mas nuevos', async () => {
    db.pushToken.findMany.mockResolvedValue([{ id_push_token: 1 }]);
    const res = respuesta();
    await ctrl.registrarPushToken(req({ body: { token, plataforma: 'android' } }), res);
    expect(res.statusCode).toBe(200);
    expect(db.pushToken.upsert).toHaveBeenCalledWith({
      where: { token },
      create: { token, id_usuario: 10, plataforma: 'android' },
      update: { id_usuario: 10, plataforma: 'android' },
    });
    expect(db.pushToken.findMany.mock.calls[0][0].skip).toBe(10);
    expect(db.pushToken.deleteMany).toHaveBeenCalledWith({ where: { id_push_token: { in: [1] } } });
  });

  it('dos registros a la vez (P2002) -> actualiza', async () => {
    db.pushToken.upsert.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
    db.pushToken.findMany.mockResolvedValue([]);
    const res = respuesta();
    await ctrl.registrarPushToken(req({ body: { token } }), res);
    expect(db.pushToken.update).toHaveBeenCalledWith({ where: { token }, data: { id_usuario: 10, plataforma: null } });
    expect(res.statusCode).toBe(200);
  });

  it('token que no es de Expo o plataforma rara -> 400', async () => {
    for (const body of [{}, { token: 'fcm:xyz' }, { token, plataforma: 'symbian' }]) {
      const res = respuesta();
      await ctrl.registrarPushToken(req({ body }), res);
      expect(res.statusCode).toBe(400);
    }
  });

  it('borrar: solo el token de ESTE usuario, idempotente', async () => {
    db.pushToken.deleteMany.mockResolvedValue({ count: 0 });
    const res = respuesta();
    await ctrl.eliminarPushToken(req({ body: { token } }), res);
    expect(db.pushToken.deleteMany).toHaveBeenCalledWith({ where: { token, id_usuario: 10 } });
    expect(res.body).toEqual({ eliminado: false });
  });
});
