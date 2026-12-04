import { describe, it, expect } from 'vitest';
import { reglaDeEvento, fechaCorta, TIPOS_ALERTA } from './notificaciones-reglas.js';

const ctx = { fecha_programada: new Date('2026-12-04T13:00:00.000Z'), pyme: 'Distribuidora Sol', chofer: 'Juan Perez' };

describe('fechaCorta', () => {
  it('dia, fecha y hora de Buenos Aires', () => {
    expect(fechaCorta(ctx.fecha_programada)).toBe('vie 04/12 10:00');
    expect(fechaCorta(null)).toBe('sin fecha');
  });
});

describe('a quien le llega cada evento', () => {
  const casos = [
    ['viaje:asignado', {}, { chofer: 'VIAJE_ASIGNADO', pyme: null, alerta: null }],
    ['viaje:editado', { confirmacion_anulada: true }, { chofer: 'VIAJE_EDITADO', pyme: null, alerta: null }],
    ['viaje:desasignado', {}, { chofer: 'VIAJE_DESASIGNADO', pyme: null, alerta: null }],
    ['serie:asignada', { cantidad_viajes: 3 }, { chofer: 'SERIE_ASIGNADA', pyme: null, alerta: null }],
    ['viaje:confirmado', {}, { chofer: null, pyme: 'VIAJE_CONFIRMADO', alerta: null }],
    ['viaje:rechazado', {}, { chofer: null, pyme: 'VIAJE_RECHAZADO', alerta: 'VIAJE_RECHAZADO' }],
    ['viaje:iniciado', {}, { chofer: null, pyme: 'VIAJE_INICIADO', alerta: null }],
    ['viaje:cancelado', { causa: 'CHOFER' }, { chofer: null, pyme: 'VIAJE_CANCELADO_POR_CHOFER', alerta: 'VIAJE_CANCELADO_POR_CHOFER' }],
    ['viaje:cancelado', { causa: 'ORGANIZACION' }, { chofer: 'VIAJE_CANCELADO', pyme: null, alerta: null }],
    ['viaje:cancelado', { causa: 'ADMIN' }, { chofer: 'VIAJE_CANCELADO', pyme: 'VIAJE_CANCELADO_POR_ADMIN', alerta: 'VIAJE_CANCELADO_POR_ADMIN' }],
    ['viaje:cancelado', { causa: 'DESVINCULACION' }, { chofer: null, pyme: null, alerta: null }],
    ['vinculo:cortado', { origen: 'CHOFER', viajes_cancelados: 2 }, { chofer: null, pyme: 'CHOFER_DESVINCULADO', alerta: 'CHOFER_DESVINCULADO' }],
    ['vinculo:cortado', { origen: 'ORGANIZACION', viajes_cancelados: 0 }, { chofer: 'DESVINCULADO', pyme: null, alerta: null }],
    ['viaje:vencido', {}, { chofer: 'VIAJE_VENCIDO', pyme: 'VIAJE_VENCIDO', alerta: 'VIAJE_VENCIDO' }],
    ['viaje:finalizado', { cerrado_por: 'CHOFER' }, { chofer: null, pyme: 'VIAJE_FINALIZADO', alerta: null }],
    ['viaje:finalizado', { cerrado_por: 'ORGANIZACION' }, { chofer: 'VIAJE_CERRADO', pyme: null, alerta: null }],
    ['viaje:finalizado', { cerrado_por: 'AUTOMATICO', incompleto: true }, { chofer: 'VIAJE_CERRADO', pyme: 'VIAJE_CERRADO_AUTOMATICO', alerta: 'VIAJE_CERRADO_AUTOMATICO' }],
    ['viaje:cierre_habilitado', {}, { chofer: null, pyme: 'CIERRE_HABILITADO', alerta: 'CIERRE_HABILITADO' }],
    ['alerta:desvio', { distancia_metros: 412.4 }, { chofer: null, pyme: 'DESVIO', alerta: 'DESVIO' }],
    ['alerta:parada', { minutos_detenido: 7 }, { chofer: null, pyme: 'PARADA_LARGA', alerta: 'PARADA_LARGA' }],
    ['viaje:por_vencer', { estado: 'CONFIRMADO', vence_en: '2026-12-04T14:30:00.000Z' }, { chofer: null, pyme: 'VIAJE_POR_VENCER', alerta: 'VIAJE_POR_VENCER' }],
    ['aviso:recordatorio_confirmar', {}, { chofer: 'RECORDATORIO_CONFIRMAR', pyme: null, alerta: null }],
    ['aviso:ventana_abierta', { estado: 'CONFIRMADO' }, { chofer: 'VENTANA_ABIERTA', pyme: null, alerta: null }],
    ['aviso:ventana_abierta', { estado: 'ASIGNADO' }, { chofer: 'RECORDATORIO_CONFIRMAR', pyme: null, alerta: null }],
    ['parada:salida_detectada', {}, { chofer: null, pyme: null, alerta: null }],
    ['serie:cancelada', {}, { chofer: null, pyme: null, alerta: null }],
  ];

  it.each(casos)('%s %j', (evento, payload, esperado) => {
    const r = reglaDeEvento(evento, payload, ctx);
    expect({ chofer: r.chofer?.tipo ?? null, pyme: r.pyme?.tipo ?? null, alerta: r.alerta?.tipo ?? null }).toEqual(esperado);
  });

  it('toda alerta es de un tipo conocido y usa el texto del push de la PyME', () => {
    for (const [evento, payload] of casos) {
      const r = reglaDeEvento(evento, payload, ctx);
      if (r.alerta) {
        expect(TIPOS_ALERTA).toContain(r.alerta.tipo);
        expect(r.alerta.mensaje).toBe(r.pyme.body);
      }
    }
  });

  it('nunca un precio ni un signo $ en ningun texto', () => {
    for (const [evento, payload] of casos) {
      const r = reglaDeEvento(evento, payload, ctx);
      for (const a of [r.chofer, r.pyme]) if (a) expect(`${a.title} ${a.body}`).not.toMatch(/\$|precio|\bARS\b/i);
    }
  });

  it('textos con los nombres y voseo', () => {
    expect(reglaDeEvento('viaje:asignado', {}, ctx).chofer.body).toBe(
      'Distribuidora Sol te asignó un viaje para el vie 04/12 10:00. Confirmalo en la app.'
    );
    expect(reglaDeEvento('viaje:rechazado', {}, ctx).pyme.body).toBe('Juan Perez rechazó el viaje del vie 04/12 10:00. Asignalo a otro chofer.');
    expect(reglaDeEvento('vinculo:cortado', { origen: 'CHOFER', viajes_cancelados: 1 }, ctx).pyme.body).toBe(
      'Juan Perez se desvinculó de tu PyME. Se canceló 1 viaje.'
    );
    expect(reglaDeEvento('viaje:por_vencer', { estado: 'ASIGNADO', vence_en: '2026-12-04T14:30:00.000Z' }, ctx).pyme.body).toBe(
      'El viaje del vie 04/12 10:00 vence a las 11:30 y Juan Perez todavía no lo confirmó.'
    );
    expect(reglaDeEvento('alerta:desvio', { distancia_metros: 412.4 }, ctx).alerta.datos).toEqual({ distancia_metros: 412 });
  });
});
