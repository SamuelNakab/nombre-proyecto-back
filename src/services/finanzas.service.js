// FINANZAS (19-12-2026): la plata que mueve cada viaje de la PyME, el catalogo
// de productos y el resumen (que parte del producto es flete). Reglas puras en
// finanzas-reglas.js. Rutas bajo /api/organizaciones/:id con el permiso
// FINANZAS (el dueño lo tiene siempre). El chofer nunca llega: las tablas son
// aparte de viajes y ningun serializador del chofer las incluye.
//
// - Guardar las finanzas de un viaje REEMPLAZA todo (modo, montos y renglones)
//   en UNA tx. El primer statement es el upsert de finanzas_viaje (INSERT ... ON
//   CONFLICT): toma el lock de esa fila, asi dos PUT a la vez se serializan y
//   nunca quedan renglones de los dos mezclados.
// - Cualquier estado del viaje (se puede cargar antes de salir o despues). Con la
//   PyME SUSPENDIDA tambien (es registro, como el precio pagado).
// - Catalogo: nombre unico entre los ACTIVOS (advisory lock + SELECT, como los
//   lugares), borrar = soft. SUSPENDIDA bloquea crear / editar.
import prisma from '../config/prisma.js';
import { ErrorNegocio } from './error-negocio.js';
import { OPCIONES_TX, exigirPymeOperativa } from './organizacion.service.js';
import {
  totalesRenglones,
  serializarFinanzasViaje,
  armarResumen,
  redondear2,
} from './finanzas-reglas.js';
import { resolverRango, indiceBucket, formatearFecha } from './analytics-rango.js';
import { partesLocales } from './serie-fechas.js';

const MENSAJE_SUSPENDIDA_PRODUCTOS = 'La PyME esta suspendida: no puede crear ni modificar productos';

// ─── Catalogo ────────────────────────────────────────────────────────────────

export const normalizarNombreProducto = (nombre) => nombre.trim().replace(/\s+/g, ' ');

export function serializarProducto(p) {
  return {
    id_producto: p.id_producto,
    nombre: p.nombre,
    unidad: p.unidad,
    costo_unitario: p.costo_unitario,
    precio_venta_unitario: p.precio_venta_unitario,
    activo: p.activo,
    creado_en: p.creado_en,
    actualizado_en: p.actualizado_en,
  };
}

// Clave de comparacion del nombre: sin tildes, minusculas y espacios simples.
// Se calcula en JS (no con lower() de Postgres) porque lower() depende del
// LC_CTYPE de la base: con locale C no baja la "Á". Lock y comparacion usan la
// MISMA clave, asi dos altas de "Remera básica" y "REMERA BASICA" a la vez se
// serializan y la segunda ve la primera.
export const claveNombreProducto = (nombre) =>
  normalizarNombreProducto(nombre)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

