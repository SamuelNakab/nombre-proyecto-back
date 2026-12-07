import PDFDocument from 'pdfkit';
import prisma from '../config/prisma.js';
import { subirArchivo, urlPublica } from '../config/storage.js';
import { reportarError } from '../config/sentry.js';

export async function generarRemito(id_viaje) {
  const viaje = await prisma.viaje.findUnique({
    where: { id_viaje },
    include: {
      paradas: { orderBy: { orden: 'asc' } },
      conductor: { include: { usuario: true } },
      cliente: { include: { usuario: true } },
      // Viaje INTERNO: el remito muestra la PyME (nombre y CUIT), no el cliente.
      organizacion: { select: { nombre: true, cuit: true, razon_social: true } },
      vehiculo: true,
    },
  });

  const buffer = await generarPDF(viaje);
  const url = await subirArchivo(buffer, claveRemito(id_viaje), 'application/pdf');
  return url;
}

export const claveRemito = (id_viaje) => `remitos/${id_viaje}.pdf`;

// Reintentos en segundo plano si R2 falla al cerrar (ms desde el fallo).
export const REINTENTOS_REMITO_MS = Object.freeze([10_000, 60_000, 5 * 60_000]);

// Para el CIERRE del viaje: si R2 (o el PDF) falla, el cierre NO se cae. Antes
// el error subia y el chofer recibia 500 con el viaje ya FINALIZADO, sin
// viaje:finalizado, metricas ni limpieza. Ahora: se reporta a Sentry, se
// reintenta en segundo plano (REINTENTOS_REMITO_MS) y se devuelve la URL de
// siempre (es fija: remitos/{id}.pdf), que anda en cuanto la subida sale. Si
// fallan todos los reintentos: POST /api/admin/viajes/:id/remito lo regenera.
export async function generarRemitoSeguro(id_viaje, { generar = generarRemito, demoras = REINTENTOS_REMITO_MS } = {}) {
  try {
    return await generar(id_viaje);
  } catch (err) {
    console.error(`[remito] fallo al generar el remito del viaje ${id_viaje}: ${err.message}`);
    reportarError(err, { contexto: 'remito', tags: { id_viaje } });
    reintentarRemito(id_viaje, generar, demoras, 0);
    return urlPublica(claveRemito(id_viaje));
  }
}

function reintentarRemito(id_viaje, generar, demoras, i) {
  if (i >= demoras.length) {
    console.error(`[remito] viaje ${id_viaje}: sin remito tras ${demoras.length} reintentos (regenerar desde el admin)`);
    return;
  }
  const t = setTimeout(async () => {
    try {
      await generar(id_viaje);
      console.log(`[remito] viaje ${id_viaje}: remito subido en el reintento ${i + 1}`);
    } catch (err) {
      console.error(`[remito] viaje ${id_viaje}: reintento ${i + 1} fallo: ${err.message}`);
      reintentarRemito(id_viaje, generar, demoras, i + 1);
    }
  }, demoras[i]);
  t.unref?.();
}

function formatFecha(date) {
  if (!date) return '—';
  return new Date(date).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
}

// CUIT normalizado (11 digitos) -> XX-XXXXXXXX-X. Si no tiene 11 digitos se
// devuelve tal cual.
export function formatearCuit(cuit) {
  if (!cuit || !/^\d{11}$/.test(cuit)) return cuit ?? '';
  return `${cuit.slice(0, 2)}-${cuit.slice(2, 10)}-${cuit.slice(10)}`;
}

// Quien pidio el viaje, para el encabezado del remito. PURA, para poder
// testearla sin generar ni parsear el PDF.
//   - Viaje de PyME (ciclo interno): titulo PYME, con nombre, CUIT y razon
//     social. El creador del viaje NO aparece: el remito es de la PyME.
//   - Viaje legacy: titulo CLIENTE, como siempre.
export function bloqueSolicitante(viaje) {
  if (viaje.organizacion) {
    const org = viaje.organizacion;
    const lineas = [`Nombre: ${org.nombre}`, `CUIT: ${formatearCuit(org.cuit)}`];
    if (org.razon_social) lineas.push(`Razón social: ${org.razon_social}`);
    return { titulo: 'PYME', lineas };
  }

  const cliente = viaje.cliente?.usuario;
  const lineas = [];
  if (cliente) {
    lineas.push(`Nombre: ${cliente.nombre} ${cliente.apellido}`);
    if (viaje.cliente.nombre_empresa) lineas.push(`Empresa: ${viaje.cliente.nombre_empresa}`);
    if (cliente.telefono) lineas.push(`Teléfono: ${cliente.telefono}`);
  }
  return { titulo: 'CLIENTE', lineas };
}

