// EXPORTAR A EXCEL (19-12-2026): GET /api/organizaciones/:id/exportar devuelve un
// .xlsx con los viajes de la PyME (por fecha programada, fechas locales
// inclusivas; sin rango = todos). Hojas:
//   Viajes      una fila por viaje (VER_VIAJES)
//   Paradas     una fila por parada
//   Productos   renglones de mercaderia + flete repartido (solo con FINANZAS)
//   Importados  registros que vinieron de un Excel (si los hay y no se excluyen)
// Las columnas de plata de la mercaderia (venta, costo, ganancia, %) solo salen
// con FINANZAS. Precios y flete pagado salen con VER_VIAJES (igual que en la app).
// Fechas en hora de Buenos Aires. Tope EXPORTAR_MAX_VIAJES (5000): 400 si se pasa.
//
// Tambien arma la PLANTILLA de importacion (los titulos que la IA y las reglas
// reconocen seguro, con una fila de ejemplo).
import writeExcelFile from 'write-excel-file/node';
import prisma from '../config/prisma.js';
import { ErrorNegocio } from './error-negocio.js';
import { partesLocales } from './serie-fechas.js';
import { indicadores, detalleRenglones, redondear2 } from './finanzas-reglas.js';
import { limitesFechas, whereImportados } from './importacion/importacion.service.js';

const entero = (v, def) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
};
export const maxViajesExportar = () => entero(process.env.EXPORTAR_MAX_VIAJES, 5000);

// Excel no tiene zonas: se escribe la hora de PARED de Buenos Aires.
export function fechaLocalExcel(instante) {
  if (!instante) return null;
  const p = partesLocales(instante);
  return new Date(Date.UTC(p.anio, p.mes - 1, p.dia, p.hora, p.minuto, p.segundo));
}

const FORMATO_FECHA = 'dd/mm/yyyy hh:mm';
const titulo = (value) => ({ value, fontWeight: 'bold', backgroundColor: '#E8EEF5' });
const celda = (valor, tipo) => {
  if (valor == null || valor === '') return null;
  if (tipo === 'fecha') return { value: fechaLocalExcel(valor), type: Date, format: FORMATO_FECHA };
  if (tipo === 'numero') return { value: Number(valor), type: Number };
  if (tipo === 'pesos') return { value: Number(valor), type: Number, format: '#,##0.00' };
  if (tipo === 'pct') return { value: Number(valor), type: Number, format: '0.00' };
  return { value: String(valor), type: String };
};

// columnas = [{ titulo, ancho, tipo, valor: (fila) => x }]
export function hoja(nombre, columnas, filas) {
  return {
    sheet: nombre,
    data: [columnas.map((c) => titulo(c.titulo)), ...filas.map((f) => columnas.map((c) => celda(c.valor(f), c.tipo)))],
    columns: columnas.map((c) => ({ width: c.ancho ?? 16 })),
    stickyRowsCount: 1,
  };
}

const minutos = (horas) => (horas == null ? null : Math.round(horas * 60));
const nombreChofer = (v) => (v.conductor ? `${v.conductor.usuario.nombre} ${v.conductor.usuario.apellido}`.trim() : null);

const SELECT_EXPORTAR = {
  id_viaje: true,
  fecha_programada: true,
  estado: true,
  motivo: true,
  descripcion: true,
  id_serie: true,
  cerrado_por: true,
  causa_cancelacion: true,
  fecha_inicio: true,
  fecha_corte_precio: true,
  duracion_estimada_horas: true,
  manejo_real_horas: true,
  peon_real_horas: true,
  distancia_estimada_km: true,
  distancia_real_km: true,
  precio_estimado: true,
  precio_real: true,
  version_precio: true,
  conductor: { select: { usuario: { select: { nombre: true, apellido: true } } } },
  vehiculo: { select: { patente: true, marca: true, modelo: true } },
  precio_pagado: { select: { monto: true } },
  paradas: {
    orderBy: { orden: 'asc' },
    select: {
      orden: true,
      direccion: true,
      llegada_estimada: true,
      llegada_real: true,
      salida_real: true,
      no_visitada: true,
      lugar: { select: { nombre: true } },
    },
  },
};

