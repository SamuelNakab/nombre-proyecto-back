import { describe, it, expect } from 'vitest';
import { bloqueSolicitante, formatearCuit, bloqueCosto, lineaParada, bloqueCierre } from './remito.service.js';

describe('bloqueSolicitante (encabezado del remito)', () => {
  it('viaje de PyME: titulo PYME con nombre, CUIT formateado y razon social', () => {
    const bloque = bloqueSolicitante({
      organizacion: { nombre: 'Ferreteria Sur', cuit: '30712345671', razon_social: 'Ferreteria Sur SRL' },
      // El cliente (ancla del schema: el creador) NO aparece.
      cliente: { nombre_empresa: 'Legacy SA', usuario: { nombre: 'Ana', apellido: 'Paz', telefono: '11' } },
    });
    expect(bloque).toEqual({
      titulo: 'PYME',
      lineas: ['Nombre: Ferreteria Sur', 'CUIT: 30-71234567-1', 'Razón social: Ferreteria Sur SRL'],
    });
  });

  it('PyME sin razon social', () => {
    const bloque = bloqueSolicitante({ organizacion: { nombre: 'X', cuit: '30712345671', razon_social: null } });
    expect(bloque.lineas).toEqual(['Nombre: X', 'CUIT: 30-71234567-1']);
  });

  it('viaje legacy: titulo CLIENTE, como siempre', () => {
    const bloque = bloqueSolicitante({
      organizacion: null,
      cliente: { nombre_empresa: 'Legacy SA', usuario: { nombre: 'Ana', apellido: 'Paz', telefono: '11' } },
    });
    expect(bloque).toEqual({
      titulo: 'CLIENTE',
      lineas: ['Nombre: Ana Paz', 'Empresa: Legacy SA', 'Teléfono: 11'],
    });
  });
});

describe('formatearCuit', () => {
  it('11 digitos -> XX-XXXXXXXX-X; otra cosa pasa tal cual', () => {
    expect(formatearCuit('30712345671')).toBe('30-71234567-1');
    expect(formatearCuit('123')).toBe('123');
    expect(formatearCuit(null)).toBe('');
  });
});

describe('bloqueCosto (precio en el remito)', () => {
  const base = { zona: 'MIXTO', tiempo_capital: 1, tarifa_hora: 1000, distancia_provincia: 2, tarifa_km: 100, precio_real: 1200 };
  it('viaje interno v2: sin bloque de costo', () => {
    expect(bloqueCosto({ ...base, id_organizacion: 3, version_precio: 2 })).toBeNull();
  });
  it('viaje interno v1 (version_precio null): tampoco', () => {
    expect(bloqueCosto({ ...base, id_organizacion: 3, version_precio: null })).toBeNull();
  });
  it('legacy: el bloque de siempre', () => {
    const b = bloqueCosto({ ...base, id_organizacion: null });
    expect(b.lineas).toHaveLength(2);
    expect(b.total).toBe('TOTAL:   $1200.00');
  });
});

describe('lineaParada', () => {
  const p = { orden: 2, direccion: 'Lavalle 2500', estado: 'ENTREGADO' };
  const t = (h) => new Date(`2026-12-04T${h}:00.000Z`); // UTC: 18:11Z = 15:11 en Buenos Aires

  it('interno: llegada y salida con hora de Buenos Aires', () => {
    const l = lineaParada({ ...p, llegada_real: t('18:11'), salida_real: t('18:30'), origen_salida: 'CHOFER' }, true);
    expect(l.titulo).toBe('2.  Lavalle 2500');
    expect(l.detalle).toBe('ENTREGADA   Llegada 15:11  ·  Salida 15:30');
  });

  it('interno: la salida detectada por GPS lo dice, y sin salida queda aclarado', () => {
    expect(lineaParada({ ...p, llegada_real: t('18:11'), salida_real: t('18:20'), origen_salida: 'GPS' }, true).detalle).toMatch(/Salida 15:20 \(detectada por GPS\)$/);
    expect(lineaParada({ ...p, llegada_real: t('18:11'), salida_detectada: t('18:25') }, true).detalle).toMatch(/Salida 15:25 \(detectada por GPS\)$/);
    expect(lineaParada({ ...p, llegada_real: t('18:11') }, true).detalle).toMatch(/sin salida registrada$/);
  });

  it('interno: no visitada y pendiente', () => {
    expect(lineaParada({ ...p, estado: 'PENDIENTE', no_visitada: true }, true).detalle).toMatch(/^NO VISITADA/);
    expect(lineaParada({ ...p, estado: 'PENDIENTE' }, true).detalle).toBe('PENDIENTE');
  });

  it('legacy: como siempre, sin simbolos que el PDF no puede dibujar', () => {
    expect(lineaParada({ ...p, estado: 'PENDIENTE' }, false).detalle).toBe('PENDIENTE');
    const l = lineaParada({ ...p, fecha_entrega: t('18:11') }, false);
    expect(l.detalle).toMatch(/^ENTREGADO {3}/);
    expect(`${l.titulo}${l.detalle}`).not.toMatch(/[✓○]/);
  });
});

describe('bloqueCierre', () => {
  it('quien cerro, el fin y las paradas no visitadas', () => {
    const b = bloqueCierre({
      id_organizacion: 3,
      cerrado_por: 'AUTOMATICO',
      fecha_corte_precio: new Date('2026-12-05T02:59:59.000Z'),
      paradas: [{ no_visitada: false }, { no_visitada: true }, { no_visitada: true }],
    });
    expect(b.lineas[0]).toBe('Cerrado por: automáticamente, al terminar el día');
    expect(b.lineas[1]).toMatch(/^Fin del viaje: /);
    expect(b.lineas[2]).toBe('Viaje incompleto: 2 paradas no visitadas');
  });

  it('cerrado por el chofer, completo: sin linea de incompleto', () => {
    expect(bloqueCierre({ id_organizacion: 3, cerrado_por: 'CHOFER', paradas: [{}] }).lineas).toEqual([
      'Cerrado por: el chofer, al salir de la última parada',
    ]);
  });

  it('legacy o viaje viejo sin cerrado_por: no hay bloque', () => {
    expect(bloqueCierre({ id_organizacion: null, cerrado_por: 'CHOFER' })).toBeNull();
    expect(bloqueCierre({ id_organizacion: 3, cerrado_por: null })).toBeNull();
  });
});
