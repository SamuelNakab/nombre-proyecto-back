// Columnas, transformacion, lector e IA de la importacion (sin DB).
import { describe, it, expect, vi } from 'vitest';
import writeExcelFile from 'write-excel-file/node';
import { zipSync } from 'fflate';

vi.mock('../../config/sentry.js', () => ({ reportarError: vi.fn() }));
vi.mock('../../config/prisma.js', () => ({ default: {} }));

const { mapeoPorReglas, validarMapeo, hayMapeoUtil, NOMBRES_CAMPOS } = await import('./columnas.js');
const { transformarFilas, describirColumnas, indiceChoferes } = await import('./transformar.js');
const { leerArchivo, parsearCsv, verificarZip, detectarEncabezados } = await import('./lector.js');
const { armarPrompt, leerRespuesta, mapeoConIA, configIA } = await import('./ia.js');
const { plantillaImportacion } = await import('../exportacion.service.js');

const filasDe = (matriz) => matriz.map((celdas, i) => ({ numero: i + 2, celdas }));

describe('mapeoPorReglas', () => {
  it('reconoce los titulos tipicos de una planilla de fletes', () => {
    const m = mapeoPorReglas(['Fecha', 'Origen', 'Destino', 'Transportista', 'Chofer', 'Dominio', 'Costo flete', 'Valor mercadería', 'Obs.']);
    expect(m).toMatchObject({
      fecha: 0,
      origen: 1,
      destino: 2,
      empresa_logistica: 3,
      chofer: 4,
      patente: 5,
      flete: 6,
      mercaderia_venta: 7,
      notas: 8,
    });
  });
  it('"Costo" solo es el flete (en una planilla de fletes), "Costo mercadería" no', () => {
    expect(mapeoPorReglas(['Costo']).flete).toBe(0);
    const m = mapeoPorReglas(['Costo flete', 'Costo mercaderia']);
    expect(m.flete).toBe(0);
    expect(m.mercaderia_costo).toBe(1);
  });
  it('un campo toma UNA columna (el titulo mas especifico); titulos desconocidos quedan afuera', () => {
    const m = mapeoPorReglas(['Fecha', 'Fecha de salida', 'Remito Nº']);
    expect(m.fecha).toBe(1);
    expect(Object.values(m)).not.toContain(0);
    expect(Object.values(m)).not.toContain(2);
  });
  it('devuelve todos los campos', () => {
    expect(Object.keys(mapeoPorReglas([])).sort()).toEqual([...NOMBRES_CAMPOS].sort());
  });
});

describe('validarMapeo', () => {
  it('ok y normaliza los campos que faltan a null', () => {
    const { mapeo } = validarMapeo({ fecha: 0, origen: 1 }, 3);
    expect(mapeo.fecha).toBe(0);
    expect(mapeo.destino).toBeNull();
  });
  it('fecha y hora pueden compartir columna; otros no', () => {
    expect(validarMapeo({ fecha: 0, hora: 0 }, 2).error).toBeUndefined();
    expect(validarMapeo({ origen: 0, destino: 0 }, 2).error).toMatch(/dos campos/);
  });
  it('columna inexistente o campo desconocido', () => {
    expect(validarMapeo({ fecha: 5 }, 2).error).toMatch(/no existe/);
    expect(validarMapeo({ precio_magico: 0 }, 2).error).toMatch(/desconocido/);
  });
  it('hayMapeoUtil', () => {
    expect(hayMapeoUtil({ fecha: null, origen: null, destino: 2 })).toBe(true);
    expect(hayMapeoUtil({ fecha: null, origen: null, destino: null, flete: 1 })).toBe(false);
  });
});