function columnasViajes(conFinanzas) {
  const base = [
    { titulo: 'ID viaje', ancho: 9, tipo: 'numero', valor: (v) => v.id_viaje },
    { titulo: 'Fecha programada', ancho: 17, tipo: 'fecha', valor: (v) => v.fecha_programada },
    { titulo: 'Estado', ancho: 13, valor: (v) => v.estado },
    { titulo: 'Motivo', ancho: 22, valor: (v) => v.motivo },
    { titulo: 'Descripción', ancho: 30, valor: (v) => v.descripcion },
    { titulo: 'Chofer', ancho: 20, valor: nombreChofer },
    { titulo: 'Patente', ancho: 10, valor: (v) => v.vehiculo?.patente },
    { titulo: 'Vehículo', ancho: 18, valor: (v) => (v.vehiculo ? `${v.vehiculo.marca} ${v.vehiculo.modelo}` : null) },
    { titulo: 'Origen', ancho: 32, valor: (v) => v.paradas[0]?.direccion },
    { titulo: 'Destino', ancho: 32, valor: (v) => (v.paradas.length > 1 ? v.paradas[v.paradas.length - 1].direccion : null) },
    { titulo: 'Paradas', ancho: 8, tipo: 'numero', valor: (v) => v.paradas.length },
    { titulo: 'Km estimados', ancho: 11, tipo: 'numero', valor: (v) => redondear2(v.distancia_estimada_km) },
    { titulo: 'Km reales', ancho: 10, tipo: 'numero', valor: (v) => redondear2(v.distancia_real_km) },
    { titulo: 'Duración estimada (min)', ancho: 12, tipo: 'numero', valor: (v) => minutos(v.duracion_estimada_horas) },
    {
      titulo: 'Duración real (min)',
      ancho: 12,
      tipo: 'numero',
      valor: (v) => (v.manejo_real_horas == null && v.peon_real_horas == null ? null : minutos((v.manejo_real_horas ?? 0) + (v.peon_real_horas ?? 0))),
    },
    { titulo: 'Inicio', ancho: 17, tipo: 'fecha', valor: (v) => v.fecha_inicio },
    { titulo: 'Fin', ancho: 17, tipo: 'fecha', valor: (v) => v.fecha_corte_precio },
    { titulo: 'Cerrado por', ancho: 12, valor: (v) => v.cerrado_por },
    { titulo: 'Causa de cancelación', ancho: 14, valor: (v) => v.causa_cancelacion },
    { titulo: 'Precio estimado', ancho: 14, tipo: 'pesos', valor: (v) => v.precio_estimado },
    { titulo: 'Precio real', ancho: 14, tipo: 'pesos', valor: (v) => v.precio_real },
    { titulo: 'Flete pagado', ancho: 14, tipo: 'pesos', valor: (v) => v.precio_pagado?.monto },
    { titulo: 'Serie', ancho: 7, tipo: 'numero', valor: (v) => v.id_serie },
  ];
  if (!conFinanzas) return base;
  const ind = (v) => indicadores({ flete: v.precio_pagado?.monto ?? null, venta: v.finanzas?.mercaderia_venta ?? null, costo: v.finanzas?.mercaderia_costo ?? null });
  return [
    ...base,
    { titulo: 'Mercadería (venta)', ancho: 16, tipo: 'pesos', valor: (v) => v.finanzas?.mercaderia_venta },
    { titulo: 'Mercadería (costo)', ancho: 16, tipo: 'pesos', valor: (v) => v.finanzas?.mercaderia_costo },
    { titulo: 'Ganancia', ancho: 14, tipo: 'pesos', valor: (v) => ind(v).ganancia },
    { titulo: '% flete sobre venta', ancho: 12, tipo: 'pct', valor: (v) => ind(v).porcentaje_flete_sobre_venta },
    { titulo: '% flete sobre ganancia', ancho: 12, tipo: 'pct', valor: (v) => ind(v).porcentaje_flete_sobre_ganancia },
  ];
}

