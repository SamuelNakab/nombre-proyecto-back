import { describe, it, expect } from 'vitest';
import { configPublica, radioConfirmacionMetros } from './config-publica.js';

describe('GET /api/config (pedido de mobile #8)', () => {
  it('defaults sin variables', () => {
    expect(configPublica({})).toEqual({
      anticipacion_minima_minutos: 60,
      ventana_inicio: { antes_minutos: 60, despues_minutos: 90 },
      radio_confirmacion_metros: 50,
      max_paradas_por_viaje: 10,
      licencia_opcional: false,
    });
  });

  it('lee las mismas variables que usa el backend para decidir', () => {
    expect(
      configPublica({
        ANTICIPACION_MINIMA_MINUTOS: '5',
        VENTANA_INICIO_ANTES_MINUTOS: '120',
        VENTANA_INICIO_DESPUES_MINUTOS: '30',
        RADIO_CONFIRMACION_METROS: '200',
        MAX_PARADAS_POR_VIAJE: '8',
        LICENCIA_OPCIONAL: 'true',
      })
    ).toEqual({
      anticipacion_minima_minutos: 5,
      ventana_inicio: { antes_minutos: 120, despues_minutos: 30 },
      radio_confirmacion_metros: 200,
      max_paradas_por_viaje: 8,
      licencia_opcional: true,
    });
  });

  it('valores basura caen al default de cada regla', () => {
    const c = configPublica({ ANTICIPACION_MINIMA_MINUTOS: 'x', VENTANA_INICIO_ANTES_MINUTOS: '-1', MAX_PARADAS_POR_VIAJE: '1' });
    expect(c.anticipacion_minima_minutos).toBe(60);
    expect(c.ventana_inicio.antes_minutos).toBe(60);
    expect(c.max_paradas_por_viaje).toBe(10);
  });

  it('el radio es el MISMO lector en iniciar, confirmar-parada y la llegada por GPS', async () => {
    const { readFileSync } = await import('node:fs');
    expect(radioConfirmacionMetros({ RADIO_CONFIRMACION_METROS: '75' })).toBe(75);
    for (const f of ['../services/viaje-interno.service.js', '../controllers/viajes.controller.js', '../sockets/gps.socket.js']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src).not.toMatch(/process\.env\.RADIO_CONFIRMACION_METROS/);
      expect(src).toMatch(/radioConfirmacionMetros\(\)/);
    }
  });

  it('sin datos secretos: solo estas cinco claves', () => {
    expect(Object.keys(configPublica({})).sort()).toEqual([
      'anticipacion_minima_minutos',
      'licencia_opcional',
      'max_paradas_por_viaje',
      'radio_confirmacion_metros',
      'ventana_inicio',
    ]);
  });
});
