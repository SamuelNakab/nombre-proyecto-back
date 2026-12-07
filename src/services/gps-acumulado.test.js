// actualizarAcumulado: compare-and-set contra un Redis en memoria que imita GET,
// SET y el script Lua (mismo contrato: escribe solo si el valor sigue igual).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const store = vi.hoisted(() => new Map());
const hooks = vi.hoisted(() => ({ antesDelCas: null }));
const redisMock = vi.hoisted(() => ({
  get: vi.fn(async (k) => (store.has(k) ? store.get(k) : null)),
  set: vi.fn(async (k, v) => { store.set(k, v); return 'OK'; }),
  eval: vi.fn(async (_lua, _n, key, esperado, nuevo) => {
    if (hooks.antesDelCas) await hooks.antesDelCas();
    const actual = store.has(key) ? store.get(key) : null;
    if ((actual === null && esperado === '') || actual === esperado) { store.set(key, nuevo); return 1; }
    return 0;
  }),
}));
vi.mock('../config/redis.js', () => ({ default: redisMock }));

const { actualizarAcumulado, ACUMULADO_REINTENTOS } = await import('./gps.service.js');
const KEY = 'gps:7:acumulado';
const leer = () => JSON.parse(store.get(KEY));

beforeEach(() => { store.clear(); hooks.antesDelCas = null; vi.clearAllMocks(); });

describe('actualizarAcumulado (atomico)', () => {
  it('primer ping crea el acumulado; el segundo suma tiempo y distancia', async () => {
    await actualizarAcumulado(7, -34.6, -58.4, 1_000);
    const r = await actualizarAcumulado(7, -34.601, -58.4, 61_000);
    expect(r.es_primer_ping).toBe(false);
    expect(leer().pings).toBe(2);
    expect(leer().tiempo_horas).toBeCloseTo(60 / 3600, 6);
    expect(leer().distancia_km).toBeGreaterThan(0.1);
  });

  it('dos pings simultaneos: ninguno se pierde (antes uno pisaba al otro)', async () => {
    await actualizarAcumulado(7, -34.6, -58.4, 1_000);
    await Promise.all([
      actualizarAcumulado(7, -34.601, -58.4, 11_000),
      actualizarAcumulado(7, -34.602, -58.4, 21_000),
    ]);
    expect(leer().pings).toBe(3);
    expect(leer().ultima_actualizacion).toBe(21_000);
  });

  it('si otro escribe entre la lectura y el CAS, relee y recalcula sobre el valor nuevo', async () => {
    await actualizarAcumulado(7, -34.6, -58.4, 1_000);
    let una = true;
    hooks.antesDelCas = async () => {
      if (!una) return;
      una = false;
      const v = leer();
      store.set(KEY, JSON.stringify({ ...v, pings: v.pings + 1, ultima_actualizacion: 5_000 }));
    };
    redisMock.eval.mockClear();
    await actualizarAcumulado(7, -34.601, -58.4, 11_000);
    expect(redisMock.eval).toHaveBeenCalledTimes(2);
    expect(leer().pings).toBe(3);
    expect(leer().ultima_actualizacion).toBe(11_000);
  });

  it('un ping viejo (timestamp <= ultimo) no escribe nada', async () => {
    await actualizarAcumulado(7, -34.6, -58.4, 10_000);
    const r = await actualizarAcumulado(7, -34.7, -58.4, 5_000);
    expect(r.ignorado).toBe(true);
    expect(redisMock.eval).toHaveBeenCalledTimes(1);
  });

  it('con carreras sin fin, se rinde a los N intentos y lo informa como ignorado', async () => {
    await actualizarAcumulado(7, -34.6, -58.4, 1_000);
    hooks.antesDelCas = async () => { const v = leer(); store.set(KEY, JSON.stringify({ ...v, pings: v.pings + 1 })); };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await actualizarAcumulado(7, -34.601, -58.4, 11_000);
    expect(r.ignorado).toBe(true);
    expect(redisMock.eval).toHaveBeenCalledTimes(1 + ACUMULADO_REINTENTOS);
  });
});
