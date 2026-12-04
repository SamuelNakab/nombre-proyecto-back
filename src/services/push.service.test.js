import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({ pushToken: { deleteMany: vi.fn(), findMany: vi.fn() } }));
vi.mock('../config/prisma.js', () => ({ default: db }));
vi.mock('../config/sentry.js', () => ({ reportarError: vi.fn() }));

const { enviarPush, notificarUsuarios, enLotes, leerTickets, esTokenExpo, pushHabilitado, URL_EXPO_PUSH } = await import('./push.service.js');

const ON = { PUSH_HABILITADO: 'true' };
const tok = (i) => `ExponentPushToken[tok-${i}]`;

function fetchOk(ticketsPorLote) {
  return vi.fn(async (_url, init) => {
    const lote = JSON.parse(init.body);
    const data = ticketsPorLote ? ticketsPorLote(lote) : lote.map(() => ({ status: 'ok', id: 'x' }));
    return { ok: true, status: 200, json: async () => ({ data }) };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.pushToken.deleteMany.mockResolvedValue({ count: 0 });
});

describe('push con Expo', () => {
  it('kill switch: sin PUSH_HABILITADO no sale nada', async () => {
    const f = fetchOk();
    expect(pushHabilitado({})).toBe(false);
    expect(await enviarPush([{ to: tok(1), title: 't', body: 'b' }], { env: {}, fetchImpl: f })).toEqual({ enviados: 0, errores: 0, borrados: 0 });
    expect(f).not.toHaveBeenCalled();
  });

  it('solo tokens de Expo', () => {
    expect(esTokenExpo('ExponentPushToken[abc]')).toBe(true);
    expect(esTokenExpo('ExpoPushToken[abc]')).toBe(true);
    for (const t of ['abc', 'ExponentPushToken[]', 'ExponentPushToken[a b]', null, 42]) expect(esTokenExpo(t)).toBe(false);
  });

  it('lotes de 100, al endpoint de Expo, con sound y priority por defecto', async () => {
    const f = fetchOk();
    const mensajes = Array.from({ length: 205 }, (_, i) => ({ to: tok(i), title: 't', body: 'b', data: { tipo: 'X' } }));
    const r = await enviarPush(mensajes, { env: ON, fetchImpl: f });
    expect(f).toHaveBeenCalledTimes(3);
    expect(f.mock.calls[0][0]).toBe(URL_EXPO_PUSH);
    expect(JSON.parse(f.mock.calls[0][1].body)).toHaveLength(100);
    expect(JSON.parse(f.mock.calls[2][1].body)).toHaveLength(5);
    expect(JSON.parse(f.mock.calls[0][1].body)[0]).toMatchObject({ sound: 'default', priority: 'high', data: { tipo: 'X' } });
    expect(r.enviados).toBe(205);
    expect(enLotes([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
  });

  it('DeviceNotRegistered borra ESE token', async () => {
    const f = fetchOk((lote) => lote.map((m, i) => (i === 1 ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' })));
    db.pushToken.deleteMany.mockResolvedValue({ count: 1 });
    const r = await enviarPush([{ to: tok(0) }, { to: tok(1) }, { to: tok(2) }], { env: ON, fetchImpl: f });
    expect(db.pushToken.deleteMany).toHaveBeenCalledWith({ where: { token: { in: [tok(1)] } } });
    expect(r).toEqual({ enviados: 2, errores: 1, borrados: 1 });
    expect(leerTickets([{ to: 'a' }], { data: [{ status: 'error', details: { error: 'MessageRateExceeded' } }] }).invalidos).toEqual([]);
  });

  it('Expo caido o lento: NUNCA tira', async () => {
    const f = vi.fn(async () => {
      throw new Error('timeout');
    });
    await expect(enviarPush([{ to: tok(1) }], { env: ON, fetchImpl: f })).resolves.toEqual({ enviados: 0, errores: 1, borrados: 0 });
    const f500 = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    await expect(enviarPush([{ to: tok(1) }], { env: ON, fetchImpl: f500 })).resolves.toMatchObject({ errores: 1 });
  });

  it('EXPO_ACCESS_TOKEN va como Bearer si esta', async () => {
    const f = fetchOk();
    await enviarPush([{ to: tok(1) }], { env: { ...ON, EXPO_ACCESS_TOKEN: 'secreto' }, fetchImpl: f });
    expect(f.mock.calls[0][1].headers.Authorization).toBe('Bearer secreto');
  });

  it('notificarUsuarios: todos los celulares de cada usuario; con push apagado ni lee la base', async () => {
    db.pushToken.findMany.mockResolvedValue([{ token: tok(1) }, { token: tok(2) }]);
    const f = fetchOk();
    const r = await notificarUsuarios([5, 5, 6], { title: 't', body: 'b' }, { env: ON, fetchImpl: f });
    expect(db.pushToken.findMany).toHaveBeenCalledWith({ where: { id_usuario: { in: [5, 6] } }, select: { token: true } });
    expect(r.enviados).toBe(2);
    db.pushToken.findMany.mockClear();
    await notificarUsuarios([5], { title: 't' }, { env: {} });
    expect(db.pushToken.findMany).not.toHaveBeenCalled();
  });
});