describe('transformarFilas', () => {
  const encabezados = ['Fecha', 'Origen', 'Destino', 'Chofer', 'Patente', 'Flete', 'Valor mercadería', 'Remito'];
  const mapeo = validarMapeo({ fecha: 0, origen: 1, destino: 2, chofer: 3, patente: 4, flete: 5, mercaderia_venta: 6 }, 8).mapeo;
  const filas = filasDe([
    ['03/11/2026', 'Deposito Avellaneda', 'Cliente Lanus', 'Juan Perez', 'ab 123 cd', '45.000', '1.250.000', 'R-0001'],
    [null, null, null, null, null, null, null, null],
    ['04/11/2026', 'Deposito', 'Otro', 'Desconocido', 'ZZ999ZZ', 'a convenir', null, null],
    [null, null, null, 'Solo chofer', null, '1000', null, null],
    ['32/11/2026', 'X', null, null, 'AB123CD', null, null, null],
  ]);
  const choferes = [{ id_conductor: 7, nombre: 'Juan', apellido: 'Pérez', vehiculos: [{ id_vehiculo: 70, patente: 'AB123CD' }] }];
  const t = transformarFilas({ encabezados, filas, mapeo, incluyeMontos: true, choferes });

  it('importa las filas con datos y saltea las vacias y las que no son viajes', () => {
    expect(t.registros.map((r) => r.fila)).toEqual([2, 4, 6]);
    expect(t.filas_vacias).toBe(1);
    expect(t.filas_sin_datos).toBe(1);
  });
  it('convierte fecha (00:00 de Buenos Aires), montos y guarda lo no mapeado en extras', () => {
    const r = t.registros[0];
    expect(r.fecha.toISOString()).toBe('2026-11-03T03:00:00.000Z');
    expect(r.flete).toBe(45000);
    expect(r.mercaderia_venta).toBe(1250000);
    expect(r.extras).toEqual({ Remito: 'R-0001' });
  });
  it('asocia chofer y patente con los vinculados', () => {
    expect(t.registros[0]).toMatchObject({ id_conductor: 7, id_vehiculo: 70 });
    // nombre que no coincide: no se adivina
    expect(t.registros[1]).toMatchObject({ id_conductor: null, id_vehiculo: null });
    // fila con fecha mala: sin chofer escrito pero con la patente -> el dueño del vehiculo
    expect(t.registros[2]).toMatchObject({ fecha: null, id_conductor: 7, id_vehiculo: 70 });
  });
  it('un valor que no se entiende deja el campo en null y suma un error con la fila', () => {
    expect(t.registros[1].flete).toBeNull();
    expect(t.errores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fila: 4, campo: 'flete' }),
        expect.objectContaining({ fila: 6, campo: 'fecha' }),
        expect.objectContaining({ fila: 5, campo: null }),
      ])
    );
  });
  it('sin FINANZAS los montos de mercaderia no se importan (el flete si)', () => {
    const sin = transformarFilas({ encabezados, filas, mapeo, incluyeMontos: false, choferes });
    expect(sin.montos_omitidos).toBe(true);
    expect(sin.registros[0].mercaderia_venta).toBeNull();
    expect(sin.registros[0].flete).toBe(45000);
  });
  it('nombres repetidos entre choferes vinculados = ambiguo, no se asocia', () => {
    const idx = indiceChoferes([
      { id_conductor: 1, nombre: 'Ana', apellido: 'Gomez', vehiculos: [] },
      { id_conductor: 2, nombre: 'Ana', apellido: 'Gomez', vehiculos: [] },
    ]);
    expect(idx.porNombre.get('ana gomez')).toEqual({ ambiguo: true });
  });
  it('describirColumnas', () => {
    const cols = describirColumnas(encabezados, filas, mapeo);
    expect(cols[0]).toEqual({ indice: 0, encabezado: 'Fecha', campos: ['fecha'], ejemplo: '03/11/2026' });
    expect(cols[7]).toMatchObject({ encabezado: 'Remito', campos: [] });
  });
});

