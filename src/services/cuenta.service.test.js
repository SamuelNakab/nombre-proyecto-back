// Borrar la cuenta (Tarea 4) con prisma, Firebase y los servicios de PyME
// mockeados. La integracion contra staging la hace el simulador del front, que
// borra sus dos cuentas (chofer y dueño unico) al terminar.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => {
  const m = {
    conductor: { findUnique: vi.fn(), update: vi.fn() },
    vinculoChofer: { findMany: vi.fn(), count: vi.fn() },
    viaje: { findFirst: vi.fn(), findMany: vi.fn() },
    miembroOrganizacion: { findMany: vi.fn(), count: vi.fn(), update: vi.fn() },
    organizacion: { findUnique: vi.fn(), update: vi.fn() },
    historialSuscripcion: { create: vi.fn() },
    invitacion: { updateMany: vi.fn() },
    serieViaje: { updateMany: vi.fn() },
    usuario: { updateMany: vi.fn() },
    cliente: { updateMany: vi.fn() },
    metodoPago: { updateMany: vi.fn() },
    pushToken: { deleteMany: vi.fn() },
  };
  m.$transaction = vi.fn(async (fn) => fn(m));
  return m;
});
const authMock = vi.hoisted(() => ({ deleteUser: vi.fn() }));
const desvincularChofer = vi.hoisted(() => vi.fn());
const cancelarViajeOrganizacion = vi.hoisted(() => vi.fn());
const registrarHistorialPermiso = vi.hoisted(() => vi.fn());
const olvidarUsuarioSocket = vi.hoisted(() => vi.fn());

vi.mock('../config/prisma.js', () => ({ default: db }));
vi.mock('../config/firebase.js', () => ({ default: { auth: () => authMock } }));
vi.mock('../config/sentry.js', () => ({ reportarError: vi.fn() }));
vi.mock('./vinculo-chofer.service.js', () => ({ desvincularChofer }));
vi.mock('./viaje-interno.service.js', () => ({ cancelarViajeOrganizacion }));
vi.mock('./cierre-automatico.service.js', () => ({ ponerAlDia: vi.fn(async () => {}) }));
vi.mock('./acceso-organizacion.service.js', () => ({
  bloquearOrganizacion: vi.fn(async () => {}),
  registrarHistorialPermiso,
}));
vi.mock('../sockets/auth.socket.js', () => ({ olvidarUsuarioSocket }));

const { eliminarCuenta, datosAnonimos, esCuentaEliminada, CODIGOS_CUENTA } = await import('./cuenta.service.js');
const { ErrorNegocio } = await import('./error-negocio.js');

const disconnectSockets = vi.fn();
const io = { in: vi.fn(() => ({ disconnectSockets })) };

const CHOFER = { id_usuario: 10, rol: 'CONDUCTOR', firebase_uid: 'uid-chofer', email: 'c@x.com' };
const DUENO = { id_usuario: 20, rol: 'CLIENTE', firebase_uid: 'uid-dueno', email: 'd@x.com' };

async function error(p) {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('no tiro');
}

beforeEach(() => {
  vi.clearAllMocks();
  db.conductor.findUnique.mockResolvedValue({ id_conductor: 7 });
  db.vinculoChofer.findMany.mockResolvedValue([]);
  db.vinculoChofer.count.mockResolvedValue(0);
  db.viaje.findFirst.mockResolvedValue(null);
  db.viaje.findMany.mockResolvedValue([]);
  db.miembroOrganizacion.findMany.mockResolvedValue([]);
  db.miembroOrganizacion.count.mockResolvedValue(0);
  db.usuario.updateMany.mockResolvedValue({ count: 1 });
  desvincularChofer.mockResolvedValue({ viajes_cancelados: [], series_borradas: [] });
  authMock.deleteUser.mockResolvedValue();
});

describe('datos anonimos', () => {
  it('sin datos personales y unicos por usuario', () => {
    const a = datosAnonimos(5, 'x');
    expect(a).toEqual({
      firebase_uid: 'eliminado:5:x',
      nombre: 'Usuario',
      apellido: 'eliminado',
      dni: 'ELIM5',
      email: 'eliminado-5@eliminado.fleter.invalid',
      telefono: null,
    });
    expect(datosAnonimos(6).dni).not.toBe(a.dni);
    expect(esCuentaEliminada(a)).toBe(true);
    expect(esCuentaEliminada({ email: 'ana@gmail.com' })).toBe(false);
  });
});

describe('roles', () => {
  it.each(['ADMIN', 'GERENTE'])('%s -> 403 sin tocar nada', async (rol) => {
    const e = await error(eliminarCuenta({ io, usuario: { ...DUENO, rol } }));
    expect(e.status).toBe(403);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(authMock.deleteUser).not.toHaveBeenCalled();
  });
});