const COLUMNAS_PARADAS = [
  { titulo: 'ID viaje', ancho: 9, tipo: 'numero', valor: (p) => p.id_viaje },
  { titulo: 'Orden', ancho: 7, tipo: 'numero', valor: (p) => p.orden },
  { titulo: 'Dirección', ancho: 36, valor: (p) => p.direccion },
  { titulo: 'Lugar guardado', ancho: 20, valor: (p) => p.lugar?.nombre },
  { titulo: 'Llegada estimada', ancho: 17, tipo: 'fecha', valor: (p) => p.llegada_estimada },
  { titulo: 'Llegada real', ancho: 17, tipo: 'fecha', valor: (p) => p.llegada_real },
  { titulo: 'Salida real', ancho: 17, tipo: 'fecha', valor: (p) => p.salida_real },
  { titulo: 'No visitada', ancho: 10, valor: (p) => (p.no_visitada ? 'Sí' : null) },
];

const COLUMNAS_PRODUCTOS = [
  { titulo: 'ID viaje', ancho: 9, tipo: 'numero', valor: (r) => r.id_viaje },
  { titulo: 'Producto', ancho: 26, valor: (r) => r.nombre },
  { titulo: 'Unidad', ancho: 9, valor: (r) => r.unidad },
  { titulo: 'Cantidad', ancho: 10, tipo: 'numero', valor: (r) => r.cantidad },
  { titulo: 'Costo unitario', ancho: 13, tipo: 'pesos', valor: (r) => r.costo_unitario },
  { titulo: 'Precio de venta unitario', ancho: 14, tipo: 'pesos', valor: (r) => r.precio_venta_unitario },
  { titulo: 'Subtotal venta', ancho: 14, tipo: 'pesos', valor: (r) => r.subtotal_venta },
  { titulo: 'Flete asignado', ancho: 13, tipo: 'pesos', valor: (r) => r.flete_asignado },
  { titulo: 'Flete por unidad', ancho: 12, tipo: 'pesos', valor: (r) => r.flete_por_unidad },
  { titulo: '% flete sobre venta', ancho: 12, tipo: 'pct', valor: (r) => r.porcentaje_flete_sobre_venta },
  { titulo: '% flete sobre ganancia', ancho: 12, tipo: 'pct', valor: (r) => r.porcentaje_flete_sobre_ganancia },
];

function columnasImportados(conFinanzas) {
  const base = [
    { titulo: 'Fecha', ancho: 17, tipo: 'fecha', valor: (r) => r.fecha },
    { titulo: 'Origen', ancho: 30, valor: (r) => r.origen },
    { titulo: 'Destino', ancho: 30, valor: (r) => r.destino },
    { titulo: 'Paradas intermedias', ancho: 24, valor: (r) => r.paradas_intermedias },
    { titulo: 'Empresa de logística', ancho: 20, valor: (r) => r.empresa_logistica },
    { titulo: 'Chofer', ancho: 20, valor: (r) => r.chofer },
    { titulo: 'Patente', ancho: 10, valor: (r) => r.patente },
    { titulo: 'Motivo', ancho: 20, valor: (r) => r.motivo },
    { titulo: 'Descripción', ancho: 28, valor: (r) => r.descripcion },
    { titulo: 'Km', ancho: 8, tipo: 'numero', valor: (r) => r.distancia_km },
    { titulo: 'Flete', ancho: 13, tipo: 'pesos', valor: (r) => r.flete },
  ];
  const fin = [
    { titulo: 'Estado (original)', ancho: 14, valor: (r) => r.estado_original },
    { titulo: 'Notas', ancho: 28, valor: (r) => r.notas },
    { titulo: 'Importación', ancho: 11, tipo: 'numero', valor: (r) => r.id_importacion },
    { titulo: 'Fila del archivo', ancho: 10, tipo: 'numero', valor: (r) => r.fila },
  ];
  if (!conFinanzas) return [...base, ...fin];
  return [
    ...base,
    { titulo: 'Mercadería (venta)', ancho: 16, tipo: 'pesos', valor: (r) => r.mercaderia_venta },
    { titulo: 'Mercadería (costo)', ancho: 16, tipo: 'pesos', valor: (r) => r.mercaderia_costo },
    ...fin,
  ];
}

