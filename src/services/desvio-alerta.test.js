// El desvio de un viaje de PyME va al historial / push UNA vez por episodio (el
// primer ping desviado); los siguientes solo al socket.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const redisMock = vi.hoisted(() => ({ incr: vi.fn(), expire: vi.fn(), del: vi.fn(), get: vi.fn(), set: vi.fn() }));
const avisarEventoInterno = vi.hoisted(() => vi.fn());
vi.mock('../config/redis.js', () => ({ default: redisMock }));
vi.mock('../sockets/salas.js', () => ({ avisarEventoInterno }));
vi.mock('./maps/index.js', () => ({ calcularRuta: vi.fn() }));
vi.mock('./eta-emisor.js', () => ({ recalcularEtaInmediato: vi.fn() }));
vi.mock('../config/prisma.js', () => ({ default: { parada: { findMany: vi.fn(async () => []) } } }));

const { manejarDesvio } = await import('./desvio.service.js');

// Ruta recta Plaza de Mayo -> Obelisco; el ping esta a ~1 km.
const RUTA = [
  [-58.3721, -34.6083],
  [-58.3816, -34.6037],
];
const LEJOS = { lat: -34.62, lng: -58.3721 };
const io = { to: () => ({ emit: vi.fn() }) };
const ctx = { id_organizacion: 3, id_usuario_chofer: 50 };

beforeEach(() => {
  vi.clearAllMocks();
  redisMock.get.mockResolvedValue(String(Date.now())); // cooldown: no recalcula
});

describe('manejarDesvio: alerta de la PyME', () => {
  it('primer ping desviado -> avisa con la distancia', async () => {
    redisMock.incr.mockResolvedValue(1);
    await manejarDesvio(io, 9, LEJOS.lat, LEJOS.lng, RUTA, ['viaje:9'], ctx);
    expect(avisarEventoInterno).toHaveBeenCalledWith(io, ctx, 'alerta:desvio', expect.objectContaining({ id_viaje: 9, id_organizacion: 3 }));
    expect(avisarEventoInterno.mock.calls[0][3].distancia_metros).toBeGreaterThan(300);
  });

  it('segundo ping del mismo episodio -> no vuelve a avisar', async () => {
    redisMock.incr.mockResolvedValue(2);
    await manejarDesvio(io, 9, LEJOS.lat, LEJOS.lng, RUTA, ['viaje:9'], ctx);
    expect(avisarEventoInterno).not.toHaveBeenCalled();
  });

  it('legacy (sin contexto de PyME) -> nunca', async () => {
    redisMock.incr.mockResolvedValue(1);
    await manejarDesvio(io, 9, LEJOS.lat, LEJOS.lng, RUTA, ['viaje:9']);
    expect(avisarEventoInterno).not.toHaveBeenCalled();
  });
});