describe('lector', () => {
  it('CSV con punto y coma, comillas y Windows-1252', async () => {
    const texto = 'Fecha;Origen;Destino;Flete\r\n03/11/2026;"Av. Mitre 750; Avellaneda";Lanús;"45.000"\r\n';
    const buffer = Buffer.from(texto, 'latin1');
    const r = await leerArchivo({ buffer, nombre: 'viajes.csv' });
    expect(r.encabezados).toEqual(['Fecha', 'Origen', 'Destino', 'Flete']);
    expect(r.filas).toEqual([{ numero: 2, celdas: ['03/11/2026', 'Av. Mitre 750; Avellaneda', 'Lanús', '45.000'] }]);
  });
  it('CSV con coma y comillas dobles escapadas', () => {
    expect(parsearCsv('a,b\n"x ""y""",2\n')).toEqual([['a', 'b'], ['x "y"', '2']]);
  });
  it('salta las filas de arriba hasta los titulos', () => {
    expect(detectarEncabezados([['Planilla de fletes 2026'], [null], ['Fecha', 'Origen', 'Destino'], ['1/1/2026', 'a', 'b']])).toBe(2);
  });
  it('xlsx: elige la primera hoja con titulos y datos, y lee fechas', async () => {
    const buffer = await writeExcelFile([
      { sheet: 'Portada', data: [[{ value: 'Resumen' }]] },
      {
        sheet: 'Fletes',
        data: [
          [{ value: 'Fecha' }, { value: 'Origen' }, { value: 'Destino' }],
          [{ value: new Date(Date.UTC(2026, 10, 3)), type: Date, format: 'dd/mm/yyyy' }, { value: 'A' }, { value: 'B' }],
        ],
      },
    ]).toBuffer();
    const r = await leerArchivo({ buffer, nombre: 'f.xlsx' });
    expect(r.hoja).toBe('Fletes');
    expect(r.hojas).toEqual(['Portada', 'Fletes']);
    expect(r.filas[0].celdas[0]).toEqual({ fecha_excel: '2026-11-03T00:00:00.000Z' });
  });
  it('.xls viejo -> 400 con la solucion', async () => {
    const buffer = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
    await expect(leerArchivo({ buffer, nombre: 'viejo.xls' })).rejects.toMatchObject({ status: 400, message: /\.xlsx/ });
  });
  it('zip bomb: lo descomprimido pasa el maximo -> 413 sin descomprimir', () => {
    const bomba = zipSync({ 'xl/x.xml': new Uint8Array(3 * 1024 * 1024) }, { level: 9 });
    expect(bomba.length).toBeLessThan(100 * 1024);
    expect(() => verificarZip(Buffer.from(bomba), 1024 * 1024)).toThrow(expect.objectContaining({ status: 413 }));
    expect(() => verificarZip(Buffer.from(bomba), 10 * 1024 * 1024)).not.toThrow();
  });
  it('zip roto -> 400', () => {
    expect(() => verificarZip(Buffer.from('PK\u0003\u0004basura'))).toThrow(expect.objectContaining({ status: 400 }));
  });
  it('sin fila de titulos -> 400', async () => {
    await expect(leerArchivo({ buffer: Buffer.from('1;2;3\n4;5;6\n'), nombre: 'x.csv' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('plantilla de importacion', () => {
  it('las reglas reconocen TODAS sus columnas, cada una a un campo distinto', async () => {
    const leido = await leerArchivo({ buffer: await plantillaImportacion(), nombre: 'plantilla.xlsx' });
    const m = mapeoPorReglas(leido.encabezados);
    const usados = Object.entries(m).filter(([, i]) => i != null);
    expect(usados).toHaveLength(leido.encabezados.length);
    const t = transformarFilas({ encabezados: leido.encabezados, filas: leido.filas, mapeo: m, incluyeMontos: true });
    expect(t.errores).toEqual([]);
    expect(t.registros[0]).toMatchObject({
      origen: 'Av. Avellaneda 3200, CABA',
      patente: 'AB123CD',
      distancia_km: 12.5,
      flete: 45000,
      mercaderia_venta: 1250000,
      mercaderia_costo: 900000,
      estado_original: 'Entregado',
    });
    expect(t.registros[0].fecha.toISOString()).toBe('2026-11-15T11:30:00.000Z');
  });
});

describe('IA', () => {
  const encabezados = ['Día', 'Sale de', 'Llega a', 'Pago'];
  const filas = filasDe([['3/11/26', 'Depo', 'Cliente', '45000']]);

  it('el prompt lleva SOLO titulos y hasta 5 ejemplos recortados', () => {
    const muchas = filasDe(Array.from({ length: 9 }, (_, i) => [`fila${i}`, 'x'.repeat(200), null, null]));
    const p = armarPrompt(['A', 'B', 'C', 'D'], muchas);
    expect(p).toContain('fila4');
    expect(p).not.toContain('fila5');
    expect(p).not.toContain('x'.repeat(61));
  });
  it('leerRespuesta valida el mapeo y descarta campos inventados', () => {
    const r = leerRespuesta('Acá va: {"mapeo": {"fecha": 0, "origen": 1, "destino": 2, "flete": 3, "inventado": 1}, "formato_fecha": "DMY"}', 4);
    expect(r.mapeo).toMatchObject({ fecha: 0, origen: 1, destino: 2, flete: 3, chofer: null });
    expect(r.formato_fecha).toBe('DMY');
    expect(leerRespuesta('{"mapeo": {"fecha": 9}}', 4)).toBeNull();
    expect(leerRespuesta('{"mapeo": {"origen": 1, "destino": 1}}', 4)).toBeNull();
    expect(leerRespuesta('no se', 4)).toBeNull();
  });
  it('sin ANTHROPIC_API_KEY no se llama', async () => {
    const fetchFn = vi.fn();
    expect(await mapeoConIA({ encabezados, filas, fetchFn, env: {} })).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(configIA({ ANTHROPIC_API_KEY: 'k', IMPORTACION_IA_HABILITADA: 'false' }).habilitada).toBe(false);
  });
  it('con key: manda el pedido y devuelve el mapeo', async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      json: async () => ({ content: [{ type: 'text', text: '{"mapeo": {"fecha": 0, "origen": 1, "destino": 2, "flete": 3}, "formato_fecha": "DMY"}' }] }),
    }));
    const r = await mapeoConIA({ encabezados, filas, fetchFn, env: { ANTHROPIC_API_KEY: 'k' } });
    expect(r.mapeo).toMatchObject({ fecha: 0, origen: 1, destino: 2, flete: 3 });
    const [, opciones] = fetchFn.mock.calls[0];
    expect(opciones.headers['x-api-key']).toBe('k');
    expect(JSON.parse(opciones.body).model).toBe('claude-haiku-5-5');
  });
  it('si la API falla o responde cualquier cosa -> null (se usan las reglas)', async () => {
    const caida = vi.fn(async () => ({ ok: false, status: 529, json: async () => ({}) }));
    expect(await mapeoConIA({ encabezados, filas, fetchFn: caida, env: { ANTHROPIC_API_KEY: 'k' } })).toBeNull();
    const rara = vi.fn(async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: 'hola' }] }) }));
    expect(await mapeoConIA({ encabezados, filas, fetchFn: rara, env: { ANTHROPIC_API_KEY: 'k' } })).toBeNull();
    const red = vi.fn(async () => {
      throw new Error('timeout');
    });
    expect(await mapeoConIA({ encabezados, filas, fetchFn: red, env: { ANTHROPIC_API_KEY: 'k' } })).toBeNull();
  });
});
