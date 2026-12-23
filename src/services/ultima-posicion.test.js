import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/redis.js', () => ({ default: { status: 'ready' } }));

const { ultimaPosicion } = await import('./gps.service.js');

const cliente = (valor, status = 'ready') => ({
  status,
  get: vi.fn(async () => (typeof valor === 'function' ? valor() : valor)),
});

describe('ultimaPosicion', () => {
  it('devuelve lat, lng y timestamp de la ultima coordenada', async () => {
    const c = cliente(JSON.stringify({ lat: -34.6, lng: -58.4, timestamp: 1766300000000 }));
    expect(await ultimaPosicion(7, c)).toEqual({ lat: -34.6, lng: -58.4, timestamp: 1766300000000 });
    expect(c.get).toHaveBeenCalledWith('gps:7:ultima');
  });

  it('null sin pings', async () => {
    expect(await ultimaPosicion(7, cliente(null))).toBeNull();
  });

  it('null con Redis no listo, sin consultar', async () => {
    const c = cliente('x', 'reconnecting');
    expect(await ultimaPosicion(7, c)).toBeNull();
    expect(c.get).not.toHaveBeenCalled();
  });

  it('null si Redis tira o el valor es basura', async () => {
    expect(await ultimaPosicion(7, cliente(() => { throw new Error('caido'); }))).toBeNull();
    expect(await ultimaPosicion(7, cliente('no-json'))).toBeNull();
    expect(await ultimaPosicion(7, cliente(JSON.stringify({ lat: 'a', lng: 1, timestamp: 2 })))).toBeNull();
  });

  it('null si Redis no responde a tiempo (no cuelga el detalle)', async () => {
    vi.useFakeTimers();
    const c = { status: 'ready', get: vi.fn(() => new Promise(() => {})) };
    const p = ultimaPosicion(7, c);
    await vi.advanceTimersByTimeAsync(600);
    expect(await p).toBeNull();
    vi.useRealTimers();
  });
});
