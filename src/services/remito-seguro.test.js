import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('../config/prisma.js', () => ({ default: {} }));
const reportarError = vi.hoisted(() => vi.fn());
vi.mock('../config/sentry.js', () => ({ reportarError }));
const { generarRemitoSeguro } = await import('./remito.service.js');

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  process.env.R2_PUBLIC_URL = 'https://pub.test';
  reportarError.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('generarRemitoSeguro (cierre del viaje)', () => {
  it('si sube bien devuelve la URL de la subida', async () => {
    const generar = vi.fn().mockResolvedValue('https://pub.test/remitos/7.pdf');
    await expect(generarRemitoSeguro(7, { generar })).resolves.toBe('https://pub.test/remitos/7.pdf');
    expect(reportarError).not.toHaveBeenCalled();
  });

  it('si R2 falla NO tira: reporta, devuelve la URL fija y reintenta hasta que sale', async () => {
    const generar = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }))
      .mockRejectedValueOnce(new Error('sigue'))
      .mockResolvedValueOnce('ok');
    await expect(generarRemitoSeguro(48, { generar, demoras: [10, 20, 30] })).resolves.toBe('https://pub.test/remitos/48.pdf');
    expect(reportarError).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(generar).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(generar).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(generar).toHaveBeenCalledTimes(3); // ya salio: no reintenta mas
  });

  it('corta despues del ultimo reintento', async () => {
    const generar = vi.fn().mockRejectedValue(new Error('caido'));
    await generarRemitoSeguro(9, { generar, demoras: [5, 5] });
    await vi.advanceTimersByTimeAsync(100);
    expect(generar).toHaveBeenCalledTimes(3);
  });
});
