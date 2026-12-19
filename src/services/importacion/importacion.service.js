// IMPORTACION DE EXCEL (19-12-2026): una PyME que ya tenia su logistica en un
// Excel la trae a Fleter como REGISTROS HISTORICOS (viajes_importados: solo
// lectura, no entran al ciclo del chofer). Flujo:
//
//   1. POST   /:id/importaciones (archivo)  -> PREVIA: lee el archivo, arma el
//      mapeo (IA o reglas) y devuelve la vista previa. Guarda las filas crudas
//      en importaciones.datos (no crea registros todavia).
//   2. PUT    /:id/importaciones/:idImp/mapeo -> corrige el mapeo (MANUAL).
//   3. POST   /:id/importaciones/:idImp/confirmar -> crea los registros
//      (UNA tx, condicionada a PREVIA: dos confirmar a la vez -> uno 409).
//   4. DELETE /:id/importaciones/:idImp -> PREVIA: DESCARTADA; CONFIRMADA:
//      DESHECHA (borra sus registros).
//
// Las PREVIAS de mas de 24 h de la PyME se descartan solas (perezoso: al subir
// otra), asi `datos` no queda guardado para siempre.
import { Prisma } from '@prisma/client';
import prisma from '../../config/prisma.js';
import { ErrorNegocio } from '../error-negocio.js';
import { OPCIONES_TX, exigirPymeOperativa } from '../organizacion.service.js';
import { leerArchivo } from './lector.js';
import { mapeoPorReglas, validarMapeo, hayMapeoUtil } from './columnas.js';
import { mapeoConIA } from './ia.js';
import { detectarFormatoFecha, FORMATOS_FECHA } from './valores.js';
import { transformarFilas, describirColumnas, CAMPOS_PUBLICOS } from './transformar.js';
import { parsearFecha as parsearFechaApi } from '../serie-fechas.js';
import { inicioUtc, finUtc } from '../analytics-rango.js';

export const ESTADOS_IMPORTACION = Object.freeze(['PREVIA', 'CONFIRMADA', 'DESCARTADA', 'DESHECHA']);
const PREVIA_HORAS = 24;
const MUESTRA = 20;
const LOTE = 1000;
const MENSAJE_SUSPENDIDA = 'La PyME esta suspendida: no puede importar viajes';

// Choferes VINCULADOS (activos) con sus vehiculos propios, para asociar el
// chofer / la patente que traiga el archivo.
export async function choferesDeLaPyme(id_organizacion) {
  const vinculos = await prisma.vinculoChofer.findMany({
    where: { id_organizacion, activo: true },
    select: {
      conductor: {
        select: {
          id_conductor: true,
          usuario: { select: { nombre: true, apellido: true } },
          vehiculos_propios: { select: { id_vehiculo: true, patente: true } },
        },
      },
    },
  });
  return vinculos.map((v) => ({
    id_conductor: v.conductor.id_conductor,
    nombre: v.conductor.usuario.nombre,
    apellido: v.conductor.usuario.apellido,
    vehiculos: v.conductor.vehiculos_propios,
  }));
}

const filasDe = (imp) => imp.datos?.filas ?? [];

function transformar(imp, choferes, incluyeMontos) {
  return transformarFilas({
    encabezados: imp.encabezados,
    filas: filasDe(imp),
    mapeo: imp.mapeo,
    formatoFecha: imp.formato_fecha ?? 'DMY',
    incluyeMontos,
    choferes,
  });
}

function serializarRegistro(r, conMontos) {
  const base = {
    fila: r.fila,
    fecha: r.fecha,
    origen: r.origen,
    destino: r.destino,
    paradas_intermedias: r.paradas_intermedias,
    empresa_logistica: r.empresa_logistica,
    chofer: r.chofer,
    id_conductor: r.id_conductor,
    patente: r.patente,
    id_vehiculo: r.id_vehiculo,
    motivo: r.motivo,
    descripcion: r.descripcion,
    distancia_km: r.distancia_km,
    estado_original: r.estado_original,
    notas: r.notas,
    flete: r.flete,
    extras: r.extras,
  };
  return conMontos ? { ...base, mercaderia_venta: r.mercaderia_venta, mercaderia_costo: r.mercaderia_costo } : base;
}

