import { describe, it, expect, vi } from 'vitest';
import { configPrecio, leerConfigPrecio, advertirConfigPrecio, DEFINICION_PRECIO } from './precio.js';

describe('configPrecio', () => {
  it('sin variables: todos los defaults, sin invalidas', () => {
    const { valores, invalidas } = leerConfigPrecio({});
    expect(invalidas).toEqual([]);
    expect(valores.PRECIO_MINIMO_LIVIANO).toBe(84000);
    expect(valores.PRECIO_REDONDEO).toBe(1000);
    expect(valores.FEEDBACK_PRECIO_MONTO_MAX).toBe(100000000);
    expect(Object.keys(valores)).toHaveLength(Object.keys(DEFINICION_PRECIO).length);
  });

  it('el 0 vale en los numericos', () => {
    const v = configPrecio({ PRECIO_RECARGO_PROVINCIA_PORCENTAJE: '0', PRECIO_MINUTOS_POR_PARADA: '0' });
    expect(v.PRECIO_RECARGO_PROVINCIA_PORCENTAJE).toBe(0);
    expect(v.PRECIO_MINUTOS_POR_PARADA).toBe(0);
  });

  it('decimales y espacios', () => {
    expect(configPrecio({ PRECIO_KM_IDA: ' 4500.5 ' }).PRECIO_KM_IDA).toBe(4500.5);
  });

  it.each([
    ['vacio', ''],
    ['invalido', 'abc'],
    ['negativo', '-5'],
    ['infinito', 'Infinity'],
  ])('%s -> default y queda como invalida', (_n, valor) => {
    const { valores, invalidas } = leerConfigPrecio({ PRECIO_KM_IDA: valor });
    expect(valores.PRECIO_KM_IDA).toBe(4500);
    expect(invalidas).toEqual([{ nombre: 'PRECIO_KM_IDA', valor, defecto: 4500 }]);
  });

  it('horas minimas, fraccion y redondeo tienen que ser > 0', () => {
    const { valores, invalidas } = leerConfigPrecio({
      PRECIO_MINIMO_HORAS_CAMION: '0',
      PRECIO_FRACCION_MINUTOS: '0',
      PRECIO_REDONDEO: '0',
    });
    expect(valores.PRECIO_MINIMO_HORAS_CAMION).toBe(4);
    expect(valores.PRECIO_FRACCION_MINUTOS).toBe(30);
    expect(valores.PRECIO_REDONDEO).toBe(1000);
    expect(invalidas).toHaveLength(3);
  });

  it('las cantidades y los dias tienen que ser enteros', () => {
    const v = configPrecio({ PRECIO_AYUDANTES_MAX: '1.5', FEEDBACK_PRECIO_EDICION_DIAS: '0', PRECIO_GPS_MIN_PUNTOS: '3' });
    expect(v.PRECIO_AYUDANTES_MAX).toBe(1);
    expect(v.FEEDBACK_PRECIO_EDICION_DIAS).toBe(0);
    expect(v.PRECIO_GPS_MIN_PUNTOS).toBe(3);
  });

  it('PRECIO_VERSION_ACTIVA: 2 o 3 (default 3); otra cosa -> default e invalida', () => {
    expect(configPrecio({}).PRECIO_VERSION_ACTIVA).toBe(3);
    expect(configPrecio({ PRECIO_VERSION_ACTIVA: '2' }).PRECIO_VERSION_ACTIVA).toBe(2);
    const { valores, invalidas } = leerConfigPrecio({ PRECIO_VERSION_ACTIVA: '1' });
    expect(valores.PRECIO_VERSION_ACTIVA).toBe(3);
    expect(invalidas).toEqual([{ nombre: 'PRECIO_VERSION_ACTIVA', valor: '1', defecto: 3 }]);
  });

  it('defaults de la v3', () => {
    const v = configPrecio({});
    expect(v.PRECIO_V3_MINIMO_LIVIANO).toBe(45000);
    expect(v.PRECIO_V3_KM_LIVIANO).toBe(1370);
    expect(v.PRECIO_V3_PARADA_EXTRA).toBe(0);
    expect(configPrecio({ PRECIO_V3_FRACCION_MINUTOS: '0' }).PRECIO_V3_FRACCION_MINUTOS).toBe(5);
  });

  it('advertirConfigPrecio loguea una linea por invalida', () => {
    const log = vi.fn();
    const r = advertirConfigPrecio({ PRECIO_KM_IDA: '-1', PRECIO_REDONDEO: 'x' }, log);
    expect(r).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toMatch(/^\[precio\] PRECIO_KM_IDA="-1" invalido: se usa el default 4500$/);
  });
});

describe('configPrecio: peajes de Google', () => {
  it('defaults: habilitado, multiplicadores 1 / 1 / 2, cache 900 s, factor de vuelta 2', () => {
    const v = configPrecio({});
    expect(v.PEAJES_GOOGLE_HABILITADO).toBe(true);
    expect(v.PRECIO_PEAJES_MULTIPLICADOR_LIVIANO).toBe(1);
    expect(v.PRECIO_PEAJES_MULTIPLICADOR_EQUIPO).toBe(1);
    expect(v.PRECIO_PEAJES_MULTIPLICADOR_CAMION).toBe(2);
    expect(v.PRECIO_PEAJES_CACHE_SEGUNDOS).toBe(900);
    expect(v.PRECIO_PEAJES_FACTOR_VUELTA).toBe(2);
  });

  it.each([
    ['false', false],
    ['FALSE', false],
    ['0', false],
    [' true ', true],
    ['1', true],
  ])('PEAJES_GOOGLE_HABILITADO=%j -> %s', (valor, esperado) => {
    const { valores, invalidas } = leerConfigPrecio({ PEAJES_GOOGLE_HABILITADO: valor });
    expect(valores.PEAJES_GOOGLE_HABILITADO).toBe(esperado);
    expect(invalidas).toEqual([]);
  });

  it.each([[''], ['si'], ['2']])('PEAJES_GOOGLE_HABILITADO=%j invalido -> default true + warning', (valor) => {
    const { valores, invalidas } = leerConfigPrecio({ PEAJES_GOOGLE_HABILITADO: valor });
    expect(valores.PEAJES_GOOGLE_HABILITADO).toBe(true);
    expect(invalidas).toEqual([{ nombre: 'PEAJES_GOOGLE_HABILITADO', valor, defecto: true }]);
  });

  it('el cache es entero (0 vale) y el multiplicador acepta decimales', () => {
    const v = configPrecio({ PRECIO_PEAJES_CACHE_SEGUNDOS: '0', PRECIO_PEAJES_MULTIPLICADOR_LIVIANO: '1.5' });
    expect(v.PRECIO_PEAJES_CACHE_SEGUNDOS).toBe(0);
    expect(v.PRECIO_PEAJES_MULTIPLICADOR_LIVIANO).toBe(1.5);
    expect(configPrecio({ PRECIO_PEAJES_CACHE_SEGUNDOS: '1.5' }).PRECIO_PEAJES_CACHE_SEGUNDOS).toBe(900);
  });

  it('advertirConfigPrecio avisa si el kill switch esta apagado', () => {
    const log = vi.fn();
    advertirConfigPrecio({ PEAJES_GOOGLE_HABILITADO: 'false' }, log);
    expect(log).toHaveBeenCalledWith('[peajes] PEAJES_GOOGLE_HABILITADO=false: no se calculan peajes con Google');
  });
});
