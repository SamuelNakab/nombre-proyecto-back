// FINANZAS (19-12-2026) — reglas PURAS (sin DB).
//
// La PyME carga cuanta plata mueve cada viaje, de dos formas (FinanzasViaje.modo):
//   TOTAL     dos montos para toda la carga: venta (lo que vale a precio de
//             venta) y costo (lo que le costo). El costo es opcional.
//   PRODUCTOS renglones { producto, cantidad, costo unitario?, precio de venta
//             unitario }; los montos del viaje son la suma.
//
// El FLETE es SOLO lo que la PyME dice que pago (precios_pagados_viaje.monto;
// decision del 19-12-2026): sin precio pagado no hay porcentajes (flete_pendiente).
// En los registros importados, el flete es la columna que traia el archivo.
//
// Indicadores:
//   ganancia                         = venta - costo
//   porcentaje_flete_sobre_venta     = flete / venta * 100
//   porcentaje_flete_sobre_ganancia  = flete / ganancia * 100 (solo con ganancia > 0)
//   ganancia_despues_del_flete       = ganancia - flete
// Por producto, el flete se REPARTE segun el valor de venta de cada renglon
// (flete_asignado) y se informa el flete por unidad.
//
// Montos en pesos con 2 decimales. Porcentajes con 2 decimales.

export const MODOS_FINANZAS = Object.freeze(['TOTAL', 'PRODUCTOS']);
export const MAX_RENGLONES = 200;
export const MONTO_MAXIMO = 1e12;

export const redondear2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const porcentaje = (parte, total) =>
  parte == null || total == null || !(total > 0) ? null : redondear2((parte / total) * 100);

// renglones: [{ cantidad, costo_unitario?, precio_venta_unitario }]. El costo
// total solo existe si TODOS los renglones tienen costo (si no, la ganancia
// no se puede calcular y seria engañosa).
export function totalesRenglones(renglones) {
  let venta = 0;
  let costo = 0;
  let costoCompleto = renglones.length > 0;
  for (const r of renglones) {
    venta += r.cantidad * r.precio_venta_unitario;
    if (r.costo_unitario == null) costoCompleto = false;
    else costo += r.cantidad * r.costo_unitario;
  }
  return {
    venta: redondear2(venta),
    costo: costoCompleto ? redondear2(costo) : null,
    costo_completo: costoCompleto,
  };
}

export function indicadores({ flete, venta, costo }) {
  const ganancia = venta != null && costo != null ? redondear2(venta - costo) : null;
  return {
    ganancia,
    porcentaje_flete_sobre_venta: porcentaje(flete, venta),
    porcentaje_flete_sobre_ganancia: ganancia != null && ganancia > 0 ? porcentaje(flete, ganancia) : null,
    ganancia_despues_del_flete: ganancia != null && flete != null ? redondear2(ganancia - flete) : null,
  };
}

// Detalle por renglon con el flete repartido por valor de venta.
export function detalleRenglones(renglones, flete) {
  const ventaTotal = renglones.reduce((s, r) => s + r.cantidad * r.precio_venta_unitario, 0);
  return renglones.map((r) => {
    const venta = r.cantidad * r.precio_venta_unitario;
    const costo = r.costo_unitario == null ? null : r.cantidad * r.costo_unitario;
    const fleteAsignado = flete != null && ventaTotal > 0 ? (flete * venta) / ventaTotal : null;
    return {
      id_producto: r.id_producto ?? null,
      nombre: r.nombre,
      unidad: r.unidad ?? null,
      cantidad: r.cantidad,
      costo_unitario: r.costo_unitario ?? null,
      precio_venta_unitario: r.precio_venta_unitario,
      subtotal_venta: redondear2(venta),
      subtotal_costo: redondear2(costo),
      flete_asignado: redondear2(fleteAsignado),
      flete_por_unidad: fleteAsignado != null && r.cantidad > 0 ? redondear2(fleteAsignado / r.cantidad) : null,
      ...indicadores({ flete: fleteAsignado, venta, costo }),
    };
  });
}

// finanzas = fila de FinanzasViaje (o null); productos = renglones ordenados;
// precioPagado = fila de PrecioPagadoViaje (o null).
export function serializarFinanzasViaje({ id_viaje, estado, finanzas, productos, precioPagado }) {
  const flete = precioPagado?.monto ?? null;
  const base = {
    id_viaje,
    estado,
    flete,
    flete_incluye_iva: precioPagado ? precioPagado.incluye_iva : null,
    // Sin precio pagado no hay porcentajes: la PyME lo carga cuando el viaje
    // termina (PUT .../precio-pagado).
    flete_pendiente: flete == null,
  };
  if (!finanzas) return { ...base, finanzas: null };
  const venta = finanzas.mercaderia_venta;
  const costo = finanzas.mercaderia_costo;
  return {
    ...base,
    finanzas: {
      modo: finanzas.modo,
      mercaderia_venta: venta,
      mercaderia_costo: costo,
      ...indicadores({ flete, venta, costo }),
      productos: finanzas.modo === 'PRODUCTOS' ? detalleRenglones(productos ?? [], flete) : [],
      actualizado_en: finanzas.actualizado_en,
      ediciones: finanzas.ediciones,
    },
  };
}