function cabecera(imp) {
  return {
    id_importacion: imp.id_importacion,
    estado: imp.estado,
    nombre_archivo: imp.nombre_archivo,
    hoja: imp.hoja,
    fuente_mapeo: imp.fuente_mapeo,
    formato_fecha: imp.formato_fecha,
    filas_total: imp.filas_total,
    filas_validas: imp.filas_validas,
    filas_importadas: imp.filas_importadas,
    incluye_montos: imp.incluye_montos,
    creado_en: imp.creado_en,
    confirmada_en: imp.confirmada_en,
    cerrada_en: imp.cerrada_en,
  };
}

function vistaPrevia(imp, t, conMontos, extra = {}) {
  return {
    ...cabecera(imp),
    ...extra,
    mapeo: imp.mapeo,
    columnas: describirColumnas(imp.encabezados, filasDe(imp), imp.mapeo),
    campos: CAMPOS_PUBLICOS,
    filas_vacias: t.filas_vacias,
    filas_sin_datos: t.filas_sin_datos,
    montos_omitidos: t.montos_omitidos,
    choferes_asociados: t.registros.filter((r) => r.id_conductor != null).length,
    errores_total: t.errores_total,
    errores: t.errores,
    muestra: t.registros.slice(0, MUESTRA).map((r) => serializarRegistro(r, conMontos)),
  };
}

async function importacionDeLaPyme(id_organizacion, id_importacion) {
  const imp = await prisma.importacion.findFirst({ where: { id_importacion, id_organizacion } });
  if (!imp) throw new ErrorNegocio(404, 'Importacion no encontrada');
  return imp;
}

const MENSAJE_NO_PREVIA = {
  CONFIRMADA: 'La importacion ya fue confirmada',
  DESCARTADA: 'La importacion fue descartada: subí el archivo de nuevo',
  DESHECHA: 'La importacion fue deshecha: subí el archivo de nuevo',
};
const exigirPrevia = (imp) => {
  if (imp.estado !== 'PREVIA') throw new ErrorNegocio(409, MENSAJE_NO_PREVIA[imp.estado] ?? 'La importacion no esta en revision');
};

async function descartarPreviasViejas(id_organizacion, ahora = new Date()) {
  await prisma.importacion.updateMany({
    where: {
      id_organizacion,
      estado: 'PREVIA',
      creado_en: { lt: new Date(ahora.getTime() - PREVIA_HORAS * 3_600_000) },
    },
    data: { estado: 'DESCARTADA', datos: Prisma.DbNull, cerrada_en: ahora },
  });
}

// archivo = { buffer, nombre }. conMontos = quien sube tiene FINANZAS.
export async function crearImportacion({ id_organizacion, id_usuario, archivo, hoja, conMontos, mapeoIA = mapeoConIA }) {
  await exigirPymeOperativa(id_organizacion, MENSAJE_SUSPENDIDA);
  await descartarPreviasViejas(id_organizacion);

  const leido = await leerArchivo({ buffer: archivo.buffer, nombre: archivo.nombre, hoja });
  const ia = await mapeoIA({ encabezados: leido.encabezados, filas: leido.filas });
  const mapeo = ia?.mapeo ?? mapeoPorReglas(leido.encabezados);
  const fuente = ia ? 'IA' : 'REGLAS';
  const valoresFecha = mapeo.fecha != null ? leido.filas.map((f) => f.celdas[mapeo.fecha]) : [];
  const formato = ia?.formato_fecha ?? detectarFormatoFecha(valoresFecha);

  const choferes = await choferesDeLaPyme(id_organizacion);
  const borrador = { encabezados: leido.encabezados, datos: { filas: leido.filas }, mapeo, formato_fecha: formato };
  const t = transformar(borrador, choferes, conMontos);

  const imp = await prisma.importacion.create({
    data: {
      id_organizacion,
      id_usuario,
      nombre_archivo: (archivo.nombre || 'archivo').slice(0, 200),
      hoja: leido.hoja,
      estado: 'PREVIA',
      fuente_mapeo: fuente,
      mapeo,
      formato_fecha: formato,
      encabezados: leido.encabezados,
      datos: { filas: leido.filas },
      filas_total: leido.filas.length,
      filas_validas: t.registros.length,
      incluye_montos: conMontos,
    },
  });
  return vistaPrevia(imp, t, conMontos, { hojas: leido.hojas });
}

