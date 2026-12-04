// Observador de eventos -> historial de alertas + push, con prisma, Expo y el
// historial mockeados.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const db = vi.hoisted(() => ({
  viaje: { findUnique: vi.fn() },
  organizacion: { findUnique: vi.fn() },
  usuario: { findUnique: vi.fn() },
}));
const guardarAlerta = vi.hoisted(() => vi.fn());
const notificarUsuarios = vi.hoisted(() => vi.fn());

vi.mock('../config/prisma.js', () => ({ default: db }));
vi.mock('../config/sentry.js', () => ({ reportarError: vi.fn() }));
vi.mock('./alertas.service.js', () => ({ guardarAlerta }));
vi.mock('./push.service.js', () => ({
  notificarUsuarios,
  pushHabilitado: () => process.env.PUSH_HABILITADO === 'true',
}));

const { manejarEvento, destinatariosPyme, procesarEvento, activarNotificaciones } = await import('./notificaciones.service.js');
const salas = await import('../sockets/salas.js');

const VIAJE = {
  fecha_programada: new Date('2026-12-04T13:00:00.000Z'),
  id_organizacion: 3,
  organizacion: { nombre: 'Distribuidora Sol' },
  conductor: { usuario: { id_usuario: 50, nombre: 'Juan', apellido: 'Perez' } },
};
const ORG = {
  id_dueno: 10,
  miembros: [
    { id_usuario: 10, permisos: [] }, // dueño: todo
    { id_usuario: 11, permisos: ['VER_VIAJES'] },
    { id_usuario: 12, permisos: ['GESTIONAR_VIAJES'] }, // incluye ver
    { id_usuario: 13, permisos: ['ANALYTICS'] }, // NO
    { id_usuario: 14, permisos: null }, // NO (fail-closed)
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PUSH_HABILITADO = 'true';
  db.viaje.findUnique.mockResolvedValue(VIAJE);
  db.organizacion.findUnique.mockResolvedValue(ORG);
  guardarAlerta.mockResolvedValue({ id_alerta: 77 });
  notificarUsuarios.mockResolvedValue({});
});
afterEach(() => {
  delete process.env.PUSH_HABILITADO;
  salas.observarEventosInternos(null);
});

describe('destinatarios en la PyME', () => {
  it('el dueño y los miembros activos con VER_VIAJES (o GESTIONAR), nadie mas', async () => {
    expect(await destinatariosPyme(3)).toEqual([10, 11, 12]);
  });
});

describe('manejarEvento', () => {
  it('rechazo del chofer: alerta en el historial + push a la PyME con id_alerta, nada al chofer', async () => {
    await manejarEvento(null, { id_organizacion: 3 }, 'viaje:rechazado', { id_viaje: 9, id_organizacion: 3 });
    expect(guardarAlerta).toHaveBeenCalledWith(null, expect.objectContaining({ id_organizacion: 3, id_viaje: 9, tipo: 'VIAJE_RECHAZADO' }));
    expect(notificarUsuarios).toHaveBeenCalledTimes(1);
    const [ids, n] = notificarUsuarios.mock.calls[0];
    expect(ids).toEqual([10, 11, 12]);
    expect(n.data).toEqual({ id_viaje: 9, id_organizacion: 3, id_alerta: 77, tipo: 'VIAJE_RECHAZADO' });
    expect(n.body).toMatch(/Juan Perez rechazó/);
  });

  it('asignado: solo push al chofer, sin alerta', async () => {
    await manejarEvento(null, { id_organizacion: 3, id_usuario_chofer: 50 }, 'viaje:asignado', { id_viaje: 9 });
    expect(guardarAlerta).not.toHaveBeenCalled();
    expect(notificarUsuarios).toHaveBeenCalledWith([50], expect.objectContaining({ title: 'Nuevo viaje' }));
  });

  it('desasignado va al chofer ANTERIOR (el del emit), no al del viaje', async () => {
    await manejarEvento(null, { id_organizacion: 3, id_usuario_chofer: 49 }, 'viaje:desasignado', { id_viaje: 9 });
    expect(notificarUsuarios).toHaveBeenCalledWith([49], expect.anything());
  });

  it('con push apagado igual guarda la alerta, sin leer miembros ni mandar nada', async () => {
    process.env.PUSH_HABILITADO = 'false';
    await manejarEvento(null, { id_organizacion: 3 }, 'viaje:vencido', { id_viaje: 9 });
    expect(guardarAlerta).toHaveBeenCalled();
    expect(db.organizacion.findUnique).not.toHaveBeenCalled();
    expect(notificarUsuarios).not.toHaveBeenCalled();
  });

  it('evento sin aviso: ni una query', async () => {
    expect(await manejarEvento(null, {}, 'parada:salida_detectada', { id_viaje: 9 })).toBeNull();
    expect(db.viaje.findUnique).not.toHaveBeenCalled();
  });

  it('sin viaje (vinculo:cortado): nombres por id de PyME y de chofer', async () => {
    db.organizacion.findUnique.mockImplementation(async ({ select }) => (select.nombre ? { nombre: 'Distribuidora Sol' } : ORG));
    db.usuario.findUnique.mockResolvedValue({ nombre: 'Juan', apellido: 'Perez' });
    await manejarEvento(null, { id_organizacion: 3, id_usuario_chofer: 50 }, 'vinculo:cortado', { id_organizacion: 3, origen: 'CHOFER', viajes_cancelados: 2 });
    expect(guardarAlerta).toHaveBeenCalledWith(null, expect.objectContaining({ tipo: 'CHOFER_DESVINCULADO', id_viaje: null }));
    expect(guardarAlerta.mock.calls[0][1].mensaje).toBe('Juan Perez se desvinculó de tu PyME. Se cancelaron 2 viajes.');
  });
});

describe('el observador nunca corta el flujo que emitio', () => {
  it('un error adentro queda en el log', async () => {
    db.viaje.findUnique.mockRejectedValue(new Error('db caida'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => procesarEvento(null, {}, 'viaje:rechazado', { id_viaje: 9 })).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(err).toHaveBeenCalled();
  });

  it('activado, emitirViajeInterno le avisa con los destinos del emit', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const visto = vi.fn();
    salas.observarEventosInternos(visto);
    const io = { to: () => ({ emit: vi.fn() }) };
    salas.emitirViajeInterno(io, { id_viaje: 9, id_organizacion: 3, id_usuario_chofer: 50 }, 'viaje:vencido', { id_viaje: 9 });
    salas.emitirViajeInternoDividido(io, { id_organizacion: 3, id_usuario_chofer: 50 }, 'viaje:asignado', { id_viaje: 9 }, { id_viaje: 9 });
    expect(visto).toHaveBeenCalledWith(io, { id_organizacion: 3, id_usuario_chofer: 50 }, 'viaje:vencido', { id_viaje: 9 });
    expect(visto).toHaveBeenCalledTimes(2);
    activarNotificaciones();
    salas.observarEventosInternos(() => {
      throw new Error('boom');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => salas.emitirViajeInterno(io, { id_organizacion: 3 }, 'viaje:vencido', {})).not.toThrow();
  });
});