describe('chofer', () => {
  it('con un viaje en curso -> 409 VIAJE_EN_CURSO y no se desvincula ni anonimiza', async () => {
    db.viaje.findFirst.mockResolvedValue({ id_viaje: 99 });
    const e = await error(eliminarCuenta({ io, usuario: CHOFER }));
    expect(e.status).toBe(409);
    expect(e.extra).toMatchObject({ codigo: CODIGOS_CUENTA.VIAJE_EN_CURSO, en_curso: 99 });
    expect(desvincularChofer).not.toHaveBeenCalled();
    expect(db.usuario.updateMany).not.toHaveBeenCalled();
  });

  it('se desvincula de TODAS sus PyMEs, anonimiza, borra en Firebase y corta los sockets', async () => {
    db.vinculoChofer.findMany.mockResolvedValue([{ id_organizacion: 1 }, { id_organizacion: 2 }]);
    desvincularChofer
      .mockResolvedValueOnce({ viajes_cancelados: [5], series_borradas: [3] })
      .mockResolvedValueOnce({ viajes_cancelados: [6], series_borradas: [] });
    const r = await eliminarCuenta({ io, usuario: CHOFER });

    expect(desvincularChofer).toHaveBeenCalledTimes(2);
    expect(desvincularChofer.mock.calls[0][0]).toMatchObject({
      id_organizacion: 1,
      id_conductor: 7,
      actor: { origen: 'CHOFER', id_usuario: 10 },
    });
    expect(r).toEqual({ viajes_cancelados: [5, 6], series_borradas: [3], pymes_suspendidas: [] });

    const upd = db.usuario.updateMany.mock.calls[0][0];
    expect(upd.where).toEqual({ id_usuario: 10, firebase_uid: 'uid-chofer' });
    expect(upd.data).toMatchObject({ nombre: 'Usuario', apellido: 'eliminado', telefono: null, dni: 'ELIM10' });
    expect(db.conductor.update).toHaveBeenCalledWith({
      where: { id_conductor: 7 },
      data: { nro_licencia: null, licencia_vencimiento: null },
    });
    expect(authMock.deleteUser).toHaveBeenCalledWith('uid-chofer');
    expect(db.pushToken.deleteMany).toHaveBeenCalledWith({ where: { id_usuario: 10 } });
    expect(olvidarUsuarioSocket).toHaveBeenCalledWith('uid-chofer');
    expect(io.in).toHaveBeenCalledWith('usuario:10');
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('un vinculo que otro corto en el medio (404) se saltea', async () => {
    db.vinculoChofer.findMany.mockResolvedValue([{ id_organizacion: 1 }]);
    desvincularChofer.mockRejectedValue(new ErrorNegocio(404, 'No hay un vinculo activo con ese chofer'));
    await eliminarCuenta({ io, usuario: CHOFER });
    expect(db.usuario.updateMany).toHaveBeenCalled();
  });

  it('desvincular encuentra un viaje en curso (carrera con iniciar) -> 409 VIAJE_EN_CURSO', async () => {
    db.vinculoChofer.findMany.mockResolvedValue([{ id_organizacion: 1 }]);
    desvincularChofer.mockRejectedValue(new ErrorNegocio(409, 'x', { en_curso: 44 }));
    const e = await error(eliminarCuenta({ io, usuario: CHOFER }));
    expect(e.extra).toMatchObject({ codigo: 'VIAJE_EN_CURSO', en_curso: 44 });
    expect(db.usuario.updateMany).not.toHaveBeenCalled();
  });

  it('canjeo un codigo entre los chequeos y la tx final -> 409 y rollback', async () => {
    db.vinculoChofer.count.mockResolvedValue(1);
    const e = await error(eliminarCuenta({ io, usuario: CHOFER }));
    expect(e.status).toBe(409);
    expect(db.usuario.updateMany).not.toHaveBeenCalled();
    expect(authMock.deleteUser).not.toHaveBeenCalled();
  });
});

describe('miembro de una PyME', () => {
  const membresia = (id_dueno) => ({ id_organizacion: 3, organizacion: { id_dueno } });
  const filaTx = { id_miembro: 30, id_organizacion: 3, permisos: ['VER_VIAJES'] };

  it('miembro comun: se va de la PyME (IRSE) y la PyME no cambia', async () => {
    db.miembroOrganizacion.findMany.mockResolvedValueOnce([membresia(1)]).mockResolvedValueOnce([filaTx]);
    db.organizacion.findUnique.mockResolvedValue({ id_dueno: 1 });
    const r = await eliminarCuenta({ io, usuario: DUENO });
    expect(db.organizacion.update).not.toHaveBeenCalled();
    expect(db.miembroOrganizacion.update).toHaveBeenCalledWith({
      where: { id_miembro: 30 },
      data: expect.objectContaining({ activo: false, motivo_baja: 'SE_FUE', baja_por_id_usuario: 20 }),
    });
    expect(registrarHistorialPermiso.mock.calls[0][1]).toMatchObject({ accion: 'IRSE', id_usuario_afectado: 20 });
    expect(r.pymes_suspendidas).toEqual([]);
    expect(desvincularChofer).not.toHaveBeenCalled();
  });

  it('dueño con otros miembros -> 409 DUENO_CON_MIEMBROS sin tocar nada', async () => {
    db.miembroOrganizacion.findMany.mockResolvedValueOnce([membresia(20)]);
    db.miembroOrganizacion.count.mockResolvedValue(2);
    const e = await error(eliminarCuenta({ io, usuario: DUENO }));
    expect(e.status).toBe(409);
    expect(e.extra.codigo).toBe('DUENO_CON_MIEMBROS');
    expect(db.invitacion.updateMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('dueño con un viaje en curso en la PyME -> 409 VIAJE_EN_CURSO', async () => {
    db.miembroOrganizacion.findMany.mockResolvedValueOnce([membresia(20)]);
    db.viaje.findFirst.mockResolvedValue({ id_viaje: 8 });
    const e = await error(eliminarCuenta({ io, usuario: DUENO }));
    expect(e.extra).toMatchObject({ codigo: 'VIAJE_EN_CURSO', en_curso: 8 });
    expect(desvincularChofer).not.toHaveBeenCalled();
  });

  it('dueño UNICO: revoca codigos, desvincula choferes, cancela lo que queda y la PyME queda SUSPENDIDA sin dueño', async () => {
    db.miembroOrganizacion.findMany.mockResolvedValueOnce([membresia(20)]).mockResolvedValueOnce([filaTx]);
    db.vinculoChofer.findMany.mockResolvedValue([{ id_conductor: 7 }]);
    desvincularChofer.mockResolvedValue({ viajes_cancelados: [11], series_borradas: [2] });
    db.viaje.findMany.mockResolvedValue([{ id_viaje: 12 }]);
    cancelarViajeOrganizacion.mockResolvedValue({});
    db.organizacion.findUnique.mockResolvedValue({ id_dueno: 20 });

    const r = await eliminarCuenta({ io, usuario: DUENO });

    expect(db.invitacion.updateMany.mock.calls[0][0].where).toMatchObject({ id_organizacion: 3, fecha_uso: null, fecha_revocacion: null });
    expect(desvincularChofer.mock.calls[0][0]).toMatchObject({
      id_organizacion: 3,
      id_conductor: 7,
      actor: { origen: 'ORGANIZACION', id_usuario: 20 },
    });
    expect(cancelarViajeOrganizacion.mock.calls[0][0]).toMatchObject({ id_organizacion: 3, id_viaje: 12, id_usuario: 20 });
    expect(db.serieViaje.updateMany.mock.calls[0][0].where).toEqual({ id_organizacion: 3, estado: 'ACTIVA' });
    expect(db.organizacion.update).toHaveBeenCalledWith({
      where: { id_organizacion: 3 },
      data: { estado: 'SUSPENDIDA', id_dueno: null, motivo_suspension: 'CUENTA_ELIMINADA', suspendida_en: expect.any(Date) },
    });
    expect(db.historialSuscripcion.create.mock.calls[0][0].data).toMatchObject({ id_organizacion: 3, accion: 'CUENTA_ELIMINADA', estado_despues: 'SUSPENDIDA' });
    expect(registrarHistorialPermiso.mock.calls[0][1].antes).toEqual({ es_dueno: true, permisos: expect.any(Array) });
    expect(r).toEqual({ viajes_cancelados: [11, 12], series_borradas: [2], pymes_suspendidas: [3] });
    expect(db.cliente.updateMany).toHaveBeenCalledWith({
      where: { id_usuario: 20 },
      data: { cuit: null, nombre_empresa: null, direccion_principal: null },
    });
    expect(authMock.deleteUser).toHaveBeenCalledWith('uid-dueno');
  });

  it('dueño unico y entro alguien antes de la tx final -> 409 y rollback', async () => {
    db.miembroOrganizacion.findMany.mockResolvedValueOnce([membresia(20)]).mockResolvedValueOnce([filaTx]);
    db.miembroOrganizacion.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    db.organizacion.findUnique.mockResolvedValue({ id_dueno: 20 });
    const e = await error(eliminarCuenta({ io, usuario: DUENO }));
    expect(e.extra.codigo).toBe('DUENO_CON_MIEMBROS');
    expect(db.usuario.updateMany).not.toHaveBeenCalled();
  });
});

describe('despues del commit', () => {
  it('Firebase falla -> la cuenta igual queda borrada (anonimizada) y no tira', async () => {
    authMock.deleteUser.mockRejectedValue(Object.assign(new Error('caido'), { code: 'app/network-error' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(eliminarCuenta({ io, usuario: CHOFER })).resolves.toBeTruthy();
    expect(db.usuario.updateMany).toHaveBeenCalled();
  });

  it('dos DELETE a la vez: el segundo matchea 0 filas -> 409', async () => {
    db.usuario.updateMany.mockResolvedValue({ count: 0 });
    const e = await error(eliminarCuenta({ io, usuario: CHOFER }));
    expect(e.status).toBe(409);
    expect(authMock.deleteUser).not.toHaveBeenCalled();
  });
});
