// HTTP de IMPORTAR y EXPORTAR Excel (19-12-2026). La logica vive en
// services/importacion/ y services/exportacion.service.js.
//
// - Subir: multipart/form-data con el archivo en el campo "archivo" (.xlsx o
//   .csv, hasta IMPORTACION_MAX_MB) y opcional "hoja" (nombre de la hoja).
// - Importar exige GESTIONAR_VIAJES; los montos de mercaderia del archivo solo
//   se importan si ademas tiene FINANZAS (el dueño los tiene todos).
// - Exportar y listar importados exige VER_VIAJES; las columnas de mercaderia
//   salen solo con FINANZAS.
import multer from 'multer';
import { z } from 'zod';
import { responderErrorNegocio } from '../services/error-negocio.js';
import { responder400 } from '../services/errores-validacion.js';
import { idParam, ID_MAX } from '../services/id-param.js';
import { tienePermiso, PERMISOS } from '../services/permisos.js';
import { NOMBRES_CAMPOS } from '../services/importacion/columnas.js';
import { FORMATOS_FECHA } from '../services/importacion/valores.js';
import { maxMbImportacion } from '../services/importacion/lector.js';
import {
  crearImportacion,
  obtenerImportacion,
  listarImportaciones,
  actualizarMapeo,
  confirmarImportacion,
  cerrarImportacion,
  listarImportados,
} from '../services/importacion/importacion.service.js';
import { exportarViajes, plantillaImportacion, nombreArchivo } from '../services/exportacion.service.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const manejar = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return responderErrorNegocio(res, err);
  }
};

const conFinanzas = (req) => tienePermiso(req.acceso, PERMISOS.FINANZAS);

function idImportacionDe(req, res) {
  const n = idParam(req.params.idImp);
  if (n) return n;
  res.status(400).json({ error: 'id de importacion invalido' });
  return null;
}

// ─── Subida (multer en memoria) ──────────────────────────────────────────────

// El limite de tamaño se lee al subir (una instancia de multer por pedido es
// barata: solo arma la config).
export function subirArchivo(req, res, next) {
  const max = maxMbImportacion();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: max * 1024 * 1024, files: 1, fields: 5, fieldSize: 1024, parts: 7 },
  }).single('archivo');
  upload(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `El archivo pesa mas de ${max} MB` });
    if (err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'Mandá un solo archivo en el campo "archivo"' });
    if (err instanceof multer.MulterError) return res.status(400).json({ error: 'El formulario del archivo es invalido' });
    return res.status(400).json({ error: 'No se pudo leer el archivo subido (mandalo como multipart/form-data)' });
  });
}

// Multer decodifica el nombre como latin1: se pasa a UTF-8 (tildes de Windows).
const nombreOriginal = (f) => {
  try {
    return Buffer.from(f.originalname ?? '', 'latin1').toString('utf8');
  } catch {
    return f.originalname ?? 'archivo';
  }
};

// POST /api/organizaciones/:id/importaciones
export const crear = manejar(async (req, res) => {
  if (!req.file?.buffer?.length) {
    return res.status(400).json({ error: 'Subí el archivo (.xlsx o .csv) en el campo "archivo"' });
  }
  const hoja = typeof req.body?.hoja === 'string' && req.body.hoja.trim() ? req.body.hoja.trim() : undefined;
  const cuerpo = await crearImportacion({
    id_organizacion: req.id_organizacion,
    id_usuario: req.usuario.id_usuario,
    archivo: { buffer: req.file.buffer, nombre: nombreOriginal(req.file) },
    hoja,
    conMontos: conFinanzas(req),
  });
  return res.status(201).json(cuerpo);
});

// GET /api/organizaciones/:id/importaciones
export const listar = manejar(async (req, res) => res.status(200).json(await listarImportaciones(req.id_organizacion)));

// GET /api/organizaciones/:id/importaciones/:idImp
export const obtener = manejar(async (req, res) => {
  const id_importacion = idImportacionDe(req, res);
  if (!id_importacion) return;
  return res
    .status(200)
    .json(await obtenerImportacion({ id_organizacion: req.id_organizacion, id_importacion, conMontos: conFinanzas(req) }));
});