// query = { desde?, hasta?, importados? } ; conFinanzas = tiene FINANZAS.
export async function exportarViajes({ id_organizacion, query, conFinanzas }) {
  const { ini, fin } = limitesFechas(query);
  const where = { id_organizacion };
  if (ini || fin) where.fecha_programada = { ...(ini ? { gte: ini } : {}), ...(fin ? { lt: fin } : {}) };

  const max = maxViajesExportar();
  const total = await prisma.viaje.count({ where });
  if (total > max) {
    throw new ErrorNegocio(400, `Hay ${total} viajes en ese rango: el maximo por archivo es ${max}. Acotá las fechas.`);
  }
  const select = conFinanzas
    ? { ...SELECT_EXPORTAR, finanzas: true, productos: { orderBy: { orden: 'asc' } } }
    : SELECT_EXPORTAR;
  const incluirImportados = query.importados !== false;
  const [viajes, importados] = await Promise.all([
    prisma.viaje.findMany({ where, select, orderBy: [{ fecha_programada: 'asc' }, { id_viaje: 'asc' }] }),
    incluirImportados
      ? prisma.viajeImportado.findMany({
          where: whereImportados(id_organizacion, { ini, fin }),
          orderBy: [{ fecha: { sort: 'asc', nulls: 'first' } }, { id_viaje_importado: 'asc' }],
          take: max,
        })
      : [],
  ]);

  const hojas = [hoja('Viajes', columnasViajes(conFinanzas), viajes)];
  hojas.push(hoja('Paradas', COLUMNAS_PARADAS, viajes.flatMap((v) => v.paradas.map((p) => ({ ...p, id_viaje: v.id_viaje })))));
  if (conFinanzas) {
    const renglones = viajes.flatMap((v) =>
      v.finanzas?.modo === 'PRODUCTOS'
        ? detalleRenglones(v.productos, v.precio_pagado?.monto ?? null).map((r) => ({ ...r, id_viaje: v.id_viaje }))
        : []
    );
    hojas.push(hoja('Productos', COLUMNAS_PRODUCTOS, renglones));
  }
  if (importados.length > 0) hojas.push(hoja('Importados', columnasImportados(conFinanzas), importados));

  const buffer = await writeExcelFile(hojas).toBuffer();
  return { buffer, viajes: viajes.length, importados: importados.length };
}

// ─── Plantilla de importacion ────────────────────────────────────────────────

const PLANTILLA = [
  ['Fecha', 'Hora', 'Origen', 'Destino', 'Paradas intermedias', 'Empresa de logística', 'Chofer', 'Patente', 'Motivo', 'Descripción', 'Km', 'Flete', 'Valor mercadería', 'Costo mercadería', 'Estado', 'Observaciones'],
  ['15/11/2026', '08:30', 'Av. Avellaneda 3200, CABA', 'Av. Mitre 750, Avellaneda', '', 'Transportes Ejemplo', 'Juan Pérez', 'AB123CD', 'Entrega a cliente', '40 rollos de tela', '12,5', '45.000', '1.250.000', '900.000', 'Entregado', ''],
];

export async function plantillaImportacion() {
  return writeExcelFile([
    {
      sheet: 'Viajes',
      data: [PLANTILLA[0].map(titulo), PLANTILLA[1].map((v) => (v ? { value: v, type: String } : null))],
      columns: PLANTILLA[0].map((h) => ({ width: Math.max(12, h.length + 4) })),
      stickyRowsCount: 1,
    },
  ]).toBuffer();
}

export const nombreArchivo = (prefijo, ahora = new Date()) => {
  const p = partesLocales(ahora);
  const dos = (n) => String(n).padStart(2, '0');
  return `${prefijo}-${p.anio}-${dos(p.mes)}-${dos(p.dia)}.xlsx`;
};