async function exigirNombreProductoLibre(tx, id_organizacion, nombre, excluir = 0) {
  const clave = claveNombreProducto(nombre);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('producto-nombre:' || ${id_organizacion}::text || ':' || ${clave}::text))`;
  const activos = await tx.productoCatalogo.findMany({
    where: { id_organizacion, activo: true, id_producto: { not: excluir } },
    select: { nombre: true },
  });
  if (activos.some((p) => claveNombreProducto(p.nombre) === clave)) {
    throw new ErrorNegocio(400, 'Ya existe un producto con ese nombre');
  }
}

async function productoActivo(id_organizacion, id_producto) {
  const p = await prisma.productoCatalogo.findFirst({ where: { id_producto, id_organizacion, activo: true } });
  if (!p) throw new ErrorNegocio(404, 'Producto no encontrado');
  return p;
}

const conflictoProducto = () =>
  new ErrorNegocio(409, 'El producto cambio mientras se procesaba tu pedido: volve a cargarlo');

export async function listarProductos(id_organizacion) {
  const lista = await prisma.productoCatalogo.findMany({
    where: { id_organizacion, activo: true },
    orderBy: [{ nombre: 'asc' }, { id_producto: 'asc' }],
  });
  return lista.map(serializarProducto);
}

export async function crearProducto({ id_organizacion, id_usuario, datos }) {
  await exigirPymeOperativa(id_organizacion, MENSAJE_SUSPENDIDA_PRODUCTOS);
  const nombre = normalizarNombreProducto(datos.nombre);
  const p = await prisma.$transaction(async (tx) => {
    await exigirNombreProductoLibre(tx, id_organizacion, nombre);
    return tx.productoCatalogo.create({
      data: {
        id_organizacion,
        id_creador: id_usuario,
        nombre,
        unidad: datos.unidad ?? null,
        costo_unitario: redondear2(datos.costo_unitario ?? null),
        precio_venta_unitario: redondear2(datos.precio_venta_unitario ?? null),
      },
    });
  }, OPCIONES_TX);
  return serializarProducto(p);
}

export async function editarProducto({ id_organizacion, id_producto, datos }) {
  await exigirPymeOperativa(id_organizacion, MENSAJE_SUSPENDIDA_PRODUCTOS);
  await productoActivo(id_organizacion, id_producto);
  const data = {};
  if (datos.nombre !== undefined) data.nombre = normalizarNombreProducto(datos.nombre);
  if (datos.unidad !== undefined) data.unidad = datos.unidad;
  if (datos.costo_unitario !== undefined) data.costo_unitario = redondear2(datos.costo_unitario);
  if (datos.precio_venta_unitario !== undefined) data.precio_venta_unitario = redondear2(datos.precio_venta_unitario);
  await prisma.$transaction(async (tx) => {
    if (data.nombre !== undefined) await exigirNombreProductoLibre(tx, id_organizacion, data.nombre, id_producto);
    const r = await tx.productoCatalogo.updateMany({ where: { id_producto, id_organizacion, activo: true }, data });
    if (r.count === 0) throw conflictoProducto();
  }, OPCIONES_TX);
  // Los viajes que ya lo usaron NO cambian (los renglones son copia).
  return serializarProducto(await prisma.productoCatalogo.findUnique({ where: { id_producto } }));
}

// Permitido con la PyME SUSPENDIDA (es sacar algo).
export async function borrarProducto({ id_organizacion, id_usuario, id_producto }) {
  await productoActivo(id_organizacion, id_producto);
  const r = await prisma.productoCatalogo.updateMany({
    where: { id_producto, id_organizacion, activo: true },
    data: { activo: false, fecha_baja: new Date(), baja_por_id_usuario: id_usuario },
  });
  if (r.count === 0) throw conflictoProducto();
  return { mensaje: 'Producto borrado', id_producto };
}

// ─── Finanzas de un viaje ────────────────────────────────────────────────────

const SELECT_FINANZAS = {
  id_viaje: true,
  estado: true,
  finanzas: true,
  productos: { orderBy: { orden: 'asc' } },
  precio_pagado: { select: { monto: true, incluye_iva: true } },
};

async function viajeDeLaPyme(id_organizacion, id_viaje, select = SELECT_FINANZAS) {
  const v = await prisma.viaje.findFirst({ where: { id_viaje, id_organizacion }, select });
  if (!v) throw new ErrorNegocio(404, 'Viaje no encontrado');
  return v;
}

const respuesta = (v) =>
  serializarFinanzasViaje({
    id_viaje: v.id_viaje,
    estado: v.estado,
    finanzas: v.finanzas,
    productos: v.productos,
    precioPagado: v.precio_pagado,
  });

export async function obtenerFinanzasViaje(id_organizacion, id_viaje) {
  return respuesta(await viajeDeLaPyme(id_organizacion, id_viaje));
}

// Renglones del body -> renglones con snapshot del catalogo. Un renglon con
// id_producto toma nombre / unidad / precios del catalogo; lo que el renglon
// manda gana. UNA query. Un producto inexistente, de otra PyME o borrado -> el
// MISMO 400 (no se filtran ids).
export async function resolverRenglones(id_organizacion, renglones) {
  const ids = [...new Set(renglones.filter((r) => r.id_producto != null).map((r) => r.id_producto))];
  const porId = new Map();
  if (ids.length > 0) {
    const lista = await prisma.productoCatalogo.findMany({
      where: { id_producto: { in: ids }, id_organizacion, activo: true },
    });
    for (const p of lista) porId.set(p.id_producto, p);
    const falta = ids.find((id) => !porId.has(id));
    if (falta !== undefined) throw new ErrorNegocio(400, `El producto ${falta} no existe o no esta activo`);
  }
  return renglones.map((r, i) => {
    const cat = r.id_producto != null ? porId.get(r.id_producto) : null;
    const nombre = r.nombre ?? cat?.nombre;
    const pv = r.precio_venta_unitario !== undefined ? r.precio_venta_unitario : cat?.precio_venta_unitario;
    const cu = r.costo_unitario !== undefined ? r.costo_unitario : cat?.costo_unitario;
    if (!nombre) throw new ErrorNegocio(400, `El renglon ${i + 1} necesita nombre o id_producto`);
    if (pv == null) throw new ErrorNegocio(400, `El renglon ${i + 1} (${nombre}) no tiene precio de venta`);
    return {
      orden: i + 1,
      id_producto: cat?.id_producto ?? null,
      nombre: normalizarNombreProducto(nombre),
      unidad: r.unidad !== undefined ? r.unidad : (cat?.unidad ?? null),
      cantidad: r.cantidad,
      costo_unitario: cu == null ? null : redondear2(cu),
      precio_venta_unitario: redondear2(pv),
    };
  });
}

// datos (ya validado): { modo: 'TOTAL', mercaderia_venta, mercaderia_costo? }
//                    | { modo: 'PRODUCTOS', productos: [...] }
export async function guardarFinanzasViaje({ id_organizacion, id_viaje, id_usuario, datos }) {
  await viajeDeLaPyme(id_organizacion, id_viaje, { id_viaje: true });
  let venta;
  let costo;
  let renglones = [];
  if (datos.modo === 'PRODUCTOS') {
    renglones = await resolverRenglones(id_organizacion, datos.productos);
    const t = totalesRenglones(renglones);
    venta = t.venta;
    costo = t.costo;
  } else {
    venta = redondear2(datos.mercaderia_venta);
    costo = redondear2(datos.mercaderia_costo ?? null);
  }

  const creado = await prisma.$transaction(async (tx) => {
    const filas = await tx.$queryRaw`
      INSERT INTO finanzas_viaje
        (id_viaje, modo, mercaderia_venta, mercaderia_costo, id_usuario, creado_en, actualizado_en, ediciones)
      VALUES (${id_viaje}, ${datos.modo}, ${venta}, ${costo}, ${id_usuario}, now(), now(), 0)
      ON CONFLICT (id_viaje) DO UPDATE SET
        modo = EXCLUDED.modo,
        mercaderia_venta = EXCLUDED.mercaderia_venta,
        mercaderia_costo = EXCLUDED.mercaderia_costo,
        id_usuario = EXCLUDED.id_usuario,
        actualizado_en = now(),
        ediciones = finanzas_viaje.ediciones + 1
      RETURNING (xmax = 0) AS creado`;
    await tx.productoViaje.deleteMany({ where: { id_viaje } });
    if (renglones.length > 0) {
      await tx.productoViaje.createMany({ data: renglones.map((r) => ({ ...r, id_viaje })) });
    }
    return Boolean(filas[0]?.creado);
  }, OPCIONES_TX);

  return { ...(await obtenerFinanzasViaje(id_organizacion, id_viaje)), creado };
}

export async function borrarFinanzasViaje({ id_organizacion, id_viaje }) {
  await viajeDeLaPyme(id_organizacion, id_viaje, { id_viaje: true });
  const borradas = await prisma.$transaction(async (tx) => {
    await tx.productoViaje.deleteMany({ where: { id_viaje } });
    const r = await tx.finanzasViaje.deleteMany({ where: { id_viaje } });
    return r.count;
  }, OPCIONES_TX);
  if (borradas === 0) throw new ErrorNegocio(404, 'El viaje no tiene finanzas cargadas');
  return { mensaje: 'Finanzas borradas', id_viaje };
}

// ─── Resumen ─────────────────────────────────────────────────────────────────

const partesDe = (fecha) => {
  if (!fecha) return null;
  const p = partesLocales(fecha);
  return { anio: p.anio, mes: p.mes, dia: p.dia };
};

// Items del rango [ini, fin): viajes FINALIZADOS con finanzas (flete = precio
// pagado) y registros importados con mercaderia (flete = su columna). Un viaje
// entra por fecha_programada; un importado, por su fecha.
export async function itemsFinanzas(id_organizacion, { ini, fin }) {
  const [viajes, importados] = await Promise.all([
    prisma.viaje.findMany({
      where: {
        id_organizacion,
        estado: 'FINALIZADO',
        fecha_programada: { gte: ini, lt: fin },
        finanzas: { isNot: null },
      },
      select: {
        id_viaje: true,
        fecha_programada: true,
        finanzas: { select: { mercaderia_venta: true, mercaderia_costo: true, modo: true } },
        productos: { orderBy: { orden: 'asc' } },
        precio_pagado: { select: { monto: true } },
        paradas: { select: { orden: true, direccion: true }, orderBy: { orden: 'asc' } },
      },
    }),
    prisma.viajeImportado.findMany({
      where: { id_organizacion, fecha: { gte: ini, lt: fin }, mercaderia_venta: { not: null } },
      select: {
        id_viaje_importado: true,
        fecha: true,
        origen: true,
        destino: true,
        flete: true,
        mercaderia_venta: true,
        mercaderia_costo: true,
      },
    }),
  ]);
  return [
    ...viajes.map((v) => ({
      tipo: 'VIAJE',
      id: v.id_viaje,
      fecha: v.fecha_programada,
      partesFecha: partesDe(v.fecha_programada),
      origen: v.paradas[0]?.direccion ?? null,
      destino: v.paradas.length > 1 ? v.paradas[v.paradas.length - 1].direccion : null,
      flete: v.precio_pagado?.monto ?? null,
      venta: v.finanzas.mercaderia_venta,
      costo: v.finanzas.mercaderia_costo,
      renglones: v.finanzas.modo === 'PRODUCTOS' ? v.productos : [],
    })),
    ...importados.map((r) => ({
      tipo: 'IMPORTADO',
      id: r.id_viaje_importado,
      fecha: r.fecha,
      partesFecha: partesDe(r.fecha),
      origen: r.origen,
      destino: r.destino,
      flete: r.flete,
      venta: r.mercaderia_venta,
      costo: r.mercaderia_costo,
      renglones: [],
    })),
  ];
}

// query = { desde?, hasta?, agrupar? } (strings). Mismas reglas de rango que
// analytics (fechas locales inclusivas; sin nada = el mes actual).
export async function resumenFinanzas({ id_organizacion, query, ahora = new Date() }) {
  const org = await prisma.organizacion.findUnique({ where: { id_organizacion }, select: { creado_en: true } });
  if (!org) throw new ErrorNegocio(404, 'PyME no encontrada');
  const rango = resolverRango({ ...query, ahora, creadoEn: org.creado_en });
  if (rango.error) throw new ErrorNegocio(400, rango.error);

  const items = await itemsFinanzas(id_organizacion, rango);
  const cuerpo = armarResumen({
    items,
    buckets: rango.buckets,
    indiceDe: (f) => indiceBucket(rango.buckets, f),
  });
  return {
    rango: { desde: formatearFecha(rango.desde), hasta: formatearFecha(rango.hasta), agrupar: rango.agrupar, todo: rango.todo },
    ...cuerpo,
    por_periodo: cuerpo.por_periodo.map((p) => ({ ...p, desde: formatearFecha(p.desde), hasta: formatearFecha(p.hasta) })),
  };
}