function formatHora(date) {
  if (!date) return null;
  return new Date(date).toLocaleTimeString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

// Una parada en el remito: { titulo, detalle }. PURA.
//   - Viaje INTERNO (ciclo por parada): ENTREGADA con la llegada y la salida
//     (la salida detectada por GPS lo dice; una sin salida medida, "sin salida
//     registrada"), NO VISITADA si el cierre automatico llego sin que el chofer
//     pasara, si no PENDIENTE.
//   - Legacy: como siempre (ENTREGADO + fecha de entrega, o PENDIENTE).
// Sin simbolos: las fuentes estandar del PDF no tienen ✓ ni ○.
export function lineaParada(p, interno) {
  const titulo = `${p.orden}.  ${p.direccion}`;
  if (!interno) {
    const fecha = p.fecha_entrega ? `   ${formatFecha(p.fecha_entrega)}` : '';
    return { titulo, detalle: `${p.estado === 'ENTREGADO' ? 'ENTREGADO' : 'PENDIENTE'}${fecha}` };
  }
  if (p.no_visitada) return { titulo, detalle: 'NO VISITADA (el viaje se cerró antes de llegar)' };
  const llegada = p.llegada_real ?? p.fecha_entrega;
  if (!llegada) return { titulo, detalle: 'PENDIENTE' };
  const partes = [`ENTREGADA   Llegada ${formatHora(llegada)}`];
  if (p.salida_real) {
    partes.push(`Salida ${formatHora(p.salida_real)}${p.origen_salida === 'GPS' ? ' (detectada por GPS)' : ''}`);
  } else if (p.salida_detectada) {
    partes.push(`Salida ${formatHora(p.salida_detectada)} (detectada por GPS)`);
  } else {
    partes.push('sin salida registrada');
  }
  return { titulo, detalle: partes.join('  ·  ') };
}

const CERRADO_POR = {
  CHOFER: 'el chofer, al salir de la última parada',
  ORGANIZACION: 'la PyME',
  AUTOMATICO: 'automáticamente, al terminar el día',
};

// Bloque de CIERRE del remito (solo viaje interno FINALIZADO). PURA. Quien lo
// cerro, cuando termino la medicion y, si quedo incompleto, cuantas paradas no
// se visitaron. null en legacy o sin cerrado_por (viajes anteriores a la Tarea 5).
export function bloqueCierre(viaje) {
  if (viaje.id_organizacion == null || !viaje.cerrado_por) return null;
  const lineas = [`Cerrado por: ${CERRADO_POR[viaje.cerrado_por] ?? viaje.cerrado_por}`];
  if (viaje.fecha_corte_precio) lineas.push(`Fin del viaje: ${formatFecha(viaje.fecha_corte_precio)}`);
  const noVisitadas = (viaje.paradas ?? []).filter((p) => p.no_visitada).length;
  if (noVisitadas > 0) {
    lineas.push(`Viaje incompleto: ${noVisitadas} ${noVisitadas === 1 ? 'parada no visitada' : 'paradas no visitadas'}`);
  }
  return { lineas };
}

function formatPeso(n) {
  if (n == null) return '—';
  return '$' + Number(n).toFixed(2);
}

// Bloque de COSTO del remito. PURA.
//   - Viaje INTERNO (de PyME), v1 o v2: null. El remito es un comprobante de
//     ENTREGA y no lleva precio: un solo PDF que tambien recibe el chofer, que
//     no ve precios de viajes de PyME. La PyME ve el precio y el desglose en la
//     app (detalle, viaje:finalizado). Los PDFs ya generados no se tocan.
//   - Viaje LEGACY (marketplace): el bloque de siempre (tiempo / distancia por
//     zona y TOTAL = precio_real).
export function bloqueCosto(viaje) {
  if (viaje.id_organizacion != null) return null;
  const lineas = [];
  if (viaje.zona === 'CABA' || viaje.zona === 'MIXTO') {
    const t = viaje.tiempo_capital ?? 0;
    const tarifa = viaje.tarifa_hora ?? 0;
    lineas.push(`Tiempo:      ${t.toFixed(2)} h  ×  ${formatPeso(tarifa)}/h  =  ${formatPeso(t * tarifa)}`);
  }
  if (viaje.zona === 'PROVINCIA' || viaje.zona === 'MIXTO') {
    const d = viaje.distancia_provincia ?? 0;
    const tarifa = viaje.tarifa_km ?? 0;
    lineas.push(`Distancia:   ${d.toFixed(2)} km  ×  ${formatPeso(tarifa)}/km  =  ${formatPeso(d * tarifa)}`);
  }
  return { lineas, total: `TOTAL:   ${formatPeso(viaje.precio_real)}` };
}

async function generarPDF(viaje) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W = doc.page.width - 100; // ancho util

    // ── Encabezado ──
    doc.fontSize(18).font('Helvetica-Bold').text('Remito de entrega — Fleter', { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(10).font('Helvetica').text(
      `Viaje #${viaje.id_viaje}   |   ${formatFecha(viaje.creado_en)}`,
      { align: 'center' }
    );
    doc.moveDown(0.8);
    doc.moveTo(50, doc.y).lineTo(50 + W, doc.y).stroke();
    doc.moveDown(0.8);

    // ── Solicitante: la PyME (viaje interno) o el cliente (legacy) ──
    const solicitante = bloqueSolicitante(viaje);
    doc.fontSize(11).font('Helvetica-Bold').text(solicitante.titulo);
    doc.fontSize(10).font('Helvetica');
    for (const linea of solicitante.lineas) doc.text(linea);
    doc.moveDown(0.8);

    // ── Conductor ──
    const conductor = viaje.conductor?.usuario;
    doc.fontSize(11).font('Helvetica-Bold').text('CONDUCTOR');
    doc.fontSize(10).font('Helvetica');
    if (conductor) {
      doc.text(`Nombre: ${conductor.nombre} ${conductor.apellido}`);
    }
    if (viaje.vehiculo) {
      doc.text(`Vehículo: ${viaje.vehiculo.patente} — ${viaje.vehiculo.marca} ${viaje.vehiculo.modelo}`);
    }
    doc.moveDown(0.8);

    // ── Motivo (viaje interno) ──
    if (viaje.motivo) {
      doc.fontSize(11).font('Helvetica-Bold').text('MOTIVO');
      doc.fontSize(10).font('Helvetica').text(viaje.motivo);
      doc.moveDown(0.8);
    }

    // ── Descripcion ──
    if (viaje.descripcion) {
      doc.moveTo(50, doc.y).lineTo(50 + W, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(11).font('Helvetica-Bold').text('DESCRIPCIÓN');
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica').text(viaje.descripcion);
      doc.moveDown(0.8);
    }

    // ── Paradas ──
    doc.moveTo(50, doc.y).lineTo(50 + W, doc.y).stroke();
    doc.moveDown(0.5);
    doc.fontSize(11).font('Helvetica-Bold').text('PARADAS');
    doc.moveDown(0.3);
    doc.fontSize(10).font('Helvetica');

    const interno = viaje.id_organizacion != null;
    for (const p of viaje.paradas) {
      const linea = lineaParada(p, interno);
      doc.text(linea.titulo, { continued: false });
      doc.fontSize(9).fillColor(p.no_visitada ? '#A63B14' : '#555555').text(`     ${linea.detalle}`, { indent: 0 });
      doc.fillColor('#000000').fontSize(10);
      doc.moveDown(0.2);
    }
    doc.moveDown(0.5);

    // ── Cierre (viaje interno): quien cerro y si quedo incompleto ──
    const cierre = bloqueCierre(viaje);
    if (cierre) {
      doc.moveTo(50, doc.y).lineTo(50 + W, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(11).font('Helvetica-Bold').text('CIERRE');
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica');
      for (const l of cierre.lineas) doc.text(l);
      doc.moveDown(0.5);
    }

    // ── Desglose de costo (solo legacy: ver bloqueCosto) ──
    const costo = bloqueCosto(viaje);
    if (costo) {
      doc.moveTo(50, doc.y).lineTo(50 + W, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(11).font('Helvetica-Bold').text('DESGLOSE DE COSTO');
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica');
      for (const linea of costo.lineas) doc.text(linea);

      doc.moveDown(0.5);
      doc.moveTo(50, doc.y).lineTo(50 + W, doc.y).stroke();
      doc.moveDown(0.3);
      doc.fontSize(12).font('Helvetica-Bold').text(costo.total, { align: 'right' });
    }

    doc.end();
  });
}
