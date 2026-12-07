// Suspension perezosa y cambios del admin, con prisma mockeado.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => {
  const m = {
    organizacion: { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    historialSuscripcion: { create: vi.fn(), findMany: vi.fn() },
    miembroOrganizacion: { count: vi.fn() },
    $executeRaw: vi.fn(async () => 1),
  };
  m.$transaction = vi.fn(async (fn) => fn(m));
  return m;
});
vi.mock('../config/prisma.js', () => ({ default: db }));

const { exigirSuscripcionOperativa, suspenderSiVencio, cambiarSuscripcionAdmin } = await import('./suscripcion.service.js');
const DIA = 86_400_000;
const hace = (d) => new Date(Date.now() - d * DIA);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('exigirSuscripcionOperativa', () => {
  it('prueba vigente: pasa sin escribir nada', async () => {
    db.organizacion.findUnique.mockResolvedValue({ id_organizacion: 3, estado: 'TRIAL', prueba_hasta: new Date(Date.now() + 5 * DIA) });
    await expect(exigirSuscripcionOperativa(3, 'No')).resolves.toBeTruthy();
    expect(db.organizacion.updateMany).not.toHaveBeenCalled();
  });

  it('en gracia: pasa', async () => {
    db.organizacion.findUnique.mockResolvedValue({ id_organizacion: 3, estado: 'TRIAL', prueba_hasta: hace(1) });
    await expect(exigirSuscripcionOperativa(3, 'No')).resolves.toBeTruthy();
  });

  it('pasada la gracia: la suspende (condicionado a lo leido), deja historial y da 403 con codigo y motivo', async () => {
    const vieja = { id_organizacion: 3, estado: 'TRIAL', prueba_hasta: hace(10), activa_hasta: null };
    db.organizacion.findUnique
      .mockResolvedValueOnce(vieja)
      .mockResolvedValueOnce({ ...vieja, estado: 'SUSPENDIDA', motivo_suspension: 'VENCIMIENTO' });
    db.organizacion.updateMany.mockResolvedValue({ count: 1 });
    const err = await exigirSuscripcionOperativa(3, 'La PyME esta suspendida: no puede crear ni modificar viajes').catch((e) => e);
    expect(err.status).toBe(403);
    expect(err.message).toMatch(/^La PyME esta suspendida: no puede crear ni modificar viajes \(la prueba/);
    expect(err.extra).toMatchObject({ codigo: 'PYME_SUSPENDIDA', motivo: 'VENCIMIENTO' });
    expect(db.organizacion.updateMany.mock.calls[0][0].where).toEqual({ id_organizacion: 3, estado: 'TRIAL', prueba_hasta: vieja.prueba_hasta, activa_hasta: null });
    expect(db.historialSuscripcion.create.mock.calls[0][0].data).toMatchObject({ accion: 'VENCIDA', estado_antes: 'TRIAL', estado_despues: 'SUSPENDIDA' });
  });

  it('dos a la vez: el que pierde (count 0) no deja una segunda fila de historial', async () => {
    const vieja = { id_organizacion: 3, estado: 'TRIAL', prueba_hasta: hace(10), activa_hasta: null };
    db.organizacion.findUnique.mockResolvedValue({ ...vieja, estado: 'SUSPENDIDA', motivo_suspension: 'VENCIMIENTO' });
    db.organizacion.updateMany.mockResolvedValue({ count: 0 });
    await suspenderSiVencio(vieja);
    expect(db.historialSuscripcion.create).not.toHaveBeenCalled();
  });

  it('suspendida por el admin: 403 con motivo ADMIN', async () => {
    db.organizacion.findUnique.mockResolvedValue({ id_organizacion: 3, estado: 'SUSPENDIDA', motivo_suspension: 'ADMIN' });
    const err = await exigirSuscripcionOperativa(3, 'No').catch((e) => e);
    expect(err.status).toBe(403);
    expect(err.extra.motivo).toBe('ADMIN');
  });

  it('PyME inexistente: 404', async () => {
    db.organizacion.findUnique.mockResolvedValue(null);
    expect((await exigirSuscripcionOperativa(9, 'No').catch((e) => e)).status).toBe(404);
  });
});

describe('cambiarSuscripcionAdmin', () => {
  it('extiende la prueba con lock de la PyME e historial con el admin', async () => {
    const hasta = new Date(Date.now() + 40 * DIA);
    db.organizacion.findUnique.mockResolvedValue({ id_organizacion: 3, estado: 'SUSPENDIDA', motivo_suspension: 'VENCIMIENTO', prueba_hasta: hace(10) });
    db.miembroOrganizacion.count.mockResolvedValue(1);
    db.organizacion.update.mockResolvedValue({ id_organizacion: 3, estado: 'TRIAL', prueba_hasta: hasta });
    const r = await cambiarSuscripcionAdmin({ id_organizacion: 3, id_admin: 1, estado: 'TRIAL', hasta, nota: 'piloto Flores' });
    expect(db.$executeRaw).toHaveBeenCalled(); // FOR UPDATE de la PyME
    expect(db.organizacion.update.mock.calls[0][0].data).toMatchObject({ estado: 'TRIAL', prueba_hasta: hasta, motivo_suspension: null });
    expect(db.historialSuscripcion.create.mock.calls[0][0].data).toMatchObject({ accion: 'PRUEBA_EXTENDIDA', estado_antes: 'SUSPENDIDA', id_actor: 1, nota: 'piloto Flores' });
    expect(r.suscripcion).toMatchObject({ estado: 'TRIAL', puede_operar: true });
  });

  it('sin fecha para TRIAL -> 400; reactivar sin miembros -> 409', async () => {
    db.organizacion.findUnique.mockResolvedValue({ id_organizacion: 3, estado: 'SUSPENDIDA', motivo_suspension: 'CUENTA_ELIMINADA' });
    expect((await cambiarSuscripcionAdmin({ id_organizacion: 3, id_admin: 1, estado: 'TRIAL', hasta: null }).catch((e) => e)).status).toBe(400);
    db.miembroOrganizacion.count.mockResolvedValue(0);
    expect((await cambiarSuscripcionAdmin({ id_organizacion: 3, id_admin: 1, estado: 'ACTIVA' }).catch((e) => e)).status).toBe(409);
  });
});