export async function obtenerImportacion({ id_organizacion, id_importacion, conMontos }) {
  const imp = await importacionDeLaPyme(id_organizacion, id_importacion);
  if (imp.estado !== 'PREVIA') return cabecera(imp);
  const t = transformar(imp, await choferesDeLaPyme(id_organizacion), conMontos && imp.incluye_montos);
  return vistaPrevia(imp, t, conMontos && imp.incluye_montos);
}

export async function listarImportaciones(id_organizacion) {
  const lista = await prisma.importacion.findMany({
    where: { id_organizacion },
    orderBy: [{ creado_en: 'desc' }, { id_importacion: 'desc' }],
    take: 50,
    omit: { datos: true, encabezados: true, mapeo: true },
  });
  return lista.map(cabecera);
}

// datos = { mapeo, formato_fecha? } (forma ya validada por Zod).
export async function actualizarMapeo({ id_organizacion, id_importacion, datos, conMontos }) {
  const imp = await importacionDeLaPyme(id_organizacion, id_importacion);
  exigirPrevia(imp);
  const { mapeo, error } = validarMapeo(datos.mapeo, imp.encabezados.length);
  if (error) throw new ErrorNegocio(400, error);
  const formato = datos.formato_fecha ?? imp.formato_fecha;
  if (formato != null && !FORMATOS_FECHA.includes(formato)) throw new ErrorNegocio(400, 'formato_fecha invalido');

  const montos = conMontos && imp.incluye_montos;
  const actualizado = { ...imp, mapeo, formato_fecha: formato, fuente_mapeo: 'MANUAL' };
  const t = transformar(actualizado, await choferesDeLaPyme(id_organizacion), montos);
  const r = await prisma.importacion.updateMany({
    where: { id_importacion, id_organizacion, estado: 'PREVIA' },
    data: { mapeo, formato_fecha: formato, fuente_mapeo: 'MANUAL', filas_validas: t.registros.length },
  });
  if (r.count === 0) throw new ErrorNegocio(409, 'La importacion cambio mientras se procesaba tu pedido');
  return vistaPrevia({ ...actualizado, filas_validas: t.registros.length }, t, montos);
}

export async function confirmarImportacion({ id_organizacion, id_importacion, conMontos }) {
  await exigirPymeOperativa(id_organizacion, MENSAJE_SUSPENDIDA);
  const imp = await importacionDeLaPyme(id_organizacion, id_importacion);
  exigirPrevia(imp);
  if (!hayMapeoUtil(imp.mapeo)) {
    throw new ErrorNegocio(400, 'Asigná al menos la columna de la fecha, del origen o del destino');
  }
  // Los montos de mercaderia: solo si quien subio Y quien confirma tienen FINANZAS.
  const t = transformar(imp, await choferesDeLaPyme(id_organizacion), conMontos && imp.incluye_montos);
  if (t.registros.length === 0) throw new ErrorNegocio(400, 'Ninguna fila tiene fecha, origen o destino: no hay nada para importar');

  const ahora = new Date();
  await prisma.$transaction(async (tx) => {
    const r = await tx.importacion.updateMany({
      where: { id_importacion, id_organizacion, estado: 'PREVIA' },
      data: {
        estado: 'CONFIRMADA',
        datos: Prisma.DbNull,
        confirmada_en: ahora,
        filas_validas: t.registros.length,
        filas_importadas: t.registros.length,
      },
    });
    if (r.count === 0) throw new ErrorNegocio(409, 'La importacion ya fue confirmada o descartada');
    for (let i = 0; i < t.registros.length; i += LOTE) {
      await tx.viajeImportado.createMany({
        data: t.registros.slice(i, i + LOTE).map((reg) => ({
          ...reg,
          extras: reg.extras ?? Prisma.DbNull,
          id_organizacion,
          id_importacion,
        })),
      });
    }
  }, { ...OPCIONES_TX, timeout: 60_000 });

  return {
    id_importacion,
    estado: 'CONFIRMADA',
    filas_importadas: t.registros.length,
    filas_no_importadas: t.filas_sin_datos,
    errores_total: t.errores_total,
    montos_omitidos: t.montos_omitidos,
  };
}