const normalizarNombre = (n) =>
  String(n ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

// Resumen de un rango. items = [{ tipo: 'VIAJE' | 'IMPORTADO', id, fecha (Date
// o null), partesFecha ({anio,mes,dia} local o null), origen, destino, flete,
// venta, costo, renglones }]. buckets = los de analytics-rango (o []), con
// indiceDe(partesFecha) -> indice o -1.
export function armarResumen({ items, buckets = [], indiceDe = () => -1, maxViajes = 500 }) {
  const conMercaderia = items.filter((i) => i.venta != null);
  const computables = conMercaderia.filter((i) => i.flete != null);
  const conCosto = computables.filter((i) => i.costo != null);

  const suma = (lista, f) => redondear2(lista.reduce((s, i) => s + f(i), 0));
  const flete = suma(computables, (i) => i.flete);
  const venta = suma(computables, (i) => i.venta);
  const fleteConCosto = suma(conCosto, (i) => i.flete);
  const ventaConCosto = suma(conCosto, (i) => i.venta);
  const costo = suma(conCosto, (i) => i.costo);
  const ganancia = conCosto.length > 0 ? redondear2(ventaConCosto - costo) : null;

  const totales = {
    flete,
    mercaderia_venta: venta,
    porcentaje_flete_sobre_venta: porcentaje(flete, venta),
    // Ganancia y su porcentaje SOLO sobre los viajes que tienen costo cargado.
    viajes_con_costo: conCosto.length,
    flete_con_costo: fleteConCosto,
    mercaderia_venta_con_costo: ventaConCosto,
    mercaderia_costo: conCosto.length > 0 ? costo : null,
    ganancia,
    porcentaje_flete_sobre_ganancia: ganancia != null && ganancia > 0 ? porcentaje(fleteConCosto, ganancia) : null,
    ganancia_despues_del_flete: ganancia != null ? redondear2(ganancia - fleteConCosto) : null,
  };

  // Por producto (solo viajes con flete y renglones). Clave: el producto del
  // catalogo o, si se escribio a mano, el nombre normalizado.
  const porProducto = new Map();
  for (const i of computables) {
    if (!i.renglones?.length) continue;
    for (const d of detalleRenglones(i.renglones, i.flete)) {
      const clave = d.id_producto != null ? `p:${d.id_producto}` : `n:${normalizarNombre(d.nombre)}`;
      const acc = porProducto.get(clave) ?? {
        id_producto: d.id_producto,
        nombre: d.nombre,
        unidad: d.unidad,
        viajes: 0,
        cantidad: 0,
        venta: 0,
        costo: 0,
        costo_completo: true,
        flete: 0,
      };
      acc.viajes += 1;
      acc.cantidad += d.cantidad;
      acc.venta += d.subtotal_venta;
      if (d.subtotal_costo == null) acc.costo_completo = false;
      else acc.costo += d.subtotal_costo;
      acc.flete += d.flete_asignado ?? 0;
      porProducto.set(clave, acc);
    }
  }
  const por_producto = [...porProducto.values()]
    .map((p) => {
      const costoP = p.costo_completo ? p.costo : null;
      return {
        id_producto: p.id_producto,
        nombre: p.nombre,
        unidad: p.unidad,
        viajes: p.viajes,
        cantidad: redondear2(p.cantidad),
        mercaderia_venta: redondear2(p.venta),
        mercaderia_costo: redondear2(costoP),
        flete_asignado: redondear2(p.flete),
        flete_por_unidad: p.cantidad > 0 ? redondear2(p.flete / p.cantidad) : null,
        ...indicadores({ flete: p.flete, venta: p.venta, costo: costoP }),
      };
    })
    .sort((a, b) => b.mercaderia_venta - a.mercaderia_venta);

  const por_periodo = buckets.map((b) => ({ etiqueta: b.etiqueta, desde: b.desde, hasta: b.hasta, viajes: 0, flete: 0, mercaderia_venta: 0 }));
  for (const i of computables) {
    const k = i.partesFecha ? indiceDe(i.partesFecha) : -1;
    if (k < 0) continue;
    por_periodo[k].viajes += 1;
    por_periodo[k].flete += i.flete;
    por_periodo[k].mercaderia_venta += i.venta;
  }
  for (const p of por_periodo) {
    p.flete = redondear2(p.flete);
    p.mercaderia_venta = redondear2(p.mercaderia_venta);
    p.porcentaje_flete_sobre_venta = porcentaje(p.flete, p.mercaderia_venta);
  }

  const viajes = [...conMercaderia]
    .sort((a, b) => (b.fecha?.getTime() ?? 0) - (a.fecha?.getTime() ?? 0))
    .slice(0, maxViajes)
    .map((i) => ({
      tipo: i.tipo,
      id: i.id,
      fecha: i.fecha,
      origen: i.origen ?? null,
      destino: i.destino ?? null,
      flete: i.flete,
      flete_pendiente: i.flete == null,
      mercaderia_venta: i.venta,
      mercaderia_costo: i.costo,
      ...indicadores({ flete: i.flete, venta: i.venta, costo: i.costo }),
    }));

  return {
    cantidades: {
      con_mercaderia: conMercaderia.length,
      con_flete: computables.length,
      sin_flete: conMercaderia.length - computables.length,
      importados: conMercaderia.filter((i) => i.tipo === 'IMPORTADO').length,
    },
    totales,
    por_producto,
    por_periodo,
    viajes,
    viajes_truncado: conMercaderia.length > maxViajes,
  };
}