const indiceColumna = z.number({ error: 'cada columna del mapeo debe ser un número o null' }).int().min(0).max(1000).nullable();
const schemaMapeo = z.object({
  mapeo: z.partialRecord(z.enum(NOMBRES_CAMPOS, { error: 'Campo desconocido en el mapeo' }), indiceColumna, {
    error: 'mapeo debe ser un objeto { campo: columna }',
  }),
  formato_fecha: z.enum(FORMATOS_FECHA, { error: `formato_fecha debe ser ${FORMATOS_FECHA.join(', ')}` }).optional(),
});

// PUT /api/organizaciones/:id/importaciones/:idImp/mapeo
export const mapeo = manejar(async (req, res) => {
  const id_importacion = idImportacionDe(req, res);
  if (!id_importacion) return;
  const parsed = schemaMapeo.safeParse(req.body ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res.status(200).json(
    await actualizarMapeo({
      id_organizacion: req.id_organizacion,
      id_importacion,
      datos: parsed.data,
      conMontos: conFinanzas(req),
    })
  );
});

// POST /api/organizaciones/:id/importaciones/:idImp/confirmar
export const confirmar = manejar(async (req, res) => {
  const id_importacion = idImportacionDe(req, res);
  if (!id_importacion) return;
  return res
    .status(200)
    .json(await confirmarImportacion({ id_organizacion: req.id_organizacion, id_importacion, conMontos: conFinanzas(req) }));
});

// DELETE /api/organizaciones/:id/importaciones/:idImp (descartar o deshacer)
export const cerrar = manejar(async (req, res) => {
  const id_importacion = idImportacionDe(req, res);
  if (!id_importacion) return;
  return res
    .status(200)
    .json(await cerrarImportacion({ id_organizacion: req.id_organizacion, id_importacion, id_usuario: req.usuario.id_usuario }));
});

// GET /api/organizaciones/:id/importaciones/plantilla
export const plantilla = manejar(async (req, res) => {
  const buffer = await plantillaImportacion();
  res.setHeader('Content-Type', XLSX_MIME);
  res.setHeader('Content-Disposition', 'attachment; filename="plantilla-fleter.xlsx"');
  return res.status(200).send(buffer);
});

// ─── Registros importados ────────────────────────────────────────────────────

const fecha = (campo) => z.string({ error: `${campo} debe ser texto` }).optional();
const schemaImportados = z.object({
  desde: fecha('desde'),
  hasta: fecha('hasta'),
  id_importacion: z.coerce.number({ error: 'id_importacion invalido' }).int().positive().max(ID_MAX).optional(),
  page: z.coerce.number({ error: 'page invalido' }).int().min(1).max(100000).optional(),
  limit: z.coerce.number({ error: 'limit invalido' }).int().min(1).max(200).optional(),
});

// GET /api/organizaciones/:id/viajes-importados
export const importados = manejar(async (req, res) => {
  const parsed = schemaImportados.safeParse(req.query ?? {});
  if (!parsed.success) return responder400(res, parsed);
  return res
    .status(200)
    .json(await listarImportados({ id_organizacion: req.id_organizacion, query: parsed.data, conMontos: conFinanzas(req) }));
});

// ─── Exportar ────────────────────────────────────────────────────────────────

const schemaExportar = z.object({
  desde: fecha('desde'),
  hasta: fecha('hasta'),
  importados: z.enum(['true', 'false', '1', '0'], { error: 'importados debe ser true o false' }).optional(),
});

// GET /api/organizaciones/:id/exportar?desde=&hasta=&importados=
export const exportar = manejar(async (req, res) => {
  const parsed = schemaExportar.safeParse(req.query ?? {});
  if (!parsed.success) return responder400(res, parsed);
  const q = parsed.data;
  const { buffer, viajes, importados: cantImportados } = await exportarViajes({
    id_organizacion: req.id_organizacion,
    query: { desde: q.desde, hasta: q.hasta, importados: !(q.importados === 'false' || q.importados === '0') },
    conFinanzas: conFinanzas(req),
  });
  res.setHeader('Content-Type', XLSX_MIME);
  res.setHeader('Content-Disposition', `attachment; filename="${nombreArchivo('viajes-fleter')}"`);
  res.setHeader('X-Viajes', String(viajes));
  res.setHeader('X-Importados', String(cantImportados));
  return res.status(200).send(buffer);
});