// PREVIA -> DESCARTADA; CONFIRMADA -> DESHECHA (borra sus registros).
export async function cerrarImportacion({ id_organizacion, id_importacion, id_usuario }) {
  const imp = await importacionDeLaPyme(id_organizacion, id_importacion);
  const ahora = new Date();
  if (imp.estado === 'PREVIA') {
    const r = await prisma.importacion.updateMany({
      where: { id_importacion, id_organizacion, estado: 'PREVIA' },
      data: { estado: 'DESCARTADA', datos: Prisma.DbNull, cerrada_en: ahora, cerrada_por: id_usuario },
    });
    if (r.count === 0) throw new ErrorNegocio(409, 'La importacion cambio mientras se procesaba tu pedido');
    return { id_importacion, estado: 'DESCARTADA', registros_borrados: 0 };
  }
  if (imp.estado === 'CONFIRMADA') {
    const borrados = await prisma.$transaction(async (tx) => {
      const r = await tx.importacion.updateMany({
        where: { id_importacion, id_organizacion, estado: 'CONFIRMADA' },
        data: { estado: 'DESHECHA', cerrada_en: ahora, cerrada_por: id_usuario },
      });
      if (r.count === 0) throw new ErrorNegocio(409, 'La importacion cambio mientras se procesaba tu pedido');
      const d = await tx.viajeImportado.deleteMany({ where: { id_importacion, id_organizacion } });
      return d.count;
    }, { ...OPCIONES_TX, timeout: 60_000 });
    return { id_importacion, estado: 'DESHECHA', registros_borrados: borrados };
  }
  throw new ErrorNegocio(409, imp.estado === 'DESCARTADA' ? 'La importacion ya estaba descartada' : 'La importacion ya estaba deshecha');
}

// ─── Registros importados ────────────────────────────────────────────────────

export function serializarImportado(r, conMontos) {
  return {
    id_viaje_importado: r.id_viaje_importado,
    id_importacion: r.id_importacion,
    importado: true,
    ...serializarRegistro(r, conMontos),
    conductor: r.conductor
      ? { id_conductor: r.conductor.id_conductor, nombre: r.conductor.usuario.nombre, apellido: r.conductor.usuario.apellido }
      : null,
    vehiculo: r.vehiculo ? { id_vehiculo: r.vehiculo.id_vehiculo, patente: r.vehiculo.patente } : null,
    creado_en: r.creado_en,
  };
}

export const INCLUDE_IMPORTADO = {
  conductor: { select: { id_conductor: true, usuario: { select: { nombre: true, apellido: true } } } },
  vehiculo: { select: { id_vehiculo: true, patente: true } },
};

// Limites UTC [ini, fin) de un rango de fechas locales YYYY-MM-DD (cualquiera
// de los dos puede faltar). 400 si una fecha es invalida o desde > hasta.
export function limitesFechas({ desde, hasta }) {
  const d = desde !== undefined ? parsearFechaApi(desde) : null;
  const h = hasta !== undefined ? parsearFechaApi(hasta) : null;
  if (desde !== undefined && !d) throw new ErrorNegocio(400, 'desde debe ser una fecha YYYY-MM-DD válida');
  if (hasta !== undefined && !h) throw new ErrorNegocio(400, 'hasta debe ser una fecha YYYY-MM-DD válida');
  const ini = d ? inicioUtc(d) : null;
  const fin = h ? finUtc(h) : null;
  if (ini && fin && ini >= fin) throw new ErrorNegocio(400, 'desde no puede ser posterior a hasta');
  return { ini, fin };
}

export function whereImportados(id_organizacion, { ini, fin, id_importacion }) {
  const where = { id_organizacion };
  if (id_importacion) where.id_importacion = id_importacion;
  if (ini || fin) where.fecha = { ...(ini ? { gte: ini } : {}), ...(fin ? { lt: fin } : {}) };
  return where;
}

export async function listarImportados({ id_organizacion, query, conMontos }) {
  const { ini, fin } = limitesFechas(query);
  const where = whereImportados(id_organizacion, { ini, fin, id_importacion: query.id_importacion });
  const page = query.page ?? 1;
  const limit = query.limit ?? 50;
  const [total, filas] = await Promise.all([
    prisma.viajeImportado.count({ where }),
    prisma.viajeImportado.findMany({
      where,
      include: INCLUDE_IMPORTADO,
      orderBy: [{ fecha: { sort: 'desc', nulls: 'last' } }, { id_viaje_importado: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  return { total, page, limit, registros: filas.map((r) => serializarImportado(r, conMontos)) };
}
